/**
 * 阶段 53.2：凭据引用解析与配置校验。
 *
 * 守四件事：
 *  1. 有凭据服务时走服务、每次现解析（轮换即生效）；没有服务时回落环境变量；
 *  2. 空值/非法引用名一律当未配置，不抛异常、不猜；
 *  3. describe 只回状态/来源/掩码，绝不回明文值；
 *  4. 配置校验接受「明文用户名 + passwordRef」这种单账号配置，拒绝非法引用名。
 */

import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'node:test'

import { Config, validateConfig } from '../src/config.ts'
import { describeCredentialRef, resolveCredentialRef } from '../src/credentials.ts'

function ctxWithService(service: {
  resolve?: (ref: string) => Promise<{ value: string } | undefined>
  describe?: (ref: string) => Promise<{ configured: boolean; source?: string; writable?: boolean; masked?: string }>
}) {
  return { get: (name: string) => (name === 'credentials' ? service : undefined) }
}

describe('credentials 引用解析', () => {
  const savedEnv = process.env.MEMORY_ES_TEST_CRED
  afterEach(() => {
    if (savedEnv === undefined) delete process.env.MEMORY_ES_TEST_CRED
    else process.env.MEMORY_ES_TEST_CRED = savedEnv
  })

  test('有凭据服务：每次调用都重新 resolve（轮换即生效）', async () => {
    let value = 'pw-v1'
    let calls = 0
    const ctx = ctxWithService({
      resolve: async (ref) => {
        calls += 1
        return ref === 'MEM_PASS' ? { value } : undefined
      },
    })
    assert.equal(await resolveCredentialRef(ctx, 'MEM_PASS'), 'pw-v1')
    value = 'pw-v2'
    assert.equal(await resolveCredentialRef(ctx, 'MEM_PASS'), 'pw-v2')
    assert.equal(calls, 2, '没有跨调用缓存')
  })

  test('未配置 / 空值 / 非法引用名 → undefined，不抛', async () => {
    const ctx = ctxWithService({ resolve: async () => ({ value: '' }) })
    assert.equal(await resolveCredentialRef(ctx, 'MEM_PASS'), undefined)
    assert.equal(await resolveCredentialRef(ctx, 'bad-name'), undefined)
    assert.equal(await resolveCredentialRef(ctx, ''), undefined)
    assert.equal(await resolveCredentialRef(ctx, '  '), undefined)
  })

  test('没有凭据服务时回落环境变量', async () => {
    process.env.MEMORY_ES_TEST_CRED = 'env-secret'
    assert.equal(await resolveCredentialRef({ get: () => undefined }, 'MEMORY_ES_TEST_CRED'), 'env-secret')
    assert.equal(await resolveCredentialRef({}, 'MEMORY_ES_TEST_CRED'), 'env-secret')
    delete process.env.MEMORY_ES_TEST_CRED
    assert.equal(await resolveCredentialRef({}, 'MEMORY_ES_TEST_CRED'), undefined)
  })

  test('describe 只回状态/来源/掩码，不回明文', async () => {
    const secret = 'pw-never-return-me'
    const ctx = ctxWithService({
      describe: async () => ({ configured: true, source: 'file', writable: true, masked: '***' }),
    })
    const info = await describeCredentialRef(ctx, 'MEM_PASS')
    assert.equal(info.configured, true)
    assert.equal(info.source, 'file')
    assert.equal(info.masked, '***')
    assert.equal(JSON.stringify(info).includes(secret), false)
  })
})

describe('配置校验：凭据引用字段', () => {
  const base = () =>
    Config({
      identity: { userId: 'xqh', username: 'u', passwordRef: 'MEM_PASS', readPassword: 'r', writerPassword: 'w' },
      es: { url: 'http://127.0.0.1:9200' },
    } as never) as ReturnType<typeof Config>

  test('单账号：明文 username + passwordRef 可通过校验（不要求明文 password）', () => {
    assert.deepEqual(validateConfig(base()), [])
    assert.equal(base().identity.passwordRef, 'MEM_PASS')
  })

  test('非法引用名被拒（只允许 POSIX 标识符）', () => {
    const bad = Config({
      identity: { userId: 'xqh', username: 'u', passwordRef: '1bad-ref', readPassword: 'r', writerPassword: 'w' },
      es: { url: 'http://127.0.0.1:9200' },
    } as never) as ReturnType<typeof Config>
    const problems = validateConfig(bad)
    assert.ok(problems.some((p) => p.includes('identity.passwordRef')), '要指出具体字段')
  })
})
