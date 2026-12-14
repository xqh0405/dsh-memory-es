/**
 * 批量写入的审计事件构造（纯函数，可单测）。
 *
 * 为什么要有这个文件：2026-12-11 那次整理（483→524）走的是 `_bulk` NDJSON 与
 * `promote-team.ts`，两条路径都不写 `memory_audit`，事后只能靠归档的 NDJSON 与
 * `updated_at` 反推「谁改了什么」。审计的价值在于**写入时就留痕**，所以这里把
 * 「一个写入动作该记成什么事件」固化成函数，让两个入口共用同一套判定，避免各写各的。
 *
 * 纪律：
 *  · 只产出 `AuditEntry`（consolidate/audit.ts 的类型），字段语义与既有流水一致；
 *  · 事件名必须落在 `AuditEvent` 联合类型里——面板是按 `event` 原样展示的，
 *    拼错或新造一个未登记的名字会变成"查得到但看不懂"的孤儿事件。
 *
 * @module dsh-memory-es/scripts/lib/audit-events
 */

import type { AuditEntry, AuditEvent } from '../../consolidate/audit.ts'

/** `_bulk` 的一条动作（NDJSON 里的三选一） */
export type BulkOp = 'update' | 'index' | 'delete'

export interface BulkAction {
  op: BulkOp
  /** 目标文档 id（`index` 动作也要求给，保证审计能落到具体文档） */
  id: string
  /** `update` / `index` 的载荷；`delete` 不需要 */
  doc?: Record<string, unknown>
  /** 可选：显式覆盖事件与原因（不给则按 doc 推导） */
  audit?: { event?: AuditEvent; reason?: string; note?: string }
}

/**
 * 按动作内容推导审计事件。
 *
 * 优先级：`audit.event` 显式指定 > 内容推导。推导规则只覆盖**已知的三种变更语义**，
 * 其余一律记 `updated`（"这条文档被改了"，不冒充合并/撤回）：
 *   · status=superseded 且带 merged_into → `merged`（内容并进另一条后下架）
 *   · status=superseded 无 merged_into   → `withdrawn`（纯下架）
 *   · 其他（改 domain/topic_key/content/embedding） → `updated`
 * 为什么 delete 记 `withdrawn`：删文档在语义上就是"这条不存在了"，与下架同类；
 * 物理删更重，但审计要回答的是"为什么没了"，用同一个事件比新造一个更不容易漏读。
 */
export function deriveBulkEvent(action: BulkAction): AuditEvent {
  if (action.audit?.event !== undefined) return action.audit.event
  if (action.op === 'delete') return 'withdrawn'
  const doc = action.doc ?? {}
  const status = typeof doc.status === 'string' ? doc.status : ''
  if (status === 'superseded') {
    const mergedInto = typeof doc.merged_into === 'string' && doc.merged_into !== ''
    return mergedInto ? 'merged' : 'withdrawn'
  }
  return 'updated'
}

/** 把一条批量动作翻译成审计条目（actor / 时间 / 目标 / 变更后状态） */
export function bulkAuditEntry(args: {
  action: BulkAction
  index: string
  actor: string
  at: Date
  reason?: string
  note?: string
}): AuditEntry {
  const { action, index, actor, at } = args
  const isPersonal = index.startsWith('personal_memory_')
  const doc = action.doc ?? {}
  const toState = typeof doc.status === 'string' ? doc.status : undefined
  const sourceMemoryId = typeof doc.source_memory_id === 'string' ? doc.source_memory_id : undefined
  const note = action.audit?.note ?? args.note
  return {
    event: deriveBulkEvent(action),
    actor,
    at,
    subject_type: isPersonal ? 'personal_memory' : 'team_doc',
    subject_id: action.id,
    ...(isPersonal ? {} : { team_doc_id: action.id }),
    ...(sourceMemoryId === undefined ? {} : { memory_id: sourceMemoryId }),
    ...(toState === undefined ? {} : { to_state: toState }),
    reason: action.audit?.reason ?? args.reason ?? `bulk-apply:${action.op}`,
    ...(note === undefined ? {} : { note }),
  }
}

/**
 * 一次晋升的审计条目。
 *
 * 逐字段回答「谁、何时、把哪条个人记忆晋升成哪条团队文档」：
 * actor=`promote-team:<source_user>`、memory_id=个人库 id、team_doc_id=新团队 doc_id、
 * from_state=none → to_state=auto（晋升脚本写出的条目 review_state 就是 auto）。
 */
export function promotionAuditEntry(args: {
  actorUser: string
  memoryId: string
  teamDocId: string
  at: Date
  reason?: string
  note?: string
}): AuditEntry {
  return {
    event: 'promoted',
    actor: `promote-team:${args.actorUser}`,
    at: args.at,
    subject_type: 'team_doc',
    subject_id: args.teamDocId,
    memory_id: args.memoryId,
    team_doc_id: args.teamDocId,
    from_state: 'none',
    to_state: 'auto',
    ...(args.reason === undefined ? {} : { reason: args.reason }),
    ...(args.note === undefined ? {} : { note: args.note }),
  }
}
