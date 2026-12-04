/**
 * 内置工程纪律的**两处副本对拍**。
 *
 * 唯一真源是 `src/prompt.ts` 的 `PERSONA_DISCIPLINE_PROMPT`——它才进提示词；
 * 面板要展示原文，但面板是独立的 bundle 条目、按约定不 import 主插件产物，
 * 所以 `panel/index.js` 留了一份只读副本 `BUILTIN_DISCIPLINE_RULES`。
 *
 * 为什么值得单独钉住：面板是用户核对「到底注入了什么」的唯一窗口。
 * 一旦副本漂移，用户照着面板理解的规则与实际注入的不是同一份——
 * 不会报错、不会崩，只会让「看得见」变成假的。
 *
 * 用 .mjs 而不是 .ts：这里要 import 面板的纯 JS 模块（没有类型声明），
 * 与 panel-handlers.test.mjs 同一套做法；tsc 不检查 .mjs，免得为一个展示副本
 * 往 tsconfig 里开 allowJs。
 *
 * @module dsh-memory-es/tests/discipline-parity
 */

import assert from 'node:assert/strict'
import { describe, test } from 'node:test'

import { PERSONA_DISCIPLINE_PROMPT } from '../src/prompt.ts'

const { BUILTIN_DISCIPLINE_RULES } = await import('../panel/index.js')

/** 把注入文本里的 `- **标题**：正文` 抽成结构化条目 */
function parseBuiltin(text) {
  return text
    .split('\n')
    .filter((line) => line.startsWith('- **'))
    .map((line) => {
      const matched = /^- \*\*(.+?)\*\*：(.+)$/.exec(line)
      assert.ok(matched, `内置条目格式变了，解析不到：${line}`)
      return { title: matched[1], body: matched[2] }
    })
}

describe('内置工程纪律：面板副本与注入原文一致', () => {
  const expected = parseBuiltin(PERSONA_DISCIPLINE_PROMPT)

  test('注入原文确实是 6 条（改条数要同时改面板与文案）', () => {
    assert.equal(expected.length, 6)
    assert.equal(BUILTIN_DISCIPLINE_RULES.length, 6)
  })

  test('逐条逐字一致（顺序也算）', () => {
    assert.deepEqual(BUILTIN_DISCIPLINE_RULES, expected)
  })

  test('每条都有标题和正文（防止空壳条目骗过长度校验）', () => {
    for (const rule of BUILTIN_DISCIPLINE_RULES) {
      assert.ok(rule.title.trim() !== '', '标题不能为空')
      assert.ok(rule.body.trim() !== '', `${rule.title} 的正文不能为空`)
    }
  })
})
