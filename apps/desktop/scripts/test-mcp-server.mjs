// 桌面端内置 Streamable HTTP MCP 服务自动化测试：
// 覆盖 401/403 安全门禁（缺 Token / 错 Token / Origin / 非法 Host）、默认 4 工具契约、
// 跟随当前激活笔记本动态切换、可选深读工具（grep_text / read_segment）与委托问答（ask_notebook）、
// 调用日志记录与 Token 轮换。
import assert from "node:assert";
import { request as httpRequest } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  KnowledgeBase,
  KnowledgeTools,
  scanNotebook,
} from "../../../packages/core/src/index.ts";
import { createDesktopMcpServer, generateMcpToken } from "../src/mcp-server.mjs";

const dir = mkdtempSync(join(tmpdir(), "plainotebooklm-http-mcp-"));
const nb1Dir = join(dir, "nb1");
const nb2Dir = join(dir, "nb2");
mkdirSync(nb1Dir, { recursive: true });
mkdirSync(nb2Dir, { recursive: true });
writeFileSync(
  join(nb1Dir, "架构.md"),
  "# 检索架构\n\n混合检索由向量召回与关键词召回组成，使用 RRF 融合排序。\n\n## 引用机制\n\n服务端返回稳定定位，客户端统一分配展示编号。\n",
);
writeFileSync(
  join(nb2Dir, "随笔.txt"),
  "第二本笔记本里的独立内容：今天在湖边散步，风很轻。\n",
);

const kb = new KnowledgeBase(join(dir, "kb.db"));
kb.upsertNotebook("nb1", "第一本", nb1Dir);
kb.upsertNotebook("nb2", "第二本", nb2Dir);
await scanNotebook({ kb, notebookId: "nb1", rootPath: nb1Dir, embeddingProfileId: "none", embeddingIsLocal: true });
await scanNotebook({ kb, notebookId: "nb2", rootPath: nb2Dir, embeddingProfileId: "none", embeddingIsLocal: true });

let activeNotebookId = "nb1";
let allowDeepRead = false;
let allowAsk = false;
const initialToken = generateMcpToken();

const mcpServer = createDesktopMcpServer({
  appVersion: "0.3.1-test",
  port: 0,
  token: initialToken,
  getContext: () => ({
    notebookId: activeNotebookId,
    notebookName: activeNotebookId === "nb1" ? "第一本" : "第二本",
    tools: new KnowledgeTools({ kb, embeddingProfileId: "none", embed: undefined, rerank: null }, { notebookId: activeNotebookId }),
    allowDeepRead,
    allowAsk,
    askFn: async (question, { deepMode }) => {
      // 模拟全文直读注册了 50 个大片（总计 ~10 万字），答案仅引用第 [20] 片
      const bigCitations = Array.from({ length: 50 }, (_, idx) => ({
        displayNo: idx + 1,
        locator: {
          chunkId: idx + 1,
          file: "架构.md",
          heading: idx === 19 ? "检索架构" : `章节 ${idx + 1}`,
          startLine: idx * 20 + 1,
          endLine: idx * 20 + 20,
          text: idx === 19
            ? "混合检索由向量召回与关键词召回组成，采用 RRF 融合排序。" + "详述".repeat(300)
            : "无关背景段落。".repeat(300),
        },
      }));
      return {
        answer: `关于「${question}」：混合检索采用 RRF 融合排序 [20]，亦可写作全角【20】。`,
        mode: deepMode ? "agentic" : "full-read",
        citedNumbers: [20],
        citations: bigCitations,
        segmentInfo: null,
        estimatedTokens: 32000,
        threshold: 100000,
        usage: { promptTokens: 32000, completionTokens: 30, totalTokens: 32030 },
        reason: null,
      };
    },
  }),
});

function rawHostRequest(port, hostHeader, token) {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: "127.0.0.1",
        port,
        path: "/health",
        method: "GET",
        headers: {
          Host: hostHeader,
          Authorization: `Bearer ${token}`,
        },
      },
      (res) => {
        let body = "";
        res.on("data", (c) => { body += c; });
        res.on("end", () => resolve({ status: res.statusCode, body }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

async function withMcpClient(endpoint, token, fn) {
  const transport = new StreamableHTTPClientTransport(new URL(endpoint), {
    requestInit: {
      headers: { Authorization: `Bearer ${token}` },
    },
  });
  const client = new Client({ name: "plainotebooklm-http-test", version: "0.1.0" });
  try {
    await client.connect(transport);
    return await fn(client);
  } finally {
    await client.close().catch(() => {});
  }
}

try {
  const status = await mcpServer.start(0);
  assert.equal(status.running, true, "MCP HTTP 服务应处于运行状态");
  const { endpoint, healthEndpoint, port } = status;

  // 1. 安全门禁：无 Token / 错 Token / Origin / 非法 Host
  const noAuth = await fetch(healthEndpoint);
  assert.equal(noAuth.status, 401, "缺少 Bearer Token 应返回 401");

  const badAuth = await fetch(healthEndpoint, { headers: { Authorization: "Bearer wrong-token" } });
  assert.equal(badAuth.status, 401, "错误 Bearer Token 应返回 401");

  const withOrigin = await fetch(healthEndpoint, {
    headers: { Authorization: `Bearer ${initialToken}`, Origin: "https://evil.example" },
  });
  assert.equal(withOrigin.status, 403, "带 Origin 头请求应返回 403");

  const badHost = await rawHostRequest(port, "evil.example:18770", initialToken);
  assert.equal(badHost.status, 403, "非法 Host 头应返回 403（防 DNS rebinding）");

  const healthOk = await fetch(healthEndpoint, { headers: { Authorization: `Bearer ${initialToken}` } });
  assert.equal(healthOk.status, 200);
  const healthData = await healthOk.json();
  assert.deepEqual(healthData.tools, ["list_sources", "get_outline", "search_knowledge", "read_source"]);

  // 2. 默认 4 工具严格契约 + Resource 概览
  await withMcpClient(endpoint, initialToken, async (client) => {
    const { tools } = await client.listTools();
    assert.deepEqual(
      tools.map((t) => t.name).sort(),
      ["get_outline", "list_sources", "read_source", "search_knowledge"],
      "默认模式必须严格为 4 个只读工具",
    );
    for (const t of tools) {
      assert.ok(!("scope" in (t.inputSchema?.properties ?? {})), `${t.name} 不应暴露 scope 参数`);
    }

    const resList = await client.listResources();
    assert.ok(resList.resources.some((r) => r.uri === "plainotebooklm://notebook/overview"));
    const overview = await client.readResource({ uri: "plainotebooklm://notebook/overview" });
    assert.ok(overview.contents[0].text.includes("第一本"));

    const sources1 = await client.callTool({ name: "list_sources", arguments: {} });
    assert.equal(sources1.structuredContent?.files?.length, 1);
    assert.equal(sources1.structuredContent.files[0].relPath, "架构.md");

    const search = await client.callTool({ name: "search_knowledge", arguments: { query: "RRF 融合排序", top_k: 4 } });
    assert.ok((search.structuredContent?.locators?.length ?? 0) >= 1, "search_knowledge 应命中");

    // 3. 桌面端切换激活笔记本后，下一次调用立即跟随切换
    activeNotebookId = "nb2";
    const sources2 = await client.callTool({ name: "list_sources", arguments: {} });
    assert.equal(sources2.structuredContent?.files?.length, 1);
    assert.equal(sources2.structuredContent.files[0].relPath, "随笔.txt");
    activeNotebookId = "nb1";
  });

  // 4. 开启深读工具与委托问答
  allowDeepRead = true;
  allowAsk = true;
  await withMcpClient(endpoint, initialToken, async (client) => {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    assert.deepEqual(names, [
      "ask_notebook",
      "get_outline",
      "grep_text",
      "list_sources",
      "read_segment",
      "read_source",
      "search_knowledge",
    ]);
    for (const t of tools) {
      assert.ok(!("scope" in (t.inputSchema?.properties ?? {})), `${t.name} 不应暴露 scope 参数`);
    }

    const grepRes = await client.callTool({ name: "grep_text", arguments: { terms: ["RRF"] } });
    assert.ok(grepRes.content[0].text.includes("架构.md"));

    const segDir = await client.callTool({ name: "read_segment", arguments: {} });
    assert.ok(segDir.content[0].text.includes("segment_index=0"));

    const askRes = await client.callTool({ name: "ask_notebook", arguments: { question: "混合检索怎么排序？" } });
    assert.ok(askRes.content[0].text.includes("RRF 融合排序 [1]"), "ask_notebook 应将跳跃引用 [20] 重排为 [1]");
    assert.ok(askRes.content[0].text.includes("全角[1]"), "ask_notebook 应同步将全角【20】重排为 [1]");
    assert.ok(askRes.content[0].text.includes("引用来源"));
    assert.equal(askRes.structuredContent?.mode, "full-read");
    assert.deepEqual(askRes.structuredContent?.citedNumbers, [1], "citedNumbers 应紧凑重排为 [1]");
    assert.equal(askRes.structuredContent?.citations?.length, 1, "只应返回实际被引用的 1 条引用，绝不吐出未引用的 49 片");
    assert.equal(askRes.structuredContent?.citations?.[0]?.chunkId, 20);
    assert.ok((askRes.structuredContent?.citations?.[0]?.excerpt?.length ?? 0) <= 245, "excerpt 应截断在 240 字以内");
    assert.ok(JSON.stringify(askRes).length < 3000, "整包响应应远小于 3000 字符（避免 12 万字上下文爆炸）");
  });

  // 5. 调用日志与 Token 轮换
  const recent = mcpServer.getRecentCalls(10);
  assert.ok(recent.length >= 4, "应记录最近外部调用日志");
  assert.ok(recent.some((r) => r.tool === "ask_notebook" && r.ok));

  const nextToken = generateMcpToken();
  mcpServer.setToken(nextToken);
  const oldTokenResp = await fetch(healthEndpoint, { headers: { Authorization: `Bearer ${initialToken}` } });
  assert.equal(oldTokenResp.status, 401, "轮换后旧 Token 应立即失效");
  const newTokenResp = await fetch(healthEndpoint, { headers: { Authorization: `Bearer ${nextToken}` } });
  assert.equal(newTokenResp.status, 200, "轮换后新 Token 应立即生效");

  console.log("Desktop Streamable HTTP MCP 测试通过: 401/403 门禁 / 默认 4 工具 / 动态跟随笔记本 / 深读+委托问答 / 日志 / Token 轮换");
} finally {
  await mcpServer.stop().catch(() => {});
  kb.close();
  rmSync(dir, { recursive: true, force: true });
}
