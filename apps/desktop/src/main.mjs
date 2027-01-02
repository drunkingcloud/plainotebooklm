// Electron 主进程：进程内直调 core（一库三入口的 GUI 入口）。
// API Key 优先存系统凭据管理器（@napi-rs/keyring），不可用时回退 safeStorage 加密落盘。
import { app, BrowserWindow, dialog, ipcMain, Menu, net, safeStorage, session, shell } from "electron";
import updaterPkg from "electron-updater";
import {
  readFileSync, writeFileSync, existsSync, mkdirSync, appendFileSync,
  copyFileSync, unlinkSync, rmSync, statSync, readdirSync,
} from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { basename, extname, join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import {
  createSecretStore, loadKeyringEntry,
  EMBED_KEYRING_ACCOUNT, RERANK_KEYRING_ACCOUNT,
} from "./secret-store.mjs";
import { createUpdater } from "./updater.mjs";
import { createLiveBridge } from "./bridge.mjs";
import { createDesktopMcpServer, generateMcpToken } from "./mcp-server.mjs";

// 单实例锁：防止重复启动（含外部工具/Agent 误拉起第二个桌面进程）争抢同一 userData 与 SQLite 导致原窗口白屏。
const gotSingleInstanceLock =
  process.env.PLAINOTEBOOKLM_ALLOW_MULTI_INSTANCE === "1" || app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
}

// core 定位：开发期用仓库内 packages/core；打包后 core 经 extraResources 放在 resources/core。
// .ts 靠 Node 24 type stripping 直接运行（core 只用 erasable 语法）。
const coreEntry = app.isPackaged
  ? join(process.resourcesPath, "core", "src", "index.ts")
  : join(import.meta.dirname, "../../../packages/core/src/index.ts");
const {
  KnowledgeBase, scanNotebook, hybridSearch, createEmbedder, createReranker,
  CitationRegistry, buildGroundedMessages, buildFullReadMessages,
  buildSegmentedReadMessages, planSegmentedRead, sortFullReadFiles,
  computeEffectiveFullReadBudget, estimateFullReadTokens, decideChatMode,
  decodeText, normalizeNewlines, parseCitationNumbers, streamChat,
  generateInsight, saveAnswerAsNote, KnowledgeTools, runAgenticChat,
  generateSectionSummaries, parseAliasGroups, formatAliasGroups,
  setFetchImpl, coreFetch,
  REPORT_TEMPLATES, getReportTemplate, buildReportContext, buildReportMessages,
  suggestReportFormats, suggestNotebookTitle, fallbackNotebookTitle, saveReportAsNote,
} = await import(pathToFileURL(coreEntry).href);

const DEFAULT_CONFIG = {
  activeNotebookId: "",
  notebookPath: "",
  // 对话模型（Chat）主连接；保留 baseUrl 字段名兼容历史配置
  baseUrl: "https://api.siliconflow.cn/v1",
  chatModel: "Qwen/Qwen3-32B",
  // 向量模型（Embedding）独立连接；embedBaseUrl 留空时复用 Chat Base URL
  embedBaseUrl: "",
  embedModel: "Qwen/Qwen3-Embedding-0.6B",
  embedDirect: false,
  // 重排模型（Rerank）独立连接；rerankBaseUrl 留空时依次复用 Embedding -> Chat Base URL
  rerankBaseUrl: "",
  rerankModel: "Qwen/Qwen3-Reranker-0.6B",
  rerankDirect: false,
  // 模型上下文窗口与单轮输出预留（用于动态计算有效全文直读预算）
  chatContextWindow: 128000,
  outputReserveTokens: 8192,
  // 全文直读有效上限（估算 token，0 = 禁用；实际预算取 min(此值, 模型上下文预算)）
  fullReadMaxTokens: 300000,
  // 网络代理：system = 跟随系统代理，custom = 自定义代理地址，direct = 直连
  proxyMode: "system",
  proxyUrl: "",
  cloudConsent: false,
  autoCheckUpdates: true,
  autoGenerateInsights: true,
  // 桌面端内置 Streamable HTTP MCP 服务
  mcpEnabled: true,
  mcpPort: 18770,
  mcpToken: "",
  mcpAllowDeepRead: false,
  mcpAllowAsk: false,
};

let win;
let kb;
let updater;
let bridge;
let mcpServer;
let apiSession = null;
let directSession = null;
let proxyRouting = {
  chatBaseUrl: "",
  embedBaseUrl: "",
  rerankBaseUrl: "",
  embedDirect: false,
  rerankDirect: false,
};
const runtimeLogs = [];

function cleanBaseUrl(url) {
  return String(url ?? "").trim().replace(/\/+$/, "");
}

function sameUrlOrigin(a, b) {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return cleanBaseUrl(a) === cleanBaseUrl(b);
  }
}

function shouldUseDirectFetch(input) {
  const url = typeof input === "string"
    ? input
    : (input instanceof URL ? input.href : String(input?.url ?? ""));
  if (!url) return false;
  if (isLocalUrl(url)) return true;
  if (proxyRouting.embedDirect) {
    if (proxyRouting.embedBaseUrl && proxyRouting.embedBaseUrl !== proxyRouting.chatBaseUrl && url.startsWith(proxyRouting.embedBaseUrl)) {
      return true;
    }
    if (url.endsWith("/embeddings") || url.endsWith("/api/embed")) return true;
  }
  if (proxyRouting.rerankDirect) {
    if (proxyRouting.rerankBaseUrl && proxyRouting.rerankBaseUrl !== proxyRouting.chatBaseUrl && url.startsWith(proxyRouting.rerankBaseUrl)) {
      return true;
    }
    if (url.endsWith("/rerank")) return true;
  }
  return false;
}

async function applyProxyConfig(proxyMode, proxyUrl, routing = config) {
  const mode = proxyMode === "custom" || proxyMode === "direct" ? proxyMode : "system";
  const cleanedUrl = String(proxyUrl ?? "").trim();
  if (!apiSession) {
    apiSession = session.fromPartition("persist:api");
  }
  if (!directSession) {
    directSession = session.fromPartition("persist:api-direct");
    await directSession.setProxy({ mode: "direct" });
  }
  if (mode === "direct") {
    await apiSession.setProxy({ mode: "direct" });
  } else if (mode === "custom" && cleanedUrl) {
    await apiSession.setProxy({
      mode: "fixed_servers",
      proxyRules: cleanedUrl,
      proxyBypassRules: "localhost,127.0.0.1,<local>",
    });
  } else {
    await apiSession.setProxy({ mode: "system" });
  }
  const chatBaseUrl = cleanBaseUrl(routing?.baseUrl);
  const embedBaseUrl = cleanBaseUrl(routing?.embedBaseUrl) || chatBaseUrl;
  const rerankBaseUrl = cleanBaseUrl(routing?.rerankBaseUrl) || embedBaseUrl;
  proxyRouting = {
    chatBaseUrl,
    embedBaseUrl,
    rerankBaseUrl,
    embedDirect: Boolean(routing?.embedDirect),
    rerankDirect: Boolean(routing?.rerankDirect),
  };
  if (typeof apiSession.fetch === "function") {
    setFetchImpl((input, init) => {
      const target = shouldUseDirectFetch(input) && typeof directSession?.fetch === "function"
        ? directSession
        : apiSession;
      return target.fetch(input, init);
    });
  } else if (typeof net?.fetch === "function") {
    setFetchImpl((input, init) => net.fetch(input, init));
  }
}
const pendingBridgeCalls = new Map();
let bridgeSeq = 0;

function pushRuntimeLog(level, source, message) {
  runtimeLogs.push({ ts: new Date().toISOString(), level, source, message: String(message ?? "") });
  if (runtimeLogs.length > 200) runtimeLogs.shift();
}

function callRenderer(action, payload = {}) {
  if (!win || win.isDestroyed()) return Promise.reject(new Error("桌面端窗口不可用"));
  const callId = `b_${++bridgeSeq}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingBridgeCalls.delete(callId);
      reject(new Error(`渲染层响应超时: ${action}`));
    }, 5000);
    pendingBridgeCalls.set(callId, { resolve, reject, timer });
    win.webContents.send("bridge:command", { callId, action, payload });
  });
}
let config = { ...DEFAULT_CONFIG };
let apiKey = process.env.KB_API_KEY ?? "";
let embedApiKey = process.env.KB_EMBED_API_KEY ?? "";
let rerankApiKey = process.env.KB_RERANK_API_KEY ?? "";
const secretStore = createSecretStore({ keyringEntry: loadKeyringEntry(), safeStorage });
const embedSecretStore = createSecretStore({ keyringEntry: loadKeyringEntry(console, EMBED_KEYRING_ACCOUNT), safeStorage });
const rerankSecretStore = createSecretStore({ keyringEntry: loadKeyringEntry(console, RERANK_KEYRING_ACCOUNT), safeStorage });
// 旧版 safeStorage 密文（base64）；keyring 可用时迁移后清空，仅回退模式保留
let legacyKeyEncrypted = "";
let legacyEmbedKeyEncrypted = "";
let legacyRerankKeyEncrypted = "";

function configPath() { return join(app.getPath("userData"), "config.json"); }
function logPath() { return join(app.getPath("userData"), "plainotebooklm.log"); }
// 错误落盘：界面只显示摘要，完整堆栈进日志，用户可把日志发给开发者排查。
function logError(context, err) {
  const detail = err?.stack ?? err;
  const line = `[${new Date().toISOString()}] ${context}: ${detail}\n`;
  pushRuntimeLog("error", "main", `${context}: ${detail}`);
  try { appendFileSync(logPath(), line); } catch { /* 日志写失败不掩盖原错误 */ }
  console.error(context, err);
}
function dbPath() { return join(app.getPath("userData"), "kb.db"); }

function loadConfig() {
  let saved = null;
  try {
    saved = JSON.parse(readFileSync(configPath(), "utf-8"));
    config = { ...DEFAULT_CONFIG, ...saved.config };
  } catch { /* 首次启动无配置 */ }
  legacyKeyEncrypted = saved?.keyEncrypted ?? "";
  legacyEmbedKeyEncrypted = saved?.embedKeyEncrypted ?? "";
  legacyRerankKeyEncrypted = saved?.rerankKeyEncrypted ?? "";
  let dirty = false;

  if (apiKey) { // 环境变量优先（开发期），不触碰已存凭据
    secretStore.markEnv();
  } else {
    const loaded = secretStore.load(legacyKeyEncrypted);
    apiKey = loaded.apiKey;
    if (loaded.legacyEncrypted !== legacyKeyEncrypted) {
      legacyKeyEncrypted = loaded.legacyEncrypted;
      dirty = true;
    }
  }

  if (embedApiKey) {
    embedSecretStore.markEnv();
  } else {
    const loaded = embedSecretStore.load(legacyEmbedKeyEncrypted);
    embedApiKey = loaded.apiKey;
    if (loaded.legacyEncrypted !== legacyEmbedKeyEncrypted) {
      legacyEmbedKeyEncrypted = loaded.legacyEncrypted;
      dirty = true;
    }
  }

  if (rerankApiKey) {
    rerankSecretStore.markEnv();
  } else {
    const loaded = rerankSecretStore.load(legacyRerankKeyEncrypted);
    rerankApiKey = loaded.apiKey;
    if (loaded.legacyEncrypted !== legacyRerankKeyEncrypted) {
      legacyRerankKeyEncrypted = loaded.legacyEncrypted;
      dirty = true;
    }
  }

  if (!config.mcpToken) {
    config.mcpToken = generateMcpToken();
    dirty = true;
  }

  if (dirty) saveConfig(); // 迁移到凭据管理器后清掉 config 里的旧密文
  console.info(`[secret-store] 后端=${secretStore.backend}，${secretStore.note}`);
}

function saveConfig() {
  mkdirSync(app.getPath("userData"), { recursive: true });
  // config.json 只存非敏感配置；*Encrypted 仅在 safeStorage 回退模式下非空（密文）
  writeFileSync(configPath(), JSON.stringify({
    config,
    keyEncrypted: legacyKeyEncrypted,
    embedKeyEncrypted: legacyEmbedKeyEncrypted,
    rerankKeyEncrypted: legacyRerankKeyEncrypted,
  }, null, 2));
}

const activeChats = new Map();
const activeReports = new Map();
let bgInsightsAbort = null;

function managedNotebooksDir() {
  return join(app.getPath("userData"), "notebooks");
}

function isManagedPath(targetPath) {
  if (!targetPath) return false;
  const base = resolve(managedNotebooksDir()).toLowerCase();
  const target = resolve(targetPath).toLowerCase();
  return target.startsWith(base + sep);
}

function notebookId() {
  if (config.activeNotebookId && kb?.getNotebook?.(config.activeNotebookId)) {
    return config.activeNotebookId;
  }
  if (config.notebookPath) {
    const normalized = resolve(config.notebookPath);
    const existing = kb?.findNotebookIdByRootPath?.(normalized);
    if (existing) return existing;
    return createHash("sha256").update(normalized.toLowerCase()).digest("hex").slice(0, 12);
  }
  const list = kb?.listNotebooks?.() ?? [];
  if (list.length > 0) return list[0].id;
  return "default";
}

function activeNotebookPath() {
  const nb = kb?.getNotebook?.(notebookId());
  return nb?.rootPath || config.notebookPath || "";
}

function notebookName() {
  const nb = kb?.getNotebook?.(notebookId());
  if (nb?.name) return nb.name;
  const root = activeNotebookPath();
  return root ? basename(root) : "default";
}

function ensureManagedNotebook(name = "未命名笔记本", { autoNamed = false } = {}) {
  const id = `nb-${randomBytes(4).toString("hex")}`;
  const dir = join(managedNotebooksDir(), id);
  mkdirSync(dir, { recursive: true });
  kb.upsertNotebook(id, name.trim() || "未命名笔记本", dir);
  if (autoNamed) kb.setNotebookAutoNamed(id, true);
  kb.setCloudIndexingConsent(id, config.cloudConsent);
  config.activeNotebookId = id;
  config.notebookPath = dir;
  saveConfig();
  return { id, name: kb.getNotebook(id)?.name ?? name, rootPath: dir, managed: true };
}

function collectTextFiles(inputPaths) {
  const supported = new Set([".txt", ".md"]);
  const files = [];
  const skipped = [];
  const walk = (p) => {
    let st;
    try { st = statSync(p); } catch { skipped.push({ path: p, reason: "路径不存在" }); return; }
    if (st.isDirectory()) {
      for (const entry of readdirSync(p, { withFileTypes: true })) {
        if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
        walk(join(p, entry.name));
      }
      return;
    }
    if (!st.isFile()) return;
    if (supported.has(extname(p).toLowerCase())) {
      files.push(p);
    } else {
      skipped.push({ path: basename(p), reason: "仅支持 .txt / .md" });
    }
  };
  for (const p of inputPaths ?? []) {
    if (typeof p === "string" && p.trim()) walk(p.trim());
  }
  return { files, skipped };
}

function uniqueDestPath(dir, filename) {
  const ext = extname(filename);
  const stem = filename.slice(0, filename.length - ext.length);
  let candidate = join(dir, filename);
  let idx = 2;
  while (existsSync(candidate)) {
    candidate = join(dir, `${stem} (${idx++})${ext}`);
  }
  return candidate;
}

async function importPathsToActiveNotebook(inputPaths) {
  const { files, skipped } = collectTextFiles(inputPaths);
  if (!files.length) {
    return { imported: [], skipped, scan: null };
  }
  let targetDir = activeNotebookPath();
  if (!targetDir || !kb.getNotebook(notebookId())) {
    const created = ensureManagedNotebook("未命名笔记本", { autoNamed: true });
    targetDir = created.rootPath;
  }
  mkdirSync(targetDir, { recursive: true });
  const resolvedTarget = resolve(targetDir).toLowerCase();
  const imported = [];
  for (const src of files) {
    const resolvedSrc = resolve(src);
    if (resolvedSrc.toLowerCase().startsWith(resolvedTarget + sep)) {
      imported.push(basename(src));
      continue;
    }
    const dest = uniqueDestPath(targetDir, basename(src));
    copyFileSync(resolvedSrc, dest);
    imported.push(basename(dest));
  }
  const scan = await scanCurrent();
  return { imported, skipped, scan };
}

function isLocalUrl(url) {
  try {
    const host = new URL(url).hostname;
    return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
}

function resolveConnection(role, cfg = config, keys = {}) {
  const chatUrl = cleanBaseUrl(cfg.baseUrl);
  const embedUrlRaw = cleanBaseUrl(cfg.embedBaseUrl);
  const rerankUrlRaw = cleanBaseUrl(cfg.rerankBaseUrl);

  const chatKey = keys.chatKey !== undefined ? keys.chatKey : apiKey;
  const embedKeyOwn = keys.embedKey !== undefined ? keys.embedKey : embedApiKey;
  const rerankKeyOwn = keys.rerankKey !== undefined ? keys.rerankKey : rerankApiKey;

  if (role === "chat") {
    return { baseUrl: chatUrl, apiKey: chatKey || "", direct: false, isLocal: isLocalUrl(chatUrl) };
  }
  if (role === "embedding") {
    const baseUrl = embedUrlRaw || chatUrl;
    const isLocal = isLocalUrl(baseUrl);
    // 仅当未填独立 URL 或与 Chat 同源时才复用 Chat Key，防止把 Chat Key 泄露到第三方域名
    const sameOriginAsChat = !embedUrlRaw || sameUrlOrigin(embedUrlRaw, chatUrl);
    const effectiveKey = isLocal ? "" : (embedKeyOwn || (sameOriginAsChat ? chatKey : ""));
    return { baseUrl, apiKey: effectiveKey || "", direct: Boolean(cfg.embedDirect), isLocal };
  }
  if (role === "rerank") {
    const baseUrl = rerankUrlRaw || embedUrlRaw || chatUrl;
    const isLocal = isLocalUrl(baseUrl);
    let effectiveKey = "";
    if (!isLocal) {
      if (rerankKeyOwn) {
        effectiveKey = rerankKeyOwn;
      } else if (embedUrlRaw && (!rerankUrlRaw || sameUrlOrigin(rerankUrlRaw, embedUrlRaw))) {
        effectiveKey = embedKeyOwn || (sameUrlOrigin(embedUrlRaw, chatUrl) ? chatKey : "");
      } else if (!rerankUrlRaw || sameUrlOrigin(rerankUrlRaw, chatUrl)) {
        effectiveKey = chatKey;
      }
    }
    return { baseUrl, apiKey: effectiveKey || "", direct: Boolean(cfg.rerankDirect), isLocal };
  }
  return { baseUrl: chatUrl, apiKey: chatKey || "", direct: false, isLocal: isLocalUrl(chatUrl) };
}

function assertCloudConsent(role = "chat") {
  const conn = resolveConnection(role);
  if (!conn.isLocal && !config.cloudConsent) {
    throw new Error("当前使用云端 API，请先在「模型设置」中勾选同意将笔记内容发送至云端接口。");
  }
}

function modelDeps() {
  const chatConn = resolveConnection("chat");
  const embedConn = resolveConnection("embedding");
  const rerankConn = resolveConnection("rerank");
  const resolveSecret = async (ref) => {
    if (ref === "embed") return embedConn.apiKey || undefined;
    if (ref === "rerank") return rerankConn.apiKey || undefined;
    return chatConn.apiKey || undefined;
  };
  const embed = config.embedModel && embedConn.baseUrl
    ? createEmbedder({
        id: "embed", provider: embedConn.isLocal ? "ollama" : "openai-compatible",
        baseUrl: embedConn.baseUrl, model: config.embedModel, secretRef: "embed",
        dimensions: 0, batchSize: 32, queryPrefix: "", documentPrefix: "", isLocal: embedConn.isLocal,
      }, resolveSecret)
    : undefined;
  const rerank = config.rerankModel && rerankConn.baseUrl && !rerankConn.isLocal
    ? createReranker({
        enabled: true, baseUrl: rerankConn.baseUrl, model: config.rerankModel, secretRef: "rerank",
      }, resolveSecret)
    : null;
  return {
    kb,
    embeddingProfileId: config.embedModel || "none",
    embed,
    rerank,
    isLocal: embedConn.isLocal,
    chatBaseUrl: chatConn.baseUrl,
    resolveSecret,
  };
}

function rankModelsForRole(ids, role) {
  const unique = [...new Set(ids.map((s) => String(s ?? "").trim()).filter(Boolean))];
  const isEmbed = (id) => /(?:embed|bge-(?:m3|large|base|small)|e5-|gte-|nomic|text-embedding)/i.test(id) && !/rerank/i.test(id);
  const isRerank = (id) => /rerank/i.test(id);
  const score = (id) => {
    if (role === "embedding") return isEmbed(id) ? 0 : (isRerank(id) ? 2 : 1);
    if (role === "rerank") return isRerank(id) ? 0 : (isEmbed(id) ? 2 : 1);
    return (!isEmbed(id) && !isRerank(id)) ? 0 : 1;
  };
  unique.sort((a, b) => score(a) - score(b) || a.localeCompare(b));
  const recommendedCount = unique.filter((id) => score(id) === 0).length;
  return { models: unique, recommendedCount };
}

function inferModelContextWindow(modelId) {
  const id = String(modelId ?? "").trim().toLowerCase();
  if (!id) return null;
  if (/deepseek[-_/]?(?:v?4|flash)/i.test(id)) return 1000000;
  if (/deepseek[-_/]?(?:chat|reasoner|v3|r1)/i.test(id)) return 128000;
  if (/gemini[-_/]?(?:2\.5|2\.0|1\.5)/i.test(id)) return 1000000;
  if (/gpt-4\.1/i.test(id)) return 1000000;
  if (/(?:gpt-4o|gpt-4-turbo|(?:^|[/:_-])o[134](?:$|[-_/]))/i.test(id)) return 128000;
  if (/claude[-_/]?(?:3|4|sonnet|opus|haiku)/i.test(id)) return 200000;
  if (/(?:qwen3|qwen2\.5|qwq)/i.test(id)) return 128000;
  if (/(?:glm-4|kimi|llama-3\.[123]|llama-4)/i.test(id)) return 128000;
  const mMatch = id.match(/(?:^|[-_/])(\d+)m(?:$|[-_/])/i);
  if (mMatch) {
    const n = Number(mMatch[1]);
    if (n >= 1 && n <= 4) return n * 1000000;
  }
  const kMatch = id.match(/(?:^|[-_/])(\d+)k(?:$|[-_/])/i);
  if (kMatch) {
    const n = Number(kMatch[1]);
    if (n >= 4 && n <= 2000) return n * 1000;
  }
  return null;
}

function suggestChatBudget(contextWindow, maxOutputTokens = null) {
  const cw = Math.max(4096, Math.floor(Number(contextWindow) || 0));
  const reserveCap = cw < 16384
    ? Math.max(1024, Math.floor((cw * 0.25) / 512) * 512)
    : 8192;
  const outputReserveTokens = maxOutputTokens && maxOutputTokens > 0
    ? Math.max(1024, Math.min(reserveCap, Math.floor(Number(maxOutputTokens))))
    : reserveCap;
  const usable = Math.max(4000, Math.floor(cw * 0.75) - outputReserveTokens);
  const step = usable >= 100000 ? 10000 : (usable >= 20000 ? 5000 : 2000);
  const fullReadMaxTokens = Math.min(300000, Math.max(4000, Math.floor(usable / step) * step));
  return { contextWindow: cw, outputReserveTokens, fullReadMaxTokens };
}

function extractApiModelMeta(raw) {
  if (!raw || typeof raw !== "object") return null;
  const cwCandidates = [
    raw.context_length,
    raw.max_model_len,
    raw.context_window,
    raw.max_context_length,
    raw.input_token_limit,
    raw.top_provider?.context_length,
  ];
  const cw = cwCandidates.map(Number).find((v) => Number.isFinite(v) && v >= 2048);
  if (!cw) return null;
  const outCandidates = [
    raw.max_output_tokens,
    raw.output_token_limit,
    raw.top_provider?.max_completion_tokens,
  ];
  const maxOut = outCandidates.map(Number).find((v) => Number.isFinite(v) && v >= 512) ?? null;
  return { ...suggestChatBudget(cw, maxOut), source: "api" };
}

function buildModelMetaMap(ids, rawById, role) {
  if (role !== "chat") return {};
  const meta = {};
  for (const id of ids) {
    const fromApi = extractApiModelMeta(rawById.get(id));
    if (fromApi) {
      meta[id] = fromApi;
      continue;
    }
    const inferred = inferModelContextWindow(id);
    if (inferred) {
      meta[id] = { ...suggestChatBudget(inferred), source: "heuristic" };
    }
  }
  return meta;
}

async function fetchOllamaModelContext(conn, modelId) {
  const fetcher = typeof directSession?.fetch === "function"
    ? (input, init) => directSession.fetch(input, init)
    : coreFetch;
  const root = conn.baseUrl.replace(/\/v1$/i, "");
  const res = await fetcher(`${root}/api/show`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: modelId }),
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) return null;
  const json = await res.json();
  const info = json?.model_info ?? {};
  for (const [k, v] of Object.entries(info)) {
    if (k.endsWith(".context_length") && Number.isFinite(Number(v)) && Number(v) >= 2048) {
      return { ...suggestChatBudget(Number(v)), source: "ollama" };
    }
  }
  return null;
}

async function fetchModelsFromEndpoint(conn, role) {
  const fetcher = conn.direct && typeof directSession?.fetch === "function"
    ? (input, init) => directSession.fetch(input, init)
    : (typeof apiSession?.fetch === "function" ? (input, init) => apiSession.fetch(input, init) : coreFetch);

  const tryOpenAiModels = async () => {
    const headers = {};
    if (!conn.isLocal && conn.apiKey) headers.authorization = `Bearer ${conn.apiKey}`;
    const res = await fetcher(`${conn.baseUrl}/models`, {
      method: "GET", headers, signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`HTTP ${res.status}${text ? `: ${text.slice(0, 140)}` : ""}`);
    }
    const json = await res.json();
    const rawItems = Array.isArray(json?.data)
      ? json.data
      : (Array.isArray(json?.models) ? json.models : []);
    const rawById = new Map();
    const list = [];
    for (const item of rawItems) {
      const id = String(item?.id ?? item?.name ?? "").trim();
      if (!id) continue;
      list.push(id);
      rawById.set(id, item);
    }
    const ranked = rankModelsForRole(list, role);
    return { ...ranked, modelMeta: buildModelMetaMap(ranked.models, rawById, role) };
  };

  const tryOllamaTags = async () => {
    const root = conn.baseUrl.replace(/\/v1$/i, "");
    const res = await fetcher(`${root}/api/tags`, {
      method: "GET", signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = await res.json();
    const list = Array.isArray(json?.models) ? json.models.map((m) => m?.name ?? m?.model) : [];
    const ranked = rankModelsForRole(list, role);
    return { ...ranked, modelMeta: buildModelMetaMap(ranked.models, new Map(), role) };
  };

  if (conn.isLocal) {
    try {
      const r = await tryOllamaTags();
      if (r.models.length > 0) return r;
    } catch { /* 退回 OpenAI 兼容 /models（如 LM Studio / vLLM） */ }
    return tryOpenAiModels();
  }
  return tryOpenAiModels();
}

async function tryAutoRenameNotebook(targetId, signal) {
  const nb = kb.getNotebook(targetId);
  if (!nb || !nb.isAutoNamed) return null;
  const nonAiFiles = kb.listFiles({ notebookId: targetId }).filter((f) => !f.isAiNote);
  if (!nonAiFiles.length) return null;
  let nextName = "";
  const canCallLlm = Boolean(config.cloudConsent && config.chatModel && (apiKey || isLocalUrl(config.baseUrl)));
  if (canCallLlm) {
    const deps = modelDeps();
    nextName = await suggestNotebookTitle(
      { baseUrl: deps.chatBaseUrl, model: config.chatModel, secretRef: "main" },
      deps.resolveSecret,
      nonAiFiles.map((f) => ({ relPath: f.relPath, summary: f.summary })),
      signal,
    );
  } else {
    nextName = fallbackNotebookTitle(nonAiFiles.map((f) => f.relPath));
  }
  if (!nextName || signal?.aborted) return null;
  const renamed = kb.autoRenameNotebook(targetId, nextName);
  if (renamed) {
    win?.webContents.send("notebooks:updated", { notebookId: targetId, name: renamed });
  }
  return renamed;
}

function scheduleBackgroundInsightsAndNaming(targetId) {
  if (!targetId) return;
  bgInsightsAbort?.abort();
  const controller = new AbortController();
  bgInsightsAbort = controller;
  const { signal } = controller;

  void (async () => {
    try {
      const allNonAi = kb.listFiles({ notebookId: targetId }).filter((f) => !f.isAiNote);
      if (!allNonAi.length || signal.aborted) return;

      const canAutoInsights = Boolean(
        config.autoGenerateInsights !== false
        && config.cloudConsent
        && config.chatModel
        && (apiKey || isLocalUrl(config.baseUrl)),
      );

      if (canAutoInsights) {
        const missing = allNonAi.filter((f) => !f.summary);
        const batch = missing.slice(0, 8);
        if (batch.length > 0) {
          const deps = modelDeps();
          const profile = { baseUrl: deps.chatBaseUrl, model: config.chatModel, secretRef: "main" };
          let cursor = 0;
          let updated = 0;
          const worker = async () => {
            while (cursor < batch.length && !signal.aborted) {
              const file = batch[cursor++];
              try {
                const insight = await generateInsight(
                  profile,
                  deps.resolveSecret,
                  file.relPath,
                  kb.fileTextSample(file.id),
                );
                if (signal.aborted) return;
                kb.setInsight(file.id, insight.summary, insight.suggestedQuestions);
                updated++;
                win?.webContents.send("sources:updated", {
                  notebookId: targetId,
                  updated,
                  total: batch.length,
                  remaining: Math.max(0, missing.length - batch.length),
                });
              } catch (err) {
                pushRuntimeLog("warn", "insights", `后台自动摘要失败 (${file.relPath}): ${err?.message ?? err}`);
              }
            }
          };
          const concurrency = Math.min(2, batch.length);
          await Promise.all(Array.from({ length: concurrency }, () => worker()));
        }
      }

      if (!signal.aborted) {
        await tryAutoRenameNotebook(targetId, signal);
      }
    } catch (err) {
      pushRuntimeLog("warn", "insights", `后台自动摘要/命名异常: ${err?.message ?? err}`);
    } finally {
      if (bgInsightsAbort === controller) bgInsightsAbort = null;
    }
  })();
}

async function scanCurrent() {
  const rootPath = activeNotebookPath();
  if (!rootPath) throw new Error("尚未选择或创建笔记本");
  const deps = modelDeps();
  const id = notebookId();
  kb.upsertNotebook(id, notebookName(), rootPath);
  kb.setCloudIndexingConsent(id, config.cloudConsent);
  try {
    const res = await scanNotebook({
      kb, notebookId: id, rootPath,
      embed: deps.embed, embeddingProfileId: deps.embeddingProfileId, embeddingIsLocal: deps.isLocal,
      onProgress: (progress) => win?.webContents.send("scan:progress", progress),
    });
    scheduleBackgroundInsightsAndNaming(id);
    return res;
  } catch (err) {
    logError("扫描/索引失败", err);
    throw new Error(`${err.message ?? err}（详细日志：${logPath()}）`);
  }
}


// 三模式路由：全文直读 / 分段精读 / 多步翻书（深度模式）。
// 勾选来源不超过有效全文预算时走全文直读；超过时默认走分段精读（全书地图 + 连续原文段 + 零散切片）；
// 用户勾选「深度翻书」时走多步翻书（agentic）。文件缺失或 sha 不一致时退回分段精读。
function getEffectiveFullReadBudget() {
  return computeEffectiveFullReadBudget({
    contextWindow: Number(config.chatContextWindow) || 128000,
    outputReserveTokens: Number(config.outputReserveTokens) || 8192,
    fullReadMaxTokens: Number(config.fullReadMaxTokens),
  });
}

function planChatMode(scope, deepMode = false) {
  const threshold = getEffectiveFullReadBudget();
  const files = kb.listFiles(scope);
  const totalChars = files.reduce((s, f) => s + f.charCount, 0);
  if (deepMode) {
    return { mode: "agentic", estimatedTokens: null, threshold, fullReadFiles: null };
  }
  if (!files.length || threshold <= 0 || totalChars > threshold * 4.2) {
    return { mode: "segmented", estimatedTokens: null, threshold, fullReadFiles: null };
  }
  const chunks = kb.listChunks(scope);
  const chunksByFile = new Map();
  for (const chunk of chunks) {
    const list = chunksByFile.get(chunk.file) ?? [];
    list.push(chunk);
    chunksByFile.set(chunk.file, list);
  }
  const fullReadFiles = [];
  for (const file of files) {
    let bytes;
    try {
      bytes = readFileSync(join(activeNotebookPath(), file.relPath));
    } catch {
      return { mode: "segmented", estimatedTokens: null, threshold, fullReadFiles: null, reason: "来源文件读取失败" };
    }
    if (createHash("sha256").update(bytes).digest("hex") !== file.sha256) {
      return { mode: "segmented", estimatedTokens: null, threshold, fullReadFiles: null, reason: "来源文件已变更，请重新扫描" };
    }
    fullReadFiles.push({
      relPath: file.relPath,
      text: normalizeNewlines(decodeText(bytes).text),
      chunks: chunksByFile.get(file.relPath) ?? [],
    });
  }
  const sorted = sortFullReadFiles(fullReadFiles);
  const estimatedTokens = estimateFullReadTokens(sorted);
  const mode = decideChatMode(estimatedTokens, threshold, "segmented");
  return { mode, estimatedTokens, threshold, fullReadFiles: mode === "full-read" ? sorted : null };
}

function getMcpStatusView() {
  const id = notebookId();
  const base = mcpServer?.getStatus() ?? {
    running: false,
    port: Number(config.mcpPort) || 18770,
    configuredPort: Number(config.mcpPort) || 18770,
    endpoint: `http://127.0.0.1:${Number(config.mcpPort) || 18770}/mcp`,
    healthEndpoint: `http://127.0.0.1:${Number(config.mcpPort) || 18770}/health`,
    lastError: "",
  };
  const cliEntryPath = app.isPackaged
    ? ""
    : resolve(join(import.meta.dirname, "../../cli/src/kb.mjs"));
  return {
    ...base,
    enabled: Boolean(config.mcpEnabled),
    allowDeepRead: Boolean(config.mcpAllowDeepRead),
    allowAsk: Boolean(config.mcpAllowAsk),
    token: mcpServer?.getToken() || config.mcpToken || "",
    activeNotebookId: id,
    activeNotebookName: notebookName(id),
    dbPath: dbPath(),
    userDataDir: app.getPath("userData"),
    cliEntryPath,
  };
}

async function runGroundedAsk({
  question,
  allowedFileIds,
  conversationId = null,
  deepMode = false,
  persist = true,
  onToken = () => {},
  onReasoning = () => {},
  onStep = () => {},
  signal,
}) {
  assertCloudConsent();
  const id = notebookId();
  let targetFileIds = Array.isArray(allowedFileIds) ? allowedFileIds : null;
  if (!targetFileIds) {
    const allFiles = kb.listFiles({ notebookId: id });
    const nonAi = allFiles.filter((f) => !f.isAiNote);
    targetFileIds = (nonAi.length ? nonAi : allFiles).map((f) => f.id);
  }
  if (!targetFileIds.length) {
    throw new Error("当前笔记本暂无可检索的来源文件，请先导入或勾选来源后再提问。");
  }
  const deps = modelDeps();
  const scope = { notebookId: id, allowedFileIds: targetFileIds };
  const plan = planChatMode(scope, Boolean(deepMode));
  let registry = new CitationRegistry();
  const existing = persist && conversationId ? kb.getConversation(conversationId) : null;
  const history = (existing?.messages ?? []).slice(-6).map((m) => ({ role: m.role, content: m.content }));
  const profile = { baseUrl: deps.chatBaseUrl, model: config.chatModel, secretRef: "main" };
  let lastUsage = null;
  const onUsage = (u) => { lastUsage = u; };
  let answer;
  let mode;
  let steps = [];
  let reason = plan.reason ?? null;
  let segmentInfo = null;

  const runSegmented = async () => {
    registry = new CitationRegistry();
    const segBudget = Math.max(16000, Math.min(plan.threshold || 60000, 180000));
    const segPlan = await planSegmentedRead(deps, scope, question, { budgetTokens: segBudget });
    const segmentCitations = registry.register(segPlan.segmentChunks);
    const scatteredCitations = registry.register(segPlan.scatteredChunks);
    const messages = buildSegmentedReadMessages({
      mapText: segPlan.mapText,
      segmentCitations,
      scatteredCitations,
      question,
      history,
    });
    answer = await streamChat(profile, deps.resolveSecret, messages, onToken, {
      signal,
      onReasoning,
      onUsage,
    });
    mode = "segmented";
    segmentInfo = `精读 ${segPlan.selectedSegments.length}/${segPlan.totalSegments} 段${segPlan.hasSummaries ? " · 含全书地图" : " · 目录模式"}`;
  };

  if (plan.mode === "full-read") {
    const citations = registry.register(plan.fullReadFiles.flatMap((f) => f.chunks));
    const messages = buildFullReadMessages(citations, plan.fullReadFiles, question, history);
    try {
      answer = await streamChat(profile, deps.resolveSecret, messages, onToken, {
        signal,
        onReasoning,
        onUsage,
      });
      mode = "full-read";
    } catch (err) {
      if (err?.isContextOverflow) {
        pushRuntimeLog("warn", "chat", `全文直读触发上下文超限，已自动降级为分段精读：${err.message}`);
        reason = "全文超出模型实际窗口，已自动降级为分段精读";
        await runSegmented();
      } else {
        throw err;
      }
    }
  } else if (plan.mode === "segmented") {
    await runSegmented();
  } else {
    const tools = new KnowledgeTools(deps, scope);
    const dynamicToolChars = Math.min(120000, Math.max(32000, Math.floor((plan.threshold || 48000) * 1.2)));
    const result = await runAgenticChat({
      profile,
      resolveSecret: deps.resolveSecret,
      tools,
      question,
      history,
      citations: registry,
      onToken,
      onReasoning,
      onUsage,
      onStep,
      signal,
      maxSteps: 10,
      maxToolChars: dynamicToolChars,
      fallbackSearch: () => hybridSearch(deps, scope, question, { topK: 8, neighborRadius: 1 }),
    });
    answer = result.answer;
    mode = result.mode;
    steps = result.steps;
    if (result.fallbackReason) {
      pushRuntimeLog("warn", "chat", `多步翻书降级为混合检索：${result.fallbackReason}`);
      reason = `降级为混合检索：${result.fallbackReason}`;
    }
  }
  const citations = registry.all();
  const citedNumbers = parseCitationNumbers(answer, citations.length);
  let convId = null;
  if (persist) {
    convId = existing ? existing.id : kb.createConversation(id);
    const cited = citations.filter((c) => citedNumbers.includes(c.displayNo));
    kb.appendExchange(convId, question, answer, cited, mode);
  }
  return {
    answer,
    citedNumbers,
    citations: citations.map((c) => ({ displayNo: c.displayNo, locator: c.locator })),
    mode,
    steps,
    usage: lastUsage,
    segmentInfo,
    estimatedTokens: plan.estimatedTokens,
    threshold: plan.threshold,
    reason,
    conversationId: convId,
  };
}

function registerIpc() {
  const configView = () => {
    const id = notebookId();
    const rootPath = activeNotebookPath();
    const { mcpToken: _omitMcpToken, ...safeConfig } = config;
    return {
      ...safeConfig,
      activeNotebookId: id,
      notebookPath: rootPath,
      activeNotebookManaged: isManagedPath(rootPath),
      hasKey: Boolean(apiKey),
      hasEmbedKey: Boolean(embedApiKey),
      hasRerankKey: Boolean(rerankApiKey),
      fts5: kb.assertFts5(),
      secretBackend: secretStore.backend, secretNote: secretStore.note,
      aliasesText: formatAliasGroups(kb.getNotebookAliases(id)),
    };
  };
  ipcMain.handle("config:get", configView);
  ipcMain.handle("config:set", async (_e, next) => {
    const {
      apiKey: newKey,
      embedApiKey: newEmbedKey,
      rerankApiKey: newRerankKey,
      clearEmbedKey,
      clearRerankKey,
      aliasesText,
      ...rest
    } = next;
    config = { ...config, ...rest };
    if (typeof newKey === "string" && newKey) {
      apiKey = newKey;
      legacyKeyEncrypted = secretStore.save(newKey);
    }
    if (clearEmbedKey) {
      embedApiKey = "";
      legacyEmbedKeyEncrypted = embedSecretStore.clear();
    } else if (typeof newEmbedKey === "string" && newEmbedKey) {
      embedApiKey = newEmbedKey;
      legacyEmbedKeyEncrypted = embedSecretStore.save(newEmbedKey);
    }
    if (clearRerankKey) {
      rerankApiKey = "";
      legacyRerankKeyEncrypted = rerankSecretStore.clear();
    } else if (typeof newRerankKey === "string" && newRerankKey) {
      rerankApiKey = newRerankKey;
      legacyRerankKeyEncrypted = rerankSecretStore.save(newRerankKey);
    }
    if (typeof aliasesText === "string") {
      kb.setNotebookAliases(notebookId(), parseAliasGroups(aliasesText));
    }
    await applyProxyConfig(config.proxyMode, config.proxyUrl, config);
    saveConfig();
    if (mcpServer) {
      try {
        await mcpServer.reconfigure({
          enabled: Boolean(config.mcpEnabled),
          port: config.mcpPort,
          token: config.mcpToken,
        });
      } catch (err) {
        logError("MCP 服务重配失败", err);
      }
    }
    return configView();
  });
  ipcMain.handle("models:list", async (_e, draft = {}) => {
    const role = draft.role === "embedding" || draft.role === "rerank" ? draft.role : "chat";
    const draftCfg = {
      ...config,
      baseUrl: draft.baseUrl ?? config.baseUrl,
      embedBaseUrl: draft.embedBaseUrl ?? config.embedBaseUrl,
      embedDirect: draft.embedDirect ?? config.embedDirect,
      rerankBaseUrl: draft.rerankBaseUrl ?? config.rerankBaseUrl,
      rerankDirect: draft.rerankDirect ?? config.rerankDirect,
    };
    const draftKeys = {
      chatKey: String(draft.apiKey ?? "").trim() || apiKey || "",
      embedKey: draft.clearEmbedKey ? "" : (String(draft.embedApiKey ?? "").trim() || embedApiKey || ""),
      rerankKey: draft.clearRerankKey ? "" : (String(draft.rerankApiKey ?? "").trim() || rerankApiKey || ""),
    };
    const conn = resolveConnection(role, draftCfg, draftKeys);
    if (!conn.baseUrl) {
      return { ok: false, models: [], error: "请先填写对应的 Base URL" };
    }
    const draftProxyMode = draft.proxyMode ?? config.proxyMode;
    const draftProxyUrl = draft.proxyUrl ?? config.proxyUrl;
    await applyProxyConfig(draftProxyMode, draftProxyUrl, draftCfg);
    try {
      const { models, recommendedCount, modelMeta } = await fetchModelsFromEndpoint(conn, role);
      return { ok: true, models, total: models.length, recommendedCount, modelMeta, baseUrl: conn.baseUrl };
    } catch (err) {
      return { ok: false, models: [], error: String(err?.message ?? err).slice(0, 180) };
    } finally {
      await applyProxyConfig(config.proxyMode, config.proxyUrl, config);
    }
  });
  ipcMain.handle("models:inspect", async (_e, draft = {}) => {
    const model = String(draft.model ?? "").trim();
    if (!model) return { ok: true, detected: false };
    const draftCfg = { ...config, baseUrl: draft.baseUrl ?? config.baseUrl };
    const conn = resolveConnection("chat", draftCfg, {
      chatKey: String(draft.apiKey ?? "").trim() || apiKey || "",
    });
    if (conn.isLocal && conn.baseUrl) {
      try {
        const ollamaMeta = await fetchOllamaModelContext(conn, model);
        if (ollamaMeta) return { ok: true, detected: true, ...ollamaMeta };
      } catch { /* 忽略，继续走模型名推算 */ }
    }
    const inferred = inferModelContextWindow(model);
    if (inferred) {
      return { ok: true, detected: true, ...suggestChatBudget(inferred), source: "heuristic" };
    }
    return { ok: true, detected: false };
  });
  ipcMain.handle("config:test", async (_e, draft = {}) => {
    const draftCfg = {
      ...config,
      baseUrl: draft.baseUrl ?? config.baseUrl,
      embedBaseUrl: draft.embedBaseUrl ?? config.embedBaseUrl,
      embedDirect: draft.embedDirect ?? config.embedDirect,
      rerankBaseUrl: draft.rerankBaseUrl ?? config.rerankBaseUrl,
      rerankDirect: draft.rerankDirect ?? config.rerankDirect,
    };
    const embedModel = String(draft.embedModel ?? "").trim();
    const rerankModel = String(draft.rerankModel ?? "").trim();
    const chatModel = String(draft.chatModel ?? "").trim();
    const draftKeys = {
      chatKey: String(draft.apiKey ?? "").trim() || apiKey || "",
      embedKey: draft.clearEmbedKey ? "" : (String(draft.embedApiKey ?? "").trim() || embedApiKey || ""),
      rerankKey: draft.clearRerankKey ? "" : (String(draft.rerankApiKey ?? "").trim() || rerankApiKey || ""),
    };
    const chatConn = resolveConnection("chat", draftCfg, draftKeys);
    const embedConn = resolveConnection("embedding", draftCfg, draftKeys);
    const rerankConn = resolveConnection("rerank", draftCfg, draftKeys);
    const draftProxyMode = draft.proxyMode ?? config.proxyMode;
    const draftProxyUrl = draft.proxyUrl ?? config.proxyUrl;
    if (!chatConn.baseUrl) {
      return { ok: false, results: [{ slot: "chat", ok: false, ms: 0, detail: "请先填写 Chat API Base URL" }] };
    }
    const resolveSecret = async (ref) => {
      if (ref === "embed") return embedConn.apiKey || undefined;
      if (ref === "rerank") return rerankConn.apiKey || undefined;
      return chatConn.apiKey || undefined;
    };
    await applyProxyConfig(draftProxyMode, draftProxyUrl, draftCfg);
    try {
      const runProbe = async (slot, fn) => {
        const start = Date.now();
        try {
          const detail = await fn();
          return { slot, ok: true, ms: Date.now() - start, detail };
        } catch (err) {
          const msg = String(err?.message ?? err).slice(0, 180);
          return { slot, ok: false, ms: Date.now() - start, detail: msg };
        }
      };
      const tasks = [];
      if (chatModel) {
        tasks.push(runProbe("chat", async () => {
          const endpoint = chatConn.isLocal ? `${chatConn.baseUrl}/api/chat` : `${chatConn.baseUrl}/chat/completions`;
          const headers = { "content-type": "application/json" };
          if (!chatConn.isLocal && chatConn.apiKey) headers.authorization = `Bearer ${chatConn.apiKey}`;
          const body = chatConn.isLocal
            ? { model: chatModel, messages: [{ role: "user", content: "hi" }], stream: false, options: { num_predict: 8 } }
            : { model: chatModel, messages: [{ role: "user", content: "hi" }], stream: false, max_tokens: 8 };
          const res = await coreFetch(endpoint, { method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(15000) });
          if (!res.ok) {
            const text = await res.text().catch(() => "");
            throw new Error(`HTTP ${res.status}${text ? `: ${text.slice(0, 120)}` : ""}`);
          }
          return "可用";
        }));
      } else {
        tasks.push(Promise.resolve({ slot: "chat", ok: false, ms: 0, detail: "未填写 Chat 模型" }));
      }
      if (embedModel) {
        if (!embedConn.baseUrl) {
          tasks.push(Promise.resolve({ slot: "embedding", ok: false, ms: 0, detail: "未填写 Embedding Base URL" }));
        } else {
          tasks.push(runProbe("embedding", async () => {
            const embed = createEmbedder({
              id: "probe", provider: embedConn.isLocal ? "ollama" : "openai-compatible",
              baseUrl: embedConn.baseUrl, model: embedModel, secretRef: "embed",
              dimensions: 0, batchSize: 1, queryPrefix: "", documentPrefix: "", isLocal: embedConn.isLocal,
            }, resolveSecret);
            const vecs = await embed(["ping"], "query");
            return `可用（${vecs[0]?.length ?? 0} 维${embedConn.direct ? " · 直连" : ""}）`;
          }));
        }
      } else {
        tasks.push(Promise.resolve({ slot: "embedding", ok: true, skipped: true, ms: 0, detail: "未填写，将退化为纯 FTS 检索" }));
      }
      if (rerankModel) {
        if (rerankConn.isLocal) {
          tasks.push(Promise.resolve({ slot: "rerank", ok: true, skipped: true, ms: 0, detail: "本地模式自动跳过 rerank" }));
        } else if (!rerankConn.baseUrl) {
          tasks.push(Promise.resolve({ slot: "rerank", ok: false, ms: 0, detail: "未填写 Rerank Base URL" }));
        } else {
          tasks.push(runProbe("rerank", async () => {
            const rerank = createReranker({
              enabled: true, baseUrl: rerankConn.baseUrl, model: rerankModel, secretRef: "rerank",
            }, resolveSecret);
            const ranked = await rerank("ping", ["ping"]);
            return `可用（返回 ${ranked.length} 条${rerankConn.direct ? " · 直连" : ""}）`;
          }));
        }
      } else {
        tasks.push(Promise.resolve({ slot: "rerank", ok: true, skipped: true, ms: 0, detail: "已关闭" }));
      }
      const results = await Promise.all(tasks);
      return { ok: results.every((r) => r.ok), results };
    } finally {
      await applyProxyConfig(config.proxyMode, config.proxyUrl, config);
    }
  });
  ipcMain.handle("notebooks:list", () => {
    const currentId = notebookId();
    return kb.listNotebooks().map((nb) => ({
      ...nb,
      managed: isManagedPath(nb.rootPath),
      active: nb.id === currentId,
    }));
  });
  ipcMain.handle("notebooks:create", async (_e, opts = {}) => {
    const mode = opts.mode === "folder" ? "folder" : "managed";
    const rawName = String(opts.name ?? "").trim();
    if (mode === "managed") {
      return ensureManagedNotebook(rawName || "未命名笔记本", { autoNamed: !rawName });
    }
    let folderPath = String(opts.folderPath ?? "").trim();
    if (!folderPath) {
      const picked = await dialog.showOpenDialog(win, { properties: ["openDirectory"] });
      if (picked.canceled || !picked.filePaths[0]) return null;
      folderPath = picked.filePaths[0];
    }
    const normalized = resolve(folderPath);
    const existingId = kb.findNotebookIdByRootPath(normalized);
    const id = existingId || createHash("sha256").update(normalized.toLowerCase()).digest("hex").slice(0, 12);
    kb.upsertNotebook(id, rawName || basename(normalized), normalized);
    kb.setCloudIndexingConsent(id, config.cloudConsent);
    config.activeNotebookId = id;
    config.notebookPath = normalized;
    saveConfig();
    const scan = await scanCurrent();
    return { id, name: kb.getNotebook(id)?.name ?? basename(normalized), rootPath: normalized, managed: false, scan };
  });
  ipcMain.handle("notebooks:switch", (_e, id) => {
    const nb = kb.getNotebook(String(id ?? ""));
    if (!nb) throw new Error("目标笔记本不存在");
    bgInsightsAbort?.abort();
    config.activeNotebookId = nb.id;
    config.notebookPath = nb.rootPath;
    saveConfig();
    if (nb.rootPath && existsSync(nb.rootPath) && kb.hasOutdatedChunkerFiles(nb.id)) {
      scanCurrent()
        .then(() => win?.webContents.send("sources:updated", { notebookId: nb.id }))
        .catch((err) => pushRuntimeLog("warn", "scan", `切换笔记本自动升级索引失败: ${err?.message ?? err}`));
    }
    return { ...nb, managed: isManagedPath(nb.rootPath) };
  });
  ipcMain.handle("notebooks:rename", (_e, id, newName) => {
    const name = kb.renameNotebook(String(id ?? ""), String(newName ?? ""));
    return { id: String(id), name };
  });
  ipcMain.handle("notebooks:suggestTitle", async (_e, id) => {
    const targetId = String(id ?? "") || notebookId();
    const nonAiFiles = kb.listFiles({ notebookId: targetId }).filter((f) => !f.isAiNote);
    if (!nonAiFiles.length) throw new Error("该笔记本暂无来源文件，无法生成推荐名称。");
    const canCallLlm = Boolean(config.cloudConsent && config.chatModel && (apiKey || isLocalUrl(config.baseUrl)));
    if (!canCallLlm) {
      return { title: fallbackNotebookTitle(nonAiFiles.map((f) => f.relPath)), source: "fallback" };
    }
    const deps = modelDeps();
    const title = await suggestNotebookTitle(
      { baseUrl: deps.chatBaseUrl, model: config.chatModel, secretRef: "main" },
      deps.resolveSecret,
      nonAiFiles.map((f) => ({ relPath: f.relPath, summary: f.summary })),
    );
    return { title, source: "llm" };
  });
  ipcMain.handle("notebooks:delete", (_e, id, removeManagedFiles = false) => {
    const targetId = String(id ?? "");
    bgInsightsAbort?.abort();
    for (const [reqId, entry] of activeReports.entries()) {
      if (entry.notebookId === targetId) {
        entry.controller.abort();
        activeReports.delete(reqId);
      }
    }
    const deleted = kb.deleteNotebook(targetId);
    if (!deleted) return { deleted: false };
    if (removeManagedFiles && isManagedPath(deleted.rootPath)) {
      try { rmSync(deleted.rootPath, { recursive: true, force: true }); } catch { /* ignore */ }
    }
    if (config.activeNotebookId === targetId || resolve(config.notebookPath || "") === resolve(deleted.rootPath || "")) {
      const next = kb.listNotebooks()[0] ?? null;
      config.activeNotebookId = next?.id ?? "";
      config.notebookPath = next?.rootPath ?? "";
      saveConfig();
    }
    return { deleted: true, activeNotebookId: config.activeNotebookId };
  });
  ipcMain.handle("notebook:pick", async () => {
    const result = await dialog.showOpenDialog(win, { properties: ["openDirectory"] });
    if (result.canceled) return null;
    const normalized = resolve(result.filePaths[0]);
    const existingId = kb.findNotebookIdByRootPath(normalized);
    const id = existingId || createHash("sha256").update(normalized.toLowerCase()).digest("hex").slice(0, 12);
    config.activeNotebookId = id;
    config.notebookPath = normalized;
    saveConfig();
    const scan = await scanCurrent();
    return { path: normalized, scan };
  });
  ipcMain.handle("notebook:scan", async () => scanCurrent());
  ipcMain.handle("sources:list", () => kb.listFiles({ notebookId: notebookId() }));
  ipcMain.handle("sources:importDialog", async () => {
    const picked = await dialog.showOpenDialog(win, {
      properties: ["openFile", "multiSelections"],
      filters: [{ name: "纯文本文档 (.txt / .md)", extensions: ["txt", "md"] }],
    });
    if (picked.canceled || !picked.filePaths.length) {
      return { imported: [], skipped: [], scan: null };
    }
    return importPathsToActiveNotebook(picked.filePaths);
  });
  ipcMain.handle("sources:importPaths", async (_e, paths) => importPathsToActiveNotebook(paths));
  ipcMain.handle("sources:remove", (_e, fileId) => {
    const id = notebookId();
    const rootPath = activeNotebookPath();
    const removed = kb.deleteFile(id, Number(fileId));
    if (!removed) return { removed: false, managedDeleted: false };
    let managedDeleted = false;
    if (isManagedPath(rootPath)) {
      try {
        unlinkSync(join(rootPath, removed.relPath));
        managedDeleted = true;
      } catch { /* ignore */ }
    }
    return { removed: true, relPath: removed.relPath, managedDeleted };
  });
  ipcMain.handle("insights:generate", async () => {
    assertCloudConsent("chat");
    const deps = modelDeps();
    const targetId = notebookId();
    const files = kb.listFiles({ notebookId: targetId }).filter((f) => !f.summary && !f.isAiNote);
    let done = 0;
    for (const file of files) {
      const insight = await generateInsight(
        { baseUrl: deps.chatBaseUrl, model: config.chatModel, secretRef: "main" },
        deps.resolveSecret,
        file.relPath,
        kb.fileTextSample(file.id),
      );
      kb.setInsight(file.id, insight.summary, insight.suggestedQuestions);
      done++;
    }
    const renamed = await tryAutoRenameNotebook(targetId).catch(() => null);
    return { generated: done, renamed };
  });
  ipcMain.handle("reports:templates", () => REPORT_TEMPLATES);
  ipcMain.handle("reports:list", () => kb.listReports(notebookId()));
  ipcMain.handle("reports:get", (_e, id) => kb.getReport(Number(id)));
  ipcMain.handle("reports:delete", (_e, id) => ({ deleted: kb.deleteReport(Number(id)) }));
  ipcMain.handle("reports:abort", (_e, requestId) => {
    activeReports.get(requestId)?.controller.abort();
    return { aborted: true };
  });
  ipcMain.handle("reports:suggestFormats", async (_e, allowedFileIds) => {
    assertCloudConsent("chat");
    const targetId = notebookId();
    const allFiles = kb.listFiles({ notebookId: targetId });
    const ids = Array.isArray(allowedFileIds) && allowedFileIds.length
      ? allowedFileIds
      : allFiles.filter((f) => !f.isAiNote).map((f) => f.id);
    const scope = { notebookId: targetId, allowedFileIds: ids.length ? ids : allFiles.map((f) => f.id) };
    const files = kb.listFiles(scope);
    if (!files.length) throw new Error("请先导入或勾选来源文件。");
    const summaries = kb.listSectionSummaries(scope);
    const lines = [
      `笔记本：${notebookName()}`,
      "来源文件：",
      ...files.map((f) => `- ${f.relPath} (${f.charCount} 字符)${f.summary ? `：${f.summary}` : ""}`),
    ];
    if (summaries.length) {
      lines.push("\n章节导览节选：");
      for (const s of summaries.slice(0, 20)) {
        lines.push(`- ${s.file}${s.heading ? " > " + s.heading : ""}：${s.summary}`);
      }
    } else {
      lines.push("\n正文抽样：");
      for (const f of files.slice(0, 4)) {
        lines.push(`--- ${f.relPath} ---\n${kb.fileTextSample(f.id).slice(0, 1200)}`);
      }
    }
    const deps = modelDeps();
    const formats = await suggestReportFormats(
      { baseUrl: deps.chatBaseUrl, model: config.chatModel, secretRef: "main" },
      deps.resolveSecret,
      lines.join("\n"),
    );
    return { formats };
  });
  ipcMain.handle("reports:generate", async (event, payload = {}) => {
    assertCloudConsent("chat");
    const { templateKey = "briefing", customTitle = "", customPrompt = "", allowedFileIds, requestId } = payload;
    const targetId = notebookId();
    const targetName = notebookName();
    const allFiles = kb.listFiles({ notebookId: targetId });
    const ids = Array.isArray(allowedFileIds) && allowedFileIds.length
      ? allowedFileIds
      : (allFiles.filter((f) => !f.isAiNote).length ? allFiles.filter((f) => !f.isAiNote) : allFiles).map((f) => f.id);
    if (!ids.length) {
      throw new Error("请先在左侧勾选至少一个来源文件后再生成报告。");
    }
    const controller = new AbortController();
    if (requestId) activeReports.set(requestId, { controller, notebookId: targetId });
    try {
      const deps = modelDeps();
      const scope = { notebookId: targetId, allowedFileIds: ids };
      const plan = planChatMode(scope, false);
      let ctx = buildReportContext({
        kb,
        scope,
        fullReadFiles: plan.fullReadFiles,
        budgetTokens: plan.threshold || 48000,
      });
      const profile = { baseUrl: deps.chatBaseUrl, model: config.chatModel, secretRef: "main" };
      let lastUsage = null;
      const runStream = (reportCtx) => {
        const messages = buildReportMessages({
          templateKey,
          customTitle,
          customPrompt,
          contextText: reportCtx.contextText,
          notebookName: targetName,
        });
        return streamChat(
          profile,
          deps.resolveSecret,
          messages,
          (token) => event.sender.send("report:token", { requestId, token }),
          {
            signal: controller.signal,
            onReasoning: (token) => event.sender.send("report:reasoning", { requestId, token }),
            onUsage: (u) => { lastUsage = u; },
          },
        );
      };
      let content;
      try {
        content = await runStream(ctx);
      } catch (err) {
        if (err?.isContextOverflow && ctx.mode === "full-read") {
          pushRuntimeLog("warn", "reports", `全文直读报告触发上下文超限，已自动降级为地图/采样模式：${err.message}`);
          ctx = buildReportContext({
            kb,
            scope,
            fullReadFiles: null,
            budgetTokens: plan.threshold || 48000,
          });
          ctx.hint = `全文超出模型实际窗口，已自动降级：${ctx.hint || "地图/均匀采样模式"}`;
          content = await runStream(ctx);
        } else {
          throw err;
        }
      }
      if (!kb.getNotebook(targetId)) {
        throw new Error("目标笔记本已被删除，已取消保存报告。");
      }
      const allCitations = ctx.registry.all();
      const citedNumbers = parseCitationNumbers(content, allCitations.length);
      const cited = allCitations.filter((c) => citedNumbers.includes(c.displayNo));
      const preset = getReportTemplate(templateKey);
      const title = String(customTitle || "").trim() || preset?.name || "自定义报告";
      const report = kb.createReport({
        notebookId: targetId,
        templateKey,
        title,
        prompt: String(customPrompt || "").trim(),
        content,
        citations: cited,
        mode: ctx.mode,
      });
      return { report, hint: ctx.hint, usage: lastUsage };
    } finally {
      if (requestId) activeReports.delete(requestId);
    }
  });
  ipcMain.handle("reports:export", async (_e, reportId) => {
    const report = kb.getReport(Number(reportId));
    if (!report) throw new Error("报告不存在。");
    const safeName = `${(report.title || "report").replace(/[\\/:*?"<>|]/g, "")}.md`;
    const picked = await dialog.showSaveDialog(win, {
      title: "导出报告为 Markdown",
      defaultPath: safeName,
      filters: [{ name: "Markdown 文件", extensions: ["md"] }],
    });
    if (picked.canceled || !picked.filePath) return { exported: false };
    const citationLines = (report.citations ?? []).map(({ displayNo, locator }) =>
      `- [${displayNo}] ${locator.file}${locator.heading ? " > " + locator.heading : ""} L${locator.startLine}-L${locator.endLine}`,
    );
    const md = [
      `# ${report.title}`,
      "",
      report.content,
      "",
      ...(citationLines.length ? ["## 引用来源", "", ...citationLines, ""] : []),
    ].join("\n");
    writeFileSync(picked.filePath, md, "utf-8");
    return { exported: true, filePath: picked.filePath };
  });
  ipcMain.handle("reports:saveNote", async (_e, reportId) => {
    const report = kb.getReport(Number(reportId));
    if (!report) throw new Error("报告不存在。");
    return saveReportAsNote(kb, notebookId(), activeNotebookPath(), report);
  });
  ipcMain.handle("sections:list", () => kb.listSectionSummaries({ notebookId: notebookId() }));
  ipcMain.handle("sections:generate", async (event, opts = {}) => {
    assertCloudConsent("chat");
    const deps = modelDeps();
    const nbId = notebookId();
    const nonAiIds = kb.listFiles({ notebookId: nbId }).filter((f) => !f.isAiNote).map((f) => f.id);
    if (!nonAiIds.length) return { generatedFiles: 0, generatedSections: 0, skippedFiles: 0 };
    return generateSectionSummaries({
      kb,
      scope: { notebookId: nbId, allowedFileIds: nonAiIds },
      profile: { baseUrl: deps.chatBaseUrl, model: config.chatModel, secretRef: "main" },
      resolveSecret: deps.resolveSecret,
      force: Boolean(opts?.force),
      onProgress: (progress) => event.sender.send("sections:progress", progress),
    });
  });
  ipcMain.handle("sections:update", (_e, { fileId, sectionIndex, summary }) => ({
    updated: kb.updateSectionSummary({ notebookId: notebookId() }, Number(fileId), Number(sectionIndex), String(summary ?? "")),
  }));
  ipcMain.handle("note:save", async (_e, question, answer, citations) =>
    saveAnswerAsNote(kb, notebookId(), activeNotebookPath(), question, answer, citations));
  ipcMain.handle("source:read", (_e, chunkId, radius) =>
    kb.readChunk({ notebookId: notebookId() }, chunkId, radius ?? 1));
  ipcMain.handle("chat:mode", (_e, allowedFileIds, deepMode = false) => {
    if (!Array.isArray(allowedFileIds) || allowedFileIds.length === 0) {
      return { mode: "none", estimatedTokens: 0, threshold: getEffectiveFullReadBudget(), reason: "未勾选来源" };
    }
    const scope = { notebookId: notebookId(), allowedFileIds };
    const plan = planChatMode(scope, Boolean(deepMode));
    return { mode: plan.mode, estimatedTokens: plan.estimatedTokens, threshold: plan.threshold, reason: plan.reason ?? null };
  });
  ipcMain.handle("chat:list", () => kb.listConversations(notebookId()));
  ipcMain.handle("chat:get", (_e, id) => kb.getConversation(id));
  ipcMain.handle("chat:delete", (_e, id) => ({ deleted: kb.deleteConversation(Number(id)) }));
  ipcMain.handle("chat:abort", (_e, requestId) => {
    activeChats.get(requestId)?.abort();
    return true;
  });
  ipcMain.handle("chat:latest", () => {
    const id = kb.latestConversationId(notebookId());
    return id === null ? null : kb.getConversation(id);
  });
  ipcMain.handle("chat:new", () => {
    const id = kb.createConversation(notebookId());
    return kb.getConversation(id);
  });
  ipcMain.handle("chat:ask", async (event, question, allowedFileIds, conversationId, requestId, deepMode = false) => {
    if (!Array.isArray(allowedFileIds) || allowedFileIds.length === 0) {
      throw new Error("请先在左侧勾选至少一个来源文件后再提问。");
    }
    const controller = new AbortController();
    if (requestId) activeChats.set(requestId, controller);
    try {
      return await runGroundedAsk({
        question,
        allowedFileIds,
        conversationId,
        deepMode,
        persist: true,
        onToken: (token) => event.sender.send("chat:token", { requestId, token }),
        onReasoning: (token) => event.sender.send("chat:reasoning", { requestId, token }),
        onStep: (step) => event.sender.send("chat:step", { requestId, step }),
        signal: controller.signal,
      });
    } finally {
      if (requestId) activeChats.delete(requestId);
    }
  });
  ipcMain.handle("mcp:status", () => getMcpStatusView());
  ipcMain.handle("mcp:logs", (_e, limit = 20) => mcpServer?.getRecentCalls(limit) ?? []);
  ipcMain.handle("mcp:rotateToken", () => {
    const nextToken = generateMcpToken();
    config.mcpToken = nextToken;
    mcpServer?.setToken(nextToken);
    saveConfig();
    return getMcpStatusView();
  });
  ipcMain.handle("update:state", () => updater.getState());
  ipcMain.handle("update:check", () => updater.check({ silent: false }));
  ipcMain.handle("update:download", () => updater.download());
  ipcMain.handle("update:install", () => updater.install());
  ipcMain.handle("update:open", () => updater.openReleases());
  ipcMain.on("bridge:reply", (_e, { callId, result, error }) => {
    const pending = pendingBridgeCalls.get(callId);
    if (!pending) return;
    clearTimeout(pending.timer);
    pendingBridgeCalls.delete(callId);
    if (error) pending.reject(new Error(error));
    else pending.resolve(result);
  });
}

if (gotSingleInstanceLock) {
  app.on("second-instance", () => {
    if (!win || win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  });

  app.whenReady().then(async () => {
  loadConfig();
  await applyProxyConfig(config.proxyMode, config.proxyUrl, config);
  kb = new KnowledgeBase(dbPath());
  updater = createUpdater({
    app,
    shell,
    autoUpdater: updaterPkg.autoUpdater,
    onStatus: (state) => win?.webContents.send("update:status", state),
  });
  registerIpc();
  Menu.setApplicationMenu(null);
  const iconPath = join(import.meta.dirname, "../build/icon.png");
  win = new BrowserWindow({
    width: 1400, height: 900,
    ...(existsSync(iconPath) ? { icon: iconPath } : {}),
    webPreferences: {
      preload: join(import.meta.dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.webContents.on("console-message", (_e, level, message, line, sourceId) => {
    if (level >= 2) {
      pushRuntimeLog(level >= 3 ? "error" : "warn", "renderer", `${message} (${sourceId}:${line})`);
    }
  });
  win.webContents.on("render-process-gone", (_e, details) => {
    logError("渲染进程异常退出", new Error(`${details.reason} (exitCode=${details.exitCode})`));
    if (details.reason !== "clean-exit" && win && !win.isDestroyed()) {
      win.loadFile(join(import.meta.dirname, "renderer", "index.html"));
    }
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) shell.openExternal(url);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (e, url) => {
    if (!url.startsWith("file://")) e.preventDefault();
  });
  win.loadFile(join(import.meta.dirname, "renderer", "index.html"));
  const initScanPath = activeNotebookPath();
  if (initScanPath && existsSync(initScanPath)) {
    win.webContents.once("did-finish-load", () => {
      scanCurrent().catch((err) => win?.webContents.send("scan:error", String(err.message ?? err)));
    });
  }
  if (app.isPackaged && config.autoCheckUpdates) {
    win.webContents.once("did-finish-load", () => {
      updater.check({ silent: true });
    });
  }
  const bridgePort = Number(process.env.PLAINOTEBOOKLM_BRIDGE_PORT ?? process.env.PLAINBASE_BRIDGE_PORT ?? 18769) || 18769;
  bridge = createLiveBridge({
    userDataDir: app.getPath("userData"),
    port: bridgePort,
    getState: async () => {
      let ui = null;
      try { ui = await callRenderer("get_ui_state"); } catch { /* 页面未就绪 */ }
      return {
        pid: process.pid,
        isPackaged: app.isPackaged,
        notebookId: notebookId(),
        notebookPath: config.notebookPath,
        baseUrl: config.baseUrl,
        embedModel: config.embedModel,
        rerankModel: config.rerankModel,
        chatModel: config.chatModel,
        cloudConsent: config.cloudConsent,
        hasKey: Boolean(apiKey),
        fts5: kb.assertFts5(),
        activeChatCount: activeChats.size,
        uptimeSec: Math.round(process.uptime()),
        dbPath: dbPath(),
        logPath: logPath(),
        ui,
      };
    },
    getLogs: async (limit) => {
      const merged = runtimeLogs.slice(-limit);
      return merged;
    },
    onAction: async (action, body) => {
      if (action === "scan") {
        const scan = await scanCurrent();
        try { await callRenderer("refresh"); } catch { /* ignore */ }
        return scan;
      }
      if (action === "abort") {
        const reqId = body?.requestId;
        if (reqId && activeChats.has(reqId)) {
          activeChats.get(reqId)?.abort();
          return { aborted: true, requestId: reqId };
        }
        for (const [id, ctrl] of activeChats.entries()) ctrl.abort();
        return { aborted: true, count: activeChats.size };
      }
      return callRenderer(action, body);
    },
  });
  bridge.start().then(({ port }) => {
    console.info(`[bridge] listening on http://127.0.0.1:${port}`);
  }).catch((err) => logError("Live Bridge 启动失败", err));

  mcpServer = createDesktopMcpServer({
    appVersion: app.getVersion(),
    port: Number(config.mcpPort) || 18770,
    token: config.mcpToken,
    getContext: () => {
      const id = notebookId();
      const deps = modelDeps();
      const scope = { notebookId: id };
      return {
        notebookId: id,
        notebookName: notebookName(id),
        tools: new KnowledgeTools(deps, scope),
        allowDeepRead: Boolean(config.mcpAllowDeepRead),
        allowAsk: Boolean(config.mcpAllowAsk),
        askFn: (question, { deepMode = false } = {}) =>
          runGroundedAsk({ question, deepMode, persist: false }),
      };
    },
    onCallLog: (entry) => {
      if (!entry.ok) {
        pushRuntimeLog("warn", "mcp", `${entry.tool} 失败：${entry.error}`);
      }
    },
  });
  if (config.mcpEnabled) {
    mcpServer.start(config.mcpPort).then((st) => {
      console.info(`[mcp] Streamable HTTP listening on ${st.endpoint}`);
    }).catch((err) => logError("桌面端 MCP 服务启动失败", err));
  }
  });
}

function abortAllActiveTasks() {
  bgInsightsAbort?.abort();
  for (const ctrl of activeChats.values()) ctrl.abort();
  activeChats.clear();
  for (const entry of activeReports.values()) entry.controller.abort();
  activeReports.clear();
}

app.on("before-quit", () => {
  abortAllActiveTasks();
  mcpServer?.stop().catch(() => {});
  bridge?.close().catch(() => {});
});

app.on("window-all-closed", () => {
  abortAllActiveTasks();
  mcpServer?.stop().catch(() => {});
  bridge?.close().catch(() => {});
  kb?.close();
  if (process.platform !== "darwin") app.quit();
});
