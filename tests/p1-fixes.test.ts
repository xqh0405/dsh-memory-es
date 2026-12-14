/**
 * 2026-12-14 代码审计 4 条 P1 的回归测试：
 *  · P1-1 时区/时间配置校验与 minutesOfDay 越界回落
 *  · P1-2 自更新模板解析失败时 fail-closed
 *  · P1-3 团队库 403 降级后 abstainOnLowConfidence 仍然生效
 */

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { validateConfig, type ConfigType } from '../src/config.ts'
import { EsError } from '../src/es/http.ts'
import { searchMemories, type SearchDeps } from '../src/memory/search.ts'
import { minutesOfDay } from '../src/timezone.ts'
import { missingTemplates, parseTemplates, runUpdate, TEMPLATE_TO_INDEX_KIND } from '../src/update.ts'

function baseConfig(
  overrides: {
    traits?: { timeZone?: string; at?: string }
    journal?: { timeZone?: string; at?: string }
    update?: { timeZone?: string; at?: string }
  } = {},
): ConfigType {
  return {
    identity: {
      userId: 'xqh',
      username: 'u',
      password: 'p',
      teamWrite: false,
      readUsername: '',
      readPassword: '',
      writerUsername: '',
      writerPassword: '',
      consolidatorUsername: '',
      consolidatorPassword: '',
    },
    embedding: { dims: 1024 },
    retrieval: { defaultDetail: 'full' },
    traits: { timeZone: 'Asia/Shanghai', at: '02:30', ...overrides.traits },
    journal: { timeZone: 'Asia/Shanghai', at: '23:30', ...overrides.journal },
    update: { timeZone: 'Asia/Shanghai', at: '06:00', ...overrides.update },
  } as unknown as ConfigType
}

test('P1-1：合法时区与时间配置通过校验', () => {
  assert.deepEqual(validateConfig(baseConfig()), [])
})

test('P1-1：非法时区在启动校验阶段被拦住（traits/journal/update）', () => {
  assert.ok(validateConfig(baseConfig({ traits: { timeZone: 'Asia/Shanghia' } })).some((p) => p.includes('traits.timeZone')))
  assert.ok(validateConfig(baseConfig({ journal: { timeZone: 'Asia/Shanghia' } })).some((p) => p.includes('journal.timeZone')))
  assert.ok(validateConfig(baseConfig({ update: { timeZone: 'Asia/Shanghia' } })).some((p) => p.includes('update.timeZone')))
  // 空串也必须拦（Intl 对空串同样抛 RangeError）
  assert.ok(validateConfig(baseConfig({ traits: { timeZone: '' } })).some((p) => p.includes('traits.timeZone')))
})

test('P1-1：非法 HH:MM 时间配置被拦住', () => {
  assert.ok(validateConfig(baseConfig({ traits: { at: '25:00' } })).some((p) => p.includes('traits.at')))
  assert.ok(validateConfig(baseConfig({ journal: { at: '12:60' } })).some((p) => p.includes('journal.at')))
  assert.ok(validateConfig(baseConfig({ update: { at: '6点' } })).some((p) => p.includes('update.at')))
})

test('P1-1：非字符串的时区/时间配置也会被拦住', () => {
  assert.ok(validateConfig(baseConfig({ traits: { timeZone: null as never } })).some((p) => p.includes('traits.timeZone')))
  assert.ok(validateConfig(baseConfig({ journal: { at: 2330 as never } })).some((p) => p.includes('journal.at')))
})

test('P1-1：minutesOfDay 对越界值回落默认值', () => {
  assert.equal(minutesOfDay('02:30', { hour: 0, minute: 0 }), 150)
  assert.equal(minutesOfDay('2:30', { hour: 0, minute: 0 }), 150)
  assert.equal(minutesOfDay('25:00', { hour: 6, minute: 0 }), 360)
  assert.equal(minutesOfDay('12:60', { hour: 6, minute: 0 }), 360)
  assert.equal(minutesOfDay('-1:10', { hour: 6, minute: 0 }), 360)
})

test('P1-2：缺失模板能被识别（严格模式必需四个模板）', () => {
  const required = Object.keys(TEMPLATE_TO_INDEX_KIND).sort()
  assert.deepEqual(missingTemplates(parseTemplates('broken script')).sort(), required)
  const real = readFileSync(new URL('../scripts/init-indices.sh', import.meta.url), 'utf8')
  assert.deepEqual(missingTemplates(parseTemplates(real)), [])
})

test('P1-2：四个模板里只坏一个或为空时，missingTemplates 只报那一个', () => {
  const block = (name: string, propsJson: string): string =>
    [`es_quiet -X PUT "$ES/_index_template/${name}" -d @- <<'JSON'`, propsJson, 'JSON'].join('\n')
  const valid = (name: string): string =>
    block(name, '{"template":{"mappings":{"properties":{"f":{"type":"keyword"}}}}}')
  const badJson = [
    valid('personal_memory_template'),
    block('personal_doc_template', '{ 这不是 JSON }'),
    valid('search_log_template'),
    valid('personal_audit_template'),
  ].join('\n')
  assert.deepEqual(missingTemplates(parseTemplates(badJson)), ['personal_doc_template'])
  const emptyProps = [
    valid('personal_memory_template'),
    valid('personal_doc_template'),
    block('search_log_template', '{"template":{"mappings":{"properties":{}}}}'),
    valid('personal_audit_template'),
  ].join('\n')
  assert.deepEqual(missingTemplates(parseTemplates(emptyProps)), ['search_log_template'])
})

test('P1-2：runUpdate 遇到模板解析失败时 fail-closed，不安装、不比对索引', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-update-failclosed-'))
  try {
    const pkgName = 'dsh-memory-es-0.7.13'
    const pkgRoot = join(dir, 'src', pkgName)
    mkdirSync(join(pkgRoot, 'es', 'scripts'), { recursive: true })
    writeFileSync(join(pkgRoot, 'es', 'scripts', 'init-indices.sh'), 'broken script without templates\n')
    const installedMarker = join(dir, 'installed.txt')
    writeFileSync(join(pkgRoot, 'install.sh'), `#!/bin/sh\necho ran > ${JSON.stringify(installedMarker)}\n`)
    const archivePath = join(dir, `${pkgName}.tar.gz`)
    execFileSync('tar', ['czf', archivePath, '-C', join(dir, 'src'), pkgName])
    const archive = readFileSync(archivePath)
    const sha = createHash('sha256').update(archive).digest('hex')
    const archiveUrl = `https://github.com/x/y/releases/download/v0.7.13/${pkgName}.tar.gz`
    const shaUrl = `${archiveUrl}.sha256`
    let getMappingCalls = 0
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (url.includes('/releases/latest')) {
        return new Response(
          JSON.stringify({
            tag_name: 'v0.7.13',
            assets: [
              { name: `${pkgName}.tar.gz`, browser_download_url: archiveUrl },
              { name: `${pkgName}.tar.gz.sha256`, browser_download_url: shaUrl },
            ],
          }),
          { status: 200 },
        )
      }
      if (url === archiveUrl) return new Response(new Uint8Array(archive), { status: 200 })
      if (url === shaUrl) return new Response(`${sha}  ${pkgName}.tar.gz\n`, { status: 200 })
      throw new Error(`unexpected fetch: ${url}`)
    }) as unknown as typeof fetch
    const stateDir = join(dir, 'state')
    mkdirSync(stateDir, { recursive: true })
    const outcome = await runUpdate({
      mode: 'member',
      stateDir,
      pluginDir: join(dir, 'plugin'),
      dshHome: dir,
      profile: 'web',
      localVersion: '0.7.12',
      repo: 'x/y',
      timeZone: 'Asia/Shanghai',
      at: '06:00',
      restartDelayMs: 1,
      indexes: {
        memory: 'personal_memory_x',
        doc: 'personal_doc_x',
        searchLog: 'search_log_x',
        audit: 'personal_audit_x',
      },
      es: {
        getMapping: async () => {
          getMappingCalls += 1
          return {}
        },
        putMapping: async () => {},
      },
      log: () => {},
      now: () => new Date('2026-12-14T00:00:00Z'),
      exit: () => {},
      fetchImpl,
    })
    assert.equal(outcome.action, 'failed')
    assert.match(outcome.reason, /模板解析失败|体检不可用/)
    assert.equal(getMappingCalls, 0, '模板不可用时不能进入索引比对，更不能安装')
    assert.equal(existsSync(installedMarker), false, '不应执行 install.sh')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('P1-3：团队库 403 降级 + abstainOnLowConfidence 时，个人库低置信仍拒答', async () => {
  const recorded: Array<Record<string, unknown>> = []
  const now = new Date().toISOString()
  const reader = {
    async search(index: string, body: Record<string, unknown>) {
      if (index.includes('team')) throw new EsError('forbidden', { kind: 'permission', status: 403 })
      return {
        took: 1,
        total: 1,
        hits: [
          {
            id: 'm1',
            score: body.knn !== undefined ? 0.5 : 30,
            source: {
              memory_id: 'm1',
              content: 'hello',
              memory_type: 'fact',
              domain: 'general',
              updated_at: now,
              status: 'active',
            },
          },
        ],
      }
    },
  } as unknown as SearchDeps['reader']
  const res = await searchMemories(
    {
      userId: 'xqh',
      personalPrefix: 'personal_memory_',
      teamIndex: 'team_knowledge',
      reader,
      embed: { embed: async () => [0.1, 0.2] } as never,
      dims: 2,
      retrieval: { topK: 20, rrfK: 60, limit: 8, abstainOnLowConfidence: true } as never,
      confidence: { floorTop1: 0.6, midBandFloor: 0.76, autoPassTop1: 0.8, minMargin: 0.025, minBm25: 30 },
      recorder: {
        async index(_index: string, doc: Record<string, unknown>) {
          recorded.push(doc)
          return {}
        },
      } as never,
      searchLogIndex: 'search_log_xqh',
    },
    { query: 'test query' },
  )
  assert.equal(res.note, 'no_match')
  assert.equal(res.hits.length, 0)
  assert.equal(res.degraded, true)
  assert.ok(recorded.length >= 1, '应写入检索埋点')
  const doc = recorded.at(-1)!
  assert.equal(doc.scope, 'personal', '降级后埋点 scope 不能仍记 both')
  assert.match(String(doc.routes), /^personal:/)
})

function team403Deps(recorded: Array<Record<string, unknown>>, abstain: boolean): SearchDeps {
  const now = new Date().toISOString()
  return {
    userId: 'xqh',
    personalPrefix: 'personal_memory_',
    teamIndex: 'team_knowledge',
    reader: {
      async search(index: string, body: Record<string, unknown>) {
        if (index.includes('team')) throw new EsError('forbidden', { kind: 'permission', status: 403 })
        return {
          took: 1,
          total: 1,
          hits: [
            {
              id: 'm1',
              score: body.knn !== undefined ? 0.5 : 30,
              source: {
                memory_id: 'm1',
                content: 'hello',
                memory_type: 'fact',
                domain: 'general',
                updated_at: now,
                status: 'active',
              },
            },
          ],
        }
      },
    } as unknown as SearchDeps['reader'],
    embed: { embed: async () => [0.1, 0.2] } as never,
    dims: 2,
    retrieval: { topK: 20, rrfK: 60, limit: 8, abstainOnLowConfidence: abstain } as never,
    confidence: { floorTop1: 0.6, midBandFloor: 0.76, autoPassTop1: 0.8, minMargin: 0.025, minBm25: 30 },
    recorder: {
      async index(_index: string, doc: Record<string, unknown>) {
        recorded.push(doc)
        return {}
      },
    } as never,
    searchLogIndex: 'search_log_xqh',
  }
}

test('P1-3 对照：scope=team 时团队库 403 仍抛错（不降级）', async () => {
  const recorded: Array<Record<string, unknown>> = []
  await assert.rejects(
    () => searchMemories(team403Deps(recorded, true), { query: 'test query', scope: 'team' }),
    /forbidden/,
  )
})

test('P1-3 对照：abstainOnLowConfidence=false 时仍返回 low_confidence 结果', async () => {
  const recorded: Array<Record<string, unknown>> = []
  const res = await searchMemories(team403Deps(recorded, false), { query: 'test query' })
  assert.equal(res.note, 'low_confidence')
  assert.equal(res.hits.length, 1)
  assert.equal(res.degraded, true)
})
