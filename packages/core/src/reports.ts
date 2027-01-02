// 报告模式与多文档自动命名引擎（严格 erasable TypeScript，零第三方依赖）：
// - 4 个泛用预设报告模板（简报文档 / 学习指南 / 常见问题 / 脉络与实体）+ 自定义报告
// - 三级长文上下文拼装（全文直读 / 三槽位全书地图+代表切片 / 均匀采样兜底），全程源锚定可点击引用
// - 动态推荐 3 个贴合当前资料题材的定制报告格式
// - 跨多文档聚合命名（suggestNotebookTitle + fallbackNotebookTitle）
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { chunkText } from "./chunker.ts";
import {
  CitationRegistry,
  completeChat,
  renderFullReadFiles,
  sortFullReadFiles,
  type ChatMessage,
  type ChatProfileLike,
  type FullReadFile,
  type SecretResolver,
} from "./chat.ts";
import type { KnowledgeBase, StoredCitation, StoredReport } from "./db.ts";
import { buildBookMap } from "./segmented.ts";
import type { Scope, SourceLocator } from "./types.ts";

export interface ReportTemplate {
  key: string;
  name: string;
  shortDesc: string;
  instruction: string;
}

export interface SuggestedReportFormat {
  title: string;
  description: string;
  prompt: string;
}

export const REPORT_TEMPLATES: ReportTemplate[] = [
  {
    key: "briefing",
    name: "简报文档",
    shortDesc: "执行摘要、核心主题与关键发现速览",
    instruction:
      "撰写一份结构清晰的「简报文档（Briefing Doc）」，包含：\n" +
      "1. 一段精炼的执行摘要（3–5 句概括全部资料的核心主旨）；\n" +
      "2. 核心主题与关键论点（分小节展开，每条论断紧跟来源引用编号）；\n" +
      "3. 值得关注的关键细节、转折或分歧点；\n" +
      "4. 简明结论与后续阅读建议。",
  },
  {
    key: "study-guide",
    name: "学习指南",
    shortDesc: "核心概念术语表、自测问答与深度思考题",
    instruction:
      "撰写一份「学习指南（Study Guide）」，包含：\n" +
      "1. 核心概念 / 术语 / 关键人物表（给出基于原文的准确定义与引用）；\n" +
      "2. 6–8 道自测简答题，并在下方提供带引用编号的参考答案；\n" +
      "3. 3–4 道开放式深度思考题（结合全文脉络，帮助读者深化理解）。",
  },
  {
    key: "faq",
    name: "常见问题",
    shortDesc: "提炼 6–10 个高频核心问题与源锚定解答",
    instruction:
      "撰写一份「常见问题解答（FAQ）」，围绕当前资料最容易被问到的 6–10 个核心问题，" +
      "按由浅入深或主题分组排列。每个问题给出直接、详实、基于原文的回答，并在关键依据处标注引用编号。",
  },
  {
    key: "timeline",
    name: "脉络与实体",
    shortDesc: "按时间/阶段梳理演进脉络与核心实体清单",
    instruction:
      "撰写一份「脉络与实体梳理（Timeline & Key Entities）」，包含：\n" +
      "1. 演进脉络 / 时间线（按时间顺序或逻辑阶段列出关键事件、状态变化与因果推进，每条附引用编号）；\n" +
      "2. 核心人物 / 组织 / 概念实体清单（说明各自角色、关系与重要行动，附引用编号）。",
  },
];

export function getReportTemplate(key: string): ReportTemplate | null {
  return REPORT_TEMPLATES.find((t) => t.key === key) ?? null;
}

export interface ReportContextResult {
  mode: "full-read" | "book-map" | "sampled";
  registry: CitationRegistry;
  contextText: string;
  hint: string | null;
}

// 三级长文报告上下文拼装：
// Tier 1: 全文直读（确定性排序，可复用前缀缓存）
// Tier 2: 全书三槽位地图 + 均匀抽样代表切片
// Tier 3: 大纲 + 首/中/尾多点均匀抽样切片（无章节导览时兜底）
export function buildReportContext(params: {
  kb: KnowledgeBase;
  scope: Scope;
  fullReadFiles: FullReadFile[] | null;
  budgetTokens?: number;
}): ReportContextResult {
  const { kb, scope, fullReadFiles } = params;
  const registry = new CitationRegistry();

  // Tier 1：全文直读（复用 chat.ts 的确定性全文渲染，与对话模式保持一致格式）
  if (fullReadFiles && fullReadFiles.length > 0) {
    const sorted = sortFullReadFiles(fullReadFiles);
    const allChunks = sorted.flatMap((f) => f.chunks);
    const citations = registry.register(allChunks);
    return {
      mode: "full-read",
      registry,
      contextText: renderFullReadFiles(citations, sorted),
      hint: null,
    };
  }

  const maxChars = Math.min(180000, Math.max(36000, Math.floor((params.budgetTokens ?? 48000) * 1.4)));
  const summaries = kb.listSectionSummaries(scope);
  const files = kb.listFiles(scope);
  const allLocators = kb.listChunks(scope);

  // 跨文件轮询均匀采样（Round-Robin）：先为每篇文档生成覆盖首/中/尾的候选队列，
  // 再按轮次每篇各取 1 片直到填满预算，确保 30-50 篇大笔记本中排在后面的文件也能被代表。
  const pickEvenly = (targetBudgetChars: number): SourceLocator[] => {
    if (!allLocators.length) return [];
    const byFile = new Map<string, SourceLocator[]>();
    for (const loc of allLocators) {
      const list = byFile.get(loc.file) ?? [];
      list.push(loc);
      byFile.set(loc.file, list);
    }
    const perFileMax = Math.max(2, Math.floor(40 / Math.max(1, byFile.size)));
    const queues: SourceLocator[][] = [];
    for (const list of byFile.values()) {
      if (list.length <= perFileMax) {
        queues.push([...list]);
      } else {
        const chosen: SourceLocator[] = [];
        for (let i = 0; i < perFileMax; i++) {
          const idx = Math.min(list.length - 1, Math.round((i * (list.length - 1)) / Math.max(1, perFileMax - 1)));
          chosen.push(list[idx]);
        }
        queues.push(chosen);
      }
    }
    const unique = new Map<number, SourceLocator>();
    let used = 0;
    const maxRounds = Math.max(...queues.map((q) => q.length), 0);
    outer: for (let r = 0; r < maxRounds; r++) {
      for (const q of queues) {
        const loc = q[r];
        if (!loc || unique.has(loc.chunkId)) continue;
        if (used + loc.text.length > targetBudgetChars && unique.size >= Math.min(6, queues.length)) {
          break outer;
        }
        unique.set(loc.chunkId, loc);
        used += loc.text.length;
      }
    }
    return [...unique.values()].sort(
      (a, b) => a.file.localeCompare(b.file) || a.startLine - b.startLine || a.chunkId - b.chunkId,
    );
  };

  // 单文件摘要概览：超大笔记本下花极少 token 让模型俯瞰全部文档，避免遗漏未被抽样到的文件
  const summaryLines: string[] = [];
  let summaryChars = 0;
  for (const f of files) {
    if (!f.summary) continue;
    const line = `- ${f.relPath}：${f.summary.replace(/\s+/g, " ").trim().slice(0, 200)}`;
    if (summaryChars + line.length > 12000) break;
    summaryLines.push(line);
    summaryChars += line.length + 1;
  }

  const parts: string[] = [];
  if (summaryLines.length) {
    parts.push(`[来源文件摘要概览（共 ${summaryLines.length}/${files.length} 篇含摘要）]\n${summaryLines.join("\n")}`);
  }
  if (summaries.length > 0) {
    // Tier 2：全书三槽位地图 + 代表性原文切片
    const mapBudget = Math.min(28000, Math.floor(maxChars * 0.35));
    const mapText = buildBookMap(summaries, mapBudget);
    parts.push(`[全书章节导览地图（共 ${summaries.length} 节）]\n${mapText}`);
    const sampled = pickEvenly(Math.max(12000, maxChars - mapText.length - summaryChars));
    const citations = registry.register(sampled);
    const citeBlocks = citations.map(({ displayNo, locator }) => {
      const head = locator.heading ? ` > ${locator.heading}` : "";
      return `[${displayNo}] ${locator.file}${head} (L${locator.startLine}-L${locator.endLine})\n${locator.text}`;
    });
    if (citeBlocks.length) {
      parts.push(`[代表性原文切片（共 ${citeBlocks.length} 片，引用时请使用方括号编号）]\n${citeBlocks.join("\n\n")}`);
    }
    return {
      mode: "book-map",
      registry,
      contextText: parts.join("\n\n---\n\n"),
      hint: `基于全书 ${summaries.length} 节导览地图 + ${citations.length} 处代表性原文生成`,
    };
  }

  // Tier 3：无章节导览的大文本均匀采样兜底
  const outline = kb.outline(scope);
  if (outline.length) {
    const outlineLines = outline
      .slice(0, 80)
      .map((o) => `- ${o.file} > ${o.heading || "(正文)"} (L${o.startLine}, ${o.chunkCount} 片)`);
    parts.push(`[来源结构大纲（共 ${files.length} 篇）]\n${outlineLines.join("\n")}`);
  }
  const sampled = pickEvenly(Math.max(12000, Math.floor(maxChars * 0.85) - summaryChars));
  const citations = registry.register(sampled);
  const citeBlocks = citations.map(({ displayNo, locator }) => {
    const head = locator.heading ? ` > ${locator.heading}` : "";
    return `[${displayNo}] ${locator.file}${head} (L${locator.startLine}-L${locator.endLine})\n${locator.text}`;
  });
  parts.push(`[均匀采样原文切片（覆盖首/中/尾，共 ${citeBlocks.length} 片）]\n${citeBlocks.join("\n\n")}`);
  return {
    mode: "sampled",
    registry,
    contextText: parts.join("\n\n---\n\n"),
    hint: "当前资料超出全文直读上限且尚未生成章节导览，已使用全书均匀采样；生成章节导览后长文报告覆盖会更完整。",
  };
}

export function buildReportMessages(params: {
  templateKey: string;
  customTitle?: string;
  customPrompt?: string;
  contextText: string;
  notebookName?: string;
}): ChatMessage[] {
  const preset = getReportTemplate(params.templateKey);
  const taskInstruction = params.customPrompt?.trim()
    ? `请严格按以下自定义要求撰写报告：\n${params.customPrompt.trim()}`
    : (preset?.instruction ?? REPORT_TEMPLATES[0].instruction);
  const titleHint = params.customTitle?.trim() || preset?.name || "资料报告";

  return [
    {
      role: "system",
      content:
        "你是一位严谨的知识库研究报告撰写专家。只能依据下方提供的来源材料撰写结构化 Markdown 报告，严禁编造材料中不存在的事实。\n" +
        "引用规范：\n" +
        "- 凡涉及具体事实、观点、数据或情节，必须在句末标注对应的来源方括号编号，如 [1] 或 [1, 3]；\n" +
        "- 只使用材料中真实出现的编号，不要自造编号或文件名；\n" +
        "- 输出语言与主要来源资料语言保持一致（除非自定义要求明确指定了语言）；\n" +
        "- 使用清晰的 Markdown 标题层级（# / ## / ###）、项目符号与表格，直接输出报告正文，不要加开场寒暄。",
    },
    {
      role: "user",
      content: `以下是当前笔记本${params.notebookName ? `「${params.notebookName}」` : ""}的来源材料：\n\n${params.contextText}`,
    },
    {
      role: "assistant",
      content: "我已完整阅读上述来源材料及编号。请告诉我需要撰写的报告类型与要求。",
    },
    {
      role: "user",
      content: `报告标题方向：${titleHint}\n\n${taskInstruction}`,
    },
  ];
}

export async function suggestReportFormats(
  profile: ChatProfileLike,
  resolveSecret: SecretResolver,
  overviewText: string,
  signal?: AbortSignal,
): Promise<SuggestedReportFormat[]> {
  const raw = await completeChat(profile, resolveSecret, [
    {
      role: "system",
      content:
        "你是知识库研究助手。根据提供的笔记本资料概览，推荐 3 个最贴合这批资料题材与内容的定制报告格式（避免与通用简报/学习指南/FAQ/时间线完全重复）。\n" +
        "只输出 JSON 数组，不要输出其他任何说明文字，格式如下：\n" +
        '[{"title": "4-12字报告名", "description": "一句话说明这份报告的价值", "prompt": "给报告模型的详细撰写指令（含具体章节结构）"}]\n' +
        "使用与资料相同的语言。",
    },
    { role: "user", content: overviewText.slice(0, 12000) },
  ], signal);

  const match = raw.match(/\[[\s\S]*\]/);
  if (!match) return [];
  try {
    const arr = JSON.parse(match[0]);
    if (!Array.isArray(arr)) return [];
    return arr
      .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
      .map((item) => ({
        title: String(item.title ?? "").trim().slice(0, 32),
        description: String(item.description ?? "").trim().slice(0, 80),
        prompt: String(item.prompt ?? "").trim().slice(0, 800),
      }))
      .filter((item) => item.title && item.prompt)
      .slice(0, 3);
  } catch {
    return [];
  }
}

function fileStem(relPath: string): string {
  const base = basename(relPath);
  const ext = extname(base);
  return (ext ? base.slice(0, -ext.length) : base).trim() || base;
}

function commonPrefix(strings: string[]): string {
  if (strings.length < 2) return "";
  let prefix = strings[0];
  for (let i = 1; i < strings.length; i++) {
    while (prefix && !strings[i].startsWith(prefix)) {
      prefix = prefix.slice(0, -1);
    }
    if (!prefix) break;
  }
  return prefix
    .replace(/(?:[\s_\-—·:：、.,()（）【】\[\]]+(?:v|ver|第)|[\s_\-—·:：、.,()（）【】\[\]]+)+$/gi, "")
    .trim();
}

// 离线/无模型时的多文档友好兜底命名：
// - 1 篇：直接取去扩展名的文件名
// - 多篇：若有 >=3 字公共前缀则取前缀，否则「首文件名 等 N 篇」
export function fallbackNotebookTitle(fileRelPaths: string[]): string {
  const stems = fileRelPaths.map(fileStem).filter(Boolean);
  if (!stems.length) return "未命名笔记本";
  if (stems.length === 1) return stems[0].slice(0, 28);
  const cp = commonPrefix(stems);
  if (cp.length >= 3) return cp.slice(0, 28);
  const first = stems[0].length > 16 ? `${stems[0].slice(0, 16)}…` : stems[0];
  return `${first} 等 ${stems.length} 篇`;
}

// 跨多文档聚合命名：综合当前笔记本全部非 AI 笔记的文件名与摘要提炼一个上位主题名。
export async function suggestNotebookTitle(
  profile: ChatProfileLike,
  resolveSecret: SecretResolver,
  files: { relPath: string; summary?: string | null }[],
  signal?: AbortSignal,
): Promise<string> {
  const relPaths = files.map((f) => f.relPath).filter(Boolean);
  const fallback = fallbackNotebookTitle(relPaths);
  if (!relPaths.length) return fallback;

  const lines = files.slice(0, 20).map((f, i) => {
    const sum = f.summary ? `：${f.summary.replace(/\s+/g, " ").trim().slice(0, 120)}` : "";
    return `${i + 1}. ${f.relPath}${sum}`;
  });
  try {
    const raw = await completeChat(profile, resolveSecret, [
      {
        role: "system",
        content:
          "根据下面一个笔记本中包含的全部文件清单与摘要，为整个笔记本起一个简洁、准确的上位主题名称。\n" +
          "要求：4–14 个汉字（或 2–5 个英文词），涵盖全部文档的共同主题；不要带书名号外的多余标点、引号或解释，只输出名称本身。",
      },
      { role: "user", content: lines.join("\n") },
    ], signal);
    const cleaned = raw
      .split(/\r?\n/)[0]
      .replace(/^["'“”‘’#*\-\s]+|["'“”‘’。，,.\s]+$/g, "")
      .trim()
      .slice(0, 28);
    return cleaned.length >= 2 ? cleaned : fallback;
  } catch {
    return fallback;
  }
}

export async function saveReportAsNote(
  kb: KnowledgeBase,
  notebookId: string,
  rootPath: string,
  report: Pick<StoredReport, "title" | "content" | "citations" | "templateKey">,
): Promise<{ relPath: string; chunkIds: number[] }> {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const safeTitle = (report.title || "资料报告").replace(/\s+/g, " ").slice(0, 40);
  const relPath = join("notes", `${stamp}-report-${safeTitle.replace(/[\\/:*?"<>|]/g, "")}.md`);
  const citationLines = (report.citations ?? []).map(({ displayNo, locator }: StoredCitation) =>
    `- [${displayNo}] ${locator.file}${locator.heading ? " > " + locator.heading : ""} L${locator.startLine}-L${locator.endLine}`,
  );
  const content = [
    `# ${safeTitle}`,
    "",
    `> AI 生成报告（${report.templateKey || "custom"}），生成于 ${new Date().toISOString()}。默认不作为检索来源，勾选后才参与回答。`,
    "",
    report.content,
    "",
    ...(citationLines.length ? ["## 引用来源", "", ...citationLines, ""] : []),
  ].join("\n");
  await mkdir(join(rootPath, "notes"), { recursive: true });
  await writeFile(join(rootPath, relPath), content, "utf-8");
  const sha256 = createHash("sha256").update(content).digest("hex");
  const chunkIds = kb.indexFile(notebookId, relPath, sha256, "utf-8", chunkText(content), true) ?? [];
  return { relPath, chunkIds };
}
