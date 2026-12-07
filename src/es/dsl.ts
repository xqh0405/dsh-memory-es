/**
 * 检索 DSL 组装：只拼 JSON，不发请求（发请求在 `es/http.ts`）。
 *
 * 为什么双路分开成两个 body：ES 8.x 里 `knn` 是**顶层参数**，塞进 `query.bool.should`
 * 语法上能过但排序语义不明（文档 §8.1）。宁可两次请求，融合在应用侧做（RRF，见 fragment.ts）。
 *
 * 两个默认值别随手改：
 *  · `_source.excludes: ['embedding']` —— M2 判据要求 `_source` 不返回向量（省带宽、也免得把
 *    向量塞进模型的上下文）；
 *  · 过滤一律放 `filter` 而不是 `must` —— filter 不参与打分、可被缓存。
 *
 * @module dsh-memory-es/es/dsl
 */

/** 命中里不回传的字段（向量只用于检索，不给模型看） */
export const DEFAULT_SOURCE_EXCLUDES: readonly string[] = ['embedding']

/** 团队库的兜底时间窗（文档 §8.2：缺过滤条件时按最近 365 天收窄） */
export const DEFAULT_TEAM_WINDOW_DAYS = 365

export interface EsTermFilter {
  term: Record<string, string>
}

export interface EsTermsFilter {
  terms: Record<string, string[]>
}

export interface EsRangeFilter {
  range: Record<string, { gte?: string; lte?: string; lt?: string; gt?: string }>
}

export interface EsExistsFilter {
  exists: { field: string }
}

/** `must_not` 里可以放任意过滤（阶段 3 用它表达「字段不存在」「未过期」） */
export interface EsBoolFilter {
  bool: {
    must_not?: EsFilter[]
    /** 阶段 49：`as_of` 要「valid_from 命中 或 老数据回落 created_at」，需要 should 分支 */
    should?: EsFilter[]
    /** 阶段 49：should 分支的命中门槛（1 = 任一命中） */
    minimum_should_match?: number
    filter?: EsFilter[]
  }
}

export type EsFilter = EsTermFilter | EsTermsFilter | EsRangeFilter | EsExistsFilter | EsBoolFilter

/** 单值写 string，多值写 string[] —— 多值走 `terms`（命中任一即可） */
export type FilterValue = string | string[]

export interface MetaFilterOptions {
  /** 状态；默认 'active'，传 null 表示不加状态条件（排障/审计时用），传数组走 terms */
  status?: string | string[] | null
  /**
   * 阶段 13：时间点回看。只返回「该时间点之前创建」的记忆。
   *
   * 单用它是**近似**的 as-of：回答「那时已经存在的条目」，但已 supersede/expire 的条目
   * 仍会被 status 过滤掉。要回答「那时相信什么」，同时传 `historical: true`。
   */
  asOf?: Date | null
  /**
   * 时间点回看升级成「当时有效」：与 `asOf` 搭配使用。
   *
   * 打开后两件事变了：
   *  · 不再用「现在有没有 `superseded_by`」兜底——当时有效、之后被取代的条目必须能查到；
   *  · `expires_at` / `valid_until` 与 **asOf 时刻**比较，而不是与现在比较。
   *
   * 这个能力是阶段 39 补上 `valid_until` 之后才成立的：supersede / expire 会把失效时刻
   * 写进 `valid_until`，所以「T 时刻是否有效」可以用 `valid_until > T` 判，不需要版本历史。
   * 调用方同时要把 status 放开成三态，否则 status=active 会把当时的有效条目挡在外面。
   */
  historical?: boolean
  /**
   * as_of 过滤用的时间字段，缺省 `created_at`。
   *
   * 团队索引没有 `created_at`：它记的是 `source_created_at`（个人原条目的创建时间）。
   * 不按索引区分字段名，range 查询会命中 0 条 —— 而且不会报错，只会静默把整库滤空。
   */
  asOfField?: string
  memory_type?: FilterValue
  /** 明确排除的类型（阶段 7.1：普通检索默认排除 identity） */
  excludeMemoryTypes?: FilterValue
  domain?: FilterValue
  /** updated_at >= now - N 天；不传就不加时间窗 */
  updatedWithinDays?: number
  /**
   * 只取这些 review_state（**只在团队库用**）。
   * 个人索引没有 `review_state` 字段，`dynamic: strict` 下拿它查询不会报错但会查空，
   * 所以调用方要按索引区分（见 search.ts 的 teamMeta）。
   * 传 null/undefined = 不加这个条件（审核台、迁移排查时用）。
   */
  review_state?: FilterValue | null
  /**
   * 阶段 39：是否排除「已失效」的条目（`valid_until < now`）。默认 true。
   *
   * 注意它只关掉 `valid_until` 这一条过滤；`status=active` 与
   * 「不得有 superseded_by」两道闸仍在。要做**排障/回看**（看完被撤销的条目），
   * 用 `includeInvalid` 一次放开全部兜底过滤。
   */
  excludeExpired?: boolean
  /**
   * 阶段 39：排障模式——跳过 `freshOnlyFilters` 的全部兜底过滤
   * （superseded_by / expires_at / valid_until）。
   *
   * 为什么需要它：Supersede 的条目 status 也变了，只放 `valid_until` 根本看不到它们
   * （2026-11-16 真机验证第一版就踩了这个坑：includeExpired 的命中与默认完全一致）。
   */
  includeInvalid?: boolean
  /** 注入当前时间，便于测试断言（默认 new Date()） */
  now?: Date
}

// 用 type 而不是 interface：type 字面量类型能隐式满足 Record<string, unknown>，
// 这样 `client.search(idx, bm25Body(...))` 不需要额外断言。
export type SearchBody = {
  size: number
  _source: { excludes: string[]; includes?: string[] }
  query?: Record<string, unknown>
  knn?: Record<string, unknown>
  sort?: Array<Record<string, 'asc' | 'desc'>>
}

function assertPositiveInt(value: number, label: string): void {
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`${label} 必须是 ≥1 的整数，收到 ${String(value)}`)
  }
}

/**
 * 组装过滤条件。顺序稳定（status → memory_type → domain → 时间窗），便于测试与日志比对。
 */
/** 单值 → `term`，多值 → `terms`；空数组直接跳过（“一个都不选”不等于“不筛”） */
function pushValueFilter(filters: EsFilter[], field: string, value: FilterValue | null | undefined): void {
  if (value === undefined || value === null) return
  const values = (Array.isArray(value) ? value : [value]).map((v) => v.trim()).filter((v) => v !== '')
  if (values.length === 0) return
  if (values.length === 1) filters.push({ term: { [field]: values[0] } })
  else filters.push({ terms: { [field]: values } })
}

/**
 * 阶段 3 的两条「时效」过滤：被取代的条目、已过期的条目都不返回。
 *
 * 为什么抽成函数：测试要能原样引用这两条，否则每加一条过滤就得在 6 个用例里
 * 手抄一遍期望值，抄错一次就是假绿。
 */
export function freshOnlyFilters(
  now: Date,
  options: { excludeExpired?: boolean; includeAll?: boolean; historical?: boolean } = {},
): EsFilter[] {
  // 排障模式：status 已经限定在允许的状态集合里，这里不再兜底挡
  if (options.includeAll === true) return []
  const filters: EsFilter[] = []
  // historical（as_of 回看）：不能用「现在有没有 superseded_by」判断——
  // 当时有效、之后被取代的条目必须能查到。失效点由 valid_until 与 as_of 比较决定。
  if (options.historical !== true) {
    filters.push(
      // 用 `must_not exists` 而不是 `term: null`：字段缺失与字段为 null 是两回事，
      // 前者才是「没有值」的稳妥判据。
      { bool: { must_not: [{ exists: { field: 'superseded_by' } }] } },
    )
  }
  // 不存在的 expires_at 不会被 range 匹配，所以 must_not range 天然保留它们
  filters.push({ bool: { must_not: [{ range: { expires_at: { lt: now.toISOString() } } }] } })
  // 阶段 39：`valid_until < now` 的条目（已撤销/过期）默认不进了。
  // 同样靠「不存在的字段不会被 range 匹配」保留老数据。
  if (options.excludeExpired !== false) {
    filters.push({ bool: { must_not: [{ range: { valid_until: { lt: now.toISOString() } } }] } })
  }
  return filters
}

export function buildFilters(options: MetaFilterOptions = {}): EsFilter[] {
  const filters: EsFilter[] = []
  const now = options.now ?? new Date()
  const status = options.status === undefined ? 'active' : options.status
  if (Array.isArray(status)) {
    if (status.length > 0) filters.push({ terms: { status } })
  } else if (status !== null) {
    filters.push({ term: { status } })
  }
  pushValueFilter(filters, 'memory_type', options.memory_type)
  if (options.excludeMemoryTypes !== undefined && options.excludeMemoryTypes !== null) {
    const excluded = (Array.isArray(options.excludeMemoryTypes) ? options.excludeMemoryTypes : [options.excludeMemoryTypes])
      .map((v) => v.trim())
      .filter((v) => v !== '')
    if (excluded.length > 0) {
      filters.push({ bool: { must_not: [{ terms: { memory_type: excluded } }] } })
    }
  }
  pushValueFilter(filters, 'domain', options.domain)
  pushValueFilter(filters, 'review_state', options.review_state ?? null)

  if (options.asOf !== undefined && options.asOf !== null) {
    const at = options.asOf.toISOString()
    if (options.asOfField === undefined) {
      // 阶段 49：个人索引有两条时间轴，`valid_from` 优先（事实成立时间），
      // 缺失时回落 `created_at`（老数据只有这一个字段，语义等同记录时刻）。
      // 为什么用 should 而不是直接 range：`valid_from` 是新字段，老文档没有它；
      // 直接 range 会把老文档全部漏掉，而 `must_not exists` 分支正是为它们兜底。
      // 注意：ES 对未映射字段的 range 返回 0 条、不报错——所以迁移前也不会炸，只是走回落分支。
      filters.push({
        bool: {
          should: [
            { range: { valid_from: { lte: at } } },
            {
              bool: {
                must_not: [{ exists: { field: 'valid_from' } }],
                filter: [{ range: { created_at: { lte: at } } }],
              },
            },
          ],
          minimum_should_match: 1,
        },
      })
    } else {
      // 字段名按索引给（团队索引只有 source_created_at）：写错不会报错，只会查空。
      filters.push({ range: { [options.asOfField]: { lte: at } } })
    }
  }
  if (options.updatedWithinDays !== undefined) {
    assertPositiveInt(options.updatedWithinDays, 'updatedWithinDays')
    const gte = new Date(now.getTime() - options.updatedWithinDays * 86_400_000).toISOString()
    filters.push({ range: { updated_at: { gte } } })
  }
  // 时效过滤放最后：语义上它们是「兜底排除」，与业务维度（status/type/domain/时间窗）分开。
  // historical 模式的时间基准换成 as_of 时刻：回答「那时是否有效」，而不是「现在是否有效」。
  const freshnessAt = options.historical === true && options.asOf instanceof Date ? options.asOf : now
  filters.push(
    ...freshOnlyFilters(freshnessAt, {
      excludeExpired: options.excludeExpired,
      includeAll: options.includeInvalid,
      historical: options.historical,
    }),
  )
  return filters
}

/**
 * 标识符专用字段：用 `standard` 分析器存一份正文。
 * IK 会把 `lot.bd_write_sync` 切碎（实测 BM25 只有 13.9），standard 按 UAX#29
 * 保留完整 token，中文仍逐字可搜。
 */
export const IDENTIFIER_FIELD = 'content_exact'

/** 标识符提权倍数：实测 q20 的 BM25 从 13.6 → 38.0（boost=5），刚好越过放行门槛 */
export const IDENTIFIER_BOOST = 5

/**
 * 从查询里挑出「像标识符」的片段，用于 content_exact 的精确短语匹配。
 *
 * 判定刻意保守——只有下面任一条成立才算：
 *  · 含分隔符 `._:/@#`（lot.bd_write_sync、docker-compose.yml、ssh.example.com）
 *  · 驼峰（ZooKeeper、createOrder）
 *  · 字母数字混合（E101、PM2、HTTP2）
 *
 * **纯字母缩写（TLS / CLI / API / TTL / OSD）不算**：它们是通用术语，不是标识符。
 * 实测把 TLS 当标识符时，库里 SSL 证书相关的记忆被 phrase 命中、boost 5，
 * 让一条 Kubernetes 噪声查询的 BM25 从 25.8 冲到 65.6，直接放行。
 * 排除的办法不是维护黑名单（会漂移），而是要求「缩写必须含数字」。
 *
 * 普通英文单词（docker、lazy）同样不算：IK 下已能正常召回，加进 should 只会引入噪声。
 */
export function extractIdentifiers(text: string, max = 5): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of text.match(/[A-Za-z][A-Za-z0-9_.:/@#-]{2,}/g) ?? []) {
    const token = raw.replace(/[._:/@#-]+$/, '') // 去掉尾部分隔符
    if (token.length < 3 || seen.has(token)) continue
    const hasLetter = /[A-Za-z]/.test(token)
    const looksLike =
      /[._:/@#]/.test(token) || // 分隔符
      /[a-z][A-Z]/.test(token) || // 驼峰
      (hasLetter && /\d/.test(token)) // 字母数字混合（含 E101 / PM2）
    if (!looksLike) continue
    seen.add(token)
    out.push(token)
    if (out.length >= max) break
  }
  return out
}

/**
 * 阶段 41：查询侧去疑问词。
 *
 * 疑问词对 BM25 是纯噪声：它们几乎每条记忆里都有（「怎么」「为什么」），
 * 却对区分度没有贡献。只在**关键词路**去掉；向量路仍用原句（语义完整对 embedding 有用）。
 *
 * 只在长句里按词剔除，不做语法分析——短查询（<6 字）原样返回，避免把「为什么」类查询
 * 整句删空（删空后退回原句）。
 */
const QUESTION_WORDS = [
  '为什么', '为什么', '怎么', '如何', '哪些', '哪个', '哪里', '什么', '多少',
  '是不是', '有没有', '能不能', '要不要', '怎么弄', '怎么办', '请问', '一下',
]

export function stripQuestionWords(text: string): string {
  const trimmed = text.trim()
  if (trimmed.length < 6) return trimmed
  let out = trimmed
  for (const word of QUESTION_WORDS) out = out.split(word).join(' ')
  const cleaned = out.replace(/\s+/g, ' ').trim()
  return cleaned === '' ? trimmed : cleaned
}

/**
 * 阶段 41：英文整词（长度 ≥4），用于 `content_exact` 的整词匹配。
 *
 * 为什么需要：正文用 IK 分词，`pipe` 在 IK 下可能切出子串并命中 `pipeline`；
 * `content_exact` 是 standard 分析器（按词边界），对整词做 `match_phrase` 就能区分
 * 「pipe 命中 pipe」与「pipe 不该命中 pipeline」。命中的条目在 should 里加分，不命中也不影响召回。
 */
export function extractWholeWords(text: string, max = 5): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of text.match(/[A-Za-z][A-Za-z0-9_-]{3,}/g) ?? []) {
    const token = raw.replace(/[-_]+$/, '')
    if (token.length < 4 || seen.has(token)) continue
    seen.add(token)
    out.push(token)
    if (out.length >= max) break
  }
  return out
}

/** 整词命中的加分：低于标识符（5），高于普通「一路 contributing」 */
export const WHOLE_WORD_BOOST = 2
/** 编辑距离兜底的分值：刻意低——它只该在「没有更好匹配」时起作用 */
export const FUZZY_BOOST = 0.5

/** BM25 一路：content 权重 2、semantic_keywords 权重 1.5（文档 §8.1 的字段权重） */
export interface QueryRewrite {
  /** 去疑问词（默认关：2026-11-16 实测会让中文 gold-set R@5 掉 2.7 点） */
  strip?: boolean
  /** 英文整词加分（content_exact 的 match_phrase） */
  whole?: boolean
  /** 编辑距离 1 兜底 */
  fuzzy?: boolean
}

export function bm25Body(
  query: string,
  options: MetaFilterOptions = {},
  topK = 20,
  identifiers: readonly string[] = [],
  rewrite: QueryRewrite = {},
): SearchBody {
  const q = query.trim()
  if (q === '') throw new Error('bm25Body: query 不能为空')
  assertPositiveInt(topK, 'topK')
  // 阶段 41：查询改写默认全关（先量后开）。`rewrite.strip` 打开才去疑问词。
  const keywordQuery = rewrite.strip === true ? stripQuestionWords(q) : q
  const bool: Record<string, unknown> = {
    must: [
      {
        multi_match: {
          query: keywordQuery,
          // summary 是蒸馏产出的一句话，检索时也要吃（否则辛苦蒸馏的摘要白存）
          fields: ['content^2', 'summary^1.5', 'semantic_keywords^1.5'],
          type: 'best_fields',
        },
      },
    ],
    filter: buildFilters(options),
  }
  // 加分项（should）：不命中也不影响召回，命中则把「精确问到某个名字」的结果顶上来。
  //  · 标识符（含分隔符/驼峰/字母数字）——已有
  //  · 阶段 41：英文整词走 content_exact（standard 分析器）的 match_phrase，
  //    这样 `pipe` 命中 `pipe`、**不会**命中 `pipeline`；
  //  · 阶段 41：编辑距离 1 兜底（只对 ≥4 字符英文词），分值刻意低。
  const should: unknown[] = identifiers.map((token) => ({
    match_phrase: { [IDENTIFIER_FIELD]: { query: token, boost: IDENTIFIER_BOOST } },
  }))
  const wholeWords = extractWholeWords(q)
  if (rewrite.whole === true) {
    for (const word of wholeWords) {
      should.push({ match_phrase: { [IDENTIFIER_FIELD]: { query: word, boost: WHOLE_WORD_BOOST } } })
    }
  }
  if (rewrite.fuzzy === true) {
    for (const word of wholeWords) {
      should.push({
        fuzzy: { [IDENTIFIER_FIELD]: { value: word, fuzziness: 1, prefix_length: 1, boost: FUZZY_BOOST } },
      })
    }
  }
  if (should.length > 0) bool.should = should
  return {
    size: topK,
    _source: { excludes: [...DEFAULT_SOURCE_EXCLUDES] },
    query: { bool },
  }
}

/**
 * kNN 一路：`num_candidates` 取 k 的 5 倍（ES 推荐区间；只在过滤后的集合里展开）。
 * `dims` 必须与索引 mapping 一致——换 embedding 模型（维度变了）必须重建索引，
 * 这里提前抛错比让 ES 返回 400 更容易看懂。
 */
export function knnBody(
  vector: readonly number[],
  dims: number,
  options: MetaFilterOptions = {},
  topK = 20,
): SearchBody {
  assertPositiveInt(dims, 'dims')
  assertPositiveInt(topK, 'topK')
  if (vector.length !== dims) {
    throw new Error(`knnBody: 向量维度 ${vector.length} 与索引 dims ${dims} 不一致（换模型必须重建索引）`)
  }
  for (let i = 0; i < vector.length; i += 1) {
    const v = vector[i]
    if (typeof v !== 'number' || !Number.isFinite(v)) {
      throw new Error(`knnBody: 向量第 ${i} 维不是有限数（${String(v)}）`)
    }
  }
  return {
    size: topK,
    _source: { excludes: [...DEFAULT_SOURCE_EXCLUDES] },
    knn: {
      field: 'embedding',
      query_vector: [...vector],
      k: topK,
      num_candidates: topK * 5,
      filter: buildFilters(options),
    },
  }
}

/**
 * 精确去重查询：按 `content_sha256` + 状态命中至多一条，给 `memory_save` 的幂等闸用。
 *
 * 为什么用 term 而不是 BM25 相似度：内容完全相同才算重复（§7.4 的幂等口径是
 * “归一化后正文哈希”），相似度召回会把「改了一个词的新事实」判成重复，那是错的。
 */
export function dedupeBody(sha256: string, options: { status?: string | null } = {}): SearchBody {
  if (!/^[0-9a-f]{64}$/.test(sha256)) {
    throw new Error('dedupeBody: 需要 64 位小写十六进制 sha256')
  }
  return {
    size: 1,
    _source: { excludes: [...DEFAULT_SOURCE_EXCLUDES] },
    query: {
      bool: {
        filter: [{ term: { content_sha256: sha256 } }, ...buildFilters({ status: options.status })],
      },
    },
  }
}

/**
 * 解析 `time_range` 形态的表达式（文档 §6.3：`now-180d`）成「多少天」，喂给 `updatedWithinDays`。
 *
 * 只支持 `now-<数字><单位>`，单位 d/h/m：小时/分钟不足一天时向上取整为 1 天
 * （宁可多取一点，也不要因为 floor 掉成 0 天而把时间窗收成「此刻」）。
 * 非法输入直接抛错——静默忽略会让模型以为过滤生效了。
 */
export function parseTimeRangeDays(expression: string): number {
  const matched = /^now-(\d+)([dhm])$/.exec(expression.trim())
  if (!matched) {
    throw new Error(`time_range 只支持 now-<数字><d|h|m> 形式（收到「${expression}」）`)
  }
  const amount = Number(matched[1])
  if (!Number.isInteger(amount) || amount < 1) {
    throw new Error(`time_range 的数字必须 ≥1（收到「${expression}」）`)
  }
  const unit = matched[2]
  if (unit === 'd') return amount
  const days = amount / (unit === 'h' ? 24 : 1440)
  return Math.max(1, Math.ceil(days))
}
