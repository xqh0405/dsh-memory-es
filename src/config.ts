/**
 * 插件配置（schemastery）。S3 从 `index.ts` 拆出来单独成文件：
 * 配置是一份契约，索引名与身份派生都从这里出发，别在调用点各拼一遍。
 *
 * 两条硬规则：
 *  · `identity.userId` 必填——F2 的注入源，缺失就**拒绝写入**，不写匿名（D3 一机一身份）；
 *  · 密码只从环境变量注入，配置里留空字符串，`validateConfig` 会拦。
 *
 * @module dsh-memory-es/config
 */

import { readFileSync } from 'node:fs'

import type { Volatile } from '@deepseek-ai/cosmokit'
import z from '@deepseek-ai/schemastery'
import { isValidCredentialRef } from './credentials.ts'
import type { SourceSupportMode } from './memory/sourceSupport.ts'

// 置信阈值的唯一来源在 search.ts（实现与默认值放在一起，避免两处漂移）
import { DEFAULT_CONFIDENCE } from './memory/search.ts'
import type { WriteMode } from './memory/save.ts'
import { DEFAULT_RANKING } from './fragment.ts'
import type { PersonaTier } from './prompt.ts'

/** 读取 volatile 配置值；兼容测试/旧调用里手写的普通配置对象（没有 .get()） */
function configValue<T>(value: T | Volatile<T> | undefined): T | undefined {
  if (value !== null && typeof value === 'object' && typeof (value as { get?: unknown }).get === 'function') {
    return (value as Volatile<T>).get() as unknown as T
  }
  return value as T | undefined
}

export interface ConfigType {
  es: {
    url: string
    caCertPath: string
    requestTimeoutMs: number
  }
  index: {
    personalPrefix: string
    /** 文档索引前缀；实际索引 = 前缀 + identity.userId（与记忆分开，见 README 文档入库方案） */
    docPrefix: string
    team: string
    /** 共享审计索引（团队库操作；只有 teamWrite 能写） */
    audit: string
    /** 个人审计索引前缀（实际索引 = 前缀 + userId） */
    auditPrefix: string
    /** 检索埋点前缀；实际索引 = 前缀 + identity.userId（只记查了什么/召回几条/耗时） */
    searchLogPrefix: string
  }
  identity: {
    userId: string
    /**
     * 单账号模式（推荐）：一个人的 ES 账号，个人库读写 + 团队库按 tier 授权。
     * 有它就优先使用，readUsername/writerUsername 等旧字段仅作兼容回落。
     */
    username: string
    password: string
    /** 阶段 53.2：凭据引用（POSIX 环境变量名）；非空时优先于明文 password */
    usernameRef: string
    passwordRef: string
    /** 该账号是否有团队库写权限（= 能不能审核）。false 时面板隐藏审核台 */
    teamWrite: boolean
    readUsername: string
    readPassword: string
    readUsernameRef: string
    readPasswordRef: string
    writerUsername: string
    writerPassword: string
    writerUsernameRef: string
    writerPasswordRef: string
    /** 整理/审核身份（对 team_knowledge 与 memory_audit 有写权限）；面板的审核动作要用 */
    consolidatorUsername: string
    consolidatorPassword: string
    consolidatorUsernameRef: string
    consolidatorPasswordRef: string
  }
  embedding: {
    url: string
    model: string
    dims: number
  }
  /**
   * 本地推理网关（共享连接块，见 internal/本地模型扩展.md）。
   * `baseUrl` 留空 = rerank / 本地蒸馏 / 视觉全部视为未配置，零请求。
   */
  localModels: {
    baseUrl: string
    /** DSH credential-ref 名（从 `$DSH_HOME/.credentials.yaml` 读），不是 OS 环境变量 */
    apiKeyEnv: string
  }
  prompt: {
    /** 阶段 12：引用格式要求（默认关） */
    citation: Volatile<boolean>
  }
  retrieval: {
    topK: number
    rrfK: number
    limit: number
    /** 阶段 12：同一 domain 最多几条（0 = 关闭） */
    maxPerDomain: Volatile<number>
    /** 阶段 12：缺省详略（full / summary） */
    defaultDetail: Volatile<string>
    /** 阶段 12：低置信拒答开关（面板可调，热生效） */
    abstainOnLowConfidence?: Volatile<boolean>
    /**
     * 阶段 39：是否排除已失效条目（`valid_until < now`）。默认 true。
     * 回滚开关：设为 false 等于回到「只看 status」的旧行为。
     */
    excludeExpired?: boolean
    /** 查询扩展表（schema 里一直有，interface 漏了；2026-11-06 预热要用到，补上） */
    synonyms?: Record<string, string>
    /** 本地网关重排（默认关；关时检索路径一行不动） */
    rerank: {
      enabled: boolean
      model: string
      candidates: number
      docChars: number
      timeoutMs: number
      failureThreshold: number
      scoreWeight: number
      logPath: string
    }
  }
  /** 排序乘子（阶段 2） */
  ranking: {
    /** 阶段 12：效用信号强度（0 = 关闭） */
    utilityWeight: Volatile<number>
    importanceWeight: number
    hitWeight: number
    recencyWeight: number
    recencyHalfLifeDays: number
    reinforcementPerHit: number
    reinforcementCap: number
    agreementBonus: number
    activationAlpha: number
    moodWeight: number
  }
  /** 置信判定：分层阈值，见 schema 处注释 */
  confidence: {
    floorTop1: number
    /** 阶段 21：中间区绝对下限（0 = 关闭） */
    midBandFloor: number
    autoPassTop1: number
    minMargin: number
    minBm25: number
  }
  defaults: {
    domain: Volatile<string>
  }
  /** 阶段 24：治理开关包（本轮只做写开关） */
  governance: {
    write: WriteMode
    /** 按域覆盖；未命中的域回落到 `write` */
    perDomain: Record<string, WriteMode>
  }
  /** 阶段 28：文档库的容量与热度口径 */
  doc: {
    /** 文档库容量上限（字节）；0 = 不限。只计 `status=active`（与 mnemon Documents 同口径） */
    limitBytes: number
    /**
     * 阶段 29：超限时是否自动按 `last_accessed_at` 最旧优先归档。
     * **默认 false**——自动归档会改变「搜得到什么」却不经过人，与「护栏优先」相违。
     */
    autoArchive: boolean
  }
  /** 写入时建边（阶段 5.2） */
  edges: {
    enabled: boolean
    topK: number
    minScore: number
    maxScore: number
  }
  distill: {
    /** 保存后是否后台蒸馏（不阻塞入库） */
    enabled: boolean
    /** 本地蒸馏（阶段 D）；默认关 */
    local: {
      enabled: boolean
      model: string
      timeoutMs: number
    }
    /** 模型路由；留空 = 用宿主第一个可用模型 */
    provider: string
    model: string
    timeoutMs: Volatile<number>
    /** 阶段 55：蒸馏结果关键值是否必须在原文出现（off/loose/strict） */
    sourceSupport: SourceSupportMode
  }
  /** 阶段 40：自动记忆捕获（回合结束后后台抽取；默认关） */
  autoCapture: {
    enabled: boolean
    idleMs: number
    minIntervalMs: number
    maxPerSession: number
    maxContextChars: number
    maxFacts: number
    /** 留空 = defaults.domain */
    domain: string
    localMaxTokens: number
    /** 单次抽取的超时（毫秒）；到点 abort，避免一次不返回把捕获器永久卡住 */
    timeoutMs: number
    /** 是否先试本地小模型；false = 直接走云端（2026-11-28 用户指定：自动捕获只走云端） */
    localFirst: boolean
    /** 阶段 55：抽取事实关键值是否必须在对话原文出现（off/loose/strict） */
    sourceSupport: SourceSupportMode
  }
  /** 阶段 9：写入准入屏障（凭据 / 检索原文再摄取 → 隔离待审） */
  admission: {
    enabled: boolean
    similarEnabled: Volatile<boolean>
    similarScore: Volatile<number>
    recentMax: number
    recentTtlMinutes: number
  }
  /** 阶段 9.1：人格内核（部署者写，模型不改） */
  persona: {
    enabled: boolean
    /** 基础人格文本；空串 = 不注入 */
    seed: string
    /** 阶段 14：档位。lite 纯享版（≤500 字）/ full 细腻版（≤2500 字），都是上限 */
    tier: PersonaTier
    /** 阶段 14：工程纪律段。独立于人设，任何档位都注入 */
    discipline: {
      enabled: boolean
      /** 部署者补充，只能追加 */
      extra: string
    }
  }
  /** 阶段 9.6：每日自动提炼用户画像（等价于每天替你跑一次 memory_traits dry_run=false） */
  traits: {
    enabled: boolean
    /** 每天几点之后跑（HH:MM，按 timeZone 解释） */
    at: string
    /** 解释 at 的时区；容器常跑在 UTC，靠它才能让 02:30 真的是北京时间 */
    timeZone: string
    /** 回看多少天的记忆 */
    days: Volatile<number>
    /** 每天最多写几条新候选（跨多次运行累计，按 created_at 算当天） */
    maxPerDay: Volatile<number>
    /**
     * 待审存量上限（用户 2026-11-03 定：超过 20 条就不再增长）。
     * 与 maxPerDay 的区别：那是「今天写了几条」的增量闸，这是「一共攒了几条」的存量闸。
     * 只有增量闸时，连写三天照样攒一堆没人审的候选。
     */
    maxPending: number
    /** 单次模型返回的候选上限（再多也只是排队等人工审） */
    maxOutput: Volatile<number>
    /** 同义判定的 kNN 余弦阈值，越高越严 */
    dedupMinScore: Volatile<number>
    /** 锚定条目的判重阈值（更严） */
    dedupMinScoreAnchored: Volatile<number>
  }
  /** 阶段 9.5：每日回顾（把一天的对话压成一段，写进「日记」的回顾栏） */
  journal: {
    enabled: boolean
    /** 每天几点之后跑（HH:MM，按 timeZone 解释）；过了点补跑也认 */
    at: string
    /** 解释 at 的时区；容器常跑在 UTC，靠它才能让 23:30 真的是北京时间 */
    timeZone: string
  }
  /** 阶段 9.2：表情包（图片在包外，按目录配置） */
  stickers: {
    enabled: boolean
    /** 表情包目录：需含 stickers.json 与图片；支持 ~ 展开 */
    dir: string
    /** 单次回复最多贴几张 */
    maxPerTurn: number
  }
  /** 阶段 16 P0：影子召回（只观测、不注入；用来拿「该不该开自动注入」的数据） */
  recallShadow: {
    enabled: boolean
    maxItems: number
    maxChars: number
    timeoutMs: number
    minIntervalMs: number
    queryMaxChars: number
    path: string
  }
  /** 阶段 17 P0-1：自动召回真注入（与影子同口径，但真写进 system prompt） */
  recallInject: {
    enabled: boolean
    timeoutMs: Volatile<number>
    maxItems: Volatile<number>
    maxChars: Volatile<number>
    /**
     * 短指令短路（2026-11-15）：`继续`/`提交`/`ok` 这类消息跳过检索段、只注 pinned。
     * 实测这类 query 的 top1 恒在 0.695~0.743（< midBandFloor 0.76）→ 必然低置信。
     */
    shortCommandSkip: Volatile<boolean>
    /**
     * 同一轮只注入一次（2026-11-18）。
     *
     * `system-prompt/assemble` 每个 model step 触发一次，而 query 是「最近一条用户消息」，
     * 同一轮内不变 → 同一段注入文本反复进 prompt（实测单个 query 最多 65 次、间隔中位 3 秒）。
     * 打开后只在每轮首个 step 注入，后续 step 落盘 `skipped_same_turn` 并跳过。
     * **默认关**：assemble 每 step 重建 prompt，跳过就等于后续 step 看不到这段记忆。
     */
    turnOnce: Volatile<boolean>
    sectionOrder: number
    cacheTtlMs: number
    /** top1 的向量相似度门槛；低于它不注入（note=ok 分不出闲聊与相关） */
    minScore: Volatile<number>
    /** 每次注入尝试的 JSONL 落盘路径；留空 = $DSH_HOME/memory-es/recall-inject.jsonl */
    logPath: string
    /** 阶段 20：embedding 预热（消息到达即 embed，assemble 时命中缓存） */
    prewarm: {
      enabled: Volatile<boolean>
      timeoutMs: Volatile<number>
      cacheTtlMs: number
      maxEntries: number
    }
    /**
     * 阶段 32：pinned 常驻段。
     *
     * 与检索段的区别是**它不看 query**：pinned=true 且 active 的条目每轮都在，
     * 占一份独立预算（不挤检索段的 maxChars）。
     */
    pinnedEnabled: Volatile<boolean>
    pinnedMaxChars: Volatile<number>
    /**
     * 按 reader 模型覆盖注入预算（默认空表 = 全部模型用 maxItems / maxChars）。
     *
     * 为什么单独一张表：外部实证里弱模型给多了反而更差，但「哪个模型算弱」不能由程序猜，
     * 必须显式配。匹配先精确、再按模型 id 前缀取最长命中。
     */
    modelBudgets: Volatile<Array<{ model: string; maxItems?: number; maxChars?: number }>>
  }
  /**
   * 自更新（2026-11-11）。
   *
   * 默认开：每天 `at` 点查一次 GitHub Release，有新版本就体检索引后安装，
   * 装完延迟 `restartDelayMs` 让进程退出、由 systemd / 容器策略拉起。
   * 关掉开关就连检查也不做（不产生任何网络请求）。
   */
  update: {
    enabled: boolean
    /** 每天几点检查（HH:MM，按 timeZone 解释） */
    at: string
    timeZone: string
    /** Release 来源（owner/repo） */
    repo: string
    /** 安装成功到退出的等待；给状态落盘与当次回复留时间 */
    restartDelayMs: number
    /**
     * 本实例是否负责**索引迁移**：只有管理员实例开 true。
     * 成员实例永远只换代码，升级前做只读体检（缺字段就等下一轮）。
     */
    migrate: boolean
    /** 状态与日志目录；留空 = $DSH_HOME/memory-es/update */
    dir: string
  }
}

/**
 * 默认人格取自的预设名。
 *
 * 2026-11-20 改：原来有个 `persona/seed.md` 当"发布用实例"，但它与预设是两份副本，
 * 靠人记得跑 `--also-default` 同步——README 里早就记过这个坑。双档改造后副本还会翻倍，
 * 所以干脆取消：**默认人格直接就是这份预设**，改它就同时改了默认，没有第二处要同步。
 */
const DEFAULT_PERSONA_PRESET = 'xilian'

/**
 * 内置人格：包内 `persona/presets/<DEFAULT_PERSONA_PRESET>.md`（随发行包一起装）。
 *
 * 读出来的是**完整预设原文**（含 frontmatter 与 `<!-- lite:skip -->` 标记），
 * 由 `buildPersonaSection` 按 `persona.tier` 解析——这里不做任何裁剪。
 *
 * 为什么做成默认值而不是「安装时写进配置」：
 *  · 配置优先于默认值 → 用户改过的人格不会被升级覆盖（这正是「更新不要覆盖已有」）；
 *  · 内置人格能随版本更新（改预设就更新），而写进配置后就永远停在装的那一刻；
 *  · 读不到（例如有人只拷了 lib/）就当空串，不注入，也不阻断启动。
 */
function defaultPersonaSeed(): string {
  try {
    return readFileSync(
      new URL(`../persona/presets/${DEFAULT_PERSONA_PRESET}.md`, import.meta.url),
      'utf8',
    ).trim()
  } catch {
    return ''
  }
}

// 注意：带 .volatile() 的字段输出是 Volatile<T>，与输入类型不同，所以这里不写 z<ConfigType> 注解，
// 由 schema 推导输入/输出类型；ConfigType 仍是运行时配置的快照接口。
export const Config = z.object({
  es: z.object({
    url: z.string().default('https://127.0.0.1:9200')
      .description('ES 地址；只绑回环，不要对公网开 9200。'),
    caCertPath: z.string().default('')
      .description('自签 CA 证书路径（PEM），用于校验 ES 的 HTTPS 证书。'
        + '留空 = 自动找 $DSH_HOME/memory-es/es/certs/ca.crt → $DSH_HOME/memory-es/ca.crt → ./deploy/es/certs/ca.crt'
        + '（发行包跑 es/setup.sh 会把证书放在第一处）。'),
    requestTimeoutMs: z.number().step(1).min(500).default(8_000)
      .description('单次 ES 请求超时（毫秒）。'),
  }),
  index: z.object({
    personalPrefix: z.string().default('personal_memory_')
      .description('个人索引前缀；实际索引 = 前缀 + identity.userId（一人一索引）。'),
    docPrefix: z.string().default('personal_doc_')
      .description('个人文档索引前缀；实际索引 = 前缀 + identity.userId。与记忆索引分开：文档是长文切片，记忆是一句事实。'),
    team: z.string().default('team_knowledge')
      .description('团队知识库索引名。'),
    audit: z.string().default('memory_audit')
      .description('共享审计索引（团队库操作；只有 teamWrite 身份能写）。'),
    auditPrefix: z.string().default('personal_audit_')
      .description('个人审计索引前缀；实际索引 = 前缀 + identity.userId。个人审核操作先写这里，写不进共享审计也行。'),
    searchLogPrefix: z.string().default('search_log_')
      .description('检索埋点索引前缀；实际索引 = 前缀 + identity.userId。只存"查了什么、召回几条、耗时多少"，用于每日巡检的空结果率与 P95；写失败静默降级，绝不影响检索。'),
  }),
  identity: z.object({
    userId: z.string()
      .description('必填：本次部署代表哪个用户（对应 personal_memory_<id> 索引名）。'),
    readUsername: z.string().default('mem-reader')
      // 别再写死某个人的名字（评审 M2）：默认值只是旧三账号模型的兼容回落，
      // 新部署一律用 identity.username（mem-user-<uid>）。
      .description('只读身份的用户名（旧三账号模型的兼容回落；单账号部署用 identity.username）。'),
    readPassword: z.string().default('')
      .description('只读身份的密码；从环境变量注入，不要写进配置文件。'),
    writerUsername: z.string().default('mem-writer')
      .description('写身份的用户名（唯一写入口）。'),
    writerPassword: z.string().default('')
      .description('写身份的密码；同样用环境变量。'),
    consolidatorUsername: z.string().default('mem-consolidator')
      .description('整理/审核身份的用户名；面板的批准/驳回/撤回要用它（对团队库与审计库有写权限）。'),
    consolidatorPassword: z.string().default('')
      .description('整理身份的密码；留空则面板只提供只读功能（审核动作会提示未配置）。'),
    // 单账号模式：一人一个 ES 账号（mem-user-<uid>），个人库读写 + 团队库按 teamWrite 决定
    username: z.string().default(''),
    password: z.string().default(''),
    usernameRef: z.string().default('')
      .description('单账号用户名的凭据引用（POSIX 环境变量名，从 DSH 凭据存储/环境解析）；非空时优先于 username。'),
    passwordRef: z.string().default('')
      .description('单账号密码的凭据引用（POSIX 环境变量名）；非空时优先于 password，且每次请求重解析（轮换即生效）。'),
    readUsernameRef: z.string().default('')
      .description('只读身份用户名的凭据引用；非空时优先于 readUsername。'),
    readPasswordRef: z.string().default('')
      .description('只读身份密码的凭据引用；非空时优先于 readPassword。'),
    writerUsernameRef: z.string().default('')
      .description('写身份用户名的凭据引用；非空时优先于 writerUsername。'),
    writerPasswordRef: z.string().default('')
      .description('写身份密码的凭据引用；非空时优先于 writerPassword。'),
    consolidatorUsernameRef: z.string().default('')
      .description('整理身份用户名的凭据引用；非空时优先于 consolidatorUsername。'),
    consolidatorPasswordRef: z.string().default('')
      .description('整理身份密码的凭据引用；非空时优先于 consolidatorPassword。'),
    teamWrite: z.boolean().default(false),
  }),
  embedding: z.object({
    url: z.string().default('http://127.0.0.1:11434')
      .description('embedding 服务地址（本机 Ollama）。'),
    model: z.string().default('bge-m3')
      .description('embedding 模型；换模型必须重建索引（dims 不可原地改）。'),
    dims: z.number().step(1).default(1024)
      .description('向量维度，必须与索引 mapping 一致。'),
  }),
  /**
   * 本地推理网关（internal/本地模型扩展.md 的共享连接块）。
   *
   * **默认留空 = 全部本地能力视为未配置**：没配的人必须零感知、零延迟、零行为变更。
   * 配了 `baseUrl` 也不会自动开任何能力——各能力的 `enabled` 仍各自默认 false。
   */
  localModels: z.object({
    baseUrl: z.string().default('')
      .description('内网推理网关（OpenAI 兼容），例 http://<内网推理网关>:8080/v1；留空 = 全部能力未配置。'),
    apiKeyEnv: z.string().default('')
      .description('凭据引用名（DSH credential-ref，从 $DSH_HOME/.credentials.yaml 读，不读 OS 环境变量）；留空 = 网关不鉴权。'),
  }).default({}),
  prompt: z.object({
    citation: z.boolean().default(false)
      .description('阶段 12「命中后供给」：要求模型引用记忆时标明出处（默认关；会改变回答风格，未做生成侧 A/B 前不默认开）。')
      .volatile(),
  }),
  retrieval: z.object({
    topK: z.number().step(1).default(20)
      .description('每一路（BM25 / kNN）取的候选数。'),
    maxPerDomain: z.number().step(1).default(0)
      .description('阶段 12 结果多样化：同一 domain 最多保留几条（0 = 关闭，默认关）。')
      .volatile(),
    defaultDetail: z.string().default('full')
      .description('阶段 12 缺省详略：full（正文 500 字）或 summary（摘要 + 120 字，省 70%+ token，需要时用 memory_get 展开）。实测 30 条查询正文从 107k 降到 29k 字符。')
      .volatile(),
    rrfK: z.number().step(1).default(60)
      .description('RRF 融合常数。'),
    limit: z.number().step(1).default(8)
      .description('返回给模型的最大条数。'),
    excludeExpired: z.boolean().default(true)
      .description('阶段 39：默认不返回已失效（被 supersede / expire）的条目。'
        + '设为 false 回到「只看 status」的旧行为——字段仍然会写，只是检索不再据此过滤。'),
    queryRewrite: z.object({
      strip: z.boolean().default(false),
      whole: z.boolean().default(false),
      fuzzy: z.boolean().default(false),
    }).default({})
      .description('阶段 41 查询侧改写开关（默认全关）。2026-11-16 中文 gold-set 实测：'
        + 'strip 无收益、whole 掉 2.7 点、fuzzy 掉 1.3 点，所以默认全关；'
        + '留作以后有更大 gold-set 时的对照实验开关，不要凭「听起来合理」打开。'),
    abstainOnLowConfidence: z.boolean().default(false)
      .description('召回质量：候选区分度不足时拒答（返回空），而不是「照给几条 + 一句提示」。默认关；2026-11-02 A/B 实测开它后 43 条契约 should 失败 10 → 3，零误伤。')
      .volatile(),
    synonyms: z.dict(z.string(), z.string()).default({})
      .description('查询扩展表（口语/中文 → 书面/英文），BM25 与向量两路都用。默认空；A/B 实测单独开 should 失败 10 → 8，与拒答同开 10 → 1。'),
    /**
     * 本地网关重排（阶段 B）。**默认关**：它改变「谁排在前面」，
     * 属于改检索行为的开关，按本项目护栏默认关；要开先看 eval 的对比数字。
     *
     * 关闭时检索路径**一行不动**：候选不扩容、不发请求、不读凭据。
     */
    rerank: z.object({
      enabled: z.boolean().default(false)
        .description('本地网关重排（默认关）。开启后在跨库合并与后验乘子之间插一次重排请求。'),
      model: z.string().default('reranker')
        .description('网关上的重排模型 id 或别名（llama-swap 的 bge-reranker 别名是 reranker/rerank）。'),
      candidates: z.number().step(1).min(2).max(100).default(20)
        .description('送进重排的候选数；只在 enabled 时用于把每路候选池扩到这么大。'),
      docChars: z.number().step(1).min(50).max(2_000).default(300)
        .description('每条候选送进模型的正文上限（字符）。实测 600 字 × 20 条约 420ms，300 字约 200ms；越长越准但越慢。'),
      timeoutMs: z.number().step(1).min(50).max(3_000).default(600)
        .description('读超时（毫秒）。必须远小于 recall 的 3000ms 总预算；实测 20 条候选热态 81ms / 首次 154ms。'),
      failureThreshold: z.number().step(1).min(1).max(20).default(3)
        .description('连续失败 N 次 → 本进程内熔断，记一次 warn，之后不再发请求（直到重启）。'),
      scoreWeight: z.number().min(0).max(5).default(1)
        .description('名次并入 RRF 的权重：只用重排名次构造 weight × 1/(rrfK + rank)，不混入 logit 尺度。0 = 只记录不改变排序。'),
      logPath: z.string().default('')
        .description('JSONL 记账路径；留空 = $DSH_HOME/memory-es/local-models.jsonl。'),
    }).default({}),
  }),
  /**
   * 置信判定（阶段 0.5）：分层规则，替代原来单一的 marginFloor。
   *
   * 为什么改：单一 margin 门槛在库变大后必然失效——候选池越大，top2 越贴近 top1。
   * 实测 268 条时 margin 中位数 0.0208，而旧门槛 0.05 让 30/30 查询全部返回空。
   *
   * 而且「低置信」不再等于「不返回」：返回结果 + 标注，让模型自己判断，
   * 比直接丢信息更好（丢信息的代价是模型以为没记过、转而凭印象编）。
   */
  confidence: z.object({
    floorTop1: z.number().default(DEFAULT_CONFIDENCE.floorTop1)
      .description('kNN 第一名 cosine 低于它 → 明显无关，判低置信。'),
    midBandFloor: z.number().min(0).max(1).default(DEFAULT_CONFIDENCE.midBandFloor)
      .description('阶段 21：中间区绝对下限。top1 低于它直接判低置信，不再看 margin —— '
        + '闲聊 top1 落在 0.72~0.74，与真相关（≥0.79）只差 0.05，margin 分不开。'
        + '默认 0.76，与注入的 minScore 同源；0 = 关闭（回到旧行为）。'),
    autoPassTop1: z.number().default(DEFAULT_CONFIDENCE.autoPassTop1)
      .description('kNN 第一名 cosine 达到它 → 直接放行，不再看 margin（绝对相似度已经够高）。'),
    minMargin: z.number().default(DEFAULT_CONFIDENCE.minMargin)
      .description('中间区：top1-top2 差值达到它 → 放行。'),
    minBm25: z.number().default(DEFAULT_CONFIDENCE.minBm25)
      .description('中间区：BM25 首条分数达到它 → 放行（关键词精确命中救回向量区分度不足的情况）。注意该阈值与语料规模相关，扩库后需重标定。'),
  }),
  /**
   * 排序乘子（阶段 2）：作用在跨库合并之后，三项都可归零关闭。
   * 默认值刻意温和（±10% 量级），importance 只是微调、不主导排序。
   */
  ranking: z.object({
    importanceWeight: z.number().default(DEFAULT_RANKING.importanceWeight)
      .description('importance 强度：0=关；1 表示 critical ×1.1 / low ×0.9。'),
    hitWeight: z.number().default(DEFAULT_RANKING.hitWeight)
      .description('命中次数强度：hitWeight × log1p(hit_count)/10。'),
    recencyWeight: z.number().default(DEFAULT_RANKING.recencyWeight)
      .description('时间新鲜度强度：recencyWeight × exp(-ageDays / halfLife)。'),
    recencyHalfLifeDays: z.number().default(DEFAULT_RANKING.recencyHalfLifeDays)
      .description('时间衰减半衰期（天）：memory_type 不在内置类型表里时的兜底。'),
    reinforcementPerHit: z.number().default(DEFAULT_RANKING.reinforcementPerHit)
      .description('每命中一次延长多少寿命比例（0 = 关闭）。内置类型表的半衰期会乘 (1 + min(cap, hit_count × 本值))。'),
    reinforcementCap: z.number().default(DEFAULT_RANKING.reinforcementCap)
      .description('强化封顶比例，避免老条目越用越不朽。'),
    agreementBonus: z.number().default(DEFAULT_RANKING.agreementBonus)
      .description('两路名次一致时的乘性加成（0.1 = 最多 +10%；0 = 关闭）。KK 融合只看名次，这个 bonus 补上「两路一致」这个信号。'),
    activationAlpha: z.number().default(DEFAULT_RANKING.activationAlpha)
      .description('阶段 5.3 扩散激活强度：score += alpha × Σ(邻居分 × 边权 × 邻居强度)。0 = 关闭（默认）；邻居只算本次结果集内的，强度来自命中回写的 activation 并按 30 天半衰期衰减。'),
    moodWeight: z.number().default(DEFAULT_RANKING.moodWeight)
      .description('阶段 6.3 情绪一致召回：score × (1 + moodWeight × 相似度)。0 = 关闭；只提权不降权，未标 valence 的条目不参与。'),
    utilityWeight: z.number().default(DEFAULT_RANKING.utilityWeight)
      .description('阶段 12 效用信号：score × (1 + utilityWeight × log1p(confirmed_use − corrections))。0 = 关闭（默认）；负效用不惩罚。与 hitWeight（流行度）语义不同，替换与否由评测决定。')
      .volatile(),
  }),
  defaults: z.object({
    domain: z.string().default('general')
      .description('memory_save 未显式给 domain 时的缺省值；建议按项目填（如 lottery-cloud）。')
      .volatile(),
  }),
  /**
   * 阶段 24：治理开关包。本轮只做「写开关」——敏感硬黑名单、域外只回清单、
   * 被拒留痕三项按路线 24.2 的 2026-11-08 调整推迟（现状 ES 写入量太低，做了是空转）。
   *
   * 为什么默认 `on`：这是**刹车不是默认限速**。默认关会让「装完不能存」变成第一印象；
   * 要只读的场景（接手别人的库、改数据前观察）显式配 readonly 就行。
   */
  governance: z.object({
    write: z.union([z.const('on'), z.const('readonly'), z.const('off')]).default('on')
      .description(
        '写入开关。on=正常；readonly / off 都拒绝**插件侧的一切写入**并返回明确原因（检索与面板查看照常），'
        + 'off 是给「停机维护」的更强表态。'
        + '闸在 writer 层的 assertWriteAllowed，覆盖 memory_save（含导入）、蒸馏正文回写、清扫的状态收口、'
        + '自述/人格/日记直写、pin、promote、review 与锚点、history 回滚、mood 写回；'
        + '面板的人工管理动作（删除/恢复/反馈/归档）不走这道闸，维护期仍能清理数据。'
        + '（2026-11-10 起真拦这些链路：此前只挡 saveMemory，文案却承诺都走同一道闸。）',
      ),
    perDomain: z.dict(z.union([z.const('on'), z.const('readonly'), z.const('off')]))
      .default({})
      .description(
        '按域覆盖写开关，如 { "huoxin-data": "readonly" }；未命中的域回落到 write。'
        + '只在「通知类」domain 上试用，别整片关——那会让人以为插件坏了。',
      ),
  }),
  /**
   * 阶段 28：文档库容量与热度。
   *
   * 默认 10 MiB 是**照抄 mnemon Documents 的口径**（那边也是 10 MiB、只计 active）——
   * 同一个概念用同一个默认值，省得以后两边对不上。0 = 不限（给「先观察一阵再说」的部署）。
   * 注意：这个上限目前**只用于统计与面板提示**，超限拒写在阶段 29 随归档一起做。
   */
  doc: z.object({
    limitBytes: z.number().step(1).min(0).default(10 * 1024 * 1024)
      .description('文档库容量上限（字节），0 = 不限；只计 status=active。默认 10 MiB（与 mnemon Documents 一致）。'),
    autoArchive: z.boolean().default(false)
      .description(
        '超限时自动归档（按 last_accessed_at 最旧优先）。默认 false：自动归档会在人不知情的情况下'
        + '改变「搜得到什么」。要开就在面板上先看一轮候选再决定。',
      ),
  }),
  /**
   * 阶段 5.2：写入时给记忆建边。
   * 只写 `related` 字段、不改检索，所以默认开；`edges_failed` 只记日志，不影响保存。
   */
  edges: z.object({
    enabled: z.boolean().default(true)
      .description('写入时建边（只写 related，不改检索；失败不影响保存）。'),
    topK: z.number().default(5)
      .description('每条记忆最多保留几条边（邻接表上界）。'),
    minScore: z.number().default(0.55)
      .description('低于该相似度不建边（kNN 永远会返回 topK，低频段基本是噪声）。'),
    maxScore: z.number().default(0.85)
      .description('大于等于该相似度视为重复（判重带），不建边。'),
  }),
  distill: z.object({
    // 默认关闭：蒸馏要花 token，等用户在看板上明确打开（2026-10-26 用户定的）
    enabled: z.boolean().default(false),
    provider: z.string().default(''),
    model: z.string().default(''),
    timeoutMs: z.number().default(30_000).volatile(),
    sourceSupport: z.union([z.const('off'), z.const('loose'), z.const('strict')]).default('loose')
      .description('阶段 55：蒸馏改写结果里的硬关键值（数字/路径/长英文词）必须出现在原文；loose 默认只查硬值，strict 连短英文词也查，off 关闭。'),
    /**
     * 阶段 D：蒸馏改走本地网关。**默认关**，关时走原来的 `ctx.llm` 路由。
     * 本地返回空正文或失败 → **回落云端**（D2），不会把空串当结果写库。
     */
    local: z.object({
      enabled: z.boolean().default(false)
        .description('蒸馏优先走本地网关（复用 localModels.baseUrl）；失败/空正文自动回落 ctx.llm。'),
      model: z.string().default('qwen3-4b')
        .description('本地的蒸馏模型 id/别名；网关侧需已关思考（enable_thinking），否则会拿不到正文。'
          + '默认 4b：它是 127 的 aux 常驻模型，不参与大模型互斥（不会把用户正在用的大模型踢掉），'
          + '30 条真实记忆实测解析失败率 0%；30b 是 3.3% 且会占 big 组。'),
      timeoutMs: z.number().step(1).min(1_000).max(600_000).default(60_000)
        .description('本地蒸馏的读超时（毫秒）。后台任务，比 rerank 宽松得多。'),
    }).default({}),
  }),
  /**
   * 阶段 40：自动记忆捕获（边聊边记）。
   *
   * **默认关**——它会在后台替你写库，属于「行为变更」，按护栏得由部署方显式打开。
   * 打开后：每个回合结束、空闲 `idleMs` 之后，把这一回合抽成 0~N 条事实落库。
   * 只新增不合并（mem0 v3 的口径），去重交给 saveMemory 既有的近似去重与准入。
   */
  autoCapture: z.object({
    enabled: z.boolean().default(false)
      .description('回合结束后自动抽取事实并写入记忆。默认关：打开等于允许后台替你写库。'),
    idleMs: z.number().step(1).min(5_000).max(600_000).default(30_000)
      .description('回合结束后等多久再抽（毫秒）。用户接着聊会重置，避免抽到半截对话。'),
    minIntervalMs: z.number().step(1).min(30_000).max(86_400_000).default(300_000)
      .description('两次自动捕获之间的最小间隔（毫秒）。防止长会话每轮都烧一次模型。'),
    maxPerSession: z.number().step(1).min(0).max(200).default(20)
      .description('单会话最多自动捕获几次；0 = 不限制次数（仍受 enabled 控制）。'),
    maxContextChars: z.number().step(1).min(2_000).max(200_000).default(24_000)
      .description('喂给抽取模型的对话文本上限（字符），超出保留尾部。'),
    maxFacts: z.number().step(1).min(1).max(10).default(3)
      .description('一次最多落库几条事实。宁少勿多：自动写进来的账最难清。'),
    domain: z.string().default('')
      .description('自动捕获落库的业务域；留空用 defaults.domain。'),
    localMaxTokens: z.number().step(1).min(256).max(8_192).default(1_200)
      .description('抽取调用的 maxTokens（本地模型没有按量计费，给宽一点）。'),
    timeoutMs: z.number().step(1).min(5_000).max(600_000).default(60_000)
      .description('单次抽取的硬超时（毫秒）。到点 abort 并记日志；没有它，一次不返回的调用会把这个会话永久卡在 running。'),
    localFirst: z.boolean().default(false)
      .description('是否先试本地小模型再回落云端。默认 false：自动捕获直接走云端'
        + '（本地模型未配凭据时会先吃一次 401，白等一轮）。'),
    sourceSupport: z.union([z.const('off'), z.const('loose'), z.const('strict')]).default('loose')
      .description('阶段 55：自动捕获抽取的事实关键值必须出现在对话原文；loose 只查数字/路径/长英文词，strict 连短英文词也查，off 关闭。'),
  }).default({}),
  /**
   * 阶段 9：写入准入屏障。
   *
   * 默认开——它防的是真实发生过的事（巡检把明文口令蒸馏进了记忆库）。
   * 三条规则各自可关，便于排查「为什么这条存不进去」；
   * 关掉 `enabled` 等于退回「什么都不拦」的旧行为。
   */
  admission: z.object({
    enabled: z.boolean().default(true)
      .description('准入屏障总开关：凭据形态 + 「检索原文再摄取」命中即写 status=quarantine（不丢弃）。'),
    similarEnabled: z.boolean().default(true)
      .description('近似去重提示：库里有 cos ≥ similarScore 的条目时回 similar_to，不阻塞写入。')
      .volatile(),
    similarScore: z.number().default(0.85)
      .description('近似去重的余弦阈值；与建边的 maxScore 同源但语义不同（那边是「不连边」，这边是「提示一句」）。')
      .volatile(),
    recentMax: z.number().step(1).default(20)
      .description('召回缓存每个用户保留几条最近命中（供「原样再摄取」判定）。'),
    recentTtlMinutes: z.number().step(1).default(30)
      .description('召回缓存有效期（分钟）：只活在一轮对话的跨度里，过期不是错误。'),
  }),
  /**
   * 阶段 9.1：人格内核。
   *
   * 为什么是「配置」而不是「记忆条目」：人格是**部署者的设定**，不该由模型归纳改写；
   * 放配置里意味着它跟代码一起版本化、改完重启即生效，不存在「被学歪」的路径。
   * 可演化的表层（阶段 9.3）另走 memory_type=persona + 人工审核。
   */
  persona: z.object({
    enabled: z.boolean().default(true)
      .description('是否注入人格段。关掉等于这个插件不提供人格（行为与未安装此插件一致）。'),
    seed: z.string().default(defaultPersonaSeed())
      .description('基础人格（部署者写）：我是谁、什么口吻、守什么边界。默认取包内 persona/presets/xilian.md（完整预设，按 tier 解析）；写成空串 = 不注入。'),
    tier: z.union([z.const('lite'), z.const('full')]).default('lite')
      .description('人设档位：lite = 纯享版（上限 500 字），full = 细腻版（上限 2500 字）。两档都是**上限不是指标**，'
        + '写多写少随你；档位只决定 `<!-- lite:skip -->` 包住的那部分要不要进提示词。'),
    discipline: z.object({
      enabled: z.boolean().default(true)
        .description('是否注入工程纪律段（不编造 / 报错原样贴 / 技术内容不改写 / 一句话切普通语气）。'
          + '默认开；关掉后这些约束只能靠人设自己写，**不建议**。'),
      extra: z.string().default('')
        .description('追加到纪律段末尾的部署者补充。只能追加，不能删掉内置条目——纪律与人设的区别就在这里。'),
    }).default({}),
  }),
  // 阶段 9.6：每日自动提炼。产物是 pending 候选，仍要人工审核才生效
  traits: z.object({
    enabled: z.boolean().default(true),
    at: z.string().default('02:30')
      .description('每天几点之后跑（HH:MM）；按 timeZone 解释，不是容器的本地时区。'),
    timeZone: z.string().default('Asia/Shanghai')
      .description('解释 at 的时区。容器通常跑在 UTC，默认按北京时间算，否则 02:30 会变成 10:30。'),
    days: z.number().step(1).min(1).max(90).default(14).volatile(),
    /**
     * 每天最多写几条候选。
     *
     * 为什么要这个：定时任务每天跑一次、单次能吐 8 条，可是**手动调一次也算一轮**——
     * 2026-11-01 一天攒了 22 条待审，人工审不过来，候选堆着反而没人看。
     * 5 条是「一天认真看一遍能看完」的量。
     */
    maxPerDay: z.number().step(1).min(1).max(50).default(5)
      .description('每天最多写几条新候选（跨多次运行累计）。默认 5。')
      .volatile(),
    /**
     * 待审存量上限（用户 2026-11-03 定：待审核不能超过 20 条，超过不继续增长）。
     *
     * 与 maxPerDay 是两个方向的闸：每日闸管增量、这个管总量。
     * 只靠每日闸，「一天 5 条 × 没人审三天」照样攒 15 条；2026-11-01 实测一天就到 22 条。
     * 满了连模型调用都跳过（省 LLM），审掉几条低于上限后自动恢复。
     */
    maxPending: z.number().step(1).min(1).max(200).default(20)
      .description('待审自述候选的存量上限；pending 达到它就不再提炼。默认 20。'),
    maxOutput: z.number().step(1).min(1).max(20).default(5)
      .description('单次模型返回的候选上限，超出部分丢弃。默认 5。')
      .volatile(),
    dedupMinScore: z.number().min(0.7).max(0.99).default(0.85)
      .description('同义判定阈值（kNN 余弦），越高越严。默认 0.85（2026-11-14 由 0.88 下调：实测真同义改写落在 0.8688~0.8730，0.88 放过了全部重复）。')
      .volatile(),
    dedupMinScoreAnchored: z.number().min(0.6).max(0.99).default(0.82)
      .description('锚定条目的判重阈值（更严，锚点=已定稿）。默认 0.82。')
      .volatile(),
  }),
  // 阶段 9.5：每日回顾。默认开，但只在有足够对话时才真的调模型（少于 3 轮直接跳过）
  journal: z.object({
    enabled: z.boolean().default(true),
    at: z.string().default('23:30')
      .description('每天几点之后跑（HH:MM）；按 timeZone 解释，不是容器的本地时区。'),
    timeZone: z.string().default('Asia/Shanghai')
      .description('解释 at 的时区。容器通常跑在 UTC，默认按北京时间算，否则 23:30 会变成次日 07:30。'),
  }),
  /**
   * 阶段 9.2：表情包。
   *
   * **图片不进仓库**（11 张约 2.9 MB，会把包撑大）：只要求配置目录里有 `stickers.json`。
   * 目录不存在、文件缺失、JSON 坏了都只是「不注入」，不能影响插件启动——
   * 表情包是装饰能力，不该成为启动前置条件。
   */
  stickers: z.object({
    enabled: z.boolean().default(true)
      .description('是否注入表情包说明段。关掉后模型不会再贴图。'),
    dir: z.string().default('~/.dsh/stickers')
      .description('表情包目录：需要包含 stickers.json 与图片文件。支持 ~ 展开。'),
    maxPerTurn: z.number().step(1).min(1).max(5).default(1)
      .description('单次回复最多贴几张（默认 1，防止刷屏）。'),
  }),
  /*
   * 阶段 16 P0 影子召回。
   *
   * **默认开**：影子不注入、不碰历史、不计费，开着才有数据。真注入是另一个开关，
   * 等这批数据说话再决定（默认关的通用护栏适用于「改检索行为」的开关，不适用于旁路观测）。
   */
  recallShadow: z.object({
    enabled: z.boolean().default(true)
      .description('影子召回：每轮用户消息后跑一次「假如注入会注入什么」，只记本地 JSONL，不注入。默认开。'),
    maxItems: z.number().step(1).min(1).max(10).default(3)
      .description('「会注入」的条数上限；与真注入的预算保持一致，否则影子会高估。'),
    maxChars: z.number().step(1).min(100).default(600)
      .description('「会注入」的字符预算（按检索顺序累加）。估算 token ≈ 字符 / 2。'),
    timeoutMs: z.number().step(1).min(100).max(10_000).default(3_000)
      .description('单次影子检索超时（毫秒）。超时只记 outcome=timeout，不影响消息主流程。'
        + '默认 3000 而不是 800：实测 Ollama bge-m3 冷启动要 1.87s、热调用 0.08s，'
        + '800ms 只够热路径，进程刚重启那一次必然 timeout（2026-11-03 实测）。'),
    minIntervalMs: z.number().step(1).min(0).default(0)
      .description('两次观测的最小间隔（毫秒）；0 = 每条用户消息都观察。'),
    queryMaxChars: z.number().step(1).min(10).max(2_000).default(400)
      .description('拿消息前多少个字符当检索 query。'),
    path: z.string().default('')
      .description('JSONL 输出路径；留空 = $DSH_HOME/memory-es/recall-shadow.jsonl。'),
  }),
  /**
   * 阶段 17 P0-1：自动召回真注入。
   *
   * **默认关**：它改变每一轮的实际输入（会影响模型回答），属于「改检索行为」的开关，
   * 按护栏默认关；要开先看同一份影子数据说明「注入什么、多大、多贵」。
   */
  recallInject: z.object({
    enabled: z.boolean().default(false)
      .description('自动召回真注入：每次组装 prompt 前检索一次，把命中的记忆写进 system prompt。默认关。'),
    timeoutMs: z.number().step(1).min(50).max(5_000).default(500)
      .description('单次注入检索的硬超时（毫秒）；超时 = 这一轮不注入，静默跳过、不报错。'
        + '默认 500 而不是 1500：125 上单次热路径 44~65ms，但 11 个容器共享一个 -np 1 的 Ollama，'
        + '队列被批量补向量占住时 3 秒都不回（2026-11-05 实测 13 条观测 11 条 timeout）。'
        + '超时的正确反应是「这轮没记忆」，不是让用户白等。')
      .volatile(),
    maxItems: z.number().step(1).min(1).max(10).default(3)
      .description('注入条数上限；与影子 recallShadow.maxItems 保持一致，这样影子数据可以直接预估真实体积。')
      .volatile(),
    maxChars: z.number().step(1).min(100).default(600)
      .description('注入正文的字符预算（按检索顺序累加）。实测 3 条约 363 字符 ≈ 181 token。')
      .volatile(),
    shortCommandSkip: z.boolean().default(true)
      .description('短指令短路：`继续`/`提交`/`ok` 这类不携带信息量的消息只注入 pinned 常驻段，跳过检索。'
        + '2026-11-15 巡检实测：这类 query 的 top1 恒在 0.695~0.743（< midBandFloor 0.76）→ 必然低置信，'
        + '仍会完整跑 embed + ES 检索（实测一名成员 3 天 537/703 次）。'
        + '用白名单判定，不会误杀「北单接口」这类短但有信息量的查询。设为 false 回到旧行为。')
      .volatile(),
    sectionOrder: z.number().step(1).default(3203)
      .description('注入段落在 system prompt 里的排序值；默认排在我们的工具说明（3200）与引用约定（3202）之后。'),
    turnOnce: z.boolean().default(false)
      .description('同一轮只注入一次：`system-prompt/assemble` 每个 step 触发，而 query 是最近一条用户消息，'
        + '同一轮内不变 → 同一段文本被反复塞进 prompt（11-17~18 实测：88.7% 的注入字符是这种复用，'
        + '单 query 最多 65 次、间隔中位 3 秒）。打开后只在每轮首个 step 注入，后续 step 记 `skipped_same_turn`。'
        + '默认 false：assemble 每 step 重建 prompt，跳过等于后续 step 看不到这段记忆——'
        + '省上下文换可见性，先灰度观察再决定。')
      .volatile(),
    cacheTtlMs: z.number().step(1_000).min(0).default(600_000)
      .description('同一 query 的检索结果复用窗口（毫秒）。一个 turn 有多个 model step，'
        + '每步都重新组装 prompt；不复用会把同一个查询打 N 次，在共享 Ollama 上是浪费。'
        + '阶段 38 起默认 10 分钟（原来是 30 秒），并同时作为开关：设 0 = 关闭。'
        + 'save 成功会清空该缓存，避免「刚记住却查不到」。'),
    minScore: z.number().min(0).max(1).default(0.76)
      .description('注入的绝对分数门槛：top1 的向量相似度低于它就不注入。'
        + '默认 0.76 —— 2026-11-05 实测（团队库 326 条）：闲聊 query 的 top1_knn 在 0.7227~0.7430，'
        + '真相关在 0.7920~0.8314，而两者的 note 全是 ok（置信判定只看候选区分度，不看绝对相关）。')
      .volatile(),
    logPath: z.string().default('')
      .description('每次注入尝试的 JSONL 落盘路径；留空 = $DSH_HOME/memory-es/recall-inject.jsonl。'
        + '插件 logger 不进 docker logs，这里是唯一能在命令行验收的通道。'),
    /**
     * 阶段 20：embedding 预热。
     *
     * 用户消息在 `agent/inbox/inserted` 就到了，而注入要到 `system-prompt/assemble` 才查——
     * 中间隔着模型思考的时间，足够把 embed 先算完。**同文本同模型的向量是确定性的**，
     * 所以这一步不改变任何检索结果，只把等待提前。
     *
     * 默认开：它不改变行为（失败静默、assemble 照常实时算），关掉它没有收益只有慢。
     * 真正改变行为的是 `recallInject.enabled`，那个默认关。
     */
    prewarm: z.object({
      enabled: z.boolean().default(false)
        .description('消息到达时提前 embed 一次。不改变检索结果（同文本向量相同），失败静默；只在 recallInject.enabled 时生效。'
          + '**默认关（2026-11-06 改）**：163 次 assemble 实测命中率只有 1.8%——'
          + 'assemble 紧跟消息到达，预热没有提前量；而且共享 in-flight 时 assemble 会继承预热的 '
          + 'timeoutMs，绕过注入自己的 500ms 硬超时。等「消息到达 → assemble」有了稳定间隔再开。')
        .volatile(),
      timeoutMs: z.number().step(1).min(50).max(5_000).default(2_000)
        .description('预热的硬超时（毫秒）。超时就放弃，assemble 时照常实时算——预热绝不能占住 Ollama 队列。')
        .volatile(),
      cacheTtlMs: z.number().step(1_000).min(0).default(30_000)
        .description('预热向量的缓存窗口（毫秒）。默认 30s，与 cacheTtlMs 同量级：覆盖「一条消息 → 一次 assemble」，又不会长期持有旧模型的向量。'),
      maxEntries: z.number().step(1).min(1).max(1_024).default(64)
        .description('缓存条数上限。1024 维 float 约 4KB/条，64 条 ≈ 256KB。'),
    }).default({}),
    pinnedEnabled: z.boolean().default(true)
      .description('阶段 32：把 pinned=true 且 active 的记忆每轮注入（与当前问题无关也会出现）。'
        + '**2026-11-09 起默认开**（用户决定）：32 已在本机对照过，33 把成员规则下沉进 ES 后，'
        + '默认关等于下沉的规则一条都不会注入。要关就显式配 false。')
      .volatile(),
    pinnedMaxChars: z.number().step(1).min(0).default(800)
      .description('pinned 段的独立字符预算，**不挤占** maxChars（检索段仍用完整预算）。'
        + '默认 800 ≈ 400 token（2026-11-09 从 600 上调：成员下沉的规则条数比预估多，600 会把第 3 条挤掉）；'
        + '0 = 不注入 pinned（等价于关掉这一段，但保留开关语义）。')
      .volatile(),
    modelBudgets: z.array(z.object({
      model: z.string().min(1),
      // 0 = 该字段未覆盖（schemastery 没有 .optional()，用 0 表示缺省最省事）
      maxItems: z.number().step(1).min(0).max(20).default(0),
      maxChars: z.number().step(1).min(0).max(4_000).default(0),
    })).default([])
      .description('按 reader 模型覆盖注入预算（空表 = 全部模型用 maxItems / maxChars）。'
        + '匹配先精确相等、再按模型 id 前缀取最长命中（`deepseek` 命中 `deepseek-flash`）。'
        + '依据：注入预算是 reader 模型的函数——弱模型给多了反而更差，但哪个模型算弱必须显式配。')
      .volatile(),
  }),
  /*
   * 自更新（2026-11-11）。
   *
   * **默认开**（用户明确要求）：每天早上起来已是新版，不用人工盯着发版。
   * 代价是每天检查一次，有新版就重启一次——重启会中断当次会话约 5~10 秒，
   * 所以默认放在 06:00（低峰）。关掉后连检查也不做，不产生任何网络请求。
   *
   * `migrate` 的分工是**共享 ES** 的必然结果：11 个容器连的是同一套 ES，
   * 索引字段补一次全体受益；所以只有管理员实例开 true，成员实例只换代码。
   */
  update: z.object({
    /**
     * 2026-11-28 安全审计后**改为默认关**：包与 .sha256 同源取自 GitHub Release，
     * 哈希只能防损坏、防不了发布者，而这条通路的终点是本机执行 install.sh 并重启。
     * 要自动升级的实例请在 profile 里显式写 update.enabled: true（并确认 repo 可信）。
     */
    enabled: z.boolean().default(false)
      .description('是否自动检查并安装新版本（默认关）。关掉后连检查也不做。'),
    at: z.string().default('06:00')
      .description('每天几点检查（HH:MM，按 timeZone 解释）。成员保持 06:00；'
        + '管理员实例建议 05:30，保证「先迁移索引、再让成员升级」。'),
    timeZone: z.string().default('Asia/Shanghai')
      .description('解释 at 的时区；容器通常跑 UTC，默认按北京时间算。'),
    repo: z.string().default('xqh0405/dsh-memory-es')
      .description('Release 来源（owner/repo）。只认这个仓库的 release 附件（tar.gz + sha256）。'),
    restartDelayMs: z.number().step(1).min(1_000).default(60_000)
      .description('安装成功到退出的等待（毫秒）。退出后由 systemd / 容器 restart policy 拉起。'),
    migrate: z.boolean().default(false)
      .description('本实例是否负责索引迁移。**只有管理员实例开 true**：'
        + '成员实例只做只读体检（缺字段就等下一轮），永远不写 _mapping。'),
    dir: z.string().default('')
      .description('状态与日志目录；留空 = $DSH_HOME/memory-es/update。'),
  }),
})

/** 个人索引名的唯一派生点（一人一索引，D5） */
export function personalIndexName(config: Pick<ConfigType, 'index' | 'identity'>): string {
  return `${config.index.personalPrefix}${config.identity.userId}`
}

/** 时区名是否可被 Intl 识别（空串/拼错都算无效） */
function isValidTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value }).format(new Date())
    return true
  } catch {
    return false
  }
}

/** HH:MM 时间字符串是否合法（小时允许 1-2 位，与 minutesOfDay 口径一致） */
function isValidClock(value: string): boolean {
  return /^([01]?\d|2[0-3]):[0-5]\d$/.test(value)
}

/**
 * 配置自检。返回**问题列表**而不是抛错：调用方（apply）拼成一条消息抛出，
 * 测试可以直接断言列表内容。空数组 = 通过。
 */
export function validateConfig(config: ConfigType): string[] {
  const problems: string[] = []
  // 三个每日定时任务都按配置时区解释 at：时区/时间写错会让 Intl 在定时器回调里抛
  // RangeError，导致未捕获异常打崩整个 dsh 进程——必须在启动时拦住。
  const timeZones: Array<[string, unknown]> = [
    ['traits.timeZone', config.traits?.timeZone],
    ['journal.timeZone', config.journal?.timeZone],
    ['update.timeZone', config.update?.timeZone],
  ]
  for (const [label, value] of timeZones) {
    if (value === undefined) continue
    if (typeof value !== 'string' || !isValidTimeZone(value)) {
      const shown = typeof value === 'string' ? `「${value}」` : String(JSON.stringify(value))
      problems.push(`${label} 不是合法的 IANA 时区（当前 ${shown}）`)
    }
  }
  const clocks: Array<[string, unknown]> = [
    ['traits.at', config.traits?.at],
    ['journal.at', config.journal?.at],
    ['update.at', config.update?.at],
  ]
  for (const [label, value] of clocks) {
    if (value === undefined) continue
    if (typeof value !== 'string' || !isValidClock(value)) {
      const shown = typeof value === 'string' ? `「${value}」` : String(JSON.stringify(value))
      problems.push(`${label} 必须是 HH:MM 格式（当前 ${shown}）`)
    }
  }
  if (!config.identity.userId || config.identity.userId.trim() === '') {
    problems.push('identity.userId 是必填项（本次部署代表哪个用户）')
  }
  // 阶段 53.2：凭据引用名必须是合法的 POSIX 环境变量名（顺序同 @deepseek-ai/dsh-credentials）
  const credentialRefFields: Array<[string, string | undefined]> = [
    ['identity.usernameRef', config.identity.usernameRef],
    ['identity.passwordRef', config.identity.passwordRef],
    ['identity.readUsernameRef', config.identity.readUsernameRef],
    ['identity.readPasswordRef', config.identity.readPasswordRef],
    ['identity.writerUsernameRef', config.identity.writerUsernameRef],
    ['identity.writerPasswordRef', config.identity.writerPasswordRef],
    ['identity.consolidatorUsernameRef', config.identity.consolidatorUsernameRef],
    ['identity.consolidatorPasswordRef', config.identity.consolidatorPasswordRef],
  ]
  for (const [label, ref] of credentialRefFields) {
    if (typeof ref === 'string' && ref.trim() !== '' && !isValidCredentialRef(ref.trim())) {
      problems.push(`${label} 不是合法的凭据引用名（只允许字母、数字、下划线，且不能以数字开头）`)
    }
  }
  // 两种身份模式：单账号（推荐，一人一个 ES 账号）或旧的三账号。
  const hasIdentity = (plain: string | undefined, ref: string | undefined): boolean =>
    (plain ?? '') !== '' || (ref ?? '').trim() !== ''
  const single =
    hasIdentity(config.identity.username, config.identity.usernameRef)
    && hasIdentity(config.identity.password, config.identity.passwordRef)
  if (!single) {
    if (!hasIdentity(config.identity.readPassword, config.identity.readPasswordRef)) {
      problems.push(
        'identity.readPassword/readPasswordRef 未配置；或改用单账号模式（identity.username/password 或对应 Ref）',
      )
    }
    if (!hasIdentity(config.identity.writerPassword, config.identity.writerPasswordRef)) {
      problems.push('identity.writerPassword/writerPasswordRef 未配置（同上）')
    }
    const readName = (config.identity.readUsernameRef || config.identity.readUsername || '').trim()
    const writeName = (config.identity.writerUsernameRef || config.identity.writerUsername || '').trim()
    if (readName !== '' && readName === writeName) {
      problems.push('读/写身份不能是同一个用户（D2：读者只读、writer 唯一写入口）')
    }
  } else if (config.identity.teamWrite && config.identity.userId === '') {
    problems.push('teamWrite=true 需要 identity.userId（审计要记人）')
  }
  if (!Number.isInteger(config.embedding.dims) || config.embedding.dims < 1) {
    problems.push(`embedding.dims 必须是正整数（当前 ${String(config.embedding.dims)}）`)
  }
  // 阶段 12：非法值不静默回落——那会让「配了 summary 却一直给全文」变成看不见的问题。
  // 但「没配」（undefined）是合法的：schema 会填默认值，手写配置对象则可能没有这个键。
  const defaultDetail = configValue(config.retrieval?.defaultDetail) ?? 'full'
  if (defaultDetail !== 'full' && defaultDetail !== 'summary') {
    problems.push(`retrieval.defaultDetail 只能是 full 或 summary（当前「${String(defaultDetail)}」）`)
  }
  return problems
}

/**
 * 模型路由缺失的预警文案；`null` = 没问题。
 *
 * 为什么不并进 `validateConfig`：那会**阻止插件加载**，而缺路由只废掉 traits / journal /
 * distill 三条产出链路——检索、保存、面板照常工作，带病启动并打一行红字，比整个记忆库不装了强。
 *
 * 背景是 2026-11-09 定位的一条静默失败链（对外发布的包同样会踩）：
 * traits 与 journal **默认开启**，且共用 `distill.provider/model`（**不看 `distill.enabled`**，
 * 蒸馏关着也走这条路由）。留空时 `pickRoute` 落到 `listModels('')` → `resolveApiKey` 抛
 * `MISSING_CREDENTIAL` → 返回空数组 → `pickRoute` 为 null → `summarize` 返回
 * 「[诊断] 选不到模型路由」→ 当正文喂给 JSON 解析 → 失败 → **每次 0 条候选、日记永不写，
 * 且不抛错、不写日志**（`ctx.logger` 也不进容器 stdout），用户只会觉得"功能没生效"。
 *
 * 用 `console.error` 打出来而不是 logger：console 才进容器 stdout，`docker logs` grep 得到。
 */
export function missingRouteWarning(config: ConfigType): string | null {
  const routeMissing = config.distill.provider.trim() === '' || config.distill.model.trim() === ''
  if (!routeMissing) return null
  // 只有这几条是**完全依赖配置路由**的：留空就选不到模型。
  const affected = [
    config.traits.enabled ? '自述(traits)' : '',
    config.journal.enabled ? '日记(journal)' : '',
  ].filter(Boolean)
  // ⚠️ 蒸馏要单独说（2026-11-10 审查 #15 修误报）：它有两条链路 ——
  //  · 即时蒸馏（memory_save 之后）带**会话路由**（save.ts → runDistillJob → pickRoute 的 job.route），
  //    配置留空照样能蒸；
  //  · 15 分钟清扫只传配置路由，配置空才整轮跳过。
  // 旧版把 distill.enabled 直接列进受影响面，于是「即时蒸馏其实在正常工作」也被说成坏了。
  const sweepAffected = config.distill.enabled
  if (affected.length === 0 && !sweepAffected) return null
  const head = affected.length === 0 ? '' : `${affected.join('、')} 已启用，但 `
  const sweepNote = sweepAffected
    ? '另外后台蒸馏的 15 分钟清扫会整轮跳过（即时蒸馏仍走会话路由，通常可用）；'
    : ''
  return (
    `[dsh-memory-es] 配置缺失：${head}distill.provider / distill.model 没填 —— ` +
    '模型路由会选不到，提炼每次静默返回 0 条、日记永不写（不报错、不写日志）。'
    + sweepNote
    + '请在 cordis.patch.yml 的 dsh-memory-es.config.distill 下补 provider/model 后重启 dsh web。'
  )
}
