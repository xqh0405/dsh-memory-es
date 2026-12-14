#!/usr/bin/env node
/**
 * 批量落库 + 审计（整理作业用的一次性写入器，别再手拼 curl _bulk）。
 *
 * 用法：
 *   node scripts/bulk-apply.ts --file /tmp/team-domain.ndjson                    # 真写 + 每条一条审计
 *   node scripts/bulk-apply.ts --file x.ndjson --dry                             # 只打印将写什么
 *   node scripts/bulk-apply.ts --file x.ndjson --index team_knowledge \
 *        --actor curation-20261211 --reason "L2 domain 归一"
 *
 * 输入：每行一个动作（不是 ES 原生 _bulk 格式，刻意简化——原生格式里 action 行与 doc 行
 * 分成两行，写错一行错位到底，且没有任何地方能挂"这条动作的审计理由"）：
 *   {"op":"update","id":"<doc_id>","doc":{...}}
 *   {"op":"index","id":"<doc_id>","doc":{...}}
 *   {"op":"delete","id":"<doc_id>"}
 *   {"op":"update","id":"...","doc":{...},"audit":{"event":"merged","reason":"..."}}   # 可选覆盖
 *
 * 事件推导见 scripts/lib/audit-events.ts：superseded+merged_into→merged、
 * superseded→withdrawn、delete→withdrawn、其余→updated。想记成别的就显式给 audit.event。
 *
 * 行内 _index 必须与 `--index` 一致（缺了或不一致直接报错，见 lib 注释 B1）。
 * 凭据：MEM_USERNAME / MEM_PASSWORD（scripts/lib/es-creds.ts），索引名默认 team_knowledge，
 * 审计索引默认 memory_audit（可用 MEM_AUDIT_INDEX 覆盖）。
 *
 * 退出码：0 全部成功；1 有失败（失败明细打印在 stderr，且不写审计）；2 参数/文件错误。
 *
 * @module dsh-memory-es/scripts/bulk-apply
 */

import { readFileSync } from 'node:fs'

import { clientFor } from './lib/es-creds.ts'
import { applyBulk, assertAuditIndexDistinct, parseBulkNdjson } from './lib/bulk-apply.ts'

const AUDIT_INDEX = process.env.MEM_AUDIT_INDEX ?? 'memory_audit'

function parseArgs(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {}
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (!a.startsWith('--')) continue
    const next = argv[i + 1]
    if (next !== undefined && !next.startsWith('--')) {
      out[a.slice(2)] = next
      i += 1
    } else {
      out[a.slice(2)] = 'true'
    }
  }
  return out
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  const file = args.file ?? ''
  if (file === '') {
    console.error('用法: node scripts/bulk-apply.ts --file <ndjson> [--index team_knowledge] [--actor X] [--reason Y] [--dry]')
    process.exit(2)
  }
  // 目标索引先定下来：解析器要拿它逐行校验行内 _index（B1），
  // 没传 --index 时沿用默认 team_knowledge —— 也就是说行内写了别的索引同样会报错，
  // 不存在"没传就不校验"的路径。
  const index = args.index ?? 'team_knowledge'
  try {
    assertAuditIndexDistinct(index, AUDIT_INDEX)
  } catch (err) {
    console.error(`✗ ${String(err instanceof Error ? err.message : err)}`)
    process.exit(2)
  }

  let actions
  try {
    actions = parseBulkNdjson(readFileSync(file, 'utf8'), index)
  } catch (err) {
    console.error(`✗ 解析失败：${String(err instanceof Error ? err.message : err)}`)
    process.exit(2)
  }
  if (actions.length === 0) {
    console.error('✗ 文件里没有动作')
    process.exit(2)
  }

  const actor = args.actor ?? `bulk-apply:${process.env.MEM_USER_ID ?? 'unknown'}`
  const dryRun = args.dry !== undefined
  const client = clientFor('xqh')
  const log = (event: Record<string, unknown>): void => {
    console.log(JSON.stringify(event))
  }

  console.log(`模式：${dryRun ? 'DRY-RUN（不写库、不写审计）' : 'APPLY'} | 索引 ${index} | 动作 ${actions.length} | actor ${actor}`)
  const result = await applyBulk(
    { client, audit: { client, index: AUDIT_INDEX, log } },
    actions,
    { index, actor, ...(args.reason === undefined ? {} : { reason: args.reason }), ...(dryRun ? { dryRun: true } : {}) },
  )
  console.log(
    dryRun
      ? `dry-run：${actions.length} 条动作，未写库、未写审计`
      : `done: applied=${result.applied} audited=${result.audited} auditFailed=${result.auditFailed} failed=${result.failed.length}`,
  )
  for (const f of result.failed) console.error(`  x ${f.op} ${f.id} ${f.error}`)
  if (result.failed.length > 0) process.exit(1)
}

main().catch((err) => {
  console.error(err instanceof Error ? (err.stack ?? err.message) : String(err))
  process.exit(1)
})
