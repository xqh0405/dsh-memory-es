/**
 * 2026-11-28 安全审计回归：日记写入必须过准入。
 *
 * 日记是「模型对当天会话的摘要」——会话里出现过的明文口令可能被摘要带出来。
 * 修复前这个入口只有写闸、没有准入，命中的内容会以 status=active 直写个人索引，
 * 之后还能被 promote 进团队库。这里用假 writer 钉住「命中就写隔离态」。
 */

import assert from 'node:assert/strict'
import { describe, test } from 'node:test'

import { writeJournal } from '../src/journal.ts'

function capturingWriter() {
  const written: Array<{ index: string; doc: Record<string, unknown> }> = []
  return {
    written,
    writer: {
      index: async (index: string, doc: Record<string, unknown>) => {
        written.push({ index, doc })
        return { id: String(doc.memory_id ?? 'x'), result: 'created', status: 201 }
      },
    },
  }
}

const baseDeps = {
  userId: 'xqh',
  personalPrefix: 'personal_memory_',
  reader: { search: async () => ({ hits: [], took: 0, total: 0 }) },
}

describe('日记写入的准入', () => {
  test('正常日记：active，不带隔离原因', async () => {
    const { written, writer } = capturingWriter()
    const result = await writeJournal({ ...baseDeps, writer } as never, '2026-11-04', '今天把 ES 堆从 2g 调到 10g')
    assert.equal(result.written, true)
    assert.equal(written[0].doc.status, 'active')
    assert.equal(written[0].doc.quarantine_reason, undefined)
    assert.equal(result.quarantined, undefined)
  })

  test('摘要里带明文口令：写隔离态，不进检索', async () => {
    const { written, writer } = capturingWriter()
    const result = await writeJournal(
      { ...baseDeps, writer } as never,
      '2026-11-05',
      '今天重置了超管密码，password: Zx7Kq2mN9pR4tY6w，记一下',
    )
    assert.equal(result.written, true)
    assert.equal(result.quarantined, true, '命中准入要如实回报')
    assert.equal(written[0].doc.status, 'quarantine', '隔离态才不会进检索与晋升候选')
    assert.equal(typeof written[0].doc.quarantine_reason, 'string')
    assert.match(String(written[0].doc.quarantine_reason), /已隔离待审/)
  })
})
