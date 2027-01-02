#!/usr/bin/env node
// kb CLI：scan 建索引 / search 调试检索 / --mcp stdio 服务（notebook 启动锁死）。
// 模型配置走环境变量（开发期）；正式版 Key 进 Windows 凭据管理器，配置只存 secretRef。
//   KB_DB=./kb.db
//   KB_EMBED_BASE_URL=https://api.siliconflow.cn/v1  KB_EMBED_MODEL=Qwen/Qwen3-Embedding-0.6B
//   KB_RERANK_MODEL=Qwen/Qwen3-Reranker-0.6B         KB_API_KEY_ENV=SILICONFLOW_API_KEY
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import {
  KnowledgeBase, scanNotebook, KnowledgeTools,
  createEmbedder, createReranker, hybridSearch, saveAnswerAsNote,
} from "../../../packages/core/src/index.ts";

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : fallback;
};

function detectDesktopUserDataDir() {
  if (process.env.PLAINOTEBOOKLM_USER_DATA) return process.env.PLAINOTEBOOKLM_USER_DATA;
  if (process.env.PLAINBASE_USER_DATA) return process.env.PLAINBASE_USER_DATA;
  if (process.platform === "win32" && process.env.APPDATA) {
    return join(process.env.APPDATA, "PlainotebookLM");
  }
  if (process.platform === "darwin") {
    return join(homedir(), "Library", "Application Support", "PlainotebookLM");
  }
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "PlainotebookLM");
}

function resolveDbAndUserData() {
  if (process.env.KB_DB) {
    const db = process.env.KB_DB;
    const ud = process.env.PLAINOTEBOOKLM_USER_DATA
      ?? process.env.PLAINBASE_USER_DATA
      ?? (db === ":memory:" ? process.cwd() : dirname(resolve(db)));
    return { dbPath: db, userDataDir: ud };
  }
  const detected = detectDesktopUserDataDir();
  const desktopDb = join(detected, "kb.db");
  if (existsSync(desktopDb)) {
    return { dbPath: desktopDb, userDataDir: detected };
  }
  return { dbPath: "./kb.db", userDataDir: dirname(resolve("./kb.db")) };
}

const { dbPath, userDataDir } = resolveDbAndUserData();
const explicitNotebookArg = flag("--notebook", null);
const adminMode = args.includes("--admin");
const extendedMode = args.includes("--extended");

function desktopNotebookId(rootPath) {
  return createHash("sha256").update(resolve(rootPath).toLowerCase()).digest("hex").slice(0, 12);
}

function readBridgeInfo() {
  const bridgeFile = join(userDataDir, "bridge.json");
  if (!existsSync(bridgeFile)) return null;
  try {
    return JSON.parse(readFileSync(bridgeFile, "utf-8"));
  } catch {
    return null;
  }
}

async function bridgeRequest(path, options = {}) {
  const info = readBridgeInfo();
  if (!info?.port || !info?.token) {
    return { offline: true, error: `桌面端未运行或未开启 Live Bridge（未找到 ${join(userDataDir, "bridge.json")}）` };
  }
  try {
    const resp = await fetch(`http://127.0.0.1:${info.port}${path}`, {
      ...options,
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${info.token}`,
        ...(options.headers ?? {}),
      },
      signal: AbortSignal.timeout(10000),
    });
    const data = await resp.json();
    if (!resp.ok) return { offline: false, error: data?.error ?? `HTTP ${resp.status}`, status: resp.status };
    return { offline: false, data };
  } catch (err) {
    return { offline: true, error: `无法连接桌面端 Live Bridge (127.0.0.1:${info.port}): ${err?.message ?? err}` };
  }
}

function readTailLines(filePath, limit = 50) {
  if (!existsSync(filePath)) return [];
  const raw = readFileSync(filePath, "utf-8");
  const lines = raw.split(/\r?\n/).filter((l) => l.length > 0);
  return lines.slice(-Math.min(Math.max(limit, 1), 200));
}

function readSanitizedConfig() {
  const cfgPath = join(userDataDir, "config.json");
  if (!existsSync(cfgPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(cfgPath, "utf-8"));
    const cfg = { ...(parsed?.config ?? {}) };
    delete cfg.apiKey;
    delete cfg.mcpToken;
    return {
      config: cfg,
      hasLegacyEncryptedKey: Boolean(parsed?.keyEncrypted),
    };
  } catch {
    return null;
  }
}

function toolOk(text, structured = {}) {
  return { content: [{ type: "text", text }], structuredContent: structured };
}

function toolErr(text, structured = {}) {
  return { content: [{ type: "text", text }], structuredContent: structured, isError: true };
}

function isLocalUrl(baseUrl) {
  if (!baseUrl) return true;
  try {
    const { hostname } = new URL(baseUrl);
    const host = hostname.toLowerCase();
    return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
}

function tryReadKeyringSecret(account) {
  try {
    const req = createRequire(import.meta.url);
    const { Entry } = req("@napi-rs/keyring");
    return new Entry("PlainotebookLM", account).getPassword() ?? "";
  } catch {
    return "";
  }
}

function sameOrigin(a, b) {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return String(a ?? "").trim() === String(b ?? "").trim();
  }
}

function resolveNotebookTarget(kb, explicitArg) {
  const notebooks = kb.listNotebooks();
  if (explicitArg) {
    const byId = notebooks.find((n) => n.id === explicitArg);
    if (byId) return { id: byId.id, name: byId.name };
    const lower = explicitArg.toLowerCase();
    const byName = notebooks.find((n) => n.name.toLowerCase() === lower);
    if (byName) return { id: byName.id, name: byName.name };
    return { id: explicitArg, name: explicitArg };
  }
  const activeId = readSanitizedConfig()?.config?.activeNotebookId;
  if (activeId) {
    const active = notebooks.find((n) => n.id === activeId);
    if (active) return { id: active.id, name: active.name };
  }
  if (notebooks.length > 0) {
    return { id: notebooks[0].id, name: notebooks[0].name };
  }
  return { id: "default", name: "default" };
}

function modelDeps(kb) {
  const cfg = readSanitizedConfig()?.config ?? {};
  const chatBaseUrl = cfg.baseUrl ?? "";
  const baseUrl = process.env.KB_EMBED_BASE_URL || cfg.embedBaseUrl || chatBaseUrl;
  const model = process.env.KB_EMBED_MODEL || (process.env.KB_DB ? "" : (cfg.embedModel ?? ""));
  const keyEnv = process.env.KB_API_KEY_ENV ?? "KB_API_KEY";
  const resolveEmbedSecret = async () => {
    if (process.env[keyEnv]) return process.env[keyEnv];
    const dedicated = tryReadKeyringSecret("embed-api-key");
    if (dedicated) return dedicated;
    if (sameOrigin(baseUrl, chatBaseUrl)) return tryReadKeyringSecret("api-key");
    return "";
  };
  const isLocal = isLocalUrl(baseUrl);
  const embed = baseUrl && model
    ? createEmbedder({
        id: "embed", provider: isLocal ? "ollama" : "openai-compatible",
        baseUrl, model, secretRef: "env", dimensions: 0, batchSize: 32,
        queryPrefix: process.env.KB_EMBED_QUERY_PREFIX ?? "", documentPrefix: "", isLocal,
      }, resolveEmbedSecret)
    : undefined;
  const rerankBaseUrl = process.env.KB_RERANK_BASE_URL || cfg.rerankBaseUrl || baseUrl;
  const rerankModel = process.env.KB_RERANK_MODEL || (process.env.KB_DB ? "" : (cfg.rerankModel ?? ""));
  const resolveRerankSecret = async () => {
    if (process.env[keyEnv]) return process.env[keyEnv];
    const dedicated = tryReadKeyringSecret("rerank-api-key");
    if (dedicated) return dedicated;
    if (sameOrigin(rerankBaseUrl, baseUrl)) {
      const emb = tryReadKeyringSecret("embed-api-key");
      if (emb) return emb;
    }
    if (sameOrigin(rerankBaseUrl, chatBaseUrl)) return tryReadKeyringSecret("api-key");
    return "";
  };
  const rerank = rerankBaseUrl && rerankModel && !isLocalUrl(rerankBaseUrl)
    ? createReranker({ enabled: true, baseUrl: rerankBaseUrl, model: rerankModel, secretRef: "env" }, resolveRerankSecret)
    : null;
  return { kb, embeddingProfileId: model || "none", embed, rerank, isLocal };
}

async function main() {
  const kb = new KnowledgeBase(dbPath);
  if (!kb.assertFts5()) {
    console.error("警告: 当前 Node 的 SQLite 未编译 ENABLE_FTS5，关键词检索不可用。需要 Node 24 LTS 线。");
  }
  const deps = modelDeps(kb);
  const resolvedNb = resolveNotebookTarget(kb, explicitNotebookArg);
  const notebookId = resolvedNb.id;
  const notebookName = resolvedNb.name;
  const scope = { notebookId };

  if (args[0] === "scan") {
    const rootPath = args[1];
    if (!rootPath) throw new Error("用法: kb scan <目录> --notebook <名称> [--allow-cloud]");
    kb.upsertNotebook(notebookId, notebookName, rootPath);
    if (args.includes("--allow-cloud")) kb.setCloudIndexingConsent(notebookId, true);
    const result = await scanNotebook({
      kb, notebookId, rootPath,
      embed: deps.embed, embeddingProfileId: deps.embeddingProfileId, embeddingIsLocal: deps.isLocal,
    });
    console.log(JSON.stringify(result, null, 2));
  } else if (args[0] === "search") {
    const query = args.slice(1).filter((a) => !a.startsWith("--")).join(" ");
    const hits = await hybridSearch(deps, scope, query, { topK: 8 });
    for (const h of hits) {
      console.log(`[chunk_id=${h.chunkId}] ${h.file}${h.heading ? " > " + h.heading : ""} L${h.startLine}-L${h.endLine} score=${h.score?.toFixed(4) ?? "-"}`);
      console.log(h.text.slice(0, 200) + "\n");
    }
    if (!hits.length) console.log("未找到相关片段。");
  } else if (args.includes("--mcp")) {
    await serveMcp(kb, deps, new KnowledgeTools(deps, scope), {
      admin: adminMode,
      extended: extendedMode,
      notebookId,
      notebookName,
    }); // 传输关闭后才返回
  } else {
    console.log("用法:\n  kb scan <目录> --notebook <名称> [--allow-cloud]\n  kb search <问题> [--notebook <名称或id>]\n  kb --mcp [--notebook <名称或id>] [--extended] [--admin]");
  }
  kb.close();
}

// MCP stdio 服务：传输层用官方 SDK（握手/版本协商/校验/错误格式由 SDK 负责），
// 默认仅暴露 4 个只读检索工具（scope 构造时锁死，参数不接受 scope）；
// 显式传入 --extended 时额外开放深读工具（grep_text / read_segment）；
// 显式传入 --admin 时额外注册运维管理与桌面端 Live Bridge 控制工具。
async function serveMcp(kb, deps, tools, { admin = false, extended = false, notebookId = "default", notebookName = "default" } = {}) {
  const server = new McpServer({ name: "plainotebooklm", version: "0.4.0" });
  const run = (name) => async (toolArgs) => tools.call(name, toolArgs ?? {});
  server.registerTool("list_sources", {
    description: "列出当前知识库中可检索的来源文件（相对路径、字符数、是否 AI 笔记、摘要）。",
    inputSchema: {},
  }, run("list_sources"));
  server.registerTool("get_outline", {
    description: "获取来源文件的三槽位章节导览摘要、标题大纲与起始行号。file_id 省略时返回全部文件大纲；无标题长文附带虚拟导航锚点。",
    inputSchema: { file_id: z.number().int().optional().describe("list_sources 返回的文件 id") },
  }, run("get_outline"));
  server.registerTool("search_knowledge", {
    description: "在当前知识库中混合检索（向量+关键词+重排），返回带文件、标题、行号与原文的片段定位对象。引用时使用片段的定位信息，不要自创来源。",
    inputSchema: {
      query: z.string().describe("检索问题或关键词"),
      top_k: z.number().int().min(1).max(20).optional().describe("返回片段数，默认 8，最大 20"),
    },
  }, run("search_knowledge"));
  server.registerTool("read_source", {
    description: "按 chunk_id 读取片段原文，可带前后相邻片段扩展上下文。",
    inputSchema: {
      chunk_id: z.number().int(),
      neighbor_radius: z.number().int().min(0).max(5).optional().describe("前后各带几片，默认 1，最大 5"),
    },
  }, run("read_source"));

  server.registerResource(
    "notebook-overview",
    "plainotebooklm://notebook/overview",
    {
      title: "当前笔记本概览",
      description: "当前锁定笔记本的名称、来源数、总字数及文件清单。",
      mimeType: "text/plain",
    },
    async (uri) => {
      const listRes = await tools.call("list_sources", {});
      const files = listRes?.structuredContent?.files ?? [];
      const totalChars = files.reduce((sum, f) => sum + (Number(f.charCount) || 0), 0);
      const text = [
        `笔记本：${notebookName} (${notebookId})`,
        `来源数：${files.length} 篇（共 ${totalChars.toLocaleString("zh-CN")} 字符）`,
        "",
        listRes?.content?.[0]?.text ?? "",
      ].join("\n");
      return { contents: [{ uri: uri.href, mimeType: "text/plain", text }] };
    },
  );

  if (extended) {
    server.registerTool("grep_text", {
      description: "在当前知识库中做全书多词精确字面扫描，返回所有命中切片的行号、命中词与预览。",
      inputSchema: {
        terms: z.array(z.string().min(1)).min(1).describe("要扫描的关键词列表"),
        limit: z.number().int().min(1).max(100).optional().describe("最多返回命中切片数，默认 40"),
      },
    }, async ({ terms, limit = 40 }) => tools.grepText(terms, limit));

    server.registerTool("read_segment", {
      description: "按虚拟分段浏览全书目录或精读整段连续原文。省略 segment_index 返回分段目录。",
      inputSchema: {
        segment_index: z.number().int().min(0).optional().describe("分段序号（0 开始）；省略时返回分段目录"),
        target_segment_tokens: z.number().int().min(4000).max(60000).optional().describe("单段目标估算 token，默认 24000"),
      },
    }, async ({ segment_index, target_segment_tokens = 24000 }) => tools.readSegment(segment_index, target_segment_tokens));
  }

  if (admin) {
    // ---- Level A：数据库与运维接管 ----
    server.registerTool("list_notebooks", {
      description: "[admin] 列出 SQLite 中所有笔记本（含真实 notebook_id、路径、文件/切片/向量数量与云端同意状态）。",
      inputSchema: {},
    }, async () => {
      const notebooks = kb.listNotebooks();
      const text = notebooks.map((n) =>
        `[${n.id}] ${n.name} (${n.rootPath}) · ${n.fileCount} 文件 / ${n.chunkCount} 切片 / ${n.embeddingCount} 向量 · 云端同意=${n.cloudIndexingConsent}`,
      ).join("\n") || "暂无笔记本记录。";
      return toolOk(text, { notebooks });
    });

    server.registerTool("get_app_status", {
      description: "[admin] 查看 PlainotebookLM 当前状态：数据库路径、FTS5、各表统计、脱敏 config.json 以及桌面端 Live Bridge 是否在线。",
      inputSchema: {},
    }, async () => {
      const stats = kb.getStats();
      const configInfo = readSanitizedConfig();
      const bridgeRes = await bridgeRequest("/status");
      const status = {
        dbPath: resolve(dbPath),
        userDataDir,
        defaultNotebookId: notebookId,
        fts5: kb.assertFts5(),
        stats,
        config: configInfo?.config ?? null,
        hasLegacyEncryptedKey: configInfo?.hasLegacyEncryptedKey ?? false,
        logFileExists: existsSync(join(userDataDir, "plainotebooklm.log")) || existsSync(join(userDataDir, "plainbase.log")),
        bridgeOnline: !bridgeRes.offline && !bridgeRes.error,
        bridge: bridgeRes.data ?? { error: bridgeRes.error },
      };
      return toolOk(JSON.stringify(status, null, 2), status);
    });

    server.registerTool("get_logs", {
      description: "[admin] 读取 plainotebooklm.log 末尾错误日志；若桌面端 Live Bridge 在线，同时合并返回渲染层/主进程实时内存日志。",
      inputSchema: { limit: z.number().int().optional().describe("返回末尾条数，默认 50，最大 200") },
    }, async ({ limit = 50 }) => {
      const primaryLog = join(userDataDir, "plainotebooklm.log");
      const legacyLog = join(userDataDir, "plainbase.log");
      const fileLines = readTailLines(existsSync(primaryLog) ? primaryLog : legacyLog, limit);
      const bridgeRes = await bridgeRequest(`/logs?limit=${Math.min(Math.max(limit, 1), 200)}`);
      const liveLogs = bridgeRes.data?.logs ?? [];
      const parts = [];
      parts.push(`=== plainotebooklm.log (${fileLines.length} 行) ===`);
      parts.push(fileLines.length ? fileLines.join("\n") : "(暂无落盘错误日志)");
      parts.push(`\n=== 桌面端 Live Logs (${bridgeRes.offline ? "桌面端未运行" : `${liveLogs.length} 条`}) ===`);
      parts.push(liveLogs.length ? liveLogs.map((l) => `[${l.ts}] [${l.level}/${l.source}] ${l.message}`).join("\n") : "(无)");
      return toolOk(parts.join("\n"), { fileLines, liveLogs, bridgeOnline: !bridgeRes.offline });
    });

    server.registerTool("scan_notebook", {
      description: "[admin] 扫描并增量索引已授权的笔记本目录（仅限已有记录或 config.json 中的 notebookPath；不修改云端索引同意状态）。",
      inputSchema: {
        root_path: z.string().optional().describe("已授权目录的绝对路径；省略则使用已有记录或 config.json 中的 notebookPath"),
        notebook_id: z.string().optional().describe("目标 notebook_id；省略则按路径哈希或默认 notebook_id"),
      },
    }, async ({ root_path, notebook_id }) => {
      const registered = kb.listNotebooks();
      const configuredRoot = readSanitizedConfig()?.config?.notebookPath;
      const allowedRoots = new Set(
        [...registered.map((n) => n.rootPath), configuredRoot]
          .filter(Boolean)
          .map((p) => resolve(p).toLowerCase()),
      );

      let targetRoot = root_path;
      let targetNotebook = null;
      if (!targetRoot && notebook_id) {
        targetNotebook = registered.find((n) => n.id === notebook_id) ?? null;
        targetRoot = targetNotebook?.rootPath;
      }
      if (!targetRoot) targetRoot = configuredRoot;
      if (!targetRoot) return toolErr("缺少 root_path，且未找到已登记或 config.json 中的 notebookPath。");

      const normalizedTarget = resolve(targetRoot).toLowerCase();
      if (!allowedRoots.has(normalizedTarget)) {
        return toolErr(
          `拒绝扫描未授权目录：${targetRoot}。请先在桌面端或本地 CLI（kb scan）中显式添加该笔记本。`,
        );
      }

      const targetId = notebook_id ?? registered.find((n) => resolve(n.rootPath).toLowerCase() === normalizedTarget)?.id ?? desktopNotebookId(targetRoot);
      const name = targetRoot.split(/[\\/]/).filter(Boolean).pop() ?? targetId;
      kb.upsertNotebook(targetId, name, targetRoot);
      const result = await scanNotebook({
        kb,
        notebookId: targetId,
        rootPath: targetRoot,
        embed: deps.embed,
        embeddingProfileId: deps.embeddingProfileId,
        embeddingIsLocal: deps.isLocal,
      });
      await bridgeRequest("/action", { method: "POST", body: JSON.stringify({ action: "refresh" }) });
      return toolOk(JSON.stringify({ notebookId: targetId, ...result }, null, 2), { notebookId: targetId, ...result });
    });

    server.registerTool("list_conversations", {
      description: "[admin] 列出指定笔记本的历史对话。",
      inputSchema: { notebook_id: z.string().optional() },
    }, async ({ notebook_id }) => {
      const targetId = notebook_id ?? kb.listNotebooks()[0]?.id ?? notebookId;
      const conversations = kb.listConversations(targetId);
      const text = conversations.map((c) => `[id=${c.id}] ${c.title || "(无标题)"} (${c.messageCount} 条消息)`).join("\n") || "暂无对话。";
      return toolOk(text, { notebookId: targetId, conversations });
    });

    server.registerTool("get_conversation", {
      description: "[admin] 读取指定对话的完整消息与引用快照。",
      inputSchema: { conversation_id: z.number().int() },
    }, async ({ conversation_id }) => {
      const conv = kb.getConversation(conversation_id);
      if (!conv) return toolErr(`对话 ${conversation_id} 不存在。`);
      return toolOk(JSON.stringify(conv, null, 2), { conversation: conv });
    });

    server.registerTool("delete_conversation", {
      description: "[admin] 删除指定对话及其消息和引用快照。",
      inputSchema: { conversation_id: z.number().int() },
    }, async ({ conversation_id }) => {
      const deleted = kb.deleteConversation(conversation_id);
      if (!deleted) return toolErr(`对话 ${conversation_id} 不存在。`);
      await bridgeRequest("/action", { method: "POST", body: JSON.stringify({ action: "refresh" }) });
      return toolOk(`已删除对话 ${conversation_id}。`, { deleted: true, conversationId: conversation_id });
    });

    server.registerTool("save_note", {
      description: "[admin] 将问答保存为 notes/ 下的 AI 笔记（自动标记 is_ai_note=1，默认不勾选参与检索）。",
      inputSchema: {
        question: z.string(),
        answer: z.string(),
        notebook_id: z.string().optional(),
      },
    }, async ({ question, answer, notebook_id }) => {
      const notebooks = kb.listNotebooks();
      const target = notebook_id ? notebooks.find((n) => n.id === notebook_id) : notebooks[0];
      if (!target) return toolErr("未找到目标笔记本，请先扫描或传入有效的 notebook_id。");
      const note = await saveAnswerAsNote(kb, target.id, target.rootPath, question, answer, []);
      await bridgeRequest("/action", { method: "POST", body: JSON.stringify({ action: "refresh" }) });
      return toolOk(`已保存为 ${note.relPath}（is_ai_note=1，默认不勾选）`, { note });
    });

    // ---- Level B：桌面端 Live Bridge 实时接管 ----
    server.registerTool("desktop_status", {
      description: "[admin/live] 读取正在运行的 PlainotebookLM 桌面端实时状态（当前笔记本、UI 勾选、模式徽标、抽屉、报错与活跃流式请求）。",
      inputSchema: {},
    }, async () => {
      const res = await bridgeRequest("/status");
      if (res.offline || res.error) return toolErr(res.error ?? "桌面端未运行", { offline: true });
      return toolOk(JSON.stringify(res.data, null, 2), res.data);
    });

    server.registerTool("desktop_logs", {
      description: "[admin/live] 读取正在运行的 PlainotebookLM 桌面端内存日志（含渲染层 console warning/error 与主进程错误）。",
      inputSchema: { limit: z.number().int().optional().describe("末尾条数，默认 50，最大 200") },
    }, async ({ limit = 50 }) => {
      const res = await bridgeRequest(`/logs?limit=${Math.min(Math.max(limit, 1), 200)}`);
      if (res.offline || res.error) return toolErr(res.error ?? "桌面端未运行", { offline: true });
      const logs = res.data?.logs ?? [];
      const text = logs.length
        ? logs.map((l) => `[${l.ts}] [${l.level}/${l.source}] ${l.message}`).join("\n")
        : "(桌面端当前无 warning/error 日志)";
      return toolOk(text, { logs });
    });

    server.registerTool("desktop_action", {
      description: "[admin/live] 向正在运行的 PlainotebookLM 桌面端发送实时控制动作。",
      inputSchema: {
        action: z.enum(["refresh", "scan", "new_chat", "switch_conversation", "ask", "abort", "close_drawer", "get_ui_state"]),
        conversation_id: z.number().int().optional().describe("switch_conversation 时必填"),
        question: z.string().optional().describe("ask 时必填"),
        request_id: z.string().optional().describe("abort 时可选"),
      },
    }, async ({ action, conversation_id, question, request_id }) => {
      const res = await bridgeRequest("/action", {
        method: "POST",
        body: JSON.stringify({ action, conversation_id, question, requestId: request_id }),
      });
      if (res.offline || res.error) return toolErr(res.error ?? "桌面端未运行", { offline: true });
      return toolOk(JSON.stringify(res.data, null, 2), res.data);
    });
  }

  const transport = new StdioServerTransport();
  await server.connect(transport);
  await new Promise((resolve) => { transport.onclose = resolve; });
}

main().catch((err) => {
  console.error(err.message ?? err);
  process.exit(1);
});
