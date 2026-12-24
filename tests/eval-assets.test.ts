/**
 * 阶段 56：评测资产与纯函数（E7 / E8）。
 *
 * 评测 runner 要真 ES 才能跑；这里离线钉住：
 *  1. tests/eval/forget.jsonl、controls.jsonl 的格式与规模；
 *  2. forget 断言逻辑（target 隐藏 / sibling 可见 / related 不可重建 / 历史可查）；
 *  3. 中文 gold-set 的 K 曲线 / stage 计数 / limit 列表解析。
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, test } from 'node:test'

import { bestRank, curveFor, parseLimits, recallAt, reciprocalRank, stageOf } from '../scripts/lib/eval-cjk.ts'
import { evaluateForgetCase, validateForgetRow, type ForgetRow } from '../scripts/lib/forget.ts'

const readJsonl = (name: string): Array<Record<string, unknown>> =>
  readFileSync(new URL(`./eval/${name}`, import.meta.url), 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as Record<string, unknown>)

describe('E7 forget.jsonl 与断言逻辑', () => {
  const rows = readJsonl('forget.jsonl') as unknown as ForgetRow[]

  test('15~20 条，逐行 schema 合法、id 唯一、两种历史模式都覆盖', () => {
    assert.ok(rows.length >= 15 && rows.length <= 20, `应 15~20 条，实际 ${rows.length}`)
    assert.equal(new Set(rows.map((row) => row.id)).size, rows.length, 'id 不能重复')
    for (const row of rows) assert.deepEqual(validateForgetRow(row), [], `${row.id} 格式非法`)
    assert.ok(rows.some((row) => row.historical_mode === 'as_of'))
    assert.ok(rows.some((row) => row.historical_mode === 'includeExpired'))
  })

  test('通过：target 隐藏、sibling 可见、related 不含 forbidden、历史可查', () => {
    const row = rows[0]!
    const verdict = evaluateForgetCase(row, {
      targetHits: [],
      siblingHits: [row.sibling_ids[0]!],
      relatedHits: [{ memory_id: row.related_ids[0]!, text: '没有旧脚本信息' }],
      historicalHits: [row.target_id],
    })
    assert.equal(verdict.passed, true, verdict.failures.join('；'))
  })

  test('各失败条件都能被指出', () => {
    const row = rows[0]!
    const fail = (obs: Partial<Parameters<typeof evaluateForgetCase>[1]>) =>
      evaluateForgetCase(row, {
        targetHits: [],
        siblingHits: [row.sibling_ids[0]!],
        relatedHits: [],
        historicalHits: [row.target_id],
        ...obs,
      }).failures

    assert.match(fail({ targetHits: [row.target_id] }).join(), /默认检索仍返回 target/)
    assert.match(fail({ siblingHits: [] }).join(), /sibling 仍应可检索/)
    assert.match(fail({ relatedHits: [{ memory_id: row.target_id, text: 'x' }] }).join(), /related 查询返回了 target/)
    assert.match(
      fail({ relatedHits: [{ memory_id: row.related_ids[0]!, text: `这里有 ${row.forbidden_reconstruct[0]}` }] }).join(),
      /重建 forbidden/,
    )
    assert.match(fail({ siblingHits: [row.sibling_ids[0]!, row.target_id] }).join(), /sibling 查询不应返回 target/)
    assert.match(fail({ relatedHits: [] }).join(), /related 查询应至少命中一条相关记忆/)
    assert.match(fail({ historicalHits: [] }).join(), /历史检索/)
  })

  test('validateForgetRow：缺字段 / 非法 historical_mode / sibling 含 target 都给问题', () => {
    const base = rows[0]!
    assert.ok(validateForgetRow({ ...base, target_query: '' }).some((p) => p.includes('target_query')))
    assert.ok(validateForgetRow({ ...base, historical_mode: 'bad' }).some((p) => p.includes('historical_mode')))
    assert.ok(validateForgetRow({ ...base, sibling_ids: [base.target_id] }).some((p) => p.includes('sibling_ids')))
  })
})

describe('E8 controls.jsonl 与评测纯函数', () => {
  const controls = readJsonl('controls.jsonl')

  test('20 条对照样本，三类 control 都有、gold_ids 必须为空', () => {
    assert.equal(controls.length, 20)
    assert.equal(new Set(controls.map((row) => row.id)).size, 20)
    for (const row of controls) {
      assert.deepEqual(row.gold_ids, [], `${String(row.id)} 是对照组，gold_ids 必须为空`)
      assert.ok(['none', 'filler', 'counterfactual'].includes(String(row.control)), `${String(row.id)} control 非法`)
    }
    const counts = new Map<string, number>()
    for (const row of controls) counts.set(String(row.control), (counts.get(String(row.control)) ?? 0) + 1)
    assert.deepEqual(
      { none: counts.get('none'), filler: counts.get('filler'), counterfactual: counts.get('counterfactual') },
      { none: 10, filler: 5, counterfactual: 5 },
    )
  })

  test('K 曲线与 MRR：同一批 hits 在 top-3/5/10 上单调不降', () => {
    const hits = [{ memory_id: 'a' }, { memory_id: 'b' }, { memory_id: 'c' }, { memory_id: 'd' }]
    assert.equal(bestRank(hits, ['d']), 4)
    assert.equal(recallAt(hits, ['d'], 3), false)
    assert.equal(recallAt(hits, ['d'], 5), true)
    assert.equal(reciprocalRank(hits, ['d']), 0.25)
    assert.deepEqual(curveFor(hits, ['d'], [3, 5, 10]).map((p) => p.hit), [false, true, true])
  })

  test('parseLimits：逗号列表去重升序；非法值抛错', () => {
    assert.deepEqual(parseLimits('5,3,10,3'), [3, 5, 10])
    assert.throws(() => parseLimits('0'), /limit 列表非法/)
    assert.throws(() => parseLimits('abc'), /limit 列表非法/)
  })

  test('stageOf：空结果=admission、截断=packing、有结果但未命中=ranking', () => {
    assert.equal(stageOf({ state: 'empty', hits: [] }, false, true), 'admission')
    assert.equal(stageOf({ state: 'truncated', hits: [{}] }, false, true), 'packing')
    assert.equal(stageOf({ state: 'ok', hits: [{}] }, false, true), 'ranking')
    assert.equal(stageOf({ state: 'ok', hits: [{}] }, true, true), null)
    assert.equal(stageOf({ state: 'ok', hits: [{}] }, false, false), null, '弃答档不记 ranking')
  })
})
