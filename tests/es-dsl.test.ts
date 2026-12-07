/**
 * DSL 组装单测：过滤条件的默认值与顺序、BM25 字段权重、kNN 的 k/num_candidates 与维度校验。
 * 纯函数，不依赖 ES。
 */

import assert from 'node:assert/strict'
import { describe, test } from 'node:test'

import { bm25Body, buildFilters, DEFAULT_SOURCE_EXCLUDES, freshOnlyFilters, knnBody } from '../src/es/dsl.ts'

const NOW = new Date('2026-10-25T12:00:00.000Z')

describe('buildFilters / review_state（S9 审核闸）', () => {
  test('传数组 → terms；传 null/undefined → 不加条件', () => {
    const withFilter = buildFilters({ status: 'active', review_state: ['auto', 'approved'], now: NOW })
    // 末尾多了阶段 39 的 valid_until 过滤，别再按「倒数第 N 条」定位
    assert.ok(
      withFilter.some((f) => JSON.stringify(f).includes('review_state')),
      `review_state 条件不见了：${JSON.stringify(withFilter)}`,
    )
    assert.deepEqual(buildFilters({ status: 'active', review_state: null, now: NOW }), [
      { term: { status: 'active' } },
      ...freshOnlyFilters(NOW),
    ])
    assert.deepEqual(buildFilters({ status: 'active', now: NOW }), [{ term: { status: 'active' } }, ...freshOnlyFilters(NOW)])
  })

  test('单值 → term（与其它 meta 过滤行为一致）', () => {
    assert.deepEqual(buildFilters({ review_state: 'approved', now: NOW }), [
      { term: { status: 'active' } },
      { term: { review_state: 'approved' } },
      ...freshOnlyFilters(NOW),
    ])
  })
})

describe('buildFilters', () => {
  test('默认：status=active + 两条时效过滤', () => {
    assert.deepEqual(buildFilters({ now: NOW }), [{ term: { status: 'active' } }, ...freshOnlyFilters(NOW)])
  })

  test('status 传 null → 不加状态条件（审计/排障用），但时效过滤仍然生效', () => {
    assert.deepEqual(buildFilters({ status: null, now: NOW }), freshOnlyFilters(NOW))
  })

  test('条件顺序稳定：status → memory_type → domain → 时间窗', () => {
    const now = new Date('2026-10-25T12:00:00.000Z')
    const filters = buildFilters({
      memory_type: 'decision',
      domain: 'lottery-cloud',
      updatedWithinDays: 30,
      now,
    })
    assert.deepEqual(filters, [
      { term: { status: 'active' } },
      { term: { memory_type: 'decision' } },
      { term: { domain: 'lottery-cloud' } },
      { range: { updated_at: { gte: '2026-09-25T12:00:00.000Z' } } },
      ...freshOnlyFilters(now),
    ])
  })

  test('updatedWithinDays 非正整数 → 抛错（0 天会让窗口变成“此刻”）', () => {
    assert.throws(() => buildFilters({ updatedWithinDays: 0 }), /updatedWithinDays/)
    assert.throws(() => buildFilters({ updatedWithinDays: -1 }), /updatedWithinDays/)
    assert.throws(() => buildFilters({ updatedWithinDays: 1.5 }), /updatedWithinDays/)
  })
})

describe('bm25Body', () => {
  test('size / _source 排除向量 / 字段权重 / filter 复用', () => {
    const body = bm25Body('  比赛腰斩怎么结算 ', { domain: 'lottery-cloud', now: NOW }, 12)
    assert.equal(body.size, 12)
    assert.deepEqual(body._source, { excludes: [...DEFAULT_SOURCE_EXCLUDES] })
    assert.deepEqual(body.query, {
      bool: {
        must: [
          {
            multi_match: {
              // 阶段 41 默认关：查询改写不生效时，BM25 仍用原句
              query: '比赛腰斩怎么结算',
              // summary 是蒸馏产出的一句话，必须参与 BM25（否则蒸馏白存）
              fields: ['content^2', 'summary^1.5', 'semantic_keywords^1.5'],
              type: 'best_fields',
            },
          },
        ],
        filter: [{ term: { status: 'active' } }, { term: { domain: 'lottery-cloud' } }, ...freshOnlyFilters(NOW)],
      },
    })
  })

  test('query 空白 → 抛错', () => {
    assert.throws(() => bm25Body('   '), /query 不能为空/)
  })

  test('topK 非法 → 抛错', () => {
    assert.throws(() => bm25Body('x', {}, 0), /topK/)
  })
})

describe('knnBody', () => {
  const vector = Array.from({ length: 1024 }, (_v, i) => Math.sin(i))

  test('k 与 num_candidates = 5k，filter 与 BM25 一致', () => {
    const body = knnBody(vector, 1024, { memory_type: 'fact', now: NOW }, 20)
    assert.equal(body.size, 20)
    assert.deepEqual(body._source, { excludes: [...DEFAULT_SOURCE_EXCLUDES] })
    assert.equal(body.query, undefined, 'kNN 是顶层参数，不能塞进 query')
    const knn = body.knn as Record<string, unknown>
    assert.equal(knn.field, 'embedding')
    assert.equal(knn.k, 20)
    assert.equal(knn.num_candidates, 100)
    assert.deepEqual(knn.filter, [{ term: { status: 'active' } }, { term: { memory_type: 'fact' } }, ...freshOnlyFilters(NOW)])
    assert.deepEqual((knn.query_vector as number[]).slice(0, 3), [Math.sin(0), Math.sin(1), Math.sin(2)])
  })

  test('向量维度与 dims 不一致 → 抛错（换 embedding 模型必须重建索引）', () => {
    assert.throws(() => knnBody([0.1, 0.2], 1024), /维度/)
  })

  test('向量含非有限数 → 抛错', () => {
    const broken = [...vector]
    broken[3] = Number.NaN
    assert.throws(() => knnBody(broken, 1024), /第 3 维/)
  })
})

describe('excludeMemoryTypes（阶段 7.1）', () => {
  const isExclude = (f: unknown): boolean =>
    JSON.stringify(f).includes('"must_not":[{"terms":{"memory_type":["identity"]}}]')

  test('传数组时生成排除条件，且排在状态之后、时效过滤之前', () => {
    const filters = buildFilters({ excludeMemoryTypes: ['identity'] })
    assert.deepEqual(filters[0], { term: { status: 'active' } })
    assert.ok(isExclude(filters[1]), '第二条就是排除条件')
    assert.equal(filters.length, 5, 'status + 排除 + 三条时效过滤（含阶段 39 的 valid_until）')
  })

  test('传字符串也接受；空串与空数组不生成条件', () => {
    assert.ok(isExclude(buildFilters({ excludeMemoryTypes: 'identity' })[1]))
    assert.equal(buildFilters({ excludeMemoryTypes: '' }).some(isExclude), false, '空串 = 不排除')
    assert.equal(buildFilters({ excludeMemoryTypes: [] }).some(isExclude), false, '空数组 = 不排除')
    assert.equal(buildFilters({}).some(isExclude), false, '不传 = 不排除')
  })
})

describe('阶段 13：as-of 过滤', () => {
  test('historical：跳过 superseded_by 兜底，失效点与 asOf 比较（那时是否有效）', () => {
    const at = new Date('2026-10-01T00:00:00.000Z')
    const filters = buildFilters({
      asOf: at,
      historical: true,
      status: ['active', 'superseded', 'expired'],
    })
    const text = JSON.stringify(filters)
    // 当时有效、之后被取代的条目现在有 superseded_by，用它兜底会把正确答案挡掉
    assert.doesNotMatch(text, /superseded_by/)
    // valid_until/expires_at 必须与 asOf 比，不能与 now 比
    assert.match(text, /"valid_until":\{"lt":"2026-10-01T00:00:00.000Z"\}/)
    assert.match(text, /"expires_at":\{"lt":"2026-10-01T00:00:00.000Z"\}/)
  })

  test('传 asOf 时 valid_from 优先、缺失回落 created_at（阶段 49 双时态）', () => {
    const at = new Date('2026-10-01T00:00:00.000Z')
    const filters = buildFilters({ asOf: at })
    const branch = filters.find((f) => {
      if (!('bool' in f)) return false
      const b = (f as { bool: { should?: unknown[] } }).bool
      return Array.isArray(b.should)
    }) as { bool: { should: unknown[]; minimum_should_match?: number } } | undefined
    assert.ok(branch !== undefined, `没生成 as_of 双分支：${JSON.stringify(filters)}`)
    assert.equal(branch.bool.minimum_should_match, 1)
    assert.deepEqual(branch.bool.should[0], { range: { valid_from: { lte: at.toISOString() } } })
    // 老数据没有 valid_from：必须靠 must_not exists 回落 created_at，否则老条目会被整库漏掉
    assert.deepEqual(branch.bool.should[1], {
      bool: {
        must_not: [{ exists: { field: 'valid_from' } }],
        filter: [{ range: { created_at: { lte: at.toISOString() } } }],
      },
    })
    // status=active 仍在（as_of 不能把状态过滤顶掉）
    assert.ok(filters.some((f) => 'term' in f && (f as { term: Record<string, string> }).term.status === 'active'))
  })

  test('不传 asOf 时不加 created_at 过滤（默认行为不变）', () => {
    const filters = buildFilters({})
    assert.equal(
      filters.some((f) => 'range' in f && 'created_at' in (f as { range: Record<string, unknown> }).range),
      false,
    )
  })

  test('传 asOfField 时用该字段做时间点过滤（团队索引没有 created_at）', () => {
    const at = new Date('2026-10-01T00:00:00.000Z')
    const filters = buildFilters({ asOf: at, asOfField: 'source_created_at' })
    const range = filters.find(
      (f) => 'range' in f && 'source_created_at' in (f as { range: Record<string, unknown> }).range,
    )
    assert.ok(range !== undefined, `没生成 source_created_at 过滤：${JSON.stringify(filters)}`)
    assert.equal(
      filters.some((f) => 'range' in f && 'created_at' in (f as { range: Record<string, unknown> }).range),
      false,
      '指定了 asOfField 就不该再生成 created_at 过滤',
    )
  })
})

describe('阶段 41：查询改写开关（默认全关）', () => {
  test('strip 打开才去疑问词；默认保留原句', () => {
    const off = bm25Body('比赛腰斩怎么结算', {}, 10)
    assert.equal((off.query as { bool: { must: Array<{ multi_match: { query: string } }> } }).bool.must[0].multi_match.query, '比赛腰斩怎么结算')
    const onQuery = bm25Body('比赛腰斩怎么结算', {}, 10, [], { strip: true })
    assert.equal((onQuery.query as { bool: { must: Array<{ multi_match: { query: string } }> } }).bool.must[0].multi_match.query, '比赛腰斩 结算')
  })

  test('whole 打开才加英文整词的 match_phrase（默认不加）', () => {
    const off = bm25Body('pipeline 的配置', {}, 10)
    assert.equal('should' in (off.query as { bool: object }).bool, false)
    const onQuery = bm25Body('pipeline 的配置', {}, 10, [], { whole: true })
    const should = (onQuery.query as { bool: { should: Array<Record<string, unknown>> } }).bool.should
    assert.ok(should.some((item) => JSON.stringify(item).includes('"content_exact"')))
  })
})

describe('阶段 39：valid_until 失效过滤', () => {
  test('默认排除已失效；excludeExpired=false 时不含这条过滤', () => {
    const on = JSON.stringify(buildFilters({ now: NOW }))
    assert.match(on, /valid_until/, '默认必须排除 valid_until 已过的条目')
    const off = JSON.stringify(buildFilters({ now: NOW, excludeExpired: false }))
    assert.doesNotMatch(off, /valid_until/, '关掉开关时回到只看 status 的旧行为')
  })
})
