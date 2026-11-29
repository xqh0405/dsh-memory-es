/**
 * 晋升判重的字面复核（scripts/lib/dedupe.ts）。
 *
 * 钉住 2026-11-23 修的那个漏判：原实现只对**最高分**邻居做字面复核，
 * 若最高分恰好是「同主题的新内容」，真正重复的那条排在后面就会被放行。
 */

import assert from 'node:assert/strict'
import { describe, test } from 'node:test'

import { findTextDuplicate, textSim, type TextNeighbor } from '../scripts/lib/dedupe.ts'

describe('textSim：字符 bigram dice', () => {
  test('完全相同 → 1', () => {
    assert.equal(textSim('宝塔面板自签证书', '宝塔面板自签证书'), 1)
  })

  test('完全不同 → 0', () => {
    assert.equal(textSim('aaaa', 'bbbb'), 0)
  })

  test('空串 → 0（不除零）', () => {
    assert.equal(textSim('', '宝塔面板'), 0)
    assert.equal(textSim('宝塔面板', ''), 0)
  })

  test('忽略空白差异', () => {
    assert.equal(textSim('a b c', 'abc'), 1)
  })
})

describe('findTextDuplicate：遍历所有达标邻居', () => {
  const dup = '前端 dev server 统一监听容器 3180 端口，宿主 3187 映射访问；vite 需配 host'

  test('最高分是「同主题新内容」、第二条才是真重复 → 命中第二条（修复点）', () => {
    const neighbors: TextNeighbor[] = [
      { id: 'high-new', score: 0.91, content: '容器里跑 next dev 的注意事项：端口 3180 与宿主映射无关的讨论' },
      { id: 'second-dup', score: 0.88, content: dup },
    ]
    const hit = findTextDuplicate(neighbors, dup, 0.45)
    assert.equal(hit?.id, 'second-dup')
  })

  test('所有邻居字面都低 → null（主题相近但内容全新，放行）', () => {
    const neighbors: TextNeighbor[] = [
      { id: 'a', score: 0.9, content: '完全不相干的另一件事：备份策略要绑定数据源' },
      { id: 'b', score: 0.86, content: '宝塔证书过期后的续期流程' },
    ]
    assert.equal(findTextDuplicate(neighbors, dup, 0.45), null)
  })

  test('空正文的邻居跳过，继续看后面的', () => {
    const neighbors: TextNeighbor[] = [
      { id: 'empty', score: 0.93, content: '' },
      { id: 'dup', score: 0.9, content: dup },
    ]
    assert.equal(findTextDuplicate(neighbors, dup, 0.45)?.id, 'dup')
  })

  test('阈值生效：0.99 时近似重复不算', () => {
    const neighbors: TextNeighbor[] = [
      { id: 'near', score: 0.9, content: '前端 dev server 监听容器 3180 端口，宿主 3187 映射；vite 要配 host' },
    ]
    // 两条措辞有差异，dice 明显低于 0.99
    assert.equal(findTextDuplicate(neighbors, dup, 0.99), null)
  })
})
