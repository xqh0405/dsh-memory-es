# dsh-memory-es

**当前版本：0.8.3** · **DSH 版本：≥ 0.3.0-rc.2**（`engines.dsh`；当前在 **0.3.0-rc.5** 上实测通过） · **Elasticsearch：8.19.23**（含 IK 中文分词插件）

[English](README.en.md) | 中文

DSH（DeepSeek Harness）的记忆插件：用 Elasticsearch 做存储与检索，给 AI 助手一套跨会话、可检索、可治理的双层记忆——**个人记忆库**负责「我记得你」，**团队知识库**负责「我们踩过的坑」，两者可以互相晋升、彼此隔离。

<table>
<tr>
    <td align="center"><img src="docs/images/shot-1-overview.jpg" width="238" alt="概览"><br><sub>概览</sub></td>
    <td align="center"><img src="docs/images/shot-2-browse.jpg" width="238" alt="记忆浏览"><br><sub>记忆浏览</sub></td>
    <td align="center"><img src="docs/images/shot-3-searchlog.jpg" width="238" alt="检索"><br><sub>检索</sub></td>
    <td align="center"><img src="docs/images/shot-4-inject.jpg" width="238" alt="注入"><br><sub>注入</sub></td>
    <td align="center"><img src="docs/images/shot-5-graph.jpg" width="238" alt="星图"><br><sub>星图</sub></td>
</tr>
<tr>
    <td align="center"><img src="docs/images/shot-6-identity.jpg" width="238" alt="自述"><br><sub>自述</sub></td>
    <td align="center"><img src="docs/images/shot-7-persona.jpg" width="238" alt="人格"><br><sub>人格</sub></td>
    <td align="center"><img src="docs/images/shot-8-review.jpg" width="238" alt="审核台"><br><sub>审核台</sub></td>
    <td align="center"><img src="docs/images/shot-9-maint.jpg" width="238" alt="维护"><br><sub>维护</sub></td>
    <td align="center"><img src="docs/images/shot-10-config.jpg" width="238" alt="配置"><br><sub>配置</sub></td>
</tr>
</table>

## 0.8.3 更新

- **检索状态**：`memory_search` 返回 `state`（`ok` / `empty` / `truncated` / `filtered`），注入记录同步写入状态，不增加正文提示噪声
- **注入缓存一致性**：状态变更、蒸馏、回滚、审核、日记与面板操作后统一失效注入结果缓存，避免旧文本继续被注入
- **写入正确性**：`expected_revision` 乐观锁 + `expected_status` 条件状态；版本/状态冲突返回结构化回执（`outcome` / `conflict_type` / `current_revision`），目标状态已达成按幂等成功返回，写入超时未知返回 `not_confirmed`
- **配置热生效**：纯读取型配置字段改为 `.volatile()`（注入参数、检索/排序/准入/提炼/蒸馏超时/引用开关等），改完下一轮生效，不重建插件
- **ES 凭据引用**：`identity.*Ref`（username/password/读写/整理身份）每次请求现解析，凭据轮换下一次请求即生效（凭据引用可替代明文，仍兼容明文配置）；面板与 CLI 同步支持
- **DSH 兼容**：面板改走路由级 `auth` 选择器（不再依赖 `connection` / `connection.authentication`）、自动捕获过滤压缩 checkpoint、按 agent 清理状态
- **抽取物原文校验**：`autoCapture` / `distill` 支持 `sourceSupport`（`off` / `loose` / `strict`），关键值不在源文本则丢弃/拒写（只记数量不记原文）
- **评测与文档**：评测脚本支持对照集（`controls.jsonl`）与 K 曲线/stage 计数；补充英文 README 与删除/取代评测模板

## 功能

**记忆的读写**

- `memory_save`：写入一条事实（内容归一化去重、身份由配置注入、embedding 不可用时降级为纯关键词）
- **自动召回**（可选，默认关）：消息到达即检索，命中就注入系统提示（最多 3 条 / 600 字符，top1 向量分 ≥ 0.76 才注入，500ms 硬超时）；每回合落 JSONL，面板「注入」页可看四态与耗时
- `memory_search`：混合检索——BM25 + kNN 两路，库内 RRF 融合、跨库加权去重，按置信度分层判定；低置信只标注、不丢结果；结果带 `state`（完整/空/截断/过滤降级）
- `doc_search`：长文（方案、复盘、开发文档）检索，按文档聚合，带命中的小节路径
- `memory_update_status`：失效 / 归档 / 被取代 / 恢复 / 私有，只改可见性、不物理删除
- 写入正确性：`expected_revision` 乐观锁 + 写后回读校验；冲突/未确认返回结构化回执（`outcome=not_saved/not_confirmed/partial`），目标状态已达成按幂等成功返回
- `memory_promote`：把个人记忆标为团队候选

**整理与治理**

- `memory_distill` 后台蒸馏；`memory_review` 是候选的采纳闸门（approve / reject / 锚点）
- 抽取物原文校验：自动捕获与蒸馏的硬关键值必须能在源文本找到（`sourceSupport` 可选 `off` / `loose` / `strict`，不通过不写库）
- `memory_history` 沿 `supersedes` 链回溯与回滚
- 整理任务（默认 dry-run）：去重、改写、冲突检测、团队候选

**检索质量**

- 排序乘子：importance、命中次数、时间新鲜度、按类型的半衰期、访问强化
- 标识符精确匹配（`content_exact`）：修 IK 把 `lot.bd_write_sync` 这类标识符切碎导致的召回丢失
- 失效与过期过滤；`identity` / `persona` / `journal` 默认不进普通检索
- 双时间轴：`recorded_at` + 可选 `valid_from`，`memory_search(as_of=…)` 按事实成立时间回看（不是物理删除）

**人格与日常**

- 人格两层：`persona.seed`（人写，进系统提示）与表层学习（`memory_persona`，人工审核后生效）
- 每日回顾 `memory_journal`（默认 23:30，面板「日记」栏）
- 每日自动提炼（默认 02:30，产出待审候选）
- 表情包提示段（定义与图片放在包外目录）

**面板**

侧栏「记忆库」，主区整页（不是设置里的小窗）：概览 / 记忆浏览 / 检索 / 注入 / 星图 / 自述 / 人格 / 审核台 / 维护 / 配置。
「检索」是按问题聚合的埋点视图，「注入」是每回合自动召回的回合栏（四态：已注入 / 超时 / 低分·低置信 / 无匹配，含被字符预算挤掉的条目）。
删除、维护、改配置、编辑人格都过权限探测：权限由 `_has_privileges` 现问，不认配置声明。
面板路由走 DSH 宿主准入（0.8.2 修复）：未登录 401 / 跨域 403 / 准入服务不可用 503 fail-closed；仅星图素材的 GET 匿名。
配置支持热生效（volatile 字段改完下一轮生效）与 ES 凭据引用（`identity.*Ref`，每次请求现解析；凭据引用可替代明文，仍兼容明文配置）。

**星图**

一条记忆一颗星。纯 Canvas 2D 手写 3D 投影，零依赖、不引 WebGL。

- 星等按度数开方、亮度按新鲜度与 id 哈希抖动——少数亮星 + 大量小点，不是撒豆子
- 个人库与团队库**各画一张盘**并标人数；两库之间不建边（同一知识在两库各有一份，连成一条反而藏住"这是两份独立记录"）
- 点一颗星进入它的两跳局部图；全局只画短边、悬停才亮出全部边，没有选中时不画线
- 氛围：旋臂薄雾、星尘底噪、远处景深（远星是糊开的光斑）、中心呼吸、四周暗角；首次进图有开场——黑场 → 星点逐个点亮 → 镜头推近 → 最新一条"叮"
- 工具栏可导出 `.canvas`（JSON Canvas 1.0，Obsidian 等可直接打开）
- 四套皮肤：银河 / 浮黎涟 / 大肥鱼 / **小鸽子**（2026-11-21）。小鸽子的背景是那张托着记忆球的立绘视频，
  星点沿画面里的**椭圆星轨**环绕：八条同心椭圆（中心就是记忆球心 (455,395)、长轴向右下倾 6°、扁率约 2:1），
  每条再分三股，星点在「不与人物/球相交」的弧段里随机落点、各自带 ±15% 转速抖动地公转，
  每颗还有 4~11 秒周期的淡入淡出；转到人物上自动被遮挡掉，这套皮肤**不可拖动/缩放**（星点贴在背景像素上，一动就脱轨）。
  内圈椭圆被人物和球挡住后可用弧为 0，所以只保留外圈这一带——星点确实都落在星环附近

**隔离与身份**

一人一索引 `personal_memory_<uid>` + 索引级 ACL（ES 免费版没有 DLS，实测 403）；
单账号模式 `mem-user-<uid>`，个人库读写由本人账号承担、团队库按角色授权；
工具参数里没有 `user_id`，索引名由 `identity.userId` 派生。

## 安装

从 [Releases](https://github.com/xqh0405/dsh-memory-es/releases/latest) 下载 `dsh-memory-es-<版本>.tar.gz`，解包后一条命令安装——不需要克隆仓库，也不需要构建。**插件与面板在同一个包里**，只装一次；从旧版（面板是独立包）升级时脚本会自动移除旧面板：

```bash
tar xzf dsh-memory-es-<版本>.tar.gz
cd dsh-memory-es-<版本>
./install.sh                        # 本机：DSH_HOME=~/.dsh，profile=web
./install.sh --dsh-home /data/dsh   # dsh 跑在容器里时（root 执行再加 --owner node）
```

前置条件：Linux + Docker（`docker compose` v2）、内存 ≥ 4 GB、Node.js 24.22.3+（24.x）或 26.13.1+、dsh ≥ 0.3.0-rc.2（`engines.dsh`，当前实测 0.3.0-rc.5）、Elasticsearch 8.19.23（部署模板镜像 `docker.elastic.co/elasticsearch/elasticsearch:8.19.23`，含 IK 中文分词插件）；向量检索还需要 Ollama 与 `bge-m3`（没有它只剩关键词检索）。首次起 ES 要出网拉镜像与中文分词插件。

**没有 ES 的机器**（第一次装）再跑一条，把库和账号一起备好：

```bash
./es/setup.sh                       # 起 ES → 建索引 → 建角色/账号 → 生成配置片段
```

它会在 `$DSH_HOME/memory-es/es` 落地数据与证书，并生成 `plugin-config.yml`——把里面那段并进
profile 的 `cordis.patch.yml`（`es.caCertPath` 可以留空，会自动找到证书），再重启 dsh web。

> ⚠️ **别漏了 `distill.provider` / `distill.model`**：自述（`traits`）与日记（`journal`）默认开启，
> 两者共用这条模型路由，**与 `distill.enabled` 无关**（蒸馏关着也必须填）。留空不会报错——
> 提炼每次静默返回 0 条、日记永不写，只在启动时打一行红字。填你 dsh 里已有的 provider/model，
> 例如 `provider: deepseek-official` + `model: deepseek-flash`。

装完自检（`install.sh` 会自动跑一遍，也可以随时手动）：

```bash
./selfcheck.sh                      # 七项 PASS/FAIL：ES/CA、账号、索引、ACL、embedding、加载清单、配置
```

装完重启 dsh web，再核对版本：插件日志 `ready: v<版本>`、面板自检 `自检通过 v<版本>`、面板页脚「版本 <版本>」。

包里还带 `manifest.json`（版本、commit、构建时间）与 `SHA256SUMS`（`sha256sum -c SHA256SUMS`）。

### 自动更新（默认开）

装好后插件自己每天 **06:00** 检查 GitHub Release，有新版就安装，装完延迟 60 秒退出、
由 systemd / 容器策略拉起。关闭：面板「记忆库 → 配置 → 自动更新」取消勾选。

- **管理员实例**：`update.migrate: true`（建议 `at: '05:30'`），升级时**先给索引补字段**再换代码；
  需要该账号有 `manage` 权限：`scripts/init-user.sh <uid> --team-write --with-migrate`。
- **成员实例**：只换代码；升级前做只读体检，缺字段就跳过、等下一轮（ES 是共享的，不需要各自迁移）。
- 排障：`~/.dsh/memory-es/update/update.log`；只读核对版本：`node scripts/update-check.mjs`。

## 评测

口径与数字都可复跑，不引用任何厂商自报榜单。当前基线（2026-12-07 实测，单机到 ES）：

数据集是仓库内的 `tests/eval/cjk-goldset.jsonl`：81 条中文查询（可答 74 / 弃答 7），
`R@5` 指正确答案落在前 5 条内。

| 模式 | R@5 | MRR | p50 | p95 |
|---|---|---|---|---|
| 仅关键词（BM25；与向量降级走同一条代码） | 90.5% | 0.556 | 25 ms | 31 ms |
| 关键词 + 向量（RRF 融合，生产默认） | 94.6% | 0.739 | 45 ms | 54 ms |

两点连起来就是当前的准确率–延迟前沿：向量把 R@5 抬了 **4.1pp**，代价是 p95 多 **23ms**。
如果更在意尾延迟，关掉向量（或让它降级）就在左边那个点上——这是同一个代码路径，不是两套实现。

复跑：

```bash
node scripts/eval-cjk-goldset.ts --config <你的 cordis.patch.yml> --json out.json
node scripts/eval-cjk-goldset.ts --config <你的 cordis.patch.yml> --limit 3,5,10 --controls tests/eval/controls.jsonl
```

口径说明：

- 延迟只算一次 `memory_search` 的端到端耗时（含 ES 往返），不含模型调用；不同机器与网络差异很大，**不要把它当 SLA**。
- 弃答档（本不该命中任何内容）当前 7 条**全部误命中**——这是已知缺口，没有藏。想改善它得先积累真实的「问不到」样本；硬调门槛会把正常召回一起压掉。
- 样本：仓库内 `tests/eval/cjk-goldset.jsonl`（81 条，2026-12-07 实测）；对照：`tests/eval/controls.jsonl`（20 条，none/filler/counterfactual）；报告的是**检索命中**（R@5/MRR），不是端到端问答准确率，不含 LLM judge。
- `--limit 3,5,10` 输出 K 曲线与 stage（admission/ranking/packing）计数，只做趋势、不设门禁；删除/取代子集见 `tests/eval/forget.jsonl`（**合成 id 模板，真机跑前需把 target/sibling/related 换成真实 memory_id**，再执行 `node scripts/eval-forget.ts`）。

## 版本

当前 **0.8.3**。版本号是 `X.Y.Z` 纯数字，唯一来源是 `package.json`：

```bash
scripts/version.sh              # 看当前版本
scripts/version.sh bump patch   # 日常改动：末位 +1，第三位允许两位数（0.6.9 → 0.6.10）
scripts/version.sh bump minor   # 重大变动才动第二位（0.6.0 → 0.7.0）
```

运行态三处可核对：插件日志 `ready: vX.Y.Z`、面板自检 `自检通过 vX.Y.Z`、面板页脚「版本 X.Y.Z」。

安装、配置、部署、打包与发布见 [开发文档](docs/开发文档.md)。检索设计与参数标定属内部资料，不入公开仓库。
