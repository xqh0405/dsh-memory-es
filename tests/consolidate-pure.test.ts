/**
 * 整理任务的纯函数单测：敏感扫描、规则蒸馏、topic_key、三道去重判定、触发策略、状态游标。
 *
 * 这些是「一旦判错就会把脏东西写进全员可读索引」的地方，所以每条阈值都要被钉住。
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'

import { detectContradiction } from '../consolidate/conflict.ts'
import { decideDedupe } from '../consolidate/dedupe.ts'
import { classifyValue, distillBatch, normalizeHomePath, stripPersonalContext, topicKey } from '../consolidate/distill.ts'
import { buildCandidateQuery, shouldRun } from '../consolidate/scan.ts'
import { PROMOTE_STATE_LABELS, PROMOTE_STATES, RESCANNABLE_PROMOTE_STATES, SETTLED_PROMOTE_STATES } from '../src/memory/promoteState.ts'
import { buildProposals, type StepResult } from '../consolidate/run.ts'
import { scanSensitive, summarizeHits } from '../consolidate/sensitive.ts'
import {
  alreadyProcessed,
  daysSinceLastRun,
  emptyState,
  loadState,
  saveState,
  withPending,
  withProcessed,
} from '../consolidate/state.ts'

describe('scanSensitive', () => {
  test('私钥块命中', () => {
    const hits = scanSensitive('凭证如下\n-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----\n请妥善保管')
    assert.equal(hits.some((hit) => hit.kind === 'private_key'), true)
  })

  test('云厂商 AccessKey / API token / 手机号 / 身份证 / 邮箱 / 密码赋值 都能命中', () => {
    const cases: Array<[string, string]> = [
      ['key: LTAI5tAbCdEfGhIjKlMn', 'cloud_ak'],
      ['token: sk-abcdefghijklmnopqrst', 'api_token'],
      ['token: ghp_abcdefghijklmnopqrstuvwx', 'api_token'],
      ['联系 13800138000 处理', 'phone'],
      ['身份证 110101199003078515', 'id_card'],
      ['mysql password=S3cretPass', 'password_assignment'],
      ['邮箱：xqh@gmail.com', 'email'],
    ]
    for (const [text, kind] of cases) {
      const hits = scanSensitive(text)
      assert.equal(hits.some((hit) => hit.kind === kind), true, `应当命中 ${kind}：${text}`)
    }
  })

  test('裸 PASS= 是测试通过计数，不判密码赋值（2026-10-29 回归）', () => {
    // 实测把 3 条 demo-project 复盘误判成敏感命中，正文里只有「PASS=8/14 项」这种测试计数
    for (const text of ['验证 PASS=17 项', 'Mockito PASS=8/14', '全部 PASS=8；1748 条待兑奖']) {
      assert.equal(
        scanSensitive(text).some((hit) => hit.kind === 'password_assignment'),
        false,
        `不该命中：${text}`,
      )
    }
    // 真正的 password/passwd/pwd 赋值仍然要命中
    for (const text of ['passwd=RealPw123', 'pwd: abcdefgh']) {
      assert.equal(
        scanSensitive(text).some((hit) => hit.kind === 'password_assignment'),
        true,
        `应当命中：${text}`,
      )
    }
  })

  test('占位符不误报（change-me / xxx / ${VAR} / 全星号）', () => {
    for (const text of ['password=change-me', 'password=xxxxx', 'password=${DB_PASS}', 'password=******']) {
      assert.deepEqual(scanSensitive(text), [], `不该命中：${text}`)
    }
  })

  test('干净文本不命中；摘要函数只给类型不给原文', () => {
    assert.deepEqual(scanSensitive('订单中断结算要同时写两个字段'), [])
    const hits = scanSensitive('LTAI5tAbCdEfGhIjKlMn 与 13800138000')
    const summary = summarizeHits(hits)
    assert.equal(summary.includes('LTAI'), false)
    assert.equal(summary.includes('13800138000'), false)
    assert.match(summary, /cloud_ak/)
    assert.match(summary, /phone/)
  })

  test('hit 只记录位置，不携带原文', () => {
    const text = 'prefix LTAI5tAbCdEfGhIjKlMn suffix'
    const [hit] = scanSensitive(text)
    assert.deepEqual(Object.keys(hit).sort(), ['end', 'kind', 'note', 'start'])
    assert.equal(text.slice(hit.start, hit.end).startsWith('LTAI'), true)
  })

  test('SSH remote 的 user@host 不判邮箱（2026-12-07 误杀回归）', () => {
    // 实测两条项目克隆记录因 origin 是 ssh://git@ssh.example.com:2233 被判 email 而 blocked
    const sshCases = [
      'origin=ssh://git@git.example.com/team/demo-project.git',
      '子模块已从 ssh://git@git.example.com/team/demo-dependencies.git 拉取',
      'remote 用 git@github.com:qxh/dsh-memory-es.git 即可',
    ]
    for (const text of sshCases) {
      assert.equal(
        scanSensitive(text).some((hit) => hit.kind === 'email'),
        false,
        `SSH remote 不该判邮箱：${text}`,
      )
    }
    // 真邮箱仍然要拦：不能被这条排除顺手放行
    const emailCases = [
      '联系 xqh@gmail.com 处理',
      '提交身份 xqh@qq.com',
      // 非 ssh:// 前缀、且不是 git 系账号 → 仍按邮箱拦
      'root@ssh.example.com:2233 是面板入口',
      // git 账号但后面不是冒号（不是 scp 语法）→ 仍按邮箱拦，宁可多报
      'git@ssh.example.com 这个账号要禁用',
    ]
    for (const text of emailCases) {
      assert.equal(
        scanSensitive(text).some((hit) => hit.kind === 'email'),
        true,
        `真邮箱应当命中：${text}`,
      )
    }
  })
})

describe('stripPersonalContext', () => {
  test('去掉第一/第二人称，保留事实与可复现信息', () => {
    const out = stripPersonalContext('我的环境里，上次你说要把 v1.2.3 的 bin/dsh 加到 PATH')
    assert.equal(out.includes('我的'), false)
    assert.equal(out.includes('上次你说'), false)
    assert.equal(out.includes('v1.2.3'), true, '版本号必须保留')
    assert.equal(out.includes('bin/dsh'), true, '路径必须保留')
  })

  test('幂等：归一化后再跑一遍不变', () => {
    const once = stripPersonalContext('我们踩过这个坑：ERROR 3105')
    assert.equal(stripPersonalContext(once), once)
  })
})

describe('topicKey', () => {
  test('同 domain 且前 60 字相同 → 同 key；不同 domain → 不同 key', () => {
    const head = '订单中断结算要同时写 sample_amount 与 sample_amount_practical，否则按 practical 统计的结果会是 0，'
    const a = topicKey('demo-project', `${head}这条在 2026 年踩过`)
    assert.equal(a, topicKey('demo-project', `${head}这条在 2027 年也会踩`), '前 60 字相同 → 同 key')
    assert.notEqual(a, topicKey('example-service', `${head}这条在 2026 年踩过`), 'domain 不同 → key 不同')
  })

  test('短文本（≤60 字）逐字敏感：差一个字就不同 key——规则版的取舍，别当 bug', () => {
    assert.notEqual(
      topicKey('d', '订单中断结算要同时写两个字段'),
      topicKey('d', '订单中断结算要同时写两个字段。'),
    )
  })

  test('开头不同即不同 key —— 规则版的已知局限，写在这里免得被当成 bug', () => {
    assert.notEqual(
      topicKey('d', '订单中断结算同时写两个字段'),
      topicKey('d', '服务中断时金额字段要一起写'),
    )
  })
})

describe('distillBatch', () => {
  test('不替人判价值：verdict 恒为 team_worthy、confidence 固定 0.5、distilled_by=rule', () => {
    const [item] = distillBatch([
      { memory_id: 'm1', content: '我的环境里 xxx', memory_type: 'fact', domain: 'd', created_at: '2026-10-01T00:00:00Z' },
    ])
    assert.equal(item.verdict, 'team_worthy')
    assert.equal(item.confidence, 0.5)
    assert.equal(item.distilled_by, 'rule')
    assert.deepEqual(item.source_memory_ids, ['m1'])
    assert.equal(item.rewritten_content.includes('我的'), false)
  })

  test('domain 为空时回落 general', () => {
    const [item] = distillBatch([
      { memory_id: 'm1', content: 'x', memory_type: 'fact', domain: '  ', created_at: '2026-10-01T00:00:00Z' },
    ])
    assert.equal(item.domain, 'general')
  })
})

describe('decideDedupe（§9.4 三道闸）', () => {
  const neighbor = (score: number, topicKey = 'd:t1') => ({ id: 'team-1', score, topicKey })

  test('精确 sha 命中 → duplicate（最优先，不看相似度）', () => {
    const decision = decideDedupe({ shaHit: 'team-0', neighbors: [], topicKey: 'd:t1' })
    assert.equal(decision.verdict, 'duplicate')
    assert.equal(decision.neighborId, 'team-0')
  })

  test('没有邻居 → new', () => {
    assert.equal(decideDedupe({ shaHit: null, neighbors: [], topicKey: 'd:t1' }).verdict, 'new')
  })

  test('相似度 ≥0.90 → merge_candidate（判重复但要走合并）', () => {
    const decision = decideDedupe({ shaHit: null, neighbors: [neighbor(0.93)], topicKey: 'd:t1' })
    assert.equal(decision.verdict, 'merge_candidate')
    assert.equal(decision.topScore, 0.93)
  })

  test('0.88~0.9 且同 topic_key → pending（人工队列，不落库）', () => {
    const decision = decideDedupe({ shaHit: null, neighbors: [neighbor(0.89)], topicKey: 'd:t1' })
    assert.equal(decision.verdict, 'pending')
    assert.match(decision.reason, /同 topic_key/)
  })

  test('0.88~0.9 但 topic_key 不同 → 仍然 pending（2026-10-27 修正）', () => {
    // 旧逻辑要求 topic_key 相同才 pending，而 topic_key 只认「正文前 60 字相同」，
    // 换个说法就失效 → 这道闸实际永不触发。现在按纯相似度判，topic_key 只做文案补充。
    const decision = decideDedupe({ shaHit: null, neighbors: [neighbor(0.89, 'd:other')], topicKey: 'd:t1' })
    assert.equal(decision.verdict, 'pending')
    assert.equal(decision.reason.includes('低于'), false)
    assert.match(decision.reason, /topic_key 不同/)
  })

  test('低于 0.88 才是 new，且文案说「低于」', () => {
    const decision = decideDedupe({ shaHit: null, neighbors: [neighbor(0.3)], topicKey: 'd:t1' })
    assert.equal(decision.verdict, 'new')
    assert.match(decision.reason, /低于 0\.88/)
  })

  test('阈值可覆盖（便于以后调参而不改逻辑）', () => {
    const decision = decideDedupe({
      shaHit: null,
      neighbors: [neighbor(0.85)],
      topicKey: 'd:t1',
      duplicateThreshold: 0.8,
    })
    assert.equal(decision.verdict, 'merge_candidate')
  })
})

describe('detectContradiction（§9.4 冲突判定）', () => {
  test('反义极性词对 → 判冲突', () => {
    const result = detectContradiction('必须同时写 sample_amount 与 sample_amount_practical', '禁止同时写 sample_amount 与 sample_amount_practical')
    assert.equal(result.contradiction, true)
    assert.deepEqual(result.pair, ['必须', '禁止'])
  })

  test('同极性（都要求 / 都禁止）→ 不判冲突', () => {
    assert.equal(detectContradiction('必须写 A', '必须写 A 并且写 B').contradiction, false)
    assert.equal(detectContradiction('禁止写 A', '不能写 A').contradiction, false)
    // 2026-11-02 审计：中文最常见的否定「不可以」不含「不能」，以前判不出来
    assert.equal(detectContradiction('可以删除旧索引', '不可以删除旧索引').contradiction, true)
    // 2026-11-02 验收回归：单字 pos「要」会命中「要素」的组成部分，
    // 再叠加否定前缀后把无关两条误判成冲突（宁可漏判「要X vs 不要X」，也不误报）
    assert.equal(detectContradiction('要素：先备份再操作', '不要直接删除旧索引').contradiction, false)
    assert.equal(detectContradiction('需要先开启鉴权', '不要开启鉴权').contradiction, true)
  })

  test('一边没表态 → 不判冲突（不能凭空造冲突）', () => {
    assert.equal(detectContradiction('必须写 A', 'A 字段是 LONGTEXT').contradiction, false)
  })

  test('否定词优先匹配：「不支持」不会被「支持」吃掉', () => {
    // 若实现先匹配「支持」，这条会变成 pos vs pos 而漏判（极性判定必须否定词优先）
    assert.equal(detectContradiction('支持这个方案', '不支持这个方案').contradiction, true)
  })

  test('中英混写也能命中（enable/disable）', () => {
    assert.equal(detectContradiction('enable xpack security', 'disable xpack security').contradiction, true)
  })
})

describe('shouldRun（§9.1 三种触发）', () => {
  test('手动总是跑', () => {
    assert.equal(shouldRun({ pendingCount: 0, daysSinceLastRun: 0, manual: true }).by, 'manual')
  })

  test('待整理数达阈值就跑', () => {
    assert.equal(shouldRun({ pendingCount: 20, daysSinceLastRun: 0 }).by, 'count')
    assert.equal(shouldRun({ pendingCount: 19, daysSinceLastRun: 1 }).run, false)
  })

  test('从未整理过就跑', () => {
    assert.equal(shouldRun({ pendingCount: 0, daysSinceLastRun: null }).by, 'days')
  })

  test('距上次 ≥7 天且有新增才跑', () => {
    assert.equal(shouldRun({ pendingCount: 1, daysSinceLastRun: 7.2, hasNewSinceLast: true }).by, 'days')
    assert.equal(shouldRun({ pendingCount: 1, daysSinceLastRun: 7.2, hasNewSinceLast: false }).run, false)
  })
})

describe('buildCandidateQuery', () => {
  test('只扫 active、非 private、promote_state∈{none,candidate}，按 created_at 升序', () => {
    const body = buildCandidateQuery({ batchSize: 5, createdAfter: new Date('2026-10-01T00:00:00Z') })
    assert.equal(body.size, 5)
    assert.deepEqual(body._source, { excludes: ['embedding'] })
    const query = body.query as { bool: { filter: unknown[]; must_not: unknown[] } }
    assert.deepEqual(query.bool.filter, [
      { term: { status: 'active' } },
      { terms: { promote_state: ['none', 'candidate'] } },
      { range: { created_at: { gte: '2026-10-01T00:00:00.000Z' } } },
    ])
    assert.deepEqual(query.bool.must_not, [{ term: { privacy: 'private' } }])
    assert.deepEqual(body.sort, [{ created_at: 'asc' }])
  })
})

describe('state（游标与幂等）', () => {
  test('读写往返，且坏文件退化成空状态', () => {
    const dir = mkdtempSync(join(tmpdir(), 'consolidate-state-'))
    try {
      const path = join(dir, 'state.json')
      assert.deepEqual(loadState(path), emptyState(), '文件不存在 → 空状态')
      const next = withProcessed(emptyState(), 'm1', { at: '2026-10-25T00:00:00Z', verdict: 'promoted', reason: 'x' })
      saveState(path, next)
      const loaded = loadState(path)
      assert.equal(alreadyProcessed(loaded, 'm1'), true)
      assert.equal(loaded.lastRunAt, null)

      writeFileSync(path, '{ 这不是 JSON')
      assert.deepEqual(loadState(path), emptyState(), '坏文件不能让整理任务崩掉')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('pending 去重（同 memory_id 只留最新）；daysSinceLastRun 计算', () => {
    let state = withPending(emptyState(), { memory_id: 'm1', at: 't1', reason: 'old' })
    state = withPending(state, { memory_id: 'm1', at: 't2', reason: 'new' })
    assert.equal(state.pending.length, 1)
    assert.equal(state.pending[0].reason, 'new')

    assert.equal(daysSinceLastRun(emptyState()), null)
    const twoDaysAgo = new Date(Date.now() - 2 * 86_400_000).toISOString()
    const value = daysSinceLastRun({ ...emptyState(), lastRunAt: twoDaysAgo })
    assert.ok(value !== null && Math.abs(value - 2) < 0.01)
  })
})

describe('classifyValue（环境配置不进团队库，2026-10-29）', () => {
  test('克隆路径 + 无技术结论 → personal_only', () => {
    const r = classifyValue('项目 py_crawler(Flask + gunicorn 8561)已克隆在 /home/user/code/py_crawler,origin=ssh://git@x/python/py_crawler.git')
    assert.equal(r.verdict, 'personal_only')
    assert.match(r.reason, /环境配置/)
  })

  test('已装软件 → personal_only', () => {
    const r = classifyValue('Maven 已装好:Maven 3.9.16 于 /home/user/opt/apache-maven-3.9.16(软链 /home/user/opt/maven)')
    assert.equal(r.verdict, 'personal_only')
  })

  test('提到本机路径但有踩坑结论 → 仍是 team_worthy（宁可多留）', () => {
    const r = classifyValue('demo-project 写操作在 workspace-write 沙箱下会被拒，根因是 git 需要写 .git/index，必须显式放开')
    assert.equal(r.verdict, 'team_worthy')
  })

  test('正常的工程结论不受影响', () => {
    const r = classifyValue('mysqldump 必须用 Oracle 客户端，否则生成列还原报 ERROR 3105')
    assert.equal(r.verdict, 'team_worthy')
  })

  test('进度快照也拦（价值随时间衰减，易被误当现状）', () => {
    const r = classifyValue('member 已扩到 3 实例:jbp-04、jbp-08、jbp-09，每实例 Xmx=10g')
    assert.equal(r.verdict, 'personal_only')
    assert.match(r.reason, /进度快照/)
  })

  test('带技术结论的进度复盘要留（有根因/机制就不拦）', () => {
    const r = classifyValue('已完成 member 扩到 3 实例，根因是单实例 Xmx=10g 时 GC 风暴拖垮 MyBatis 解析器')
    assert.equal(r.verdict, 'team_worthy')
  })

  test('个人身份/邮箱即使带知识词也判 personal_only（隐私优先，2026-11-16）', () => {
    const r = classifyValue('用户身份:xqh(邮箱 xqh@gmail.com),已设为其全局 git 提交身份;推送必须先用该身份')
    assert.equal(r.verdict, 'personal_only')
    assert.match(r.reason, /个人身份/)
  })

  test('本机出口 IP/白名单类事实判 personal_only（只对这台机器成立，2026-11-16）', () => {
    const r = classifyValue('[跨项目·运维] 端口探测判读铁律:本机出口 IP 已进各宝塔管理端口的白名单，所以本机探测可达只证明规则允许了我')
    assert.equal(r.verdict, 'personal_only')
    assert.match(r.reason, /本机环境/)
  })

  test('git 工作流规则不因提到私钥路径被误杀（2026-10-29 回归）', () => {
    const r = classifyValue('模型不自动 push 指未经要求的推送；push/pull 用 ~/.ssh/config 的 ssh.example.com:2222 + 私钥 /home/user/git')
    assert.equal(r.verdict, 'team_worthy')
  })
})

describe('normalizeHomePath（团队库里不放别人的家目录）', () => {
  test('当前用户的家目录相对化成 ~', () => {
    assert.equal(normalizeHomePath('/home/user/code/foo 是仓库', 'user'), '~/code/foo 是仓库')
    assert.equal(normalizeHomePath('Maven 在 /home/user/opt/maven', 'user'), 'Maven 在 ~/opt/maven')
    assert.equal(normalizeHomePath('/home/user', 'user'), '~')
  })

  test('其他机器的真实路径不动（抹成 ~ 反而丢信息）', () => {
    assert.equal(normalizeHomePath('/home/docker-data/other-project', 'xqh'), '/home/docker-data/other-project')
  })

  test('只换整段匹配：/home/user2 不能被误换', () => {
    assert.equal(normalizeHomePath('/home/user2/code', 'user'), '/home/user2/code')
  })

  test('不给 homeUser 就原样返回（纯函数不猜环境）', () => {
    assert.equal(normalizeHomePath('/home/user/code', undefined), '/home/user/code')
  })

  test('stripPersonalContext 透传 homeUser', () => {
    const out = stripPersonalContext('/home/user/code/foo 的构建脚本', { homeUser: 'user' })
    assert.match(out, /^~\/code\/foo/)
    assert.equal(out.includes('/home/user'), false)
  })
})

describe('normalizeHomePath · macOS 家目录', () => {
  test('/Users/<name> 一律相对化（Linux 团队看 mac 绝对路径只会误判）', () => {
    assert.equal(normalizeHomePath('/Users/xindan/Desktop/code', 'someuser'), '~/Desktop/code')
    // 即使 homeUser 不匹配（mac 用户是另一个人）也要换
    assert.equal(normalizeHomePath('/Users/xindan/code', undefined), '~/code')
  })

  test('共享目录形态的 /home/<name> 仍保留', () => {
    assert.equal(normalizeHomePath('/home/docker-data/other-project', 'someuser'), '/home/docker-data/other-project')
  })
})

describe('阶段 13：提案清单（buildProposals）', () => {
  const step = (over: Partial<StepResult>): StepResult => ({
    memory_id: 'm1',
    verdict: 'new',
    reason: 'r',
    distilledBy: 'rule',
    confidence: 0.9,
    ...over,
  })

  test('只收 duplicate / merge_candidate / pending', () => {
    const out = buildProposals([
      step({ memory_id: 'a', verdict: 'duplicate' }),
      step({ memory_id: 'b', verdict: 'merge_candidate', neighborId: 'x', topScore: 0.93 }),
      step({ memory_id: 'c', verdict: 'pending', neighborId: 'y' }),
      // 下面三种都不该进提案
      step({ memory_id: 'd', verdict: 'new' }),
      step({ memory_id: 'e', verdict: 'blocked' }),
      step({ memory_id: 'f', verdict: 'personal_only' }),
    ])
    assert.deepEqual(out.map((item) => item.memory_id), ['a', 'b', 'c'])
    assert.deepEqual(out.map((item) => item.action), ['duplicate', 'merge_candidate', 'pending'])
  })

  test('带上相邻条目与分数（人要看得出「和谁重复了」）', () => {
    const [item] = buildProposals([step({ verdict: 'merge_candidate', neighborId: 'x', topScore: 0.93, confidence: 0.8 })])
    assert.equal(item?.neighborId, 'x')
    assert.equal(item?.topScore, 0.93)
    assert.equal(item?.confidence, 0.8)
  })

  test('没有相邻条目时不留空字段（避免下游把 undefined 当值用）', () => {
    const [item] = buildProposals([step({ verdict: 'duplicate' })])
    assert.equal('neighborId' in (item ?? {}), false)
    assert.equal('topScore' in (item ?? {}), false)
  })

  test('空输入 → 空清单', () => {
    assert.deepEqual(buildProposals([]), [])
  })
})

describe('阶段 13：promote_state 词典', () => {
  test('两个集合不重叠、并集覆盖全部取值（漏一个就会有人被反复处理）', () => {
    const rescan = new Set<string>(RESCANNABLE_PROMOTE_STATES)
    const settled = new Set<string>(SETTLED_PROMOTE_STATES)
    for (const state of rescan) assert.equal(settled.has(state), false, `${state} 同时出现在两组`)
    assert.deepEqual([...rescan, ...settled].sort(), [...PROMOTE_STATES].sort())
  })

  test('dismissed 是终态，不会被再扫', () => {
    assert.equal((RESCANNABLE_PROMOTE_STATES as readonly string[]).includes('dismissed'), false)
    assert.equal((SETTLED_PROMOTE_STATES as readonly string[]).includes('dismissed'), true)
    assert.match(PROMOTE_STATE_LABELS.dismissed, /不合并/)
  })

  test('候选查询默认只扫 none + candidate（dismissed 天然排除）', () => {
    const body = buildCandidateQuery()
    const json = JSON.stringify(body)
    assert.match(json, /none/)
    assert.match(json, /candidate/)
    assert.equal(json.includes('dismissed'), false)
  })
})
