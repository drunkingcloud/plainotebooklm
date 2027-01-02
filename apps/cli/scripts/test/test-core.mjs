// 核心引擎离线测试：假嵌入（bigram 哈希向量），不联网、不花钱。
// 运行: node apps/cli/scripts/test/test-core.mjs
import assert from "node:assert";
import { createServer } from "node:http";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  KnowledgeBase, scanNotebook, KnowledgeTools, chunkText, tokenize,
  CitationRegistry, estimateTokens, estimateFullReadTokens, decideChatMode,
  computeEffectiveFullReadBudget, sortFullReadFiles,
  buildFullReadMessages, buildSegmentedReadMessages,
  parseCitationNumbers, hybridSearch, hybridSearchDetailed,
  runAgenticChat, generateSectionSummaries, planFileSections,
  parseAliasGroups, formatAliasGroups,
  buildVirtualSegments, buildBookMap, planSegmentedRead,
  setFetchImpl, getFetchImpl, isContextLengthError,
  isPlainChapterHeading, REPORT_TEMPLATES, buildReportContext, buildReportMessages, fallbackNotebookTitle,
} from "../../../../packages/core/src/index.ts";

const DIM = 256;
async function fakeEmbed(texts) {
  return texts.map((text) => {
    const vec = new Float32Array(DIM);
    for (const tok of tokenize(text)) {
      let h = 0;
      for (const ch of tok) h = (h * 31 + ch.codePointAt(0)) >>> 0;
      vec[h % DIM] += 1;
    }
    return vec;
  });
}

const root = mkdtempSync(join(tmpdir(), "kb-corpus-"));
writeFileSync(join(root, "架构.md"), "# 架构\n\n## 混合检索\n\n混合检索由向量召回与 BM25 关键词检索两路组成，融合后用重排模型精排。\n\n## 存储\n\n知识库使用单个 SQLite 文件，FTS5 加中文 bigram 预分词。\n");
writeFileSync(join(root, "生活.txt"), "红烧肉小火慢炖四十分钟，冰糖炒糖色是关键。\n\n京都旅行建议住四条河原町。\n");
// GBK 编码文件（"本地知识库" 的 GBK 字节）
writeFileSync(join(root, "旧笔记.txt"), Buffer.from([0xb1, 0xbe, 0xb5, 0xd8, 0xd6, 0xaa, 0xca, 0xb6, 0xbf, 0xe2, 0x0a]));
writeFileSync(join(root, "秘密.md"), "# 秘密\n\n这份文件被 .kbignore 排除，不应进入索引。\n");
writeFileSync(join(root, ".kbignore"), "秘密.md\n");
mkdirSync(join(root, "子目录"));
writeFileSync(join(root, "子目录", "深层.md"), "# 深层\n\n子目录里的文件也应被扫描，讲的是引用快照与哈希校验。\n");

const kb = new KnowledgeBase(":memory:");
assert.equal(kb.assertFts5(), true, "FTS5 必须可用");
kb.upsertNotebook("nb1", "测试库", root);

// 云端 embedding 未同意 -> 拒绝
await assert.rejects(
  scanNotebook({ kb, notebookId: "nb1", rootPath: root, embed: fakeEmbed, embeddingProfileId: "fake", embeddingIsLocal: false }),
  /显式同意/,
  "未同意时必须拒绝云端索引",
);
kb.setCloudIndexingConsent("nb1", true);

const progressEvents = [];
const result = await scanNotebook({
  kb, notebookId: "nb1", rootPath: root, embed: fakeEmbed, embeddingProfileId: "fake", embeddingIsLocal: false,
  onProgress: (p) => progressEvents.push(p),
});
assert.ok(progressEvents.length > 0, "扫描必须上报进度");
assert.equal(progressEvents[0].phase, "walking");
assert.equal(progressEvents.at(-1).phase, "done");
assert.equal(progressEvents.at(-1).doneFiles, progressEvents.at(-1).totalFiles);
assert.ok(progressEvents.some((p) => p.phase === "embedding" && p.currentFile), "embedding 阶段须带当前文件名");
assert.equal(result.indexed.length, 4, `应索引 4 个文件，实际 ${result.indexed}`);
assert.equal(result.skipped.length, 1, ".kbignore 应排除 1 个文件");
assert.ok(result.embeddedChunks >= 4, "应嵌入全部切片");

// 增量：再扫一次全部 unchanged
const again = await scanNotebook({ kb, notebookId: "nb1", rootPath: root, embed: fakeEmbed, embeddingProfileId: "fake", embeddingIsLocal: false });
assert.equal(again.indexed.length, 0, "哈希未变不应重索引");
assert.equal(again.unchanged.length, 4);

// chunker 行号与标题路径
const chunks = chunkText("# 一级\n\n段落甲。\n\n## 二级\n\n段落乙。\n");
assert.equal(chunks[0].heading, "一级");
assert.equal(chunks[1].heading, "一级 > 二级");
assert.equal(chunks[1].startLine, 7);

const tools = new KnowledgeTools(
  { kb, embeddingProfileId: "fake", embed: fakeEmbed, rerank: null },
  { notebookId: "nb1" },
);

const sources = await tools.call("list_sources", {});
assert.ok(sources.content[0].text.includes("架构.md"));
assert.ok(!sources.content[0].text.includes("秘密.md"), "被忽略文件不应出现在来源列表");

const outline = await tools.call("get_outline", {});
assert.ok(outline.content[0].text.includes("混合检索"));

const search = await tools.call("search_knowledge", { query: "混合检索怎么融合重排", top_k: 3 });
assert.ok(search.structuredContent.locators.length > 0, "检索应有结果");
assert.equal(search.structuredContent.locators[0].file, "架构.md", "第一名应是架构.md");
assert.ok(search.structuredContent.locators[0].startLine >= 1);
assert.ok(search.structuredContent.locators[0].fileSha256.length === 64);

const gbkSearch = await tools.call("search_knowledge", { query: "本地知识库", top_k: 3 });
assert.ok(gbkSearch.structuredContent.locators.some((l) => l.file === "旧笔记.txt"), "GBK 文件应可被检索");

const topId = search.structuredContent.locators[0].chunkId;
const read = await tools.call("read_source", { chunk_id: topId, neighbor_radius: 1 });
assert.ok(read.structuredContent.locators.length >= 1);

// scope 隔离：只允许生活.txt 时，架构内容不可见
const files = kb.listFiles({ notebookId: "nb1" });
const lifeId = files.find((f) => f.relPath === "生活.txt").id;
const scopedTools = new KnowledgeTools(
  { kb, embeddingProfileId: "fake", embed: fakeEmbed, rerank: null },
  { notebookId: "nb1", allowedFileIds: [lifeId] },
);
const scopedSearch = await scopedTools.call("search_knowledge", { query: "混合检索 SQLite", top_k: 5 });
assert.ok(scopedSearch.structuredContent.locators.every((l) => l.file === "生活.txt"), "scope 外文件不得出现");
const scopedRead = await scopedTools.call("read_source", { chunk_id: topId });
assert.equal(scopedRead.isError, true, "scope 外 chunk 读取必须拒绝");


// ---- 全文直读双模式路由 ----
// 估算保守性：中文 1 字≈1 token，英文约 3 字符/token（均高于真实值）
assert.equal(estimateTokens("本地知识库"), 5);
assert.ok(estimateTokens("hello world this is plain text") >= 8);

// 阈值两侧：等于上限走全文，超 1 走检索，0 禁用
assert.equal(decideChatMode(30000, 30000), "full-read");
assert.equal(decideChatMode(30001, 30000), "retrieval");
assert.equal(decideChatMode(10, 0), "retrieval");

// 全文拼装：段首引用号、逐行 L 标记、标题/空行间隙不丢行
const archChunks = kb.listChunks({ notebookId: "nb1" }).filter((c) => c.file === "架构.md");
assert.ok(archChunks.length >= 2, "架构.md 应有多个切片");
const archText = "# 架构\n\n## 混合检索\n\n混合检索由向量召回与 BM25 关键词检索两路组成，融合后用重排模型精排。\n\n## 存储\n\n知识库使用单个 SQLite 文件，FTS5 加中文 bigram 预分词。\n";
const fullReadFiles = [{ relPath: "架构.md", text: archText, chunks: archChunks }];
const registry = new CitationRegistry();
const fullCitations = registry.register(archChunks);
const fullMsgs = buildFullReadMessages(fullCitations, fullReadFiles, "混合检索怎么组成？");
// 前缀缓存布局：fullMsgs[0]=system, fullMsgs[1]=选中来源全文, fullMsgs[2]=固定确认, fullMsgs[last]=问题
const fullBody = fullMsgs[1].content;
const fullQuestion = fullMsgs[fullMsgs.length - 1].content;
assert.equal(fullMsgs[0].role, "system");
assert.equal(fullMsgs[1].role, "user");
assert.equal(fullMsgs[2].role, "assistant");
assert.ok(fullBody.includes("[1] 文件: 架构.md"), "段首应有引用编号");
assert.ok(fullBody.includes("L1 # 架构"), "标题行应带行号标记并入首段");
assert.ok(fullBody.includes("L5 混合检索由向量召回"), "正文行号应与原文一致");
assert.ok(fullQuestion.includes("问题：混合检索怎么组成？"));
const est = estimateFullReadTokens(fullReadFiles);
assert.ok(est > estimateTokens(archText), "估算应含行号/段头开销");
assert.equal(decideChatMode(est, est), "full-read", "小文件在阈值内走全文");
assert.equal(decideChatMode(est, est - 1), "retrieval", "超阈值走检索");

// ---- 对话持久化：落库 -> 关库重开 -> 读回引用快照 ----
const dbFile = join(root, "persist-test.db");
const kb2 = new KnowledgeBase(dbFile);
kb2.upsertNotebook("nb1", "测试库", root);
const convId = kb2.createConversation("nb1");
const citedLocator = search.structuredContent.locators[0];
kb2.appendExchange(convId, "混合检索怎么融合？", "向量与 BM25 两路融合后重排[1]。", [{ displayNo: 1, locator: citedLocator }], "full-read");
kb2.appendExchange(convId, "存储用什么？", "单个 SQLite 文件[1]。", [{ displayNo: 1, locator: citedLocator }], "retrieval");
const conv2Id = kb2.createConversation("nb1");
assert.notEqual(conv2Id, convId, "新建对话应是独立会话");
assert.equal(kb2.latestConversationId("nb1"), conv2Id);
kb2.close();

const kb3 = new KnowledgeBase(dbFile);
const restored = kb3.getConversation(convId);
assert.equal(restored.messages.length, 4, "两轮问答应全部恢复");
assert.equal(restored.messages[0].role, "user");
assert.equal(restored.messages[1].mode, "full-read");
assert.equal(restored.messages[3].mode, "retrieval");
assert.equal(restored.title, "混合检索怎么融合？", "标题取首问");
const snap = restored.messages[1].citations[0];
assert.equal(snap.displayNo, 1);
assert.equal(snap.locator.file, "架构.md");
assert.equal(snap.locator.fileSha256, citedLocator.fileSha256);
assert.equal(snap.locator.startLine, citedLocator.startLine);
assert.ok(snap.locator.text.includes("混合检索"), "引用快照应含原文片段");
assert.equal(kb3.getConversation(conv2Id).messages.length, 0, "新对话为空");
assert.equal(kb3.listConversations("nb1").length, 2);
kb3.close();

// ---- 回归测试（FIX-PLAN Phase 4） ----
// 1. 跳级标题不拼出前导 ">"
const skipHeadingChunks = chunkText("## 子标题\n内容");
assert.equal(skipHeadingChunks[0].heading, "子标题", "跳级标题不应有前导 >");

// 2. 超长单行（2500 字符无换行）硬切后 buildFullReadMessages 每段正文均非空
const longLine = "长".repeat(2500);
const longChunks = chunkText(longLine);
assert.ok(longChunks.length >= 2, "超长单行应被硬切为多片");
const longLocators = longChunks.map((c, idx) => ({
  chunkId: 9000 + idx,
  notebookId: "nb1",
  file: "长行.txt",
  fileSha256: "0".repeat(64),
  heading: c.heading,
  startLine: c.startLine,
  endLine: c.endLine,
  text: c.text,
}));
const longReg = new CitationRegistry();
const longCites = longReg.register(longLocators);
const longMsgs = buildFullReadMessages(longCites, [{ relPath: "长行.txt", text: longLine, chunks: longLocators }], "内容是什么？");
const longPrompt = longMsgs[1].content;
for (let i = 1; i <= longLocators.length; i++) {
  const segMatch = longPrompt.match(new RegExp(`\\[${i}\\] 文件: 长行\\.txt[^\\n]*\\n([^\\n]+)`));
  assert.ok(segMatch && segMatch[1].trim().length > 0, `超长单行第 [${i}] 段正文不应为空`);
}

// 3. parseCitationNumbers 支持逗号分隔、忽略裸 [N]、过滤越界编号
assert.deepEqual(
  parseCitationNumbers("见 [1, 2] 和 [N]3 及 [N] 和 [99]", 5),
  [1, 2, 3],
  "parseCitationNumbers 应返回 [1, 2, 3]",
);

// 4. hybridSearch 返回的多条同文件切片严格按 startLine 升序排列
const orderedHits = await hybridSearch(
  { kb, embeddingProfileId: "fake", embed: fakeEmbed, rerank: null },
  { notebookId: "nb1" },
  "混合检索 SQLite",
  { topK: 8, neighborRadius: 1 },
);
const archOrdered = orderedHits.filter((h) => h.file === "架构.md");
for (let i = 1; i < archOrdered.length; i++) {
  assert.ok(archOrdered[i].startLine >= archOrdered[i - 1].startLine, "同文件切片应按 startLine 升序");
}

// 5. allowedFileIds: [] 返回空数组；更新已存在文件后 summary 重置为 null
assert.deepEqual(kb.listFiles({ notebookId: "nb1", allowedFileIds: [] }), [], "空 allowedFileIds 必须返回 []");
const archFile = kb.listFiles({ notebookId: "nb1" }).find((f) => f.relPath === "架构.md");
kb.setInsight(archFile.id, "旧摘要", ["旧问题"]);
assert.equal(kb.listFiles({ notebookId: "nb1" }).find((f) => f.id === archFile.id).summary, "旧摘要");
kb.indexFile("nb1", "架构.md", "new-sha-for-reset-test", "utf-8", chunkText("# 新架构\n\n更新内容。\n"));
assert.equal(kb.listFiles({ notebookId: "nb1" }).find((f) => f.id === archFile.id).summary, null, "更新文件后旧摘要必须清空");

// 6. 旧笔记本路径兼容复用 + 同名不同目录防 UNIQUE 冲突
assert.equal(kb.findNotebookIdByRootPath(`${root.toUpperCase()}/`), "nb1", "findNotebookIdByRootPath 应忽略大小写与尾部斜杠");
assert.equal(kb.findNotebookIdByRootPath("/nonexistent/path"), null, "未知路径应返回 null");
kb.upsertNotebook("abc123def456", "测试库", `${root}-other`);
const allNbs = kb.listNotebooks();
const otherNb = allNbs.find((n) => n.id === "abc123def456");
assert.ok(otherNb, "同名不同 id 笔记本应成功写入且不撞 UNIQUE");
assert.notEqual(otherNb.name, "测试库", "重名时应自动追加区分后缀");

// 7. 哈希未变但缺失向量时，重新扫描应自动补算缺失向量
const backfillKb = new KnowledgeBase(":memory:");
backfillKb.upsertNotebook("bf", "补算测试", root);
backfillKb.setCloudIndexingConsent("bf", true);
const firstScan = await scanNotebook({ kb: backfillKb, notebookId: "bf", rootPath: root });
assert.equal(firstScan.embeddedChunks, 0, "首次无 embed 扫描不应生成向量");
assert.ok(firstScan.indexed.length > 0, "首次扫描应建立切片");
const secondScan = await scanNotebook({
  kb: backfillKb, notebookId: "bf", rootPath: root, embed: fakeEmbed, embeddingProfileId: "fake-bf", embeddingIsLocal: true,
});
assert.ok(secondScan.embeddedChunks > 0, "哈希未变但缺向量时，重新扫描应自动补算向量");
const thirdScan = await scanNotebook({
  kb: backfillKb, notebookId: "bf", rootPath: root, embed: fakeEmbed, embeddingProfileId: "fake-bf", embeddingIsLocal: true,
});
assert.equal(thirdScan.embeddedChunks, 0, "向量补齐后再次扫描应跳过");
backfillKb.close();

// ---- 泛用长文本增强与多步翻书引擎离线回归 ----
function startMockServer(handler) {
  return new Promise((resolve) => {
    const requests = [];
    const server = createServer((req, res) => {
      let raw = "";
      req.setEncoding("utf8");
      req.on("data", (chunk) => { raw += chunk; });
      req.on("end", () => {
        let body = {};
        try { body = JSON.parse(raw); } catch { body = {}; }
        requests.push({ url: req.url, body, raw });
        handler(body, res, requests.length);
      });
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        requests,
        close: () => new Promise((done) => {
          server.close(() => done());
          server.closeAllConnections?.();
        }),
      });
    });
  });
}

const longParagraphs = Array.from({ length: 30 }, (_, i) => {
  const label = `第${i + 1}段长河`;
  return label + "川".repeat(900 - label.length);
});
const longText = longParagraphs.join("\n\n");
const longBookChunks = chunkText(longText);
assert.equal(longBookChunks.length, 30, "无标题长文应切成 30 片");
kb.upsertNotebook("nb-long", "长文测试", join(root, "long-corpus"));
const longFileIds = kb.indexFile("nb-long", "长河.txt", "long-sha", "utf-8", longBookChunks);
assert.equal(longFileIds.length, 30);
const longDeps = { kb, embeddingProfileId: "fake", embed: fakeEmbed, rerank: null };
const longScope = { notebookId: "nb-long" };

// 1. 单文件 30 切片：位置分桶均衡，命中覆盖前/中/后段，并返回命中分布提示
const detailed = await hybridSearchDetailed(longDeps, longScope, "长河", { topK: 8, diversity: true });
assert.equal(detailed.locators.length, 8);
assert.ok(detailed.totalCandidates > 8, "候选数应大于 topK");
assert.ok(detailed.distribution.startsWith("命中分布:"), `应生成命中分布: ${detailed.distribution}`);
const longHitLines = detailed.locators.map((l) => l.startLine).sort((a, b) => a - b);
assert.ok(longHitLines[0] <= 15, `命中应覆盖前段，实际 ${longHitLines}`);
assert.ok(longHitLines.at(-1) >= 45, `命中应覆盖后段，实际 ${longHitLines}`);
assert.ok(longHitLines.some((line) => line >= 20 && line <= 40), `命中应覆盖中段，实际 ${longHitLines}`);
const longTools = new KnowledgeTools(longDeps, longScope);
const longSearch = await longTools.call("search_knowledge", { query: "长河", top_k: 8 });
assert.ok(longSearch.content[0].text.includes("命中分布:"), "search_knowledge 文本末尾应追加分布提示");
assert.ok(longSearch.structuredContent.distribution.startsWith("命中分布:"));
assert.ok(Array.isArray(longSearch.structuredContent.locators));

// 2. 无标题长文件 >20 切片：get_outline 自动生成 10~16 个虚拟导航锚点
const virtualOutline = await longTools.call("get_outline", {});
assert.equal(virtualOutline.structuredContent.outline.length, 1, "outline 字段保持兼容（仍为原始标题分组）");
const anchorItems = virtualOutline.structuredContent.virtualAnchors ?? [];
assert.ok(anchorItems.length >= 10 && anchorItems.length <= 16, `虚拟锚点数应为 10~16，实际 ${anchorItems.length}`);
assert.equal(anchorItems[0].startLine, 1, "首个锚点应从首行开始");
assert.equal(anchorItems.at(-1).endLine, longBookChunks.at(-1).endLine, "末个锚点应覆盖到文件末行");
for (const anchor of anchorItems) {
  assert.ok(Number.isInteger(anchor.chunkId), "锚点应包含起始 chunk_id");
  assert.ok(anchor.startLine <= anchor.endLine, "锚点应包含合法行号区间");
  assert.ok(typeof anchor.preview === "string" && anchor.preview.length > 0 && anchor.preview.length <= 30, "锚点应含首行前 30 字预览");
  assert.ok(virtualOutline.content[0].text.includes(`[chunk_id=${anchor.chunkId}]`));
  assert.ok(virtualOutline.content[0].text.includes(`L${anchor.startLine}-L${anchor.endLine}`));
}

// 3. runAgenticChat 正常多轮：get_outline -> read_source -> 带 [1] 引用的最终回答
const firstLongChunkId = kb.listChunks(longScope)[0].chunkId;
const normalMock = await startMockServer((body, res) => {
  const toolMsgCount = (body.messages ?? []).filter((m) => m.role === "tool").length;
  res.writeHead(200, { "content-type": "application/json" });
  if (toolMsgCount === 0) {
    res.end(JSON.stringify({
      choices: [{
        message: {
          role: "assistant",
          content: null,
          tool_calls: [{ id: "call_outline", type: "function", function: { name: "get_outline", arguments: "{}" } }],
        },
      }],
    }));
  } else if (toolMsgCount === 1) {
    res.end(JSON.stringify({
      choices: [{
        message: {
          role: "assistant",
          content: null,
          tool_calls: [{
            id: "call_read", type: "function",
            function: { name: "read_source", arguments: JSON.stringify({ chunk_id: firstLongChunkId, neighbor_radius: 1 }) },
          }],
        },
      }],
    }));
  } else {
    res.end(JSON.stringify({
      choices: [{
        message: {
          role: "assistant",
          reasoning_content: "先看目录，再精读原文。",
          content: "根据原文，长河的第一段就在开头[1]。",
        },
      }],
    }));
  }
});
const agentRegistry = new CitationRegistry();
const agentTokens = [];
const agentReasoning = [];
const agentEvents = [];
const agentSeenSteps = [];
const agentResult = await runAgenticChat({
  profile: { baseUrl: normalMock.baseUrl, model: "mock-model", secretRef: "mock-secret" },
  resolveSecret: async () => "sk-mock-agent-secret",
  tools: longTools,
  question: "这部长文讲了什么？",
  citations: agentRegistry,
  onToken: (token) => { agentEvents.push("token"); agentTokens.push(token); },
  onReasoning: (token) => { agentEvents.push("reasoning"); agentReasoning.push(token); },
  onStep: (step) => agentSeenSteps.push(step),
  fallbackSearch: async () => [],
});
await normalMock.close();
assert.equal(agentResult.mode, "agentic");
assert.equal(agentResult.steps.length, 2, "应上报两步工具进度");
assert.deepEqual(agentResult.steps.map((s) => s.tool), ["get_outline", "read_source"]);
assert.equal(agentSeenSteps.length, 2);
assert.ok(agentResult.steps[0].summary.includes("目录"));
assert.ok(agentResult.steps[1].summary.includes(`#${firstLongChunkId}`));
assert.ok(agentRegistry.all().length >= 1, "read_source 的 locators 必须立即注册");
assert.ok(agentResult.answer.includes("[1]"));
assert.deepEqual(parseCitationNumbers(agentResult.answer, agentRegistry.all().length), [1], "引用应解析到 [1]");
assert.ok(agentTokens.join("").includes("根据原文"));
assert.ok(agentReasoning.join("").includes("先看目录"));
assert.ok(agentEvents.indexOf("reasoning") >= 0 && agentEvents.indexOf("reasoning") < agentEvents.indexOf("token"), "reasoning 应先于正文回调");
assert.ok(!JSON.stringify(agentResult).includes("sk-mock-agent-secret"), "返回值不得暴露 API Key");
assert.equal(normalMock.requests.length, 3);
assert.ok(Array.isArray(normalMock.requests[0].body.tools), "带工具请求应包含 tools 数组");
assert.equal(normalMock.requests[0].body.tools[0].type, "function");
assert.equal(normalMock.requests[0].body.stream, false);
assert.equal(normalMock.requests[0].body.tools.length, 7, "应注册全部 7 个内置翻书工具（含 grep_text、read_segment 与 record_finding）");
for (const tool of normalMock.requests[0].body.tools) {
  assert.ok(!("scope" in (tool.function.parameters?.properties ?? {})), `${tool.function.name} 参数不得包含 scope`);
}
assert.ok(!JSON.stringify(normalMock.requests).includes("sk-mock-agent-secret"), "任何请求与消息中不得出现 API Key");
const formattedReadTool = normalMock.requests[2].body.messages
  .filter((m) => m.role === "tool")
  .find((m) => m.content.includes("[1] 文件: 长河.txt"));
assert.ok(formattedReadTool, "role=tool 消息应格式化为 [displayNo] 文件 ... | 行号 ...");
assert.ok(formattedReadTool.content.includes("行号: L"));

// 4. 不支持 tool calling 自动降级：400 -> fallbackSearch -> streamChat SSE
const fallbackMock = await startMockServer((body, res) => {
  if (Array.isArray(body.tools)) {
    res.writeHead(400, { "content-type": "text/plain" });
    res.end("tools not supported");
    return;
  }
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "降级" } }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "回答" } }] })}\n\n`);
  res.write("data: [DONE]\n\n");
  res.end();
});
const fallbackRegistry = new CitationRegistry();
const fallbackTokens = [];
const fallbackResult = await runAgenticChat({
  profile: { baseUrl: fallbackMock.baseUrl, model: "mock-model" },
  resolveSecret: async () => undefined,
  tools: longTools,
  question: "长河是什么？",
  citations: fallbackRegistry,
  onToken: (token) => fallbackTokens.push(token),
  fallbackSearch: async () => kb.listChunks(longScope).slice(0, 2),
});
await fallbackMock.close();
assert.equal(fallbackResult.mode, "retrieval");
assert.equal(fallbackResult.steps.length, 0);
assert.ok(fallbackResult.fallbackReason?.includes("400"), "fallbackReason 应保留可读的降级原因");
assert.equal(fallbackResult.answer, "降级回答");
assert.equal(fallbackTokens.join(""), "降级回答");
assert.equal(fallbackRegistry.all().length, 2, "降级检索结果应注册为引用");
assert.equal(fallbackMock.requests.length, 2);
assert.ok(!Array.isArray(fallbackMock.requests[1].body.tools), "降级流式请求不应带 tools");
const fallbackPrompt = fallbackMock.requests[1].body.messages.at(-1).content;
assert.ok(fallbackPrompt.includes("[1] 文件: 长河.txt"), "降级问答应使用带编号的源片段");

// 5. 位置分桶对照组：确定性语料（越靠前「关键词」重复越多，FTS 与向量两路都严格从前往后排）
const kbNovel = new KnowledgeBase(":memory:");
kbNovel.upsertNotebook("nbn", "长文分桶测试", root);
const novelChunks = [];
for (let i = 0; i < 30; i++) {
  const startLine = 1 + i * 10;
  // 每片 token 数恒为 100：「关键词」出现 (30-i) 次，「了」补齐等长，
  // FTS 的 tf 与向量的 cosine 都严格按切片顺序降序，融合排序完全确定
  novelChunks.push({
    heading: "",
    startLine,
    endLine: startLine + 9,
    text: "关键词 ".repeat(30 - i) + "了".repeat(101 - 2 * (30 - i)),
  });
}
const novelChunkIds = kbNovel.indexFile("nbn", "长篇小说.txt", "sha-novel-001", "utf-8", novelChunks);
const novelVectors = await fakeEmbed(novelChunks.map((c) => c.text), "document");
kbNovel.storeEmbeddings("fake", novelChunkIds.map((id, i) => ({ chunkId: id, vector: novelVectors[i] })));
const novelDeps = { kb: kbNovel, embeddingProfileId: "fake", embed: fakeEmbed, rerank: null };
const novelScope = { notebookId: "nbn" };
const novelDetailed = await hybridSearchDetailed(novelDeps, novelScope, "关键词", { topK: 8 });
assert.equal(novelDetailed.totalCandidates, 30, "候选总数应为 30");
const distCounts = [...novelDetailed.distribution.matchAll(/\((\d+)\)/g)].map((m) => Number(m[1]));
assert.equal(distCounts.length, 8, "30 个候选应划分为 8 个位置桶");
assert.equal(distCounts.reduce((a, b) => a + b, 0), 30, "分布区间计数总和应等于候选总数");
const novelFlat = await hybridSearch(novelDeps, novelScope, "关键词", { topK: 8, diversity: false });
assert.ok(novelFlat.every((l) => l.startLine <= 100), "关闭分桶时 topK 应全部挤在文件开头");
assert.deepEqual(await hybridSearch(novelDeps, novelScope, "关键词", { topK: 8 }), novelDetailed.locators, "hybridSearch 应与 hybridSearchDetailed.locators 完全一致");

// 6. read_source 精读半径上限放宽到 5
const novelTools = new KnowledgeTools(novelDeps, novelScope);
const wideRead = await novelTools.call("read_source", { chunk_id: novelChunkIds[15], neighbor_radius: 5 });
assert.equal(wideRead.structuredContent.locators.length, 11, "neighbor_radius=5 应带前后各 5 片");

// 7. 步数预算用尽：maxSteps=2 后追加综合作答指令，走 streamChat 流式收尾
const synthMock = await startMockServer((body, res) => {
  if (body.stream === true) {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "已综合作答" } }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "完毕[1]。" } }] })}\n\n`);
    res.write("data: [DONE]\n\n");
    res.end();
    return;
  }
  res.writeHead(200, { "content-type": "application/json" });
  const toolMsgCount = (body.messages ?? []).filter((m) => m.role === "tool").length;
  if (toolMsgCount === 0) {
    res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: null, tool_calls: [{ id: "s_outline", type: "function", function: { name: "get_outline", arguments: "{}" } }] } }] }));
  } else {
    res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: null, tool_calls: [{ id: "s_read", type: "function", function: { name: "read_source", arguments: JSON.stringify({ chunk_id: firstLongChunkId }) } }] } }] }));
  }
});
const synthRegistry = new CitationRegistry();
const synthTokens = [];
const synthResult = await runAgenticChat({
  profile: { baseUrl: synthMock.baseUrl, model: "mock-model" },
  resolveSecret: async () => undefined,
  tools: longTools,
  question: "这部长文讲了什么？",
  citations: synthRegistry,
  onToken: (token) => synthTokens.push(token),
  maxSteps: 2,
  fallbackSearch: async () => [],
});
await synthMock.close();
assert.equal(synthResult.mode, "agentic");
assert.equal(synthResult.steps.length, 2, "maxSteps=2 时两步后应强制综合作答");
assert.equal(synthResult.answer, "已综合作答完毕[1]。", "步数用尽应走 streamChat 流式综合作答");
assert.ok(synthTokens.length >= 2, "综合作答应分多段流式输出");
assert.ok(parseCitationNumbers(synthResult.answer, synthRegistry.all().length).includes(1), "综合作答引用应可解析");
assert.equal(synthMock.requests.length, 3, "两轮工具请求 + 一次综合作答");
assert.ok(!Array.isArray(synthMock.requests.at(-1).body.tools), "综合作答的流式请求不应带 tools");

// ---- 第二步第 1 棒回归：别名展开 / 章节导览 / 文件变更失效 ----
// 1. 术语/译名别名展开：文档只含 Dasein，查询「此在」应通过别名组命中
const kbAlias = new KnowledgeBase(":memory:");
kbAlias.upsertNotebook("nb-alias", "别名测试", root);
const aliasChunkIds = kbAlias.indexFile(
  "nb-alias", "海德格尔.txt", "alias-sha-1", "utf-8",
  chunkText("Dasein is the core concept of fundamental ontology."),
);
assert.ok(Array.isArray(aliasChunkIds) && aliasChunkIds.length >= 1, "别名测试文档应成功索引");
assert.deepEqual(
  parseAliasGroups("Dasein，此在、亲在;亲在\n孤立行"),
  [["Dasein", "此在", "亲在"]],
  "parseAliasGroups 应支持中英文逗号/顿号/分号并去重过滤不足两项的组",
);
assert.equal(formatAliasGroups([["Dasein", "此在", "亲在"], ["孤立"]]), "Dasein, 此在, 亲在");
kbAlias.setNotebookAliases("nb-alias", [[" Dasein ", "此在", "亲在", "此在"], ["孤立"]]);
assert.deepEqual(kbAlias.getNotebookAliases("nb-alias"), [["Dasein", "此在", "亲在"]]);
const aliasDeps = { kb: kbAlias, embeddingProfileId: "fake", rerank: null };
const aliasSearch = await hybridSearchDetailed(aliasDeps, { notebookId: "nb-alias" }, "此在", { topK: 3 });
assert.ok(
  aliasSearch.locators.some((l) => l.text.includes("Dasein")),
  "查询「此在」应通过别名展开命中只含 Dasein 的切片",
);
const aliasTools = new KnowledgeTools(aliasDeps, { notebookId: "nb-alias" });
const aliasToolSearch = await aliasTools.call("search_knowledge", { query: "此在", top_k: 3 });
assert.ok(
  aliasToolSearch.structuredContent.locators.some((l) => l.text.includes("Dasein")),
  "search_knowledge 也应命中别名展开结果",
);

// 2. 章节导览生成与 get_outline 联动（本地 mock chat server）
const kbSections = new KnowledgeBase(":memory:");
kbSections.upsertNotebook("nb-sections", "章节测试", root);
const sectionChunks = Array.from({ length: 6 }, (_, i) => ({
  heading: "",
  startLine: i * 3 + 1,
  endLine: i * 3 + 3,
  text: `长河第${i + 1}段，讲述河水从雪山流经峡谷的故事。`,
}));
const sectionFileIds = kbSections.indexFile("nb-sections", "长河无标题.txt", "section-sha-1", "utf-8", sectionChunks);
assert.ok(Array.isArray(sectionFileIds) && sectionFileIds.length === 6);
const sectionFileId = sectionFileIds[0];
const sectionScope = { notebookId: "nb-sections" };
const plannedSections = planFileSections(kbSections, sectionScope, sectionFileId);
assert.equal(plannedSections.length, 4, "6 片无标题长文应等距切为 4 个虚拟节");
assert.ok(plannedSections.every((s) => s.sampleText.length <= 3500), "章节样本摘录不得超过 3500 字符");
const summaryMock = await startMockServer((body, res, count) => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ choices: [{ message: { content: `长河第${count}节核心摘要。` } }] }));
});
const summaryProgress = [];
const summaryResult = await generateSectionSummaries({
  kb: kbSections,
  scope: sectionScope,
  profile: { baseUrl: summaryMock.baseUrl, model: "mock-summary" },
  resolveSecret: async () => "sk-summary-secret",
  onProgress: (p) => summaryProgress.push(p),
});
await summaryMock.close();
assert.equal(summaryResult.generatedFiles, 1);
assert.equal(summaryResult.generatedSections, plannedSections.length);
assert.equal(summaryResult.skippedFiles, 0);
assert.ok(summaryProgress.length >= 1, "生成章节导览应上报进度");
assert.equal(summaryProgress.at(-1).doneSections, plannedSections.length);
assert.equal(summaryProgress.at(-1).totalSections, plannedSections.length);
assert.equal(summaryProgress.at(-1).currentFile, "长河无标题.txt");
assert.ok(!JSON.stringify(summaryMock.requests).includes("sk-summary-secret"), "请求与摘要流程不得暴露 API Key");
const storedSections = kbSections.listSectionSummaries(sectionScope, sectionFileId);
assert.equal(storedSections.length, plannedSections.length);
assert.ok(storedSections.every((s) => s.summary.includes("核心摘要")));
const sectionTools = new KnowledgeTools(
  { kb: kbSections, embeddingProfileId: "fake", rerank: null },
  sectionScope,
);
const sectionOutline = await sectionTools.call("get_outline", {});
const sectionOutlineText = sectionOutline.content[0].text;
assert.ok(sectionOutlineText.includes("长河无标题.txt > [第 1 节]"), "get_outline 应输出章节导览摘要地图");
assert.ok(sectionOutlineText.includes(`chunk_id=${plannedSections[0].startChunkId}`), "章节导览应带 chunk_id");
assert.ok(sectionOutlineText.includes("核心摘要"), "get_outline 应带上章节摘要文本");
assert.equal(sectionOutline.structuredContent.sectionSummaries.length, plannedSections.length);
assert.equal(
  sectionOutline.structuredContent.sectionSummaries[0].startChunkId,
  plannedSections[0].startChunkId,
  "structuredContent.sectionSummaries 应与章节导览一致",
);

// 3. 文件变更自动失效：SHA-256 更新后旧章节导览摘要必须清空
kbSections.indexFile(
  "nb-sections", "长河无标题.txt", "section-sha-2", "utf-8",
  [{ heading: "", startLine: 1, endLine: 2, text: "更新后的长河内容。" }],
);
assert.equal(kbSections.listSectionSummaries(sectionScope).length, 0, "文件更新后旧章节导览摘要必须清空");
const afterChangeOutline = await sectionTools.call("get_outline", {});
assert.ok(!afterChangeOutline.content[0].text.includes("核心摘要"), "清空后 get_outline 不应再展示旧摘要");
kbSections.close();
kbAlias.close();

kb.close();
kbNovel.close();
// ---- 回归测试（多笔记本管理与删除文件级联清理） ----
const mgmtKb = new KnowledgeBase(":memory:");
mgmtKb.upsertNotebook("nb-a", "哲学笔记本", "/tmp/nb-a");
mgmtKb.upsertNotebook("nb-b", "文学笔记本", "/tmp/nb-b");
assert.equal(mgmtKb.getNotebook("nb-a")?.name, "哲学笔记本");
assert.equal(mgmtKb.renameNotebook("nb-a", "康德研究"), "康德研究");
assert.throws(() => mgmtKb.renameNotebook("nb-a", "文学笔记本"), /同名/);
mgmtKb.indexFile("nb-a", "批判.md", "sha-a1", "utf-8", chunkText("# 先验感性论\n\n时间与空间是直观形式。\n"));
mgmtKb.indexFile("nb-b", "小说.md", "sha-b1", "utf-8", chunkText("# 第一章\n\n独立笔记本内容。\n"));
const fileA = mgmtKb.listFiles({ notebookId: "nb-a" })[0];
const convA = mgmtKb.createConversation("nb-a");
mgmtKb.appendExchange(convA, "问", "答", [], "agentic");
assert.equal(mgmtKb.deleteFile("nb-b", fileA.id), null, "跨笔记本删文件必须被隔离拒绝");
assert.equal(mgmtKb.deleteFile("nb-a", fileA.id)?.relPath, "批判.md");
assert.equal(mgmtKb.listFiles({ notebookId: "nb-a" }).length, 0);
assert.equal(mgmtKb.ftsSearch({ notebookId: "nb-a" }, "直观形式", 5).length, 0, "删文件必须清理 FTS5");
mgmtKb.indexFile("nb-a", "批判2.md", "sha-a2", "utf-8", chunkText("# 续篇\n\n先验逻辑。\n"));
assert.equal(mgmtKb.deleteNotebook("nb-a")?.rootPath, "/tmp/nb-a");
assert.equal(mgmtKb.getNotebook("nb-a"), null);
assert.equal(mgmtKb.listConversations("nb-a").length, 0);
assert.equal(mgmtKb.listFiles({ notebookId: "nb-b" }).length, 1, "删笔记本不得影响其他笔记本");
mgmtKb.close();

// ---- 回归测试（多词全书 grep_text / 批量 read_source / 编辑章节导览） ----
const grepKb = new KnowledgeBase(":memory:");
grepKb.upsertNotebook("g1", "穷举测试", root);
grepKb.indexFile("g1", "全书.txt", "sha-g1", "utf-8", chunkText([
  "第一章：开头先提到毓婷的塑料板被扔在纸篓里。",
  "第二章：普通日常描写。",
  "第三章：隔天又发现一板用过的事后药壳。",
].join("\n\n")));
const gTools = new KnowledgeTools({ kb: grepKb, embeddingProfileId: "fake", rerank: null }, { notebookId: "g1" });
const gRes = gTools.grepText(["避孕药", "事后药", "毓婷"]);
assert.equal(gRes.structuredContent.termCounts["毓婷"], 1);
assert.equal(gRes.structuredContent.termCounts["事后药"], 1);
assert.equal(gRes.structuredContent.termCounts["避孕药"], 0);
assert.ok(gRes.content[0].text.includes("毓婷=1行") && gRes.content[0].text.includes("事后药=1行"));
const hitIds = gRes.structuredContent.hits.map((h) => h.chunkId);
const batchRead = gTools.readSources(hitIds, 0);
assert.ok(batchRead.structuredContent.locators.length >= 1, "readSources 应能批量精读多处命中");
const gFile = grepKb.listFiles({ notebookId: "g1" })[0];
grepKb.replaceSectionSummaries(gFile.id, [{ sectionIndex: 0, heading: "", startChunkId: hitIds[0], startLine: 1, endLine: 5, chunkCount: 1, summary: "旧导览" }]);
assert.equal(grepKb.updateSectionSummary({ notebookId: "g1" }, gFile.id, 0, "人工修正后的导览"), true);
assert.equal(grepKb.listSectionSummaries({ notebookId: "g1" }, gFile.id)[0].summary, "人工修正后的导览");

// record_finding 研究台账登记与去重分级验证
let ledgerTurn = 0;
const ledgerMock = await startMockServer((req, res) => {
  ledgerTurn += 1;
  res.writeHead(200, { "content-type": "application/json" });
  if (ledgerTurn === 1) {
    res.end(JSON.stringify({
      choices: [{
        message: {
          content: "",
          tool_calls: [{
            id: "l1",
            type: "function",
            function: {
              name: "record_finding",
              arguments: JSON.stringify({ location: "第138章", grade: "strong_inference", summary: "数安全期证实未服药", citations: [1] }),
            },
          }],
        },
      }],
    }));
    return;
  }
  res.end(JSON.stringify({ choices: [{ message: { content: "台账已登记完成。" } }] }));
});
const ledgerSteps = [];
const ledgerRes = await runAgenticChat({
  profile: { baseUrl: ledgerMock.baseUrl, model: "mock-model" },
  resolveSecret: async () => undefined,
  tools: gTools,
  question: "测试台账",
  citations: new CitationRegistry(),
  onToken: () => {},
  onStep: (s) => ledgerSteps.push(s),
  fallbackSearch: async () => [],
});
await ledgerMock.close();
assert.equal(ledgerRes.mode, "agentic");
assert.ok(ledgerSteps.some((s) => s.tool === "record_finding" && s.summary.includes("强推断")));
const ledgerToolMsg = ledgerMock.requests[1].body.messages.find((m) => m.role === "tool")?.content ?? "";
assert.ok(ledgerToolMsg.includes("【强推断（1）】") && ledgerToolMsg.includes("第138章"));
grepKb.close();

// ---- 长文本（小说）增强专项测试 ----
// 1. 有效全文直读预算：按模型上下文窗口、输出预留与用户有效上限动态计算
assert.equal(
  computeEffectiveFullReadBudget({ contextWindow: 1000000, outputReserveTokens: 8192, fullReadMaxTokens: 300000 }),
  300000,
  "1M 模型应受用户 300k 有效上限约束",
);
assert.equal(
  computeEffectiveFullReadBudget({ contextWindow: 128000, outputReserveTokens: 8192, fullReadMaxTokens: 300000 }),
  128000 * 0.75 - 8192 - 2600,
  "128k 模型应按 0.75 窗口扣除输出预留与系统/历史开销",
);
assert.equal(
  computeEffectiveFullReadBudget({ contextWindow: 1000000, outputReserveTokens: 8192, fullReadMaxTokens: 0 }),
  0,
  "fullReadMaxTokens=0 时禁用全文直读",
);
assert.equal(decideChatMode(400000, 300000, "segmented"), "segmented", "超预算默认切分段精读");

// 2. 前缀缓存不变性：多轮追问下 fullMsgs[0..2] 字节完全一致
const turn1 = buildFullReadMessages(fullCitations, fullReadFiles, "第一问");
const turn2 = buildFullReadMessages(fullCitations, fullReadFiles, "第二问", [
  { role: "user", content: "第一问" },
  { role: "assistant", content: "第一答[1]。" },
]);
assert.equal(turn1[0].content, turn2[0].content);
assert.equal(turn1[1].content, turn2[1].content, "多轮追问全文前缀必须字节一致以命中缓存");
assert.equal(turn1[2].content, turn2[2].content);
assert.equal(turn2[turn2.length - 1].content, "问题：第二问");

// 3. 纯文本章切：无 Markdown # 标题的小说遇「第X章」自动断片并记录章节标题
const novelText = [
  "第一章：启程",
  "林远背起行囊离开小镇，临走前把一枚青铜钥匙藏进衣领。",
  "",
  "第二章：迷雾",
  "三日后抵达江岸，摆渡人认出了那枚青铜钥匙的纹路。",
  "",
  "第三章：真相",
  "原来青铜钥匙属于失踪十年的老船长，打开了暗阁中的航海日志。",
].join("\n");
const chapterNovelChunks = chunkText(novelText);
assert.equal(chapterNovelChunks.length, 3, "纯文本三章应自动按章节断成 3 片");
assert.equal(chapterNovelChunks[0].heading, "第一章：启程");
assert.equal(chapterNovelChunks[1].heading, "第二章：迷雾");
assert.equal(chapterNovelChunks[2].heading, "第三章：真相");

// 4. 批量章节导览 JSON 模式 + 虚拟分段 + 分段精读三层组装 + 无摘要降级 + read_segment 工具
const segKb = new KnowledgeBase(":memory:");
segKb.upsertNotebook("nb-seg", "小说分段测试", root);
segKb.indexFile("nb-seg", "长篇.txt", "seg-sha-1", "utf-8", chapterNovelChunks);
const segScope = { notebookId: "nb-seg" };

// 4a. 未生成摘要时 buildBookMap 自动降级为章节标题目录
const mapFallback = buildBookMap(segKb, segScope);
assert.equal(mapFallback.hasSummaries, false);
assert.ok(mapFallback.text.includes("第一章：启程") && mapFallback.text.includes("未生成摘要"));

// 4b. 批量 JSON 摘要生成：3 章合并 1 次 API 请求完成
const batchMock = await startMockServer((_body, res) => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({
    choices: [{
      message: {
        content: JSON.stringify([
          { sectionIndex: 0, summary: "林远携带青铜钥匙离开小镇，埋下钥匙来历伏笔。" },
          { sectionIndex: 1, summary: "江岸摆渡人认出青铜钥匙纹路，引出往事线索。" },
          { sectionIndex: 2, summary: "揭示钥匙属失踪老船长，开启暗阁航海日志。" },
        ]),
      },
    }],
  }));
});
const batchRes = await generateSectionSummaries({
  kb: segKb,
  scope: segScope,
  profile: { baseUrl: batchMock.baseUrl, model: "mock-batch" },
  resolveSecret: async () => undefined,
});
await batchMock.close();
assert.equal(batchRes.generatedSections, 3);
assert.equal(batchMock.requests.length, 1, "3 节应合并为 1 次批量请求");

// 4c. 有摘要后 buildBookMap 使用高密度摘要，planSegmentedRead + buildSegmentedReadMessages 三层组装成立
const mapWithSum = buildBookMap(segKb, segScope);
assert.equal(mapWithSum.hasSummaries, true);
assert.ok(mapWithSum.text.includes("失踪老船长"));

const segs = buildVirtualSegments(segKb, segScope, 4000);
assert.ok(segs.length >= 1);
const segPlan = await planSegmentedRead(
  { kb: segKb, embeddingProfileId: "none", rerank: null },
  segScope,
  "青铜钥匙是谁的？",
  { budgetTokens: 16000 },
);
assert.equal(segPlan.hasSummaries, true);
assert.ok(segPlan.segmentChunks.length >= 1);
const segReg = new CitationRegistry();
const segCites = segReg.register(segPlan.segmentChunks);
const scatCites = segReg.register(segPlan.scatteredChunks);
const segMsgs = buildSegmentedReadMessages({
  mapText: segPlan.mapText,
  segmentCitations: segCites,
  scatteredCitations: scatCites,
  question: "青铜钥匙是谁的？",
});
assert.ok(segMsgs[1].content.includes("全书章节导览"), "第 0 层全书地图应置入稳定前缀");
assert.ok(!segMsgs[1].content.includes("[1]"), "第 0 层地图不得分配 [N] 编号");
assert.ok(segMsgs[segMsgs.length - 1].content.includes("【精读连续原文段】"));

// 4d. KnowledgeTools.readSegment（列出目录 + 读取整段）
const segTools = new KnowledgeTools({ kb: segKb, embeddingProfileId: "none", rerank: null }, segScope);
const segListRes = segTools.readSegment(-1, 4000);
assert.ok(segListRes.content[0].text.includes("segment_index=0"));
const segReadRes = segTools.readSegment(0, 4000);
assert.ok(segReadRes.structuredContent.locators.length >= 1);

// 4e. HTTP fetch 注入与上下文超限识别
const origFetch = getFetchImpl();
let customCalled = false;
setFetchImpl(async () => {
  customCalled = true;
  return new Response("ok");
});
await getFetchImpl()("http://example.invalid");
assert.equal(customCalled, true, "setFetchImpl 注入应生效");
setFetchImpl(origFetch);
assert.equal(isContextLengthError(400, "This model's maximum context length is 128000 tokens"), true);
assert.equal(isContextLengthError(500, "internal server error"), false);
// 4f. 全书地图超预算时不截断丢弃后半本（比例压缩 + 相邻折叠均保留首尾）
{
  const tightMap = buildBookMap(segKb, segScope, 160);
  assert.equal(tightMap.hasSummaries, true);
  assert.ok(tightMap.text.includes("第一章"), "紧凑全书地图必须保留开篇章节");
  assert.ok(tightMap.text.includes("第三章"), "紧凑全书地图不得截断丢弃末尾章节");
  assert.ok(!tightMap.text.includes("已按预算截断"), "全书地图不得出现尾部硬截断提示");
}

// 4g. 章节导览参与分段精读选段（原文未字面命中，但导览摘要命中时仍能拉入对应段）
{
  const sumRouteKb = new KnowledgeBase(":memory:");
  sumRouteKb.upsertNotebook("nb-sum-route", "导览选段测试", "/tmp/sum-route");
  const filler = "普通叙述句子用于撑开章节字数并形成独立虚拟分段。".repeat(320);
  const multiDoc = [
    "第一章 引言",
    filler,
    "第二章 过程",
    filler,
    "第三章 尾声",
    filler,
  ].join("\n\n");
  sumRouteKb.indexFile("nb-sum-route", "论文.txt", "sha-sr", "utf-8", chunkText(multiDoc));
  const srScope = { notebookId: "nb-sum-route" };
  const srFile = sumRouteKb.listFiles(srScope)[0];
  const srPlanned = planFileSections(sumRouteKb, srScope, srFile.id);
  assert.equal(srPlanned.length, 3);
  sumRouteKb.replaceSectionSummaries(
    srFile.id,
    srPlanned.map((p, idx) => ({
      sectionIndex: p.sectionIndex,
      heading: p.heading,
      startChunkId: p.startChunkId,
      startLine: p.startLine,
      endLine: p.endLine,
      chunkCount: p.chunkCount,
      summary: idx === 2
        ? "核心：本节给出跨模块容错回退的最终架构结论。｜实体：容错回退, 熔断器｜推进：确立最终治理方案。"
        : "核心：背景介绍与常规流程说明。｜实体：常规流程｜推进：铺垫背景。",
    })),
  );
  const srSegs = buildVirtualSegments(sumRouteKb, srScope, 4000);
  assert.ok(srSegs.length >= 3, "3 个大章应拆为至少 3 个虚拟段");
  const srPlan = await planSegmentedRead(
    { kb: sumRouteKb, embeddingProfileId: "none", rerank: null },
    srScope,
    "容错回退和熔断器的最终架构结论是什么？",
    { budgetTokens: 12000, targetSegments: 1 },
  );
  assert.ok(
    srPlan.selectedSegments.some((s) => s.heading.includes("第三章")),
    "即使原文未出现字面词，导览命中应把第三章所在虚拟段拉入第 1 层精读",
  );
  sumRouteKb.close();
}

segKb.close();

// ---- 回归：纯文本章节识别扩展（「第七部分」「第三讲」）、相关度排序、报告模式与多文档命名 ----
{
  assert.equal(isPlainChapterHeading("第七部分：荒野漂泊摩西十诫"), true, "应识别「第X部分」章节标题");
  assert.equal(isPlainChapterHeading("第三讲：存在与时间导论"), true, "应识别「第X讲」章节标题");
  assert.equal(isPlainChapterHeading("第二编 近代史纲要"), true, "应识别「第X编」章节标题");

  // 多文档兜底命名
  assert.equal(fallbackNotebookTitle(["圣经的故事.txt"]), "圣经的故事");
  assert.equal(fallbackNotebookTitle(["架构设计_v1.md", "架构设计_v2.md"]), "架构设计");
  assert.equal(fallbackNotebookTitle(["架构设计.md", "性能压测.txt", "会议纪要.md"]), "架构设计 等 3 篇");

  // 报告表 CRUD、级联删除、自动命名标记、三级报告上下文构建
  const repKb = new KnowledgeBase(":memory:");
  repKb.upsertNotebook("rep-nb", "未命名笔记本", "/tmp/rep");
  repKb.setNotebookAutoNamed("rep-nb", true);
  assert.equal(repKb.getNotebook("rep-nb")?.isAutoNamed, true);
  const autoRenamed = repKb.autoRenameNotebook("rep-nb", "架构与压测研究");
  assert.equal(autoRenamed, "架构与压测研究");
  assert.equal(repKb.getNotebook("rep-nb")?.isAutoNamed, false);

  const sampleDoc = "第七部分：荒野漂泊摩西十诫\n\n摩西在西奈山领受十诫石板。\n\n第八部分：应许之地\n\n约书亚带领众人渡过约旦河。\n";
  const docChunks = chunkText(sampleDoc);
  assert.ok(docChunks.some((c) => c.heading.includes("第七部分")), "chunkText 应对「第七部分」写入 heading");
  // 模拟旧版 chunker_version=1（无标题）并带已有摘要，验证 hasOutdatedChunkerFiles + 升级重建标题且保留摘要
  repKb.indexFile("rep-nb", "故事.txt", "sha-story", "utf-8", docChunks.map((c) => ({ ...c, heading: "" })), false, 1);
  assert.equal(repKb.hasOutdatedChunkerFiles("rep-nb"), true, "旧版切片器索引应被识别为待升级");
  const storyFileId = repKb.listFiles({ notebookId: "rep-nb" })[0].id;
  repKb.setInsight(storyFileId, "旧摘要保留测试", ["旧问题"]);
  const rebuilt = repKb.indexFile("rep-nb", "故事.txt", "sha-story", "utf-8", docChunks);
  assert.ok(Array.isArray(rebuilt) && rebuilt.length === docChunks.length, "chunker_version 升级时即使 sha256 未变也应重建切片");
  assert.equal(repKb.hasOutdatedChunkerFiles("rep-nb"), false, "升级后不应再标记为待升级");
  assert.equal(repKb.indexFile("rep-nb", "故事.txt", "sha-story", "utf-8", docChunks), null, "同版本同哈希应跳过重建");
  assert.ok(repKb.outline({ notebookId: "rep-nb" }).some((o) => o.heading.includes("第七部分")), "重建后 outline 应包含「第七部分」");
  assert.equal(repKb.listFiles({ notebookId: "rep-nb" })[0].summary, "旧摘要保留测试", "仅切片器升级不应清空已有文件摘要");

  // sortBy: "relevance" 验证（高分结果排第 1，不按行号打乱）
  const relRes = await hybridSearchDetailed(
    {
      kb: repKb,
      embeddingProfileId: "none",
      rerank: async (_q, docs) => docs.map((d, index) => ({ index, score: d.includes("约旦河") ? 0.99 : 0.12 })),
    },
    { notebookId: "rep-nb" },
    "约旦河 摩西",
    { topK: 4, sortBy: "relevance" },
  );
  assert.ok(relRes.locators.length >= 2);
  assert.ok(relRes.locators[0].text.includes("约旦河"), "sortBy=relevance 时高分命中应排在第 1 条");

  // 报告上下文（Tier 1 全文直读 + Tier 3 sampled 兜底）与持久化 CRUD
  const repChunks = repKb.listChunks({ notebookId: "rep-nb" });
  const ctxFull = buildReportContext({
    kb: repKb,
    scope: { notebookId: "rep-nb" },
    fullReadFiles: [{ relPath: "故事.txt", text: sampleDoc, chunks: repChunks }],
    budgetTokens: 16000,
  });
  assert.equal(ctxFull.mode, "full-read");
  assert.ok(ctxFull.contextText.includes("[1]"), "全文直读报告上下文应含编号");
  assert.ok(ctxFull.contextText.includes("摩西在西奈山领受十诫石板"), "全文直读报告上下文应含原文");

  const ctx = buildReportContext({ kb: repKb, scope: { notebookId: "rep-nb" }, fullReadFiles: null, budgetTokens: 16000 });
  assert.equal(ctx.mode, "sampled");
  assert.ok(ctx.registry.all().length >= 1);
  assert.ok(ctx.contextText.includes("[来源文件摘要概览"), "Tier 3 报告上下文应注入单文件摘要概览");
  assert.ok(ctx.contextText.includes("旧摘要保留测试"), "单文件摘要概览应包含已有摘要内容");

  // 多文件大体积轮询采样验证：6 篇各有长文，紧预算下每篇仍至少分到 1 片
  const bigNbId = "big-rep-nb";
  repKb.upsertNotebook(bigNbId, "多文档大库", "/tmp/big-rep");
  for (let i = 1; i <= 6; i++) {
    const body = Array.from({ length: 4 }, (_, p) => `文档${i}第${p + 1}段：` + "内容".repeat(400)).join("\n\n");
    repKb.indexFile(bigNbId, `doc-${i}.txt`, `sha-doc-${i}`, "utf-8", chunkText(body));
  }
  const bigCtx = buildReportContext({ kb: repKb, scope: { notebookId: bigNbId }, fullReadFiles: null, budgetTokens: 4000 });
  const coveredFiles = new Set(bigCtx.registry.all().map((c) => c.locator.file));
  assert.equal(coveredFiles.size, 6, `跨文件轮询采样应覆盖全部 6 篇文档，实际仅覆盖 ${coveredFiles.size} 篇`);
  repKb.deleteNotebook(bigNbId);
  const msgs = buildReportMessages({ templateKey: REPORT_TEMPLATES[0].key, contextText: ctx.contextText, notebookName: "架构与压测研究" });
  assert.equal(msgs.length, 4);

  const savedRep = repKb.createReport({
    notebookId: "rep-nb",
    templateKey: "briefing",
    title: "简报文档",
    content: "# 简报\n\n摩西在西奈山领受十诫 [1]。",
    citations: ctx.registry.all().slice(0, 1),
    mode: ctx.mode,
  });
  assert.equal(repKb.listReports("rep-nb").length, 1);
  assert.equal(repKb.getReport(savedRep.id)?.title, "简报文档");
  repKb.deleteNotebook("rep-nb");
  assert.equal(repKb.getReport(savedRep.id), null, "删除笔记本应级联清理 reports");
  repKb.close();
}

console.log("全部测试通过: FTS5 / 同意门禁 / .kbignore / GBK / 增量 / chunker 行号与章切 / 4 工具 / scope 隔离 / 三模式路由 / 全文前缀缓存 / 分段精读与批量地图 / 代理注入 / 对话持久化 / 报告模式与多文档命名 / 相关度排序");
