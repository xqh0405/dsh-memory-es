/**
 * 可见性闸门（阶段 48）：**记忆读路径不得手写 `status: 'active'`**。
 *
 * 为什么需要它：`buildFilters` 是唯一知道「可见」含义的地方——它同时处理
 * status、superseded_by、expires_at、valid_until 四件事。手写 `term: { status: 'active' }`
 * 只会挡住状态不是 active 的条目，而「已经失效、但 status 还是 active」的条目照样会漏出来
 * （`valid_until` 是阶段 39 才加的字段，老路径不知道它）。
 *
 * 这类漏洞不会报错、只会多返回几条：**靠人记得每条读路径都调 buildFilters 是不成立的**，
 * 所以把它做成静态检查——新增读路径手写过滤时 CI 直接红。
 *
 * 白名单只有两类：
 *  · `src/es/dsl.ts`       —— 构造器本体，它当然要写；
 *  · `src/memory/doc-archive.ts` / `src/memory/doc-search.ts` —— 文档索引（另一类索引），
 *    没有 superseded_by/valid_until 这些字段，套 buildFilters 只会加一堆无意义条件。
 *
 * 用法：`node scripts/check-visibility.ts [--verbose]`
 * 退出码：0 = 通过；1 = 有违规。
 */

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const ROOT = resolve(HERE, '..')

/** 允许手写 status 过滤的文件（理由见文件头） */
export const VISIBILITY_ALLOW = new Set([
  'src/es/dsl.ts',
  'src/memory/doc-archive.ts',
  'src/memory/doc-search.ts',
])

/** 只认「过滤条件里的 status 字面量」；写文档字段（`status: 'active'` 补丁）不算 */
const HANDWRITTEN = /term:\s*\{\s*status:\s*'active'\s*\}/

export interface VisibilityViolation {
  path: string
  line: number
  text: string
}

/**
 * 扫描一段源码。纯函数，测试直接调用它，不碰文件系统。
 *
 * 跳过注释行：本文件与 dsl.ts 的注释里大量出现这句话，不能误报。
 * （行内注释 `... } // status:'active'` 仍会被抓——宁可要求把说明放到独立行。）
 */
export function scanSource(relPath: string, text: string): VisibilityViolation[] {
  if (VISIBILITY_ALLOW.has(relPath)) return []
  const out: VisibilityViolation[] = []
  text.split('\n').forEach((line, index) => {
    const trimmed = line.trim()
    if (trimmed.startsWith('//') || trimmed.startsWith('*')) return
    if (HANDWRITTEN.test(line)) out.push({ path: relPath, line: index + 1, text: trimmed })
  })
  return out
}

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) walk(full, out)
    else if (entry.endsWith('.ts')) out.push(full)
  }
  return out
}

export function checkRepository(root = ROOT): VisibilityViolation[] {
  const files = walk(join(root, 'src'))
  const violations: VisibilityViolation[] = []
  for (const file of files) {
    const rel = relative(root, file).split('\\').join('/')
    violations.push(...scanSource(rel, readFileSync(file, 'utf8')))
  }
  return violations
}

function main(): void {
  const verbose = process.argv.includes('--verbose')
  const violations = checkRepository()
  if (violations.length === 0) {
    if (verbose) console.log('可见性检查通过：src/ 里没有手写 status 过滤。')
    return
  }
  console.error('可见性检查失败：以下位置手写了 status 过滤，应改用 buildFilters：')
  for (const v of violations) console.error(`  ${v.path}:${v.line}  ${v.text}`)
  console.error('（文档索引与构造器本体在白名单里，见 scripts/check-visibility.ts 文件头）')
  process.exitCode = 1
}

// 只有直接执行时才跑检查；被测试 import 时不能触发 process.exitCode
if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}
