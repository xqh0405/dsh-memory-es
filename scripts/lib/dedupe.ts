/**
 * 晋升判重的字面复核（从 `scripts/promote-team.ts` 抽出，便于单测）。
 *
 * 判重为什么不能只看最高分邻居：向量会把「同项目同主题的增量事实」也判到 0.85+
 * （实测一对 cos=0.904、字面仅 0.12）。所以先按 cos 圈出候选，再用字符 bigram dice
 * 复核字面——真重复字面必然也像。
 *
 * 2026-11-23 修：原实现只对**最高分**那条做字面复核。最高分的邻居可能恰好是
 * 「主题相近但内容新」，真正重复的那条排在第二、第三位，于是漏判。
 * 现在遍历所有分数达标的邻居，任一条字面达标即判重复。
 */

/** 字符 bigram dice 相似度：对中文有效，0（完全不同）~1（全同） */
export function textSim(a: string, b: string): number {
  const bigrams = (s: string): Set<string> => {
    const t = new Set<string>()
    const n = s.replace(/\s+/g, '')
    for (let i = 0; i < n.length - 1; i++) t.add(n.slice(i, i + 2))
    return t
  }
  const A = bigrams(a)
  const B = bigrams(b)
  if (A.size === 0 || B.size === 0) return 0
  let inter = 0
  for (const x of A) if (B.has(x)) inter++
  return (2 * inter) / (A.size + B.size)
}

/** 一个 kNN 邻居：doc_id + 向量分数 + 正文（取不到时为空串） */
export interface TextNeighbor {
  id: string
  score: number
  content: string
}

/**
 * 在分数达标的邻居里找任意一条字面重复。
 *
 * @param neighbors 候选邻居（调用方已按分数降序、并补齐 content）
 * @param content 待晋升正文
 * @param textThreshold 字面阈值（调用方传 DUP_TEXT_SIM）
 * @returns 命中的邻居；没有命中返回 null
 */
export function findTextDuplicate(
  neighbors: TextNeighbor[],
  content: string,
  textThreshold: number,
): TextNeighbor | null {
  for (const n of neighbors) {
    if (n.content === '') continue
    if (textSim(content, n.content) >= textThreshold) return n
  }
  return null
}
