/**
 * 阶段 48 的可见性闸门测试。
 *
 * 守两件事：
 *  · 仓库当前没有绕过 `buildFilters` 的手写过滤（回归即红）；
 *  · 扫描器本身认得「过滤条件」、不误伤注释与文档补丁。
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { checkRepository, scanSource, VISIBILITY_ALLOW } from '../scripts/check-visibility.ts'

test('仓库当前没有手写 status 过滤', () => {
  const violations = checkRepository()
  assert.deepEqual(
    violations,
    [],
    violations.map((v) => `${v.path}:${v.line} ${v.text}`).join('\n'),
  )
})

test('过滤条件里手写 status 会被抓出来', () => {
  const violations = scanSource('src/memory/foo.ts', "filter: [{ term: { status: 'active' } }]")
  assert.equal(violations.length, 1)
  assert.equal(violations[0]?.line, 1)
})

test('注释行不算（构造器的说明里到处是这句话）', () => {
  const text = [
    '// filter: [{ term: { status: \'active\' } }]',
    ' * 不要写 term: { status: \'active\' }',
  ].join('\n')
  assert.deepEqual(scanSource('src/memory/foo.ts', text), [])
})

test('白名单文件不算（构造器本体与文档索引）', () => {
  for (const path of VISIBILITY_ALLOW) {
    assert.deepEqual(scanSource(path, "term: { status: 'active' }"), [])
  }
})

test('写文档补丁不算：只认 term 形式', () => {
  assert.deepEqual(scanSource('src/memory/foo.ts', "patch = { status: 'active', pinned: false }"), [])
})
