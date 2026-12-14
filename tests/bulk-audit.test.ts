/**
 * 批量写入的审计缺口修复（2026-12-11 整理 483→524 后 `memory_audit` 当天 0 事件）。
 *
 * 这里证明三件事，缺一条这个修复就不成立：
 *  1. 每条**成功**的写入都会落一条审计，且字段能回答「谁/何时/哪条个人→哪条团队」；
 *  2. **失败的动作不写审计**（不能把没写成的记成写过），dry-run 一条都不写；
 *  3. 审计自身失败**不阻断**主写入（沿用 consolidate/audit.ts 的既有纪律），但要计数。
 */

import assert from 'node:assert/strict'
import { describe, test } from 'node:test'

import { bulkAuditEntry, deriveBulkEvent, promotionAuditEntry } from '../scripts/lib/audit-events.ts'
import { applyBulk, assertAuditIndexDistinct, parseBulkNdjson } from '../scripts/lib/bulk-apply.ts'

const NOW = new Date('2026-12-11T14:30:00.000Z')

interface FakeRecorder {
  writes: Array<{ op: string; index: string; id: string; doc?: Record<string, unknown> }>
  audits: Array<{ index: string; doc: Record<string, unknown> }>
  failIds: Set<string>
  auditFails: boolean
}

function makeDeps(rec: FakeRecorder) {
  const client = {
    index: async (index: string, doc: Record<string, unknown>, options?: { id?: string }) => {
      const id = options?.id ?? String(doc.doc_id ?? '')
      rec.writes.push({ op: 'index', index, id, doc })
      return { id, result: 'created', status: 201 }
    },
    update: async (index: string, id: string, doc: Record<string, unknown>) => {
      if (rec.failIds.has(id)) throw new Error(`boom:${id}`)
      rec.writes.push({ op: 'update', index, id, doc })
      return { id, result: 'updated', status: 200 }
    },
    delete: async (index: string, id: string) => {
      rec.writes.push({ op: 'delete', index, id })
      return { id, result: 'deleted', status: 200 }
    },
  }
  const audit = {
    index: 'memory_audit',
    client: {
      index: async (index: string, doc: Record<string, unknown>) => {
        if (rec.auditFails) throw new Error('audit down')
        rec.audits.push({ index, doc })
        return { id: 'a', result: 'created', status: 201 }
      },
    },
  }
  return { client, audit, now: () => NOW }
}

describe('deriveBulkEvent：只认三种已有语义，其余记 updated', () => {
  test('superseded + merged_into → merged', () => {
    assert.equal(deriveBulkEvent({ op: 'update', id: 'd1', doc: { status: 'superseded', merged_into: 'k1' } }), 'merged')
  })
  test('superseded 无 merged_into → withdrawn', () => {
    assert.equal(deriveBulkEvent({ op: 'update', id: 'd1', doc: { status: 'superseded' } }), 'withdrawn')
  })
  test('改元数据（domain/topic_key）→ updated', () => {
    assert.equal(deriveBulkEvent({ op: 'update', id: 'd1', doc: { domain: 'ops' } }), 'updated')
  })
  test('delete → withdrawn', () => {
    assert.equal(deriveBulkEvent({ op: 'delete', id: 'd1' }), 'withdrawn')
  })
  test('显式 audit.event 覆盖推导', () => {
    assert.equal(
      deriveBulkEvent({ op: 'update', id: 'd1', doc: { domain: 'ops' }, audit: { event: 'merged' } }),
      'merged',
    )
  })
})

describe('审计条目字段：能回答 谁/何时/哪条', () => {
  test('晋升条目带 memory_id 与 team_doc_id，actor 带来源用户', () => {
    const e = promotionAuditEntry({
      actorUser: 'xqh',
      memoryId: 'm-1',
      teamDocId: 't-1',
      at: NOW,
      reason: 'promote-team',
      note: 'candidate file: /tmp/cand.json',
    })
    assert.equal(e.event, 'promoted')
    assert.equal(e.actor, 'promote-team:xqh')
    assert.equal(e.subject_type, 'team_doc')
    assert.equal(e.subject_id, 't-1')
    assert.equal(e.memory_id, 'm-1')
    assert.equal(e.team_doc_id, 't-1')
    assert.equal(e.from_state, 'none')
    assert.equal(e.to_state, 'auto')
    assert.equal(e.at.toISOString(), NOW.toISOString())
  })

  test('bulk 条目按索引判定 subject_type，并带 to_state', () => {
    const e = bulkAuditEntry({
      action: { op: 'update', id: 'd1', doc: { status: 'superseded', merged_into: 'd2', source_memory_id: 'm1' } },
      index: 'team_knowledge',
      actor: 'curation',
      at: NOW,
      reason: 'L4',
    })
    assert.equal(e.event, 'merged')
    assert.equal(e.subject_type, 'team_doc')
    assert.equal(e.team_doc_id, 'd1')
    assert.equal(e.memory_id, 'm1')
    assert.equal(e.to_state, 'superseded')
    assert.equal(e.reason, 'L4')
  })
})

describe('applyBulk：成功写审计、失败不写、dry-run 全不写', () => {
  test('两条成功 → 两次写入 + 两条审计，事件与动作语义一致', async () => {
    const rec: FakeRecorder = { writes: [], audits: [], failIds: new Set(), auditFails: false }
    const result = await applyBulk(
      makeDeps(rec),
      [
        { op: 'update', id: 'd1', doc: { status: 'superseded', merged_into: 'k1' } },
        { op: 'update', id: 'd2', doc: { domain: 'ops' } },
      ],
      { index: 'team_knowledge', actor: 'curation-20261211', reason: 'M7/M2' },
    )
    assert.deepEqual(result, { applied: 2, audited: 2, auditFailed: 0, failed: [] })
    assert.equal(rec.writes.length, 2)
    assert.deepEqual(rec.audits.map((a) => a.doc.event), ['merged', 'updated'])
    assert.deepEqual(rec.audits.map((a) => a.doc.subject_id), ['d1', 'd2'])
    assert.ok(rec.audits.every((a) => a.index === 'memory_audit'))
    assert.ok(rec.audits.every((a) => a.doc.actor === 'curation-20261211'))
    assert.ok(rec.audits.every((a) => a.doc.at === NOW.toISOString()))
  })

  test('写入失败的那条不产生审计，其余继续', async () => {
    const rec: FakeRecorder = { writes: [], audits: [], failIds: new Set(['bad']), auditFails: false }
    const result = await applyBulk(
      makeDeps(rec),
      [
        { op: 'update', id: 'bad', doc: { domain: 'ops' } },
        { op: 'update', id: 'ok', doc: { domain: 'ops' } },
      ],
      { index: 'team_knowledge', actor: 'curation' },
    )
    assert.equal(result.applied, 1)
    assert.equal(result.audited, 1)
    assert.equal(result.failed.length, 1)
    assert.equal(result.failed[0]?.id, 'bad')
    // 失败的那条绝不出现在审计里
    assert.deepEqual(rec.audits.map((a) => a.doc.subject_id), ['ok'])
  })

  test('dry-run：零写入、零审计', async () => {
    const rec: FakeRecorder = { writes: [], audits: [], failIds: new Set(), auditFails: false }
    const result = await applyBulk(makeDeps(rec), [{ op: 'update', id: 'd1', doc: { domain: 'ops' } }], {
      index: 'team_knowledge',
      actor: 'curation',
      dryRun: true,
    })
    assert.equal(result.applied, 0)
    assert.equal(result.audited, 0)
    assert.equal(rec.writes.length, 0)
    assert.equal(rec.audits.length, 0)
  })

  test('审计写失败不阻断主写入，但计入 auditFailed', async () => {
    const rec: FakeRecorder = { writes: [], audits: [], failIds: new Set(), auditFails: true }
    const logs: Array<Record<string, unknown>> = []
    const deps = makeDeps(rec)
    const result = await applyBulk(
      { ...deps, audit: { ...deps.audit, log: (e: Record<string, unknown>) => logs.push(e) } },
      [{ op: 'update', id: 'd1', doc: { domain: 'ops' } }],
      { index: 'team_knowledge', actor: 'curation' },
    )
    assert.equal(result.applied, 1)
    assert.equal(result.audited, 0)
    assert.equal(result.auditFailed, 1)
    assert.equal(rec.writes.length, 1)
    assert.equal(logs[0]?.event, 'audit_write_failed')
  })
})

describe('parseBulkNdjson：坏行宁可失败，不静默跳过', () => {
  test('解析三种动作 + 可选 audit 覆盖', () => {
    const text = [
      '{"op":"update","id":"d1","doc":{"domain":"ops"}}',
      '{"op":"index","id":"d2","doc":{"doc_id":"d2"},"audit":{"event":"updated","reason":"x"}}',
      '{"op":"delete","id":"d3"}',
    ].join('\n')
    const actions = parseBulkNdjson(text, 'team_knowledge')
    assert.equal(actions.length, 3)
    assert.equal(actions[2]?.op, 'delete')
    assert.equal(actions[1]?.audit?.reason, 'x')
  })

  test('op 非法 / 缺 id / 缺 doc / 坏 JSON 都要报错', () => {
    assert.throws(() => parseBulkNdjson('{"op":"upsert","id":"d1","doc":{}}', 'team_knowledge'), /op 非法/)
    assert.throws(() => parseBulkNdjson('{"op":"update","doc":{}}', 'team_knowledge'), /缺 id/)
    assert.throws(() => parseBulkNdjson('{"op":"update","id":"d1"}', 'team_knowledge'), /缺 doc/)
    assert.throws(() => parseBulkNdjson('not-json', 'team_knowledge'), /不是合法 JSON/)
  })

  test('空行忽略', () => {
    assert.equal(parseBulkNdjson('\n{"op":"delete","id":"d1"}\n\n', 'team_knowledge').length, 1)
  })

  test('兼容 ES 原生 _bulk 归档（action 行 + payload 行）', () => {
    const text = [
      '{"update":{"_index":"team_knowledge","_id":"d1"}}',
      '{"doc":{"status":"superseded","merged_into":"d2"}}',
      '{"delete":{"_index":"team_knowledge","_id":"d3"}}',
      '{"index":{"_index":"team_knowledge","_id":"d4"}}',
      '{"doc_id":"d4","content":"x"}',
    ].join('\n')
    const actions = parseBulkNdjson(text, 'team_knowledge')
    assert.deepEqual(actions.map((a) => [a.op, a.id]), [
      ['update', 'd1'],
      ['delete', 'd3'],
      ['index', 'd4'],
    ])
    // update 的 payload 取 .doc；index 的 payload 就是文档本身
    assert.deepEqual(actions[0]?.doc, { status: 'superseded', merged_into: 'd2' })
    assert.deepEqual(actions[2]?.doc, { doc_id: 'd4', content: 'x' })
    // 原生 update + merged_into 依然推导成 merged
    assert.equal(deriveBulkEvent(actions[0]!), 'merged')
  })

  test('B1：原生 bulk 的行内 _index 必须等于 --index（不匹配就报错，带行号与两侧索引）', () => {
    const text = ['{"update":{"_index":"personal_memory_xqh","_id":"x1"}}', '{"doc":{"domain":"ops"}}'].join('\n')
    assert.throws(
      () => parseBulkNdjson(text, 'team_knowledge'),
      (err: unknown) => {
        const msg = String((err as Error).message)
        return msg.includes('第 1 行') && msg.includes('personal_memory_xqh') && msg.includes('team_knowledge')
      },
    )
  })

  test('B1：原生 bulk 缺 _index 也报错（无法校验时不写）', () => {
    assert.throws(
      () => parseBulkNdjson('{"update":{"_id":"x1"}}\n{"doc":{}}', 'team_knowledge'),
      /缺 _index/,
    )
  })

  test('B1：简化格式若写了 _index 同样要一致', () => {
    assert.throws(
      () => parseBulkNdjson('{"op":"update","id":"x1","doc":{},"_index":"personal_memory_xqh"}', 'team_knowledge'),
      /目标索引不一致/,
    )
    // 一致时放行
    assert.equal(
      parseBulkNdjson('{"op":"update","id":"x1","doc":{},"_index":"team_knowledge"}', 'team_knowledge').length,
      1,
    )
  })

  test('B1：expectedIndex 为空 → 直接拒绝', () => {
    assert.throws(() => parseBulkNdjson('{"op":"delete","id":"d1"}', ''), /expectedIndex 不能为空/)
  })

  test('S4：审计索引不得等于目标索引', () => {
    assert.throws(() => assertAuditIndexDistinct('memory_audit', 'memory_audit'), /审计索引与目标索引相同/)
    assert.doesNotThrow(() => assertAuditIndexDistinct('team_knowledge', 'memory_audit'))
  })

  test('原生 bulk 缺 _id / 缺 payload 行要报错', () => {
    assert.throws(
      () => parseBulkNdjson('{"update":{"_index":"team_knowledge"}}\n{"doc":{}}', 'team_knowledge'),
      /缺 _id/,
    )
    assert.throws(() => parseBulkNdjson('{"update":{"_index":"team_knowledge","_id":"d1"}}', 'team_knowledge'), /缺 payload 行/)
  })
})
