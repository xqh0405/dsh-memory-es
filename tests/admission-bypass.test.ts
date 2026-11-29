/**
 * 2026-11-28 安全审计回归：准入屏障的 7 种变形绕过。
 *
 * 这些形态都是审计时实测能整条放行的（口令会以 active 写进个人库、还能被 promote
 * 到团队库）。规则收紧后必须逐条钉住；同时保留 4 条**不该误杀**的对照，
 * 防止下次为了「更严」把技术文档整片隔离。
 */

import assert from 'node:assert/strict'
import { describe, test } from 'node:test'

import { detectSecret } from '../src/memory/admission.ts'
import { looksLikeOpaqueSecret, normalizeForScan } from '../src/security/secret-rules.ts'

const SECRET = 'Zx7Kq2mN9pR4tY6w'

describe('变形绕过：必须拦下', () => {
  test('① 关键词内插不可见字符（软连字符 / 方向符）', () => {
    assert.notEqual(detectSecret(`pass\u00ADword: ${SECRET}`), null)
    assert.notEqual(detectSecret(`pass\u2062word: ${SECRET}`), null)
  })

  test('② emoji 夹在关键词里', () => {
    assert.notEqual(detectSecret(`pass😀word: ${SECRET}`), null)
  })

  test('③ 词与值之间插入长跨度的说明', () => {
    const text = `超管密码于 2026-11-08 在服务器上重置为 ${SECRET}`
    assert.notEqual(detectSecret(text), null)
  })

  test('④ 中文词内空格', () => {
    assert.notEqual(detectSecret(`口 令：${SECRET}`), null)
  })

  test('④ Authorization: Bearer <token>（分隔符在关键词前面）', () => {
    assert.notEqual(detectSecret('Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.abc'), null)
  })

  test('⑤ 值里带分号，不再被截成过短的片段', () => {
    assert.notEqual(detectSecret('token=ab;cd1234'), null)
  })

  test('⑥ 纯 hex 但紧邻凭据关键词', () => {
    assert.notEqual(detectSecret('api key 3f786850e387550fdab836ed7e6dc881'), null)
  })

  test('⑦ 无用户名的连接串 redis://:pw@host', () => {
    assert.notEqual(detectSecret('redis://:Zx7q2mN9pR4tY6w@10.0.0.1:6379'), null)
  })

  test('归一化：剥掉不可见字符与词内空格后与原文同形', () => {
    assert.equal(normalizeForScan(`pass\u00ADword: x`), 'password: x')
    assert.equal(normalizeForScan('口 令：x'), '口令:x')
    assert.equal(normalizeForScan('pass😀word: x'), 'password: x')
  })
})

describe('误杀防线：这些不该被隔离', () => {
  test('正常技术记忆', () => {
    assert.equal(detectSecret('三条 span 共用 .orca-ch-standbyLine 类导致文字被压扁'), null)
  })

  test('英文文档里的要求陈述', () => {
    assert.equal(detectSecret('password is required for the admin account'), null)
  })

  test('单独出现的 32 位 hex（哈希 / 提交号）', () => {
    assert.equal(detectSecret('3f786850e387550fdab836ed7e6dc881'), null)
    assert.equal(looksLikeOpaqueSecret('3f786850e387550fdab836ed7e6dc881'), false)
  })

  test('Bear​er 说明性文字（没有跟 token）', () => {
    assert.equal(detectSecret('请求头里要带 Bearer 前缀，值从面板取'), null)
  })

  test('占位符与连字符标识符', () => {
    assert.equal(detectSecret('password: <your-password>'), null)
    assert.equal(looksLikeOpaqueSecret('lottery-cloud-java-change-2026-11-01'), false)
  })
})
