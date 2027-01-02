// 桌面端内置 Streamable HTTP MCP 服务：
// - 仅监听 127.0.0.1，强制 Bearer Token + Host/Origin 校验（防 DNS rebinding 与跨站访问）
// - 默认严格暴露 4 个只读工具（不接受 scope 参数，作用域跟随桌面端当前激活笔记本）
// - 支持通过桌面端设置显式开启深读工具（grep_text / read_segment）与委托问答（ask_notebook）
import { createServer } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_CALL_LOGS = 30;

function sendJson(res, status, data, extraHeaders = {}) {
  if (res.headersSent) return;
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    ...extraHeaders,
  });
  res.end(JSON.stringify(data));
}

function isAllowedHost(hostHeader) {
  const raw = String(hostHeader ?? "").trim().toLowerCase();
  if (!raw) return false;
  if (raw.startsWith("[")) {
    const end = raw.indexOf("]");
    if (end < 0) return false;
    const host = raw.slice(1, end);
    return host === "::1";
  }
  const host = raw.split(":")[0];
  return host === "127.0.0.1" || host === "localhost";
}

function tokenEquals(provided, expected) {
  if (!provided || !expected) return false;
  const a = Buffer.from(provided, "utf-8");
  const b = Buffer.from(expected, "utf-8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    let bytes = 0;
    req.on("data", (chunk) => {
      bytes += chunk.length;
      if (bytes > MAX_BODY_BYTES) {
        reject(new Error("请求体超过 2MB 上限"));
        req.destroy();
        return;
      }
      body += chunk.toString("utf-8");
    });
    req.on("end", () => {
      if (!body.trim()) return resolve(undefined);
      try {
        resolve(JSON.parse(body));
      } catch {
        reject(new Error("请求体不是合法 JSON"));
      }
    });
    req.on("error", reject);
  });
}

function summarizeArgs(args) {
  if (!args || typeof args !== "object") return "";
  const entries = Object.entries(args).filter(([, v]) => v !== undefined);
  if (!entries.length) return "";
  return entries
    .map(([k, v]) => {
      const s = typeof v === "string" ? v : JSON.stringify(v);
      return `${k}=${s.length > 48 ? s.slice(0, 48) + "…" : s}`;
    })
    .join(", ");
}

function trimExcerpt(text, maxChars = 240) {
  const clean = String(text ?? "").replace(/\s+/g, " ").trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, maxChars)}…`;
}

// 精简 ask_notebook 返回体：
// 1. 仅保留答案实际引用的条目（避免全文直读时把几十条未引用切片原样吐回外部 Agent）
// 2. 将跳跃编号（如 [20]）重排为紧凑连续编号（[1], [2], ...），同步改写正文与引用列表
// 3. 每条引用仅携带精简定位 + <=240 字摘录，如需完整原文可凭 chunkId 调 read_source
function compactAskResult(result, notebookName) {
  const citedNums = [...new Set((result.citedNumbers ?? []).map(Number).filter(Number.isInteger))].sort((a, b) => a - b);
  const byNo = new Map((result.citations ?? []).map((c) => [c.displayNo, c]));
  const remap = new Map();
  const compactCitations = [];
  for (const oldNo of citedNums) {
    const entry = byNo.get(oldNo);
    if (!entry?.locator) continue;
    const newNo = compactCitations.length + 1;
    remap.set(oldNo, newNo);
    const loc = entry.locator;
    compactCitations.push({
      displayNo: newNo,
      chunkId: loc.chunkId,
      file: loc.file,
      heading: loc.heading ?? "",
      startLine: loc.startLine,
      endLine: loc.endLine,
      excerpt: trimExcerpt(loc.text, 240),
    });
  }

  let answer = String(result.answer ?? "（模型未返回内容）");
  if (remap.size > 0) {
    answer = answer.replace(/\[((?:\s*N?\d+\s*[,，、]?)+)\]|【((?:\s*\d+\s*[,，、]?)+)】/g, (full, innerA, innerB) => {
      const inner = innerA ?? innerB ?? "";
      const nums = [...inner.matchAll(/\d+/g)].map((m) => Number(m[0]));
      if (!nums.length || !nums.some((n) => remap.has(n))) return full;
      const mapped = nums.map((n) => remap.get(n) ?? n);
      return `[${mapped.join(", ")}]`;
    });
  }

  const lines = [answer];
  if (compactCitations.length) {
    lines.push("\n--- 引用来源 ---");
    for (const c of compactCitations) {
      const heading = c.heading ? ` > ${c.heading}` : "";
      lines.push(`[${c.displayNo}] ${c.file}${heading} (L${c.startLine}-L${c.endLine}, chunk_id=${c.chunkId})`);
    }
  }
  const meta = [
    notebookName ? `笔记本: ${notebookName}` : "",
    result.mode ? `模式: ${result.mode}` : "",
    result.segmentInfo || "",
  ].filter(Boolean);
  if (meta.length) {
    lines.push(`\n（${meta.join(" · ")}）`);
  }

  return {
    text: lines.join("\n"),
    answer,
    citedNumbers: compactCitations.map((c) => c.displayNo),
    citations: compactCitations,
  };
}

export function generateMcpToken() {
  return randomBytes(24).toString("hex");
}

export function createDesktopMcpServer({
  appVersion = "0.3.1",
  port = 18770,
  token = generateMcpToken(),
  getContext,
  onCallLog = null,
}) {
  let server = null;
  let actualPort = null;
  let currentPort = Number(port) || 18770;
  let currentToken = String(token || "").trim() || generateMcpToken();
  let running = false;
  let lastError = "";
  const callLogs = [];

  function pushCallLog(entry) {
    callLogs.push(entry);
    if (callLogs.length > MAX_CALL_LOGS) {
      callLogs.splice(0, callLogs.length - MAX_CALL_LOGS);
    }
    try {
      onCallLog?.(entry);
    } catch { /* ignore */ }
  }

  function buildMcpServerInstance(ctx) {
    const mcp = new McpServer({ name: "plainotebooklm", version: appVersion });
    const wrap = (toolName, fn) => async (toolArgs = {}) => {
      const start = Date.now();
      try {
        const res = await fn(toolArgs ?? {});
        const isErr = Boolean(res?.isError);
        pushCallLog({
          ts: new Date().toISOString(),
          tool: toolName,
          args: summarizeArgs(toolArgs),
          durationMs: Date.now() - start,
          ok: !isErr,
          error: isErr ? String(res?.content?.[0]?.text ?? "工具返回错误").slice(0, 160) : "",
        });
        return res;
      } catch (err) {
        const msg = String(err?.message ?? err);
        pushCallLog({
          ts: new Date().toISOString(),
          tool: toolName,
          args: summarizeArgs(toolArgs),
          durationMs: Date.now() - start,
          ok: false,
          error: msg.slice(0, 160),
        });
        return {
          content: [{ type: "text", text: `调用 ${toolName} 失败：${msg}` }],
          structuredContent: { error: msg },
          isError: true,
        };
      }
    };

    // ---- 标准 4 只读工具（严格锁死当前笔记本 scope，不接受 scope 参数）----
    mcp.registerTool("list_sources", {
      description: "列出当前激活笔记本中可检索的来源文件（file_id、相对路径、字符数、是否 AI 笔记、摘要）。",
      inputSchema: {},
    }, wrap("list_sources", () => ctx.tools.call("list_sources", {})));

    mcp.registerTool("get_outline", {
      description: "获取来源文件的三槽位章节导览摘要、标题大纲与起始行号。file_id 省略时返回全部文件大纲；无标题长文会附带等距虚拟导航锚点。",
      inputSchema: {
        file_id: z.number().int().optional().describe("list_sources 返回的文件 id"),
      },
    }, wrap("get_outline", (args) => ctx.tools.call("get_outline", args)));

    mcp.registerTool("search_knowledge", {
      description: "在当前激活笔记本中混合检索（向量+关键词+重排），返回带文件、标题、行号与原文的片段定位对象。引用时使用片段定位信息，不要自创来源。",
      inputSchema: {
        query: z.string().describe("检索问题或关键词"),
        top_k: z.number().int().min(1).max(20).optional().describe("返回片段数，默认 8，最大 20"),
      },
    }, wrap("search_knowledge", (args) => ctx.tools.call("search_knowledge", args)));

    mcp.registerTool("read_source", {
      description: "按 chunk_id 读取片段原文，可带前后相邻片段扩展上下文。",
      inputSchema: {
        chunk_id: z.number().int().describe("search_knowledge / get_outline / grep_text 返回的 chunk_id"),
        neighbor_radius: z.number().int().min(0).max(5).optional().describe("前后各带几片，默认 1，最大 5"),
      },
    }, wrap("read_source", (args) => ctx.tools.call("read_source", args)));

    // ---- 只读概览 Resource ----
    mcp.registerResource(
      "notebook-overview",
      "plainotebooklm://notebook/overview",
      {
        title: "当前笔记本概览",
        description: "返回 PlainotebookLM 当前激活笔记本的名称、来源数量、总字数及文件清单。",
        mimeType: "text/plain",
      },
      async (uri) => {
        const listRes = await ctx.tools.call("list_sources", {});
        const files = listRes?.structuredContent?.files ?? [];
        const totalChars = files.reduce((sum, f) => sum + (Number(f.charCount) || 0), 0);
        const header = [
          `笔记本：${ctx.notebookName || ctx.notebookId || "未命名"}`,
          `来源数：${files.length} 篇（共 ${totalChars.toLocaleString("zh-CN")} 字符）`,
          "",
          listRes?.content?.[0]?.text ?? "",
        ].join("\n");
        return {
          contents: [{ uri: uri.href, mimeType: "text/plain", text: header }],
        };
      },
    );

    // ---- 可选深读工具（需在桌面端设置中显式开启）----
    if (ctx.allowDeepRead) {
      mcp.registerTool("grep_text", {
        description: "在当前激活笔记本中做全书多词精确字面扫描，返回所有命中切片的行号、命中词与预览，适合人名/术语/概念穷举定位。",
        inputSchema: {
          terms: z.array(z.string().min(1)).min(1).describe("要扫描的关键词列表（支持多词/别名）"),
          limit: z.number().int().min(1).max(100).optional().describe("最多返回命中切片数，默认 40，最大 100"),
        },
      }, wrap("grep_text", ({ terms, limit = 40 }) => ctx.tools.grepText(terms, limit)));

      mcp.registerTool("read_segment", {
        description: "按虚拟分段浏览全书目录或精读整段连续原文。省略 segment_index 返回分段目录；传入 segment_index 返回该段全部原文切片。",
        inputSchema: {
          segment_index: z.number().int().min(0).optional().describe("分段序号（0 开始）；省略时返回分段目录"),
          target_segment_tokens: z.number().int().min(4000).max(60000).optional().describe("每段目标估算 token 数，默认 24000"),
        },
      }, wrap("read_segment", ({ segment_index, target_segment_tokens = 24000 }) =>
        ctx.tools.readSegment(segment_index, target_segment_tokens)));
    }

    // ---- 可选委托问答工具（需在桌面端设置中显式开启）----
    if (ctx.allowAsk && typeof ctx.askFn === "function") {
      mcp.registerTool("ask_notebook", {
        description: "将问题委托给 PlainotebookLM 长文本阅读引擎（自动选择全文直读 / 分段精读 / 深度翻书 / 混合检索），返回带精确文件与行号引用的源锚定回答，适合大幅节省外部 Agent 上下文。",
        inputSchema: {
          question: z.string().min(1).describe("向当前激活笔记本提出的问题"),
          deep_mode: z.boolean().optional().describe("是否强制启用多步深度翻书模式，默认 false（自动按长度选择最优模式）"),
        },
      }, wrap("ask_notebook", async ({ question, deep_mode = false }) => {
        const result = await ctx.askFn(question, { deepMode: Boolean(deep_mode) });
        const compact = compactAskResult(result, ctx.notebookName);
        return {
          content: [{ type: "text", text: compact.text }],
          structuredContent: {
            notebookId: ctx.notebookId,
            notebookName: ctx.notebookName,
            answer: compact.answer,
            mode: result.mode,
            citedNumbers: compact.citedNumbers,
            citations: compact.citations,
            segmentInfo: result.segmentInfo ?? null,
            estimatedTokens: result.estimatedTokens ?? null,
            threshold: result.threshold ?? null,
            usage: result.usage ?? null,
            reason: result.reason ?? null,
          },
        };
      }));
    }

    return mcp;
  }

  function enabledToolNames(ctx) {
    const names = ["list_sources", "get_outline", "search_knowledge", "read_source"];
    if (ctx.allowDeepRead) names.push("grep_text", "read_segment");
    if (ctx.allowAsk && typeof ctx.askFn === "function") names.push("ask_notebook");
    return names;
  }

  const handleRequest = async (req, res) => {
    if (!isAllowedHost(req.headers.host)) {
      return sendJson(res, 403, { error: "拒绝非法 Host 头（仅允许本机回环地址访问）" });
    }
    if (req.headers.origin) {
      return sendJson(res, 403, { error: "拒绝带 Origin 头的浏览器跨站请求" });
    }
    const auth = String(req.headers.authorization ?? "");
    const providedToken = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    if (!tokenEquals(providedToken, currentToken)) {
      return sendJson(res, 401, { error: "缺少或无效的 Bearer Token" }, { "www-authenticate": "Bearer" });
    }

    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "GET" && url.pathname === "/health") {
      try {
        const ctx = await getContext();
        return sendJson(res, 200, {
          ok: true,
          server: "plainotebooklm",
          version: appVersion,
          notebookId: ctx.notebookId,
          notebookName: ctx.notebookName,
          tools: enabledToolNames(ctx),
        });
      } catch (err) {
        return sendJson(res, 500, { ok: false, error: String(err?.message ?? err) });
      }
    }

    if (url.pathname !== "/mcp") {
      return sendJson(res, 404, { error: `未知路径: ${req.method} ${url.pathname}（MCP 端点为 POST /mcp）` });
    }

    if (req.method !== "POST") {
      return sendJson(res, 405, {
        jsonrpc: "2.0",
        error: { code: -32000, message: "Stateless Streamable HTTP MCP 仅接受 POST /mcp" },
        id: null,
      }, { allow: "POST" });
    }

    let parsedBody;
    try {
      parsedBody = await readJsonBody(req);
    } catch (err) {
      return sendJson(res, 400, {
        jsonrpc: "2.0",
        error: { code: -32700, message: String(err?.message ?? err) },
        id: null,
      });
    }

    try {
      const ctx = await getContext();
      const mcpServer = buildMcpServerInstance(ctx);
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      res.on("close", () => {
        transport.close().catch(() => {});
        mcpServer.close().catch(() => {});
      });
      await mcpServer.connect(transport);
      await transport.handleRequest(req, res, parsedBody);
    } catch (err) {
      const msg = String(err?.message ?? err);
      sendJson(res, 500, {
        jsonrpc: "2.0",
        error: { code: -32603, message: `MCP 请求处理异常：${msg}` },
        id: null,
      });
    }
  };

  const listen = (targetPort) =>
    new Promise((resolve, reject) => {
      const s = createServer(handleRequest);
      s.once("error", reject);
      s.listen(targetPort, "127.0.0.1", () => {
        s.removeListener("error", reject);
        resolve(s);
      });
    });

  return {
    async start(nextPort = currentPort) {
      if (running && server) return this.getStatus();
      currentPort = Math.min(65535, Math.max(1024, Number(nextPort) || 18770));
      lastError = "";
      try {
        server = await listen(currentPort);
      } catch (err) {
        if (err?.code === "EADDRINUSE") {
          try {
            server = await listen(0);
          } catch (fallbackErr) {
            lastError = String(fallbackErr?.message ?? fallbackErr);
            throw fallbackErr;
          }
        } else {
          lastError = String(err?.message ?? err);
          throw err;
        }
      }
      actualPort = server.address().port;
      running = true;
      return this.getStatus();
    },

    async stop() {
      if (!server) {
        running = false;
        actualPort = null;
        return this.getStatus();
      }
      const closing = server;
      server = null;
      running = false;
      actualPort = null;
      await new Promise((resolve) => closing.close(() => resolve()));
      return this.getStatus();
    },

    async reconfigure({ enabled, port: nextPort, token: nextToken } = {}) {
      if (typeof nextToken === "string" && nextToken.trim()) {
        currentToken = nextToken.trim();
      }
      const normalizedPort = nextPort !== undefined
        ? Math.min(65535, Math.max(1024, Number(nextPort) || 18770))
        : currentPort;
      const portChanged = normalizedPort !== currentPort;
      currentPort = normalizedPort;

      if (enabled === false) {
        return this.stop();
      }
      if (enabled === true) {
        if (running && portChanged) {
          await this.stop();
        }
        return this.start(currentPort);
      }
      if (running && portChanged) {
        await this.stop();
        return this.start(currentPort);
      }
      return this.getStatus();
    },

    setToken(nextToken) {
      currentToken = String(nextToken || "").trim() || generateMcpToken();
      return currentToken;
    },

    getToken() {
      return currentToken;
    },

    getRecentCalls(limit = 20) {
      const n = Math.min(Math.max(Number(limit) || 20, 1), MAX_CALL_LOGS);
      return callLogs.slice(-n).reverse();
    },

    getStatus() {
      const effectivePort = running && actualPort ? actualPort : currentPort;
      return {
        running,
        port: effectivePort,
        configuredPort: currentPort,
        endpoint: `http://127.0.0.1:${effectivePort}/mcp`,
        healthEndpoint: `http://127.0.0.1:${effectivePort}/health`,
        lastError,
      };
    },
  };
}
