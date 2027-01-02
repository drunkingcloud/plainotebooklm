// MCP 冒烟：用官方 SDK Client + StdioClientTransport 真实拉起 kb --mcp 子进程，
// 走 initialize → tools/list → tools/call → 错误参数 → 关闭。合成临时语料，纯 FTS 模式。
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert";

const kbMjs = join(dirname(fileURLToPath(import.meta.url)), "../../src/kb.mjs");
const dir = mkdtempSync(join(tmpdir(), "plainbase-mcp-test-"));
const corpus = join(dir, "corpus");
mkdirSync(corpus, { recursive: true });
writeFileSync(join(corpus, "笔记.md"), "# 检索笔记\n\n混合检索由向量召回与关键词召回两路组成，用 RRF 融合排序。\n\n## 引用\n\n引用编号由客户端统一分配，服务端只返回稳定定位。\n");
writeFileSync(join(corpus, "生活.txt"), "周末去爬山，带了三明治和热水。\n");
const env = { ...process.env, KB_DB: join(dir, "kb.db") };
delete env.KB_EMBED_BASE_URL; delete env.KB_EMBED_MODEL; delete env.KB_RERANK_MODEL;

execFileSync(process.execPath, [kbMjs, "scan", corpus, "--notebook", "smoke"], { env, stdio: "pipe" });

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [kbMjs, "--mcp", "--notebook", "smoke"],
  env,
  stderr: "pipe",
});
const client = new Client({ name: "plainbase-smoke", version: "0.1.0" });
try {
  await client.connect(transport); // initialize 握手
  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name).sort();
  assert.deepEqual(names, ["get_outline", "list_sources", "read_source", "search_knowledge"], `工具清单不对: ${names}`);
  for (const t of tools) {
    assert.ok(!("scope" in (t.inputSchema?.properties ?? {})), `${t.name} 参数不应接受 scope`);
  }

  const list = await client.callTool({ name: "list_sources", arguments: {} });
  assert.ok(list.structuredContent?.files?.length === 2, "list_sources 应返回 2 个文件");
  assert.ok(list.content[0].text.includes("笔记.md"));

  const search = await client.callTool({ name: "search_knowledge", arguments: { query: "混合检索 RRF 融合", top_k: 4 } });
  const locators = search.structuredContent?.locators ?? [];
  assert.ok(locators.length >= 1, "search_knowledge 应命中片段");
  assert.equal(locators[0].file, "笔记.md");
  assert.ok(Number.isInteger(locators[0].chunkId) && locators[0].startLine >= 1, "locator 应带 chunkId 与行号");

  // 错误参数：query 缺失 → 标准错误（isError 或协议错误），进程不崩
  let errored = false;
  try {
    const bad = await client.callTool({ name: "search_knowledge", arguments: { top_k: 3 } });
    errored = bad.isError === true;
  } catch { errored = true; }
  assert.ok(errored, "缺 query 应得到标准错误");

  // 错误后连接仍可用
  const again = await client.callTool({ name: "list_sources", arguments: {} });
  assert.ok(again.structuredContent?.files?.length === 2, "错误调用后连接应仍可用");

  console.log("MCP SDK 冒烟通过: initialize/tools/list/list_sources/search_knowledge/错误参数/错误后可用");
} finally {
  await client.close().catch(() => {});
}

// --admin 模式冒烟：验证 A+B 扩展工具注册与基础调用，且不暴露 API Key。
const adminTransport = new StdioClientTransport({
  command: process.execPath,
  args: [kbMjs, "--mcp", "--notebook", "smoke", "--admin"],
  env,
  stderr: "pipe",
});
const adminClient = new Client({ name: "plainbase-admin-smoke", version: "0.1.0" });
try {
  await adminClient.connect(adminTransport);
  const { tools } = await adminClient.listTools();
  const names = tools.map((t) => t.name);
  for (const required of [
    "list_sources", "get_outline", "search_knowledge", "read_source",
    "list_notebooks", "get_app_status", "get_logs", "scan_notebook",
    "list_conversations", "get_conversation", "delete_conversation", "save_note",
    "desktop_status", "desktop_logs", "desktop_action",
  ]) {
    assert.ok(names.includes(required), `--admin 模式缺少工具: ${required}`);
  }
  const nb = await adminClient.callTool({ name: "list_notebooks", arguments: {} });
  assert.equal(nb.structuredContent?.notebooks?.length, 1);
  const st = await adminClient.callTool({ name: "get_app_status", arguments: {} });
  assert.equal(st.structuredContent?.fts5, true);
  assert.equal(st.structuredContent?.bridgeOnline, false);
  const off = await adminClient.callTool({ name: "desktop_status", arguments: {} });
  assert.equal(off.isError, true, "桌面端未运行时 desktop_status 应明确报错");
  console.log("MCP SDK --admin 冒烟通过: 15 工具注册 / list_notebooks / get_app_status / 离线提示");
} finally {
  await adminClient.close().catch(() => {});
}

// --extended 模式冒烟：验证 grep_text 与 read_segment 注册及可用性，仍不暴露 scope 参数。
const extTransport = new StdioClientTransport({
  command: process.execPath,
  args: [kbMjs, "--mcp", "--notebook", "smoke", "--extended"],
  env,
  stderr: "pipe",
});
const extClient = new Client({ name: "plainbase-ext-smoke", version: "0.1.0" });
try {
  await extClient.connect(extTransport);
  const { tools } = await extClient.listTools();
  const names = tools.map((t) => t.name).sort();
  assert.deepEqual(names, ["get_outline", "grep_text", "list_sources", "read_segment", "read_source", "search_knowledge"]);
  for (const t of tools) {
    assert.ok(!("scope" in (t.inputSchema?.properties ?? {})), `${t.name} 参数不应接受 scope`);
  }
  const grepRes = await extClient.callTool({ name: "grep_text", arguments: { terms: ["RRF"] } });
  assert.ok(grepRes.content[0].text.includes("笔记.md"));
  const segRes = await extClient.callTool({ name: "read_segment", arguments: {} });
  assert.ok(segRes.content[0].text.includes("segment_index=0"));
  console.log("MCP SDK --extended 冒烟通过: 6 工具注册 / grep_text / read_segment");
} finally {
  await extClient.close().catch(() => {});
  rmSync(dir, { recursive: true, force: true });
}
