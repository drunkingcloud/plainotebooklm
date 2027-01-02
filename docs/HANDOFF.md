# HANDOFF

## 项目是什么

Windows 本地极简 RAG 知识库（仅 txt/md），全栈 TypeScript + Electron、pnpm Monorepo、一库三入口，文本对话体验对标 Gemini Notebook 的源锚定。入口说明见 `PROJECT.md`，设计决策与修正见 `docs/design-decisions.md`。

## 硬性要求

见 `PROJECT.md` 硬性要求速记。阶段门禁：阶段 0 Spike + 30 题评测未达红线（细节召回 ≥85%、引用准确率 ≥90%、拒答 6/6），不进阶段二界面。

## 当前进度（截至 2027-01-03）

- 已建项目骨架：`packages/core`（tokenizer / vector-math / encoding / types）、`apps/cli/scripts/spike` 三个 Spike 脚本、`eval` 评测集模板。
- Spike 1/2 已在 Juno VM（Linux，Node v24.22.1）用合成样本跑通，结果在 `output/spike-results-2026-12-29.md`：FTS5 可用、GBK 解码正确、bigram 召回成立、2 万切片全量余弦约 28–42 ms。
- Spike 3 已用硅基流动 API 实测（合成样本）：Qwen3-Reranker-0.6B 分离度明显优于 bge-reranker-v2-m3；Qwen3-Embedding-0.6B 带 query 前缀会整体压低分数、阈值须分配置校准；chat 小模型有引用格式漂移（[N1]），前端解析必须容错。详见 output 结果文件。API Key 已存入 Muse Secure Vault（custom.siliconflow 连接），不在项目文件内。
- 合成语料端到端检索已跑通（16 切片、3 题）：Qwen3-Embedding-0.6B + FTS5 bigram + RRF + Qwen3-Reranker-0.6B + Qwen2.5-7B，细节/跨文档/拒答三题全对，引用校验有效；无答案时重排全场约 0，可作拒答信号。报告在 output/e2e-synthetic-2026-12-29.md，脚本 apps/cli/scripts/spike/e2e_synthetic.py。
- 阶段一核心已落地并离线测试通过（2026-12-29，Li 选定进阶段一）：chunker（标题感知、精确行号）、SQLite schema（notebooks/files/chunks/FTS5/embeddings/conversations/messages/citations）、providers（OpenAI 兼容 + Ollama，Key 经 secretResolver 注入）、混合检索（向量+FTS RRF+可选重排+邻片扩展，无模型时退化纯 FTS）、ingestion（.kbignore、编码探测、哈希增量、云端同意门禁）、4 个 MCP 工具（scope 构造时锁死、参数不接受 scope）、CLI（scan/search/--mcp stdio 最小 JSON-RPC）。测试 apps/cli/scripts/test/test-core.mjs 全过；CLI scan/search/MCP 三入口冒烟通过（纯 FTS 模式）。core 只用 erasable TypeScript 语法，Node 24 可直接跑 .ts（参数属性等不可擦除语法禁用）。
- 真实语料首测（2026-12-29，Li 提供 epub 小说 Laughable Loves）：提取 7 个故事文件 35 万字符，501 切片，嵌入 78,787 tokens 约 41 秒。7 题（细节英文/中文跨语言/跨篇综合/无答案）检索 Top 命中全部落在正确故事，中文问英文文本跨语言成立。暴露 chat 小模型问题：引用格式漂移（[N]1、[N]）、一题检索正确却误拒答、跨篇题答错语言；无答案题重排最高分仍达 0.72，修正此前合成样本观察——重排分数不能单独作拒答信号。报告 output/epub-test/report.md，语料与库在 output/epub-test/（含版权文本，不外发）。
- 同 7 题换 Qwen3-32B 对话模型重跑（检索复用）：引用格式全部规范、搭车游戏误拒答消失、回答明显更丰满、拒答仍正确；但英文问题仍有两题用中文答（语言跟随不稳，疑与中文拒答话术在系统提示词中有关，待提示词调优验证）；总耗时约 4 分钟 vs 7B 的约半分钟量级，思考型模型延迟是代价。报告 output/epub-test/report-qwen3-32b.md。
- 阶段二 Electron 客户端首版已落地（2026-12-30，Li 选定进阶段二）：Electron 45.8.3 实测内置 Node v24.24.0 且 ENABLE_FTS5 可用（版本门禁通过）。apps/desktop 三栏界面（来源勾选/流式对话/原文抽屉），主进程进程内直调 core，CitationRegistry 统一编号、引用容错解析（[N1] 等漂移）、点击引用跳原文高亮命中片；模型设置页三槽位可配，Key 开发期经 safeStorage 加密落盘；默认搭配硅基流动 Qwen3-Embedding-0.6B + Qwen3-Reranker-0.6B + Qwen3-32B。core 新增 chat.ts（源锚定提示词/注册表/流式对话）。无头冒烟：xvfb 下启动 15 秒无 JS 错误（仅 dbus 噪声）。尚未在 Windows 真机运行验证。
- Notebook 体验闭环已补（2026-12-30）：来源摘要 + 建议问题生成（core insights.ts，JSON 容错解析，写回 files.summary/suggested_questions，左栏展示、点问题直接提问）、回答存为笔记（notes/ 下 .md 含引用定位，索引标记 is_ai_note 且默认不勾选）。离线测试通过；真实 API 用 Qwen2.5-7B 对小说第一章生成摘要实测 JSON 格式成立（小模型摘要细节有误，正式档用强模型）。
- 项目定名 PlainotebookLM 并已推送 GitHub 公开仓库（2026-12-30，Li 选定公开）：https://github.com/drunkingcloud/plainotebooklm ，main 分支 41 个文件，提交 6d9c21f（其前有 GitHub 生成的 Initial commit）。推送走 Muse GitHub 连接器快照（不含本地 Git 历史）；小说语料与 kb.db 按 .gitignore 未入库。本地目录仍为 local-kb。
- 全文直读双模式 + 对话持久化已落地（2026-12-30，Li 选定）：core chat.ts 新增保守 token 估算（CJK 1 字/token、其余 3 字符/token，另加行号/段头开销）、decideChatMode 路由（估算 ≤ fullReadMaxTokens 走全文，默认阈值 30000、设置页可调、0 禁用）、buildFullReadMessages（按 chunk 切段覆盖全部行、逐行 L 行号标记、引用走 CitationRegistry）；桌面端勾选变化即显示当前模式与估算/上限，文件缺失或 sha 与索引不一致时退回检索。对话持久化接线 conversations/messages/citations（messages.mode、conversations.updated_at 迁移列）：问答原子落库、只存被引用快照（quote/文件/行号/sha）、重开恢复最近对话并渲染引用（chunk 已删时用快照还原）、新建对话按钮、历史上下文从库取。离线测试扩充双模式阈值两侧/全文拼装/落库重开读回并全过；Electron xvfb 无头冒烟 15 秒无 JS 错误。未在 Windows 真机验证，未接真实 API 跑全文模式。
- keyring 正式接线 + 打包配置已落地（2026-12-30，Li 选定）：桌面端 API Key 优先存系统凭据管理器（@napi-rs/keyring 2.1.3，原生模块预编译 .node），不可用时回退 safeStorage 加密落盘，双不可用仅内存并注明；旧 safeStorage 密文自动迁移到 keyring 并清 config 密文；设置页显示存储后端，Key 不进配置明文/日志。secret-store 逻辑抽为 apps/desktop/src/secret-store.mjs 并有离线测试（正常/迁移/回退/双不可用）。打包：electron-builder 26.18，appId com.plainbase.app、productName PlainotebookLM、asar + asarUnpack（**/*.node 与 @napi-rs/**）、core 经 extraResources 放 resources/core（主进程按 app.isPackaged 动态定位 import，开发期仍用仓库相对路径）、Windows 目标 NSIS + portable、占位图标 build/icon.png。Linux VM 实测：electron-builder --linux dir 产物验证 asarUnpack 解出 keyring .node、resources/core 齐全，打包应用 xvfb 启动冒烟通过（本机无 secret service，keyring 走回退不崩，kb.db 正常建）。electron 移到 devDependencies（builder 要求）。release/ 已入 .gitignore。
- MCP 传输层已换官方 SDK（2026-12-30，Li 批准）：apps/cli 引入 @modelcontextprotocol/sdk 1.32.3 + zod 4.6.7（新建 apps/cli/package.json），kb.mjs 删除手写 JSON-RPC 分发，改 McpServer + StdioServerTransport 注册四工具（zod schema 声明参数、不接受 scope），core 工具逻辑不变。冒烟脚本 apps/cli/scripts/test/test-mcp-sdk.mjs 用 SDK Client 真实拉起 kb --mcp 子进程走 initialize/tools/list/tools/call/错误参数并通过；test-core 全过。未接 Claude Desktop 等真客户端验证。
- 导入进度与错误报告已补（2026-12-30，Li Windows 真机首测反馈导入后界面停滞无进度无错误）：core scanNotebook onProgress 回调、桌面端 IPC 实时进度（阶段/文件数/当前文件/已嵌入/已用秒数）、模型请求 60 秒超时、HTTP 4xx 不重试、错误堆栈落盘 userData/plainbase.log 且界面显示日志路径、启动扫描错误回显界面。离线测试扩充进度事件断言并全过；修复版待 Li 拉取后真机复测。
- 自动更新与 Windows 发版 workflow 已接线并完成 `v0.2.0` 正式发版（2026-12-30 / 2027-01-01）：apps/desktop 安装 `electron-updater`、在 `package.json` 添加 GitHub `publish` 配置，新增 `apps/desktop/src/updater.mjs` 与设置页更新按钮/启动检查开关（NSIS 一键下载重启更新，Portable 回退 GitHub Releases API 提示下载，开发模式禁用，离线静默不报错）。`.github/workflows/release.yml` 已修复 `electron-builder` 并行上传导致重复 Draft 的竞态，改为 `--publish never` 本地构建 + `gh release` 原子发布；离线单测 `test-updater.mjs` 已过；`v0.2.0` 已在 GitHub Releases 正式发布（在线自动更新仍待 Windows 安装版真机实测）。
- MCP A+B 接管已落地（2026-12-30）：默认 `kb --mcp` 仍严格只有 4 个只读工具；加 `--admin` 额外注册 8 个运维工具 + 3 个 Live Bridge 工具；桌面端新增 `apps/desktop/src/bridge.mjs`（仅 `127.0.0.1` + 随机 Bearer Token + 拒 `Origin`）并实时捕获渲染层 warning/error 与主进程错误。`test-bridge.mjs` 与 `test-mcp-sdk.mjs`（含 `--admin`）通过。
- 修复 `notebooks.name` UNIQUE 冲突（2026-12-30，Windows 真机 Live Bridge 首测发现）：`db.ts` 新增 `findNotebookIdByRootPath()`、`upsertNotebook()` 重名自动追加后缀；桌面端 `notebookId()` 优先复用同路径旧 `id`，保留历史数据；真机重启已验证复用 `id="test"` 且恢复对话。
- 修复缺向量时增量扫描跳过不补算（2026-12-30，Windows 真机复测发现）：`db.ts` 新增 `missingEmbeddingChunks()`，`ingestion.ts` 在哈希未变时自动补算当前 `embeddingProfileId` 缺失的向量；`test-core.mjs` 回归已过，待桌面端重启后点「重新扫描」补齐 534 片向量。
- 桌面端设置页优化（2026-12-30）：按需重扫（只改 `chatModel` / `rerankModel` / `fullReadMaxTokens` / `autoCheckUpdates` 不再触发扫描）；新增「测试连接」按钮并行探测 embedding / rerank / chat（15s 超时、仅发 `"ping"`/`"hi"`、不暴露 Key）。
- 泛用长文本阅读与多步翻书模式（Step 1，2026-12-30）：`retrieval.ts` 新增单文件位置分桶均衡（Order-Bucket）与 `hybridSearchDetailed()` 分布提示；`tools.ts` 新增无标题长文件虚拟导航锚点并将 `read_source` 半径上限放宽至 5；新增 `packages/core/src/agent.ts`（`runAgenticChat`，最多 4 轮、24,000 字符预算、实时注册 `CitationRegistry`、不支持 `tools` 自动降级为单轮混合检索）；桌面端接入 `chat:step` 实时进度与可折叠「翻书轨迹」UI，已真机 `DeepSeek-V3.2` 验证跑通。
- 泛用章节导览索引与术语/译名/别名表（Step 2，2026-12-30）：`db.ts` 新增 `section_summaries` 表（变更自动失效）与 `notebooks.aliases_json`；新增 `packages/core/src/sections.ts`（按标题或虚拟节生成泛用章节导览）；`get_outline` 优先展示章节导览、`retrieval.ts` 自动展开术语/译名/别名、`agent.ts` 加强同段转折/自我纠正阅读提示；桌面端新增「生成章节导览」按钮与设置页术语/别名表输入框。5 套离线测试与语法检查全过；桌面端真机实测待验收。
- 多笔记本工作台、拖拽导入与删除对话（2026-12-30）：`db.ts` 补齐 `getNotebook`/`renameNotebook`/`deleteFile`/`deleteNotebook`（含 FTS5 级联清理）；桌面端新增多笔记本切换/新建（自由笔记本托管目录或关联外部文件夹）/重命名/删除、「+ 导入文件」与左栏拖拽 `.txt`/`.md` 文件或文件夹导入（`webUtils.getPathForFile`）、单篇来源移除按钮、历史对话删除按钮。5 套测试全过；真机 UI 交互待验收。
- 穷举研究协议、内存研究台账与可编辑章节导览（2026-12-30）：新增内部 `grep_text` 全书多词精确扫描（置于首位、不走 Top-8 截断、按词统计命中行数）、`read_source` 批量 `chunk_ids` 精读（单次最多 12 片）与内存研究台账 `record_finding`（自动去重并按直接实证/强推断/排除项分级），翻书轮数上限提至 10 轮 / 32,000 字符预算并升级多假设迭代追查协议（外部 MCP 仍严格 4 工具）；`sections.ts` 支持自动识别纯文本中英文章节行并以 6 点采样 6,000 字生成 3–5 句高密度要点；桌面端「生成章节导览」完成后自动变为「查看章节导览（N）」，支持弹窗查看、逐节手工修改保存及强制重新生成。5 套测试全过。
- `v0.2.0` GitHub Actions Windows 打包与正式发布已成功（Run `#53136754487`，Release `id=506442818`，`draft=False`，唯一正式版含 `PlainotebookLM-Setup-0.2.0.exe` / `PlainotebookLM-Portable-0.2.0.exe` / `latest.yml` / `.blockmap`）；两份重复的 `v0.2.0` 旧草稿已删除（旧 `v0.1.0` 的两份 `Plainbase` 草稿 `503883944` / `503883945` 暂留）。
- 安全与隐私收口（2026-12-31）：`apps/cli/src/kb.mjs` 移除 `--admin` 下 `scan_notebook` 的 `allow_cloud` 参数、限制 `root_path` 为已登记/`config.json` 白名单，并将 `isLocal` 改为严格 `URL.hostname` 校验（提交 `c3b37aa`）；仓库全部历史提交作者/提交者邮箱已统一重写为 GitHub `noreply` 邮箱并配置 `includeIf` 自动切换。
- 长文本理解增强、三模型独立连接、自动模型检测与泛用章节导览已落地并发布 `v0.3.0`（2027-01-02，详见 `docs/long-text-reading-plan.md`）：
  - `packages/core/src/http.ts` & `apps/desktop/src/secret-store.mjs` & `main.mjs`：新增零依赖 `setFetchImpl` / `coreFetch` / `isContextLengthError`；桌面端拆分 Chat / Embedding / Rerank 独立 Base URL 与多槽位 API Key（`embed-api-key`、`rerank-api-key`，仅同源继承防泄露）；通过 `persist:api` 与 `persist:api-direct` 支持「跟随系统代理 / 自定义代理 / 直连」及 Embedding/Rerank 独立直连分流；新增 `models:list`（OpenAI `/models` 与 Ollama `/api/tags`）与 `models:inspect` 两层 Chat 上下文自动检测与预算联动（移除了写死的快捷预设下拉框）。
  - `packages/core/src/chat.ts`：全文直读改为前缀缓存友好布局（确定性排序 + 全文前置 + 固定确认 + 历史/问题后置），流式请求采集 `usage` 并展示缓存命中率；新增 `computeEffectiveFullReadBudget` 动态预算与超限自动降级分段精读；新增 `buildSegmentedReadMessages` 三层拼装。
  - `packages/core/src/chunker.ts` & `sections.ts` & `segmented.ts`：纯文本遇章节行自动断片；章节导览升级为通用三槽位紧凑格式（`核心：…｜实体：…｜推进：…`）整章批量并发生成；`buildBookMap` 修复 `24,000` 字符尾部硬截断，改为按比例收紧与相邻折叠确保首尾全覆盖；`planSegmentedRead` 叠加章节导览+别名匹配加权参与选段。
  - `packages/core/src/tools.ts` & `agent.ts` & 桌面端：对话顶栏新增「深度翻书」开关，内置翻书新增 `read_segment` 工具（外部 MCP 仍严格 4 工具）与动态工具字符预算；5 套离线测试与语法检查全部通过，已打 `v0.3.0` Tag 推送触发 GitHub Releases 自动构建。
- 桌面端界面两轮优化已落地并发布 `v0.3.1`（2027-01-03）：重构 `apps/desktop/src/renderer/{index.html,styles.css,app.js}`——左栏瘦身（合并导入/拖拽区、图标化低频操作、来源紧凑卡片与可折叠摘要、侧边栏折叠记忆）、主区空态欢迎概览（摘要卡片 + 2×2 推荐提问网格 + 异常重扫提示）、语义化模式/异常徽标、居中限宽阅读流与一体化卡片式输入框（深度翻书芯片下移至输入栏）、设置弹窗拆分为「对话模型 / 检索与重排 / 代理与常规」三标签页，以及浅色（暖纸）/ 暗色（深炭）/ 跟随系统主题切换。6 项基线检查（语法检查 + 5 套测试）全部通过，已打 `v0.3.1` Tag 推送触发 GitHub Releases 自动构建。
- 桌面端内置 Streamable HTTP MCP、外部 Agent 实测修补、报告工作室与全链路边界加固已落地并发布 `v0.4.0`（2027-01-03）：新增 `apps/desktop/src/mcp-server.mjs`（`127.0.0.1:18770/mcp`，Bearer Token + Host/Origin 校验，默认严格 4 只读工具 + `notebook/overview` Resource，自动跟随桌面端当前激活笔记本，可选开启 `grep_text` / `read_segment` / `ask_notebook`；`ask_notebook` 仅返回实际被引用条目并紧凑重排 `[1]`/全角 `【N】` 杜绝 12 万字响应膨胀），`search_knowledge` 默认按相关度降序返回，`chunker.ts` 扩展支持「第X部分/编/幕/讲/课/辑/册」并引入 `CHUNKER_VERSION = 2` 启动/切本自动平滑升级旧索引（保留摘要）；新增 `packages/core/src/reports.ts` 与 `reports` 表，主区顶栏支持「对话 | 报告」双视图（多报告并发生成、按本隔离、左侧跨本进度条、失败重试/关闭、80ms 节流 Markdown 排版、可点击引用、导出/存笔记，超大体积报告支持超限自动降级、跨文件轮询采样与单文件摘要概览）、后台低并发自动摘要与跨多文档聚合命名；主进程加入 `requestSingleInstanceLock()` 单实例锁与 `render-process-gone` 白屏恢复。全套 7 项基线检查全过，已打 `v0.4.0` Tag 推送触发 GitHub Releases 自动构建。
- 尚未做：30 题正式评测、Windows 真机验证、在 Windows 上跑 npm run dist:win 出 NSIS/portable 并验证凭据管理器真机读写（Linux VM 交叉构建已实测失败：缺 wine 且只装了 linux 版 keyring .node，Windows 上 npm install 会装 win32 版，故必须在 Windows 构建）。pnpm 未在 VM 安装（desktop 用 npm）。

- 文档体系已补齐（2026-12-30，Li 批准整套方案）：SPEC.md（单一事实源）、docs/architecture.md、CHANGELOG.md、LICENSE（MIT，版权人 Li）、docs/pitfalls.md（13 条踩坑）、ROADMAP.md；README 补文档导航。核对发现：`--serve` HTTP 入口尚未实现（PROJECT.md 形态描述与实现不一致），SPEC/ROADMAP 已如实标注为规划项，PROJECT.md 待修正或保留为目标形态说明。

## 文档维护纪律

- 功能变更同一次提交内同步更新 SPEC.md + CHANGELOG.md + 本 HANDOFF，三者不脱节。
- 踩坑（假设被实测推翻）追加 docs/pitfalls.md，注明来源报告与日期。
- 方向变化更新 ROADMAP.md；决策理由记 docs/design-decisions.md。
- 每次推送 GitHub 前核对文档与代码一致，未验证项如实标注，不把规划写成已实现。

- 缺陷修复与交互改造已完成（2026-12-30，按 FIX-PLAN Phase 1–4 收口）：修复 `chunker.ts` 跳级标题空洞、`db.ts` `busy_timeout=5000` / 向量维度校验 / 更新文件清旧摘要、`retrieval.ts` 单文件占槽与行号升序重排、`chat.ts` 单行硬切全文直读空壳 / 合并引用与越界截断 / 双语提示词 / 清理历史编号 / 思考流与 `AbortSignal`；桌面端修复 `notebookId` 路径哈希、全链路云端同意门禁、空勾选不再等于全选、流式 `requestId` 与停止按钮、默认折叠右栏、隐藏英文菜单栏、历史对话下拉、防 XSS 与 `sandbox: true`；`test-mcp-sdk.mjs` 修复 Windows `mkdirSync` 兼容。回归测试 4/4 全过。

## 下一步

1. Windows 真机全链路复测：验证导入进度/错误报告修复、中文路径、凭据管理器真机读写，并按 FIX-PLAN 6 项点验清单确认界面、菜单栏、右栏折叠、云端门禁、停止生成、引用跳转与历史切换；`npm run dist:win` 出 NSIS/portable 并验证安装运行。
2. 30 题正式评测（10 细节/8 跨文档/6 多轮指代/6 无答案；红线：细节召回 ≥85%、引用准确率 ≥90%、拒答 6/6），语料用 Li 真实笔记，未达标不算立项完成。
3. 全文直读模式真实 API 实测（引用纪律）；在 Windows 安装版真机实测 `electron-updater` 在线自动更新；之后语言跟随调优、非思考强模型对比、正式图标。详见 ROADMAP.md。

## 文件地图

- `README.md` 运行/打包/测试命令与文档导航；`SPEC.md` 单一事实源；`ROADMAP.md` 方向；`CHANGELOG.md` 变更
- `PROJECT.md` 入口与硬性要求速记；`docs/architecture.md` 架构；`docs/design-decisions.md` 决策与修正；`docs/pitfalls.md` 踩坑记录
- `packages/core/src/` 核心引擎 16 模块（tokenizer/vector-math/encoding/types/chunker/db/providers/retrieval/ingestion/tools/chat/insights/agent/sections/http/segmented）
- `apps/desktop/` Electron 三栏客户端（main/preload/renderer/secret-store/updater）；`apps/cli/` CLI + MCP stdio + spike/test 脚本
- `eval/eval-dataset.template.json` 评测集模板；`output/` 实测报告（epub 语料与 kb.db 不入库）

## 一键接续提示词

请接续 PlainotebookLM 项目（仓库 https://github.com/drunkingcloud/plainotebooklm）：先读 README.md、SPEC.md、docs/HANDOFF.md、docs/pitfalls.md、ROADMAP.md，复述现状与下一步再动手。硬规矩与未验证项以 SPEC/HANDOFF 为准；功能变更同一次提交同步 SPEC+CHANGELOG+HANDOFF。
