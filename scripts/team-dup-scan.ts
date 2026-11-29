/**
 * 团队库语义重复巡检（只读）。
 *
 * 对 team_knowledge 的 active 条目做 kNN 自比对，找出向量相似度 ≥ 阈值的「内容重复」，
 * 并给出保留/合并建议（保留正文更长的那条）。默认只报告、不改数据。
 *
 * 为什么需要它：2026-11-23 一次性查出 8 对重复（≥0.93），全是早期手工写入绕过了
 * 晋升脚本的去重闸门。之后不该再靠人眼定期翻库。
 *
 * 用法：
 *   node scripts/team-dup-scan.ts
 *   node scripts/team-dup-scan.ts --threshold 0.96 --json /tmp/team-dups.json
 *   凭据：环境变量 MEM_USERNAME/MEM_PASSWORD 优先，其次 .chat-inspect/creds/<uid>.env
 *
 * 退出码：0 = 没有达到阈值的重复；1 = 有；2 = 参数/连接错误。
 */
import { writeFileSync } from 'node:fs'

import { knnBody } from '../src/es/dsl.ts'
import { clientFor } from './lib/es-creds.ts'

const TEAM_INDEX = 'team_knowledge'
const DIMS = 1024

interface TeamDoc {
  doc_id: string
  content?: string
  summary?: string
  embedding?: number[]
  promoted_at?: string
  source_user?: string
}

interface DupPair {
  score: number
  keep: string
  drop: string
  keepLen: number
  dropLen: number
  summary: string
}

function parseArgs(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (!a.startsWith('--')) continue
    const next = argv[i + 1]
    if (next !== undefined && !next.startsWith('--')) {
      out[a.slice(2)] = next
      i++
    } else {
      out[a.slice(2)] = 'true'
    }
  }
  return out
}

async function fetchActive(): Promise<TeamDoc[]> {
  const client = clientFor('xqh')
  const out: TeamDoc[] = []
  let from = 0
  const size = 200
  for (;;) {
    const res = await client.search(TEAM_INDEX, {
      size,
      from,
      query: { term: { status: 'active' } },
      _source: ['doc_id', 'content', 'summary', 'embedding', 'promoted_at', 'source_user'],
    })
    const hits = res.hits
    for (const h of hits) out.push(h.source as unknown as TeamDoc)
    from += hits.length
    if (hits.length < size) break
  }
  return out
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  const threshold = Number(args.threshold ?? '0.93')
  const topK = Number(args.topk ?? '4')
  if (!(threshold > 0 && threshold <= 1)) {
    console.error('--threshold 需要在 (0, 1] 之间')
    process.exit(2)
  }

  const docs = await fetchActive()
  const byId = new Map(docs.map((d) => [d.doc_id, d]))
  const client = clientFor('xqh')
  console.log(`扫描 ${docs.length} 条 active 团队条目，阈值 ${threshold.toFixed(2)}`)

  const pairs = new Map<string, number>()
  for (const d of docs) {
    if (!Array.isArray(d.embedding) || d.embedding.length !== DIMS) continue
    const res = await client.search(
      TEAM_INDEX,
      knnBody(d.embedding, DIMS, { status: 'active' }, topK),
    )
    for (const h of res.hits) {
      const other = (h.source as { doc_id?: string }).doc_id ?? h.id
      if (other === d.doc_id) continue
      const key = [d.doc_id, other].sort().join('|')
      const prev = pairs.get(key) ?? 0
      if (h.score > prev) pairs.set(key, h.score)
    }
  }

  const out: DupPair[] = []
  for (const [key, score] of pairs) {
    if (score < threshold) continue
    const [a, b] = key.split('|')
    const da = byId.get(a)
    const db = byId.get(b)
    if (!da || !db) continue
    const la = (da.content ?? '').length
    const lb = (db.content ?? '').length
    const keep = la >= lb ? da : db
    const drop = la >= lb ? db : da
    out.push({
      score: Number(score.toFixed(4)),
      keep: keep.doc_id,
      drop: drop.doc_id,
      keepLen: Math.max(la, lb),
      dropLen: Math.min(la, lb),
      summary: (keep.summary ?? keep.content ?? '').slice(0, 60),
    })
  }
  out.sort((x, y) => y.score - x.score)

  if (out.length === 0) {
    console.log('没有达到阈值的重复。')
  } else {
    console.log(`发现 ${out.length} 对：`)
    for (const p of out) {
      console.log(
        `  ${p.score.toFixed(4)}  keep=${p.keep.slice(0, 8)}(${p.keepLen})  drop=${p.drop.slice(0, 8)}(${p.dropLen})  ${p.summary}`,
      )
    }
  }

  const jsonPath = args.json
  if (jsonPath) {
    writeFileSync(jsonPath, JSON.stringify(out, null, 1))
    console.log(`已写入 ${jsonPath}`)
  }
  process.exit(out.length === 0 ? 0 : 1)
}

main().catch((err) => {
  console.error(err instanceof Error ? (err.stack ?? err.message) : String(err))
  process.exit(2)
})
