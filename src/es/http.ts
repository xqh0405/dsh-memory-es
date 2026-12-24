/**
 * ES 请求封装：TLS CA 校验 + Basic Auth + 超时 + 错误映射 + 有限重试。
 *
 * 为什么手写而不用 `@elastic/elasticsearch`：`dsh plugin add file:` 是把产物**复制**进
 * profile，第三方依赖不会跟着进去，线上会直接 `ERR_MODULE_NOT_FOUND`（文档 §15.1）。
 * 这里只覆盖插件真正用到的五个端点：`index` / `get` / `update` / `search` / `info`。
 *
 * 三条不变式（改代码时别破坏）：
 *  1. **永远不设 `rejectUnauthorized: false`**：自签 CA 通过 `caCertPath` 传进来校验。
 *  2. 401 / 403 / 404 / 5xx / 超时**一律不重试**；只有 409 与 429 各重试一次（文档 §15.5）。
 *     退避：409（conflict）50ms、429（rate_limited）200ms —— 与 `RETRY_DELAY_MS` 一致。
 *  3. `requestTimeoutMs` 走的是 **socket 空闲超时**（`req.setTimeout`），不是请求总时长；
 *     服务端慢速滴流可以突破它。要硬上限得用 AbortController + 计时器（未做）。
 *  3. 错误信息里**不出现密码与 `Authorization` 头**（日志会和错误一起被打印出去）。
 *
 * 实测提醒（2026-10-25）：读者身份 `mem-reader-*` 没有 cluster 权限，连 `GET /` 都是 403。
 * 所以 `info()` / `health()` 是排障用的，**不能**作为插件启动的存活探针（用 search 探）。
 *
 * @module dsh-memory-es/es/http
 */

import { existsSync, readFileSync } from 'node:fs'
import { Agent as HttpAgent, request as httpRequest } from 'node:http'
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https'
import { join, resolve } from 'node:path'
import type { Hit } from '../fragment.ts'
import { dshMemoryDataDir } from '../sessions.ts'

/**
 * CA 路径解析：配置留空 = 自动找。
 *
 * 为什么默认值不能是相对路径 `deploy/es/certs/ca.crt`：那是**仓库里**的位置，
 * 发行包解到任意目录后它必然指错，用户只会看到「读不到 CA 证书」却不知道
 * 该往哪放（评审 M2）。所以改成「按约定位置依次找」：
 *   1. `$DSH_HOME/memory-es/es/certs/ca.crt` —— `es/setup.sh` 的标准落点
 *   2. `$DSH_HOME/memory-es/ca.crt`          —— 手工拷贝的别名
 *   3. `<cwd>/deploy/es/certs/ca.crt`        —— 仓库内开发
 * 一个都不存在时返回第 1 个，错误信息因此指向「应该放哪」而不是一个谜之相对路径。
 *
 * ⚠️ `panel/index.js` 里有一份同序实现（面板不 import 主插件产物），改这里要一起改。
 */
export function resolveCaCertPath(
  raw: string | undefined,
  dataDir: string = dshMemoryDataDir(),
  cwd: string = process.cwd(),
): string {
  const trimmed = (raw ?? '').trim()
  if (trimmed !== '') return trimmed
  const candidates = [
    join(dataDir, 'es', 'certs', 'ca.crt'),
    join(dataDir, 'ca.crt'),
    resolve(cwd, 'deploy/es/certs/ca.crt'),
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return candidates[0]!
}

/** 错误分类：既决定要不要重试，也决定给模型看哪句提示 */
export type EsErrorKind =
  | 'config'
  | 'auth'
  | 'permission'
  | 'not_found'
  | 'conflict'
  | 'rate_limited'
  | 'bad_request'
  | 'server'
  | 'timeout'
  | 'aborted'
  | 'network'
  | 'tls'
  | 'protocol'

/** 每类错误给模型的提示（文档 §15.5 的“给模型的提示”列） */
const HINTS: Record<EsErrorKind, string> = {
  config: '检查 dsh-memory-es 的配置项（es.url / es.caCertPath / identity.*）',
  auth: '凭证失效：检查 identity.readUsername/readPassword 与 writerUsername/writerPassword，密码建议从环境变量注入',
  permission: '权限不足：个人身份只读，写入必须用 writer 凭证；basic license 下建带 query 的角色也会 403（non-compliant for field and document level security）',
  not_found: '索引或文档不存在；索引缺失时先执行 scripts/init-indices.sh',
  conflict: '并发写冲突：已重试一次仍失败，稍后再试',
  rate_limited: '被 ES 限流：已退避重试一次，稍后再试',
  bad_request: '请求被 ES 拒绝：多半是字段名与 mapping 不符（mapping 是 dynamic:strict，字段写错直接 400）',
  server: 'ES 服务异常：本次记忆操作未生效',
  timeout: 'ES 请求超时：本次记忆操作未生效',
  aborted: '调用方已取消（工具超时或用户中断）：本次操作可能已部分生效，重试前先查一次',
  network: 'ES 不可达：检查部署（scripts/es-up.sh）与 es.url',
  tls: 'TLS 证书校验失败：es.caCertPath 要指向自签 CA 的 PEM，且证书 SAN 必须包含 es.url 里的主机名/IP',
  protocol: 'ES 返回了非预期响应（可能被中间层改写），检查是否误连了别的服务',
}

/** 只有这两类值得再试一次：409 并发冲突、429 限流（退避 200 ms） */
const RETRY_DELAY_MS: Partial<Record<EsErrorKind, number>> = { conflict: 50, rate_limited: 200 }

const DEFAULT_TIMEOUT_MS = 8_000

export interface EsErrorOptions {
  kind: EsErrorKind
  /** HTTP 状态码；连接层失败时没有 */
  status?: number
  /** ES 错误体里的 `error.type`，如 security_exception / index_not_found_exception */
  esType?: string
  /** 覆盖默认提示（少数场景要说得更具体） */
  hint?: string
  /** 已尝试次数（1 表示只发了一次） */
  attempts?: number
  cause?: unknown
}

/** ES 层统一错误：调用方只需要看 `kind`，不解析 message */
export class EsError extends Error {
  readonly kind: EsErrorKind
  readonly status: number | undefined
  readonly esType: string | undefined
  readonly hint: string
  attempts: number

  constructor(message: string, options: EsErrorOptions) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'EsError'
    this.kind = options.kind
    this.status = options.status
    this.esType = options.esType
    this.hint = options.hint ?? HINTS[options.kind]
    this.attempts = options.attempts ?? 1
  }
}

/** 把任意异常压成一行给模型看的文字（含提示，不含凭证） */
export function formatEsError(err: unknown): string {
  if (err instanceof EsError) {
    const hint = err.hint ? `（${err.hint}）` : ''
    return `${err.message}${hint}`
  }
  if (err instanceof Error) return err.message
  return String(err)
}

export interface EsClientConfig {
  /** 形如 https://127.0.0.1:9200（不带尾部斜杠；不允许内嵌用户名密码） */
  url: string
  /** 自签 CA 的 PEM 路径；留空表示用系统信任库（自签证书会校验失败，这正是我们要暴露的） */
  caCertPath?: string
  /** 单次请求超时（毫秒） */
  requestTimeoutMs?: number
  username?: string
  password?: string
  /**
   * 阶段 53.2：动态凭据解析。每次请求调用一次（凭据轮换后下一次请求即生效）；
   * 提供时优先于静态 username/password。返回值缺用户名/密码时按「凭据未配置」拒绝。
   */
  resolveAuth?: () => Promise<{ username?: string; password?: string } | undefined>
}

/** 写入类请求的公共选项 */
/** 每次调用都可带取消信号（工具把 exec.signal 一路传到这里） */
export interface CallOptions {
  signal?: AbortSignal
}

export interface WriteOptions extends CallOptions {
  /** 显式指定文档 id；不给则让 ES 生成 */
  id?: string
  /** wait_for 表示返回前刷新（写完立刻能搜到）；默认不刷新 */
  refresh?: 'true' | 'wait_for'
  /** create 表示只新建（已存在 → 409），index 表示 upsert（默认） */
  opType?: 'index' | 'create'
  /**
   * 乐观锁：只有当前文档的 `_seq_no`/`_primary_term` 与给定值一致时才写。
   *
   * 两者必须成对给（ES 的硬要求），且必须来自同一次 `get` 的返回值；
   * 不一致时 ES 返回 409 → `kind: 'conflict'`，调用方据此报「版本冲突」而不是覆盖。
   */
  ifSeqNo?: number
  ifPrimaryTerm?: number
}

export interface EsWriteResult {
  id: string
  /** created / updated / noop */
  result: string
  status: number
}

export interface EsGetResult {
  id: string
  index: string
  /** 命中时是文档内容；404 会抛 not_found，不会走到这里 */
  source: Record<string, unknown>
  /**
   * 读取时刻的并发令牌（阶段 45 乐观锁）。
   *
   * 只在 `get` 里返回：写回时把它原样作为 `ifSeqNo`/`ifPrimaryTerm` 传回去，
   * 就能做到「只有我读到的那一版才允许改」。缺省表示 ES 没给（极老版本或代理裁掉了）。
   */
  seqNo?: number
  primaryTerm?: number
}

export interface EsSearchResult {
  took: number
  /** 命中总数（ES 7+ 是对象，这里归一成数字） */
  total: number
  hits: Hit[]
  /**
   * 阶段 29：聚合结果原样透传（只有传了 `aggs` 才有）。
   * 之前这层会把 `aggregations` 丢掉，于是「按 doc_id 数篇数」「按 status 算容量」
   * 这类统计在主插件里根本拿不到数——只能绕过 client 自己发请求。
   */
  aggregations?: Record<string, unknown>
}

/** `_msearch` 的一条子请求：目标索引 + 查询体 */
export interface MsearchRequest {
  index: string
  body: Record<string, unknown>
}

/** `_bulk` 的一条脚本更新（命中回写用） */
export interface BulkScriptUpdate {
  index: string
  id: string
  script: { source: string; params?: Record<string, unknown> }
}

export interface BulkScriptResult {
  index: string
  id: string
  ok: boolean
  status: number
  /** ok=false 时的原因（ES 的 error.reason 或传输错误） */
  error?: string
}

interface RawBulkResponse {
  items?: Array<{ update?: { status?: unknown; error?: { reason?: unknown } } }>
}

interface RawMsearchResponse {
  responses?: Array<{
    took?: unknown
    hits?: { total?: unknown; hits?: unknown }
    error?: { type?: unknown; reason?: unknown }
    status?: number
  }>
}

export interface EsInfo {
  cluster_name?: string
  version: { number: string }
}

export interface EsHealth {
  status: string
  number_of_nodes?: number
  active_primary_shards?: number
}

export interface EsClient {
  readonly endpoint: string
  info(call?: CallOptions): Promise<EsInfo>
  health(call?: CallOptions): Promise<EsHealth>
  /**
   * 读索引的字段映射。
   *
   * 自更新用它做**只读体检**：新版本的模板要求哪些字段、当前索引有没有。
   * 返回 `{ 索引名: properties }`；索引不存在时 ES 报 404，由调用方决定怎么处理。
   */
  getMapping(indexName: string, call?: CallOptions): Promise<Record<string, Record<string, unknown>>>
  /**
   * 只补字段的 `PUT _mapping`。
   *
   * 只能加字段：ES 不允许改已有字段类型，所以调用方必须先比对、遇到类型变化就拒绝。
   * 幂等——字段已存在时是空操作。
   */
  putMapping(indexName: string, properties: Record<string, unknown>, call?: CallOptions): Promise<void>
  /** 写入/覆盖一条文档（writer 凭证） */
  index(indexName: string, doc: Record<string, unknown>, options?: WriteOptions): Promise<EsWriteResult>
  get(indexName: string, id: string, call?: CallOptions): Promise<EsGetResult>
  /** 局部更新（partial doc），writer 凭证 */
  /** 脚本更新（热度回写用：`hit_count += 1` 必须原子，读-改-写会丢并发更新） */
  updateScript(
    indexName: string,
    id: string,
    script: { source: string; params?: Record<string, unknown> },
    options?: WriteOptions & CallOptions,
  ): Promise<EsWriteResult>
  update(
    indexName: string,
    id: string,
    doc: Record<string, unknown>,
    options?: WriteOptions & CallOptions,
  ): Promise<EsWriteResult>
  /**
   * 删除一条文档（阶段 38 的并发去重补偿用）。
   *
   * 只服务一个场景：写入后按 `content_sha256` 复核，发现自己不是最早那条 → 删自己。
   * 404 走 `kind: 'not_found'`，由调用方决定是否算作「已经删过」。
   */
  delete(
    indexName: string,
    id: string,
    options?: WriteOptions & CallOptions,
  ): Promise<EsWriteResult>
  /** 检索；body 由 `es/dsl.ts` 组装，这里只负责收发 */
  search(indexName: string, body: Record<string, unknown>, call?: CallOptions): Promise<EsSearchResult>
  /**
   * 阶段 20：一次 HTTP 打多个查询（`_msearch`）。
   *
   * 用途是把「personal 的 bm25+knn、team 的 bm25+knn」四次往返压成两次（每个索引一次），
   * 语义与逐条 `search` **完全等价**——同样先过滤再打分，同样返回 `_id/_score/_source`。
   * 任一子查询报错就整体抛（与逐条版「任一路 ES 出错就明确失败」一致）。
   */
  msearch(requests: readonly MsearchRequest[], call?: CallOptions): Promise<EsSearchResult[]>
  /**
   * 阶段 20：批量脚本更新（命中回写）。
   *
   * **部分失败不抛**：返回每条的结果，让调用方自己决定记多少日志——回写是观测通道，
   * 坏一条不影响其余，也不该让整次检索失败。只有传输层/整体 HTTP 失败才抛。
   */
  bulkUpdateScript(items: readonly BulkScriptUpdate[], call?: CallOptions): Promise<BulkScriptResult[]>
}

interface RawSearchHit {
  _id?: unknown
  _score?: unknown
  _source?: unknown
}

interface RawSearchResponse {
  took?: unknown
  hits?: {
    total?: unknown
    hits?: unknown
  }
  /** 阶段 29：原样透传给上层（需要按聚合做统计的调用方用） */
  aggregations?: Record<string, unknown>
}

interface RawErrorResponse {
  error?: { type?: unknown; reason?: unknown; root_cause?: unknown }
}

/** 解析「1200」或「{value:1200,relation:'eq'}」两种 total 形态 */
function normalizeTotal(total: unknown): number {
  if (typeof total === 'number') return total
  if (total && typeof total === 'object' && typeof (total as { value?: unknown }).value === 'number') {
    return (total as { value: number }).value
  }
  return 0
}

/** 从 ES 错误体里取 type / reason（取不到就当没有，不要抛二次错误） */
function parseEsErrorBody(text: string): { esType?: string; reason?: string } {
  try {
    const parsed = JSON.parse(text) as RawErrorResponse
    const error = parsed?.error
    if (!error || typeof error !== 'object') return {}
    const esType = typeof error.type === 'string' ? error.type : undefined
    let reason = typeof error.reason === 'string' ? error.reason : undefined
    if (!reason && Array.isArray(error.root_cause) && error.root_cause.length > 0) {
      const first = error.root_cause[0] as { reason?: unknown }
      reason = typeof first?.reason === 'string' ? first.reason : undefined
    }
    return { esType, reason }
  } catch {
    return {}
  }
}

function kindFromStatus(status: number): EsErrorKind {
  if (status === 401) return 'auth'
  if (status === 403) return 'permission'
  if (status === 404) return 'not_found'
  if (status === 409) return 'conflict'
  if (status === 429) return 'rate_limited'
  if (status === 400 || status === 413 || status === 422) return 'bad_request'
  return 'server'
}

/** 连接层异常的分类：证书问题单列（自签 CA 是本项目最常见的一类失败） */
function classifyTransportError(err: unknown, what: string): EsError {
  const e = err as NodeJS.ErrnoException
  const code = typeof e?.code === 'string' ? e.code : ''
  const text = typeof e?.message === 'string' ? e.message : String(err)
  // 取消必须单独分类：落进 network 会提示「ES 不可达」，把「我们自己取消了」误报成故障
  if (code === 'ABORT_ERR' || /aborted|AbortError/i.test(`${code} ${text}`)) {
    return new EsError(`${what} → 调用方取消`, { kind: 'aborted', cause: err })
  }
  if (/CERT|TLS|SSL|ALTNAME|SELF_SIGNED|UNABLE_TO_VERIFY|ERR_TLS/i.test(code) || /certificate|TLS|SSL/i.test(text)) {
    return new EsError(`${what} → TLS 校验失败：${code || text}`, { kind: 'tls', cause: err })
  }
  return new EsError(`${what} → 连接失败：${code || text}`, { kind: 'network', cause: err })
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * 建客户端。配置非法在这里就抛（插件加载期 fail-fast，而不是第一次写记忆才炸）。
 */
export function createEsClient(config: EsClientConfig): EsClient {
  let baseUrl: URL
  try {
    baseUrl = new URL(config.url)
  } catch {
    throw new EsError(`es.url 不是合法 URL：${config.url}`, { kind: 'config' })
  }
  if (baseUrl.protocol !== 'https:' && baseUrl.protocol !== 'http:') {
    throw new EsError(`es.url 只支持 http/https：${baseUrl.protocol}`, { kind: 'config' })
  }
  if (baseUrl.username || baseUrl.password) {
    throw new EsError('es.url 里不要内嵌用户名密码（会出现在错误信息里），改用 identity.*', {
      kind: 'config',
    })
  }
  if (config.resolveAuth === undefined && (!config.username || !config.password)) {
    throw new EsError('identity 用户名或密码为空：拒绝建立 ES 客户端（或配置 identity.*Ref 凭据引用）', { kind: 'config' })
  }
  const timeoutMs = config.requestTimeoutMs ?? DEFAULT_TIMEOUT_MS
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new EsError(`es.requestTimeoutMs 非法：${String(config.requestTimeoutMs)}`, { kind: 'config' })
  }

  // 一次读入、常驻内存：证书轮换后需要重启插件才知道（写进文档）
  // 配置留空 = 自动找（见 resolveCaCertPath）：发行包里没有「仓库相对路径」可依赖。
  //
  // ⚠️ **只有 https 才解析 CA**：http 端点（测试里的 fake ES、反代后的明文入口）
  // 根本不用证书，却会因为「找不到文件」在构造客户端时就抛错 —— 2026-11-06 在 CI 上
  // 全量单测因此成片失败（本地有 deploy/es/certs 才没暴露）。
  const isTls = baseUrl.protocol === 'https:'
  const caCertPath = isTls ? resolveCaCertPath(config.caCertPath) : ''
  let caPem: Buffer | undefined
  if (caCertPath !== '') {
    try {
      caPem = readFileSync(caCertPath)
    } catch (err) {
      throw new EsError(
        `读不到 CA 证书：${caCertPath}（自签 ES 必须给它；`
        + '发行包跑 ./es/setup.sh 会生成，已有 CA 就显式写进 es.caCertPath）',
        { kind: 'config', cause: err },
      )
    }
  }

  const buildAuthHeader = (username: string, password: string): string =>
    `Basic ${Buffer.from(`${username}:${password}`, 'utf8').toString('base64')}`
  const staticAuthHeader =
    config.username && config.password ? buildAuthHeader(config.username, config.password) : ''
  /** 阶段 53.2：每次请求现解析凭据（有 resolveAuth 时）；没配置时抛 config 错，不静默匿名 */
  const resolveAuthHeader = async (): Promise<string> => {
    if (config.resolveAuth === undefined) return staticAuthHeader
    const auth = await config.resolveAuth()
    if (auth === undefined || !auth.username || !auth.password) {
      throw new EsError('ES 凭据未配置或解析为空（检查 identity.*Ref 与凭据存储）', { kind: 'config' })
    }
    return buildAuthHeader(auth.username, auth.password)
  }
  const transport = baseUrl.protocol === 'https:' ? httpsRequest : httpRequest

  /**
   * 阶段 20：显式 keepAlive 连接池。
   *
   * 进程内每次检索要发 2~4 个请求，之前走全局 agent（Node 19+ 默认 keepAlive，
   * 但 `maxSockets` 是 Infinity、空闲 5s 就关）。显式给一个有上限的池子有两个好处：
   *  · 同一批检索复用连接，省 TLS 握手（自签 CA 握手比明文贵）；
   *  · 并发封顶 16，避免一次「四路召回 + 批量回写」把 fd 打满。
   *
   * 不 destroy：池子随进程退出释放；插件热重载会重建客户端，旧 agent 的空闲连接
   * 在 keepAliveMsecs 后自然关闭（每个 agent 至多 16 个 socket，可接受）。
   */
  const agent =
    baseUrl.protocol === 'https:'
      ? new HttpsAgent({ keepAlive: true, keepAliveMsecs: 1_000, maxSockets: 16 })
      : new HttpAgent({ keepAlive: true, keepAliveMsecs: 1_000, maxSockets: 16 })

  /** 发一次请求；不做重试与语义解释。`rawBody` 用于 NDJSON（`_msearch`） */
  async function once(
    method: string,
    path: string,
    payload: unknown,
    signal?: AbortSignal,
    rawBody = false,
  ): Promise<{ status: number; text: string }> {
    // 凭据解析放在每个请求前：轮换后下一个请求就用新值；解析失败按 config 错直接抛
    const authorization = await resolveAuthHeader()
    const target = new URL(path, baseUrl)
    const shown = `${method} ${target.pathname}${target.search}`
    const body =
      payload === undefined
        ? undefined
        : Buffer.from(rawBody ? String(payload) : JSON.stringify(payload), 'utf8')
    const headers: Record<string, string | number> = {
      authorization,
      accept: 'application/json',
    }
    if (body) {
      headers['content-type'] = rawBody ? 'application/x-ndjson' : 'application/json'
      headers['content-length'] = body.byteLength
    }

    return new Promise((resolve, reject) => {
      const req = transport(
        target,
        // signal 交给 http.request：中止时它会 destroy 请求并以 AbortError 走 error 事件
        { method, headers, ca: caPem, signal, agent },
        (res) => {
          const chunks: Buffer[] = []
          res.on('data', (chunk: Buffer) => chunks.push(chunk))
          res.on('end', () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }))
          res.on('error', (err) => reject(classifyTransportError(err, shown)))
        },
      )
      req.setTimeout(timeoutMs, () => {
        req.destroy(new EsError(`${shown} → 超时（${timeoutMs}ms）`, { kind: 'timeout' }))
      })
      req.on('error', (err) => {
        reject(err instanceof EsError ? err : classifyTransportError(err, shown))
      })
      if (body) req.write(body)
      req.end()
    })
  }

  /** 把 2xx/非 2xx 都翻译成「返回值或 EsError」 */
  function interpret<T>(method: string, path: string, status: number, text: string): T {
    if (status >= 200 && status < 300) {
      if (text.trim() === '') return {} as T
      try {
        return JSON.parse(text) as T
      } catch (err) {
        throw new EsError(`${method} ${path} → 响应不是 JSON（HTTP ${status}）`, { kind: 'protocol', cause: err })
      }
    }
    const { esType, reason } = parseEsErrorBody(text)
    const kind = kindFromStatus(status)
    const detail = [esType ? `(${esType})` : '', reason ?? text.slice(0, 200)].filter(Boolean).join(' ')
    throw new EsError(`${method} ${path} → HTTP ${status} ${detail}`.trim(), { kind, status, esType })
  }

  /** 统一入口：只在 409 / 429 上重试一次（各一次，不是“无限”） */
  async function request<T>(
    method: string,
    path: string,
    payload?: unknown,
    signal?: AbortSignal,
    rawBody = false,
  ): Promise<T> {
    let attempt = 0
    for (;;) {
      attempt += 1
      try {
        const { status, text } = await once(method, path, payload, signal, rawBody)
        return interpret<T>(method, path, status, text)
      } catch (err) {
        const failure = err instanceof EsError ? err : new EsError(String(err), { kind: 'protocol', cause: err })
        const delay = RETRY_DELAY_MS[failure.kind]
        if (delay === undefined || attempt > 1) {
          failure.attempts = attempt
          throw failure
        }
        await sleep(delay)
      }
    }
  }

  const enc = encodeURIComponent

  /**
   * 写请求的查询参数：refresh + 乐观锁。
   *
   * `if_seq_no` 与 `if_primary_term` **必须成对**（ES 硬要求，只给一个会 400）；
   * 调用方只给半个时这里直接忽略，宁可退化成「不加锁」也不发一个必然失败的请求。
   */
  function writeQuery(options: {
    refresh?: 'true' | 'wait_for'
    ifSeqNo?: number
    ifPrimaryTerm?: number
  }): string {
    const parts: string[] = []
    if (options.refresh) parts.push(`refresh=${options.refresh}`)
    if (options.ifSeqNo !== undefined && options.ifPrimaryTerm !== undefined) {
      parts.push(`if_seq_no=${options.ifSeqNo}`)
      parts.push(`if_primary_term=${options.ifPrimaryTerm}`)
    }
    return parts.length === 0 ? '' : `?${parts.join('&')}`
  }

  return {
    endpoint: `${baseUrl.origin}`,

    async info(call: CallOptions = {}) {
      return await request<EsInfo>('GET', '/', undefined, call.signal)
    },

    async health(call: CallOptions = {}) {
      return await request<EsHealth>('GET', '/_cluster/health', undefined, call.signal)
    },

    async getMapping(indexName, call: CallOptions = {}) {
      const raw = await request<Record<string, { mappings?: { properties?: unknown } }>>(
        'GET',
        `/${enc(indexName)}/_mapping`,
        undefined,
        call.signal,
      )
      const out: Record<string, Record<string, unknown>> = {}
      for (const [name, body] of Object.entries(raw)) {
        const props = body?.mappings?.properties
        // 新索引还没写文档时 properties 可能是空对象，也可能是 undefined——都当「没有字段」
        out[name] = props !== null && typeof props === 'object'
          ? (props as Record<string, unknown>)
          : {}
      }
      return out
    },

    async putMapping(indexName, properties, call: CallOptions = {}) {
      // 不做 2xx 之外的容错：只在「确认是纯新增字段」时才调用，失败就该整轮中止
      await request<unknown>('PUT', `/${enc(indexName)}/_mapping`, { properties }, call.signal)
    },

    async index(indexName, doc, options = {}) {
      const query: string[] = []
      if (options.refresh) query.push(`refresh=${options.refresh}`)
      if (options.opType === 'create') query.push('op_type=create')
      // 乐观锁只在显式给 id 时有意义：无 id 是新建文档，没有「上一版」可比
      if (options.id !== undefined && options.ifSeqNo !== undefined && options.ifPrimaryTerm !== undefined) {
        query.push(`if_seq_no=${options.ifSeqNo}`)
        query.push(`if_primary_term=${options.ifPrimaryTerm}`)
      }
      const suffix = query.length > 0 ? `?${query.join('&')}` : ''
      const path =
        options.id === undefined
          ? `/${enc(indexName)}/_doc${suffix}`
          : `/${enc(indexName)}/_doc/${enc(options.id)}${suffix}`
      const method = options.id === undefined ? 'POST' : 'PUT'
      const raw = await request<{ _id?: unknown; result?: unknown }>(method, path, doc, options.signal)
      return {
        id: typeof raw._id === 'string' ? raw._id : (options.id ?? ''),
        result: typeof raw.result === 'string' ? raw.result : 'updated',
        status: 200,
      }
    },

    async get(indexName, id, call: CallOptions = {}) {
      const raw = await request<{
        _id?: unknown
        _index?: unknown
        _source?: unknown
        _seq_no?: unknown
        _primary_term?: unknown
      }>(
        'GET',
        `/${enc(indexName)}/_doc/${enc(id)}`,
        undefined,
        call.signal,
      )
      return {
        id: typeof raw._id === 'string' ? raw._id : id,
        index: typeof raw._index === 'string' ? raw._index : indexName,
        source: (raw._source ?? {}) as Record<string, unknown>,
        // 阶段 45：把并发令牌原样带走，写回时作为 ifSeqNo/ifPrimaryTerm 传回
        ...(typeof raw._seq_no === 'number' ? { seqNo: raw._seq_no } : {}),
        ...(typeof raw._primary_term === 'number' ? { primaryTerm: raw._primary_term } : {}),
      }
    },

    async updateScript(indexName, id, script, options = {}) {
      const raw = await request<{ _id?: unknown; result?: unknown }>(
        'POST',
        `/${enc(indexName)}/_update/${enc(id)}${writeQuery(options)}`,
        { script: { lang: 'painless', source: script.source, params: script.params ?? {} } },
        options.signal,
      )
      return {
        id: typeof raw._id === 'string' ? raw._id : id,
        result: typeof raw.result === 'string' ? raw.result : 'updated',
        status: 200,
      }
    },

    async update(indexName, id, doc, options = {}) {
      const raw = await request<{ _id?: unknown; result?: unknown }>(
        'POST',
        `/${enc(indexName)}/_update/${enc(id)}${writeQuery(options)}`,
        { doc },
        options.signal,
      )
      return {
        id: typeof raw._id === 'string' ? raw._id : id,
        result: typeof raw.result === 'string' ? raw.result : 'updated',
        status: 200,
      }
    },

    async delete(indexName, id, options = {}) {
      const raw = await request<{ _id?: unknown; result?: unknown }>(
        'DELETE',
        `/${enc(indexName)}/_doc/${enc(id)}${writeQuery(options)}`,
        undefined,
        options.signal,
      )
      return {
        id: typeof raw._id === 'string' ? raw._id : id,
        result: typeof raw.result === 'string' ? raw.result : 'deleted',
        status: 200,
      }
    },

    async search(indexName, body, call: CallOptions = {}) {
      const raw = await request<RawSearchResponse>('POST', `/${enc(indexName)}/_search`, body, call.signal)
      return {
        took: typeof raw.took === 'number' ? raw.took : 0,
        total: normalizeTotal(raw.hits?.total),
        hits: mapRawHits(raw.hits?.hits),
        ...(raw.aggregations === undefined ? {} : { aggregations: raw.aggregations }),
      }
    },

    async msearch(requests, call: CallOptions = {}) {
      if (requests.length === 0) return []
      // NDJSON：每两条一组（header + 查询体），**末尾必须有换行**，否则 ES 报解析错
      const ndjson =
        requests.map((item) => `${JSON.stringify({ index: item.index })}\n${JSON.stringify(item.body)}`).join('\n')
        + '\n'
      const raw = await request<RawMsearchResponse>('POST', '/_msearch', ndjson, call.signal, true)
      const responses = Array.isArray(raw.responses) ? raw.responses : []
      if (responses.length !== requests.length) {
        // 条数对不上就整体失败：错位合并会让 personal 的分数算进 team（比报错难查得多）
        throw new EsError(
          `POST /_msearch → 响应 ${responses.length} 条，与请求 ${requests.length} 条不一致`,
          { kind: 'protocol' },
        )
      }
      return responses.map((item, index) => {
        if (item.error !== undefined) {
          const type = typeof item.error.type === 'string' ? item.error.type : ''
          const reason = typeof item.error.reason === 'string' ? item.error.reason : '未知错误'
          throw new EsError(
            `msearch[${index}] (${requests[index]!.index}) → ${[type, reason].filter(Boolean).join(' ')}`,
            { kind: kindFromStatus(item.status ?? 500), status: item.status, esType: type || undefined },
          )
        }
        return {
          took: typeof item.took === 'number' ? item.took : 0,
          total: normalizeTotal(item.hits?.total),
          hits: mapRawHits(item.hits?.hits),
        }
      })
    },

    async bulkUpdateScript(items, call: CallOptions = {}) {
      if (items.length === 0) return []
      // `_bulk` 的 NDJSON：每条两行（action + payload），末尾必须有换行
      const ndjson =
        items
          .map(
            (item) =>
              `${JSON.stringify({ update: { _index: item.index, _id: item.id } })}\n${JSON.stringify({ script: item.script })}`,
          )
          .join('\n') + '\n'
      const raw = await request<RawBulkResponse>('POST', '/_bulk', ndjson, call.signal, true)
      const rawItems = Array.isArray(raw.items) ? raw.items : []
      // 顺序与请求严格一致；缺条目按失败算（不猜「大概是成功」）
      return items.map((item, index) => {
        const entry = rawItems[index]?.update
        const status = typeof entry?.status === 'number' ? entry.status : 0
        const ok = status >= 200 && status < 300
        const reason = typeof entry?.error?.reason === 'string' ? entry.error.reason : undefined
        return {
          index: item.index,
          id: item.id,
          ok,
          status,
          ...(ok || reason === undefined ? {} : { error: reason }),
        }
      })
    },
  }
}

/** `_search` 与 `_msearch` 共用的命中归一：两处必须一致，否则合并分数会漂 */
function mapRawHits(raw: unknown): Hit[] {
  const rawHits = Array.isArray(raw) ? (raw as RawSearchHit[]) : []
  return rawHits.map((hit) => ({
    id: typeof hit._id === 'string' ? hit._id : '',
    score: typeof hit._score === 'number' ? hit._score : 0,
    source: (hit._source ?? {}) as Record<string, unknown>,
  }))
}
