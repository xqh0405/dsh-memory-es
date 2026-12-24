/**
 * 阶段 40：自动记忆捕获的判定层。
 *
 * 重点在「不添乱」：只在回合结束、空闲到点、有用户发言时动手；
 * 抽不出来就不写，抽失败不抛；次数与间隔都封顶。这些失败方式都必须是"跳过"，不是"报错"。
 */

import assert from 'node:assert/strict'
import { describe, test } from 'node:test'

import {
  buildTurnTranscript,
  createAutoCapture,
  DEFAULT_AUTO_CAPTURE,
  isLowValueFact,
  parseFacts,
  type AutoCaptureAgent,
  type AutoCaptureConfig,
  type AutoCaptureEvent,
} from '../src/memory/autoCapture.ts'

const ev = (type: string, data?: unknown): AutoCaptureEvent => ({ type, data })

function turnEvents(turn: number, userText = '帮我看下这个 502，我怀疑是上游超时'): AutoCaptureEvent[] {
  return [
    ev('turn/start', { turn }),
    ev('system/message', { turn, step: 1, message: { role: 'system', content: '系统提示' } }),
    ev('user/message', { turn, step: 1, message: { role: 'user', content: [{ type: 'text', text: userText }] } }),
    ev('tool/call', { turn, step: 1 }),
    ev('tool/result', { turn, step: 1 }),
    ev('assistant/message', { turn, step: 1, message: { role: 'assistant', content: '根因是 upstream 的 read timeout 配成了 5s；约定 nginx 侧统一 30s' } }),
    ev('turn/end', { turn, reason: 'stop' }),
  ]
}

function agentOf(events: readonly AutoCaptureEvent[], status = 'idle'): AutoCaptureAgent {
  return { id: 's1', status, session: { snapshotEvents: () => events } }
}

/** 手动时钟：不真等 30 秒，也不依赖 node:test 的 mock 计时器 */
function makeClock() {
  let now = 0
  let nextId = 1
  let queue: Array<{ id: number; at: number; fn: () => void }> = []
  return {
    setTimeoutFn: (fn: () => void, ms: number) => {
      const id = nextId++
      queue.push({ id, at: now + ms, fn })
      return id
    },
    clearTimeoutFn: (handle: unknown) => {
      queue = queue.filter((t) => t.id !== handle)
    },
    now: () => now,
    /** 推进时间并跑掉所有到期任务，再让出几个微任务让 async 的 run() 落定 */
    async advance(ms: number) {
      now += ms
      const due = queue.filter((t) => t.at <= now)
      queue = queue.filter((t) => t.at > now)
      for (const t of due) t.fn()
      for (let i = 0; i < 5; i += 1) await new Promise((r) => setImmediate(r))
    },
    pending: () => queue.length,
  }
}

const CFG: AutoCaptureConfig = { ...DEFAULT_AUTO_CAPTURE, enabled: true, idleMs: 1000, minIntervalMs: 5000 }

describe('buildTurnTranscript', () => {
  test('只取目标回合的 user/assistant，工具事件只计数', () => {
    const events = [...turnEvents(1), ...turnEvents(2, '第二个回合的问题')]
    const turn1 = buildTurnTranscript(events, 1, 10_000)
    assert.equal(turn1.toolCalls, 1)
    assert.equal(turn1.hasUserText, true)
    assert.match(turn1.text, /502/)
    assert.doesNotMatch(turn1.text, /第二个回合/)

    const turn2 = buildTurnTranscript(events, 2, 10_000)
    assert.match(turn2.text, /第二个回合/)
    assert.doesNotMatch(turn2.text, /502/)
  })

  test('超长时保留尾部（最近的对话才有信息量）', () => {
    const events = turnEvents(1, 'A'.repeat(500) + '尾部关键')
    const got = buildTurnTranscript(events, 1, 100)
    assert.equal(got.text.length, 100)
    assert.match(got.text, /尾部关键/)
  })

  test('没有用户发言的回合要被识别出来（注入上下文不算）', () => {
    const events = [ev('turn/start', { turn: 1 }), ev('assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: '好的' } })]
    const got = buildTurnTranscript(events, 1, 10_000)
    assert.equal(got.hasUserText, false)
  })

  test('阶段 52.2：压缩 checkpoint（source.kind=compact-checkpoint）不进 transcript，也不算用户发言', () => {
    const checkpoint = {
      role: 'user',
      source: { kind: 'compact-checkpoint', compactionId: 'c1' },
      content: [{
        type: 'text',
        text: '<compacted-summary>之前聊了很多</compacted-summary><recent-messages>被引用的旧对话</recent-messages>',
      }],
    }
    const events = [
      ev('turn/start', { turn: 1 }),
      ev('user/message', { turn: 1, step: 1, message: checkpoint }),
      ev('user/message', { turn: 1, step: 1, message: { role: 'user', source: { kind: 'human' }, content: '真正的问题' } }),
    ]
    const got = buildTurnTranscript(events, 1, 10_000)
    assert.doesNotMatch(got.text, /compacted-summary|recent-messages|之前聊了很多/, '压缩 checkpoint 不能当用户发言')
    assert.match(got.text, /真正的问题/)
    assert.equal(got.hasUserText, true)

    // 只有 checkpoint 的回合：没有任何用户发言，不该触发自动捕获
    const onlyCheckpoint = [ev('turn/start', { turn: 2 }), ev('user/message', { turn: 2, step: 1, message: checkpoint })]
    const only = buildTurnTranscript(onlyCheckpoint, 2, 10_000)
    assert.equal(only.hasUserText, false, 'checkpoint 不能把 hasUserText 置真')
    assert.equal(only.text, '')

    // 真实 DSH 0.3 事件是裸 UserMessage（source 直接在 data 上），也要能识别
    const bare = [
      ev('turn/start', { turn: 3 }),
      ev('user/message', { ...checkpoint, turn: 3 }),
      ev('assistant/message', { turn: 3, step: 1, message: { role: 'assistant', content: '好的' } }),
    ]
    const bareGot = buildTurnTranscript(bare, 3, 10_000)
    assert.equal(bareGot.hasUserText, false)
    assert.doesNotMatch(bareGot.text, /compacted-summary/)
  })
})

describe('parseFacts', () => {
  test('容忍代码块围栏与前后解释', () => {
    const raw = '好的，结论如下：\n```json\n["上游超时配成 5s 导致 502","改法是把 read timeout 提到 30s"]\n```'
    assert.deepEqual(parseFacts(raw, 5), ['上游超时配成 5s 导致 502', '改法是把 read timeout 提到 30s'])
  })

  test('条数与长度都设闸：太短、太长、非字符串一律丢弃', () => {
    const raw = JSON.stringify(['短', '这是一条长度正常的事实描述', 'X'.repeat(600), 42, '第三条正常的事实描述在这里'])
    const got = parseFacts(raw, 2)
    assert.equal(got.length, 2)
    assert.ok(got.every((f) => f.length >= 8 && f.length <= 500))
  })

  test('不是数组 / 解析不了就返回空数组，不抛', () => {
    assert.deepEqual(parseFacts('没有事实', 3), [])
    assert.deepEqual(parseFacts('{"a":1}', 3), [])
    assert.deepEqual(parseFacts('[坏了', 3), [])
  })
})

describe('createAutoCapture', () => {
  function setup(overrides: Partial<AutoCaptureConfig> = {}, deps: { extract?: boolean } = {}) {
    const clock = makeClock()
    const saved: string[] = []
    const logs: Array<Record<string, unknown>> = []
    const capture = createAutoCapture({
      config: { ...CFG, ...overrides },
      extract: async () => (deps.extract === false ? null : ['根因是上游 read timeout 配成 5s', '约定：nginx 侧统一 30s']),
      save: async (fact) => {
        saved.push(fact)
        return true
      },
      log: (e) => logs.push(e),
      now: clock.now,
      setTimeoutFn: clock.setTimeoutFn,
      clearTimeoutFn: clock.clearTimeoutFn,
    })
    return { capture, clock, saved, logs }
  }

  test('默认关闭：不起定时器、不读会话', () => {
    const { capture, clock } = setup({ enabled: false })
    capture.onTurnStopping({ agent: agentOf(turnEvents(1)), turn: 1 })
    assert.equal(clock.pending(), 0)
  })

  test('空闲到点后抽两条、落两条', async () => {
    const { capture, clock, saved, logs } = setup()
    capture.onTurnStopping({ agent: agentOf(turnEvents(1)), turn: 1 })
    assert.equal(clock.pending(), 1)
    await clock.advance(999)
    assert.equal(saved.length, 0, '没到点之前不该动手')
    await clock.advance(1)
    assert.deepEqual(saved, ['根因是上游 read timeout 配成 5s', '约定：nginx 侧统一 30s'])
    assert.ok(logs.some((l) => l.event === 'auto_capture_done'))
  })

  test('用户接着聊：前一个待跑任务被取消，只跑最后一回合', async () => {
    const { capture, clock, saved } = setup()
    capture.onTurnStopping({ agent: agentOf(turnEvents(1)), turn: 1 })
    await clock.advance(500)
    capture.onTurnStopping({ agent: agentOf(turnEvents(2)), turn: 2 })
    assert.equal(clock.pending(), 1)
    await clock.advance(1000)
    assert.equal(saved.length, 2, '只应该跑一次')
  })

  test('最小间隔内再触发：等够间隔再跑，不丢', async () => {
    const { capture, clock, saved } = setup({ minIntervalMs: 5000 })
    capture.onTurnStopping({ agent: agentOf(turnEvents(1)), turn: 1 })
    await clock.advance(1000)
    assert.equal(saved.length, 2)

    // 立刻再来一回合：应当排到「上次 + 5s」之后
    capture.onTurnStopping({ agent: agentOf(turnEvents(2)), turn: 2 })
    await clock.advance(1000 + 3000)
    assert.equal(saved.length, 2, '间隔没到不该动手')
    await clock.advance(2000)
    assert.equal(saved.length, 4)
  })

  test('单会话次数上限：到顶后不再排任务', async () => {
    const { capture, clock, saved } = setup({ maxPerSession: 1, minIntervalMs: 0 })
    capture.onTurnStopping({ agent: agentOf(turnEvents(1)), turn: 1 })
    await clock.advance(1000)
    assert.equal(saved.length, 2)
    capture.onTurnStopping({ agent: agentOf(turnEvents(2)), turn: 2 })
    assert.equal(clock.pending(), 0)
    await clock.advance(10_000)
    assert.equal(saved.length, 2)
  })

  test('turn-stopping 时 agent 仍是 running 也照跑（2026-11-28 实测：这道门曾把每回合都挡掉）', async () => {
    const { capture, clock, saved, logs } = setup()
    capture.onTurnStopping({ agent: agentOf(turnEvents(1), 'running'), turn: 1 })
    await clock.advance(1000)
    assert.equal(saved.length, 2, '状态是 running 不是跳过理由：turn-stopping 之后照样要抽')
  })

  test('对话太短或没有用户发言：不调模型', async () => {
    let called = 0
    const clock = makeClock()
    const capture = createAutoCapture({
      config: { ...CFG },
      extract: async () => {
        called += 1
        return []
      },
      save: async () => true,
      log: () => {},
      now: clock.now,
      setTimeoutFn: clock.setTimeoutFn,
      clearTimeoutFn: clock.clearTimeoutFn,
    })
    capture.onTurnStopping({ agent: agentOf([ev('turn/start', { turn: 1 }), ev('assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: '嗯' } })]), turn: 1 })
    await clock.advance(1000)
    assert.equal(called, 0)
  })

  test('抽取失败不抛、不写库', async () => {
    const { capture, clock, saved, logs } = setup({}, { extract: false })
    capture.onTurnStopping({ agent: agentOf(turnEvents(1)), turn: 1 })
    await clock.advance(1000)
    assert.equal(saved.length, 0)
    assert.ok(logs.some((l) => l.event === 'auto_capture_extract_failed'))
  })

  test('单条落库失败不影响后续', async () => {
    const clock = makeClock()
    const saved: string[] = []
    const capture = createAutoCapture({
      config: { ...CFG },
      extract: async () => ['第一条正常的事实描述', '第二条会炸的事实描述'],
      save: async (fact) => {
        if (fact.includes('炸')) throw new Error('es 抖动')
        saved.push(fact)
        return true
      },
      log: () => {},
      now: clock.now,
      setTimeoutFn: clock.setTimeoutFn,
      clearTimeoutFn: clock.clearTimeoutFn,
    })
    capture.onTurnStopping({ agent: agentOf(turnEvents(1)), turn: 1 })
    await clock.advance(1000)
    assert.deepEqual(saved, ['第一条正常的事实描述'])
  })

  test('dispose 之后不再动手', async () => {
    const { capture, clock, saved } = setup()
    capture.onTurnStopping({ agent: agentOf(turnEvents(1)), turn: 1 })
    capture.dispose()
    assert.equal(clock.pending(), 0)
    await clock.advance(10_000)
    assert.equal(saved.length, 0)
  })

  test('阶段 55：事实含原文没有的关键值 → 丢弃并记日志；sourceSupport=off 时放行', async () => {
    const make = async (sourceSupport: AutoCaptureConfig['sourceSupport']) => {
      const clock = makeClock()
      const saved: string[] = []
      const logs: Array<Record<string, unknown>> = []
      const capture = createAutoCapture({
        config: { ...CFG, sourceSupport },
        extract: async () => ['根因是 upstream 的 read timeout 配成了 999ms', '约定：nginx 侧统一 30s'],
        save: async (fact) => {
          saved.push(fact)
          return true
        },
        log: (e) => logs.push(e),
        now: clock.now,
        setTimeoutFn: clock.setTimeoutFn,
        clearTimeoutFn: clock.clearTimeoutFn,
      })
      capture.onTurnStopping({ agent: agentOf(turnEvents(1)), turn: 1 })
      await clock.advance(1000)
      return { saved, logs }
    }

    const loose = await make('loose')
    assert.deepEqual(loose.saved, ['约定：nginx 侧统一 30s'], '999ms 不在原文，应被丢弃')
    const rejectLog = loose.logs.find((l) => l.event === 'auto_capture_reject_unsupported')
    assert.ok(
      rejectLog !== undefined && rejectLog.missing_count === 1 && Number(rejectLog.fact_chars) > 0,
      '拒绝要记日志（数量/长度）',
    )
    assert.equal(JSON.stringify(loose.logs).includes('999ms'), false, '拒绝日志绝不能带出事实/缺失值原文')
    assert.equal(JSON.stringify(loose.logs).includes('根因是 upstream'), false, '拒绝日志绝不能带出事实正文')

    const off = await make('off')
    assert.equal(off.saved.length, 2, 'off 关闭校验后照旧全存')
  })
})

describe('健壮性（2026-11-28 审计修复）', () => {
  /** 可手动控制 resolve 的假抽取 */
  function deferredExtract() {
    let resolveFn: (v: string[] | null) => void = () => {}
    let rejectFn: (e: unknown) => void = () => {}
    let aborted = false
    const extract = (_t: string, signal: AbortSignal) =>
      new Promise<string[] | null>((resolve, reject) => {
        resolveFn = resolve
        rejectFn = reject
        signal.addEventListener('abort', () => {
          aborted = true
          reject(new Error('aborted'))
        })
      })
    return { extract, resolve: (v: string[] | null) => resolveFn(v), reject: (e: unknown) => rejectFn(e), aborted: () => aborted }
  }

  function makeCapture(opts: { extract: (t: string, s: AbortSignal) => Promise<string[] | null>; save?: (f: string) => Promise<boolean>; config?: Partial<AutoCaptureConfig> }) {
    const clock = makeClock()
    const logs: Array<Record<string, unknown>> = []
    const saved: string[] = []
    const capture = createAutoCapture({
      config: { ...CFG, ...(opts.config ?? {}) },
      extract: opts.extract,
      save: opts.save ?? (async (fact) => { saved.push(fact); return true }),
      log: (e) => logs.push(e),
      now: clock.now,
      setTimeoutFn: clock.setTimeoutFn,
      clearTimeoutFn: clock.clearTimeoutFn,
    })
    return { capture, clock, logs, saved }
  }

  test('抽取超时会被 abort，会话不会永久卡在 running', async () => {
    const d = deferredExtract()
    const { capture, clock, logs } = makeCapture({ extract: d.extract, config: { timeoutMs: 5000 } })
    capture.onTurnStopping({ agent: agentOf(turnEvents(1)), turn: 1 })
    await clock.advance(1000)
    assert.equal(d.aborted(), false, '还在抽取中，不该提前 abort')
    await clock.advance(5000)
    assert.equal(d.aborted(), true, '到点必须 abort')
    assert.equal(capture.snapshot().running, false, '超时后必须放开 running，否则永久停摆')
    assert.ok(logs.some((l) => l.event === 'auto_capture_failed'))
  })

  test('抽取失败也计入最小间隔，不会每回合重烧模型', async () => {
    let calls = 0
    const { capture, clock } = makeCapture({
      extract: async () => { calls += 1; return null },
      config: { minIntervalMs: 5000 },
    })
    capture.onTurnStopping({ agent: agentOf(turnEvents(1)), turn: 1 })
    await clock.advance(1000)
    assert.equal(calls, 1)
    // 紧接着又来一回合：失败也应当被最小间隔挡住（原来会立刻再试）
    capture.onTurnStopping({ agent: agentOf(turnEvents(2)), turn: 2 })
    await clock.advance(1000)
    assert.equal(calls, 1, '失败后不该在间隔内重试')
  })

  test('maxPerSession=0 表示不限制（与配置说明一致）', async () => {
    const { capture, clock, saved } = makeCapture({ extract: async () => ['一条正常长度的事实描述'], config: { maxPerSession: 0, minIntervalMs: 0 } })
    for (const turn of [1, 2, 3]) {
      capture.onTurnStopping({ agent: agentOf(turnEvents(turn)), turn })
      await clock.advance(1000)
    }
    assert.equal(saved.length, 3, '0 = 不限制，三次都该跑')
  })

  test('dispose 会中断在途抽取，且不再写库', async () => {
    const d = deferredExtract()
    const { capture, clock, saved } = makeCapture({ extract: d.extract })
    capture.onTurnStopping({ agent: agentOf(turnEvents(1)), turn: 1 })
    await clock.advance(1000)
    capture.dispose()
    assert.equal(d.aborted(), true, 'dispose 必须 abort 在途调用')
    d.resolve(['这条不该被写入的事实描述'])
    await clock.advance(10)
    assert.equal(saved.length, 0, '卸载后不能再写库')
  })

  test('snapshotEvents 抛错不会变成 unhandledRejection', async () => {
    const { capture, clock, logs } = makeCapture({ extract: async () => [] })
    const boom: AutoCaptureAgent = {
      id: 's1',
      status: 'idle',
      session: { snapshotEvents: () => { throw new Error('session log broken') } },
    }
    assert.doesNotThrow(() => capture.onTurnStopping({ agent: boom, turn: 1 }))
    await clock.advance(1000)   // 定时器里是裸 void run()，抛错必须被 run 内部吃掉
    assert.ok(logs.some((l) => l.event === 'auto_capture_failed' && String(l.error).includes('session log broken')))
    assert.equal(capture.snapshot().running, false)
  })

  test('一个会话在跑不影响另一个会话', async () => {
    const d = deferredExtract()
    const { capture, clock, saved } = makeCapture({ extract: d.extract })
    capture.onTurnStopping({ agent: agentOf(turnEvents(1)), turn: 1 })
    await clock.advance(1000)                 // 会话 s1 进入抽取
    const other = { id: 's2', status: 'idle', session: { snapshotEvents: () => turnEvents(1) } }
    capture.onTurnStopping({ agent: other, turn: 1 })
    await clock.advance(1000)                 // s2 也到点
    assert.equal(capture.snapshot().running, true)
    d.resolve(['会话二正常写入的一条事实'])
    await clock.advance(10)
    assert.deepEqual(saved, ['会话二正常写入的一条事实'], 's2 不该被 s1 阻塞')
  })
})

// ── 2026-11-28：确定性过滤器（推测 / 自指） ────────────────────────────────
describe('低价值事实过滤', () => {
  test('推测类一律丢掉（实测把错误猜测记成了事实）', () => {
    // 真事：模型把我们讨论里的错误结论写进了库，而实测是 33 秒、401 从来不是瓶颈
    assert.equal(isLowValueFact('自动捕获钩子的每轮执行耗时约为 30 秒，主要由于等待本地 401；移除后预期耗时将降至几秒'), true)
    assert.equal(isLowValueFact('重启进程会导致待执行任务被取消，该行为属于设计预期'), true)
    assert.equal(isLowValueFact('自动捕获写入的内容应避免包含本次排查过程等自指性描述'), true)
  })

  test('自指开头一律丢掉', () => {
    assert.equal(isLowValueFact('本次排查先看了日志再改代码'), true)
    assert.equal(isLowValueFact('刚才那条日志只是 turn-stopping'), true)
  })

  test('复现性描述里的「可能」不能误伤', () => {
    assert.equal(isLowValueFact('并发写入时可能重复落库，可用 refresh=wait_for 缓解'), false)
    assert.equal(isLowValueFact('agent 的会话事件在 agent.session.snapshotEvents()，不在 agent 上'), false)
  })

  test('parseFacts 会把这批词挡在落库之前', () => {
    const raw = JSON.stringify([
      'agent 的会话事件在 agent.session.snapshotEvents()，不在 agent 上',
      '本次排查先看了日志再改代码',
      '自动捕获耗时预期将降至几秒',
      '并发写入时可能重复落库，可用 refresh=wait_for 缓解',
    ])
    assert.deepEqual(parseFacts(raw, 5), [
      'agent 的会话事件在 agent.session.snapshotEvents()，不在 agent 上',
      '并发写入时可能重复落库，可用 refresh=wait_for 缓解',
    ])
  })
})
