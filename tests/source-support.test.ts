/**
 * 阶段 55：抽取物原文包含校验的纯函数。
 *
 * 守三件事：
 *  1. loose 只查硬关键值（数字/带标点标识符/≥4 字母英文词），不误杀纯中文改写；
 *  2. strict 连短英文词也查；off 永远放行；
 *  3. 返回的是「原文没出现的值」，不抛错、不写库。
 */

import assert from 'node:assert/strict'
import { describe, test } from 'node:test'

import { extractKeyValues, unsupportedKeyValues } from '../src/memory/sourceSupport.ts'

describe('sourceSupport', () => {
  test('loose：缺失的数字/路径/长英文词会被指出；源文本里有的不报', () => {
    const source = '根因是 upstream 的 read timeout 配成了 5s，路径 /a/b'
    assert.deepEqual(unsupportedKeyValues('根因是 upstream 的 read timeout 配成了 5s', source, 'loose'), [])
    assert.deepEqual(unsupportedKeyValues('超时改成 999s，路径 /x/y', source, 'loose'), ['999s', '/x/y'])
    assert.deepEqual(unsupportedKeyValues('nginx 侧统一配置', source, 'loose'), ['nginx'])
  })

  test('纯中文同义改写不触发（没有可核验硬值）', () => {
    assert.deepEqual(unsupportedKeyValues('约定是上游服务统一处理超时', '根因是 upstream 的 read timeout 配成了 5s', 'loose'), [])
  })

  test('strict 连短英文词也查；off 永远放行', () => {
    const source = '上游 read timeout 5s'
    assert.deepEqual(unsupportedKeyValues('api 返回超时', source, 'strict'), ['api'])
    assert.deepEqual(unsupportedKeyValues('api 返回超时', source, 'loose'), [], 'loose 忽略 3 字母短词')
    assert.deepEqual(unsupportedKeyValues('api 返回超时', source, 'off'), [])
  })

  test('按 token 边界匹配：5s 不能命中 15s，999 不能命中 1999', () => {
    assert.deepEqual(unsupportedKeyValues('超时 15s', '配置 5s', 'loose'), ['15s'])
    assert.deepEqual(unsupportedKeyValues('数量 1999', '实际 999', 'loose'), ['1999'])
    assert.deepEqual(unsupportedKeyValues('read 超时', 'already timeout', 'loose'), ['read'])
  })

  test('extractKeyValues 归一化去重且过滤过短 token', () => {
    const values = extractKeyValues('版本 1.2.3 与 /a/b 以及 a/b A/B', 'loose')
    assert.deepEqual(values.sort(), ['/a/b', '1.2.3', 'a/b'].sort())
  })
})
