/**
 * `memory_save` —— 记忆写入的唯一入口。
 *
 * 三层分离，方便测：
 *  1. `buildMemoryDoc()`  纯函数：输入 → 完整文档（含注入、时间、sha）
 *  2. `saveMemory()`      编排：去重 → embedding（可降级）→ F3 断言 → 写 ES
 *  3. `defineSaveTool()`  只做 defineTool 包装与文案
 *
 * 三道防线（文档 §4.4，别当它们是安全边界宣传）：
 *  · F1 工具参数里**没有 user_id**，模型无从指定；
 *  · F2 `user_id` 与索引名都从配置派生（`personalPrefix + userId`），调用点拼不出别的；
 *  · F3 写前断言 `doc.user_id === userId`，抓的是「重构时把注入点改错」。
 *
 * 阶段 9 加了第四道**准入**（不是安全边界，是内容闸）：
 * 凭据形态、以及「刚检索到的原文又被写回来」的候选不丢弃，而是写 `status=quarantine`
 * 隔离待审——不进检索、不建边、不蒸馏，但能在面板上审、能恢复。
 * 判定规则在 `admission.ts`（纯函数），这里只负责编排与落库。
 *
 * @module dsh-memory-es/memory/save
 */

import { randomUUID } from 'node:crypto'

import { defineTool } from '@deepseek-ai/dsh-tools'

import type { Embedder } from '../embedding.ts'
import { EmbeddingError } from '../embedding.ts'
import { dedupeBody, knnBody } from '../es/dsl.ts'
import type { EsClient } from '../es/http.ts'
import { EsError, formatEsError } from '../es/http.ts'
import { normalizeContent, sha256Hex } from '../fragment.ts'
import { assertDocOwner, NON_FACT_MEMORY_TYPES, nowIso, personalIndexFor, type WriteMode } from './common.ts'
import { mergeEdges, mergeEdgesSegmented, pickNeighbors, readEdges, type Edge } from '../edges.ts'
// 阶段 37：常驻段硬预算必须与注入侧同一口径（每条截断到 PINNED_ITEM_MAX_CHARS 再累加），
// 否则写入侧放行的条数到注入侧仍会被裁掉，模型以为置顶成功、实际每轮少一条。
import { normalizePinnedHits, PINNED_FETCH_SIZE, PINNED_ITEM_MAX_CHARS, pinnedSearchBody } from '../recall-inject.ts'
import {
  checkAdmission,
  DEFAULT_ORIGIN,
  ORIGIN_VALUES,
  type AdmissionVerdict,
  type Origin,
  type RecallRecord,
} from './admission.ts'

// F3 的断言搬到 common.ts（三个写侧工具共用），这里转出保持老调用点与测试不受影响
export { assertDocOwner } from './common.ts'

/** §3.3 的枚举，顺序即给模型看的顺序 */
export const MEMORY_TYPES = ['preference', 'fact', 'task_progress', 'decision', 'context', 'identity'] as const

/**
 * 阶段 7.1：`identity` 承载「稳定的自述」——关于"我是谁/我怎么做事"的长期断言，
 * 由夜间提炼任务从大量日常记忆里归纳出来，经审核台采纳后才写入。
 *
 * 它与普通事实的区别不是内容，而是**来源与寿命**：普通记忆是"发生过什么"，
 * identity 是"从发生过的事里看出的自己"。所以：
 *  · 半衰期极长（它本该比事实更稳定）；
 *  · 默认**不进**普通检索结果（否则自述会挤占事实召回，见 search.ts 的排除逻辑）。
 */
export const IDENTITY_MEMORY_TYPE = 'identity'
export type MemoryType = (typeof MEMORY_TYPES)[number]

export const PRIVACY_VALUES = ['normal', 'private'] as const
export type Privacy = (typeof PRIVACY_VALUES)[number]

/** 一条记忆的正文上限：记忆是「一句可独立成立的事实」，不是文档搬运 */
export const MAX_CONTENT_CHARS = 4_000

/** 重要度：只做 ±10% 的排序微调（见 fragment.ts 的 IMPORTANCE_FACTORS），不主导检索 */
export const IMPORTANCE_VALUES = ['critical', 'normal', 'low'] as const
export type Importance = (typeof IMPORTANCE_VALUES)[number]
/** ttl_days 上限（10 年）；再长就不该用过期的语义 */
export const MAX_TTL_DAYS = 3_650

export interface SaveInput {
  content: string
  memory_type?: MemoryType
  importance?: Importance
  domain?: string
  privacy?: Privacy
  ttl_days?: number
  /** 这条记忆自带的情感色彩（-1..1）；不给就不写字段 */
  valence?: number
  /** 情绪强度（0..1）；不给就不写字段 */
  arousal?: number
  /**
   * 阶段 9：写入来源戳（user / agent / tool / import / ingest）。
   * 缺省 `agent`——模型调这个工具是替代理记账；只有本机直接落库才算 `user`。
   */
  origin?: Origin
  /**
   * 阶段 33：写进来就置顶（每轮注入）。
   *
   * 缺省 false。只有 `memory_update_status` 的 pin 动作与工具参数能改它——
   * 真正的「每轮都在」由注入侧读 `pinned=true AND status=active` 决定。
   */
  pinned?: boolean
  /**
   * 阶段 49：这条事实**从什么时候开始成立**（ISO 8601）。
   *
   * 与 `recorded_at`（写进库的时刻，系统写、不可变）是两条轴：
   *  · 缺省等于 `recorded_at`——事实从记录时刻开始成立，这也是旧行为的等价表达；
   *  · 显式给值时用来回答「那时这条是不是已经成立」，`memory_search(as_of=…)` 会用它。
   */
  valid_from?: string
}

/**
 * 写回执的稳定原因码。
 *
 *  · duplicate     —— 归一化正文哈希相同（或并发写入被合并），没有重复写入
 *  · quarantine    —— 命中准入屏障（凭据 / 原样回灌），已写隔离态，不进检索
 *  · pinned_budget —— 常驻段放不下，本条没有写入
 */
export type SaveReasonCode = 'duplicate' | 'quarantine' | 'pinned_budget'

export interface SaveResult {
  /**
   * 阶段 23：三态回执。给模型一个不用自己拼的结论——
   * 之前要同时看 deduped / quarantined 才能猜出「到底写没写进去」。
   */
  status: 'created' | 'merged' | 'rejected'
  /** 新写入或命中去重时已有的文档 id */
  memory_id: string
  /** true = 已有同内容（归一化后哈希相同），本次没有写入 */
  deduped: boolean
  /** true = embedding 不可用，只写关键词可检索的那部分 */
  degraded: boolean
  /** true = 命中准入屏障，已写 `status=quarantine` 隔离待审（**没有进入检索**） */
  quarantined: boolean
  /** 隔离原因（给人看）；未隔离时缺省 */
  reason?: string
  /**
   * 稳定原因码（机读）：面板与评测按它统计「哪种拒绝最多」，不要解析 `reason` 的自由文本。
   *
   * 为什么单独给：`status` 只有三态，「哈希去重」与「常驻预算拒绝」都是 merged / rejected
   * 之一，光看状态分不出原因；`reason` 的文案会随说明变，拿它做统计一改文案就失效。
   */
  reason_code?: SaveReasonCode
  /**
   * 阶段 45：写后回读的结果。
   *
   *  · `retried` —— 第一次回读内容对不上，重写一次后一致（并发写坏或刷新边界）
   *  · `failed`  —— 重写后仍对不上：写入已生效，但库里不是这一版，需要人工复查
   *
   * 缺省（不出现）= 回读一致，或读端点不可用（不可用不算写入失败）。
   */
  read_back?: 'retried' | 'failed'
  /** 近似去重提示：库里已有内容相近的条目（cos ≥ 阈值），**没有阻塞写入** */
  similar_to?: string[]
  /**
   * 阶段 37：下一步该调什么工具（可执行建议，不是解释）。
   *
   * 为什么单独一个字段：模型只看 `text` 时容易「再存一遍试试」或直接放弃；
   * 把建议做成机读字段，既能在文本里带出来，也能被测试断言。
   */
  try_instead?: string
  /** 给模型看的一句话 */
  text: string
}

/**
 * 阶段 24：写入模式。`on` 正常；`readonly` / `off` 拒绝一切写入。
 *
 * 类型本体已搬到 `common.ts`（写闸下沉后所有写入模块都要用），这里 re-export
 * 保住老 import 路径（`config.ts` 与历史代码仍从 save.ts 取）。
 */
export type { WriteMode } from './common.ts'

/** 建边配置（阶段 5.2）。缺省 = 不建边。 */
export interface EdgeWriteConfig {
  enabled: boolean
  /** 每条记忆最多保留几条边（邻接表上界，防止 O(n²) 膨胀） */
  topK: number
  /** 低于该相似度不建边（噪声） */
  minScore: number
  /** 大于等于该相似度视为重复（判重带），不建边 */
  maxScore: number
  /** 索引的向量维度，与 `knnBody` 一致 */
  dims: number
}

/**
 * 近似去重 advisory 配置（阶段 9）。
 *
 * 与建边的 `maxScore` 同源（默认都是 0.85），但**语义不同**：建边时它意味着
 * 「重复，不要连这条边」；这里它意味着「库里有条很像的，提示一句」。
 */
export interface SimilarConfig {
  enabled: boolean
  /** cos ≥ 该值就回 `similar_to`（默认 0.85，与 expectedDuplicateScore 对齐） */
  score: number
  /** 索引的向量维度（edges 缺席时也要能查，所以这里自带一份） */
  dims: number
}

export interface SaveDeps {
  /**
   * 阶段 24：写开关。`on`（缺省）正常写；`readonly` / `off` 一律拒绝。
   *
   * 闸放在 `saveMemory` 而不是工具层，是因为走这个函数的入口不止 `memory_save`：
   * 导入脚本、蒸馏回写、将来的 pinned 写入都要过同一道闸。只在工具描述层拦，
   * 等于给内部调用留后门。
   */
  writeMode?: WriteMode
  /** 阶段 24：按域覆盖写开关；`saveMemory` 用 `input.domain ?? defaultDomain` 查表 */
  writeModeByDomain?: Record<string, WriteMode>
  /**
   * 写入成功后触发（**不要 await**）：插件层用它排队后台蒸馏。
   * save 必须立刻返回——蒸馏是"事后整理"，不能把入库卡在模型上。
   */
  onSaved?: (info: {
    memoryId: string
    content: string
    domain: string
    /** 调用方（当前会话）的模型路由；蒸馏留空时用它，做到"用你正在用的模型" */
    route?: { provider: string; model: string }
  }) => void
  /**
   * 阶段 51：去重分支的补写（升级 pinned）或并发去重删除让读路径结果变化时，
   * 通知注入缓存失效。主保存路径仍由 onSaved 触发（那里还负责排队蒸馏）。
   */
  onInvalidated?: (reason: string) => void
  /** 取消信号（来自 exec.signal） */
  signal?: AbortSignal
  /** F2 注入源（来自 identity.userId） */
  userId: string
  /** 个人索引前缀；索引名在这里拼（`personalIndex` 由前缀 + userId 派生，不给调用点拼错的机会） */
  personalPrefix: string
  /**
   * 文档索引前缀（`personal_doc_`），只用于**建边时区分文档边**（2026-11-10 审查 P5/#20）。
   *
   * `related` 里可能已有 `scripts/link-docs.ts` 写的**文档边**（权重 0.83~0.86，
   * 比记忆边 0.55~0.85 更重），直接 `mergeEdges` 按权重截断 topK 会把记忆边
   * **整组挤掉**（2026-11-09 实测 8 条归零，`git show 3209607`）。
   * 缺省 undefined = 判不出文档边 → 此时**本轮不动 related**（宁可不建边也不破坏），
   * 老调用点与测试不受影响。
   */
  docPrefix?: string
  defaultDomain: string
  /** 去重检索用只读身份；`get` 缺失时不建边（老调用点与测试不受影响） */
  reader: Pick<EsClient, 'search'> & Partial<Pick<EsClient, 'get'>>
  /**
   * 写入用 writer 身份；`update` 缺失时不建边、`delete` 缺失时不做并发去重补偿
   * （老调用点与测试不受影响）。
   */
  writer: Pick<EsClient, 'index'> & Partial<Pick<EsClient, 'update' | 'delete'>>
  /**
   * 阶段 5.2 建边配置。缺省 = 不建边。
   * 建边是 best-effort：失败只记日志，绝不影响「已保存」的结论。
   */
  edges?: EdgeWriteConfig
  /**
   * 阶段 9：近似去重 advisory。与建边**共用同一次 kNN 查询**，不额外加 RTT。
   * 命中只回 `similar_to` 提示（不阻塞写入）——同义改写是值钱的，不能一刀切判重。
   */
  similar?: SimilarConfig
  /**
   * 阶段 37：常驻段的**写入侧**硬预算（字符）。
   *
   * 缺省或 `maxChars <= 0` = 不校验（回滚开关）。
   * 口径与注入侧一致：每条按 `PINNED_ITEM_MAX_CHARS` 截断后累加。
   * 为什么要在写入侧拦：注入侧超预算只能少放几条，模型与用户都不知道
   * 有一条规则被静默丢掉；写入侧返回可执行错误，才能先腾空间再置顶。
   */
  pinnedBudget?: { maxChars: number }
  /**
   * 阶段 9：本会话最近的检索命中（用于识别「把刚搜到的原文又写回来」）。
   * 传函数而不是数组：每次保存都取最新的；缺省 = 不做该判据。
   */
  recentRecalls?: () => readonly RecallRecord[]
  /** 阶段 9：准入屏障开关；缺省 = 开。关掉只影响 write 侧判定，不影响已有数据 */
  admission?: { enabled: boolean }
  /** 可缺省：不给就一律 degraded（测试与「故意关掉向量」的场景） */
  embed?: Pick<Embedder, 'embed'> | null
  /** 注入时钟，便于测试 */
  now?: () => Date
  /** 注入 id 生成器，便于测试 */
  newId?: () => string
  /** 结构化日志：不记录 content / embedding / 凭证 */
  log?: (event: Record<string, unknown>) => void
}

/** 归一化 + 校验后的写入素材 */
export interface BuiltDoc {
  doc: Record<string, unknown>
  /** 实际写入的索引名 */
  index: string
  /** 归一化正文的 sha256（去重键） */
  contentSha256: string
}

function isIsoDate(value: Date): string {
  return value.toISOString()
}

/**
 * 纯函数：输入 → 待写文档。所有字段都显式给，**不读外部状态**（时钟/随机数/配置由参数进）。
 * 返回 index 而不是让调用方再拼一次，是为了让「文档里的 user_id」与「写进哪个索引」同源。
 */
export function buildMemoryDoc(
  input: SaveInput,
  deps: Pick<SaveDeps, 'userId' | 'personalPrefix' | 'defaultDomain'>,
  options: { now: Date; memoryId: string; embedding: number[] | null },
): BuiltDoc {
  const userId = deps.userId
  if (!userId || userId.trim() === '') {
    throw new Error('memory_save: 缺少 identity.userId，拒绝写入（不写匿名）')
  }

  const raw = input.content ?? ''
  if (typeof raw !== 'string') throw new Error('memory_save: content 必须是字符串')
  const normalized = normalizeContent(raw)
  if (normalized === '') throw new Error('memory_save: content 不能为空')
  if (raw.length > MAX_CONTENT_CHARS) {
    throw new Error(`memory_save: content 过长（${raw.length} 字符 > 上限 ${MAX_CONTENT_CHARS}）`)
  }

  const memoryType = input.memory_type ?? 'fact'
  if (!MEMORY_TYPES.includes(memoryType)) {
    throw new Error(`memory_save: 未知 memory_type「${String(memoryType)}」`)
  }
  const privacy = input.privacy ?? 'normal'
  if (!PRIVACY_VALUES.includes(privacy)) {
    throw new Error(`memory_save: 未知 privacy「${String(privacy)}」`)
  }
  const importance = input.importance ?? 'normal'
  if (!IMPORTANCE_VALUES.includes(importance)) {
    throw new Error(`memory_save: 未知 importance「${String(importance)}」`)
  }

  // 阶段 9：来源戳。脏值一律拒绝，而不是静默写成缺省——
  // 静默回退会让「巡检入库没标 ingest」这种问题在审计时无从发现。
  const origin = input.origin ?? DEFAULT_ORIGIN
  if (!ORIGIN_VALUES.includes(origin)) {
    throw new Error(`memory_save: 未知 origin「${String(origin)}」（只支持 ${ORIGIN_VALUES.join(' / ')}）`)
  }

  let expiresAt: string | undefined
  if (input.ttl_days !== undefined) {
    const days = input.ttl_days
    if (!Number.isInteger(days) || days < 1 || days > MAX_TTL_DAYS) {
      throw new Error(`memory_save: ttl_days 必须是 1~${MAX_TTL_DAYS} 的整数（收到 ${String(days)}）`)
    }
    expiresAt = isIsoDate(new Date(options.now.getTime() + days * 86_400_000))
  }

  let valence: number | undefined
  if (input.valence !== undefined) {
    if (typeof input.valence !== 'number' || !Number.isFinite(input.valence) || input.valence < -1 || input.valence > 1) {
      throw new Error(`memory_save: valence 必须是 -1~1 的数字（收到 ${String(input.valence)}）`)
    }
    valence = Math.round(input.valence * 10_000) / 10_000
  }
  let arousal: number | undefined
  if (input.arousal !== undefined) {
    if (typeof input.arousal !== 'number' || !Number.isFinite(input.arousal) || input.arousal < 0 || input.arousal > 1) {
      throw new Error(`memory_save: arousal 必须是 0~1 的数字（收到 ${String(input.arousal)}）`)
    }
    arousal = Math.round(input.arousal * 10_000) / 10_000
  }

  // 阶段 49：事实成立时间。脏值直接拒绝，不静默回落到记录时刻——
  // 否则「模型传了个 2024-13-01」会被悄悄当成今天，as_of 回看就会答错。
  let validFrom: string | undefined
  if (input.valid_from !== undefined) {
    const parsed = new Date(String(input.valid_from))
    if (Number.isNaN(parsed.getTime())) {
      throw new Error(`memory_save: valid_from 不是合法日期（收到「${String(input.valid_from)}」），用 ISO 8601，如 2026-10-01`)
    }
    validFrom = parsed.toISOString()
  }

  const timestamp = isIsoDate(options.now)
  const doc: Record<string, unknown> = {
    memory_id: options.memoryId,
    user_id: userId,
    // 存原文（返回给模型看的是原文），哈希用归一化后的正文
    content: raw,
    // 同一份正文的 standard 分词副本：只用于标识符精确匹配（见 es/dsl.ts 的 IDENTIFIER_FIELD）
    content_exact: raw,
    memory_type: memoryType,
    importance,
    domain: input.domain?.trim() || deps.defaultDomain,
    privacy,
    // 阶段 9：谁把这条写进来的。审计与「巡检入库」追溯都靠它。
    origin,
    promote_state: 'none',
    // 阶段 33：常驻标记。显式写 false 而不是省略——省略会让「没置顶」和「老文档没这字段」混淆，
    // 而注入侧按 `pinned=true` 精确匹配，两种缺失在语义上等价，但在统计口径上不等价。
    pinned: input.pinned === true,
    // 蒸馏状态：入库立刻可见（pending），后台子代理处理后改成 done。
    // 由插件自己写，不依赖 LLM —— 入库不能被模型可用性卡住。
    distill_state: 'pending',
    // 非事实类（identity / persona / journal）**只能落 pending**，由 memory_review 采纳后才生效。
    // 旧版这里固定 'active' —— 模型一句 `memory_save(memory_type='identity')` 就能拿到
    // 生效自述，直接绕过采纳闸与锚点（2026-11-10 审查 G5）；而提炼侧 traits.ts:8 的纪律
    // 明写「只写候选 pending、不写生效条目」，review.ts:9 也只动 pending —— 两条路必须一致。
    // 与 search.ts:348 的排除口径同源（都用 NON_FACT_MEMORY_TYPES），加类型只改一处。
    status: (NON_FACT_MEMORY_TYPES as readonly string[]).includes(memoryType) ? 'pending' : 'active',
    // 阶段 5：联结与激活。写入时给初值，让字段语义明确（老文档缺失按同值处理）：
    // related 由建边步骤补；activation 由检索命中回写累加（search.ts 的 HIT_UPDATE_SCRIPT），
    // 扩散激活消费时按 last_hit_at 做时间衰减（fragment.ts 的 spreadActivation，默认 alpha=0 关着）。
    related: [],
    activation: 0,
    content_sha256: sha256Hex(normalized),
    created_at: timestamp,
    /**
     * 阶段 49：事务时间（这条被写进库的时刻）。
     *
     * 与 `created_at` 同值、但语义不同：`created_at` 是历史字段，被当成了「这条什么时候存在」；
     * `recorded_at` 明确说「我们什么时候知道这件事」。分开写是为了将来 `created_at` 可以承载
     * 别的时间（例如导入的历史数据），而 `recorded_at` 永远只由系统写。
     */
    recorded_at: timestamp,
    /**
     * 阶段 49：有效时间（事实从何时成立）。缺省 = 记录时刻（等价于旧行为）。
     * `memory_search(as_of=…)` 用它回答「那时这条是否已成立」。
     */
    valid_from: validFrom ?? timestamp,
    updated_at: timestamp,
  }
  if (expiresAt !== undefined) doc.expires_at = expiresAt
  // 阶段 6.1：只给不给就缺省——缺失表示「这条没标情绪」，不是中性
  if (valence !== undefined) doc.valence = valence
  if (arousal !== undefined) doc.arousal = arousal
  // semantic_keywords 是 §7.2 的 LLM 增强字段，S3 还没接（不写空串，省一次 mapping 校验）；
  // 只给字段等于让检索以为“有值但为空”，不如缺失。
  if (options.embedding !== null && options.embedding.length > 0) {
    doc.embedding = options.embedding
  }

  // F2 的同一性：索引名与 user_id 必须同源（前缀 + 同一 userId）
  const index = personalIndexFor(deps.personalPrefix, userId)
  return { doc, index, contentSha256: doc.content_sha256 as string }
}

/**
 * 写入后的邻域探测：一次 kNN 同时服务两件事（阶段 9 起）。
 *
 *  · `similar`：近似去重 advisory——库里有内容相近的条目时回 `similar_to`，**只提示不阻塞**；
 *  · `linked` ：阶段 5.2 的建边（区间过滤去噪声、避开判重带），写回 `related`。
 *
 * 合并成一次查询的理由：两者要的候选是同一批（新条目的最近邻），
 * 分开查会白多一次 ES RTT，而 save 处在最热的路径上。
 * 任何一步失败都只记日志：邻域是检索的增强，**不能把「已保存」变成失败**。
 */
interface NeighborProbe {
  similar: string[]
  linked: number
}

/**
 * 判定 `related` 里哪些 id 是**文档边**（2026-11-10 审查 P5/#20）。
 *
 * 文档边是 `scripts/link-docs.ts` 写进记忆侧的 `{id, weight}`，id 指向
 * `personal_doc_<uid>` 里的切片；判定只能靠查那个索引 —— id 形态上
 * 「`{doc_id}-{chunk}`」与 UUID 记忆 id 分不开（UUID 也以数字结尾）。
 *
 * 返回 `null` = **判不出**（没给 docPrefix / 文档索引不存在 / 查询失败），
 * 调用方应当跳过本轮写入而不是猜：判错的代价是**丢掉已有文档边**，
 * 不写的代价只是晚一轮建边。
 *
 * 与 `scripts/backfill-edges.ts` 的处理不同：那边判不出时按「没有文档边」继续，
 * 因为它是**主动回填**、覆盖面就是全部条目；save 是热路径且**当前 existing 恒为空**
 * （只对刚创建的文档跑），判不出属于异常形态，保守跳过更合适。
 */
async function probeDocEdgeIds(deps: SaveDeps, existing: readonly Edge[]): Promise<Set<string> | null> {
  const prefix = deps.docPrefix
  if (prefix === undefined || existing.length === 0) return null
  if (typeof deps.reader.search !== 'function') return null
  try {
    const res = await deps.reader.search(
      `${prefix}${deps.userId}`,
      {
        size: existing.length,
        query: { ids: { values: existing.map((edge) => edge.id) } },
        _source: false,
      },
      { signal: deps.signal },
    )
    return new Set(res.hits.map((hit) => hit.id))
  } catch {
    return null
  }
}

async function probeNeighbors(
  deps: SaveDeps,
  index: string,
  memoryId: string,
  embedding: readonly number[],
  log: (event: Record<string, unknown>) => void,
): Promise<NeighborProbe> {
  const edgeCfg = deps.edges
  const similarCfg = deps.similar
  const wantEdges = edgeCfg !== undefined && edgeCfg.enabled
  const wantSimilar = similarCfg !== undefined && similarCfg.enabled
  if (!wantEdges && !wantSimilar) return { similar: [], linked: 0 }

  const dims = similarCfg?.dims ?? edgeCfg?.dims
  if (dims === undefined) return { similar: [], linked: 0 }

  const update = deps.writer.update
  const get = deps.reader.get
  // 建边需要读回再合并；两个能力缺一个就只做 advisory
  const canLink = wantEdges && update !== undefined && get !== undefined

  try {
    // 多取 3 倍候选：topK 条边要过区间过滤，噪声占比高时名额会被吃掉
    const topK = edgeCfg?.enabled === true ? Math.max(edgeCfg.topK * 3, edgeCfg.topK) : 10
    const found = await deps.reader.search(
      index,
      knnBody(embedding, dims, { status: 'active' }, topK),
      { signal: deps.signal },
    )
    const scored = found.hits.map((hit) => ({
      id: typeof hit.source.memory_id === 'string' ? hit.source.memory_id : hit.id,
      score: hit.score,
    }))

    const similar =
      wantSimilar && similarCfg !== undefined
        ? scored.filter((item) => item.id !== memoryId && item.score >= similarCfg.score).map((item) => item.id)
        : []

    let linked = 0
    if (canLink && edgeCfg !== undefined && update !== undefined && get !== undefined) {
      const picked = pickNeighbors(scored, {
        excludeId: memoryId,
        minScore: edgeCfg.minScore,
        maxScore: edgeCfg.maxScore,
        topK: edgeCfg.topK,
      })
      if (picked.length > 0) {
        // 读回再合并：幂等，将来重跑建边不会把已有边冲掉
        const current = await get(index, memoryId, { signal: deps.signal })
        const existing = readEdges(current.source.related)

        let next: Edge[] | null = null
        if (existing.length === 0) {
          // 常态：本路径只对**刚创建**的文档跑（saveMemory 用新 id 建，去重命中会提前 return），
          // 所以 related 恒为 [] —— 一次文档边判定查询都不会发，行为与旧版完全一致。
          next = mergeEdges(existing, picked, edgeCfg.topK)
        } else {
          // 只有 existing 非空才需要判定（2026-11-10 审查 P5/#20）。
          // 旧写法直接 mergeEdges：文档边（0.83~0.86）比记忆边重，按权重截断 topK
          // 会把记忆边整组挤掉 —— 2026-11-09 实测 8 条记忆的记忆边被清空。
          const docIds = await probeDocEdgeIds(deps, existing)
          if (docIds === null) {
            // 判不出（没给 docPrefix / 文档索引不存在 / 查询失败）→ 本轮不写 related。
            // 宁可不建边也不许破坏已有边：判错的代价是**丢数据**，不写的代价是晚一轮建边。
            log({
              tool: 'save',
              user: deps.userId,
              memory_id: memoryId,
              event: 'edges_skipped_unclassifiable',
              existing: existing.length,
            })
          } else {
            next = mergeEdgesSegmented(existing, picked, edgeCfg.topK, docIds)
          }
        }

        if (next !== null) {
          await update(index, memoryId, { related: next }, { refresh: 'wait_for', signal: deps.signal })
          linked = next.length
          log({ tool: 'save', user: deps.userId, event: 'edges_linked', count: next.length, added: picked.length })
        }
      }
    }

    if (similar.length > 0) {
      log({ tool: 'save', user: deps.userId, event: 'similar_found', count: similar.length })
    }
    return { similar, linked }
  } catch (err) {
    log({ tool: 'save', user: deps.userId, event: 'edges_failed', error: String(err).slice(0, 200) })
    return { similar: [], linked: 0 }
  }
}

/**
 * 阶段 37：常驻段占用（字符）与本次置顶是否放得下。
 *
 * 口径必须与注入侧逐字一致：注入用 `normalizePinnedHits` 把每条截到
 * `PINNED_ITEM_MAX_CHARS` 再按 `pinnedMaxChars` 计数，这里照抄同一套，
 * 否则会出现「写入侧放行、注入侧裁掉」的静默丢失。
 *
 * 只在 `pinned=true` 时被调用：普通写入不该多付一次 ES 往返。
 */
async function pinnedBudgetUsed(
  deps: SaveDeps,
  index: string,
  incoming: string,
): Promise<{ ok: boolean; used: number; max: number; incomingChars: number }> {
  const max = deps.pinnedBudget?.maxChars ?? 0
  const incomingChars = Math.min(normalizeContent(incoming).length, PINNED_ITEM_MAX_CHARS)
  // 0 = 不校验（回滚开关；配置里把 pinnedMaxChars 设 0 即恢复旧行为）
  if (max <= 0) return { ok: true, used: 0, max, incomingChars }

  const res = await deps.reader.search(index, pinnedSearchBody(PINNED_FETCH_SIZE), { signal: deps.signal })
  const rows = normalizePinnedHits(res.hits)
  const used = rows.reduce((sum, row) => sum + String(row.summary ?? '').length, 0)
  return { ok: used + incomingChars <= max, used, max, incomingChars }
}

function pinnedFullText(verdict: { used: number; max: number; incomingChars: number }): string {
  return `常驻段已占 ${verdict.used}/${verdict.max} 字符，这条还要 ${verdict.incomingChars}，放不下；没有写入。`
    + '先腾空间：memory_update_status(action=unpin, memory_id=…) 取消某条置顶，'
    + '或 action=expire 作废一条旧规则，再重试。'
}

/**
 * 阶段 38：并发写入的幂等补偿。
 *
 * 为什么不能只靠「写入前查一次」：`check-then-act` 的窗口关不掉——两个实例同时查，
 * 都查不到，然后各写一条。ES 没有「content_sha256 唯一」约束（唯一的只有 `_id`），
 * 而把 `_id` 改成 sha 会推翻现有 id 语义（`memory_id` 与 `_id` 必须相等，get/update/history
 * 全按它走）。所以这里用**写入后复核**：同 sha 的 active 文档里若有 id 更小的，说明别处
 * 先写了，删掉自己并把 id 让给它。规则是确定性的（按 id 升序），并发双方会得到同一个结论，
 * 只有 id 较大的那一条会删自己。
 *
 * 返回 `undefined` = 自己就是最早那条（或没有并发重复）。
 */
async function dedupeAfterWrite(
  deps: SaveDeps,
  index: string,
  doc: Record<string, unknown>,
): Promise<string | undefined> {
  if (deps.writer.delete === undefined) return undefined
  const sha = doc.content_sha256
  if (typeof sha !== 'string' || sha === '') return undefined
  const selfId = String(doc.memory_id)
  const dup = await deps.reader.search(
    index,
    // size 必须 >1：dedupeBody 默认只取一条，看不出「有第二条」
    { ...dedupeBody(sha), size: 10, _source: ['memory_id'] },
    { signal: deps.signal },
  )
  const ids = dup.hits.map((hit) => String(hit.source.memory_id ?? hit.id)).filter((id) => id !== '')
  if (ids.length <= 1) return undefined
  const earliest = [...ids].sort()[0]
  if (earliest === undefined || earliest === selfId) return undefined
  try {
    await deps.writer.delete(index, selfId, { refresh: 'wait_for', signal: deps.signal })
  } catch (err) {
    // 并发双方可能都判断自己该删；已经不存在就是已经合并过了
    if (!(err instanceof EsError && err.kind === 'not_found')) throw err
  }
  deps.onInvalidated?.('save-dedupe-delete')
  return earliest
}

/**
 * 阶段 45：写后回读一次，确认「库里这一版」就是「回执说写进去的那一版」。
 *
 * `refresh: 'wait_for'` 只保证**写完立刻可搜**，不保证搜到的是我这份：
 * 同 id 并发覆盖、写入被路由到别的集群、mapping 吞字段，都会让回执说成功而库是别人那版。
 *
 * 读端点不可用（没有 get / 401 / 网络）时返回 `unavailable`——**不能当成写入失败**：
 * 写已经生效，误报失败会让调用方重试、产生重复。
 */
async function readBackSha(
  deps: SaveDeps,
  index: string,
  memoryId: string,
  expectedSha: string,
): Promise<'ok' | 'mismatch' | 'unavailable'> {
  if (typeof deps.reader?.get !== 'function') return 'unavailable'
  try {
    const got = await deps.reader.get(index, memoryId, { signal: deps.signal })
    const actual = typeof got.source.content_sha256 === 'string' ? got.source.content_sha256 : ''
    return actual === expectedSha ? 'ok' : 'mismatch'
  } catch (err) {
    // 404 说明这份根本没写进去 → 属于 mismatch（值得重写一次）
    if (err instanceof EsError && err.kind === 'not_found') return 'mismatch'
    return 'unavailable'
  }
}

/**
 * 编排：去重 → embedding（可降级）→ F3 → 写（refresh=wait_for，写完立刻可搜）。
 * 失败一律抛（不吞）：ES 不可用时记忆操作必须**明确失败**，不能装作已保存（§6.5）。
 */
export async function saveMemory(deps: SaveDeps, input: SaveInput): Promise<SaveResult> {
  const startedAt = Date.now()
  const now = deps.now?.() ?? new Date()
  const newId = deps.newId ?? randomUUID
  const log = deps.log ?? (() => {})
  const index = personalIndexFor(deps.personalPrefix, deps.userId)

  // 阶段 24：写开关在最前面挡——放在 buildMemoryDoc 之前，避免白算 sha 与校验，
  // 更避免「拒绝了但还是打了一次 ES 去重查询」。
  // 返回 rejected 而不是抛错：模型能看到一句明确的话（与「静默丢弃」相对），
  // 调用方也能按 status 分流，不用靠 catch 猜。
  // 按域覆盖优先：查不到就回落全局，再缺省 on。
  const domainForMode = input.domain ?? deps.defaultDomain
  const writeMode: WriteMode =
    deps.writeModeByDomain?.[domainForMode] ?? deps.writeMode ?? 'on'
  if (writeMode !== 'on') {
    log({ tool: 'save', user: deps.userId, ms: Date.now() - startedAt, rejected: writeMode })
    return {
      status: 'rejected',
      memory_id: '',
      deduped: false,
      degraded: false,
      quarantined: false,
      reason: `写入已关闭（governance.write=${writeMode}）`,
      text:
        writeMode === 'readonly'
          ? '当前是只读模式（governance.write=readonly），这条没有写入。要写入请把 governance.write 改回 on。'
          : '写入已彻底关闭（governance.write=off），这条没有写入。',
    }
  }

  // 先算一遍拿到 sha 与校验（也会在这里拦空内容/超长），再决定是否去重
  const probe = buildMemoryDoc(input, deps, { now, memoryId: newId(), embedding: null })

  const dup = await deps.reader.search(index, dedupeBody(probe.contentSha256), { signal: deps.signal })
  const existing = dup.hits[0]
  if (existing) {
    const existingId = typeof existing.source.memory_id === 'string' ? existing.source.memory_id : existing.id
    // 阶段 33：去重分支不能把 pinned 丢掉——用户说「记住这条、以后每轮都要」，
    // 而库里恰好已有同内容（未置顶）时，静默返回「未重复写入」会让置顶诉求凭空消失。
    // 这里补一次只改 pinned 的写；不置顶的重复写入仍然什么都不做。
    let pinnedUpgraded = false
    let pinnedBlocked: { used: number; max: number; incomingChars: number } | null = null
    if (input.pinned === true && existing.source.pinned !== true && deps.writer.update !== undefined) {
      // 阶段 37：置顶也要过预算——内容已在库里，但「每轮注入」是另一笔成本
      const verdict = await pinnedBudgetUsed(deps, index, input.content)
      if (verdict.ok) {
        await deps.writer.update(index, existingId, { pinned: true, updated_at: nowIso(now) }, { refresh: 'wait_for', signal: deps.signal })
        pinnedUpgraded = true
        deps.onInvalidated?.('save-pinned-upgrade')
        log({ tool: 'save', user: deps.userId, ms: Date.now() - startedAt, deduped: true, pinned_upgraded: true })
      } else {
        pinnedBlocked = verdict
        log({ tool: 'save', user: deps.userId, ms: Date.now() - startedAt, deduped: true, pinned_blocked: true, used: verdict.used, max: verdict.max })
      }
    }
    if (!pinnedUpgraded) {
      log({ tool: 'save', user: deps.userId, ms: Date.now() - startedAt, deduped: true, degraded: false })
    }
    return {
      status: 'merged',
      memory_id: existingId,
      deduped: true,
      degraded: false,
      quarantined: false,
      reason_code: 'duplicate',
      ...(pinnedUpgraded
        ? {}
        : {
            try_instead:
              `要看原文用 memory_get(memory_ids=[${existingId}])；要补充/修正这条，先把新内容 save 成新条目拿到 id，`
              + `再 memory_update_status(action=supersede, memory_id=${existingId}, replacement_memory_id=<新 id>) 让旧条失效。`,
          }),
      text: pinnedUpgraded
        ? `已存在相同内容（memory_id=${existingId}），未重复写入；已按本次要求置为常驻（每轮注入）`
        : pinnedBlocked !== null
          ? `已存在相同内容（memory_id=${existingId}），未重复写入。但${pinnedFullText(pinnedBlocked)}`
          : `已存在相同内容（memory_id=${existingId}），未重复写入。`,
    }
  }

  let embedding: number[] | null = null
  let degraded = false
  let embedFailure: string | undefined

  // 阶段 9：准入判定放在 embedding **之前**——隔离条目不该白花一次向量调用
  // （它不进检索，向量只会在人工恢复后才有意义；恢复时补写即可）。
  const admissionEnabled = deps.admission?.enabled !== false
  const admission: AdmissionVerdict = admissionEnabled
    ? checkAdmission(normalizeContent(input.content), { recent: deps.recentRecalls?.() ?? [] })
    : { allow: true }
  if (!admission.allow) {
    const quarantined = buildMemoryDoc(input, deps, {
      now,
      memoryId: probe.doc.memory_id as string,
      embedding: null,
    })
    assertDocOwner(quarantined.doc, deps.userId)
    // 隔离不是丢弃：文档照写（面板审得到、可以恢复），只是不进检索、不建边、不蒸馏。
    quarantined.doc.status = 'quarantine'
    quarantined.doc.distill_state = 'skipped'
    if (admission.reason !== undefined) quarantined.doc.quarantine_reason = admission.reason

    try {
      await deps.writer.index(quarantined.index, quarantined.doc, {
        id: String(quarantined.doc.memory_id),
        refresh: 'wait_for',
        signal: deps.signal,
      })
    } catch (err) {
      log({ tool: 'save', user: deps.userId, ms: Date.now() - startedAt, error: formatEsError(err) })
      throw err
    }

    log({
      tool: 'save',
      user: deps.userId,
      ms: Date.now() - startedAt,
      quarantined: true,
      category: admission.category ?? 'unknown',
    })
    return {
      status: 'rejected',
      memory_id: String(quarantined.doc.memory_id),
      deduped: false,
      degraded: false,
      quarantined: true,
      reason: admission.reason,
      reason_code: 'quarantine',
      // 阶段 37：给「下一步怎么做」，而不是只报一个状态
      try_instead:
        `命中准入规则（${admission.reason ?? '未给原因'}）。放行方式：在面板「记忆库」恢复该条，`
        + '或去掉凭据/原样回灌的表述后重新 save。被隔离的条目不进检索、也不占常驻预算。',
      text: `已隔离待审（${admission.reason ?? '命中准入规则'}），没有进入检索；可在面板「记忆库」里查看或恢复`
        + `。放行条件：人工恢复，或换一种不含凭据的表述重新保存。`,
    }
  }

  // 阶段 37：常驻段硬预算。放在 embedding 之前——预算不够时不该白花一次向量调用。
  if (input.pinned === true) {
    const verdict = await pinnedBudgetUsed(deps, index, input.content)
    if (!verdict.ok) {
      log({
        tool: 'save',
        user: deps.userId,
        ms: Date.now() - startedAt,
        rejected: 'pinned_budget',
        used: verdict.used,
        max: verdict.max,
      })
      return {
        status: 'rejected',
        memory_id: '',
        deduped: false,
        degraded: false,
        quarantined: false,
        reason: `常驻段已满（${verdict.used}/${verdict.max} 字符）`,
        reason_code: 'pinned_budget',
        try_instead: 'memory_update_status(action=unpin, memory_id=…) 先腾空间，或这次不置顶（pinned=false）。',
        text: pinnedFullText(verdict),
      }
    }
  }

  if (deps.embed) {
    try {
      embedding = await deps.embed.embed(normalizeContent(input.content), { signal: deps.signal })
    } catch (err) {
      degraded = true
      embedFailure = err instanceof EmbeddingError ? err.kind : 'unknown'
      log({ tool: 'save', user: deps.userId, event: 'embedding_degraded', kind: embedFailure })
    }
  } else {
    degraded = true
  }

  const built = buildMemoryDoc(input, deps, { now, memoryId: probe.doc.memory_id as string, embedding })
  assertDocOwner(built.doc, deps.userId)

  try {
    await deps.writer.index(built.index, built.doc, {
      id: String(built.doc.memory_id),
      refresh: 'wait_for',
      signal: deps.signal,
    })
  } catch (err) {
    log({ tool: 'save', user: deps.userId, ms: Date.now() - startedAt, error: formatEsError(err) })
    throw err
  }

  // 阶段 45：写后回读校验。必须在 dedupe 之前——dedupe 可能把「自己」删掉，
  // 之后回读必然 404，会把正常的并发合并误报成写入失败。
  let readBack: 'ok' | 'retried' | 'failed' = 'ok'
  {
    const memoryId = String(built.doc.memory_id)
    const first = await readBackSha(deps, built.index, memoryId, built.contentSha256)
    if (first === 'mismatch') {
      // 只重写一次：一致就说明「并发窗口过去了」；仍不一致就如实报 failed，让调用方复查
      try {
        await deps.writer.index(built.index, built.doc, {
          id: memoryId,
          refresh: 'wait_for',
          signal: deps.signal,
        })
        const second = await readBackSha(deps, built.index, memoryId, built.contentSha256)
        readBack = second === 'ok' ? 'retried' : 'failed'
      } catch (err) {
        log({ tool: 'save', user: deps.userId, event: 'read_back_retry_failed', error: formatEsError(err) })
        readBack = 'failed'
      }
      log({ tool: 'save', user: deps.userId, event: 'read_back', result: readBack })
    } else if (first === 'unavailable') {
      log({ tool: 'save', user: deps.userId, event: 'read_back_unavailable' })
    }
  }

  // 阶段 38：并发幂等补偿。失败不改变「已写入」的结论，只留痕——
  // 补偿是「让重试不产生第二条」，不是写成功的前提。
  let mergedInto: string | undefined
  try {
    mergedInto = await dedupeAfterWrite(deps, built.index, built.doc)
  } catch (err) {
    log({
      tool: 'save',
      user: deps.userId,
      ms: Date.now() - startedAt,
      event: 'post_write_dedupe_failed',
      error: formatEsError(err),
    })
  }
  if (mergedInto !== undefined) {
    log({
      tool: 'save',
      user: deps.userId,
      ms: Date.now() - startedAt,
      deduped: true,
      concurrent_merge: true,
      kept: mergedInto,
    })
    return {
      status: 'merged',
      memory_id: mergedInto,
      deduped: true,
      degraded,
      quarantined: false,
      reason_code: 'duplicate',
      try_instead:
        `要看原文用 memory_get(memory_ids=[${mergedInto}])；要修正内容请先 save 新内容，`
        + `再 memory_update_status(supersede, memory_id=${mergedInto}, replacement_memory_id=<新 id>)。`,
      text: `并发写入同一内容：已合并到最早那条（memory_id=${mergedInto}），本次重复写入已撤销。`,
    }
  }

  // 阶段 5.2 建边 + 阶段 9 近似去重（共用一次 kNN；异常已在内部吞掉并记日志）
  let similarTo: string[] = []
  if (embedding !== null && embedding.length > 0) {
    const probeResult = await probeNeighbors(deps, index, String(built.doc.memory_id), embedding, log)
    similarTo = probeResult.similar
  }

  log({
    tool: 'save',
    user: deps.userId,
    ms: Date.now() - startedAt,
    deduped: false,
    degraded,
    origin: String(built.doc.origin),
    ...(embedFailure === undefined ? {} : { embed_failure: embedFailure }),
    ...(similarTo.length === 0 ? {} : { similar: similarTo.length }),
  })

  // 后台蒸馏的入口：这里绝不能 await，也不能让它的异常冒出来影响"已保存"的结论
  if (deps.onSaved) {
    try {
      deps.onSaved({
        memoryId: String(built.doc.memory_id),
        content: String(built.doc.content),
        domain: String(built.doc.domain),
      })
    } catch (err) {
      log({ tool: 'save', user: deps.userId, hook_error: String(err).slice(0, 200) })
    }
  }

  const baseText = degraded ? '已保存（向量服务不可用，仅关键词可检索）' : '已保存'
  const similarText =
    similarTo.length === 0
      ? ''
      : `；库里有 ${similarTo.length} 条内容相近（${similarTo.slice(0, 3).join(' / ')}），若是同一条请用 memory_update_status 标记取代`
  const readBackText =
    readBack === 'failed'
      ? '；但写后回读不一致：库里这一版可能已被并发覆盖，请用 memory_get 复查'
      : readBack === 'retried'
        ? '（写后回读发现不一致，已重写一次并确认）'
        : ''

  return {
    status: 'created',
    memory_id: String(built.doc.memory_id),
    deduped: false,
    degraded,
    quarantined: false,
    ...(similarTo.length === 0 ? {} : { similar_to: similarTo }),
    ...(readBack === 'ok' ? {} : { read_back: readBack }),
    text: `${baseText}${similarText}${readBackText}`,
  }
}

const DESCRIPTION = [
  '把「一条能独立成立的事实」存进个人记忆库，跨会话可查。',
  '—— 该用我：用户明确要求记住；做了非显然的决定（尤其被否掉的方案与原因）；踩到可复现的坑；约定、口径、路径变了。',
  '—— **用户说「记住这条规则」「以后都要这样」「记住我的偏好」时，传 pinned=true**（配 memory_type=preference 或 decision）。'
  + '这是让规则**每轮都出现在上下文里**的唯一通道：只存不置顶，下一轮换个话题它就不会被注入，用户会觉得「记了没生效」。',
  '—— 别用我：临时进度、会话摘要、能从代码或文档直接读到的内容、整段对话；凭证与个人隐私（会被隔离待审）；已经有的事实（先 memory_search 查，别重复写）。',
  '一次一条：content 写一句能独立成立的事实，不要贴整段对话。',
  '—— pinned 只给「用户明确要求长期生效」的规则与偏好；普通事实、进度、背景一律默认 false（置顶是每轮的固定成本）。',
  '凭据（口令、令牌、私钥、带密码的连接串）命中 → quarantined=true；换个说法重试仍然会被隔离，不要试。',
  '准入的「刚才搜到的原文又写回来」判定只在单进程内有效（多实例部署下可能漏判）；同文重复仍由 sha 去重兜住。',
  '相同内容会命中去重（deduped=true）；内容相近会回 similar_to 提示。',
].join(' ')

/** 把编排封成模型可见的工具定义 */
export function defineSaveTool(deps: SaveDeps) {
  return defineTool({
    name: 'memory_save',
    description: DESCRIPTION,
    parameters: {
      content: {
        type: 'string',
        required: true,
        description: `要记住的正文：一句可独立成立的事实（上限 ${MAX_CONTENT_CHARS} 字符）。`,
      },
      memory_type: {
        type: 'string',
        enum: [...MEMORY_TYPES],
        description:
          '记忆类型，缺省 fact。preference=偏好，decision=决定，task_progress=进度，context=背景，'
          + 'identity=稳定自述（**只落 pending，要审核台采纳后才生效** —— 正常由提炼任务产出，别随手用）。',
      },
      importance: {
        type: 'string',
        enum: [...IMPORTANCE_VALUES],
        description:
          '重要度，缺省 normal。critical 只给「不看就会做错」的规则，别滥用；它只做约 ±10% 的排序微调，不会主导检索。',
      },
      domain: {
        type: 'string',
        description: `业务域短标签（如 demo-project、example-service），缺省取配置 defaults.domain。`,
      },
      valence: {
        type: 'number',
        description:
          '-1（负面）~1（正面）的情感色彩，缺省不标。只在「这件事当时的情绪」本身有意义时才给，不要给每条都标。',
      },
      arousal: {
        type: 'number',
        description: '情绪强度 0~1，缺省不标；配合 valence 用。',
      },
      privacy: {
        type: 'string',
        enum: [...PRIVACY_VALUES],
        description: 'normal（默认）或 private（不参与整理任务）。',
      },
      ttl_days: {
        type: 'integer',
        description: `可选：多少天后过期（1~${MAX_TTL_DAYS}）。只给确实会过期的临时约定用。`,
      },
      valid_from: {
        type: 'string',
        description:
          '可选：这条事实**从什么时候开始成立**（ISO 8601，如 2026-10-01）。'
          + '缺省等于写入时刻。只在正文说的是「过去就已经如此」的事实时才给——'
          + 'memory_search(as_of=…) 用它回答「那时这条是否已经成立」。',
      },
      pinned: {
        type: 'boolean',
        description:
          'true = 置顶：这条会**每轮都注入到上下文**（不看当前问题是否相关）。'
          + '**用户说「记住这条规则 / 以后都要这样 / 记住我的偏好」时就传 true** —— 不置顶的规则下一轮不会被注入。'
          + '其余情况保持默认 false：普通事实、进度、背景不要置顶，那是每轮的固定成本。',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          status: { type: 'string', enum: ['created', 'merged', 'rejected'], required: true },
          memory_id: { type: 'string', required: true },
          deduped: { type: 'boolean', required: true },
          degraded: { type: 'boolean', required: true },
          quarantined: { type: 'boolean', required: true },
          reason: { type: 'string' },
          reason_code: { type: 'string', enum: ['duplicate', 'quarantine', 'pinned_budget'] },
          read_back: { type: 'string', enum: ['retried', 'failed'] },
          similar_to: { type: 'array', items: { type: 'string' } },
          try_instead: { type: 'string' },
          text: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    // 声明 timeoutMs 的前提（宿主契约）是「真的把 exec.signal 转发到内部请求」：
    // save 的一路最长链路是 去重检索 8 s + 向量 15 s + 写入 8 s，给 20 s 兜住；
    // 取消时 http/embedding 会立刻中断在途请求并抛 aborted。
    timeoutMs: 20_000,
    async execute(args, exec) {
      // 会话模型路由：蒸馏配置留空时用它（做到"默认用当前会话模型"）。
      // exec.agent.options 是本次调用的 agent 路由；嵌套/子代理调用也各自有值。
      const agentOptions = (exec as { agent?: { options?: { provider?: string; model?: string } } })?.agent?.options
      const route =
        typeof agentOptions?.provider === 'string' &&
        agentOptions.provider !== '' &&
        typeof agentOptions?.model === 'string' &&
        agentOptions.model !== ''
          ? { provider: agentOptions.provider, model: agentOptions.model }
          : undefined
      const onSaved = deps.onSaved
      return await saveMemory(
        {
          ...deps,
          signal: exec.signal,
          // 把路由绑进钩子，而不是让钩子去猜
          onSaved:
            onSaved === undefined
              ? undefined
              : (info) => {
                  onSaved(route === undefined ? info : { ...info, route })
                },
        },
        args,
      )
    },
  })
}
