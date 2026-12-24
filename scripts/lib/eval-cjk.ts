/**
 * 阶段 56（E8）：中文 gold-set 评测的纯函数部分（便于单测，不碰 ES）。
 *
 * 三类输出：
 *  · recall@k / MRR：准确率口径；
 *  · K 曲线：同一批检索结果在 top-3/5/10 上的命中（只做趋势，不设门禁）；
 *  · stage 计数：admission（无候选/空结果）、ranking（有候选但 gold 未进 top-limit）、
 *    packing（用满 limit 被截断，可能被预算挤掉）。
 */

export interface EvalHit {
  memory_id: string
}

export interface StageCounters {
  admission: number
  ranking: number
  packing: number
}

export interface CurvePoint {
  k: number
  hit: boolean
}

/** gold 在返回结果里的最好名次；0 = 未命中 */
export function bestRank(hits: readonly EvalHit[], goldIds: readonly string[]): number {
  for (let i = 0; i < hits.length; i += 1) {
    if (goldIds.includes(hits[i]!.memory_id)) return i + 1
  }
  return 0
}

/** top-k 是否命中 */
export function recallAt(hits: readonly EvalHit[], goldIds: readonly string[], k: number): boolean {
  const rank = bestRank(hits, goldIds)
  return rank > 0 && rank <= k
}

/** 单条 query 的 MRR 贡献（命中：1/rank；未命中：0） */
export function reciprocalRank(hits: readonly EvalHit[], goldIds: readonly string[]): number {
  const rank = bestRank(hits, goldIds)
  return rank > 0 ? 1 / rank : 0
}

/** K 曲线：同一批 hits 在各 k 上的命中 */
export function curveFor(hits: readonly EvalHit[], goldIds: readonly string[], limits: readonly number[]): CurvePoint[] {
  return limits.map((k) => ({ k, hit: recallAt(hits, goldIds, k) }))
}

/** 解析 `--limit 3,5,10` / `--limits 3,5,10`，返回去重升序的 K 列表 */
export function parseLimits(raw: string): number[] {
  const values = raw.split(',').map((part) => Number(part.trim()))
  if (values.length === 0 || values.some((v) => !Number.isInteger(v) || v < 1 || v > 100)) {
    throw new Error(`limit 列表非法：「${raw}」（逗号分隔的正整数，如 3,5,10）`)
  }
  return [...new Set(values)].sort((a, b) => a - b)
}

/**
 * 把一条检索结果归入一个 stage（优先级与 SearchResult.state 一致）：
 *  · admission：空结果（无候选/被过滤/拒答）
 *  · packing：用满 limit 被截断（可能被预算挤掉）
 *  · ranking：answerable 但 gold 没进 top-limit
 *  · 其余不计数（命中或弃答档正常）
 */
export function stageOf(
  result: { state?: string; hits: readonly unknown[] },
  hit: boolean,
  answerable: boolean,
): keyof StageCounters | null {
  if (result.state === 'empty' || result.hits.length === 0) return 'admission'
  if (result.state === 'truncated') return 'packing'
  if (answerable && !hit) return 'ranking'
  return null
}
