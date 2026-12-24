/**
 * 自动记忆捕获（阶段 40）：回合结束后由后台抽一次，**只新增、不合并**。
 *
 * 形状抄的是两条被验证过的做法，不是自己拍的：
 *  · mem0 v3：单遍抽取 + 只 ADD，写入端不做冲突消解——第二次模型调用是最贵的成本项，
 *    而个人场景里「新的排前面」加上既有的 supersede 机制已经够用；
 *  · dsh-mnemon：回合结束（`agent/turn-stopping`）之后先空闲一段时间再跑，主对话零额外延迟。
 *
 * 四条纪律：
 *  1. **不阻塞**：挂 turn-stopping，起定时器后立即返回；
 *  2. **不打扰**：任何失败只打日志——自动记忆挂了不该影响对话；
 *  3. **不刷屏**：单会话次数上限 + 两次之间最小间隔，宁可少记；
 *  4. **不猜**：抽取模型返回空数组就是「本回合没有值得记的」，不硬凑。
 *
 * @module dsh-memory-es/memory/autoCapture
 */

import { unsupportedKeyValues, type SourceSupportMode } from './sourceSupport.ts'

/** 捕获参数。默认值来自 mnemon 的实测节奏（30s 空闲 / 5min 间隔 / 单会话 20 次）。 */
export interface AutoCaptureConfig {
  enabled: boolean
  /** 回合结束后等多久（毫秒）再动手；用户接着提问会重置 */
  idleMs: number
  /** 两次捕获之间的最小间隔 */
  minIntervalMs: number
  /** 单会话最多捕获几次（防止长时间会话无限跑） */
  maxPerSession: number
  /** 喂给模型的对话文本上限（字符）；超出留尾部 */
  maxContextChars: number
  /** 一次最多落几条 */
  maxFacts: number
  /** 落库用的业务域 */
  domain: string
  /** 抽取的 maxTokens（本地模型没有按量计费，给宽一点） */
  localMaxTokens: number
  /** 单次抽取的硬超时；到点 abort。没有它，一次不返回的调用会把这个会话永久卡住 */
  timeoutMs: number
  /** 阶段 55：抽取事实的关键值是否必须出现在对话原文（off/loose/strict） */
  sourceSupport: SourceSupportMode
}

export const DEFAULT_AUTO_CAPTURE: AutoCaptureConfig = {
  enabled: false,
  idleMs: 30_000,
  minIntervalMs: 300_000,
  maxPerSession: 20,
  maxContextChars: 24_000,
  maxFacts: 3,
  domain: 'general',
  localMaxTokens: 1_200,
  timeoutMs: 60_000,
  sourceSupport: 'loose',
}

/** 结构性类型：只要这几个成员，不把 dsh-session 变成运行时依赖 */
export interface AutoCaptureEvent {
  readonly type: string
  /** 事件载荷：不对外约束形状（dsh-session 的事件类型带 seq/time 等额外字段），内部按需收窄 */
  readonly data?: unknown
}

export interface AutoCaptureAgent {
  readonly id: string
  readonly status?: string
  /**
   * 会话日志。**在 `agent.session` 上，不在 agent 自己身上**——
   * 2026-11-28 实测踩坑：写成 `agent.snapshotEvents()` 会 TypeError，
   * 而它被 try 吞掉、日志又不落盘，表现为「自动捕获一次都没跑」。
   */
  readonly session: { snapshotEvents(): readonly AutoCaptureEvent[] }
}

export interface AutoCaptureDeps {
  config: AutoCaptureConfig
  /**
   * 抽取模型调用。返回事实数组；**约定不抛**，失败返回 null。
   * 由插件层注入（本地 qwen3-4b 优先、云端回落），模块本身不知道模型是谁。
   */
  extract: (transcript: string, signal: AbortSignal) => Promise<string[] | null>
  /** 落库。走 saveMemory（含去重与准入），返回是否真的写进去了 */
  save: (fact: string) => Promise<boolean>
  log?: (event: Record<string, unknown>) => void
  now?: () => number
  /** 可注入的定时器（测试用） */
  setTimeoutFn?: (fn: () => void, ms: number) => unknown
  clearTimeoutFn?: (handle: unknown) => void
}

export const AUTO_CAPTURE_SYSTEM = [
  '你是记忆整理器。从一段开发对话里，抽取**下次还能用上**的事实。',
  '只抽这四类：① 用户的稳定偏好或明确要求；② 非显然的决定及其原因（尤其被否掉的方案）；',
  '③ 可复现的坑：现象 + 根因 + 修法；④ 约定、路径、口径的变化。',
  '绝对不要抽：',
  '- 本次排查或操作的过程本身（「我先看了日志」「后台任务会在 40 秒后写文件」',
  '  「钩子在这一轮结束触发」这类）。它们在下一轮就没有价值，属于流水账；',
  '- 指代不清的内容（「它」「这个」「刚才那一步」）：脱离对话便无法知道指向什么；',
  '- 临时进度、可以现查的代码细节、寒暄、未验证的猜测、整段日志。',
  '每条一句话，脱离这段对话也能独立成立；主语要写清楚（谁 / 哪个项目 / 哪个文件）；不超过 200 字。',
  '不要写「用户说」「助手说」这类前缀，也不要写「本次」「本轮」。',
  '宁少勿多：宁可返回空数组，也不要用过程记录凑数。',
  '只输出 JSON 数组，形如 ["事实一","事实二"]，不要任何解释或代码块围栏。',
].join('\n')

/** 单条事实的长度闸：太短没信息，太长说明在抄对话 */
const MIN_FACT_CHARS = 8
const MAX_FACT_CHARS = 500

function textOfContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  let out = ''
  for (const part of content) {
    if (part !== null && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string') {
      out += (part as { text: string }).text
    }
  }
  return out
}

/** 事件里取消息正文：兼容 `{message}` 包装与裸 message 两种落库形状 */
function messageOfEvent(event: AutoCaptureEvent): { role: string; text: string; sourceKind: string } | null {
  const data = event.data
  if (data === null || data === undefined || typeof data !== 'object') return null
  const wrapped = (data as { message?: unknown }).message
  const message = wrapped !== null && typeof wrapped === 'object' ? wrapped : data
  const role = (message as { role?: unknown }).role
  const text = textOfContent((message as { content?: unknown }).content)
  if (typeof role !== 'string' || text.trim() === '') return null
  const source = (message as { source?: unknown }).source
  const sourceKind =
    source !== null && typeof source === 'object' && typeof (source as { kind?: unknown }).kind === 'string'
      ? (source as { kind: string }).kind
      : ''
  return { role, text, sourceKind }
}

export interface TurnTranscript {
  text: string
  /** 本回合的工具调用次数；0 通常意味着只是聊天，不值得抽 */
  toolCalls: number
  hasUserText: boolean
}

/**
 * 把某一回合的消息拼成纯文本。**只取 user / assistant**：
 * 工具结果动辄几 KB，塞进去只会挤掉真正的对话内容，还烧 token。
 */
export function buildTurnTranscript(
  events: readonly AutoCaptureEvent[],
  turn: number,
  maxChars: number,
): TurnTranscript {
  let current = Number.NaN
  let toolCalls = 0
  let hasUserText = false
  const lines: string[] = []

  for (const event of events) {
    const data = (event.data ?? {}) as { turn?: unknown }
    if (event.type === 'turn/start') {
      current = typeof data.turn === 'number' ? data.turn : Number.NaN
      continue
    }
    // 没有 turn/start 的会话（老日志 / 子代理）按「当前回合」兜底
    const eventTurn = typeof data.turn === 'number' ? data.turn : current
    if (eventTurn !== turn) continue

    if (event.type === 'tool/call') {
      toolCalls += 1
      continue
    }
    if (event.type !== 'user/message' && event.type !== 'assistant/message') continue

    const msg = messageOfEvent(event)
    if (msg === null) continue
    // 阶段 52.2：DSH 0.3.0-rc.4 起，压缩 checkpoint 以 user/message（source.kind='compact-checkpoint'）
    // 出现，正文是压缩摘要与 <recent-messages> 引用，不是用户真说的话。不过滤就会被当成
    // 用户发言喂给抽取模型（稀释上下文、产出低质事实），也不能计入 hasUserText。
    if (msg.sourceKind === 'compact-checkpoint') continue
    // 注入的上下文（文件变更提示、skill 正文）也算 user 角色，但不代表用户真说了什么
    if (msg.role === 'user') hasUserText = true
    lines.push(`${msg.role === 'user' ? '用户' : '助手'}：${msg.text.trim()}`)
  }

  let text = lines.join('\n\n')
  if (text.length > maxChars) text = text.slice(text.length - maxChars)
  return { text, toolCalls, hasUserText }
}

/** 从模型输出里挖出 JSON 数组。模型偶尔会套 ```json 围栏或前后带解释，都容忍。 */
/**
 * 推测类措辞：**还没验证的预测不能当事实**。
 *
 * 2026-11-28 实测：模型把我们讨论中的错误猜测（「耗时主要是等本地 401，去掉后预期降到几秒」）
 * 当事实写了进去，而实测是 33 秒、401 从来不是瓶颈。这类内容比空白更糟——
 * 以后检索到它会把人带错方向。所以提示词之外再加一道确定性硬过滤。
 *
 * 只挡「对未来的预期 / 明确的推测词」，**不挡**「X 可能导致 Y」这种坑的描述：
 * 「可能」是复现性描述里的常用词（并发时可能重复写入），挡了会误伤真知识。
 */
const SPECULATION_PATTERN = /(预期[^，。]{0,12}(降|减少|变快|改善)|预计[^，。]{0,12}(降|减少|变快)|属于设计预期|应避免|推测|大概会|将要[^，。]{0,8}(降|减少|变))/

/** 自指开头：说的是「我们刚才干了什么」，不是知识 */
const SELF_REFERENCE_PATTERN = /^\s*(本次|本轮|这一轮|刚才|上面|前面|接下来|接下来我们)/

/** 一条候选是否该丢（推测 / 自指）；导出给单测钉住 */
export function isLowValueFact(fact: string): boolean {
  return SPECULATION_PATTERN.test(fact) || SELF_REFERENCE_PATTERN.test(fact)
}

export function parseFacts(raw: string, maxFacts: number): string[] {
  const start = raw.indexOf('[')
  const end = raw.lastIndexOf(']')
  if (start < 0 || end <= start) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(raw.slice(start, end + 1))
  } catch {
    return []
  }
  if (!Array.isArray(parsed)) return []
  const facts: string[] = []
  for (const item of parsed) {
    if (typeof item !== 'string') continue
    const fact = item.replace(/\s+/g, ' ').trim()
    if (fact.length < MIN_FACT_CHARS || fact.length > MAX_FACT_CHARS) continue
    // 确定性过滤器：推测与自指一律丢掉，宁可少记也不记错（见 isLowValueFact）
    if (isLowValueFact(fact)) continue
    facts.push(fact)
    if (facts.length >= maxFacts) break
  }
  return facts
}

interface SessionState {
  timer?: unknown
  /** 在途抽取的取消器；dispose 时要 abort，否则卸载后仍会写库 */
  controller?: AbortController
  lastRunAt?: number
  runs: number
  /** 并发保护按会话，而不是全局——一个会话慢不该让别的会话停摆 */
  running: boolean
}

export interface AutoCaptureHandle {
  onTurnStopping: (payload: { agent: AutoCaptureAgent; turn: number }) => void
  dispose: () => void
  snapshot: () => { sessions: number; running: boolean; runs: number }
}

/**
 * 建一个捕获器。**构造即零副作用**：`enabled=false` 时 onTurnStopping 直接返回，
 * 不建定时器、不读会话日志。
 */
export function createAutoCapture(deps: AutoCaptureDeps): AutoCaptureHandle {
  const cfg = deps.config
  const log = deps.log ?? (() => {})
  const now = deps.now ?? (() => Date.now())
  const setTimer = deps.setTimeoutFn ?? ((fn, ms) => setTimeout(fn, ms))
  const clearTimer = deps.clearTimeoutFn ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>))

  const sessions = new Map<string, SessionState>()
  /** 会话表上界：会话结束没有钩子可挂，只能按「不忙、无定时器」淘汰最老的几条 */
  const MAX_SESSIONS = 200
  let totalRuns = 0
  let disposed = false

  const stateOf = (id: string): SessionState => {
    let state = sessions.get(id)
    if (state !== undefined) return state
    if (sessions.size >= MAX_SESSIONS) {
      for (const [oldId, old] of sessions) {
        if (!old.running && old.timer === undefined) {
          sessions.delete(oldId)
          if (sessions.size < MAX_SESSIONS) break
        }
      }
    }
    state = { runs: 0, running: false }
    sessions.set(id, state)
    return state
  }

  const cancel = (state: SessionState): void => {
    if (state.timer !== undefined) {
      clearTimer(state.timer)
      state.timer = undefined
    }
  }

  const run = async (agent: AutoCaptureAgent, turn: number, state: SessionState): Promise<void> => {
    if (disposed) return
    if (state.running) {
      log({ event: 'auto_capture_skip', reason: 'session_busy', session: agent.id, turn })
      return
    }
    // 0 = 不限制次数（与配置说明一致；旧写法 `runs >= 0` 会让 0 变成「一次都不跑」）
    if (cfg.maxPerSession > 0 && state.runs >= cfg.maxPerSession) {
      log({ event: 'auto_capture_skip', reason: 'session_limit', session: agent.id, runs: state.runs })
      return
    }
    if (state.lastRunAt !== undefined && now() - state.lastRunAt < cfg.minIntervalMs) {
      // 还没到最小间隔：等剩余时间再跑，不丢这一回合
      const wait = cfg.minIntervalMs - (now() - state.lastRunAt)
      state.timer = setTimer(() => {
        state.timer = undefined
        void run(agent, turn, state)
      }, wait)
      return
    }

    state.running = true
    const controller = new AbortController()
    state.controller = controller
    // 超时是硬约束：没有它，一次不返回的抽取会让这个会话永远卡在 running
    const timeout = setTimer(() => controller.abort(new Error('auto-capture-timeout')), cfg.timeoutMs)
    const startedAt = now()
    try {
      // 拼对话也可能抛（读会话日志失败）。放进 try 里：调用处是裸 void run()，
      // 抛出去会变成 unhandledRejection，可能直接终止进程。
      const events = agent.session?.snapshotEvents?.()
      const transcript = buildTurnTranscript(events ?? [], turn, cfg.maxContextChars)
      if (transcript.text.trim().length < 40) {
        log({ event: 'auto_capture_skip', reason: 'transcript_too_short', session: agent.id, turn })
        return
      }
      if (!transcript.hasUserText) {
        log({ event: 'auto_capture_skip', reason: 'no_user_message', session: agent.id, turn })
        return
      }
      // 尝试即计时：失败也要受最小间隔约束，否则会每回合重烧一次模型
      state.lastRunAt = now()
      const facts = await deps.extract(transcript.text, controller.signal)
      if (disposed) return
      if (facts === null) {
        log({ event: 'auto_capture_extract_failed', session: agent.id, turn, ms: now() - startedAt })
        return
      }
      let saved = 0
      let rejectedUnsupported = 0
      for (const fact of facts) {
        if (disposed) break
        // 阶段 55：关键值必须能在原文里找到；找不到的当幻觉丢掉，不写库
        const unsupported = unsupportedKeyValues(fact, transcript.text, cfg.sourceSupport)
        if (unsupported.length > 0) {
          rejectedUnsupported += 1
          // 只记「漏了几个/原事实多长」，绝不记事实正文或缺失的关键值——
          // 拒绝发生在 save/准入之前，正文里可能含凭据，不能借日志绕过隔离机制。
          log({
            event: 'auto_capture_reject_unsupported',
            session: agent.id,
            turn,
            missing_count: unsupported.length,
            fact_chars: fact.length,
          })
          continue
        }
        try {
          if (await deps.save(fact)) saved += 1
        } catch (err) {
          log({ event: 'auto_capture_save_failed', error: String(err).slice(0, 200) })
        }
      }
      state.runs += 1
      totalRuns += 1
      log({
        event: 'auto_capture_done',
        session: agent.id,
        turn,
        candidates: facts.length,
        saved,
        rejected_unsupported: rejectedUnsupported,
        toolCalls: transcript.toolCalls,
        chars: transcript.text.length,
        ms: now() - startedAt,
      })
    } catch (err) {
      log({
        event: 'auto_capture_failed',
        session: agent.id,
        turn,
        error: String(err).slice(0, 200),
        ms: now() - startedAt,
      })
    } finally {
      clearTimer(timeout)
      state.controller = undefined
      state.running = false
    }
  }

  return {
    onTurnStopping({ agent, turn }) {
      if (!cfg.enabled || disposed) return
      const state = stateOf(agent.id)
      // 同一会话又来了新回合：先取消上一次待跑的任务（用户还在往下聊，等等再说）
      cancel(state)
      if (cfg.maxPerSession > 0 && state.runs >= cfg.maxPerSession) return
      state.timer = setTimer(() => {
        state.timer = undefined
        void run(agent, turn, state)
      }, cfg.idleMs)
    },
    dispose() {
      disposed = true
      for (const state of sessions.values()) {
        cancel(state)
        // 在途抽取要显式中断：只清定时器的话，卸载后它还会把事实写进库
        state.controller?.abort(new Error('auto-capture-disposed'))
        state.controller = undefined
      }
      sessions.clear()
    },
    snapshot() {
      let running = false
      for (const state of sessions.values()) {
        if (state.running) {
          running = true
          break
        }
      }
      return { sessions: sessions.size, running, runs: totalRuns }
    },
  }
}
