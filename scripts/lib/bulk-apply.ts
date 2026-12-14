/**
 * 批量写入 + 审计的最小封装（纯逻辑，不碰文件系统；CLI 见 scripts/bulk-apply.ts）。
 *
 * 解决的问题：整理作业里那些一次性生成器都是"拼 NDJSON → curl _bulk"，写完什么都不留；
 * 2026-12-11 那次 483→524 之后 `memory_audit` 当天 0 事件，只能靠归档反推。
 * 入口收敛到一处，写入者只要给动作，审计自动跟着写。
 *
 * 刻意不做的事：
 *  · 不用 `_bulk`（EsClient 只暴露了脚本版 bulk），而是逐条 `index/update/delete`。
 *    整理批次规模是百级，串行几秒跑完；换来的是**每条都能独立成败 + 独立记审计**，
 *    不会出现"bulk 里一半成功、审计却按整批记"的错账。
 *  · 不改 `consolidate/cli.ts`：那是交互式整理/审核台，语义是"扫个人库 → 判重 → 写团队库"，
 *    与"按给定 NDJSON 落库"不是一回事，硬合并会把两边的口径搅在一起。
 *
 * @module dsh-memory-es/scripts/lib/bulk-apply
 */

import type { EsClient } from '../../src/es/http.ts'
import { type AuditDeps, writeAudit } from '../../consolidate/audit.ts'
import { type BulkAction, bulkAuditEntry, deriveBulkEvent } from './audit-events.ts'

export interface BulkApplyDeps {
  /** 目标索引的读写客户端（团队库用 mem-user-*，个人库用该用户账号） */
  client: Pick<EsClient, 'index' | 'update' | 'delete'>
  /** 审计依赖：client 需对 memory_audit 有 index 权限 */
  audit: AuditDeps
  now?: () => Date
  log?: (event: Record<string, unknown>) => void
}

export interface BulkApplyOptions {
  index: string
  actor: string
  reason?: string
  /** 只演练：不写文档、不写审计 */
  dryRun?: boolean
}

export interface BulkApplyResult {
  applied: number
  audited: number
  /** 审计写失败（主写入成功）——单独计数，便于事后补流水 */
  auditFailed: number
  failed: Array<{ id: string; op: string; error: string }>
}

/** 逐条应用动作；每条成功后再写一条审计。审计失败不阻断（与 writeAudit 的既有纪律一致）。 */
export async function applyBulk(
  deps: BulkApplyDeps,
  actions: readonly BulkAction[],
  options: BulkApplyOptions,
): Promise<BulkApplyResult> {
  const now = deps.now ?? (() => new Date())
  const result: BulkApplyResult = { applied: 0, audited: 0, auditFailed: 0, failed: [] }

  for (const action of actions) {
    const at = now()
    if (options.dryRun === true) {
      deps.log?.({
        event: 'bulk_dry_run',
        op: action.op,
        id: action.id,
        audit_event: deriveBulkEvent(action),
      })
      continue
    }
    try {
      if (action.op === 'delete') {
        await deps.client.delete(options.index, action.id)
      } else if (action.op === 'index') {
        await deps.client.index(options.index, action.doc ?? {}, { id: action.id })
      } else {
        await deps.client.update(options.index, action.id, action.doc ?? {})
      }
      result.applied += 1
    } catch (err) {
      // 主写入失败：跳过审计（不能把没写成的动作记成写过），继续下一条
      result.failed.push({
        id: action.id,
        op: action.op,
        error: String(err instanceof Error ? err.message : err).slice(0, 200),
      })
      continue
    }
    const ok = await writeAudit(
      deps.audit,
      bulkAuditEntry({
        action,
        index: options.index,
        actor: options.actor,
        at,
        ...(options.reason === undefined ? {} : { reason: options.reason }),
      }),
    )
    if (ok) result.audited += 1
    else result.auditFailed += 1
  }
  return result
}

/** ES 原生 `_bulk` 的 action 行（`{"update":{"_index":..,"_id":..}}`）；只认这三种 */
const NATIVE_OPS = ['update', 'index', 'delete'] as const

/**
 * 把 NDJSON 解析成动作；坏行直接报错（宁可停也不要"跳过一行"埋账）。
 *
 * 同时吃两种格式：
 *  · 本工具的简化单行格式 `{"op":"update","id":..,"doc":{..}}`（见 scripts/bulk-apply.ts 文件头）；
 *  · **ES 原生 `_bulk` 格式**（action 行 + payload 行交替）——整理作业留下的归档
 *    （`.state/backup/curation-20261211/*.ndjson`）就是这种，必须能直接重放，否则
 *    "给批量写入补审计"就要求人先手工转格式，等于没解决。
 *
 * **行内 `_index` 必须校验**（2026-12-11 复核 B1）：最初只取 `_id`/payload，结果
 * `{"update":{"_index":"personal_memory_xqh","_id":"x1"}}` 配 `--index team_knowledge`
 * 会在 dry-run 里静默通过，真写就把个人库动作写进团队库、审计还按 team_doc 记。
 * 现在的规则是"单文件单索引 + 逐行核对"：
 *  · 原生 action 行**必须带 `_index`**，且必须等于 `expectedIndex`，否则抛错（带行号与两侧索引）；
 *  · 简化行如果顺手写了 `_index`，同样必须相等；
 *  · 少了 `_index` 也抛错——无法校验写入目标时，宁可不写。
 */
export function parseBulkNdjson(text: string, expectedIndex: string): BulkAction[] {
  if (expectedIndex === '') throw new Error('expectedIndex 不能为空：无法校验写入目标索引')
  const actions: BulkAction[] = []
  const lines = text.split('\n')
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]?.trim() ?? ''
    if (line === '') continue
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch (err) {
      throw new Error(`第 ${i + 1} 行不是合法 JSON：${String(err instanceof Error ? err.message : err)}`)
    }
    const nativeOp = NATIVE_OPS.find((op) => (parsed as Record<string, unknown>)[op] !== undefined)
    if (nativeOp !== undefined) {
      const meta = (parsed as Record<string, Record<string, unknown>>)[nativeOp] ?? {}
      const id = typeof meta._id === 'string' ? meta._id : ''
      if (id === '') throw new Error(`第 ${i + 1} 行原生 bulk action 缺 _id`)
      const lineIndex = typeof meta._index === 'string' ? meta._index : ''
      if (lineIndex === '') {
        throw new Error(
          `第 ${i + 1} 行原生 bulk action 缺 _index：无法校验写入目标（单文件单索引请用简化格式 {"op":"update","id":"…","doc":{…}}）`,
        )
      }
      if (lineIndex !== expectedIndex) {
        throw new Error(
          `第 ${i + 1} 行目标索引不一致：行内 _index=${lineIndex}，本次 --index=${expectedIndex}（拒绝把动作写到非预期索引）`,
        )
      }
      if (nativeOp === 'delete') {
        actions.push({ op: 'delete', id })
        continue
      }
      const payloadLine = (lines[i + 1] ?? '').trim()
      if (payloadLine === '') throw new Error(`第 ${i + 1} 行原生 bulk action 后面缺 payload 行`)
      let payload: unknown
      try {
        payload = JSON.parse(payloadLine)
      } catch (err) {
        throw new Error(`第 ${i + 2} 行（payload）不是合法 JSON：${String(err instanceof Error ? err.message : err)}`)
      }
      const doc = (payload as { doc?: Record<string, unknown> }).doc ?? (payload as Record<string, unknown>)
      if (typeof doc !== 'object' || doc === null) throw new Error(`第 ${i + 2} 行 payload 不是对象`)
      // 原生 update 的 payload 形如 {"doc":{...}}；index 的 payload 就是文档本身
      actions.push({ op: nativeOp, id, doc: doc as Record<string, unknown> })
      i += 1
      continue
    }
    const obj = parsed as Partial<BulkAction>
    if (obj.op !== 'update' && obj.op !== 'index' && obj.op !== 'delete') {
      throw new Error(`第 ${i + 1} 行 op 非法（只允许 update/index/delete）：${String(obj.op)}`)
    }
    if (typeof obj.id !== 'string' || obj.id === '') {
      throw new Error(`第 ${i + 1} 行缺 id`)
    }
    if (obj.op !== 'delete' && (obj.doc === undefined || typeof obj.doc !== 'object' || obj.doc === null)) {
      throw new Error(`第 ${i + 1} 行缺 doc（${obj.op} 必须给载荷）`)
    }
    const simpleIndex = typeof (obj as { _index?: unknown })._index === 'string' ? (obj as { _index: string })._index : ''
    if (simpleIndex !== '' && simpleIndex !== expectedIndex) {
      throw new Error(
        `第 ${i + 1} 行目标索引不一致：行内 _index=${simpleIndex}，本次 --index=${expectedIndex}`,
      )
    }
    actions.push({
      op: obj.op,
      id: obj.id,
      ...(obj.doc === undefined ? {} : { doc: obj.doc as Record<string, unknown> }),
      ...(obj.audit === undefined ? {} : { audit: obj.audit }),
    })
  }
  return actions
}

/**
 * S4：审计索引不能等于业务索引。
 *
 * 为什么值得一条断言：`--index memory_audit` 这种手滑会把业务文档写进审计索引
 * （`dynamic: strict` 下会直接 400，但如果审计索引被换成了别的业务索引就静默污染），
 * 反过来把审计写进 team_knowledge 更糟——检索结果里会混进"某条被改了"的流水。
 * 所以 CLI 在动手前先挡一下，成本一行。
 */
export function assertAuditIndexDistinct(index: string, auditIndex: string): void {
  if (index === auditIndex) {
    throw new Error(`审计索引与目标索引相同（${index}）：拒绝把业务写入与审计流水混在同一个索引`)
  }
}
