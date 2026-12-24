/**
 * `memory_save` 单测：用进程内假 ES 打真实 `createEsClient`，覆盖
 * 注入（F2）、幂等去重、embedding 降级、F3 断言、参数校验与工具定义本身。
 *
 * 这里刻意**不 mock EsClient**：让请求真的走一遍 TLS/Basic/路径拼装，
 * 才能抓到「索引名拼错」「refresh 丢了」这类只有在线上才会暴露的错。
 */

import assert from 'node:assert/strict'
import { describe, test } from 'node:test'

import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'

import type { Embedder } from '../src/embedding.ts'
import { EmbeddingError } from '../src/embedding.ts'
import { createEsClient } from '../src/es/http.ts'
import {
  assertDocOwner,
  buildMemoryDoc,
  defineSaveTool,
  MAX_CONTENT_CHARS,
  saveMemory,
  type SaveDeps,
  type SaveInput,
} from '../src/memory/save.ts'
import { normalizeContent, sha256Hex } from '../src/fragment.ts'
import { sendEsError, sendJson, startFakeEs, type FakeEs } from './helpers/fake-es.ts'

const FIXED_ID = '11111111-2222-3333-4444-555555555555'
const NOW = new Date('2026-10-25T12:00:00.000Z')
const DIMS = 4
const VECTOR = [0.1, 0.2, 0.3, 0.4]

interface FakeState {
  /** 非 null = 去重查询命中这条 */
  duplicate: { memoryId: string } | null
  /** 非 null = 写入请求返回这个错误 */
  failWrite: { status: number; type: string } | null
  failSearch: { status: number; type: string } | null
  /**
   * 阶段 45：前 N 次「按 id 回读」故意返回错误的 sha，用来复现
   * 「写成功但库里不是这一版」。0 = 正常回显。
   */
  corruptReads: number
}

async function startSaveFake(state: Partial<FakeState> = {}): Promise<{
  fake: FakeEs
  state: FakeState
  written: Record<string, unknown>[]
}> {
  const resolved: FakeState = { duplicate: null, failWrite: null, failSearch: null, corruptReads: 0, ...state }
  const written: Record<string, unknown>[] = []
  const fake = await startFakeEs((req, res) => {
    // 阶段 45：写后回读走 GET；fake 从「已写入的 doc」里回显，可被 corruptReads 篡改
    if (req.method === 'GET' && req.path.includes('/_doc/')) {
      const match = /\/_doc\/([^/?]+)/.exec(req.path)
      const id = match ? decodeURIComponent(match[1]) : ''
      const found = [...written].reverse().find((doc) => doc.memory_id === id)
      if (!found) {
        sendJson(res, 404, { _index: 'personal_memory_xqh', _id: id, found: false })
        return
      }
      if (resolved.corruptReads > 0) {
        resolved.corruptReads -= 1
        sendJson(res, 200, {
          _index: 'personal_memory_xqh',
          _id: id,
          found: true,
          _source: { ...found, content_sha256: 'corrupted-sha' },
        })
        return
      }
      sendJson(res, 200, { _index: 'personal_memory_xqh', _id: id, found: true, _source: found })
      return
    }
    if (req.path.includes('/_search')) {
      if (resolved.failSearch) {
        sendEsError(res, resolved.failSearch.status, resolved.failSearch.type, 'search boom')
        return
      }
      const hit = resolved.duplicate
      sendJson(res, 200, {
        took: 1,
        hits: {
          total: { value: hit ? 1 : 0, relation: 'eq' },
          hits: hit
            ? [{ _id: hit.memoryId, _score: 1, _source: { memory_id: hit.memoryId } }]
            : [],
        },
      })
      return
    }
    if (resolved.failWrite) {
      sendEsError(res, resolved.failWrite.status, resolved.failWrite.type, 'write boom')
      return
    }
    const doc = JSON.parse(req.body) as Record<string, unknown>
    written.push(doc)
    sendJson(res, 201, { _id: doc.memory_id, result: 'created' })
  })
  return { fake, state: resolved, written }
}

function makeDeps(
  fake: FakeEs,
  overrides: Partial<SaveDeps> = {},
  embed: Partial<Pick<Embedder, 'embed'>> | null = {},
): SaveDeps {
  const reader = createEsClient({ url: fake.url, username: 'mem-reader-xqh', password: 'pw-reader' })
  const writer = createEsClient({ url: fake.url, username: 'mem-writer', password: 'pw-writer' })
  const defaultEmbed =
    embed === null
      ? null
      : {
          embed: async () => VECTOR,
          ...embed,
        }
  return {
    userId: 'xqh',
    personalPrefix: 'personal_memory_',
    defaultDomain: 'general',
    reader,
    writer,
    embed: defaultEmbed,
    now: () => NOW,
    newId: () => FIXED_ID,
    ...overrides,
  }
}

/** defineTool 的 execute 需要一个 RunContext；本工具不读它，给个最小假对象即可 */
const EXEC = { signal: new AbortController().signal } as unknown as ToolRunContext

describe('buildMemoryDoc（纯函数）', () => {
  test('注入 user_id、状态、时间；sha 用归一化正文；原文照存', () => {
    const built = buildMemoryDoc(
      { content: '  订单中断结算要同时写 sample_amount 和 practical  ' },
      { userId: 'xqh', personalPrefix: 'personal_memory_', defaultDomain: 'demo-project' },
      { now: NOW, memoryId: FIXED_ID, embedding: VECTOR },
    )
    assert.equal(built.index, 'personal_memory_xqh')
    assert.equal(built.doc.memory_id, FIXED_ID)
    assert.equal(built.doc.user_id, 'xqh')
    assert.equal(built.doc.status, 'active')
    assert.equal(built.doc.promote_state, 'none')
    assert.equal(built.doc.memory_type, 'fact')
    assert.equal(built.doc.privacy, 'normal')
    assert.equal(built.doc.domain, 'demo-project', '缺省 domain 取配置')
    assert.equal(built.doc.created_at, NOW.toISOString())
    assert.equal(built.doc.updated_at, NOW.toISOString())
    // 阶段 49：两条时间轴。缺省 valid_from = 记录时刻，等价于旧行为
    assert.equal(built.doc.recorded_at, NOW.toISOString(), '事务时间 = 写入时刻')
    assert.equal(built.doc.valid_from, NOW.toISOString(), '缺省 valid_from = 记录时刻')
    assert.equal(built.doc.content, '  订单中断结算要同时写 sample_amount 和 practical  ', '原文照存')
    assert.equal(built.doc.content_exact, built.doc.content, '标识符字段与正文同源（standard 分词副本）')
    assert.equal(built.doc.importance, 'normal', '缺省 normal：没有信号时排序不偏')
    assert.equal(built.contentSha256, sha256Hex(normalizeContent('  订单中断结算要同时写 sample_amount 和 practical  ')))
    assert.deepEqual(built.doc.embedding, VECTOR)
  })

  test('valid_from：显式给值时用给定值（事实成立时间可以早于记录时间）', () => {
    const built = buildMemoryDoc(
      { content: '用户从 2024 年起就要求先给结论', valid_from: '2024-03-01' },
      { userId: 'xqh', personalPrefix: 'personal_memory_', defaultDomain: 'd' },
      { now: NOW, memoryId: FIXED_ID, embedding: null },
    )
    assert.equal(built.doc.valid_from, new Date('2024-03-01').toISOString())
    assert.equal(built.doc.recorded_at, NOW.toISOString(), '记录时间仍是写入时刻，不被 valid_from 改')
  })

  test('valid_from 非法 → 直接拒绝，不静默回落到写入时刻', () => {
    assert.throws(
      () => buildMemoryDoc(
        { content: 'x', valid_from: '2024-13-40' },
        { userId: 'xqh', personalPrefix: 'personal_memory_', defaultDomain: 'd' },
        { now: NOW, memoryId: FIXED_ID, embedding: null },
      ),
      /valid_from/,
    )
  })

  // 2026-11-10 审查 G5：旧版 status 恒为 'active'，于是模型一句
  // `memory_save(memory_type='identity')` 就能拿到**生效自述**，绕过采纳闸与锚点；
  // 而提炼侧 traits.ts:8 写死「只写候选 pending」、review.ts:9 只动 pending —— 两条路不一致。
  test('非事实类（identity）只能落 pending，需审核台采纳才生效', () => {
    const built = buildMemoryDoc(
      { content: '用户偏好先给结论再解释', memory_type: 'identity' },
      { userId: 'xqh', personalPrefix: 'personal_memory_', defaultDomain: 'demo-project' },
      { now: NOW, memoryId: FIXED_ID, embedding: null },
    )
    assert.equal(built.doc.status, 'pending', 'identity 必须是 pending（不能直写生效）')

    // persona / journal 根本不在 MEMORY_TYPES 里 —— save 这条路连写都写不进去
    // （它们的产出方是提炼侧，那边本来就只写 pending）。两层都要钉：
    // 万一哪天有人把它们加进 MEMORY_TYPES，下面的 pending 判定也得继续兜住。
    for (const type of ['persona', 'journal'] as const) {
      assert.throws(
        () => buildMemoryDoc(
          // 故意传**非法** memory_type（MemoryType 联合里没有它们），断言必须被拒
          { content: 'x', memory_type: type as never },
          { userId: 'xqh', personalPrefix: 'personal_memory_', defaultDomain: 'demo-project' },
          { now: NOW, memoryId: FIXED_ID, embedding: null },
        ),
        /未知 memory_type/,
        `${type} 不该能经 memory_save 写入`,
      )
    }

    // 事实类不受影响：正常入库即生效
    const fact = buildMemoryDoc(
      { content: '一条事实' },
      { userId: 'xqh', personalPrefix: 'personal_memory_', defaultDomain: 'demo-project' },
      { now: NOW, memoryId: FIXED_ID, embedding: null },
    )
    assert.equal(fact.doc.status, 'active', '事实类仍是 active')
  })

  test('阶段 7.1：identity 类型可保存，且落在 memory_type 上', () => {
    const built = buildMemoryDoc(
      { content: '我倾向于先给出结论再解释理由', memory_type: 'identity', importance: 'critical' },
      { userId: 'xqh', personalPrefix: 'personal_memory_', defaultDomain: 'general' },
      { now: NOW, memoryId: FIXED_ID, embedding: null },
    )
    assert.equal(built.doc.memory_type, 'identity')
    assert.equal(built.doc.importance, 'critical')
  })

  test('阶段 6.1：valence/arousal 可选，给了才写字段', () => {
    const withMood = buildMemoryDoc(
      { content: '那天他很高兴', valence: 0.6, arousal: 0.4 },
      { userId: 'xqh', personalPrefix: 'personal_memory_', defaultDomain: 'general' },
      { now: NOW, memoryId: FIXED_ID, embedding: null },
    )
    assert.equal(withMood.doc.valence, 0.6)
    assert.equal(withMood.doc.arousal, 0.4)

    const plain = buildMemoryDoc(
      { content: '一条普通事实' },
      { userId: 'xqh', personalPrefix: 'personal_memory_', defaultDomain: 'general' },
      { now: NOW, memoryId: FIXED_ID, embedding: null },
    )
    assert.equal('valence' in plain.doc, false, '不标就不写字段（缺失 ≠ 中性）')
    assert.equal('arousal' in plain.doc, false)
  })

  test('阶段 6.1：越界值直接拒绝，不静默截断', () => {
    const deps = { userId: 'xqh', personalPrefix: 'personal_memory_', defaultDomain: 'general' }
    const opts = { now: NOW, memoryId: FIXED_ID, embedding: null }
    assert.throws(() => buildMemoryDoc({ content: 'x', valence: 1.5 }, deps, opts), /valence 必须是 -1~1/)
    assert.throws(() => buildMemoryDoc({ content: 'x', arousal: -0.1 }, deps, opts), /arousal 必须是 0~1/)
    assert.throws(() => buildMemoryDoc({ content: 'x', valence: Number.NaN }, deps, opts), /valence 必须是 -1~1/)
  })

  test('归一化口径：全角空格/半角多空格折叠后哈希相同（幂等的依据）', () => {
    const a = buildMemoryDoc(
      { content: '　记录　一条　事实　' },
      { userId: 'u', personalPrefix: 'p_', defaultDomain: 'd' },
      { now: NOW, memoryId: 'a', embedding: null },
    )
    const b = buildMemoryDoc(
      { content: '记录 一条 事实' },
      { userId: 'u', personalPrefix: 'p_', defaultDomain: 'd' },
      { now: NOW, memoryId: 'b', embedding: null },
    )
    assert.equal(a.contentSha256, b.contentSha256)
    assert.equal(b.contentSha256, sha256Hex('记录 一条 事实'), 'NFKC 后全角空格变半角、连续空白折叠')
  })

  test('embedding 为 null 时不写该字段（而不是写空数组）', () => {
    const built = buildMemoryDoc(
      { content: '一句事实' },
      { userId: 'u', personalPrefix: 'p_', defaultDomain: 'd' },
      { now: NOW, memoryId: 'a', embedding: null },
    )
    assert.equal('embedding' in built.doc, false)
  })

  test('ttl_days → expires_at（按注入时钟算）', () => {
    const built = buildMemoryDoc(
      { content: '临时约定', ttl_days: 7 },
      { userId: 'u', personalPrefix: 'p_', defaultDomain: 'd' },
      { now: NOW, memoryId: 'a', embedding: null },
    )
    assert.equal(built.doc.expires_at, '2026-11-01T12:00:00.000Z')
  })

  test('显式 domain 优先于缺省值', () => {
    const built = buildMemoryDoc(
      { content: '一句事实', domain: 'example-service' },
      { userId: 'u', personalPrefix: 'p_', defaultDomain: 'general' },
      { now: NOW, memoryId: 'a', embedding: null },
    )
    assert.equal(built.doc.domain, 'example-service')
  })

  test('拒绝清单：空内容 / 超长 / 未知枚举 / 非法 ttl / 缺 userId', () => {
    const deps = { userId: 'u', personalPrefix: 'p_', defaultDomain: 'd' }
    const opts = { now: NOW, memoryId: 'a', embedding: null }
    assert.throws(() => buildMemoryDoc({ content: '   ' }, deps, opts), /content 不能为空/)
    assert.throws(() => buildMemoryDoc({ content: 'x'.repeat(MAX_CONTENT_CHARS + 1) }, deps, opts), /过长/)
    assert.throws(
      () => buildMemoryDoc({ content: 'x', memory_type: 'nope' as never }, deps, opts),
      /memory_type/,
    )
    assert.throws(() => buildMemoryDoc({ content: 'x', privacy: 'secret' as never }, deps, opts), /privacy/)
    assert.throws(() => buildMemoryDoc({ content: 'x', ttl_days: 0 }, deps, opts), /ttl_days/)
    assert.throws(() => buildMemoryDoc({ content: 'x', ttl_days: 1.5 }, deps, opts), /ttl_days/)
    assert.throws(
      () => buildMemoryDoc({ content: 'x' }, { ...deps, userId: '' }, opts),
      /identity\.userId/,
    )
  })
})

describe('assertDocOwner（F3）', () => {
  test('一致时安静通过', () => {
    assert.doesNotThrow(() => assertDocOwner({ user_id: 'xqh' }, 'xqh'))
  })

  test('不一致时报错并点明两边值', () => {
    assert.throws(
      () => assertDocOwner({ user_id: 'someone-else' }, 'xqh'),
      /身份校验失败.*someone-else.*xqh/s,
    )
  })
})

describe('saveMemory 编排', () => {
  test('正常路径：先按 sha 去重、再写文档（refresh=wait_for、带 id）', async () => {
    const { fake, written } = await startSaveFake()
    const events: Record<string, unknown>[] = []
    try {
      const result = await saveMemory(makeDeps(fake, { log: (e) => events.push(e) }), { content: '一条事实' })
      assert.deepEqual(result, {
        status: 'created',
        memory_id: FIXED_ID,
        deduped: false,
        degraded: false,
        quarantined: false,
        text: '已保存',
      })
      // 阶段 38：多了「写入后按 sha 复核」的一次搜索（并发幂等补偿），所以不再硬编码总数
      assert.equal(fake.requests.filter((r) => r.path.includes('/_search')).length, 2, '去重查询 + 并发复核')
      assert.equal(fake.requests[0].path, '/personal_memory_xqh/_search')
      assert.equal(fake.requests[1].method, 'PUT')
      assert.equal(fake.requests[1].path, `/personal_memory_xqh/_doc/${FIXED_ID}?refresh=wait_for`)
      assert.equal(written.length, 1)
      assert.equal(written[0].user_id, 'xqh')
      assert.equal(events.length, 1)
      assert.equal(events[0].deduped, false)
    } finally {
      await fake.close()
    }
  })

  test('幂等：命中 content_sha256 → 不写、返回已有 id', async () => {
    const { fake, written } = await startSaveFake({ duplicate: { memoryId: 'existing-1' } })
    try {
      const result = await saveMemory(makeDeps(fake), { content: '一条事实' })
      assert.equal(result.status, 'merged', '命中去重要能一眼看出来：merged，不是 created')
      assert.equal(result.deduped, true)
      assert.equal(result.memory_id, 'existing-1')
      assert.match(result.text, /未重复写入/)
      assert.equal(fake.requests.length, 1, '命中去重后不应再发写请求')
      assert.equal(written.length, 0)
      // 去重查询用的是 sha term，不是相似度
      const body = JSON.parse(fake.requests[0].body) as { query: { bool: { filter: unknown[] } } }
      assert.deepEqual(body.query.bool.filter[0], {
        term: { content_sha256: sha256Hex(normalizeContent('一条事实')) },
      })
      assert.deepEqual(body.query.bool.filter[1], { term: { status: 'active' } })
    } finally {
      await fake.close()
    }
  })

  test('embedding 失败 → degraded=true，doc 无 embedding，仍写入', async () => {
    const { fake, written } = await startSaveFake()
    try {
      const deps = makeDeps(fake, {}, {
        embed: async () => {
          throw new EmbeddingError('down', { kind: 'unavailable' })
        },
      })
      const result = await saveMemory(deps, { content: '一条事实' })
      assert.equal(result.deduped, false)
      assert.equal(result.degraded, true)
      assert.match(result.text, /向量服务不可用/)
      assert.equal(written.length, 1)
      assert.equal('embedding' in written[0], false)
    } finally {
      await fake.close()
    }
  })

  test('不配 embedder（null）→ 同样按降级处理', async () => {
    const { fake, written } = await startSaveFake()
    try {
      const result = await saveMemory(makeDeps(fake, {}, null), { content: '一条事实' })
      assert.equal(result.degraded, true)
      assert.equal(written.length, 1)
    } finally {
      await fake.close()
    }
  })

  test('ES 写失败 → 原样抛出（不允许假成功）', async () => {
    const { fake, written } = await startSaveFake({ failWrite: { status: 503, type: 'unavailable_shards_exception' } })
    try {
      const err = await saveMemory(makeDeps(fake), { content: '一条事实' }).then(
        () => null,
        (error: unknown) => error,
      )
      assert.ok(err instanceof Error)
      assert.match(err.message, /503/)
      assert.equal(written.length, 0)
    } finally {
      await fake.close()
    }
  })

  test('去重查询失败也抛（不能把“读不到”当成“没有重复”）', async () => {
    const { fake } = await startSaveFake({ failSearch: { status: 404, type: 'index_not_found_exception' } })
    try {
      await assert.rejects(saveMemory(makeDeps(fake), { content: '一条事实' }), /404/)
    } finally {
      await fake.close()
    }
  })

  test('参数里塞 user_id 也无效（F1：只认配置注入的身份）', async () => {
    const { fake, written } = await startSaveFake()
    try {
      const args = { content: '一条事实', user_id: 'someone-else', userId: 'someone-else' } as unknown as SaveInput
      await saveMemory(makeDeps(fake), args)
      assert.equal(written[0].user_id, 'xqh')
      assert.equal(fake.requests[1].path.includes('someone-else'), false, '索引名也只能来自配置')
    } finally {
      await fake.close()
    }
  })

  test('内容校验失败时不发任何 HTTP 请求', async () => {
    const { fake } = await startSaveFake()
    try {
      await assert.rejects(saveMemory(makeDeps(fake), { content: '   ' }), /content 不能为空/)
      assert.equal(fake.requests.length, 0)
    } finally {
      await fake.close()
    }
  })

  test('日志里不出现正文（§15.7：不记录 content）', async () => {
    const { fake } = await startSaveFake()
    const secret = '这是不该进日志的正文-xyz'
    const events: Record<string, unknown>[] = []
    try {
      await saveMemory(makeDeps(fake, { log: (e) => events.push(e) }), { content: secret })
      const serialized = JSON.stringify(events)
      assert.equal(serialized.includes(secret), false)
      assert.equal(serialized.includes('embedding'), false)
      assert.ok(serialized.includes('xqh'), '至少要能定位到人')
    } finally {
      await fake.close()
    }
  })
})

describe('defineSaveTool', () => {
  test('参数表里没有 user_id（F1 的结构性保证）', () => {
    // 这个用例只看定义，不真发请求，给个占位 client 就够
    const def = defineSaveTool(makeDeps({ url: 'http://127.0.0.1:1', requests: [], close: async () => {} } as unknown as FakeEs))
    const parameters = def.parameters as { properties: Record<string, unknown> }
    assert.deepEqual(Object.keys(parameters.properties).sort(), [
      'arousal',
      'content',
      'domain',
      'importance',
      'memory_type',
      'pinned',
      'privacy',
      'ttl_days',
      'valence',
      'valid_from',
    ])
    assert.equal(JSON.stringify(def.parameters).includes('user_id'), false)
    assert.match(def.description, /memory_save|记忆/)
    // 新契约（S9 还债）：声明 timeoutMs **且真的把 exec.signal 转发进内部请求**。
    // 只有二者同时成立才不算假承诺——所以下面用行为断言，不只看数字。
    assert.equal(typeof def.timeoutMs, 'number')
    assert.ok((def.timeoutMs as number) > 0)
  })

  test('execute 把 exec.signal 一路转发到去重检索 / 向量 / 写入（timeoutMs 才不算假承诺）', async () => {
    const readerSignal: Array<AbortSignal | undefined> = []
    const writeSignal: Array<AbortSignal | undefined> = []
    const embedSignal: Array<AbortSignal | undefined> = []
    const deps: SaveDeps = {
      userId: 'xqh',
      personalPrefix: 'personal_memory_',
      defaultDomain: 'd',
      reader: {
        search: async (_index, _body, call) => {
          readerSignal.push(call?.signal)
          return { took: 1, total: 0, hits: [] }
        },
      },
      writer: {
        index: async (_index, _doc, options) => {
          writeSignal.push(options?.signal)
          return { id: 'x', result: 'created', status: 201 }
        },
      },
      embed: {
        embed: async (_text, call) => {
          embedSignal.push(call?.signal)
          return VECTOR
        },
      },
    }

    const controller = new AbortController()
    const def = defineSaveTool(deps)
    await def.execute({ content: '转发信号验证' }, { signal: controller.signal } as unknown as ToolRunContext)

    assert.deepEqual(readerSignal, [controller.signal], '去重检索要带同一个 signal')
    assert.deepEqual(embedSignal, [controller.signal], '向量调用要带同一个 signal')
    assert.deepEqual(writeSignal, [controller.signal], '写入要带同一个 signal')
  })

  test('execute 返回的值满足声明的 output schema，render 给一行文本', async () => {
    const { fake } = await startSaveFake()
    try {
      const def = defineSaveTool(makeDeps(fake))
      const value = (await def.execute({ content: '一条事实' }, EXEC)) as Record<string, unknown>
      assert.deepEqual(validateJsonSchemaValue(def.output.schema, value), [])
      assert.deepEqual(def.output.render({ content: '一条事实' }, value as never), [
        { type: 'text', text: '已保存' },
      ])
    } finally {
      await fake.close()
    }
  })
})

/**
 * 阶段 24：写开关（governance.write）。
 *
 * 三条断言都围绕「闸在最前面」这个设计：拒绝时**不该**发生去重查询、
 * 不该花 embedding、不该写 ES——否则「只读」只是把结果盖住，代价照付。
 */
describe('写开关（阶段 24）', () => {
  test('readonly：拒绝写入，返回可读原因，且一次 ES 请求都不发', async () => {
    const { fake, written } = await startSaveFake()
    try {
      const result = await saveMemory(
        makeDeps(fake, { writeMode: 'readonly' }),
        { content: '只读模式下这条不该落库' },
      )
      assert.equal(result.status, 'rejected')
      assert.equal(result.memory_id, '')
      assert.match(result.text, /只读模式/)
      assert.match(result.reason ?? '', /governance\.write=readonly/)
      assert.equal(written.length, 0, '不该写入')
      assert.equal(fake.requests.length, 0, '闸在最前面：连去重查询都不该发')
    } finally {
      await fake.close()
    }
  })

  test('阶段 24.3：readonly 下 pinned=true 同样被拒（置顶不能绕过后门）', async () => {
    // 这条是 32 阶段留下的挂账：当时 pinned 参数还没进 SaveInput，测不了。
    // 现在闸在 saveMemory 最前面、pinned 只是入参之一——必须证明它没有单独的旁路。
    const { fake, written } = await startSaveFake()
    try {
      const result = await saveMemory(
        makeDeps(fake, { writeMode: 'readonly' }),
        { content: '只读模式下这条也不该置顶', pinned: true },
      )
      assert.equal(result.status, 'rejected')
      assert.match(result.reason ?? '', /governance\.write=readonly/)
      assert.equal(written.length, 0, '不能因为带 pinned 就写进去')
      assert.equal(fake.requests.length, 0, '闸在最前面：连去重查询都不该发')
    } finally {
      await fake.close()
    }
  })

  test('off：同样拒绝，但文案与 readonly 区分（更强表态）', async () => {
    const { fake } = await startSaveFake()
    try {
      const result = await saveMemory(
        makeDeps(fake, { writeMode: 'off' }),
        { content: '关闭写入时这条不该落库' },
      )
      assert.equal(result.status, 'rejected')
      assert.match(result.text, /彻底关闭/)
      assert.notEqual(result.text, '')
    } finally {
      await fake.close()
    }
  })

  test('改回 on 即恢复写入（回滚路径）', async () => {
    const { fake, written } = await startSaveFake()
    try {
      const result = await saveMemory(
        makeDeps(fake, { writeMode: 'on' }),
        { content: '恢复正常后这条应该落库' },
      )
      assert.equal(result.status, 'created')
      assert.equal(written.length, 1)
    } finally {
      await fake.close()
    }
  })

  test('按域覆盖：命中域用域上的值，未命中回落全局', async () => {
    const { fake, written } = await startSaveFake()
    try {
      const deps = makeDeps(fake, {
        writeMode: 'on',
        writeModeByDomain: { 'demo-data': 'readonly' },
      })
      const blocked = await saveMemory(deps, {
        content: 'demo-data 域被设为只读',
        domain: 'demo-data',
      })
      assert.equal(blocked.status, 'rejected')
      assert.equal(written.length, 0, '被域开关挡住')

      const allowed = await saveMemory(deps, {
        content: '其它域照常写',
        domain: 'demo-project',
      })
      assert.equal(allowed.status, 'created')
      assert.equal(written.length, 1, '未命中的域回落到全局 on')
    } finally {
      await fake.close()
    }
  })
})

describe('阶段 37：去重回执带 try_instead', () => {
  test('给出 memory_get 与 supersede 两条可执行下一步，并带上现有 id', async () => {
    const { fake } = await startSaveFake({ duplicate: { memoryId: 'existing-1' } })
    try {
      const result = await saveMemory(makeDeps(fake), { content: '一条事实' })
      assert.equal(result.status, 'merged')
      assert.equal(result.reason_code, 'duplicate', '机读原因码要能区分「哈希去重」')
      assert.ok(result.try_instead, '去重命中必须给下一步')
      assert.match(result.try_instead, /memory_get/)
      assert.match(result.try_instead, /memory_update_status/)
      assert.match(result.try_instead, /existing-1/, '建议里要带能直接用的 id')
      // 文本仍要自洽：先一句话说清「没重复写」
      assert.match(result.text, /已存在相同内容/)
    } finally {
      await fake.close()
    }
  })

  test('置顶成功时不给 supersede 建议（没有需要修正的东西）', async () => {
    const { fake } = await startSaveFake({ duplicate: { memoryId: 'existing-1' } })
    try {
      const reasons: string[] = []
      const result = await saveMemory(
        makeDeps(fake, { onInvalidated: (reason) => reasons.push(reason) }),
        { content: '一条事实', pinned: true },
      )
      assert.equal(result.try_instead, undefined)
      assert.match(result.text, /已按本次要求置为常驻/)
      assert.deepEqual(reasons, ['save-pinned-upgrade'], '去重分支升级 pinned 后必须通知注入缓存失效')
    } finally {
      await fake.close()
    }
  })
})

describe('阶段 38：并发写入的幂等补偿', () => {
  /** 有状态的假 ES：真的存文档、真的按 content_sha256 搜、真的删 */
  async function startStateful() {
    const docs = new Map<string, Record<string, unknown>>()
    const deleted: string[] = []
    const shas: string[] = []
    const writes: string[] = []
    const fake = await startFakeEs((req, res) => {
      if (req.path.includes('/_search')) {
        const body = JSON.parse(req.body || '{}') as {
          query?: { bool?: { filter?: unknown[] } }
          knn?: unknown
        }
        // kNN 一路返回空：本组用例只关心 sha 去重
        if (body.knn !== undefined) {
          sendJson(res, 200, { took: 1, hits: { total: { value: 0, relation: 'eq' }, hits: [] } })
          return
        }
        const filters = JSON.stringify(body.query?.bool?.filter ?? [])
        const sha = /"content_sha256":"([0-9a-f]{64})"/.exec(filters)?.[1]
        shas.push(sha ?? 'NONE')
        const hits = [...docs.entries()]
          .filter(([, doc]) => sha === undefined || doc.content_sha256 === sha)
          .map(([id, doc]) => ({ _id: id, _score: 1, _source: { memory_id: doc.memory_id ?? id } }))
        sendJson(res, 200, { took: 1, hits: { total: { value: hits.length, relation: 'eq' }, hits } })
        return
      }
      const match = /^\/[^/]+\/_doc\/([^/?]+)/.exec(req.path)
      if (match !== null && req.method === 'GET') {
        const id = decodeURIComponent(match[1] ?? '')
        const found = docs.get(id)
        if (!found) {
          sendJson(res, 404, { _index: 'x', _id: id, found: false })
          return
        }
        sendJson(res, 200, { _index: 'x', _id: id, found: true, _source: found })
        return
      }
      if (match !== null && req.method === 'DELETE') {
        const id = decodeURIComponent(match[1] ?? '')
        if (!docs.has(id)) {
          sendJson(res, 404, { _index: 'x', _id: id, found: false, result: 'not_found' })
          return
        }
        docs.delete(id)
        deleted.push(id)
        sendJson(res, 200, { _index: 'x', _id: id, result: 'deleted' })
        return
      }
      if (match !== null && (req.method === 'PUT' || req.method === 'POST')) {
        const id = decodeURIComponent(match[1] ?? '')
        writes.push(`${req.method} ${req.path}`)
        docs.set(id, JSON.parse(req.body || '{}') as Record<string, unknown>)
        sendJson(res, 201, { _index: 'x', _id: id, result: 'created' })
        return
      }
      sendJson(res, 400, { error: { type: 'bad_request', reason: `${req.method} ${req.path}` } })
    })
    return { fake, docs, deleted, shas, writes }
  }

  test('并发两次同内容：最终只留一条，两边返回同一个 id', async () => {
    const { fake, docs, deleted } = await startStateful()
    try {
      // 必须用不同 id：makeDeps 默认 newId 固定，两次并发会覆盖同一文档（测不出重复）
      let seq = 0
      const deps = makeDeps(fake, { newId: () => `id-${++seq}` })
      const [a, b] = await Promise.all([
        saveMemory(deps, { content: '并发写同一条' }),
        saveMemory(deps, { content: '并发写同一条' }),
      ])
      assert.equal(docs.size, 1, `只该留一条，实际 ${[...docs.keys()].join(',')}`)
      assert.equal(a.memory_id, b.memory_id, '两边都应指向被保留的那条')
      // 两种合法结局：要么一方在去重阶段就命中（删 0 次），要么双方都写了、一方撤销（删 1 次）
      assert.ok(deleted.length <= 1, `最多撤销一次，实际 ${deleted.length}`)
      assert.ok(
        [a.status, b.status].includes('merged'),
        `至少一边要如实说「合并了」，实际 ${a.status}/${b.status}`,
      )
    } finally {
      await fake.close()
    }
  })

  test('没有重复时不删自己', async () => {
    const { fake, docs, deleted } = await startStateful()
    try {
      const result = await saveMemory(makeDeps(fake), { content: '一条独立内容' })
      assert.equal(result.status, 'created')
      assert.equal(docs.size, 1)
      assert.deepEqual(deleted, [], '没有并发就不该有删除')
    } finally {
      await fake.close()
    }
  })

  test('并发写不同内容：两条都留（不能把异义内容当成重复）', async () => {
    const { fake, docs, shas, writes } = await startStateful()
    try {
      let seq = 0
      const deps = makeDeps(fake, { newId: () => `diff-${++seq}` })
      await Promise.all([
        saveMemory(deps, { content: '内容甲' }),
        saveMemory(deps, { content: '内容乙' }),
      ])
      assert.equal(docs.size, 2, `shas=${shas.join(',')} docs=${[...docs.keys()].join(',')} writes=${writes.join(' | ')}`)
    } finally {
      await fake.close()
    }
  })

  test('阶段 54 / E9：同一内容重放两次只写一条（content_sha256 即幂等键）', async () => {
    const { fake, docs, writes } = await startStateful()
    try {
      let seq = 0
      const deps = makeDeps(fake, { newId: () => `idem-${++seq}` })
      const first = await saveMemory(deps, { content: '幂等重放的一条事实' })
      const second = await saveMemory(deps, { content: '幂等重放的一条事实' })
      assert.equal(first.status, 'created')
      assert.equal(second.status, 'merged')
      assert.equal(second.memory_id, first.memory_id)
      assert.equal(docs.size, 1, `重放不应产生第二条，实际 ${docs.size}（writes=${writes.length}）`)
    } finally {
      await fake.close()
    }
  })

  test('阶段 54 / E9：写序无关——两条事实按两种顺序写入，最终集合一致', async () => {
    const run = async (order: readonly string[]) => {
      const { fake, docs } = await startStateful()
      try {
        let seq = 0
        const deps = makeDeps(fake, { newId: () => `ord-${++seq}` })
        for (const content of order) await saveMemory(deps, { content })
        return [...docs.values()].map((doc) => String(doc.content)).sort()
      } finally {
        await fake.close()
      }
    }
    const forward = await run(['第一条事实：重启前先同步', '第二条事实：改动后要跑全量测试'])
    const reverse = await run(['第二条事实：改动后要跑全量测试', '第一条事实：重启前先同步'])
    assert.deepEqual(forward, reverse)
    assert.equal(forward.length, 2)

    // 同一份存储上把顺序重放一遍：应全部命中去重（merged），不产生新条目
    const { fake, docs } = await startStateful()
    try {
      let seq = 0
      const deps = makeDeps(fake, { newId: () => `replay-${++seq}` })
      await saveMemory(deps, { content: '事实甲：写序无关' })
      await saveMemory(deps, { content: '事实乙：重放幂等' })
      const replayA = await saveMemory(deps, { content: '事实乙：重放幂等' })
      const replayB = await saveMemory(deps, { content: '事实甲：写序无关' })
      assert.equal(replayA.status, 'merged')
      assert.equal(replayB.status, 'merged')
      assert.equal(docs.size, 2, '逆序重放不应新增')
    } finally {
      await fake.close()
    }
  })
})

describe('阶段 45：写后回读', () => {
  test('回读一致：不出现 read_back 字段（正常路径不增加回执噪音）', async () => {
    const { fake } = await startSaveFake()
    try {
      const def = defineSaveTool(makeDeps(fake))
      const value = (await def.execute({ content: '回读一致' }, EXEC)) as Record<string, unknown>
      assert.equal('read_back' in value, false)
    } finally {
      await fake.close()
    }
  })

  test('第一次回读不一致 → 重写一次并确认，read_back=retried', async () => {
    const { fake, written } = await startSaveFake({ corruptReads: 1 })
    try {
      const def = defineSaveTool(makeDeps(fake))
      const value = (await def.execute({ content: '回读重试' }, EXEC)) as Record<string, unknown>
      assert.equal(value.read_back, 'retried')
      assert.equal(written.length, 2, '第一次不一致时必须重写一次')
    } finally {
      await fake.close()
    }
  })

  test('重写后仍不一致 → read_back=failed，但 status 仍是 created（写入已生效）', async () => {
    const { fake } = await startSaveFake({ corruptReads: 2 })
    try {
      const def = defineSaveTool(makeDeps(fake))
      const value = (await def.execute({ content: '回读失败' }, EXEC)) as Record<string, unknown>
      assert.equal(value.read_back, 'failed')
      assert.equal(value.status, 'created', '回读失败不等于写入失败')
      assert.match(String(value.text), /回读不一致/)
    } finally {
      await fake.close()
    }
  })

  test('读端点没有 get 能力 → 视为不可用：不重写、也不报 failed', async () => {
    const { fake, written } = await startSaveFake()
    try {
      const deps = makeDeps(fake)
      // 老调用点 / 只读账号可能没有单文档读能力：此时回读应当静默跳过
      deps.reader = { search: deps.reader.search.bind(deps.reader) }
      const result = await saveMemory(deps, { content: '读端点不可用' })
      assert.equal(result.status, 'created')
      assert.equal('read_back' in result, false)
      assert.equal(written.length, 1, '不可用不能触发重写')
    } finally {
      await fake.close()
    }
  })
})
