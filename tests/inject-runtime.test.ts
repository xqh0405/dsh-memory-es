/**
 * 阶段 51：注入缓存失效的跨入口单例。
 *
 * 守三件事：
 *  1. 主插件注册后，`invalidateInjectCache(reason)` 带原因回调；
 *  2. 未注册（注入关闭 / 单测未装配）时是安全空操作；
 *  3. 回调抛错不能反过来弄坏写入者的成功回执；卸载后不再回调。
 */

import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'node:test'

import { invalidateInjectCache, registerInjectInvalidator } from '../src/inject-runtime.ts'

describe('inject-runtime', () => {
  let disposers: Array<() => void> = []
  afterEach(() => {
    for (const dispose of disposers) dispose()
    disposers = []
  })

  test('注册后按原因回调；卸载函数摘掉自己后不再回调', () => {
    const reasons: string[] = []
    const dispose = registerInjectInvalidator((reason) => reasons.push(reason))
    disposers.push(dispose)
    invalidateInjectCache('status')
    invalidateInjectCache('save')
    assert.deepEqual(reasons, ['status', 'save'])

    dispose()
    invalidateInjectCache('status')
    assert.deepEqual(reasons, ['status', 'save'], '摘掉之后不该再有回调')
  })

  test('未注册时是安全空操作', () => {
    assert.doesNotThrow(() => invalidateInjectCache('save'))
  })

  test('回调抛错不向外传（缓存清不掉不能弄坏写入回执）', () => {
    disposers.push(registerInjectInvalidator(() => {
      throw new Error('boom')
    }))
    assert.doesNotThrow(() => invalidateInjectCache('status'))
  })

  test('多个注册互不覆盖（热重载重叠时各自摘除自己）', () => {
    const first: string[] = []
    const second: string[] = []
    const disposeFirst = registerInjectInvalidator((reason) => first.push(reason))
    const disposeSecond = registerInjectInvalidator((reason) => second.push(reason))
    disposers.push(disposeFirst, disposeSecond)
    invalidateInjectCache('save')
    assert.deepEqual(first, ['save'])
    assert.deepEqual(second, ['save'])
    disposeFirst()
    invalidateInjectCache('status')
    assert.deepEqual(first, ['save'], '已卸载的那个不该再收到')
    assert.deepEqual(second, ['save', 'status'], '另一个仍应工作')
    disposeSecond()
  })
})
