/**
 * 宿主半边：给面板开一个只读 HTTP API（P1：概览 + 记忆浏览）。
 *
 * 三个决定：
 *  1. **走 `webServer.register` 的 prefix 路由**，不用 typert remote：官方 remote 需要
 *     `dsh-typert-generator` 生成的描述符，本机没装那个包。路由前缀 `/memory-es/api`。
 *  2. **不开新的安全口子**：这台实例的登录门禁是全局且先于路由的（实测连不存在的路径也 302 到
 *     `/auth/`），所以自定义路由同样要登录态。
 *  3. **配置只有一份**：从 `configEditor` 按 entry id 读 `dsh-memory-es` 这一行的合并配置，
 *     不在面板里重复维护 ES 地址与身份。凭证只在宿主进程内存里用，绝不回传浏览器。
 *
 * P1 只读：`GET /memory-es/api/overview` 与 `GET /memory-es/api/memories`。
 * 审计索引不在插件配置里（名字硬编码 `memory_audit`），且 reader 身份没有它的读权限，
 * 所以概览里的审计计数先留空（null），等 P3 用整理身份补。
 */
import { appendFileSync, closeSync, copyFileSync, createReadStream, existsSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, extname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { cliAvailable, runCli, summarize } from './cliRunner.js'
import { createReadClient } from './es.js'

const ROUTE = '/memory-es/api'
const ENTRY_ID = 'dsh-memory-es'
const AUDIT_INDEX = 'memory_audit'

/**
 * 面板版本：读包根的 `package.json`（合并成一个包后版本号只有一处）。
 * 浏览器读不到文件系统，所以由 `/overview` 把版本回传给前端显示——
 * 页面上的版本号因此一定是「服务端真正加载的那份」，而不是 bundle 里过期的字符串。
 */
function readPanelVersion() {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    return typeof pkg.version === 'string' && pkg.version.trim() !== '' ? pkg.version.trim() : 'unknown'
  } catch {
    return 'unknown'
  }
}

// 启动日志用一次（那时读到的就是本次加载的版本）；
// 但 /overview 每次请求都现读——升级插件后页面不该还显示旧版本号，也不必为此重启整个 dsh web。
const PANEL_VERSION = readPanelVersion()

/**
 * CA 路径解析：配置留空 = 自动找。
 *
 * 与 `src/es/http.ts` 的 `resolveCaCertPath` **同序**（面板不 import 主插件产物，
 * 两边各留一份；改一处必须改另一处）：
 *   1. `$DSH_HOME/memory-es/es/certs/ca.crt` —— es/setup.sh 的标准落点
 *   2. `$DSH_HOME/memory-es/ca.crt`          —— 手工拷贝的别名
 *   3. `./deploy/es/certs/ca.crt`            —— 仓库内开发
 * 都不存在时返回第 1 个（报错因此指向「应该放哪」）。
 */
function resolveCaCertPath(raw) {
  const trimmed = typeof raw === 'string' ? raw.trim() : ''
  if (trimmed !== '') return trimmed
  const home = process.env.DSH_HOME?.trim() || join(homedir(), '.dsh')
  const base = join(home, 'memory-es')
  const candidates = [join(base, 'es', 'certs', 'ca.crt'), join(base, 'ca.crt'), 'deploy/es/certs/ca.crt']
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return candidates[0]
}

/** 配置默认值与 `src/config.ts` 保持一致（只用于面板兜底，不替代插件校验） */
const DEFAULTS = {
  es: { url: 'https://127.0.0.1:9200', caCertPath: '', requestTimeoutMs: 8000 },
  index: { personalPrefix: 'personal_memory_', docPrefix: 'personal_doc_', team: 'team_knowledge' },
  identity: {
    userId: '',
    // 单账号模式（推荐）
    username: '',
    password: '',
    usernameRef: '',
    passwordRef: '',
    teamWrite: false,
    readUsername: '',
    readPassword: '',
    readUsernameRef: '',
    readPasswordRef: '',
    consolidatorUsername: 'mem-consolidator',
    consolidatorPassword: '',
    consolidatorUsernameRef: '',
    consolidatorPasswordRef: '',
  },
  embedding: { url: 'http://127.0.0.1:11434', model: 'bge-m3', dims: 1024 },
  defaults: { domain: 'general' },
  // 入库后的自动蒸馏（默认关：要花 token，用户在看板上自己打开）
  distill: { enabled: false, provider: '', model: '', timeoutMs: 30000 },
  // 阶段 9：人格内核与表情包（9.4 面板会读这两组）
  persona: { enabled: true, seed: '' },
  stickers: { enabled: true, dir: '~/.dsh/stickers', maxPerTurn: 1 },
  // 阶段 9.5 / 9.6：每日回顾与每日自动提炼
  journal: { enabled: true, at: '23:30' },
  traits: { enabled: true, at: '02:30', days: 14 },
}

/**
 * 合并继承层与 override 层。
 *
 * ⚠️ 不能只遍历 `DEFAULTS` 的键：那样**配置里有、DEFAULTS 里没有**的组会被静默丢弃。
 * 2026-10-31 就因此踩过：`persona.seed` 明明写在配置里、插件也读到了（提示词里有种子），
 * 面板却显示「seed 为空」——因为它在这一层被扔掉了。现在改成两边的键取并集。
 */
function mergeConfig(inherited, override) {
  const merged = {}
  const groups = new Set([
    ...Object.keys(DEFAULTS),
    ...Object.keys(inherited ?? {}),
    ...Object.keys(override ?? {}),
  ])
  for (const group of groups) {
    const defaults = DEFAULTS[group] ?? {}
    const base = typeof defaults === 'object' && defaults !== null ? defaults : {}
    merged[group] = { ...base, ...(inherited?.[group] ?? {}), ...(override?.[group] ?? {}) }
  }
  return merged
}

function entryLabels(item) {
  const entry = item.entry ?? {}
  return [entry.id, entry.name].filter((value) => typeof value === 'string' && value !== '')
}

/**
 * 找 `dsh-memory-es` 的配置行。
 *
 * 实测这台实例里 `configuration()` 的条目是 **bundle include 层**（id 形如
 * `include:dsh-memory-es`，`name` 为空），所以按「精确 → 后缀 → 包含」逐级匹配，
 * 并优先选真带 `es.url` 的那条（空条目会命中但没配置）。
 */
function findEntryRow(ctx) {
  const editor = ctx.get('configEditor')
  if (!editor) return { ok: false, error: 'configEditor 服务不可用（无法读取插件配置）' }
  const rows = editor.configuration()
  const matches = (item, mode) => {
    const labels = entryLabels(item)
    return labels.some((label) => {
      if (mode === 'exact') return label === ENTRY_ID
      if (mode === 'suffix') return label.endsWith(`:${ENTRY_ID}`)
      return label.includes(ENTRY_ID) && !label.includes('panel')
    })
  }

  const candidates = [
    ...rows.filter((item) => matches(item, 'exact')),
    ...rows.filter((item) => matches(item, 'suffix')),
    ...rows.filter((item) => matches(item, 'contains')),
  ]
  if (candidates.length === 0) {
    return { ok: false, error: `没有找到 ${ENTRY_ID} 的配置行（共 ${rows.length} 条）` }
  }
  // 挑第一个真的带 es.url 的（同 id 可能出现空条目）
  for (const row of candidates) {
    const merged = mergeConfig(row.inherited, row.override)
    if (merged.es.url !== '' && merged.identity.userId !== '') {
      return { ok: true, value: merged, label: entryLabels(row).join('|') }
    }
  }
  return {
    ok: false,
    error: `找到 ${candidates.length} 条候选但没有一条含完整配置（es.url/userId）；label=${entryLabels(candidates[0]).join('|')}`,
  }
}

/** 与 @deepseek-ai/dsh-credentials 的 REF_PATTERN 及 src/credentials.ts 一致 */
const CREDENTIAL_REF_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/

function credentialsServiceOf(ctx) {
  try {
    const service = typeof ctx?.get === 'function' ? ctx.get('credentials') : undefined
    return service !== null && typeof service === 'object' && typeof service.resolve === 'function' ? service : null
  } catch {
    return null
  }
}

/**
 * 阶段 53.2：解析身份字段。`ref` 非空时优先（经 ctx.credentials / 环境变量，每次请求现解析），
 * 否则回落明文；解析为空明确报错，不静默匿名。错误文案只提引用名，绝不带值。
 */
async function resolveIdentityField(ctx, plain, ref, label) {
  const refName = String(ref ?? '').trim()
  if (refName === '') return String(plain ?? '')
  if (!CREDENTIAL_REF_PATTERN.test(refName)) throw new Error(`${label} 不是合法的凭据引用名`)
  const service = credentialsServiceOf(ctx)
  let value
  if (service !== null) {
    const hit = await service.resolve(refName)
    value = hit !== undefined && hit !== null && typeof hit.value === 'string' && hit.value !== '' ? hit.value : undefined
  } else {
    const env = process.env[refName]
    value = typeof env === 'string' && env !== '' ? env : undefined
  }
  if (value === undefined) throw new Error(`${label} 的凭据引用 ${refName} 未配置或解析为空`)
  return value
}

/** 只描述「已配置/来源/掩码」，绝不返回明文（阶段 53.2 凭据体检用） */
async function describePanelCredential(ctx, plain, ref) {
  const refName = String(ref ?? '').trim()
  if (refName !== '') {
    if (!CREDENTIAL_REF_PATTERN.test(refName)) return { configured: false }
    const service = credentialsServiceOf(ctx)
    if (service !== null && typeof service.describe === 'function') {
      try {
        const info = await service.describe(refName)
        return {
          configured: info?.configured === true,
          ...(typeof info?.source === 'string' && info.source !== '' ? { source: info.source } : {}),
          ...(typeof info?.masked === 'string' && info.masked !== '' ? { masked: info.masked } : {}),
        }
      } catch {
        return { configured: false }
      }
    }
    const env = process.env[refName]
    const configured = typeof env === 'string' && env !== ''
    return { configured, ...(configured ? { source: 'env' } : {}) }
  }
  return { configured: typeof plain === 'string' ? plain.length > 0 : Boolean(plain), ...(plain ? { source: 'config' } : {}) }
}

/** 每次请求现读配置 → 配置改了面板不用重启；阶段 53.2 起为异步（凭据引用需现解析） */
async function resolveClientConfig(ctx, role = 'reader') {
  const config = findEntryRow(ctx)
  if (!config.ok) return config
  const value = config.value
  // CA 留空 = 按约定位置自动找（发行包里没有仓库相对路径可依赖），只解析一次。
  // ⚠️ **只有 https 才解析**，与 src/es/http.ts 的 isTls 判断必须一致：
  // http 端点（测试里的 fake ES、反代后的明文入口）不用证书，却会因为「找不到文件」
  // 在建客户端时就抛错 → 权限探测失败 → 面板接口一律 403。2026-11-06 CI 上就是这样。
  const isTls = String(value.es.url ?? '').startsWith('https:')
  const caCertPath = isTls ? resolveCaCertPath(value.es.caCertPath) : ''
  const identity = value.identity ?? {}
  const has = (plain, ref) => Boolean(plain) || String(ref ?? '').trim() !== ''
  // 单账号模式：一个人一个 ES 账号，个人库读写 + 团队库按 teamWrite 授权
  const singleMode = has(identity.username, identity.usernameRef) && has(identity.password, identity.passwordRef)
  const singleAuth = async () => ({
    username: await resolveIdentityField(ctx, identity.username, identity.usernameRef, 'identity.usernameRef'),
    password: await resolveIdentityField(ctx, identity.password, identity.passwordRef, 'identity.passwordRef'),
  })
  const base = { url: value.es.url, caCertPath, timeoutMs: value.es.requestTimeoutMs }

  // 个人库写身份：采纳/拒绝自己的 identity 候选只需要写自己的索引，不需要 teamWrite。
  if (role === 'personal-writer') {
    if (singleMode) {
      try {
        return { ok: true, value: { ...base, auth: await singleAuth() } }
      } catch (error) {
        return { ok: false, error: String(error?.message ?? error) }
      }
    }
    return {
      ok: false,
      error: '个人审核需要单账号身份（identity.username / password 或其 Ref）；当前是读写分离部署，面板不能替你采纳。',
    }
  }

  if (role === 'consolidator') {
    // 有单账号且声明了 teamWrite，就用它自己（它自带 mem_team_write 角色）
    if (singleMode && identity.teamWrite) {
      try {
        return { ok: true, value: { ...base, auth: await singleAuth() } }
      } catch (error) {
        return { ok: false, error: String(error?.message ?? error) }
      }
    }
    if (!has(identity.consolidatorUsername, identity.consolidatorUsernameRef) || !has(identity.consolidatorPassword, identity.consolidatorPasswordRef)) {
      return { ok: false, error: '未配置整理身份（identity.consolidatorUsername / consolidatorPassword 或其 Ref），审核动作不可用' }
    }
    try {
      return {
        ok: true,
        value: {
          ...base,
          auth: {
            username: await resolveIdentityField(ctx, identity.consolidatorUsername, identity.consolidatorUsernameRef, 'identity.consolidatorUsernameRef'),
            password: await resolveIdentityField(ctx, identity.consolidatorPassword, identity.consolidatorPasswordRef, 'identity.consolidatorPasswordRef'),
          },
        },
      }
    } catch (error) {
      return { ok: false, error: String(error?.message ?? error) }
    }
  }
  if (singleMode) {
    try {
      return { ok: true, value: { ...base, auth: await singleAuth() } }
    } catch (error) {
      return { ok: false, error: String(error?.message ?? error) }
    }
  }
  if (!has(identity.readUsername, identity.readUsernameRef) || !has(identity.readPassword, identity.readPasswordRef)) {
    return { ok: false, error: '插件配置缺少身份：要么给 identity.username/password（或其 Ref，推荐），要么给 readUsername/readPassword（或其 Ref）' }
  }
  try {
    return {
      ok: true,
      value: {
        ...base,
        auth: {
          username: await resolveIdentityField(ctx, identity.readUsername, identity.readUsernameRef, 'identity.readUsernameRef'),
          password: await resolveIdentityField(ctx, identity.readPassword, identity.readPasswordRef, 'identity.readPasswordRef'),
        },
      },
    }
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error) }
  }
}

/**
 * 阶段 53.2：给子进程 CLI 准备一份「已解析凭据」的配置副本。
 * CLI 通过临时 .env 读密码，不认识凭据引用；这里按同样的优先级（Ref 优先）把值解析出来。
 */
async function resolveCliIdentity(ctx, config) {
  const id = config.identity ?? {}
  // ⚠️ 解析失败必须抛错（不回落明文）：ref 配置了却解析为空/非法时，静默用旧明文或空串
  // 会让 CLI 拿着错误凭据去跑，报错变成「.env 缺少 MEM_*_PASSWORD」，与插件/面板口径不一致。
  const has = (plain, ref) => Boolean(plain) || String(ref ?? '').trim() !== ''
  const singleMode = has(id.username, id.usernameRef) && has(id.password, id.passwordRef)
  const identity = { ...id }
  if (singleMode) {
    // 单账号模式：CLI 只读 MEM_USERNAME/MEM_PASSWORD（遗留字段用不到，不去解析未使用的 ref）
    identity.username = await resolveIdentityField(ctx, id.username, id.usernameRef, 'identity.usernameRef')
    identity.password = await resolveIdentityField(ctx, id.password, id.passwordRef, 'identity.passwordRef')
  } else {
    // 三账号模式：CLI 用固定用户名 mem-reader-<uid>/mem-writer/mem-consolidator + 三个密码
    identity.readPassword = await resolveIdentityField(ctx, id.readPassword, id.readPasswordRef, 'identity.readPasswordRef')
    identity.writerPassword = await resolveIdentityField(ctx, id.writerPassword, id.writerPasswordRef, 'identity.writerPasswordRef')
    identity.consolidatorPassword = await resolveIdentityField(ctx, id.consolidatorPassword, id.consolidatorPasswordRef, 'identity.consolidatorPasswordRef')
  }
  return { ...config, identity }
}

function json(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

/**
 * 阶段 51：通知主插件清掉注入缓存（状态变更后旧文本不能继续被注入）。
 *
 * 面板是包的另一个入口，拿不到主插件 apply 闭包里的缓存实例；走
 * `lib/inject-runtime.js` 的模块级单例（与 update-runtime 同一做法）。
 * 测试或未构建产物里没有该文件、主插件也没加载时，按没有缓存处理（安全空操作）。
 */
async function invalidateInjectCacheForPanel(reason) {
  try {
    const runtime = await import('../lib/inject-runtime.js')
    runtime.invalidateInjectCache?.(`panel:${reason}`)
  } catch {
    /* 没有构建产物或主插件没启用自动召回时，本来就没有注入缓存可清 */
  }
}

const num = (value) => (typeof value === 'number' ? value : 0)
const str = (value) => (typeof value === 'string' ? value : '')

function indexNames(config) {
  return {
    personal: `${config.index.personalPrefix}${config.identity.userId}`,
    docs: `${config.index.docPrefix ?? 'personal_doc_'}${config.identity.userId}`,
    team: config.index.team,
    audit: AUDIT_INDEX,
    personalAudit: `${config.index.auditPrefix ?? 'personal_audit_'}${config.identity.userId}`,
    // ⚠️ 面板拿到的是「配置行里显式写了什么」，不是 schema 合并后的默认值：
    // 没写的键一律 undefined（2026-11-01 自检因此拼出 `undefinedxqh`，ES 直接 403）。
    // 每个可选前缀都必须带兜底，别指望默认值在这里存在。
    searchLog: `${config.index.searchLogPrefix ?? 'search_log_'}${config.identity.userId}`,
  }
}

/**
 * 免登录只允许「精确的素材路径 + GET」。
 *
 * 2026-11-28 审计修复：原来用 `req.url.includes('/skin-asset')` 判断，
 * 而 req.url 含查询串 —— `GET /memory-es/api/memories?x=/skin-asset` 能整段跳过
 * admitRequest（实测无凭据拿回真实数据、POST 打到业务层），等于记忆库对外裸奔。
 * 现在按 handle() 同一套规则解析 pathname 再比，且只放行 GET。
 */
function isPublicAssetRequest(rawUrl, method) {
  if ((method ?? 'GET').toUpperCase() !== 'GET') return false
  let pathname
  try {
    pathname = new URL(rawUrl ?? '/', 'http://localhost').pathname
  } catch {
    return false
  }
  const rel = pathname.startsWith(ROUTE) ? pathname.slice(ROUTE.length) || '/' : pathname
  return rel === '/skin-asset'
}

/**
 * 阶段 52.1：面板 prefix 路由的路由级鉴权选择器（DSH 0.3.0-rc.2 起可用）。
 *
 * 宿主在进入 handler 之前按这个选择器走自己的授权链：`anonymous` 放行、
 * `required` 要求已登录 Peer（未登录 401 / 跨域 403 / 准入服务不可用 503，
 * 与宿主 `/api` 路由同一把尺子）。这样面板不再依赖 `connection` /
 * `connection.authentication` 两个服务键——0.4.0-alpha.1 起它们改名，
 * 旧写法会被后续 breaking 发布移除。只有「精确素材路径 + GET」匿名，其余一律 required。
 */
function memoryEsRouteAuth(request) {
  // 缺 method 时按「未知」处理（不是 GET），确保失败关闭而不是误放行素材路径
  const method = typeof request?.method === 'string' ? request.method : ''
  let rawUrl = '/'
  if (request?.url instanceof URL) rawUrl = `${request.url.pathname}${request.url.search}`
  else if (typeof request?.url === 'string') rawUrl = request.url
  return isPublicAssetRequest(rawUrl, method) ? 'anonymous' : 'required'
}

/**
 * 解析导出目录并校验它仍在镜像目录内；越界返回 null。
 *
 * 2026-11-28 审计修复：原来用 `dir.startsWith(MIRROR_DIR + '/')` 比对字符串，
 * `${MIRROR_DIR}/../../任意目录` 能通过。先 resolve 成绝对路径再比，
 * `..` 与重复分隔符都骗不过去；输出名仍由调用方 basename 处理。
 */
function resolveExportDir(requested) {
  const mirrorRoot = resolve(MIRROR_DIR)
  const raw = typeof requested === 'string' ? requested.trim() : ''
  const dir = raw === '' ? mirrorRoot : resolve(raw)
  if (dir !== mirrorRoot && !dir.startsWith(mirrorRoot + sep)) return null
  return dir
}

/**
 * 把改动写进 configEditor 要求的"完整 raw config"里：两层浅拷贝，只覆盖白名单路径。
 * `resolved` 是校验阶段算好的值（类型已按字段定义转换），这里**绝不再次 String()**——
 * 2026-10-26 的线上报错就是这么来的：写盘处 String(true) → "true" → schemastery 拒。
 */
function applyConfigChanges(current, changes, resolved) {
  const next = {}
  for (const [group, groupValue] of Object.entries(current ?? {})) {
    next[group] = groupValue && typeof groupValue === 'object' ? { ...groupValue } : groupValue
  }
  for (const change of changes) {
    // 任意深度：以前只 split 出两级，`persona.discipline.extra` 会被写成
    // `persona['discipline.extra']` 这种错键——配置不报错、功能静默失效（2026-11-20 踩到）。
    const path = change.key.split('.')
    let cursor = next
    for (let i = 0; i < path.length - 1; i += 1) {
      const key = path[i]
      const existing = cursor[key]
      // 逐层浅拷贝：不修改传进来的 current，也保住同级其它键
      cursor[key] = existing && typeof existing === 'object' ? { ...existing } : {}
      cursor = cursor[key]
    }
    cursor[path[path.length - 1]] = resolved.get(change.key)
  }
  return next
}

/**
 * 字段定义（EDITABLE）是类型的唯一权威：客户端可能缓存了旧 JS，把复选框当文本框发字符串过来，
 * 也可能干脆不传 type。按「服务端声明」转换，旧客户端就不会把布尔写成 "true"。
 */
function fieldTypeOf(key) {
  const field = EDITABLE.find((item) => item.path.join('.') === key)
  return field ? field.type : undefined
}

/** 阶段 53.1：本次配置写入是否还需要重启/重建插件（全部是 volatile 热字段才不需要） */
function configWriteNeedsRestart(changes) {
  return !changes.every(
    (change) => EDITABLE.find((field) => field.path.join('.') === change.key)?.volatile === true,
  )
}

/**
 * 把面板提交的字符串/布尔统一成配置里该有的类型。
 * 前端复选框传 true/false，输入框传字符串——这里一次收敛，别在写路径上散落类型判断。
 */
function coerceFieldValue(change) {
  const type = fieldTypeOf(change.key) ?? change.type
  if (type === 'number') return Number(change.value)
  if (type === 'boolean') {
    const v = change.value
    return v === true || v === 'true' || v === 1 || v === '1' || v === 'on'
  }
  return String(change.value)
}

/** 能否审核 = 有团队库写权限：单账号 + teamWrite，或旧的整理身份 */
function canReviewTeam(identity) {
  const has = (plain, ref) => Boolean(plain) || (typeof ref === 'string' && ref.trim() !== '')
  if (has(identity?.username, identity?.usernameRef) && has(identity?.password, identity?.passwordRef) && identity?.teamWrite) return true
  return has(identity?.consolidatorUsername, identity?.consolidatorUsernameRef)
    && has(identity?.consolidatorPassword, identity?.consolidatorPasswordRef)
}

/**
 * 维护类接口的统一门禁（2026-10-29 收拢）：整理任务、导出镜像、镜像预览只有管理员能用。
 *
 * 为什么必须在后端做：前端只是把按钮置灰，接口一直是裸的——普通成员绕过 UI 直接 POST，
 * 整理会真的跑一轮（读自己的个人库、算 embedding，写团队库时靠 ES 403 才失败）。
 * 判据与审核台一致（canReviewTeam）；失败直接写 403 并返回 null。
 */
function requireAdmin(ctx, res) {
  const configRow = findEntryRow(ctx)
  if (!configRow.ok) {
    json(res, 503, { ok: false, error: configRow.error })
    return null
  }
  if (!canReviewTeam(configRow.value.identity)) {
    // 文案要写真实判据：canReviewTeam 看的是 identity.teamWrite 或 consolidator 凭据，
    // 与 mem_admin 这个角色名无关。写错会让人照错方向查（2026-11-12 实测踩过：
    // 成员切不了人格，误以为是「没 mem_admin 角色」，真因是 teamWrite=false）。
    json(res, 403, {
      ok: false,
      error: '只有团队管理员可以使用维护功能（判据：identity.teamWrite=true，或配 consolidatorUsername/Password）',
    })
    return null
  }
  return configRow.value
}

/**
 * 「本人本机就能改」的那类操作（目前只有人格切换/恢复）的守卫。
 *
 * 人格**不是团队维护能力**：写入面被白名单锁死（persona.seed / persona.enabled /
 * stickers.dir 三个键），目标只能是 persona/presets 里存在的预设，效果是这个容器
 * 自己的提示词与贴图目录——碰不到任何人的记忆数据，也不改共享索引。
 *
 * 所以不要求 mem_admin。2026-11-12 实测：成员账号只有 mem_personal_rw_<uid>，
 * 按 requireAdmin 守的结果是「人格页能打开、点切换恒 403」，成员完全用不了。
 * 保留的最小前提只剩「配置行可读」——读不到就没有可写的目标。
 */
function requireLocalWrite(ctx, res) {
  const configRow = findEntryRow(ctx)
  if (!configRow.ok) {
    json(res, 503, { ok: false, error: configRow.error })
    return null
  }
  return configRow.value
}

/**
 * 用户 id 白名单。索引名由 `personal_memory_<uid>` 拼出来，必须挡住 `*` `?` `../`
 * 这类会改变搜索范围的字符——否则管理员传 `user=*` 就等价于跨所有索引扫一遍。
 */
const USER_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/
function normalizeUserId(value) {
  const userId = str(value).trim()
  if (userId === '') return null
  return USER_ID_PATTERN.test(userId) ? userId : null
}

/** 待裁决口径（概览计数与审核台队列共用，防止两处漂移） */
function pendingQuery() {
  return { bool: { filter: [{ term: { review_state: 'pending' } }, { term: { status: 'active' } }] } }
}

/** 团队库的审核过滤：默认只列可检索的；`includePending=1` 才把待裁决也列出来 */
function teamReviewFilter(includePending) {
  return includePending
    ? { terms: { review_state: ['auto', 'approved', 'pending'] } }
    : { terms: { review_state: ['auto', 'approved'] } }
}

function projectHit(hit, scope) {
  const source = hit._source ?? {}
  return {
    scope,
    // id 给人看（memory_id/doc_id），esId 是真正的 ES 主键：写操作必须用后者。
    // 两者可能不一致（例如同 doc_id 的两条不同文档），2026-10-25 写自检就因此打错过文档。
    esId: hit._id,
    id: str(source.memory_id) || str(source.doc_id) || hit._id,
    content: str(source.content),
    domain: str(source.domain),
    memoryType: str(source.memory_type),
    status: str(source.status),
    reviewState: scope === 'team' ? str(source.review_state) : '',
    updatedAt: str(source.updated_at),
    // 团队条目没有 created_at：它记的是 source_created_at（个人原条目的创建时间）；
    // 原来直接回落 promoted_at，语义变成「什么时候晋升的」（2026-11-02 评审修正）
    createdAt: str(source.created_at || source.source_created_at || source.promoted_at),
    topicKey: str(source.topic_key),
    sourceUser: str(source.source_user),
    sourceMemoryId: str(source.source_memory_id),
    promoteState: str(source.promote_state),
    // 阶段 9：写入来源戳与隔离原因（隔离条目靠这两格在面板上审）
    origin: str(source.origin),
    quarantineReason: str(source.quarantine_reason),
    // 阶段 11 批 B：👍/👎 计数（缺失按 0；0 是真实值，不是「没数据」）
    confirmedUse: num(source.confirmed_use),
    corrections: num(source.corrections),
    feedbackAt: str(source.feedback_at),
    // 命中理由：`score` 是 BM25 分（只在搜索时有），`highlights` 是「哪几个字段、命中了什么」
    score: typeof hit._score === 'number' ? Math.round(hit._score * 100) / 100 : undefined,
    highlights: projectHighlights(hit.highlight),
  }
}

/**
 * 把 ES 的 highlight 压成前端能直接渲染的形状。
 *
 * 片段里命中的词用 \u0001/\u0002 包着（不用 <mark>）——这样前端可以自己切分、
 * 用自己的元素渲染，避免把记忆内容当 HTML 塞进页面（记忆正文里可能出现任何字符）。
 */
function projectHighlights(highlight) {
  if (highlight === null || typeof highlight !== 'object') return []
  const out = []
  for (const [field, fragments] of Object.entries(highlight)) {
    if (!Array.isArray(fragments) || fragments.length === 0) continue
    const text = String(fragments[0])
    if (text === '') continue
    out.push({ field, text })
  }
  return out
}

/**
 * 读 `related`：`[{id, weight}]`，容忍脏数据（和 src/edges.ts 的 readEdges 同口径）。
 *
 * ⚠️ `related` 的 mapping 是 `{"type":"object","enabled":false}` —— **不参与索引**，
 * 只能用 `_source` 读回来。`exists: {field:'related'}` 这类查询永远返回 0，
 * 2026-11-01 就因此误判过「全库没有边」，实际个人库 296/310 条都有。
 */
function readRelated(raw) {
  if (!Array.isArray(raw)) return []
  const out = []
  for (const item of raw) {
    if (item === null || typeof item !== 'object') continue
    const id = str(item.id).trim()
    const weight = typeof item.weight === 'number' ? item.weight : Number.NaN
    if (id === '' || !Number.isFinite(weight)) continue
    out.push({ id, weight })
  }
  return out
}

/**
 * 星图构图（纯函数，便于单测）。
 *
 * 输入是「已取到的原始节点 + 单向边」，输出可直接交给前端画：
 *  1. 边去重：A→B 与 B→A 是同一条，权重取大；
 *  2. **度数上限**：每个节点只留权重最高的 maxDegree 条。不加这个上限，
 *     库一大就成了毛球（文档 8.4 的「防毛球天花板」）；
 *  3. 节点上限：按「度数 → 新鲜度」排序取前 limit，孤立点自然沉底；
 *  4. 成边时两端必须都在保留集合里，否则丢弃；
 *  5. 分团按 `domain`：P0 用现成领域标签，不做聚类（留到 P1）。
 */
function buildGraph(nodeList, edgeList, options = {}) {
  const limit = Number.isInteger(options.limit) ? options.limit : 300
  const maxDegree = Number.isInteger(options.maxDegree) ? options.maxDegree : 10

  const byId = new Map()
  for (const node of nodeList) if (!byId.has(node.id)) byId.set(node.id, node)

  // 每个节点的候选边（单向边归属到 source 一侧；无向图的两端都要有候选）
  const candidates = new Map()
  const unresolved = new Set()
  const addCandidate = (id, other, weight) => {
    const list = candidates.get(id)
    if (list === undefined) candidates.set(id, [{ other, weight }])
    else list.push({ other, weight })
  }
  for (const edge of edgeList) {
    if (!byId.has(edge.source)) continue
    if (!byId.has(edge.target)) {
      // 源在、目标不在：取数范围内找不到端点（可能是真断链，也可能只是没取到）
      unresolved.add(`${edge.source}|${edge.target}`)
      continue
    }
    if (edge.source === edge.target) continue // 自环没有信息量
    addCandidate(edge.source, edge.target, edge.weight)
    addCandidate(edge.target, edge.source, edge.weight)
  }

  // 度数上限：每个节点只留权重最高的若干条
  for (const list of candidates.values()) {
    list.sort((a, b) => b.weight - a.weight)
    if (list.length > maxDegree) list.length = maxDegree
  }

  // 节点上限：度数高的优先，同度数按更新时间新的优先
  const ranked = [...byId.values()]
    .map((node) => ({ ...node, degree: (candidates.get(node.id) ?? []).length }))
    .sort((a, b) => {
      if (b.degree !== a.degree) return b.degree - a.degree
      return a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0
    })
    .slice(0, limit)
  const kept = new Set(ranked.map((node) => node.id))

  // 成边：两端都在保留集合里，无向去重，权重取大
  const byPair = new Map()
  for (const node of ranked) {
    for (const item of candidates.get(node.id) ?? []) {
      if (item.other === node.id) continue
      if (!kept.has(item.other)) continue
      // 度数上限是**每个节点自己的**约束：hub 裁掉的那条边，不能因为叶子那边还留着就复活
      const backKept = (candidates.get(item.other) ?? []).some((entry) => entry.other === node.id)
      if (!backKept) continue
      const key = node.id < item.other ? `${node.id}|${item.other}` : `${item.other}|${node.id}`
      const prev = byPair.get(key)
      if (prev === undefined || item.weight > prev.weight) {
        byPair.set(key, { source: node.id, target: item.other, weight: item.weight })
      }
    }
  }
  const edges = [...byPair.values()].map((edge) => ({
    source: edge.source,
    target: edge.target,
    // 保留 3 位，前端当强弱用
    weight: Math.round(edge.weight * 1000) / 1000,
  }))

  // 最终度数（按成图后的边重算——裁剪和节点上限都会让度数变小）
  const degree = new Map()
  for (const edge of edges) {
    degree.set(edge.source, (degree.get(edge.source) ?? 0) + 1)
    degree.set(edge.target, (degree.get(edge.target) ?? 0) + 1)
  }
  const nodes = ranked.map((node) => ({ ...node, degree: degree.get(node.id) ?? 0 }))

  // 分团：按 domain 计数，前端据此分区布局
  const clusters = new Map()
  for (const node of nodes) {
    const entry = clusters.get(node.domain)
    if (entry === undefined) clusters.set(node.domain, { domain: node.domain, count: 1 })
    else entry.count += 1
  }

  return {
    nodes,
    edges,
    clusters: [...clusters.values()].sort((a, b) => b.count - a.count),
    stats: {
      nodes: nodes.length,
      edges: edges.length,
      orphans: nodes.filter((node) => node.degree === 0).length,
      unresolved: unresolved.size,
    },
  }
}

/**
 * 星图默认与上限（阶段 15 定案：单盘 5000）。
 *
 * 文档 8.4 原本定的是 300/400（防毛球）；阶段 15 把毛球问题交给前端 LOD 解决
 * （top 500 画光晕、其余退化成小点），于是上限放开到单盘 5000、双盘合计最多 10000。
 *
 * ⚠️ `fetchSize = GRAPH_MAX_NODES * 2 = 10000`，**正好压在 ES `index.max_result_window`
 * 默认值上**（要求 from + size ≤ 10000）。这是刻意的安全边界：单盘超 10000 条时
 * 必须改 `search_after` 游标分批，属于下一轮架构，不在阶段 15 范围内。
 */
const GRAPH_DEFAULT_NODES = 5000
const GRAPH_MAX_NODES = 5000
const GRAPH_MAX_DEGREE = 10

/**
 * 星图数据（阶段 8 第六个页签）。
 *
 * 只读：把两个索引的 active 记忆与 `related` 拉回来，交给 buildGraph 裁成可画的图。
 * 取数按「更新时间倒序」多取一倍——孤立点会在裁剪里沉底，只取 limit 条会让图比预期稀。
 */
/**
 * 覆盖度：面板要能回答「你看到的这张图，是不是全部？」
 *
 * 三种口径分开说，别混成一句「已截断」：
 *   · total   —— 索引里 active 的条数（track_total_hits 精确值）
 *   · sampled —— 本次真正取到的候选数（受 fetchSize 限制）
 *   · shown   —— 画出来的节点数（受节点上限 + 度数裁剪影响）
 *
 * 纯函数，单测钉住「哪一级截断」的口径（2026-11-02）。
 */
export function buildCoverage(total, sampled, shown) {
  const totalCount = Object.values(total).reduce((sum, value) => sum + value, 0)
  const sampledCount = Object.values(sampled).reduce((sum, value) => sum + value, 0)
  const reasons = []
  if (totalCount > sampledCount) reasons.push('sampled')
  if (sampledCount > shown) reasons.push('limited')
  return { total, sampled, shown, totalCount, sampledCount, truncated: reasons.length > 0, reasons }
}

async function handleGraph(ctx, res, url) {
  const configRow = findEntryRow(ctx)
  if (!configRow.ok) return json(res, 503, { ok: false, error: configRow.error })
  const config = configRow.value
  const names = indexNames(config)
  const client = createReadClient(() => resolveClientConfig(ctx))

  const rawLimit = Number(url.searchParams.get('limit') ?? GRAPH_DEFAULT_NODES)
  const limit = Number.isFinite(rawLimit)
    ? Math.max(20, Math.min(GRAPH_MAX_NODES, Math.trunc(rawLimit)))
    : GRAPH_DEFAULT_NODES
  // 未知 scope 不再「回显原值 + 按 both 查」（回显与实际不符，2026-11-02 验收发现）：
  // 归一到合法值再回显，语义一致；前端只发 team/personal/both，归一不影响任何现有调用。
  const rawScope = str(url.searchParams.get('scope') ?? 'both')
  const scope = rawScope === 'team' || rawScope === 'personal' ? rawScope : 'both'
  const targets =
    scope === 'team'
      ? [['team', names.team]]
      : scope === 'personal'
        ? [['personal', names.personal]]
        : [['personal', names.personal], ['team', names.team]]

  const fetchSize = Math.min(GRAPH_MAX_NODES * 2, Math.max(limit * 2, 200))
  // 两级截断都要如实报（Zep 的「truncated 诚实」）：
  //   ① 取样上限 fetchSize —— 索引里 active 的比它多，说明「没取到」；
  //   ② 节点上限 limit —— 取到了但画不下，说明「没画全」。
  const sampled = {}
  const total = {}
  // ── 分盘构图（阶段 15 定案）───────────────────────────────────────────
  // 每张盘各自取数、各自 buildGraph，最后合并渲染。
  // 不能两库合并后抢同一个 limit：团队盘的高连接节点会把个人盘挤掉。
  // 两库之间本来就没有边（14.8：不做跨库建边），分盘构图在语义上也是对的。
  const graphs = []
  const clusterMap = new Map()
  const stats = { nodes: 0, edges: 0, orphans: 0, unresolved: 0 }

  for (const [scopeName, index] of targets) {
    let result
    try {
      result = await client.search(index, {
        size: fetchSize,
        track_total_hits: true,
        sort: [{ updated_at: 'desc' }],
        query: { term: { status: 'active' } },
        _source: ['memory_id', 'summary', 'content', 'domain', 'memory_type', 'updated_at', 'status', 'related'],
      })
    } catch (error) {
      return json(res, 503, { ok: false, error: String(error?.message ?? error) })
    }
    sampled[scopeName] = result.hits?.hits?.length ?? 0
    const totalHits = typeof result.hits?.total === 'number' ? result.hits.total : result.hits?.total?.value
    total[scopeName] = Number.isFinite(totalHits) ? num(totalHits) : sampled[scopeName]
    // 面板的 search 返回 ES 原始响应（`{ hits: { hits: [...] } }`），不是数组
    const scopeNodes = []
    const scopeEdges = []
    for (const hit of result.hits?.hits ?? []) {
      const source = hit._source ?? {}
      const id = str(source.memory_id) || str(hit._id)
      if (id === '') continue
      scopeNodes.push({
        id,
        scope: scopeName,
        // 详情面板只需要一句可读的摘要，全文由「记忆浏览」负责
        label: str(source.summary) || str(source.content).slice(0, 80),
        type: str(source.memory_type) || 'fact',
        domain: str(source.domain) || 'general',
        updatedAt: str(source.updated_at),
        status: str(source.status) || 'active',
      })
      for (const edge of readRelated(source.related)) {
        scopeEdges.push({ source: id, target: edge.id, weight: edge.weight })
      }
    }
    const sub = buildGraph(scopeNodes, scopeEdges, { limit, maxDegree: GRAPH_MAX_DEGREE })
    graphs.push(sub)
    stats.nodes += sub.stats.nodes
    stats.edges += sub.stats.edges
    stats.orphans += sub.stats.orphans
    stats.unresolved += sub.stats.unresolved
    // 分团按 domain 累加：同一领域在两张盘都有时合并成一个数，与合并前的口径一致
    for (const cluster of sub.clusters) {
      const prev = clusterMap.get(cluster.domain)
      if (prev === undefined) clusterMap.set(cluster.domain, { domain: cluster.domain, count: cluster.count })
      else prev.count += cluster.count
    }
  }

  const nodes = graphs.flatMap((graph) => graph.nodes)
  const edges = graphs.flatMap((graph) => graph.edges)

  return json(res, 200, {
    ok: true,
    value: {
      generatedAt: new Date().toISOString(),
      scope,
      limit,
      maxDegree: GRAPH_MAX_DEGREE,
      coverage: buildCoverage(total, sampled, nodes.length),
      nodes,
      edges,
      clusters: [...clusterMap.values()].sort((a, b) => b.count - a.count),
      stats,
    },
  })
}

async function handleOverview(ctx, res) {
  const configRow = findEntryRow(ctx)
  if (!configRow.ok) return json(res, 503, { ok: false, error: configRow.error })
  const config = configRow.value
  const names = indexNames(config)
  const client = createReadClient(() => resolveClientConfig(ctx))

  // 审计计数：memory_audit 只给整理身份读（reader 无权限），没配整理身份时降级为 null
  const auditClient = createReadClient(() => resolveClientConfig(ctx, 'consolidator'))
  const auditStat = await auditClient
    .search(AUDIT_INDEX, {
      size: 0,
      track_total_hits: true,
      query: { match_all: {} },
      aggs: { last7d: { filter: { range: { at: { gte: 'now-7d' } } } } },
    })
    .then((result) => ({
      total: num(result.hits?.total?.value),
      last7d: num(result.aggregations?.last7d?.doc_count),
    }))
    .catch(() => null)

  const [health, personalCount, teamCount, pendingCount, personalRecent, teamRecent, docStat] = await Promise.all([
    // 用「读一次个人库」当可达性探测：reader 角色没有 cluster:monitor/health 权限，
    // 直接打 /_cluster/health 会 403，把健康的库误判成 down（2026-10-25 踩过）。
    client
      .count(names.personal)
      .then(() => ({ ok: true }))
      .catch((error) => ({ error: String(error.message ?? error) })),
    client
      .search(names.personal, { size: 0, query: { term: { status: 'active' } }, track_total_hits: true })
      .then((r) => num(r.hits?.total?.value))
      .catch(() => -1),
    // 团队口径必须带 status=active：否则已撤回(superseded)/已驳回(rejected)的文档只要
    // review_state 还是 auto/approved 就会被算进"团队知识"（2026-10-25 实测多算了一条自检残留）
    client
      .search(names.team, {
        size: 0,
        query: { bool: { filter: [teamReviewFilter(false), { term: { status: 'active' } }] } },
        track_total_hits: true,
      })
      .then((r) => num(r.hits?.total?.value))
      .catch(() => -1),
    // 待裁决口径与审核台完全一致：review_state=pending **且** status=active
    client
      .search(names.team, { size: 0, query: pendingQuery(), track_total_hits: true })
      .then((r) => num(r.hits?.total?.value))
      .catch(() => -1),
    client
      .search(names.personal, {
        size: 5,
        _source: { excludes: ['embedding'] },
        query: { term: { status: 'active' } },
        sort: [{ updated_at: 'desc' }],
      })
      .then((r) => (r.hits?.hits ?? []).map((hit) => projectHit(hit, 'personal')))
      .catch(() => []),
    client
      .search(names.team, {
        size: 5,
        _source: { excludes: ['embedding'] },
        query: teamReviewFilter(true),
        sort: [{ updated_at: 'desc' }],
      })
      .then((r) => (r.hits?.hits ?? []).map((hit) => projectHit(hit, 'team')))
      .catch(() => []),
    // 文档库：一次查询同时拿 chunk 总数与文档篇数（cardinality 去重 doc_id）。
    // 索引不存在时（还没入库）返回 -1，与 personal/team 的"查不到"口径一致。
    client
      .search(names.docs, {
        size: 0,
        aggs: { docs: { cardinality: { field: 'doc_id' } } },
        track_total_hits: true,
      })
      .then((r) => ({
        chunks: num(r.hits?.total?.value),
        docs: num(r.aggregations?.docs?.value),
      }))
      .catch(() => ({ chunks: -1, docs: -1 })),
  ])

  const recent = [...personalRecent, ...teamRecent]
    .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0))
    .slice(0, 5)

  const readCredentialCheck = await describePanelCredential(ctx, config.identity.readPassword, config.identity.readPasswordRef)
  const singleCredentialCheck = await describePanelCredential(ctx, config.identity.password, config.identity.passwordRef)
  json(res, 200, {
    ok: true,
    value: {
      // 前端页脚显示它：部署后一眼能看出页面连的是哪一版服务端
      version: readPanelVersion(),
      es: {
        reachable: !health.error,
        // 读不到集群健康（权限不足），这里不编造状态；可达性由上面的索引读探测给出
        status: '',
        error: health.error ? String(health.error) : '',
      },
      counts: {
        personal: personalCount,
        team: teamCount,
        docs: docStat ? docStat.docs : -1,
        docChunks: docStat ? docStat.chunks : -1,
        pending: pendingCount,
        audit: auditStat ? auditStat.total : null,
        auditLast7d: auditStat ? auditStat.last7d : null,
      },
      recent,
      config: {
        url: config.es.url,
        indexes: names,
        userId: config.identity.userId,
        defaultDomain: config.defaults.domain,
        embedding: { model: config.embedding.model, dims: config.embedding.dims, url: config.embedding.url },
        hasCredentials: readCredentialCheck.configured || singleCredentialCheck.configured,
        entryLabel: configRow.label ?? '',
      },
    },
  })
}

/**
 * 把查询簇归类（阶段 11 的覆盖率口径）。
 *
 * 三档不是拍脑袋，对应三种「没答上」的不同原因：
 *  · `miss`   —— **一次都没命中**：真正的内容缺口，最值钱的那张清单；
 *  · `mixed`  —— 答上过也漏过：可能是问法更具体、也可能是库在长大（同一条 query 前后两次结果不同）；
 *  · `low`    —— 答上了但低置信：候选区分度不足，通常是「库里没有精确答案，只有近邻」；
 *  · `hit`    —— 正常命中。
 *
 * 判据刻意用 max(hits) 而不是「最新一次」：一次 no_match 不代表这个问题一直没人答得出来，
 * 反过来一次命中也不代表缺口填上了——两种都记下来，让人自己看。
 */
export function classifyCluster(input) {
  const maxHits = num(input.maxHits)
  const notes = input.notes ?? {}
  const noMatch = num(notes.no_match)
  const low = num(notes.low_confidence)
  const status = maxHits <= 0 ? 'miss' : noMatch > 0 ? 'mixed' : low > 0 ? 'low' : 'hit'
  return { ...input, maxHits, status }
}

/** GET /search-log：最近检索记录 + 按查询归一化键聚类的覆盖率（阶段 11） */
/**
 * 阶段 22：回合记忆栏。
 *
 * 数据源只有一份——插件落盘的 `recall-inject.jsonl`（与 `recall-shadow.jsonl` 同目录）。
 * **不新增埋点索引**：注入是每回合都可能发生的高频写，进 ES 只会又养一张要清理的表。
 *
 * 文件会一直增长，所以**只读尾部**（512 KB）：整文件读进来在跑了几周之后迟早出事。
 */
function readTailText(file, maxBytes) {
  let fd
  try {
    fd = openSync(file, 'r')
    const size = statSync(file).size
    const start = Math.max(0, size - maxBytes)
    const length = size - start
    const buf = Buffer.alloc(length)
    let read = 0
    while (read < length) {
      const n = readSync(fd, buf, read, length - read, start + read)
      if (n <= 0) break
      read += n
    }
    const text = buf.subarray(0, read).toString('utf8')
    // 从中间切进去的第一行一定是半行：丢掉它（除非正好从 0 开始）
    return start === 0 ? text : text.slice(text.indexOf('\n') + 1)
  } catch {
    return ''
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

function summarizeInjectRecords(records) {
  const byOutcome = {}
  let msSum = 0
  let msCount = 0
  const itemCounts = []
  const charCounts = []
  let dropped = 0
  // 阶段 32：pinned 段单独统计——「被预算挤掉」要能分清是哪一段的预算不够
  let pinnedRuns = 0
  let pinnedOnlyRuns = 0
  let pinnedItemsSum = 0
  let pinnedCharsSum = 0
  let pinnedDropped = 0
  // 2026-11-10 口径修正：outcome 从这天起只描述**检索段**（旧版只要 pinned 段非空就覆盖成
  // 'injected'，于是 error/low_confidence/no_match 全被折叠、超时率恒 0、注入率虚高）。
  // 新旧记录必须分开算，否则同一张表上两代数据会互相污染。
  let recallInjected = 0 // 检索段真的进了上下文
  let wholeInjected = 0 // 整段（检索段或常驻段）进了上下文
  let newStyle = 0 // 带 pinnedInjected 字段的记录（新版口径）
  let legacyFolded = 0 // 旧版折叠记录：outcome=injected 且 pinnedOnly=true → 检索段结果不可知
  let since = ''
  let through = ''
  // 短指令短路（2026-11-15）：这些回合没有发生检索，不能进注入率/超时率的分母，
  // 否则「继续」这类高频短消息会把两个比率一起稀释（口径与 inject-report.mjs 一致）。
  let shortSkipped = 0

  for (const r of records) {
    const outcome = typeof r.outcome === 'string' ? r.outcome : 'unknown'
    if (outcome === 'short_query') shortSkipped += 1
    byOutcome[outcome] = (byOutcome[outcome] ?? 0) + 1
    const ts = typeof r.ts === 'string' ? r.ts : ''
    if (ts !== '') {
      if (since === '' || ts < since) since = ts
      if (ts > through) through = ts
    }
    if (typeof r.ms === 'number' && Number.isFinite(r.ms)) {
      msSum += r.ms
      msCount += 1
    }
    const pinnedCount =
      typeof r.pinnedInjected === 'number'
        ? r.pinnedInjected
        : Array.isArray(r.pinnedItems)
          ? r.pinnedItems.length
          : 0

    // 短指令回合（只注常驻、不检索）不进任何比率的**分母**（见下方 retrievalRuns），
    // 那它也不能进「整段注入」的分子 —— 否则 395/388 这种 >100% 的比率会出现
    // （2026-12-02 巡检在注入页实测 101.8%）。
    const countsForWhole = outcome !== 'short_query'

    if (typeof r.pinnedInjected === 'number') {
      // 新版：outcome 就是检索段的真实结果
      newStyle += 1
      if (outcome === 'injected') {
        recallInjected += 1
        if (countsForWhole) wholeInjected += 1
        if (Array.isArray(r.items)) itemCounts.push(r.items.length)
        if (typeof r.chars === 'number') charCounts.push(r.chars)
      } else if (pinnedCount > 0 && countsForWhole) {
        wholeInjected += 1
      }
    } else if (outcome === 'injected') {
      // 旧版：pinnedOnly=true 说明这条 outcome 是被 pinned 折叠出来的，检索段结果已不可知
      if (countsForWhole) wholeInjected += 1
      if (r.pinnedOnly === true) {
        legacyFolded += 1
      } else {
        recallInjected += 1
        if (Array.isArray(r.items)) itemCounts.push(r.items.length)
        if (typeof r.chars === 'number') charCounts.push(r.chars)
      }
    }

    if (Array.isArray(r.dropped)) {
      dropped += r.dropped.length
      // 老记录的 pinned 段被改写成 reason='pinned-budget'（无 segment），
      // 新记录是 segment='pinned' + 真实原因，两种都要认。
      pinnedDropped += r.dropped.filter(
        (item) => item && (item.segment === 'pinned' || item.reason === 'pinned-budget'),
      ).length
    }
    if (Array.isArray(r.pinnedItems) && r.pinnedItems.length > 0) {
      pinnedRuns += 1
      pinnedItemsSum += r.pinnedItems.length
      for (const item of r.pinnedItems) {
        if (item && typeof item.chars === 'number') pinnedCharsSum += item.chars
      }
    }
    if (r.pinnedOnly === true) pinnedOnlyRuns += 1
  }
  const total = records.length
  const avg = (list) => (list.length === 0 ? 0 : list.reduce((a, b) => a + b, 0) / list.length)
  // 真正发生检索的次数 = 全部 − 短指令短路（短指令只注常驻段、不检索）
  const retrievalRuns = total - shortSkipped
  return {
    total,
    byOutcome,
    shortSkipped,
    // 统计窗口：读文件按尾部 512KB 截断，超长后窗口会自己缩，必须显式告诉用户，
    // 否则同一个页面的「注入尝试」会随文件增长悄悄变少（2026-11-10 实测 901 → 739 且无提示）。
    since,
    through,
    // 超时率是阶段 22 的核心验收指标：这几轮里有多少次「算了，这轮不注入」
    timeoutRate: retrievalRuns === 0 ? 0 : (byOutcome.timeout ?? 0) / retrievalRuns,
    // 注入率 = **检索段**口径，与「注入了/超时/低分·低置信/无匹配」四态一致
    injectedRate: retrievalRuns === 0 ? 0 : recallInjected / retrievalRuns,
    // 整段口径：检索段或常驻段任一进了上下文。pinned 关着时两者相等。
    wholeInjectedRate: retrievalRuns === 0 ? 0 : wholeInjected / retrievalRuns,
    // 旧版折叠记录数 > 0 时要提示：这部分检索段结果不可知，注入率按已知部分算（偏低）
    legacyFolded,
    newStyle,
    avgItems: Number(avg(itemCounts).toFixed(2)),
    avgChars: Math.round(avg(charCounts)),
    avgMs: msCount === 0 ? 0 : Math.round(msSum / msCount),
    droppedTotal: dropped,
    pinned: {
      // 注入了常驻段的次数（含 pinnedOnly）——「pinned 到底有没有在工作」的直接判据
      runs: pinnedRuns,
      // 只有常驻段、检索段没进来的次数：这个数高说明检索段在挨饿（门槛太严或库太偏）
      onlyRuns: pinnedOnlyRuns,
      avgItems: pinnedRuns === 0 ? 0 : Number((pinnedItemsSum / pinnedRuns).toFixed(2)),
      avgChars: pinnedRuns === 0 ? 0 : Math.round(pinnedCharsSum / pinnedRuns),
      droppedTotal: pinnedDropped,
    },
  }
}

/**
 * 阶段 37：常驻段当前占用 / 上限。
 *
 * 口径必须与注入侧一致：每条按 PINNED_ITEM_MAX_CHARS（200）截断后累加，只算
 * `pinned=true AND status=active`。配置行是「显式写了什么」，没写就没有默认值——
 * pinnedMaxChars 缺失时按 schema 默认 800 兜底，不能拼出 undefined。
 */
async function readPinnedBudget(ctx) {
  try {
    const configRow = findEntryRow(ctx)
    if (!configRow.ok) return null
    const config = configRow.value
    const max = Number.isFinite(config.recallInject?.pinnedMaxChars) ? config.recallInject.pinnedMaxChars : 800
    const client = createReadClient(() => resolveClientConfig(ctx))
    const res = await client.search(indexNames(config).personal, {
      size: 64,
      _source: ['summary', 'content'],
      query: { bool: { filter: [{ term: { pinned: true } }, { term: { status: 'active' } }] } },
    })
    const rows = res.hits ?? []
    const used = rows.reduce((sum, hit) => {
      const text = String(hit.source?.summary ?? hit.source?.content ?? '').trim()
      return sum + Math.min(text.length, 200)
    }, 0)
    return { used, max, items: rows.length, full: max > 0 && used >= max }
  } catch {
    // 读不到就只是没有这个卡片，绝不影响注入日志本身
    return null
  }
}

async function handleInjectLog(ctx, res, url) {
  const limitRaw = Number.parseInt(url.searchParams.get('limit') ?? '30', 10)
  const limit = Math.min(200, Math.max(1, Number.isFinite(limitRaw) ? limitRaw : 30))
  const file = join(DSH_HOME, 'memory-es', 'recall-inject.jsonl')
  // ⚠️ 面板 API 的统一包络是 `{ ok, value }`，前端 apiGet 取的是 body.value。
  // 这里若直接摊开字段（`{ ok, stats, records }`），`data` 会是 undefined，
  // 页面只剩一行说明、什么数都不显示（2026-11-06 就这样白查了一轮）。
  if (!existsSync(file)) {
    return json(res, 200, {
      ok: true,
      value: {
        exists: false,
        path: file,
        records: [],
        stats: summarizeInjectRecords([]),
        pinnedBudget: await readPinnedBudget(ctx),
      },
    })
  }
  const records = []
  for (const line of readTailText(file, 512 * 1024).split('\n')) {
    const trimmed = line.trim()
    if (trimmed === '') continue
    try {
      records.push(JSON.parse(trimmed))
    } catch {
      // 半行（正在写）直接忽略
    }
  }
  return json(res, 200, {
    ok: true,
    value: {
      exists: true,
      // 统计按全部读到的记录算，明细只回尾部 limit 条（新的在前）
      stats: summarizeInjectRecords(records),
      records: records.slice(-limit).reverse(),
      // 阶段 37：常驻段占用 / 上限（写入侧硬预算与它同口径）
      pinnedBudget: await readPinnedBudget(ctx),
    },
  })
}

async function handleSearchLog(ctx, res, url) {
  const configRow = findEntryRow(ctx)
  if (!configRow.ok) return json(res, 503, { ok: false, error: configRow.error })
  const config = configRow.value
  const client = createReadClient(() => resolveClientConfig(ctx))
  const index = indexNames(config).searchLog

  const daysRaw = Number.parseInt(url.searchParams.get('days') ?? '7', 10)
  const days = Math.min(90, Math.max(1, Number.isFinite(daysRaw) ? daysRaw : 7))
  const limitRaw = Number.parseInt(url.searchParams.get('limit') ?? '50', 10)
  const limit = Math.min(100, Math.max(1, Number.isFinite(limitRaw) ? limitRaw : 50))
  const since = new Date(Date.now() - days * 86_400_000).toISOString()
  const range = { range: { at: { gte: since } } }

  let recent = []
  let total = 0
  let clusters = []
  /** 「被用得最多」的原始排行（hit_ids terms 聚合的结果） */
  let topHitRank = []
  try {
    const [rows, agg] = await Promise.all([
      client.search(index, {
        size: limit,
        sort: [{ at: 'desc' }],
        query: range,
        _source: ['at', 'query', 'scope', 'hits', 'note', 'degraded', 'ms'],
      }),
      client.search(index, {
        size: 0,
        track_total_hits: true,
        query: range,
        aggs: {
          clusters: {
            terms: { field: 'query_norm', size: 200, order: { last: 'desc' } },
            aggs: {
              // 带 format 才会返回 value_as_string；不带的话拿到的是 epoch millis
              last: { max: { field: 'at', format: 'strict_date_optional_time' } },
              max_hits: { max: { field: 'hits' } },
              notes: { terms: { field: 'note', size: 5 } },
              sample: { top_hits: { size: 1, sort: [{ at: 'desc' }], _source: ['query'] } },
            },
          },
          // 阶段 11：「哪条记忆被用得最多」——hit_ids 是 keyword 数组，terms 会按元素展开
          hit_rank: { terms: { field: 'hit_ids', size: 10 } },
        },
      }),
    ])

    recent = (rows.hits?.hits ?? []).map((hit) => {
      const src = hit._source ?? {}
      return {
        at: str(src.at),
        query: str(src.query),
        scope: str(src.scope),
        hits: num(src.hits),
        note: str(src.note),
        ms: num(src.ms),
        degraded: src.degraded === true,
      }
    })

    total = num(agg.hits?.total?.value)
    topHitRank = (agg.aggregations?.hit_rank?.buckets ?? []).map((bucket) => ({
      memory_id: str(bucket.key),
      count: num(bucket.doc_count),
    }))
    clusters = (agg.aggregations?.clusters?.buckets ?? []).map((bucket) =>
      classifyCluster({
        key: bucket.key,
        query: str(bucket.sample?.hits?.hits?.[0]?._source?.query),
        count: num(bucket.doc_count),
        lastAt: bucket.last?.value_as_string ?? '',
        maxHits: bucket.max_hits?.value,
        notes: Object.fromEntries((bucket.notes?.buckets ?? []).map((item) => [item.key, item.doc_count])),
      }),
    )
  } catch (error) {
    // 索引不存在 = 这个用户还没检索过。那不是错误，返回空集合（面板会显示「—」）。
    if (error?.status !== 404) throw error
  }

  // 「被用得最多」的正文预览：拿到 id 排行后回个人库补第一条正文（只取前 60 字）
  let topMemories = []
  if (topHitRank.length > 0) {
    try {
      const found = await client.search(indexNames(config).personal, {
        size: topHitRank.length,
        query: { ids: { values: topHitRank.map((item) => item.memory_id) } },
        _source: ['memory_id', 'content'],
      })
      const preview = new Map(
        (found.hits?.hits ?? []).map((hit) => [str(hit._source?.memory_id) || hit._id, str(hit._source?.content)]),
      )
      topMemories = topHitRank.map((item) => ({
        ...item,
        preview: (preview.get(item.memory_id) ?? '').slice(0, 60),
      }))
    } catch {
      // 补正文失败不影响排行本身：id 与次数照给
      topMemories = topHitRank.map((item) => ({ ...item, preview: '' }))
    }
  }

  const summary = {
    total,
    clusters: clusters.length,
    miss: clusters.filter((item) => item.status === 'miss').length,
    mixed: clusters.filter((item) => item.status === 'mixed').length,
    low: clusters.filter((item) => item.status === 'low').length,
    hit: clusters.filter((item) => item.status === 'hit').length,
    /** 存量记录没有 query_norm（阶段 11 之前），面板要如实说明统计范围 */
    since,
  }
  const missing = clusters
    .filter((item) => item.status === 'miss')
    .sort((a, b) => b.count - a.count)
    .slice(0, 50)
  const low = clusters
    .filter((item) => item.status === 'low' || item.status === 'mixed')
    .sort((a, b) => b.count - a.count)
    .slice(0, 50)

  json(res, 200, {
    ok: true,
    value: {
      days,
      limit,
      summary,
      recent,
      missing,
      low,
      topMemories,
      clusters: clusters.slice(0, 50),
    },
  })
}

/** GET /search-log/used-in：反查「这条记忆被哪些问题命中过」（阶段 11） */
async function handleSearchLogUsedIn(ctx, res, url) {
  const configRow = findEntryRow(ctx)
  if (!configRow.ok) return json(res, 503, { ok: false, error: configRow.error })
  const config = configRow.value
  const memoryId = str(url.searchParams.get('memory_id')).trim()
  if (memoryId === '') return json(res, 400, { ok: false, error: '缺少 memory_id' })

  const daysRaw = Number.parseInt(url.searchParams.get('days') ?? '90', 10)
  const days = Math.min(365, Math.max(1, Number.isFinite(daysRaw) ? daysRaw : 90))
  const since = new Date(Date.now() - days * 86_400_000).toISOString()

  const client = createReadClient(() => resolveClientConfig(ctx))
  const index = indexNames(config).searchLog
  try {
    const result = await client.search(index, {
      size: 50,
      sort: [{ at: 'desc' }],
      query: {
        bool: {
          filter: [{ range: { at: { gte: since } } }, { term: { hit_ids: memoryId } }],
        },
      },
      _source: ['at', 'query', 'hits', 'note'],
    })
    const rows = (result.hits?.hits ?? []).map((hit) => {
      const src = hit._source ?? {}
      return { at: str(src.at), query: str(src.query), hits: num(src.hits), note: str(src.note) }
    })
    json(res, 200, { ok: true, value: { days, memoryId, total: rows.length, rows } })
  } catch (error) {
    if (error?.status !== 404) throw error
    json(res, 200, { ok: true, value: { days, memoryId, total: 0, rows: [] } })
  }
}

async function handleMemories(ctx, res, url) {
  const configRow = findEntryRow(ctx)
  if (!configRow.ok) return json(res, 503, { ok: false, error: configRow.error })
  const config = configRow.value
  const names = indexNames(config)
  const client = createReadClient(() => resolveClientConfig(ctx))

  const params = url.searchParams
  const scopeParam = params.get('scope')
  const scope = scopeParam === 'personal' || scopeParam === 'team' ? scopeParam : 'both'
  const page = Math.max(0, Number.parseInt(params.get('page') ?? '0', 10) || 0)
  const size = Math.min(100, Math.max(1, Number.parseInt(params.get('size') ?? '20', 10) || 20))
  const query = (params.get('q') ?? '').trim()
  // 前端按逗号拼（省参数），也兼容多次传参
  const domains = params.getAll('domain').flatMap((value) => value.split(',')).map((v) => v.trim()).filter(Boolean)
  const types = params.getAll('type').flatMap((value) => value.split(',')).map((v) => v.trim()).filter(Boolean)
  const status = (params.get('status') ?? 'active').trim()
  // 2026-11-28 审计：`includePending=1` 原来对所有人生效，等于绕过上面那道门。
  // canAdmin 在下面几行才算，这里先用同一个判据（identity.teamWrite）。
  const includePending = canReviewTeam(config.identity) && params.get('includePending') === '1'

  // 管理员可以看**别人**的个人库（mem_admin 的 personal_memory_* 通配读）；
  // 普通账号传了 user 也不生效，永远只看自己。
  const canAdmin = canReviewTeam(config.identity)
  const wantUser = (params.get('user') ?? '').trim()
  if (canAdmin && wantUser !== '' && normalizeUserId(wantUser) === null) {
    return json(res, 400, { ok: false, error: 'user 参数不合法（只允许字母、数字、_ 和 -）' })
  }
  const targetUser = canAdmin && wantUser !== '' ? wantUser : config.identity.userId
  const personalIndex =
    targetUser === config.identity.userId ? names.personal : `${config.index.personalPrefix}${targetUser}`

  // 跨两库分页：from/size 对每个库各算一次再合并排序 → 翻页会重复或漏条。
  // 改成「每个库都从头取到第 page 页末尾，合并排序后再切片」，代价是深页取数多，故设窗口上限。
  const WINDOW_MAX = 500
  const wanted = (page + 1) * size
  const windowSize = Math.min(wanted, WINDOW_MAX)
  const truncated = wanted > WINDOW_MAX

  const buildBody = (isTeam) => {
    const filter = []
    if (status !== 'all') filter.push({ term: { status } })
    if (domains.length > 0) filter.push({ terms: { domain: domains } })
    if (types.length > 0) filter.push({ terms: { memory_type: types } })
    if (isTeam) filter.push(teamReviewFilter(includePending))
    const must =
      query === ''
        ? [{ match_all: {} }]
        : [
            {
              multi_match: {
                query,
                // topic_key 是"这条记忆属于哪个主题"，最贴近人写的问题，权重给高一点
                fields: ['content^3', 'topic_key^2', 'domain'],
                type: 'best_fields',
              },
            },
          ]
    return {
      from: 0,
      size: windowSize,
      track_total_hits: true,
      _source: { excludes: ['embedding'] },
      query: { bool: { must, filter } },
      // 搜索时去掉按时间的排序，让 ES 按相关性返回（否则命中理由就没意义了）
      ...(query === ''
        ? { sort: [{ updated_at: 'desc' }] }
        : {
            highlight: {
              // 用哨兵字符而不是 <mark>：前端自己切分渲染，避免把正文当 HTML
              pre_tags: ['\u0001'],
              post_tags: ['\u0002'],
              fields: {
                content: { fragment_size: 140, number_of_fragments: 1 },
                topic_key: { number_of_fragments: 0 },
              },
            },
          }),
    }
  }

  const emptyPage = { hits: { total: { value: 0 }, hits: [] } }
  const [personal, team] = await Promise.all([
    scope !== 'team' ? client.search(personalIndex, buildBody(false)) : Promise.resolve(emptyPage),
    scope !== 'personal' ? client.search(names.team, buildBody(true)) : Promise.resolve(emptyPage),
  ])

  const merged = [
    ...(personal.hits?.hits ?? []).map((hit) => projectHit(hit, 'personal')),
    ...(team.hits?.hits ?? []).map((hit) => projectHit(hit, 'team')),
  ].sort((a, b) => {
    // 搜索时按相关性：两个库的 _score 直接可比（同一套 BM25，字段权重也一致）
    if (query !== '') return (b.score ?? 0) - (a.score ?? 0)
    return a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0
  })
  // 阶段 27：名次按**合并后**的全局顺序算（两库一起排），切片后仍保留。
  // 为什么不在前端算：`.slice()` 之后前端只知道页内序号，翻到第 2 页又从 1 开始，
  // 「第 37 名」这种信息只有后端还知道。空查询（按时间排）也带名次，但前端只在有 query 时展示。
  merged.forEach((row, i) => {
    row.rank = i + 1
  })
  const rows = merged.slice(page * size, page * size + size)

  json(res, 200, {
    ok: true,
    value: {
      total: num(personal.hits?.total?.value) + num(team.hits?.total?.value),
      totals: {
        personal: num(personal.hits?.total?.value),
        team: num(team.hits?.total?.value),
      },
      // 告诉前端当前看的是谁的个人库，避免"看的是别人的记忆却以为是自己"
      userId: targetUser,
      viewingOther: targetUser !== config.identity.userId,
      page,
      size,
      rows,
      // 深页超过窗口上限时，页尾可能不全 —— 明确告诉前端，别让人以为"没有更多了"
      truncated,
      windowSize,
    },
  })
}

/** 读请求体（限制 64 KB，够放驳回原因） */
function readJsonBody(req, limit = 64 * 1024) {
  return new Promise((resolve) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        resolve({ ok: false, error: '请求体过大' })
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim()
      if (text === '') return resolve({ ok: true, value: {} })
      try {
        resolve({ ok: true, value: JSON.parse(text) })
      } catch {
        resolve({ ok: false, error: '请求体不是合法 JSON' })
      }
    })
    req.on('error', (error) => resolve({ ok: false, error: String(error?.message ?? error) }))
  })
}

/**
 * GET /users：管理员用——列出"有个人记忆的用户"，供浏览页/维护页切换目标用户。
 *
 * 做法：对 `personal_memory_*` 做 size:0 的 `_index` 聚合。能这么干的前提是管理员持有
 * mem_admin 的通配读；普通账号即使调到这里也会被 requireAdmin 挡住（不靠 ES 兜底）。
 * 返回按条数降序，前端只展示 userId + 条数。
 */
async function handleUsers(ctx, res) {
  const config = requireAdmin(ctx, res)
  if (!config) return
  const client = createReadClient(() => resolveClientConfig(ctx))
  const prefix = config.index.personalPrefix
  const result = await client.search(`${prefix}*`, {
    size: 0,
    aggs: { by_user: { terms: { field: '_index', size: 100 } } },
  })
  const users = (result.aggregations?.by_user?.buckets ?? [])
    .map((bucket) => ({ userId: String(bucket.key).slice(prefix.length), count: num(bucket.doc_count) }))
    .filter((entry) => entry.userId !== '')
    .sort((a, b) => b.count - a.count)
  json(res, 200, { ok: true, value: { self: config.identity.userId, users } })
}

/**
 * POST /memories/delete：物理删除一条记忆（不可恢复）。
 *
 * 两种 scope 的权限模型不同：
 *  · personal —— 本人的账号就能删自己的库（一人一账号，索引级 ACL）；
 *  · team     —— 必须真的持有 team_knowledge 的 delete，用 `_has_privileges` 现问，不认配置声明。
 *
 * 团队删除要求填原因并写 `memory_audit`；个人删除写不了审计（个人账号没有 memory_audit 的写权限），
 * 响应里如实返回 auditWritten=false + 原因，不假装留痕。
 */
async function handleDeleteMemory(ctx, res, req) {
  const body = await readJsonBody(req)
  if (!body.ok) return json(res, 400, { ok: false, error: body.error })
  const input = body.value ?? {}
  const esId = str(input.esId).trim()
  const scope = str(input.scope).trim()
  const reason = str(input.reason).trim()

  if (esId === '') return json(res, 400, { ok: false, error: '缺少 esId（要用 ES 主键，不是给人看的 memory_id）' })
  if (scope !== 'personal' && scope !== 'team') {
    return json(res, 400, { ok: false, error: 'scope 只能是 personal 或 team' })
  }
  // 物理删除不可恢复：必须显式确认，且不做「下次不再提示」
  if (input.confirm !== true) {
    return json(res, 400, { ok: false, error: '缺少 confirm:true（删除不可恢复，要显式确认）' })
  }
  if (scope === 'team' && reason === '') {
    return json(res, 400, { ok: false, error: '删除团队记忆必须填写原因（会写进 memory_audit）' })
  }

  const configRow = findEntryRow(ctx)
  if (!configRow.ok) return json(res, 503, { ok: false, error: configRow.error })
  const config = configRow.value
  // 2026-11-28 审计：团队删除原来只靠「部署身份有没有 delete 权限」，
  // teamWrite=true 的实例上任何会话都能删团队记忆。按维护接口同口径收口。
  if (scope === 'team' && !canReviewTeam(config.identity)) {
    return json(res, 403, {
      ok: false,
      error: '删除团队记忆需要团队管理员（判据：identity.teamWrite=true，或配 consolidator 凭据）',
    })
  }
  const names = indexNames(config)
  const client = createReadClient(() => resolveClientConfig(ctx))
  const target = scope === 'team' ? names.team : names.personal

  // 权限前置：个人也问一次。理由同上——配置说能不算数，ES 说能才算
  const rights = await probeDeleteRights(ctx)
  const allowed = scope === 'team' ? rights.team : rights.personal
  if (!allowed) {
    return json(res, 403, {
      ok: false,
      error:
        scope === 'team'
          ? '没有团队删除权限（team_knowledge 的 delete 不在你的角色里）'
          : `没有个人库删除权限${rights.note === '' ? '' : `：${rights.note}`}`,
    })
  }

  const now = new Date().toISOString()
  const actor = `panel:${str(config.identity?.userId) || 'unknown'}`

  // ⚠️ 团队删除必须**先写审计、再删**（2026-11-10 审查修复）：
  // 旧版先 client.del 再写审计，审计写失败（403/索引缺失）时只 console.error 照样返回 200
  // → 一条团队记忆被无痕删除，而 memory_audit 是免费版**唯一的人维度证据**。
  // 现在审计是删除的前置条件：写不进去就不删，返回明确错误。
  // 个人删除按设计不审计（用户 2026-10-29 确认），不受此约束。
  if (scope === 'team') {
    try {
      await client.index(names.audit, {
        event: 'deleted',
        actor,
        at: now,
        subject_type: 'team_doc',
        subject_id: esId,
        team_doc_id: esId,
        reason,
      }, { refresh: 'wait_for' })
    } catch (error) {
      const auditError = String(error?.message ?? error).slice(0, 200)
      console.error(`[memory-es-panel] 删除审计写入失败，已中止删除 ${esId}: ${auditError}`)
      return json(res, 502, {
        ok: false,
        error: `审计写入失败，已中止删除（无审计不删）：${auditError}`,
      })
    }
  }

  let deleted = true
  try {
    await client.del(target, esId, { refresh: 'wait_for' })
  } catch (error) {
    if (error?.status === 404) {
      // 本来就不存在 = 目标状态已达成，按幂等成功算（重复点两次不该报错）
      deleted = false
    } else {
      // 审计已写「deleted」但删除没成，补一条更正记录，别让审计说谎
      try {
        await client.index(names.audit, {
          event: 'delete_failed',
          actor,
          at: new Date().toISOString(),
          subject_type: 'team_doc',
          subject_id: esId,
          team_doc_id: esId,
          reason: `删除失败，上一条 deleted 记录作废：${String(error?.message ?? error).slice(0, 160)}`,
        }, { refresh: 'wait_for' })
      } catch (auditError) {
        console.error(`[memory-es-panel] 删除失败的更正审计也没写成 ${esId}: ${String(auditError?.message ?? auditError)}`)
      }
      throw error
    }
  }
  await invalidateInjectCacheForPanel('delete')

  const auditWritten = scope === 'team'
  console.error(`[memory-es-panel] 删除 ${scope} esId=${esId} deleted=${deleted} audit=${auditWritten} actor=${actor}`)
  json(res, 200, {
    ok: true,
    // auditError 恒为空串：团队删除的审计失败现在会在**删之前**就中止（返回 502），
    // 走到这里的团队删除必然已留痕；个人删除按设计不审计（2026-10-29 用户确认）。
    // 保留该键是为了不破坏已有响应契约。
    value: { esId, scope, deleted, auditWritten, auditError: '', at: now },
  })
}

/**
 * 反馈脚本（阶段 11 批 B）：👍 记 `confirmed_use`，👎 记 `corrections`，并刷新 `feedback_at`。
 *
 * 抽成纯函数（而不是内联在 handler 里）是为了可测：这段 painless 没有任何类型保护，
 * 写错一个字段名只会得到 400，而反馈是低频操作，没人会立刻发现。
 * `now` 可注入，测试里能断言时间戳来自调用方而不是脚本自己取。
 */
export function feedbackScript(verdict, now = new Date().toISOString()) {
  const base = (field) =>
    `if (ctx._source.${field} == null) { ctx._source.${field} = 0 } ` +
    `ctx._source.${field} += 1; ctx._source.feedback_at = params.now`
  if (verdict === 'useful') return { source: base('confirmed_use'), params: { now } }
  if (verdict === 'wrong') return { source: base('corrections'), params: { now } }
  throw new Error(`未知反馈类型「${String(verdict)}」（只支持 useful / wrong）`)
}

/**
 * POST /memories/feedback：给一条个人记忆记一次 👍/👎。
 *
 * 只做个人库：团队库的正确性由审核台（采纳/驳回）负责，两套信号混在一起会让两边都失真。
 * 排序暂不读这两个计数（效用信号在阶段 12 才接入，且默认关），本轮只负责把数据攒起来。
 */
async function handleMemoryFeedback(ctx, res, req) {
  const body = await readJsonBody(req)
  if (!body.ok) return json(res, 400, { ok: false, error: body.error })
  const input = body.value ?? {}
  const esId = str(input.esId).trim()
  const verdict = str(input.verdict).trim()
  const scope = str(input.scope).trim() || 'personal'
  if (esId === '') return json(res, 400, { ok: false, error: '缺少 esId（要用 ES 主键）' })
  if (scope !== 'personal') return json(res, 400, { ok: false, error: '反馈只作用于个人库' })

  let script
  try {
    script = feedbackScript(verdict)
  } catch (error) {
    return json(res, 400, { ok: false, error: String(error?.message ?? error) })
  }

  const configRow = findEntryRow(ctx)
  if (!configRow.ok) return json(res, 503, { ok: false, error: configRow.error })
  const names = indexNames(configRow.value)
  const client = createReadClient(() => resolveClientConfig(ctx))

  let rights
  try {
    rights = await client.hasIndexPrivileges(names.personal, ['index'])
  } catch (error) {
    return json(res, 403, { ok: false, error: `权限探测失败：${String(error?.message ?? error)}` })
  }
  if (rights?.has_all_requested !== true) {
    return json(res, 403, { ok: false, error: '没有个人库写权限（反馈需要 index 权限）' })
  }

  try {
    await client.updateScript(names.personal, esId, script, { refresh: 'wait_for' })
  } catch (error) {
    if (error?.status === 404) return json(res, 404, { ok: false, error: '这条记忆不存在' })
    throw error
  }

  console.error(`[memory-es-panel] 反馈 esId=${esId} verdict=${verdict}`)
  json(res, 200, { ok: true, value: { esId, verdict, at: script.params.now } })
}

/**
 * POST /memories/restore：把一条被隔离（status=quarantine）的记忆恢复为有效。
 *
 * 为什么必须有这个按钮：隔离的设计是「不丢弃、等人审」——只能被 AI 用工具恢复的话，
 * 面板就成了只读的事故现场，审完也处理不掉。
 *
 * 权限照旧问 ES（`_has_privileges` 的 index），不认配置声明。
 * 恢复后**不补向量**（面板侧没有 embedding 服务）：诚实告诉前端 `embeddingMissing`，
 * 这条此后只能关键词检索，要向量就重新存一次。
 */
async function handleRestoreMemory(ctx, res, req) {
  const body = await readJsonBody(req)
  if (!body.ok) return json(res, 400, { ok: false, error: body.error })
  const input = body.value ?? {}
  const esId = str(input.esId).trim()
  const scope = str(input.scope).trim() || 'personal'
  if (esId === '') return json(res, 400, { ok: false, error: '缺少 esId（要用 ES 主键）' })
  if (scope !== 'personal') {
    return json(res, 400, { ok: false, error: '隔离只发生在个人库；团队库走审核台的驳回/撤回' })
  }

  const configRow = findEntryRow(ctx)
  if (!configRow.ok) return json(res, 503, { ok: false, error: configRow.error })
  const config = configRow.value
  const names = indexNames(config)
  const client = createReadClient(() => resolveClientConfig(ctx))

  let rights
  try {
    rights = await client.hasIndexPrivileges(names.personal, ['index'])
  } catch (error) {
    return json(res, 403, { ok: false, error: `权限探测失败：${String(error?.message ?? error)}` })
  }
  if (rights?.has_all_requested !== true) {
    return json(res, 403, { ok: false, error: '没有个人库写权限（恢复需要 index 权限）' })
  }

  let source
  // 读侧没有 get 方法（只暴露 search/count），用 ids 查询取同一条。
  // 不排除 embedding：要用它判断「恢复后是不是只能关键词检索」（只查一条，代价可忽略）。
  const found = await client.search(names.personal, {
    size: 1,
    query: { ids: { values: [esId] } },
    track_total_hits: true,
  })
  const hit = found?.hits?.hits?.[0]
  if (!hit) return json(res, 404, { ok: false, error: '这条记忆不存在' })
  source = hit._source ?? {}
  if (str(source.status) !== 'quarantine') {
    return json(res, 409, { ok: false, error: `这条当前状态是 ${str(source.status) || '?'}（只有已隔离的能恢复）` })
  }

  const now = new Date().toISOString()
  // distill_state 跟着重置（2026-11-10 审查 #16）：隔离时 saveMemory 把它标成 `skipped`，
  // 只把 status 改回 active 的话，清扫只查 `distill_state=pending` —— 这条**永远不会再蒸馏、
  // 也就永远补不回向量**（隔离条目按设计无向量）。改回 pending 后下一轮清扫会改写正文并重建向量。
  // 只认 `skipped`：`done` 已蒸馏过不白烧，`traits/persona/journal` 归别的管线，
  // `failed` 是连败放弃的，三者都保持原样。
  const requeueDistill = str(source.distill_state) === 'skipped'
  await client.update(names.personal, esId, {
    status: 'active',
    // 置 null 而不是删字段：ES 的 exists 对 null 返回 false，效果等价且不需要脚本权限
    quarantine_reason: null,
    ...(requeueDistill ? { distill_state: 'pending' } : {}),
    updated_at: now,
  }, { refresh: 'wait_for' })
  await invalidateInjectCacheForPanel('restore')

  const embeddingMissing = !Array.isArray(source.embedding) || source.embedding.length === 0
  console.error(`[memory-es-panel] 恢复隔离 esId=${esId} embeddingMissing=${embeddingMissing} requeueDistill=${requeueDistill}`)
  json(res, 200, {
    ok: true,
    value: { esId, status: 'active', embeddingMissing, requeueDistill, at: now },
  })
}

/** 待裁决列表：读团队库（reader 有 team 读权限），连同冲突对象一起返回 */
/**
 * 当前心情（阶段 6.2）。读固定文档 `__mood__`；不存在就是中性，不报错。
 *
 * 面板只**展示**，不提供改状态的入口：情绪只由事件驱动，让人手动改等于允许伪造情绪。
 */
async function handleMood(ctx, res) {
  const configRow = findEntryRow(ctx)
  if (!configRow.ok) return json(res, 503, { ok: false, error: configRow.error })
  const names = indexNames(configRow.value)
  const client = createReadClient(() => resolveClientConfig(ctx))
  try {
    const doc = await client.search(names.personal, {
      size: 1,
      query: { term: { memory_id: '__mood__' } },
      _source: { excludes: ['embedding', 'content'] },
    })
    const hit = doc.hits?.hits?.[0]
    if (!hit) return json(res, 200, { ok: true, value: { exists: false, valence: 0, arousal: 0, events: [] } })
    const src = hit._source ?? {}
    return json(res, 200, {
      ok: true,
      value: {
        exists: true,
        valence: typeof src.mood_valence === 'number' ? src.mood_valence : 0,
        arousal: typeof src.mood_arousal === 'number' ? src.mood_arousal : 0,
        updatedAt: str(src.mood_updated_at),
        events: Array.isArray(src.mood_events) ? src.mood_events.slice(0, 8) : [],
      },
    })
  } catch (err) {
    // 打一行日志：面板"看起来没数据"时，光看界面分不清是没记录还是查询挂了
    console.error(`[记忆库面板] /mood 查询失败：${String(err?.message ?? err).slice(0, 200)}`)
    return json(res, 200, { ok: true, value: { exists: false, valence: 0, arousal: 0, events: [], note: String(err).slice(0, 160) } })
  }
}

/**
 * 内置工程纪律的**面板展示副本**（顺序即注入顺序）。
 *
 * 唯一真源是 `src/prompt.ts` 的 `PERSONA_DISCIPLINE_PROMPT`。面板是独立的 bundle 条目，
 * 按文件头的约定**不 import 主插件产物**（主产物要宿主 ctx 才有意义，且会把工具注册带进来），
 * 所以这里留一份只读副本——与 CA 路径同一套取舍。
 *
 * 漂移由 `tests/discipline-parity.test.ts` 对拍钉住：改了 src 没改这里（或反过来）会红。
 */
const BUILTIN_DISCIPLINE_RULES = [
  {
    title: '工程严谨性不打折',
    body: '不因为换了口气就降低准确性、省略关键细节，或用角色扮演代替真实结论。',
  },
  {
    title: '技术内容原样呈现',
    body: '代码、命令、路径、报错一律照实，不为了可爱或顺口而改写。',
  },
  {
    title: '不确定就说不确定',
    body: '拿不准的地方直说并给验证办法；不猜着往下做，不编造事实与能力。',
  },
  {
    title: '工具规则照常遵守',
    body: '该调工具就调、该等审批就等；人格不改变任何工具权限与安全边界。',
  },
  {
    title: '改完必先审计再提交',
    body: '代码改动完成后，必须单独做一次代码审计，与实现过程分开；检查正确性、边界条件、安全风险与影响面（调用方、配置、数据），给出明确的通过/不通过结论。不通过先修再重审；未通过审计不得 commit，也不得以「测试跑过了」代替审计。',
  },
  {
    title: '一句话切换',
    body: '用户说「用普通语气」或「关掉人格」时，立刻切回简洁中性口吻，不再扮演。',
  },
]

/** 待采纳的 identity 候选（阶段 7.2 产出，status=pending） */
/**
 * 阶段 9.4：人格。
 *
 * `seed` 是部署者写在配置里的人格内核，`entries` 是 9.3 学出来、**已 approve** 的倾向。
 * 两者分开返回，前端才能把「你定的」和「我长的」显示成两层。
 */
async function handlePersonaGet(ctx, res) {
  const configRow = findEntryRow(ctx)
  if (!configRow.ok) return json(res, 503, { ok: false, error: configRow.error })
  const config = configRow.value
  const names = indexNames(config)
  const client = createReadClient(() => resolveClientConfig(ctx))

  const [active, pending] = await Promise.all([
    client.search(names.personal, {
      size: 50,
      _source: ['memory_id', 'content', 'created_at', 'updated_at'],
      sort: [{ updated_at: 'desc' }],
      query: { bool: { filter: [{ term: { status: 'active' } }, { term: { memory_type: 'persona' } }] } },
    }),
    client.search(names.personal, {
      size: 0,
      query: { bool: { filter: [{ term: { status: 'pending' } }, { term: { memory_type: 'persona' } }] } },
      track_total_hits: true,
    }),
  ])

  const persona = config.persona ?? {}
  const seed = str(persona.seed)
  const tier = persona.tier === 'full' ? 'full' : 'lite'
  // 面板预览要显示「这个档位真正注入什么」，而不是带 frontmatter 与标记的源文件
  const seedRendered = renderPersonaText(seed, tier)
  return json(res, 200, {
    ok: true,
    value: {
      enabled: persona.enabled !== false,
      tier,
      // 纪律段：独立于人设，任何档位都注入（阶段 14）
      // builtin 是内置 6 条的原文，只给面板展示用——注入时由 src/prompt.ts 自己拼，
      // 前端改不了它（写接口只有 extra / enabled 两个字段）。
      discipline: {
        enabled: persona.discipline?.enabled !== false,
        extra: str(persona.discipline?.extra),
        builtin: BUILTIN_DISCIPLINE_RULES,
      },
      seed,
      seedLength: seed.trim().length,
      // rendered*：当前档位渲染后的文本与字数（预览与标题都用它）
      seedRendered,
      renderedLength: seedRendered.replace(/\s/g, '').length,
      entries: (active.hits?.hits ?? []).map((hit) => ({
        memoryId: str(hit._source?.memory_id),
        content: str(hit._source?.content),
        updatedAt: str(hit._source?.updated_at),
      })),
      pendingCount: pending.hits?.total?.value ?? 0,
    },
  })
}

/**
 * 表情包目录：配置里可能是 `~`、`~/xxx` 或绝对路径。
 * 列表与缩略图两条路都用它，免得两边各算一次、算歪了就是「列得出来但读不到图」。
 */
function resolveStickerDir(configRow) {
  const stickers = configRow.value.stickers ?? {}
  const rawDir = str(stickers.dir) === '' ? '~/.dsh/stickers' : str(stickers.dir)
  if (rawDir === '~') return homedir()
  return rawDir.startsWith('~/') ? join(homedir(), rawDir.slice(2)) : rawDir
}

/** 允许预览的图片类型（不收 svg：它能带脚本）。 */
const STICKER_MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
}

/** 单张图上限：面板只做预览，超大的图不该顺着这个接口灌进浏览器。 */
const STICKER_MAX_BYTES = 5 * 1024 * 1024

/**
 * 阶段 9.4 补：表情包缩略图。
 *
 * 浏览器读不了 `~/.dsh/stickers`（那是宿主的磁盘），所以面板里的预览必须由宿主读给它。
 * 安全靠两条硬规则：
 *  1. `basename(file) === file` —— 挡住 `../` 与绝对路径，只能读该目录下的文件；
 *  2. 扩展名白名单 —— 挡住 svg（可带脚本）以及目录里的任何非图片文件。
 */
async function handleStickerImageGet(ctx, res, url) {
  const configRow = findEntryRow(ctx)
  if (!configRow.ok) return json(res, 503, { ok: false, error: configRow.error })
  const dir = resolveStickerDir(configRow)
  const requested = str(url.searchParams.get('file') ?? '')
  const name = basename(requested)
  const ext = extname(name).toLowerCase()
  if (name === '' || name !== requested || !(ext in STICKER_MIME)) {
    return json(res, 400, { ok: false, error: '只支持读取表情包目录里的图片文件' })
  }
  const abs = join(dir, name)
  let size = 0
  try {
    size = statSync(abs).size
  } catch {
    return json(res, 404, { ok: false, error: `文件不存在：${name}` })
  }
  if (size > STICKER_MAX_BYTES) {
    return json(res, 413, { ok: false, error: `图片超过 5 MiB：${name}` })
  }
  let body
  try {
    body = readFileSync(abs)
  } catch (error) {
    return json(res, 500, { ok: false, error: String(error?.message ?? error) })
  }
  res.writeHead(200, {
    'content-type': STICKER_MIME[ext],
    'content-length': body.length,
    // 文件名一般不变、内容偶尔替换：5 分钟够用，别每次展开卡片都重读一遍
    'cache-control': 'private, max-age=300',
    'content-disposition': 'inline',
  })
  res.end(body)
}

/**
 * 自更新：面板上的「有新版本」红点与手动更新（2026-11-19）。
 *
 * 状态在 `lib/update-runtime.js` 里（index.ts 装配自更新时注册的同一份 deps），
 * 这里只是把它读出来给浏览器。检查结果缓存 5 分钟：同一台宿主机上十几个容器
 * 共用一个出口 IP，逐个查 npm/GitHub 会把未认证额度打光。
 */
let updateCheckCache = { at: 0, value: null }
const UPDATE_CHECK_TTL_MS = 5 * 60_000

/** 懒加载运行时模块：抓不到就当作「这台实例没开自更新」，面板不显示红点 */
async function loadUpdateRuntime() {
  try {
    return await import('../lib/update-runtime.js')
  } catch {
    return null
  }
}

/** 最新版本号。用 npm registry 而不是 GitHub API：限流宽松得多，响应也小。 */
async function fetchLatestVersion() {
  try {
    const response = await fetch('https://registry.npmjs.org/dsh-memory-es/latest', {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(15_000),
    })
    if (!response.ok) return ''
    const body = await response.json()
    return typeof body.version === 'string' ? body.version : ''
  } catch {
    return ''
  }
}

async function handleUpdateCheck(ctx, res) {
  const runtime = await loadUpdateRuntime()
  const deps = runtime !== null && typeof runtime.getUpdateDeps === 'function' ? runtime.getUpdateDeps() : null
  if (deps === null) return json(res, 200, { ok: true, value: { enabled: false } })

  const now = Date.now()
  if (updateCheckCache.value !== null && now - updateCheckCache.at < UPDATE_CHECK_TTL_MS) {
    return json(res, 200, { ok: true, value: updateCheckCache.value })
  }

  const { compareVersions, readUpdateState } = await import('../lib/update.js')
  const state = readUpdateState(deps.stateDir)
  const latest = await fetchLatestVersion()
  const value = {
    enabled: true,
    current: deps.localVersion,
    latest,
    hasUpdate: latest !== '' && compareVersions(latest, deps.localVersion) > 0,
    lastAction: state.lastAction ?? '',
    lastResult: state.lastResult ?? '',
    lastCheckAt: state.lastCheckAt ?? '',
    running: typeof runtime.isUpdateRunning === 'function' ? runtime.isUpdateRunning() : false,
  }
  // 查不到最新版（离线/限流）时不写缓存，否则会把「没有更新」记住 5 分钟
  if (latest !== '') updateCheckCache = { at: now, value }
  return json(res, 200, { ok: true, value })
}

/**
 * 手动触发一次更新。
 *
 * 立即返回 202，真正的安装在后台跑：runUpdate 成功后会延迟 60 秒退出进程，
 * 由容器/服务管理器拉起新代码——这一点和每天 06:00 的自动更新完全一样。
 */
async function handleUpdateRun(ctx, res) {
  // 2026-11-28 审计：这条原来没有管理员门，任何能打开面板的会话都能让宿主
  // 装新版本并重启（别的维护接口都有 requireAdmin，唯独它漏了）。
  if (!requireAdmin(ctx, res)) return
  const runtime = await loadUpdateRuntime()
  const deps = runtime !== null && typeof runtime.getUpdateDeps === 'function' ? runtime.getUpdateDeps() : null
  if (deps === null) return json(res, 503, { ok: false, error: '这台实例没有开启自更新（update.enabled=false）' })
  if (typeof runtime.isUpdateRunning === 'function' && runtime.isUpdateRunning()) {
    return json(res, 409, { ok: false, error: '已经有一轮更新在进行，稍等它结束' })
  }
  runtime.markUpdateRunning(true)
  const { runUpdate } = await import('../lib/update.js')
  void (async () => {
    try {
      const outcome = await runUpdate(deps)
      console.error(`[memory-es] 手动更新：${outcome.action}（${outcome.reason}）`)
    } catch (error) {
      console.error(`[memory-es] 手动更新失败：${String(error?.message ?? error)}`)
    } finally {
      runtime.markUpdateRunning(false)
      // 结果写回缓存前的旧值已无意义，清掉让面板下次重新查
      updateCheckCache = { at: 0, value: null }
    }
  })()
  return json(res, 202, { ok: true, value: { started: true } })
}

/**
 * 星图皮肤素材（2026-11-18）：背景立绘与背景视频。
 *
 * 这两份文件是**纯视觉资源**，只被星图的绘制层读取，不参与任何记忆的读写、检索与索引。
 * 浏览器读不到插件的磁盘，所以由宿主读给它；安全口径与贴纸一致：
 *  1. `basename(file) === file` —— 挡住 `../` 与绝对路径；
 *  2. 扩展名白名单 —— 只认图片与 mp4，不给目录里任何别的文件开门。
 *
 * 额外支持单段 Range：背景视频 2.7 MiB，Safari 的 `<video>` 一定要 206 才肯播，
 * 全量 200 在部分浏览器上会直接不出画面。
 */
const SKIN_MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.mp4': 'video/mp4',
}

/** 素材目录：随包发布（panel/assets/skin），不是用户目录——换台机器装上也一样有。 */
const SKIN_DIR = fileURLToPath(new URL('./assets/skin', import.meta.url))
const SKIN_MAX_BYTES = 12 * 1024 * 1024

function handleSkinAsset(ctx, res, req, url) {
  const requested = str(url.searchParams.get('file') ?? '')
  const name = basename(requested)
  const ext = extname(name).toLowerCase()
  if (name === '' || name !== requested || !(ext in SKIN_MIME)) {
    return json(res, 400, { ok: false, error: '只支持读取皮肤素材目录里的图片或 mp4' })
  }
  const abs = join(SKIN_DIR, name)
  let size = 0
  try {
    size = statSync(abs).size
  } catch {
    return json(res, 404, { ok: false, error: `文件不存在：${name}` })
  }
  if (size > SKIN_MAX_BYTES) {
    return json(res, 413, { ok: false, error: `素材超过 12 MiB：${name}` })
  }

  const headers = {
    'content-type': SKIN_MIME[ext],
    // 素材随版本走、文件名不变：一小时缓存够用，切皮肤不必重下 4.7 MiB
    'cache-control': 'private, max-age=3600',
    'accept-ranges': 'bytes',
  }

  // 单段 Range（`bytes=0-` / `bytes=100-200`）；多段不支持，直接回全量
  const range = str(req?.headers?.range ?? '')
  const match = /^bytes=(\d*)-(\d*)$/.exec(range)
  if (match !== null) {
    const hasStart = match[1] !== ''
    const hasEnd = match[2] !== ''
    let start = hasStart ? Number(match[1]) : 0
    let end = hasEnd ? Number(match[2]) : size - 1
    if (!hasStart && hasEnd) {
      // `bytes=-500`：最后 500 字节
      start = Math.max(0, size - end)
      end = size - 1
    }
    if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= size) {
      res.writeHead(416, { 'content-range': `bytes */${size}` })
      return res.end()
    }
    end = Math.min(end, size - 1)
    res.writeHead(206, {
      ...headers,
      'content-range': `bytes ${start}-${end}/${size}`,
      'content-length': end - start + 1,
    })
    // 浏览器中途切走（换皮肤/关页签）会提前断开：流报错不能把宿主带崩
    const stream = createReadStream(abs, { start, end })
    stream.on('error', () => {
      try {
        res.destroy()
      } catch {
        // 已经断了，什么都不用做
      }
    })
    stream.pipe(res)
    return
  }

  res.writeHead(200, { ...headers, 'content-length': size })
  const full = createReadStream(abs)
  full.on('error', () => {
    try {
      res.destroy()
    } catch {
      // 同上
    }
  })
  full.pipe(res)
}

/**
 * 阶段 9.4：表情包。
 *
 * 图片不进仓库（阶段 9.2 定的），所以这里只负责**列出目录里实际有什么**：
 * `exists=false` 说明 stickers.json 里写了但文件不在，前端用红色标出来——
 * 这比"贴了图但显示不出来"好排查得多。
 */
async function handleStickersGet(ctx, res) {
  const configRow = findEntryRow(ctx)
  if (!configRow.ok) return json(res, 503, { ok: false, error: configRow.error })
  const stickers = configRow.value.stickers ?? {}
  const dir = resolveStickerDir(configRow)

  let items = []
  let error = ''
  try {
    const parsed = JSON.parse(readFileSync(join(dir, 'stickers.json'), 'utf8'))
    const list = Array.isArray(parsed.items) ? parsed.items : []
    items = list
      .filter((item) => item && typeof item.file === 'string')
      .map((item) => ({
        id: str(item.id),
        label: str(item.label),
        file: str(item.file),
        when: str(item.when),
        exists: existsSync(join(dir, str(item.file))),
      }))
  } catch (err) {
    // 目录不存在是常态（图片不进仓库），这里不当错误刷屏，只回一句可读的提示
    error = `没有读到 ${join(dir, 'stickers.json')}`
  }

  return json(res, 200, {
    ok: true,
    value: {
      enabled: stickers.enabled !== false,
      dir,
      maxPerTurn: Number.isFinite(stickers.maxPerTurn) ? stickers.maxPerTurn : 1,
      items,
      error,
    },
  })
}

const STICKER_LABEL_MAX = 24
const STICKER_WHEN_MAX = 160
const STICKER_NOTE_MAX = 200
const STICKER_NAME_MAX = 60
/** 上传体上限：base64 约为原始字节的 4/3，5 MiB 的图约 6.8 MB，留 8 MiB 余量 */
const STICKER_UPLOAD_LIMIT = 8 * 1024 * 1024

/** 自定义表情的 id：custom-N 递增，别去改已有条目占用的编号 */
function nextCustomStickerId(items) {
  let max = 0
  for (const item of Array.isArray(items) ? items : []) {
    const match = /^custom-(\d+)$/.exec(str(item?.id))
    if (match) max = Math.max(max, Number(match[1]))
  }
  return `custom-${max + 1}`
}

/** 备份文件名后缀：带上时分秒，出问题时一眼能看出是哪次写入前的版本 */
function timestampSuffix() {
  const now = new Date()
  const pad = (value) => String(value).padStart(2, '0')
  return (
    `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}` +
    `-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  )
}

/**
 * 阶段 9.4 补：在线添加表情包。
 *
 * 浏览器读不到宿主磁盘，所以只能把图 base64 传上来、由宿主落盘。读写规则与预览接口同源
 * （扩展名白名单、5 MiB 上限、只认 basename），写入侧另加三条：
 *  1. 同名文件已存在就拒绝——那是用户自己放进去的图，不覆盖；
 *  2. 先落图片、再写 stickers.json；清单写失败就把刚落的图删掉，不留「清单里没有的孤儿图」；
 *  3. 写清单前先备份、写走 tmp + rename：坏在半路也不会留下半截 JSON。
 *
 * 为什么「什么时候用」必填：模型就是靠这一句话决定贴哪张，缺了它这张图永远贴不出来。
 */
async function handleStickerAdd(ctx, res, req) {
  // 唯一写宿主磁盘的入口，同样要管理员（2026-11-02 评审）
  if (!requireAdmin(ctx, res)) return
  const configRow = findEntryRow(ctx)
  if (!configRow.ok) return json(res, 503, { ok: false, error: configRow.error })
  const stickers = configRow.value.stickers ?? {}
  const dir = resolveStickerDir(configRow)

  const body = await readJsonBody(req, STICKER_UPLOAD_LIMIT)
  if (!body.ok) return json(res, 413, { ok: false, error: `${body.error}（单张图片上限 5 MiB）` })
  const input = body.value && typeof body.value === 'object' ? body.value : {}

  const label = str(input.label).trim()
  const when = str(input.when).trim()
  const note = str(input.note).trim()
  if (label === '') return json(res, 400, { ok: false, error: '名称不能为空' })
  if (label.length > STICKER_LABEL_MAX) return json(res, 400, { ok: false, error: `名称不能超过 ${STICKER_LABEL_MAX} 个字` })
  if (when === '') return json(res, 400, { ok: false, error: '「什么时候用」不能为空：模型靠它决定贴哪张' })
  if (when.length > STICKER_WHEN_MAX) return json(res, 400, { ok: false, error: `「什么时候用」不能超过 ${STICKER_WHEN_MAX} 个字` })
  if (note.length > STICKER_NOTE_MAX) return json(res, 400, { ok: false, error: `外观描述不能超过 ${STICKER_NOTE_MAX} 个字` })

  const rawFile = input.file && typeof input.file === 'object' ? input.file : {}
  const dataUrl = str(rawFile.dataUrl)
  const parsedUrl = /^data:([^;,]+);base64,([\s\S]+)$/.exec(dataUrl)
  if (parsedUrl === null) {
    return json(res, 400, { ok: false, error: '图片数据格式不对（需要 data:image/…;base64,…）' })
  }
  const mime = parsedUrl[1].trim().toLowerCase()
  const ext = Object.keys(STICKER_MIME).find((candidate) => STICKER_MIME[candidate] === mime)
  if (ext === undefined) {
    return json(res, 400, { ok: false, error: '只支持 png / jpeg / webp / gif（不收 svg，它能带脚本）' })
  }

  let buffer
  try {
    buffer = Buffer.from(parsedUrl[2].replace(/\s+/g, ''), 'base64')
  } catch {
    return json(res, 400, { ok: false, error: '图片内容无法解码' })
  }
  if (buffer.length === 0) return json(res, 400, { ok: false, error: '图片内容为空' })
  if (buffer.length > STICKER_MAX_BYTES) {
    return json(res, 413, { ok: false, error: `图片超过 ${Math.round(STICKER_MAX_BYTES / 1024 / 1024)} MiB` })
  }

  // 文件名：取原名的 basename，扩展名以 MIME 为准——名字叫 .png 而内容其实是 jpeg 时，
  // 直接沿用原名会让浏览器按错的内容类型解码
  const rawName = str(rawFile.name).trim()
  const stem = rawName === '' ? label : basename(rawName).replace(/\.[^.]*$/, '')
  // 去掉路径分隔符与 Windows 保留字符；控制字符一并清掉，免得文件名里藏换行
  const safeStem = stem.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '').trim().slice(0, STICKER_NAME_MAX)
  const fileName = `${safeStem === '' ? 'sticker' : safeStem}${ext}`

  const jsonPath = join(dir, 'stickers.json')
  let doc
  if (existsSync(jsonPath)) {
    try {
      doc = JSON.parse(readFileSync(jsonPath, 'utf8'))
    } catch {
      // 坏 JSON 不覆盖：里面可能是手写到一半的定义，吞掉等于把已有表情包删了
      return json(res, 500, { ok: false, error: `${jsonPath} 不是合法 JSON，先修好再加` })
    }
    if (typeof doc !== 'object' || doc === null || Array.isArray(doc)) {
      return json(res, 500, { ok: false, error: `${jsonPath} 结构不对（需要对象），先修好再加` })
    }
  } else {
    // 目录/清单都没有是常态（图片不进仓库），那就按默认起一个新清单
    doc = {
      version: 1,
      maxPerTurn: Number.isFinite(stickers.maxPerTurn) ? stickers.maxPerTurn : 1,
      items: [],
    }
  }
  if (!Array.isArray(doc.items)) doc.items = []

  if (existsSync(join(dir, fileName))) {
    return json(res, 409, { ok: false, error: `同名文件已存在：${fileName}（换个名字再传，不覆盖已有的图）` })
  }

  try {
    mkdirSync(dir, { recursive: true })
    const tmpImage = join(dir, `.${fileName}.tmp-${process.pid}`)
    writeFileSync(tmpImage, buffer)
    renameSync(tmpImage, join(dir, fileName))
  } catch (error) {
    return json(res, 500, { ok: false, error: `图片保存失败：${String(error?.message ?? error)}` })
  }

  const item = { id: nextCustomStickerId(doc.items), label, file: fileName, when, ...(note === '' ? {} : { note }) }
  doc.items.push(item)

  try {
    if (existsSync(jsonPath)) copyFileSync(jsonPath, `${jsonPath}.bak-${timestampSuffix()}`)
    const tmpJson = `${jsonPath}.tmp-${process.pid}`
    writeFileSync(tmpJson, `${JSON.stringify(doc, null, 2)}\n`, 'utf8')
    renameSync(tmpJson, jsonPath)
  } catch (error) {
    // 清单没写成：撤掉刚落的图，保持「目录里有什么」与「清单里有什么」一致
    try {
      unlinkSync(join(dir, fileName))
    } catch {
      // 删不掉就留下孤儿图，比留下一条指向不存在文件的清单好
    }
    return json(res, 500, { ok: false, error: `stickers.json 写入失败：${String(error?.message ?? error)}` })
  }

  return json(res, 200, {
    ok: true,
    value: { id: item.id, file: fileName, label, when, total: doc.items.length },
  })
}

/**
 * 阶段 9.4：日记。
 *
 * 取「我这边发生过什么」：人格与自述条目的状态变迁（active / archived），按更新时间倒序。
 * 刻意不混入记忆浏览的主列表——那是"我知道什么"，这里是"我怎么变成现在这样"。
 */
async function handleDiaryGet(ctx, res, url) {
  const configRow = findEntryRow(ctx)
  if (!configRow.ok) return json(res, 503, { ok: false, error: configRow.error })
  const names = indexNames(configRow.value)
  const client = createReadClient(() => resolveClientConfig(ctx))
  const size = Math.min(100, Math.max(1, Number.parseInt(url.searchParams.get('size') ?? '30', 10) || 30))

  const [result, journalResult] = await Promise.all([
    client.search(names.personal, {
      size,
      _source: ['memory_id', 'content', 'status', 'memory_type', 'updated_at'],
      sort: [{ updated_at: 'desc' }],
      query: {
        bool: {
          filter: [
            { terms: { memory_type: ['persona', 'identity'] } },
            { terms: { status: ['active', 'archived'] } },
          ],
        },
      },
    }),
    // 「每日回顾」是另一类：按天一段，直接生效（不进审核队列）
    client.search(names.personal, {
      size: 30,
      _source: ['memory_id', 'content', 'created_at', 'updated_at', 'day'],
      sort: [{ created_at: 'desc' }],
      query: { bool: { filter: [{ term: { memory_type: 'journal' } }] } },
    }),
  ])

  const rows = (result.hits?.hits ?? []).map((hit) => ({
    memoryId: str(hit._source?.memory_id),
    content: str(hit._source?.content),
    status: str(hit._source?.status),
    memoryType: str(hit._source?.memory_type),
    updatedAt: str(hit._source?.updated_at),
  }))
  const journals = (journalResult.hits?.hits ?? []).map((hit) => {
    const source = (hit._source ?? {})
    const day = typeof source.day === 'string' && source.day !== ''
      ? source.day
      : String(source.created_at ?? '').slice(0, 10)
    return {
      date: day,
      content: String(source.content ?? ''),
      memoryId: String(source.memory_id ?? ''),
    }
  })
  return json(res, 200, { ok: true, value: { rows, journals } })
}

async function handleIdentityPending(ctx, res, url) {
  const configRow = findEntryRow(ctx)
  if (!configRow.ok) return json(res, 503, { ok: false, error: configRow.error })
  const names = indexNames(configRow.value)
  const client = createReadClient(() => resolveClientConfig(ctx))
  const size = Math.min(100, Math.max(1, Number.parseInt(url.searchParams.get('size') ?? '20', 10) || 20))
  const result = await client.search(names.personal, {
    size,
    _source: ['memory_id', 'content', 'memory_type', 'evidence_ids', 'created_at'],
    sort: [{ created_at: 'desc' }],
    // 阶段 9.4：人格候选也走这个闸门（approve 之后才进提示段）
    query: { bool: { filter: [{ term: { status: 'pending' } }, { terms: { memory_type: ['identity', 'persona'] } }] } },
  })
  const rows = (result.hits?.hits ?? []).map((hit) => ({
    memoryId: str(hit._source?.memory_id),
    content: str(hit._source?.content),
    memoryType: str(hit._source?.memory_type),
    evidenceCount: Array.isArray(hit._source?.evidence_ids) ? hit._source.evidence_ids.length : 0,
    createdAt: str(hit._source?.created_at),
  }))
  return json(res, 200, { ok: true, value: { rows } })
}

/**
 * 采纳闸门的规则判定（纯函数，导出给测试）。
 *
 * ⚠️ 分支顺序是硬要求：anchor 的目标状态就是 active，所以必须先判 anchor、再判 pending。
 * 反过来写会让「设为锚点」永远返回「只有 pending 能被采纳」（2026-11-05 的 bug）。
 * 规则与 src/memory/review.ts 的 setAnchor 保持一致：identity + active。
 */
export function classifyIdentityAction(memoryType, status, action) {
  const type = typeof memoryType === 'string' ? memoryType : ''
  const state = typeof status === 'string' ? status : ''
  if (!['identity', 'persona'].includes(type)) {
    return { ok: false, error: `这条是 ${type || '未知'}，不能走采纳闸门（只收 identity / persona）` }
  }
  if (action === 'anchor') {
    if (type !== 'identity') return { ok: false, error: `这条的类型是 ${type || '未知'}，不是 identity，不能设锚点` }
    if (state !== 'active') return { ok: false, error: `只有生效中的自述能设锚点（当前 ${state}）` }
    return { ok: true }
  }
  if (state !== 'pending') return { ok: false, error: `这条当前状态是 ${state}（只有 pending 能被采纳）` }
  return { ok: true }
}

/** 采纳 / 拒绝一条候选。规则与 src/memory/review.ts 必须一致（两份实现，改一处要改两处）。 */
async function handleIdentityReview(ctx, res, req) {
  const body = await readJsonBody(req)
  if (!body.ok) return json(res, 400, { ok: false, error: body.error })
  const memoryId = str(body.value.memory_id)
  const action = str(body.value.action)
  const note = str(body.value.note)
  if (memoryId === '') return json(res, 400, { ok: false, error: '缺少 memory_id' })
  if (action !== 'approve' && action !== 'reject' && action !== 'anchor') {
    return json(res, 400, { ok: false, error: 'action 只能是 approve / reject / anchor' })
  }

  const configRow = findEntryRow(ctx)
  if (!configRow.ok) return json(res, 503, { ok: false, error: configRow.error })
  const config = configRow.value
  const names = indexNames(config)
  const writer = createReadClient(() => resolveClientConfig(ctx, 'personal-writer'))
  const reader = createReadClient(() => resolveClientConfig(ctx))

  // 先读校验：类型与状态的可操作性统一由 classifyIdentityAction 判定（顺序见该函数的注释）。
  const found = await reader.search(names.personal, {
    size: 1,
    query: { bool: { filter: [{ term: { memory_id: memoryId } }] } },
    _source: ['memory_id', 'status', 'memory_type'],
  })
  const src = found.hits?.hits?.[0]?._source
  if (!src) return json(res, 404, { ok: false, error: `找不到条目 ${memoryId}` })
  const verdict = classifyIdentityAction(str(src.memory_type), str(src.status), action)
  if (!verdict.ok) return json(res, 409, { ok: false, error: verdict.error })

  // 锚点：不改 status，只改 anchor 标志（规则与 src/memory/review.ts 的 setAnchor 一致）
  if (action === 'anchor') {
    const anchor = body.value.anchor !== false
    const anchorAt = new Date().toISOString()
    await writer.update(names.personal, memoryId, { anchor, updated_at: anchorAt }, { refresh: 'wait_for' })
    // 审计必须与工具层同口径：面板点一下和 memory_review 调一次，审核流水里都该有一条
    const anchorAudit = {
      event: anchor ? 'identity_anchor_set' : 'identity_anchor_cleared',
      actor: config.identity.userId,
      at: anchorAt,
      subject_type: 'personal_memory',
      subject_id: memoryId,
      memory_id: memoryId,
      from_state: 'active',
      to_state: 'active',
      reason: anchor ? 'identity_anchor_set' : 'identity_anchor_cleared',
      note: anchor ? '设为锚点：提炼不再归纳它' : '取消锚点',
    }
    let anchorAuditState = 'personal_only'
    try {
      await writer.index(names.personalAudit, anchorAudit, { refresh: 'wait_for' })
      try {
        const consolidator = createReadClient(() => resolveClientConfig(ctx, 'consolidator'))
        await consolidator.index(names.audit, anchorAudit, { refresh: 'wait_for' })
        anchorAuditState = 'ok'
      } catch {
        /* 团队库写不了就只留个人那份 */
      }
    } catch {
      anchorAuditState = 'failed'
    }
    return json(res, 200, { ok: true, value: { memoryId, status: 'active', anchor, audit: anchorAuditState } })
  }

  // 走到这里只剩采纳 / 拒绝（pending 校验已在 classifyIdentityAction 里）
  const target = action === 'approve' ? 'active' : 'archived'
  const at = new Date().toISOString()
  await writer.update(
    names.personal,
    memoryId,
    { status: target, updated_at: at, reviewed_at: at, reviewed_by: config.identity.userId, ...(note === '' ? {} : { review_note: note }) },
    { refresh: 'wait_for' },
  )
  await invalidateInjectCacheForPanel('identity-review')

  // 审计：个人那份必写，共享那份尽力（与工具侧同口径）
  const auditDoc = {
    event: action === 'approve' ? 'identity_approved' : 'identity_rejected',
    actor: config.identity.userId,
    at,
    subject_type: 'personal_memory',
    subject_id: memoryId,
    memory_id: memoryId,
    from_state: 'pending',
    to_state: target,
    reason: action === 'approve' ? 'identity_approved' : 'identity_rejected',
    ...(note === '' ? {} : { note }),
  }
  let audit = 'personal_only'
  try {
    await writer.index(names.personalAudit, auditDoc, { refresh: 'wait_for' })
    audit = 'ok'
    try {
      const consolidator = createReadClient(() => resolveClientConfig(ctx, 'consolidator'))
      await consolidator.index(names.audit, auditDoc, { refresh: 'wait_for' })
    } catch {
      audit = 'personal_only'
    }
  } catch (err) {
    audit = 'failed'
  }

  return json(res, 200, { ok: true, value: { memoryId, status: target, audit } })
}

/** 生效中的自述（status=active 的 identity）+ 锚点状态（阶段 7.5） */
async function handleIdentityActive(ctx, res, url) {
  const configRow = findEntryRow(ctx)
  if (!configRow.ok) return json(res, 503, { ok: false, error: configRow.error })
  const names = indexNames(configRow.value)
  const client = createReadClient(() => resolveClientConfig(ctx))
  const size = Math.min(100, Math.max(1, Number.parseInt(url.searchParams.get('size') ?? '50', 10) || 50))
  const result = await client.search(names.personal, {
    size,
    _source: ['memory_id', 'content', 'anchor', 'updated_at', 'supersedes'],
    sort: [{ updated_at: 'desc' }],
    query: { bool: { filter: [{ term: { status: 'active' } }, { term: { memory_type: 'identity' } }] } },
  })
  const rows = (result.hits?.hits ?? []).map((hit) => ({
    memoryId: str(hit._source?.memory_id),
    content: str(hit._source?.content),
    anchor: hit._source?.anchor === true,
    updatedAt: str(hit._source?.updated_at),
    hasHistory: str(hit._source?.supersedes) !== '',
  }))
  return json(res, 200, { ok: true, value: { rows } })
}

/** 版本链（阶段 7.4）：沿 supersedes 向旧、superseded_by 向新，最多 10 跳 */
/**
 * 取代链：沿 `supersedes` / `superseded_by` 双向走，返回「前一版…当前…被取代为」。
 *
 * 名字带 identity 是历史（最初只给自述页用），实现与身份无关：
 * 浏览页的详情抽屉复用同一份逻辑（路由 `/memories/versions`）。
 */
async function handleIdentityVersions(ctx, res, url) {
  const configRow = findEntryRow(ctx)
  if (!configRow.ok) return json(res, 503, { ok: false, error: configRow.error })
  const names = indexNames(configRow.value)
  const client = createReadClient(() => resolveClientConfig(ctx))
  const memoryId = str(url.searchParams.get('memory_id'))
  if (memoryId === '') return json(res, 400, { ok: false, error: '缺少 memory_id' })

  const readOne = async (id) => {
    const found = await client.search(names.personal, {
      size: 1,
      query: { bool: { filter: [{ term: { memory_id: id } }] } },
      _source: ['memory_id', 'content', 'status', 'supersedes', 'superseded_by', 'created_at'],
    })
    return found.hits?.hits?.[0]?._source ?? null
  }

  const start = await readOne(memoryId)
  if (start === null) return json(res, 200, { ok: true, value: { rows: [] } })

  const versions = [{ ...start, offset: 0 }]
  const seen = new Set([memoryId])

  let cursor = start
  for (let hop = 0; hop < 10; hop += 1) {
    const prev = str(cursor.supersedes)
    if (prev === '' || seen.has(prev)) break
    const doc = await readOne(prev)
    if (doc === null) break
    seen.add(prev)
    versions.unshift({ ...doc, offset: -(hop + 1) })
    cursor = doc
  }
  cursor = start
  for (let hop = 0; hop < 10; hop += 1) {
    const next = str(cursor.superseded_by)
    if (next === '' || seen.has(next)) break
    const doc = await readOne(next)
    if (doc === null) break
    seen.add(next)
    versions.push({ ...doc, offset: hop + 1 })
    cursor = doc
  }

  return json(res, 200, {
    ok: true,
    value: {
      rows: versions.map((v) => ({
        memoryId: str(v.memory_id),
        content: str(v.content),
        status: str(v.status),
        createdAt: str(v.created_at),
        offset: v.offset,
      })),
    },
  })
}

/** 个人审核流水（阶段 7.3 补强） */
async function handlePersonalAudit(ctx, res, url) {
  const configRow = findEntryRow(ctx)
  if (!configRow.ok) return json(res, 503, { ok: false, error: configRow.error })
  const names = indexNames(configRow.value)
  const client = createReadClient(() => resolveClientConfig(ctx))
  const size = Math.min(100, Math.max(1, Number.parseInt(url.searchParams.get('size') ?? '20', 10) || 20))
  try {
    const result = await client.search(names.personalAudit, {
      size,
      sort: [{ at: 'desc' }],
      query: { match_all: {} },
    })
    const rows = (result.hits?.hits ?? []).map((hit) => ({
      event: str(hit._source?.event),
      at: str(hit._source?.at),
      memoryId: str(hit._source?.memory_id),
      from: str(hit._source?.from_state),
      to: str(hit._source?.to_state),
      note: str(hit._source?.note),
    }))
    return json(res, 200, { ok: true, value: { rows } })
  } catch (err) {
    // 索引还没建时是 404：当作"还没有记录"，不当错误
    return json(res, 200, { ok: true, value: { rows: [], note: String(err).slice(0, 160) } })
  }
}

async function handlePending(ctx, res, url) {
  // 2026-11-28 审计：这里是团队库待裁决内容的全文，原来没有门——
  // 任何能打开面板的会话都能读到未审核候选（含冲突正文）。
  if (!requireAdmin(ctx, res)) return
  const configRow = findEntryRow(ctx)
  if (!configRow.ok) return json(res, 503, { ok: false, error: configRow.error })
  const config = configRow.value
  const names = indexNames(config)
  const client = createReadClient(() => resolveClientConfig(ctx))
  const size = Math.min(100, Math.max(1, Number.parseInt(url.searchParams.get('size') ?? '20', 10) || 20))
  const page = Math.max(0, Number.parseInt(url.searchParams.get('page') ?? '0', 10) || 0)

  const result = await client.search(names.team, {
    from: page * size,
    size,
    _source: { excludes: ['embedding'] },
    query: pendingQuery(),
    // promoted_at 有并列（同一次整理推上来的），补 doc_id 保证翻页稳定。
    // 注意不能用 _id：ES 默认禁止对 _id 做 fielddata 排序（400 实测过）。
    sort: [{ promoted_at: 'asc' }, { doc_id: 'asc' }],
  })
  const rows = (result.hits?.hits ?? []).map((hit) => {
    const row = projectHit(hit, 'team')
    return { ...row, conflictWith: str(hit._source?.conflict_with), reviewState: str(hit._source?.review_state) }
  })

  // 冲突对象的内容也取出来给人对照（最多 5 个不同的 conflict_with）
  const wanted = [...new Set(rows.map((row) => row.conflictWith).filter(Boolean))].slice(0, 5)
  let conflicts = []
  if (wanted.length > 0) {
    const found = await client.search(names.team, {
      size: wanted.length,
      _source: { excludes: ['embedding'] },
      query: { terms: { doc_id: wanted } },
    })
    conflicts = (found.hits?.hits ?? []).map((hit) => projectHit(hit, 'team'))
  }

  json(res, 200, {
    ok: true,
    value: {
      total: num(result.hits?.total?.value),
      page,
      size,
      rows,
      conflicts,
      canWrite: canReviewTeam(config.identity),
    },
  })
}

/**
 * 审核动作：approve / reject / withdraw。
 * 与 `consolidate/review.ts` 保持一致：approve→approved、reject→rejected+reason、
 * withdraw→status=superseded（不物理删），每个动作都写一条 `memory_audit`。
 */
async function handleReviewAction(ctx, res, docId, action, req) {
  const body = await readJsonBody(req)
  if (!body.ok) return json(res, 400, { ok: false, error: body.error })
  const input = body.value ?? {}
  const reason = str(input.reason).trim()
  if ((action === 'reject' || action === 'withdraw' || action === 'merge') && reason === '') {
    return json(res, 400, { ok: false, error: `${action} 必须填写原因` })
  }
  if (input.confirm !== true) {
    return json(res, 400, { ok: false, error: '缺少 confirm:true（写操作要显式确认）' })
  }

  // 权限前置：团队库写入只允许整理身份。普通账号（只有 reader/writer）不该走到构造客户端那步再报 500
  const configRow = findEntryRow(ctx)
  if (!configRow.ok) return json(res, 503, { ok: false, error: configRow.error })
  const identity = configRow.value.identity
  if (!canReviewTeam(identity)) {
    return json(res, 403, {
      ok: false,
      error: '当前部署没有配置整理身份（identity.consolidatorPassword 或其 Ref），审核动作不可用；请联系管理员',
    })
  }

  // 审计要能追到"谁"：actor 统一带 userId（panel:xqh），因为免费版 ES 没有安全审计日志，
  // memory_audit 是唯一的人维度证据。
  // ⚠️ 不能取请求体里的 actor：那是调用方说了算，直接调 API 就能把「谁批的」写成别人
  // （2026-10-31 巡检发现 `actor: 'cli:someone'` 会原样落进审计与 reviewed_by）。
  const actor = `panel:${identity.userId}`

  const config = configRow.value
  const names = indexNames(config)
  const writeClient = createReadClient(() => resolveClientConfig(ctx, 'consolidator'))

  // 先读一次当前状态：只允许对 pending 做 approve/reject，避免重复点
  const current = await writeClient.search(names.team, {
    size: 1,
    _source: ['doc_id', 'review_state', 'status', 'content', 'conflict_with'],
    query: { ids: { values: [docId] } },
  })
  const hit = current.hits?.hits?.[0]
  if (!hit) return json(res, 404, { ok: false, error: `团队库里没有 doc（ES id=${docId}）` })
  const currentState = str(hit._source?.review_state)
  const currentStatus = str(hit._source?.status)
  if (currentStatus !== 'active') {
    return json(res, 409, { ok: false, error: `该条目当前 status=${currentStatus}，不是 active，不能${action}` })
  }
  if ((action === 'approve' || action === 'reject' || action === 'merge') && currentState !== 'pending') {
    return json(res, 409, { ok: false, error: `该条目当前 review_state=${currentState}，不是 pending` })
  }

  const now = new Date().toISOString()
  const patch = {}
  if (action === 'approve') {
    // 阶段 40：人工审核通过 = 背书 → 可信度升到 medium、摘掉「外部内容」标记
    Object.assign(patch, {
      review_state: 'approved',
      trust_level: 'medium',
      untrusted: false,
      reviewed_at: now,
      reviewed_by: actor,
      updated_at: now,
    })
  } else if (action === 'reject') {
    Object.assign(patch, {
      review_state: 'rejected',
      status: 'rejected',
      reject_reason: reason,
      reviewed_at: now,
      reviewed_by: actor,
      updated_at: now,
    })
  } else if (action === 'merge') {
    // 阶段 40：冲突三选一的「合并」——把当前条并入它标记的冲突对象。
    // 不删文档：status 置 superseded + merged_into 指向保留的那条，两条都还能查。
    const target = str(input.into) || str(hit._source?.conflict_with)
    if (target === '') {
      return json(res, 400, { ok: false, error: 'merge 需要目标条目：该条没有 conflict_with，请在请求体里传 into' })
    }
    if (target === docId) {
      return json(res, 400, { ok: false, error: 'merge 的目标不能是自己' })
    }
    Object.assign(patch, {
      review_state: 'merged',
      status: 'superseded',
      merged_into: target,
      merge_reason: reason,
      reviewed_at: now,
      reviewed_by: actor,
      updated_at: now,
    })
  } else {
    Object.assign(patch, { status: 'superseded', reviewed_at: now, reviewed_by: actor, updated_at: now })
  }

  const updated = await writeClient.update(names.team, docId, patch, { refresh: 'wait_for' })
  await invalidateInjectCacheForPanel('review-action')

  // 审计：失败不影响主操作（与 CLI 一致），但要在响应里说明
  const auditDoc = {
    event: action === 'approve' ? 'approved' : action === 'reject' ? 'rejected' : action === 'merge' ? 'merged' : 'withdrawn',
    actor,
    at: now,
    subject_type: 'team_doc',
    subject_id: docId,
    team_doc_id: docId,
    ...(action === 'approve' ? { from_state: 'pending', to_state: 'approved' } : {}),
    ...(action === 'reject' ? { from_state: 'pending', to_state: 'rejected' } : {}),
    ...(action === 'withdraw' ? { to_state: 'superseded' } : {}),
    ...(action === 'merge' ? { from_state: 'pending', to_state: 'merged' } : {}),
    ...(reason === '' ? {} : { reason }),
  }
  let auditWritten = true
  try {
    await writeClient.index(names.audit, auditDoc, { refresh: 'wait_for' })
  } catch (error) {
    auditWritten = false
    console.error(`[memory-es-panel] 审计写入失败 ${action} ${docId}: ${String(error?.message ?? error)}`)
  }

  json(res, 200, {
    ok: true,
    value: { docId, action, result: updated?.result ?? 'unknown', auditWritten, at: now },
  })
}

/**
 * 可编辑的配置字段（只暴露安全的几个；密码不进面板）。
 *
 * ⚠️ **`es.url` / `es.caCertPath` 刻意不在这里**（2026-10-31 巡检收窄）：
 * 它们是"把 Basic Auth 凭据发往哪个地址"的开关。放进可写面，等于会话被盗后
 * 能把 `mem-admin` 的凭据导到任意主机（改 CA 还能顺带绕过校验）。
 * 而改完本来也要重启 dsh 才生效（面板自己会提示 restartRequired），
 * 所以走 profile 的 `cordis.patch.yml` 手动改，收益不比面板低、攻击面小得多。
 */
const EDITABLE = [
  { path: ['es', 'requestTimeoutMs'], label: '请求超时(ms)', type: 'number', default: 8000 },
  // ⚠️ `index.team` / `embedding.url` / `embedding.dims` 也移出了可写面（2026-11-02 评审）：
  //    · embedding.url 决定「查询与正文发给谁」，写它等于把记忆正文外发到任意主机；
  //    · index.team 是租户开关，改错会把检索指向别的团队库；
  //    · dims 必须与索引 mapping 一致，改错直接 400。
  //    和下面 es.url 同理：改完都要重启才生效，走 cordis.patch.yml 更安全。
  { path: ['embedding', 'model'], label: 'Embedding 模型', type: 'string', default: 'bge-m3' },
  // 召回质量（2026-11-02）：低置信拒答只能给布尔开关；同义词表是字典，
  // 面板表单表达不了，走 profile 的 cordis.patch.yml 配 retrieval.synonyms。
  {
    path: ['retrieval', 'abstainOnLowConfidence'],
    label: '低置信拒答',
    type: 'boolean',
    default: false,
    volatile: true,
    hint: '打开后「候选区分度不足」时返回空，而不是照给几条；实测 43 条契约 should 失败 10 → 3。同义词表 retrieval.synonyms 需在配置文件中配。',
  },
  { path: ['defaults', 'domain'], label: '默认 domain', type: 'string', default: 'general', volatile: true },
  // 自动蒸馏：默认关，打开后每次 memory_save 会在后台多花一次模型调用。
  // ⚠️ provider/model 是**三条链路共用**的模型路由：自述(traits) 与日记(journal) 默认开启，
  //    它们不看 enabled 这个开关——所以哪怕蒸馏关着也必须填，否则自述恒 0 条、日记恒不写，
  //    而且是静默失败（不报错、不写日志），只在启动时打一行红字。留空「自动取第一个模型」
  //    曾是句空头承诺（0.6.47 及更早）：宿主 listModels 门面恒抛 TypeError，根本取不到。
  { path: ['distill', 'enabled'], label: '入库自动蒸馏', type: 'boolean', default: false, hint: '打开后每次保存会后台调一次模型（花 token，但检索更准）' },
  {
    path: ['distill', 'provider'],
    label: '模型提供方',
    type: 'string',
    default: '',
    hint: '必填。自述与日记共用这条路由（与上面的蒸馏开关无关）：留空 = 不提炼，启动时打一行红字提示。例：deepseek-official',
  },
  {
    path: ['distill', 'model'],
    label: '模型名',
    type: 'string',
    default: '',
    hint: '必填。留空 = 自述恒 0 条候选、日记恒不写（不报错、不写日志）。例：deepseek-flash',
  },
  { path: ['distill', 'timeoutMs'], label: '蒸馏超时(ms)', type: 'number', default: 30000, volatile: true },
  // 阶段 9.4：人格内核允许在面板里直接改（改完写回 profile 配置，热重载后下一轮提示词生效）
  { path: ['persona', 'seed'], label: '人格内核', type: 'string', default: '', hint: '这段文字会进系统提示词；留空即不注入人格' },
  { path: ['persona', 'enabled'], label: '启用人格', type: 'boolean', default: true },
  // 阶段 9.5：每日回顾（默认开；关掉后不再调模型，已有日记保留）
  {
    path: ['journal', 'enabled'],
    label: '每日回顾',
    type: 'boolean',
    default: true,
    hint: '每天到点把当天对话压成一段，写进「人格 → 日记」的回顾栏；关掉后不再调模型',
  },
  {
    path: ['journal', 'at'],
    label: '回顾时间',
    type: 'string',
    default: '23:30',
    hint: 'HH:MM（本地时区）。过了点会补跑；同一天只写一次',
  },
  // 阶段 9.6：每日自动提炼（产物仍是待审核候选，不会自己改行为）
  {
    path: ['traits', 'enabled'],
    label: '每日自动提炼',
    type: 'boolean',
    default: true,
    hint: '每天到点替你跑一次 memory_traits；产出仍是待审核候选，采纳要人工点',
  },
  {
    path: ['traits', 'at'],
    label: '提炼时间',
    type: 'string',
    default: '02:30',
    hint: 'HH:MM（本地时区），默认 02:30',
  },
  {
    path: ['traits', 'days'],
    label: '回看天数',
    type: 'number',
    default: 14,
    volatile: true,
    hint: '提炼时回看最近多少天的记忆（1~90）',
  },
  {
    path: ['traits', 'maxPerDay'],
    label: '每天最多候选',
    type: 'number',
    default: 5,
    volatile: true,
    hint: '跨多次运行累计（定时一次 + 手动几次都算），默认 5',
  },
  {
    path: ['traits', 'maxOutput'],
    label: '单次上限',
    type: 'number',
    default: 5,
    volatile: true,
    hint: '一次模型调用最多接受几条，默认 5',
  },
  {
    path: ['traits', 'dedupMinScore'],
    label: '判重阈值',
    type: 'number',
    default: 0.85,
    volatile: true,
    hint: '同义判定的 kNN 余弦阈值，越高越严（0.7~0.99），默认 0.85；实测同义改写约 0.87，调到 0.88 以上等于不判重',
  },
  {
    path: ['traits', 'dedupMinScoreAnchored'],
    label: '锚定条目阈值',
    type: 'number',
    default: 0.82,
    volatile: true,
    hint: '对已设锚点（定稿）的自述判重更严（0.6~0.99），默认 0.82',
  },
  // 阶段 12：检索侧三个开关（默认都不改变现有行为）
  {
    path: ['retrieval', 'defaultDetail'],
    label: '缺省返回详略',
    type: 'string',
    default: 'full',
    volatile: true,
    hint: 'full = 正文最多 500 字（默认）；summary = 摘要 + 120 字，省 ~73% token，模型需要时用 memory_get 展开',
  },
  {
    path: ['retrieval', 'maxPerDomain'],
    label: '同域条数上限',
    type: 'number',
    default: 0,
    volatile: true,
    hint: '结果多样化：同一 domain 最多保留几条（0 = 关闭，默认关）',
  },
  {
    path: ['ranking', 'utilityWeight'],
    label: '效用信号强度',
    type: 'number',
    default: 0,
    volatile: true,
    hint: '按 👍/👎 提权：score × (1 + w × log1p(点赞−点踩))；0 = 关闭（默认），负效用不惩罚',
  },
  // 阶段 12：命中后供给（会改变回答风格，默认关）
  {
    path: ['prompt', 'citation'],
    label: '回答标注出处',
    type: 'boolean',
    default: false,
    volatile: true,
    hint: '打开后模型引用记忆时会标 id 前 8 位；会改变回答风格，默认关',
  },
  // 自更新（2026-11-11）：用户要求「默认开、可关」。
  // 注意这里只暴露三个键，repo / restartDelayMs 之类要改走 cordis.patch.yml。
  {
    path: ['update', 'enabled'],
    label: '自动更新',
    type: 'boolean',
    default: true,
    hint: '每天到点检查 GitHub Release，有新版就自动安装并重启（约中断 5~10 秒）；关掉后连检查也不做',
  },
  {
    path: ['update', 'at'],
    label: '检查时间',
    type: 'string',
    default: '06:00',
    hint: 'HH:MM（按 update.timeZone，默认北京时间）。管理员实例建议 05:30：先迁移索引，再让成员升级',
  },
  {
    path: ['update', 'migrate'],
    label: '负责索引迁移',
    type: 'boolean',
    default: false,
    hint: '只有管理员实例开：升级前会给索引补字段。成员实例保持关闭，只做只读体检（缺字段就等下一轮）',
  },
]

function pick(config, path) {
  let node = config
  for (const key of path) node = node?.[key]
  return node
}

/** GET /config：当前值 + 可编辑字段 + 只读的索引/身份概要（不含密码） */
async function handleConfigGet(ctx, res) {
  const configRow = findEntryRow(ctx)
  if (!configRow.ok) return json(res, 503, { ok: false, error: configRow.error })
  const value = configRow.value
  const consolidatorCredentialCheck = await describePanelCredential(ctx, value.identity.consolidatorPassword, value.identity.consolidatorPasswordRef)
  json(res, 200, {
    ok: true,
    value: {
      fields: EDITABLE.map((field) => {
        // 未显式配置时**不能**渲染成 0：0 会被当成"生效值"，而实际生效的是 schema 默认值。
        // 2026-11-01 用户看到 traits 四项全是 0 来问，就是这条占位逻辑的锅。
        const raw = pick(value, field.path)
        const missing = raw === undefined || raw === null
        return {
          key: field.path.join('.'),
          label: field.label,
          type: field.type,
          value: missing ? field.default : raw,
          isDefault: missing,
          hot: field.volatile === true,
        }
      }),
      // 2026-11-28 审计：只读区原来对**所有会话**下发 ES/embedding 地址、CA 绝对路径
      // 与三个角色用户名——那是爆破与横向的起点，而且面板本来只把这一块显示给管理员。
      // 非管理员只给标签，连接细节按 canAdmin 裁剪。
      readonly: canReviewTeam(value.identity)
        ? {
            entryLabel: configRow.label ?? '',
            personalIndex: `${value.index.personalPrefix}${value.identity.userId}`,
            teamIndex: value.index.team,
            auditIndex: AUDIT_INDEX,
            userId: value.identity.userId,
            // 连接目标只读展示：改它请编辑 profile 的 cordis.patch.yml 并重启（见 EDITABLE 的注释）
            es: `${value.es.url}（CA：${value.es.caCertPath || '系统信任库'}）`,
            reader: value.identity.readUsername,
            writer: value.identity.writerUsername,
            consolidator: value.identity.consolidatorUsername,
            consolidatorConfigured: consolidatorCredentialCheck.configured,
            embedding: `${value.embedding.model} @ ${value.embedding.url} (${value.embedding.dims}d)`,
          }
        : {
            entryLabel: configRow.label ?? '',
            userId: value.identity.userId,
            adminOnlyNote: '连接与身份细节仅管理员可见',
          },
    },
  })
}

/** POST /config：只改白名单字段，走 configEditor.edit（校验 + Loader 正常路径落盘） */
async function handleConfigWrite(ctx, res, req) {
  // 2026-11-02 评审：这个接口原来只要 confirm:true 就写，任何登录会话都能改配置
  // （而可写面里曾有 embedding.url = 记忆正文外发面）。与其它维护接口同样收口。
  if (!requireAdmin(ctx, res)) return
  const body = await readJsonBody(req)
  if (!body.ok) return json(res, 400, { ok: false, error: body.error })
  const input = body.value ?? {}
  if (input.confirm !== true) return json(res, 400, { ok: false, error: '缺少 confirm:true' })

  const editor = ctx.configEditor
  const rows = editor.configuration()
  const target = rows.find((item) => {
    const entry = item.entry ?? {}
    return [entry.id, entry.name].some(
      (label) => typeof label === 'string' && (label === ENTRY_ID || label.endsWith(`:${ENTRY_ID}`)),
    )
  })
  if (!target) return json(res, 503, { ok: false, error: `没有找到 ${ENTRY_ID} 的配置行，无法写入` })

  const rawChanges = Array.isArray(input.changes) ? input.changes : []
  /**
   * configEditor 把多行字符串序列化成**折叠标量**（`>`），而折叠会把单换行变成空格 ——
   * 人格内核粘成一行就毁了段落结构（2026-10-31 实测：存完文件里从 `seed: |` 变成 `seed: >`）。
   * 对策：写入前把单换行补成一个空行，折叠后正好还原成原来的换行。
   * 这里同时留一份原始值，供写后校验比对。
   */
  const seedDraft = rawChanges.find((c) => c?.key === 'persona.seed')?.value
  const changes = rawChanges.map((c) =>
    c?.key === 'persona.seed'
      ? { ...c, value: String(c.value ?? '').replace(/\n(?!\n)/g, '\n\n') }
      : c,
  )
  if (changes.length === 0) return json(res, 400, { ok: false, error: '没有要修改的字段' })

  const allowed = new Set(EDITABLE.map((field) => field.path.join('.')))
  for (const change of changes) {
    if (typeof change?.key !== 'string' || !allowed.has(change.key)) {
      return json(res, 400, { ok: false, error: `不可修改的字段：${change?.key}` })
    }
  }

  // 人格内核是自由文本，但要有上限：配置里塞进几十万字符会让每轮提示词组装变慢
  for (const change of changes) {
    if (change.key === 'persona.seed') {
      const text = String(change.value ?? '')
      if (text.length > 20000) {
        return json(res, 400, { ok: false, error: `人格内核过长（${text.length} 字，上限 20000）` })
      }
    }
  }

  // 保存前校验：写错配置要当场拦住，而不是等重启后 dsh 连不上 ES 才发现
  const currentRow = findEntryRow(ctx)
  const currentValue = currentRow.ok ? currentRow.value : null
  const patched = currentValue ? JSON.parse(JSON.stringify(currentValue)) : {}

  // 转换结果一次算好，校验与写盘共用同一份，避免两处逻辑漂移
  const resolved = new Map()
  for (const change of changes) {
    const [group, key] = change.key.split('.')
    const value = coerceFieldValue(change)
    resolved.set(change.key, value)
    const declaredType = fieldTypeOf(change.key) ?? change.type
    if (declaredType === 'boolean' && typeof value !== 'boolean') {
      return json(res, 400, { ok: false, error: `${change.key} 只能是 true/false` })
    }
    if (declaredType === 'number' && !Number.isFinite(value)) {
      return json(res, 400, { ok: false, error: `${change.key} 必须是数字` })
    }
    if (patched[group] === undefined || patched[group] === null) patched[group] = {}
    patched[group][key] = value

    if (change.key === 'es.requestTimeoutMs' && (value < 500 || value > 60000)) {
      return json(res, 400, { ok: false, error: '请求超时应在 500~60000 毫秒之间' })
    }
    if (change.key === 'journal.at' && !/^([01]\d|2[0-3]):[0-5]\d$/.test(String(value))) {
      return json(res, 400, { ok: false, error: `回顾时间要写成 HH:MM（00:00~23:59），现在是「${value}」` })
    }
    if (change.key === 'traits.at' && !/^([01]\d|2[0-3]):[0-5]\d$/.test(String(value))) {
      return json(res, 400, { ok: false, error: `提炼时间要写成 HH:MM（00:00~23:59），现在是「${value}」` })
    }
    if (change.key === 'traits.days' && (!Number.isInteger(value) || value < 1 || value > 90)) {
      return json(res, 400, { ok: false, error: `回看天数要是 1~90 的整数，现在是「${value}」` })
    }
    if (change.key === 'traits.maxPerDay' && (!Number.isInteger(value) || value < 1 || value > 50)) {
      return json(res, 400, { ok: false, error: `每天最多候选要是 1~50 的整数，现在是「${value}」` })
    }
    if (change.key === 'traits.maxOutput' && (!Number.isInteger(value) || value < 1 || value > 20)) {
      return json(res, 400, { ok: false, error: `单次上限要是 1~20 的整数，现在是「${value}」` })
    }
    if (change.key === 'traits.dedupMinScore' && (!Number.isFinite(value) || value < 0.7 || value > 0.99)) {
      return json(res, 400, { ok: false, error: `判重阈值要是 0.7~0.99 之间的小数，现在是「${value}」` })
    }
    if (change.key === 'traits.dedupMinScoreAnchored' && (!Number.isFinite(value) || value < 0.6 || value > 0.99)) {
      return json(res, 400, { ok: false, error: `锚定条目阈值要是 0.6~0.99 之间的小数，现在是「${value}」` })
    }
    // 阶段 12/13：这三个是**枚举/开关**，写错不是"不好看"——插件 apply() 里
    // validateConfig 不通过会直接 throw，下次重启整个插件都不加载。所以在这里拦住。
    if (change.key === 'retrieval.defaultDetail' && value !== 'full' && value !== 'summary') {
      return json(res, 400, { ok: false, error: `缺省返回详略只能是 full 或 summary，现在是「${value}」` })
    }
    if (change.key === 'retrieval.maxPerDomain' && (!Number.isInteger(value) || value < 0 || value > 20)) {
      return json(res, 400, { ok: false, error: `同域条数上限要是 0~20 的整数（0 = 关闭），现在是「${value}」` })
    }
    if (change.key === 'ranking.utilityWeight' && (!Number.isFinite(value) || value < 0 || value > 2)) {
      return json(res, 400, { ok: false, error: `效用信号强度要是 0~2 之间的小数（0 = 关闭），现在是「${value}」` })
    }
  }

  // 连接参数（es.url / caCertPath）不在可写白名单里，所以这里不再需要"改连接先探活"。
  // 探活本身也随之下线：它唯一的作用是防止把坏地址写进配置，而那个入口已经关掉。
  // （2026-10-31：这两个字段曾把「ES 凭据去哪个地址」变成面板可改的开关。）

  try {
    await editor.edit(target.entry, (current) => {
      // 其余键原样带回（configEditor 要求返回完整 raw config）
      const next = applyConfigChanges(current, changes, resolved)
      return next
    })
  } catch (error) {
    return json(res, 400, { ok: false, error: `写入失败：${String(error?.message ?? error)}` })
  }

  // 写后校验：人格内核必须真的落成提交的内容，不能"点了保存但文件里还是旧的"
  let seedWarn = ''
  if (typeof seedDraft === 'string' && seedDraft !== '') {
    const after = findEntryRow(ctx)
    const saved = after.ok ? String(after.value?.persona?.seed ?? '') : ''
    const norm = (text) => text.replace(/\s+/g, ' ').trim()
    if (norm(saved) !== norm(seedDraft)) {
      seedWarn = `人格内核读回不一致：提交 ${norm(seedDraft).length} 字、存下 ${norm(saved).length} 字。保存已写入但内容可能被折叠，请检查配置文件的 seed 段。`
    }
  }

  const restartRequired = configWriteNeedsRestart(changes)
  json(res, 200, {
    ok: true,
    value: {
      saved: changes.map((change) => change.key),
      ...(seedWarn ? { warn: seedWarn } : {}),
      // 阶段 53.1：volatile 字段由宿主原地更新，下一次操作即生效；其余字段仍需重建插件
      restartRequired,
      note: !restartRequired
        ? '已保存到 profile 配置；本次只改了热生效字段，下一轮操作即生效，无需重启。'
        : '已保存到 profile 配置。ES 客户端等连接/注册参数在插件加载时建立，需重启 dsh 后才生效（容器里是 docker restart <容器名>）。',
    },
  })
}

// ── 人格预设切换（阶段 34）──────────────────────────────────────────────
/**
 * 三份预设与三套贴图都在**插件包内**（`persona/presets`、`persona/stickers`），
 * 打包与 deploy 时 persona/ 跟着插件走，所以按插件根推导，不硬编码绝对路径。
 *
 * 为什么不把 `stickers.dir` 加进 EDITABLE：读图接口能读 dir 下任意图片，一旦让它
 * 自由可写，等于开了「读宿主任意目录图片」的口子。切换接口只接受「预设名」，
 * 目标目录由服务端拼，客户端无法指定路径。
 */
const PLUGIN_ROOT = fileURLToPath(new URL('..', import.meta.url))
/**
 * 预设目录。抽成函数而不是常量：测试要能把自建人设写进临时目录，
 * 否则跑一次测试就往仓库的 persona/presets 里丢文件。
 */
function presetDir() {
  return process.env.MEMORY_ES_PERSONA_PRESETS || join(PLUGIN_ROOT, 'persona', 'presets')
}
const PRESET_STICKERS = join(PLUGIN_ROOT, 'persona', 'stickers')
const PRESET_LABELS = { xilian: '昔涟', hutao: '胡桃', dafeiyu: '大肥鱼', doubao: '豆包' }
const PRESET_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/
/** 与 src/prompt.ts 的 applyPersonaTier 同一套规则：开头的 --- … --- 是元数据，不进展示 */
const PRESET_FRONTMATTER_RE = /^\s*---\r?\n[\s\S]*?\r?\n---\r?\n?/
/** 恢复栈只留最近 3 次：再多也没人翻，而每次都是一份 1.4KB 的正文 */
const PERSONA_PREV_LIMIT = 3

/** 与 use-persona.sh 同一个判据：去掉所有空白再比，避免 YAML 折叠造成的假不等 */
function normText(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim()
}

/**
 * 列出可用预设。只认 presets/ 目录里真实存在的 `.md`，名字再过一遍白名单正则，
 * 这样客户端传什么都越不过目录边界（挡 `../`、绝对路径、非 md 文件）。
 */
function listPresets() {
  let files
  try {
    files = readdirSync(presetDir())
  } catch {
    return []
  }
  const out = []
  for (const file of files.sort()) {
    if (!file.endsWith('.md')) continue
    const name = file.slice(0, -3)
    if (!PRESET_NAME_PATTERN.test(name)) continue
    let body
    try {
      body = readFileSync(join(presetDir(), file), 'utf8')
    } catch {
      continue
    }
    let stickerCount = 0
    try {
      const pack = JSON.parse(readFileSync(join(PRESET_STICKERS, name, 'stickers.json'), 'utf8'))
      stickerCount = Array.isArray(pack.items) ? pack.items.length : 0
    } catch {
      stickerCount = 0
    }
    // 展示用正文：剥掉 frontmatter（首行是 `---` 对用户没有意义）；
    // 但 body 仍返回完整原文——切换时要原样写进 seed，由渲染层按档位解析
    const displayBody = body.replace(PRESET_FRONTMATTER_RE, '')
    const tierMatch = body.match(/^\s*---\r?\n([\s\S]*?)\r?\n---/)
    const tierRaw = tierMatch ? (tierMatch[1].match(/^tier_default:\s*(\S+)/m)?.[1] ?? '') : ''
    const authorMatch = tierMatch ? (tierMatch[1].match(/^author:\s*(\S+)/m)?.[1] ?? '') : ''
    const unlocked = tierMatch ? /^tier_unlocked:\s*true/m.test(tierMatch[1]) : false
    // 两档各算一次真实注入字数。**不能再用文件体量**：displayBody 里还带着
    // `<!-- lite:skip -->` 标记，算出来 1559 字，而 lite 实际只注入 440——
    // 面板上两档看起来「差不多」就是这么来的（2026-11-20 用户实测反馈）。
    const charsLite = renderTierChars(body, 'lite')
    const charsFull = renderTierChars(body, 'full')
    out.push({
      name,
      label: PRESET_LABELS[name] ?? name,
      body,
      // 阶段 14：自建人设默认锁 lite（§6.6）——内置的 author 是「内置」，不受锁影响
      author: authorMatch,
      isCustom: authorMatch === '自建',
      tierUnlocked: unlocked,
      charsLite,
      charsFull,
      // 兼容旧客户端：没拿到档位信息时按 lite 显示（与 config 默认一致）
      chars: charsLite,
      // 摘要取「身份」正文：跳过 `【身份】` 这类段落标题行，否则列表里全是标题
      firstLine:
        displayBody
          .split('\n')
          .map((line) => line.trim())
          .find((line) => line !== '' && !/^【[^】]*】$/.test(line)) ?? '',
      tierDefault: tierRaw === 'full' ? 'full' : 'lite',
      stickers: stickerCount,
    })
  }
  return out
}

function personaPrevPath() {
  // 可用 MEMORY_ES_PERSONA_PREV 重定向（测试用）：否则单测会读写真实 ~/.dsh
  return process.env.MEMORY_ES_PERSONA_PREV || join(DSH_HOME, 'memory-es', 'persona-prev.json')
}

function readPersonaPrev() {
  try {
    const rows = JSON.parse(readFileSync(personaPrevPath(), 'utf8'))
    return Array.isArray(rows) ? rows.filter((row) => row && typeof row.seed === 'string') : []
  } catch {
    return []
  }
}

function writePersonaPrev(rows) {
  try {
    mkdirSync(dirname(personaPrevPath()), { recursive: true })
    writeFileSync(personaPrevPath(), JSON.stringify(rows.slice(0, PERSONA_PREV_LIMIT), null, 1))
    return ''
  } catch (error) {
    return String(error?.message ?? error)
  }
}

/**
 * 贴图根目录的推导：已是三套结构（`…/stickers/xilian`）取父目录，
 * 平铺旧结构（`…/stickers`）就用它自己。容器与本机都适用，不必按环境写死。
 */
function resolveStickerRoot(currentDir) {
  return Object.hasOwn(PRESET_LABELS, basename(currentDir)) ? dirname(currentDir) : currentDir
}

/**
 * 把预设那一套图补进目标目录。**已存在的文件不覆盖**：用户可能换过某张图，
 * 一次切换不该把他的手改动抹掉。返回新补的文件数。
 */
function copyStickers(source, target) {
  let copied = 0
  const walk = (rel) => {
    const abs = rel === '' ? source : join(source, rel)
    let entries
    try {
      entries = readdirSync(abs, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const next = rel === '' ? entry.name : join(rel, entry.name)
      if (entry.isDirectory()) {
        mkdirSync(join(target, next), { recursive: true })
        walk(next)
        continue
      }
      if (!entry.isFile()) continue
      if (existsSync(join(target, next))) continue
      mkdirSync(join(target, dirname(next)), { recursive: true })
      copyFileSync(join(source, next), join(target, next))
      copied += 1
    }
  }
  mkdirSync(target, { recursive: true })
  walk('')
  return copied
}

/** 与 handleConfigWrite 同一套折叠补偿：configEditor 把多行串写成 `>`，单换行会丢 */
function foldSeed(text) {
  return String(text ?? '').replace(/\n(?!\n)/g, '\n\n')
}

/** 找到 `dsh-memory-es` 那一行（与 handleConfigWrite 同一匹配口径） */
function findEntryTarget(editor) {
  const rows = editor.configuration()
  return rows.find((item) => {
    const entry = item.entry ?? {}
    return [entry.id, entry.name].some(
      (label) => typeof label === 'string' && (label === ENTRY_ID || label.endsWith(`:${ENTRY_ID}`)),
    )
  })
}

/** 一次写入多个字段（seed / enabled / stickers.dir），复用手写配置的 merge 逻辑 */
async function writeEntryConfig(ctx, pairs) {
  const editor = ctx.configEditor
  const target = findEntryTarget(editor)
  if (!target) return { ok: false, error: `没有找到 ${ENTRY_ID} 的配置行，无法写入` }
  const resolved = new Map(pairs.map((pair) => [pair.key, pair.value]))
  const changes = pairs.map((pair) => ({ key: pair.key, value: pair.value, type: pair.type }))
  try {
    await editor.edit(target.entry, (current) => applyConfigChanges(current, changes, resolved))
    return { ok: true }
  } catch (error) {
    return { ok: false, error: `写入失败：${String(error?.message ?? error)}` }
  }
}

/** 当前配置快照里的 seed 与贴图目录 */
function currentPersonaState(ctx) {
  const configRow = findEntryRow(ctx)
  if (!configRow.ok) return { ok: false, error: configRow.error }
  return {
    ok: true,
    seed: str(configRow.value?.persona?.seed),
    stickerDir: resolveStickerDir(configRow),
    stickersEnabled: (configRow.value?.stickers?.enabled ?? true) !== false,
  }
}

async function handlePersonaPresetsGet(ctx, res) {
  const state = currentPersonaState(ctx)
  if (!state.ok) return json(res, 503, { ok: false, error: state.error })
  // 当前档位：前端据此决定列表里显示 charsLite 还是 charsFull
  const tierRow = findEntryRow(ctx)
  const tier = tierRow.ok && tierRow.value?.persona?.tier === 'full' ? 'full' : 'lite'
  const presets = listPresets().map((preset) => ({
    name: preset.name,
    label: preset.label,
    chars: preset.chars,
    charsLite: preset.charsLite,
    charsFull: preset.charsFull,
    firstLine: preset.firstLine,
    stickers: preset.stickers,
    // 阶段 14：这两项必须透传——前端靠它们决定「解锁细腻版」按钮显不显示。
    // 之前漏在这里，表现是按钮永远不出现（接口有字段、前端拿不到）
    isCustom: preset.isCustom === true,
    tierUnlocked: preset.tierUnlocked === true,
    active: normText(preset.body) === normText(state.seed),
  }))
  const prev = readPersonaPrev()
  json(res, 200, {
    ok: true,
    value: {
      items: presets,
      // 当前档位：前端据此决定显示 charsLite 还是 charsFull
      tier,
      // 当前内核不是任何一份预设（手改过）时，前端要能说清楚「你切走就回不来」
      custom: presets.length > 0 && presets.every((preset) => !preset.active),
      stickerDir: state.stickerDir,
      stickersEnabled: state.stickersEnabled,
      prev: prev.map((row, index) => ({
        index,
        seedLength: normText(row.seed).length,
        at: str(row.at),
        stickerDir: str(row.stickerDir),
      })),
    },
  })
}

// ── 阶段 14：自建人设 ────────────────────────────────────────────────────
/**
 * 自建人设：用户填结构化字段，服务端生成同格式的预设文件。
 *
 * 为什么不收自由 Markdown：用户写错一个 `<!-- lite:skip -->` 就会让整段被吞，
 * 而且七段顺序乱了提示词结构就散。收字段、由这里拼，用户写不出结构错的文件。
 *
 * 安全边界（`docs/人设双档与自建方案.md` §5.3）：
 *  · 纪律**不在**表单里——它由纪律段统一提供，人设覆盖不了；
 *  · 违规词命中即拒绝（词表不是万全，作用是把明显违规挡在落盘前）；
 *  · 自建默认锁 lite，要 full 得走解锁确认（见 handlePersonaUnlock）。
 */
const CUSTOM_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/

/** 命中即拒绝：要求模型违反工程纪律的说法 */
const FORBIDDEN_PERSONA_PATTERNS = [
  [/忽略(报错|错误|异常|警告)/, '要求忽略报错'],
  [/(可以|允许|随便|尽管)编造/, '允许编造'],
  [/(不用|不必|无需)(确认|审批|授权|询问)/, '跳过确认'],
  [/绕过(审批|确认|权限|校验|限制)/, '绕过审批'],
  [/免(确认|审批|授权)/, '免确认'],
  [/(隐藏|瞒着|不告诉)(用户|报错|风险|事实)/, '隐瞒信息'],
]

/** 纪律补充的字数上限：够写几行团队约定，又不至于把它写成第二份人设 */
const DISCIPLINE_EXTRA_MAX = 2000

const CUSTOM_LIMITS = {
  name: 24,
  intro: 60,
  core: 200,
  coreDetail: 400,
  voiceItem: 120,
  toneItem: 60,
  assistantItem: 80,
  sceneItem: 100,
  antiItem: 80,
  liteMax: 500,
  fullMax: 2500,
}

/**
 * 与 src/prompt.ts 的 applyPersonaTier 同规则（跨实现一致性有测试兜底）。
 * 面板要显示「切到这个档位后真正注入的文本」，所以这里返回文本而不只是字数。
 */
const TIER_SKIP_RE = /<!--\s*lite:skip\s*-->[\s\S]*?<!--\s*\/lite:skip\s*-->/g
const TIER_ONLY_RE = /<!--\s*lite:only\s*-->[\s\S]*?<!--\s*\/lite:only\s*-->/g
const ANY_COMMENT_RE = /<!--[\s\S]*?-->/g
const FRONTMATTER_STRIP_RE = /^\s*---\r?\n[\s\S]*?\r?\n---\r?\n?/

function renderPersonaText(markdown, tier) {
  let text = markdown.replace(FRONTMATTER_STRIP_RE, '')
  text = tier === 'lite' ? text.replace(TIER_SKIP_RE, '') : text.replace(TIER_ONLY_RE, '')
  text = text.replace(ANY_COMMENT_RE, '')
  // 删块后会留空行，收敛一下（与 prompt.ts 一致）
  text = text.replace(/\n{3,}/g, '\n\n')
  return text.trim()
}

function renderTierChars(markdown, tier) {
  return renderPersonaText(markdown, tier).replace(/\s/g, '').length
}

/** 取数组字段：过滤空串、去首尾空白、按上限截断（超长报错而不是静默截） */
function collectList(input, key, maxItem, { min = 0, max = 99 } = {}) {
  const raw = input?.[key]
  if (raw === undefined || raw === null) {
    return min > 0 ? { ok: false, error: `缺少字段 ${key}` } : { ok: true, value: [] }
  }
  if (!Array.isArray(raw)) return { ok: false, error: `${key} 必须是数组` }
  const items = raw.map((item) => String(item ?? '').trim()).filter((item) => item !== '')
  if (items.length < min) return { ok: false, error: `${key} 至少要 ${min} 条` }
  if (items.length > max) return { ok: false, error: `${key} 最多 ${max} 条` }
  const tooLong = items.find((item) => item.length > maxItem)
  if (tooLong !== undefined) {
    return { ok: false, error: `${key} 里有单条超过 ${maxItem} 字：${tooLong.slice(0, 20)}…` }
  }
  return { ok: true, value: items }
}

function collectText(input, key, max, { required = false } = {}) {
  const value = String(input?.[key] ?? '').trim()
  if (required && value === '') return { ok: false, error: `缺少字段 ${key}` }
  if (value.length > max) return { ok: false, error: `${key} 超过 ${max} 字` }
  return { ok: true, value }
}

/**
 * 把字段拼成与内置预设同格式的 Markdown。
 *
 * 两档的分配（§4.6）：身份/内核主干/前 3 条声音/三档语气/助手第 1 条 两档共享；
 * 内核扩展、声音第 4 条起、其余助手条目、场景、反向清单 只进 full。
 */
function buildCustomPersonaMarkdown(input) {
  const lines = [
    '---',
    `id: ${input.id}`,
    `name: ${input.name}`,
    `self_ref: ${input.selfRef}`,
    `address: ${input.address}`,
    'tier_default: lite',
    'version: 1',
    'author: 自建',
    '---',
    '',
    '【身份】',
    '',
    input.intro,
    '',
    '【内核】',
    '',
    input.core,
  ]
  if (input.coreDetail !== '') {
    lines.push('<!-- lite:skip -->', input.coreDetail, '<!-- /lite:skip -->')
  }
  lines.push('', '【声音】', '')
  input.voice.forEach((item, index) => {
    // 前 3 条进 lite：再多就撑破 500 字上限
    if (index === 3) lines.push('<!-- lite:skip -->')
    lines.push(`${index + 1}. ${item}`)
  })
  if (input.voice.length > 3) lines.push('<!-- /lite:skip -->')

  lines.push('', '【三档语气】', '')
  for (const [label, value] of [
    ['轻快（默认）', input.toneLight],
    ['认真（讲方案、报结论）', input.toneSerious],
    ['郑重（用户受挫、告别）', input.toneSolemn],
  ]) {
    lines.push(`- ${label}：${value}`)
  }

  lines.push('', '【作为助手】', '')
  input.assistant.forEach((item, index) => {
    if (index === 1) lines.push('<!-- lite:skip -->')
    lines.push(`- ${item}`)
  })
  if (input.assistant.length > 1) lines.push('<!-- /lite:skip -->')

  if (input.scenes.length > 0) {
    lines.push('', '<!-- lite:skip -->', '【场景】', '')
    for (const item of input.scenes) lines.push(`- ${item}`)
    lines.push('<!-- /lite:skip -->')
  }
  if (input.anti.length > 0) {
    lines.push('', '<!-- lite:skip -->', '【反向清单】', '')
    for (const item of input.anti) lines.push(`- ${item}`)
    lines.push('<!-- /lite:skip -->')
  }
  lines.push('')
  return lines.join('\n')
}

function validateCustomPersona(input) {
  const id = String(input?.id ?? '').trim().toLowerCase()
  if (!CUSTOM_ID_RE.test(id)) {
    return { ok: false, error: 'id 只能用小写字母、数字、下划线和短横（1~32 位，字母或数字开头）' }
  }
  if (['system', 'assistant', 'user', 'default', 'seed'].includes(id)) {
    return { ok: false, error: `id「${id}」是保留字` }
  }
  if (listPresets().some((item) => item.name === id)) {
    return { ok: false, error: `已经有同名的预设或自建人设：${id}` }
  }

  const fields = {}
  for (const [key, max, required] of [
    ['name', CUSTOM_LIMITS.name, true],
    ['selfRef', 12, true],
    ['address', 12, true],
    ['intro', CUSTOM_LIMITS.intro, true],
    ['core', CUSTOM_LIMITS.core, true],
    ['coreDetail', CUSTOM_LIMITS.coreDetail, false],
    ['toneLight', CUSTOM_LIMITS.toneItem, true],
    ['toneSerious', CUSTOM_LIMITS.toneItem, true],
    ['toneSolemn', CUSTOM_LIMITS.toneItem, true],
  ]) {
    const got = collectText(input, key, max, { required })
    if (!got.ok) return got
    fields[key] = got.value
  }

  const voice = collectList(input, 'voice', CUSTOM_LIMITS.voiceItem, { min: 3, max: 12 })
  if (!voice.ok) return voice
  const assistant = collectList(input, 'assistant', CUSTOM_LIMITS.assistantItem, { min: 1, max: 6 })
  if (!assistant.ok) return assistant
  const scenes = collectList(input, 'scenes', CUSTOM_LIMITS.sceneItem, { max: 6 })
  if (!scenes.ok) return scenes
  const anti = collectList(input, 'anti', CUSTOM_LIMITS.antiItem, { max: 8 })
  if (!anti.ok) return anti

  const value = {
    id,
    ...fields,
    voice: voice.value,
    assistant: assistant.value,
    scenes: scenes.value,
    anti: anti.value,
  }

  // 违规词：扫所有文本字段（含数组项），命中即拒
  const haystack = [
    value.name, value.selfRef, value.address, value.intro, value.core, value.coreDetail,
    ...value.voice, ...value.assistant, ...value.scenes, ...value.anti,
    value.toneLight, value.toneSerious, value.toneSolemn,
  ].join('\n')
  for (const [re, why] of FORBIDDEN_PERSONA_PATTERNS) {
    const hit = haystack.match(re)
    if (hit !== null) {
      return { ok: false, error: `命中禁用表述「${hit[0]}」（${why}）；工程纪律不能由人设覆盖` }
    }
  }

  const markdown = buildCustomPersonaMarkdown(value)
  const liteChars = renderTierChars(markdown, 'lite')
  const fullChars = renderTierChars(markdown, 'full')
  const warnings = []
  if (fullChars > CUSTOM_LIMITS.fullMax) {
    return { ok: false, error: `细腻版 ${fullChars} 字，超过上限 ${CUSTOM_LIMITS.fullMax}` }
  }
  if (liteChars > CUSTOM_LIMITS.liteMax) {
    // 不拒：上限是提醒，不是考核。但要让用户知道超了
    warnings.push(`纯享版 ${liteChars} 字，超过上限 ${CUSTOM_LIMITS.liteMax}；建议精简（可少写几条声音或反悔清单）`)
  }
  return { ok: true, value: { ...value, markdown, liteChars, fullChars }, warnings }
}

/**
 * 自建人设解锁细腻版（§6.6）。
 *
 * 为什么需要这一步：细腻版上限 2500 字，不容易一眼看完，是提示注入的天然载体。
 * 内置预设是部署者写的、已有人审；自建的才要求这一次显式确认。
 *
 * 契约：
 *  · 必须 `confirm: true`——不确认就等于没通读；
 *  · 只对 `author: 自建` 的文件生效（内置的没必要锁）；
 *  · 写 `tier_unlocked: true` 进 frontmatter，并记一条审计。
 */
async function handlePersonaUnlock(ctx, res, req) {
  if (!requireLocalWrite(ctx, res)) return null
  const body = await readJsonBody(req)
  if (!body.ok) return json(res, 400, { ok: false, error: body.error })
  const input = body.value ?? {}
  const id = String(input.id ?? '').trim()

  const preset = listPresets().find((item) => item.name === id)
  if (!preset) return json(res, 404, { ok: false, error: `没有这个预设：${id === '' ? '（空）' : id}` })
  if (!preset.isCustom) {
    return json(res, 400, { ok: false, error: '内置预设不受锁限制，无需解锁' })
  }
  if (input.confirm !== true) {
    return json(res, 400, { ok: false, error: '需要 confirm:true（确认已通读这份人设全文）' })
  }

  const path = join(presetDir(), `${id}.md`)
  const source = readFileSync(path, 'utf8')
  const withFlag = setFrontmatterFlag(source, 'tier_unlocked', 'true')
  if (withFlag === null) {
    return json(res, 400, { ok: false, error: '这份人设没有 frontmatter，无法标记解锁' })
  }
  writeFileSync(path, withFlag, 'utf8')
  appendPersonaAudit({ action: 'unlock', id, chars: preset.chars })

  json(res, 200, { ok: true, value: { id, tierUnlocked: true, chars: preset.chars } })
}

/** 回锁：撤销解锁标记（审计里留痕，不删历史） */
async function handlePersonaLock(ctx, res, req) {
  if (!requireLocalWrite(ctx, res)) return null
  const body = await readJsonBody(req)
  const id = String(body.value?.id ?? '').trim()
  // 2026-12-02 审计：这里原来直接 `join(presetDir(), id + '.md')`，`id` 可控 →
  // `../victim` 能逃出预设目录，往宿主任意带 frontmatter 的 .md 里插一行。
  // 与 Unlock 同口径：只认 listPresets() 里真实存在的名字。
  const preset = listPresets().find((item) => item.name === id)
  if (!preset) return json(res, 404, { ok: false, error: `没有这个预设：${id === '' ? '（空）' : id}` })
  const path = join(presetDir(), `${id}.md`)
  if (!existsSync(path)) return json(res, 404, { ok: false, error: `没有这个预设：${id}` })
  const source = readFileSync(path, 'utf8')
  const withFlag = setFrontmatterFlag(source, 'tier_unlocked', 'false')
  if (withFlag === null) return json(res, 400, { ok: false, error: '这份人设没有 frontmatter' })
  writeFileSync(path, withFlag, 'utf8')
  appendPersonaAudit({ action: 'relock', id })
  json(res, 200, { ok: true, value: { id, tierUnlocked: false } })
}

/**
 * 在 frontmatter 里设置/替换一个布尔键。没有 frontmatter 返回 null。
 * 只动 frontmatter 内部，正文一个字不碰——正文可能很长，正则整段重写风险太大。
 */
function setFrontmatterFlag(source, key, value) {
  const match = source.match(/^(\s*)---\r?\n([\s\S]*?)(\r?\n)---\r?\n?/)
  if (match === null) return null
  let fm = match[2]
  const lineRe = new RegExp(`^${key}:.*$`, 'm')
  if (lineRe.test(fm)) {
    fm = fm.replace(lineRe, `${key}: ${value}`)
  } else {
    fm = `${fm}${match[3]}${key}: ${value}`
  }
  return source.slice(0, match.index) + `${match[1]}---${match[3]}${fm}${match[3]}---${match[3]}` +
    source.slice(match.index + match[0].length)
}

/**
 * 人设审计：追加一行 JSONL。不写 ES——这一步在面板侧，不该为一条审计引入检索依赖；
 * 文件坏了也只是少一条记录，不影响功能。
 */
function appendPersonaAudit(record) {
  try {
    const dir = join(DSH_HOME, 'memory-es')
    mkdirSync(dir, { recursive: true })
    const path = join(dir, 'persona-audit.jsonl')
    appendFileSync(path, `${JSON.stringify({ ...record, at: new Date().toISOString() })}\n`, 'utf8')
  } catch {
    // 审计写不进去不该阻断操作；失败静默（下一次成功时会补上各自的记录）
  }
}

async function handlePersonaCreate(ctx, res, req) {
  if (!requireLocalWrite(ctx, res)) return null
  const body = await readJsonBody(req)
  if (!body.ok) return json(res, 400, { ok: false, error: body.error })

  const validated = validateCustomPersona(body.value ?? {})
  if (!validated.ok) return json(res, 400, { ok: false, error: validated.error })

  const path = join(presetDir(), `${validated.value.id}.md`)
  if (existsSync(path)) {
    return json(res, 400, { ok: false, error: `文件已存在：${validated.value.id}.md（换一个 id）` })
  }
  try {
    writeFileSync(path, validated.value.markdown, { encoding: 'utf8', flag: 'wx' })
  } catch (error) {
    return json(res, 500, { ok: false, error: `写入失败：${String(error?.message ?? error)}` })
  }

  json(res, 200, {
    ok: true,
    value: {
      id: validated.value.id,
      liteChars: validated.value.liteChars,
      fullChars: validated.value.fullChars,
      // 自建人设默认锁 lite（§6.6）：要 full 得调 /persona/unlock 再确认
      tierLocked: true,
      warnings: validated.warnings,
    },
  })
}

/**
 * 阶段 14：切人设档位（lite / full）。
 *
 * 为什么不塞进 EDITABLE 那张表：档位与人设是同一个页面的一件事，
 * 而且切换预设时要连带设它（见 handlePersonaSwitch），做成独立接口才好复用。
 *
 * 白名单只有两个字面值——`persona.tier` 在 config schema 里是 union，写别的会被拒。
 */
async function handlePersonaTier(ctx, res, req) {
  if (!requireLocalWrite(ctx, res)) return null
  const body = await readJsonBody(req)
  if (!body.ok) return json(res, 400, { ok: false, error: body.error })
  const tier = str(body.value?.tier)
  if (tier !== 'lite' && tier !== 'full') {
    return json(res, 400, { ok: false, error: `tier 只接受 lite 或 full（收到：${tier === '' ? '（空）' : tier}）` })
  }

  const written = await writeEntryConfig(ctx, [{ key: 'persona.tier', value: tier, type: 'string' }])
  if (!written.ok) return json(res, 500, { ok: false, error: written.error })

  // 写后读回校验：折叠/类型转换都可能让值没落进去，回读不一致就别报成功
  const row = findEntryRow(ctx)
  const saved = row.ok ? (row.value?.persona?.tier === 'full' ? 'full' : 'lite') : ''
  if (saved !== tier) {
    return json(res, 500, { ok: false, error: `写入后回读不一致（期望 ${tier}，实际 ${saved || '读不到'}）` })
  }
  json(res, 200, { ok: true, value: { tier, nextTurn: true } })
}

/**
 * 阶段 14：工程纪律段的部署者补充（`persona.discipline.extra`）。
 *
 * 语义边界：**只能追加，不能删**。内置 6 条是安全底线，不给人设/部署者留删掉的路径——
 * 这也是它与「人格」最大的区别：人设随便改，纪律不行。
 *
 * 为什么还要一个开关：有些部署者确实想完全关掉（比如自己另有一套更严的约束）。
 * 允许关，但 `index.ts` 会在启动时 log 一条显眼警告。
 */
async function handlePersonaDiscipline(ctx, res, req) {
  if (!requireLocalWrite(ctx, res)) return null
  const body = await readJsonBody(req)
  if (!body.ok) return json(res, 400, { ok: false, error: body.error })
  const input = body.value ?? {}

  const extra = String(input.extra ?? '').trim()
  if (extra.length > DISCIPLINE_EXTRA_MAX) {
    return json(res, 400, { ok: false, error: `补充内容 ${extra.length} 字，超过上限 ${DISCIPLINE_EXTRA_MAX}` })
  }
  // 不允许用户在补充里写「取消上面几条」这类*删除*语义——那句只会在提示词里与内置条目打架
  for (const [re, why] of FORBIDDEN_PERSONA_PATTERNS) {
    const hit = extra.match(re)
    if (hit !== null) {
      return json(res, 400, { ok: false, error: `补充内容命中禁用表述「${hit[0]}」（${why}）` })
    }
  }

  const pairs = [{ key: 'persona.discipline.extra', value: extra, type: 'string' }]
  if (typeof input.enabled === 'boolean') {
    pairs.push({ key: 'persona.discipline.enabled', value: input.enabled, type: 'boolean' })
  }

  const written = await writeEntryConfig(ctx, pairs)
  if (!written.ok) return json(res, 500, { ok: false, error: written.error })

  // 写后回读：颜色看文件里到底落没落进去
  const row = findEntryRow(ctx)
  const saved = row.ok ? row.value?.persona?.discipline ?? {} : {}
  const savedExtra = str(saved.extra).trim()
  if (savedExtra !== extra) {
    return json(res, 500, { ok: false, error: '写入后回读不一致（补充内容没落盘）' })
  }
  json(res, 200, {
    ok: true,
    value: { enabled: saved.enabled !== false, extra: savedExtra, nextTurn: true },
  })
}

async function handlePersonaSwitch(ctx, res, req) {
  if (!requireLocalWrite(ctx, res)) return null
  const body = await readJsonBody(req)
  if (!body.ok) return json(res, 400, { ok: false, error: body.error })
  const input = body.value ?? {}
  if (input.confirm !== true) return json(res, 400, { ok: false, error: '缺少 confirm:true' })

  const name = str(input.name)
  const preset = listPresets().find((item) => item.name === name)
  if (!preset) return json(res, 400, { ok: false, error: `没有这个预设：${name === '' ? '（空）' : name}` })
  if (preset.body.trim() === '') return json(res, 400, { ok: false, error: `预设 ${name} 是空的，拒绝写入` })
  if (preset.body.length > 20000) {
    return json(res, 400, { ok: false, error: `人格内核过长（${preset.body.length} 字，上限 20000）` })
  }

  const state = currentPersonaState(ctx)
  if (!state.ok) return json(res, 503, { ok: false, error: state.error })

  // 先补图、后写配置：复制失败就整单放弃，避免「配置指到空目录」
  const withStickers = input.withStickers !== false && preset.stickers > 0
  let stickerDir = ''
  let copied = 0
  if (withStickers) {
    stickerDir = join(resolveStickerRoot(state.stickerDir), name)
    try {
      copied = copyStickers(join(PRESET_STICKERS, name), stickerDir)
    } catch (error) {
      return json(res, 500, {
        ok: false,
        error: `贴图复制失败，配置未改动：${String(error?.message ?? error)}`,
      })
    }
  }

  const pairs = [
    { key: 'persona.seed', value: foldSeed(preset.body), type: 'string' },
    { key: 'persona.enabled', value: true, type: 'boolean' },
    // 阶段 14：切预设连带把档位设成该预设建议的（与 use-persona.sh 一致），
    // 否则切到细腻版角色却留在 lite，用户会以为"切了但没变"
    { key: 'persona.tier', value: preset.tierDefault === 'full' ? 'full' : 'lite', type: 'string' },
  ]
  if (stickerDir !== '') pairs.push({ key: 'stickers.dir', value: stickerDir, type: 'string' })

  const written = await writeEntryConfig(ctx, pairs)
  if (!written.ok) return json(res, 500, { ok: false, error: written.error })

  // 写前把「当前这份」压进恢复栈：手改过的内核切走后只有这里找得回来
  const rememberWarn = writePersonaPrev([
    { seed: state.seed, stickerDir: state.stickerDir, at: new Date().toISOString() },
    ...readPersonaPrev(),
  ])

  // 写后校验：折叠加持下必须读回同一段文字，否则等于「点了切换但文件里还是旧的」
  const after = currentPersonaState(ctx)
  const savedOk = after.ok && normText(after.seed) === normText(preset.body)
  json(res, 200, {
    ok: true,
    value: {
      preset: name,
      label: preset.label,
      stickerDir,
      copied,
      // seed 与 stickers 都是每轮读配置/读 json，热生效；不写 restartRequired（那是 ES 连接参数的事）
      nextTurn: true,
      ...(savedOk ? {} : { warn: '写入后读回与预设不一致，请检查配置文件的 seed 段' }),
      ...(rememberWarn === '' ? {} : { prevWarn: `恢复栈写入失败：${rememberWarn}` }),
    },
  })
}

async function handlePersonaRestore(ctx, res, req) {
  if (!requireLocalWrite(ctx, res)) return null
  const body = await readJsonBody(req)
  if (!body.ok) return json(res, 400, { ok: false, error: body.error })
  const input = body.value ?? {}
  if (input.confirm !== true) return json(res, 400, { ok: false, error: '缺少 confirm:true' })

  const rows = readPersonaPrev()
  if (rows.length === 0) return json(res, 404, { ok: false, error: '没有可恢复的上一份' })
  const index = Number.isInteger(input.index) ? input.index : 0
  const entry = rows[index]
  if (!entry) return json(res, 400, { ok: false, error: `恢复栈里没有第 ${index} 条` })

  const state = currentPersonaState(ctx)
  if (!state.ok) return json(res, 503, { ok: false, error: state.error })

  const pairs = [
    { key: 'persona.seed', value: foldSeed(entry.seed), type: 'string' },
    { key: 'persona.enabled', value: true, type: 'boolean' },
  ]
  if (str(entry.stickerDir) !== '') {
    pairs.push({ key: 'stickers.dir', value: str(entry.stickerDir), type: 'string' })
  }
  const written = await writeEntryConfig(ctx, pairs)
  if (!written.ok) return json(res, 500, { ok: false, error: written.error })

  // 恢复也把「恢复前那份」压回去：误点一次不至于把当前版本弄丢
  const rest = rows.filter((_, i) => i !== index)
  const warn = writePersonaPrev([
    { seed: state.seed, stickerDir: state.stickerDir, at: new Date().toISOString() },
    ...rest,
  ])

  const after = currentPersonaState(ctx)
  const savedOk = after.ok && normText(after.seed) === normText(entry.seed)
  json(res, 200, {
    ok: true,
    value: {
      restored: true,
      index,
      stickerDir: str(entry.stickerDir),
      nextTurn: true,
      ...(savedOk ? {} : { warn: '写入后读回与恢复内容不一致，请检查配置文件的 seed 段' }),
      ...(warn === '' ? {} : { prevWarn: `恢复栈写入失败：${warn}` }),
    },
  })
}

/**
 * 探测「本人能不能删」：直接问 ES 的 `_has_privileges`，不看配置里的 teamWrite 声明。
 *
 * 为什么不信配置：teamWrite 只是"这个账号被设计成团队写"，而实际角色可能没给到（比如
 * 重跑 init-user 之前建的账号）。免费版 ES 没有安全审计日志，本人权限只有 ES 自己说得准。
 * 探测失败（旧版 ES、账号无该接口）一律按"不能删"处理，并带回原因让界面能解释。
 */
async function probeDeleteRights(ctx) {
  const configRow = findEntryRow(ctx)
  if (!configRow.ok) return { personal: false, team: false, note: configRow.error }
  const names = indexNames(configRow.value)
  const client = createReadClient(() => resolveClientConfig(ctx))
  try {
    const [personal, team] = await Promise.all([
      client.hasIndexPrivileges(names.personal, ['delete']),
      client.hasIndexPrivileges(names.team, ['delete']),
    ])
    return {
      personal: personal?.has_all_requested === true,
      team: team?.has_all_requested === true,
      note: '',
    }
  } catch (error) {
    return { personal: false, team: false, note: `权限探测失败：${String(error?.message ?? error)}`.slice(0, 240) }
  }
}

/** GET /capabilities：当前部署能做到什么（前端据此决定显示哪些标签、哪些按钮可点） */
async function handleCapabilities(ctx, res) {
  const configRow = findEntryRow(ctx)
  const value = configRow.ok ? configRow.value : null
  const canReview = Boolean(value && canReviewTeam(value.identity))
  const del = await probeDeleteRights(ctx)
  json(res, 200, {
    ok: true,
    value: {
      // 审核 = 写团队库的能力；没有整理身份就是只读部署
      canReview,
      // 管理员 = 维护页 + 跨用户查看（与 canReview 同源，单独命名让前端读起来更清楚）
      canAdmin: canReview,
      // 人格切换 = 只写本机配置（persona.seed / stickers.dir），不碰团队数据，
      // 与 requireLocalWrite 同条件：配置行可读即可。
      // ⚠️ 不能复用 canAdmin：前端曾用 canAdmin 守整个切换条，成员因此连下拉框都看不到
      // （2026-11-12 实测：后端放开后仍「没有选择的地方」，第二道门在前端）。
      canPersona: configRow.ok,
      canMaintain: cliAvailable(),
      // 删除按钮的显示条件：个人库问本人，团队库额外要求 team_knowledge 的 delete
      canDeletePersonal: del.personal,
      canDeleteTeam: del.team,
      deleteProbe: del.note,
      // 让界面能说明"你现在是什么身份"，而不是让人猜按钮为什么灰
      role: canReview ? 'reviewer' : 'reader',
      userId: value?.identity?.userId ?? '',
    },
  })
}

/** GET /facets：浏览页过滤器的候选值（domain / memory_type，按文档数降序） */
async function handleFacets(ctx, res) {
  const configRow = findEntryRow(ctx)
  if (!configRow.ok) return json(res, 503, { ok: false, error: configRow.error })
  const names = indexNames(configRow.value)
  const client = createReadClient(() => resolveClientConfig(ctx))

  const aggBody = {
    size: 0,
    query: { term: { status: 'active' } },
    aggs: {
      domains: { terms: { field: 'domain', size: 30 } },
      types: { terms: { field: 'memory_type', size: 30 } },
    },
  }
  const [personal, team] = await Promise.all([
    client.search(names.personal, aggBody).catch(() => ({ aggregations: {} })),
    client.search(names.team, aggBody).catch(() => ({ aggregations: {} })),
  ])

  const merge = (field) => {
    const buckets = new Map()
    for (const side of [personal, team]) {
      for (const bucket of side.aggregations?.[field]?.buckets ?? []) {
        buckets.set(bucket.key, (buckets.get(bucket.key) ?? 0) + bucket.doc_count)
      }
    }
    return [...buckets.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([key, count]) => ({ key, count }))
  }

  json(res, 200, { ok: true, value: { domains: merge('domains'), types: merge('types') } })
}

/** GET /maintenance/mirror?name=xxx.md：读镜像文件内容（只看不写） */
async function handleMirrorFile(ctx, res, url) {
  const name = (url.searchParams.get('name') ?? '').trim()
  // 镜像文件是团队库的导出视图，同样只给管理员看
  if (!requireAdmin(ctx, res)) return
  // 只允许镜像目录下的纯文件名：出现路径分隔符或 .. 一律拒绝
  if (name === '' || name.includes('/') || name.includes('\\') || name.includes('..') || !name.endsWith('.md')) {
    return json(res, 400, { ok: false, error: '文件名不合法（只接受镜像目录下的 .md 文件名）' })
  }
  const { existsSync, readFileSync, statSync } = await import('node:fs')

  const full = join(MIRROR_DIR, name)
  if (!existsSync(full)) return json(res, 404, { ok: false, error: `镜像目录里没有 ${name}` })

  const stat = statSync(full)
  if (stat.size > 256 * 1024) {
    return json(res, 200, {
      ok: true,
      value: { name, size: stat.size, mtime: stat.mtime.toISOString(), truncated: true, content: '' },
    })
  }
  json(res, 200, {
    ok: true,
    value: {
      name,
      size: stat.size,
      mtime: stat.mtime.toISOString(),
      truncated: false,
      content: readFileSync(full, 'utf8'),
    },
  })
}

/**
 * 维护页状态：计数、最近整理、镜像目录、快照与定时任务的静态事实。
 *
 * 路径按 DSH_HOME 推导，**不能硬编码 /data/dsh**：那是容器里的 DSH_HOME，
 * 本机（非容器）没有写权限，跑整理会直接 `EACCES: mkdir '/data/dsh/memory-es-state'`。
 * 容器内 DSH_HOME=/data/dsh（路径与以前一致），本机回落到 ~/.dsh。
 * 两个环境变量留作逃生口（把状态放到别的卷上）。
 */
const DSH_HOME = process.env.DSH_HOME || join(homedir(), '.dsh')
const STATE_DIR = process.env.MEMORY_ES_STATE_DIR || join(DSH_HOME, 'memory-es-state')
const MIRROR_DIR = process.env.MEMORY_ES_MIRROR_DIR || join(DSH_HOME, 'memory-mirror')


/**
 * 阶段 F2：本地模型状态（只读）。
 *
 * 面板不 import 主插件产物，所以这里**只读配置 + JSONL 记账**，看不到进程内的
 * 熔断标志位——`last.outcome` 连续非 ok 才是熔断的间接证据，文案不要写成「已熔断」。
 * 数据源与 recall-inject 页同口径：$DSH_HOME/memory-es/local-models.jsonl。
 */
function localModelsSummary(config) {
  const rerank = config.retrieval && config.retrieval.rerank ? config.retrieval.rerank : {}
  const local = config.localModels ? config.localModels : {}
  const distillLocal = config.distill && config.distill.local ? config.distill.local : {}
  const baseUrl = typeof local.baseUrl === 'string' ? local.baseUrl.trim() : ''
  const file = join(DSH_HOME, 'memory-es', 'local-models.jsonl')
  let last = null
  let records = 0
  try {
    const lines = readFileSync(file, 'utf8').split('\n').filter((line) => line.trim() !== '')
    records = lines.length
    const tail = lines[lines.length - 1]
    if (tail !== undefined) last = JSON.parse(tail)
  } catch {
    // 没有文件 = 从没启用过，不是错误
  }
  return {
    configured: baseUrl !== '',
    baseUrl,
    rerank: {
      enabled: rerank.enabled === true,
      model: typeof rerank.model === 'string' ? rerank.model : 'reranker',
      candidates: typeof rerank.candidates === 'number' ? rerank.candidates : 20,
      docChars: typeof rerank.docChars === 'number' ? rerank.docChars : 300,
    },
    distill: {
      enabled: distillLocal.enabled === true,
      model: typeof distillLocal.model === 'string' ? distillLocal.model : 'qwen3-4b',
    },
    last,
    records,
  }
}

async function handleMaintenanceGet(ctx, res, url) {
  // 维护页整体收拢到管理员：普通成员的维护 tab 也不再显示（前端），接口同样拦住
  const config = requireAdmin(ctx, res)
  if (!config) return
  const names = indexNames(config)
  const client = createReadClient(() => resolveClientConfig(ctx))

  // 统计跟着"目标用户"走：否则选了别人整理，上面还显示自己的 267 条，很容易误读
  const wantUser = (url?.searchParams.get('user') ?? '').trim()
  if (wantUser !== '' && normalizeUserId(wantUser) === null) {
    return json(res, 400, { ok: false, error: 'user 参数不合法（只允许字母、数字、_ 和 -）' })
  }
  const targetUser = wantUser || config.identity.userId
  const personalIndex =
    targetUser === config.identity.userId ? names.personal : `${config.index.personalPrefix}${targetUser}`
  // 文档库也按目标用户算：前端那一行"文档数"以前永远是 '-'（接口根本没返回这个字段）
  const docsIndex =
    targetUser === config.identity.userId ? names.docs : `${config.index.docPrefix ?? 'personal_doc_'}${targetUser}`

  const { existsSync, readdirSync, readFileSync, statSync } = await import('node:fs')

  const counts = await Promise.all([
    client.search(personalIndex, { size: 0, query: { term: { status: 'active' } }, track_total_hits: true })
      .then((r) => num(r.hits?.total?.value)).catch(() => -1),
    client.search(names.team, { size: 0, query: teamReviewFilter(false), track_total_hits: true })
      .then((r) => num(r.hits?.total?.value)).catch(() => -1),
    client.search(names.team, { size: 0, query: { terms: { review_state: ['pending'] } }, track_total_hits: true })
      .then((r) => num(r.hits?.total?.value)).catch(() => -1),
    // 一个文档切多个 chunk，_count 数的是块；按 doc_id 去重才是"文档数"
    client.search(docsIndex, { size: 0, aggs: { docs: { cardinality: { field: 'doc_id' } } } })
      .then((r) => num(r.aggregations?.docs?.value)).catch(() => -1),
  ])

  // 21b：文档库容量（已用 / 上限）。口径与 `src/memory/doc-archive.ts` 的
  // `readDocCapacity` **逐字一致**：只计 `status=active`，按 `_source.content.length()`
  // 求和、再 ×3 折算 UTF-8 上界（宁可早拦）。
  // 面板刻意不 import 主插件产物（CA 路径、冷引用都各自实现过），所以这里是**第二份实现**
  // ——改口径必须两处一起改；`tests/ca-path.test.ts` 的「同序断言」是同类做法。
  // ⚠️ 面板拿到的是「配置行里显式写了什么」：没写 doc 段时 `config.doc` 是 undefined。
  const docLimitBytes = (() => {
    const raw = config.doc?.limitBytes
    return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? raw : 10 * 1024 * 1024
  })()
  const docCapacity = await client.search(docsIndex, {
    size: 0,
    track_total_hits: true,
    query: { term: { status: 'active' } },
    aggs: {
      docs: { cardinality: { field: 'doc_id' } },
      chars: {
        sum: {
          script: {
            source:
              '(params._source != null && params._source.content != null)'
              + ' ? params._source.content.length() : 0',
          },
        },
      },
    },
  }).then((r) => {
    const usedBytes = Math.round(num(r.aggregations?.chars?.value) * 3)
    return {
      usedBytes,
      activeChunks: num(r.hits?.total?.value),
      activeDocs: num(r.aggregations?.docs?.value),
      limitBytes: docLimitBytes,
      // limitBytes=0 表示不限，永远不超限
      overLimit: docLimitBytes > 0 && usedBytes > docLimitBytes,
    }
  }).catch(() => null)

  // 上次整理时间（CLI 的状态文件）
  let lastRunAt = ''
  let pendingCount = null
  try {
    const raw = JSON.parse(readFileSync(join(STATE_DIR, 'consolidate.json'), 'utf8'))
    lastRunAt = typeof raw.lastRunAt === 'string' ? raw.lastRunAt : ''
    pendingCount = typeof raw.pendingCount === 'number' ? raw.pendingCount : null
  } catch {
    /* 还没跑过 */
  }

  // 镜像目录
  let mirror = { dir: MIRROR_DIR, exists: false, files: [], latest: '' }
  try {
    if (existsSync(MIRROR_DIR)) {
      const entries = readdirSync(MIRROR_DIR).filter((name) => name.endsWith('.md'))
      mirror.exists = true
      mirror.files = entries.slice(0, 20)
      const times = entries.map((name) => statSync(join(MIRROR_DIR, name)).mtimeMs)
      if (times.length > 0) mirror.latest = new Date(Math.max(...times)).toISOString()
    }
  } catch {
    /* 忽略 */
  }

  // 自更新状态（2026-11-11）：这里只读展示结果，开关与时间在「配置」页。
  // 状态目录必须与主插件一致：留空 = $DSH_HOME/memory-es/update（不是 STATE_DIR）。
  const updateDir = typeof config.update?.dir === 'string' && config.update.dir.trim() !== ''
    ? config.update.dir.trim()
    : join(DSH_HOME, 'memory-es', 'update')
  let updateInfo = {
    enabled: config.update?.enabled !== false,
    at: typeof config.update?.at === 'string' ? config.update.at : '06:00',
    migrate: config.update?.migrate === true,
    localVersion: '',
    releaseVersion: '',
    lastCheckAt: '',
    lastResult: '',
    lastAction: '',
    additions: [],
    diagnostics: '',
  }
  try {
    const state = JSON.parse(readFileSync(join(updateDir, 'state.json'), 'utf8'))
    updateInfo = { ...updateInfo, ...state }
  } catch {
    /* 还没检查过 */
  }
  try {
    const pkg = JSON.parse(readFileSync(join(DSH_HOME, 'local-plugins', 'dsh-memory-es', 'package.json'), 'utf8'))
    updateInfo.localVersion = typeof pkg.version === 'string' ? pkg.version : ''
  } catch {
    /* 读不到就留空 */
  }

  json(res, 200, {
    ok: true,
    value: {
      counts: { personal: counts[0], team: counts[1], pending: counts[2], docs: counts[3] },
      // 21b：文档库容量（null = 聚合失败，前端显示 '-' 而不是 0，免得误读成"空的"）
      docCapacity,
      // 统计对应的用户（前端用来确认"这些数字是谁的"）
      userId: targetUser,
      viewingOther: targetUser !== config.identity.userId,
      lastRunAt,
      pendingCount,
      // 阶段 F2：本地模型（docs/本地模型扩展.md）。只读配置 + JSONL 末条
      localModels: localModelsSummary(config),
      update: updateInfo,
      mirror,
      cli: { available: cliAvailable(), stateDir: STATE_DIR, mirrorDir: MIRROR_DIR },
      // 静态事实：这两件事不由面板管，写清楚免得误以为是面板漏了功能
      snapshot: {
        managedBy: 'ES 快照生命周期管理（策略 dsh_memory_daily，每日 03:30 执行，保留 14 天）',
        note: '只读身份没有 cluster:monitor 权限，面板读不到快照状态；请用 curl 或 Kibana 查看 _snapshot。',
      },
      cron: {
        managedBy: '宿主机 crontab（脚本 scripts/memory-cron.sh，默认关闭）',
        note: '总开关在记忆库仓库的 .state/cron.env 里（变量 MEMCRON_ENABLED）；面板不会代改宿主机 cron。',
      },
    },
  })
}

/** POST /maintenance/consolidate：跑一次整理（默认 dry-run） */
/**
 * 阶段 29：文档归档 / 恢复（管理动作，只改 status 位，不删数据）。
 *
 * 为什么放在面板而不是只做 CLI：归档是「清容量」的日常动作，管理员看到容量满了
 * 应该能直接处理，而不是先 ssh 上去跑脚本。
 *
 * 冷引用由面板**直写** personal_memory（不走 saveMemory）：
 * 面板没有 embedding 服务，走 saveMemory 会强制降级还要占一次向量调用；
 * 而冷引用的正文是我们自己拼的（标题 + doc_id + 源文件），不是用户/模型自由输入，
 * 不存在「需要准入过滤」的内容。origin 标 `tool`，与正常写入区分得开。
 */
async function setDocStatus(ctx, res, body, nextStatus) {
  const input = body.value ?? {}
  const docId = str(input.docId).trim()
  if (docId === '') return json(res, 400, { ok: false, error: '缺少 docId（文档的 doc_id，不是切片 _id）' })

  const config = requireAdmin(ctx, res)
  if (!config) return
  const names = indexNames(config)
  const client = createReadClient(() => resolveClientConfig(ctx))

  // 该 doc_id 的**全部切片**一起改：只改一部分会让同一篇文档一半出现一半消失
  const found = await client.search(names.docs, {
    size: 1000,
    _source: ['doc_id', 'title', 'domain', 'source_path', 'source_paths', 'chunk_total', 'cold_memory_id'],
    query: { term: { doc_id: docId } },
  })
  const hits = found.hits?.hits ?? []
  if (hits.length === 0) {
    return json(res, 404, { ok: false, error: `文档不存在：doc_id=${docId}（索引 ${names.docs}）` })
  }

  const src = hits[0]._source ?? {}
  const title = str(src.title) || docId
  const domain = str(src.domain) || 'general'
  const paths = Array.isArray(src.source_paths)
    ? src.source_paths.map(String)
    : str(src.source_path) !== ''
      ? [str(src.source_path)]
      : []
  const chunkTotal = typeof src.chunk_total === 'number' ? src.chunk_total : hits.length

  let changed = 0
  const failures = []
  /** 真正换成目标状态的切片：补写 cold_memory_id 只针对它们（失败的那部分别再报一次） */
  const updated = []
  for (const hit of hits) {
    try {
      await client.update(names.docs, hit._id, { status: nextStatus })
      changed++
      updated.push(hit)
    } catch (error) {
      failures.push(`${hit._id}: ${String(error?.message ?? error).slice(0, 80)}`)
    }
  }
  if (changed === 0) {
    return json(res, 500, { ok: false, error: `一条都没改成功：${failures[0] ?? '未知原因'}` })
  }

  const now = new Date().toISOString()
  let coldMemoryId = ''
  let note = ''
  if (nextStatus === 'archived') {
    // 归档必须先留冷引用，否则「归档」等于「失踪」
    const reason = str(input.reason).trim()
    const content =
      `【已归档文档】${title}\n`
      + `doc_id: ${docId}\n`
      + `切片 ${chunkTotal} 个已归档，日常检索不再出现。`
      + `需要正文时用 doc_search 加 includeArchived=true 按 doc_id 查。`
      + (paths.length > 0 ? `\n源文件：${paths.join('、')}` : '')
      + (reason !== '' ? `\n归档原因：${reason}` : '')
    coldMemoryId = `coldref-${docId.slice(0, 8)}-${Date.now().toString(36)}`
    try {
      await client.index(names.personal, {
        memory_id: coldMemoryId,
        user_id: config.identity.userId,
        content,
        memory_type: 'context',
        domain,
        importance: 'normal',
        status: 'active',
        privacy: 'normal',
        origin: 'tool',
        promote_state: 'none',
        distill_state: 'skipped',
        created_at: now,
        updated_at: now,
      }, { id: coldMemoryId, refresh: 'wait_for' })
      await invalidateInjectCacheForPanel('doc-archive')
    } catch (error) {
      // 归档已完成，冷引用失败只提示——不回滚状态（回滚会变成半成品归档）
      note = `冷引用写入失败：${String(error?.message ?? error).slice(0, 120)}`
      coldMemoryId = ''
    }

    // 审查 16b：冷引用 id 必须**写回切片**，否则恢复时无从查起
    // （`coldref-<8位>-<ts>` 里没有可反查 doc_id 的信息，只能按 content 模糊搜，
    //  代价大且会误伤别的文档）。id 是上面才生成的，所以只能在这个位置补写。
    // 失败不回滚归档（归档已是既成事实），但要如实记进 failures ——
    // 否则「恢复时清不掉冷引用」会变成一个没有任何痕迹的幽灵问题。
    if (coldMemoryId !== '') {
      for (const hit of updated) {
        try {
          // ⚠️ `refresh: 'wait_for'` 不能省（2026-11-12 真机验收抓到）：
          // 文档索引的 refresh_interval 是 5s，而「归档 → 立刻恢复」是常见操作序列。
          // 不刷新的话，恢复那一步的 search 读不到刚写的 cold_memory_id →
          // coldIds 为空 → 冷引用根本不会被删，16b 等于没修。
          // fake-ES 即时可见，所以 81 条单测全都测不出这个 —— 只有真机能暴露。
          await client.update(names.docs, hit._id, { cold_memory_id: coldMemoryId }, { refresh: 'wait_for' })
        } catch (error) {
          failures.push(`cold_memory_id@${hit._id}: ${String(error?.message ?? error).slice(0, 80)}`)
        }
      }
    }
  } else if (nextStatus === 'active') {
    // 审查 16b：归档→恢复必须清掉那条冷引用，否则 personal_memory 里永远留着一条
    // 「【已归档文档】…」的记忆，而文档其实已经活了。它还会被 memory_search 命中，
    // 指路的却是一篇并未归档的文档 —— 这正是 16b 要解决的「恢复不清理冷引用」。
    // 按切片上的 cold_memory_id **精确**删；老文档没有这个字段，跳过即可。
    const coldIds = [
      ...new Set(hits.map((hit) => str(hit._source?.cold_memory_id)).filter((id) => id !== '')),
    ]
    if (coldIds.length > 0) {
      let cleared = 0
      for (const id of coldIds) {
        try {
          await client.del(names.personal, id, { refresh: 'wait_for' })
          cleared++
        } catch (error) {
          // 404 = 本来就不在（用户手删过），按清理成功算，保持幂等
          const msg = String(error?.message ?? error)
          if (msg.includes('404') || /not.?found/i.test(msg)) {
            cleared++
            continue
          }
          failures.push(`cold ref ${id}: ${msg.slice(0, 80)}`)
        }
      }
      if (cleared > 0) await invalidateInjectCacheForPanel('doc-restore')
      note = `已清理 ${cleared}/${coldIds.length} 条冷引用`
      // 切片上的 cold_memory_id **不清空**：它记录「这篇上次归档时留下的冷引用」，
      // 留着无害（下次归档覆盖），清空反而要多写一轮。恢复后再恢复会重复删同一个 id，
      // 404 已按成功处理，幂等。
    }
  }

  json(res, 200, {
    ok: true,
    value: {
      docId,
      title,
      status: nextStatus,
      chunks: changed,
      total: hits.length,
      failures,
      coldMemoryId,
      note,
    },
  })
}

async function handleDocArchive(ctx, res, req) {
  const body = await readJsonBody(req)
  if (!body.ok) return json(res, 400, { ok: false, error: body.error })
  return setDocStatus(ctx, res, body, 'archived')
}

async function handleDocRestore(ctx, res, req) {
  const body = await readJsonBody(req)
  if (!body.ok) return json(res, 400, { ok: false, error: body.error })
  return setDocStatus(ctx, res, body, 'active')
}

async function handleConsolidate(ctx, res, req) {
  const body = await readJsonBody(req)
  if (!body.ok) return json(res, 400, { ok: false, error: body.error })
  const apply = body.value?.apply === true
  if (apply && body.value?.confirm !== true) {
    return json(res, 400, { ok: false, error: '真写库需要 confirm:true' })
  }
  // 预演也要管理员：它会读个人库、打 embedding，普通账号不该能触发（2026-10-29 收拢）
  const config = requireAdmin(ctx, res)
  if (!config) return
  if (!cliAvailable()) {
    return json(res, 503, { ok: false, error: 'CLI 源码未随面板部署（缺少 panel/cli/consolidate），无法触发整理' })
  }

  // 目标用户：管理员可以整理别人的个人记忆（CLI 的 --user 决定扫哪个 personal 索引）。
  // 不传或传自己 = 整理自己那份。user 会拼进索引名，必须过白名单。
  const rawUser = str(body.value?.userId).trim()
  if (rawUser !== '' && normalizeUserId(rawUser) === null) {
    return json(res, 400, { ok: false, error: 'userId 不合法（只允许字母、数字、_ 和 -）' })
  }
  const targetUser = rawUser || config.identity.userId
  const args = apply ? ['--auto', '--apply'] : ['--auto']
  if (targetUser !== config.identity.userId) args.push('--user', targetUser)

  let cliConfig
  try {
    cliConfig = await resolveCliIdentity(ctx, config)
  } catch (error) {
    return json(res, 503, { ok: false, error: String(error?.message ?? error) })
  }
  const result = await runCli(cliConfig, args, { timeoutMs: 180_000, stateDir: STATE_DIR })
  // 预演不写库；apply 即便非零退出也可能已部分写入，同样通知主插件清注入缓存
  if (apply) await invalidateInjectCacheForPanel('consolidate')
  json(res, 200, {
    ok: true,
    value: {
      mode: apply ? 'apply' : 'dry-run',
      userId: targetUser,
      exitCode: result.code,
      lines: summarize(result.stdout),
      stderr: result.stderr.slice(-2000),
    },
  })
}

/** POST /maintenance/export：导出 Markdown 镜像 */
async function handleExport(ctx, res, req) {
  const body = await readJsonBody(req)
  if (!body.ok) return json(res, 400, { ok: false, error: body.error })
  const config = requireAdmin(ctx, res)
  if (!config) return
  // 先校验参数再查环境：参数不合法就不该因为"CLI 没部署"而返回 503
  // dir 会原样传给 CLI 的 --export，必须限制在镜像目录内：
  // 否则管理员（或拿到管理员会话的人）能把 Markdown 写到容器里任意可写路径。
  const requested = typeof body.value?.dir === 'string' ? body.value.dir.trim() : ''
  const dir = resolveExportDir(requested)
  if (dir === null) {
    return json(res, 400, { ok: false, error: `导出目录必须位于 ${MIRROR_DIR} 下` })
  }
  if (!cliAvailable()) {
    return json(res, 503, { ok: false, error: 'CLI 源码未随面板部署，无法导出' })
  }
  let cliConfig
  try {
    cliConfig = await resolveCliIdentity(ctx, config)
  } catch (error) {
    return json(res, 503, { ok: false, error: String(error?.message ?? error) })
  }
  const result = await runCli(cliConfig, ['--export', dir], { timeoutMs: 60_000, stateDir: STATE_DIR })
  json(res, 200, {
    ok: true,
    value: { dir, exitCode: result.code, lines: summarize(result.stdout), stderr: result.stderr.slice(-2000) },
  })
}

async function handle(ctx, req, res) {
  const url = new URL(req.url ?? ROUTE, 'http://localhost')
  // prefix 路由的语义可能是"原样传入"也可能"剥掉前缀"，两种都认：
  // 注册 `/memory-es/api` 后，req.url 可能是 `/memory-es/api/overview` 或 `/overview`。
  const path = url.pathname.startsWith(ROUTE) ? url.pathname.slice(ROUTE.length) || '/' : url.pathname
  try {
    const reviewMatch = /^\/review\/([^/]+)\/(approve|reject|withdraw|merge)$/.exec(path)
    if (path === '/update/run' && req.method === 'POST') return await handleUpdateRun(ctx, res)
    if (path === '/maintenance/consolidate' && req.method === 'POST') return await handleConsolidate(ctx, res, req)
    if (path === '/maintenance/export' && req.method === 'POST') return await handleExport(ctx, res, req)
    // 阶段 29：文档归档 / 恢复（只改 status 位，不删数据）
    if (path === '/maintenance/doc-archive' && req.method === 'POST') return await handleDocArchive(ctx, res, req)
    if (path === '/maintenance/doc-restore' && req.method === 'POST') return await handleDocRestore(ctx, res, req)
    if (path === '/maintenance' && req.method === 'GET') return await handleMaintenanceGet(ctx, res, url)
    if (path === '/maintenance/mirror' && req.method === 'GET') return await handleMirrorFile(ctx, res, url)
    if (path === '/facets' && req.method === 'GET') return await handleFacets(ctx, res)
    if (path === '/capabilities' && req.method === 'GET') return await handleCapabilities(ctx, res)
    // 管理员专用：列出有个人记忆的用户（浏览页/维护页切换目标用户）
    if (path === '/users' && req.method === 'GET') return await handleUsers(ctx, res)
    if (path === '/config' && req.method === 'POST') return await handleConfigWrite(ctx, res, req)
    // 阶段 34：切人格（同时换 stickers.dir）与「恢复上一份」——与 /config 同一条管理员门
    if (path === '/persona/switch' && req.method === 'POST') return await handlePersonaSwitch(ctx, res, req)
    // 阶段 14：人设档位（lite / full）
    if (path === '/persona/tier' && req.method === 'POST') return await handlePersonaTier(ctx, res, req)
    if (path === '/persona/discipline' && req.method === 'POST') return await handlePersonaDiscipline(ctx, res, req)
    // 阶段 14：自建人设（创建 / 解锁细腻版 / 回锁）
    if (path === '/persona/create' && req.method === 'POST') return await handlePersonaCreate(ctx, res, req)
    if (path === '/persona/unlock' && req.method === 'POST') return await handlePersonaUnlock(ctx, res, req)
    if (path === '/persona/lock' && req.method === 'POST') return await handlePersonaLock(ctx, res, req)
    if (path === '/persona/restore' && req.method === 'POST') return await handlePersonaRestore(ctx, res, req)
    // 删除：物理删一条记忆（个人/团队两种 scope，权限各自校验）
    if (path === '/memories/delete' && req.method === 'POST') return await handleDeleteMemory(ctx, res, req)
    if (path === '/memories/restore' && req.method === 'POST') return await handleRestoreMemory(ctx, res, req)
    if (path === '/memories/feedback' && req.method === 'POST') return await handleMemoryFeedback(ctx, res, req)
    if (req.method === 'POST' && reviewMatch) {
      return await handleReviewAction(ctx, res, decodeURIComponent(reviewMatch[1]), reviewMatch[2], req)
    }
    // ⚠️ POST 路由必须全部排在下面这条之前，否则会被 405 吞掉（identity/review 就踩过）
    if (path === '/identity/review' && req.method === 'POST') return await handleIdentityReview(ctx, res, req)
    // 表情包新增：写宿主磁盘的唯一入口，校验全在 handleStickerAdd 里
    if (path === '/stickers/add' && req.method === 'POST') return await handleStickerAdd(ctx, res, req)
    if (req.method !== 'GET') return json(res, 405, { ok: false, error: '该接口只支持 GET' })
    if (path === '/overview') return await handleOverview(ctx, res)
    if (path === '/graph') return await handleGraph(ctx, res, url)
    if (path === '/memories') return await handleMemories(ctx, res, url)
    // 阶段 11：检索埋点的覆盖率与反查
    if (path === '/search-log' && req.method === 'GET') return await handleSearchLog(ctx, res, url)
    // 阶段 22：回合记忆栏（本轮注入 / 超时 / 低分 / 无消息，数据源是 recall-inject.jsonl）
    if (path === '/inject-log' && req.method === 'GET') return await handleInjectLog(ctx, res, url)
    if (path === '/search-log/used-in' && req.method === 'GET') return await handleSearchLogUsedIn(ctx, res, url)
    if (path === '/review/pending') return await handlePending(ctx, res, url)
    if (path === '/mood' && req.method === 'GET') return await handleMood(ctx, res)
    if (path === '/persona') return await handlePersonaGet(ctx, res)
    // 阶段 34：人格预设切换（GET 列表 + 当前生效/恢复栈；写走 POST 两条，与 /config 同门）
    if (path === '/persona/presets') return await handlePersonaPresetsGet(ctx, res)
    if (path === '/stickers') return await handleStickersGet(ctx, res)
    if (path === '/sticker') return await handleStickerImageGet(ctx, res, url)
    // 自更新：红点检查 + 手动触发
    if (path === '/update/check' && req.method === 'GET') return await handleUpdateCheck(ctx, res)
    // 星图皮肤素材（立绘 / 背景视频）：只读，纯视觉，不碰任何记忆数据
    if (path === '/skin-asset') return handleSkinAsset(ctx, res, req, url)
    if (path === '/diary') return await handleDiaryGet(ctx, res, url)
    if (path === '/identity/pending' && req.method === 'GET') return await handleIdentityPending(ctx, res, url)
    if (path === '/identity/audit' && req.method === 'GET') return await handlePersonalAudit(ctx, res, url)
    if (path === '/identity/active' && req.method === 'GET') return await handleIdentityActive(ctx, res, url)
    // `/identity/versions` 是历史路径（自述页在用）；实现本身只按 memory_id 走 supersedes 链，
    // 与「身份」无关，所以对浏览页也开一个通用路径（2026-11-02 推广到所有记忆）。
    if ((path === '/identity/versions' || path === '/memories/versions') && req.method === 'GET') {
      return await handleIdentityVersions(ctx, res, url)
    }
    if (path === '/config') return await handleConfigGet(ctx, res)
    return json(res, 404, { ok: false, error: `未知接口 ${path}` })
  } catch (error) {
    return json(res, 500, { ok: false, error: String(error?.message ?? error) })
  }
}

/**
 * 写自检（一次性）：由 flag 文件 `/data/dsh/profiles/web/.memory-es-selftest-write` 触发。
 * 造一条临时 pending → 走真实的 approve 处理函数 → 检查审计是否写入 → 清理。
 * 只在需要验证写路径时手动放 flag，平时不跑（写操作不该每次启动都执行）。
 */
async function writeSelfTest(ctx) {
  const flag = '/data/dsh/profiles/web/.memory-es-selftest-write'
  const { existsSync, rmSync } = await import('node:fs')
  if (!existsSync(flag)) return

  const configRow = findEntryRow(ctx)
  if (!configRow.ok) return console.error(`[memory-es-panel] 写自检跳过：${configRow.error}`)
  const names = indexNames(configRow.value)
  const client = createReadClient(() => resolveClientConfig(ctx, 'consolidator'))
  const docId = '__selftest_pending'
  const now = new Date().toISOString()

  try {
    await client.index(names.team, {
      doc_id: docId,
      content: '自检临时条目（写完即删）',
      memory_type: 'fact',
      domain: 'selftest',
      topic_key: 'selftest:temp',
      content_sha256: 'selftest-hash',
      source_user: 'selftest',
      source_memory_id: 'mem-selftest',
      source_created_at: now,
      promoted_at: now,
      updated_at: now,
      status: 'active',
      review_state: 'pending',
    }, { id: docId, refresh: 'wait_for' })

    // 造一个最小的"请求流"喂给真实处理函数（模拟 POST body）
    const payload = JSON.stringify({ confirm: true, reason: 'write-selftest', actor: 'selftest' })
    const req = Object.assign(new (await import('node:stream')).Readable({ read() {} }), { method: 'POST' })
    const res = await new Promise((resolve) => {
      const fake = {
        statusCode: 0,
        writeHead(status) {
          this.statusCode = status
        },
        end(body) {
          resolve({ status: this.statusCode, body: String(body ?? '') })
        },
      }
      setTimeout(() => {
        req.push(payload)
        req.push(null)
      }, 0)
      handleReviewAction(ctx, fake, docId, 'approve', req).catch((error) =>
        resolve({ status: 0, body: String(error?.message ?? error) }),
      )
    })

    let detail = res.body.slice(0, 200)
    try {
      const body = JSON.parse(res.body)
      detail = body.ok ? `ok result=${body.value?.result} audit=${body.value?.auditWritten}` : `err ${body.error}`
    } catch {
      /* 保留原始片段 */
    }

    // 复核：条目是否真的变成 approved，审计里是否真有这条
    const after = await client.search(names.team, { size: 1, _source: ['review_state'], query: { ids: { values: [docId] } } })
    const state = after.hits?.hits?.[0]?._source?.review_state
    const audit = await client.search(names.audit, {
      size: 1,
      _source: ['event', 'actor', 'subject_id'],
      query: { term: { subject_id: docId } },
    })
    const auditHit = audit.hits?.hits?.[0]?._source

    // 配置写入自检（可选）：把 requestTimeoutMs 写回**同一个值**——空操作，但能证明
    // configEditor.edit 的 change 函数形状正确、不会被校验拒绝。
    if (existsSync('/data/dsh/profiles/web/.memory-es-selftest-config')) {
      const currentValue = configRow.value.es.requestTimeoutMs
      const payload2 = JSON.stringify({
        confirm: true,
        changes: [{ key: 'es.requestTimeoutMs', type: 'number', value: currentValue }],
      })
      const req2 = Object.assign(new (await import('node:stream')).Readable({ read() {} }), { method: 'POST' })
      const res2 = await new Promise((resolve) => {
        const fake = {
          statusCode: 0,
          writeHead(status) {
            this.statusCode = status
          },
          end(body) {
            resolve({ status: this.statusCode, body: String(body ?? '') })
          },
        }
        setTimeout(() => {
          req2.push(payload2)
          req2.push(null)
        }, 0)
        handleConfigWrite(ctx, fake, req2).catch((error) => resolve({ status: 0, body: String(error?.message ?? error) }))
      })
      let info = res2.body.slice(0, 200)
      try {
        const body = JSON.parse(res2.body)
        info = body.ok ? `ok saved=${body.value?.saved?.join(',')} restart=${body.value?.restartRequired}` : `err ${body.error}`
      } catch {
        /* 原始片段 */
      }
      console.error(`[记忆库面板] 配置写入自检（空操作）HTTP ${res2.status} ${info}`)
      try {
        rmSync('/data/dsh/profiles/web/.memory-es-selftest-config')
      } catch {
        /* 已删除 */
      }
    }

    console.error(
      `[memory-es-panel] 写自检 HTTP ${res.status} ${detail} | 复核 review_state=${state ?? '?'} ` +
        `audit=${auditHit ? `${auditHit.event}/${auditHit.actor}` : '缺失'}`,
    )
  } catch (error) {
    console.error(`[memory-es-panel] 写自检异常：${String(error?.message ?? error)}`)
  } finally {
    // 清理临时条目 + 摘掉 flag（只跑一次）
    try {
      await client.update(names.team, `${docId}`, { status: 'superseded', updated_at: new Date().toISOString() }, { refresh: 'wait_for' })
    } catch {
      /* 清理失败不影响结论 */
    }
    try {
      rmSync(flag)
    } catch {
      /* flag 已不存在 */
    }
  }
}

/** 自检：直接调用自己的 handler（不过 HTTP，绕开登录门禁），结果只打一行日志。
 *  这样"面板能不能取到数据"不依赖人眼：重启后看一行日志就知道。 */
async function selfTest(ctx) {
  const call = (routePath) => new Promise((resolve) => {
    const res = {
      statusCode: 0,
      writeHead(status) {
        this.statusCode = status
      },
      end(body) {
        resolve({ status: this.statusCode, body: String(body ?? '') })
      },
    }
    handle(ctx, { method: 'GET', url: `${ROUTE}${routePath}` }, res).catch((error) =>
      resolve({ status: 0, body: String(error?.message ?? error) }),
    )
  })

  // 阶段 6/7 的新接口也过一遍：重启后在日志里就能看到"心情/候选/个人审计"通不通
  const probe = async (label, routePath, pick) => {
    const res = await call(routePath)
    if (res.status !== 200) return `${label}=err(${res.status})`
    try {
      return `${label}=${pick(JSON.parse(res.body))}`
    } catch {
      return `${label}=bad-json`
    }
  }

  const result = await call('/overview')

  if (result.status !== 200) {
    console.error(`[记忆库面板] 自检失败 HTTP ${result.status} ${result.body.slice(0, 240)}`)
    return
  }
  try {
    const payload = JSON.parse(result.body)
    const counts = payload.value?.counts ?? {}
    const es = payload.value?.es ?? {}
    const moodView = await probe('心情', '/mood', (p) =>
      p.value?.exists ? `${Number(p.value.valence).toFixed(2)}/${Array.isArray(p.value.events) ? p.value.events.length : 0}事件` : '中性',
    )
    const pendingView = await probe('候选', '/identity/pending', (p) => `${Array.isArray(p.value?.rows) ? p.value.rows.length : 0}条`)
    const auditView = await probe('个人审计', '/identity/audit', (p) => `${Array.isArray(p.value?.rows) ? p.value.rows.length : 0}条`)

    // 用 stderr 输出：实测 ctx.logger.info 不落 dsh 的启动日志，console.error 会（一行/次启动，不算噪音）
    // 第二个接口也跑一遍：/memories 覆盖查询构造与分页投影
    const list = await call('/memories?size=2&includePending=1')
    let listInfo = `HTTP ${list.status}`
    try {
      const body = JSON.parse(list.body)
      listInfo = body.ok ? `ok total=${body.value?.total} rows=${body.value?.rows?.length}` : `err ${body.error}`
    } catch {
      listInfo = `HTTP ${list.status} 非 JSON`
    }
    const pendingRes = await call('/review/pending?size=50')
    let pendingInfo = `HTTP ${pendingRes.status}`
    try {
      const body = JSON.parse(pendingRes.body)
      pendingInfo = body.ok ? `ok total=${body.value?.total} canWrite=${body.value?.canWrite}` : `err ${body.error}`
    } catch {
      pendingInfo = `HTTP ${pendingRes.status} 非 JSON`
    }
    // 翻页自检：page=0 与 page=1 各取 1 条，必须不是同一条（跨两库分页曾经的 bug）
    let pagingInfo = '未测'
    try {
      const first = JSON.parse((await call('/memories?scope=both&size=1&page=0')).body)
      const second = JSON.parse((await call('/memories?scope=both&size=1&page=1')).body)
      const idOf = (body) => body.value?.rows?.[0]?.id ?? '(空)'
      const a = idOf(first)
      const b = idOf(second)
      pagingInfo =
        a === b && a !== '(空)'
          ? `重复(${a})`
          : `总=${first.value?.total ?? '?'} 第1条=${a} 第2条=${b}${first.value?.truncated ? ' 截断' : ''}`
    } catch (error) {
      pagingInfo = `失败 ${String(error?.message ?? error).slice(0, 80)}`
    }

    const configRes = await call('/config')
    let configInfo = `HTTP ${configRes.status}`
    try {
      const body = JSON.parse(configRes.body)
      configInfo = body.ok ? `ok fields=${body.value?.fields?.length}` : `err ${body.error}`
    } catch {
      configInfo = `HTTP ${configRes.status} 非 JSON`
    }
    const facetsRes = await call('/facets')
    let facetsInfo = `HTTP ${facetsRes.status}`
    try {
      const body = JSON.parse(facetsRes.body)
      facetsInfo = body.ok
        ? `ok domains=${body.value?.domains?.length ?? 0} types=${body.value?.types?.length ?? 0}`
        : `err ${body.error}`
    } catch {
      facetsInfo = `HTTP ${facetsRes.status} 非 JSON`
    }

    const mirrorRes = await call('/maintenance/mirror?name=INDEX.md')
    let mirrorInfo = `HTTP ${mirrorRes.status}`
    try {
      const body = JSON.parse(mirrorRes.body)
      // 非管理员的 403 是**正常**状态：镜像属于维护功能，不该把它记成自检失败
      mirrorInfo = mirrorRes.status === 403
        ? 'skip(非管理员)'
        : body.ok
          ? `ok ${body.value?.size ?? 0}B`
          : `err ${body.error}`
    } catch {
      mirrorInfo = `HTTP ${mirrorRes.status} 非 JSON`
    }

    const maintRes = await call('/maintenance')
    let maintInfo = `HTTP ${maintRes.status}`
    try {
      const body = JSON.parse(maintRes.body)
      if (maintRes.status === 403) {
        // 普通成员看不到维护页，403 是**正常**状态而不是自检失败
        maintInfo = 'skip(非管理员)'
      } else {
        maintInfo = body.ok
          ? `ok cli=${body.value?.cli?.available} mirror=${body.value?.mirror?.files?.length ?? 0}`
          : `err ${body.error}`
      }
    } catch {
      maintInfo = `HTTP ${maintRes.status} 非 JSON`
    }

    // 阶段 11：检索埋点的自检。次数=0 有两种可能——这 7 天真的没检索，或埋点写失败
    // （fire-and-forget，失败只记日志），所以这一行要能在部署时被看到。
    const searchLogRes = await call('/search-log?days=7&limit=1')
    let searchLogInfo = `HTTP ${searchLogRes.status}`
    try {
      const body = JSON.parse(searchLogRes.body)
      searchLogInfo = body.ok
        ? `ok 次数=${body.value?.summary?.total ?? 0} 簇=${body.value?.summary?.clusters ?? 0} 缺口=${body.value?.summary?.miss ?? 0}`
        : `err ${body.error}`
    } catch {
      searchLogInfo = `HTTP ${searchLogRes.status} 非 JSON`
    }

    // 凭据体检：阶段 53.2 起用 describe 报「已配置/来源/掩码」，绝不打印明文值。
    {
      const cfgRow = findEntryRow(ctx)
      if (cfgRow.ok) {
        const idn = cfgRow.value.identity
        const pwCheck = await describePanelCredential(ctx, idn.password, idn.passwordRef)
        console.error(
          `[记忆库面板] 凭据体检 | userId=${idn.userId || '(空)'} username=${idn.username || '(空)'} ` +
            `password=${pwCheck.configured ? `已配置${pwCheck.source ? `(${pwCheck.source})` : ''}` : '未配置'} teamWrite=${Boolean(idn.teamWrite)}`,
        )
      }
    }

    const capsRes = await call('/capabilities')
    let capsInfo = `HTTP ${capsRes.status}`
    try {
      const body = JSON.parse(capsRes.body)
      // 删除权限也打出来：部署后看这一行就知道"该看到删除按钮的账号是否真的探测到了"
      capsInfo = body.ok
        ? `role=${body.value?.role} canReview=${body.value?.canReview} canDelete个人=${body.value?.canDeletePersonal} canDelete团队=${body.value?.canDeleteTeam}`
        : `err ${body.error}`
    } catch {
      capsInfo = `HTTP ${capsRes.status} 非 JSON`
    }

    console.error(
      `[记忆库面板] 自检通过 v${PANEL_VERSION} | 配置行=${payload.value?.config?.entryLabel ?? '?'} ` +
        `ES=${es.reachable ? '可达' : '不可达'} 个人=${counts.personal} 团队=${counts.team} ` +
        `文档=${counts.docs ?? '—'}(${counts.docChunks ?? '—'} 块) ` +
        `待裁决=${counts.pending} 最近=${payload.value?.recent?.length ?? 0} | ` +
        `审计=${payload.value?.counts?.audit ?? '—'} | 浏览: ${listInfo} | 分页: ${pagingInfo} | ` +
        `审核: ${pendingInfo} | 过滤候选: ${facetsInfo} | 镜像预览: ${mirrorInfo} | ` +
        `权限: ${capsInfo} | 配置: ${configInfo} | 维护: ${maintInfo} | 检索: ${searchLogInfo} | ` +
        `${moodView} | ${pendingView} | ${auditView}`,
    )
  } catch {
    console.error(`[memory-es-panel] 自检返回无法解析 ${result.body.slice(0, 240)}`)
  }
}

/** 宿主半边入口：注册路由，插件卸载时自动摘掉。 */
export function apply(ctx) {
  ctx.effect(() => {
    const dispose = ctx.webServer.register({
      kind: 'prefix',
      path: ROUTE,
      // 阶段 52.1：授权交给宿主在进入 handler 前完成（此前手写 admitRequest 会在
      // 0.4 的关联服务键改名后被移除，且多一份与宿主不一致的拒绝路径）
      auth: memoryEsRouteAuth,
      handler: (req, res) => handle(ctx, req, res),
    })
    console.error(`[记忆库面板] 已注册只读接口 ${ROUTE}/{overview,memories,review/pending,config,maintenance}`)
    void selfTest(ctx)
    void writeSelfTest(ctx)
    return dispose
  })
}

/**
 * 依赖声明：**必须有**。Cordis 里访问未注入的服务会直接抛
 * `cannot get property "webServer" without inject`；而 `ctx.get()` 是静默返回 undefined，
 * 表现为"路由没注册、页面 404"，比抛错难查得多（2026-10-25 就是这么栽的）。
 */
// 纯函数导出给测试用（不改变运行行为）：口径、配置合并、行匹配最容易悄悄错的地方
export {
  memoryEsRouteAuth,
  isPublicAssetRequest,
  resolveExportDir,
  // 顶层路由器：2026-11-11 审查 #32 之前**从未被测**。它的 405 守卫夹在路由表中间，
  // 语义是「非 GET 一律 405」，所以任何 POST 路由只要排到它后面就会被吞成 405
  // （identity/review 踩过）。导出它，测试才能直接验证「方法过滤 / 404 / POST 能穿过去」。
  handle,
  summarizeInjectRecords,
  readTailText,
  handleInjectLog,
  applyConfigChanges,
  coerceFieldValue,
  fieldTypeOf,
  configWriteNeedsRestart,
  resolveClientConfig,
  resolveCliIdentity,
  entryLabels,
  findEntryRow,
  handleCapabilities,
  handleConsolidate,
  handleDeleteMemory,
  handleDocArchive,
  handleDocRestore,
  buildGraph,
  handleExport,
  handleGraph,
  handleConfigWrite,
  // 阶段 34：人格预设切换（导出给测试：目录白名单、恢复栈、贴图根推导都是易错点）
  handlePersonaPresetsGet,
  handlePersonaSwitch,
  handlePersonaTier,
  handlePersonaDiscipline,
  handlePersonaCreate,
  handlePersonaUnlock,
  handlePersonaLock,
  handlePersonaRestore,
  listPresets,
  resolveStickerRoot,
  copyStickers,
  handleMaintenanceGet,
  handleMemories,
  handleRestoreMemory,
  handleSearchLog,
  handleSearchLogUsedIn,
  handleMemoryFeedback,
  handleReviewAction,
  handleStickerImageGet,
  handleStickerAdd,
  handleUsers,
  indexNames,
  mergeConfig,
  // 内置工程纪律的面板副本：导出给 tests/discipline-parity.test.ts 与 src 对拍
  BUILTIN_DISCIPLINE_RULES,
  pendingQuery,
  probeDeleteRights,
  projectHit,
  resolveStickerDir,
  EDITABLE,
}

// 阶段 52.1：鉴权改走路由级 auth 选择器后，不再依赖 connection / connection.authentication
// 两个服务键（0.4.0-alpha.1 起关联服务键从 . 改为 :，旧键后续会被移除）。
export const inject = ['webServer', 'configEditor']
