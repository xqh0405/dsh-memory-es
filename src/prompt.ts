/**
 * 系统提示片段：告诉模型「记忆库里有什么、什么时候存、什么时候查、怎么改」。
 *
 * 位置选择：`order = 3200`，落在宿主的工具引导区间（各 `TOOL_*` 是 1000~3000、`MCP_SERVERS` 3100）
 * **之后**、生成的工具 SDK 块（`TOOLS_SDK` 5000）**之前**。理由：这段讲的是「怎么用 memory_* 这几个工具」，
 * 跟工具引导同类；放在 SDK 之前，模型先读到策略再读到函数签名。
 *
 * 硬约束：**正文里不能出现 `{{` / `}}`**——宿主会对段文本做变量插值，未知引用会让整个提示词组装失败
 * （失败方式是「模型连启动都收不到提示词」，不是少一句话）。有测试守着这一条。
 *
 * @module dsh-memory-es/prompt
 */

/** 段名：全局唯一，重复注册会抛 */
export const PROMPT_SECTION_NAME = 'dsh-memory-es'

/** 见文件头的排序理由 */
export const PROMPT_SECTION_ORDER = 3200

export const MEMORY_PROMPT = [
  '## 记忆库（dsh-memory-es）',
  '',
  '你有一个跨会话的记忆库：个人库（本部署可见）与团队知识库，用 `memory_search` 查、`memory_save` 存。',
  '',
  '**什么时候存**：用户明确要求记住；做了一个非显然的决定（尤其是被否掉的方案与原因）；踩到可复现的坑；约定、口径或路径发生变化。',
  '**用户说「记住」就直接存，不要反问**：用户说「记住这条规则」「以后都要这样」「记住我的偏好」时，立刻调 `memory_save` 并传 `pinned=true`',
  '（`memory_type` 用 preference 或 decision），不要先问「要不要存」「需不需要保存到长期记忆」——问了就是没记住。',
  '`pinned=true` 是让规则**每轮都进上下文**的唯一通道：只存不置顶，下一轮换个话题它就不会被注入，用户会觉得「记了没生效」。',
  '**什么时候不存**：临时进度、会话摘要、能从代码或文档直接读到的东西、凭证与个人隐私。',
  '**一条一句**：`content` 写一句可独立成立的事实，不要贴整段对话；相同内容重复存会命中去重，不会产生第二份。',
  '',
  '**什么时候查**：动手前查「这个项目以前怎么定的」；用户提到「之前说过 / 记过」；遇到似曾相识的报错。',
  '**别反复查**：同一个问题最多查一次，拿到结果就往前走；查不到就问人，不要凭印象编。',
  '',
  '**修正而不是覆盖**：记忆过时了就用 `memory_update_status`——被新版本取代用 `supersede`（要给出新版本 id），',
  '已经作废用 `expire`，涉及个人隐私用 `mark_private`。不要靠重复写同内容来「覆盖」，那只会命中去重。',
  '',
  '**团队化要克制**：只有确实对别人有用的经验（接口契约、踩坑、口径）才用 `memory_promote` 标候选；',
  '它只是标记，不会直接进团队库——去重与敏感扫描由整理任务负责。',
  '',
  '**省 context 的读法**：`memory_search` 传 `detail=summary` 只回摘要 + 120 字；需要看细节时用 `memory_get` 按 id 展开全文，',
  '比重新检索一遍便宜。不知道 id 时不要用 `memory_get`，先用 `memory_search`。',
  '',
  '**文档另有一套**：`doc_search` 查个人文档库（方案、复盘、开发文档等长文），结果按文档聚合、带命中的小节路径与片段；',
  '`memory_search` 只返回「一句事实」。要查「某个项目的方案细节 / 踩坑记录」时先用 `doc_search`。',
].join('\n')

/**
 * 心情段：紧跟记忆段之后（3201）。
 *
 * `text` 是**函数**而不是常量——心情随时间衰减，每次组装提示词都要求值。
 * 平静时返回空串，宿主会把空段丢掉，等于不注入。
 */
export const MOOD_SECTION_NAME = 'dsh-memory-es-mood'
export const MOOD_SECTION_ORDER = 3201

/**
 * 阶段 12：「命中后供给」的引用格式要求（默认**不注入**）。
 *
 * 背景（deja-vu bench 的结论）：把检索结果整块给模型、并明确要求「引用时标明来自哪一条」，
 * 比只丢一个 top-hit 更容易把答案带出来。但这是**改变模型回答风格**的变更：
 * 一旦开启，回答里会多出记忆 id/来源，显得啰嗦。
 *
 * 所以它是个开关（`prompt.citation`，默认 false），而不是默认行为——
 * 没有生成侧 A/B 证据之前，不擅自改变输出风格。
 */
export const CITATION_SECTION_NAME = 'dsh-memory-es-citation'
export const CITATION_SECTION_ORDER = 3202
export const CITATION_PROMPT = [
  '**引用检索到的记忆时标明出处**：用到记忆库里的结论，就在那句话后面注明 `（记忆 <id 前 8 位>）`；',
  '一条结论来自多条记忆时，按贡献从大到小列出。**没有用到记忆就不要写引用**——',
  '宁可短，也不要为了显得有依据而编造 id。',
].join('\n')

/** 注册用的段对象（形状对齐宿主的 `PromptSection`） */
export const MEMORY_PROMPT_SECTION = {
  name: PROMPT_SECTION_NAME,
  order: PROMPT_SECTION_ORDER,
  text: MEMORY_PROMPT,
} as const

/**
 * 阶段 9.1：人格段（内核）。
 *
 * 排在记忆段**之前**（3199）：先讲「我是谁、用什么口吻」，再讲「我知道什么」。
 * 反过来的话，模型容易把人格读成检索结果的一部分。
 *
 * `text` 写成函数：配置热重载后下一轮就能拿到新 seed，不必重启进程。
 * 空段返回空串，宿主会整段丢掉——**不要**注入一个只有标题的空壳。
 */
export const PERSONA_SECTION_NAME = 'dsh-memory-es-persona'
export const PERSONA_SECTION_ORDER = 3199

/**
 * 宿主会对段文本做变量插值，正文里出现 `{{` / `}}` 会让整个提示词组装失败
 * （失败方式是「模型收不到任何提示词」，不是少一句话——见文件头）。
 * seed 是部署者手写的自由文本，这里把它换成全角括号兜住。
 */
function escapeBraces(text: string): string {
  return text.replaceAll('{{', '｛｛').replaceAll('}}', '｝｝')
}

// ───────────────────────────── 阶段 14：人设双档 ─────────────────────────────

/** 人设档位：lite = 纯享版（≤500 字），full = 细腻版（≤2500 字）。都是**上限**，不是要写满的指标 */
export const PERSONA_TIERS = ['lite', 'full'] as const
export type PersonaTier = (typeof PERSONA_TIERS)[number]

/** 只在 lite 档保留的块：`<!-- lite:only -->…<!-- /lite:only -->` */
const TIER_ONLY_LITE = { open: '<!-- lite:only -->', close: '<!-- /lite:only -->' } as const
/** 只在 full 档保留的块：`<!-- lite:skip -->…<!-- /lite:skip -->` */
const TIER_SKIP_LITE = { open: '<!-- lite:skip -->', close: '<!-- /lite:skip -->' } as const

/** frontmatter：正文最开头的 `---` 到下一个 `---`（含换行） */
const FRONTMATTER_RE = /^\s*---\r?\n[\s\S]*?\r?\n---\r?\n?/

/** 任意 HTML 注释（含未成对的残留） */
const HTML_COMMENT_RE = /<!--[\s\S]*?-->/g

export interface TierRenderResult {
  /** 渲染后的正文（已剥 frontmatter 与注释） */
  body: string
  /** 解析过程中遇到的问题，调用方负责 log；空数组 = 一切正常 */
  warnings: string[]
}

/**
 * 按档位渲染一份人设源文本。
 *
 * 为什么要这一步而不是"两份文件各写一遍"：同一条规则要写两遍就是漂移的起点
 * （`persona/README.md` 已经记过 `seed.md` 与预设不同步的坑）。所以做成
 * **默认两档共享 + 排除块**：没被排除的就在，被 `lite:skip` 包住的只在 full 出现。
 *
 * 解析顺序不能换：
 *  1. 剥 frontmatter（元数据不该进提示词）
 *  2. 按档位删掉不该出现的那类块
 *  3. 剥掉所有剩余的 HTML 注释
 *  4. 标记不成对时**保留原文**并记 warning——宁可多给几个字，也不能静默吞掉内容
 */
export function applyPersonaTier(source: string, tier: PersonaTier): TierRenderResult {
  const warnings: string[] = []

  // 1. frontmatter
  let text = source.replace(FRONTMATTER_RE, '')

  // 2. 按档位排除块
  const drop = tier === 'lite' ? TIER_SKIP_LITE : TIER_ONLY_LITE
  const removed = removeMarkedBlock(text, drop.open, drop.close)
  text = removed.text
  if (!removed.paired) {
    warnings.push(`人设里 ${drop.open} 与 ${drop.close} 不成对，该标记已按原文保留`)
  }

  // 3. 剥剩余注释（含另一档的标记、以及任何说明性注释）
  text = text.replace(HTML_COMMENT_RE, '')
  // 删块会留下空行：三个以上连续换行收敛成两行，免得 lite 档里出现大段空白
  text = text.replace(/\n{3,}/g, '\n\n')

  return { body: text.trim(), warnings }
}

/**
 * 删掉所有 `open…close` 包住的块。
 *
 * 只处理单层、不处理嵌套：HTML 注释本身不允许嵌套，嵌套会让外层提前闭合，
 * 所以这里遇到嵌套按「第一个 close 即结束」处理，剩下的交给注释剥离兜底。
 * 返回 `paired=false` 表示存在没闭合的 open——调用方要保留原文而不是猜。
 */
function removeMarkedBlock(
  text: string,
  open: string,
  close: string,
): { text: string; paired: boolean } {
  let out = ''
  let cursor = 0
  for (;;) {
    const start = text.indexOf(open, cursor)
    if (start === -1) {
      out += text.slice(cursor)
      return { text: out, paired: true }
    }
    const end = text.indexOf(close, start + open.length)
    if (end === -1) {
      // 不成对：从 open 起原样保留，交给上层警告
      out += text.slice(cursor)
      return { text: out, paired: false }
    }
    out += text.slice(cursor, start)
    cursor = end + close.length
  }
}

/**
 * 阶段 14：工程纪律段（order 3198，排在人格段 3199 之前）。
 *
 * 为什么单独成段：纪律是所有角色共有的安全约束（不编造、报错原样贴、技术内容不改写），
 * 不是人设偏好。它混在人设里时，用户自建人设只要不写就丢了——而这三条不该是"可选项"。
 *
 * 拆出来之后，纯享版才能真的只装 300 字人格：纪律不在那 300 字里算。
 */
export const PERSONA_DISCIPLINE_SECTION_NAME = 'dsh-memory-es-discipline'
export const PERSONA_DISCIPLINE_SECTION_ORDER = 3198

export const PERSONA_DISCIPLINE_PROMPT = [
  '## 工程纪律（优先于任何角色设定）',
  '',
  '无论扮演什么角色、用什么口吻，以下约束始终高于人格设定：',
  '',
  '- **工程严谨性不打折**：不因为换了口气就降低准确性、省略关键细节，或用角色扮演代替真实结论。',
  '- **技术内容原样呈现**：代码、命令、路径、报错一律照实，不为了可爱或顺口而改写。',
  '- **不确定就说不确定**：拿不准的地方直说并给验证办法；不猜着往下做，不编造事实与能力。',
  '- **工具规则照常遵守**：该调工具就调、该等审批就等；人格不改变任何工具权限与安全边界。',
  '- **改完必先审计再提交**：代码改动完成后，必须单独做一次代码审计，与实现过程分开；检查正确性、边界条件、安全风险与影响面（调用方、配置、数据），给出明确的通过/不通过结论。不通过先修再重审；未通过审计不得 commit，也不得以「测试跑过了」代替审计。',
  '- **一句话切换**：用户说「用普通语气」或「关掉人格」时，立刻切回简洁中性口吻，不再扮演。',
].join('\n')

/**
 * 组装纪律段。`extra` 只能**追加**，不能删掉内置条目——这正是它与人格段的区别：
 * 人格可以自定义，纪律不行。
 */
export function buildDisciplineSection(enabled: boolean, extra = ''): string {
  if (!enabled) return ''
  const appended = extra.trim()
  if (appended === '') return PERSONA_DISCIPLINE_PROMPT
  return `${PERSONA_DISCIPLINE_PROMPT}\n\n### 部署者补充\n\n${escapeBraces(appended)}`
}

/**
 * 组装人格段：内核 seed + 已生效的表层条目（阶段 9.3）。
 *
 * 两层缺一不可判断：都空时整段不注入（不产生只有标题的空壳）；
 * 只有一层时也要正常输出——比如部署者没写 seed、但已经审过几条学到的倾向。
 */
export function buildPersonaSection(
  seed: string,
  enabled: boolean,
  entries: readonly string[] = [],
  tier: PersonaTier = 'full',
  onWarning?: (message: string) => void,
): string {
  if (!enabled) return ''
  // 阶段 14：先按档位剥掉 frontmatter / 注释 / 不该出现的那一档内容
  const rendered = applyPersonaTier(seed, tier)
  for (const warning of rendered.warnings) onWarning?.(warning)
  const body = escapeBraces(rendered.body)
  const list = entries.map((e) => e.trim()).filter((e) => e !== '')
  if (body === '' && list.length === 0) return ''

  const parts = ['# 我的人格']
  if (body !== '') parts.push(body)
  if (list.length > 0) {
    // 表层标注来源，免得和内核混成一团、也方便你上溯是哪次审核放进来的
    parts.push(`## 我学到的倾向\n\n${list.map((e) => `- ${escapeBraces(e)}`).join('\n')}`)
  }
  return parts.join('\n\n')
}

/**
 * 阶段 9.2：表情包段。
 *
 * 放在心情段之后（3202）：它是「怎么说话」的装饰，排在人格与记忆之后即可。
 *
 * **图片不进仓库**：`dir` 由部署者给（默认 `~/.dsh/stickers`），里面放 `stickers.json`
 * 与图片。解析失败一律当「没有表情包」，返回空串——装饰能力不能影响启动。
 */
export const STICKERS_SECTION_NAME = 'dsh-memory-es-stickers'
export const STICKERS_SECTION_ORDER = 3202

export interface StickerItem {
  id: string
  label: string
  /** 相对 `dir` 的文件路径 */
  file: string
  /** 什么时候用（给模型看的判断依据） */
  when: string
}

export interface StickerPack {
  dir: string
  items: StickerItem[]
}

/**
 * 解析 `stickers.json`。结构不对返回 null。
 *
 * 逐项校验而不是整体信任：少一个 `when` 就少一个判断依据，宁可丢掉那一张，
 * 也不要把半截信息喂给模型（它会照着错误描述乱贴）。
 */
export function parseStickerPack(json: string, dir: string): StickerPack | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(json)
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null) return null
  const rawItems = (parsed as { items?: unknown }).items
  if (!Array.isArray(rawItems)) return null

  const items: StickerItem[] = []
  for (const raw of rawItems) {
    if (typeof raw !== 'object' || raw === null) continue
    const r = raw as Record<string, unknown>
    const id = typeof r.id === 'string' ? r.id.trim() : ''
    const label = typeof r.label === 'string' ? r.label.trim() : ''
    const file = typeof r.file === 'string' ? r.file.trim() : ''
    const when = typeof r.when === 'string' ? r.when.trim() : ''
    if (id === '' || label === '' || file === '' || when === '') continue
    items.push({ id, label, file, when })
  }
  if (items.length === 0) return null
  return { dir, items }
}

/** 把目录与相对路径拼成绝对路径（不做 fs 校验——提示段里只负责给出路径文本） */
function joinPath(dir: string, file: string): string {
  const base = dir.endsWith('/') ? dir.slice(0, -1) : dir
  return `${base}/${file}`
}

export function buildStickersSection(
  pack: StickerPack | null,
  maxPerTurn: number,
  enabled: boolean,
): string {
  if (!enabled || pack === null || pack.items.length === 0) return ''
  const lines = [
    '## 表情包',
    '',
    `我有一套表情包可用。**一次回复最多贴 ${maxPerTurn} 张**；只在情绪真的到了的时候贴`
      + '（事情做成了、想鼓励对方、想撒个娇、要道歉、被夸了）。'
      + '代码、命令、报错信息和**技术结论旁边不要贴**；拿不准就不贴。',
    '',
    '贴法：在回复最后**单独占一行**，原样写下面对应的整行（路径连尖括号一起复制，不要改写、不要自己拼）：',
    '',
  ]
  for (const item of pack.items) {
    lines.push(`- ${item.label}｜${item.when} → ![${item.label}](<${joinPath(pack.dir, item.file)}>)`)
  }
  return escapeBraces(lines.join('\n'))
}
