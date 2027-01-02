# PlainotebookLM

Windows 本地极简长文本知识库（原名 Plainbase）：只支持 `.txt` / `.md`，支持多笔记本独立管理、拖拽导入与多步翻书研究，文本对话体验对标 NotebookLM 的 source grounding（源锚定）——回答只使用你选中的来源，每个论断带可点击引用，跳回原文行号。

> 个人开源项目，非 Google 官方产品，致敬 NotebookLM 的源锚定与多笔记本交互体验。

## 形态：一库三入口

- `packages/core` 零 UI 依赖的核心引擎：编码探测（GBK/UTF-8）、结构感知切片、SQLite（FTS5 中文 bigram + Float32 BLOB 向量内存余弦）、混合检索（向量 + BM25，RRF 融合，可选 rerank）、MCP 工具逻辑、引用注册表。
- `apps/desktop` Electron 三栏客户端：来源勾选 / 流式对话 / 原文抽屉，主进程进程内直调 core。
- `apps/cli` CLI 入口：`kb scan` 建索引、`kb search` 调试检索、`kb --mcp --notebook <名称>` 起 MCP stdio 服务（scope 启动锁死）。

## 模型配置

chat / embedding / rerank 三个角色各自拥有**独立的 Base URL 与 API Key 凭据槽位**（留空且同源时自动继承上层，跨域名绝不泄露 Key），支持海外/国内/本地 Ollama 自由混搭：

- 支持 **网络代理**（跟随系统代理 / 自定义 HTTP·HTTPS·SOCKS5 / 直连），并支持为 Embedding / Rerank 单独勾选「不走代理（直连）」。
- 支持 **一键获取可用模型列表**（OpenAI 兼容 `GET /models` 与本地 Ollama `GET /api/tags`，按角色将匹配模型置顶）与 **Chat 模型上下文长度两层自动检测**（接口元数据 / Ollama `/api/show` 优先，常见模型名兜底），自动联动填充上下文窗口、输出预留与全文直读上限。
- 默认参考搭配：
  - embedding：`Qwen/Qwen3-Embedding-0.6B`（留空则纯本地 FTS5 检索）
  - rerank：`Qwen/Qwen3-Reranker-0.6B`（可关闭，纯本地模式自动跳过）
  - chat：`Qwen/Qwen3-32B` 或 1M 上下文模型（如 `deepseek-flash`、`gemini-2.5-flash`）

云端接口必须按笔记本显式同意，支持 `.kbignore`；各槽位 API Key 优先存系统凭据管理器（`@napi-rs/keyring`，Windows 上即凭据管理器），不可用时回退 Electron safeStorage 加密存储，绝不进配置文件明文或日志；设置页会注明当前存储后端。

## 运行

需要 Node 24 LTS 线（`node:sqlite` + FTS5）。Electron 45.8.3 内置 Node v24.24 已实测 FTS5 可用。

```powershell
cd apps/desktop
npm install
npm start
```

打包 Windows 安装包（NSIS）+ 便携版（portable），在 Windows 上运行：

```powershell
cd apps/desktop
npm install
npm run dist:win
```

产物在 `apps/desktop/release/`：`PlainotebookLM-Setup-<版本>.exe` 与 `PlainotebookLM-Portable-<版本>.exe`。打包用 electron-builder，asar 开启、原生模块（keyring 的预编译 `.node`）经 asarUnpack 解出，core 引擎经 extraResources 放在 `resources/core`。图标 `apps/desktop/build/icon.png` 目前是占位图。

CLI（开发期用环境变量传 Key）：

```powershell
cd apps/cli; npm install; cd ../..
$env:KB_DB = "./kb.db"
node apps/cli/src/kb.mjs scan <笔记目录> --notebook 我的笔记 --allow-cloud
node apps/cli/src/kb.mjs search "你的问题" --notebook 我的笔记
```

## 测试

```powershell
node apps/cli/scripts/test/test-core.mjs
node apps/cli/scripts/test/test-mcp-sdk.mjs
node apps/desktop/scripts/test-secret-store.mjs
```

覆盖 FTS5、云端同意门禁、`.kbignore`、GBK 解码、增量索引、chunker 行号、四个 MCP 工具与 scope 隔离。

## 文档

- [SPEC.md](SPEC.md) — 规格书（单一事实源：定位、硬性要求、双模式、引用契约、隐私、评测门禁）
- [docs/architecture.md](docs/architecture.md) — 架构：一库三入口、模块职责、数据流、schema、打包
- [docs/design-decisions.md](docs/design-decisions.md) — 设计决策记录（为什么这么选）
- [docs/pitfalls.md](docs/pitfalls.md) — 踩坑记录（以为 → 实测 → 对策）
- [ROADMAP.md](ROADMAP.md) — 路线图（Now / Next / Later / Non-goals）
- [CHANGELOG.md](CHANGELOG.md) — 变更日志
- [LICENSE](LICENSE) — MIT

## 状态

阶段二：`v0.4.0` 已发布（GitHub Releases 自动构建 NSIS Setup 与 Portable 版）；支持四模式长文本阅读（全文直读含前缀缓存 / 分段精读 / 多步翻书 / 混合检索）、三模型独立连接与代理分流、自动拉取模型列表与上下文检测、泛用三槽位章节导览与全覆盖地图、**桌面端内置 Streamable HTTP MCP 服务（`127.0.0.1:18770/mcp`）与外部 Agent 一键接入**、**报告工作室（多报告并发生成、Markdown 排版、超大库三级降级与轮询采样）**、多文档聚合自动命名、单实例锁与暗色工作台界面。待办：Windows 真机安装版自动更新复测、30 题正式评测。详见 `docs/HANDOFF.md`。
