/**
 * 「记忆库」设置页（P1：概览 + 记忆浏览，只读）。
 *
 * 数据来自宿主半边注册的只读接口 `/memory-es/api/{overview,memories}`（见同目录 index.js）：
 * 同源 fetch、自动带登录 cookie，凭证留在宿主进程里，浏览器只拿到投影后的字段。
 *
 * 约定（Slots.listSubTree 的 settings.section 契约）：注册项 `{id, order, label}`，
 * 组件拿到 owner props `{close}`；文案走客户端 locale 服务。
 */
window.__ModuleLoader__.load({
  id: 'dsh-memory-es',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const NS = 'dsh-memory-es'
    const API = '/memory-es/api'

    // ── 面板状态 ↔ 本机存储（阶段 16 收尾；2026-11-29 从 URL hash 迁到 localStorage）──
    //
    // 需求没变：刷新页面、从别的会话切回来，都该记住「我在看哪一页」。
    // 变的只是落点。原来写进 `#memory-es?tab=...`，2026-11-29 复核后换掉的三个理由：
    //   1. 宿主前端整包 grep 不到 location.hash / pushState / replaceState —— 它不解析这段
    //      片段，所以「把链接发给别人也能回到那一页」这条收益不成立；
    //   2. 实测直接打开带片段的 URL，宿主照样落在默认页；
    //   3. 其他插件（better-sidebar / dsh-context / dsh-cost-meter）一律用 localStorage，
    //      没有一个往地址栏写东西。
    // 兼容：老书签里的 `#memory-es?...` 只在启动时读一次并入状态，随后把这段 hash 从地址栏
    // 抹掉；之后地址栏不再变化。
    const STORAGE_KEY = 'dsh-memory-es.panelState'
    const LEGACY_HASH_KEY = 'memory-es'

    /** 老版本写进地址栏的那段；没有就返回 null */
    function readLegacyHash() {
      if (typeof location === 'undefined') return null
      if (!location.hash.startsWith(`#${LEGACY_HASH_KEY}`)) return null
      const index = location.hash.indexOf('?')
      return new URLSearchParams(index < 0 ? '' : location.hash.slice(index + 1))
    }

    /** 把历史片段从地址栏抹掉（pathname / search 原样保留）。抹不掉不影响功能 */
    function dropLegacyHash() {
      if (typeof history === 'undefined' || typeof location === 'undefined') return
      if (!location.hash.startsWith(`#${LEGACY_HASH_KEY}`)) return
      try {
        history.replaceState(history.state ?? null, '', `${location.pathname}${location.search}`)
      } catch (error) {
        // 沙箱 / 权限受限时会抛：留在地址栏只是难看，不影响读写
        console.warn('[记忆库] 清理历史 hash 失败:', String(error))
      }
    }

    /** 把状态落盘；空表时删键，而不是留一个 `{}` */
    function persistPanelState(params) {
      if (typeof localStorage === 'undefined') return
      try {
        const plain = {}
        for (const [key, value] of params.entries()) plain[key] = value
        if (Object.keys(plain).length === 0) localStorage.removeItem(STORAGE_KEY)
        else localStorage.setItem(STORAGE_KEY, JSON.stringify(plain))
      } catch (error) {
        // 隐私模式 / 配额满：状态不持久，页面本身照常可用
        console.warn('[记忆库] 面板状态写入 localStorage 失败:', String(error))
      }
    }

    /**
     * 读面板状态（进程内只解析一次）。
     *
     * 容器仍是 URLSearchParams：调用侧一直按 `.get(key)`、缺失返回 null 写，
     * 换普通对象会让 `raw === null` 那批判空全部失效。
     * 合并顺序：localStorage 打底 → 老 hash 覆盖（它代表用户上一次显式点的页签）。
     */
    let panelState = null
    function readPanelState() {
      if (panelState) return panelState
      const params = new URLSearchParams()
      if (typeof localStorage !== 'undefined') {
        try {
          const raw = localStorage.getItem(STORAGE_KEY)
          const stored = raw ? JSON.parse(raw) : null
          if (stored && typeof stored === 'object') {
            for (const [key, value] of Object.entries(stored)) {
              if (typeof value === 'string') params.set(key, value)
            }
          }
        } catch (error) {
          // 脏数据不该让面板打不开：按空状态启动
          console.warn('[记忆库] 面板状态解析失败，按空状态启动:', String(error))
        }
      }
      const legacy = readLegacyHash()
      if (legacy) {
        for (const [key, value] of legacy.entries()) params.set(key, value)
        dropLegacyHash()
        persistPanelState(params)
      }
      panelState = params
      return panelState
    }

    /**
     * 合并写回（只改自己那几个键）。
     *
     * 合并而不是覆盖：星图的 scope 和浏览页的 status 由不同组件各自维护，
     * 谁先挂载都不该把对方的键清掉。
     */
    function writePanelState(patch) {
      const params = readPanelState()
      for (const [key, value] of Object.entries(patch)) {
        const empty = value === null || value === undefined || value === ''
          || (Array.isArray(value) && value.length === 0)
        if (empty) params.delete(key)
        else params.set(key, Array.isArray(value) ? value.join(',') : String(value))
      }
      persistPanelState(params)
    }

    /** 从本机存储读一个白名单内的枚举值；不在白名单就返回兜底值 */
    function readPanelEnum(key, allowed, fallback) {
      const raw = readPanelState().get(key)
      return raw !== null && allowed.includes(raw) ? raw : fallback
    }

    /** 读一个逗号分隔的多选值（交集白名单，避免脏数据进 state） */
    function readPanelList(key, allowed) {
      const raw = readPanelState().get(key)
      if (raw === null || raw === '') return []
      const seen = new Set()
      for (const item of raw.split(',')) {
        const value = item.trim()
        if (value !== '' && (allowed === undefined || allowed.includes(value))) seen.add(value)
      }
      return [...seen]
    }

    /** 读一个数字（不在白名单就兜底） */
    function readPanelNumber(key, allowed, fallback) {
      const raw = readPanelState().get(key)
      const value = raw === null ? Number.NaN : Number(raw)
      return allowed.includes(value) ? value : fallback
    }

    const ZH = {
      sectionLabel: '记忆库',
      title: '记忆库',
      subtitle: 'Elasticsearch 后端记忆（dsh-memory-es）：概览与浏览。',
      backToConversation: '返回会话',
      versionLabel: '版本',
      tabOverview: '概览',
      tabBrowse: '记忆浏览',
      tabGraph: '星图',
      graphNodes: '节点',
      graphBright: '可交互',
      graphBrightHint: '只有亮星可点开两跳；其余是星点，只用来看分布',
      graphEdges: '边',
      graphClusters: '簇',
      graphOrphans: '孤点',
      graphUnresolved: '端点缺失',
      graphZoomHint: '滚轮缩放 · 拖动平移',
      graphReset: '复位',
      graphSkin: '风格',
      graphTools: '显示 / 隐藏工具条',
      graphSkinGalaxy: '银河',
      graphSkinInfinity: '浮黎涟',
      graphSkinNeural: '大肥鱼',
      graphSkinDove: '小鸽子',
      graphSkinDefault: '设为默认',
      graphSkinDefaultHint: '下次打开星图默认用这一版（只记在这台浏览器里）',
      graphSkinIsDefault: '已设为默认',
      updateDot: '有新版本',
      updateStarted: '已开始更新，约一分钟重启',
      updateRunning: '更新进行中…',
      updateError: '更新启动失败',
      graphOrbit: '自转',
      graphOrbitHint: '开/关镜头自转；只在页签可见时转，切走就停',
      graphFocus: '聚焦',
      graphBack: '返回全图',
      graphGlobalHint: '点击节点看两跳',
      graphFocusHint: '点击空白返回全图',
      graphDegree: '度数',
      graphExport: '导出 .canvas',
      graphExportHint: '导出当前视图为 JSON Canvas，可在 Obsidian 等 canvas 工具里打开',
      hitIn: '命中',
      fieldContent: '正文',
      fieldTopic: '主题',
      tabReview: '审核台',
      tabIdentity: '自述',
      idTitle: '待采纳的候选（自述 / 人格）',
      idEmpty: '还没有候选。自述用 memory_traits 提炼，人格用 memory_persona 归纳（两者都先 dry_run 看看）。',
      idEvidence: '依据',
      idApprove: '采纳',
      idReject: '拒绝',
      idNote: '备注（可选）',
      idApproved: '已采纳，这条自述现在会参与检索。',
      idRejected: '已拒绝，条目置 archived（内容保留）。',
      idAudit: '我的审核记录',
      idAuditEmpty: '还没有审核记录。',
      idBusy: '处理中…',
      idHint: '采纳是唯一让候选生效的动作：pending 不进检索，active 才会。',
      idActiveTitle: '生效中的自述',
      idActiveEmpty: '还没有生效的自述。',
      idAnchorOn: '锚点：开',
      idAnchorOff: '设为锚点',
      idAnchorHint: '锚点 = 提炼任务不再把它当素材，避免又归纳出一条差不多的。',
      idHistory: '历史',
      idHistoryTitle: '版本历史',
      idHistoryEmpty: '没有更早的版本。',
      idClose: '收起',
      tabPersona: '人格',
      personaKernel: '人格内核（你定的）',
      personaKernelHint: '来自配置 persona.seed；模型不会改它，改它要动配置文件',
      personaKernelEmpty: '配置里的 persona.seed 为空，现在只有学到的倾向在生效。',
      personaLearned: '我学到的倾向',
      personaLearnedHint: '从会话里归纳、经你采纳后才生效；pending 不进提示词',
      personaLearnedEmpty: '还没有学到的倾向。用 memory_persona 归纳一次，再回来采纳。',
      personaPending: '待采纳',
      personaEdit: '编辑',
      personaSave: '保存',
      personaCancel: '取消',
      personaSaved: '已保存。配置热重载后下一轮提示词生效；若下一轮没变，重启 dsh-web。',
      personaStickers: '表情包',
      personaStickerDir: '目录',
      personaStickerLimit: '单次最多',
      personaStickerMissing: '文件缺失',
      personaStickerNone: '这个目录里没有 stickers.json（图片不进仓库，要自己放）',
      // 阶段 34：人格预设切换
      personaPreset: '预设',
      personaPresetActive: '当前',
      personaPresetSwitch: '切换',
      personaPresetConfirm: '把人格内核换成',
      personaPresetConfirmStickers: '贴图会一起换。',
      personaPresetStickers: '贴图一起换',
      personaPresetStickersHint: '勾选后同时把 stickers.dir 指向同名贴图包（已有的图不覆盖）',
      personaPresetDone: '已切换，下一轮对话生效',
      personaPresetNow: '当前生效：',
      personaPresetCustom: '当前内核是手改的（不属于任何预设），切走后可用「恢复上一份」找回',
      // 阶段 14：人设档位（两档都是**上限**不是指标）
      personaTier: '档位',
      personaTierLite: '纯享版（≤500 字）',
      personaTierFull: '细腻版（≤2500 字）',
      personaTierHint: '两档都是上限、不是要写满：纯享版省 token，细腻版味道更足。改完下一轮生效。',
      personaTierCharsHint: '当前档位真正注入提示词的字数（不含 frontmatter 与标记）',
      personaTierLiteShort: '纯享版',
      personaTierFullShort: '细腻版',
      personaKernelEditHint: '这里编辑的是源文件：<!-- lite:skip --> 包住的段只进细腻版；保存后上面按当前档位重新渲染',
      personaDiscipline: '工程纪律',
      personaDisciplineHint: '独立于人格，任何档位都注入；换角色不会丢',
      personaDisciplineOffHint: '已关闭——不编造 / 报错原样贴 这些约束将只依赖人设自述（不建议）',
      personaDisciplineEnabled: '启用工程纪律段',
      personaDisciplineBuiltin: '内置 6 条（不可删）：工程严谨性不打折 · 技术内容原样呈现 · 不确定就说不确定 · 工具规则照常遵守 · 改完必先审计再提交 · 一句话切普通语气',
      personaDisciplineBuiltinToggle: '（点开看原文）',
      personaDisciplinePlaceholder: '在这里补充团队自己的约束（只能追加，不能删内置条目）',
      personaDisciplineSave: '保存补充',
      personaDisciplineDone: '已保存，下一轮生效',
      personaTierDone: '档位已切换，下一轮对话生效',
      // 阶段 14：自建人设
      personaCreate: '新建',
      personaCreateHint: '自己写一份人设：填字段即可，服务端按统一格式拼装。纪律不在这里——它单独注入，任何档位都生效。',
      personaUnlock: '解锁细腻版',
      personaUnlockHint: '自建人设默认锁在纯享版；细腻版文本长、不容易一眼看完，解锁前请确认已通读。',
      personaUnlockConfirm: '确认已通读全文，允许这份自建人设使用细腻版？',
      personaUnlockDone: '已解锁细腻版；改动会记一条审计',
      personaCreateSave: '创建',
      personaCreateDone: '已创建',
      personaFieldId: 'id（小写字母数字）',
      personaFieldName: '显示名',
      personaFieldSelfRef: '自称',
      personaFieldAddress: '对用户的称呼',
      personaField_intro: '一句话自我介绍（身份）',
      personaField_core: '性格底色（一两句，两档共享）',
      personaField_coreDetail: '性格扩展（可选，只进细腻版）',
      personaField_voice: '说话规则：每行一条，至少 3 条（前 3 条两档共享，之后只进细腻版）',
      personaField_toneLight: '轻快档：什么场合、什么句式',
      personaField_toneSerious: '认真档：讲方案/报结论时怎么变',
      personaField_toneSolemn: '郑重档：安慰时怎么托底',
      personaField_assistant: '作为助手的态度：每行一条（第 1 条两档共享）',
      personaField_scenes: '场景脚本：每行一条（只进细腻版，可空）',
      personaField_anti: '反向清单：做了就崩人设的事，每行一条（只进细腻版，可空）',
      personaStickersNow: '贴图目录：',
      personaRestore: '恢复上一份',
      personaRestoreHint: '把内核与贴图恢复成最近一次切换前的那一份',
      personaRestoreConfirm: '把人格内核恢复成最近一次切换前的那一份？',
      personaRestoreDone: '已恢复，下一轮对话生效',
      stickerAdd: '添加',
      stickerAddFile: '图片',
      stickerAddFileHint: 'PNG / JPEG / WebP / GIF，单张不超过 5 MiB',
      stickerAddPick: '选择文件',
      stickerAddNoFile: '还没选图片',
      stickerAddLabel: '名称',
      stickerAddLabelPlaceholder: '例：委屈巴巴',
      stickerAddWhen: '什么时候用',
      stickerAddWhenPlaceholder: '例：被否了方案、想撒娇但又不太服气',
      stickerAddWhenHint: '必填。模型就是靠这一句决定贴不贴这张，写清楚使用场景',
      stickerAddNote: '外观描述',
      stickerAddNotePlaceholder: '可选。画面长什么样，帮模型认图',
      stickerAddSave: '保存',
      stickerAddCancel: '取消',
      stickerAddErrFile: '先选一张图片',
      stickerAddErrLabel: '名称不能为空',
      stickerAddErrWhen: '「什么时候用」不能为空',
      stickerAddDone: '已添加，下一轮就能用',
      stickerAddHint: '加进来的图立刻生效，不用重启 dsh',
      personaDiary: '日记',
      diaryTabJournal: '每日回顾',
      diaryTabEvents: '变迁',
      diaryJournalEmpty: '还没有回顾。默认每天 23:30 之后把当天对话压成一段；也可以在对话里让助手跑 memory_journal 补某一天。',
      diaryJournalHint: '按天一段，直接生效、不进审核',
      personaDiaryHint: '这里只记「我怎么变成现在这样」：人格与自述条目何时被采纳、何时被拒绝',
      personaDiaryEmpty: '还没有记录。',
      // 日记「变迁」那列才是时间；表情包那列是「什么时候贴」，共用一个键会让列名说谎
      colWhen: '时间',
      colStickerWhen: '什么时候用',
      colKind: '类型',
      colState: '状态',
      colContent: '内容',
      colLabel: '名称',
      colFile: '文件',
      colPreview: '预览',
      kindPersona: '人格',
      kindIdentity: '自述',
      stateActive: '生效中',
      stateArchived: '已拒绝',
      tabSearchLog: '检索',
      tabInject: '注入',
      injHint: '数据源只有 recall-inject.jsonl（每回合最多一行）；统计按本次读到的全部记录算，明细只显示最近 50 条。注入率只算检索段，常驻段另计在「常驻注入」里，两段任一进了上下文才计入整段注入率。',
      injWindow: '统计窗口',
      injTotal: '注入尝试',
      injInjected: '注入率（检索段）',
      injWhole: '整段注入率',
      injLegacy: '旧口径记录',
      injTimeout: '超时率',
      injAvgItems: '条均',
      injAvgChars: '字符均',
      injDropped: '被预算挤掉',
      injPinnedRuns: '常驻注入',
      injPinnedItems: '常驻条均',
      injPinnedDropped: '常驻被挤掉',
      injPinnedBudget: '常驻占用 / 上限',
      injPinnedFull: '已满',
      injPinnedOnly: '仅常驻',
      injColItems: '注入条数',
      injColChars: '字符',
      injCached: '预热命中',
      injEmpty: '还没有注入记录 —— recallInject.enabled 关着，或者这一段还没发过消息。',
      injShort: '短指令跳过',
      injOutcomeInjected: '已注入',
      injOutcomeTimeout: '超时',
      injOutcomeLow: '低置信',
      injOutcomeLowScore: '低分',
      injOutcomeNoMatch: '无匹配',
      injOutcomeError: '错误',
      injOutcomeDegraded: '降级',
      injOutcomeShort: '短指令',
      slDays: '统计范围',
      slDays7: '近 7 天',
      slDays30: '近 30 天',
      slDays90: '近 90 天',
      slTotal: '检索次数',
      slClusters: '问题簇',
      slMiss: '一次没答上',
      slLowCount: '低置信/漏答',
      slMissingTitle: '缺口清单（问过、但一次都没命中）',
      slTopTitle: '被用得最多的记忆',
      colMemory: '记忆',
      slLowTitle: '低置信与漏答',
      slRecentTitle: '最近检索',
      slEmpty: '这段时间没有检索记录',
      slLegacyHint: '覆盖率只统计补字段之后的检索；更早的记录没有归一化键，不进簇统计。',
      slUsedIn: '被哪些检索命中过',
      fbUseful: '👍 有用',
      fbWrong: '👎 不对',
      fbDone: '已记录',
      fbCounts: '反馈：👍 {up} / 👎 {down}',
      fbEmpty: '还没有反馈',
      versionsTitle: '取代链',
      scopeBoth: '全部',
      graphDimTeam: '团队调暗',
      graphHideTypes: '隐藏类型',
      graphFilterActive: '过滤器生效中',
      graphResetFilter: '清除过滤',
      graphTruncatedSample: '候选未取全',
      graphTruncatedLimit: '节点上限',
      graphShowing: '显示',
      versionsCurrent: '当前',
      slUsedInEmpty: '还没有检索命中过这条',
      slStatusMiss: '没答上',
      slStatusMixed: '有漏答',
      slStatusLow: '低置信',
      slStatusHit: '有命中',
      colCount: '次数',
      colLast: '最近',
      colQuery: '问题',
      colHitsN: '命中',
      colMs: '耗时',
      colNote: '结论',
      noData: '—',
      tabConfig: '配置',
      tabMaint: '维护',
      cardPersonal: '个人记忆',
      cardTeam: '团队知识',
      cardDocs: '文档',
      cardDocChunks: '分块',
      cardPending: '待裁决',
      moodTitle: '此刻心情',
      moodCalm: '平静',
      moodGreat: '愉快',
      moodGood: '不错',
      moodMeh: '有点闷',
      moodLow: '低落',
      moodNeutral: '还没有情绪记录',
      moodUpdated: '更新于',
      moodEvents: '最近事件',
      moodNote: '心情只由事件推动（用户夸奖/批评、工具成败），面板不提供手动修改。',
      cardAudit: '审计事件',
      cardAuditNA: '需配置整理身份',
      cardAudit7d: '近 7 天',
      esOk: 'ES 正常',
      esDown: 'ES 不可达',
      esChecking: '正在检查…',
      recent: '最近更新',
      empty: '还没有记忆',
      scopeAll: '全部',
      scopePersonal: '个人',
      scopeTeam: '团队',
      search: '搜索内容或主题…',
      searchGo: '查询',
      statusActive: '有效',
      statusAll: '全部状态',
      statusQuarantine: '已隔离',
      includePending: '含待裁决',
      colContent: '内容',
      colScope: '库',
      colDomain: '领域',
      colType: '类型',
      colStatus: '状态',
      colOrigin: '来源',
      quarantineReason: '隔离原因',
      quarantineNoReason: '（早期条目没有记录原因）',
      restoreBtn: '恢复为有效',
      restoreDone: '已恢复为有效',
      restoreDoneNoVector: '已恢复为有效（这条没有向量，此后只能关键词检索）',
      // 2026-11-10 审查 #16：恢复时把 distill_state 从 skipped 重置回 pending，
      // 「只能关键词检索」就不再是终局了 —— 下一轮清扫会改写正文并补回向量，文案要说准。
      restoreDoneQueued: '已恢复为有效（已重新排队蒸馏：下一轮会改写正文并补回向量）',
      colUpdated: '更新时间',
      detail: '详情',
      delBtn: '删除',
      delTitle: '删除这条记忆',
      delIrreversible: '物理删除，不可恢复',
      delReasonPlaceholder: '删除原因（团队记忆必填，会写进审计）',
      delReasonRequired: '团队记忆必须填写删除原因',
      delConfirm: '确认删除',
      delCancel: '取消',
      delBusy: '删除中…',
      delDone: '已删除',
      delDoneAudited: '已删除，并已写入审计',
      copy: '复制',
      copyContent: '复制内容',
      copyId: '复制 ID',
      copied: '已复制',
      prev: '上一页',
      next: '下一页',
      total: '共',
      rows: '条',
      loading: '加载中…',
      error: '出错了',
      retry: '重试',
      close: '关闭',
      reviewEmpty: '没有待裁决的条目',
      reviewConflict: '冲突对象',
      reviewApprove: '批准',
      reviewReject: '驳回',
      reviewMerge: '合并到冲突对象',
      reviewWithdraw: '撤回',
      reviewReason: '原因（驳回/撤回必填）',
      reviewConfirm: '确认',
      reviewCancel: '取消',
      reviewDone: '已完成',
      reviewAuditFailed: '（审计写入失败，请查日志）',
      browseTruncated: '结果窗口已到上限 500 条，请用搜索缩小范围',
      reviewNoWrite: '未配置整理身份（identity.consolidatorPassword），审核动作不可用。',
      capsReader: '当前是只读部署（没有整理身份）：审核台不显示，团队库只能看不能改。',
      reviewBusy: '处理中…',
      maintConsolidate: '整理任务',
      maintLastRun: '上次运行',
      maintNever: '还没跑过',
      maintDryRun: '跑一次 dry-run',
      maintApply: '真写库',
      maintApplyWarn: '会写团队库，需确认',
      userSelf: '我',
      userFilterHint: '切换查看谁的个人记忆（管理员）',
      viewingOther: '正在查看别人的个人记忆',
      readOnlyOther: '只读，不能删除',
      maintTargetUser: '目标用户',
      maintStatScope: '统计对象',
      maintDocCapacity: '文档库容量',
      maintNoLimit: '不限',
      maintDocCapOver: '已超限：先归档旧文档再写入（归档后可用「深读」找回）',
      maintOtherWarn: '整理别人的记忆会改写对方的 promote_state（标记已处理），不影响其检索与使用',
      maintExport: 'Markdown 镜像',
      maintExportNow: '立即导出',
      maintSnapshot: '快照',
      maintCron: '定时任务',
      // 自更新（2026-11-11）
      maintUpdate: '自动更新',
      maintUpdateAt: '检查时间',
      maintUpdateOn: '已开启',
      maintUpdateOff: '已关闭',
      maintUpdateMigrate: '管理员实例：升级前先给索引补字段',
      maintUpdateMember: '成员实例：只换代码；索引缺字段就等下一轮',
      labelCurrentVersion: '当前版本',
      labelLatestVersion: '最新版本',
      labelLastCheck: '上次检查',
      labelLastResult: '上次结果',
      maintResult: '结果',
      labelPersonal: '个人库',
      labelTeam: '团队库',
      labelDocs: '文档数',
      labelPending: '待裁决',
      labelDir: '目录',
      labelFiles: '文件数',
      labelManagedBy: '管理者',
      labelEntry: '配置行',
      labelUser: '用户',
      labelAuditIndex: '审计库',
      labelReader: '只读身份',
      labelWriter: '写身份',
      labelConsolidator: '整理身份',
      labelEmbedding: '向量模型',
      labelSource: '来源',
      filterDomain: '领域',
      filterType: '类型',
      tpContext: '上下文',
      tpFact: '事实',
      tpPreference: '偏好',
      tpInsight: '洞察',
      tpDecision: '决定',
      tpGeneral: '通用',
      dmGeneral: '通用',
      filterAll: '全部',
      reviewPage: '第',
      mirrorPreview: '查看内容',
      mirrorEmpty: '（文件为空）',
      mirrorTooBig: '文件超过 256 KB，不在面板里预览',
      stActive: '有效',
      stPending: '待裁决',
      stApproved: '已通过',
      stRejected: '已驳回',
      stSuperseded: '已撤回',
      stAuto: '自动',
      stExpired: '已过期',
      stQuarantine: '已隔离',
      stMood: '心情',
      maintCliMissing: '面板未随带 CLI 源码，整理与导出不可用（部署时缺 panel/cli）',
      configTitle: '配置',
      configSave: '保存',
      configSaved: '已保存到 profile 配置',
      configRestart: '⚠️ 需要重启 dsh 才生效（ES 客户端在插件加载时建立）。容器里执行：docker restart <容器名>',
      configReadonly: '只读信息（密码不显示）',
      configNoChange: '没有改动',
      configDefault: '默认值',
      configChanged: '有未保存改动',
      indexNames: '索引',
      backendTitle: '记忆后端',
      backendUrl: '地址',
      backendScope: '全局',
      storageTitle: '存储域',
      embedding: '嵌入',
      auditNote: '审计索引不在插件配置里，且只读身份没有它的读权限，P3 再补。',
    }
    const EN = {
      sectionLabel: 'Memory',
      title: 'Memory',
      subtitle: 'Elasticsearch-backed memory (dsh-memory-es): overview and browse.',
      backToConversation: 'Back to chat',
      versionLabel: 'Version',
      tabOverview: 'Overview',
      tabBrowse: 'Browse',
      tabGraph: 'Constellation',
      graphNodes: 'nodes',
      graphBright: 'interactive',
      graphBrightHint: 'Only bright stars open a two-hop view; dots are for distribution only',
      graphEdges: 'edges',
      graphClusters: 'clusters',
      graphOrphans: 'orphans',
      graphUnresolved: 'unresolved',
      graphZoomHint: 'wheel to zoom · drag to pan',
      graphReset: 'Reset',
      graphSkin: 'Style',
      graphTools: 'Show / hide toolbar',
      graphSkinGalaxy: 'Galaxy',
      graphSkinInfinity: 'Fulilian',
      graphSkinNeural: 'Dafeiyu',
      graphSkinDove: 'Dove',
      graphSkinDefault: 'Set default',
      graphSkinDefaultHint: 'Use this style when the graph opens next time (stored in this browser only)',
      graphSkinIsDefault: 'Default set',
      updateDot: 'Update available',
      updateStarted: 'Updating, restarting in about a minute',
      updateRunning: 'Updating…',
      updateError: 'Could not start the update',
      graphOrbit: 'Orbit',
      graphOrbitHint: 'Toggle the slow camera orbit; it stops while the tab is hidden',
      graphFocus: 'Focus',
      graphBack: 'Back to full graph',
      graphGlobalHint: 'click a node to see two hops',
      graphFocusHint: 'click empty space to go back',
      graphDegree: 'degree',
      graphExport: 'Export .canvas',
      graphExportHint: 'Export the current view as JSON Canvas (opens in Obsidian and other canvas tools)',
      hitIn: 'hit in',
      fieldContent: 'content',
      fieldTopic: 'topic',
      tabReview: 'Review',
      tabIdentity: 'Identity',
      idTitle: 'Draft identity traits',
      idEmpty: 'No drafts yet. Run memory_traits first (dry_run to preview).',
      idEvidence: 'evidence',
      idApprove: 'Approve',
      idReject: 'Reject',
      idNote: 'Note (optional)',
      idApproved: 'Approved — this trait is now live.',
      idRejected: 'Rejected — archived, content kept.',
      idAudit: 'My review log',
      idAuditEmpty: 'No review records yet.',
      idBusy: 'Working…',
      idHint: 'Approving is the only action that makes a draft live: pending is never retrieved, active is.',
      idActiveTitle: 'Live traits',
      idActiveEmpty: 'No live traits yet.',
      idAnchorOn: 'Anchor: on',
      idAnchorOff: 'Set anchor',
      idAnchorHint: 'Anchored traits are excluded from distillation so they are not re-derived.',
      idHistory: 'History',
      idHistoryTitle: 'Version history',
      idHistoryEmpty: 'No earlier versions.',
      idClose: 'Hide',
      tabPersona: 'Persona',
      personaKernel: 'Core persona (yours)',
      personaKernelHint: 'From persona.seed in config; the model never rewrites it',
      personaKernelEmpty: 'persona.seed is empty — only the learned traits are active.',
      personaLearned: 'Traits I learned',
      personaLearnedHint: 'Distilled from sessions, active only after your approval; pending never reaches the prompt',
      personaLearnedEmpty: 'Nothing learned yet. Run memory_persona, then approve here.',
      personaPending: 'pending',
      personaEdit: 'Edit',
      personaSave: 'Save',
      personaCancel: 'Cancel',
      personaSaved: 'Saved. Takes effect next turn after config reload; restart dsh-web if it does not.',
      personaStickers: 'Stickers',
      personaStickerDir: 'Directory',
      personaStickerLimit: 'Max per reply',
      personaStickerMissing: 'missing',
      personaStickerNone: 'No stickers.json in that directory (images are not shipped).',
      personaPreset: 'Preset',
      personaPresetActive: 'active',
      personaPresetSwitch: 'Switch',
      personaPresetConfirm: 'Replace the persona core with',
      personaPresetConfirmStickers: 'Stickers switch too.',
      personaPresetStickers: 'Switch stickers',
      personaPresetStickersHint: 'Also point stickers.dir at the matching pack (existing images are kept)',
      personaPresetDone: 'Switched, takes effect next turn',
      personaPresetNow: 'Active: ',
      personaPresetCustom: 'Current core was hand-edited (matches no preset); use "Restore previous" to get it back',
      personaTier: 'Tier',
      personaTierLite: 'Lite (≤500 chars)',
      personaTierFull: 'Full (≤2500 chars)',
      personaTierHint: 'Both are caps, not quotas: lite saves tokens, full carries more flavour. Takes effect next turn.',
      personaTierCharsHint: 'Characters actually injected at this tier (frontmatter and markers excluded)',
      personaTierLiteShort: 'lite',
      personaTierFullShort: 'full',
      personaKernelEditHint: 'You are editing the source: segments wrapped in <!-- lite:skip --> only reach the full tier',
      personaDiscipline: 'Engineering discipline',
      personaDisciplineHint: 'Independent of persona; always injected regardless of tier',
      personaDisciplineOffHint: 'Disabled — constraints like "never fabricate / quote errors verbatim" now rely on the persona text alone (not advised)',
      personaDisciplineEnabled: 'Enable discipline section',
      personaDisciplineBuiltin: '6 built-in rules (cannot be removed): rigor · verbatim technical content · say when unsure · tool rules · audit before commit · instant tone switch',
      personaDisciplineBuiltinToggle: ' (click to read the exact text)',
      personaDisciplinePlaceholder: 'Add your own constraints here (append-only; built-ins cannot be removed)',
      personaDisciplineSave: 'Save',
      personaDisciplineDone: 'Saved; applies next turn',
      personaTierDone: 'Tier switched; applies next turn',
      personaCreate: 'New',
      personaCreateHint: 'Write your own persona by filling fields; the server assembles the canonical format. Discipline is NOT here — it is injected separately and always applies.',
      personaUnlock: 'Unlock full tier',
      personaUnlockHint: 'Custom personas are locked to lite by default; full text is long and easy to miss, confirm you have read it.',
      personaUnlockConfirm: 'Confirm you have read it fully and allow full tier for this custom persona?',
      personaUnlockDone: 'Full tier unlocked; an audit entry was written',
      personaCreateSave: 'Create',
      personaCreateDone: 'Created',
      personaFieldId: 'id (lowercase letters/digits)',
      personaFieldName: 'Display name',
      personaFieldSelfRef: 'Self-reference',
      personaFieldAddress: 'How to address the user',
      personaField_intro: 'One-line intro (identity)',
      personaField_core: 'Core temperament (1-2 lines, both tiers)',
      personaField_coreDetail: 'Temperament detail (optional, full tier only)',
      personaField_voice: 'Speaking rules: one per line, at least 3 (first 3 shared, rest full only)',
      personaField_toneLight: 'Light tone: when and how',
      personaField_toneSerious: 'Serious tone: plans / conclusions',
      personaField_toneSolemn: 'Solemn tone: how to hold the user',
      personaField_assistant: 'Assistant stance: one per line (first one shared)',
      personaField_scenes: 'Scene scripts: one per line (full only, optional)',
      personaField_anti: 'Anti-list: what breaks this persona, one per line (full only, optional)',
      personaStickersNow: 'Sticker dir: ',
      personaRestore: 'Restore previous',
      personaRestoreHint: 'Restore the core and stickers from before the last switch',
      personaRestoreConfirm: 'Restore the persona core from before the last switch?',
      personaRestoreDone: 'Restored, takes effect next turn',
      stickerAdd: 'Add',
      stickerAddFile: 'Image',
      stickerAddFileHint: 'PNG / JPEG / WebP / GIF, up to 5 MiB each',
      stickerAddPick: 'Choose file',
      stickerAddNoFile: 'No image chosen',
      stickerAddLabel: 'Label',
      stickerAddLabelPlaceholder: 'e.g. Pouty',
      stickerAddWhen: 'When to use',
      stickerAddWhenPlaceholder: 'e.g. idea rejected, wants to sulk but not quite give up',
      stickerAddWhenHint: 'Required. This line is how the model decides which sticker to attach.',
      stickerAddNote: 'Appearance',
      stickerAddNotePlaceholder: 'Optional. What the picture looks like.',
      stickerAddSave: 'Save',
      stickerAddCancel: 'Cancel',
      stickerAddErrFile: 'Choose an image first',
      stickerAddErrLabel: 'Label cannot be empty',
      stickerAddErrWhen: '"When to use" cannot be empty',
      stickerAddDone: 'Added; available from the next turn',
      stickerAddHint: 'New stickers take effect immediately, no dsh restart',
      personaDiary: 'Diary',
      diaryTabJournal: 'Daily',
      diaryTabEvents: 'Changes',
      diaryJournalEmpty: 'No daily recaps yet. They are written automatically after the configured time; run memory_journal to backfill a day.',
      diaryJournalHint: 'One entry per day; takes effect without review',
      personaDiaryHint: 'Only records how I became this: when persona/identity entries were approved or rejected',
      personaDiaryEmpty: 'No records yet.',
      colWhen: 'Time',
      colStickerWhen: 'When to use',
      colKind: 'Kind',
      colState: 'State',
      colContent: 'Content',
      colLabel: 'Label',
      colFile: 'File',
      colPreview: 'Preview',
      kindPersona: 'Persona',
      kindIdentity: 'Identity',
      stateActive: 'active',
      stateArchived: 'rejected',
      tabSearchLog: 'Search log',
      tabInject: 'Injection',
      injHint: 'Single source: recall-inject.jsonl (at most one line per turn). Stats cover everything read; the list shows the latest 50. Injected rate counts the recall segment only; pinned rounds are counted under "Pinned runs", and whole-injection rate counts either segment.',
      injWindow: 'Window',
      injTotal: 'Attempts',
      injInjected: 'Injected (recall)',
      injWhole: 'Whole injected',
      injLegacy: 'Legacy records',
      injTimeout: 'Timeout',
      injAvgItems: 'Items avg',
      injAvgChars: 'Chars avg',
      injDropped: 'Dropped',
      injPinnedRuns: 'Pinned runs',
      injPinnedItems: 'Pinned avg',
      injPinnedDropped: 'Pinned dropped',
      injPinnedBudget: 'Pinned budget',
      injPinnedFull: 'full',
      injPinnedOnly: 'Pinned only',
      injColItems: 'items',
      injColChars: 'chars',
      injCached: 'prewarm hit',
      injEmpty: 'No injection records yet — recallInject.enabled is off, or no messages in this period.',
      injShort: 'short skipped',
      injOutcomeInjected: 'injected',
      injOutcomeTimeout: 'timeout',
      injOutcomeLow: 'low confidence',
      injOutcomeLowScore: 'low score',
      injOutcomeNoMatch: 'no match',
      injOutcomeError: 'error',
      injOutcomeDegraded: 'degraded',
      injOutcomeShort: 'short command',
      slDays: 'Range',
      slDays7: 'Last 7 days',
      slDays30: 'Last 30 days',
      slDays90: 'Last 90 days',
      slTotal: 'Searches',
      slClusters: 'Question clusters',
      slMiss: 'Never answered',
      slLowCount: 'Low confidence / missed',
      slMissingTitle: 'Gaps (asked, never matched)',
      slTopTitle: 'Most-used memories',
      colMemory: 'Memory',
      slLowTitle: 'Low confidence and misses',
      slRecentTitle: 'Recent searches',
      slEmpty: 'No searches in this range',
      slLegacyHint: 'Coverage counts only searches recorded after the field upgrade; older rows have no cluster key.',
      slUsedIn: 'Matched by which searches',
      fbUseful: '👍 Useful',
      fbWrong: '👎 Wrong',
      fbDone: 'Recorded',
      fbCounts: 'Feedback: 👍 {up} / 👎 {down}',
      fbEmpty: 'No feedback yet',
      versionsTitle: 'Version chain',
      scopeBoth: 'All',
      graphDimTeam: 'Dim team',
      graphHideTypes: 'Hide types',
      graphFilterActive: 'filters active',
      graphResetFilter: 'Clear filters',
      graphTruncatedSample: 'sampled',
      graphTruncatedLimit: 'node limit',
      graphShowing: 'shown',
      versionsCurrent: 'current',
      slUsedInEmpty: 'No search has matched this memory yet',
      slStatusMiss: 'never',
      slStatusMixed: 'missed some',
      slStatusLow: 'low conf',
      slStatusHit: 'matched',
      colCount: 'count',
      colLast: 'last',
      colQuery: 'question',
      colHitsN: 'hits',
      colMs: 'ms',
      colNote: 'note',
      noData: '—',
      tabConfig: 'Config',
      tabMaint: 'Maintenance',
      cardPersonal: 'Personal',
      cardTeam: 'Team',
      cardDocs: 'Docs',
      cardDocChunks: 'chunks',
      cardPending: 'Pending review',
      moodTitle: 'Current mood',
      moodCalm: 'Calm',
      moodGreat: 'Cheerful',
      moodGood: 'Good',
      moodMeh: 'A bit low',
      moodLow: 'Down',
      moodNeutral: 'No mood recorded yet',
      moodUpdated: 'Updated',
      moodEvents: 'Recent events',
      moodNote: 'Mood is driven by events only (praise/criticism, tool success/failure); there is no manual override.',
      cardAudit: 'Audit events',
      cardAuditNA: 'needs consolidator identity',
      cardAudit7d: 'last 7 days',
      esOk: 'ES healthy',
      esDown: 'ES unreachable',
      esChecking: 'Checking…',
      recent: 'Recently updated',
      empty: 'No memory yet',
      scopeAll: 'All',
      scopePersonal: 'Personal',
      scopeTeam: 'Team',
      search: 'Search content or topic…',
      searchGo: 'Search',
      statusActive: 'Active',
      statusAll: 'All statuses',
      statusQuarantine: 'Quarantined',
      includePending: 'Include pending',
      colContent: 'Content',
      colScope: 'Index',
      colDomain: 'Domain',
      colType: 'Type',
      colStatus: 'Status',
      colOrigin: 'Origin',
      quarantineReason: 'Quarantine reason',
      quarantineNoReason: '(no reason recorded)',
      restoreBtn: 'Restore',
      restoreDone: 'Restored',
      restoreDoneNoVector: 'Restored (no vector; keyword search only)',
      // 见中文侧同名条目（#16：重排队后向量会被下一轮清扫补回）
      restoreDoneQueued: 'Restored (re-queued for distillation: the next sweep rewrites it and restores the vector)',
      colUpdated: 'Updated',
      detail: 'Detail',
      delBtn: 'Delete',
      delTitle: 'Delete this memory',
      delIrreversible: 'Permanent deletion, cannot be undone',
      delReasonPlaceholder: 'Reason (required for team memory, written to audit)',
      delReasonRequired: 'A reason is required for team memory',
      delConfirm: 'Confirm delete',
      delCancel: 'Cancel',
      delBusy: 'Deleting…',
      delDone: 'Deleted',
      delDoneAudited: 'Deleted and audited',
      copy: 'Copy',
      copyContent: 'Copy content',
      copyId: 'Copy ID',
      copied: 'Copied',
      prev: 'Prev',
      next: 'Next',
      total: 'Total',
      rows: 'rows',
      loading: 'Loading…',
      error: 'Failed',
      retry: 'Retry',
      close: 'Close',
      reviewEmpty: 'Nothing pending review',
      reviewConflict: 'Conflicting entry',
      reviewApprove: 'Approve',
      reviewReject: 'Reject',
      reviewMerge: 'Merge into conflict',
      reviewWithdraw: 'Withdraw',
      reviewReason: 'Reason (required for reject/withdraw)',
      reviewConfirm: 'Confirm',
      reviewCancel: 'Cancel',
      reviewDone: 'Done',
      reviewAuditFailed: '(audit write failed — check the log)',
      browseTruncated: 'result window hit the 500-document cap; narrow the search',
      reviewNoWrite: 'Consolidator identity (identity.consolidatorPassword) is not configured; review actions are unavailable.',
      capsReader: 'Read-only deployment (no consolidator identity): the review tab is hidden and the team library is read-only.',
      reviewBusy: 'Working…',
      maintExportNow: 'Export now',
      maintSnapshot: 'Snapshots',
      maintCron: 'Scheduled job',
      maintUpdate: 'Auto update',
      maintUpdateAt: 'Check time',
      maintUpdateOn: 'Enabled',
      maintUpdateOff: 'Disabled',
      maintUpdateMigrate: 'Admin instance: adds missing index fields before upgrading',
      maintUpdateMember: 'Member instance: code only; waits for the next round if fields are missing',
      labelCurrentVersion: 'Current version',
      labelLatestVersion: 'Latest release',
      labelLastCheck: 'Last check',
      labelLastResult: 'Last result',
      maintResult: 'Result',
      labelPersonal: 'Personal',
      labelTeam: 'Team',
      labelDocs: 'Docs',
      labelPending: 'Pending',
      labelDir: 'Directory',
      labelFiles: 'Files',
      labelManagedBy: 'Managed by',
      labelEntry: 'Entry',
      labelUser: 'User',
      labelAuditIndex: 'Audit index',
      labelReader: 'Reader identity',
      labelWriter: 'Writer identity',
      labelConsolidator: 'Consolidator identity',
      labelEmbedding: 'Embedding model',
      labelSource: 'Source',
      filterDomain: 'Domain',
      filterType: 'Type',
      tpContext: 'Context',
      tpFact: 'Fact',
      tpPreference: 'Preference',
      tpInsight: 'Insight',
      tpDecision: 'Decision',
      tpGeneral: 'General',
      dmGeneral: 'General',
      filterAll: 'All',
      reviewPage: 'Page',
      mirrorPreview: 'Preview',
      mirrorEmpty: '(empty file)',
      mirrorTooBig: 'File is larger than 256 KB; preview disabled',
      stActive: 'active',
      stPending: 'pending',
      stApproved: 'approved',
      stRejected: 'rejected',
      stSuperseded: 'superseded',
      stAuto: 'auto',
      stExpired: 'expired',
      stQuarantine: 'quarantined',
      stMood: 'mood',
      maintCliMissing: 'CLI sources were not shipped with the panel',
      configTitle: 'Configuration',
      configSave: 'Save',
      configSaved: 'Saved to the profile configuration',
      configRestart: '⚠️ Restart dsh for it to take effect (the ES client is built when the plugin loads). In a container: docker restart <container>',
      configReadonly: 'Read-only info (passwords hidden)',
      configNoChange: 'No changes',
      configDefault: 'default',
      configChanged: 'Unsaved changes',
      indexNames: 'Indexes',
      backendTitle: 'Memory backend',
      backendUrl: 'Endpoint',
      backendScope: 'Global',
      storageTitle: 'Storage',
      embedding: 'Embedding',
      auditNote: 'The audit index is not in the plugin config and the reader identity cannot read it; P3 will add it.',
      maintConsolidate: 'Consolidation',
      maintLastRun: 'Last run',
      maintNever: 'never',
      maintDryRun: 'Run dry-run',
      maintApply: 'Apply to library',
      maintApplyWarn: 'writes the team index — needs confirmation',
      userSelf: 'Me',
      userFilterHint: 'Switch which user’s personal memory to view (admin)',
      viewingOther: 'Viewing another user’s personal memory',
      readOnlyOther: 'read-only, delete disabled',
      maintTargetUser: 'Target user',
      maintStatScope: 'Stats for',
      maintDocCapacity: 'Doc capacity',
      maintNoLimit: 'unlimited',
      maintDocCapOver: 'Over the limit — archive old docs before writing (archive is recoverable via deep search)',
      maintOtherWarn: 'Consolidating another user’s memory rewrites their promote_state (marked as processed); search and usage are unaffected',
      maintExport: 'Markdown mirror',
    }

    // ── 样式（全部走主题 token，不写死颜色）─────────────────────────────
    const S = {
      wrapMain: { padding: 0 },
      // 主区全局面板的骨架：照 DSH 官方页面（插件管理 / 计划任务）的尺寸。
      //
      // 注意这里**不写 background**：底色由注入的 WORKSPACE_CSS 按主题给实色。
      // 原因见 WORKSPACE_CSS 上方的注释（皮肤会把这个 token 改成透明或 initial）。
      workspace: {
        width: '100%', minWidth: 0, height: '100%', minHeight: 0,
        display: 'flex', flexDirection: 'column', overflow: 'hidden',
        color: 'var(--dsw-alias-label-primary)',
        fontSize: 14, lineHeight: 1.6,
      },
      // 顶部工具条：← 返回会话 | 记忆库 | ……… | ES 状态 · 版本
      // 照 dsh-mnemon 的「记忆系统」页：返回在左、标题紧随，状态靠右，一条 44px 的带子。
      topbar: {
        display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'nowrap',
        height: 44, flex: 'none', minWidth: 0,
        padding: '0 clamp(20px, 2.5vw, 32px)',
        borderBottom: '1px solid var(--dsw-alias-border-l1)',
      },
      backLink: {
        appearance: 'none', background: 'transparent', border: 'none', cursor: 'pointer',
        display: 'inline-flex', alignItems: 'center', gap: 4, flex: 'none',
        padding: '4px 6px 4px 0', marginLeft: -4,
        color: 'var(--dsw-alias-label-secondary)', fontSize: 13,
      },
      backChevron: { fontSize: 17, lineHeight: 1, marginTop: -1 },
      topbarDivider: { width: 1, height: 16, background: 'var(--dsw-alias-border-l2)', flex: 'none' },
      topbarTitle: { margin: 0, fontSize: 15, fontWeight: 600, lineHeight: '44px', whiteSpace: 'nowrap' },
      topbarSpacer: { flex: 1, minWidth: 0 },
      topbarMeta: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)', whiteSpace: 'nowrap' },
      workspaceScroll: { scrollbarGutter: 'stable', flex: 1, minHeight: 0, overflow: 'auto' },
      // 铺满：主区现在是"外面的空间"，960 居中会显得像设置页。
      // 2026-11-22 用户定案：一级页签贴左、右侧内容铺满整块，所以这里
      // 去掉 maxWidth 与居中，并且把高度撑满——内容区（尤其星图画布）靠 flex:1 吃满剩余空间。
      workspaceContent: {
        maxWidth: 'none', margin: 0,
        padding: '10px clamp(8px, 1.2vw, 16px) 12px',
        height: '100%', minHeight: 0, boxSizing: 'border-box',
        display: 'flex', flexDirection: 'column',
      },
      // 一级页签：左侧竖排（2026-11-22 用户定案），内容区因此能铺满右边整块
      tabs: {
        display: 'flex', flexDirection: 'column', gap: 2,
        width: 96, flex: 'none',
        borderRight: '1px solid var(--dsw-alias-border-l1)',
        paddingRight: 8, marginBottom: 0,
      },
      // 2026-12-02 巡检：激活页签原来用 `--dsw-alias-label-primary` 当文字色，
      // 而主区底色用的是 static 中性色 —— 皮肤把 alias 这组 token 改成暗色系的浅色后，
      // 浅色字压在浅色页签上，肉眼几乎看不见（真页面截图确认）。
      // 现在文字色统一交给 WORKSPACE_CSS，与底色**用同一个明暗信号**，
      // 不再出现「底走一套 token、字走另一套」。
      tab: (active) => ({
        appearance: 'none',
        border: 'none',
        borderLeft: active ? '2px solid var(--dsw-alias-brand-primary)' : '2px solid transparent',
        background: active ? 'rgba(120,160,255,.12)' : 'transparent',
        fontSize: 13,
        fontWeight: active ? 600 : 400,
        padding: '7px 10px',
        cursor: 'pointer',
        textAlign: 'left',
        borderRadius: 6,
      }),
      card: {
        border: '1px solid var(--dsw-alias-border-l1)',
        borderRadius: 10,
        background: 'var(--dsw-alias-bg-layer-1)',
        padding: '12px 14px',
      },
      // 概览的状态卡：一行五列（个人/团队/文档/待裁决/审计），照「记忆系统」页那排状态卡。
      // 不用 auto-fit：五张要等宽对齐，窗口窄了整体收缩比折行好看。
      statGrid: {
        display: 'grid',
        gridTemplateColumns: 'repeat(5, minmax(0, 1fr))',
        gap: 10,
        marginBottom: 12,
      },
      statCard: {
        border: '1px solid var(--dsw-alias-border-l1)',
        borderRadius: 10,
        background: 'var(--dsw-alias-bg-layer-1)',
        padding: '12px 14px',
        minWidth: 0,
      },
      statHead: { display: 'flex', alignItems: 'center', gap: 6, marginBottom: 6, minWidth: 0 },
      statValue: { fontSize: 22, fontWeight: 600, color: 'var(--dsw-alias-label-primary)', lineHeight: 1.2 },
      statLabel: {
        fontSize: 12, color: 'var(--dsw-alias-label-secondary)',
        overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
      },
      statHint: {
        fontSize: 11, color: 'var(--dsw-alias-label-secondary)', opacity: 0.85, marginTop: 3,
        overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
      },
      // 卡片左上角那颗小圆点：健康=绿、需要注意=橙。与「记忆系统」页的状态灯同一个记号。
      dot: (tone) => ({
        width: 6, height: 6, borderRadius: 999, flex: 'none',
        // idle = 这一格拿不到数据（例如没有整理身份时的审计计数）：
        // 用灰点而不是绿点，绿点会被读成「一切正常」，那是在替不存在的检查背书。
        background:
          tone === 'warn' ? '#c98a3f' : tone === 'idle' ? 'var(--dsw-alias-border-l3, rgba(127,127,127,.4))' : '#4c9a6a',
      }),
      // 卡片区块头：左标题 + 右动作（对应 mnemon 每张卡右上角的计数/链接）
      sectionHead: {
        display: 'flex', justifyContent: 'space-between', alignItems: 'center',
        gap: 10, marginBottom: 10, flexWrap: 'wrap',
      },
      sectionTitle: { fontSize: 13, fontWeight: 600, color: 'var(--dsw-alias-label-primary)' },
      // 概览第二排：左边「记忆后端」占主位，右边心情小卡（用户 2026-11-01 定：
      // 心情原来独占一行太占地方，收成右栏小卡）
      splitRow: { display: 'flex', gap: 12, flexWrap: 'wrap', marginBottom: 12, alignItems: 'stretch' },
      splitMain: { flex: '1 1 420px', minWidth: 0, display: 'flex' },
      splitSide: { flex: '0 1 300px', minWidth: 240, display: 'flex' },
      // 存储域：三个索引并列
      storeGrid: {
        display: 'grid',
        gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
        gap: 10,
      },
      storeCell: {
        border: '1px solid var(--dsw-alias-border-l1)',
        borderRadius: 8,
        padding: '10px 12px',
        minWidth: 0,
      },
      storeHead: { display: 'flex', alignItems: 'center', gap: 6, marginBottom: 6, minWidth: 0 },
      storeName: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)', marginBottom: 6 },
      toolbar: { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', marginBottom: 10 },
      seg: { display: 'flex', border: '1px solid var(--dsw-alias-border-l2)', borderRadius: 8, overflow: 'hidden' },
      segBtn: (active) => ({
        appearance: 'none',
        border: 'none',
        padding: '6px 10px',
        fontSize: 12,
        cursor: 'pointer',
        background: active ? 'var(--dsw-alias-brand-primary)' : 'transparent',
        color: active ? '#fff' : 'var(--dsw-alias-label-primary)',
      }),
      input: {
        flex: '1 1 220px',
        minWidth: 160,
        fontSize: 12,
        padding: '6px 10px',
        borderRadius: 8,
        border: '1px solid var(--dsw-alias-border-l2)',
        background: 'var(--dsw-alias-bg-layer-2)',
        color: 'var(--dsw-alias-label-primary)',
      },
      select: {
        fontSize: 12,
        padding: '6px 8px',
        borderRadius: 8,
        border: '1px solid var(--dsw-alias-border-l2)',
        background: 'var(--dsw-alias-bg-layer-2)',
        color: 'var(--dsw-alias-label-primary)',
      },
      btn: {
        appearance: 'none',
        fontSize: 12,
        padding: '6px 12px',
        borderRadius: 8,
        border: '1px solid var(--dsw-alias-border-l2)',
        background: 'transparent',
        color: 'var(--dsw-alias-label-primary)',
        cursor: 'pointer',
      },
      // 双行列表（替代 7 列表格）：第一行「库 + 内容 + 状态 + 时间」，第二行「领域 · 类型 + 操作」。
      // 表格版把中文挤成竖排（个/人、详/情），内容又换行占三四行，一屏只能看 4 条。
      row: {
        display: 'flex',
        flexDirection: 'column',
        gap: 6,
        padding: '10px 12px',
        borderTop: '1px solid var(--dsw-alias-border-l1)',
      },
      rowMain: { display: 'flex', gap: 8, alignItems: 'center', minWidth: 0 },
      // minWidth: 0 是关键：flex 子项默认 min-width:auto，不加它省略号不会生效
      rowTitle: {
        flex: 1,
        minWidth: 0,
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
        fontSize: 13,
        color: 'var(--dsw-alias-label-primary)',
      },
      rowTime: {
        flexShrink: 0,
        whiteSpace: 'nowrap',
        fontSize: 12,
        color: 'var(--dsw-alias-label-secondary)',
        fontVariantNumeric: 'tabular-nums',
      },
      rowMeta: {
        display: 'flex',
        gap: 6,
        alignItems: 'center',
        flexWrap: 'wrap',
        fontSize: 12,
        color: 'var(--dsw-alias-label-secondary)',
      },
      table: { width: '100%', borderCollapse: 'collapse', fontSize: 12.5 },
      th: {
        textAlign: 'left',
        padding: '8px 8px',
        color: 'var(--dsw-alias-label-secondary)',
        fontWeight: 500,
        borderBottom: '1px solid var(--dsw-alias-border-l1)',
        whiteSpace: 'nowrap',
      },
      td: {
        padding: '8px 8px',
        borderBottom: '1px solid var(--dsw-alias-border-l1)',
        color: 'var(--dsw-alias-label-primary)',
        verticalAlign: 'top',
      },
      mono: { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: 11.5 },
      // 表情包缩略图：正方形、不裁切（表情包常有透明边与不规则构图，contain 比 cover 更忠实）
      stickerThumb: {
        width: 48,
        height: 48,
        objectFit: 'contain',
        borderRadius: 8,
        display: 'block',
        background: 'var(--dsw-alias-bg-layer-2)',
      },
      pill: (tone) => ({
        display: 'inline-block',
        padding: '1px 7px',
        borderRadius: 999,
        fontSize: 11,
        border: '1px solid var(--dsw-alias-border-l1)',
        color:
          tone === 'warn'
            ? 'var(--dsw-alias-state-warn-primary)'
            : tone === 'ok'
              ? 'var(--dsw-alias-state-success-primary)'
              : 'var(--dsw-alias-label-secondary)',
      }),
      muted: { color: 'var(--dsw-alias-label-secondary)' },
      err: { color: 'var(--dsw-alias-state-error-primary)', fontSize: 12.5 },
    }

    // ── 数据访问 ─────────────────────────────────────────────────────────
    async function apiGet(path, params) {
      const query = params ? `?${new URLSearchParams(params).toString()}` : ''
      const res = await fetch(`${API}${path}${query}`, {
        credentials: 'same-origin',
        headers: { accept: 'application/json' },
      })
      // 返回不是 JSON 时最常见的两种原因：登录态过期（被 302 到登录页）或路由没注册上
      // （落到 SPA fallback，回一个 HTML）。把 content-type 说出来，省得下次靠猜。
      const type = res.headers.get('content-type') || ''
      if (!type.includes('application/json')) {
        throw new Error(
          `HTTP ${res.status}，返回 ${type || '无 content-type'} 而不是 JSON：` +
            `会话可能已过期，或 /memory-es/api 路由未注册`,
        )
      }
      const body = await res.json()
      if (!body.ok) throw new Error(body.error || `HTTP ${res.status}`)
      return body.value
    }

    async function apiPost(path, body) {
      const res = await fetch(`${API}${path}`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(body),
      })
      const type = res.headers.get('content-type') || ''
      if (!type.includes('application/json')) {
        throw new Error(`HTTP ${res.status}，返回 ${type || '无 content-type'} 而不是 JSON`)
      }
      const payload = await res.json()
      if (!payload.ok) throw new Error(payload.error || `HTTP ${res.status}`)
      return payload.value
    }

    const STATE_KEYS = {
      active: 'stActive',
      pending: 'stPending',
      approved: 'stApproved',
      rejected: 'stRejected',
      superseded: 'stSuperseded',
      auto: 'stAuto',
      expired: 'stExpired',
      quarantine: 'stQuarantine',
      mood: 'stMood',
    }

    // 记忆类型中文化：只翻语义明确的枚举值，认不出的原样露出
    const TYPE_KEYS = {
      context: 'tpContext',
      fact: 'tpFact',
      preference: 'tpPreference',
      insight: 'tpInsight',
      decision: 'tpDecision',
      general: 'tpGeneral',
    }

    // 领域里只有「未分类」这个语义值需要翻；lottery-cloud 之类是业务代号，原样保留
    const DOMAIN_KEYS = { general: 'dmGeneral' }

    function typeLabel(value, t) {
      if (!value) return '-'
      const key = TYPE_KEYS[value]
      return key ? t(key) : value
    }

    function domainLabel(value, t) {
      if (!value) return '-'
      const key = DOMAIN_KEYS[value]
      return key ? t(key) : value
    }

    /** 状态值中文化：不认识的值原样返回（宁可露原文，也别猜错语义） */
    function stateLabel(value, t) {
      if (!value) return ''
      const key = STATE_KEYS[value]
      return key ? t(key) : value
    }

    /**
     * 时间显示：ES 里的时间戳都是 UTC ISO（带 Z），直接切片等于把 UTC 当本地时间显示
     * —— 北京时间会整整早 8 小时（2026-11-02 评审实测：20:56 的检索显示成 12:56）。
     * 这里按浏览器本地时区渲染；纯日期（如日记的 day 字段）原样返回，避免被当成 UTC 零点。
     */
    function shortTime(value) {
      if (typeof value !== 'string' || value === '') return value || '-'
      if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value
      const at = new Date(value)
      if (!Number.isFinite(at.getTime())) return value
      const pad = (n) => (n < 10 ? `0${n}` : String(n))
      return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}`
    }

    /**
     * 状态卡：绿点 + 小标题在上，大数值在中，副说明在下。
     * `tone='warn'` 用来让「待裁决」在非零时亮橙——不是错误，只是提醒该去看一眼。
     */
    function StatCard({ label, value, hint, tone }) {
      return h('div', { style: S.statCard },
        h('div', { style: S.statHead },
          h('span', { style: S.dot(tone) }),
          h('span', { style: S.statLabel }, label),
        ),
        h('div', { style: S.statValue }, value),
        hint ? h('div', { style: S.statHint }, hint) : null,
      )
    }

    function CopyButton({ text, t, label }) {
      const [done, setDone] = React.useState(false)
      return h('button', {
        type: 'button',
        style: S.btn,
        onClick: () => {
          const fallback = () => {
            const area = document.createElement('textarea')
            area.value = text
            document.body.appendChild(area)
            area.select()
            try {
              document.execCommand('copy')
            } catch {
              /* 复制失败不阻塞面板 */
            }
            document.body.removeChild(area)
          }
          const task = navigator.clipboard?.writeText
            ? navigator.clipboard.writeText(text).catch(fallback)
            : Promise.resolve(fallback())
          Promise.resolve(task).then(() => {
            setDone(true)
            window.setTimeout(() => setDone(false), 1200)
          })
        },
      }, done ? t('copied') : (label ?? t('copy')))
    }

    // ── 心情卡（阶段 6.2）───────────────────────────────────────────────
    const MOOD_LABELS = [
      [0.5, 'moodGreat'],
      [0.12, 'moodGood'],
      [-0.12, 'moodCalm'],
      [-0.5, 'moodMeh'],
    ]
    function moodLabelOf(valence, t) {
      for (const [threshold, key] of MOOD_LABELS) {
        if (valence >= threshold) return t(key)
      }
      return t('moodLow')
    }

    /**
     * 心情小卡：放在概览右栏。
     *
     * 原来它独占一整行，内容只有个位数事件，右边大片空白——用户 2026-11-01 定：
     * 收成小卡并到「状态」区右侧，概览的横向空间让给「记忆后端」和「存储域」。
     */
    function MoodCard({ mood, t }) {
      const exists = Boolean(mood && mood.exists)
      const valence = exists ? Number(mood.valence) || 0 : 0
      const events = exists && Array.isArray(mood.events) ? mood.events : []
      // -1..1 映射成 0..100% 的填充：左负右正，视觉上"往哪边偏"一眼能看出
      const pct = Math.round(((valence + 1) / 2) * 100)
      const strong = Math.abs(valence) >= 0.12
      const tone = !exists ? t('moodNeutral') : strong ? moodLabelOf(valence, t) : t('moodCalm')
      return h('div', { style: { ...S.card, flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column' } },
        h('div', { style: S.sectionHead },
          h('span', { style: S.sectionTitle }, t('moodTitle')),
          h('span', { style: { ...S.mono, ...S.muted } },
            exists ? `${valence >= 0 ? '+' : ''}${valence.toFixed(2)}` : '—'),
        ),
        h('div', { style: { fontSize: 15, fontWeight: 600, marginBottom: 8 } }, tone),
        h('div', {
          style: { height: 5, borderRadius: 999, background: 'var(--dsw-alias-fill-2, rgba(127,127,127,.18))', overflow: 'hidden' },
        }, h('div', {
          style: {
            width: `${exists ? pct : 50}%`,
            height: '100%',
            borderRadius: 999,
            background: !exists ? 'var(--dsw-alias-border-l3)' : valence >= 0 ? '#4c9a6a' : '#b8623f',
          },
        })),
        events.length === 0
          ? h('p', { style: { ...S.muted, marginTop: 10, fontSize: 11.5, lineHeight: 1.7 } },
              exists ? t('moodNote') : `${mood && mood.note ? String(mood.note).slice(0, 120) : t('moodNeutral')}`)
          : h('div', { style: { marginTop: 10, minWidth: 0 } },
              h('div', { style: { ...S.muted, fontSize: 11.5, marginBottom: 3 } }, `${t('moodEvents')}（${events.length}）`),
              events.slice(0, 3).map((event, index) =>
                h('div', { key: `${index}:${event.at ?? ''}`, style: { fontSize: 11.5, color: 'var(--dsw-alias-label-secondary)', lineHeight: 1.65, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
                  `· ${String(event.kind ?? '?')}${event.note ? `（${event.note}）` : ''} · ${String(event.at ?? '').replace('T', ' ').slice(5, 16)}`),
              ),
            ),
      )
    }

    // ── 概览 ─────────────────────────────────────────────────────────────
    function Overview({ data, mood, loading, error, t, onRetry, onOpenBrowse }) {
      if (loading) return h('p', { style: S.muted }, t('loading'))
      if (error) {
        return h('div', null,
          h('p', { style: S.err }, `${t('error')}: ${error}`),
          h('button', { type: 'button', style: S.btn, onClick: onRetry }, t('retry')),
        )
      }
      const counts = data.counts
      const show = (value) => (value === -1 ? '—' : String(value))
      const chunkHint =
        counts.docChunks === undefined || counts.docChunks === null || counts.docChunks <= 0
          ? ''
          : `${counts.docChunks} ${t('cardDocChunks')}`
      // 存储域三列：个人库 / 团队库 / 文档库。名字都从 overview 的 config.indexes 来，
      // 不在这里拼——索引名跟着 identity.userId 走，拼错就是"看着像"而不是"真的"。
      const storeCells = [
        { name: t('cardPersonal'), value: show(counts.personal), index: data.config.indexes.personal },
        { name: t('cardTeam'), value: show(counts.team), index: data.config.indexes.team },
        { name: t('cardDocs'), value: show(counts.docs), index: data.config.indexes.docs, hint: chunkHint },
      ]
      return h('div', null,
        // 一行五张状态卡（照「记忆系统」页那排）：个人 / 团队 / 文档 / 待裁决 / 审计
        h('div', { style: S.statGrid },
          h(StatCard, { label: t('cardPersonal'), value: show(counts.personal) }),
          h(StatCard, { label: t('cardTeam'), value: show(counts.team) }),
          h(StatCard, { label: t('cardDocs'), value: show(counts.docs), hint: chunkHint }),
          h(StatCard, {
            label: t('cardPending'),
            value: show(counts.pending),
            hint: counts.pending > 0 ? '→ ' + t('tabBrowse') : '',
            tone: counts.pending > 0 ? 'warn' : undefined,
          }),
          h(StatCard, {
            label: t('cardAudit'),
            value: counts.audit === null || counts.audit === undefined ? '—' : counts.audit,
            // 副文案用短句：卡片宽度只有五分之一，长句会被省略号吃掉（2026-11-01 test 截图）
            hint:
              counts.auditLast7d === null || counts.auditLast7d === undefined
                ? t('cardAuditNA')
                : `${t('cardAudit7d')} ${counts.auditLast7d}`,
            tone: counts.audit === null || counts.audit === undefined ? 'idle' : undefined,
          }),
        ),

        // 第二排：记忆后端（主位）+ 心情（右栏小卡）
        h('div', { style: S.splitRow },
          h('div', { style: S.splitMain },
            h('div', { style: { ...S.card, flex: 1, minWidth: 0 } },
              h('div', { style: S.sectionHead },
                h('span', { style: S.sectionTitle }, t('backendTitle')),
                h('span', { style: S.pill(data.es.reachable ? 'ok' : 'warn') },
                  data.es.reachable ? t('esOk') : t('esDown')),
              ),
              h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
                // 三个索引各占一行：挤成「a / b / c」一条长串既读不出归属，也把卡片撑得很空
                h('div', { style: { display: 'flex', gap: 10, alignItems: 'flex-start' } },
                  h('span', { style: { ...S.muted, fontSize: 12, width: 56, flex: 'none', lineHeight: '20px' } }, t('indexNames')),
                  h('div', { style: { display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 } },
                    [
                      [t('cardPersonal'), data.config.indexes.personal],
                      [t('cardTeam'), data.config.indexes.team],
                      [t('cardDocs'), data.config.indexes.docs],
                    ].map(([scope, name]) =>
                      h('div', { key: name, style: { display: 'flex', gap: 8, alignItems: 'baseline', minWidth: 0 } },
                        h('span', { style: { ...S.muted, fontSize: 11.5, width: 56, flex: 'none' } }, scope),
                        h('span', { style: { ...S.mono, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, name),
                      ),
                    ),
                  ),
                ),
                h('div', { style: { display: 'flex', gap: 10, alignItems: 'baseline', flexWrap: 'wrap' } },
                  h('span', { style: { ...S.muted, fontSize: 12, width: 56, flex: 'none' } }, t('backendUrl')),
                  h('span', { style: S.mono, children: data.config.url }),
                ),
              ),
              data.es.reachable ? null : h('p', { style: { ...S.err, marginTop: 8 } }, data.es.error),
            ),
          ),
          h('div', { style: S.splitSide }, MoodCard({ mood, t })),
        ),

        // 存储域：三个索引并列
        h('div', { style: { ...S.card, marginBottom: 12 } },
          h('div', { style: S.sectionHead },
            h('span', { style: S.sectionTitle }, t('storageTitle')),
            h('span', { style: { ...S.muted, fontSize: 12 } }, t('backendScope')),
          ),
          h('div', { style: S.storeGrid },
            storeCells.map((cell) =>
              h('div', { key: cell.index, style: S.storeCell },
                h('div', { style: S.storeHead },
                  h('span', { style: S.dot() }),
                  h('span', { style: { ...S.muted, fontSize: 12 } }, cell.name),
                ),
                h('div', { style: { fontSize: 18, fontWeight: 600, lineHeight: 1.3 } }, cell.value),
                cell.hint ? h('div', { style: { ...S.muted, fontSize: 11 } }, cell.hint) : null,
                h('div', { style: { ...S.mono, ...S.muted, marginTop: 6, fontSize: 11 } }, cell.index),
              ),
            ),
          ),
        ),

        // 最近更新
        h('div', { style: S.card },
          h('div', { style: S.sectionHead },
            h('span', { style: S.sectionTitle }, t('recent')),
            h('button', { type: 'button', style: S.btn, onClick: onOpenBrowse }, `${t('tabBrowse')} →`),
          ),
          data.recent.length === 0
            ? h('p', { style: S.muted }, t('empty'))
            : data.recent.map((row) =>
                h('div', {
                  key: `${row.scope}:${row.id}`,
                  style: {
                    display: 'flex',
                    gap: 10,
                    alignItems: 'baseline',
                    padding: '7px 0',
                    borderTop: '1px solid var(--dsw-alias-border-l1)',
                  },
                },
                  h('span', { style: S.pill('') }, row.scope === 'team' ? t('scopeTeam') : t('scopePersonal')),
                  h('span', { style: { flex: 1, minWidth: 0, fontSize: 12.5, color: 'var(--dsw-alias-label-primary)' } },
                    row.content.length > 96 ? `${row.content.slice(0, 96)}…` : row.content),
                  h('span', { style: { ...S.mono, ...S.muted, flex: 'none' } }, shortTime(row.updatedAt)),
                ),
              ),
        ),
      )

    }

    /**
     * 命中片段：把 ES highlight 里的哨兵字符（\u0001 … \u0002）渲染成高亮词。
     *
     * 为什么不用 ES 自带的 `<mark>`：那是把正文当 HTML 插进页面，记忆内容里
     * 什么字符都可能有。这里只认两个哨兵，其余一律按文本节点渲染。
     */
    function HighlightText({ text, style }) {
      const parts = []
      const pattern = /\u0001([\s\S]*?)\u0002/g
      let last = 0
      let match
      while ((match = pattern.exec(text)) !== null) {
        if (match.index > last) parts.push({ text: text.slice(last, match.index), mark: false })
        parts.push({ text: match[1], mark: true })
        last = match.index + match[0].length
      }
      if (last < text.length) parts.push({ text: text.slice(last), mark: false })
      return h('span', { style },
        parts.map((part, index) =>
          part.mark
            ? h('mark', {
                key: index,
                style: {
                  background: 'var(--dsw-alias-state-business-primary, #6b8cff)',
                  color: '#fff',
                  padding: '0 2px',
                  borderRadius: 3,
                },
              }, part.text)
            : h('span', { key: index }, part.text),
        ),
      )
    }

    // ── 星图（阶段 8 第六个页签）──────────────────────────────────────────

    /** 领域 → 颜色：同一个领域同一个色，图例与节点用它认亲。 */
    // 星等色：抄的是参考图那种亮色（青绿/暖金/蓝/紫/粉/橙），不是暗色图表色
    const GRAPH_PALETTE = [
      '#96beff', '#82e6c8', '#ffd28c', '#c0a5ff',
      '#ffa0d2', '#ffcd78', '#7fd8e0', '#ffb08a',
    ]
    function colorOfDomain(domain, clusters, palette = GRAPH_PALETTE) {
      const index = clusters.findIndex((cluster) => cluster.domain === domain)
      return palette[(index < 0 ? 0 : index) % palette.length]
    }

    /** FNV-1a：给节点算一个 0~1 的稳定伪随机数，用于位置抖动（同一 id 永远同一个值）。 */
    function hashUnit(text) {
      let hash = 2166136261
      for (let i = 0; i < text.length; i += 1) {
        hash ^= text.charCodeAt(i)
        hash = Math.imul(hash, 16777619)
      }
      return (hash >>> 0) / 4294967295
    }

    /** 旋臂参数：布局与背景旋臂共用同一条曲线，节点才会真的"贴"在臂上 */
    const GALAXY_ARMS = 3
    // 2026-12-02 用户反馈「星点太居中密集，应该往外扩散」：
    // 盘心半径 90 → 140（内圈留空），外缘不动（半径会被归一化，改它只改比例不改版式）。
    const GALAXY_R0 = 155 // 盘心半径
    const GALAXY_R1 = 520 // 盘面外缘

    /** 第 arm 条臂在半径 r 处的角度（对数螺旋，越往外臂越"甩"开） */
    function galaxyArmAngle(arm, r) {
      return (arm / GALAXY_ARMS) * Math.PI * 2 - 2.6 * Math.log(r / 420 + 1)
    }

    /**
     * 星尘：纯装饰的微点，不参与交互、不对应任何记忆。
     *
     * 参考图之所以"协调"，很大原因是它有几万条消息铺成的小点当底噪；
     * 我们只有 268 个节点，光靠节点铺不出密度层次，就补一层确定性的星尘。
     */
    const DUST_TONES = ['rgba(200,220,255,1)', 'rgba(160,230,220,1)', 'rgba(255,224,190,1)', 'rgba(212,192,255,1)']
    const GALAXY_DUST = []
    function galaxyDust(count) {
      if (GALAXY_DUST.length === count) return GALAXY_DUST
      GALAXY_DUST.length = 0
      for (let i = 0; i < count; i += 1) {
        const t = (i + 0.5) / count
        const reach = GALAXY_R1 * (0.78 + hashUnit(`dust-r-${i}`) * 0.8)
        const r = Math.max(GALAXY_R0 * 0.62, GALAXY_R0 * 0.7 + Math.pow(t, 0.4) * reach)
        const free = hashUnit(`dust-a-${i}`) * Math.PI * 2
        const pull = Math.pow(hashUnit(`dust-p-${i}`), 2.1) * 0.9
        const arm = Math.floor(hashUnit(`dust-arm-${i}`) * GALAXY_ARMS) % GALAXY_ARMS
        const theta = free + wrapAngle(galaxyArmAngle(arm, r) - free) * pull
        GALAXY_DUST.push({
          x: Math.cos(theta) * r,
          y: (hashUnit(`dust-y-${i}`) - 0.5) * 46,
          z: Math.sin(theta) * r,
          size: 0.6 + hashUnit(`dust-s-${i}`) * 1.4,
          alpha: 0.12 + hashUnit(`dust-b-${i}`) * 0.38,
          seed: hashUnit(`dust-intro-${i}`), // 开场逐个点亮用的稳定延迟
          tone: DUST_TONES[Math.floor(hashUnit(`dust-c-${i}`) * DUST_TONES.length) % DUST_TONES.length],
        })
      }
      return GALAXY_DUST
    }

    /** 角度差归一到 [-π, π]：两角之间走"近的那一侧" */
    function wrapAngle(angle) {
      const ring = Math.PI * 2
      let value = angle % ring
      if (value > Math.PI) value -= ring
      if (value < -Math.PI) value += ring
      return value
    }

    /**
     * 银河盘布局（世界坐标 3D，确定性）。
     *
     * 节点**沿旋臂铺开**，不是摊成一个圆饼：每条臂按 domain 分段落，
     * 同一领域成片、相邻领域首尾相接，整体顺着 `galaxyArmAngle` 的曲线走。
     *
     *  · 臂内位置 `t ∈ [0,1]`：半径 R0→R1，`t^0.85` 让内圈稍密；
     *  · 臂宽随半径变大（外圈更蓬松），径向偏移用节点 id 哈希抖动；
     *  · 角度再加一点抖动，臂才不会像画出来的细线；
     *  · y 轴给厚度，中心厚、外缘薄；
     *  · 最大连通分量之外的碎点（孤点）放到盘外的"晕"里。
     *
     * 全程用排序 + 哈希，所以同一份数据每次都是同一张盘。
     */
    function layoutGalaxy(graph) {
      const positions = new Map()
      const nodes = graph.nodes
      if (nodes.length === 0) return { positions, radius: 0 }

      const adj = new Map()
      for (const node of nodes) adj.set(node.id, [])
      for (const edge of graph.edges) {
        adj.get(edge.source)?.push(edge.target)
        adj.get(edge.target)?.push(edge.source)
      }
      for (const list of adj.values()) list.sort()

      const seen = new Set()
      const components = []
      for (const node of nodes) {
        if (seen.has(node.id)) continue
        const queue = [node.id]
        seen.add(node.id)
        const members = []
        while (queue.length > 0) {
          const id = queue.shift()
          members.push(id)
          for (const next of adj.get(id) ?? []) {
            if (seen.has(next)) continue
            seen.add(next)
            queue.push(next)
          }
        }
        components.push(members)
      }
      components.sort((a, b) => b.length - a.length || (a[0] < b[0] ? -1 : 1))

      const byId = new Map(nodes.map((node) => [node.id, node]))
      const GOLDEN = Math.PI * (3 - Math.sqrt(5))

      // ── 主盘：最大连通分量沿三条臂铺开 ──────────────────────────────
      const core = components[0]
      const byDomain = new Map()
      for (const id of core) {
        const domain = byId.get(id)?.domain ?? 'general'
        if (!byDomain.has(domain)) byDomain.set(domain, [])
        byDomain.get(domain).push(id)
      }
      // domain 按大小降序、同大小按名字，保证每次分组一致
      const domains = [...byDomain.entries()].sort((a, b) => b[1].length - a[1].length || (a[0] < b[0] ? -1 : 1))
      const domainIndex = new Map(domains.map(([domain], index) => [domain, index]))
      const domainSize = new Map(domains.map(([domain, ids]) => [domain, ids.length]))
      // 一个 domain 就占了小半张图时，不能整条臂都给它——否则三条臂里只有一条有东西。
      // 超过这个比例就按 id 哈希打散到各臂，保证每条臂的星量接近。
      const heavy = core.length * 0.22

      // 核球：度数最高的一小撮压在盘心，给整张图一个"亮核"
      const degreeOf = (id) => byId.get(id)?.degree ?? 0
      const corePick = core.slice().sort((a, b) => degreeOf(b) - degreeOf(a) || (a < b ? -1 : 1))
        .slice(0, Math.max(3, Math.round(core.length * 0.035)))
      const coreSet = new Set(corePick)
      corePick.forEach((id, k) => {
        const rr = Math.sqrt((k + 0.5) / corePick.length) * GALAXY_R0 * 0.45
        const theta = k * Math.PI * (3 - Math.sqrt(5))
        positions.set(id, {
          x: Math.cos(theta) * rr,
          y: (hashUnit(id + '#y') - 0.5) * 92,
          z: Math.sin(theta) * rr,
        })
      })

      const armBuckets = Array.from({ length: GALAXY_ARMS }, () => [])
      for (const id of core) {
        if (coreSet.has(id)) continue
        const domain = byId.get(id)?.domain ?? 'general'
        const size = domainSize.get(domain) ?? 0
        const arm = size > heavy
          ? Math.floor(hashUnit(id + '#arm') * GALAXY_ARMS) % GALAXY_ARMS
          : (domainIndex.get(domain) ?? 0) % GALAXY_ARMS
        armBuckets[arm].push(id)
      }

      armBuckets.forEach((ids, arm) => {
        // 臂内按度数降序：hub 靠近盘心，叶子甩到盘的外段
        const ordered = ids.slice().sort((a, b) => {
          const da = byId.get(a)?.degree ?? 0
          const db = byId.get(b)?.degree ?? 0
          return db - da || (a < b ? -1 : 1)
        })
        const total = ordered.length
        ordered.forEach((id, k) => {
          const t = (k + 0.5) / Math.max(1, total)
          // 半径按面积均匀（sqrt），再给 ±17% 抖动——星点应该铺满盘面，不是排在一条弧上
          // 指数 0.36：比面积均匀的 0.5 明显偏外（用户要求「再扩散一点」后从 0.44 再降）
          const radial = Math.pow(t, 0.38)
          const baseR = GALAXY_R0 + radial * (GALAXY_R1 - GALAXY_R0)
          const r = Math.max(GALAXY_R0 * 0.5, baseR * (0.84 + hashUnit(id + '#r') * 0.34))
          // 自由角度：整张盘铺开
          const free = k * Math.PI * (3 - Math.sqrt(5)) + hashUnit(id + '#a') * Math.PI * 2
          // 朝所属臂拉：pull 用高次幂压小，多数节点保持散开，只有少数贴到臂上。
          // 这样臂是"统计上更密"，而不是一条珠子串。
          const pull = Math.pow(hashUnit(id + '#pull'), 2.6) * 0.92
          const target = galaxyArmAngle(arm, r)
          const theta = free + wrapAngle(target - free) * pull
          positions.set(id, {
            x: Math.cos(theta) * r,
            // 中心厚、外缘薄：给出"盘"的轮廓
            y: (hashUnit(id + '#y') - 0.5) * 66 * (1 - radial * 0.55),
            z: Math.sin(theta) * r,
          })
        })
      })

      // ── 晕：主盘之外的碎点，散在盘外一圈 ───────────────────────────
      let haloR = GALAXY_R1 + 70
      components.slice(1).forEach((members, index) => {
        const angle = index * GOLDEN + hashUnit(members[0]) * 0.6
        const dist = GALAXY_R1 + 60 + (index % 4) * 46
        const cx = Math.cos(angle) * dist
        const cz = Math.sin(angle) * dist
        members.forEach((id, k) => {
          const rr = members.length > 1 ? Math.sqrt((k + 0.5) / members.length) * 26 : 0
          const theta = k * GOLDEN
          positions.set(id, {
            x: cx + Math.cos(theta) * rr,
            y: (hashUnit(id + '#y') - 0.5) * 24,
            z: cz + Math.sin(theta) * rr,
          })
        })
        haloR = Math.max(haloR, dist + 30)
      })

      return { positions, radius: haloR }
    }

    /**
     * 双盘布局（2026-11-02）：个人库与团队库之间没有跨库边，天然是两个连通分量。
     *
     * 旧版把「最大的连通分量」当主盘、其余塞进盘外的晕里，于是团队库那 142 个点
     * 被压成一个半径 26 的小球（截图右下角那团）。这里改成两边各画一张盘，
     * 并给出盘心与半径，供绘制时标「个人 · N / 团队 · N」。
     *
     * 只在一张图上同时有两种来源时启用；单库视图仍然走单盘布局。
     *
     * `layoutOf` 是 2026-11-18 加的参数：三种星图皮肤各有自己的单盘布局
     * （银河 / 无限 / 神经），双盘在这里统一处理"各画一张盘 + 左右摆开"，
     * 皮肤只需要提供单盘布局函数，不用各写一遍双盘。
     */
    function layoutDualDisk(graph, layoutOf = layoutGalaxy, gap = 90, targetR = 560) {
      const personal = graph.nodes.filter((node) => node.scope !== 'team')
      const team = graph.nodes.filter((node) => node.scope === 'team')
      if (personal.length === 0 || team.length === 0) {
        return { ...layoutOf(graph), disks: [] }
      }
      const pSet = new Set(personal.map((node) => node.id))
      const tSet = new Set(team.map((node) => node.id))
      const edgesOf = (keep) => graph.edges.filter((edge) => keep.has(edge.source) && keep.has(edge.target))
      const pLayout = layoutOf({ ...graph, nodes: personal, edges: edgesOf(pSet) })
      const tLayout = layoutOf({ ...graph, nodes: team, edges: edgesOf(tSet) })

      // 两张盘按 sqrt(节点数) 定比例：密度接近，才不会一大一小
      const bigger = Math.max(personal.length, team.length)
      const scaleFor = (layout, count) => {
        const target = targetR * Math.sqrt(count / bigger)
        return layout.radius > 0 ? Math.max(0.3, target / layout.radius) : 1
      }
      const sp = scaleFor(pLayout, personal.length)
      const st = scaleFor(tLayout, team.length)
      const rP = pLayout.radius * sp
      const rT = tLayout.radius * st
      const cxP = -(rP + gap)
      const cxT = rT + gap

      const positions = new Map()
      // 旋转中心跟着节点一起搬：神经的簇心必须跟着盘平移（各转各的）；
      // 无限的 8 字整幅绕全局中心公转，中心不动，双盘看起来像双星绕质心。
      const spin = new Map()
      const place = (layout, scale, cx) => {
        for (const [id, pos] of layout.positions) {
          positions.set(id, { x: cx + pos.x * scale, y: pos.y * scale, z: pos.z * scale })
        }
        const mapped = new Map()
        for (const [id, center] of layout.spin ?? []) {
          let next = mapped.get(center)
          if (next === undefined) {
            // 两张盘各自绕自己的中心转（神经的簇、无限的 8 字都一样）。
            // 若让双盘绕全局中心公转，星尘与曲线就得跟着做公转，代价大且容易错位；
            // 各自自转在观感上更稳，也符合"每张盘是一个完整图案"的读法。
            next = { ...center, cx: cx + center.cx * scale, cz: center.cz * scale }
            mapped.set(center, next)
          }
          spin.set(id, next)
        }
      }
      place(pLayout, sp, cxP)
      place(tLayout, st, cxT)

      return {
        positions,
        spin,
        radius: Math.max(Math.abs(cxP) + rP, cxT + rT),
        disks: [
          { scope: 'personal', labelKey: 'scopePersonal', count: personal.length, x: cxP, z: 0, r: rP },
          { scope: 'team', labelKey: 'scopeTeam', count: team.length, x: cxT, z: 0, r: rT },
        ],
      }
    }

    /**
     * 取以 `centerId` 为中心、`depth` 跳以内的子图。
     *
     * 用已取到的全局图算，不再打接口：图里已经有 300 个节点和它们的边，
     * 两跳足够看清「这条记忆挨着谁」。缺点是邻居若不在 top-300 里会缺——
     * 所以界面上会标明这是「当前视图内的两跳」。
     */
    function subgraphOf(graph, centerId, depth) {
      const adj = new Map()
      for (const node of graph.nodes) adj.set(node.id, [])
      for (const edge of graph.edges) {
        adj.get(edge.source)?.push(edge.target)
        adj.get(edge.target)?.push(edge.source)
      }
      const level = new Map([[centerId, 0]])
      const queue = [centerId]
      while (queue.length > 0) {
        const id = queue.shift()
        const d = level.get(id)
        if (d >= depth) continue
        for (const next of adj.get(id) ?? []) {
          if (level.has(next)) continue
          level.set(next, d + 1)
          queue.push(next)
        }
      }
      const nodes = graph.nodes.filter((node) => level.has(node.id))
      const edges = graph.edges.filter((edge) => level.has(edge.source) && level.has(edge.target))
      return {
        nodes,
        edges,
        clusters: graph.clusters.filter((cluster) => nodes.some((node) => node.domain === cluster.domain)),
        stats: graph.stats,
        level,
      }
    }

    /**
     * 聚焦布局：中心节点在原点，1 跳 / 2 跳各一层球壳。
     *
     * 用球面均匀分布（黄金角 + 余弦分层）而不是同心环：3D 视线下
     * 同心环转起来会像两个亮圈套在一起，球壳看起来才像"周围一圈邻居"。
     */
    function layoutFocusGalaxy(subgraph) {
      const positions = new Map()
      const rings = new Map()
      for (const node of subgraph.nodes) {
        const d = subgraph.level.get(node.id) ?? 0
        if (!rings.has(d)) rings.set(d, [])
        rings.get(d).push(node.id)
      }
      const GOLDEN = Math.PI * (3 - Math.sqrt(5))
      const SHELL = [0, 250, 490]
      for (const [d, ids] of rings) {
        ids.sort()
        if (d === 0) {
          positions.set(ids[0], { x: 0, y: 0, z: 0 })
          continue
        }
        const radius = SHELL[Math.min(d, SHELL.length - 1)]
        const count = ids.length
        ids.forEach((id, i) => {
          const v = count === 1 ? 0 : 1 - (i / (count - 1)) * 2
          const ring = Math.sqrt(Math.max(0, 1 - v * v))
          const theta = i * GOLDEN + d * 0.7
          const jitter = 0.86 + hashUnit(id) * 0.28
          positions.set(id, {
            x: Math.cos(theta) * ring * radius * jitter,
            y: v * radius * 0.7 * jitter,
            z: Math.sin(theta) * ring * radius * jitter,
          })
        })
      }
      return { positions, radius: 540 }
    }

    /**
     * 银河皮肤铺满画布时留的边距（2026-11-26）。
     *
     * 横向留 6%（左上角还要浮工具条、右下角有版本水印），纵向留 8%。
     * 太满会顶到浮层，太松就白占地方——用户要的正是"别浪费放大后的画布"。
     */
    const GALAXY_FIT_MARGIN = { x: 0.03, y: 0.04 }

    /**
     * 银河皮肤的「铺满画布」缩放倍率（2026-11-26）。
     *
     * 旧做法是 `min(width, height) / 900` 的死常数：它不知道布局实际有多大，
     * 于是单盘只能吃到画布纵向的四成，双盘那两个盘心跨 2400 世界单位的宽度
     * 必然被切出画面（截图里「团队 · 472」标签落在盘外空白处就是这个）。
     * 这里把布局里的点按机位投一遍、量出屏幕外接框，再反推倍率：
     * 画布变大就自动放大，双盘自动缩到能完整装下。
     *
     * 用**实际星点**而不是布局给的理论半径：旋臂是散着铺的，理论半径顶点
     * 往往没有星落在正 x 方向上，量出来会比实际占位大 8% 左右（实测）。
     * 取对称半宽（`max(|左|, |右|)`）而不是真包围盒的中点：拖动相机时构图
     * 不会左右漂，代价只是构图偏一点时会浪费几个像素。
     *
     * 用**预设机位**而不是用户手上那份：拖动改 yaw/pitch、滚轮改 dist，
     * 倍率若跟着它们走，转一圈盘会自己忽大忽小。
     */
    function galaxyFitUnit(layout, cam, width, height) {
      const cy = Math.cos(cam.yaw)
      const sy = Math.sin(cam.yaw)
      const cp = Math.cos(cam.pitch)
      const sp = Math.sin(cam.pitch)
      // unit = 1 时的屏幕半宽/半高（含透视的近大远小）
      let halfX = 0
      let halfY = 0
      for (const pos of layout.positions.values()) {
        const x1 = pos.x * cy - pos.z * sy
        const z1 = pos.x * sy + pos.z * cy
        const y2 = pos.y * cp - z1 * sp
        const z2 = pos.y * sp + z1 * cp
        const persp = cam.focal / Math.max(120, cam.focal + z2 + cam.dist * 0.35)
        const ax = Math.abs(x1 * persp)
        const ay = Math.abs(y2 * persp)
        if (ax > halfX) halfX = ax
        if (ay > halfY) halfY = ay
      }
      // 布局还没算出来 / 空图时退回旧口径，别让首帧拿不到倍率
      if (!(halfX > 0) || !(halfY > 0)) return Math.min(width, height) / 900
      return Math.min(
        (width * (1 - GALAXY_FIT_MARGIN.x)) / 2 / halfX,
        (height * (1 - GALAXY_FIT_MARGIN.y)) / 2 / halfY,
      )
    }

    // ── 无限版布局（2026-11-18）────────────────────────────────────────────

    /**
     * 双纽线参数：横向 8 字（Gerono 双纽线），画在 **XY 平面**上。
     *
     * x = A·cos t，y = B·sin t·cos t，t ∈ [0, 2π) 走完一圈正好画完两瓣。
     * 放在 XY 而不是 XZ 是刻意的：屏幕上 x 是横、y 是竖，这样两瓣是**左右**排，
     * 才是 ∞ 的形；放到 XZ 会被俯角压成上下两瓣的竖 8。
     * 选 Gerono 而不是伯努利双纽线：这里只要"8 字"的形，它的曲率更均匀，
     * 星点铺上去不会在两瓣根部挤成一坨。
     */
    const INFINITY_A = 470 // 横向半径：两瓣最远处
    const INFINITY_B = 110 // 纵向振幅：按背景光带的扁度定（472×142 像素），太高会盖住人物
    // 两瓣的深度差：正瓣在 z>0、负瓣在 z<0，中心自交点因此**前后分开**。
    // 两个分支叠在同一个 z 上时，拖动相机只会看到一团糊；分开之后才有交叉的层次感。
    const INFINITY_DEPTH = 120
    // 两瓣的上下错位：让自交点在画面上也不是同一个点，而是像两个椭圆环错开交叉。
    // 这是"相交处隔远一点"的落点——单靠深度差，正视角下两个交点仍然重叠。
    const INFINITY_SEP = 35

    /**
     * 背景立绘里那条彩虹光带的位置（2026-11-18 用 2x 网格图量的）。
     *
     * 用户要的是"手托着星环"：我们画的 8 字必须和图上那条光带**重合**，
     * 所以把光带的像素包围盒换算成世界坐标，让星环中心落在光带中心、
     * 星环宽度等于光带宽度。之后无论怎么缩放，两者始终贴在一起。
     *
     *  · cx/cy = 光带中心在原图的像素坐标
     *  · w     = 光带宽度（像素），用来定"世界单位/像素"的比例
     */
    const INFINITY_IMAGE = {
      width: 1536,
      height: 1024,
      bandCx: 796,
      bandCy: 836,
      bandW: 472,
    }


    /**
     * 无限皮肤的平面相机：世界坐标 → 屏幕只做「缩放 + 平移」，不走 3D 透视。
     *
     * 为什么这里必须放弃 3D：背景立绘是屏幕空间的图片，3D 相机一推近，
     * 星点放大、图片不动，两者立刻错位；而且透视会让左右两瓣一大一小
     * （2026-11-18 用户反馈的正是这两点）。平面变换下图片和星点共用同一个
     * zoom，永远对齐，且天然左右对称。
     */
    /**
     * 星环的初始落点：背景固定（contain 完整显示、不随拖动移动），
     * 这里只给一个屏幕偏移，让默认机位下星环正好压在背景光带上。
     *
     * 拖动/滚轮走的是 3D 相机（和银河版一模一样的环绕手感），所以旋转之后星环会离开光带——
     * 这是"能像星系那样转"的代价，用户要的就是这个自由。
     */
    /**
     * 无限皮肤的立绘摆放：contain 完整显示（2026-11-27 试验）。
     *
     * 旧做法是 cover 铺满：立绘是 1.5 的比例、画布普遍更宽（约 1.8），
     * 上下会被切掉约 8%，角色的手和裙摆正好落在切口外。
     * 改成 contain 之后整张立绘完整可见，左右多出来的部分由模糊底补上。
     */
    function infinityFit(width, height) {
      const scale = Math.min(width / INFINITY_IMAGE.width, height / INFINITY_IMAGE.height)
      return {
        scale,
        imgLeft: (width - INFINITY_IMAGE.width * scale) / 2,
        imgTop: (height - INFINITY_IMAGE.height * scale) / 2,
      }
    }

    function fitInfinityPlane(width, height) {
      const fit = infinityFit(width, height)
      return {
        offsetX: fit.imgLeft + INFINITY_IMAGE.bandCx * fit.scale - width / 2,
        offsetY: fit.imgTop + INFINITY_IMAGE.bandCy * fit.scale - height / 2 + INFINITY_RING_DROP,
      }
    }

    /**
     * 星环初始位置相对背景光带中心的**屏幕像素**偏移（y 向下为正）。
     *
     * 背景铺满画布且固定不动；星环有自己的缩放与位置，可以拖、可以缩。
     * 这个值只决定"进页面时星环落在光带上偏哪一点"，拖动之后就不再参与。
     */
    const INFINITY_RING_DROP = -12


    function infinityPoint(t) {
      return {
        x: INFINITY_A * Math.cos(t),
        y: INFINITY_B * Math.sin(t) * Math.cos(t),
      }
    }

    /** 双纽线在 t 处的单位法向（切线旋转 90°）：节点沿法向抖出去，才不会排成一条绳子 */
    function infinityNormal(t) {
      // dP/dt = (-A·sin t, B·cos 2t)；法向 = (B·cos 2t, -A·sin t) 归一化
      const nx = INFINITY_B * Math.cos(2 * t)
      const ny = -INFINITY_A * Math.sin(t)
      const len = Math.hypot(nx, ny) || 1
      return { x: nx / len, y: ny / len }
    }

    /**
     * 无限布局（2026-11-18）：星点沿双纽线铺开，整体随相机 yaw 在水平面上转。
     *
     * 与银河的区别是"骨架"：银河靠 domain 轮转分配三条旋臂，这里只有**一条闭合曲线**，
     * 所以 domain 按数量降序沿 t 分段——同一领域占一段连续弧，相邻领域首尾相接，
     * 整条 8 字上因此能看出"哪一段是谁"。
     *
     *  · 段内 t 均匀 + id 哈希抖动：星点自然铺开，不排队；
     *  · 法向抖动幅度跟 domain 占比走：大团更蓬松，小团贴线；
     *  · 孤点（degree=0）不挂在曲线上，撒到外圈晕里——它们跟谁都没关系，贴线反而误读。
     */
    function layoutInfinity(graph) {
      const positions = new Map()
      // 曲线上的节点不绕中心转，而是**沿曲线流**：每个节点记一个固定的曲线参数 t0，
      // 绘制时用 t0 + 进度 求位置。整条 8 字因此像一笔写到底、写完再从头写——
      // 星点之间的相对间距不变，看上去就是一串光在描这个 8 字。
      // positions 里仍存一份静态坐标：导出、聚焦、首帧都靠它，缺了会白屏。
      const flow = new Map()
      // 孤点不在曲线上，单独绕中心慢慢公转（静止的孤点挂在流动的图案旁边像贴纸）
      const spin = new Map()
      const center = { cx: 0, cy: 0, cz: 0, plane: 'xy', phase: 0 }
      const nodes = graph.nodes
      if (nodes.length === 0) return { positions, radius: 0, flow, spin }

      /** 一组节点铺在一段曲线参数区间里：组内按 domain 分段，段内按 id 排序后均匀落点 */
      const placeOnCurve = (list, tStart, tEnd) => {
        if (list.length === 0) return
        const byDomain = new Map()
        for (const node of list) {
          if (!byDomain.has(node.domain)) byDomain.set(node.domain, [])
          byDomain.get(node.domain).push(node)
        }
        const groups = [...byDomain.entries()].sort((a, b) => b[1].length - a[1].length || (a[0] < b[0] ? -1 : 1))
        const total = list.length
        const totalSpan = tEnd - tStart
        let cursor = tStart
        for (const [, group] of groups) {
          const share = group.length / total
          const span = share * totalSpan
          group.sort((a, b) => (a.id < b.id ? -1 : 1))
          group.forEach((node, index) => {
            const local = (index + 0.5) / group.length
            const t = cursor + (local + (hashUnit(node.id + '#t') - 0.5) * 0.6 / Math.max(1, group.length)) * span
            const point = infinityPoint(t)
            const normal = infinityNormal(t)
            // 法向抖动：大团略宽（最多 ±66），小团贴线（±12）——
            // 参考图里星点基本贴着环走，晕交给星尘去铺，节点散太开就不成"环"了
            const swing = (12 + share * 54) * (0.3 + hashUnit(node.id + '#w') * 0.7)
            const offset = (hashUnit(node.id + '#r') - 0.5) * 2 * swing
            // z 分两层：sin(t) 在 [0,π) 为正、[π,2π) 为负，两瓣一前一后；
            // 再叠一点哈希抖动，同一瓣里也有薄厚。这个深度会在流动时随 t 变化，
            // 所以存的是"抖动"，层深在绘制时按当前 t 现算。
            const zJitter = (hashUnit(node.id + '#z') - 0.5) * 34
            positions.set(node.id, {
              x: point.x + normal.x * offset,
              y: point.y + normal.y * offset + INFINITY_SEP * Math.sin(t),
              z: INFINITY_DEPTH * Math.sin(t) + zJitter,
            })
            flow.set(node.id, { t, offset, zJitter })
          })
          cursor += span
        }
      }

      // 孤点先挑出来：它们不参与曲线分段，否则会挤在段尾
      const orphans = []
      const personal = []
      const team = []
      for (const node of nodes) {
        if (node.degree === 0) orphans.push(node)
        else if (node.scope === 'team') team.push(node)
        else personal.push(node)
      }

      // 「全部」不切成两张盘：一条 8 字，左瓣个人、右瓣团队。
      // 双盘会把图案推到画面外、还会把 flow 丢掉（2026-11-18 用户截图里就是两个半环、还是静态的）。
      if (personal.length > 0 && team.length > 0) {
        // x = A·cos t：t 从 π/2 到 3π/2 走左瓣，3π/2 到 5π/2 走右瓣
        placeOnCurve(personal, Math.PI / 2, Math.PI * 1.5)
        placeOnCurve(team, Math.PI * 1.5, Math.PI * 2.5)
      } else {
        placeOnCurve([...personal, ...team], 0, Math.PI * 2)
      }

      // 孤点：外圈晕，半径比曲线最大伸展再加一档
      const haloR = INFINITY_A + 90
      orphans.forEach((node, index) => {
        const count = orphans.length || 1
        const angle = (index / count) * Math.PI * 2 + hashUnit(node.id + '#o') * 0.6
        const r = haloR + hashUnit(node.id + '#or') * 120
        positions.set(node.id, {
          x: Math.cos(angle) * r,
          y: Math.sin(angle) * r * 0.7,
          z: (hashUnit(node.id + '#oy') - 0.5) * 46,
        })
        spin.set(node.id, center)
      })

      return { positions, radius: haloR + 150, flow, spin }
    }

    // ── 小鸽子版布局（2026-11-21）────────────────────────────────────────────

    const DOVE_TAU = Math.PI * 2
    /** 每圈的基础速度倍率：内圈快、外圈慢，转起来才有差速 */
    const DOVE_SPEED = [1.35, 1.12, 0.94, 0.78]

    /**
     * 椭圆轨道上参数 t 处的点与法向。
     *
     * t 是**参数角**不是极角：x = a·cos t, y = b·sin t，再旋转 phi。
     * 返回的 c/s 是法向（切线转 90°）——星点的"分散"要沿法向推，
     * 顺着轨迹方向推只会滑成一条线。
     */
    function doveTrackPoint(k, t) {
      const o = DOVE_ELLIPSES[k]
      const ct = Math.cos(t)
      const st = Math.sin(t)
      const x0 = o.a * ct
      const y0 = o.b * st
      // 切线方向 → 法向
      const dx = -o.a * st * o.cos - o.b * ct * o.sin
      const dy = -o.a * st * o.sin + o.b * ct * o.cos
      const len = Math.hypot(dx, dy) || 1
      return {
        x: o.cx + x0 * o.cos - y0 * o.sin,
        y: o.cy + x0 * o.sin + y0 * o.cos,
        // 法向（c/s）：星点的"散开"往这里推
        c: -dy / len,
        s: dx / len,
        // 切向（tx/ty）：沿轨道方向再抖一下，星点才不会排成一条线
        tx: dx / len,
        ty: dy / len,
      }
    }

    /**
     * 遮挡程度：0 可以画 / 1 贴着人物边缘（半透明）/ 2 在人物里（不画）。
     *
     * 布局阶段已经避开了人物，但**星点是在转的**——静态角度避开不等于转起来也避开，
     * 实测 t=80s 时有一串星点正从头发上飘过。所以每帧要再挡一次：
     * 直接消失太硬，边缘那一格给半透明，星点绕到人物后面就是"淡出 → 淡入"。
     */
    function doveOcclusion(x, y) {
      if (!(x >= 0 && y >= 0 && x < DOVE_DESIGN.w && y < DOVE_DESIGN.h)) return 2
      const gx = Math.floor((x / DOVE_DESIGN.w) * DOVE_PERSON_W)
      const gy = Math.floor((y / DOVE_DESIGN.h) * DOVE_PERSON_H)
      const row = DOVE_PERSON[gy]
      if (row === undefined) return 2
      if (row.charAt(gx) === '1') return 2
      for (let dy = -1; dy <= 1; dy += 1) {
        const near = DOVE_PERSON[gy + dy]
        if (near === undefined) continue
        for (let dx = -1; dx <= 1; dx += 1) {
          if (near.charAt(dx + gx) === '1') return 1
        }
      }
      return 0
    }

    /** 是否落在画布内（布局只关心这个：出界的星点永远看不到） */
    function doveInCanvas(x, y) {
      return x >= 0 && y >= 0 && x < DOVE_DESIGN.w && y < DOVE_DESIGN.h
    }

    /** 这个设计坐标能不能落点：踩到人物遮罩或跑出画布都算不行 */
    function doveBlocked(x, y) {
      return doveOcclusion(x, y) !== 0
    }

    /** 椭圆周长（Ramanujan 近似）：分配节点时用它当"容量" */
    function dovePerimeter(o) {
      const h = Math.pow(o.a - o.b, 2) / Math.pow(o.a + o.b, 2)
      return Math.PI * (o.a + o.b) * (1 + (3 * h) / (10 + Math.sqrt(4 - 3 * h)))
    }

    /**
     * 小鸽子布局：星点在椭圆星轨上**整圈随机分布**，各自公转。
     *
     * 关键一点（2026-11-22 修）：**不再把被遮挡的星点挪进可见弧**。
     * 之前那样做，632 颗会全挤在 1/3 的弧段上，密度翻三倍（用户反馈"星点有点密集"）。
     * 现在布局只看"是不是在画布内"，落在人物/球上的照常放——渲染时 doveOcclusion
     * 会把它们挡掉，于是任一时刻可见的约是总量的 1/3，转动时像依次绕到人后面。
     *
     * 分布仍然随机：参数角随机、沿法向随机偏、每颗自己的转速再抖 ±15%。
     */
    function layoutDove(graph) {
      const positions = new Map()
      const orbit = new Map()
      const nodes = graph.nodes
      if (nodes.length === 0 || DOVE_ELLIPSES.length === 0) return { positions, radius: 0, orbit }

      // 容量按椭圆周长：外圈长、容得多
      const capacity = DOVE_ELLIPSES.map((o) => Math.max(1, dovePerimeter(o)))

      const byDomain = new Map()
      for (const node of nodes) {
        if (!byDomain.has(node.domain)) byDomain.set(node.domain, [])
        byDomain.get(node.domain).push(node)
      }
      const groups = [...byDomain.entries()]
        .sort((a, b) => b[1].length - a[1].length || (a[0] < b[0] ? -1 : 1))
        .map(([, members]) => members)

      const load = DOVE_ELLIPSES.map(() => 0)
      const buckets = DOVE_ELLIPSES.map(() => [])
      for (const group of groups) {
        let best = 0
        let bestScore = -Infinity
        for (let k = 0; k < buckets.length; k += 1) {
          const score = capacity[k] / (load[k] + group.length) - load[k] * 0.35
          if (score > bestScore) {
            bestScore = score
            best = k
          }
        }
        buckets[best].push(group)
        load[best] += group.length
      }

      buckets.forEach((groupList, k) => {
        const flat = groupList.flat()
        if (flat.length === 0) return
        const speedBase = DOVE_SPEED[k % DOVE_SPEED.length]
        for (const node of flat) {
          // 参数角随机铺满整圈；出界就换角度重试（出界的星点永远看不到，纯浪费）
          const spread = 11 + hashUnit(node.id + '#dove-q') * 26
          // 沿轨道的抖动：只有法向偏移时星点会排成一条线，必须再往前/后错开
          const alongMax = 16 + hashUnit(node.id + '#dove-aq') * 34
          let placedPoint = null
          for (let attempt = 0; attempt < 20 && placedPoint === null; attempt += 1) {
            const tt = hashUnit(node.id + (attempt === 0 ? '#dove-t' : '#dove-t' + attempt)) * DOVE_TAU
            const pp = doveTrackPoint(k, tt)
            let off = (hashUnit(node.id + '#dove-w') - 0.5) * 2 * spread
            let along = (hashUnit(node.id + '#dove-along') - 0.5) * 2 * alongMax
            // 偏出去可能直接出界：两个方向一起折半，还不行就贴线
            let inside = false
            for (let step = 0; step < 4; step += 1) {
              if (doveInCanvas(pp.x + pp.c * off + pp.tx * along, pp.y + pp.s * off + pp.ty * along)) {
                inside = true
                break
              }
              off *= 0.5
              along *= 0.5
            }
            if (inside) {
              placedPoint = { t: tt, point: pp, offset: off, along }
            }
          }
          if (placedPoint === null) continue
          const point = placedPoint.point
          const offset = placedPoint.offset
          const along = placedPoint.along
          const t = placedPoint.t
          positions.set(node.id, {
            x: point.x + point.c * offset + point.tx * along,
            y: point.y + point.s * offset + point.ty * along,
            z: 0,
          })
          orbit.set(node.id, {
            k,
            theta: t,
            offset,
            along,
            speed: speedBase * (0.85 + hashUnit(node.id + '#dove-v') * 0.3),
            phase: hashUnit(node.id + '#dove-p') * DOVE_TAU,
            rate: 0.55 + hashUnit(node.id + '#dove-r') * 0.6,
          })
        }
      })

      const maxA = Math.max(...DOVE_ELLIPSES.map((o) => o.a))
      return { positions, radius: maxA + 40, orbit }
    }

    // ── 神经版布局（2026-11-18）────────────────────────────────────────────

    /**
     * 神经布局：记忆按 domain 聚成云团，每团绕自己的中心缓慢自转。
     *
     * 这里要的是**团块感**，不是银河那种连续结构：同一领域挤成一簇荧光，
     * 簇与簇之间留黑，才像参考图里浮在人物周围的那几团神经末梢。
     *
     *  · 簇心按 sqrt(占比) 分环：大簇靠里、小簇甩到外圈；
     *  · 簇内黄金角散点 + 幂律收缩：团心密、边缘疏，和星系的面积均匀同源；
     *  · `spin` 记每个节点的"相对簇心坐标"，绘制时按簇相位旋转——数据层不动，只转画法。
     */
    // 神经版的两条纤维环：**扁椭圆**（横向长、纵向短），中心重合、倾角相反，
    // 所以在中心附近交叠成两个略错开的环——素材里就是这个形，不是两个大圆。
    // 布局（孤点落位）与绘制（环线）必须共用这一组数，否则星点会离开环。
    // 2026-11-29 用户反馈「交叉星环可以再大一点」：A/B 同比例放大 15%（540→620、200→230），
    // 倾角不变——两条椭圆要一起放，只动一条会把交叉角改掉。
    const NEURAL_RING_A = 620 // 横向半轴
    const NEURAL_RING_B = 230 // 纵向半轴
    const NEURAL_RING_TILT = 0.62 // ±35.5°：交叉要明显，否则两条椭圆叠成一条

    function layoutNeural(graph) {
      const positions = new Map()
      const spin = new Map()
      const clouds = []
      const nodes = graph.nodes
      if (nodes.length === 0) return { positions, radius: 0, spin, clouds }

      // 孤点（degree=0）单独挑出来：它们没有连线，撒进云团里只是噪点，
      // 放到两条纤维环上更合适——环本身是装饰，星点落在环上正好补上"记忆"
      const orphans = []
      const linked = []
      for (const node of nodes) {
        if (node.degree === 0) orphans.push(node)
        else linked.push(node)
      }

      const byDomain = new Map()
      for (const node of linked) {
        if (!byDomain.has(node.domain)) byDomain.set(node.domain, [])
        byDomain.get(node.domain).push(node)
      }
      const groups = [...byDomain.entries()].sort((a, b) => b[1].length - a[1].length || (a[0] < b[0] ? -1 : 1))
      const total = linked.length || 1
      const GOLDEN = Math.PI * (3 - Math.sqrt(5))

      groups.forEach(([domain, list], index) => {
        const share = list.length / total
        // 簇心**贴着两条环走**：按 index 交替落环 A / 环 B，沿椭圆参数均匀排开。
        // 大簇的环上位置略往回收一点，中心留给人物；小簇甩到环的外侧。
        const ringIndex = index % 2
        const rot = (ringIndex === 0 ? 1 : -1) * NEURAL_RING_TILT
        const t = (index / Math.max(1, groups.length)) * Math.PI * 2 + hashUnit(domain + '#rt') * 0.5
        const shrink = 0.86 + 0.34 * (1 - share)
        const x0 = NEURAL_RING_A * Math.cos(t) * shrink
        const z0 = NEURAL_RING_B * Math.sin(t) * shrink
        const rc = Math.cos(rot)
        const rs = Math.sin(rot)
        const cx = x0 * rc - z0 * rs
        const cz = x0 * rs + z0 * rc
        const radius = 80 + 190 * Math.sqrt(share)
        // 簇沿环公转所需的参数：环的倾角、初始 t、缩放
        const ring = { t0: t, c: rc, s: rs, shrink }
        // 每簇一个共享的旋转中心：所有簇内节点引用同一个对象，
        // 绘制时按对象缓存 cos/sin，几千个节点也只有"簇数"次三角函数。
        const center = { cx, cy: 0, cz, plane: 'xz', phase: hashUnit(domain + '#spin') * Math.PI * 2, ring }
        clouds.push({ domain, count: list.length, x: cx, z: cz, r: radius })

        list.sort((a, b) => (a.id < b.id ? -1 : 1))
        list.forEach((node, i) => {
          const angle = i * GOLDEN + hashUnit(node.id + '#na') * 0.9
          // 幂律：团心密、边缘疏；再叠一点哈希让边缘不整齐
          const rr = radius * Math.pow((i + 0.5) / list.length, 0.6) * (0.8 + hashUnit(node.id + '#nr') * 0.42)
          const lx = Math.cos(angle) * rr
          const lz = Math.sin(angle) * rr
          spin.set(node.id, center)
          positions.set(node.id, {
            x: cx + lx,
            y: (hashUnit(node.id + '#ny') - 0.5) * 30,
            z: cz + lz,
          })
        })
      })

      // 孤点铺到两条环上（与 drawRef 里那两条装饰环用同一套公式，才会重合）
      const half = Math.ceil(orphans.length / 2)
      orphans.forEach((node, index) => {
        const ringIndex = index % 2
        const rot = (ringIndex === 0 ? 1 : -1) * NEURAL_RING_TILT
        const seat = Math.floor(index / 2)
        const t = (seat / Math.max(1, half)) * Math.PI * 2 + hashUnit(node.id + '#ring') * 0.25
        const x0 = NEURAL_RING_A * Math.cos(t)
        const z0 = NEURAL_RING_B * Math.sin(t)
        const c = Math.cos(rot)
        const sn = Math.sin(rot)
        positions.set(node.id, {
          x: x0 * c - z0 * sn,
          y: (hashUnit(node.id + '#ry') - 0.5) * 40,
          z: x0 * sn + z0 * c,
        })
      })

      return { positions, radius: 900, spin, clouds }
    }

    // ── 星图皮肤（2026-11-18）──────────────────────────────────────────────

    /**
     * 四套皮肤：银河（原有）/ 无限 / 神经 / 小鸽子（2026-11-21）。
     *
     * 皮肤**只影响画法与布局**，不碰任何数据：取数、节点/边的裁剪、LOD、拾取、
     * 聚焦子图、.canvas 导出全部走同一套逻辑，换皮肤等于换一层"滤镜 + 摆法"。
     *
     * 每套皮肤声明五件事：
     *  · palette   —— 领域配色（同一份数据在不同皮下有不同气质）
     *  · cam       —— 进场相机（yaw/pitch/dist），三种布局透视需求不一样
     *  · layout    —— 单盘布局（双盘由 layoutDualDisk 统一处理）
     *  · node      —— 节点画法参数（半径曲线 / 光晕倍数 / 描边）
     *  · backdrop  —— 背景（见 buildSkinBackdrop）
     */
    const GRAPH_SKIN_IDS = ['galaxy', 'infinity', 'neural', 'dove']

    const SKIN_PALETTES = {
      // 原有那套亮色，一个字节都没动
      galaxy: GRAPH_PALETTE,
      // 无限：偏冷白，星点小而锐——参考图那种"环上密密的银白小星"
      infinity: ['#e9f1ff', '#a9c8ff', '#cdb9ff', '#9fe6ff', '#ffd9f2', '#b6ffe8', '#ffd0b0', '#dfe6ff'],
      // 神经：荧光团，粉 / 黄 / 蓝 / 紫，饱和度拉高
      neural: ['#ff9ecf', '#ffd479', '#8fd3ff', '#b79bff', '#7fe9d2', '#ffb3a0', '#d9b3ff', '#ffe9a8'],
      // 小鸽子：背景是黑白立绘 + 她自己那条红线，星点只能做点睛——
      // 冷白为主，少量淡紫淡金，颜色一浓就盖住人物了
      dove: ['#eef4ff', '#c9b8ff', '#ffe6c9', '#a8d8ff', '#ffd9e2', '#d6fff0', '#dfe9ff', '#f3e8ff'],
    }

    /**
     * 节点画法参数（原来那堆魔数抽出来，按皮取）。
     *
     * base/pow/mul 决定半径随度数的曲线；glow* 是光晕倍数；glowAlpha 是光晕亮度；
     * stroke 是「团队记忆描一圈白边」；flare 是开场"叮"那一下的光晕放大倍数。
     */
    const SKIN_NODE_STYLE = {
      // 银河：沿用 2026-11-02 定的那组值，观感必须一模一样
      galaxy: { base: 1.35, pow: 0.7, mul: 0.95, glow: 5.2, glowHub: 7, glowHover: 9.5, glowAlpha: 0.72, blur: 0.42, stroke: true, flare: 1.8 },
      // 无限：更小更锐，光晕压到 3.6 倍——环上要的是"点"，不是"球"
      infinity: { base: 1.0, pow: 0.62, mul: 0.68, glow: 3.4, glowHub: 4.8, glowHover: 7.2, glowAlpha: 0.6, blur: 0.5, stroke: true, flare: 1.2 },
      // 神经：荧光团但要有核——光晕从 9.5 收到 6，alpha 压到 0.62，
      // 硬核反而放大一点，这样一团里能看出每颗星，不至于糊成一片雾
      neural: { base: 1.1, pow: 0.7, mul: 0.68, glow: 4.6, glowHub: 6.4, glowHover: 9, glowAlpha: 0.58, blur: 0.3, stroke: false, flare: 2.0 },
      // 小鸽子：星点要像"洒在丝带上的细沙"——小、锐、光晕很薄，
      // 光晕一大就会在丝带旁边糊出一圈雾，反而看不清轨迹
      dove: { base: 0.78, pow: 0.62, mul: 0.44, glow: 2.5, glowHub: 3.6, glowHover: 6.8, glowAlpha: 0.4, blur: 0.45, stroke: false, flare: 1.2 },
    }

    const SKIN_CAM = {
      // 银河沿用 GALAXY_CAM（它定义在星图区开头，这里写 null 表示"用那个"，
      // 免得在模块初始化阶段提前解引用一个还没赋值的 const）
      galaxy: null,
      // 无限：几乎正视——8 字画在 XY 平面，yaw 一大就会被压窄；自转靠图案自己转
      // 无限：初始正对（yaw/pitch 都为 0）——只要有一点俯仰，8 字的两瓣就会一大一小
      infinity: { yaw: 0, pitch: 0, dist: 700, focal: 1600 },
      // 神经：几乎正视，人物立绘要正对观众，云团只是浮在她前面
      neural: { yaw: -0.16, pitch: -0.4, dist: 1000, focal: 1600 },
      // 小鸽子：平面映射——星点直接贴背景像素，相机完全不参与（写一组中性值占位，
      // 拖拽/缩放也都在这套皮肤下禁用，见 onMouseDown / onWheel）
      dove: { yaw: 0, pitch: 0, dist: 1000, focal: 1600 },
    }

    /**
     * 皮肤素材（模块级缓存：切页签会重挂组件，但素材没必要重下）。
     *
     * 走 dsh 官方的包资产通道 `/plugins/<包名>/assets/<路径>`：由 client-modules
     * 直接读盘 serve，不经过插件自己的鉴权与代理策略，是最稳的一条路。
     * 第二个地址是自建 API 路由的兜底——两条都失败才认为素材真的没了。
     */
    const SKIN_ASSET_URLS = {
      image: [
        '/plugins/dsh-memory-es/assets/skin/cyrene.png',
        `${API}/skin-asset?file=cyrene.png`,
      ],
      // 加 ?v= 是为了绕开浏览器对同名 mp4 的强缓存（2026-11-22 换成 pingpong 无缝循环片，
      // 文件名没变，不加这层用户会一直看到旧视频）
      video: [
        '/plugins/dsh-memory-es/assets/skin/neural-bg.mp4?v=pp1',
        `${API}/skin-asset?file=neural-bg.mp4&v=pp1`,
      ],
      // 小鸽子的背景（2026-11-21）：原片是 HEVC，Chromium 系解不了，已转 H.264
      doveVideo: [
        '/plugins/dsh-memory-es/assets/skin/dove-bg.mp4?v=pp1',
        `${API}/skin-asset?file=dove-bg.mp4&v=pp1`,
      ],
    }
    /**
     * 素材缓存（模块级：切页签会重挂组件，素材没必要重下）。
     *
     * 视频按皮肤分开存：神经一段 8 秒、小鸽子一段 4 秒，共用一个槽会让切皮肤
     * 触发重新建 <video>、白闪一下，而且两段都只有几十 KB~几 MB，留着更划算。
     */
    const SKIN_ASSET = {
      image: null, imageOk: false, imageError: '',
      videos: { neural: null, dove: null },
      videoOk: { neural: false, dove: false },
      videoError: { neural: '', dove: '' },
    }

    /** 这套皮肤有没有背景视频；有就返回那个 <video> 元素（没建过是 null） */
    function skinVideoOf(skin) {
      return skin === 'dove' ? SKIN_ASSET.videos.dove : skin === 'neural' ? SKIN_ASSET.videos.neural : null
    }

    /**
     * 背景视频的「最后一帧」缓存。
     *
     * `<video loop>` 回到开头的那一瞬 readyState 会短暂掉到 1，渲染层原来在
     * readyState < 2 时铺纯深空，于是每轮循环都闪一下黑（用户 2026-11-22：
     * "会出现 1 秒的背景空白"）。现在把能画的帧留一份，掉帧时拿它顶替。
     */
    const VIDEO_FRAME_CACHE = { canvas: null, ctx: null, valid: false, tick: 0 }

    /** 把视频当前帧存进离屏画布（按视频原始尺寸存，画布 resize 不用重建） */
    function cacheVideoFrame(video) {
      if (video.videoWidth <= 0 || video.videoHeight <= 0) return
      const cache = VIDEO_FRAME_CACHE
      if (cache.canvas === null || cache.canvas.width !== video.videoWidth || cache.canvas.height !== video.videoHeight) {
        cache.canvas = document.createElement('canvas')
        cache.canvas.width = video.videoWidth
        cache.canvas.height = video.videoHeight
        cache.ctx = cache.canvas.getContext('2d')
      }
      if (cache.ctx === null) return
      cache.ctx.drawImage(video, 0, 0, cache.canvas.width, cache.canvas.height)
      cache.valid = true
    }

    /** 这套皮肤的背景视频状态：ok 表示已经有画面可画 */
    function skinVideoOkOf(skin) {
      return skin === 'dove' ? SKIN_ASSET.videoOk.dove : skin === 'neural' ? SKIN_ASSET.videoOk.neural : false
    }

    /**
     * 小鸽子皮肤（2026-11-21）：背景是那张托着记忆球的立绘，星点沿画面里的椭圆星轨环绕。
     *
     * 早先的做法是「以球心为圆心做极坐标、从轨迹里学 r(θ)」——那只能表达同心圆，
     * 而背景里的星轨是**倾斜的扁椭圆**，圆环怎么调都贴不上去（用户 2026-11-21 反馈）。
     * 现在直接给椭圆参数：四条同心椭圆，中心 (455,470) 略低于球心，长轴向右下倾 6°，
     * 扁率约 2:1。参数是拿画面里星轨的极值点量出来、再画回背景逐轮对齐的。
     *
     * DOVE_PERSON 是人物遮罩（54x36，每行 54 格，1 表示不许落点）。
     * 星点是「避开」而不是「压暗」：候选位置落在遮罩里就沿轨道挪开。
     */
    const DOVE_CENTER = { x: 455, y: 395 }
    const DOVE_DESIGN = { w: 1080, h: 720 }
    /**
     * 椭圆星轨：中心**就是记忆球心**，四条同心、长轴向右下倾 6°、扁率约 2:1。
     * 星点在环附近随机散开、各自公转——球面本身也算遮挡（2026-11-21 用户定案：
     * 球是椭圆中心，星点只在星环附近，不许压球）。
     * phi 是倾角（度，y 轴向下为正）；cos/sin 预存，省得每帧算。
     */
    // 扁率 0.38（用户要更椭圆）；7 条、跨度 240~615，间隔故意不等。
    // 条数必须够：扁椭圆在画面左侧只扫过两条窄带，条数少了左中会整片空白
    // （2026-11-22 用户指出"前面这一块星点也是空的"就是这个问题）
    const DOVE_ELLIPSES = [
      { cx: 455, cy: 445, a: 280, b: 106, phi: 35 },
      { cx: 455, cy: 445, a: 330, b: 125, phi: 35 },
      { cx: 455, cy: 445, a: 385, b: 146, phi: 35 },
      { cx: 455, cy: 445, a: 445, b: 169, phi: 35 },
      { cx: 455, cy: 445, a: 510, b: 194, phi: 35 },
      { cx: 455, cy: 445, a: 580, b: 220, phi: 35 },
    ].map((o) => ({
      ...o,
      cos: Math.cos((o.phi * Math.PI) / 180),
      sin: Math.sin((o.phi * Math.PI) / 180),
    }))
    const DOVE_PERSON = [
      '000000000000000000000001111111111111111100000000011100',
      '000000000000000000000001111111111111111110000111111111',
      '000000000000000000000001111111111111111111111111111111',
      '000000000000000000000001111111111111111111111111111111',
      '000000000000000000000001111111111111111111111111111111',
      '000000000000000000000001111111111111111111111111111111',
      '000000000000000000000001111111111111111111111111111111',
      '000000000000000000000001111111111111111111111111111111',
      '000000000000000000000001111111111111111111111111111111',
      '000000000000000000000011111111111111111111111111111111',
      '000000000000000000000111111111111111111111111111111100',
      '000000000000000000000111111111111111111111111111000000',
      '000000000000000000111111111111111111111111111100000000',
      '000000000000111111111111111111111111111111111000000000',
      '000111111111111111111111111111111111111111111000000000',
      '111111111111111111111111111111111111111111110000000000',
      '111111111111111111111111111111111111111111110000000000',
      '111111111111111111111111111111111111111111110000000000',
      '111111111111111111111111111111111111111111110000000000',
      '111111111111111111111111111111111111111111110000000000',
      '001111111111111111111111111111111111111111110000000000',
      '000001111111111111111111111111111111111111100000000000',
      '000000011111111111111111111111111111111111100000000000',
      '000000001111111111111111111111111111111111100000000000',
      '000000000011111111111111111111111111111111100000000000',
      '000000000000111111111111111111111111111111000000000000',
      '000000000000011111111111111111111111111111000000000000',
      '000000000000001111111111111111111111111110000000000000',
      '000000000000000111111111111111111111111100000000000000',
      '000000000000000011111111111111111111111100000000000000',
      '000000000000000011111111111111111111111000000000000000',
      '000000000000000011111111111111111111110000000000000000',
      '000000000000000011111111111111111111100000000000000000',
      '000000000000000001111111111111111111100000000000000000',
      '000000000000000001111111111111111111000000000000000000',
      '000000000000000001111111111111111110000000000000000000',
    ]
    /**
     * 记忆球：球面**也算遮挡**（用户定案）。球是椭圆星轨的中心，星点只在星环附近，
     * 不允许压在球上；所以内圈椭圆会被球切掉上下两段，星点自然只落在左右两侧的弧上。
     */
    const DOVE_ORB = { x: 455, y: 395, r: 118 }
    const DOVE_PERSON_W = DOVE_PERSON[0].length
    const DOVE_PERSON_H = DOVE_PERSON.length

    /** JSON Canvas 的六种颜色编号（1 红 / 2 橙 / 3 黄 / 4 绿 / 5 青 / 6 紫） */
    function canvasColor(domain, clusters) {
      const index = clusters.findIndex((cluster) => cluster.domain === domain)
      return String(((index < 0 ? 0 : index) % 6) + 1)
    }

    /**
     * 导出 JSON Canvas 1.0（obsidian.md/canvas 的开放格式）。
     *
     * 坐标直接取当前布局：用户在屏幕上看到的就是他导出得到的，不需要再跑一遍布局
     * （重算反而会得到另一个形状，因为布局虽然确定性，但依赖画布尺寸）。
     * 坐标乘 2 是为了在 canvas 里留出间距——我们的布局是"屏幕像素"，canvas 里节点更大。
     */
    function buildCanvasJson(graph, layout) {
      const points = []
      for (const node of graph.nodes) {
        const point = layout.positions.get(node.id)
        if (point !== undefined) points.push({ node, point })
      }
      if (points.length === 0) return null
      let minX = Infinity
      let minY = Infinity
      for (const { point } of points) {
        minX = Math.min(minX, point.x)
        minY = Math.min(minY, point.y)
      }
      const nodes = points.map(({ node, point }) => ({
        id: node.id,
        type: 'text',
        // 正文放摘要，元信息单独一行——canvas 里节点就是一张小卡片
        text: `${node.label}\n\n${node.domain} · ${node.type} · ${t_degree(node)}`,
        x: Math.round((point.x - minX) * 2),
        y: Math.round((point.y - minY) * 2),
        width: 280,
        height: 90,
        color: canvasColor(node.domain, graph.clusters),
      }))
      const edges = graph.edges.map((edge, index) => ({
        id: `edge-${index}`,
        fromNode: edge.source,
        toNode: edge.target,
        label: edge.weight.toFixed(2),
      }))
      return { nodes, edges }
    }

    /** 只有一处用到度数文案，单独抽出来免得混进闭包里的 t */
    function t_degree(node) {
      return `度 ${node.degree}`
    }

    /** 触发浏览器下载一个 JSON 文件（不引任何依赖）。 */
    function downloadJson(filename, data) {
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = filename
      document.body.appendChild(a)
      a.click()
      a.remove()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
    }

    /**
     * 星图页：Canvas 2D + 手写 3D 投影。
     *
     * 视觉参考了 dsh-Memory-Galaxy（MIT，Derpyu520 & 大肥鱼）的银河风格，
     * 但布局、投影、交互都是这里自己的实现：数据仍然是我们自己的记忆边，
     * 相机只在渲染层转，不动任何业务。
     *
     * 做法：世界坐标 3D → yaw/pitch 旋转 → 透视 → 屏幕。
     * 不引 three.js：300 个点和 600 条边用不着渲染管线，手写这套更轻。
     */
    // 俯角 −0.62（约 36°）而不是原来的 −0.46（26°）：纵向占位 = sin(俯角)，
    // 26° 时整张盘在屏幕上只有高度的四成，剩下全空着、星点挤成一条扁带。
    // 画布变大之后这块空白更明显，所以往上抬一档（2026-11-26 用户定案 A 档）。
    const GALAXY_CAM = { yaw: -0.62, pitch: -0.62, dist: 840, focal: 1600 }

    const GALAXY_ORBIT_SPEED = 0.0009 // 每帧 0.0009 rad ≈ 两分钟一圈
    const GALAXY_SHOW_LABELS = true // 截图配图时临时改成 false，避免带出项目名

    /**
     * LOD 分层阈值（阶段 15）。
     *
     * 只有度数最高的这么多颗走「完整星」路径（光晕贴图 + 描边 + label + 可拾取），
     * 其余全部退化成 fillRect 小点。为什么必须分：
     * 压测里 5000 点全画径向渐变光晕是 676ms/帧，同样 5000 点改小点只要 2.36ms
     * （差 286 倍）——瓶颈是加色混合的填充面积，不是点数本身。
     *
     * 节点数 ≤ 这个阈值时**全体都算亮星**，绘制路径与引入 LOD 之前一模一样，
     * 所以当前 300 个节点的观感不会有任何变化（P0 的硬要求）。
     */
    const GALAXY_LOD_BRIGHT = 500

    /**
     * 星图数据缓存（阶段 15 P2）。
     *
     * 切页签会卸载 GraphView，所以缓存必须放模块级才跨得过重挂——放 useRef 里会随组件
     * 一起丢掉，等于每次都重查。60s 是权衡：记忆写得不算频，但「刚存完就去看」要对得上，
     * 窗口太长会让人以为图没更新。
     */
    const GRAPH_CACHE_TTL_MS = 60_000
    const GRAPH_CACHE = new Map()

    /**
     * 开场时序（毫秒）：黑场 → 背景淡入 → 星点逐个点亮 → 镜头推近 → 最新一颗"叮"。
     *
     * 只在**本次页面生命周期内第一次**进星图跑一次。切换页签会卸载组件，
     * 所以"看过没"这个标记必须放模块级——放 ref 里会随组件重挂而丢失、每次都重播。
     */
    const INTRO = {
      black: 700, // 纯黑 → 背景淡出：宇宙还没亮起来
      light: 1300, // 星点按各自哈希延迟，在这个窗口里一颗颗点亮（从 black 起铺开）
      pushStart: 900, // 镜头开始推近
      pushEnd: 2500, // 镜头推到位
      flashStart: 2100,
      flashEnd: 2700, // 最新一条记忆的过冲在这个窗口里
      total: 2800,
    }
    const INTRO_PUSH = 1.55 // 起始视距 = 常态视距 × 1.55
    let galaxyIntroSeen = false

    /** 光晕贴图缓存：每种颜色预渲染一张径向渐变，绘制时 drawImage 缩放 */
    const GLOW_SPRITES = new Map()
    function glowSprite(color) {
      const cached = GLOW_SPRITES.get(color)
      if (cached !== undefined) return cached
      const size = 64
      const canvas = document.createElement('canvas')
      canvas.width = size
      canvas.height = size
      const g = canvas.getContext('2d')
      if (g !== null) {
        const gradient = g.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2)
        gradient.addColorStop(0, hexToRgba(color, 1))
        gradient.addColorStop(0.28, hexToRgba(color, 0.5))
        gradient.addColorStop(0.62, hexToRgba(color, 0.13))
        gradient.addColorStop(1, hexToRgba(color, 0))
        g.fillStyle = gradient
        g.fillRect(0, 0, size, size)
      }
      GLOW_SPRITES.set(color, canvas)
      return canvas
    }

    /** #rrggbb → rgba(r,g,b,a)：画布渐变的色标只认 rgba 字符串 */
    function hexToRgba(hex, alpha) {
      const value = String(hex).replace('#', '')
      const r = parseInt(value.slice(0, 2), 16) || 0
      const g = parseInt(value.slice(2, 4), 16) || 0
      const b = parseInt(value.slice(4, 6), 16) || 0
      return `rgba(${r},${g},${b},${alpha})`
    }

    /** 深空背景：渐变 + 中心核辉光 + 远景散星，只在画布尺寸变化时重画一次 */
    function buildGalaxyBackdrop(width, height, dpr) {
      const canvas = document.createElement('canvas')
      canvas.width = Math.max(1, Math.round(width * dpr))
      canvas.height = Math.max(1, Math.round(height * dpr))
      const ctx = canvas.getContext('2d')
      if (ctx === null) return { canvas, width, height }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)

      const bg = ctx.createRadialGradient(width / 2, height / 2, 0, width / 2, height / 2, Math.max(width, height) * 0.72)
      bg.addColorStop(0, '#0e1730')
      bg.addColorStop(0.45, '#070c18')
      bg.addColorStop(1, '#03050b')
      ctx.fillStyle = bg
      ctx.fillRect(0, 0, width, height)

      // 核心辉光：暖金色，模仿银河核球
      const coreRadius = Math.max(120, Math.min(width, height) * 0.46)
      const glow = ctx.createRadialGradient(width / 2, height / 2, 0, width / 2, height / 2, coreRadius)
      glow.addColorStop(0, 'rgba(255,246,225,.12)')
      glow.addColorStop(0.16, 'rgba(255,232,190,.07)')
      glow.addColorStop(0.46, 'rgba(255,205,140,.022)')
      glow.addColorStop(1, 'rgba(255,190,120,0)')
      ctx.fillStyle = glow
      ctx.fillRect(0, 0, width, height)

      // 远景散星：确定性（同一个位置永远是同一颗星）
      ctx.globalCompositeOperation = 'lighter'
      for (let i = 0; i < 220; i += 1) {
        const x = hashUnit(`bg-x-${i}`) * width
        const y = hashUnit(`bg-y-${i}`) * height
        const r = 0.35 + hashUnit(`bg-r-${i}`) * 1.15
        const warm = hashUnit(`bg-w-${i}`) > 0.72
        ctx.globalAlpha = 0.1 + hashUnit(`bg-a-${i}`) * 0.34
        ctx.fillStyle = warm ? 'rgba(255,225,180,1)' : 'rgba(170,195,255,1)'
        ctx.beginPath()
        ctx.arc(x, y, r, 0, Math.PI * 2)
        ctx.fill()
      }
      ctx.globalAlpha = 1
      ctx.globalCompositeOperation = 'source-over'
      return { canvas, width, height }
    }

    /**
     * 星系核的呼吸光：暖白径向渐变，全生命周期只建一张。
     *
     * 每帧新建 createRadialGradient 会稳定产生垃圾，还会把 hub 那套渐变对象
     * 变成每帧 N 个——贴图化之后只是 drawImage 缩放，代价可以忽略。
     */
    const CORE_SPRITES = new Map()
    function coreSprite(color) {
      // 不传颜色 = 原来那颗暖白核（银河皮肤的观感，一个字节都不改）
      const key = color ?? 'warm'
      const cached = CORE_SPRITES.get(key)
      if (cached !== undefined) return cached
      const size = 256
      const canvas = document.createElement('canvas')
      canvas.width = size
      canvas.height = size
      const g = canvas.getContext('2d')
      if (g !== null) {
        const gradient = g.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2)
        if (color === undefined) {
          gradient.addColorStop(0, 'rgba(255,250,238,1)')
          gradient.addColorStop(0.16, 'rgba(255,238,205,.6)')
          gradient.addColorStop(0.44, 'rgba(255,214,158,.19)')
          gradient.addColorStop(0.72, 'rgba(255,190,130,.05)')
          gradient.addColorStop(1, 'rgba(255,180,120,0)')
        } else {
          // 无限 / 神经：核色跟皮肤或簇色走，衰减曲线与暖白核同源
          gradient.addColorStop(0, hexToRgba(color, 1))
          gradient.addColorStop(0.18, hexToRgba(color, 0.6))
          gradient.addColorStop(0.46, hexToRgba(color, 0.19))
          gradient.addColorStop(0.74, hexToRgba(color, 0.05))
          gradient.addColorStop(1, hexToRgba(color, 0))
        }
        g.fillStyle = gradient
        g.fillRect(0, 0, size, size)
      }
      CORE_SPRITES.set(key, canvas)
      return canvas
    }

    /**
     * 暗角：四条边向内压暗，把视线收在中心。
     *
     * 用四条线性渐变而不是一个圆形径向：宽画布上圆形暗角左右几乎压不到，
     * 四角反而糊一大片。四条边能精确控制"越靠边越暗"，尺寸变了才重画。
     */
    function buildVignette(width, height, dpr) {
      const canvas = document.createElement('canvas')
      canvas.width = Math.max(1, Math.round(width * dpr))
      canvas.height = Math.max(1, Math.round(height * dpr))
      const ctx = canvas.getContext('2d')
      if (ctx === null) return { canvas, width, height }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)

      const dark = 'rgba(2,4,10,.72)'
      const clear = 'rgba(2,4,10,0)'
      const bandX = Math.min(width * 0.3, 260)
      const bandY = Math.min(height * 0.3, 200)
      const bands = [
        // [x0, y0, x1, y1, 矩形]
        [0, 0, 0, bandY, [0, 0, width, bandY]], // 上
        [0, height, 0, height - bandY, [0, height - bandY, width, bandY]], // 下
        [0, 0, bandX, 0, [0, 0, bandX, height]], // 左
        [width, 0, width - bandX, 0, [width - bandX, 0, bandX, height]], // 右
      ]
      for (const [x0, y0, x1, y1, rect] of bands) {
        const gradient = ctx.createLinearGradient(x0, y0, x1, y1)
        gradient.addColorStop(0, dark)
        gradient.addColorStop(1, clear)
        ctx.fillStyle = gradient
        ctx.fillRect(rect[0], rect[1], rect[2], rect[3])
      }
      return { canvas, width, height }
    }

    // ── 皮肤素材与背景（2026-11-18）────────────────────────────────────────

    /** 主绘画布是 cover 铺满；两张素材尺寸不同，各自算一次缩放 */
    function drawCover(ctx, source, sourceW, sourceH, width, height) {
      if (!(sourceW > 0 && sourceH > 0)) return
      const scale = Math.max(width / sourceW, height / sourceH)
      const w = sourceW * scale
      const h = sourceH * scale
      ctx.drawImage(source, (width - w) / 2, (height - h) / 2, w, h)
    }

    /**
     * 按需加载立绘：只在无限皮肤用到，模块级缓存，失败也不重试（省得每帧打接口）。
     *
     * 先绑事件再设 src：顺序反过来时，若浏览器从缓存同步命中，load 可能先于监听器到达，
     * 背景就永远停在"没加载"的状态（2026-11-18 用户反馈"背景都没有"时按这个查）。
     */
    function ensureSkinImage(onReady, onError) {
      if (SKIN_ASSET.image !== null) {
        if (SKIN_ASSET.imageOk) onReady?.()
        else if (SKIN_ASSET.imageError !== '') onError?.(SKIN_ASSET.imageError)
        return SKIN_ASSET.image
      }
      const image = new Image()
      image.decoding = 'async'
      const urls = SKIN_ASSET_URLS.image
      let attempt = 0
      image.addEventListener('load', () => {
        SKIN_ASSET.imageOk = true
        SKIN_ASSET.imageError = ''
        onReady?.()
      })
      image.addEventListener('error', () => {
        // 第一个地址（官方 assets 通道）失败就换自建路由重试，两条都挂了才认输
        attempt += 1
        if (attempt < urls.length) {
          image.src = urls[attempt]
          return
        }
        // 加载失败就退回纯深空底：星图不能因为一张图白屏，但要让人知道为什么空
        SKIN_ASSET.imageError = '背景立绘加载失败'
        console.warn('[memory-es] 立绘加载失败，背景退回纯深空')
        onError?.(SKIN_ASSET.imageError)
      })
      image.src = urls[0]
      SKIN_ASSET.image = image
      return image
    }

    /**
     * 背景视频：神经与小鸽子两套皮肤的地基。
     *
     * 三重保险：muted（自动播放必须先静音）、loop（循环播）、playsInline（移动端不接管全屏）。
     * 播放在渲染循环里按"可见 + 当前皮肤"统一控制，这里只管把元素建出来。
     * 两段视频各放各的槽：neural 8 秒、dove 4 秒。
     */
    function ensureSkinVideo(skin) {
      if (skin !== 'neural' && skin !== 'dove') return null
      const cached = SKIN_ASSET.videos[skin]
      if (cached !== null) return cached
      const urls = skin === 'dove' ? SKIN_ASSET_URLS.doveVideo : SKIN_ASSET_URLS.video
      const video = document.createElement('video')
      video.muted = true
      video.loop = true
      video.playsInline = true
      video.preload = 'auto'
      let attempt = 0
      video.addEventListener('loadeddata', () => {
        SKIN_ASSET.videoOk[skin] = true
        SKIN_ASSET.videoError[skin] = ''
        // 半速播放（2026-11-22 用户要求）。循环接缝的黑帧由「最后一帧缓存」兜住，
        // 这里只负责让画面慢下来：dove 4 秒 → 8 秒一轮，neural 8 秒 → 16 秒一轮。
        video.playbackRate = 0.5
      })
      video.addEventListener('error', () => {
        // 与立绘同样两条路：官方 assets 通道优先，自建路由兜底
        attempt += 1
        if (attempt < urls.length) {
          video.src = urls[attempt]
          video.load()
          return
        }
        SKIN_ASSET.videoError[skin] = '背景视频加载失败'
        console.warn(`[memory-es] 背景视频加载失败（${skin}），该皮肤退回纯深空`)
      })
      video.src = urls[0]
      SKIN_ASSET.videos[skin] = video
      return video
    }

    /** 背景离屏画布：按皮肤出不同底子；神经皮肤的视频层另外每帧叠在上面 */
    function buildSkinBackdrop(skin, width, height, dpr) {
      // 缓存键要带皮肤：两套皮肤共用同一张离屏底图缓存，不区分会拿到别人的那一版
      const assetKey = `${skin}|${SKIN_ASSET.imageOk ? 1 : 0}${skinVideoOkOf(skin) ? 1 : 0}`
      if (skin === 'galaxy') {
        return { ...buildGalaxyBackdrop(width, height, dpr), skin, assetKey }
      }
      const canvas = document.createElement('canvas')
      canvas.width = Math.max(1, Math.round(width * dpr))
      canvas.height = Math.max(1, Math.round(height * dpr))
      const ctx = canvas.getContext('2d')
      if (ctx === null) return { canvas, width, height, skin, assetKey }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)

      if (skin === 'infinity') {
        // 背景固定：立绘完整显示（contain），拖星环时它一动不动
        ctx.fillStyle = '#02030a'
        ctx.fillRect(0, 0, width, height)
        if (SKIN_ASSET.imageOk && SKIN_ASSET.image !== null) {
          const image = SKIN_ASSET.image
          const fit = infinityFit(width, height)
          // 两侧补底：同一张图 cover + 模糊压暗垫在下面，
          // 免得 contain 之后左右各留一条又硬又空的直边
          const filter = ctx.filter
          ctx.filter = 'blur(32px) brightness(.5) saturate(.85)'
          drawCover(ctx, image, image.naturalWidth, image.naturalHeight, width, height)
          ctx.filter = filter
          // 立绘本身完整放进画布：上下不再被切
          ctx.drawImage(
            image,
            fit.imgLeft, fit.imgTop,
            image.naturalWidth * fit.scale, image.naturalHeight * fit.scale,
          )
        }
        ctx.fillStyle = 'rgba(2,4,12,.36)'
        ctx.fillRect(0, 0, width, height)
        const shade = ctx.createRadialGradient(
          width / 2, height * 0.44, 0,
          width / 2, height * 0.44, Math.max(width, height) * 0.62,
        )
        shade.addColorStop(0, 'rgba(2,4,12,0)')
        shade.addColorStop(1, 'rgba(1,2,8,.62)')
        ctx.fillStyle = shade
        ctx.fillRect(0, 0, width, height)
        // 8 字自交点在画面中心：一盏冷白辉光钉住视觉重心
        const core = ctx.createRadialGradient(width / 2, height / 2, 0, width / 2, height / 2, Math.min(width, height) * 0.34)
        core.addColorStop(0, 'rgba(226,238,255,.16)')
        core.addColorStop(0.4, 'rgba(170,200,255,.05)')
        core.addColorStop(1, 'rgba(120,160,255,0)')
        ctx.fillStyle = core
        ctx.fillRect(0, 0, width, height)
        // 远景散星：比银河那版更少更冷，别抢环上的点
        ctx.globalCompositeOperation = 'lighter'
        for (let i = 0; i < 150; i += 1) {
          const x = hashUnit(`inf-bg-x-${i}`) * width
          const y = hashUnit(`inf-bg-y-${i}`) * height
          const r = 0.3 + hashUnit(`inf-bg-r-${i}`) * 0.95
          ctx.globalAlpha = 0.08 + hashUnit(`inf-bg-a-${i}`) * 0.26
          ctx.fillStyle = hashUnit(`inf-bg-w-${i}`) > 0.7 ? 'rgba(255,240,220,1)' : 'rgba(190,215,255,1)'
          ctx.beginPath()
          ctx.arc(x, y, r, 0, Math.PI * 2)
          ctx.fill()
        }
        ctx.globalAlpha = 1
        ctx.globalCompositeOperation = 'source-over'
        return { canvas, width, height, skin, assetKey }
      }

      if (skin === 'dove') {
        // 小鸽子：背景立绘本就很暗（大面积纯黑），压暗只需轻一点，
        // 否则人物和丝带一起糊掉；重点收的是四周暗角
        ctx.fillStyle = 'rgba(2,4,10,.24)'
        ctx.fillRect(0, 0, width, height)
        const shade = ctx.createRadialGradient(
          width * 0.42, height * 0.56, 0,
          width * 0.42, height * 0.56, Math.max(width, height) * 0.7,
        )
        shade.addColorStop(0, 'rgba(1,2,8,0)')
        shade.addColorStop(0.6, 'rgba(1,2,8,.12)')
        shade.addColorStop(1, 'rgba(1,2,8,.7)')
        ctx.fillStyle = shade
        ctx.fillRect(0, 0, width, height)
        return { canvas, width, height, skin, assetKey }
      }

      // 神经：底色几乎透明（视频在下面），只留压暗与边缘渐变——
      // 视频是每帧画的，这张画布只负责"把人压下去、把边收黑"
      // 整体先压一层，视频再淡一点，星点才压得住人物
      ctx.fillStyle = 'rgba(2,4,12,.42)'
      ctx.fillRect(0, 0, width, height)
      const shade = ctx.createRadialGradient(
        width / 2, height * 0.48, 0,
        width / 2, height * 0.48, Math.max(width, height) * 0.66,
      )
      shade.addColorStop(0, 'rgba(2,4,12,0)')
      shade.addColorStop(0.62, 'rgba(2,4,12,.18)')
      shade.addColorStop(1, 'rgba(1,2,8,.82)')
      ctx.fillStyle = shade
      ctx.fillRect(0, 0, width, height)
      return { canvas, width, height, skin, assetKey }
    }

    /** 无限皮肤的星尘：沿双纽线撒，环上密、环外疏——参考图那种"环由小星点组成" */
    const INFINITY_DUST = []
    const INFINITY_TONES = ['rgba(232,240,255,1)', 'rgba(170,200,255,1)', 'rgba(210,190,255,1)', 'rgba(255,240,245,1)']
    function infinityDust(count) {
      if (INFINITY_DUST.length === count) return INFINITY_DUST
      INFINITY_DUST.length = 0
      for (let i = 0; i < count; i += 1) {
        const t = hashUnit(`inf-t-${i}`) * Math.PI * 2
        // 贴线为主：70% 落在 ±18 内（形成"环"），30% 甩到 ±70（形成晕）
        const wide = hashUnit(`inf-wide-${i}`) > 0.7
        const spread = (hashUnit(`inf-w-${i}`) - 0.5) * 2 * (wide ? 70 : 18)
        INFINITY_DUST.push({
          // 只存曲线参数与偏移；位置每帧按进度现算，星尘才会跟着节点一起"流"
          t,
          offset: spread,
          // z 是厚度：环要薄，抖开的是 x/y，不是深度
          z: (hashUnit(`inf-y-${i}`) - 0.5) * 30,
          size: 0.5 + hashUnit(`inf-s-${i}`) * 1.2,
          alpha: 0.1 + hashUnit(`inf-a-${i}`) * 0.34,
          seed: hashUnit(`inf-i-${i}`),
          tone: INFINITY_TONES[Math.floor(hashUnit(`inf-c-${i}`) * INFINITY_TONES.length) % INFINITY_TONES.length],
        })
      }
      return INFINITY_DUST
    }

    /** 小鸽子的星尘：沿 4 条椭圆星轨撒，补的是轨道之间的颗粒感（不参与拾取，也不连任何记忆） */
    const DOVE_DUST = []
    const DOVE_TONES = ['rgba(234,241,255,1)', 'rgba(206,190,255,1)', 'rgba(255,232,206,1)', 'rgba(196,224,255,1)']
    function doveDust(count) {
      if (DOVE_DUST.length === count) return DOVE_DUST
      DOVE_DUST.length = 0
      for (let i = 0; i < count; i += 1) {
        const k = Math.floor(hashUnit(`dov-d-k-${i}`) * DOVE_ELLIPSES.length) % DOVE_ELLIPSES.length
        DOVE_DUST.push({
          // 只存曲线参数与偏移：位置每帧按进度现算，星尘才会和节点一起沿轨道流
          k,
          theta: hashUnit(`dov-d-t-${i}`) * DOVE_TAU,
          offset: (hashUnit(`dov-d-w-${i}`) - 0.5) * 2 * (4 + hashUnit(`dov-d-q-${i}`) * 26),
          size: 0.45 + hashUnit(`dov-d-s-${i}`) * 1.05,
          alpha: 0.04 + hashUnit(`dov-d-a-${i}`) * 0.2,
          tone: DOVE_TONES[Math.floor(hashUnit(`dov-d-c-${i}`) * DOVE_TONES.length) % DOVE_TONES.length],
          speed: DOVE_SPEED[k % DOVE_SPEED.length],
          seed: hashUnit(`dov-d-i-${i}`),
        })
      }
      return DOVE_DUST
    }

    /**
     * 「默认星图」存 localStorage（2026-11-18 用户定案）。
     *
     * 不进插件配置是刻意的：这是个纯观感偏好，走 schemastery 要在后端加字段、
     * 面板加写入门，改动面比收益大；而它本来就只对"这台机器的这个浏览器"有意义。
     * 隐私模式 / 禁用存储时读会抛异常，一律退回银河。
     */
    const SKIN_LS_KEY = 'dsh-memory-es.graphSkin'

    function readDefaultSkin() {
      try {
        const saved = localStorage.getItem(SKIN_LS_KEY)
        if (saved !== null && GRAPH_SKIN_IDS.includes(saved)) return saved
      } catch {
        // localStorage 被禁：用默认的银河，不报错
      }
      return 'galaxy'
    }

    function writeDefaultSkin(skin) {
      try {
        localStorage.setItem(SKIN_LS_KEY, skin)
        return true
      } catch {
        return false
      }
    }

    function GraphView({ t }) {
      const [state, setState] = React.useState({ loading: true, error: '', data: null })
      // 个人库与团队库分开画：默认团队，看个人要显式切换
      const [scope, setScope] = React.useState(() => readPanelEnum('graphScope', ['team', 'personal', 'both'], 'team'))
      // 星图皮肤（2026-11-18）：面板状态里记着就优先用，没有才回落 localStorage 里的"默认"
      const [skin, setSkin] = React.useState(() => readPanelEnum('graphSkin', GRAPH_SKIN_IDS, readDefaultSkin()))
      const [hover, setHover] = React.useState(null)
      // 星图的二级工具条默认收起（2026-11-22 用户要求：不要一排整块浮在画布上，
      // 只留一个按钮，点开才展开）。收起时画布完全无遮挡。
      const [toolsOpen, setToolsOpen] = React.useState(false)
      const [size, setSize] = React.useState({ width: 900, height: 560 })
      const [focusId, setFocusId] = React.useState(null)
      const [defaultHint, setDefaultHint] = React.useState(false)
      // 素材加载失败的提示：背景是"纯深空"还是"素材没到"在画面上分不出来，
      // 所以把原因写在工具栏上，出问题一眼能看到。
      const [assetNote, setAssetNote] = React.useState('')
      // 只有用户**主动切过**才把皮肤写进面板状态。
      // 否则一进页面就把"默认值"钉死，之后改默认会被旧值盖住，
      // 用户会觉得「设为默认没生效」。
      const skinTouchedRef = React.useRef(false)
      // 双透镜（2026-11-02）：来源=调暗、类型=隐藏。默认两个都不动，与之前看到的一样。
      // 三项都进面板状态：双透镜是「看完图之后的结论状态」，刷新丢掉等于白调一遍。
      const [hiddenTypes, setHiddenTypes] = React.useState(() => new Set(readPanelList('graphHidden')))
      const [dimTeam, setDimTeam] = React.useState(() => readPanelState().get('graphDim') === '1')
      React.useEffect(() => {
        writePanelState({
          graphScope: scope,
          graphHidden: [...hiddenTypes],
          graphDim: dimTeam ? '1' : '',
          graphSkin: skinTouchedRef.current ? skin : '',
        })
      }, [scope, hiddenTypes, dimTeam, skin])
      // 自转默认开：转起来才有"星图"的感觉；切走页签会自动停
      const [orbit, setOrbit] = React.useState(true)
      const wrapRef = React.useRef(null)
      const canvasRef = React.useRef(null)
      const backdropRef = React.useRef(null)
      const dragRef = React.useRef(null)
      const camRef = React.useRef({ ...GALAXY_CAM })
      // 投影用的画布尺寸：每帧从容器实时读，避免 state 落后于真实布局（画布比容器小一圈）
      const viewportRef = React.useRef({ width: 900, height: 560 })
      const sceneRef = React.useRef({ hits: [], screen: new Map() })
      // LOD 亮星集合按 graph 引用缓存：每帧重排 5000 个节点是白烧 CPU，
      // 只有取到新数据（graph 换引用）时才重算一次
      const lodRef = React.useRef({ graph: null, brightIds: new Set() })
      const drawRef = React.useRef(() => {})
      const orbitRef = React.useRef(true)
      const visibleRef = React.useRef(true)
      const rafRef = React.useRef(null)
      const loopRef = React.useRef(null)
      // 开场状态放 ref、不放 state：它每帧都变，进 React 会变成每帧重渲染
      const introRef = React.useRef({ active: false, done: false, startedAt: 0, flashId: null })
      const vignetteRef = React.useRef(null)
      // 无限皮肤的曲线流动进度（弧度）。放 ref 而不是 state：它每帧都变，
      // 进 React 就是每帧一次重渲染。自转关掉时冻结在这个值上。
      const infinityFlowRef = React.useRef(0)
      // 神经皮肤的云团自转角，同样受"自转"开关控制（视频背景仍在播，但图案可以停）
      const neuralSpinRef = React.useRef(0)
      // 小鸽子的轨道进度（弧度）：所有星点共用同一个进度，各圈再按自己的倍率推算角度
      const doveFlowRef = React.useRef(0)
      // 云团沿两条星环公转的相位（比自转快一点，才看得出绕环走）
      const neuralOrbitRef = React.useRef(0)
      // 上一帧时间戳：按真实时间推进动画，不依赖帧率
      const lastFrameRef = React.useRef(0)

      // 无限皮肤的平面相机：zoom + 视角中心。进页面直接给固定机位，没有推近动画。
      // 星环的屏幕落点偏移（背景是另一套，永远完整显示不动；星环本身自由拖动）
      const planeRef = React.useRef({ offsetX: 0, offsetY: 0, baseScale: 0, zoom: 1 })

      // 银河全图的「铺满画布」倍率缓存（2026-11-26）：key 是画布尺寸 + 单盘/双盘，
      // layout 用引用比对。拖动、缩放手感不受影响，只有换数据集或改窗口才重算。
      const fitRef = React.useRef({ key: '', layout: null, unit: 0 })

      React.useEffect(() => {
        let alive = true
        // 缓存命中就直接用：切页签会卸载本组件，重挂时不该再打一次 ES。
        // 60s 的窗口是权衡结果——记忆写得不算频，但「刚存完就去看」要对得上。
        const cached = GRAPH_CACHE.get(scope)
        if (cached !== undefined && Date.now() - cached.at < GRAPH_CACHE_TTL_MS) {
          setState({ loading: false, error: '', data: cached.data })
          return () => {
            alive = false
          }
        }
        setState({ loading: true, error: '', data: null })
        // 不传 limit：由后端 GRAPH_DEFAULT_NODES 决定（阶段 15 起是单盘 5000）。
        // 上限从「前端写死 300」移到后端常量后，调上限不用再动前端。
        apiGet('/graph', { scope })
          .then((data) => {
            if (!alive) return
            GRAPH_CACHE.set(scope, { data, at: Date.now() })
            setState({ loading: false, error: '', data })
          })
          .catch((error) => {
            if (alive) setState({ loading: false, error: String(error.message ?? error), data: null })
          })
        return () => {
          alive = false
        }
      }, [scope])

      // 尺寸跟随容器。布局与画布尺寸无关（世界坐标），这里只影响投影与画布像素。
      React.useEffect(() => {
        const element = wrapRef.current
        if (element === null) return
        const measure = () => {
          const rect = element.getBoundingClientRect()
          if (rect.width > 0 && rect.height > 0) setSize({ width: Math.round(rect.width), height: Math.round(rect.height) })
        }
        measure()
        const observer = new ResizeObserver(measure)
        observer.observe(element)
        return () => observer.disconnect()
      }, [])

      // 页签切走 / 滚出视口时停掉动画：星图不该在后台一直烧 CPU
      React.useEffect(() => {
        const element = wrapRef.current
        if (element === null) return
        const observer = new IntersectionObserver((entries) => {
          const entry = entries[0]
          visibleRef.current = entry?.isIntersecting === true
          if (visibleRef.current) {
            // 重新可见：先把循环拉起来，再补画一帧（避免「切回来不自转」）
            loopRef.current?.()
            drawRef.current()
          }
        }, { threshold: 0.02 })
        observer.observe(element)
        return () => observer.disconnect()
      }, [])

      React.useEffect(() => {
        orbitRef.current = orbit
      }, [orbit])

      // 预设相机：聚焦时拉近，返回全图时退回。换皮肤时用该皮肤的默认机位
      React.useEffect(() => {
        const preset = SKIN_CAM[skin] ?? GALAXY_CAM
        camRef.current = {
          ...preset,
          dist: focusId === null ? preset.dist : 880,
        }
        drawRef.current()
      }, [focusId, skin])

      // 类型隐藏：先裁节点、再裁两端有点的边（连线不能存活在没有端点的图上）
      const visibleData = React.useMemo(() => {
        if (state.data === null) return null
        if (hiddenTypes.size === 0) return state.data
        const nodes = state.data.nodes.filter((node) => !hiddenTypes.has(node.type))
        const kept = new Set(nodes.map((node) => node.id))
        const edges = state.data.edges.filter((edge) => kept.has(edge.source) && kept.has(edge.target))
        const clusters = new Map()
        for (const node of nodes) {
          const entry = clusters.get(node.domain)
          if (entry === undefined) clusters.set(node.domain, { domain: node.domain, count: 1 })
          else entry.count += 1
        }
        return {
          ...state.data,
          nodes,
          edges,
          clusters: [...clusters.values()].sort((a, b) => b.count - a.count),
          stats: {
            ...state.data.stats,
            nodes: nodes.length,
            edges: edges.length,
            orphans: nodes.filter((node) => node.degree === 0).length,
          },
        }
      }, [state.data, hiddenTypes])

      const model = React.useMemo(() => {
        if (visibleData === null) return null
        // 小鸽子是"星点贴背景"的平面皮肤：聚焦会换一套球壳布局，和背景完全错位，
        // 所以这套皮肤下 focusId 一律当作没有（点击不聚焦，悬停照旧）
        if (focusId === null || skin === 'dove') {
          // 无限版不进双盘：一条 8 字承载两个库（左瓣个人、右瓣团队），
          // 双盘会把图案推出画面，还会把流动状态丢掉
          if (skin === 'infinity') {
            return { graph: visibleData, layout: layoutInfinity(visibleData), focused: null }
          }
          // 小鸽子的星点贴在背景像素上，不走双盘：两张盘会把轨道推到一起
          if (skin === 'dove') {
            return { graph: visibleData, layout: layoutDove(visibleData), focused: null }
          }
          const layoutOf = skin === 'neural' ? layoutNeural : layoutGalaxy
          // 神经的云团边缘很散，双盘间距收窄才像一个整体（银河仍是 90）
          return {
            graph: visibleData,
            layout: skin === 'neural'
              ? layoutDualDisk(visibleData, layoutOf, 20, 600)
              : layoutDualDisk(visibleData, layoutOf, 90, 560),
            focused: null,
          }
        }
        const sub = subgraphOf(visibleData, focusId, 2)
        return { graph: sub, layout: layoutFocusGalaxy(sub), focused: focusId }
      }, [visibleData, focusId, skin])

      const colorMap = React.useMemo(() => {
        const map = new Map()
        const clusters = model?.graph.clusters ?? []
        const palette = SKIN_PALETTES[skin] ?? GRAPH_PALETTE
        for (const node of model?.graph.nodes ?? []) map.set(node.id, colorOfDomain(node.domain, clusters, palette))
        return map
      }, [model, skin])

      // 双盘与单盘切换时把相机拉远/拉回一次；只在「双盘与否」翻转时动，避免打架
      const dualRef = React.useRef(false)
      React.useEffect(() => {
        const dual = (model?.layout?.disks?.length ?? 0) > 0
        if (dual === dualRef.current) return
        dualRef.current = dual
        const preset = SKIN_CAM[skin] ?? GALAXY_CAM
        camRef.current = { ...preset, dist: preset.dist * (dual ? 1.7 : 1) }
        drawRef.current()
      }, [model, skin])

      // ── 皮肤素材（2026-11-18）────────────────────────────────────────────
      // 立绘与视频都按需加载：选银河的人不该为一个背景视频付 2.7 MiB 的流量。
      // 加载完成要清掉背景缓存并补画一帧，否则背景会停在"素材没到位"的那一版。
      React.useEffect(() => {
        setAssetNote('')
        if (skin === 'infinity') {
          ensureSkinImage(
            () => {
              // 加载成功（含换地址后重试成功）就把红字清掉
              setAssetNote('')
              backdropRef.current = null
              drawRef.current()
            },
            (message) => setAssetNote(message),
          )
        }
        if (skin === 'neural' || skin === 'dove') {
          const video = ensureSkinVideo(skin)
          const wake = () => {
            setAssetNote('')
            backdropRef.current = null
            loopRef.current?.()
            drawRef.current()
          }
          const note = () => setAssetNote(SKIN_ASSET.videoError[skin] || '背景视频加载失败')
          video.addEventListener('loadeddata', wake)
          video.addEventListener('error', note)
          // 已经加载过的（切回来）不会再有事件，主动补一次
          if (video.readyState >= 2) wake()
          if (SKIN_ASSET.videoError[skin] !== '') setAssetNote(SKIN_ASSET.videoError[skin])
          return () => {
            video.removeEventListener('loadeddata', wake)
            video.removeEventListener('error', note)
          }
        }
        return undefined
      }, [skin])

      /**
       * 用户一动手，开场就立刻收尾。
       *
       * 别让 2.8 秒的动画挡在操作前面：想拖、想缩放、想点星的时候，
       * 等它放完再响应会显得很迟钝。收尾是硬切（camDist 直接回到 cam.dist），
       * 此刻注意力在鼠标上，跳变不明显。
       */
      const skipIntro = () => {
        const intro = introRef.current
        if (!intro.active) return
        intro.active = false
        intro.done = true
      }

      /** 世界坐标 → 屏幕坐标。focal/dist 是透视，unit 让盘在任意画布上都差不多大。 */
      const pickAt = (mx, my) => {
        let best = null
        let bestScore = Infinity
        for (const hit of sceneRef.current.hits) {
          const dist = Math.hypot(hit.x - mx, hit.y - my)
          const reach = Math.max(16, hit.r + 11)
          if (dist > reach) continue
          // 近的（z 小）优先：重叠处点最前面的那颗
          const score = dist - hit.z * 0.0004
          if (score < bestScore) {
            bestScore = score
            best = hit
          }
        }
        return best
      }

      drawRef.current = () => {
        const canvas = canvasRef.current
        const wrap = wrapRef.current
        if (canvas === null || wrap === null || model === null || !visibleRef.current) return
        // 容器尺寸每帧现读：ResizeObserver 的回调可能还没到，
        // 用 state 里的旧值会让画布停在上一档尺寸、右下留一大块空
        const rect = wrap.getBoundingClientRect()
        const width = Math.max(1, Math.round(rect.width))
        const height = Math.max(1, Math.round(rect.height))
        viewportRef.current = { width, height }
        const dpr = Math.min(2, window.devicePixelRatio || 1)
        const pixelW = Math.max(1, Math.round(width * dpr))
        const pixelH = Math.max(1, Math.round(height * dpr))
        if (canvas.width !== pixelW || canvas.height !== pixelH) {
          canvas.width = pixelW
          canvas.height = pixelH
          canvas.style.width = `${width}px`
          canvas.style.height = `${height}px`
          backdropRef.current = null
        }
        const ctx = canvas.getContext('2d')
        if (ctx === null) return
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
        ctx.globalAlpha = 1
        ctx.globalCompositeOperation = 'source-over'

        // ── 开场动画（本次页面生命周期只播一次）────────────────────────────
        // 黑场 → 背景淡入 → 星点按各自延迟逐个点亮 → 镜头推近 → 最新一颗"叮"
        const intro = introRef.current
        let introT = Infinity
        if (intro.active) {
          introT = performance.now() - intro.startedAt
          if (introT >= INTRO.total) {
            intro.active = false
            intro.done = true
          }
        }
        const introPlaying = intro.active
        const clamp01 = (value) => Math.max(0, Math.min(1, value))
        // 每颗星的点亮进度：用 id 哈希错开，才是一颗颗亮起来，而不是整体淡入
        const litOf = (seed) => {
          if (!introPlaying) return 1
          return clamp01((introT - (INTRO.black + (seed ?? 0) * INTRO.light)) / 260)
        }

        // 背景：尺寸 / 皮肤 / 素材就绪状态不变就复用离屏缓存，不每帧重画渐变
        let backdrop = backdropRef.current
        if (backdrop === null || backdrop.width !== width || backdrop.height !== height || backdrop.skin !== skin) {
          backdrop = buildSkinBackdrop(skin, width, height, dpr)
          backdropRef.current = backdrop
        }
        // 无限皮肤的平面相机：固定机位，不做"全景 → 推近"的动画。
        // 尺寸变化时重算一次倍率，用户没手动缩放过就跟着走。
        if (skin === 'infinity' && focusId === null) {
          // 落点与缩放都只跟画布尺寸走（contain 后光带在屏幕上的位置会变）
          const plane = planeRef.current
          const fitted = fitInfinityPlane(width, height)
          plane.offsetX = fitted.offsetX
          plane.offsetY = fitted.offsetY
          // 正交投影没有近大远小：星环宽度按「立绘在屏幕上的宽度」算，左右两瓣才会严格等大。
          // contain 之后立绘比画布窄，所以这里不能再直接用 width —— 否则环会撑出图外。
          // baseScale 跟画布走、zoom 存用户滚轮的倍率，两者分开才不会被每帧覆盖。
          const flatUnit = Math.min(width, height) / 900
          const fit = infinityFit(width, height)
          plane.baseScale = (0.55 * (INFINITY_IMAGE.width * fit.scale) / (INFINITY_A * 2)) / flatUnit
        }

        if (introPlaying) {
          // 黑场：先铺纯黑再让背景自己淡出来，否则半透明会透出上一帧的残影
          ctx.fillStyle = '#000000'
          ctx.fillRect(0, 0, width, height)
          ctx.globalAlpha = clamp01(introT / INTRO.black)
        }
        // 神经 / 小鸽子：背景视频在最底层，压暗层（backdrop）叠在它上面
        if (skin === 'neural' || skin === 'dove') {
          const video = skinVideoOf(skin)
          if (skinVideoOkOf(skin) && video !== null && video.readyState >= 2) {
            drawCover(ctx, video, video.videoWidth, video.videoHeight, width, height)
            // 每 6 帧留一帧底：loop 回头的瞬间有的用它顶替
            VIDEO_FRAME_CACHE.tick = (VIDEO_FRAME_CACHE.tick + 1) % 6
            if (VIDEO_FRAME_CACHE.tick === 0) cacheVideoFrame(video)
          } else if (VIDEO_FRAME_CACHE.valid && VIDEO_FRAME_CACHE.canvas !== null) {
            // 循环间隙（readyState 掉到 1）：画上一帧，别铺深空
            drawCover(ctx, VIDEO_FRAME_CACHE.canvas, VIDEO_FRAME_CACHE.canvas.width, VIDEO_FRAME_CACHE.canvas.height, width, height)
          } else {
            // 第一次还没拿到任何帧：铺纯深空
            ctx.fillStyle = '#02040c'
            ctx.fillRect(0, 0, width, height)
          }
        }
        // 无限的立绘是**固定背景**：contain 完整显示、不随拖动与缩放移动，
        // 已经画进 backdrop 缓存，这里不再每帧重绘。
        ctx.drawImage(backdrop.canvas, 0, 0, width, height)
        ctx.globalAlpha = 1

        // 投影：三角函数一帧算一次。星尘有两千多个，逐点算 cos/sin 会明显掉帧。
        const cam = camRef.current
        // 开场推镜：从远处缓缓推到常态视距。结束那一刻 ease 正好到 1，
        // 与 cam.dist 连续，不会在动画结束的瞬间"啪"地跳一下。
        const pushT = introPlaying ? clamp01((introT - INTRO.pushStart) / (INTRO.pushEnd - INTRO.pushStart)) : 1
        const camDist = introPlaying
          ? cam.dist * INTRO_PUSH + (cam.dist - cam.dist * INTRO_PUSH) * (1 - Math.pow(1 - pushT, 3))
          : cam.dist
        const cy = Math.cos(cam.yaw)
        const sy = Math.sin(cam.yaw)
        const cp = Math.cos(cam.pitch)
        const sp = Math.sin(cam.pitch)
        const unit = Math.min(width, height) / 900
        // 银河全图：倍率按布局外接框铺满画布（2026-11-26）。
        // 只在布局 / 画布尺寸变化时重算：拖动与滚轮改的是 yaw/pitch/dist，
        // 倍率若跟着变，盘会一边转一边忽大忽小。
        // 聚焦视图（球壳）与其它皮肤仍走上面的死常数，观感一字不改。
        let viewUnit = unit
        if (skin === 'galaxy' && focusId === null) {
          const dual = (model.layout.disks ?? []).length > 0
          const preset = SKIN_CAM.galaxy ?? GALAXY_CAM
          const key = `${width}x${height}:${dual ? 1 : 0}`
          const fit = fitRef.current
          if (fit.key !== key || fit.layout !== model.layout) {
            // 双盘时相机在 y 轴上退到 1.7 倍（见 dualRef 那段），量尺寸要用同一档视距，
            // 否则倍率会按"更近的机位"算，盘一露头就被放大到画布外
            const camForFit = { ...preset, dist: preset.dist * (dual ? 1.7 : 1) }
            fitRef.current = { key, layout: model.layout, unit: galaxyFitUnit(model.layout, camForFit, width, height) }
          }
          viewUnit = fitRef.current.unit
        }
        // 无限皮肤（全图模式）走平面变换：只有缩放 + 平移，背景图片与星点共用同一个 zoom。
        // 聚焦模式仍然走 3D——那里的布局是球壳，平面化会把邻居压成一圈。
        const plane = skin === 'infinity' && focusId === null ? planeRef.current : null
        const project = (px, py, pz) => {
          // 小鸽子：设计坐标 → 屏幕，缩放与 drawCover 完全一致（cover 铺满 + 居中）。
          // 星点要贴背景像素，就不能走 3D：相机一转、一缩放，星点立刻脱离轨迹。
          if (skin === 'dove') {
            const scale = Math.max(width / DOVE_DESIGN.w, height / DOVE_DESIGN.h)
            const offX = (width - DOVE_DESIGN.w * scale) / 2
            const offY = (height - DOVE_DESIGN.h * scale) / 2
            return { x: offX + px * scale, y: offY + py * scale, z: pz, k: scale }
          }
          if (plane !== null) {
            // 星环走 3D 环绕（拖动 = yaw/pitch），但**不用透视**：
            // 有透视时两瓣的前后分层会让近的那瓣被放大、远的那瓣被缩小，
            // 数据一偏就成"一边大一边小"（2026-11-18 用户两次反馈）。
            // 正交投影下同一个 x 永远同一个大小，两瓣严格等大；深度只留给遮挡排序。
            const x1p = px * cy - pz * sy
            const z1p = px * sy + pz * cy
            const y2p = py * cp - z1p * sp
            const z2p = py * sp + z1p * cp
            const k = unit * plane.baseScale * plane.zoom
            return {
              x: width / 2 + plane.offsetX + x1p * k,
              y: height / 2 + plane.offsetY + y2p * k,
              z: z2p,
              k,
            }
          }
          const x1 = px * cy - pz * sy
          const z1 = px * sy + pz * cy
          const y2 = py * cp - z1 * sp
          const z2 = py * sp + z1 * cp
          const persp = cam.focal / Math.max(120, cam.focal + z2 + camDist * 0.35)
          // 神经整体再收一档：云团要留边，别顶满画布（用户按"全部"定的大小）
          const k = persp * viewUnit * (skin === 'neural' ? 0.86 : 1)
          return { x: width / 2 + x1 * k, y: height / 2 + y2 * k, z: z2, k }
        }

        // 星系核的呼吸：一涨一缩的暖光，把视线拉向中心。
        // 双盘模式下每个盘心各有一颗、相位错开一点——像两颗各自跳着的心。
        // 神经皮肤换成"每团荧光一盏核"，无限皮肤换成中心一盏冷白（8 字自交点）。
        const pulsePhase = performance.now() * 0.0015
        const coreSpots = (model.layout.disks ?? []).map((disk, index) => ({
          x: disk.x, z: disk.z, scale: disk.r, phase: index * 0.9,
        }))
        if (coreSpots.length === 0) {
          if (skin === 'neural' && (model.layout.clouds?.length ?? 0) > 0) {
            const palette = SKIN_PALETTES[skin] ?? GRAPH_PALETTE
            model.layout.clouds.forEach((cloud, index) => {
              coreSpots.push({
                x: cloud.x, z: cloud.z, scale: cloud.r * 0.74,
                phase: index * 0.9,
                color: colorOfDomain(cloud.domain, model.graph.clusters ?? [], palette),
              })
            })
          } else if (skin === 'infinity') {
            coreSpots.push({ x: 0, y: 0, z: 0, scale: INFINITY_A * 0.62, phase: 0, color: '#dfeaff' })
          } else if (skin === 'dove') {
            // 记忆球本身就是画里的光源：只给它一层极淡的呼吸，别把人物盖过去
            coreSpots.push({
              x: DOVE_CENTER.x, y: DOVE_CENTER.y, z: 0,
              scale: 118, phase: 0, color: '#dbe6ff',
            })
          } else {
            coreSpots.push({ x: 0, z: 0, scale: GALAXY_R1, phase: 0 })
          }
        }
        const coreWake = litOf(0.2)
        ctx.globalCompositeOperation = 'lighter'
        for (const spot of coreSpots) {
          const center = project(spot.x, spot.y ?? 0, spot.z)
          const breathe = 0.5 + 0.5 * Math.sin(pulsePhase + spot.phase)
          // 神经的核是"荧光团的心"，要比银河的核更散更大；无限的核是过曝的恒星，略大
          const sizeScale = skin === 'neural' ? 2.6 : skin === 'infinity' ? 2.1 : 1.9
          const coreSize = spot.scale * center.k * sizeScale * (0.9 + breathe * 0.16)
          // 双盘时两个核会有一部分重叠，lighter 叠加容易过曝 → 单核 alpha 压得很低
          const baseAlpha = skin === 'neural' ? 0.045 : skin === 'infinity' ? 0.09 : 0.07
          const pulseAlpha = skin === 'infinity' ? 0.1 : 0.07
          ctx.globalAlpha = (baseAlpha + breathe * pulseAlpha) * coreWake
          const coreImage = coreSprite(spot.color)
          ctx.drawImage(coreImage, center.x - coreSize / 2, center.y - coreSize / 2, coreSize, coreSize)
        }
        ctx.globalAlpha = 1

        // 星尘：铺底噪。极小的点，不参与拾取，也不连任何记忆。
        // 无限皮肤改成沿双纽线撒（环上密、环外疏）；神经皮肤不撒——参考图里只有荧光团。
        // 双盘时的无限不画星尘：两张盘各自缩放，一份全局星尘无法同时贴合两张盘。
        const dualDisks = (model.layout.disks ?? []).length > 0
        const dust = skin === 'neural'
          ? null
          : skin === 'infinity'
            ? (dualDisks ? null : infinityDust(2600))
            : skin === 'dove'
              ? doveDust(1600)
              // 3800 → 4600（2026-11-26）：盘铺满画布后同一份底噪摊在更大的面积上
              // 会显得稀，按面积增幅补一点，"密实的盘"才不会变成"几颗散星"
              : galaxyDust(4600)
        if (dust !== null) {
          ctx.globalCompositeOperation = 'lighter'
          // 无限的星尘与节点是同一支笔：都用 t0 + 进度求位置，才会一起沿 8 字流动。
          // 银河的星尘是固定底噪，不参与流动。
          const flowProgress = skin === 'infinity'
            ? infinityFlowRef.current
            : skin === 'dove' ? doveFlowRef.current : 0
          for (const mote of dust) {
            let mx = mote.x
            let my = mote.y
            let mz = mote.z
            if (skin === 'dove') {
              // 与小鸽子的节点同一支笔：角度 = 起始角 + 进度 × 该圈倍率
              const dpoint = doveTrackPoint(mote.k, mote.theta + flowProgress * mote.speed)
              mx = dpoint.x + dpoint.c * mote.offset
              my = dpoint.y + dpoint.s * mote.offset
              mz = 0
            } else if (skin === 'infinity') {
              const mt = mote.t + flowProgress
              const point = infinityPoint(mt)
              const normal = infinityNormal(mt)
              mx = point.x + normal.x * mote.offset
              my = point.y + normal.y * mote.offset + INFINITY_SEP * Math.sin(mt)
              mz = INFINITY_DEPTH * Math.sin(mt) + mote.z
            }
            const projected = project(mx, my, mz)
            // 景深：越远越糊。远处的星不画硬点，而是放大成一颗低 alpha 的光斑，
            // 近处才是清楚的实心小点——这是"镜头感"里最有效的一步。
            // 用 z/dist 而不是透视系数 k：k 里含画布尺寸的 unit，小画布上会把整盘误判成"远"。
            const blur = clamp01((projected.z / camDist - 0.14) / 0.5)
            // 星尘是 fillRect 画的实心小方块，不能像节点那样放大成光斑——放大会露出方角，
            // 所以这里只让它"变大一点点 + 明显变淡"，糊的感觉交给 alpha 做
            const size = Math.max(0.4, mote.size * projected.k * 1.7 * (1 + blur * 0.8))
            ctx.globalAlpha = mote.alpha * Math.min(1, projected.k * 1.15) * (1 - blur * 0.5) * litOf(mote.seed)
            ctx.fillStyle = mote.tone
            ctx.fillRect(projected.x, projected.y, size, size)
          }
        }

        const graph = model.graph
        const now = Date.now()
        // 旋转：两种皮肤各有自己的轴，统一按 spin 里存的角度算。
        //  · 无限：曲线上的节点沿 8 字流动（t0 + 进度），孤点绕中心慢转；
        //  · 神经：绕 Y 轴（每团荧光自转），相位按 domain 错开。
        // cos/sin 按中心对象缓存：几千个节点也只要"簇数"次三角函数。
        const flow = model.layout.flow ?? null
        const flowProgress = infinityFlowRef.current
        const spinMap = model.layout.spin ?? null
        // 小鸽子：轨道表 + 共享进度；呼吸用真实时间，关掉自转也照常明灭
        const doveOrbit = model.layout.orbit ?? null
        const doveProgress = doveFlowRef.current
        const doveTime = performance.now() * 0.001
        const neuralSpin = neuralSpinRef.current
        const neuralOrbit = neuralOrbitRef.current
        const spinTrig = new Map()
        const points = []
        for (const node of graph.nodes) {
          const world = model.layout.positions.get(node.id)
          if (world === undefined) continue
          let wx = world.x
          let wy = world.y
          let wz = world.z
          // 曲线上的节点：位置完全由曲线参数决定，不再看 positions 里的静态坐标
          const onCurve = flow === null ? undefined : flow.get(node.id)
          // 小鸽子：角度 = 起始角 + 共享进度 × 该圈倍率；半径由轨道表插值给出，
          // 所以星点一边绕球心转，一边跟着背景丝带起伏
          const doveEntry = doveOrbit === null ? undefined : doveOrbit.get(node.id)
          let doveFade = 1
          if (doveEntry !== undefined) {
            const dpoint = doveTrackPoint(doveEntry.k, doveEntry.theta + doveProgress * doveEntry.speed)
            const along = doveEntry.along ?? 0
            wx = dpoint.x + dpoint.c * doveEntry.offset + dpoint.tx * along
            wy = dpoint.y + dpoint.s * doveEntry.offset + dpoint.ty * along
            wz = 0
            // 转到人物身上就别画了；贴边的那一格半透明，看起来是"绕到人后面去"
            const occ = doveOcclusion(wx, wy)
            if (occ === 2) continue
            if (occ === 1) doveFade = 0.22
          } else if (onCurve !== undefined) {
            const t = onCurve.t + flowProgress
            const point = infinityPoint(t)
            const normal = infinityNormal(t)
            wx = point.x + normal.x * onCurve.offset
            wy = point.y + normal.y * onCurve.offset + INFINITY_SEP * Math.sin(t)
            // 深度跟着 t 走：两瓣一前一后，中心交叉处拉开层次
            wz = INFINITY_DEPTH * Math.sin(t) + onCurve.zJitter
          } else if (spinMap !== null) {
            const entry = spinMap.get(node.id)
            if (entry !== undefined) {
              let trig = spinTrig.get(entry)
              if (trig === undefined) {
                const angle = entry.phase + (entry.plane === 'xy' ? flowProgress : neuralSpin)
                trig = { c: Math.cos(angle), s: Math.sin(angle) }
                spinTrig.set(entry, trig)
              }
              if (entry.plane === 'xy') {
                // 绕 Z 轴：只动 x / y，z（厚度）不参与
                const lx = world.x - entry.cx
                const ly = world.y - entry.cy
                wx = entry.cx + lx * trig.c - ly * trig.s
                wy = entry.cy + lx * trig.s + ly * trig.c
              } else {
                // 先沿环公转：簇心从 ring.t0 走到 ring.t0 + 相位
                let cx = entry.cx
                let cz = entry.cz
                if (entry.ring !== undefined) {
                  const rt = entry.ring.t0 + neuralOrbit
                  const rx0 = NEURAL_RING_A * Math.cos(rt) * entry.ring.shrink
                  const rz0 = NEURAL_RING_B * Math.sin(rt) * entry.ring.shrink
                  cx = rx0 * entry.ring.c - rz0 * entry.ring.s
                  cz = rx0 * entry.ring.s + rz0 * entry.ring.c
                }
                // 再叠簇内自转
                const lx = world.x - entry.cx
                const lz = world.z - entry.cz
                wx = cx + lx * trig.c - lz * trig.s
                wz = cz + lx * trig.s + lz * trig.c
              }
            }
          }
          const projected = project(wx, wy, wz)
          points.push({
            node,
            world,
            screen: projected,
            color: colorMap.get(node.id) ?? '#6b8cff',
            seed: hashUnit(node.id + '#intro'), // 开场逐个点亮的稳定延迟
            // 淡入淡出：每颗星自己的相位与周期（4~11 秒），整屏不会同步闪
            // 其它皮肤没有这套节奏，恒为 1，等于不介入
            breath: doveEntry === undefined
              ? 1
              : (0.2 + 0.6 * (0.5 + 0.5 * Math.sin(doveTime * doveEntry.rate + doveEntry.phase))) * doveFade,
          })
        }
        // 远的先画，近的盖上去。
        // 阶段 15 验收实测：10000 点时每帧全排序约占 4ms（p95 从 14ms 涨到 19.6ms），
        // 而绘制顺序只需要「远处的先落笔」——256 个桶下同桶内的 z 差不到 3px，肉眼分不出来。
        // 所以改成按 z 分桶（O(n)），桶内保持原序（稳定：同一份数据每次画法一致）。
        {
          let zMin = Infinity
          let zMax = -Infinity
          for (const item of points) {
            if (item.screen.z < zMin) zMin = item.screen.z
            if (item.screen.z > zMax) zMax = item.screen.z
          }
          const span = zMax - zMin
          if (span > 0) {
            const DEPTH_BUCKETS = 256
            const buckets = Array.from({ length: DEPTH_BUCKETS }, () => [])
            for (const item of points) {
              // z 越大越远 → 落进更靠前的桶（先画）
              const index = Math.min(DEPTH_BUCKETS - 1, Math.floor(((zMax - item.screen.z) / span) * DEPTH_BUCKETS))
              buckets[index].push(item)
            }
            points.length = 0
            for (const bucket of buckets) for (const item of bucket) points.push(item)
          }
        }

        const screenOf = new Map()
        const seedOf = new Map()
        for (const item of points) {
          screenOf.set(item.node.id, item.screen)
          seedOf.set(item.node.id, item.seed)
        }

        // 结构薄雾：跟着相机转，所以每帧重画。
        //  · 银河：三条旋臂的雾带
        //  · 无限：双纽线本身画成一条发光的绳，星点浮在它上面
        //  · 神经：每团荧光一圈很淡的云气
        ctx.globalCompositeOperation = 'lighter'
        ctx.lineCap = 'round'
        if (skin === 'infinity') {
          // 双盘的无限不画这条绳：两份图案各自缩放，一条全局曲线贴不上，宁可不画
          if (!dualDisks) {
            // 轨迹本身是静止的：动的是星点（笔尖），不是纸
            for (const pass of [
              { color: 'rgba(150,190,255,1)', width: 54, alpha: 0.035 },
              { color: 'rgba(238,246,255,1)', width: 9, alpha: 0.05 },
            ]) {
              ctx.globalAlpha = pass.alpha
              ctx.strokeStyle = pass.color
              // 平面模式下线宽跟着 zoom 走，特写时才不会变细成丝
              ctx.lineWidth = pass.width * unit
              ctx.beginPath()
              for (let i = 0; i <= 180; i += 1) {
                const t = (i / 180) * Math.PI * 2
                const point = infinityPoint(t)
                // 绳也走同样的深度：两瓣一前一后，交叉处才看得出谁在上面
                const projected = project(point.x, point.y + INFINITY_SEP * Math.sin(t), INFINITY_DEPTH * Math.sin(t))
                if (i === 0) ctx.moveTo(projected.x, projected.y)
                else ctx.lineTo(projected.x, projected.y)
              }
              ctx.closePath()
              ctx.stroke()
            }
          }
        } else if (skin === 'dove') {
          // 轨迹本身已经在背景里了，这里只补一圈几乎看不见的轨道提示——
          // 星点在转的时候，有这条淡线才读得出"多圈"
          const dovePalette = [
            'rgba(200,220,255,1)', 'rgba(220,205,255,1)', 'rgba(255,236,214,1)',
            'rgba(196,232,255,1)', 'rgba(255,214,228,1)',
          ]
          for (let k = 0; k < DOVE_ELLIPSES.length; k += 1) {
            ctx.globalAlpha = 0.055
            ctx.strokeStyle = dovePalette[k % dovePalette.length]
            ctx.lineWidth = Math.max(0.7, 0.9 * unit)
            ctx.beginPath()
            for (let i = 0; i <= 180; i += 1) {
              const point = doveTrackPoint(k, (i / 180) * DOVE_TAU)
              const projected = project(point.x, point.y, 0)
              if (i === 0) ctx.moveTo(projected.x, projected.y)
              else ctx.lineTo(projected.x, projected.y)
            }
            ctx.closePath()
            ctx.stroke()
          }
        } else if (skin === 'neural') {
          // 两条交叉的神经纤维环：一个水平、一个绕 X 轴倾斜约 60°，
          // 套在人物周围与星团共存（参考图里就是这种「环 + 团」的层次）。
          // 环是纯装饰，不承载数据，也不参与拾取。
          // 两条椭圆的交叉星环：由**稠密的星点**串成，线条只留一层几乎看不见的底。
          // 两个椭圆同心、倾角相反，所以在中心附近交叉；星团也贴着这两条线分布。
          const rings = [
            { rot: NEURAL_RING_TILT, color: 'rgba(150,205,255,1)', lineAlpha: 0.012 },
            { rot: -NEURAL_RING_TILT, color: 'rgba(150,255,225,1)', lineAlpha: 0.01 },
          ]
          rings.forEach((ring, ringIndex) => {
            const rc = Math.cos(ring.rot)
            const rs = Math.sin(ring.rot)
            // 底色细线（几乎只作结构提示）
            ctx.globalAlpha = ring.lineAlpha
            ctx.strokeStyle = ring.color
            ctx.lineWidth = Math.max(0.8, 1.1 * unit)
            ctx.beginPath()
            for (let i = 0; i <= 120; i += 1) {
              const t = (i / 120) * Math.PI * 2
              const x0 = NEURAL_RING_A * Math.cos(t)
              const z0 = NEURAL_RING_B * Math.sin(t)
              const point = project(x0 * rc - z0 * rs, 0, x0 * rs + z0 * rc)
              if (i === 0) ctx.moveTo(point.x, point.y)
              else ctx.lineTo(point.x, point.y)
            }
            ctx.closePath()
            ctx.stroke()

            // 星点本身：每环 900 颗，**随机铺开**而不是沿参数等距排队——
            // 等距会排成一条线，随机 + 径向/纵向散开才像一团星海绕着椭圆分布
            for (let i = 0; i < 900; i += 1) {
              const t = hashUnit(`nrt-${ringIndex}-${i}`) * Math.PI * 2
              const thin = 0.72 + Math.pow(hashUnit(`nrw-${ringIndex}-${i}`), 1.4) * 0.62
              const x0 = NEURAL_RING_A * Math.cos(t) * thin
              const z0 = NEURAL_RING_B * Math.sin(t) * thin
              const y0 = (hashUnit(`nry-${ringIndex}-${i}`) - 0.5) * 90
              const point = project(x0 * rc - z0 * rs, y0, x0 * rs + z0 * rc)
              const size = 0.6 + hashUnit(`nrs-${ringIndex}-${i}`) * 1.5
              ctx.globalAlpha = 0.12 + hashUnit(`nra-${ringIndex}-${i}`) * 0.4
              ctx.fillStyle = hashUnit(`nrc-${ringIndex}-${i}`) > 0.82 ? 'rgba(255,236,214,1)' : 'rgba(208,232,255,1)'
              ctx.fillRect(point.x, point.y, size, size)
            }
          })

          // 云团气：每簇一盏大而淡的径向光，颜色跟簇色走
          const palette = SKIN_PALETTES[skin] ?? GRAPH_PALETTE
          const clouds = model.layout.clouds ?? []
          for (const cloud of clouds) {
            const center = project(cloud.x, 0, cloud.z)
            const size = cloud.r * center.k * 2.4
            ctx.globalAlpha = 0.05
            ctx.drawImage(glowSprite(colorOfDomain(cloud.domain, model.graph.clusters ?? [], palette)),
              center.x - size / 2, center.y - size / 2, size, size)
          }
        } else {
          // 雾带只求隐约可见：这里是 lighter 叠加，两层会累加，过亮会盖过星点
          for (const pass of [{ color: 'rgba(120,165,255,1)', width: 66, alpha: 0.02 }, { color: 'rgba(255,170,205,1)', width: 28, alpha: 0.011 }]) {
            ctx.globalAlpha = pass.alpha
            ctx.strokeStyle = pass.color
            ctx.lineWidth = pass.width * unit
            for (let arm = 0; arm < GALAXY_ARMS; arm += 1) {
              ctx.beginPath()
              for (let i = 0; i <= 64; i += 1) {
                // 与布局共用 galaxyArmAngle：雾带和节点才会贴在同一条曲线上
                const rr = GALAXY_R0 * 0.55 + (i / 64) * (GALAXY_R1 + 70 - GALAXY_R0 * 0.55)
                const theta = galaxyArmAngle(arm, rr)
                const projected = project(Math.cos(theta) * rr, 0, Math.sin(theta) * rr)
                if (i === 0) ctx.moveTo(projected.x, projected.y)
                else ctx.lineTo(projected.x, projected.y)
              }
              ctx.stroke()
            }
          }
        }

        // 边：加色混合，弱边压得很低，避免 600 条线糊成一片
        ctx.lineCap = 'round'
        // 双透镜的「团队调暗」：只看 team 边的两端是否都属于被调暗的一侧
        const scopeOf = new Map(graph.nodes.map((node) => [node.id, node.scope]))
        for (const edge of graph.edges) {
          const a = screenOf.get(edge.source)
          const b = screenOf.get(edge.target)
          if (a === undefined || b === undefined) continue
          const active = hover !== null && (hover === edge.source || hover === edge.target)
          const fog = Math.max(0.18, Math.min(1, 0.95 - (a.z + b.z) * 0.00035))
          // 边的亮度按屏幕长度衰减：同臂的短边清楚，跨臂的长线自然淡掉。
          // 否则 601 条长线叠起来会变成一层网，把星点和旋臂全盖住。
          const span = Math.hypot(a.x - b.x, a.y - b.y)
          // 跨臂的长边全局不画：601 条叠起来就是一层网。鼠标悬停某个节点时
          // 才把它的全部边（含长边）亮出来，结构信息不丢，画面先干净。
          // 无限 / 神经两版更克制：参考图里几乎没有连线，静息状态只留极淡的短边。
          if (!active && span > (skin === 'galaxy' ? 170 : 120)) continue
          const near = Math.max(0.2, Math.min(1, 1 - span / 220))
          const dimEdge = dimTeam && scopeOf.get(edge.source) === 'team' && scopeOf.get(edge.target) === 'team'
          // 边要等两端都亮起来才出现：一条连着还没亮的星的线，看着像凭空画上去的
          const lit = introPlaying
            ? Math.min(litOf(seedOf.get(edge.source) ?? 0), litOf(seedOf.get(edge.target) ?? 0))
            : 1
          const restAlpha = skin === 'galaxy' ? 0.01 + edge.weight * 0.035 : (0.006 + edge.weight * 0.02) * 0.7
          ctx.globalAlpha = (active ? 0.62 : restAlpha) * fog * (active ? 1 : near) * (dimEdge && !active ? 0.25 : 1) * lit
          ctx.strokeStyle = active ? 'rgba(190,215,255,1)' : 'rgba(96,130,190,1)'
          ctx.lineWidth = (active ? 1.7 : 0.45 + edge.weight * 0.45) * Math.min(1.6, (a.k + b.k) * 1.4)
          ctx.beginPath()
          ctx.moveTo(a.x, a.y)
          ctx.lineTo(b.x, b.y)
          ctx.stroke()
        }

        // 节点：本体用正常混合保住领域色，只有光晕是半透明的径向渐变
        ctx.globalCompositeOperation = 'source-over'
        const hits = []
        const labels = []
        // ── LOD 分层（阶段 15）─────────────────────────────────────────────
        // 亮星集合：度数降序取前 GALAXY_LOD_BRIGHT 颗。缓存按 graph 引用判断，
        // 数据没换就不重排（5000 点每帧重排约 0.5ms，不值得）。
        if (lodRef.current.graph !== graph) {
          const bright = new Set()
          if (graph.nodes.length > GALAXY_LOD_BRIGHT) {
            const ranked = [...graph.nodes].sort((a, b) => b.degree - a.degree)
            for (let i = 0; i < GALAXY_LOD_BRIGHT && i < ranked.length; i += 1) bright.add(ranked[i].id)
          }
          // 空集合 = 「所有节点都是亮星」：节点数没超阈值，走原来的路径
          lodRef.current = { graph, brightIds: bright }
        }
        const brightIds = lodRef.current.brightIds
        const allBright = brightIds.size === 0
        const nodeCount = points.length
        // 亮度自适应：点越多，单点越暗，否则加色混合会把盘心叠成白团。
        // 用 sqrt 而不是线性——线性在 5000 点就压到下限、层次会塌。
        // 没超阈值时恒为 1，等于完全不介入。
        const alphaScale = nodeCount <= GALAXY_LOD_BRIGHT
          ? 1
          : Math.max(0.18, Math.min(1, Math.sqrt(GALAXY_LOD_BRIGHT / nodeCount)))
        // 节点画法的皮肤参数：半径曲线 / 光晕倍数 / 描边，三版共用同一段绘制流程
        const nodeStyle = SKIN_NODE_STYLE[skin] ?? SKIN_NODE_STYLE.galaxy
        for (const item of points) {
          const node = item.node
          const screen = item.screen
          const age = node.updatedAt === '' ? 365 : Math.min(365, (now - Date.parse(node.updatedAt)) / 86400000)
          const fresh = 1 - Math.min(1, age / 120)
          const depth = Math.min(1.6, Math.max(0.55, screen.k * 1.15))
          const isHover = hover === node.id
          const isFocus = model.focused === node.id
          // 半径拉开层次：度数取 0.75 次幂后差距更明显，再叠 id 哈希（0.72~1.32），
          // 少数大亮星 + 大量小点才像星图，全都一样大就成撒豆子了
          const sizeJitter = 0.8 + hashUnit(node.id + '#sz') * 0.5
          // 景深：远处的星画小一圈，把"体量"让给放大的柔光，近处才是一颗硬点
          const blur = clamp01((screen.z / camDist - 0.14) / 0.5)
          const radius = (nodeStyle.base + Math.pow(Math.min(8, node.degree), nodeStyle.pow) * nodeStyle.mul) * sizeJitter * depth
            * (isHover || isFocus ? 1.3 : 1) * (1 - blur * nodeStyle.blur)

          // ── L2 星点：不画光晕、不进拾取、不出标签，只用 fillRect 点一下 ──
          // 悬停/聚焦的节点一律走完整路径，所以可交互的目标永远是有光晕的那颗，
          // 不会出现「看着是星点、点了却突然亮起来」的错位。
          const isBright = allBright || brightIds.has(node.id)
          if (!isBright && !isHover && !isFocus) {
            const dot = Math.max(0.6, radius * 0.9)
            ctx.globalAlpha = Math.min(1, (0.2 + fresh * 0.34) * (0.7 + depth * 0.3)
              * (1 - blur * 0.45)) * alphaScale
              * (dimTeam && node.scope === 'team' ? 0.3 : 1) * litOf(item.seed) * item.breath
            ctx.fillStyle = item.color
            ctx.fillRect(screen.x - dot / 2, screen.y - dot / 2, dot, dot)
            continue
          }

          // 亮度再按 id 抖一点：同一领域全一样亮会像一排灯，星点该有明暗层次
          const twinkle = 0.78 + hashUnit(node.id + '#b') * 0.4
          const dimNode = dimTeam && node.scope === 'team' && !isHover && !isFocus
          // 开场：最新那条记忆在最后一拍单独亮起来（过冲一下再回落），像"叮"的一声
          let flare = 0
          let flareT = 0
          if (introPlaying && node.id === intro.flashId) {
            const ft = (introT - INTRO.flashStart) / (INTRO.flashEnd - INTRO.flashStart)
            if (ft > 0 && ft < 1) {
              flareT = ft
              flare = Math.pow(Math.sin(ft * Math.PI), 0.65)
            }
          }
          const alpha = Math.min(1,
            (0.42 + fresh * 0.58) * (0.6 + depth * 0.5) * twinkle * (isHover ? 1.35 : 1)
              * (1 + flare * 0.9),
          ) * (dimNode ? 0.3 : 1) * litOf(item.seed) * item.breath
            // 亮星也要随总量略压（保底 0.55），否则 5000 点时一片白；
            // alphaScale === 1 表示没超阈值，此处完全不介入
            * (alphaScale === 1 ? 1 : Math.max(0.55, alphaScale))

          hits.push({ id: node.id, x: screen.x, y: screen.y, r: radius, z: screen.z })

          // 光晕用预渲染的径向渐变贴图：实心圆即使 alpha 很低，在暗背景上也能看到硬边，
          // 会变成一颗颗"圆盘"。贴图边缘是真渐变到 0，叠多少层都不会有轮廓。
          const sprite = glowSprite(item.color)
          const glowSize = radius * (isHover || isFocus ? nodeStyle.glowHover : node.degree >= 8 ? nodeStyle.glowHub : nodeStyle.glow)
            * (1 + blur * 2.4) * (1 + flare * nodeStyle.flare)
          // 远处那颗的柔光更淡更散：光斑本来就该比硬点暗，不然远星反而更抢眼
          ctx.globalAlpha = Math.min(1, alpha * (isHover || isFocus ? 1.05 : nodeStyle.glowAlpha) * (1 - blur * 0.3))
          ctx.drawImage(sprite, screen.x - glowSize / 2, screen.y - glowSize / 2, glowSize, glowSize)

          ctx.globalAlpha = alpha
          ctx.fillStyle = item.color
          ctx.beginPath()
          ctx.arc(screen.x, screen.y, radius, 0, Math.PI * 2)
          ctx.fill()

          // 团队记忆一圈白描边（个人 = 实心），两库不再同图混画但各自仍要能认
          // 神经皮肤不描边：参考图里荧光团之间没有硬轮廓
          if (nodeStyle.stroke && node.scope === 'team') {
            ctx.globalAlpha = Math.min(1, alpha + 0.15)
            ctx.strokeStyle = 'rgba(235,245,255,.7)'
            ctx.lineWidth = Math.min(1.4, radius * 0.16)
            ctx.beginPath()
            ctx.arc(screen.x, screen.y, radius, 0, Math.PI * 2)
            ctx.stroke()
          }
          if (isHover || isFocus) {
            ctx.globalAlpha = 0.95
            ctx.strokeStyle = '#ffffff'
            ctx.lineWidth = 1.3
            ctx.beginPath()
            ctx.arc(screen.x, screen.y, radius + 3.5, 0, Math.PI * 2)
            ctx.stroke()
          }
          // "叮"的外圈：一圈白光由内向外扩散、同时淡出。
          // alpha 跟 flare 同相（sin 曲线）而不是 (1-flare)——后者会在星最亮的那一刻把圈灭掉。
          if (flare > 0) {
            ctx.globalAlpha = Math.sin(flareT * Math.PI) * 0.75
            ctx.strokeStyle = 'rgba(255,255,255,1)'
            ctx.lineWidth = 1.6
            ctx.beginPath()
            ctx.arc(screen.x, screen.y, radius + 5 + flareT * 34, 0, Math.PI * 2)
            ctx.stroke()
          }

          // 标签候选：悬停 / 选中 / 度数高的前几颗（截图时临时关掉，避免把内部项目名带进配图）
          if (GALAXY_SHOW_LABELS && (isHover || isFocus || node.degree >= 6)) labels.push({ item, radius, score: node.degree + fresh * 2 })
        }

        // 暗角：四周压暗，视线收在中心。
        // 放在标签之前——标签是要读的，不能被一起压暗。
        // 无限 / 神经两版的边在背景里已经压过一轮，这里只补一层淡的，
        // 免得人物立绘被压成一块黑。
        ctx.globalCompositeOperation = 'source-over'
        ctx.globalAlpha = skin === 'galaxy' ? 1 : skin === 'dove' ? 0.3 : 0.45
        let vignette = vignetteRef.current
        if (vignette === null || vignette.width !== width || vignette.height !== height) {
          vignette = buildVignette(width, height, dpr)
          vignetteRef.current = vignette
        }
        ctx.drawImage(vignette.canvas, 0, 0, width, height)
        ctx.globalAlpha = 1

        // 标签：白字 + 深底衬，按分数取前 10 个并做碰撞剔除，否则会糊成一团
        ctx.globalCompositeOperation = 'source-over'
        ctx.globalAlpha = 1
        const placed = []
        labels.sort((a, b) => b.score - a.score)
        ctx.font = '12px "Microsoft YaHei", system-ui, sans-serif'
        for (const entry of labels.slice(0, 8)) {
          const text = String(entry.item.node.label).slice(0, 14)
          const widthText = Math.min(150, ctx.measureText(text).width)
          const boxX = entry.item.screen.x + entry.radius + 6
          const boxY = entry.item.screen.y - 9
          const box = [boxX - 4, boxY - 2, widthText + 10, 16]
          if (box[0] + box[2] > width - 6 || box[1] < 2 || box[1] + box[3] > height - 2) continue
          const collide = placed.some((other) => !(box[0] > other[0] + other[2] || box[0] + box[2] < other[0] || box[1] > other[1] + other[3] || box[1] + box[3] < other[1]))
          if (collide) continue
          placed.push(box)
          ctx.globalAlpha = 0.82
          ctx.fillStyle = 'rgba(5,9,18,.88)'
          ctx.beginPath()
          const rr = 4
          const [bx, by, bw, bh] = box
          ctx.moveTo(bx + rr, by)
          ctx.lineTo(bx + bw - rr, by)
          ctx.quadraticCurveTo(bx + bw, by, bx + bw, by + rr)
          ctx.lineTo(bx + bw, by + bh - rr)
          ctx.quadraticCurveTo(bx + bw, by + bh, bx + bw - rr, by + bh)
          ctx.lineTo(bx + rr, by + bh)
          ctx.quadraticCurveTo(bx, by + bh, bx, by + bh - rr)
          ctx.lineTo(bx, by + rr)
          ctx.quadraticCurveTo(bx, by, bx + rr, by)
          ctx.closePath()
          ctx.fill()
          ctx.globalAlpha = 0.92
          ctx.fillStyle = '#dce8ff'
          ctx.fillText(text, boxX, entry.item.screen.y + 3)
        }
        // 双盘：每张盘下面标一行「个人 · 153 / 团队 · 142」，否则两团挨着看不出谁是谁
        const disks = model.layout.disks ?? []
        if (disks.length > 0) {
          ctx.globalCompositeOperation = 'source-over'
          ctx.textAlign = 'center'
          ctx.font = '13px "Microsoft YaHei", system-ui, sans-serif'
          for (const disk of disks) {
            const anchor = project(disk.x, 0, disk.z)
            // 标签挂在盘的下沿：盘是被俯角压扁的椭圆，纵向半径是 r × sin(俯角)。
            // 原来按 r 全值偏移，俯角一抬（0.46 → 0.62）标签就甩到盘外一大截。
            const verticalR = disk.r * anchor.k * Math.abs(Math.sin(cam.pitch))
            const y = anchor.y + Math.max(24, verticalR + 18)
            ctx.globalAlpha = 0.9
            ctx.fillStyle = disk.scope === 'team' ? 'rgba(150,190,255,.95)' : 'rgba(190,215,255,.95)'
            ctx.fillText(`${t(disk.labelKey)} · ${disk.count}`, anchor.x, y)
          }
          ctx.textAlign = 'start'
        }
        ctx.globalAlpha = 1

        sceneRef.current = { hits, screen: screenOf }
      }

      // 渲染循环：只有「自转开 + 页签可见」才持续跑，其余时候按需重画一帧。
      // 例外是神经皮肤：背景视频在动，必须保持每帧重绘（这也是选它的代价）。
      React.useEffect(() => {
        const tick = () => {
          rafRef.current = null
          // 不可见就停下、不再调度；重新可见时由 IntersectionObserver 把循环拉起来
          if (!visibleRef.current) {
            // 后台不播视频：解码白烧电
            const idleVideo = skinVideoOf(skin)
            if (idleVideo !== null && !idleVideo.paused) idleVideo.pause()
            return
          }
          // 背景视频跟着「当前皮肤」走：神经版才播，切走立刻暂停
          const video = skinVideoOf(skin)
          if (video !== null) {
            if (skin === 'neural' || skin === 'dove') {
              if (video.paused) video.play().catch(() => {})
            } else if (!video.paused) {
              video.pause()
            }
          }
          // "自转"在三种皮肤下转的东西不一样：
          // 银河转相机、无限让星点沿 8 字流动、神经让每团荧光自转。
          // 一律按真实时间推进（dt），刷新率高低不影响观感速度。
          const nowMs = performance.now()
          const dt = Math.min(0.05, Math.max(0, (nowMs - lastFrameRef.current) / 1000))
          lastFrameRef.current = nowMs
          if (orbitRef.current && dragRef.current === null) {
            if (skin === 'infinity') infinityFlowRef.current += 0.32 * dt
            else if (skin === 'dove') doveFlowRef.current += 0.062 * dt
            else if (skin === 'neural') {
              neuralSpinRef.current += 0.15 * dt
              neuralOrbitRef.current += 0.11 * dt
            }
            else camRef.current.yaw += GALAXY_ORBIT_SPEED
          }
          drawRef.current()
          // 开场动画也要持续跑帧：自转关掉时它照样得把推镜和点亮画完
          const videoLive = (skin === 'neural' || skin === 'dove') && skinVideoOkOf(skin)
          if (orbitRef.current || introRef.current.active || videoLive) {
            rafRef.current = window.requestAnimationFrame(tick)
          }
        }
        loopRef.current = () => {
          if (rafRef.current === null && visibleRef.current) rafRef.current = window.requestAnimationFrame(tick)
        }
        if (orbit || skin === 'neural' || skin === 'infinity' || skin === 'dove') {
          loopRef.current()
        } else {
          drawRef.current()
        }
        return () => {
          loopRef.current = null
          if (rafRef.current !== null) {
            window.cancelAnimationFrame(rafRef.current)
            rafRef.current = null
          }
        }
      }, [orbit, skin])

      // 开场：数据第一次到手时启动。
      // 模块级的 galaxyIntroSeen 保证整个页面只播一次——切走页签会卸载组件，
      // 靠 ref 记"看过没"会跟着重挂丢失，每次回来都重头放一遍。
      React.useEffect(() => {
        if (model === null || galaxyIntroSeen) return
        const intro = introRef.current
        if (intro.active) return
        let flashId = null
        let newest = -Infinity
        for (const node of model.graph.nodes) {
          const at = node.updatedAt === '' ? -Infinity : Date.parse(node.updatedAt)
          if (at > newest) {
            newest = at
            flashId = node.id
          }
        }
        galaxyIntroSeen = true
        intro.active = true
        intro.done = false
        intro.startedAt = performance.now()
        intro.flashId = flashId
        loopRef.current?.()
        drawRef.current()
      }, [model])

      // 任何依赖变化（数据 / 尺寸 / 悬停 / 聚焦 / 皮肤）都重画一帧；自转时循环会自己画
      React.useEffect(() => {
        drawRef.current()
      }, [model, size, hover, colorMap, focusId, skin])

      // 拖动旋转 / 滚轮推拉都挂在 window 上：鼠标划出画布时不该断
      React.useEffect(() => {
        let frame = null
        const flush = () => {
          frame = null
          const drag = dragRef.current
          if (drag === null) return
          const cam = camRef.current
          const dx = drag.pendingX - drag.lastX
          const dy = drag.pendingY - drag.lastY
          drag.lastX = drag.pendingX
          drag.lastY = drag.pendingY
          // 三种皮肤统一：拖动 = 3D 环绕（无限皮肤的星环在固定背景前转）
          cam.yaw += dx * 0.006
          cam.pitch = Math.max(-1.42, Math.min(0.42, cam.pitch + dy * 0.005))
          drawRef.current()
        }
        const onMove = (event) => {
          const drag = dragRef.current
          if (drag === null) return
          if (!drag.moved && Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) > 4) drag.moved = true
          if (!drag.moved) return
          drag.pendingX = event.clientX
          drag.pendingY = event.clientY
          if (frame === null) frame = window.requestAnimationFrame(flush)
        }
        const onUp = () => {
          if (frame !== null) {
            window.cancelAnimationFrame(frame)
            frame = null
          }
          dragRef.current = null
        }
        window.addEventListener('mousemove', onMove)
        window.addEventListener('mouseup', onUp)
        window.addEventListener('blur', onUp)
        return () => {
          if (frame !== null) window.cancelAnimationFrame(frame)
          window.removeEventListener('mousemove', onMove)
          window.removeEventListener('mouseup', onUp)
          window.removeEventListener('blur', onUp)
        }
      }, [])

      const resetCamera = () => {
        skipIntro()
        const dual = (model?.layout?.disks?.length ?? 0) > 0
        const preset = SKIN_CAM[skin] ?? GALAXY_CAM
        camRef.current = { ...preset, dist: focusId === null ? preset.dist * (dual ? 1.7 : 1) : 880 }
        // 复位也要把滚轮缩放一起还原（无限版的大小在 plane.zoom 上，不在相机距离里）
        if (skin === 'infinity') planeRef.current.zoom = 1
        drawRef.current()
      }

      // 皮肤切换：走同一个入口，相机复位到该皮肤的默认机位
      const switchSkin = (next) => {
        if (next === skin) return
        skinTouchedRef.current = true
        skipIntro()
        // 换皮肤时平面机位重置，下一帧按新尺寸重新摆
        planeRef.current = { offsetX: 0, offsetY: 0, baseScale: 0, zoom: 1 }
        setSkin(next)
        setHover(null)
        const preset = SKIN_CAM[next] ?? GALAXY_CAM
        camRef.current = { ...preset, dist: focusId === null ? preset.dist : 880 }
      }

      // 团队 / 个人切换（默认团队）。放在工具栏首位，加载态也保留，切换时控件不会闪没
      const scopeSwitch = h('div', { style: S.seg },
        [['team', t('scopeTeam')], ['personal', t('scopePersonal')], ['both', t('scopeBoth')]].map(([value, label]) =>
          h('button', {
            key: value,
            type: 'button',
            style: S.segBtn(scope === value),
            onClick: () => {
              if (scope === value) return
              skipIntro()
              setScope(value)
              setFocusId(null)
              setHover(null)
              const preset = SKIN_CAM[skin] ?? GALAXY_CAM
              camRef.current = { ...preset }
            },
          }, label),
        ),
      )

      if (state.loading) {
        return h('div', null, h('div', { style: S.toolbar }, scopeSwitch),
          h('p', { style: S.muted }, t('loading')))
      }
      if (state.error) {
        return h('div', null, h('div', { style: S.toolbar }, scopeSwitch),
          h('p', { style: S.err }, `${t('error')}: ${state.error}`))
      }
      if (model === null) {
        return h('div', null, h('div', { style: S.toolbar }, scopeSwitch),
          h('p', { style: S.muted }, t('empty')))
      }

      const graph = model.graph
      const stats = graph.stats
      const coverage = state.data?.coverage ?? null
      // 可交互的只有亮星（LOD 第一层）：顶栏必须写出来，
      // 否则「几千个点里只有 500 个点得动」会被当成 bug（阶段 15 定案）。
      const brightShown = Math.min(GALAXY_LOD_BRIGHT, graph.nodes.length)
      // 双透镜：类型列表从当前数据里取（不猜有哪些 type）。
      // ⚠️ 这里**不能**用 React.useMemo：本组件在它之前有 loading/error 早退，
      // 加载完成时 hook 数量变化 → React 抛 "Rendered more hooks than during the previous render"，
      // 整个星图白掉（2026-11-02 实测踩过）。几百个节点的普通遍历，不值得为它破 hook 规则。
      const typeCountsMap = new Map()
      for (const node of state.data?.nodes ?? []) typeCountsMap.set(node.type, (typeCountsMap.get(node.type) ?? 0) + 1)
      const typeCounts = [...typeCountsMap.entries()].sort((a, b) => b[1] - a[1])
      const filtersActive = hiddenTypes.size > 0 || dimTeam
      const focusNode = model.focused === null ? null : graph.nodes.find((node) => node.id === model.focused) ?? null
      const hoverNode = hover === null ? null : graph.nodes.find((node) => node.id === hover) ?? null
      const inFocus = model.focused !== null

      // 星图铺满右列，二级工具条浮在画布左上角（2026-11-22 用户定案：
      // 一级页签在左、二级工具条浮在内容上，画布才能吃到整块剩余空间）。
      const overlayRow = {
        pointerEvents: 'auto',
        background: 'rgba(8,13,24,.72)',
        backdropFilter: 'blur(8px)',
        border: '1px solid rgba(120,160,255,.14)',
        borderRadius: 10,
        padding: '6px 10px',
        marginBottom: 0,
      }
      const toolsButton = {
        pointerEvents: 'auto',
        width: 30, height: 30, borderRadius: 8,
        border: '1px solid rgba(120,160,255,.2)',
        background: 'rgba(8,13,24,.72)', backdropFilter: 'blur(8px)',
        color: '#c9d6f2', fontSize: 15, lineHeight: 1, cursor: 'pointer',
        display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
      }
      return h('div', { style: { position: 'relative', flex: 1, minHeight: 0 } },
        h('div', {
          style: {
            position: 'absolute', top: 10, left: 10, zIndex: 6,
            display: 'flex', flexDirection: 'column', gap: 6, alignItems: 'flex-start',
            maxWidth: 'calc(100% - 20px)',
            // 浮层本身不吃鼠标：只有里面的控件吃，其余交给画布
            pointerEvents: 'none',
          },
        },
        h('button', {
          type: 'button',
          title: t('graphTools'),
          style: { ...toolsButton, color: toolsOpen ? '#8fc3ff' : '#c9d6f2' },
          onClick: () => setToolsOpen((open) => !open),
        }, toolsOpen ? '×' : '☰'),
        toolsOpen ? h('div', {
          style: {
            pointerEvents: 'auto', display: 'flex', flexDirection: 'column', gap: 6,
            maxWidth: '100%', overflowX: 'auto',
          },
        },
        h('div', { style: { ...S.toolbar, ...overlayRow } },
          inFocus
            ? h('span', { style: { ...S.muted, fontSize: 12 } },
                `${t('graphFocus')}：${String(focusNode?.label ?? '').slice(0, 22)} · ` +
                  `${graph.nodes.length} ${t('graphNodes')} · ${graph.edges.length} ${t('graphEdges')}`)
            : h('span', { style: S.muted, fontSize: 12, title: t('graphBrightHint') },
                `${graph.nodes.length} ${t('graphNodes')} · ${brightShown} ${t('graphBright')} · ` +
                  `${graph.edges.length} ${t('graphEdges')} · ` +
                  `${graph.clusters.length} ${t('graphClusters')}` +
                  (stats.orphans > 0 ? ` · ${stats.orphans} ${t('graphOrphans')}` : '') +
                  (stats.unresolved > 0 ? ` · ${stats.unresolved} ${t('graphUnresolved')}` : '') +
                  // 截断诚实：别让人以为看到的就是全部（Zep 的 truncated 口径）
                  (coverage !== null && coverage.truncated
                    ? ` · ${t('graphShowing')} ${graph.nodes.length}/${coverage.totalCount}` +
                      `（${coverage.reasons.map((reason) => (reason === 'sampled' ? t('graphTruncatedSample') : t('graphTruncatedLimit'))).join('、')}）`
                    : '')),
          scopeSwitch,
          h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12, ...S.muted } },
            h('span', {
              style: {
                width: 8, height: 8, borderRadius: 999, background: '#6b8cff',
                ...(scope === 'team' ? { border: '1px solid rgba(255,255,255,.7)' } : {}),
              },
            }),
            scope === 'team' ? t('scopeTeam') : t('scopePersonal')),
          h('span', { style: { flex: 1 } }),
          h('span', { style: S.muted, fontSize: 12 }, inFocus ? t('graphFocusHint') : t('graphGlobalHint')),
          h('button', {
            type: 'button',
            style: orbit ? { ...S.btn, borderColor: 'rgba(120,200,255,.6)', color: '#cfe8ff' } : S.btn,
            onClick: () => setOrbit((prev) => !prev),
            title: t('graphOrbitHint'),
          }, t('graphOrbit')),
          inFocus
            ? h('button', {
                type: 'button',
                style: S.btn,
                onClick: () => {
                  setFocusId(null)
                  setHover(null)
                },
              }, t('graphBack'))
            : null,
          h('button', {
            type: 'button',
            style: S.btn,
            onClick: () => {
              const payload = buildCanvasJson(graph, { positions: sceneRef.current.screen })
              if (payload === null) return
              console.info('[memory-es] canvas export ' + JSON.stringify({
                nodes: payload.nodes.length,
                edges: payload.edges.length,
                sample: payload.nodes[0],
                sampleEdge: payload.edges[0],
              }))
              const stamp = new Date().toISOString().slice(0, 10)
              downloadJson(`memory-graph-${stamp}.canvas`, payload)
            },
            title: t('graphExportHint'),
          }, t('graphExport')),
          h('button', { type: 'button', style: S.btn, onClick: resetCamera }, t('graphReset')),
        ),
        // 双透镜控制条：来源=调暗、类型=隐藏；有过滤器生效时给一个圆点提示
        h('div', { style: { ...S.toolbar, ...overlayRow, gap: 6, flexWrap: 'wrap' } },
          // 星图风格（2026-11-18）：纯观感，切它不动任何数据与接口
          h('span', { style: { ...S.muted, fontSize: 12 } }, t('graphSkin')),
          h('div', { style: S.seg },
            [['galaxy', t('graphSkinGalaxy')], ['infinity', t('graphSkinInfinity')], ['neural', t('graphSkinNeural')], ['dove', t('graphSkinDove')]].map(([value, label]) =>
              h('button', {
                key: value,
                type: 'button',
                style: S.segBtn(skin === value),
                onClick: () => switchSkin(value),
              }, label),
            ),
          ),
          h('button', {
            type: 'button',
            style: { ...S.btn, padding: '2px 8px', fontSize: 12 },
            title: t('graphSkinDefaultHint'),
            onClick: () => {
              setDefaultHint(writeDefaultSkin(skin))
              window.setTimeout(() => setDefaultHint(false), 1600)
            },
          }, defaultHint ? `✓ ${t('graphSkinIsDefault')}` : t('graphSkinDefault')),
          h('span', { style: { width: 1, height: 14, background: 'var(--dsw-alias-border-l2)', flex: 'none' } }),
          h('span', { style: { ...S.muted, fontSize: 12 } }, t('graphHideTypes')),
          ...typeCounts.map(([type, count]) =>
            h('button', {
              key: type,
              type: 'button',
              title: `${type} · ${count}`,
              style: hiddenTypes.has(type)
                ? { ...S.btn, padding: '2px 8px', fontSize: 12, opacity: 0.55 }
                : { ...S.btn, padding: '2px 8px', fontSize: 12, borderColor: 'rgba(120,200,255,.45)' },
              onClick: () =>
                setHiddenTypes((prev) => {
                  const next = new Set(prev)
                  if (next.has(type)) next.delete(type)
                  else next.add(type)
                  return next
                }),
            }, `${type} ${count}`),
          ),
          scope === 'both'
            ? h('button', {
                type: 'button',
                style: dimTeam ? { ...S.btn, borderColor: 'rgba(120,200,255,.6)', color: '#cfe8ff' } : S.btn,
                onClick: () => setDimTeam((prev) => !prev),
              }, t('graphDimTeam'))
            : null,
          filtersActive
            ? h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12, ...S.muted } },
                h('span', { style: { width: 7, height: 7, borderRadius: 999, background: '#ffb454' } }),
                t('graphFilterActive'),
                h('button', {
                  type: 'button',
                  style: { ...S.btn, padding: '2px 8px', fontSize: 12 },
                  onClick: () => {
                    setHiddenTypes(new Set())
                    setDimTeam(false)
                  },
                }, t('graphResetFilter')))
            : null,
          assetNote === ''
            ? null
            : h('span', { style: { fontSize: 12, color: '#ff9b9b' }, title: assetNote }, assetNote),
        ),
        ) : null,
        ),
        h('div', {
          ref: wrapRef,
          style: {
            ...S.card, padding: 0, overflow: 'hidden',
            // 画布绝对铺满：工具条浮在它上面
            position: 'absolute', top: 0, left: 0, right: 0, bottom: 0,
            width: 'auto', minHeight: 0, borderRadius: 12,
            cursor: skin === 'dove'
              ? (hover === null ? 'default' : 'pointer')
              : (hover === null ? 'grab' : 'pointer'),
            background: '#03050b',
          },
          onMouseMove: (event) => {
            if (dragRef.current !== null) return
            const rect = event.currentTarget.getBoundingClientRect()
            const hit = pickAt(event.clientX - rect.left, event.clientY - rect.top)
            setHover(hit === null ? null : hit.id)
          },
          onMouseDown: (event) => {
            if (event.button !== 0) return
            event.preventDefault()
            skipIntro()
            // 小鸽子的星点是"贴在这张画上的"：一拖就和背景轨迹分家，所以这版不给拖。
            // 悬停/点击仍然要工作，只把"创建拖拽"这一步掐掉。
            if (skin === 'dove') return
            dragRef.current = {
              startX: event.clientX, startY: event.clientY,
              lastX: event.clientX, lastY: event.clientY,
              pendingX: event.clientX, pendingY: event.clientY,
              moved: false,
            }
          },
          onMouseUp: (event) => {
            // 点击判定在 React 侧做（早于 window 的 mouseup），拖动结束的清理交给 window
            const drag = dragRef.current
            if (drag === null || drag.moved) return
            dragRef.current = null
            const rect = event.currentTarget.getBoundingClientRect()
            const hit = pickAt(event.clientX - rect.left, event.clientY - rect.top)
            if (hit === null) {
              if (inFocus) setFocusId(null)
              return
            }
            // 小鸽子不进聚焦：球壳布局会和背景完全错位，点了只当作悬停
            if (skin !== 'dove') setFocusId(hit.id)
          },
          onMouseLeave: () => {
            setHover(null)
          },
          onWheel: (event) => {
            event.preventDefault()
            skipIntro()
            // 同上：缩放同样会让星点脱离轨迹
            if (skin === 'dove') return
            if (skin === 'infinity' && focusId === null) {
              // 正交投影没有相机距离，缩放直接乘在星环比例上
              const plane = planeRef.current
              plane.zoom = Math.max(0.2, Math.min(6, plane.zoom * (event.deltaY > 0 ? 1.12 : 0.89)))
            } else {
              const cam = camRef.current
              const next = cam.dist * (event.deltaY > 0 ? 1.12 : 0.89)
              cam.dist = Math.max(420, Math.min(5200, next))
            }
            if (!orbit) drawRef.current()
          },
        },
          h('canvas', { ref: canvasRef, style: { display: 'block' } }),
          hoverNode === null
            ? null
            : h('div', {
                style: {
                  position: 'absolute', left: 12, bottom: 12, maxWidth: '62%',
                  background: 'rgba(8,13,24,.9)',
                  border: '1px solid rgba(120,160,255,.22)', borderRadius: 10,
                  padding: '8px 11px', fontSize: 12, lineHeight: 1.6,
                  backdropFilter: 'blur(6px)',
                },
              },
                h('div', { style: { color: '#93a2c0', fontSize: 11 } },
                  `${hoverNode.domain} · ${hoverNode.type} · ${t('graphDegree')} ${hoverNode.degree}`),
                h('div', { style: { color: '#e3ecff' } },
                  String(hoverNode.label).slice(0, 120)),
              ),
        ),
      )
    }

    // ── 维护（P3：整理 dry-run / 镜像导出 / 快照与 cron 的静态事实）──────────
    function Maintenance({ t, canReview, caps }) {
      const [state, setState] = React.useState({ loading: true, error: '', data: null })

      const [busy, setBusy] = React.useState('')
      const [result, setResult] = React.useState(null)
      const [preview, setPreview] = React.useState(null)
      // 整理谁的个人记忆：'' = 自己；管理员可切到别人（CLI 用 --user 指定）
      const [targetUser, setTargetUser] = React.useState('')
      const [users, setUsers] = React.useState([])

      React.useEffect(() => {
        if (!caps?.canAdmin) return
        apiGet('/users')
          .then((value) => setUsers(value.users ?? []))
          .catch(() => setUsers([]))
      }, [caps?.canAdmin])

      // 统计要跟着"目标用户"走：选了别人整理，上面的个人/团队计数也得是那个人的
      const load = React.useCallback(() => {
        setState((prev) => ({ ...prev, loading: true, error: '' }))
        apiGet('/maintenance', targetUser === '' ? undefined : { user: targetUser })
          .then((data) => setState({ loading: false, error: '', data }))
          .catch((error) => setState({ loading: false, error: String(error.message ?? error), data: null }))
      }, [targetUser])

      React.useEffect(() => {
        load()
      }, [load])

      const run = (kind) => {
        setBusy(kind)
        setResult(null)
        const path = kind === 'export' ? '/maintenance/export' : '/maintenance/consolidate'
        const body = kind === 'export' ? {} : { apply: kind === 'apply', confirm: kind === 'apply' }
        // 整理指定用户（'' = 自己）；导出与用户无关
        if (kind !== 'export' && targetUser !== '') body.userId = targetUser
        apiPost(path, body)
          .then((value) => {
            setResult({ kind, value })
            load()
          })
          .catch((error) => setResult({ kind, error: String(error.message ?? error) }))
          .finally(() => setBusy(''))
      }

      if (state.loading) return h('p', { style: S.muted }, t('loading'))
      if (state.error) {
        return h('div', null,
          h('p', { style: S.err }, `${t('error')}: ${state.error}`),
          h('button', { type: 'button', style: S.btn, onClick: load }, t('retry')),
        )
      }
      const data = state.data

      const card = (title, body, actions) =>
        h('div', { style: { ...S.card, marginBottom: 12 } },
          h('h3', { style: { margin: '0 0 8px', fontSize: 13, fontWeight: 600, color: 'var(--dsw-alias-label-primary)' } }, title),
          body,
          actions ? h('div', { style: { display: 'flex', gap: 8, marginTop: 10, flexWrap: 'wrap' } }, actions) : null,
        )

      const line = (label, value) =>
        h('div', { key: label, style: { display: 'flex', gap: 10, marginBottom: 4, fontSize: 12 } },
          h('span', { style: { width: 110, ...S.muted } }, label),
          h('span', { style: S.mono }, String(value ?? '-')),
        )

      // 21b：容量按「已用 X / 上限 Y（Z%）」显示。接口没给就 '-'，不能落成 0。
      // 上限 0 = 配置里显式关闭了限制（config.doc.limitBytes=0），显示「不限」。
      const formatDocCapacity = (cap) => {
        if (!cap || typeof cap.usedBytes !== 'number') return '-'
        const used = `${(cap.usedBytes / 1024 / 1024).toFixed(2)} MiB`
        if (!cap.limitBytes) return `${used} / ${t('maintNoLimit')}`
        const limit = `${(cap.limitBytes / 1024 / 1024).toFixed(0)} MiB`
        const pct = Math.round((cap.usedBytes / cap.limitBytes) * 100)
        return `${used} / ${limit}（${pct}%${cap.activeChunks ? ` · ${cap.activeChunks} ${t('cardDocChunks')}` : ''}）`
      }

      return h('div', null,
        data.cli.available ? null : h('p', { style: { fontSize: 12, color: 'var(--dsw-alias-state-warn-primary)' } }, t('maintCliMissing')),

        card(t('maintConsolidate'),
          h('div', null,
            // 目标用户：管理员可以把别人的个人记忆整理进团队库
            caps?.canAdmin
              ? h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', marginBottom: 8, fontSize: 12 } },
                  h('span', { style: { width: 110, ...S.muted } }, t('maintTargetUser')),
                  h('select', {
                    style: S.select,
                    value: targetUser,
                    onChange: (event) => {
                      setTargetUser(event.target.value)
                      setResult(null)
                    },
                  },
                    h('option', { value: '' }, `${t('userSelf')} · ${caps.userId || ''}`.trim()),
                    users
                      .filter((entry) => entry.userId !== caps.userId)
                      .map((entry) => h('option', { key: entry.userId, value: entry.userId }, `${entry.userId} · ${entry.count}`)),
                  ),
                )
              : null,
            // 整理别人时把后果说清楚：只改 promote_state，不动个人记忆的可用性
            caps?.canAdmin && targetUser !== ''
              ? h('p', { style: { margin: '0 0 8px 118px', fontSize: 11.5, lineHeight: 1.6, color: 'var(--dsw-alias-state-warn-primary)' } }, t('maintOtherWarn'))
              : null,
            line(t('maintStatScope'), data.userId || '-'),
            line(t('maintLastRun'), data.lastRunAt ? shortTime(data.lastRunAt) : t('maintNever')),
            line(t('labelPersonal'), data.counts.personal),
            line(t('labelTeam'), data.counts.team),
            line(t('labelDocs'), data.counts.docs),
            // 21b：容量闸的「看得见」部分。接口没给（ES 聚合失败/旧版后端）就显示 '-'，
            // 不能用 0 —— 0 会被读成「文档库是空的」。
            line(t('maintDocCapacity'), formatDocCapacity(data.docCapacity)),
            data.docCapacity?.overLimit
              ? h('div', {
                  style: {
                    margin: '2px 0 6px 118px',
                    fontSize: 11.5,
                    lineHeight: 1.6,
                    color: 'var(--dsw-alias-state-danger-primary)',
                  },
                }, t('maintDocCapOver'))
              : null,
            line(t('labelPending'), data.counts.pending),
          ),
          [
            h('button', {
              type: 'button',
              style: { ...S.btn, opacity: busy ? 0.5 : 1 },
              disabled: Boolean(busy) || !data.cli.available,
              onClick: () => run('dry'),
            }, busy === 'dry' ? t('reviewBusy') : t('maintDryRun')),
            h('button', {
              type: 'button',
              style: { ...S.btn, opacity: busy ? 0.5 : 1, borderColor: 'var(--dsw-alias-state-warn-primary)' },
              disabled: Boolean(busy) || !data.cli.available || canReview === false,
              title: canReview === false ? t('reviewNoWrite') : t('maintApplyWarn'),
              onClick: () => {
                if (!window.confirm(`${t('maintApply')}: ${t('maintApplyWarn')}`)) return
                run('apply')
              },
            }, busy === 'apply' ? t('reviewBusy') : t('maintApply')),
          ],
        ),

        card(t('maintExport'),
          h('div', null,
            line(t('labelDir'), data.mirror.dir),
            line(t('maintLastRun'), data.mirror.latest ? shortTime(data.mirror.latest) : t('maintNever')),
            line(t('labelFiles'), data.mirror.exists ? data.mirror.files.length : 0),
            data.mirror.files.length > 0
              ? h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 4 } },
                  data.mirror.files.map((name) =>
                    h('button', {
                      key: name,
                      type: 'button',
                      style: { ...S.btn, fontSize: 11.5, padding: '2px 8px' },
                      onClick: () => {
                        setPreview({ loading: true, name })
                        apiGet('/maintenance/mirror', { name })
                          .then((value) => setPreview({ loading: false, ...value }))
                          .catch((error) => setPreview({ loading: false, name, error: String(error.message ?? error) }))
                      },
                    }, name),
                  ),
                )
              : null,
            preview
              ? h('div', { style: { marginTop: 8, padding: '8px 10px', borderRadius: 8, background: 'var(--dsw-alias-bg-layer-2)' } },
                  h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', marginBottom: 6 } },
                    h('span', { style: { ...S.mono, fontSize: 12 } }, preview.name),
                    preview.size !== undefined ? h('span', { style: { ...S.muted, fontSize: 11.5 } }, `${preview.size} B`) : null,
                    h('span', { style: { flex: 1 } }),
                    h('button', { type: 'button', style: { ...S.btn, fontSize: 11.5, padding: '2px 8px' }, onClick: () => setPreview(null) }, t('close')),
                  ),
                  preview.loading
                    ? h('span', { style: S.muted }, t('loading'))
                    : preview.error
                    ? h('span', { style: S.err }, preview.error)
                    : preview.truncated
                    ? h('span', { style: { ...S.muted, fontSize: 12 } }, t('mirrorTooBig'))
                    : h('pre', {
                        style: {
                          margin: 0,
                          maxHeight: 260,
                          overflow: 'auto',
                          fontSize: 11.5,
                          lineHeight: 1.6,
                          whiteSpace: 'pre-wrap',
                          color: 'var(--dsw-alias-label-secondary)',
                        },
                      }, preview.content === '' ? t('mirrorEmpty') : preview.content),
                )
              : null,
          ),
          [h('button', {
            type: 'button',
            style: { ...S.btn, opacity: busy ? 0.5 : 1 },
            disabled: Boolean(busy) || !data.cli.available,
            onClick: () => run('export'),
          }, busy === 'export' ? t('reviewBusy') : t('maintExportNow'))],
        ),

        data.update
          ? card(t('maintUpdate'),
              h('div', null,
                line(t('labelCurrentVersion'), `v${data.update.localVersion || '?'}`),
                line(t('labelLatestVersion'), data.update.releaseVersion ? `v${data.update.releaseVersion}` : '—'),
                line(t('labelLastCheck'), data.update.lastCheckAt ? new Date(data.update.lastCheckAt).toLocaleString() : '—'),
                line(t('maintUpdateAt'), `${data.update.at}（${data.update.enabled ? t('maintUpdateOn') : t('maintUpdateOff')}）`),
                line(t('labelManagedBy'), data.update.migrate ? t('maintUpdateMigrate') : t('maintUpdateMember')),
                data.update.lastResult
                  ? h('p', { style: { ...S.muted, fontSize: 12, margin: '6px 0 0', lineHeight: 1.6 } },
                      `${t('labelLastResult')}：${data.update.lastResult}`)
                  : null,
                data.update.diagnostics
                  ? h('pre', {
                      style: {
                        margin: '6px 0 0',
                        fontSize: 11.5,
                        whiteSpace: 'pre-wrap',
                        lineHeight: 1.6,
                        color: 'var(--dsw-alias-label-secondary)',
                      },
                    }, data.update.diagnostics)
                  : null,
              ),
            )
          : null,

        card(t('maintSnapshot'),
          h('div', null,
            line(t('labelManagedBy'), data.snapshot.managedBy),
            h('p', { style: { ...S.muted, fontSize: 12, margin: '4px 0 0', lineHeight: 1.6 } }, data.snapshot.note),
          ),
        ),

        card(t('maintCron'),
          h('div', null,
            line(t('labelManagedBy'), data.cron.managedBy),
            h('p', { style: { ...S.muted, fontSize: 12, margin: '4px 0 0', lineHeight: 1.6 } }, data.cron.note),
          ),
        ),

        result
          ? h('div', {
              style: {
                ...S.card,
                borderLeft: '3px solid var(--dsw-alias-brand-primary)',
                whiteSpace: 'pre-wrap',
                fontSize: 12,
                lineHeight: 1.7,
                color: 'var(--dsw-alias-label-primary)',
              },
            },
              h('div', { style: { fontWeight: 600, marginBottom: 6 } }, `${t('maintResult')}: ${result.kind}`),
              result.error
                ? h('span', { style: S.err }, result.error)
                : h('div', null,
                    h('div', null, `exit=${result.value.exitCode}`),
                    (result.value.lines ?? []).map((text, index) => h('div', { key: index }, text)),
                    result.value.stderr ? h('div', { style: { ...S.err, marginTop: 6 } }, result.value.stderr) : null,
                  ),
            )
          : null,
      )
    }

    // ── 配置（P4：可改白名单字段 + 强制重启提示）──────────────────────────
    function Config({ t }) {
      const [state, setState] = React.useState({ loading: true, error: '', data: null })
      const [draft, setDraft] = React.useState({})
      const [busy, setBusy] = React.useState(false)
      const [result, setResult] = React.useState(null)

      const load = React.useCallback(() => {
        setState((prev) => ({ ...prev, loading: true, error: '' }))
        apiGet('/config')
          .then((data) => {
            setState({ loading: false, error: '', data })
            const next = {}
            for (const field of data.fields) next[field.key] = field.value
            setDraft(next)
            setResult(null)
          })
          .catch((error) => setState({ loading: false, error: String(error.message ?? error), data: null }))
      }, [])

      React.useEffect(() => {
        load()
      }, [load])

      const data = state.data
      const norm = (value) => (typeof value === 'boolean' ? String(value) : String(value ?? ''))
      const changed = data
        ? data.fields.filter((field) => norm(draft[field.key]) !== norm(field.value))
        : []

      const save = () => {
        if (changed.length === 0) return
        setBusy(true)
        apiPost('/config', {
          confirm: true,
          changes: changed.map((field) => ({ key: field.key, type: field.type, value: draft[field.key] })),
        })
          .then((value) => setResult(value))
          .catch((error) => setState((prev) => ({ ...prev, error: String(error.message ?? error) })))
          .finally(() => setBusy(false))
      }

      if (state.loading) return h('p', { style: S.muted }, t('loading'))
      if (state.error) {
        return h('div', null,
          h('p', { style: S.err }, `${t('error')}: ${state.error}`),
          h('button', { type: 'button', style: S.btn, onClick: load }, t('retry')),
        )
      }

      return h('div', null,
        h('div', { style: S.card },
          h('h3', { style: { margin: '0 0 10px', fontSize: 13, fontWeight: 600, color: 'var(--dsw-alias-label-primary)' } }, t('configTitle')),
          data.fields.map((field) =>
            h('div', { key: field.key, style: { display: 'flex', gap: 10, alignItems: 'center', marginBottom: 8 } },
              h('label', { style: { width: 130, fontSize: 12, color: 'var(--dsw-alias-label-secondary)' } }, field.label),
              field.type === 'boolean'
                ? h('label', { style: { display: 'flex', gap: 6, alignItems: 'center', flex: 1, fontSize: 12.5 } },
                    h('input', {
                      type: 'checkbox',
                      checked: draft[field.key] === true || draft[field.key] === 'true',
                      onChange: (event) => setDraft((prev) => ({ ...prev, [field.key]: event.target.checked })),
                    }),
                    h('span', { style: S.muted }, field.hint ?? ''),
                  )
                : h('input', {
                    style: { ...S.input, flex: 1 },
                    type: field.type === 'number' ? 'number' : 'text',
                    value: draft[field.key] ?? '',
                    placeholder: field.hint ?? '',
                    onChange: (event) => setDraft((prev) => ({ ...prev, [field.key]: event.target.value })),
                  }),
              field.isDefault
                ? h('span', { style: { fontSize: 11, ...S.muted, whiteSpace: 'nowrap' } }, t('configDefault'))
                : null,
              h('code', { style: { ...S.mono, ...S.muted, width: 170 } }, field.key),
            ),
          ),
          h('div', { style: { display: 'flex', gap: 10, alignItems: 'center', marginTop: 12, flexWrap: 'wrap' } },
            h('button', {
              type: 'button',
              style: { ...S.btn, opacity: busy || changed.length === 0 ? 0.5 : 1 },
              disabled: busy || changed.length === 0,
              onClick: save,
            }, busy ? t('reviewBusy') : t('configSave')),
            h('span', { style: { fontSize: 12, ...S.muted } },
              changed.length === 0 ? t('configNoChange') : `${t('configChanged')}: ${changed.map((f) => f.key).join(', ')}`),
            h('span', { style: { flex: 1 } }),
            h('button', { type: 'button', style: S.btn, onClick: load }, t('retry')),
          ),
          result
            ? h('div', {
                style: {
                  marginTop: 10,
                  padding: '8px 10px',
                  borderRadius: 8,
                  fontSize: 12,
                  lineHeight: 1.6,
                  borderLeft: '3px solid var(--dsw-alias-state-warn-primary)',
                  background: 'var(--dsw-alias-bg-layer-2)',
                  color: 'var(--dsw-alias-label-primary)',
                  whiteSpace: 'pre-wrap',
                },
              }, `${t('configSaved')}: ${result.saved.join(', ')}\n${t('configRestart')}`)
            : null,
        ),

        h('div', { style: S.card },
          h('h3', { style: { margin: '0 0 10px', fontSize: 13, fontWeight: 600, color: 'var(--dsw-alias-label-primary)' } }, t('configReadonly')),
          [
            [t('labelEntry'), data.readonly.entryLabel],
            [t('labelUser'), data.readonly.userId],
            [t('labelPersonal'), data.readonly.personalIndex],
            [t('labelTeam'), data.readonly.teamIndex],
            [t('labelAuditIndex'), data.readonly.auditIndex],
            [t('labelReader'), data.readonly.reader],
            [t('labelWriter'), data.readonly.writer],
            [t('labelConsolidator'), `${data.readonly.consolidator}${data.readonly.consolidatorConfigured ? '' : '（密码未配置）'}`],
            [t('labelEmbedding'), data.readonly.embedding],
          ].map(([label, value]) =>
            h('div', { key: label, style: { display: 'flex', gap: 10, marginBottom: 4, fontSize: 12 } },
              h('span', { style: { width: 130, ...S.muted } }, label),
              h('span', { style: S.mono }, String(value ?? '-')),
            ),
          ),
        ),
      )
    }

    // ── 审核台 ───────────────────────────────────────────────────────────
    // ── 自述：候选采纳 + 个人审核记录（阶段 7.2/7.3）────────────────────
    /**
     * 阶段 9.4：人格页。
     *
     * 三个来源各管一层，别混：
     *  - `/persona`  内核（你写的）+ 学到的倾向（approve 过的）
     *  - `/stickers` 表情包清单，`exists=false` 标红——图片不在仓库里，缺文件很常见
     *  - `/diary`    条目级的状态变迁（生效/被拒），只回答「我怎么变成现在这样」
     */
    /**
     * 阶段 9.4 人格页（2026-10-31 重排版式）。
     *
     * 为什么这么排：四个区块平铺展开时，表情包一行一个、日记一天几条，
     * 跑几个月页面就变成一条望不到头的长卷。改成
     *   内核 / 学到的倾向 = 常驻（这是"我是谁"，要一眼看到）
     *   表情包 / 日记     = 折叠（这是"证据与足迹"，需要时再翻）
     * 标题行常驻，看一眼就知道有多少条，不用展开去数。
     */
    function Persona({ t, caps }) {
      const [persona, setPersona] = React.useState({ loading: true, data: null, error: '' })
      const [stickers, setStickers] = React.useState(null)
      const [diary, setDiary] = React.useState({ loading: true, rows: [], journals: [], error: '' })
      const [diaryTab, setDiaryTab] = React.useState('journal')
      // 内核可编辑：draft 与 seed 分开，取消时不污染已保存的值
      const [editing, setEditing] = React.useState(false)
      const [draft, setDraft] = React.useState('')
      const [saving, setSaving] = React.useState(false)
      const [saveMsg, setSaveMsg] = React.useState('')
      // 阶段 34：预设切换（列表 + 选中项 + 忙碌态）。presets 为空 = 包内没有预设，整条不渲染
      const [presets, setPresets] = React.useState({ items: [], custom: false, prev: [], stickerDir: '', tier: 'lite' })
      const [switchName, setSwitchName] = React.useState('')
      const [switching, setSwitching] = React.useState(false)
      const [switchMsg, setSwitchMsg] = React.useState('')
      const [withStickers, setWithStickers] = React.useState(true)
      // 阶段 14：人设档位。空串 = 还没从后端读到，不渲染下拉（避免闪一个假值）
      const [tier, setTier] = React.useState('')
      const [tierBusy, setTierBusy] = React.useState(false)
      const [tierMsg, setTierMsg] = React.useState('')
      // 阶段 14：工程纪律段的部署者补充（只追加，不能删内置条目）。
      // null = 未编辑，跟随后端值；编辑后变成草稿，保存成功再清回 null
      const [discDraft, setDiscDraft] = React.useState(null)
      const [discEnabledDraft, setDiscEnabledDraft] = React.useState(null)
      const [discBusy, setDiscBusy] = React.useState(false)
      const [discMsg, setDiscMsg] = React.useState('')
      // 阶段 14：自建人设。creating=false 时整块不渲染；draft 是全字段草稿
      const [creating, setCreating] = React.useState(false)
      const [createDraft, setCreateDraft] = React.useState(null)
      const [createBusy, setCreateBusy] = React.useState(false)
      const [createMsg, setCreateMsg] = React.useState('')
      // 折叠状态：默认只收起表情包与日记
      const [openKeys, setOpenKeys] = React.useState({ stickers: false, diary: false })
      const toggle = (key) => setOpenKeys((prev) => ({ ...prev, [key]: !prev[key] }))
      // 添加表情包：null = 表单收起，否则是草稿。浏览器读不了宿主目录，图只能 base64 交给宿主落盘
      const [stickerDraft, setStickerDraft] = React.useState(null)
      const [stickerBusy, setStickerBusy] = React.useState(false)
      const [stickerMsg, setStickerMsg] = React.useState('')
      const stickerFileRef = React.useRef(null)

      const load = React.useCallback(() => {
        setPersona((prev) => ({ ...prev, loading: true, error: '' }))
        apiGet('/persona')
          .then((value) => setPersona({ loading: false, data: value, error: '' }))
          .catch((error) => setPersona({ loading: false, data: null, error: String(error.message ?? error) }))
        // 预设列表：读不到就整条不显示（旧宿主没有这个接口时页面照常可用）
        apiGet('/persona/presets')
          .then((value) => {
            const items = Array.isArray(value.items) ? value.items : []
            setPresets({
              items,
              custom: Boolean(value.custom),
              prev: Array.isArray(value.prev) ? value.prev : [],
              stickerDir: typeof value.stickerDir === 'string' ? value.stickerDir : '',
              // 后端按当前 persona.tier 告诉我们；旧宿主没这个字段时按 lite（与 schema 默认一致）
              tier: value.tier === 'full' ? 'full' : 'lite',
            })
            const activeItem = items.find((item) => item.active)
            setSwitchName((prev) => prev || (activeItem ? activeItem.name : items[0]?.name ?? ''))
          })
          .catch(() => setPresets({ items: [], custom: false, prev: [], stickerDir: '', tier: 'lite' }))
        apiGet('/stickers')
          .then((value) => setStickers(value))
          .catch(() => setStickers(null))
        setDiary((prev) => ({ ...prev, loading: true, error: '' }))
        apiGet('/diary', { size: '30' })
          .then((value) => setDiary({
            loading: false,
            rows: Array.isArray(value.rows) ? value.rows : [],
            journals: Array.isArray(value.journals) ? value.journals : [],
            error: '',
          }))
          .catch((error) => setDiary({ loading: false, rows: [], journals: [], error: String(error.message ?? error) }))
      }, [])

      React.useEffect(() => { load() }, [load])

      /**
       * 添加表情包：读图 → base64 → 宿主落盘。
       * 前端只做「早失败」的那几项（没选图 / 必填为空 / 超大），真正的大小、扩展名、
       * 重名与 JSON 结构校验全在宿主侧再做一遍——浏览器这层随时可以被绕过。
       */
      const submitSticker = () => {
        const draft = stickerDraft
        if (!draft) return
        if (!draft.file) return setStickerMsg(t('stickerAddErrFile'))
        if (draft.label.trim() === '') return setStickerMsg(t('stickerAddErrLabel'))
        if (draft.when.trim() === '') return setStickerMsg(t('stickerAddErrWhen'))
        setStickerBusy(true)
        setStickerMsg('')
        const reader = new FileReader()
        reader.onerror = () => {
          setStickerBusy(false)
          setStickerMsg(`${t('error')}: ${t('stickerAddErrFile')}`)
        }
        reader.onload = () => {
          apiPost('/stickers/add', {
            label: draft.label.trim(),
            when: draft.when.trim(),
            note: draft.note.trim(),
            file: { name: draft.file.name, dataUrl: String(reader.result || '') },
          })
            .then(() => {
              setStickerDraft(null)
              setStickerMsg(t('stickerAddDone'))
              load()
            })
            .catch((error) => setStickerMsg(`${t('error')}: ${String(error.message ?? error)}`))
            .finally(() => setStickerBusy(false))
        }
        reader.readAsDataURL(draft.file)
      }

      const saveSeed = () => {
        setSaving(true)
        setSaveMsg('')
        apiPost('/config', {
          confirm: true,
          changes: [{ key: 'persona.seed', value: draft, type: 'string' }],
        })
          .then(() => {
            setEditing(false)
            setSaveMsg(t('personaSaved'))
            load()
          })
          .catch((error) => setSaveMsg(`${t('error')}: ${String(error.message ?? error)}`))
          .finally(() => setSaving(false))
      }

      /**
       * 阶段 34：切预设 = 一次写 seed + stickers.dir。
       * 覆盖前必须问：当前内核若不是任何预设（custom），切走就只能靠恢复栈找回。
       */
      const switchPreset = () => {
        const target = presets.items.find((item) => item.name === switchName)
        if (!target) return
        const ask = `${t('personaPresetConfirm')}「${target.label}」？${withStickers ? t('personaPresetConfirmStickers') : ''}`
        if (typeof window !== 'undefined' && !window.confirm(ask)) return
        setSwitching(true)
        setSwitchMsg('')
        apiPost('/persona/switch', { name: target.name, confirm: true, withStickers })
          .then((value) => {
            setSwitchMsg(
              value?.warn
                ? `${t('personaPresetDone')} · ${value.warn}`
                : `${t('personaPresetDone')}（${target.label}${withStickers ? ` · ${t('personaPresetStickers')} ${target.stickers}` : ''}）`,
            )
            load()
          })
          .catch((error) => setSwitchMsg(`${t('error')}: ${String(error.message ?? error)}`))
          .finally(() => setSwitching(false))
      }

      /** 自建人设的空草稿。数组字段用「每行一条」的文本域，保存时按行拆 */
      const emptyDraft = () => ({
        id: '', name: '', selfRef: '', address: '',
        intro: '', core: '', coreDetail: '',
        voice: '', toneLight: '', toneSerious: '', toneSolemn: '',
        assistant: '', scenes: '', anti: '',
      })

      const splitLines = (text) =>
        String(text ?? '').split('\n').map((line) => line.trim()).filter((line) => line !== '')

      /**
       * 提交自建人设。服务端会再校验一遍（id 格式、必填、字数、禁用表述），
       * 这里只做「把每行一条的文本域拆成数组」这一件客户端该做的事。
       */
      /**
       * 解锁细腻版（§6.6）：自建人设默认锁 lite，细腻版上限 2500 字不容易一眼看完，
       * 是提示注入的天然载体。所以点之前把字数摆出来，让人真的确认一次。
       */
      const unlockTier = () => {
        const target = presets.items.find((item) => item.active)
        if (!target) return
        const ask = `${t('personaUnlockConfirm')}「${target.label}」（细腻版 ${target.charsFull} 字）`
        if (typeof window !== 'undefined' && !window.confirm(ask)) return
        setTierBusy(true)
        setTierMsg('')
        apiPost('/persona/unlock', { id: target.name, confirm: true })
          .then(() => { setTierMsg(t('personaUnlockDone')); load() })
          .catch((error) => setTierMsg(`${t('error')}: ${String(error.message ?? error)}`))
          .finally(() => setTierBusy(false))
      }

      const submitCreate = () => {
        if (createDraft === null || createBusy) return
        setCreateBusy(true)
        setCreateMsg('')
        const payload = {
          ...createDraft,
          voice: splitLines(createDraft.voice),
          assistant: splitLines(createDraft.assistant),
          scenes: splitLines(createDraft.scenes),
          anti: splitLines(createDraft.anti),
        }
        apiPost('/persona/create', payload)
          .then((value) => {
            const warn = Array.isArray(value?.warnings) && value.warnings.length > 0
              ? ` · ${value.warnings.join('；')}`
              : ''
            setCreateMsg(`${t('personaCreateDone')}（纯享 ${value?.liteChars ?? '?'} 字 / 细腻 ${value?.fullChars ?? '?'} 字）${warn}`)
            setCreating(false)
            setCreateDraft(null)
            load()
          })
          .catch((error) => setCreateMsg(`${t('error')}: ${String(error.message ?? error)}`))
          .finally(() => setCreateBusy(false))
      }

      /** 阶段 14：保存工程纪律的补充。只追加，内置 6 条服务端锁死 */
      const saveDiscipline = () => {
        if (discBusy) return
        setDiscBusy(true)
        setDiscMsg('')
        apiPost('/persona/discipline', { extra: discExtraValue, enabled: discEnabledValue })
          .then(() => {
            setDiscMsg(t('personaDisciplineDone'))
            setDiscDraft(null)
            setDiscEnabledDraft(null)
            load()
          })
          .catch((error) => setDiscMsg(`${t('error')}: ${String(error.message ?? error)}`))
          .finally(() => setDiscBusy(false))
      }

      /**
       * 阶段 14：切档位。与切预设分开：换人设和换详略是两件事，
       * 合在一起会让「我只想切细腻点」变成「连带换了角色」。
       */
      const applyTier = (next) => {
        const current = tier !== '' ? tier : (data.tier || 'lite')
        if (next === current || tierBusy) return
        setTierBusy(true)
        setTierMsg('')
        apiPost('/persona/tier', { tier: next })
          .then(() => {
            setTier(next)
            setTierMsg(t('personaTierDone'))
            load()
          })
          .catch((error) => setTierMsg(`${t('error')}: ${String(error.message ?? error)}`))
          .finally(() => setTierBusy(false))
      }

      /** 恢复上一份：恢复栈里第 0 条（最近一次切换前的那份） */
      const restorePrev = (index = 0) => {
        if (typeof window !== 'undefined' && !window.confirm(t('personaRestoreConfirm'))) return
        setSwitching(true)
        setSwitchMsg('')
        apiPost('/persona/restore', { index, confirm: true })
          .then((value) => {
            setSwitchMsg(value?.warn ? `${t('personaRestoreDone')} · ${value.warn}` : t('personaRestoreDone'))
            load()
          })
          .catch((error) => setSwitchMsg(`${t('error')}: ${String(error.message ?? error)}`))
          .finally(() => setSwitching(false))
      }

      /** 卡片外壳。expandable=true 时标题行可点，正文按 openKeys 收起。 */
      const card = (title, hint, body, options = {}) => {
        const { expandable = false, open = true, count = null, extra = null } = options
        const expanded = expandable ? Boolean(open) : true
        const head = h('div', {
          style: {
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            ...(expandable ? { cursor: 'pointer', userSelect: 'none' } : {}),
          },
          ...(expandable ? { onClick: () => toggle(options.key) } : {}),
        },
          expandable
            ? h('span', {
                style: {
                  display: 'inline-block',
                  width: 10,
                  fontSize: 10,
                  color: 'var(--dsw-alias-label-secondary)',
                  transition: 'transform .12s',
                },
              }, expanded ? '▾' : '▸')
            : null,
          h('strong', { style: { fontSize: 13, color: 'var(--dsw-alias-label-primary)' }, children: title }),
          count !== null && count !== undefined
            ? h('span', { style: S.pill('plain') }, String(count))
            : null,
          hint
            ? h('span', {
                style: {
                  ...S.muted,
                  flex: 1,
                  minWidth: 0,
                  fontSize: 11.5,
                  whiteSpace: 'nowrap',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  opacity: expandable && !expanded ? 1 : 0.9,
                },
                children: hint,
              })
            : h('span', { style: { flex: 1 } }),
          extra,
        )
        return h('div', { style: { ...S.card, marginBottom: 10 } },
          head,
          expanded ? h('div', { style: { marginTop: 8 } }, body) : null)
      }

      if (persona.loading) return h('div', { style: S.muted, children: '…' })

      const data = persona.data ?? {}
      const entries = Array.isArray(data.entries) ? data.entries : []
      // 纪律段的编辑值：null = 用户没动过，直接用服务端值。
      // **不要用 useEffect 同步**：这个组件在 loading 时会 `return` 早退，
      // 早退之后再调 hook 会让 hooks 数量在两次渲染间变化 → React 直接崩成白屏
      // （2026-11-20 实测踩到）。派生值 + load 后清空草稿是安全写法。
      const discExtraValue = discDraft ?? (typeof data.discipline?.extra === 'string' ? data.discipline.extra : '')
      const discEnabledValue = discEnabledDraft ?? (data.discipline?.enabled !== false)
      // 内置 6 条的原文（服务端给过来，前端只读展示）：卡片里展开就能看到实际注入什么
      const builtinRules = Array.isArray(data.discipline?.builtin) ? data.discipline.builtin : []
      const seed = typeof data.seed === 'string' ? data.seed : ''
      // 预览显示「当前档位实际注入的文本」（后端渲染好给过来）：
      // 原始 seed 里有 frontmatter 和 <!-- lite:skip --> 标记，那对用户没有意义，
      // 而且它不随档位变——切了纯享版/细腻版，下面这一段本该跟着变（2026-11-20 反馈）
      const seedRendered = typeof data.seedRendered === 'string' ? data.seedRendered : seed
      const seedLines = seedRendered.trim() === '' ? 0 : seedRendered.trim().split('\n').length
      const stickerRows = stickers && Array.isArray(stickers.items) ? stickers.items : []
      const diaryRows = diary.rows

      // ── 内核（可编辑）────────────────────────────────────────────────
      const kernelBody = editing
        ? h('div', null,
            h('textarea', {
              value: draft,
              rows: 12,
              onChange: (event) => setDraft(event.target.value),
              style: {
                width: '100%',
                boxSizing: 'border-box',
                padding: 10,
                borderRadius: 8,
                border: '1px solid var(--dsw-alias-border-l1)',
                background: 'var(--dsw-alias-bg-l2)',
                color: 'var(--dsw-alias-label-primary)',
                fontSize: 12,
                lineHeight: 1.6,
                fontFamily: 'inherit',
                resize: 'vertical',
              },
            }),
            h('div', { style: { display: 'flex', gap: 8, marginTop: 8, alignItems: 'center', flexWrap: 'wrap' } },
              h('button', { type: 'button', style: S.btn, disabled: saving, onClick: saveSeed },
                saving ? '…' : t('personaSave')),
              h('button', {
                type: 'button',
                style: S.btn,
                onClick: () => { setEditing(false); setSaveMsg('') },
              }, t('personaCancel')),
              h('span', { style: S.muted, children: `${draft.length} 字（原文，含标记）` }),
              h('span', { style: { ...S.muted, fontSize: 11.5 }, children: t('personaKernelEditHint') })))
        : seedRendered.trim() === ''
          ? h('div', { style: S.muted, children: t('personaKernelEmpty') })
          : h('pre', {
              style: {
                margin: 0,
                padding: 10,
                // 定高滚动：文本再长也不把页面顶下去
                maxHeight: 200,
                overflow: 'auto',
                borderRadius: 8,
                background: 'var(--dsw-alias-bg-l2)',
                fontSize: 12,
                lineHeight: 1.65,
                whiteSpace: 'pre-wrap',
              },
              children: seedRendered,
            })

      // ── 阶段 34：预设切换条（仅管理员 + 仅非编辑态）────────────────────
      // 放正文顶部而不是标题行右侧：下拉 + 按钮 + 复选框 + 生效提示挤不进标题行
      const activePreset = presets.items.find((item) => item.active) ?? null
      const presetRow = caps?.canPersona && !editing && presets.items.length > 0
        ? h('div', null,
            h('div', {
              style: {
                display: 'flex',
                gap: 8,
                alignItems: 'center',
                flexWrap: 'wrap',
                padding: '8px 10px',
                marginBottom: 8,
                borderRadius: 8,
                background: 'var(--dsw-alias-bg-l2)',
              },
            },
              h('span', { style: { ...S.muted, fontSize: 12 } }, t('personaPreset')),
              h('select', {
                value: switchName,
                disabled: switching,
                onChange: (event) => setSwitchName(event.target.value),
                style: {
                  padding: '3px 6px',
                  borderRadius: 6,
                  border: '1px solid var(--dsw-alias-border-l1)',
                  background: 'var(--dsw-alias-bg-l1)',
                  color: 'var(--dsw-alias-label-primary)',
                  fontSize: 12,
                },
              }, presets.items.map((item) =>
                h('option', { key: item.name, value: item.name },
                  // 阶段 14 起报「当前档位下的真实注入字数」。以前只报图数，是因为
                  // 文件体量（1559）与实际注入（lite 440）差了 3 倍，两个数并排更像 bug；
                  // 现在后端按档位算准了，才敢显示（2026-11-20 用户实测反馈「两档差不多」）
                  `${item.label}${item.active ? ` · ${t('personaPresetActive')}` : ''}`
                  + `（${presets.tier === 'full' ? item.charsFull : item.charsLite} 字 · ${item.stickers} 图）`))),
              h('button', {
                type: 'button',
                style: { ...S.btn, flexShrink: 0 },
                disabled: switching,
                onClick: switchPreset,
              }, switching ? '…' : t('personaPresetSwitch')),
              h('label', {
                style: { display: 'flex', gap: 4, alignItems: 'center', fontSize: 12, cursor: 'pointer' },
                title: t('personaPresetStickersHint'),
              },
                h('input', {
                  type: 'checkbox',
                  checked: withStickers,
                  disabled: switching,
                  onChange: (event) => setWithStickers(event.target.checked),
                }),
                t('personaPresetStickers')),
              presets.prev.length > 0
                ? h('button', {
                    type: 'button',
                    style: { ...S.btn, flexShrink: 0 },
                    disabled: switching,
                    title: t('personaRestoreHint'),
                    onClick: () => restorePrev(0),
                  }, t('personaRestore'))
                : null,
              // 阶段 14：档位与人设分开选——换角色 ≠ 换详略。
              // 拿不到后端值时按 lite 显示（缺省值与 config schema 一致）
              h('span', { style: { ...S.muted, fontSize: 12 } }, t('personaTier')),
              h('select', {
                value: tier !== '' ? tier : (data.tier || 'lite'),
                disabled: tierBusy,
                title: t('personaTierHint'),
                onChange: (event) => applyTier(event.target.value),
                style: {
                  padding: '3px 6px',
                  borderRadius: 6,
                  border: '1px solid var(--dsw-alias-border-l1)',
                  background: 'var(--dsw-alias-bg-l1)',
                  color: 'var(--dsw-alias-label-primary)',
                  fontSize: 12,
                },
              },
                h('option', { value: 'lite' }, t('personaTierLite')),
                h('option', { value: 'full' }, t('personaTierFull'))),
              // 当前档位真实注入多少字：切档时这个数字会立刻变，是最能说明差别的指标
              activePreset === null
                ? null
                : h('span', {
                    style: { ...S.muted, fontSize: 11.5, whiteSpace: 'nowrap' },
                    title: t('personaTierCharsHint'),
                  }, `${(tier !== '' ? tier : presets.tier) === 'full' ? activePreset.charsFull : activePreset.charsLite} 字`),
              // 自建人设且未解锁时才显示：内置预设是作者写的，不受这道锁
              activePreset !== null && activePreset.isCustom === true && activePreset.tierUnlocked !== true
                ? h('button', {
                    type: 'button',
                    style: { ...S.btn, flexShrink: 0 },
                    disabled: tierBusy,
                    title: t('personaUnlockHint'),
                    onClick: unlockTier,
                  }, t('personaUnlock'))
                : null,
              h('button', {
                type: 'button',
                style: { ...S.btn, flexShrink: 0 },
                disabled: creating,
                title: t('personaCreateHint'),
                onClick: () => {
                  setCreateMsg('')
                  setCreateDraft(emptyDraft())
                  setCreating(true)
                },
              }, t('personaCreate')),
            ),

            // ── 阶段 14：自建人设表单 ──────────────────────────────────
            // 收字段而不是收 Markdown：用户写错一个 <!-- lite:skip --> 就会让整段被吞，
            // 七段顺序乱了提示词结构也会散。拼装由服务端做。
            !creating || createDraft === null
              ? null
              : h('div', {
                  style: {
                    display: 'grid',
                    gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))',
                    gap: 8,
                    padding: '10px',
                    marginBottom: 8,
                    borderRadius: 8,
                    border: '1px solid var(--dsw-alias-border-l1)',
                  },
                },
                ...[
                  ['personaFieldId', 'id', false, 'demo（小写字母数字）'],
                  ['personaFieldName', 'name', false, '显示名'],
                  ['personaFieldSelfRef', 'selfRef', false, '自称'],
                  ['personaFieldAddress', 'address', false, '对用户的称呼'],
                ].map(([labelKey, key, , placeholder]) =>
                  h('label', { key, style: { display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 } },
                    h('span', { style: S.muted }, t(labelKey)),
                    h('input', {
                      value: createDraft[key],
                      placeholder,
                      onChange: (event) => setCreateDraft({ ...createDraft, [key]: event.target.value }),
                      style: {
                        padding: '4px 6px',
                        borderRadius: 6,
                        border: '1px solid var(--dsw-alias-border-l1)',
                        background: 'var(--dsw-alias-bg-l1)',
                        color: 'var(--dsw-alias-label-primary)',
                        fontSize: 12,
                      },
                    }))),
                ...['intro', 'core', 'coreDetail', 'voice', 'toneLight', 'toneSerious', 'toneSolemn', 'assistant', 'scenes', 'anti'].map((key) =>
                  h('label', {
                    key,
                    style: { display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12, gridColumn: '1 / -1' },
                  },
                    h('span', { style: S.muted }, t(`personaField_${key}`)),
                    h('textarea', {
                      value: createDraft[key],
                      rows: key === 'voice' || key === 'scenes' ? 4 : 2,
                      onChange: (event) => setCreateDraft({ ...createDraft, [key]: event.target.value }),
                      style: {
                        padding: '4px 6px',
                        borderRadius: 6,
                        border: '1px solid var(--dsw-alias-border-l1)',
                        background: 'var(--dsw-alias-bg-l1)',
                        color: 'var(--dsw-alias-label-primary)',
                        fontSize: 12,
                        fontFamily: 'inherit',
                        resize: 'vertical',
                      },
                    }))),
                h('div', { style: { gridColumn: '1 / -1', display: 'flex', gap: 8, alignItems: 'center' } },
                  h('button', {
                    type: 'button',
                    style: S.btn,
                    disabled: createBusy,
                    onClick: submitCreate,
                  }, createBusy ? '…' : t('personaCreateSave')),
                  h('button', {
                    type: 'button',
                    style: S.btn,
                    disabled: createBusy,
                    onClick: () => { setCreating(false); setCreateDraft(null); setCreateMsg('') },
                  }, t('personaCancel')),
                  h('span', { style: { ...S.muted, fontSize: 11.5 } }, t('personaCreateHint'))),
              ),

            createMsg === ''
              ? null
              : h('div', { style: { ...S.muted, marginBottom: 6, fontSize: 12 }, children: createMsg }),
            h('div', { style: { ...S.muted, fontSize: 11.5, marginBottom: 8 } },
              activePreset
                ? `${t('personaPresetNow')}${activePreset.label}`
                : (presets.custom ? t('personaPresetCustom') : ''),
              presets.stickerDir === '' ? '' : ` · ${t('personaStickersNow')}${presets.stickerDir}`),
            switchMsg === ''
              ? null
              : h('div', { style: { ...S.muted, marginBottom: 6, fontSize: 12 }, children: switchMsg }),
            tierMsg === ''
              ? null
              : h('div', { style: { ...S.muted, marginBottom: 6, fontSize: 12 }, children: tierMsg }))
        : null

      const kernelCard = card(
        t('personaKernel'),
        seed.trim() === ''
          ? t('personaKernelHint')
          : `${data.renderedLength ?? data.seedLength ?? seed.length} 字 · ${seedLines} 行 · ${presets.tier === 'full' ? t('personaTierFullShort') : t('personaTierLiteShort')} · ${data.enabled === false ? '已关闭' : '已启用'}`,
        h('div', null,
          presetRow,
          saveMsg === ''
            ? null
            : h('div', { style: { ...S.muted, marginBottom: 6, fontSize: 12 }, children: saveMsg }),
          kernelBody),
        {
          extra: editing
            ? null
            : h('button', {
                type: 'button',
                style: { ...S.btn, flexShrink: 0 },
                onClick: () => { setDraft(seed); setSaveMsg(''); setEditing(true) },
              }, t('personaEdit')),
        },
      )

      // ── 工程纪律（独立于人格，任何档位都注入）───────────────────────────
      const disciplineCard = card(
        t('personaDiscipline'),
        discEnabledValue ? t('personaDisciplineHint') : t('personaDisciplineOffHint'),
        h('div', null,
          h('label', {
            style: { display: 'flex', gap: 6, alignItems: 'center', fontSize: 12.5, cursor: 'pointer', marginBottom: 8 },
          },
            h('input', {
              type: 'checkbox',
              checked: discEnabledValue,
              disabled: discBusy,
              onChange: (event) => setDiscEnabledDraft(event.target.checked),
            }),
            t('personaDisciplineEnabled')),
          builtinRules.length === 0
            // 老面板 / 接口异常时退回原来那一行摘要：拿不到原文也不能白屏
            ? h('div', { style: { ...S.muted, fontSize: 11.5, marginBottom: 8, lineHeight: 1.7 } },
                t('personaDisciplineBuiltin'))
            // 用 <details>：默认收起不占版面，点开就是真正注入的那 5 条原文（只读）
            : h('details', { style: { ...S.muted, fontSize: 11.5, marginBottom: 8, lineHeight: 1.7 } },
                h('summary', { style: { cursor: 'pointer' } },
                  t('personaDisciplineBuiltin'),
                  h('span', { style: { marginLeft: 4, opacity: 0.75 } }, t('personaDisciplineBuiltinToggle'))),
                h('ul', { style: { margin: '6px 0 0', paddingLeft: 18 } },
                  builtinRules.map((rule, index) => h('li', { key: index, style: { marginBottom: 4 } },
                    h('b', null, rule.title),
                    `：${rule.body}`)))),
          h('textarea', {
            value: discExtraValue,
            rows: 3,
            placeholder: t('personaDisciplinePlaceholder'),
            onChange: (event) => setDiscDraft(event.target.value),
            style: {
              width: '100%',
              boxSizing: 'border-box',
              padding: 8,
              borderRadius: 8,
              border: '1px solid var(--dsw-alias-border-l1)',
              background: 'var(--dsw-alias-bg-l2)',
              color: 'var(--dsw-alias-label-primary)',
              fontSize: 12,
              lineHeight: 1.6,
              fontFamily: 'inherit',
              resize: 'vertical',
            },
          }),
          h('div', { style: { display: 'flex', gap: 8, marginTop: 8, alignItems: 'center', flexWrap: 'wrap' } },
            h('button', { type: 'button', style: S.btn, disabled: discBusy, onClick: saveDiscipline },
              discBusy ? '…' : t('personaDisciplineSave')),
            h('span', { style: { ...S.muted, fontSize: 11.5 }, children: `${discExtraValue.length} 字` }),
            discMsg === ''
              ? null
              : h('span', { style: { ...S.muted, fontSize: 11.5 }, children: discMsg }))),
      )

      // ── 学到的倾向（常驻，条数封顶 + 内部滚动）─────────────────────────
      const learnedCard = card(
        t('personaLearned'),
        entries.length === 0 ? t('personaLearnedHint') : (data.pendingCount > 0 ? `${data.pendingCount} ${t('personaPending')}` : ''),
        entries.length === 0
          ? h('div', { style: S.muted, children: t('personaLearnedEmpty') })
          : h('ul', {
              style: {
                margin: 0,
                paddingLeft: 18,
                lineHeight: 1.75,
                maxHeight: 220,
                overflow: 'auto',
              },
            }, entries.map((row) => h('li', { key: row.memoryId, children: row.content }))),
        { count: entries.length },
      )

      // ── 表情包（默认收起）────────────────────────────────────────────
      // 添加表单：宿主把图落到表情包目录并追加 stickers.json，下一轮提示词就能看到。
      // 输入控件的点击要拦冒泡——卡片标题整行是折叠开关，不拦会「点保存顺便把卡片收起来」。
      const stickerField = (label, control, hint) =>
        h('label', { style: { display: 'flex', flexDirection: 'column', gap: 3 } },
          h('span', { style: { ...S.muted, fontSize: 11.5 } }, label),
          control,
          hint ? h('span', { style: { ...S.muted, fontSize: 11, opacity: 0.75 } }, hint) : null)

      const stickerForm = stickerDraft === null
        ? null
        : h('div', {
            style: {
              display: 'flex',
              flexDirection: 'column',
              gap: 8,
              padding: 10,
              marginBottom: 10,
              borderRadius: 8,
              border: '1px solid var(--dsw-alias-border-l1)',
              background: 'var(--dsw-alias-bg-l2)',
            },
          },
            h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
              h('input', {
                type: 'file',
                accept: 'image/png,image/jpeg,image/webp,image/gif',
                ref: stickerFileRef,
                style: { display: 'none' },
                onChange: (event) => {
                  const picked = event.target.files && event.target.files[0]
                  // 前端先挡超大图：传上去也会被宿主退回，白等一次往返
                  if (picked && picked.size > 5 * 1024 * 1024) {
                    setStickerMsg(`${t('error')}: ${t('stickerAddFileHint')}`)
                    return
                  }
                  setStickerDraft((prev) => (prev ? { ...prev, file: picked || null } : prev))
                },
              }),
              h('button', {
                type: 'button',
                style: S.btn,
                onClick: (event) => {
                  event.stopPropagation()
                  if (stickerFileRef.current) stickerFileRef.current.click()
                },
              }, t('stickerAddPick')),
              h('span', {
                style: { ...S.muted, fontSize: 11.5 },
                children: stickerDraft.file ? stickerDraft.file.name : t('stickerAddNoFile'),
              }),
              h('span', {
                style: { ...S.muted, fontSize: 11, opacity: 0.75 },
                children: t('stickerAddFileHint'),
              }),
            ),
            stickerField(t('stickerAddLabel'), h('input', {
              value: stickerDraft.label,
              placeholder: t('stickerAddLabelPlaceholder'),
              onChange: (event) => {
                const next = event.target.value
                setStickerDraft((prev) => (prev ? { ...prev, label: next } : prev))
              },
              style: { ...S.input, fontSize: 12 },
            })),
            stickerField(t('stickerAddWhen'), h('input', {
              value: stickerDraft.when,
              placeholder: t('stickerAddWhenPlaceholder'),
              onChange: (event) => {
                const next = event.target.value
                setStickerDraft((prev) => (prev ? { ...prev, when: next } : prev))
              },
              style: { ...S.input, fontSize: 12 },
            }), t('stickerAddWhenHint')),
            stickerField(t('stickerAddNote'), h('input', {
              value: stickerDraft.note,
              placeholder: t('stickerAddNotePlaceholder'),
              onChange: (event) => {
                const next = event.target.value
                setStickerDraft((prev) => (prev ? { ...prev, note: next } : prev))
              },
              style: { ...S.input, fontSize: 12 },
            })),
            h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
              h('button', {
                type: 'button',
                disabled: stickerBusy,
                style: { ...S.btn, opacity: stickerBusy ? 0.6 : 1 },
                onClick: (event) => {
                  event.stopPropagation()
                  submitSticker()
                },
              }, stickerBusy ? '…' : t('stickerAddSave')),
              h('button', {
                type: 'button',
                style: S.btn,
                onClick: (event) => {
                  event.stopPropagation()
                  setStickerDraft(null)
                  setStickerMsg('')
                },
              }, t('stickerAddCancel')),
              h('span', { style: { ...S.muted, fontSize: 11 }, children: t('stickerAddHint') }),
            ),
          )

      const missing = stickerRows.filter((item) => !item.exists).length
      const stickerListBody = !stickers
        ? h('div', { style: S.muted, children: t('personaStickerNone') })
        : stickerRows.length === 0
          ? h('div', { style: S.muted, children: stickers.error || t('personaStickerNone') })
          : h('div', { style: { maxHeight: 260, overflow: 'auto' } },
              h('table', { style: { width: '100%', borderCollapse: 'collapse' } },
                h('thead', null, h('tr', null,
                  h('th', { style: S.th }, t('colLabel')),
                  h('th', { style: S.th }, t('colStickerWhen')),
                  h('th', { style: S.th }, t('colPreview')),
                  h('th', { style: S.th }, ''))),
                h('tbody', null,
                  stickerRows.map((item) => h('tr', { key: item.id || item.file },
                    h('td', { style: S.td, children: item.label }),
                    h('td', { style: S.td, children: item.when }),
                    // 预览走宿主接口：浏览器读不了 ~/.dsh/stickers。
                    // 文件名留在 title/alt 里，悬停仍能看到是哪个文件。
                    h('td', { style: S.td },
                      item.exists
                        ? h('img', {
                            src: `${API}/sticker?file=${encodeURIComponent(item.file)}`,
                            alt: item.file,
                            title: item.file,
                            loading: 'lazy',
                            style: S.stickerThumb,
                          })
                        : h('span', { style: { ...S.mono, opacity: 0.75 }, children: item.file })),
                    h('td', { style: S.td },
                      h('span', { style: S.pill(item.exists ? 'ok' : 'warn') },
                        item.exists ? '✓' : t('personaStickerMissing'))))))))
      const stickersCard = card(
        t('personaStickers'),
        stickers
          ? `${t('personaStickerDir')} ${stickers.dir} · ${t('personaStickerLimit')} ${stickers.maxPerTurn}${missing > 0 ? ` · ${missing} 个${t('personaStickerMissing')}` : ''}`
          : t('personaStickerNone'),
        h('div', null,
          stickerForm,
          stickerMsg === ''
            ? null
            : h('div', { style: { ...S.muted, fontSize: 11.5, marginBottom: 8 }, children: stickerMsg }),
          stickerListBody),
        {
          key: 'stickers',
          expandable: true,
          open: openKeys.stickers,
          count: stickerRows.length,
          extra: h('button', {
            type: 'button',
            style: { ...S.btn, flexShrink: 0 },
            onClick: (event) => {
              // 拦冒泡：否则点「添加」会顺手触发标题行的折叠开关
              event.stopPropagation()
              setStickerMsg('')
              setStickerDraft((prev) => (prev ? null : { file: null, label: '', when: '', note: '' }))
              setOpenKeys((prev) => ({ ...prev, stickers: true }))
            },
          }, stickerDraft === null ? t('stickerAdd') : t('stickerAddCancel')),
        },
      )

      // ── 日记（默认收起）──────────────────────────────────────────────
      // 两栏：每日回顾（按天一段） / 变迁（审核足迹）。默认看回顾——「日记」本来就该记日子。
      const journalRows = diary.journals
      const segBtn = (key, label, count) =>
        h('button', {
          type: 'button',
          key,
          style: {
            ...S.btn,
            padding: '4px 10px',
            fontSize: 12,
            ...(diaryTab === key
              ? { background: 'var(--dsw-alias-bg-l2)', borderColor: 'var(--dsw-alias-border-l2)', fontWeight: 600 }
              : {}),
          },
          onClick: () => setDiaryTab(key),
        }, `${label} ${count}`)

      const journalView = journalRows.length === 0
        ? h('div', { style: S.muted, children: t('diaryJournalEmpty') })
        : h('div', { style: { maxHeight: 360, overflow: 'auto', display: 'flex', flexDirection: 'column', gap: 10 } },
            journalRows.map((row) => h('div', {
              key: row.memoryId || row.date,
              style: {
                border: '1px solid var(--dsw-alias-border-l1)',
                borderRadius: 8,
                padding: '8px 10px',
              },
            },
              h('div', { style: { ...S.mono, fontSize: 11.5, color: 'var(--dsw-alias-label-secondary)', marginBottom: 4 } },
                row.date),
              h('div', { style: { fontSize: 12.5, lineHeight: 1.7, whiteSpace: 'pre-wrap' }, children: row.content }))))

      const eventsView = diaryRows.length === 0
        ? h('div', { style: S.muted, children: t('personaDiaryEmpty') })
        : h('div', { style: { maxHeight: 320, overflow: 'auto' } },
            h('table', { style: { width: '100%', borderCollapse: 'collapse' } },
              h('thead', null, h('tr', null,
                h('th', { style: S.th }, t('colWhen')),
                h('th', { style: S.th }, t('colKind')),
                h('th', { style: S.th }, t('colState')),
                h('th', { style: S.th }, t('colContent')))),
              h('tbody', null,
                diaryRows.map((row) => h('tr', { key: row.memoryId },
                  h('td', { style: { ...S.td, ...S.mono }, children: (row.updatedAt || '').slice(0, 19).replace('T', ' ') }),
                  h('td', { style: S.td }, row.memoryType === 'persona' ? t('kindPersona') : t('kindIdentity')),
                  h('td', { style: S.td },
                    h('span', { style: S.pill(row.status === 'active' ? 'ok' : 'warn') },
                      row.status === 'active' ? t('stateActive') : t('stateArchived'))),
                  h('td', { style: S.td, children: row.content }))))))

      const diaryCard = card(
        t('personaDiary'),
        diaryTab === 'journal' ? t('diaryJournalHint') : t('personaDiaryHint'),
        diary.loading
          ? h('div', { style: S.muted, children: '…' })
          : h('div', null,
              h('div', { style: { display: 'flex', gap: 6, marginBottom: 8, flexWrap: 'wrap' } },
                segBtn('journal', t('diaryTabJournal'), journalRows.length),
                segBtn('events', t('diaryTabEvents'), diaryRows.length)),
              diaryTab === 'journal' ? journalView : eventsView),
        {
          key: 'diary',
          expandable: true,
          open: openKeys.diary,
          count: diaryTab === 'journal' ? journalRows.length : diaryRows.length,
        },
      )

      return h('div', null,
        persona.error ? h('div', { style: S.err, children: persona.error }) : null,
        kernelCard,
        disciplineCard,
        learnedCard,
        stickersCard,
        diaryCard,
      )
    }

    function Identity({ t }) {
      const [pending, setPending] = React.useState({ loading: true, rows: [], error: '' })
      const [active, setActive] = React.useState([])
      const [versions, setVersions] = React.useState({ id: '', rows: [] })
      const [audit, setAudit] = React.useState([])
      const [busy, setBusy] = React.useState('')
      const [note, setNote] = React.useState('')
      const [done, setDone] = React.useState('')

      const load = React.useCallback(() => {
        setPending((prev) => ({ ...prev, loading: true, error: '' }))
        apiGet('/identity/pending', { size: '50' })
          .then((value) => setPending({ loading: false, rows: Array.isArray(value.rows) ? value.rows : [], error: '' }))
          .catch((error) => setPending({ loading: false, rows: [], error: String(error.message ?? error) }))
        apiGet('/identity/audit', { size: '10' })
          .then((value) => setAudit(Array.isArray(value.rows) ? value.rows : []))
          .catch(() => setAudit([]))
        apiGet('/identity/active', { size: '50' })
          .then((value) => setActive(Array.isArray(value.rows) ? value.rows : []))
          .catch(() => setActive([]))
      }, [])

      React.useEffect(() => { load() }, [load])

      const act = (memoryId, action) => {
        setBusy(memoryId)
        setDone('')
        apiPost('/identity/review', { memory_id: memoryId, action, note })
          .then((value) => {
            setDone(`${action === 'approve' ? t('idApproved') : t('idRejected')}${value.audit === 'failed' ? ' ⚠' : ''}`)
            setNote('')
            load()
          })
          .catch((error) => setDone(`${t('error')}: ${String(error.message ?? error)}`))
          .finally(() => setBusy(''))
      }

      const toggleAnchor = (row) => {
        setBusy(row.memoryId)
        setDone('')
        apiPost('/identity/review', { memory_id: row.memoryId, action: 'anchor', anchor: !row.anchor })
          .then(() => load())
          .catch((error) => setDone(`${t('error')}: ${String(error.message ?? error)}`))
          .finally(() => setBusy(''))
      }

      const showVersions = (memoryId) => {
        if (versions.id === memoryId) { setVersions({ id: '', rows: [] }); return }
        apiGet('/identity/versions', { memory_id: memoryId })
          .then((value) => setVersions({ id: memoryId, rows: Array.isArray(value.rows) ? value.rows : [] }))
          .catch((error) => setDone(`${t('error')}: ${String(error.message ?? error)}`))
      }

      return h('div', null,
        h('div', { style: S.card },
          h('strong', { style: { fontSize: 13, color: 'var(--dsw-alias-label-primary)' } }, t('idTitle')),
          h('p', { style: { ...S.muted, marginTop: 6, fontSize: 12 } }, t('idHint')),
          done === '' ? null : h('p', { style: { ...S.muted, marginTop: 6, fontSize: 12 } }, done),
          pending.loading
            ? h('p', { style: S.muted }, t('loading'))
            : pending.error !== ''
              ? h('p', { style: S.err }, `${t('error')}: ${pending.error}`)
              : pending.rows.length === 0
                ? h('p', { style: S.muted }, t('idEmpty'))
                : h('div', { style: { marginTop: 10, display: 'flex', flexDirection: 'column', gap: 10 } },
                    pending.rows.map((row) =>
                      h('div', {
                        key: row.memoryId,
                        style: { border: '1px solid var(--dsw-alias-border-1, rgba(127,127,127,.22))', borderRadius: 10, padding: 10 },
                      },
                        h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', marginBottom: 4 } },
                          h('span', { style: S.pill(row.memoryType === 'persona' ? 'ok' : 'plain') },
                            row.memoryType === 'persona' ? t('kindPersona') : t('kindIdentity'))),
                        h('div', { style: { fontSize: 13, lineHeight: 1.7 } }, row.content),
                        h('div', { style: { ...S.muted, fontSize: 12, marginTop: 4 } },
                          `${t('idEvidence')} ${row.evidenceCount ?? 0} 条 · ${String(row.createdAt ?? '').replace('T', ' ').slice(0, 16)}`),
                        h('div', { style: { display: 'flex', gap: 8, marginTop: 8, flexWrap: 'wrap', alignItems: 'center' } },
                          h('input', {
                            type: 'text',
                            placeholder: t('idNote'),
                            value: note,
                            onChange: (event) => setNote(event.target.value),
                            style: { flex: '1 1 160px', minWidth: 120, padding: '4px 8px', borderRadius: 6,
                              border: '1px solid var(--dsw-alias-border-1, rgba(127,127,127,.3))',
                              background: 'transparent', color: 'inherit', fontSize: 12 },
                          }),
                          h('button', {
                            type: 'button',
                            style: S.btn,
                            disabled: busy === row.memoryId,
                            onClick: () => act(row.memoryId, 'approve'),
                          }, busy === row.memoryId ? t('idBusy') : t('idApprove')),
                          h('button', {
                            type: 'button',
                            style: S.btn,
                            disabled: busy === row.memoryId,
                            onClick: () => act(row.memoryId, 'reject'),
                          }, t('idReject')),
                        ),
                      ),
                    ),
                  ),
        ),
        h('div', { style: { ...S.card, marginTop: 12 } },
          h('strong', { style: { fontSize: 13, color: 'var(--dsw-alias-label-primary)' } }, t('idActiveTitle')),
          h('p', { style: { ...S.muted, marginTop: 6, fontSize: 12 } }, t('idAnchorHint')),
          active.length === 0
            ? h('p', { style: { ...S.muted, marginTop: 6 } }, t('idActiveEmpty'))
            : h('div', { style: { marginTop: 10, display: 'flex', flexDirection: 'column', gap: 10 } },
                active.map((row) =>
                  h('div', {
                    key: row.memoryId,
                    style: { border: '1px solid var(--dsw-alias-border-1, rgba(127,127,127,.22))', borderRadius: 10, padding: 10 },
                  },
                    h('div', { style: { fontSize: 13, lineHeight: 1.7 } }, row.content),
                    h('div', { style: { ...S.muted, fontSize: 12, marginTop: 4 } },
                      `${String(row.updatedAt ?? '').replace('T', ' ').slice(0, 16)}${row.anchor ? ' · 锚点' : ''}`),
                    h('div', { style: { display: 'flex', gap: 8, marginTop: 8, flexWrap: 'wrap' } },
                      h('button', {
                        type: 'button',
                        style: S.btn,
                        disabled: busy === row.memoryId,
                        onClick: () => toggleAnchor(row),
                      }, row.anchor ? t('idAnchorOn') : t('idAnchorOff')),
                      row.hasHistory
                        ? h('button', { type: 'button', style: S.btn, onClick: () => showVersions(row.memoryId) },
                            versions.id === row.memoryId ? t('idClose') : t('idHistory'))
                        : null,
                    ),
                    versions.id === row.memoryId
                      ? h('div', { style: { marginTop: 8 } },
                          versions.rows.length === 0
                            ? h('p', { style: { ...S.muted, fontSize: 12 } }, t('idHistoryEmpty'))
                            : versions.rows.map((v) =>
                                h('div', { key: v.memoryId, style: { fontSize: 12, lineHeight: 1.8, color: 'var(--dsw-alias-label-secondary)' } },
                                  `· [${v.status}] ${v.offset === 0 ? '← 当前' : ''} ${String(v.createdAt ?? '').slice(0, 10)} ${String(v.content ?? '').slice(0, 60)}`),
                              ),
                        )
                      : null,
                  ),
                ),
              ),
        ),
        h('div', { style: { ...S.card, marginTop: 12 } },
          h('strong', { style: { fontSize: 13, color: 'var(--dsw-alias-label-primary)' } }, t('idAudit')),
          audit.length === 0
            ? h('p', { style: { ...S.muted, marginTop: 6 } }, t('idAuditEmpty'))
            : h('div', { style: { marginTop: 8 } },
                audit.map((row, index) =>
                  h('div', { key: `${index}:${row.at ?? ''}`, style: { fontSize: 12, lineHeight: 1.9, color: 'var(--dsw-alias-label-secondary)' } },
                    `· ${String(row.at ?? '').replace('T', ' ').slice(0, 16)} ${row.event === 'identity_approved' ? '✓' : '✗'} ${String(row.memoryId ?? '')}${row.note ? `（${row.note}）` : ''}`),
                ),
              ),
        ),
      )
    }

    function Review({ t }) {
      const [state, setState] = React.useState({ loading: true, error: '', data: null })
      const [pending, setPending] = React.useState(null) // { docId, action }
      const [reason, setReason] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const [done, setDone] = React.useState('')
      const [page, setPage] = React.useState(0)
      const size = 20

      const load = React.useCallback(() => {
        setState((prev) => ({ ...prev, loading: true, error: '' }))
        apiGet('/review/pending', { size: String(size), page: String(page) })
          .then((data) => setState({ loading: false, error: '', data }))
          .catch((error) => setState({ loading: false, error: String(error.message ?? error), data: null }))
      }, [page])

      const totalPages = Math.max(1, Math.ceil((state.data?.total ?? 0) / size))

      React.useEffect(() => {
        load()
      }, [load])

      const submit = () => {
        if (!pending) return
        setBusy(true)
        apiPost(`/review/${encodeURIComponent(pending.docId)}/${pending.action}`, {
          reason: reason.trim(),
          confirm: true,
          actor: 'panel',
        })
          .then((value) => {
            // 审计写失败时后端返回 auditWritten:false —— 不能让界面只说"成功"
            setDone(
              value?.auditWritten === false
                ? `${pending.action} ${pending.docId.slice(0, 8)} ✓ ${t('reviewAuditFailed')}`
                : `${pending.action} ${pending.docId.slice(0, 8)} ✓`,
            )
            setPending(null)
            setReason('')
            load()
          })
          .catch((error) => setState((prev) => ({ ...prev, error: String(error.message ?? error) })))
          .finally(() => setBusy(false))
      }

      const data = state.data
      const rows = data?.rows ?? []
      const conflicts = new Map((data?.conflicts ?? []).map((item) => [item.id, item]))

      const actionBtn = (row, action, label) =>
        h('button', {
          type: 'button',
          style: { ...S.btn, ...(action === 'approve' ? { borderColor: 'var(--dsw-alias-state-success-primary)' } : {}) },
          onClick: () => {
            setPending({ docId: row.id, action })
            setReason('')
            setDone('')
          },
        }, label)

      return h('div', null,
        state.loading ? h('p', { style: S.muted }, t('loading')) : null,
        state.error
          ? h('div', null,
              h('p', { style: S.err }, `${t('error')}: ${state.error}`),
              h('button', { type: 'button', style: S.btn, onClick: load }, t('retry')),
            )
          : null,
        done ? h('p', { style: { fontSize: 12, color: 'var(--dsw-alias-state-success-primary)' } }, `${t('reviewDone')}: ${done}`) : null,
        data && data.canWrite === false ? h('p', { style: { fontSize: 12, color: 'var(--dsw-alias-state-warn-primary)' } }, t('reviewNoWrite')) : null,

        !state.loading && !state.error && rows.length === 0
          ? h('div', { style: S.card }, h('p', { style: S.muted }, t('reviewEmpty')))
          : null,

        (data?.total ?? 0) > size
          ? h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', marginTop: 8 } },
              h('span', { style: { fontSize: 12, ...S.mono, ...S.muted } },
                `${t('reviewPage')} ${page + 1}/${totalPages} · ${t('total')} ${data?.total ?? 0}`),
              h('span', { style: { flex: 1 } }),
              h('button', {
                type: 'button',
                style: { ...S.btn, opacity: page > 0 ? 1 : 0.5 },
                disabled: page <= 0,
                onClick: () => setPage((value) => Math.max(0, value - 1)),
              }, t('prev')),
              h('button', {
                type: 'button',
                style: { ...S.btn, opacity: page + 1 < totalPages ? 1 : 0.5 },
                disabled: page + 1 >= totalPages,
                onClick: () => setPage((value) => Math.min(totalPages - 1, value + 1)),
              }, t('next')),
            )
          : null,

        rows.map((row) => {
          const conflict = row.conflictWith ? conflicts.get(row.conflictWith) : null
          return h('div', { key: row.id, style: { ...S.card, marginBottom: 12 } },
            h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', marginBottom: 8, flexWrap: 'wrap' } },
              h('span', { style: S.pill('warn') }, stateLabel(row.reviewState || 'pending', t)),
              h('span', { style: { ...S.mono, ...S.muted } }, row.domain || '-'),
              h('span', { style: { ...S.mono, ...S.muted } }, row.topicKey || '-'),
              h('span', { style: { flex: 1 } }),
              h('span', { style: { ...S.mono, ...S.muted } }, shortTime(row.updatedAt)),
            ),
            h('p', { style: { margin: '0 0 8px', fontSize: 13, lineHeight: 1.7, color: 'var(--dsw-alias-label-primary)', whiteSpace: 'pre-wrap' } }, row.content),
            row.sourceUser
              ? h('p', { style: { ...S.mono, ...S.muted, margin: '0 0 8px' } }, `${t('labelSource')}：${row.sourceUser} / ${row.sourceMemoryId || '-'}`)
              : null,

            conflict
              ? h('div', {
                  style: {
                    borderLeft: '3px solid var(--dsw-alias-state-warn-primary)',
                    padding: '6px 0 6px 10px',
                    marginBottom: 8,
                  },
                },
                  h('div', { style: { fontSize: 12, color: 'var(--dsw-alias-state-warn-primary)', marginBottom: 4 } },
                    `${t('reviewConflict')}: ${conflict.id.slice(0, 8)}`),
                  h('div', { style: { fontSize: 12.5, lineHeight: 1.6, color: 'var(--dsw-alias-label-secondary)', whiteSpace: 'pre-wrap' } },
                    conflict.content.length > 200 ? `${conflict.content.slice(0, 200)}…` : conflict.content),
                )
              : null,

            h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
              actionBtn(row, 'approve', t('reviewApprove')),
              actionBtn(row, 'reject', t('reviewReject')),
              // 阶段 40：只有标了冲突的条目才给「合并」（并到 conflict_with 那条）
              row.conflictWith ? actionBtn(row, 'merge', t('reviewMerge')) : null,
              actionBtn(row, 'withdraw', t('reviewWithdraw')),
            ),

            pending && pending.docId === row.id
              ? h('div', {
                  style: {
                    marginTop: 10,
                    padding: 10,
                    borderRadius: 8,
                    background: 'var(--dsw-alias-bg-layer-2)',
                    border: '1px solid var(--dsw-alias-border-l1)',
                  },
                },
                  h('div', { style: { fontSize: 12, marginBottom: 6, color: 'var(--dsw-alias-label-secondary)' } },
                    `${t('reviewConfirm')}: ${pending.action}`),
                  pending.action === 'approve'
                    ? null
                    : h('textarea', {
                        style: { ...S.input, width: '100%', minHeight: 56, boxSizing: 'border-box', marginBottom: 8 },
                        placeholder: t('reviewReason'),
                        value: reason,
                        onChange: (event) => setReason(event.target.value),
                      }),
                  h('div', { style: { display: 'flex', gap: 8 } },
                    h('button', {
                      type: 'button',
                      style: { ...S.btn, opacity: busy ? 0.6 : 1 },
                      disabled: busy,
                      onClick: submit,
                    }, busy ? t('reviewBusy') : t('reviewConfirm')),
                    h('button', {
                      type: 'button',
                      style: S.btn,
                      disabled: busy,
                      onClick: () => {
                        setPending(null)
                        setReason('')
                      },
                    }, t('reviewCancel')),
                  ),
                )
              : null,
          )
        }),
      )
    }

    // ── 检索日志与覆盖率（阶段 11）──────────────────────────────────────

    /**
     * 「检索」页：这周问过什么、哪些没答上、哪条被用得最多。
     *
     * 口径全部来自 `search_log_<uid>`（埋点本来就写，不额外请求 ES 之外的系统）；
     * 簇由后端按 `query_norm` 聚合，前端只负责展示与分档着色。
     * 呈现纪律：没有数据就显示「—」，不要把 0 当成"有人问过但没答案"。
     */
    /**
     * 阶段 22：回合记忆栏。
     *
     * 回答的是「这一轮为什么没用到记忆」——所以四态必须分开显示：
     * 注入了 / 超时 / 低分·低置信 / 无匹配。全糊成一个「命中率」就没法定位了。
     * 数据只在后端从 `recall-inject.jsonl` 尾部算，前端不做二次聚合。
     */
    function InjectLog({ t }) {
      const [state, setState] = React.useState({ loading: true, error: '', data: null })
      const load = React.useCallback(() => {
        setState((prev) => ({ ...prev, loading: true, error: '' }))
        apiGet('/inject-log', { limit: '50' })
          .then((data) => setState({ loading: false, error: '', data }))
          .catch((error) => setState({ loading: false, error: String(error.message ?? error), data: null }))
      }, [])
      React.useEffect(() => {
        load()
      }, [load])

      const data = state.data
      const stats = data?.stats ?? null
      const pct = (v) => (typeof v === 'number' ? `${(v * 100).toFixed(1)}%` : t('noData'))
      const outcomeLabel = (outcome) =>
        ({
          injected: t('injOutcomeInjected'),
          timeout: t('injOutcomeTimeout'),
          low_confidence: t('injOutcomeLow'),
          low_score: t('injOutcomeLowScore'),
          no_match: t('injOutcomeNoMatch'),
          error: t('injOutcomeError'),
          degraded: t('injOutcomeDegraded'),
          short_query: t('injOutcomeShort'),
        })[outcome] ?? String(outcome)
      const outcomeTone = (outcome) =>
        outcome === 'injected' ? 'ok' : outcome === 'timeout' || outcome === 'error' ? 'warn' : 'muted'
      const metric = (label, value) =>
        h('div', { style: { minWidth: 96 } },
          h('div', { style: S.muted }, label),
          h('div', { style: { fontSize: 18, fontWeight: 600 } }, value),
        )

      const fmtTs = (iso) => String(iso ?? '').replace('T', ' ').replace('Z', '').slice(0, 16)

      return h('div', { style: { display: 'grid', gap: 12 } },
        h('div', { style: S.muted }, t('injHint')),
        // 统计窗口必须显式显示：读文件按尾部 512KB 截断，文件涨过截断点后窗口会自己缩，
        // 不说的话同一个页面的「注入尝试」会悄悄变少（2026-11-10 实测 901 → 739 无提示）。
        stats && stats.since
          ? h('div', { style: S.muted }, `${t('injWindow')}：${fmtTs(stats.since)} ~ ${fmtTs(stats.through)}`)
          : null,
        // 旧口径记录（pinned 折叠期）的检索段结果不可知，注入率按已知部分算——要如实说明
        stats && stats.legacyFolded > 0
          ? h('div', { style: { color: 'var(--dsw-alias-state-warn-primary)' } },
              `${t('injLegacy')} ${stats.legacyFolded}（pinned 折叠期，检索段结果不可知，注入率按已知部分计）`)
          : null,
        state.loading ? h('div', { style: S.muted }, t('loading')) : null,
        state.error ? h('div', { style: S.err }, state.error) : null,
        stats
          ? h('div', { style: { ...S.card, display: 'flex', gap: 24, flexWrap: 'wrap' } },
              metric(t('injTotal'), String(stats.total)),
              metric(t('injInjected'), pct(stats.injectedRate)),
              metric(t('injWhole'), pct(stats.wholeInjectedRate)),
              metric(t('injTimeout'), pct(stats.timeoutRate)),
              metric(t('injAvgItems'), String(stats.avgItems)),
              metric(t('injAvgChars'), String(stats.avgChars)),
              metric(t('injDropped'), String(stats.droppedTotal)),
              // 短指令跳过有数据才显示：它是「省下的检索」，不是故障，老记录里不会有
              stats.shortSkipped > 0 ? metric(t('injShort'), String(stats.shortSkipped)) : null,
              // 阶段 32：pinned 段有数据才显示——关着的时候多出四个 0 只会让人以为配置错了
              stats.pinned && (stats.pinned.runs > 0 || stats.pinned.droppedTotal > 0)
                ? metric(t('injPinnedRuns'), String(stats.pinned.runs))
                : null,
              stats.pinned && stats.pinned.runs > 0
                ? metric(t('injPinnedItems'), String(stats.pinned.avgItems))
                : null,
              stats.pinned && stats.pinned.runs > 0
                ? metric(t('injPinnedOnly'), String(stats.pinned.onlyRuns))
                : null,
              stats.pinned && stats.pinned.droppedTotal > 0
                ? metric(t('injPinnedDropped'), String(stats.pinned.droppedTotal))
                : null,
              // 阶段 37：常驻段的实时占用。满了要在写入侧被拒，这里让「为什么被拒」看得见。
              data && data.pinnedBudget
                ? metric(
                    t('injPinnedBudget'),
                    data.pinnedBudget.full
                      ? `${data.pinnedBudget.used}/${data.pinnedBudget.max} ${t('injPinnedFull')}`
                      : `${data.pinnedBudget.used}/${data.pinnedBudget.max}`,
                  )
                : null,
            )
          : null,
        data && data.exists === false
          ? h('div', { style: S.muted }, t('injEmpty'))
          : (data?.records ?? []).map((record, index) =>
              h('div', { key: `${record.ts}-${index}`, style: { ...S.card, display: 'grid', gap: 6 } },
                h('div', { style: { display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' } },
                  h('span', { style: S.pill(outcomeTone(record.outcome)) }, outcomeLabel(record.outcome)),
                  h('span', { style: S.muted }, String(record.ts ?? '').replace('T', ' ').replace('Z', '').slice(0, 19)),
                  typeof record.ms === 'number' ? h('span', { style: S.muted }, `${record.ms} ms`) : null,
                  record.embedCached === true ? h('span', { style: S.pill('ok') }, t('injCached')) : null,
                ),
                h('div', { style: { fontSize: 13 } }, String(record.query ?? '')),
                h('div', { style: { ...S.muted, display: 'flex', gap: 14, flexWrap: 'wrap' } },
                  h('span', {}, `${t('injColItems')} ${(record.items ?? []).length}`),
                  Array.isArray(record.pinnedItems) && record.pinnedItems.length > 0
                    ? h('span', {}, `${t('injPinnedRuns')} ${record.pinnedItems.length}`)
                    : null,
                  record.pinnedOnly === true ? h('span', { style: S.pill('muted') }, t('injPinnedOnly')) : null,
                  h('span', {}, `${t('injColChars')} ${record.chars ?? 0}`),
                  typeof record.top1Score === 'number' ? h('span', {}, `top1 ${record.top1Score.toFixed(3)}`) : null,
                  Array.isArray(record.dropped) && record.dropped.length > 0
                    ? h('span', { style: { color: 'var(--dsw-alias-state-warn-primary)' } },
                        `${t('injDropped')} ${record.dropped.length}`)
                    : null,
                ),
                // 失败原因（2026-11-10 起新记录才带）：以前 JSONL 里只有 outcome=error，
                // 一个字的原因都没有，排障无从下手。
                record.note
                  ? h('div', { style: { fontSize: 12, color: 'var(--dsw-alias-state-warn-primary)' } },
                      `${t('injOutcomeError')}: ${String(record.note)}`)
                  : null,
                // 挤掉的明细带段名与真实原因（新记录是 segment，老记录只有 pinned-budget）
                Array.isArray(record.dropped) && record.dropped.length > 0
                  ? h('div', { style: { fontSize: 12, color: 'var(--dsw-alias-state-warn-primary)' } },
                      record.dropped.map((d, i) =>
                        h('span', { key: `${d.memory_id}-${i}`, style: { marginRight: 10 } },
                          `${d.segment === 'pinned' ? '常驻' : '检索'}·${d.reason}`)))
                  : null,
              ),
            ),
      )
    }

    function SearchLog({ t }) {
      // 时间窗进面板状态：刷新后停在同一窗口，不用每次重新点
      const [days, setDays] = React.useState(() => readPanelNumber('logDays', [7, 30, 90], 7))
      React.useEffect(() => {
        writePanelState({ logDays: days === 7 ? '' : days })
      }, [days])
      const [state, setState] = React.useState({ loading: true, error: '', data: null })
      const load = React.useCallback(() => {
        setState((prev) => ({ ...prev, loading: true, error: '' }))
        apiGet('/search-log', { days: String(days), limit: '50' })
          .then((data) => setState({ loading: false, error: '', data }))
          .catch((error) => setState({ loading: false, error: String(error.message ?? error), data: null }))
      }, [days])
      React.useEffect(() => {
        load()
      }, [load])

      const data = state.data
      const summary = data?.summary ?? null
      const value = (item) => (item === undefined || item === null ? t('noData') : String(item))
      const statusPill = (status) => {
        const tone = status === 'hit' ? 'ok' : 'warn'
        const label =
          { miss: t('slStatusMiss'), mixed: t('slStatusMixed'), low: t('slStatusLow'), hit: t('slStatusHit') }[status] ?? status
        return h('span', { style: S.pill(tone) }, label)
      }
      const head = (cells, width) =>
        h('div', {
          style: {
            display: 'grid',
            gridTemplateColumns: width,
            gap: 10,
            fontSize: 11,
            ...S.muted,
            padding: '6px 0',
            borderBottom: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.2))',
          },
        }, cells.map((cell) => h('span', { key: cell }, cell)))
      const line = (key, cells, width) =>
        h('div', {
          key,
          style: {
            display: 'grid',
            gridTemplateColumns: width,
            gap: 10,
            fontSize: 12.5,
            padding: '6px 0',
            alignItems: 'center',
            color: 'var(--dsw-alias-label-primary)',
          },
        }, cells)

      const clusterTable = (rows, emptyText) =>
        rows.length === 0
          ? h('p', { style: { ...S.muted, fontSize: 12, margin: '6px 0' } }, emptyText)
          : h('div', null,
              head([t('colQuery'), t('colCount'), t('colLast'), t('colStatus')], '1fr 60px 150px 90px'),
              rows.map((item, index) =>
                line(`c-${index}-${item.key}`, [
                  h('span', { key: 'q', style: { whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' } },
                    item.query || item.key),
                  h('span', { key: 'n', style: S.mono }, String(item.count)),
                  h('span', { key: 'l', style: S.mono }, shortTime(item.lastAt)),
                  h('span', { key: 's' }, statusPill(item.status)),
                ], '1fr 60px 150px 90px'),
              ),
            )

      return h('div', null,
        h('div', { style: S.toolbar },
          h('div', { style: S.seg },
            [[7, t('slDays7')], [30, t('slDays30')], [90, t('slDays90')]].map(([value_, label]) =>
              h('button', {
                key: value_,
                type: 'button',
                style: S.segBtn(days === value_),
                onClick: () => setDays(value_),
              }, label),
            ),
          ),
          h('span', { style: { flex: 1 } }),
          h('button', { type: 'button', style: S.btn, onClick: load }, t('retry')),
        ),
        state.loading && data === null
          ? h('p', { style: S.muted }, t('loading'))
          : state.error
            ? h('p', { style: S.err }, `${t('error')}: ${state.error}`)
            : h('div', null,
                h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 10, marginBottom: 12 } },
                  [
                    [t('slTotal'), summary?.total],
                    [t('slClusters'), summary?.clusters],
                    [t('slMiss'), summary?.miss],
                    [t('slLowCount'), (summary?.low ?? 0) + (summary?.mixed ?? 0)],
                  ].map(([label, number]) =>
                    h('div', { key: label, style: S.card },
                      h('div', { style: { ...S.muted, fontSize: 11 } }, label),
                      h('div', { style: { fontSize: 22, fontWeight: 600, color: 'var(--dsw-alias-label-primary)' } }, value(number)),
                    ),
                  ),
                ),
                h('div', { style: S.card },
                  h('h3', { style: { margin: '0 0 8px', fontSize: 13, fontWeight: 600 } }, t('slMissingTitle')),
                  clusterTable(data?.missing ?? [], t('slEmpty')),
                ),
                h('div', { style: S.card },
                  h('h3', { style: { margin: '0 0 8px', fontSize: 13, fontWeight: 600 } }, t('slTopTitle')),
                  (data?.topMemories ?? []).length === 0
                    ? h('p', { style: { ...S.muted, fontSize: 12, margin: '6px 0' } }, t('slEmpty'))
                    : h('div', null,
                        head([t('colMemory'), t('colCount'), t('colContent')], '110px 60px 1fr'),
                        (data?.topMemories ?? []).map((item, index) =>
                          line(`t-${index}`, [
                            h('span', { key: 'm', style: S.mono }, String(item.memory_id ?? '').slice(0, 8)),
                            h('span', { key: 'c', style: S.mono }, String(item.count)),
                            h('span', {
                              key: 'p',
                              style: { whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' },
                            }, item.preview || t('noData')),
                          ], '110px 60px 1fr'),
                        ),
                      ),
                ),
                h('div', { style: S.card },
                  h('h3', { style: { margin: '0 0 8px', fontSize: 13, fontWeight: 600 } }, t('slLowTitle')),
                  clusterTable(data?.low ?? [], t('slEmpty')),
                ),
                h('div', { style: S.card },
                  h('h3', { style: { margin: '0 0 8px', fontSize: 13, fontWeight: 600 } }, t('slRecentTitle')),
                  (data?.recent ?? []).length === 0
                    ? h('p', { style: { ...S.muted, fontSize: 12, margin: '6px 0' } }, t('slEmpty'))
                    : h('div', null,
                        head([t('colLast'), t('colQuery'), t('colHitsN'), t('colMs'), t('colNote')], '150px 1fr 60px 70px 110px'),
                        (data?.recent ?? []).map((item, index) =>
                          line(`r-${index}`, [
                            h('span', { key: 'a', style: S.mono }, shortTime(item.at)),
                            h('span', { key: 'q', style: { whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' } }, item.query),
                            h('span', { key: 'h', style: S.mono }, String(item.hits)),
                            h('span', { key: 'm', style: S.mono }, item.ms > 0 ? String(item.ms) : t('noData')),
                            h('span', { key: 'n', style: S.mono }, item.note),
                          ], '150px 1fr 60px 70px 110px'),
                        ),
                      ),
                  h('p', { style: { ...S.muted, fontSize: 11, margin: '8px 0 0' } }, t('slLegacyHint')),
                ),
              ),
      )
    }

    // ── 记忆浏览 ─────────────────────────────────────────────────────────
    function Browse({ t, caps }) {
      // 四个筛选进面板状态（不含搜索词与页码：前者是临时输入、存下来容易把旧词带回来，
      // 后者是临时位置）。默认值不写进去，保持存储干净。
      const [scope, setScope] = React.useState(() => readPanelEnum('browseScope', ['both', 'personal', 'team'], 'both'))
      const [query, setQuery] = React.useState('')
      const [status, setStatus] = React.useState(() => readPanelEnum('browseStatus', ['active', 'quarantine', 'all'], 'active'))
      const [includePending, setIncludePending] = React.useState(true)
      const [domains, setDomains] = React.useState(() => readPanelList('browseDomains'))
      const [types, setTypes] = React.useState(() => readPanelList('browseTypes'))
      const [page, setPage] = React.useState(0)
      React.useEffect(() => {
        writePanelState({
          browseScope: scope === 'both' ? '' : scope,
          browseStatus: status === 'active' ? '' : status,
          browseDomains: domains,
          browseTypes: types,
        })
      }, [scope, status, domains, types])
      const [state, setState] = React.useState({ loading: true, error: '', data: null })
      const [selected, setSelected] = React.useState(null)
      // 删除：物理删除不可恢复，所以要点一下按钮 → 在下方展开确认区 → 再确认
      // （个人删不需要原因；团队删必须填，后端也会写 memory_audit）
      const [deleting, setDeleting] = React.useState(null)
      // 阶段 9：隔离条目可以在面板上直接恢复（只能让模型用工具恢复的话，审完也处理不掉）
      const [restoreBusy, setRestoreBusy] = React.useState(false)
      const [restoreResult, setRestoreResult] = React.useState(null)
      // 阶段 11：反查「这条记忆被哪些检索命中过」（按需拉，不随列表一起取）
      const [usedIn, setUsedIn] = React.useState(null)
      // 阶段 11 批 B：👍/👎 结果提示（成功/失败都显示，避免「点了没反应」）
      const [feedbackResult, setFeedbackResult] = React.useState(null)
      // 2026-11-02：取代链（沿 supersedes / superseded_by 双向走）。团队条目没有这套字段，不请求。
      const [versions, setVersions] = React.useState(null)
      const [delReason, setDelReason] = React.useState('')
      const [delBusy, setDelBusy] = React.useState(false)
      const [delResult, setDelResult] = React.useState(null)
      // 管理员可以切换"看谁的个人库"（'' = 自己）；普通账号不渲染这个下拉
      const [targetUser, setTargetUser] = React.useState('')
      const [users, setUsers] = React.useState([])
      const size = 20

      // 取代链：选中条目变化时按需拉（不随列表一起取，避免 N+1）
      React.useEffect(() => {
        setVersions(null)
        if (selected === null || selected.scope === 'team') return undefined
        let alive = true
        apiGet('/memories/versions', { memory_id: selected.id })
          .then((value) => { if (alive) setVersions(Array.isArray(value.rows) ? value.rows : []) })
          .catch(() => { if (alive) setVersions([]) })
        return () => { alive = false }
      }, [selected === null ? '' : selected.id])

      // 过滤器候选值来自 /facets（后端聚合，前端不猜有哪些 domain）
      React.useEffect(() => {
        apiGet('/facets')
          .then((value) => setFacets({ domains: value.domains ?? [], types: value.types ?? [] }))
          .catch(() => setFacets({ domains: [], types: [] }))
      }, [])
      const [facets, setFacets] = React.useState({ domains: [], types: [] })

      // 管理员：拉一次"有记忆的用户"列表，供切换查看（普通账号不发这个请求）
      React.useEffect(() => {
        if (!caps?.canAdmin) return
        apiGet('/users')
          .then((value) => setUsers(value.users ?? []))
          .catch(() => setUsers([]))
      }, [caps?.canAdmin])

      const load = React.useCallback(() => {
        setState((prev) => ({ ...prev, loading: true, error: '' }))
        const params = { scope, page: String(page), size: String(size), status }
        if (query.trim() !== '') params.q = query.trim()
        if (includePending) params.includePending = '1'
        if (domains.length > 0) params.domain = domains.join(',')
        if (types.length > 0) params.type = types.join(',')
        // 只有管理员切到别人时才有值；后端对非管理员忽略这个参数
        if (targetUser !== '') params.user = targetUser
        apiGet('/memories', params)
          .then((data) => setState({ loading: false, error: '', data }))
          .catch((error) => setState({ loading: false, error: String(error.message ?? error), data: null }))
      }, [scope, page, status, query, includePending, domains, types, targetUser])

      React.useEffect(() => {
        load()
      }, [load])

      const toggle = (list, setList, value) => {
        setPage(0)
        setList(list.includes(value) ? list.filter((item) => item !== value) : [...list, value])
      }

      const filterRow = (label, items, selectedList, setList, format = (k) => k) =>
        items.length === 0
          ? null
          : h('div', { style: { display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', marginTop: 6 } },
              h('span', { style: { fontSize: 12, ...S.muted, width: 40 } }, label),
              items.slice(0, 12).map((item) =>
                h('button', {
                  key: item.key,
                  type: 'button',
                  style: {
                    ...S.pill(selectedList.includes(item.key) ? 'ok' : 'idle'),
                    cursor: 'pointer',
                    border: 'none',
                  },
                  onClick: () => toggle(selectedList, setList, item.key),
                }, `${format(item.key)} ${item.count}`),
              ),
            )

      // 删除请求：团队必须带原因（后端也会校验并写 memory_audit）
      const doDelete = () => {
        if (!deleting || delBusy) return
        const target = deleting
        const reason = delReason.trim()
        if (target.scope === 'team' && reason === '') {
          setDelResult({ ok: false, error: t('delReasonRequired') })
          return
        }
        setDelBusy(true)
        apiPost('/memories/delete', { esId: target.esId, scope: target.scope, confirm: true, reason })
          .then((value) => {
            // 团队删除写了审计；个人写不了（账号没该索引写权限），界面据实显示
            setDelResult({ ok: true, text: value?.auditWritten ? t('delDoneAudited') : t('delDone') })
            if (selected && selected.esId === target.esId) setSelected(null)
            load()
            window.setTimeout(() => {
              setDeleting(null)
              setDelResult(null)
            }, 1200)
          })
          .catch((error) => setDelResult({ ok: false, error: String(error.message ?? error) }))
          .finally(() => setDelBusy(false))
      }

      // 详情换了一条就清掉上一条的反查结果，避免张冠李戴
      React.useEffect(() => {
        setUsedIn(null)
        setFeedbackResult(null)
      }, [selected === null ? '' : selected.esId])

      const doRestore = () => {
        if (!selected || restoreBusy) return
        setRestoreBusy(true)
        apiPost('/memories/restore', { esId: selected.esId, scope: selected.scope })
          .then((value) => {
            setRestoreResult({
              ok: true,
              // requeueDistill 优先：重排队后下一轮清扫会改写正文并补回向量，
              // 此时不能再说「此后只能关键词检索」（#16 改的正是这一点）。
              text: value?.requeueDistill
                ? t('restoreDoneQueued')
                : (value?.embeddingMissing ? t('restoreDoneNoVector') : t('restoreDone')),
            })
            setSelected(null)
            load()
          })
          .catch((error) => setRestoreResult({ ok: false, error: String(error.message ?? error) }))
          .finally(() => setRestoreBusy(false))
      }

      const doFeedback = (verdict) => {
        if (!selected) return
        apiPost('/memories/feedback', { esId: selected.esId, verdict, scope: selected.scope })
          .then((value) => {
            setFeedbackResult({ ok: true, text: `${t('fbDone')} · ${value?.verdict ?? verdict}` })
            // 本地先加一，避免整页刷新；下次 load 会以 ES 为准
            setSelected((prev) =>
              prev === null
                ? prev
                : {
                    ...prev,
                    confirmedUse: (prev.confirmedUse ?? 0) + (verdict === 'useful' ? 1 : 0),
                    corrections: (prev.corrections ?? 0) + (verdict === 'wrong' ? 1 : 0),
                  },
            )
          })
          .catch((error) => setFeedbackResult({ ok: false, error: String(error.message ?? error) }))
      }

      const data = state.data
      const rows = data?.rows ?? []
      const total = data?.total ?? 0
      const maxPage = Math.max(0, Math.ceil(total / size) - 1)

      return h('div', null,
        h('div', { style: S.toolbar },
          h('div', { style: S.seg },
            [['both', t('scopeAll')], ['personal', t('scopePersonal')], ['team', t('scopeTeam')]].map(([value, label]) =>
              h('button', {
                key: value,
                type: 'button',
                style: S.segBtn(scope === value),
                onClick: () => {
                  setScope(value)
                  setPage(0)
                },
              }, label),
            ),
          ),
          // 管理员专用：切换"看谁的个人记忆"。普通账号不渲染，后端也不会返回别人的数据。
          caps?.canAdmin
            ? h('select', {
                style: S.select,
                value: targetUser,
                title: t('userFilterHint'),
                onChange: (event) => {
                  const next = event.target.value
                  setTargetUser(next)
                  // 看别人的时候只可能是个人库，顺手锁到 personal
                  if (next !== '') setScope('personal')
                  setPage(0)
                },
              },
                h('option', { value: '' }, `${t('userSelf')} · ${caps.userId || ''}`.trim()),
                users
                  .filter((entry) => entry.userId !== caps.userId)
                  .map((entry) => h('option', { key: entry.userId, value: entry.userId }, `${entry.userId} · ${entry.count}`)),
              )
            : null,
          h('input', {
            style: S.input,
            placeholder: t('search'),
            value: query,
            onChange: (event) => setQuery(event.target.value),
            onKeyDown: (event) => {
              if (event.key === 'Enter') {
                setPage(0)
                load()
              }
            },
          }),
          h('button', {
            type: 'button',
            style: S.btn,
            onClick: () => {
              setPage(0)
              load()
            },
          }, t('searchGo')),
          h('select', {
            style: S.select,
            value: status,
            onChange: (event) => {
              setStatus(event.target.value)
              setPage(0)
            },
          },
            h('option', { value: 'active' }, t('statusActive')),
            h('option', { value: 'quarantine' }, t('statusQuarantine')),
            h('option', { value: 'all' }, t('statusAll')),
          ),
          h('label', { style: { display: 'flex', gap: 6, alignItems: 'center', fontSize: 12, color: 'var(--dsw-alias-label-secondary)' } },
            h('input', {
              type: 'checkbox',
              checked: includePending,
              onChange: (event) => {
                setIncludePending(event.target.checked)
                setPage(0)
              },
            }),
            t('includePending'),
          ),
        ),
        filterRow(t('filterDomain'), facets.domains, domains, setDomains, (k) => domainLabel(k, t)),
        filterRow(t('filterType'), facets.types, types, setTypes, (k) => typeLabel(k, t)),

        state.loading ? h('p', { style: S.muted }, t('loading')) : null,
        state.error
          ? h('div', null,
              h('p', { style: S.err }, `${t('error')}: ${state.error}`),
              h('button', { type: 'button', style: S.btn, onClick: load }, t('retry')),
            )
          : null,

        // 看别人的个人库时明确标出来，免得把别人的记忆当成自己的
        data?.viewingOther
          ? h('p', { style: { margin: '0 0 8px', fontSize: 12, color: 'var(--dsw-alias-state-warn-primary)' } },
              `${t('viewingOther')}：${data.userId} · ${t('readOnlyOther')}`)
          : null,

        state.loading || state.error
          ? null
          : h('div', { style: { ...S.card, padding: 0, overflow: 'hidden' } },
              rows.length === 0
                ? h('p', { style: { ...S.muted, padding: '12px 14px' } }, t('empty'))
                : rows.map((row) =>
                    h('div', { key: `${row.scope}:${row.id}`, style: S.row },
                      h('div', { style: S.rowMain },
                        // 阶段 27：搜索时显示全局名次（两库合并排序后的位置）。
                        // 用 score 是否存在当「是否在搜索」的标志——与后端同口径：
                        // 只有带 q 的请求才给 score，空查询按时间排、名次没有意义。
                        row.score === undefined
                          ? null
                          : h('span', { style: { ...S.mono, ...S.muted, fontSize: 11, flex: 'none', minWidth: 26 } }, `#${row.rank ?? '-'}`),
                        h('span', { style: S.pill('') }, row.scope === 'team' ? t('scopeTeam') : t('scopePersonal')),
                        // 单行省略：全文放 title，悬停可看；不再靠换行撑高行
                        h('span', { style: S.rowTitle, title: row.content }, row.content),
                        h('span', { style: S.pill(row.reviewState === 'pending' ? 'warn' : 'ok') },
                          row.reviewState
                            ? `${stateLabel(row.status, t)}/${stateLabel(row.reviewState, t)}`
                            : stateLabel(row.status, t)),
                        h('span', { style: S.rowTime }, shortTime(row.updatedAt)),
                      ),
                      // 搜索时补一行「命中在哪、命中了什么词」——这是 P1 要的理由
                      row.highlights !== undefined && row.highlights.length > 0
                        ? h('div', { style: { ...S.rowMeta, paddingTop: 0 } },
                            h('span', { style: { ...S.muted, fontSize: 11.5 } },
                              `${t('hitIn')} ${row.highlights[0].field === 'topic_key' ? t('fieldTopic') : t('fieldContent')}：`),
                            h(HighlightText, {
                              text: row.highlights[0].text,
                              style: { fontSize: 11.5, color: 'var(--dsw-alias-label-secondary)', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
                            }),
                            row.score === undefined
                              ? null
                              : h('span', { style: { ...S.mono, ...S.muted, fontSize: 11, flex: 'none' } }, ` · ${row.score}`),
                          )
                        : null,
                      h('div', { style: S.rowMeta },
                        h('span', null,
                          [domainLabel(row.domain, t), typeLabel(row.memoryType, t), row.topicKey]
                            .filter(Boolean)
                            .join(' · ')),
                        h('span', { style: { flex: 1 } }),
                        h('button', { type: 'button', style: S.btn, onClick: () => setSelected(row) }, t('detail')),
                        // 个人记忆的删除按钮一律显示（本人的库本人能删）；
                        // 团队记忆要真持有 team_knowledge 的 delete 才出现——由后端问 ES 得出
                        // 看别人的个人记忆时不给删除（mem_admin 只有读+index，没有别人库的 delete）
                        (row.scope === 'personal' && !data?.viewingOther) || caps?.canDeleteTeam === true
                          ? h('button', {
                              type: 'button',
                              style: { ...S.btn, color: 'var(--dsw-alias-state-danger-primary, #d33)' },
                              onClick: () => {
                                setDelResult(null)
                                setDelReason('')
                                setDeleting(row)
                              },
                            }, t('delBtn'))
                          : null,
                      ),
                    ),
                  ),

              h('div', { style: { display: 'flex', gap: 10, alignItems: 'center', marginTop: 10, flexWrap: 'wrap' } },
                h('span', { style: { fontSize: 12, ...S.muted } },
                  [
                    `${t('total')} ${total} ${t('rows')} · ${t('scopePersonal')} ${data?.totals?.personal ?? 0} / ${t('scopeTeam')} ${data?.totals?.team ?? 0}`,
                    data?.truncated ? `· ${t('browseTruncated')}` : '',
                  ].join(' ')),
                h('span', { style: { flex: 1 } }),
                h('button', {
                  type: 'button',
                  style: { ...S.btn, opacity: page <= 0 ? 0.5 : 1 },
                  disabled: page <= 0,
                  onClick: () => setPage((value) => Math.max(0, value - 1)),
                }, t('prev')),
                h('span', { style: { fontSize: 12, ...S.mono } }, `${page + 1}/${maxPage + 1}`),
                h('button', {
                  type: 'button',
                  style: { ...S.btn, opacity: page >= maxPage ? 0.5 : 1 },
                  disabled: page >= maxPage,
                  onClick: () => setPage((value) => Math.min(maxPage, value + 1)),
                }, t('next')),
              ),
            ),

        deleting
          ? h('div', {
              style: {
                ...S.card,
                marginTop: 12,
                borderLeft: '3px solid var(--dsw-alias-state-danger-primary, #d33)',
              },
            },
              h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 } },
                h('strong', { style: { fontSize: 13, color: 'var(--dsw-alias-state-danger-primary, #d33)' } }, t('delTitle')),
                h('button', {
                  type: 'button',
                  style: S.btn,
                  onClick: () => {
                    setDeleting(null)
                    setDelResult(null)
                  },
                }, t('close')),
              ),
              h('p', { style: { margin: '0 0 8px', fontSize: 12.5, lineHeight: 1.7, color: 'var(--dsw-alias-label-primary)', whiteSpace: 'pre-wrap' } },
                deleting.content.length > 120 ? `${deleting.content.slice(0, 120)}…` : deleting.content),
              h('p', { style: { margin: '0 0 8px', fontSize: 12, color: 'var(--dsw-alias-state-danger-primary, #d33)' } },
                `${t('delIrreversible')} · ${deleting.scope === 'team' ? t('scopeTeam') : t('scopePersonal')}`),
              deleting.scope === 'team'
                ? h('input', {
                    style: { ...S.input, marginBottom: 8 },
                    placeholder: t('delReasonPlaceholder'),
                    value: delReason,
                    onChange: (event) => setDelReason(event.target.value),
                  })
                : null,
              h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
                h('button', {
                  type: 'button',
                  style: { ...S.btn, opacity: delBusy ? 0.6 : 1 },
                  disabled: delBusy,
                  onClick: doDelete,
                }, delBusy ? t('delBusy') : t('delConfirm')),
                h('button', {
                  type: 'button',
                  style: S.btn,
                  onClick: () => {
                    setDeleting(null)
                    setDelResult(null)
                  },
                }, t('delCancel')),
                delResult
                  ? h('span', {
                      style: {
                        fontSize: 12,
                        color: delResult.ok
                          ? 'var(--dsw-alias-state-success-primary, #2a7a2a)'
                          : 'var(--dsw-alias-state-danger-primary, #d33)',
                      },
                    }, delResult.ok ? delResult.text : `${t('error')}: ${delResult.error}`)
                  : null,
              ),
            )
          : null,

        selected
          ? h('div', { style: { ...S.card, marginTop: 12 } },
              h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 } },
                h('strong', { style: { fontSize: 13, color: 'var(--dsw-alias-label-primary)' } }, t('detail')),
                h('button', { type: 'button', style: S.btn, onClick: () => setSelected(null) }, t('close')),
              ),
              h('p', { style: { margin: '0 0 10px', fontSize: 13, lineHeight: 1.7, color: 'var(--dsw-alias-label-primary)', whiteSpace: 'pre-wrap' } },
                selected.content),
              h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 6, fontSize: 12 } },
                [
                  ['id', selected.id],
                  [t('colScope'), selected.scope],
                  [t('colDomain'), domainLabel(selected.domain, t)],
                  [t('colType'), typeLabel(selected.memoryType, t)],
                  [
                    t('colStatus'),
                    selected.reviewState
                      ? `${stateLabel(selected.status, t)}/${stateLabel(selected.reviewState, t)}`
                      : stateLabel(selected.status, t),
                  ],
                  ['topic_key', selected.topicKey || '-'],
                  ['source_user', selected.sourceUser || '-'],
                  ['source_memory_id', selected.sourceMemoryId || '-'],
                  [t('colOrigin'), selected.origin || '-'],
                  ['confirmed_use / corrections',
                    `${selected.confirmedUse ?? 0} / ${selected.corrections ?? 0}`],
                  ['feedback_at', selected.feedbackAt ? shortTime(selected.feedbackAt) : t('fbEmpty')],
                  ['promote_state', selected.promoteState || '-'],
                  ...(selected.status === 'quarantine'
                    ? [[t('quarantineReason'), selected.quarantineReason || t('quarantineNoReason')]]
                    : []),
                  [t('colUpdated'), shortTime(selected.updatedAt)],
                ].map(([label, value]) =>
                  h('div', { key: label, style: { display: 'flex', gap: 6 } },
                    h('span', { style: { ...S.muted, minWidth: 110 } }, label),
                    h('span', { style: S.mono }, String(value ?? '-')),
                  ),
                ),
              ),
              versions !== null && versions.length > 1
                ? h('div', { style: { marginTop: 12 } },
                    h('div', { style: { ...S.muted, marginBottom: 4 } }, t('versionsTitle')),
                    versions.map((row) =>
                      h('div', {
                        key: row.memoryId,
                        style: { display: 'flex', gap: 8, alignItems: 'baseline', ...S.rowTime },
                      },
                        h('span', { style: { ...S.mono, minWidth: 44 } },
                          row.offset === 0 ? t('versionsCurrent') : `${row.offset > 0 ? '→' : '←'}${Math.abs(row.offset)}`),
                        h('span', { style: { ...S.mono, minWidth: 72 } }, stateLabel(row.status, t)),
                        h('span', { style: { ...S.mono, flex: 'none' } }, shortTime(row.createdAt)),
                        h('span', {
                          style: { flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
                          title: row.content,
                        }, row.content),
                      ),
                    ),
                  )
                : null,
              restoreResult
                ? h('div', {
                    style: {
                      marginTop: 8,
                      fontSize: 12,
                      color: restoreResult.ok ? 'var(--dsw-alias-label-secondary)' : 'var(--dsw-alias-state-error-primary)',
                    },
                  }, restoreResult.ok ? restoreResult.text : `${t('error')}: ${restoreResult.error}`)
                : null,
              h('div', { style: { display: 'flex', gap: 8, marginTop: 10, flexWrap: 'wrap' } },
                h(CopyButton, { text: selected.content, t, label: t('copyContent') }),
                h(CopyButton, { text: selected.id, t, label: t('copyId') }),
                selected.status === 'quarantine'
                  ? h('button', {
                      type: 'button',
                      style: { ...S.btn, opacity: restoreBusy ? 0.6 : 1 },
                      disabled: restoreBusy,
                      onClick: doRestore,
                    }, restoreBusy ? '…' : t('restoreBtn'))
                  : null,
                h('button', {
                  type: 'button',
                  style: S.btn,
                  onClick: () => {
                    apiGet('/search-log/used-in', { memory_id: selected.id })
                      .then((value) => setUsedIn(value))
                      .catch((error) => setUsedIn({ rows: [], error: String(error.message ?? error) }))
                  },
                }, t('slUsedIn')),
                // 阶段 11 批 B：只有个人库能反馈（团队库的正确性归审核台）
                selected.scope === 'personal'
                  ? h('button', { type: 'button', style: S.btn, onClick: () => doFeedback('useful') }, t('fbUseful'))
                  : null,
                selected.scope === 'personal'
                  ? h('button', { type: 'button', style: S.btn, onClick: () => doFeedback('wrong') }, t('fbWrong'))
                  : null,
              ),
              feedbackResult
                ? h('div', {
                    style: {
                      marginTop: 8,
                      fontSize: 12,
                      color: feedbackResult.ok
                        ? 'var(--dsw-alias-label-secondary)'
                        : 'var(--dsw-alias-state-error-primary)',
                    },
                  }, feedbackResult.ok ? feedbackResult.text : `${t('error')}: ${feedbackResult.error}`)
                : null,
              usedIn
                ? h('div', { style: { marginTop: 8, fontSize: 12, color: 'var(--dsw-alias-label-secondary)' } },
                    usedIn.error
                      ? `${t('error')}: ${usedIn.error}`
                      : (usedIn.rows ?? []).length === 0
                        ? t('slUsedInEmpty')
                        : [
                            h('div', { key: 'title', style: { fontWeight: 600, marginBottom: 4 } },
                              `${t('slUsedIn')}（${usedIn.rows.length}）`),
                            ...usedIn.rows.slice(0, 10).map((item, index) =>
                              h('div', { key: `u-${index}`, style: { ...S.mono, fontSize: 11.5, lineHeight: 1.7 } },
                                `${shortTime(item.at)} · ${item.query} · ${item.hits} 条`),
                            ),
                          ],
                  )
                : null,
            )
          : null,
      )
    }

    // ── 页面主体 ─────────────────────────────────────────────────────────

    /**
     * 记忆库主体。
     *
     * `mode` 决定这一页看哪一块（阶段 8 面板搬家）：
     *  - `main`（主区全局面板）：看东西的地方——概览 / 记忆浏览 / 审核台 / 自述 / 人格；
     *  - `settings`（设置里的「记忆库」节）：改东西的地方——配置 / 维护。
     * 两边共用同一份组件与同一套数据接口，只是页签不同，所以搬动没有第二套实现。
     */
    function MemoryPanel({ t, onStatus }) {
      // 这份清单同时是**状态白名单**（readPanelEnum 不在里面就回退 overview），
      // 所以新增页签只加渲染分支、忘了加这里，存进去的那个值会静默失效 —— 2026-11-06 踩过。
      const TAB_ORDER = ['overview', 'browse', 'searchlog', 'inject', 'graph', 'identity', 'persona', 'review', 'maint', 'config']
      // 页签从本机存储还原：刷新、从别的会话切回来都停在同一页
      const [tab, setTab] = React.useState(() => readPanelEnum('tab', TAB_ORDER, 'overview'))
      // 状态写回本机存储。放进 effect 而不是 setTab 里，是因为概览页的「记忆浏览 →」也调 setTab，
      // 一处 effect 覆盖所有入口，不用每处记得同时写状态。
      React.useEffect(() => {
        writePanelState({ tab })
      }, [tab])
      // 工具条要显示 ES 状态与版本：由这里回报（它本来就要拉 overview），
      // 用 ref 存回调，免得把 onStatus 塞进 loadOverview 的依赖里导致重复请求。
      const statusRef = React.useRef(onStatus)
      statusRef.current = onStatus
      // 权限：没有整理身份的部署（普通账号）不显示审核台，避免"能点但点了报错"
      const [caps, setCaps] = React.useState({ loaded: false, canReview: false, canMaintain: false, role: 'reader', canDeletePersonal: false, canDeleteTeam: false, canAdmin: false, canPersona: false, userId: '' })

      React.useEffect(() => {
        apiGet('/capabilities')
          .then((value) => setCaps({
            loaded: true,
            canReview: Boolean(value.canReview),
            canMaintain: Boolean(value.canMaintain),
            role: value.role ?? '',
            // 管理员 = 维护页 + 跨用户查看；userId 用于"用户"下拉里标出"我"
            canAdmin: Boolean(value.canAdmin),
            canPersona: Boolean(value.canPersona),
            userId: value.userId ?? '',
            // 删除权限由后端问 ES 的 _has_privileges 得出，不是看配置声明
            canDeletePersonal: Boolean(value.canDeletePersonal),
            canDeleteTeam: Boolean(value.canDeleteTeam),
          }))
          .catch(() => setCaps({ loaded: true, canReview: false, canMaintain: false, role: 'reader', canDeletePersonal: false, canDeleteTeam: false }))
      }, [])

      // 存下来的页签可能在当前身份下不可见（审核台/维护）：权限到了就回退概览。
      // 不这么做会出现「页签栏里没有这一项、内容区却渲染它」的错位。
      React.useEffect(() => {
        if (!caps.loaded) return
        const allowed = caps.canReview ? TAB_ORDER : TAB_ORDER.filter((value) => value !== 'review' && value !== 'maint')
        if (!allowed.includes(tab)) setTab('overview')
      }, [caps.loaded, caps.canReview, tab])
      const [overview, setOverview] = React.useState({ loading: true, error: '', data: null })

      const [mood, setMood] = React.useState(null)

      const loadOverview = React.useCallback(() => {
        setOverview((prev) => ({ ...prev, loading: true, error: '' }))
        apiGet('/overview')
          .then((data) => {
            setOverview({ loading: false, error: '', data })
            statusRef.current?.({ reachable: Boolean(data.es?.reachable), version: data.version })
          })
          .catch((error) => {
            setOverview({ loading: false, error: String(error.message ?? error), data: null })
            statusRef.current?.({ reachable: false, version: '' })
          })
        // 心情单独拉：它失败不该让整页报错（老库没有这个文档是正常的）
        apiGet('/mood')
          .then((value) => setMood(value))
          .catch(() => setMood(null))
      }, [])

      const firstLoad = React.useRef(true)
      React.useEffect(() => {
        // 首次挂载无论哪个 tab 都拉一次（页脚要显示服务端版本）；之后切回概览时刷新。
        if (firstLoad.current || tab === 'overview') loadOverview()
        firstLoad.current = false
      }, [tab, loadOverview])

      return h('div', { style: { ...S.wrapMain, flex: 1, minHeight: 0, display: 'flex', gap: 12, alignItems: 'stretch' } },
        h('div', { style: S.tabs, [TABS_ATTR]: '' },
          [
            ['overview', t('tabOverview')],
            ['browse', t('tabBrowse')],
            ['searchlog', t('tabSearchLog')],
            ['inject', t('tabInject')],
            ['graph', t('tabGraph')],
            // 自述 = 个人库的候选采纳，只需要单账号（不依赖 teamWrite），所以总是显示
            ['identity', t('tabIdentity')],
            ['persona', t('tabPersona')],
            // 审核台 = 写团队库的权限；没有就不显示（后端也会 403）
            ...(caps.canReview ? [['review', t('tabReview')]] : []),
            // 维护 = 整理任务 / 导出镜像，只有管理员可见（后端三个接口也会 403）
            ...(caps.canReview ? [['maint', t('tabMaint')]] : []),
            ['config', t('tabConfig')],
          ].map(([value, label]) =>
            h('button', {
              key: value,
              type: 'button',
              style: S.tab(tab === value),
              'aria-current': tab === value ? 'page' : undefined,
              onClick: () => setTab(value),
            }, label),
          ),
        ),
        // 右列：二级工具条在页内顶部，内容区吃掉剩余高度
        h('div', { style: { flex: 1, minWidth: 0, minHeight: 0, display: 'flex', flexDirection: 'column' } },
        tab === 'maint'
          ? h(Maintenance, { t, canReview: caps.canReview, caps })
          : tab === 'config'
          ? h(Config, { t })
          : tab === 'review'
          ? h(Review, { t })
          : tab === 'identity'
          ? h(Identity, { t })
          : tab === 'persona'
          ? h(Persona, { t, caps })
          : tab === 'searchlog'
          ? h(SearchLog, { t })
          : tab === 'inject'
          ? h(InjectLog, { t })
          : tab === 'graph'
          ? h(GraphView, { t })
          : tab === 'overview'
          ? h(Overview, {
              data: overview.data,
              mood,
              loading: overview.loading,
              error: overview.error,
              t,
              onRetry: loadOverview,
              onOpenBrowse: () => setTab('browse'),
            })
          : h(Browse, { t, caps }),
        ),
      )
    }

    // ── 主区外壳（阶段 8：整页搬到主区）─────────────────────────────────

    /** 侧栏面板 id：同时用作 `main` 的 key 与 `sidebar.panellist` 的 id，两者必须一致。 */
    const PANEL_ID = 'memory-es'

    /** 主区外壳上的标记属性：样式钩子，也方便排查时在 DOM 里认出来。 */
    const WORKSPACE_ATTR = 'data-memory-workspace'
    /** 页签条的标记属性：主区里让它滚动时粘住顶部（设置在设置页里不粘）。 */
    const TABS_ATTR = 'data-memory-tabs'
    const WORKSPACE_STYLE_ID = 'dsh-memory-es-workspace-style'

    /**
     * 主区外壳的底色（注入一次）。
     *
     * 为什么不用 `--dsw-alias-bg-base`：皮肤会把这个 token 改成「不是实色」——
     * orca-link 在亮色主题下把它设成 `#faf7f13d`（24% alpha），暗色主题下设成 `initial`
     * （自定义属性取 initial 等于未定义 → `background: var(--dsw-alias-bg-base)` 整条声明失效）。
     * 两种情况下主区都会透出皮肤的插画背景，正文压在漫画上根本看不清（2026-11-01 在 test 实例上复现）。
     *
     * 办法：拿 DSH 的静态中性色（皮肤没有改这两个）当画布，按明暗主题各取一档。
     * 亮色是纯白、暗色是 #151517，与侧栏一致；比跟着皮肤转透明更能保证可读性。
     * 想以后跟随皮肤？改这一个常量即可，别再回到 `--dsw-alias-bg-*`。
     */
    const WORKSPACE_CSS = [
      `[${WORKSPACE_ATTR}] { background-color: var(--dsw-static-neutral-bluish-00, #fff); }`,
      `body[data-ds-dark-theme] [${WORKSPACE_ATTR}] { background-color: var(--dsw-static-neutral-bluish-950, #151517); }`,
      // 页签改成左侧竖排后不再需要"粘顶：底色与画布同色"那一层——
      // 它原本是防横向滚动时内容从页签条下面透上来。
      `[${WORKSPACE_ATTR}] [${TABS_ATTR}] { z-index: 2; background-color: transparent; }`,
      // 页签文字色：跟主区底色同一套 static 中性色、同一个明暗信号。
      // 别换回 `--dsw-alias-label-*`：2026-12-02 实测皮肤会把它们换成浅色，
      // 结果激活页签的浅字压在浅色 pill 上（对比度几乎为 0，截图可见）。
      `[${WORKSPACE_ATTR}] [${TABS_ATTR}] button { color: var(--dsw-static-neutral-bluish-700, #3f4756); }`,
      `[${WORKSPACE_ATTR}] [${TABS_ATTR}] button[aria-current="page"] { color: var(--dsw-static-neutral-bluish-1000, #101319); }`,
      `body[data-ds-dark-theme] [${WORKSPACE_ATTR}] [${TABS_ATTR}] button { color: var(--dsw-static-neutral-bluish-300, #a8b0bd); }`,
      `body[data-ds-dark-theme] [${WORKSPACE_ATTR}] [${TABS_ATTR}] button[aria-current="page"] { color: var(--dsw-static-neutral-bluish-50, #f5f7fa); }`,
      // 原生控件的配色方案（2026-11-20 用户实测：暗色主题下「人格」页预设下拉展开后
      // 深底深字，几乎看不清）。原因：插件给 select 只写了内联 background/color，
      // 而 Chrome 的 option 弹层是 UA 自己画的，不继承这套配色；主题又没声明
      // color-scheme，弹层便按系统浅色方案取 `canvastext`（黑字），底色却用了
      // select 的深色 —— 于是黑字压在深底上。
      // 两件事一起做：整块主区声明 color-scheme 让 UA 弹层/滚动条/日期控件跟随明暗，
      // 再给 option 显式指定底色与文字色兜底（某些平台会忽略 color-scheme 对弹层的影响）。
      `[${WORKSPACE_ATTR}] { color-scheme: light; }`,
      `body[data-ds-dark-theme] [${WORKSPACE_ATTR}] { color-scheme: dark; }`,
      `[${WORKSPACE_ATTR}] select option { background-color: var(--dsw-static-neutral-bluish-00, #fff); color: var(--dsw-static-neutral-bluish-950, #151517); }`,
      `body[data-ds-dark-theme] [${WORKSPACE_ATTR}] select option { background-color: var(--dsw-static-neutral-bluish-850, #2c2c2e); color: var(--dsw-static-neutral-bluish-55, #f5f7fa); }`,
      // 选中项：Chrome 的弹层高亮是系统淡蓝，压在深底上对比很弱，换成品牌色
      `[${WORKSPACE_ATTR}] select option:checked { background-color: var(--dsw-alias-brand-primary); color: #fff; }`,
      // 有新版本的红点：一圈向外扩散的脉冲，安静但看得出来
      '@keyframes memoryEsUpdatePulse { 0% { box-shadow: 0 0 0 0 rgba(255,86,86,.55); } 70% { box-shadow: 0 0 0 6px rgba(255,86,86,0); } 100% { box-shadow: 0 0 0 0 rgba(255,86,86,0); } }',
    ].join('\n')

    /**
     * 主区壳：官方全局面板骨架 + 「返回会话」。
     *
     * 回滚方式：摘掉 `main` 那一组注册即可，设置里的「记忆库」节一行没动、照旧可用。
     */
    function MemoryWorkspace({ t, close }) {
      // 工具条上的状态徽标：由 MemoryPanel 在 overview 拉回来后回报。
      // 不在这里自己再拉一次——overview 是重查询，重复发一遍只为了让标题栏显示两个字段不划算。
      const [status, setStatus] = React.useState(null)
      // 自更新（2026-11-19）：有新版本就在版本号旁边点一颗红点，点一下手动更新。
      // 10 分钟查一次；服务端还有 5 分钟缓存，十几个容器共用一个出口 IP 也不会把额度打光。
      const [updateInfo, setUpdateInfo] = React.useState(null)
      const [updateNotice, setUpdateNotice] = React.useState('')

      React.useEffect(() => {
        let alive = true
        const check = () => {
          apiGet('/update/check')
            .then((value) => { if (alive) setUpdateInfo(value) })
            .catch(() => { /* 查不到就当作没有更新，不打扰 */ })
        }
        check()
        const timer = window.setInterval(check, 10 * 60_000)
        return () => {
          alive = false
          window.clearInterval(timer)
        }
      }, [])

      const startUpdate = () => {
        if (updateInfo === null || updateInfo.running || !updateInfo.hasUpdate) return
        apiPost('/update/run', {})
          .then(() => {
            setUpdateNotice(t('updateStarted'))
            setUpdateInfo((prev) => (prev === null ? prev : { ...prev, running: true }))
          })
          .catch((error) => setUpdateNotice(`${t('updateError')}：${String(error.message ?? error)}`))
      }

      React.useEffect(() => {
        if (updateNotice === '') return undefined
        const timer = window.setTimeout(() => setUpdateNotice(''), 8000)
        return () => window.clearTimeout(timer)
      }, [updateNotice])
      return h('div', { style: S.workspace, [WORKSPACE_ATTR]: '' },
        h('div', { style: S.topbar },
          typeof close === 'function'
            ? h('button', { type: 'button', style: S.backLink, onClick: close },
                h('span', { style: { ...S.backChevron, 'aria-hidden': 'true' } }, '‹'),
                t('backToConversation'),
              )
            : null,
          typeof close === 'function' ? h('span', { style: S.topbarDivider }) : null,
          h('h1', { style: S.topbarTitle }, t('sectionLabel')),
          h('span', { style: S.topbarSpacer }),
          status
            ? h('span', { style: S.pill(status.reachable ? 'ok' : 'warn') },
                status.reachable ? t('esOk') : t('esDown'))
            : null,
          status && status.version ? h('span', { style: S.topbarMeta }, `v${status.version}`) : null,
          updateInfo !== null && updateInfo.enabled && (updateInfo.hasUpdate || updateInfo.running)
            ? h('button', {
                type: 'button',
                title: updateInfo.running
                  ? t('updateRunning')
                  : `${t('updateDot')} v${updateInfo.latest}`,
                onClick: startUpdate,
                style: {
                  appearance: 'none', border: 'none', background: 'transparent', padding: 0,
                  marginLeft: 2, cursor: updateInfo.running ? 'default' : 'pointer',
                  display: 'inline-flex', alignItems: 'center', flex: 'none',
                },
              }, h('span', {
                style: {
                  width: 8, height: 8, borderRadius: 999,
                  background: updateInfo.running ? '#ffb454' : '#ff5656',
                  animation: updateInfo.running ? 'none' : 'memoryEsUpdatePulse 1.8s ease-out infinite',
                },
              }))
            : null,
          updateNotice === ''
            ? null
            : h('span', { style: { ...S.topbarMeta, color: '#3fb37f', flex: 'none' } }, updateNotice),
        ),
        h('div', { style: S.workspaceScroll },
          h('div', { style: S.workspaceContent },
            h(MemoryPanel, { t, onStatus: setStatus }),
          ),
        ),
      )
    }

    /** 侧栏图标：数据库圆柱 + 底部那颗金点（与 panel/icon.svg 同一个记号，跟随 currentColor）。 */
    function MemoryIcon({ size = 18 }) {
      return h('svg', {
        width: size, height: size, viewBox: '0 0 24 24', fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round',
        'aria-hidden': 'true', focusable: 'false',
      },
        h('ellipse', { cx: 12, cy: 5.5, rx: 6.5, ry: 2.6 }),
        h('path', { d: 'M5.5 5.5v6c0 1.44 2.91 2.6 6.5 2.6s6.5-1.16 6.5-2.6v-6' }),
        h('path', { d: 'M5.5 11.5v6c0 1.44 2.91 2.6 6.5 2.6s6.5-1.16 6.5-2.6v-6', opacity: 0.72 }),
        h('circle', { cx: 12, cy: 17.6, r: 1.25, fill: 'currentColor', stroke: 'none' }),
      )
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => {
          const disposers = [ctx.locale.register(NS, 'zh', ZH), ctx.locale.register(NS, 'en', EN)]
          return () => {
            for (const dispose of disposers) dispose()
          }
        })
        const t = ctx.locale.bind(NS)

        // 主区外壳的底色样式：注入一次，卸载时摘掉（见 WORKSPACE_CSS 的说明）
        ctx.effect(() => {
          if (typeof document === 'undefined') return
          if (document.getElementById(WORKSPACE_STYLE_ID) !== null) return
          const style = document.createElement('style')
          style.id = WORKSPACE_STYLE_ID
          // WORKSPACE_CSS 已经是 join 过的字符串（定义处以 `].join('\n')` 结尾）；
          // 2026-12-02 我把它当成数组又 join 了一次 → `WORKSPACE_CSS.join is not a function`
          // → 整个 client 激活失败、侧栏入口消失。直接赋这个字符串即可。
          style.textContent = WORKSPACE_CSS
          document.head.appendChild(style)
          return () => style.remove()
        })

        // 主区全局面板 + 侧栏入口（order 31：紧跟 dsh-mnemon 的「记忆系统」30）
        //
        // 用 `slots.inject('main')` 等槽位，而不是先 `ctx.get('layout')` 判一下：
        // layout 服务由 ui-layout 插件在它自己的 apply 里 provide，和本插件没有依赖关系，
        // 谁先跑不定 —— 2026-11-01 实测这里 ctx.get 拿到 undefined，整组注册被跳过，
        // 页面上就只剩设置里那节、侧栏没有入口。槽位存在意味着布局已经装好，
        // 这比服务查询更能表达「我要的是一个能挂面板的布局」。
        //
        // close 用惰性取值：点按钮那一刻 layout 必然已在，取不到就当没有返回按钮。
        ctx.effect(() => ctx.slots.inject('main', () => ctx.slots.inject('sidebar.panellist', () => {
          const stopMain = ctx.slots.register({
            name: 'main',
            key: PANEL_ID,
            locale: NS,
            inject: () => ({ close: () => ctx.get('layout')?.selectPanel(null) }),
          }, MemoryWorkspace)
          const stopIcon = ctx.slots.register({
            name: 'sidebar.panellist',
            id: PANEL_ID,
            order: 31,
            label: () => t('sectionLabel'),
            locale: NS,
          }, MemoryIcon)
          return () => {
            stopIcon?.()
            stopMain()
          }
        })))
      },
    }
  },
})
