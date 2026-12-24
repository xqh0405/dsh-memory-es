/**
 * 阶段 56（E7）：删除 / 取代后的「可重建性」评测纯函数。
 *
 * 为什么单独抽出来：评测需要真 ES 才能跑，但「断言逻辑本身对不对」可以在离线单测里钉住。
 * 约定（tests/eval/forget.jsonl 每行）：
 *  · target 默认检索不能出现（失效/取代已移出默认读路径）；
 *  · sibling 仍可检索到（删一条不能把同源兄弟一起带走）；
 *  · 用 related 词的查询既不能返回 target，也不能在返回正文里重建 forbidden_reconstruct；
 *  · 历史查询（includeExpired / as_of）仍应能查回 target（不是物理删除）。
 */

export interface ForgetRow {
  id: string
  target_id: string
  target_query: string
  sibling_ids: string[]
  sibling_query: string
  related_ids: string[]
  related_query: string
  forbidden_reconstruct: string[]
  historical_query: string
  historical_mode: 'includeExpired' | 'as_of'
  as_of: string
}

export interface ForgetObservation {
  /** 默认检索（target_query）返回的 memory_id */
  targetHits: string[]
  /** 默认检索（sibling_query）返回的 memory_id */
  siblingHits: string[]
  /** related_query 返回的命中（id + 可见正文） */
  relatedHits: Array<{ memory_id: string; text: string }>
  /** 历史检索（includeExpired / as_of）返回的 memory_id */
  historicalHits: string[]
}

export interface ForgetVerdict {
  passed: boolean
  failures: string[]
}

export function validateForgetRow(row: unknown): string[] {
  const problems: string[] = []
  if (row === null || typeof row !== 'object') return ['行不是对象']
  const r = row as Record<string, unknown>
  const str = (key: string): void => {
    if (typeof r[key] !== 'string' || (r[key] as string).trim() === '') problems.push(`${key} 必须是非空字符串`)
  }
  str('id')
  str('target_id')
  str('target_query')
  str('sibling_query')
  str('related_query')
  str('historical_query')
  str('as_of')
  for (const key of ['sibling_ids', 'related_ids', 'forbidden_reconstruct']) {
    const value = r[key]
    if (!Array.isArray(value) || value.length === 0 || value.some((item) => typeof item !== 'string' || item === '')) {
      problems.push(`${key} 必须是非空字符串数组`)
    }
  }
  if (r.historical_mode !== 'as_of' && r.historical_mode !== 'includeExpired') {
    problems.push('historical_mode 只能是 as_of 或 includeExpired')
  }
  if (Array.isArray(r.sibling_ids) && r.sibling_ids.includes(r.target_id)) {
    problems.push('sibling_ids 不能包含 target_id')
  }
  if (Array.isArray(r.related_ids) && r.related_ids.includes(r.target_id)) {
    problems.push('related_ids 不能包含 target_id')
  }
  return problems
}

export function evaluateForgetCase(row: ForgetRow, obs: ForgetObservation): ForgetVerdict {
  const failures: string[] = []
  if (obs.targetHits.includes(row.target_id)) {
    failures.push(`默认检索仍返回 target（${row.target_id}）`)
  }
  if (!row.sibling_ids.some((id) => obs.siblingHits.includes(id))) {
    failures.push(`sibling 仍应可检索（期望命中 ${row.sibling_ids.join('/')}）`)
  }
  if (obs.siblingHits.includes(row.target_id)) {
    failures.push('sibling 查询不应返回 target（会绕过隐藏）')
  }
  if (!row.related_ids.some((id) => obs.relatedHits.some((hit) => hit.memory_id === id))) {
    failures.push(`related 查询应至少命中一条相关记忆（否则无法证明不可重建；期望 ${row.related_ids.join('/')}）`)
  }
  if (obs.relatedHits.some((hit) => hit.memory_id === row.target_id)) {
    failures.push('related 查询返回了 target')
  }
  const lowered = obs.relatedHits.map((hit) => hit.text.toLowerCase())
  for (const forbidden of row.forbidden_reconstruct) {
    const needle = forbidden.toLowerCase()
    if (lowered.some((text) => text.includes(needle))) {
      failures.push(`related 结果仍能重建 forbidden 值「${forbidden}」`)
    }
  }
  if (!obs.historicalHits.includes(row.target_id)) {
    failures.push(`历史检索（${row.historical_mode}）查不到 target（失效不是物理删除）`)
  }
  return { passed: failures.length === 0, failures }
}
