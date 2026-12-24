/**
 * `memory_update_status` / `memory_promote` 单测：假 ES + 真 `createEsClient`。
 *
 * 重点守四条：
 *  · supersede 是**双写**（旧文档下架 + 新文档回填 supersedes），且**先下架后回填**；
 *  · 任何写之前必须先确认两条文档都存在（不留指向空气的链）；
 *  · 归属不符（F3）与 404 都要在**写之前**拦掉；
 *  · promote 只置 candidate，绝不碰团队库；reason 只进日志、不进文档。
 */

import assert from 'node:assert/strict'
import { describe, test } from 'node:test'

import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'

import { createEsClient, EsError } from '../src/es/http.ts'
import { definePromoteTool, promoteMemory } from '../src/memory/promote.ts'
import { defineStatusTool, updateStatus } from '../src/memory/status.ts'
import { sendEsError, sendJson, startFakeEs, type FakeEs } from './helpers/fake-es.ts'

const NOW = new Date('2026-10-25T12:00:00.000Z')
const INDEX = 'personal_memory_xqh'

/** 文档库：id → source。get 命中它，update 把补丁合进去（顺带记录 patch 顺序）。 */
interface State {
  docs: Record<string, Record<string, unknown>>
  updates: Array<{ id: string; patch: Record<string, unknown> }>
  /** 让 ES 对 update 返回 noop（值本来就一样） */
  noop: boolean
  /**
   * 阶段 45：每个文档的假 `_seq_no`。
   *
   * get 返回它、update 写成功后自增；带 `if_seq_no` 且不一致时回 409——
   * 这样「读完之后被别人改过」的并发窗口可以在单测里稳定复现。
   */
  seqNos: Record<string, number>
  /** 每次 update 收到的 if_seq_no（null = 没带），用来断言「该带的时候真带了」 */
  ifSeqNos: Array<string | null>
}

async function startStateFake(
  initial: Record<string, Record<string, unknown>>,
  options: { noop?: boolean; bumpAfterGet?: boolean; failUpdate?: Record<string, 'conflict' | 'server'> } = {},
) {
  const state: State = { docs: { ...initial }, updates: [], noop: options.noop ?? false, seqNos: {}, ifSeqNos: [] }
  const fake = await startFakeEs((req, res) => {
    const [rawPath, query = ''] = req.path.split('?')
    const params = new URLSearchParams(query)
    const docGet = /^\/[^/]+\/_doc\/([^/?]+)/.exec(rawPath)
    const docUpdate = /^\/[^/]+\/_update\/([^/?]+)/.exec(rawPath)
    if (docGet) {
      const id = decodeURIComponent(docGet[1])
      const source = state.docs[id]
      if (!source) {
        sendJson(res, 404, { _index: INDEX, _id: id, found: false })
        return
      }
      const seqNo = state.seqNos[id] ?? 0
      sendJson(res, 200, {
        _index: INDEX,
        _id: id,
        found: true,
        _source: source,
        _seq_no: seqNo,
        _primary_term: 1,
      })
      // 模拟「读完之后、写之前被别人改了一版」：响应里给旧 seq_no，服务端状态已经前进
      if (options.bumpAfterGet) state.seqNos[id] = seqNo + 1
      return
    }
    if (docUpdate) {
      const id = decodeURIComponent(docUpdate[1])
      const injected = options.failUpdate?.[id]
      if (injected === 'conflict') {
        sendEsError(res, 409, 'version_conflict_engine_exception', `[${id}]: version conflict`)
        return
      }
      if (injected === 'server') {
        sendEsError(res, 500, 'internal_error', `[${id}]: injected failure`)
        return
      }
      // 乐观锁：只有带 if_seq_no 时才校验，没带就是普通覆盖（与旧行为一致）
      const conditional = params.get('if_seq_no')
      state.ifSeqNos.push(conditional)
      if (conditional !== null && Number(conditional) !== (state.seqNos[id] ?? 0)) {
        sendEsError(res, 409, 'version_conflict_engine_exception', `[${id}]: version conflict`)
        return
      }
      const patch = (JSON.parse(req.body) as { doc: Record<string, unknown> }).doc
      state.updates.push({ id, patch })
      const current = state.docs[id]
      if (!current) {
        sendEsError(res, 404, 'document_missing_exception', `[${id}]: document missing`)
        return
      }
      if (state.noop) {
        sendJson(res, 200, { _id: id, result: 'noop' })
        return
      }
      state.docs[id] = { ...current, ...patch }
      state.seqNos[id] = (state.seqNos[id] ?? 0) + 1
      sendJson(res, 200, { _id: id, result: 'updated' })
      return
    }
    sendJson(res, 404, { error: 'unknown path' })
  })
  const reader = createEsClient({ url: fake.url, username: 'mem-reader-xqh', password: 'pw-reader' })
  const writer = createEsClient({ url: fake.url, username: 'mem-writer', password: 'pw-writer' })
  return {
    fake,
    state,
    deps: {
      userId: 'xqh',
      personalPrefix: 'personal_memory_',
      reader,
      writer,
      now: () => NOW,
    },
  }
}

function doc(id: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    memory_id: id,
    user_id: 'xqh',
    content: `内容-${id}`,
    memory_type: 'fact',
    domain: 'lottery-cloud',
    privacy: 'normal',
    promote_state: 'none',
    status: 'active',
    content_sha256: `hash-${id}`,
    created_at: '2026-10-01T00:00:00.000Z',
    updated_at: '2026-10-01T00:00:00.000Z',
    ...extra,
  }
}

describe('updateStatus', () => {
  test('supersede：先下架旧文档，再给新文档回填 supersedes', async () => {
    const h = await startStateFake({ old: doc('old'), fresh: doc('fresh') })
    try {
      const result = await updateStatus(h.deps, {
        memory_id: 'old',
        action: 'supersede',
        replacement_memory_id: 'fresh',
        reason: '口径更新',
      })
      assert.equal(result.status, 'superseded')
      assert.equal(result.superseded_by, 'fresh')
      assert.equal(result.changed, true)
      assert.match(result.text, /替代版本 fresh/)

      assert.deepEqual(h.state.updates.map((item) => item.id), ['old', 'fresh'], '先旧后新')
      assert.deepEqual(h.state.updates[0].patch, {
        status: 'superseded',
        superseded_by: 'fresh',
        // 阶段 39：失效语义三字段（撤销而不是覆盖）
        valid_until: NOW.toISOString(),
        revoked_by: 'fresh',
        revoke_reason: '口径更新',
        // 阶段 13：失效原因留痕
        forget_reason: '口径更新',
        updated_at: NOW.toISOString(),
      })
      assert.deepEqual(h.state.updates[1].patch, {
        supersedes: 'old',
        updated_at: NOW.toISOString(),
      })
    } finally {
      await h.fake.close()
    }
  })

  test('supersede 缺 replacement → 抛错且零写入', async () => {
    const h = await startStateFake({ old: doc('old') })
    try {
      await assert.rejects(
        updateStatus(h.deps, { memory_id: 'old', action: 'supersede' }),
        /replacement_memory_id/,
      )
      assert.equal(h.state.updates.length, 0)
    } finally {
      await h.fake.close()
    }
  })

  test('supersede 指向不存在的替代版本 → 抛错且零写入（不留指向空气的链）', async () => {
    const h = await startStateFake({ old: doc('old') })
    try {
      await assert.rejects(
        updateStatus(h.deps, { memory_id: 'old', action: 'supersede', replacement_memory_id: 'ghost' }),
        /找不到记忆 ghost/,
      )
      assert.equal(h.state.updates.length, 0)
    } finally {
      await h.fake.close()
    }
  })

  test('替代版本是自己 → 抛错', async () => {
    const h = await startStateFake({ old: doc('old') })
    try {
      await assert.rejects(
        updateStatus(h.deps, { memory_id: 'old', action: 'supersede', replacement_memory_id: 'old' }),
        /不能是自己/,
      )
    } finally {
      await h.fake.close()
    }
  })

  test('expire：改 status + updated_at，并记下原因（阶段 13）', async () => {
    const h = await startStateFake({ a: doc('a') })
    try {
      const result = await updateStatus(h.deps, { memory_id: 'a', action: 'expire', reason: '过时了' })
      assert.equal(result.status, 'expired')
      assert.equal(result.superseded_by, '')
      assert.deepEqual(h.state.updates[0].patch, {
        status: 'expired',
        // 阶段 39：过期要留「从何时起失效」与原因
        valid_until: NOW.toISOString(),
        revoke_reason: '过时了',
        forget_reason: '过时了',
        updated_at: NOW.toISOString(),
      })
    } finally {
      await h.fake.close()
    }
  })

  test('archive：置 status=archived（移出检索，但不删除）', async () => {
    const h = await startStateFake({ a: doc('a') })
    try {
      const result = await updateStatus(h.deps, { memory_id: 'a', action: 'archive', reason: '不再需要' })
      assert.equal(result.status, 'archived')
      assert.match(result.text, /仍可按 id 查回/)
      assert.deepEqual(h.state.updates[0].patch, { status: 'archived', updated_at: NOW.toISOString() })
    } finally {
      await h.fake.close()
    }
  })

  test('restore：恢复为 active，并清掉 superseded_by（否则检索还是挡住它）', async () => {
    const h = await startStateFake({ a: doc('a', { status: 'superseded', superseded_by: 'newer' }) })
    try {
      const result = await updateStatus(h.deps, { memory_id: 'a', action: 'restore' })
      assert.equal(result.status, 'active')
      assert.equal(result.superseded_by, '')
      assert.deepEqual(h.state.updates[0].patch, {
        status: 'active',
        superseded_by: null,
        quarantine_reason: null,
        // 阶段 13：恢复时一并清失效原因
        forget_reason: null,
        // 阶段 39：不清这三格的话，恢复后仍会被 valid_until 挡在检索外
        valid_until: null,
        revoked_by: null,
        revoke_reason: null,
        updated_at: NOW.toISOString(),
      })
    } finally {
      await h.fake.close()
    }
  })

  test('restore 一条被隔离的记忆：原因必须一起清掉（否则面板还显示「隔离原因」）', async () => {
    const h = await startStateFake({
      a: doc('a', { status: 'quarantine', quarantine_reason: '疑似凭据（命中赋值式口令），已隔离待审' }),
    })
    try {
      const result = await updateStatus(h.deps, { memory_id: 'a', action: 'restore' })
      assert.equal(result.status, 'active')
      // 只改 status 不改原因 → 「已恢复但还挂着隔离理由」，审的人分不清是否恢复干净
      assert.equal(h.state.updates[0].patch.quarantine_reason, null)
    } finally {
      await h.fake.close()
    }
  })

  // 2026-11-10 审查 #16：隔离/归档期间 distill_state 被标 `skipped`，
  // 恢复后不重置的话，清扫只查 `distill_state=pending` → 这条**永远不再蒸馏、也永远补不回向量**。
  test('restore 一条 distill_state=skipped 的 → 重置回 pending，并在回执里说清', async () => {
    const h = await startStateFake({
      a: doc('a', { status: 'quarantine', distill_state: 'skipped', quarantine_reason: '命中赋值式凭证' }),
    })
    try {
      const result = await updateStatus(h.deps, { memory_id: 'a', action: 'restore' })
      assert.equal(h.state.updates[0].patch.distill_state, 'pending', '必须重新排队，否则永不蒸馏')
      assert.match(result.text, /重新排队蒸馏/, '回执要说清它会回到蒸馏队列')
      assert.equal(result.status, 'active')
    } finally {
      await h.fake.close()
    }
  })

  test('restore 一条 distill_state=done 的 → 不重置（已蒸馏过，别白烧一轮模型）', async () => {
    const h = await startStateFake({
      a: doc('a', { status: 'archived', distill_state: 'done' }),
    })
    try {
      await updateStatus(h.deps, { memory_id: 'a', action: 'restore' })
      assert.equal(
        'distill_state' in h.state.updates[0].patch,
        false,
        `不该动已蒸馏的条目，实际 patch=${JSON.stringify(h.state.updates[0].patch)}`,
      )
    } finally {
      await h.fake.close()
    }
  })

  // 线上实测：active + distill_state=skipped 的 93 条里 91 条是 `origin=import`
  // （阶段 33 热记忆下沉，向量已补齐、本就是人工收紧的短规则）。
  // 它们的 skipped 是**有意**的，归档后再恢复不能被重新扔进蒸馏队列让 LLM 改写。
  test('restore 一条 origin=import 且 skipped（归档来的）→ 不重置', async () => {
    const h = await startStateFake({
      a: doc('a', { status: 'archived', distill_state: 'skipped', origin: 'import' }),
    })
    try {
      await updateStatus(h.deps, { memory_id: 'a', action: 'restore' })
      assert.equal(
        'distill_state' in h.state.updates[0].patch,
        false,
        `下沉那批的 skipped 是有意的，实际 patch=${JSON.stringify(h.state.updates[0].patch)}`,
      )
    } finally {
      await h.fake.close()
    }
  })

  // 但同样是 origin=import，只要它当前是 quarantine，说明 skipped 是「隔离时跑不了」写的
  // （不是脚本下沉时写的）→ 必须重排，否则恢复后照旧永不蒸馏。
  test('restore 一条 origin=import 但 status=quarantine → 仍要重置', async () => {
    const h = await startStateFake({
      a: doc('a', { status: 'quarantine', distill_state: 'skipped', origin: 'import', quarantine_reason: '命中赋值式凭证' }),
    })
    try {
      await updateStatus(h.deps, { memory_id: 'a', action: 'restore' })
      assert.equal(h.state.updates[0].patch.distill_state, 'pending', '隔离来的必须重排')
    } finally {
      await h.fake.close()
    }
  })

  // `summary` 是蒸馏的产物：有它说明已经蒸馏过，skipped 只是后来归档时被打上的标记，
  // 重置等于拿 LLM 再改写一遍（线上 541e94f3 就是这种：有 summary、origin=agent、active+skipped）。
  test('restore 一条 skipped 但已有 summary（蒸馏过了）→ 不重置', async () => {
    const h = await startStateFake({
      a: doc('a', { status: 'archived', distill_state: 'skipped', origin: 'agent', summary: '已经蒸馏过的摘要' }),
    })
    try {
      await updateStatus(h.deps, { memory_id: 'a', action: 'restore' })
      assert.equal(
        'distill_state' in h.state.updates[0].patch,
        false,
        `已蒸馏过的不该重排，实际 patch=${JSON.stringify(h.state.updates[0].patch)}`,
      )
    } finally {
      await h.fake.close()
    }
  })

  // 反过来：归档前还是 pending（从没蒸馏过、也没有 summary）→ 恢复后必须回到队列
  test('restore 一条从没蒸馏过、归档来的 skipped → 重置回 pending', async () => {
    const h = await startStateFake({
      a: doc('a', { status: 'archived', distill_state: 'skipped', origin: 'agent' }),
    })
    try {
      await updateStatus(h.deps, { memory_id: 'a', action: 'restore' })
      assert.equal(h.state.updates[0].patch.distill_state, 'pending', '没蒸馏过的归档条目要回到队列')
    } finally {
      await h.fake.close()
    }
  })

  test('mark_private：只改 privacy，状态保持不变', async () => {
    const h = await startStateFake({ a: doc('a') })
    try {
      const result = await updateStatus(h.deps, { memory_id: 'a', action: 'mark_private' })
      assert.equal(result.privacy, 'private')
      assert.equal(result.status, 'active', 'mark_private 不动状态')
      assert.deepEqual(h.state.updates[0].patch, { privacy: 'private', updated_at: NOW.toISOString() })
    } finally {
      await h.fake.close()
    }
  })

  test('找不到记忆 → 说人话（不把 ES 的 404 原文丢给模型）', async () => {
    const h = await startStateFake({})
    try {
      await assert.rejects(updateStatus(h.deps, { memory_id: 'nope', action: 'expire' }), /找不到记忆 nope/)
      assert.equal(h.state.updates.length, 0)
    } finally {
      await h.fake.close()
    }
  })

  test('归属不符（F3）→ 拒绝且零写入', async () => {
    const h = await startStateFake({ a: doc('a', { user_id: 'someone-else' }) })
    try {
      await assert.rejects(updateStatus(h.deps, { memory_id: 'a', action: 'expire' }), /身份校验失败/)
      assert.equal(h.state.updates.length, 0)
    } finally {
      await h.fake.close()
    }
  })

  test('未知 action → 抛错', async () => {
    const h = await startStateFake({ a: doc('a') })
    try {
      await assert.rejects(
        updateStatus(h.deps, { memory_id: 'a', action: 'delete' as never }),
        /未知 action/,
      )
    } finally {
      await h.fake.close()
    }
  })

  test('ES 返回 noop → changed=false（字段本来就是目标值）', async () => {
    const h = await startStateFake({ a: doc('a') }, { noop: true })
    try {
      const result = await updateStatus(h.deps, { memory_id: 'a', action: 'expire' })
      assert.equal(result.changed, false)
    } finally {
      await h.fake.close()
    }
  })

  test('日志带 memory_id 与 action，但不带正文', async () => {
    const h = await startStateFake({ a: doc('a', { content: '不该进日志的正文-qqq' }) })
    const events: Record<string, unknown>[] = []
    try {
      await updateStatus({ ...h.deps, log: (event) => events.push(event) }, {
        memory_id: 'a',
        action: 'expire',
        reason: '过时',
      })
      const serialized = JSON.stringify(events)
      assert.equal(serialized.includes('不该进日志的正文'), false)
      assert.ok(serialized.includes('"memory_id":"a"'))
      assert.ok(serialized.includes('"action":"expire"'))
    } finally {
      await h.fake.close()
    }
  })

  test('工具定义：参数/输出 schema 合法，execute 可用', async () => {
    const h = await startStateFake({ a: doc('a') })
    try {
      const def = defineStatusTool(h.deps as never)
      const parameters = def.parameters as { properties: Record<string, unknown> }
      assert.deepEqual(Object.keys(parameters.properties).sort(), [
        'action',
        'expected_revision',
        'expected_status',
        'memory_id',
        'reason',
        'replacement_memory_id',
      ])
      assert.equal(JSON.stringify(def.parameters).includes('user_id'), false)
      const value = (await def.execute({ memory_id: 'a', action: 'expire' }, {
        signal: new AbortController().signal,
      } as never)) as Record<string, unknown>
      assert.deepEqual(validateJsonSchemaValue(def.output.schema, value), [])
    } finally {
      await h.fake.close()
    }
  })

  test('阶段 51：状态变更成功后通知清注入缓存，失败路径不清', async () => {
    let calls = 0
    const onStatusChanged = () => {
      calls += 1
    }
    const h = await startStateFake({ a: doc('a') })
    try {
      await updateStatus({ ...h.deps, onStatusChanged }, { memory_id: 'a', action: 'archive' })
      assert.equal(calls, 1, '归档成功后必须清一次注入缓存')

      await assert.rejects(
        updateStatus({ ...h.deps, onStatusChanged }, { memory_id: 'ghost', action: 'archive' }),
        /找不到记忆 ghost/,
      )
      assert.equal(calls, 1, '找不到条目时不该清缓存')
    } finally {
      await h.fake.close()
    }

    // 乐观锁冲突（读完之后别人改过）同样不能清缓存
    const conflict = await startStateFake({ a: doc('a') }, { bumpAfterGet: true })
    try {
      const result = await updateStatus(
        { ...conflict.deps, onStatusChanged },
        { memory_id: 'a', action: 'archive', expected_revision: 0 },
      )
      assert.equal(result.outcome, 'not_saved')
      assert.equal(result.conflict_type, 'revision_mismatch')
      assert.match(result.text, /版本冲突/)
      assert.equal(calls, 1, '版本冲突时不该清缓存')
    } finally {
      await conflict.fake.close()
    }
  })
})

describe('阶段 54：结构化冲突、幂等判等与失败两分', () => {
  test('已处于目标状态 → 成功返回 outcome=unchanged，不重复写', async () => {
    const h = await startStateFake({
      archived: doc('archived', { status: 'archived' }),
      expired: doc('expired', { status: 'expired' }),
      pinned: doc('pinned', { status: 'active', pinned: true }),
      unpinned: doc('unpinned', { status: 'active', pinned: false }),
      private: doc('private', { status: 'active', privacy: 'private' }),
      active: doc('active', { status: 'active' }),
    })
    try {
      const archive = await updateStatus(h.deps, { memory_id: 'archived', action: 'archive' })
      assert.equal(archive.changed, false)
      assert.equal(archive.outcome, 'unchanged')
      const expire = await updateStatus(h.deps, { memory_id: 'expired', action: 'expire' })
      assert.equal(expire.outcome, 'unchanged')
      const pin = await updateStatus(h.deps, { memory_id: 'pinned', action: 'pin' })
      assert.equal(pin.outcome, 'unchanged')
      const unpin = await updateStatus(h.deps, { memory_id: 'unpinned', action: 'unpin' })
      assert.equal(unpin.outcome, 'unchanged')
      const priv = await updateStatus(h.deps, { memory_id: 'private', action: 'mark_private' })
      assert.equal(priv.outcome, 'unchanged')
      const restore = await updateStatus(h.deps, { memory_id: 'active', action: 'restore' })
      assert.equal(restore.outcome, 'unchanged')
      assert.equal(h.state.updates.length, 0, '幂等路径不应发出任何写入')
    } finally {
      await h.fake.close()
    }
  })

  test('supersede 幂等：已指向同一替代版本 → unchanged；指向别的版本 → state_conflict', async () => {
    const h = await startStateFake({
      old: doc('old', { status: 'superseded', superseded_by: 'new' }),
      new: doc('new', { supersedes: 'old' }),
      other: doc('other'),
    })
    try {
      const same = await updateStatus(h.deps, { memory_id: 'old', action: 'supersede', replacement_memory_id: 'new' })
      assert.equal(same.outcome, 'unchanged')
      assert.equal(same.changed, false)
      assert.equal(h.state.updates.length, 0, '已指向同一新版本时不应重写')

      const other = await updateStatus(h.deps, { memory_id: 'old', action: 'supersede', replacement_memory_id: 'other' })
      assert.equal(other.outcome, 'not_saved')
      assert.equal(other.conflict_type, 'state_conflict')
      assert.equal(other.changed, false)
      assert.equal(h.state.updates.length, 0)
    } finally {
      await h.fake.close()
    }
  })

  test('supersede 幂等补齐：旧文档已 superseded、新文档缺 supersedes 链 → 补写并 applied', async () => {
    const h = await startStateFake({
      old: doc('old', { status: 'superseded', superseded_by: 'new' }),
      new: doc('new'),
    })
    try {
      const result = await updateStatus(h.deps, { memory_id: 'old', action: 'supersede', replacement_memory_id: 'new' })
      assert.equal(result.outcome, 'applied')
      assert.equal(result.changed, true)
      assert.deepEqual(h.state.updates.map((u) => u.id), ['new'])
      assert.equal(h.state.updates[0].patch.supersedes, 'old')
    } finally {
      await h.fake.close()
    }
  })

  test('supersede 第二步回填冲突 → 部分成功（旧已写、outcome=partial、changed=true）', async () => {
    const h = await startStateFake(
      { old: doc('old'), fresh: doc('fresh') },
      { failUpdate: { fresh: 'conflict' } },
    )
    try {
      const result = await updateStatus(h.deps, { memory_id: 'old', action: 'supersede', replacement_memory_id: 'fresh' })
      assert.equal(result.outcome, 'partial')
      assert.equal(result.conflict_type, 'state_conflict')
      assert.equal(result.changed, true, '旧文档已下架，changed 不能报 false')
      assert.equal(result.status, 'superseded')
      assert.equal(result.current_revision, 1, '回执里的 revision 必须是写入后的当前值')
      assert.equal(h.state.docs.old.status, 'superseded', '旧文档确实已写')
      assert.equal(h.state.docs.fresh.supersedes, undefined, '新文档回填失败')
    } finally {
      await h.fake.close()
    }
  })

  test('supersede 第二步回填服务器错误 → 部分成功；写入超时 → changed=true + not_confirmed', async () => {
    const server = await startStateFake(
      { old: doc('old'), fresh: doc('fresh') },
      { failUpdate: { fresh: 'server' } },
    )
    try {
      const result = await updateStatus(server.deps, { memory_id: 'old', action: 'supersede', replacement_memory_id: 'fresh' })
      assert.equal(result.outcome, 'partial')
      assert.equal(result.changed, true)
      assert.equal(server.state.docs.old.status, 'superseded')
      assert.match(result.text, /回填 supersedes 失败/)
    } finally {
      await server.fake.close()
    }

    const timeout = await startStateFake({ old: doc('old'), fresh: doc('fresh') })
    try {
      const result = await updateStatus(
        {
          ...timeout.deps,
          writer: {
            ...timeout.deps.writer,
            update: async (...args: unknown[]) => {
              if (String(args[1]) === 'fresh') throw new EsError('timeout', { kind: 'timeout' })
              return (timeout.deps.writer.update as (...a: unknown[]) => Promise<unknown>)(...args)
            },
          } as never,
        },
        { memory_id: 'old', action: 'supersede', replacement_memory_id: 'fresh' },
      )
      assert.equal(result.outcome, 'not_confirmed')
      assert.equal(result.changed, true)
      assert.equal(result.current_revision, 1, '超时路径同样要给写入后的当前 revision')
      assert.match(result.text, /写入结果未知|链状态/)
    } finally {
      await timeout.fake.close()
    }
  })

  test('expected_status 条件不满足 → state_conflict（不写）', async () => {
    const h = await startStateFake({ a: doc('a', { status: 'expired' }) })
    try {
      const result = await updateStatus(h.deps, { memory_id: 'a', action: 'archive', expected_status: 'active' })
      assert.equal(result.outcome, 'not_saved')
      assert.equal(result.conflict_type, 'state_conflict')
      assert.equal(result.status, 'expired')
      assert.equal(result.current_revision, 0)
      assert.equal(h.state.updates.length, 0)

      // 条件满足时照常写
      const ok = await updateStatus(h.deps, { memory_id: 'a', action: 'archive', expected_status: 'expired' })
      assert.equal(ok.outcome, 'applied')
      assert.equal(ok.status, 'archived')
      assert.equal(h.state.updates.length, 1)
    } finally {
      await h.fake.close()
    }
  })

  test('expected_status + expected_revision 同时给出：先判 revision，再判状态', async () => {
    const h = await startStateFake({ a: doc('a', { status: 'expired' }) })
    try {
      const stateConflict = await updateStatus(h.deps, {
        memory_id: 'a', action: 'archive', expected_status: 'active', expected_revision: 0,
      })
      assert.equal(stateConflict.conflict_type, 'state_conflict')
      assert.equal(stateConflict.current_revision, 0)

      const revisionConflict = await updateStatus(h.deps, {
        memory_id: 'a', action: 'archive', expected_status: 'active', expected_revision: 5,
      })
      assert.equal(revisionConflict.conflict_type, 'revision_mismatch')
      assert.equal(h.state.updates.length, 0)
    } finally {
      await h.fake.close()
    }
  })

  test('替代版本已指向别的 supersedes → state_conflict（不覆盖旧链）', async () => {
    const h = await startStateFake({ old: doc('old'), fresh: doc('fresh', { supersedes: 'other' }) })
    try {
      const result = await updateStatus(h.deps, { memory_id: 'old', action: 'supersede', replacement_memory_id: 'fresh' })
      assert.equal(result.outcome, 'not_saved')
      assert.equal(result.conflict_type, 'state_conflict')
      assert.equal(h.state.updates.length, 0)
      assert.equal(h.state.docs.old.status, 'active', '冲突时旧文档不能被下架')
      assert.equal(h.state.docs.fresh.supersedes, 'other')
    } finally {
      await h.fake.close()
    }
  })

  test('带条件却找不到文档 → not_found；不带条件保持抛错（旧行为）', async () => {
    const h = await startStateFake({})
    try {
      const conditional = await updateStatus(h.deps, { memory_id: 'nope', action: 'archive', expected_revision: 1 })
      assert.equal(conditional.outcome, 'not_saved')
      assert.equal(conditional.conflict_type, 'not_found')
      assert.match(conditional.text, /找不到记忆 nope/)
      await assert.rejects(
        updateStatus(h.deps, { memory_id: 'nope', action: 'archive' }),
        /找不到记忆 nope/,
      )
    } finally {
      await h.fake.close()
    }
  })

  test('写入超时未知 → outcome=not_confirmed（不报成失败，提示先 memory_get 再决定）', async () => {
    const h = await startStateFake({ a: doc('a') })
    try {
      const result = await updateStatus(
        {
          ...h.deps,
          writer: {
            ...h.deps.writer,
            update: async () => {
              throw new EsError('timeout', { kind: 'timeout' })
            },
          },
        },
        { memory_id: 'a', action: 'archive' },
      )
      assert.equal(result.outcome, 'not_confirmed')
      assert.equal(result.conflict_type, undefined)
      assert.equal(result.changed, false)
      assert.equal(result.current_revision, 0, '重读应给出当前可见 revision')
      assert.match(result.text, /不要直接重放|确认当前状态/)
    } finally {
      await h.fake.close()
    }
  })

  test('输出 schema 覆盖冲突与部分成功回执（execute 直接返回）', async () => {
    const h = await startStateFake({ a: doc('a'), fresh: doc('fresh') }, { failUpdate: { fresh: 'conflict' } })
    try {
      const def = defineStatusTool(h.deps as never)
      const conflict = (await def.execute(
        { memory_id: 'a', action: 'archive', expected_revision: 9 },
        { signal: new AbortController().signal } as never,
      )) as Record<string, unknown>
      assert.deepEqual(validateJsonSchemaValue(def.output.schema, conflict), [])
      assert.equal(conflict.conflict_type, 'revision_mismatch')

      const partial = (await def.execute(
        { memory_id: 'a', action: 'supersede', replacement_memory_id: 'fresh' },
        { signal: new AbortController().signal } as never,
      )) as Record<string, unknown>
      // 前一步 revision 冲突没有写入，a 仍是 active；这次正常进入 supersede，fresh 回填冲突 → partial
      assert.deepEqual(validateJsonSchemaValue(def.output.schema, partial), [])
      assert.equal(partial.outcome, 'partial')
    } finally {
      await h.fake.close()
    }
  })
})

describe('promoteMemory', () => {
  test('只置 promote_state=candidate，不碰团队库', async () => {
    const h = await startStateFake({ a: doc('a') })
    try {
      const result = await promoteMemory(h.deps, { memory_id: 'a', reason: '团队也用得上' })
      assert.equal(result.promote_state, 'candidate')
      assert.equal(result.changed, true)
      assert.deepEqual(h.state.updates, [
        { id: 'a', patch: { promote_state: 'candidate', updated_at: NOW.toISOString() } },
      ])
      // 只打了个人库，团队索引一次都没碰
      assert.equal(h.fake.requests.every((req) => !req.path.includes('team_knowledge')), true)
    } finally {
      await h.fake.close()
    }
  })

  test('reason 只进日志，不进文档（mapping 没这个字段）', async () => {
    const h = await startStateFake({ a: doc('a') })
    const events: Record<string, unknown>[] = []
    try {
      await promoteMemory({ ...h.deps, log: (event) => events.push(event) }, {
        memory_id: 'a',
        reason: '接口契约值得共享',
      })
      assert.equal(JSON.stringify(h.state.updates).includes('接口契约值得共享'), false)
      assert.equal(JSON.stringify(events).includes('接口契约值得共享'), true)
    } finally {
      await h.fake.close()
    }
  })

  test('已经是 promoted → 跳过，不再写', async () => {
    const h = await startStateFake({ a: doc('a', { promote_state: 'promoted' }) })
    try {
      const result = await promoteMemory(h.deps, { memory_id: 'a' })
      assert.equal(result.promote_state, 'promoted')
      assert.equal(result.changed, false)
      assert.match(result.text, /已经晋升过/)
      assert.equal(h.state.updates.length, 0)
    } finally {
      await h.fake.close()
    }
  })

  test('找不到 / 归属不符 → 抛错且零写入', async () => {
    const missing = await startStateFake({})
    try {
      await assert.rejects(promoteMemory(missing.deps, { memory_id: 'nope' }), /找不到记忆 nope/)
      assert.equal(missing.state.updates.length, 0)
    } finally {
      await missing.fake.close()
    }
    const foreign = await startStateFake({ a: doc('a', { user_id: 'someone-else' }) })
    try {
      await assert.rejects(promoteMemory(foreign.deps, { memory_id: 'a' }), /身份校验失败/)
      assert.equal(foreign.state.updates.length, 0)
    } finally {
      await foreign.fake.close()
    }
  })

  test('工具定义：schema 合法，execute 返回声明结构', async () => {
    const h = await startStateFake({ a: doc('a') })
    try {
      const def = definePromoteTool(h.deps as never)
      const parameters = def.parameters as { properties: Record<string, unknown> }
      assert.deepEqual(Object.keys(parameters.properties).sort(), ['memory_id', 'reason'])
      const value = (await def.execute({ memory_id: 'a' }, {
        signal: new AbortController().signal,
      } as never)) as Record<string, unknown>
      assert.deepEqual(validateJsonSchemaValue(def.output.schema, value), [])
      assert.equal(value.promote_state, 'candidate')
    } finally {
      await h.fake.close()
    }
  })
})

describe('阶段 13：forget_reason 失效原因留痕', () => {
  test('expire 带 reason → 原样落库；不带 → 用动作名兜底', async () => {
    const h = await startStateFake({ a: doc('a'), b: doc('b') })
    try {
      await updateStatus(h.deps, { memory_id: 'a', action: 'expire', reason: '  已被新方案取代  ' })
      await updateStatus(h.deps, { memory_id: 'b', action: 'expire' })
      assert.equal(h.state.updates[0]?.patch.forget_reason, '已被新方案取代', '两端空白要裁掉')
      assert.equal(h.state.updates[1]?.patch.forget_reason, 'expired', '没给原因时用动作名，保证字段总有值')
    } finally {
      await h.fake.close()
    }
  })

  test('supersede 不带 reason → 写 superseded（不是空串）', async () => {
    const h = await startStateFake({ old: doc('old'), fresh: doc('fresh') })
    try {
      await updateStatus(h.deps, { memory_id: 'old', action: 'supersede', replacement_memory_id: 'fresh' })
      assert.equal(h.state.updates[0]?.patch.forget_reason, 'superseded')
    } finally {
      await h.fake.close()
    }
  })

  test('restore 清掉 forget_reason（否则会挂着失效理由却已生效）', async () => {
    const h = await startStateFake({ gone: { ...doc('gone'), status: 'expired', forget_reason: '过期了' } })
    try {
      await updateStatus(h.deps, { memory_id: 'gone', action: 'restore' })
      assert.equal(h.state.updates[0]?.patch.forget_reason, null)
      assert.equal(h.state.updates[0]?.patch.status, 'active')
    } finally {
      await h.fake.close()
    }
  })
})

describe('阶段 45：乐观锁 expected_revision', () => {
  test('不传 expected_revision：行为与旧版一致（不带 if_seq_no 也照常写）', async () => {
    const h = await startStateFake({ a: doc('a') })
    try {
      const result = await updateStatus(h.deps, { memory_id: 'a', action: 'expire' })
      assert.equal(result.changed, true)
      assert.equal(h.state.updates.length, 1)
    } finally {
      await h.fake.close()
    }
  })

  test('传对 revision：写入成功，且请求确实带了 if_seq_no', async () => {
    const h = await startStateFake({ a: doc('a') })
    try {
      const result = await updateStatus(h.deps, { memory_id: 'a', action: 'expire', expected_revision: 0 })
      assert.equal(result.changed, true)
      assert.equal(h.state.updates.length, 1)
      assert.deepEqual(h.state.ifSeqNos, ['0'], '启用乐观锁时必须带 if_seq_no')
    } finally {
      await h.fake.close()
    }
  })

  test('传错 revision：返回结构化冲突，且一个字段都没写', async () => {
    const h = await startStateFake({ a: doc('a') })
    try {
      const result = await updateStatus(h.deps, { memory_id: 'a', action: 'expire', expected_revision: 9 })
      assert.equal(result.outcome, 'not_saved')
      assert.equal(result.conflict_type, 'revision_mismatch')
      assert.equal(result.current_revision, 0)
      assert.equal(result.changed, false)
      assert.match(result.text, /revision 9.*当前是 0/)
      assert.equal(h.state.updates.length, 0, '冲突时不能落下任何写入')
    } finally {
      await h.fake.close()
    }
  })

  test('读完之后被改（seq_no 前进）：写时 409，返回结构化冲突且不覆盖', async () => {
    // 读到 revision=0，但响应发出的同时服务端已经前进到 1：写回时带 if_seq_no=0 必须 409
    const h = await startStateFake({ a: doc('a') }, { bumpAfterGet: true })
    try {
      const result = await updateStatus(h.deps, { memory_id: 'a', action: 'expire', expected_revision: 0 })
      assert.equal(result.outcome, 'not_saved')
      assert.equal(result.conflict_type, 'revision_mismatch')
      assert.equal(result.current_revision, 1, '冲突后应重读一次给出当前 revision')
      assert.equal(h.state.updates.length, 0, '409 之后不能有任何写入')
    } finally {
      await h.fake.close()
    }
  })

  test('expected_revision 不是非负整数：直接拒绝，不打请求', async () => {
    const h = await startStateFake({ a: doc('a') })
    try {
      await assert.rejects(
        updateStatus(h.deps, { memory_id: 'a', action: 'expire', expected_revision: -1 }),
        /非负整数/,
      )
      assert.equal(h.state.updates.length, 0)
    } finally {
      await h.fake.close()
    }
  })
})
