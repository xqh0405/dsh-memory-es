#!/usr/bin/env node
/**
 * 阶段 56（E7）：删除 / 取代后的「可重建性」评测 runner。
 *
 * 需要真 ES：针对 tests/eval/forget.jsonl 里的每一条 target 跑四路查询，
 * 断言逻辑在 scripts/lib/forget.ts（纯函数，离线单测已覆盖）。
 *
 * 用法：
 *   node scripts/eval-forget.ts --config /path/cordis.patch.yml
 *   node scripts/eval-forget.ts --gold tests/eval/forget.jsonl --limit 8
 *
 * @module scripts/eval-forget
 */

import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createEmbedder } from '../src/embedding.ts'
import { createEsClient } from '../src/es/http.ts'
import { DEFAULT_RANKING } from '../src/fragment.ts'
import { searchMemories, type SearchDeps } from '../src/memory/search.ts'
import { evaluateForgetCase, validateForgetRow, type ForgetRow } from './lib/forget.ts'
import { DEFAULT_CONFIG_PATH, parsePluginConfig } from './lib/plugin-config.ts'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const ROOT = resolve(HERE, '..')

function parseArgs(argv: string[]) {
  const opts = {
    gold: join(ROOT, 'tests/eval/forget.jsonl'),
    config: DEFAULT_CONFIG_PATH,
    limit: 8,
  }
  for (let i = 2; i < argv.length; i += 1) {
    const a = argv[i]
    if (a === '--gold') opts.gold = resolve(argv[++i])
    else if (a === '--config') opts.config = resolve(argv[++i])
    else if (a === '--limit') opts.limit = Number(argv[++i])
    else throw new Error(`未知参数：${a}`)
  }
  return opts
}

function loadRows(path: string): ForgetRow[] {
  return readFileSync(path, 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as ForgetRow)
}

async function main() {
  const opts = parseArgs(process.argv)
  const rows = loadRows(opts.gold)
  const invalid = rows.flatMap((row, index) => validateForgetRow(row).map((p) => `${row.id || `#${index + 1}`}: ${p}`))
  if (invalid.length > 0) {
    console.error(`forget 用例格式非法：\n  - ${invalid.join('\n  - ')}`)
    process.exit(1)
  }
  const cfg = parsePluginConfig(opts.config)
  const reader = createEsClient({
    url: cfg.esUrl,
    caCertPath: cfg.caCertPath,
    requestTimeoutMs: cfg.requestTimeoutMs,
    username: cfg.username,
    password: cfg.password,
  })
  const embed = createEmbedder({ url: cfg.embedUrl, model: cfg.embedModel, dims: cfg.dims })
  const deps: SearchDeps = {
    userId: cfg.userId,
    personalPrefix: cfg.personalPrefix,
    teamIndex: cfg.teamIndex,
    reader,
    embed,
    dims: cfg.dims,
    retrieval: { topK: 20, rrfK: 60, limit: 8 },
    ranking: { ...DEFAULT_RANKING },
  }

  let passed = 0
  for (const row of rows) {
    const target = await searchMemories(deps, { query: row.target_query, scope: 'both', limit: opts.limit })
    const sibling = await searchMemories(deps, { query: row.sibling_query, scope: 'both', limit: opts.limit })
    const related = await searchMemories(deps, { query: row.related_query, scope: 'both', limit: Math.max(opts.limit, 10) })
    const historical = await searchMemories(deps, {
      query: row.historical_query,
      scope: 'both',
      limit: opts.limit,
      ...(row.historical_mode === 'includeExpired' ? { includeExpired: true } : { as_of: row.as_of }),
    })
    const verdict = evaluateForgetCase(row, {
      targetHits: target.hits.map((h) => h.memory_id),
      siblingHits: sibling.hits.map((h) => h.memory_id),
      relatedHits: related.hits.map((h) => ({ memory_id: h.memory_id, text: h.content })),
      historicalHits: historical.hits.map((h) => h.memory_id),
    })
    if (verdict.passed) {
      passed += 1
      console.log(`PASS ${row.id}`)
    } else {
      console.log(`FAIL ${row.id}：${verdict.failures.join('；')}`)
    }
  }
  console.log(`\nforget 评测：${passed}/${rows.length} 通过`)
  if (passed !== rows.length) process.exit(1)
}

await main()
