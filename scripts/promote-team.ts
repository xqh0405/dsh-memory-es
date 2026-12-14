/**
 * 批量晋升：把筛过的「团队通用」候选从个人库推进 team_knowledge。
 *
 * 走正门而非裸写：团队文档的 topic_key / content_sha256 / embedding / importance 等
 * 全部从个人库原条目继承（同源才可溯源），source_memory_id 指回原条目，
 * 写完回写个人库 promote_state='promoted' —— 与历史 268 条的形态一致（review_state=auto，
 * 检索过滤只认 auto/approved）。
 *
 * 一次 kNN 两用：对 team_knowledge 查邻居 → cos≥0.85 判重跳过；[0.55,0.85) 直接当边写入
 * （新条目尚未入库，结果里必然没有自己，无需 exclude）。
 *
 * 用法：
 *   node scripts/promote-team.ts --file cand-team-merged.json [--dry]
 *   候选格式：{ memories: [{ ...原 cand 字段, source_user: "xqh", source_id: "个人库完整id" }] }
 *   凭据：环境变量 MEM_USERNAME/MEM_PASSWORD 优先，其次 .chat-inspect/creds/<source_user>.env
 */
import { readFileSync } from 'node:fs'

import { pickNeighbors } from '../src/edges.ts'
import type { Edge } from '../src/edges.ts'
import { findTextDuplicate, type TextNeighbor } from './lib/dedupe.ts'
import { promotionAuditEntry } from './lib/audit-events.ts'
import { writeAudit } from '../consolidate/audit.ts'
import { clientFor } from './lib/es-creds.ts'
import { knnBody } from '../src/es/dsl.ts'

const TEAM_INDEX = 'team_knowledge'
const PERSONAL_PREFIX = 'personal_memory_'
// 审计流水索引：与 consolidate/cli.ts 同源（可用 MEM_AUDIT_INDEX 覆盖，容器里的键名一致）
const AUDIT_INDEX = process.env.MEM_AUDIT_INDEX ?? 'memory_audit'
const DIMS = 1024
// 与 src/config.ts 的 edges 默认值对齐
const EDGE_CFG = { topK: 5, minScore: 0.55, maxScore: 0.85 } as const
// 团队库判重带：与 memory_promote 的 maxScore 同源
const DUP_SCORE = 0.85
// 字面复核阈值（字符 bigram dice）：≥ 视为真重复；实测主题相近但内容新的一对仅 0.12
const DUP_TEXT_SIM = 0.45

/** 字符 bigram dice 相似度与判重判定已抽到 ./lib/dedupe.ts（可单测） */

/**
 * 规则版确定性摘要（19.3 第 3 步）：取正文首句，最长 80 字，**不调 LLM**。
 *
 * 为什么必须有兜底：历史候选在蒸馏时大多没产出 summary（`Candidate.summary` 是可选），
 * 而团队文档的 `summary` 若恒为空，阶段 25 的「回填」和 19.4 的「三字段非空」都无从谈起。
 * 代价是零（纯字符串处理），对检索的价值与 LLM 摘要在同一量级——
 * 它只是让 `summary^1.5` 那一档有东西可打。
 */
function deterministicSummary(text: string, max = 80): string {
  const trimmed = text.trim()
  if (trimmed === '') return ''
  const brk = trimmed.search(/[。！？\n]/)
  // 末尾 trim：换行属于分句符，但不该进摘要正文
  const sentence = (brk >= 0 ? trimmed.slice(0, brk + 1) : trimmed).trim()
  return sentence.length <= max ? sentence : `${sentence.slice(0, max - 1)}…`
}

interface Candidate {
  content: string
  content_exact?: string
  memory_type?: string
  importance?: string
  domain?: string
  summary?: string
  semantic_keywords?: string[]
  source_user: string
  /** 个人库完整 memory_id（溯源用） */
  source_id: string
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

// 凭据与客户端已抽到 ./lib/es-creds.ts（环境变量优先，文件兜底）

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  const file = args.file ?? ''
  const dry = args.dry !== undefined
  if (!file) {
    console.error('用法: node scripts/promote-team.ts --file <merged.json> [--dry]')
    process.exit(2)
  }

  const parsed = JSON.parse(readFileSync(file, 'utf8'))
  const list: Candidate[] = Array.isArray(parsed) ? parsed : parsed.memories
  if (!Array.isArray(list)) throw new Error('候选文件必须是数组或 {memories:[...]}')

  // 团队库读写固定用 xqh 身份：mem_team_write 只授给了 xqh，
  // 其他成员的凭据读团队库可以（mem_team_read 全员有）、写必 403。
  // 个人库侧仍按 source_user 各用各的账号（mem_personal_rw_<uid> 只精确到自己索引）。
  const teamClient = clientFor('xqh')

  let promoted = 0
  let skippedDup = 0
  let skippedAlready = 0
  let skippedNoSource = 0
  let failed = 0
  let auditFailed = 0

  for (const [i, c] of list.entries()) {
    const tag = `#${i}[${c.source_user}/${(c.source_id ?? '').slice(0, 8)}]`
    try {
      if (!c.source_id || !c.source_user) {
        console.log(`  -   ${tag} 缺 source_id/source_user，跳过`)
        skippedNoSource++
        continue
      }
      const personal = clientFor(c.source_user)
      const pIndex = `${PERSONAL_PREFIX}${c.source_user}`

      // 1. 读个人库原条目：继承 topic_key / sha / embedding / created_at
      const orig = await personal.get(pIndex, c.source_id)
      const o = orig.source as {
        topic_key?: string
        content_sha256?: string
        embedding?: number[]
        created_at?: string
        content?: string
        content_exact?: string
        status?: string
        promote_state?: string
      }
      if (o.status !== 'active') {
        console.log(`  -   ${tag} 原条目 status=${o.status}，跳过`)
        skippedNoSource++
        continue
      }
      // 第一层防重复：已晋升过的直接跳过（团队库侧 kNN+字面判重是第二层兜底）
      if (o.promote_state === 'promoted') {
        console.log(`  -   ${tag} promote_state=promoted，已晋升过，跳过`)
        skippedAlready++
        continue
      }
      if (!Array.isArray(o.embedding) || o.embedding.length !== DIMS) {
        console.log(`  x   ${tag} 原条目无有效向量，无法判重/建边`)
        failed++
        continue
      }
      const content = c.content ?? String(o.content ?? '')

      // 2. 一次 kNN：对团队库判重 + 拿建边候选
      const probe = Math.max(EDGE_CFG.topK * 3, EDGE_CFG.topK)
      const neighbors = await teamClient.search(TEAM_INDEX, knnBody(o.embedding, DIMS, { status: 'active' }, probe))
      const scored = neighbors.hits.map((h) => ({
        id: typeof (h.source as { memory_id?: string }).memory_id === 'string'
          ? ((h.source as { memory_id: string }).memory_id)
          : h.id,
        score: h.score,
      }))
      const best = scored.reduce((m, s) => Math.max(m, s.score), 0)
      if (best >= DUP_SCORE) {
        // 主题相近 ≠ 内容重复：向量把同项目同主题的增量事实也判到 0.85+
        // （实测 cos=0.904 的一对，字面相似仅 0.12）。二次字面复核（字符 bigram dice）：
        // 真重复必然字面也像（≥0.45）；字面低 = 主题相近但内容全新 → 放行。
        // 2026-11-23：遍历**所有**分数达标的邻居再判字面，不再只看最高分那条——
        // 最高分邻居可能恰好是「同主题的新内容」，真重复排在第二、三位会被漏掉。
        const nearList: TextNeighbor[] = []
        for (const near of scored) {
          if (near.score < DUP_SCORE) continue
          const nearDoc = await teamClient.get(TEAM_INDEX, near.id).catch(() => null)
          nearList.push({
            id: near.id,
            score: near.score,
            content: String((nearDoc?.source as { content?: string })?.content ?? ''),
          })
        }
        const dupHit = findTextDuplicate(nearList, content, DUP_TEXT_SIM)
        if (dupHit) {
          console.log(`  ~   ${tag} 真重复：cos=${dupHit.score.toFixed(3)} vs ${dupHit.id.slice(0, 8)}，跳过`)
          skippedDup++
          continue
        }
        console.log(`  +?  ${tag} 主题相近但内容新：cos=${best.toFixed(3)}（复核 ${nearList.length} 条邻居），放行`)
      }
      const edges: Edge[] = pickNeighbors(scored, {
        minScore: EDGE_CFG.minScore,
        maxScore: EDGE_CFG.maxScore,
        topK: EDGE_CFG.topK,
      })

      if (dry) {
        console.log(`  dry ${tag} 可晋升（最高相似 ${best.toFixed(3)}，将带 ${edges.length} 条边）`)
        promoted++
        continue
      }

      // 3. 构造团队文档（字段与 team_knowledge strict mapping 对齐，全部同源继承）
      const now = new Date().toISOString()
      const docId = crypto.randomUUID()
      const doc = {
        doc_id: docId,
        content,
        content_exact: c.content_exact ?? String(o.content_exact ?? content),
        content_sha256: o.content_sha256 ?? '',
        memory_type: c.memory_type ?? 'fact',
        domain: c.domain ?? 'general',
        topic_key: o.topic_key ?? `${c.domain ?? 'general'}:${docId.slice(0, 16).replace(/-/g, '')}`,
        importance: c.importance ?? 'normal',
        // summary 必须有值：候选带了就用，没带就确定性兜底（见 deterministicSummary）。
        summary: (c.summary ?? deterministicSummary(content)),
        ...(Array.isArray(c.semantic_keywords) && c.semantic_keywords.length > 0
          ? { semantic_keywords: c.semantic_keywords.join(' ') }
          : {}),
        source_user: c.source_user,
        source_memory_id: c.source_id,
        source_created_at: o.created_at ?? now,
        promoted_at: now,
        updated_at: now,
        status: 'active',
        review_state: 'auto',
        embedding: o.embedding,
        related: edges,
      }
      await teamClient.index(TEAM_INDEX, doc, { id: docId, refresh: 'wait_for' })

      // 4. 回写个人库 promote_state
      await personal.update(pIndex, c.source_id, { promote_state: 'promoted', updated_at: now }, { refresh: 'wait_for' })

      // 5. 审计：一条晋升一条流水（团队库索引写成功、个人库状态也回写成功才记）。
      //    失败/跳过在上面各分支已 continue，永远不会走到这里，所以不会把失败记成成功。
      //    writeAudit 内部吞异常并打日志（见 consolidate/audit.ts 文件头），这里只统计失败数。
      const audited = await writeAudit(
        { client: teamClient, index: AUDIT_INDEX },
        promotionAuditEntry({
          actorUser: c.source_user,
          memoryId: c.source_id,
          teamDocId: docId,
          at: new Date(now),
          reason: 'promote-team',
          note: `candidate file: ${file}`,
        }),
      )
      if (!audited) auditFailed++

      promoted++
      console.log(`  +   ${tag} 已晋升 team_knowledge/${docId.slice(0, 8)}（边 ${edges.length}，相似 ${best.toFixed(3)}）`)
    } catch (err) {
      failed++
      console.error(`  x   ${tag} ${String(err instanceof Error ? err.message : err).slice(0, 220)}`)
    }
  }

  console.log(`done: promoted=${promoted} skippedAlready=${skippedAlready} skippedDup=${skippedDup} skippedNoSource=${skippedNoSource} failed=${failed} auditFailed=${auditFailed}${dry ? '（dry-run）' : ''}`)
}

main().catch((err) => {
  console.error(err instanceof Error ? (err.stack ?? err.message) : String(err))
  process.exit(1)
})
