# PlainotebookLM 规格书（SPEC）

单一事实源：产品行为以本文为准；「为什么」见 `docs/design-decisions.md`，踩坑见 `docs/pitfalls.md`，方向见 `ROADMAP.md`。
最后核对：2027-01-03（与代码实现逐项对照）。

## 1. 产品定位

Windows 本地极简 RAG 知识库：只支持 `.txt` / `.md` 纯文本，文本对话体验对标 Gemini Notebook（原 NotebookLM）的 source grounding（源锚定）——回答只使用用户选中的来源，每个论断带可点击引用，跳回原文行号。

形态为「一库三入口」：`packages/core` 零 UI 依赖引擎；`apps/desktop` Electron 三栏客户端（主进程进程内直调 core）；`apps/cli` 提供 `kb scan` / `kb search` / `kb --mcp`（stdio MCP 服务）。

### 非目标（明确不做）

- 不做云同步、多人协作、账号体系。
- 不支持 PDF / Office / 网页抓取等非纯文本格式（导入前由用户自行转 txt/md）。
- 不做向量数据库服务化；个人规模（约 2 万切片级）内存直算足够。
- 不做问题意图分类器（路由只看规模，见 §4）。

## 2. 硬性要求

- 全栈 TypeScript + Electron；运行时锁定 Node 24 LTS 线（`node:sqlite` + FTS5，见 pitfalls）。
- core 只用 erasable TypeScript 语法，Node 24 可直接运行 `.ts`；core 不依赖 Electron 或浏览器 API。
- 存储：SQLite 单文件，FTS5（中文 bigram 预切分）+ 预归一化 Float32 BLOB 向量、应用层内存余弦直算；不用 sqlite-vec。白名单过滤在 SQL 层先行，再做余弦。
- 编码探测：BOM（UTF-8/UTF-16LE/UTF-16BE）→ 严格 UTF-8 → GB18030 回退；换行归一化。Windows GBK txt 必须正确解码。
- 切片：标题感知、段落打包（目标约 900 字符、上限 1600），每片保留精确 1 起行号区间与标题路径；代码围栏、超长段落/长行有硬切兜底。行号是引用坐标，不允许近似。
- 增量索引：按文件 SHA-256 判断变更；尊重 `.kbignore`。
- AI 生成笔记标记 `is_ai_note = 1`，默认不勾选为来源，防幻觉自循环。

## 3. 模型三槽位与独立连接

chat / embedding / rerank 三个角色各自拥有**独立的 Base URL 与 API Key 凭据槽位**（`api-key`、`embed-api-key`、`rerank-api-key`），支持 Ollama 本地、国内聚合商与海外 API 自由混搭；摘要、建议问题、章节导览复用 chat 模型，不设第四槽位。

- **同源继承与防泄露**：Embedding/Rerank 留空 Base URL（或与上层同源）时自动复用上层 Key；填写不同域名的独立 Base URL 时绝不将上层 Key 发送给第三方域名；本地 `localhost` / `127.0.0.1` 自动免 Key。
- **自动拉取模型与上下文检测**：桌面端支持通过 `models:list`（OpenAI 兼容 `GET /models` 与 Ollama `GET /api/tags`）拉取可用模型并按角色置顶；选择 Chat 模型时通过 `models:inspect` 两层检测上下文长度（接口 `context_length` / `max_model_len` 等元数据或 Ollama `/api/show` 优先，常见模型名规则兜底），自动联动填充上下文窗口、输出预留与全文直读上限（保留用户手动设 `0` 禁用全文直读）。

实测默认搭配（2026-12-29，硅基流动）：

| 槽位 | 默认模型 | 备注 |
|---|---|---|
| embedding | `Qwen/Qwen3-Embedding-0.6B` | 1024 维；适配器支持 per-model query/document 前缀 |
| rerank | `Qwen/Qwen3-Reranker-0.6B` | 可关闭；纯本地模式无 rerank 端点时自动降级并注明 |
| chat | `Qwen/Qwen3-32B` | 引用纪律优先；思考型延迟是代价（见 pitfalls） |

约束：

- rerank 分数**不写死阈值**（不同模型标尺差异达数量级）；拒答不以 rerank 分数为唯一信号。
- embedding 前缀改变分数标尺，阈值须按「模型 + 前缀」组合分别校准。
- 无 embedding 模型时检索退化为纯 FTS，不报错。

## 4. 四模式路由（全文直读 / 分段精读 / 多步翻书 / 混合检索）

- 有效全文直读预算由 `computeEffectiveFullReadBudget` 动态计算：`min(fullReadMaxTokens, floor(chatContextWindow × 0.75) - systemAndHistory - outputReserveTokens)`（`fullReadMaxTokens = 0` 禁用全文直读；默认 `chatContextWindow = 128000`、`outputReserveTokens = 8192`、`fullReadMaxTokens = 300000`，选择 Chat 模型时自动按检测结果联动填充并支持手动微调）。
- 勾选来源的估算 token ≤ 有效预算 → **全文直读（`full-read`）**；超过 → 默认进入 **分段精读（`segmented`）**；用户在对话顶栏开启「深度翻书」→ **多步翻书（`agentic`）**；全文直读若触发接口 `context_length_exceeded` 自动降级为分段精读；多步翻书若接口不支持 Function Calling 自动降级为 **混合检索（`retrieval`）**。
- 估算口径：CJK 字符 1 token/字，其余字符 3.8 字符/token，另加每行行号标记、段头与文件级开销。
- 全文拼装与前缀缓存：文件与切片按路径与行号确定性排序，全文置于系统提示之后的首条 user 消息（后接固定 assistant 确认），历史对话与当轮问题接在末尾，满足 DeepSeek 等 0-token 左前缀缓存规则；流式对话默认请求 `stream_options.include_usage` 并在界面展示缓存命中率（接口不支持时自动无感回退）。
- 分段精读引擎（`segmented.ts`）：不手动拆文件，运行时沿章节/分节边界动态打包为连续原文段；三层组装为 `[第 0 层] 全书章节导览地图`（置于稳定前缀便于缓存，无 `[N]` 编号，只用于导航不可作证；未生成摘要时自动降级为章节标题+行号目录；超出 `maxMapChars` 预算时按比例收紧每条摘要或自动折叠相邻区间，绝不截断丢弃后半文档）+ `[第 1 层] 1–3 个命中最密集的完整连续原文段`（结合原文混合检索与章节导览+别名匹配共同打分，跨全书分散命中自动覆盖首尾段）+ `[第 2 层] 段外高分零散切片及邻片`。
- 纯文本章切与泛用章节导览：`chunker.ts` 对无 Markdown `#` 标题的纯文本长文自动识别「第X章/卷/回/节」「Chapter N」「Part N」并强制断片、写入 `heading`；`sections.ts` 读取完整章节内容并按批（每批最多 10 章 / 45,000 字，3 路并发）输出通用三槽位紧凑格式（`核心：…｜实体：…｜推进：…`，同时适配小说、哲学社科、技术文档与研究笔记；单章超长时分段读完再合并，非 JSON 响应自动单章回退）。
- 多步翻书引擎（`agent.ts`）：在原有 6 个内置只读工具基础上新增 `read_segment`（查看虚拟分段目录或整段精读，外部 MCP 仍严格保持 4 工具契约），单次工具结果字符预算按模型有效预算动态计算（32,000–120,000 字符）。
- 网络代理与直连分流：`packages/core/src/http.ts` 提供零依赖 `setFetchImpl` 注入点；桌面端通过独立 `persist:api` 与 `persist:api-direct` Electron session 支持 `跟随系统代理` / `自定义代理（HTTP/HTTPS/SOCKS5）` / `直连` 三档配置，并允许为 Embedding / Rerank 单独开启「不走代理（直连）」；「测试连接」按各自独立连接与直连策略并行探测。
- 界面常驻模式徽标与工作台体验：勾选变化或切换「深度翻书」即重新估算，顶栏以语义徽标区分模式并独立警示读取异常；左栏精简为来源管理（合并导入与拖拽区、折叠单篇摘要、支持一键收起侧边栏）；无对话消息时在主区居中展示笔记本概览、来源摘要与 2×2 推荐提问卡片；消息流与一体化卡片式输入框居中限宽（「深度翻书」开关置于输入栏左下角）；设置弹窗按「对话模型 / 检索与重排 / 代理与常规」三标签页分组，支持浅色（暖纸）/ 暗色（深炭）/ 跟随系统主题切换；每条回答带模式标签、精读段数与缓存命中率。
- 至少勾选 1 篇来源才可提问；勾选为空时禁用提问并提示「请先在左侧勾选至少一个来源文件」（空勾选不得退化为整库全选，防 AI 笔记隔离被击穿）。

## 5. 引用契约

- 展示编号由客户端 `CitationRegistry` 统一分配、全局重编号、去重；MCP 服务端只返回稳定 locator（文件、标题路径、行号区间、chunk id），不分配展示编号，避免多轮工具调用撞号。
- 引用快照持久化：quote 原文片段 + 文件 + 行号 + 文件 SHA-256 + 标题路径；只存被实际引用的快照。原 chunk 被重索引删除时，原文抽屉用快照还原当时依据。
- 容错解析：模型输出的 `[1]`、`[1, 2]`、`[N1]`、`[N]1`、`【1】` 等漂移格式均须解析；裸 `[N]` 判定为无效占位符，不强行映射；程序按有效范围截断越界编号，前端重排。
- 源锚定纪律：严格模式下回答只用选中来源；来源没有的内容明确拒答，不用外部知识补齐。
- 对话持久化：问答与引用快照原子落库（conversations/messages/citations）；重开恢复最近对话；追问上下文取最近 3 轮；流式中途失败该轮不落库（不存半截回答）；支持在历史对话栏一键删除当前对话（级联清理消息与引用快照）。
- 报告模式与多文档自动命名（`packages/core/src/reports.ts`、`db.ts`）：
  - 主区顶栏提供「对话 | 报告」双视图切换（共用右侧原文抽屉，报告内 `[N]` 引用可直接点击定位原文）；内置 4 个泛用预设模板（简报文档 / 学习指南 / 常见问题 / 脉络与实体）、自定义报告与「✨ 智能推荐格式」（基于资料动态生成 3 个贴合题材的定制报告方案）；
  - 长文报告采用三级上下文组装（全文直读可复用前缀缓存，触发上下文超限时自动降级 / 全书三槽位地图+单文件摘要概览+跨文件轮询代表切片 / 无导览时的摘要概览+大纲+跨文件轮询采样兜底）；报告持久化于 SQLite `reports` 表（随删除笔记本级联清理，删本/退出自动中止在跑任务），前端支持多报告并发生成、按笔记本隔离的任务列表与左侧跨本进度条、失败重试/关闭、80ms 节流 Markdown 排版、复制、导出 `.md` 与存为来源笔记；
  - 索引维护与进程健壮性：引入 `CHUNKER_VERSION = 2`（`files.chunker_version` 迁移列），启动或切换旧笔记本时自动重建旧索引章节标题且保留已有摘要；桌面端启用 `app.requestSingleInstanceLock()` 单实例锁与 `render-process-gone` 白屏自动恢复；
  - 导入/扫描完成后支持后台低并发（最多 2 路、单批上限 8 篇）自动生成来源摘要与推荐问题（可在设置页开关），并仅对未手动命名的自由笔记本执行跨多文档聚合自动命名（管理弹窗支持「✨ AI 建议名称」手动重算，绝不覆盖用户手改名称与本地目录名）。
- 多笔记本与自由导入：每个笔记本独立隔离来源、切片、向量、章节导览、术语别名表、报告与历史对话；支持新建「自由笔记本」（托管目录 `userData/notebooks/<id>/`，支持点击「+ 导入文件」或拖拽 `.txt`/`.md` 文件/文件夹自动复制并增量索引，支持单个移除）与「关联已有本地文件夹」（删除笔记本或移除来源绝不删硬盘原文件）；支持切换、重命名与删除笔记本。

## 6. Scope 隔离与 MCP 工具

- 四个工具：`list_sources` / `get_outline` / `search_knowledge` / `read_source`。
- 工具参数**不接受 scope**；scope 在构造时锁死（外部 MCP 由启动参数锁定 notebook，自研客户端拦截工具调用注入/覆写 scope）。
- 工具返回稳定 locator 与 structuredContent，不返回展示引用编号。
- MCP 传输层用官方 SDK（`@modelcontextprotocol/sdk`，McpServer + StdioServerTransport，工具参数以 zod schema 声明）；握手、版本协商、参数校验与错误格式由 SDK 负责，工具逻辑在 core 与传输解耦。
- `--admin` 运维接管模式（显式开关，默认关闭）：在 4 个只读检索工具之外额外注册数据库/日志/对话/笔记工具（`list_notebooks`、`get_app_status`、`get_logs`、`scan_notebook`、`list_conversations`、`get_conversation`、`delete_conversation`、`save_note`）与桌面端 Live Bridge 工具（`desktop_status`、`desktop_logs`、`desktop_action`）；`scan_notebook` 仅允许扫描已登记笔记本或 `config.json` 中的 `notebookPath`，且不接受/不修改云端索引同意状态；仍不暴露 API Key，默认只读模式契约不变。
- 桌面端内置 **Streamable HTTP MCP 服务**（`apps/desktop/src/mcp-server.mjs`，默认 `http://127.0.0.1:18770/mcp`）：
  - 仅监听 `127.0.0.1`，强制 `Authorization: Bearer <token>`（持久 Token，支持设置页一键重置）并校验 `Host` 与 `Origin`（防 DNS rebinding 与浏览器跨站请求）；
  - 默认严格暴露上述 4 个只读工具 + `plainotebooklm://notebook/overview` 只读 Resource，作用域自动跟随桌面端当前激活笔记本，工具参数绝不接受 `scope`；
  - 设置弹窗新增「MCP 接入」Tab，支持启停、端口与 Token 管理、一键复制客户端配置（Antigravity / Claude Code / Cursor / Claude Desktop Stdio）、查看最近外部调用记录，并可按需显式勾选开放深读工具（`grep_text`、`read_segment`）与委托问答（`ask_notebook`，复用桌面端长文本引擎返回带行号引用的回答，不污染桌面端对话历史；返回体自动过滤为仅含实际被引用的精简定位并连续重排编号 `[1]`、`[2]`，避免全文直读时响应体膨胀）；`search_knowledge` 默认按相关度降序返回并透出分数。
- Stdio CLI（`apps/cli/src/kb.mjs --mcp`）：未显式传 `KB_DB` 时自动发现桌面端 `userData/kb.db` 与 `config.json`（含按同源规则复用系统凭据管理器 Key）；`--notebook` 支持按名称或 ID 匹配，省略时默认跟随桌面端当前激活笔记本；支持可选 `--extended` 开放 `grep_text` / `read_segment`（默认仍严格 4 工具）。
- 桌面端 Live Bridge 仅监听 `127.0.0.1`（默认端口 18769），每次启动生成随机 Bearer Token 写入 `userData/bridge.json`（退出清理），拒绝带 `Origin` 头的浏览器请求。

## 7. 隐私与密钥

- 云端同意门禁（consent gate）覆盖 embedding / rerank / chat / 摘要全部外发正文的接口，未按笔记本显式同意不外发文本；支持 `.kbignore` 排除；全量重算前成本确认。
- API Key 存储优先级：环境变量（开发期）→ 系统凭据管理器（`@napi-rs/keyring`，Windows 即凭据管理器）→ Electron safeStorage 加密落盘 → 双不可用时仅内存并注明。Key 不进配置文件明文、不进日志；配置只存 secretRef；设置页显示当前存储后端。
- 旧版 safeStorage 密文启动时自动迁移到 keyring 并清空配置密文。

## 8. 评测门禁

正式评测集 30 题（10 细节 / 8 跨文档 / 6 多轮指代追问 / 6 无答案拒答），红线：

- 细节题 Top-8 来源召回 ≥ 85%
- 引用准确率 ≥ 90%
- 无答案拒答 6/6

**现状（2026-12-30）：门禁未达标、未执行。** 已完成的是合成语料端到端（16 切片 3 题全对）与真实语料首测（35 万字符小说 7 题，检索 Top 命中全部落在正确故事）；阶段二是在 Li 选定下先行推进的，不代表门禁通过。30 题评测在 ROADMAP Now。

## 9. 已知未验证项

- Windows 真机：界面、文件夹选择、中文路径、凭据管理器真实读写、NSIS/portable 安装运行（Linux 打包产物已冒烟通过；Windows 安装包须在 Windows 上 `npm run dist:win` 构建）。
- 真实 API 下全文直读模式的引用纪律（估算与拼装为离线验证）。
- 语言跟随不稳：英文问题偶用中文回答，待提示词调优验证。
- 安装包未签名（SmartScreen 会警告）；图标为占位图（脚本生成）。
- `.github/workflows/release.yml` 已在 `v0.2.0` 正式发布验证通过（Run `#53136754487`，`id=506442818`，含 Setup/Portable/latest.yml/blockmap），现已推送 `v0.4.0` 触发正式构建发布；`electron-updater` 在线自动更新仍待 Windows 安装版真机实测。
