# Changelog

本项目遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 风格；尚未发布正式版本，条目按日期记录里程碑。

## [0.4.0] - 2027-01-03

### Added
- **桌面端内置 Streamable HTTP MCP 服务与外部 Agent 一键接入**（`apps/desktop/src/mcp-server.mjs`、`main.mjs`、`preload.cjs`、`renderer/{index.html,styles.css,app.js}`）：
  - 基于 `@modelcontextprotocol/sdk` 无状态 `StreamableHTTPServerTransport` 在桌面端主进程提供本地 MCP 端点（默认 `http://127.0.0.1:18770/mcp`），零 Node 依赖、自动复用主进程 `kb.db`、三模型连接、凭据管理器 Key 与代理直连分流；强制 Bearer Token（持久化且可一键重置）与 `Host` / `Origin` 校验。
  - 默认严格遵守 4 只读工具契约（`list_sources` / `get_outline` / `search_knowledge` / `read_source`，参数绝不接受 `scope`，作用域动态跟随桌面端当前激活笔记本），并暴露 `plainotebooklm://notebook/overview` 只读 Resource。
  - 支持在设置弹窗显式勾选开放深读工具（`grep_text`、`read_segment`）与委托问答（`ask_notebook`，复用桌面端全文直读/分段精读/深度翻书引擎返回带行号引用的源锚定答案，不写入桌面端可见对话列表）。
  - 设置弹窗新增第 4 个 Tab「MCP 接入」：展示运行状态与当前跟随笔记本、服务开关/端口/权限勾选、Token 显示/复制/重置、一键复制多客户端配置（Antigravity / Claude Code / Cursor / Claude Desktop Stdio）以及最近 20 条外部调用记录。
- **Stdio CLI MCP 零配置增强**（`apps/cli/src/kb.mjs`）：未传 `KB_DB` 时自动发现桌面端 `userData/kb.db` 与 `config.json` 并按同源规则复用系统凭据管理器 Key；`--notebook` 支持按名称/ID 解析，省略时自动跟随桌面端当前激活笔记本；新增可选 `--extended` 开放 `grep_text` / `read_segment`（默认仍为 4 工具），新增 `plainotebooklm://notebook/overview` Resource；同步脱敏 `mcpToken`、版本号与 `neighbor_radius` 上限。
- **MCP 外部 Agent 实测优化**（`apps/desktop/src/mcp-server.mjs`、`packages/core/src/{retrieval.ts,tools.ts,chunker.ts,db.ts}`）：
  - 修复 `ask_notebook` 在全文直读模式下将全部未引用切片原文一并返回导致响应体膨胀的问题：仅保留答案实际引用的条目、将跳跃编号（含 `[20]` 与全角 `【20】`）紧凑重排为 `[1]`/`[2]`，并将每条摘录截断为 ≤240 字（响应体积从 12.7 万字降至 ~1 千字量级）；
  - `hybridSearchDetailed` 新增 `sortBy: "relevance" | "position"` 参数，`search_knowledge` 默认按相关度降序返回并在片段头透出 `score`，避免首条结果被前文低分片段顶替；
  - 扩展 `PLAIN_CHAPTER_RE` 纯文本章节识别正则，新增匹配「部分 / 编 / 幕 / 讲 / 课 / 辑 / 册」（如「第七部分：荒野漂泊摩西十诫」），并引入 `CHUNKER_VERSION = 2` 与 `files.chunker_version` 迁移列，启动或切换旧笔记本时自动平滑重建旧索引章节标题且保留已有摘要与推荐问题。
- **报告工作室、并发生成、Markdown 排版与多文档聚合命名**（`packages/core/src/{reports.ts,db.ts}`、`apps/desktop/src/{main.mjs,preload.cjs,renderer/*}`）：
  - 主区顶栏新增「对话 | 报告」双视图切换（共用右侧原文抽屉，报告内 `[N]` 引用直接点击定位原文）；内置 4 个泛用预设模板（简报文档 / 学习指南 / 常见问题 / 脉络与实体）、自定义报告与「✨ 智能推荐格式」，落库 `reports` 表并支持复制、导出 `.md` 与存为笔记；
  - 支持**多份报告并发生成**、按笔记本隔离的任务列表（「进行中」虚线芯片随时切回看流式进展 + 失败任务「重试/关闭」+ 预设防误双击去重）、左侧边栏跨本实时进度条、顶部标签角标与 80ms 流式 Markdown 节流渲染（完整支持标题/段落/列表/表格/引用块/代码块与暗色模式）；
  - **超大体积笔记本报告加固**：三级上下文拼装（全文直读 / 全书地图+代表切片 / 均匀采样兜底），`reports:generate` 新增全文超限 `isContextOverflow` 自动降级，多文档大库改用跨文件轮询采样（Round-Robin）并注入单文件摘要概览；
  - 导入/扫描后支持低并发后台自动生成来源摘要与推荐问题（设置页可开关），并对未手动命名的自由笔记本执行跨多文档聚合自动命名（离线按公共前缀或「首文件名 等 N 篇」兜底；管理弹窗新增「✨ AI 建议名称」）；
  - 界面与稳定性加固：清理笔记本下拉框里的 `[目录]` 与 `(数字)` 括号计数、左下角「模型设置」更名为「设置」、「生成摘要与问题」更名为「生成报告与问题建议」；主进程新增 `app.requestSingleInstanceLock()` 单实例锁与 `render-process-gone` 崩溃自动恢复，删笔记本与退出时统一中止在跑任务。
- **测试覆盖**：新增 `apps/desktop/scripts/test-mcp-server.mjs`（含 `ask_notebook` 引用紧凑重排、全角 `【20】` 重排与体积门禁），`test-core.mjs` 补齐章节正则、`chunker_version` 升级、相关度排序、Tier 1 全文报告、6 篇大库轮询采样、摘要概览注入、报告 CRUD 与多文档命名单测，`test-mcp-sdk.mjs` 补充 `--extended` 冒烟；全套 7 项检查全部通过。

## [0.3.1] - 2027-01-03

### Changed
- **桌面端界面重构与暗色模式**（`apps/desktop/src/renderer/{index.html,styles.css,app.js}`）：
  - **左栏瘦身与侧边栏折叠**：合并「+ 导入文件」与拖拽区为统一虚线入口；将新建/重扫/管理笔记本收敛为紧凑图标按钮；来源列表改为紧凑卡片（字数简写、悬停移除、单篇摘要默认折叠）；新增带 `localStorage` 记忆的侧边栏收起/展开按钮。
  - **主区空态欢迎概览**：无对话消息时居中展示当前笔记本标题、勾选概况、章节导览/摘要快捷操作、已勾选来源摘要与 2×2 可点击推荐提问卡片。
  - **语义模式徽标与居中一体化输入框**：顶栏按模式语义着色并独立弹出 `⚠` 异常警示（如来源文件读取失败）及重扫引导；消息流与输入区限宽居中（`max-width: 820px`），输入框升级为带自动增高的圆角卡片并将「深度翻书」芯片下移至输入栏左下角；删除对话按钮改为图标并仅在有当前对话时显示。
  - **设置弹窗分 Tab 与暗色主题**：将设置弹窗拆分为「对话模型 / 检索与重排 / 代理与常规」三标签页（测试连接与保存固定在底部）；建立 CSS 变量色板并新增「跟随系统 / 浅色（暖纸）/ 暗色（深炭）」主题切换（侧边栏一键切换 + 设置页下拉选择，实时响应系统深浅色变化）。

## [0.3.0] - 2027-01-02

### Added
- **长文本（小说）理解增强、海外 API 代理与三模型独立连接**（详见 `docs/long-text-reading-plan.md`）：
  - **前缀缓存与动态上下文预算**（`packages/core/src/chat.ts`、`apps/desktop/src/main.mjs`）：全文直读改用确定性排序并将全文置于系统提示之后的首条 user 消息，多轮追问可命中 DeepSeek 等严格左前缀缓存；流式请求捕获 `usage` 并在界面展示缓存命中率；支持按模型配置 `chatContextWindow`、`outputReserveTokens` 与 `fullReadMaxTokens`，英文估算调整为 3.8 字符/token，触发 `context_length_exceeded` 时自动降级为分段精读。
  - **三模型独立连接、按角色直连分流与网络代理**（`packages/core/src/http.ts`、`apps/desktop/src/secret-store.mjs`、`apps/desktop/src/main.mjs`、`renderer/index.html`）：
    - core 新增零依赖 `setFetchImpl` 注入点；桌面端通过独立 Electron session 支持「跟随系统代理 / 自定义代理（HTTP/HTTPS/SOCKS5）/ 直连」三档切换；
    - 拆分 Chat / Embedding / Rerank 独立 Base URL 与独立 API Key 凭据槽位（`embed-api-key`、`rerank-api-key`，仅同源时自动继承上层 Key，防止跨域名泄露）；
    - 新增 Embedding / Rerank 独立「不走代理（直连）」开关（适合海外 Chat + 国内硅基流动/本地 Ollama 混搭），「测试连接」按各自独立连接与直连策略并行探测。
  - **自动拉取可用模型与两层上下文自动检测**（`apps/desktop/src/main.mjs`、`preload.cjs`、`renderer/app.js`）：新增 `models:list`（支持 OpenAI 兼容 `GET /models` 与 Ollama `GET /api/tags`，按角色将匹配模型置顶）与 `models:inspect`；拉取或选中 Chat 模型时优先读取接口返回的 `context_length` 等元数据或 Ollama `/api/show`，否则按常见模型名推算并自动联动填充上下文窗口、输出预留与全文直读上限（保留手动设 `0` 禁用全文直读）。
  - **纯文本章切与批量整章全书地图**（`packages/core/src/chunker.ts`、`sections.ts`）：`chunkText` 遇纯文本章节行强制断片并写入 `heading`；`generateSectionSummaries` 改为读取完整章节内容并按批（10 章 / 45,000 字，3 路并发）批量生成高密度摘要（含人物状态与伏笔变动），超长单章自动分段合并。
  - **虚拟分段与分段精读模式**（`packages/core/src/segmented.ts`）：超出全文预算时默认走分段精读（`[第 0 层] 全书地图` + `[第 1 层] 1–3 个连续原文段` + `[第 2 层] 段外零散切片及邻片`），无摘要时自动降级为章节目录；对话顶栏新增「深度翻书」开关，多步翻书新增内部 `read_segment` 工具与动态字符预算（外部 MCP 仍保持 4 工具契约）。
  - **泛用章节导览与全覆盖地图增强**（`packages/core/src/sections.ts`、`segmented.ts`）：
    - 将章节导览升级为领域无关的三槽位紧凑格式（`核心：…｜实体：…｜推进：…`），同时适配小说、哲学社科、技术文档、历史传记与研究笔记；
    - 修复 `buildBookMap` 超出 `maxMapChars` 时的尾部硬截断问题，改为按比例收紧每条摘要长度并在超多章节时自动折叠相邻区间，确保从首节到末节始终完整可见；
    - `planSegmentedRead` 新增章节导览匹配加权（含笔记本别名表展开），原文单切片未字面命中时也能将导览高度相关的章节原文拉入第 1 层精读。
  - **测试覆盖**：`test-core.mjs` 与 `test-secret-store.mjs` 补齐前缀缓存不变性、动态预算、纯文本章切、批量摘要、虚拟分段与三层拼装、全覆盖地图折叠、导览参与选段、无摘要降级、`read_segment`、代理注入与多槽位凭据清除单测，全部 5 套测试通过。

## [0.2.0] - 2026-12-30

### Changed
- **项目更名为 PlainotebookLM**（仓库迁至 `drunkingcloud/plainotebooklm`，安装包更名为 `PlainotebookLM-Setup-0.2.0.exe` / `PlainotebookLM-Portable-0.2.0.exe`）：保持 `@kb/desktop` `userData` 目录不变以无缝继承旧 `kb.db`，系统凭据管理器自动兼容读取并迁移旧 `Plainbase` API Key。

### Fixed
- 导入/索引无进度、失败无报告（Li Windows 真机首测反馈）：core `scanNotebook` 新增 `onProgress` 回调（阶段/文件数/当前文件/已嵌入片数），桌面端经 IPC 实时显示进度与已用秒数；模型请求加 60 秒超时，HTTP 4xx 不再重试；扫描错误完整堆栈落盘 `userData/plainbase.log`，界面显示错误摘要与日志路径；启动自动扫描的错误也回显界面（此前只进 console）。
- 核心引擎修复：`chunker.ts` 跳级标题过滤空洞；`db.ts` 增加 `PRAGMA busy_timeout = 5000`、更新文件清空旧 `summary`/`suggested_questions`、`vectorSearch` 过滤维度不匹配行；`retrieval.ts` 增加多文件单文件占槽上限、邻片去重合并并统一按 `(file, startLine, chunkId)` 升序重排；`chat.ts` 修复超长单行硬切在全文直读下产生空壳段、`parseCitationNumbers` 支持 `[1, 2]` 并过滤越界编号、忽略裸 `[N]`、升级双语提示词与历史引用清理、`streamChat` 透出 `reasoning_content` 与 `AbortSignal` 并去除前导空行。
- 桌面端修复：`main.mjs` 将 `notebookId` 改为规范化路径 SHA-256 前 12 位防撞库、`isLocalUrl` 改用 `new URL().hostname`、为 `chat:ask` 与 `insights:generate` 补全云端同意门禁、废除空勾选退化为全选、启用 `neighborRadius: 1`、新增 `chat:abort`/`chat:list`/`chat:get` 与 `requestId` 流式竞态隔离、隐藏默认英文菜单栏并开启 `sandbox: true` 及外链拦截。
- 渲染层改造：右侧原文抽屉默认收起（点击引用展开、`Esc` 收起）、新增思考过程折叠块与阶段提示、红色「停止」按钮、中文输入法回车防误发、消息操作栏（复制 / 存为笔记 / 参考来源）、历史对话下拉切换、来源「全选非AI笔记 / 清空」与 0 来源禁用提问、路径单行省略与设置按钮置底、渲染前 HTML 转义防 XSS。
- 修复重新选择已索引目录报 `UNIQUE constraint failed: notebooks.name`（Windows 真机 Live Bridge 实测发现）：`db.ts` 新增 `findNotebookIdByRootPath()`，`upsertNotebook()` 在不同 `id` 撞名时自动追加后缀区分；桌面端 `notebookId()` 优先按规范化路径复用库内旧 `id`，保留既有切片、向量、对话与引用数据；`test-core.mjs` 补充回归测试。
- 修复文件哈希未变但向量缺失时「重新扫描」永远跳过（0 向量问题）：`db.ts` 新增 `missingEmbeddingChunks()`，`ingestion.ts` 在 `indexFile` 返回 `null` 时检查并自动补算当前 `embeddingProfileId` 缺失的向量（换模型或历史导入中断后点重新扫描即可恢复）；`test-core.mjs` 补充回归测试。
- 桌面端设置页体验优化：保存按钮由「保存并重新扫描」改为「保存」，仅当 `baseUrl` / `embedModel` 变更、`cloudConsent` 由关变开或首次填入 `apiKey` 时才自动触发扫描（更换 `chatModel` / `rerankModel` / `fullReadMaxTokens` / `autoCheckUpdates` 即刻生效不重扫）；新增「测试连接」按钮（`config:test` IPC），按当前表单值并行检测 embedding / rerank / chat 连通性与耗时，仅发送 `"ping"`/`"hi"`、不上传笔记内容、不返回 API Key。
- 测试与文档：修复 `test-mcp-sdk.mjs` 在 Windows 下调用 `mkdir` 报错（改用 `mkdirSync`）；`test-core.mjs` 补充 5 项回归测试；对齐 `PROJECT.md`、`SPEC.md`、`docs/HANDOFF.md` 与 `CHANGELOG.md`。

### Added
- 泛用长文本阅读与多步翻书模式（Step 1，适配哲学/人文经典、长篇小说、技术长文等各类超长文本，零额外建库成本）：
  - `packages/core/src/retrieval.ts`：新增单文件按行号 5–8 位置桶轮询均衡（Order-Bucket `diversity`，默认开启）与 `hybridSearchDetailed()` 命中分布统计（盲区雷达）。
  - `packages/core/src/tools.ts` / `db.ts`：`get_outline` 对无 Markdown 标题且 `>20` 片的长文件自动生成等距虚拟导航锚点；`read_source` 的 `neighbor_radius` 上限放宽至 5；`search_knowledge` 追加分布提示。
  - `packages/core/src/agent.ts`：新增泛用多步翻书引擎 `runAgenticChat()`，复用锁死 `scope` 的 4 个只读工具，最多 4 轮翻书、24,000 字符阅读预算，已读原文实时注册 `CitationRegistry`，支持 `AbortSignal` 中断及不支持 `tools` 时自动降级到单轮混合检索（`neighborRadius: 1`）。
  - 桌面端接入 `runAgenticChat`、`chat:step` 实时进度（带 `requestId` 隔离）、可折叠「翻书轨迹」UI 与 `多步翻书` 模式徽标；`test-core.mjs` 补齐 4 项离线 Mock 回归单测（已通过桌面端真机 `DeepSeek-V3.2` 验证）。
- 泛用章节导览索引与术语/译名/别名展开（Step 2，按需可选，适配哲学/人文经典与长篇小说）：
  - `packages/core/src/db.ts` & `sections.ts`：新增 `section_summaries` 表（文件变更重索引自动清空）与 `notebooks.aliases_json` 迁移列；新增 `planFileSections()` / `generateSectionSummaries()`（按真实标题或无标题 4–20 虚拟节生成 1–2 句泛用摘要）与 `parseAliasGroups()` / `formatAliasGroups()`。
  - `packages/core/src/tools.ts` & `retrieval.ts` & `agent.ts`：`get_outline` 对已生成导览的文件优先展示带摘要的章节地图；`hybridSearchDetailed` 支持按笔记本别名表自动做同 `scope` FTS 展开；`agent.ts` 补充通读完整段落、注意同段转折与自我纠正的提示词约束。
  - 桌面端新增左栏「生成章节导览」按钮（受 `assertCloudConsent` 保护并实时展示进度）与设置页「术语 / 译名 / 别名表」多行输入框（保存不触发重扫）；`test-core.mjs` 补齐 3 项离线单测（桌面端真机实测待验收）。
- 多笔记本工作台、拖拽/手动导入与删除对话（NotebookLM 交互对齐）：
  - `packages/core/src/db.ts`：新增 `getNotebook()`、`renameNotebook()`、`deleteFile()`、`deleteNotebook()`（事务级联清理 `chunks_fts` / `chunks` / `embeddings` / `section_summaries` / `conversations`），并在 `test-core.mjs` 补齐跨笔记本隔离与级联清理回归单测。
  - `apps/desktop`：左栏新增多笔记本切换下拉框、「+ 新建」（自由笔记本托管目录 `userData/notebooks/<id>/` 或关联本地目录）、「管理」（重命名/删除，外部目录绝不删原文件）；支持「+ 导入文件」多选及左栏拖拽 `.txt`/`.md` 文件或文件夹导入（使用 Electron `webUtils.getPathForFile`），支持单篇来源「× 移除」；右上角历史对话栏新增「删除」按钮（确认后删除并自动切换下一条对话）。
- 穷举研究协议（`grep_text` + 批量 `read_source`）与可编辑章节导览弹窗：
  - `packages/core/src/db.ts`、`tools.ts`、`agent.ts`：新增受 `scope` 约束的全书多词字面扫描 `grepChunks()` / `grepText()`（排在翻书工具首位、按词统计命中行数、不走 Top-8 截断）、`readSources()` 批量精读（单次最多 12 片）与内存研究台账工具 `record_finding`（自动按位置去重并分三档：直接实证 / 强推断 / 排除项）；`runAgenticChat()` 默认上限提升至 10 轮 / 32,000 字符预算，升级为多假设迭代追查协议（支持否定条件/隐含状态的第二波间接词扫描与跨章因果核验）；外部 MCP 仍严格保持 4 工具契约不变。
  - `packages/core/src/sections.ts` & `apps/desktop`：自动识别纯文本常见中英文章节行（如 `第X章` / `Chapter X`），6 点均匀采样 6,000 字生成 3–5 句高信息密度导览；生成完成后左栏按钮自动切换为「查看章节导览（N）」，点击打开弹窗支持逐节查看、手工编辑保存（`sections:update`）或确认后强制「重新生成全部」（`force: true`）。
- MCP A+B 接管能力（`--admin` 显式开关，默认 4 个只读工具契约不变）：`apps/cli/src/kb.mjs` 新增 8 个数据库/运维工具（`list_notebooks`、`get_app_status`、`get_logs`、`scan_notebook`、`list_conversations`、`get_conversation`、`delete_conversation`、`save_note`）与 3 个 Live Bridge 工具（`desktop_status`、`desktop_logs`、`desktop_action`）；桌面端新增 `apps/desktop/src/bridge.mjs`（仅监听 `127.0.0.1`、随机 Bearer Token 写 `userData/bridge.json`、拒绝带 `Origin` 请求）并捕获渲染层 `console-message` warning/error 与主进程错误供实时查询。新增 `test-bridge.mjs` 并扩展 `test-mcp-sdk.mjs` 验证 `--admin`。
- 桌面端自动更新（GitHub Releases）：接入 `electron-updater` 与 `publish` 配置（`drunkingcloud/plainotebooklm`）；NSIS 安装版支持检查 → 下载进度 → 一键重启更新，Portable 便携版回退到 GitHub Releases API 比对版本号并打开下载页，开发模式禁用；新增启动自动检查开关（默认开启、离线静默失败）与离线单元测试 `apps/desktop/scripts/test-updater.mjs`。
- 新增 `.github/workflows/release.yml`：推送 `v*` Tag 时在 `windows-latest` 自动运行 `npm run dist:win -- --publish never` 本地构建，再通过 `gh release` 单次原子发布 NSIS/Portable 安装包、`latest.yml` 与 `.blockmap` 到 GitHub Releases（避免并行上传产生重复草稿）；已在 `v0.2.0` 实测发布成功（Run `#53136754487`，`id=506442818`，含全部 4 个附件）。

### Changed
- MCP 传输层换官方 SDK（`@modelcontextprotocol/sdk` 1.32.3 + zod）：删除手写 stdio JSON-RPC 分发，`kb --mcp` 改用 McpServer + StdioServerTransport 注册四工具；工具逻辑与 scope 锁死语义不变。新增 SDK Client 真实拉起子进程的冒烟测试（initialize/tools/list/tools/call/错误参数）。

### Added
- 文档体系补齐：SPEC、architecture、pitfalls、ROADMAP、CHANGELOG、LICENSE（MIT）。
- MCP 安全加固（`apps/cli/src/kb.mjs`）：`--admin` 下的 `scan_notebook` 移除 `allow_cloud` 参数（不再允许 MCP 直接修改云端索引同意门禁，需由用户在桌面端或本地 CLI 独立授权），并将 `root_path` 严格限制在已登记笔记本或 `config.json` 的 `notebookPath` 白名单内；`isLocal` 改用 `new URL().hostname` 精确校验 `localhost` / `127.0.0.1` / `::1`。
- 发布工作流修复（`.github/workflows/release.yml`）：将 `electron-builder --publish always` 改为 `--publish never` 本地构建 + `gh release` 原子创建/上传，修复并行上传 `.exe` 与 `.blockmap` 导致产生重复 Draft Release 的竞态问题；已清理重复的 `v0.2.0` 草稿并正式发布 `v0.2.0`。

## 2026-12-30

### Added
- keyring 正式接线：API Key 优先存系统凭据管理器（`@napi-rs/keyring`），回退 safeStorage，旧密文自动迁移；设置页显示存储后端。
- electron-builder 打包配置：Windows NSIS + portable、asarUnpack 原生模块、core 经 extraResources 打入；Linux 打包产物冒烟通过（Windows 安装包须在 Windows 构建）。
- 全文直读双模式：勾选来源估算 ≤ 30000 token 走全文带行号直读，超过走混合检索；界面模式徽标，文件变更自动退回检索。
- 对话持久化：问答与引用快照落库、重开恢复最近对话、新建对话、历史上下文从库取。
- 项目定名 **PlainotebookLM**，推送 GitHub 公开仓库 drunkingcloud/plainotebooklm（快照同步）。
- Notebook 体验闭环：来源摘要 + 建议问题生成（可点击提问）、回答存为笔记（AI 笔记默认不勾选）。
- 阶段二 Electron 三栏客户端首版：来源勾选 / 流式对话 / 原文抽屉、引用容错解析与点击跳原文、模型三槽位设置页；Electron 45.8.3 内置 Node 实测 FTS5 可用。

## 2026-12-29

### Added
- 真实语料首测：35 万字符英文小说 7 题（细节/中文跨语言/跨篇综合/无答案），检索 Top 命中全部落在正确故事；换 Qwen3-32B 后引用漂移与误拒答消失。修正结论：rerank 分数不能作拒答信号。
- 阶段一核心引擎：标题感知 chunker（精确行号）、SQLite schema（FTS5 + BLOB 向量）、混合检索（RRF + 可选 rerank）、ingestion（`.kbignore`/编码探测/哈希增量/云端同意门禁）、四个 scope 锁死的 MCP 工具、CLI `scan`/`search`/`--mcp`；离线测试全过。
- 合成语料端到端检索跑通（16 切片 3 题全对）。
- 阶段 0 Spike：FTS5 + GBK 解码 + bigram 召回验证；2 万切片全量余弦约 28–42 ms；硅基流动模型实测选型（Qwen3-Embedding-0.6B / Qwen3-Reranker-0.6B / chat 对比），确立不写死 rerank 阈值。
- 项目建立：设计评审确立一库三入口、全栈 TypeScript + Electron、引用注册表与快照、scope 隔离等硬性要求。
