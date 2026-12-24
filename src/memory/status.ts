/**
 * `memory_update_status` —— 改记忆的状态，不物理删除（§3.4 模式 A / D4）。
 *
 * 五个动作：
 *  · `supersede`：旧文档置 `status=superseded` + `superseded_by`，**并回填新文档的 `supersedes`**
 *    （§3.4 要求「新文档 supersedes = 旧 memory_id」，不双写就没有可追溯的链）；
 *  · `expire`：置 `status=expired`（时间到了，自然失效）；
 *
 * 阶段 13：`supersede` / `expire` 会把**原因**写进 `forget_reason`。
 * 只打日志不留痕的话，半年后看到一条 superseded 的记忆，没人知道它为什么被换掉——
 * 「删除/失效必须可解释」是这一层的底线。`archive` 不写：它是可 restore 的暂存，不是终态失效。
 *  · `archive`：置 `status=archived`（人工判定不再需要，但保留可查）；
 *  · `restore`：置回 `status=active`，并清除 `superseded_by`（撤回取代 / 恢复归档）；
 *  · `mark_private`：置 `privacy=private`（不参与整理任务）。
 *
 * **永不物理删除**：本模块只改状态，任何一条记忆都能按 id 查回来。
 * 归档与过期都只是「移出检索」，不是销毁——审计要能回答「当时为什么这么定」。
 *
 * 写顺序是有讲究的：**先置旧文档 superseded，再回填新文档的 supersedes**。
 * 反过来若第二步失败，检索会同时返回新旧两版（错的结果）；这个顺序失败时只是「链缺一格」，
 * 检索仍然正确，事后可补。ES 没有事务，只能挑错得轻的那个。
 *
 * @module dsh-memory-es/memory/status
 */

import { defineTool } from '@deepseek-ai/dsh-tools'

import type { MemoryStoreDeps, OwnedDoc } from './common.ts'
import { assertWriteAllowed, loadOwnedDoc, NON_FACT_MEMORY_TYPES, nowIso, personalIndexFor } from './common.ts'
import { EsError } from '../es/http.ts'
import { PINNED_ITEM_MAX_CHARS, PINNED_MAX_ITEMS, pinnedQuery } from '../recall-inject.ts'

export const STATUS_ACTIONS = ['supersede', 'expire', 'archive', 'restore', 'mark_private', 'pin', 'unpin'] as const
export type StatusAction = (typeof STATUS_ACTIONS)[number]

/**
 * 记忆状态机：`active` 参与检索，其余都只是「移出检索」的不同理由。
 *
 * `mood` 不是记忆状态，而是**心情文档的专用标记**（`__mood__`，见 memory/mood.ts）：
 * 情绪状态存在同一个个人索引里，靠一个永不等于 `active` 的 status 让它天然不进检索、
 * 不进提炼素材。2026-11-01 之前它不在这个枚举里，面板会把它当未知值原样显示成 `mood`，
 * 统计与清理脚本也没有依据判断「这不是一条记忆」。**在这里显式承认它，并钉住它不属于记忆**。
 */
export const MEMORY_STATUSES = ['active', 'superseded', 'expired', 'archived', 'mood'] as const
export type MemoryStatus = (typeof MEMORY_STATUSES)[number]

/** `status=mood` 的文档不是记忆（心情状态），任何记忆口径的统计都要排除它 */
export const NON_MEMORY_STATUS = 'mood' as const

export interface UpdateStatusInput {
  memory_id: string
  action: StatusAction
  reason?: string
  /** supersede 时必填：指向新版本 */
  replacement_memory_id?: string
  /**
   * 阶段 45：乐观锁。给 `memory_get` 返回的 `revision`，只有这条仍是那一版才改。
   *
   * 不传 = 保持旧行为（后写覆盖）。传了且对不上 = 抛版本冲突、一个字段都不写。
   * 场景：两个会话同时 supersede 同一条，后一个会把前一个的链覆盖掉。
   */
  expected_revision?: number
  /**
   * 阶段 54：条件状态。当前 status 不等于它时返回 state_conflict（不写），
   * 用于「仅当还是 active 时才归档/过期」这类条件操作。
   */
  expected_status?: string
}

export type StatusOutcome = 'applied' | 'unchanged' | 'not_saved' | 'not_confirmed' | 'partial'
export type StatusConflictType = 'revision_mismatch' | 'state_conflict' | 'not_found'

export interface UpdateStatusResult {
  memory_id: string
  action: StatusAction
  /** 变更后的状态（mark_private 时是原状态） */
  status: string
  privacy: string
  superseded_by: string
  /** false = ES 返回 noop（字段本来就是目标值） */
  changed: boolean
  /** 阶段 54：结果分类（写入生效 / 幂等无事 / 明确未写 / 超时未知不要重放） */
  outcome?: StatusOutcome
  /** 阶段 54：结构化冲突原因（not_saved 的冲突，或 partial 的回填冲突时出现） */
  conflict_type?: StatusConflictType
  /** 阶段 54：冲突/未确认时尽量回传当前 revision（拿得到才有） */
  current_revision?: number
  text: string
}

export interface UpdateStatusDeps extends MemoryStoreDeps {
  now?: () => Date
  /**
   * 阶段 51：状态变更成功后通知注入缓存失效。
   * 只在这一条写入真正成功时调用（失败路径不清，避免无谓抖动）。
   */
  onStatusChanged?: () => void
}

/** 写入时乐观锁 409 冲突（读后被改）——由外层转成结构化冲突回执 */
class StatusWriteConflict extends Error {
  readonly conflictType: StatusConflictType
  constructor(conflictType: StatusConflictType, message: string) {
    super(message)
    this.name = 'StatusWriteConflict'
    this.conflictType = conflictType
  }
}

/** 写入超时/断网/被取消——不知道是否已生效，必须报「未确认」而不是失败 */
class StatusWriteUncertain extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause })
    this.name = 'StatusWriteUncertain'
  }
}

function statusResult(
  current: OwnedDoc,
  action: StatusAction,
  overrides: Partial<UpdateStatusResult> & { text: string },
): UpdateStatusResult {
  const source = current.source
  return {
    memory_id: current.id,
    action,
    status: typeof source.status === 'string' ? source.status : 'active',
    privacy: typeof source.privacy === 'string' ? source.privacy : 'normal',
    superseded_by: typeof source.superseded_by === 'string' ? source.superseded_by : '',
    changed: false,
    outcome: 'unchanged',
    ...overrides,
  }
}

function conflictResult(
  current: OwnedDoc | null,
  input: UpdateStatusInput,
  conflictType: StatusConflictType,
  text: string,
  currentRevision?: number,
): UpdateStatusResult {
  const source = current?.source ?? {}
  return {
    memory_id: current?.id ?? input.memory_id,
    action: input.action,
    status: typeof source.status === 'string' ? source.status : '',
    privacy: typeof source.privacy === 'string' ? source.privacy : '',
    superseded_by: typeof source.superseded_by === 'string' ? source.superseded_by : '',
    changed: false,
    outcome: 'not_saved',
    conflict_type: conflictType,
    ...(currentRevision !== undefined ? { current_revision: currentRevision } : {}),
    text,
  }
}

function describe(action: StatusAction, status: string, replacement: string): string {
  if (action === 'supersede') {
    return replacement === ''
      ? `已标记为 superseded（未指定替代版本，链上留空）`
      : `已标记为 superseded，替代版本 ${replacement}`
  }
  if (action === 'expire') return '已标记为 expired（不再参与检索，但历史仍在）'
  if (action === 'archive') return '已归档（不再参与检索，仍可按 id 查回；没有删除）'
  if (action === 'restore') return '已恢复为 active（重新参与检索）'
  if (action === 'pin') {
    return status === 'active'
      ? '已置为常驻：每轮注入都会带上它（与当前问题无关也在）'
      : `已置为常驻，但它当前状态是 ${status}，不会注入——需要先 restore 成 active`
  }
  if (action === 'unpin') return '已取消常驻（不再每轮注入，但仍可被检索命中）'
  return `已标记为 private（不参与整理任务），状态仍为 ${status}`
}

/** 写回时带的 CAS 参数；令牌不全时返回空对象（退化成普通写） */
function casOptions(current: OwnedDoc): { ifSeqNo?: number; ifPrimaryTerm?: number } {
  return current.seqNo !== undefined && current.primaryTerm !== undefined
    ? { ifSeqNo: current.seqNo, ifPrimaryTerm: current.primaryTerm }
    : {}
}

/**
 * 数一下当前有多少条「可注入的常驻」，供 pin 回执报上限用。
 *
 * 口径与 `pinnedSearchBody` 完全一致（pinned + active，且排除非事实三类）——
 * 报出来的数字必须等于「真正会进注入段的条数」，否则回执又变成另一种过度承诺。
 * `reader.search` 是可选能力（有的测试只给 get），数不出来返回 null 走降级文案；
 * 查询失败同理：**数不清不该让 pin 这个动作失败**。
 */
async function countPinned(deps: UpdateStatusDeps, index: string): Promise<number | null> {
  if (typeof deps.reader.search !== 'function') return null
  try {
    const res = await deps.reader.search(
      index,
      {
        size: 0,
        // 阶段 48：与注入段共用同一份查询条件，口径一致从「注释约定」变成结构性保证
        query: pinnedQuery(),
      },
      { signal: deps.signal },
    )
    return res.total
  } catch {
    return null
  }
}

/**
 * 编排。所有写都走 writer 凭证；读走 reader。
 * 失败一律抛（不吞）：改状态失败却回报成功，会让模型以为旧记忆已经下架。
 *
 * 阶段 54：把「版本/状态冲突」与「写入结果未知」转成结构化回执（不抛），
 * 其余错误仍抛出——参数非法、归属不符、写闸拦截都是确定拒绝。
 */
export async function updateStatus(
  deps: UpdateStatusDeps,
  input: UpdateStatusInput,
): Promise<UpdateStatusResult> {
  try {
    return await applyStatusUpdate(deps, input)
  } catch (err) {
    if (err instanceof StatusWriteConflict) {
      const fresh = await tryLoadOwnedDoc(deps, input.memory_id)
      return conflictResult(fresh, input, err.conflictType, err.message, fresh?.seqNo)
    }
    if (err instanceof StatusWriteUncertain) {
      // 写入结果未知：保守清一次注入缓存（若已生效，别让旧文本继续被注入）
      try {
        deps.onStatusChanged?.()
      } catch {
        /* 清理失败不影响回执 */
      }
      const fresh = await tryLoadOwnedDoc(deps, input.memory_id)
      const source = fresh?.source ?? {}
      return {
        memory_id: fresh?.id ?? input.memory_id,
        action: input.action,
        status: typeof source.status === 'string' ? source.status : '',
        privacy: typeof source.privacy === 'string' ? source.privacy : '',
        superseded_by: typeof source.superseded_by === 'string' ? source.superseded_by : '',
        changed: false,
        outcome: 'not_confirmed',
        ...(fresh?.seqNo !== undefined ? { current_revision: fresh.seqNo } : {}),
        text: err.message,
      }
    }
    throw err
  }
}

async function tryLoadOwnedDoc(deps: UpdateStatusDeps, memoryId: string): Promise<OwnedDoc | null> {
  try {
    return await loadOwnedDoc(deps, memoryId)
  } catch {
    return null
  }
}

async function applyStatusUpdate(
  deps: UpdateStatusDeps,
  input: UpdateStatusInput,
): Promise<UpdateStatusResult> {
  // 写闸（2026-11-10 下沉，用户拍板「全拦」）：pin/unpin、归档、supersede、过期、恢复隔离
  // 全走这一个入口，一道闸就够。旧版这里零检查 —— 24.3 只堵了 memory_save，
  // governance.write=off 时仍能置顶并每轮注入（审查 A2 里最像后门的一条）。
  assertWriteAllowed(deps, `memory_update_status action=${String(input.action)}`)
  const startedAt = Date.now()
  const log = deps.log ?? (() => {})
  const action = input.action
  if (!STATUS_ACTIONS.includes(action)) {
    throw new Error(`memory_update_status: 未知 action「${String(action)}」（只支持 ${STATUS_ACTIONS.join(' / ')}）`)
  }
  const index = personalIndexFor(deps.personalPrefix, deps.userId)
  const now = nowIso(deps.now?.() ?? new Date())

  let current: OwnedDoc
  // 阶段 54：参数错误优先于「找不到文档」——负数/非整数 revision 属于调用方错误
  if (input.expected_revision !== undefined
    && (!Number.isInteger(input.expected_revision) || input.expected_revision < 0)) {
    throw new Error('memory_update_status: expected_revision 必须是非负整数（从 memory_get 返回的 revision 拿）')
  }
  try {
    current = await loadOwnedDoc(deps, input.memory_id)
  } catch (err) {
    // 阶段 54：带条件（expected_revision/expected_status）的写入发现目标不存在 → 结构化 not_found
    if ((input.expected_revision !== undefined || input.expected_status !== undefined)
      && err instanceof Error && err.message.startsWith('找不到记忆')) {
      log({ tool: 'status', user: deps.userId, memory_id: input.memory_id, event: 'conflict', conflict_type: 'not_found' })
      return conflictResult(null, input, 'not_found', err.message)
    }
    throw err
  }
  // 阶段 45 / 54：给了 expected_revision 才启用乐观锁；不匹配返回结构化冲突而不是抛错
  if (input.expected_revision !== undefined) {
    if (current.seqNo !== undefined && current.seqNo !== input.expected_revision) {
      log({
        tool: 'status', user: deps.userId, memory_id: current.id,
        event: 'conflict', conflict_type: 'revision_mismatch',
        expected: input.expected_revision, current: current.seqNo,
      })
      return conflictResult(
        current,
        input,
        'revision_mismatch',
        `版本冲突——这条在你读完之后被改过（你看到的是 revision ${input.expected_revision}，当前是 ${current.seqNo}）。`
          + '先用 memory_get 拿最新内容与 revision 再重试；不要直接覆盖。',
        current.seqNo,
      )
    }
    if (current.seqNo === undefined) {
      // 配了锁却没生效：不能静默——运维要能看出这台 ES / 这层代理没回 `_seq_no`
      log({ tool: 'status', user: deps.userId, memory_id: current.id, event: 'revision_unavailable' })
    }
  }
  const initialStatus = typeof current.source.status === 'string' ? current.source.status : 'active'
  if (input.expected_status !== undefined && input.expected_status !== initialStatus) {
    log({
      tool: 'status', user: deps.userId, memory_id: current.id,
      event: 'conflict', conflict_type: 'state_conflict',
      expected: input.expected_status, current: initialStatus,
    })
    return conflictResult(
      current,
      input,
      'state_conflict',
      `状态冲突——当前状态是 ${initialStatus}，与 expected_status=${input.expected_status} 不符，未做任何变更。`
        + '先 memory_get 确认当前状态再重试。',
      current.seqNo,
    )
  }
  const cas = input.expected_revision === undefined ? {} : casOptions(current)
  /**
   * 写这条文档的统一入口：只有它带乐观锁。
   *
   * supersede 的第二次写（回填新文档的 supersedes）**不走这里**——那次的令牌属于新文档，
   * 用旧文档的 seq_no 去写会必然 409。
   */
  const writeCurrent = async (patch: Record<string, unknown>) => {
    try {
      return await deps.writer.update(index, current.id, patch, {
        refresh: 'wait_for',
        signal: deps.signal,
        ...cas,
      })
    } catch (err) {
      if (input.expected_revision !== undefined && err instanceof EsError && err.kind === 'conflict') {
        throw new StatusWriteConflict(
          'revision_mismatch',
          `memory_update_status: 版本冲突——读完之后这条又被改了（expected_revision=${input.expected_revision}），`
          + '本次一个字段都没写。先 memory_get 拿最新 revision 再重试。',
        )
      }
      if (err instanceof EsError && (err.kind === 'timeout' || err.kind === 'network' || err.kind === 'aborted')) {
        throw new StatusWriteUncertain(
          `写入结果未知（${err.kind}），不知道这次状态变更是已生效还是没生效；不要直接重放，先用 memory_get 确认当前状态再决定。`,
          err,
        )
      }
      throw err
    }
  }
  const replacementId = (input.replacement_memory_id ?? '').trim()
  // 阶段 13：没给原因就用动作名兜底，保证 `forget_reason` 永远有值可查
  // （「没写原因」和「原因是 superseded」在语义上是一回事：都是被新版本取代）
  const reason = (input.reason ?? '').trim()
  const notifyChanged = (): void => {
    deps.onStatusChanged?.()
  }

  if (action === 'supersede') {
    if (replacementId === '') {
      throw new Error('memory_update_status: action=supersede 必须给 replacement_memory_id（指向新版本）')
    }
    if (replacementId === current.id) {
      throw new Error('memory_update_status: replacement_memory_id 不能是自己')
    }
    const currentSupersededBy = typeof current.source.superseded_by === 'string' ? current.source.superseded_by : ''
    // 阶段 54：状态冲突（不静默改链）
    if (initialStatus === 'superseded' && currentSupersededBy !== '' && currentSupersededBy !== replacementId) {
      return conflictResult(
        current,
        input,
        'state_conflict',
        `状态冲突——这条已被 ${currentSupersededBy} 取代，不能再指向 ${replacementId}；如需改链先 restore 或按已有链处理。`,
        current.seqNo,
      )
    }
    // 先确认替代版本真实存在（否则会留下指向空气的链）
    const replacement = await loadOwnedDoc(deps, replacementId)
    const existingSupersedes = typeof replacement.source.supersedes === 'string' ? replacement.source.supersedes : ''
    if (existingSupersedes !== '' && existingSupersedes !== current.id) {
      return conflictResult(
        current,
        input,
        'state_conflict',
        `状态冲突——替代版本 ${replacementId} 已指向 ${existingSupersedes} 的 supersedes，不能再被 ${current.id} 覆盖。`,
        current.seqNo,
      )
    }
    /**
     * 回填新文档的 supersedes。
     *
     * 这一步失败不能当「整体失败」：旧文档可能已经在本调用里下架（oldWritten=true），
     * 也可能只是上次留下半截链（oldWritten=false）。返回结构化部分成功，重试同一 supersede 会补齐链。
     */
    const attemptBackfill = async (oldWritten: boolean): Promise<UpdateStatusResult | null> => {
      try {
        await deps.writer.update(
          index,
          replacementId,
          { supersedes: current.id, updated_at: now },
          { refresh: 'wait_for', signal: deps.signal },
        )
        return null
      } catch (err) {
        const base = {
          memory_id: current.id,
          action,
          status: 'superseded',
          privacy: typeof current.source.privacy === 'string' ? current.source.privacy : 'normal',
          superseded_by: replacementId,
          changed: oldWritten,
        }
        // 最终回执的 current_revision 必须是「现在」的 revision：
        // 第①步写入已让旧文档 seq 前进，直接回传读前 current.seqNo 会让条件重试立刻 revision_mismatch。
        const fresh = await tryLoadOwnedDoc(deps, current.id)
        const latestRevision = fresh?.seqNo ?? (oldWritten ? undefined : current.seqNo)
        if (err instanceof EsError && (err.kind === 'timeout' || err.kind === 'network' || err.kind === 'aborted')) {
          return {
            ...base,
            outcome: 'not_confirmed',
            ...(latestRevision !== undefined ? { current_revision: latestRevision } : {}),
            text: `旧文档${oldWritten ? '已' : '此前已'}置为 superseded（替代版本 ${replacementId}），但新文档回填 supersedes 时写入结果未知（${err.kind}）；`
              + '先 memory_get 检查两条记忆的链状态，再决定是否重试（重试同一 supersede 会补齐链）。',
          }
        }
        const conflict = err instanceof EsError && err.kind === 'conflict'
        return {
          ...base,
          outcome: 'partial',
          ...(conflict ? { conflict_type: 'state_conflict' as const } : {}),
          ...(latestRevision !== undefined ? { current_revision: latestRevision } : {}),
          text: conflict
            ? `旧文档${oldWritten ? '已' : '此前已'}置为 superseded（替代版本 ${replacementId}），但新文档回填 supersedes 时发生版本冲突；`
              + '重试同一 supersede 会补齐链，不要直接覆盖。'
            : `旧文档${oldWritten ? '已' : '此前已'}置为 superseded（替代版本 ${replacementId}），但新文档回填 supersedes 失败：`
              + `${String(err instanceof Error ? err.message : err).slice(0, 160)}；重试同一 supersede 会补齐链。`,
        }
      }
    }
    // 阶段 54：幂等判等——旧文档已指向同一替代版本时，先核对新文档的 supersedes 链，缺了就补
    if (initialStatus === 'superseded' && currentSupersededBy === replacementId) {
      if (replacement.source.supersedes === current.id) {
        return statusResult(current, action, {
          status: 'superseded',
          superseded_by: replacementId,
          changed: false,
          outcome: 'unchanged',
          text: `已经是 superseded（替代版本 ${replacementId}），无需重复标记`,
        })
      }
      const failure = await attemptBackfill(false)
      if (failure !== null) return failure
      return statusResult(current, action, {
        status: 'superseded',
        superseded_by: replacementId,
        changed: true,
        outcome: 'applied',
        text: `旧文档已是 superseded（替代版本 ${replacementId}）；已补齐新版本缺失的 supersedes 链（→ ${current.id}）`,
      })
    }

    // ① 旧文档下架：先做这一步，保证检索立刻正确。
    // signal 必须两步都带：只带第二步的话，调用方已取消时第一步照样会写下去。
    const signal = deps.signal
    const oldWrite = await writeCurrent({
      status: 'superseded',
      superseded_by: replacementId,
      // 阶段 39：失效语义（撤销而不是覆盖）。`valid_until` 让「从何时起不再算数」可查，
      // `revoked_by` 指向取代它的那条，`revoke_reason` 是给人看的原因。
      // 三个字段都是**新增**：老数据缺省即「没有失效」，检索侧按缺失放过。
      valid_until: now,
      revoked_by: replacementId,
      revoke_reason: reason === '' ? 'superseded' : reason,
      forget_reason: reason === '' ? 'superseded' : reason,
      updated_at: now,
    })
    // 阶段 51：旧文档已经下架，缓存必须立刻失效；即便下一步回填新文档失败，
    // 也不能让同一 query 在 TTL 内继续注入已 superseded 的旧文本。
    notifyChanged()
    // ② 新文档回填 supersedes（可追溯的那一格）
    const backfillFailure = await attemptBackfill(true)
    if (backfillFailure !== null) return backfillFailure

    log({
      tool: 'status',
      user: deps.userId,
      memory_id: current.id,
      action,
      replacement: replacementId,
      reason: input.reason ?? '',
      ms: Date.now() - startedAt,
      changed: oldWrite.result !== 'noop',
    })
    const changed = oldWrite.result !== 'noop'
    return statusResult(current, action, {
      status: 'superseded',
      superseded_by: replacementId,
      changed,
      outcome: changed ? 'applied' : 'unchanged',
      text: describe(action, 'superseded', replacementId),
    })
  }

  if (action === 'archive') {
    if (initialStatus === 'archived') {
      return statusResult(current, action, {
        status: 'archived',
        changed: false,
        outcome: 'unchanged',
        text: `${describe(action, 'archived', '')}（已是该状态，无需重复归档）`,
      })
    }
    const written = await writeCurrent({ status: 'archived', updated_at: now })
    notifyChanged()
    const changed = written.result !== 'noop'
    return statusResult(current, action, {
      status: 'archived',
      changed,
      outcome: changed ? 'applied' : 'unchanged',
      text: describe(action, 'archived', ''),
    })
  }

  if (action === 'restore') {
    // 必须清掉 superseded_by：否则检索的 `must_not exists superseded_by` 仍会挡住它。
    // 置 null 而不是删字段——ES 的 `exists` 对 null 返回 false，效果等价且不需要脚本权限。
    //
    // 同时清 `quarantine_reason`：恢复一条被隔离（status=quarantine）的记忆时，
    // 只把 status 改回 active 会让原因残留，面板详情看起来像「已生效但还挂着隔离理由」，
    // 审的人分不清它到底恢复干净了没有。（面板的 /memories/restore 早就清了，工具侧漏了。）
    // 其它状态被误写这个字段时也一并无害——它只在 status=quarantine 时有语义。
    //
    // `distill_state` 要跟着重置（2026-11-10 审查 #16）：隔离与归档期间它可能被标成 `skipped`
    // （save.ts 隔离时、distillRunner 对非 active 时），恢复成 active 后若不改回来，
    // 清扫只查 `distill_state=pending` —— 这条**永远不会再蒸馏**，而隔离来的那批
    // **按设计还没有向量**（隔离不写向量），恢复后只能关键词检索。
    //
    // 但 `skipped` 不等于「有病」——线上实测 status=active 且 distill_state=skipped 共 93 条，
    // 其中 91 条是 `origin=import`（阶段 33 下沉的短规则，向量已补齐、本就是人工收紧过的），
    // 另 1 条 `origin=tool` 是人工写的种子规则。无脑重置会把它们重新扔进蒸馏队列、
    // 让 LLM 再改写一遍。所以分三种：
    //  · `prevStatus=quarantine` → **一定重排**（skipped 是「隔离期间跑不了」写的，且没有向量）；
    //  · `origin=import` → 不动（脚本下沉时**有意**标 skip）；
    //  · 已有 `summary` → 不动（蒸馏的产物就是 summary，有它说明已经蒸馏过）；
    //  · 其余（归档前还是 pending、从没蒸馏过）→ 重排。
    //
    // 注：面板 `/memories/restore` 与 `scripts/restore-quarantine.ts` 只处理 `status=quarantine`，
    // 那里 skipped 无歧义、直接重置即可；只有工具侧 restore 是多状态入口才要分。
    const prevStatus = typeof current.source.status === 'string' ? current.source.status : ''
    const origin = typeof current.source.origin === 'string' ? current.source.origin : ''
    const condensed = typeof current.source.summary === 'string' && current.source.summary.trim() !== ''
    const requeued = current.source.distill_state === 'skipped'
      && (prevStatus === 'quarantine' || (origin !== 'import' && !condensed))
    const hasValue = (value: unknown): boolean => value !== undefined && value !== null && value !== ''
    // 阶段 54：幂等——已经是干净的 active 且无需重排蒸馏时，按成功返回（不重复写）
    if (
      initialStatus === 'active'
      && !requeued
      && !hasValue(current.source.superseded_by)
      && !hasValue(current.source.quarantine_reason)
      && !hasValue(current.source.forget_reason)
      && !hasValue(current.source.valid_until)
      && !hasValue(current.source.revoked_by)
      && !hasValue(current.source.revoke_reason)
    ) {
      return statusResult(current, action, {
        status: 'active',
        superseded_by: '',
        changed: false,
        outcome: 'unchanged',
        text: `${describe(action, 'active', '')}（已是 active，无需重复恢复）`,
      })
    }
    const written = await writeCurrent({
      status: 'active',
      superseded_by: null,
      quarantine_reason: null,
      forget_reason: null,
      // 阶段 39：不清这三个字段的话，restore 之后会继续被 `valid_until < now` 挡在检索外
      // ——「恢复了但还是搜不到」，比不恢复更难查。
      valid_until: null,
      revoked_by: null,
      revoke_reason: null,
      ...(requeued ? { distill_state: 'pending' } : {}),
      updated_at: now,
    })
    const base = describe(action, 'active', '')
    notifyChanged()
    const changed = written.result !== 'noop'
    return statusResult(current, action, {
      status: 'active',
      superseded_by: '',
      changed,
      outcome: changed ? 'applied' : 'unchanged',
      text: requeued
        ? `${base}；已重新排队蒸馏（distill_state pending → 下一轮清扫会改写正文并补向量）`
        : base,
    })
  }

  if (action === 'pin' || action === 'unpin') {
    // 阶段 33：只改 pinned 一位。不改 status —— 置顶与「在不在检索里」是两条正交的轴：
    // 把 archived 的条目 pin 起来不该让它复活，pin 一条 active 的也不该改它的可见性。
    const desiredPinned = action === 'pin'
    const currentlyPinned = current.source.pinned === true
    // 阶段 54：幂等——已经是目标置顶状态时按成功返回（不重复写）
    if (desiredPinned === currentlyPinned) {
      const status = initialStatus
      log({
        tool: 'status',
        user: deps.userId,
        memory_id: current.id,
        action,
        reason: input.reason ?? '',
        ms: Date.now() - startedAt,
        changed: false,
      })
      return statusResult(current, action, {
        status,
        changed: false,
        outcome: 'unchanged',
        text: `${describe(action, status, '')}（已是该状态，无需变更）`,
      })
    }
    const written = await writeCurrent({ pinned: desiredPinned, updated_at: now })
    notifyChanged()
    const status = typeof current.source.status === 'string' ? current.source.status : 'active'
    log({
      tool: 'status',
      user: deps.userId,
      memory_id: current.id,
      action,
      reason: input.reason ?? '',
      ms: Date.now() - startedAt,
      changed: written.result !== 'noop',
    })
    let text = describe(action, status, '')
    // 回执必须把上限说清楚（2026-11-10 审查 #14）：旧版只承诺「每轮注入都会带上它」，
    // 但常驻段实际有 8 条上限、单条截断到 200 字 —— 第 9 条被挤掉时用户毫无察觉，
    // 于是「记住了」变成「以为记住了」。数不出来也不该让 pin 失败，退化成只报静态上限。
    if (action === 'pin' && status === 'active') {
      const total = await countPinned(deps, index)
      const cap = `常驻段每轮只注入前 ${PINNED_MAX_ITEMS} 条、单条截断到 ${PINNED_ITEM_MAX_CHARS} 字`
      text = total === null
        ? `${text}（${cap}）`
        : `${text}（当前常驻共 ${total} 条；${cap}——超出的按重要度与更新时间取舍）`
    }
    const changed = written.result !== 'noop'
    return statusResult(current, action, {
      status,
      changed,
      outcome: changed ? 'applied' : 'unchanged',
      text,
    })
  }

  // 阶段 54：幂等——已是目标终态/私有态时按成功返回（不重复写）
  if (action === 'expire' && initialStatus === 'expired') {
    return statusResult(current, action, {
      status: 'expired',
      changed: false,
      outcome: 'unchanged',
      text: `${describe(action, 'expired', '')}（已是该状态，无需重复过期）`,
    })
  }
  if (action === 'mark_private' && current.source.privacy === 'private') {
    return statusResult(current, action, {
      status: initialStatus,
      changed: false,
      outcome: 'unchanged',
      text: `${describe(action, initialStatus, '')}（已是 private，无需变更）`,
    })
  }
  const patch: Record<string, unknown> =
    action === 'expire'
      ? {
          status: 'expired',
          // 阶段 39：过期也要留「从何时起失效」——只改 status 的话，
          // 半年后看不出它是哪天开始不算数的。
          valid_until: now,
          revoke_reason: reason === '' ? 'expired' : reason,
          forget_reason: reason === '' ? 'expired' : reason,
          updated_at: now,
        }
      : { privacy: 'private', updated_at: now }
  const written = await writeCurrent(patch)
  notifyChanged()

  const status = action === 'expire' ? 'expired' : (typeof current.source.status === 'string' ? current.source.status : 'active')
  const privacy = action === 'mark_private' ? 'private' : (typeof current.source.privacy === 'string' ? current.source.privacy : 'normal')

  log({
    tool: 'status',
    user: deps.userId,
    memory_id: current.id,
    action,
    reason: input.reason ?? '',
    ms: Date.now() - startedAt,
    changed: written.result !== 'noop',
  })

  const changed = written.result !== 'noop'
  return statusResult(current, action, {
    status,
    privacy,
    superseded_by: '',
    changed,
    outcome: changed ? 'applied' : 'unchanged',
    text: describe(action, status, ''),
  })
}

const DESCRIPTION = [
  '把一条记忆标成「过时」或「私有」，不物理删除（历史仍可审计，检索只取 active）。',
  '—— 该用我：记忆过时了、被新决定覆盖了、用户说「这条别用了」；要置顶 / 取消置顶某条常驻规则。',
  '—— 别用我：想改正文（本工具不动 content——先 memory_save 新条，再 supersede 旧条指向新 id）；'
  + '想物理删除（没有这个能力，用 mark_private 让它退出整理与注入）。',
  'supersede：被新版本取代，必须给 replacement_memory_id，会在新旧两条之间双向连线（先 memory_save 拿到新 id）。',
  'expire：直接作废。mark_private：涉及隐私、不再参与整理任务（状态不变）。',
  'pin：置为常驻，之后每一轮注入都会带上它（不看当前问题）；unpin：取消常驻。用户说「记住这条、以后都要」时用 pin。',
  '什么时候用：记忆过时了、被新决定覆盖了、或用户说「这条别用了」。不要靠重复写同内容来覆盖。',
  '并发场景（两处同时改同一条）先 memory_get 拿 revision，再传 expected_revision：对不上会冲突而不是互相覆盖。',
  '阶段 54：冲突时返回结构化回执（outcome=not_saved + conflict_type=revision_mismatch/state_conflict/not_found + current_revision），不再抛错；'
  + '目标状态已达成时按成功返回（outcome=unchanged）；写入超时/断网等结果未知时返回 outcome=not_confirmed，不要直接重放，先 memory_get 确认；'
  + 'supersede 旧文档已写但第二步回填失败时返回 outcome=partial/not_confirmed（changed=true），重试同一 supersede 会补齐链。',
].join(' ')

export function defineStatusTool(deps: UpdateStatusDeps) {
  return defineTool({
    name: 'memory_update_status',
    description: DESCRIPTION,
    parameters: {
      memory_id: {
        type: 'string',
        required: true,
        description: '目标记忆的 memory_id（检索结果里就是它）。',
      },
      action: {
        type: 'string',
        required: true,
        enum: [...STATUS_ACTIONS],
        description: 'supersede=被新版本取代；expire=过期；archive=归档；restore=恢复；mark_private=标记私有；pin=置为常驻（每轮注入）；unpin=取消常驻。',
      },
      replacement_memory_id: {
        type: 'string',
        description: 'action=supersede 时必填：新版本那条记忆的 memory_id。',
      },
      reason: {
        type: 'string',
        description: '为什么改（审计用，只进日志，不写入文档）。',
      },
      expected_revision: {
        type: 'number',
        description: '可选乐观锁：填 memory_get 返回的 revision。期间被别人改过就返回版本冲突、一个字段都不写；不填=保持旧行为（后写覆盖）。',
      },
      expected_status: {
        type: 'string',
        description: '可选条件状态：仅当当前 status 等于它时才执行；否则返回 state_conflict（不写）。例如仅归档仍为 active 的条目。',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          memory_id: { type: 'string', required: true },
          action: { type: 'string', required: true },
          status: { type: 'string', required: true },
          privacy: { type: 'string', required: true },
          superseded_by: { type: 'string', required: true },
          changed: { type: 'boolean', required: true },
          outcome: { type: 'string', enum: ['applied', 'unchanged', 'not_saved', 'not_confirmed', 'partial'] },
          conflict_type: { type: 'string', enum: ['revision_mismatch', 'state_conflict', 'not_found'] },
          current_revision: { type: 'number' },
          text: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    // supersede 是双写（旧→superseded 再新→supersedes）+ 一次读，给 15 s
    timeoutMs: 15_000,
    async execute(args, exec) {
      return await updateStatus({ ...deps, signal: exec.signal }, args)
    },
  })
}
