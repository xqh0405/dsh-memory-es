// 面板状态落点守卫（2026-11-29：从 URL hash 迁到 localStorage）
//
// 背景：原来每次切页签都往地址栏写 `#memory-es?tab=...`。复核发现宿主前端整包不解析
// location.hash（grep 不到 location.hash / pushState / replaceState），其他插件也一律不写
// 地址栏，所以那段成了纯噪声。改成 localStorage 之后，这里钉三件事：
//   1. 老书签的 hash 只被「读一次」并入状态，并从地址栏抹掉；
//   2. 写状态完全走 localStorage，不再碰地址栏；
//   3. hash 里的值优先于已存的旧值（它代表用户最后一次显式点的页签）。
//
// 为什么不渲染组件：真实读取发生在 MemoryPanel 里，而它由 MemoryWorkspace 惰性挂载
// （假 React 不会执行子组件），渲染路径测不到。这里直接抽出 client.js 里那段状态代码
// 原文求值——测的是将要发布的那份代码，不是复制品。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const SRC = readFileSync(new URL('../panel/client.js', import.meta.url), 'utf8')

const START = '    // ── 面板状态 ↔ 本机存储'
const END = '    const ZH = {'

/** 把面板状态那一段原文拿出来单独求值，返回它导出的函数 */
function loadStateModule(env) {
  const from = SRC.indexOf(START)
  const to = SRC.indexOf(END)
  assert.ok(from > -1 && to > from, '找不到面板状态代码块（边界注释被改动？）')
  const block = SRC.slice(from, to)
  const make = new Function(
    'location', 'history', 'localStorage', 'console',
    `${block}\nreturn { readPanelState, writePanelState, readPanelEnum, readPanelList, readPanelNumber }`,
  )
  return make(env.location, env.history, env.localStorage, { warn: () => {} })
}

function makeEnv({ hash = '', stored = null } = {}) {
  const store = new Map()
  if (stored !== null) store.set('dsh-memory-es.panelState', JSON.stringify(stored))
  const replaceCalls = []
  const env = {
    store,
    replaceCalls,
    localStorage: {
      getItem: (key) => (store.has(key) ? store.get(key) : null),
      setItem: (key, value) => void store.set(key, String(value)),
      removeItem: (key) => void store.delete(key),
    },
    location: { hash, pathname: '/', search: '' },
    history: {
      state: null,
      replaceState: (state, _title, url) => void replaceCalls.push(url),
    },
  }
  env.api = loadStateModule(env)
  return env
}

const readStored = (store) => {
  const raw = store.get('dsh-memory-es.panelState')
  return raw ? JSON.parse(raw) : null
}

test('老 hash 只读一次：并入状态、写入 localStorage、并从地址栏抹掉', () => {
  const env = makeEnv({ hash: '#memory-es?tab=graph&browseScope=team', stored: { tab: 'browse' } })
  assert.equal(env.api.readPanelEnum('tab', ['overview', 'browse', 'graph'], 'overview'), 'graph')

  const saved = readStored(env.store)
  assert.ok(saved, '状态没有落到 localStorage')
  assert.equal(saved.tab, 'graph', 'hash 里的页签应优先于已存的旧值')
  assert.equal(saved.browseScope, 'team', '老 hash 里的其它键也要并入')
  assert.deepEqual(env.replaceCalls, ['/'], '应恰好清一次地址栏，且清完不带 hash')
})

test('没有老 hash 时不碰地址栏，只读 localStorage', () => {
  const env = makeEnv({ stored: { tab: 'inject', browseDomains: 'work,life' } })
  assert.equal(env.api.readPanelEnum('tab', ['overview', 'inject'], 'overview'), 'inject')
  assert.deepEqual(env.api.readPanelList('browseDomains'), ['work', 'life'])
  assert.equal(env.replaceCalls.length, 0, '没有历史片段就不该调 replaceState')
})

test('写状态只落 localStorage：不碰地址栏，空值即删键', () => {
  const env = makeEnv()
  env.api.writePanelState({ tab: 'review', graphDim: '1', logDays: 30 })
  assert.equal(env.replaceCalls.length, 0, '写状态不该动地址栏')
  assert.deepEqual(readStored(env.store), { tab: 'review', graphDim: '1', logDays: '30' })

  env.api.writePanelState({ graphDim: '', logDays: null })
  assert.deepEqual(readStored(env.store), { tab: 'review' }, '空值应删键，而不是存成空串')
})

test('白名单外/脏数据一律回退，不把脏值带进 state', () => {
  const env = makeEnv({ hash: '#memory-es?tab=../etc&graphHidden=a,zzz,b' })
  assert.equal(env.api.readPanelEnum('tab', ['overview', 'browse'], 'overview'), 'overview')
  assert.deepEqual(env.api.readPanelList('graphHidden', ['a', 'b']), ['a', 'b'])
  assert.equal(env.api.readPanelNumber('logDays', [7, 30], 7), 7)
})

test('存储里的坏 JSON 不让页面崩，按空状态启动', () => {
  const env = makeEnv()
  env.store.set('dsh-memory-es.panelState', '{不是 JSON')
  assert.equal(env.api.readPanelEnum('tab', ['overview', 'graph'], 'overview'), 'overview')
})

test('源码里不许再出现 location.hash 赋值（旧实现的降级分支要彻底清掉）', () => {
  assert.ok(!/location\.hash\s*=/.test(SRC), '不允许再往地址栏写状态')
  const start = SRC.indexOf('function writePanelState(')
  const end = SRC.indexOf('function readPanelEnum(', start)
  assert.ok(start > -1 && end > start, '找不到 writePanelState')
  const body = SRC.slice(start, end)
  assert.ok(!/history\.|location\./.test(body), 'writePanelState 不应触碰 history / location')
  assert.ok(body.includes('persistPanelState('), 'writePanelState 应通过 persistPanelState 落盘')
})

test('注入主区样式：WORKSPACE_CSS 已是字符串，别再 join 一次', () => {
  // 2026-12-02 踩过：常量定义已是 `].join('\n')` 的字符串，注入处又调 .join()
  // → TypeError，client 激活失败、侧栏入口消失。这里两边一起钉住。
  assert.ok(
    /style\.textContent\s*=\s*WORKSPACE_CSS\b(?!\.join)/.test(SRC),
    '注入处应直接赋字符串',
  )
  assert.ok(!/WORKSPACE_CSS\.join\(/.test(SRC), 'WORKSPACE_CSS 不是数组，不能再 join')
  assert.ok(/\]\.join\('\\n'\)/.test(SRC), '常量定义应以 ].join 收尾')
})

