/**
 * dsh-memory-es —— Elasticsearch 双层记忆库插件的 Node 端入口。
 *
 * 当前进度（S1~S3）：配置 fail-fast → 建读/写两个 ES 客户端 → 建 embedder →
 * 注册 `memory_save`。检索（S4）、状态变更（S5）、系统提示与文案打磨（S6）随后接。
 *
 * 失败边界：配置非法或客户端建不起来时，只让**本插件**加载失败（Cordis 隔离单个插件的
 * apply 异常），不影响 dsh 其他插件。
 *
 * @module dsh-memory-es
 */

import type { Context as CordisContext } from '@deepseek-ai/cordis'
import type ToolRegistry from '@deepseek-ai/dsh-tools'
import type SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import type { AssembleContext, PromptPresentation } from '@deepseek-ai/dsh-system-prompt'

import { readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { Config, missingRouteWarning, personalIndexName, validateConfig, type ConfigType } from './config.ts'
import { createEmbedder } from './embedding.ts'
import { createEsClient, EsError } from './es/http.ts'
import { resolveCredentialRef } from './credentials.ts'
import { defineSaveTool, saveMemory, type SaveDeps } from './memory/save.ts'
import {
  dateKey,
  defineJournalTool,
  maybeRunDailyJournal,
} from './journal.ts'
import { minutesOfDay, zonedParts } from './timezone.ts'
import { definePersonaTool, loadActivePersona, type PersonaDeps } from './memory/persona.ts'
import { buildDisciplineSection, buildPersonaSection, buildStickersSection, CITATION_PROMPT, CITATION_SECTION_NAME, CITATION_SECTION_ORDER, MEMORY_PROMPT_SECTION, MOOD_SECTION_NAME, MOOD_SECTION_ORDER, parseStickerPack, PERSONA_DISCIPLINE_SECTION_NAME, PERSONA_DISCIPLINE_SECTION_ORDER, PERSONA_SECTION_NAME, PERSONA_SECTION_ORDER, STICKERS_SECTION_NAME, STICKERS_SECTION_ORDER, type StickerPack } from './prompt.ts'
import { applyMoodEvent, NEUTRAL_MOOD, renderMoodLine, type MoodEventKind, type MoodState } from './mood.ts'
import { classifyUserMessage, extractUserText, MoodEventThrottle } from './mood-events.ts'
import { createRecallObserver, createShadowWriter, resolveShadowPath } from './recall-shadow.ts'
import { createLocalModelWriter, createReranker, resolveLocalModelsLogPath } from './local-models.ts'
import { createLocalChat } from './local-chat.ts'
import { classifyInjectError, composeInjection, isShortCommand, normalizePinnedHits, passesInjectGate, pinnedSearchBody, PINNED_FETCH_SIZE, RECALL_SECTION_NAME, RECALL_SECTION_ORDER, resolveInjectPath, resolveModelBudget, shouldSkipRepeatInjection, type DroppedItem, type InjectRecord } from './recall-inject.ts'
import { readMood, writeMood } from './memory/mood.ts'
import { isDue, readUpdateState, runUpdate, type UpdateDeps } from './update.ts'
import { setUpdateDeps } from './update-runtime.ts'
import { normalizeContent } from './fragment.ts'
import { createInjectResultCache } from './inject-cache.ts'
import { invalidateInjectCache, registerInjectInvalidator } from './inject-runtime.ts'
import type { Projected } from './fragment.ts'
import { defineTraitsTool, runTraitsJob, TRAITS_SYSTEM } from './memory/traits.ts'
import { defineReviewTool } from './memory/review.ts'
import { defineHistoryTool } from './memory/history.ts'
import { collectStream, pickRoute } from './memory/distillRunner.ts'
import { AUTO_CAPTURE_SYSTEM, createAutoCapture, parseFacts } from './memory/autoCapture.ts'
import { personalIndexFor } from './memory/common.ts'
import { defineDistillTool } from './memory/distill.ts'
import { runDistillJob, runDistillSweep } from './memory/distillRunner.ts'
import { definePromoteTool } from './memory/promote.ts'
import { defineDocSearchTool } from './memory/doc-search.ts'
import { defineSearchTool, expandQuery, searchMemories } from './memory/search.ts'
import { createEmbedCache } from './embed-cache.ts'
import { defineGetTool } from './memory/get.ts'
import { createRecallCache } from './memory/recallCache.ts'
import { defineStatusTool } from './memory/status.ts'
import { readVersion } from './version.ts'

export { Config }
export type { ConfigType }

/** 版本号唯一来源是 package.json（见 version.ts 的注释）；`ready` 日志会打出来 */
const PLUGIN_VERSION = readVersion(import.meta.url)

type Context = CordisContext & {
  tools: ToolRegistry
  systemPrompt: SystemPrompt
}

export const name = 'dsh-memory-es'

/**
 * 依赖的服务：tools（注册工具）、systemPrompt（注入用法约定）。
 *
 * 模型服务 `ctx.get('llm')` 在**运行时按需取**、不写进 inject：
 * cordis 的 inject 是"缺了就 pending"的硬依赖，把 llm 写进去等于"没有模型就不加载插件"，
 * 而蒸馏只是增强功能 —— 拿不到 llm 就该降级为 pending 条目不蒸馏，不能连记忆工具一起没了。
 * （inject 只认数组或 "服务名 → 配置" 的映射；写成 {required, optional} 会被当成两个服务名，
 *   实测会 pending：waiting for services: required, optional。）
 */
export const inject = ['tools', 'systemPrompt']

/** embedding 冷启动实测约 2.2 s（首次加载模型），默认 15 s 足够 */
const EMBEDDING_TIMEOUT_MS = 15_000

export function apply(ctx: Context, config: ConfigType): void {
  const problems = validateConfig(config)
  if (problems.length > 0) {
    throw new Error(`dsh-memory-es: 配置非法，插件不加载\n  - ${problems.join('\n  - ')}`)
  }

  // 路由缺失预警（2026-11-09）：理由与静默失败链见 config.ts 的 missingRouteWarning。
  // 这里只负责把它打到 console —— console 才进容器 stdout，docker logs grep 得到。
  const routeWarning = missingRouteWarning(config)
  if (routeWarning !== null) console.error(routeWarning)

  const logger = ctx.logger('dsh-memory-es')

  // 身份两种模式（2026-10-26）：
  //  · 单账号（推荐）：一人一个 ES 账号，个人库读写都由它承担，团队库权限交给角色；
  //  · 旧的三账号：reader 只读、writer 唯一写入口。
  // 单账号优先，缺了才回落到旧的读/写两个身份。
  // 阶段 53.2：`*Ref` 非空时优先于明文；每次请求现解析（凭据轮换下一次请求即生效）。
  const singleAccount =
    (config.identity.username.trim() !== '' || (config.identity.usernameRef ?? '').trim() !== '')
    && (config.identity.password !== '' || (config.identity.passwordRef ?? '').trim() !== '')
  const resolveIdentityField = async (plain: string, ref: string, label: string): Promise<string> => {
    const refName = (ref ?? '').trim()
    if (refName === '') return plain
    let value: string | undefined
    try {
      value = await resolveCredentialRef(ctx, refName)
    } catch (error) {
      throw new EsError(`ES 凭据引用 ${refName}（${label}）解析失败`, { kind: 'config', cause: error })
    }
    if (value === undefined) {
      throw new EsError(`ES 凭据引用 ${refName}（${label}）未配置或解析为空`, { kind: 'config' })
    }
    return value
  }
  const credentialResolver = (role: 'reader' | 'writer') => async (): Promise<{ username: string; password: string }> => {
    if (singleAccount) {
      return {
        username: await resolveIdentityField(config.identity.username, config.identity.usernameRef, 'identity.usernameRef'),
        password: await resolveIdentityField(config.identity.password, config.identity.passwordRef, 'identity.passwordRef'),
      }
    }
    if (role === 'reader') {
      return {
        username: await resolveIdentityField(config.identity.readUsername, config.identity.readUsernameRef, 'identity.readUsernameRef'),
        password: await resolveIdentityField(config.identity.readPassword, config.identity.readPasswordRef, 'identity.readPasswordRef'),
      }
    }
    return {
      username: await resolveIdentityField(config.identity.writerUsername, config.identity.writerUsernameRef, 'identity.writerUsernameRef'),
      password: await resolveIdentityField(config.identity.writerPassword, config.identity.writerPasswordRef, 'identity.writerPasswordRef'),
    }
  }

  const reader = createEsClient({
    url: config.es.url,
    caCertPath: config.es.caCertPath,
    requestTimeoutMs: config.es.requestTimeoutMs,
    resolveAuth: credentialResolver('reader'),
  })
  const writer = createEsClient({
    url: config.es.url,
    caCertPath: config.es.caCertPath,
    requestTimeoutMs: config.es.requestTimeoutMs,
    resolveAuth: credentialResolver('writer'),
  })
  const embed = createEmbedder({
    url: config.embedding.url,
    model: config.embedding.model,
    dims: config.embedding.dims,
    timeoutMs: EMBEDDING_TIMEOUT_MS,
  })

  /**
   * 本地网关重排（internal/本地模型扩展.md 阶段 B）。
   *
   * **构造即零副作用**：不建连、不读凭据、不发请求。`enabled=false` 时
   * `createReranker` 返回的桩连 `memory_search` 的候选扩容都不会触发，
   * 检索路径与未装该能力时逐条一致。
   *
   * 只接显式 `memory_search`：注入/影子的总预算 500ms，比重排读超时还短，
   * 叠在一起只会让注入先超时。
   */
  const rerankWriter = createLocalModelWriter(resolveLocalModelsLogPath(config.retrieval.rerank.logPath))
  const reranker = createReranker(config.retrieval.rerank, config.localModels, {
    log: (event) => logger.info('local-models %o', event),
  })
  /**
   * 阶段 D：本地蒸馏客户端。默认 `enabled=false` —— 那时它连凭据都不读，
   * `runDistillJob` 直接走原来的 ctx.llm 路由。
   */
  const localChat = createLocalChat(config.distill.local, config.localModels, {
    log: (event) => logger.info('local-chat %o', event),
  })

  const distillEnabled = config.distill.enabled
  // 运行时再取：llm 可能此刻还没就绪，也可能整套部署根本没配模型
  const getLlm = (): unknown => {
    try {
      return (ctx as unknown as { get?: (name: string) => unknown }).get?.('llm') ?? null
    } catch {
      return null
    }
  }
  const userId = config.identity.userId
  const personalPrefix = config.index.personalPrefix

  // 阶段 12 / 53.1：这些字段是 volatile 引用，用 getter 每次读当前值，
  // 面板/编辑器改完下一轮检索立刻生效，不重建插件。
  const retrieval = {
    ...config.retrieval,
    get defaultDetail() {
      return (config.retrieval.defaultDetail.get() === 'summary' ? 'summary' : 'full') as 'summary' | 'full'
    },
    get maxPerDomain() {
      return config.retrieval.maxPerDomain.get()
    },
    get abstainOnLowConfidence() {
      return config.retrieval.abstainOnLowConfidence?.get() === true
    },
  }
  const ranking = {
    ...config.ranking,
    get utilityWeight() {
      return config.ranking.utilityWeight.get()
    },
  }

  // 阶段 9：本会话最近命中的短期缓存（进程内、有 TTL）。
  // search 写、save 读——「检索原文再摄取」的判据只能靠它（全库相似是值钱的同义改写）。
  const recallCache = createRecallCache({
    max: config.admission.recentMax,
    ttlMs: Math.max(1, config.admission.recentTtlMinutes) * 60_000,
  })

  // 保存依赖单独成对象：memory_save 工具与自动捕获共用同一份，
  // 去重、准入、建边、蒸馏钩子因此不需要第二条写入路径。
  const saveDeps: SaveDeps = {
    userId,
    personalPrefix,
    // 只用于建边时区分文档边（2026-11-10 审查 P5/#20）：
    // related 里已有文档边时不能按权重截断，否则记忆边被整组挤掉
    docPrefix: config.index.docPrefix,
    // 阶段 53.1：热生效——每次保存时读当前值
    get defaultDomain() {
      return config.defaults.domain.get()
    },
    // 阶段 24：写开关（全局 + 按域覆盖）；闸在 saveMemory 里，内部调用也过
    writeMode: config.governance.write,
    writeModeByDomain: config.governance.perDomain,
    reader,
    writer,
    embed,
    // 阶段 5.2：写入时建边（只写 related，不改检索；失败只记日志）
    edges: {
      enabled: config.edges.enabled,
      topK: config.edges.topK,
      minScore: config.edges.minScore,
      maxScore: config.edges.maxScore,
      dims: config.embedding.dims,
    },
    // 阶段 9：准入屏障与近似去重提示
    admission: { enabled: config.admission.enabled },
    get similar() {
      return {
        enabled: config.admission.similarEnabled.get(),
        score: config.admission.similarScore.get(),
        dims: config.embedding.dims,
      }
    },
    recentRecalls: () => recallCache.recent(userId),
    // 阶段 37：常驻段写入侧硬预算，与注入侧同一口径（见 save.ts 的 pinnedBudgetUsed）
    get pinnedBudget() {
      return { maxChars: config.recallInject.pinnedMaxChars.get() }
    },
    log: (event) => logger.info('save %o', event),
    // 入库后立刻返回，蒸馏在后台跑；失败只记日志，条目留在 distill_state=pending
    onSaved: ({ memoryId, content, domain, route }) => {
      // 阶段 38 / 51：新条目必须能被下一次同 query 检索看到，走统一失效入口
      invalidateInjectCache('save')
      if (!distillEnabled) return
      void runDistillJob(
        {
          userId,
          personalPrefix,
          writeMode: config.governance.write,
          reader,
          writer,
          embed,
          llm: getLlm() as never,
          provider: config.distill.provider,
          model: config.distill.model,
          timeoutMs: config.distill.timeoutMs.get(),
          localChat,
          sourceSupport: config.distill.sourceSupport,
          onDistilled: () => invalidateInjectCache('distill-job'),
          log: (event) => logger.info('distill-run %o', event),
        },
        { memoryId, content, domain, route },
      )
    },
    // 阶段 51：去重分支升级 pinned / 并发去重删除也会改变读路径，单独通知失效
    onInvalidated: (reason) => invalidateInjectCache(reason),
  }

  ctx.effect(() => ctx.tools.register(defineSaveTool(saveDeps)), 'dsh-memory-es.save')

  /**
   * 阶段 40：自动记忆捕获（边聊边记）。
   *
   * 触发挂 `agent/turn-stopping`，空闲到点才跑；抽取走本地优先、云端回落（与蒸馏同一套路由）；
   * 落库复用上面的 `saveDeps` —— 去重、准入、建边、蒸馏钩子全部自动继承，
   * 不存在「自动写入绕过护栏」的第二条路径。
   *
   * 默认关：它是行为变更（后台替你写库），按护栏必须由部署方显式打开。
   */
  if (config.autoCapture.enabled) {
    const captureCfg = {
      ...config.autoCapture,
      // 阶段 53.1：autoCapture.domain 留空时跟 defaults.domain（volatile）走
      get domain() {
        return config.autoCapture.domain === '' ? config.defaults.domain.get() : config.autoCapture.domain
      },
    }
    /**
     * 抽取：本地 4b 优先，失败回落宿主模型。
     * 与蒸馏一样，**空正文判失败并回落**——不能把空串当「没有事实」写进日志。
     */
    const extractFacts = async (transcript: string, signal: AbortSignal): Promise<string[] | null> => {
      /**
       * 抽取没跑成的每一处都留一条 stderr。
       *
       * 2026-11-28 夜：两台成员容器的 distill 段没写 provider/model，实测只在 2ms 内
       * 返回 auto_capture_extract_failed —— 日志里没有任何原因，只能靠「2 毫秒」反推。
       * 现在把分支名与当时的路由配置一起打出来，下次一眼能看出是「没模型」还是「路由空配」。
       */
      const failExtract = (reason: string): null => {
        console.error(`[auto-capture] extract_failed ${reason}`)
        return null
      }
      let text: string | null = null
      // 2026-11-28：自动捕获**默认直接走云端**。本地小模型这条路在没配凭据时
      // 会先吃一次 401 再回落，白等一轮；要本地优先就把 autoCapture.localFirst 打开。
      if (captureCfg.localFirst && config.distill.local.enabled) {
        const attempt = await localChat.complete({
          system: AUTO_CAPTURE_SYSTEM,
          user: transcript,
          maxTokens: captureCfg.localMaxTokens,
          signal,
        })
        if ('text' in attempt) text = attempt.text
        else console.error(`[auto-capture] local_failed ${attempt.error}（回落到云端）`)
      }
      if (text === null) {
        const llm = getLlm() as {
          prepareCall?: (config: unknown, signal: AbortSignal) => Promise<{
            config: unknown
            stream: (body: unknown) => unknown
          }>
        } | null
        if (llm === null || typeof llm.prepareCall !== 'function') {
          return failExtract('no-llm（宿主没有注入 llm 服务）')
        }
        const route = await pickRoute(llm as never, config.distill.provider, config.distill.model)
        if (route === null) {
          return failExtract(
            `no-route provider=${config.distill.provider === '' ? '(空)' : config.distill.provider}`
            + ` model=${config.distill.model === '' ? '(空)' : config.distill.model}`,
          )
        }
        const call = await llm.prepareCall({ ...route, maxTokens: captureCfg.localMaxTokens }, signal)
        text = await collectStream(
          call.stream({
            ...(call.config as Record<string, unknown>),
            system: AUTO_CAPTURE_SYSTEM,
            messages: [{ role: 'user', content: [{ type: 'text', text: transcript }] }],
            purpose: 'memory-auto-capture',
            signal,
          }) as never,
        )
      }
      const facts = parseFacts(text, captureCfg.maxFacts)
      if (facts.length === 0) logger.info('auto-capture: 本回合没有可记的事实（chars=%d）', text.length)
      return facts
    }

    const autoCapture = createAutoCapture({
      config: captureCfg,
      extract: extractFacts,
      save: async (fact) => {
        const result = await saveMemory(saveDeps, { content: fact, domain: captureCfg.domain, origin: 'agent' })
        if (result.status !== 'created') return false
        // 语义近似：saveMemory 只回 similar_to 提示、不阻塞写入（手动保存时那是「同义改写有价值」），
        // 但自动写入没人复核，同一件事换个说法就会多一条——所以这里自己兜一道，命中就回滚。
        if ((result.similar_to ?? []).length > 0) {
          try {
            await saveDeps.writer.delete?.(personalIndexFor(personalPrefix, userId), result.memory_id, { refresh: 'wait_for' })
            invalidateInjectCache('auto-capture-rollback')
            logger.info('auto-capture 近似重复，已回滚写入 %s（近邻 %d 条）', result.memory_id, result.similar_to?.length ?? 0)
          } catch (err) {
            logger.info('auto-capture 近似重复但回滚失败：%s', String(err).slice(0, 200))
          }
          return false
        }
        return true
      },
      // ctx.logger 不进 docker logs（2026-11-28 排查踩坑：自动捕获一次没跑，
      // 但在任何日志里都看不见）。这里**所有**事件都落一行 stderr：量很小（每回合最多一条），
      // 换来的是「到底有没有触发」这件事可查——排查时最贵的就是这一条。
      log: (event) => {
        logger.info('auto-capture %o', event)
        console.error(`[auto-capture] ${JSON.stringify(event)}`)
      },
    })

    ctx.effect(() => {
      const off = ctx.on(
        'agent/turn-stopping',
        (payload: {
          agent: {
            id: string
            status?: string
            session: { snapshotEvents: () => readonly { type: string; data?: unknown }[] }
          }
          turn: number
        }) => {
          console.error(`[auto-capture] turn-stopping agent=${payload.agent.id} turn=${payload.turn}`)
          autoCapture.onTurnStopping({
            turn: payload.turn,
            agent: {
              id: payload.agent.id,
              status: payload.agent.status,
              session: { snapshotEvents: () => payload.agent.session.snapshotEvents() },
            },
          })
        },
      )
      return () => {
        autoCapture.dispose()
        off?.()
      }
    }, 'dsh-memory-es.auto-capture')
    console.error(
      `[auto-capture] 已启用：空闲 ${captureCfg.idleMs}ms / 间隔 ${captureCfg.minIntervalMs}ms / 单会话 ${captureCfg.maxPerSession} 次`,
    )
  }

  /**
   * 蒸馏兜底清扫（2026-11-04 巡检修复）。
   *
   * `onSaved` 只覆盖「工具保存」这一条路：批量入库（.chat-inspect/ingest.ts 直调
   * saveMemory、不带钩子）与当时蒸馏失败的条目会永远停在 `distill_state=pending`
   * ——实测 6 个用户索引积压 158 条、没有任何消费者。这里按固定节奏补扫：
   *   · 只碰创建 ≥5 分钟的条目（给 onSaved 的即时蒸馏留窗口，不双跑）；
   *   · 内容问题计次、到顶标 failed；环境问题（模型没就绪）不计次、留 pending
   *     等下轮——否则一次 LLM 停机会把整批条目误判死；
   *   · 已带 summary 的（巡检管线蒸馏过）直接标 done，不重复烧模型。
   * 失败计数放在 effect 闭包里：随 fiber 销毁，重启清零（重试预算重算，可接受）。
   */
  if (distillEnabled) {
    ctx.effect(() => {
      const attempts = new Map<string, number>()
      let running = false
      const sweep = (): void => {
        // 防重入：一轮没跑完不开下一轮（单轮上限 10 条 × ~40s ≈ 7 分钟 < 间隔）
        if (running) return
        running = true
        void runDistillSweep({
          userId,
          personalPrefix,
          writeMode: config.governance.write,
          reader,
          writer,
          embed,
          llm: getLlm() as never,
          provider: config.distill.provider,
          model: config.distill.model,
          timeoutMs: config.distill.timeoutMs.get(),
          localChat,
          attempts,
          sourceSupport: config.distill.sourceSupport,
          onDistilled: () => invalidateInjectCache('distill-sweep'),
          log: (event) => logger.info('distill-sweep %o', event),
        })
          .then((result) => {
            if (result.scanned > 0 || result.reason !== undefined) {
              logger.info(
                'distill-sweep: 扫到=%d 蒸成=%d 直标done=%d 标skipped=%d 标failed=%d 环境缓=%d%s',
                result.scanned,
                result.distilled,
                result.markedDone,
                result.markedSkipped,
                result.markedFailed,
                result.envDeferred,
                result.reason !== undefined ? `（整轮退出：${result.reason}）` : '',
              )
            }
          })
          .catch((err: unknown) => {
            logger.warn('distill-sweep: 失败 %s', String(err).slice(0, 160))
          })
          .finally(() => {
            running = false
          })
      }
      // 启动 2 分钟后先扫一轮（重启后尽快清存量），之后每 15 分钟一轮
      const kick = setTimeout(sweep, 2 * 60_000)
      kick.unref?.()
      const timer = setInterval(sweep, 15 * 60_000)
      timer.unref?.()
      return () => {
        clearTimeout(kick)
        clearInterval(timer)
      }
    }, 'dsh-memory-es.distill-sweep')
  }

  ctx.effect(
    () =>
      ctx.tools.register(
        defineSearchTool({
          userId,
          personalPrefix,
          teamIndex: config.index.team,
          reader,
          embed,
          dims: config.embedding.dims,
          retrieval,
          confidence: config.confidence,
          ranking,
          // 阶段 6.3：情绪一致召回读当前心情（同步读缓存，不额外打 ES）
          mood: () => mood.state,
          hitRecorder: writer,
          // 检索埋点（P1）：写 search_log_<uid>。权限没开时 index 会 403，
          // search.ts 内部降级为只打日志，检索结果不受影响。
          recorder: writer,
          searchLogIndex: `${config.index.searchLogPrefix}${userId}`,
          // 阶段 9：命中写进短期缓存，供写入侧识别「检索原文再摄取」
          recallCache,
          // 本地网关重排：关闭时传 null，search.ts 的代码路径完全跳过
          rerank: config.retrieval.rerank.enabled ? reranker : null,
          onRerank: (record) => rerankWriter.write({ ts: new Date().toISOString(), ...record }),
          log: (event) => logger.info('search %o', event),
        }),
      ),
    'dsh-memory-es.search',
  )

  // 阶段 12：分级读取的展开动作（按 id 取全文；不检索）
  ctx.effect(
    () =>
      ctx.tools.register(
        defineGetTool({
          userId,
          personalPrefix,
          reader,
          log: (event) => logger.info('get %o', event),
        }),
      ),
    'dsh-memory-es.get',
  )

  ctx.effect(
    () =>
      ctx.tools.register(
        defineDocSearchTool({
          userId,
          docPrefix: config.index.docPrefix,
          reader,
          // 阶段 28：命中回写 last_accessed_at 的热度；失败静默（doc-search 内部处理）
          writer,
          embed,
          dims: config.embedding.dims,
          retrieval,
          log: (event) => logger.info('doc_search %o', event),
        }),
      ),
    'dsh-memory-es.doc-search',
  )

  ctx.effect(
    () =>
      ctx.tools.register(
        defineStatusTool({
          userId,
          personalPrefix,
          writeMode: config.governance.write,
          reader,
          writer,
          onStatusChanged: () => invalidateInjectCache('status'),
          log: (event) => logger.info('status %o', event),
        }),
      ),
    'dsh-memory-es.status',
  )

  ctx.effect(
    () =>
      ctx.tools.register(
        definePromoteTool({
          userId,
          personalPrefix,
          writeMode: config.governance.write,
          reader,
          writer,
          log: (event) => logger.info('promote %o', event),
        }),
      ),
    'dsh-memory-es.promote',
  )

  ctx.effect(
    () =>
      ctx.tools.register(
        defineDistillTool({
          userId,
          personalPrefix,
          writeMode: config.governance.write,
          reader,
          writer,
          embed,
          sourceSupport: config.distill.sourceSupport,
          onDistilled: () => invalidateInjectCache('distill'),
          log: (event) => logger.info('distill %o', event),
        }),
      ),
    'dsh-memory-es.distill',
  )

  /**
   * 阶段 7.2：夜间提炼（手动触发）。
   *
   * 模型调用在这里组装而不是放进 traits.ts：那边不 import 宿主 llm 类型，便于单测；
   * 拿不到模型时 summarize 返回空串，提炼自然产出零候选（不报错、不写垃圾）。
   */
  const summarizeTraits = async (prompt: string, system: string = TRAITS_SYSTEM): Promise<string> => {
    const llm = getLlm() as {
      prepareCall?: (opts: unknown, signal: AbortSignal) => Promise<{ config: unknown; stream: (opts: unknown) => AsyncIterable<unknown> }>
      listModels?: (provider?: string) => unknown[]
    } | null
    if (llm === null || llm === undefined) return '[诊断] 拿不到 llm 服务（ctx.get("llm") 返回空）'
    if (typeof (llm as { prepareCall?: unknown }).prepareCall !== 'function') {
      return `[诊断] llm 没有 prepareCall（实际类型 ${typeof llm}，字段 ${Object.keys(llm as object).slice(0, 8).join(',') || '空'}）`
    }
    const route = await pickRoute(llm as never, config.distill.provider, config.distill.model, undefined)
    if (route === null) return '[诊断] 选不到模型路由（listModels 为空或 provider/model 字段不符合预期）'
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 90_000)
    try {
      // 上面已确认是函数；这里显式取出来，避免 TS 的 possibly-undefined
      const prepareCall = (llm as { prepareCall: (cfg: unknown, sig: AbortSignal) => Promise<{ config: unknown; stream: (o: unknown) => AsyncIterable<unknown> }> }).prepareCall.bind(llm)
      // 8000：推理模型（mimo 这类）会先花大量 token 在 reasoning 上；
      // 1500 时正文为空，3000 时正文被截断（JSON 解析失败），实测都不够。
      const call = await prepareCall({ ...route, maxTokens: 8000 }, controller.signal)
      const stream = call.stream({
        ...(call.config as Record<string, unknown>),
        system,
        messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
        purpose: 'memory-traits',
        signal: controller.signal,
      })
      // 推理模型（如 mimo-v2.6-flash）可能只发 reasoning-delta、正文为空，
      // 所以两路都收：正文优先，正文为空时回落到推理内容（答案常在推理末尾）。
      let text = ''
      let reasoning = ''
      const kinds = new Map<string, number>()
      for await (const chunk of stream) {
        if (chunk === null || typeof chunk !== 'object') continue
        const rec = chunk as Record<string, unknown>
        const kind = typeof rec.type === 'string' ? rec.type : 'unknown'
        kinds.set(kind, (kinds.get(kind) ?? 0) + 1)
        if (typeof rec.text !== 'string') continue
        if (kind === 'text-delta') text += rec.text
        else if (kind === 'reasoning-delta') reasoning += rec.text
      }
      if (text.trim() !== '') return text
      if (reasoning.trim() !== '') return reasoning
      const stat = [...kinds.entries()].map(([k, v]) => `${k}×${v}`).join(' ') || '(流为空)'
      return `[诊断] 正文与推理都为空｜${stat}`
    } catch (err) {
      logger.warn('traits: 模型调用失败 %s', String(err).slice(0, 160))
      return `[诊断] 模型调用抛错：${String(err).slice(0, 140)}`
    } finally {
      clearTimeout(timer)
    }
  }

  /** 阶段 7.4：版本链与回滚（沿 supersedes / superseded_by 双向走）。 */
  ctx.effect(
    () =>
      ctx.tools.register(
        defineHistoryTool({
          userId,
          personalPrefix,
          writeMode: config.governance.write,
          reader,
          writer,
          onRolledBack: () => invalidateInjectCache('history-rollback'),
          now: () => new Date(),
          log: (event) => logger.info('history %o', event),
        }),
      ),
    'dsh-memory-es.history',
  )

  /** 阶段 7.3：采纳闸门。pending 的 identity 只有过这里才会生效。 */
  ctx.effect(
    () =>
      ctx.tools.register(
        defineReviewTool({
          userId,
          personalPrefix,
          writeMode: config.governance.write,
          auditIndex: config.index.audit,
          auditPrefix: config.index.auditPrefix,
          reader,
          writer,
          onReviewed: () => invalidateInjectCache('review'),
          now: () => new Date(),
          log: (event) => logger.info('review %o', event),
        }),
      ),
    'dsh-memory-es.review',
  )

  /** 提炼依赖：工具与「每天自动跑」共用一份，避免两处参数漂移 */
  const traitsDeps = {
    userId,
    personalPrefix,
    writeMode: config.governance.write,
    reader,
    writer,
    // 判重与候选向量都靠它；embedding 挂了只跳过判重，不影响提炼与写入
    embed,
    dims: config.embedding.dims,
    // 每天最多写几条候选（跨多次运行累计）：没有它，定时一次 + 手动几次就能攒十几条待审
    get maxPerDay() {
      return config.traits.maxPerDay.get()
    },
    // 存量闸（待审不能超过 maxPending 条，超过不继续增长）
    maxPending: config.traits.maxPending,
    // 单次模型返回上限与判重阈值
    get maxOutput() {
      return config.traits.maxOutput.get()
    },
    get dedupMinScore() {
      return config.traits.dedupMinScore.get()
    },
    get dedupMinScoreAnchored() {
      return config.traits.dedupMinScoreAnchored.get()
    },
    now: () => new Date(),
    summarize: summarizeTraits,
    log: (event: Record<string, unknown>) => logger.info('traits %o', event),
  }

  ctx.effect(() => ctx.tools.register(defineTraitsTool(traitsDeps)), 'dsh-memory-es.traits')

  /**
   * 阶段 9.6：每天自动提炼一次用户画像（等价于替你跑 `memory_traits dry_run=false`）。
   *
   * 产物仍是 pending 候选——自动做的只是"归纳"，"采纳"依然要人点，行为不会自己变。
   * 「今天跑过没」用进程内标记：重启当天可能重跑一次，代价是多一次判重（kNN 会跳过
   * 与已有自述同义的），换来的是不需要在 ES 里多维护一张状态表。
   */
  if (config.traits.enabled) {
    let lastRunDate = ''
    const runTraitsDaily = (): void => {
      try {
        const now = new Date()
        // 容器跑在 UTC：必须按配置时区取「今天几号 / 现在几点」，否则 02:30 会变成 10:30
        const zoned = zonedParts(now, config.traits.timeZone)
        const today = zoned.date
        if (lastRunDate === today) return
        const dueMinutes = minutesOfDay(config.traits.at, { hour: 2, minute: 30 })
        if (zoned.hour * 60 + zoned.minute < dueMinutes) return
        lastRunDate = today
        logger.info('traits: 到点自动提炼（回看 %d 天）', config.traits.days.get())
        runTraitsJob(traitsDeps, {
          days: config.traits.days.get(),
          summarize: (prompt) => summarizeTraits(prompt),
        })
          .then((result) => {
            logger.info(
              'traits: 完成 sources=%d candidates=%d written=%d duplicates=%d quota_skipped=%d skipped=%s',
              result.sources,
              result.candidates,
              result.written,
              result.duplicates,
              result.quotaSkipped,
              result.skipped ?? '',
            )
          })
          .catch((err: unknown) => {
            // 放开标记让下一个整点重试；不抛到定时器外面
            lastRunDate = ''
            logger.warn('traits: 自动提炼失败 %s', String(err).slice(0, 160))
          })
      } catch (err) {
        // 定时器回调里的同步异常（例如时区解析失败）不能逃逸成未捕获异常
        logger.warn('traits: 定时检查异常 %s', String(err).slice(0, 160))
      }
    }
    ctx.effect(() => {
      const timer = setInterval(runTraitsDaily, 60 * 60_000)
      timer.unref?.()
      const kick = setTimeout(runTraitsDaily, 90_000)
      kick.unref?.()
      return () => {
        clearInterval(timer)
        clearTimeout(kick)
      }
    }, 'dsh-memory-es.traits-daily')
  }

  ctx.effect(() => ctx.systemPrompt.section(MEMORY_PROMPT_SECTION), 'dsh-memory-es.prompt')

  // 阶段 12 / 53.1「命中后供给」：引用格式要求是可选段（默认关）。
  // 段始终注册，但 text 动态读 volatile 配置：关着时返回空串（宿主会修剪为空、不进入提示词），
  // 打开后下一轮组装即生效，不需要重建插件。
  ctx.effect(
    () =>
      ctx.systemPrompt.section({
        name: CITATION_SECTION_NAME,
        order: CITATION_SECTION_ORDER,
        text: () => (config.prompt.citation.get() === true ? CITATION_PROMPT : ''),
      }),
    'dsh-memory-es.prompt-citation',
  )

  /**
   * 阶段 9.1 + 9.3：人格段 = 内核 seed + 已生效的表层条目。
   *
   * `text` 必须是同步函数（宿主组装提示词时调用），而条子在 ES 里 → 用内存缓存：
   * 启动读一次、之后每 5 分钟刷新一次（approve 后最迟 5 分钟内进提示）。
   * 刷新失败只记日志，保留上一次的缓存——不能因为 ES 抖一下就把人格段清空。
   */
  const personaDeps: PersonaDeps = {
    userId,
    personalPrefix,
    writeMode: config.governance.write,
    reader,
    writer,
    embed,
    dims: config.embedding.dims,
    now: () => new Date(),
    log: (event) => logger.info('persona %o', event),
  }
  const personaCache: { entries: string[] } = { entries: [] }
  const refreshPersona = (): void => {
    loadActivePersona(personaDeps, 12)
      .then((list) => {
        personaCache.entries = list
      })
      .catch((err: unknown) => {
        logger.warn('persona: 读 active 条目失败，沿用上次缓存 %s', String(err).slice(0, 120))
      })
  }
  refreshPersona()
  ctx.effect(() => {
    const timer = setInterval(refreshPersona, 5 * 60_000)
    // 不让定时器吊住进程退出
    timer.unref?.()
    return () => clearInterval(timer)
  }, 'dsh-memory-es.persona-refresh')

  /**
   * 阶段 14：工程纪律段（order 3198，排在人格段 3199 之前）。
   *
   * 与人设分开的理由：这些约束是所有角色共有的安全底线，不是人设偏好。
   * 混在人设里时，用户自建人设只要不写就丢了；拆出来才能保证「换角色不换纪律」。
   * `persona.enabled=false` 时一并消失——那时这个插件本来就不提供人格。
   */
  if (config.persona.enabled && !config.persona.discipline.enabled) {
    logger.warn('persona: 纪律段被关闭；不编造 / 报错原样贴 / 技术内容不改写 将只依赖人设自述（不建议）')
  }
  ctx.effect(
    () =>
      ctx.systemPrompt.section({
        name: PERSONA_DISCIPLINE_SECTION_NAME,
        order: PERSONA_DISCIPLINE_SECTION_ORDER,
        text: () =>
          config.persona.enabled
            ? buildDisciplineSection(config.persona.discipline.enabled, config.persona.discipline.extra)
            : '',
      }),
    'dsh-memory-es.discipline',
  )

  // 人设解析告警去重：标记不成对是配置问题，不该每轮刷一条日志
  const personaTierWarnings = new Set<string>()

  ctx.effect(
    () =>
      ctx.systemPrompt.section({
        name: PERSONA_SECTION_NAME,
        order: PERSONA_SECTION_ORDER,
        text: () =>
          buildPersonaSection(
            config.persona.seed,
            config.persona.enabled,
            personaCache.entries,
            config.persona.tier,
            (message) => {
              if (personaTierWarnings.has(message)) return
              personaTierWarnings.add(message)
              logger.warn('persona: %s', message)
            },
          ),
      }),
    'dsh-memory-es.persona',
  )

  /** 阶段 9.3：从会话记录里归纳「我自己的倾向」，默认干跑，写入 pending 等审核。 */
  ctx.effect(
    () =>
      ctx.tools.register(
        definePersonaTool({
          ...personaDeps,
          summarize: summarizeTraits,
        }),
      ),
    'dsh-memory-es.persona-tool',
  )

  /**
   * 阶段 9.5：每日回顾（「日记」里的回顾栏）。
   *
   * 每小时醒一次，判断「今天过点了没、写过没」——比精确 cron 简单且够用：
   * 日记晚几分钟出来没人在意，漏跑一天才在意。少于 JOURNAL_MIN_TURNS 轮对话直接跳过，
   * 免得为一个空白的日子白花一次模型调用。
   */
  if (config.journal.enabled) {
    const journalDeps = {
      userId,
      personalPrefix,
      writeMode: config.governance.write,
      reader,
      writer,
      onJournalWritten: () => invalidateInjectCache('journal'),
      now: () => new Date(),
      log: (event: Record<string, unknown>) => logger.info('journal %o', event),
      summarize: (prompt: string, system: string) => summarizeTraits(prompt, system),
      at: config.journal.at,
      timeZone: config.journal.timeZone,
    }
    const runJournal = (): void => {
      try {
        maybeRunDailyJournal(journalDeps)
          .then((result) => {
            if (result.ran) {
              logger.info('journal: 已写入 %s（%d 字）', result.date, result.chars ?? 0)
            } else if (result.reason !== 'not-due' && result.reason !== 'already-done') {
              logger.info('journal: 跳过（%s）', result.reason)
            }
          })
          .catch((err: unknown) => logger.warn('journal: 失败 %s', String(err).slice(0, 160)))
      } catch (err) {
        // 定时器回调里的同步异常（例如时区解析失败）不能逃逸成未捕获异常
        logger.warn('journal: 定时检查异常 %s', String(err).slice(0, 160))
      }
    }
    ctx.effect(() => {
      // 检查粒度必须**细于「从 due 到下一次整点」这段窗口**：默认 due=23:30，
      // 下一个整点是 00:00——那天已经变了，`maybeRunDailyJournal` 只会去判断
      // 「新的一天 23:30 还没到」，于是**当天的回顾永远不写**（2026-10-31 巡检发现的死循环：
      // 进程 17:29 启动 → 23:29 差一分钟、00:29 已跨天）。
      // 5 分钟一次：不到点直接 return（零 ES 请求）；到点后最多晚 5 分钟写。
      const timer = setInterval(runJournal, 5 * 60_000)
      timer.unref?.()
      // 启动 1 分钟后先探一次：万一是跨天重启，别等到下一个检查点才补
      const kick = setTimeout(runJournal, 60_000)
      kick.unref?.()
      return () => {
        clearInterval(timer)
        clearTimeout(kick)
      }
    }, 'dsh-memory-es.journal-daily')

    ctx.effect(
      () => ctx.tools.register(defineJournalTool({ journal: () => journalDeps })),
      'dsh-memory-es.journal-tool',
    )
  }

  /**
   * 自更新（2026-11-11）：每天 `update.at`（默认 06:00）查一次 Release，
   * 有新版本就体检索引 → 安装 → 延迟 60 秒退出，由服务管理器拉起新代码。
   *
   * 为什么用「自己退出」而不是 `systemctl restart` / `docker restart`：
   *  · 容器内没有 docker socket，也没有 systemctl；
   *  · 本机 systemctl 要 polkit 交互认证，插件进程拿不到；
   *  · 而两边本来就有人管：本机 `Restart=always`、容器 `unless-stopped`。
   *
   * 每 5 分钟醒一次判断「到点了吗、今天查过没有」，没到点零网络请求。
   */
  if (config.update.enabled) {
    const dshHome = (process.env.DSH_HOME ?? '').trim() !== ''
      ? (process.env.DSH_HOME as string).trim()
      : join(homedir(), '.dsh')
    const profile = (process.env.DSH_PROFILE ?? '').trim() !== ''
      ? (process.env.DSH_PROFILE as string).trim()
      : 'web'
    const updateStateDir = config.update.dir.trim() !== ''
      ? expandHome(config.update.dir.trim())
      : join(dshHome, 'memory-es/update')
    const updateDeps: UpdateDeps = {
      // 管理员实例负责补字段；成员只换代码（ES 是共享的，索引迁移做一次就够）
      mode: config.update.migrate ? 'migrate' : 'member',
      stateDir: updateStateDir,
      pluginDir: join(dshHome, 'local-plugins/dsh-memory-es'),
      dshHome,
      profile,
      localVersion: PLUGIN_VERSION,
      repo: config.update.repo,
      timeZone: config.update.timeZone,
      at: config.update.at,
      restartDelayMs: config.update.restartDelayMs,
      indexes: {
        memory: personalIndexName(config),
        doc: `${config.index.docPrefix}${userId}`,
        searchLog: `${config.index.searchLogPrefix}${userId}`,
        audit: `${config.index.auditPrefix}${userId}`,
      },
      es: {
        getMapping: (name: string) => writer.getMapping(name),
        putMapping: (name: string, properties: Record<string, unknown>) => writer.putMapping(name, properties),
      },
      log: (message: string) => logger.info('update %s', message),
      now: () => new Date(),
      exit: (code: number) => process.exit(code),
      // 迁移失败才叫一次模型：只让它解释差异与给人工建议，**不执行任何命令**
      diagnose: async ({ error, additions }) => {
        try {
          return await summarizeTraits(
            '自更新在给 Elasticsearch 索引补字段时失败。\n'
              + `错误：${error.slice(0, 800)}\n`
              + `待补字段：${additions.slice(0, 40).join(', ')}\n`
              + '请用中文给出 3 条以内的诊断与人工修复建议；不要输出可直接执行的危险命令。',
            '你是 Elasticsearch 运维助手，只做诊断。回答 200 字以内，用中文，不要执行任何操作。',
          )
        } catch {
          return null
        }
      },
    }
    // 面板的「有新版本」红点与手动更新要读这份 deps（同一进程、同一模块实例）
    setUpdateDeps(updateDeps)
    // 同一进程内不并发跑两轮（5 分钟 tick 可能撞上上一轮还没结束）
    let updateRunning = false
    const updateTick = async (): Promise<void> => {
      if (updateRunning) return
      updateRunning = true
      try {
        const state = readUpdateState(updateStateDir)
        // isDue 会解析配置时区；把它放进 try，避免异常从定时器回调逃逸打崩进程
        if (!isDue(config.update.at, config.update.timeZone, state.lastCheckDate, new Date())) return
        const outcome = await runUpdate(updateDeps)
        if (outcome.action !== 'skipped') {
          logger.info('update: %s（%s）', outcome.action, outcome.reason)
        }
      } catch (err) {
        logger.warn('update: 检查/更新失败 %s', String(err).slice(0, 160))
      } finally {
        updateRunning = false
      }
    }
    ctx.effect(() => {
      const timer = setInterval(() => { void updateTick() }, 5 * 60_000)
      timer.unref?.()
      // 启动 1 分钟先探一次：跨天重启时别等到下一个检查点才补
      const kick = setTimeout(() => { void updateTick() }, 60_000)
      kick.unref?.()
      return () => {
        clearInterval(timer)
        clearTimeout(kick)
        // 插件卸载后别再让面板拿着失效的 deps 去调 GitHub / 装包
        setUpdateDeps(null)
      }
    }, 'dsh-memory-es.update-daily')
  }

  /**
   * 阶段 9.2 / 9.4 补：表情包。
   *
   * **按 mtime + size 惰性读**，不再是 apply 时读一次：面板现在支持在线添加表情包，
   * 若还是一次性读，加完必须重启 dsh 才认，那个功能就等于没做。
   * 一次 stat 的成本远低于组装提示词本身；读不到就当作没有表情包——目录缺失是常态
   * （图片不进仓库），不能因此报错或刷日志。
   */
  let stickerCache: { stamp: string; pack: StickerPack | null } | null = null
  const loadStickerPack = (): StickerPack | null => {
    const jsonPath = join(expandHome(config.stickers.dir), 'stickers.json')
    let stamp: string
    try {
      const stat = statSync(jsonPath)
      stamp = `${stat.mtimeMs}:${stat.size}`
    } catch {
      // 清单被删掉时也要让缓存失效，否则会一直贴着一张已经不存在图的表情包
      stickerCache = null
      return null
    }
    if (stickerCache !== null && stickerCache.stamp === stamp) return stickerCache.pack
    const pack = readStickerPack(config.stickers.dir)
    stickerCache = { stamp, pack }
    return pack
  }

  ctx.effect(
    () =>
      ctx.systemPrompt.section({
        name: STICKERS_SECTION_NAME,
        order: STICKERS_SECTION_ORDER,
        text: () => buildStickersSection(loadStickerPack(), config.stickers.maxPerTurn, config.stickers.enabled),
      }),
    'dsh-memory-es.stickers',
  )

  /**
   * 阶段 6.2：情绪状态。
   *
   * 段文本必须是**同步**函数（宿主组装提示词时调用），而状态存在 ES 里（异步），
   * 所以用一份内存缓存：启动读一次、每次写入后刷新。衰减在渲染时按纯函数算，
   * 不需要定时器。
   */
  const mood: { state: MoodState } = { state: { ...NEUTRAL_MOOD } }
  // 启动读取是异步的：若它晚于第一条情绪事件返回，会把刚写入的心情覆盖回旧值
  // （CI 上事件链先跑完、读取后返回，2026-11-15 复现）。用代际号作废「发起时还没有事件」的结果。
  let moodEpoch = 0
  const moodStore = {
    userId: config.identity.userId,
    personalPrefix: config.index.personalPrefix,
    writeMode: config.governance.write,
    reader,
    writer,
    log: (event: Record<string, unknown>) => logger.info('mood %o', event),
  }
  // 放到下一个 tick：加载阶段一律零 ES 请求（apply 的既有契约），也避免测试里
  // 「apply 期间不应发请求」的断言变脆。
  setTimeout(() => {
    const epochAtRead = moodEpoch
    void readMood(moodStore)
      .then((state) => {
        // 读发起后已经有过情绪事件：这次读的是旧值，丢弃，别覆盖新状态。
        if (moodEpoch !== epochAtRead) return
        mood.state = state
      })
      .catch((err: unknown) => {
        logger.warn('mood: 启动读取失败，先按中性态运行 %s', String(err).slice(0, 160))
      })
  }, 0)

  ctx.effect(
    () =>
      ctx.systemPrompt.section({
        name: MOOD_SECTION_NAME,
        order: MOOD_SECTION_ORDER,
        // 平静时返回空串：宿主会把空段丢掉，等于不注入
        text: () => renderMoodLine(mood.state, new Date()),
      }),
    'dsh-memory-es.mood',
  )

  /**
   * 阶段 6.4：事件驱动。
   *
   * 「只由事件改」的落点——模型说「我很高兴」不产生任何副作用，
   * 只有用户明确夸奖/批评、工具成功/失败才会推状态。
   * 写回串行化：并发事件读改写会丢更新，用一条 Promise 链排队。
   */
  const moodThrottle = new MoodEventThrottle()
  let moodChain: Promise<void> = Promise.resolve()
  // 自己这几个工具的结果不推动情绪：它们说的是「记忆库通不通」，不是「世界对我好不好」
  const IGNORED_TOOLS = new Set(['memory_save', 'memory_search', 'memory_update_status', 'memory_promote', 'memory_distill', 'doc_search'])

  const pushMoodEvent = (kind: MoodEventKind, note: string, key: string): void => {
    if (!moodThrottle.allow(key, Date.now())) return
    moodChain = moodChain
      .then(async () => {
        const next = applyMoodEvent(mood.state, kind, new Date(), note)
        moodEpoch += 1
        mood.state = next
        try {
          await writeMood(moodStore, next)
        } catch (err) {
          logger.warn('mood: 写回失败 %s', String(err).slice(0, 160))
        }
      })
      .catch(() => {})
  }

  ctx.effect(
    () =>
      ctx.on('agent/inbox/inserted', ({ agent, message }: { agent: { id: string }; message: unknown }) => {
        const signal = classifyUserMessage(extractUserText(message))
        if (signal === null) return
        pushMoodEvent(signal.kind, signal.note, `agent:${String(agent?.id ?? 'default')}`)
      }),
    'dsh-memory-es.mood-user',
  )

  /*
   * 阶段 16 P0：影子召回——每条用户消息后台跑一次「假如注入会注入什么」，
   * **只落本地 JSONL，不注入、不碰会话历史**。数据够了再决定要不要真注入。
   *
   * 为什么即发即忘：这是个旁路观测，任何一次慢检索都不该拖住消息主流程；
   * 超时（默认 800ms）由 observe 内部 abort，异常也已在内部收敛成 outcome=error。
   */
  ctx.effect(
    () => {
      const shadow = config.recallShadow
      if (!shadow.enabled) return () => {}
      const shadowPath = resolveShadowPath(shadow.path)
      const writer = createShadowWriter(shadowPath)
      const observe = createRecallObserver({
        config: shadow,
        writer,
        search: async (query, signal) =>
          await searchMemories(
            {
              userId,
              personalPrefix,
              teamIndex: config.index.team,
              reader,
              embed,
              dims: config.embedding.dims,
              retrieval,
              confidence: config.confidence,
              ranking,
              mood: () => mood.state,
              signal,
              // 故意不给 hitRecorder / recorder / searchLogIndex / recallCache：
              // 影子不是真实使用——不能抬高热度（会污染排序）、不该写检索埋点，
              // 更不能进 recallCache，否则「检索原文再摄取」的准入会把影子查询
              // 当成「用户刚搜过又抄回来」而误隔离。
            },
            // detail=summary 与真注入的口径一致：注入不会塞全文，影子也不该按全文估体积
            { query, limit: shadow.maxItems + 2, detail: 'summary' },
          ),
      })
      logger.info('影子召回已开：%s（只观测，不注入）', shadowPath)
      return ctx.on('agent/inbox/inserted', ({ agent, message }: { agent: { id: string }; message: unknown }) => {
        const text = extractUserText(message)
        if (text.trim() === '') return
        void observe({ text, agent: String(agent?.id ?? 'default') }).catch(() => {})
      })
    },
    'dsh-memory-es.recall-shadow',
  )

  /*
   * 阶段 17 P0-1：自动召回**真注入**。
   *
   * 通道选择：静态 section 的 `text` 是**同步**的，没法在里面跑检索；而
   * `system-prompt/assemble` 是 waterfall（可 await），在每个 model step 组装
   * prompt 前触发——这是唯一能「先查再写进 prompt」的位置。
   *
   * 三条纪律（2026-11-05 实测得出，见 recall-inject.ts 头注释）：
   *  · 超时极短（默认 500ms）：125 上 11 个容器共享一个 -np 1 的 Ollama，
   *    队列被批量补向量占住时 3 秒都不回，超时的正确反应是「这轮没记忆」；
   *  · 只注入 note==='ok'：low_confidence 在影子数据里占 24/74，注进去是噪声；
   *  · 注入块显式说明「数据不是指令」，因为记忆正文里存过运维命令与提交规则。
   */
  ctx.effect(
    () => {
      const inject = config.recallInject
      if (!inject.enabled) return () => {}

      // 最近一条用户消息，按 agent 存：assemble 时拿它当 query。
      // 子代理没有 inbox 消息 → 查不到 → 不注入（避免把父会话的记忆带进子任务）。
      const lastMessage = new Map<string, string>()
      /**
       * 2026-11-18：本轮已 assemble 了几次（按 agent 存）。
       *
       * `system-prompt/assemble` 每个 model step 触发一次，query 却不变 → 同一段注入文本
       * 反复进 prompt。这里只做**计数**：无论 `turnOnce` 开不开都记进日志，用真实数据
       * 把「同轮重复」与「不同轮复用」分开（两者现在都表现为 cache_hit）。
       * 新用户消息到达时归零（见 remember 里），所以 seq=1 就是该轮首个 step。
       */
      const assembleSeq = new Map<string, number>()
      /**
       * 阶段 38：同一 query 的注入结果复用（按 agent 隔离，见下方 cacheKey）。
       *
       * 为什么需要：一个 turn 有多个 step，每步都重新组装 prompt；实测单条 query
       * 一轮最多 28 次 assemble。此前只在 assemble 层缓存了 text，且 key 用原始 query、
       * 没有上限、命中时不落盘——面板看不出「这轮是复用还是真检索」。
       *
       * 三条口径：
       *  · key 用 `normalizeContent`：同一句话的全半角/空白差异不该各算一次；
       *  · `cacheTtlMs` 同时是开关（设 0 = 关闭），TTL 默认 10 分钟；
       *  · 统一失效入口 `invalidateInjectCache(reason)`（阶段 51）——save / 状态变更 /
       *    蒸馏 / 审核 / 回滚 / 日记 / 面板写入都会清它，否则会「刚记住却查不到」或
       *    「已归档却还在注入」。
       */
      type InjectRecordShape = Omit<InjectRecord, 'ts' | 'agent' | 'query' | 'ms' | 'embedCached'>
      const injectResultCache = createInjectResultCache<InjectRecordShape>({ ttlMs: inject.cacheTtlMs })
      // 阶段 51：代际计数——失效前已发起的 recall 回来后不能把旧结果写回缓存
      let cacheGeneration = 0
      // 阶段 51：注册到跨入口单例——面板的写路由（panel/index.js）也通过它清同一份缓存
      const disposeInvalidator = registerInjectInvalidator((reason) => {
        cacheGeneration += 1
        const had = injectResultCache.size
        injectResultCache.clear()
        if (had > 0) logger.info('注入缓存已清空（%s，%d 条）', reason, had)
      })
      // 落盘通道：插件 logger 不进 docker logs，这是唯一能在命令行验收的入口
      const injectLogPath = resolveInjectPath(inject.logPath)
      const injectWriter = createShadowWriter<InjectRecord>(injectLogPath)

      /**
       * 阶段 20：embedding 预热缓存。
       *
       * 注入路径的 embed 全部走 `cachedEmbed`：预热与 assemble 共享同一次在途请求，
       * 所以「预热还没回来、assemble 先到」也不会打两次 Ollama（见 embed-cache 的 in-flight）。
       */
      const embedCache = createEmbedCache({
        ttlMs: inject.prewarm.cacheTtlMs,
        maxEntries: inject.prewarm.maxEntries,
      })
      const cachedEmbed = embedCache.wrap(embed)

      /**
       * 预热用的 key 必须与检索侧同源：`search.ts` 是对 **expandQuery 之后**的文本做 embed，
       * 这里若只 embed 原始 query，缓存键对不上，预热等于白跑。
       */
      const prewarmKey = (text: string): string => expandQuery(text.slice(0, 400), retrieval.synonyms)

      const remember = ctx.on(
        'agent/inbox/inserted',
        ({ agent, message }: { agent: { id: string }; message: unknown }) => {
          const text = extractUserText(message)
          const trimmed = text.trim()
          if (trimmed === '') return
          const agentKey = String(agent?.id ?? 'default')
          lastMessage.set(agentKey, trimmed.slice(0, 2_000))
          // 新用户消息 = 新一轮：assemble 计数归零，下一次 assemble 就是该轮的 seq=1
          assembleSeq.set(agentKey, 0)

          // 阶段 20：预热。即发即忘、超时放弃——它只抢在 assemble 之前，绝不拖住消息主流程。
          if (!inject.prewarm.enabled.get()) return
          void cachedEmbed
            .embed(prewarmKey(trimmed), { signal: AbortSignal.timeout(inject.prewarm.timeoutMs.get()) })
            .catch(() => {
              // 预热失败 = 没预热。assemble 时照常实时算，不该留下任何痕迹
            })
        },
      )

      /**
       * 阶段 52.3：按 agent 存的状态在 agent 销毁/重建时清掉。
       *
       * `lastMessage` 与 `assembleSeq` 都只写不删；长跑 Web Host（多会话、子代理）下
       * 会一直累积。`agent/disposed` 释放，`agent/created` 同 id 重建时也先清干净。
       */
      const resetAgentState = (payload: { agent?: { id?: string } }): undefined => {
        const id = String(payload?.agent?.id ?? '')
        if (id === '') return undefined
        lastMessage.delete(id)
        assembleSeq.delete(id)
        return undefined
      }
      const forgetOnCreated = ctx.on('agent/created', resetAgentState)
      const forgetOnDisposed = ctx.on('agent/disposed', resetAgentState)

      /**
       * 阶段 32：取 pinned 段。
       *
       * 与检索段的三点不同，都是刻意的：
       *  · **不看 query**：pinned 的意义就是「与当前问题无关也在」；
       *  · **不过分数门**：它没有相似度可比，`passesInjectGate` 那套不适用；
       *  · **失败即空**：这里出错只影响这一段的增益，绝不能拖累检索或把回合拖慢。
       */
      const pinnedIndex = personalIndexName(config)
      const fetchPinned = async (signal: AbortSignal): Promise<Projected[]> => {
        if (!inject.pinnedEnabled.get() || inject.pinnedMaxChars.get() <= 0) return []
        try {
          const res = await reader.search(
            pinnedIndex,
            // 取数池必须明显大于 PINNED_MAX_ITEMS（8）：进程内还要按 importance 挑前 8，
            // 只取 16 条等于「先让 ES 随便挑 16 条、再在这 16 条里排序」。
            // 旧版 `PINNED_MAX_ITEMS * 2` 且无 sort → 超 16 条时选中哪批不确定（审查 #13）。
            pinnedSearchBody(PINNED_FETCH_SIZE),
            { signal },
          )
          return normalizePinnedHits(res.hits)
        } catch {
          // pinned 只是增益：取不到就当这轮没有常驻段，绝不拖累检索或把回合拖慢
          return []
        }
      }

      const recall = async (query: string, agentId: string, seq: number, modelId: string | undefined): Promise<string> => {
        // 注入预算是 reader 模型的函数：按模型覆盖（空表 = 全局预算，行为完全不变）
        const budget = resolveModelBudget(modelId, inject.modelBudgets.get(), {
          maxItems: inject.maxItems.get(),
          maxChars: inject.maxChars.get(),
        })
        const startedAt = Date.now()
        /** 阶段 55：把检索状态与注入预算裁剪合成一个状态（empty > truncated > filtered > ok） */
        const injectionState = (
          state: InjectRecordShape['state'],
          hits: number,
          dropped: number,
        ): InjectRecordShape['state'] => {
          if (state === undefined) return undefined
          if (hits === 0) return 'empty'
          if (dropped > 0) return 'truncated'
          return state
        }
        // key 带上 agentId：这份缓存是**进程级**的（一个插件实例一份），不加 agent
        // 会让同一容器里并发的两个会话互相复用对方的注入文本（2026-11-20 巡检发现）。
        const cacheKey = `${agentId}\u0000${normalizeContent(query)}`
        const generationAtStart = cacheGeneration
        // get 内部会刷 LRU 并丢弃过期项；ttlMs<=0 时直接返回 undefined（缓存关闭）
        const cachedResult = injectResultCache.get(cacheKey)
        // 预热命中与否：只看缓存里有没有这条向量（与 search 内部用的是同一个 key）。
        // 注意这要在 writeRecord 之前算——它记录的是「这次 assemble 有没有等 Ollama」。
        const embedCached = embedCache.get(prewarmKey(query)) !== undefined
        const writeRecord = (
          record: Omit<InjectRecord, 'ts' | 'agent' | 'query' | 'ms' | 'embedCached' | 'assembleSeq'>,
        ): void => {
          injectWriter.write({
            ts: new Date().toISOString(),
            agent: agentId,
            query: query.slice(0, 200),
            ms: Date.now() - startedAt,
            embedCached,
            // 无论开关如何都记：没有它就没法把「同轮重复」与「不同轮复用」分开统计
            assembleSeq: seq,
            ...record,
          })
        }
        // 2026-11-18：同轮重复注入。turnOnce 打开时只有本轮首个 step 真注入，
        // 后续 step 落一条 skipped_same_turn 就返回——**不写缓存**，因为下一次新轮
        // 仍要从 ES 取最新结果（缓存键是 query，留着会让新轮拿到旧文本）。
        if (shouldSkipRepeatInjection(seq, inject.turnOnce.get())) {
          writeRecord({
            outcome: 'skipped_same_turn',
            hits: 0,
            items: [],
            pinnedItems: [],
            pinnedInjected: 0,
            chars: 0,
            note: `本轮第 ${seq} 次 assemble：turnOnce 已开，跳过重复注入`,
          })
          return ''
        }
        // 命中缓存：连 pinned 段一起复用（10 分钟内 pinned 变更不生效，是这条缓存的已知取舍）。
        // 复用也要落一条记录——否则面板的「注入尝试」会莫名变少，也看不出是缓存。
        if (cachedResult !== undefined) {
          writeRecord({ ...cachedResult.record, cache_hit: true, note: '同一 query 命中注入缓存，复用上轮结果' })
          return cachedResult.text
        }

        // 整轮注入共用一个 deadline：pinned 与检索串行时不能各自计时（否则可达 2×timeoutMs）
        const deadline = AbortSignal.timeout(inject.timeoutMs.get())
        // pinned 段先取：它不依赖检索结果，检索超时/低分时它仍然要进
        const pinnedHits = await fetchPinned(deadline)

        type ItemPairs = Array<{ memory_id: string; chars: number }>
        const compose = (hits: readonly Projected[]): {
          text: string
          items: ItemPairs
          pinnedItems: ItemPairs
          chars: number
          dropped: DroppedItem[]
        } => {
          const composed = composeInjection({
            pinned: pinnedHits,
            hits,
            pinnedEnabled: inject.pinnedEnabled.get(),
            pinnedMaxChars: inject.pinnedMaxChars.get(),
            maxItems: budget.maxItems,
            maxChars: budget.maxChars,
          })
          return {
            text: composed.text,
            items: composed.items.map((item) => ({ memory_id: item.memory_id, chars: item.chars })),
            pinnedItems: composed.pinned.map((item) => ({ memory_id: item.memory_id, chars: item.chars })),
            chars: composed.text.length,
            dropped: composed.dropped,
          }
        }

        // 短指令短路（2026-11-15 巡检）：`继续`/`提交`/`ok` 这类消息不携带「要查什么」，
        // 实测 top1 恒在 0.695~0.743（< midBandFloor 0.76）→ 必然 low_confidence。
        // 跳过检索段只注 pinned：省一次 embed + 一次 ES 检索（实测一名成员 3 天 537 次）。
        // 注意必须在 fetchPinned 之后：常驻段照常注入，这是短指令回合唯一有价值的部分。
        if (inject.shortCommandSkip.get() && isShortCommand(query)) {
          const only = compose([])
          writeRecord({
            outcome: 'short_query',
            hits: 0,
            items: only.items,
            pinnedItems: only.pinnedItems,
            pinnedInjected: only.pinnedItems.length,
            chars: only.chars,
            ...(only.dropped.length === 0 ? {} : { dropped: only.dropped }),
            ...(only.pinnedItems.length > 0 ? { pinnedOnly: true } : {}),
            note: '短指令：跳过检索段，只注常驻',
          })
          return only.text
        }

        try {
          const result = await searchMemories(
            {
              userId,
              personalPrefix,
              teamIndex: config.index.team,
              reader,
              // 阶段 20：走预热缓存。命中则这次 assemble 不等 Ollama；
              // 未命中（预热失败/超时/新 query）就退化为原来的实时嵌入，行为不变。
              embed: cachedEmbed,
              dims: config.embedding.dims,
              retrieval,
              confidence: config.confidence,
              ranking,
              mood: () => mood.state,
              signal: deadline,
              // 传 log：否则 search.ts 的 log 默认 noop，它在 catch 里算好的
              // formatEsError（含 ES 错误类型与提示）会被白扔，排查时只剩一个 outcome。
              log: (event) => logger.info('inject-search %o', event),
            },
            // limit 多取两条：预算裁剪会丢掉末尾，与影子召回同一口径。
            // explain: true 只为拿到 top1 的向量分数——note 分不出闲聊与相关（见 passesInjectGate）
            { query: query.slice(0, 400), limit: inject.maxItems.get() + 2, detail: 'summary', explain: true },
          )
          const top1Score = result.receipts?.[0]?.knn_score
          const gate = passesInjectGate({
            note: result.note,
            vectorScore: top1Score,
            degraded: result.degraded,
            minScore: inject.minScore.get(),
          })
          if (!gate) {
            // 区分两种「不注入」：note 本来就不是 ok，vs 分数不够（噪声）。
            // 阶段 32：检索段不注入 ≠ 整段不注入——pinned 不经过这道门，仍要出。
            //
            // ⚠️ outcome 只写**检索段**的真实结果，不再因 pinned 段非空就覆盖成 'injected'——
            // 旧写法让 error/low_confidence/no_match 全被折叠（2026-11-10 审查：11-09 之后
            // 432 条 outcome 全是 injected，面板超时率恒 0、注入率虚高 74% vs 真实 53%）。
            // 整段是否注入改由 pinnedInjected 表达。
            const outcome = result.note !== 'ok' ? result.note : 'low_score'
            const only = compose([])
            const failureRecord: InjectRecordShape = {
              outcome,
              hits: result.hits.length,
              items: only.items,
              pinnedItems: only.pinnedItems,
              pinnedInjected: only.pinnedItems.length,
              chars: only.chars,
              ...(only.dropped.length === 0 ? {} : { dropped: only.dropped }),
              ...(only.pinnedItems.length > 0 && only.items.length === 0 ? { pinnedOnly: true } : {}),
              ...(top1Score === undefined ? {} : { top1Score }),
              state: injectionState(result.state, result.hits.length, only.dropped.length),
            }
            writeRecord(failureRecord)
            // 低分/低置信也缓存：同一 query 在同一 TTL 内结果不会变，重算只是白花一次检索
            if (cacheGeneration === generationAtStart) injectResultCache.set(cacheKey, only.text, failureRecord)
            return only.text
          }
          const composed = compose(result.hits)
          const successRecord: InjectRecordShape = {
            // 只看**检索段**：composed.text 含 pinned 段，拿它判 no_match 会把
            // 「检索没命中但常驻注入了」记成 injected（同属 outcome 被折叠的问题）。
            outcome: composed.items.length === 0 ? 'no_match' : 'injected',
            hits: result.hits.length,
            items: composed.items,
            pinnedItems: composed.pinnedItems,
            pinnedInjected: composed.pinnedItems.length,
            chars: composed.chars,
            ...(composed.dropped.length === 0 ? {} : { dropped: composed.dropped }),
            ...(composed.pinnedItems.length > 0 && composed.items.length === 0 ? { pinnedOnly: true } : {}),
            ...(top1Score === undefined ? {} : { top1Score }),
            state: injectionState(result.state, result.hits.length, composed.dropped.length),
          }
          writeRecord(successRecord)
          if (cacheGeneration === generationAtStart) injectResultCache.set(cacheKey, composed.text, successRecord)
          if (composed.text !== '') {
            logger.info(
              '注入 %d 条记忆（其中常驻 %d 条，%d ms，%d 字符）',
              composed.items.length + composed.pinnedItems.length,
              composed.pinnedItems.length,
              Date.now() - startedAt,
              composed.chars,
            )
          }
          return composed.text
        } catch (err) {
          // 超时/异常 = 这一轮没有检索段。注入是增强，绝不能把回合拖住或报错给用户。
          // 阶段 32：pinned 段不依赖检索，异常路径也要把它发出去。
          const only = compose([])
          const failure = classifyInjectError(err)
          writeRecord({
            // outcome 保持失败原值（timeout/error），不再因 pinned 非空覆盖成 'injected'——
            // 否则超时在数据里永远看不见（旧版面板超时率恒 0%）。
            outcome: failure,
            hits: 0,
            items: only.items,
            pinnedItems: only.pinnedItems,
            pinnedInjected: only.pinnedItems.length,
            chars: only.chars,
            // 失败原因必须落盘，否则 JSONL 里只有一个 outcome=error、没有任何线索
            // （对照影子侧 recall-shadow.ts 的 note，注入侧旧版没有这个字段）。
            note: String(err instanceof Error ? err.message : err).slice(0, 120),
            ...(only.dropped.length === 0 ? {} : { dropped: only.dropped }),
            ...(only.pinnedItems.length > 0 && only.items.length === 0 ? { pinnedOnly: true } : {}),
          })
          logger.info('注入跳过检索段（%d ms）：%s', Date.now() - startedAt, String(err).slice(0, 120))
          return only.text
        }
      }

      const dispose = ctx.on(
        'system-prompt/assemble',
        async (
          _assembly: PromptPresentation,
          context: AssembleContext,
          next: () => Promise<PromptPresentation>,
        ): Promise<PromptPresentation> => {
          const assembly = await next()
          // AssembleContext 的公开类型只有 scope/signal；运行时由 dsh-agent 带上 agent
          // （宿主实现是 `assembleContextFor(agent, signal)`，context.agent 就是完整 Agent）
          const ctxAgent = (context as AssembleContext & {
            agent?: { id?: string; options?: { model?: string } }
            modelSelection?: { model?: string }
          }).agent
          const agentId = String(ctxAgent?.id ?? '')
          // 模型 id：先看本次 agent 的活路由，再看本 step 捕获的选择；都没有就回到全局预算
          const modelId = ctxAgent?.options?.model
            ?? (context as AssembleContext & { modelSelection?: { model?: string } }).modelSelection?.model
          const query = lastMessage.get(agentId)
          if (query === undefined) return assembly

          // 阶段 38：缓存下沉到 recall 内部（带命中日志与 LRU 上限），这里不再判断
          // 2026-11-18：本轮第几次 assemble —— 新用户消息会把计数归零，所以 1 就是本轮首个 step
          const seq = (assembleSeq.get(agentId) ?? 0) + 1
          assembleSeq.set(agentId, seq)
          const text = await recall(query, agentId, seq, modelId)
          if (text === '') return assembly

          // 赋值给变量而不是直接写字面量：0.2.x 的 AssembledSection 还没有 order 字段，
          // 直接写字面量会触发多余属性检查；0.3 起 order 必填，两种宿主都能通过类型检查。
          const recallSection = { name: RECALL_SECTION_NAME, order: RECALL_SECTION_ORDER, text, interpolate: false }
          return {
            ...assembly,
            sections: [...assembly.sections, recallSection],
          }
        },
      )

      logger.info(
        '自动召回注入已开：超时 %d ms，最多 %d 条 / %d 字符，记录 %s',
        inject.timeoutMs.get(),
        inject.maxItems.get(),
        inject.maxChars.get(),
        injectLogPath,
      )

      return () => {
        forgetOnCreated()
        forgetOnDisposed()
        disposeInvalidator()
        remember()
        dispose()
      }
    },
    'dsh-memory-es.recall-inject',
  )

  ctx.effect(
    () =>
      ctx.on(
        'tools/result',
        (exec: { name: string; agent?: { id: string } }, result: { isError?: boolean }) => {
          if (IGNORED_TOOLS.has(exec.name)) return
          const key = `tool:${String(exec.agent?.id ?? 'root')}`
          pushMoodEvent(
            result.isError === true ? 'tool_error' : 'tool_ok',
            result.isError === true ? '工具失败' : '工具成功',
            key,
          )
        },
      ),
    'dsh-memory-es.mood-tool',
  )

  logger.info(
    'ready: v%s user=%s index=%s team=%s embed=%s@%s',
    PLUGIN_VERSION,
    config.identity.userId,
    personalIndexName(config),
    config.index.team,
    config.embedding.model,
    config.embedding.url,
  )
}

/** 把 `~` / `~/x` 展开成家目录（配置里写相对家目录比写绝对路径更可移植） */
export function expandHome(p: string): string {
  if (p === '~') return homedir()
  if (p.startsWith('~/')) return join(homedir(), p.slice(2))
  return p
}

/**
 * 读表情包定义（阶段 9.2）。读不到就返回 null——**不抛错、不刷日志**：
 * 图片不进仓库，多数部署一开始就没有这个目录，那是正常状态而不是故障。
 */
export function readStickerPack(dir: string): StickerPack | null {
  const resolved = expandHome(dir)
  try {
    const json = readFileSync(join(resolved, 'stickers.json'), 'utf8')
    return parseStickerPack(json, resolved)
  } catch {
    return null
  }
}
