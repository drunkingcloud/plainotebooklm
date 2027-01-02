// 结构感知切片：按 Markdown 标题或纯文本章节行分节，节内按段落打包到目标长度。
// 每片保留精确行号区间与标题路径，这是引用溯源的坐标基础，不可近似。
// 每次调整章节识别或切片边界规则时递增版本号，驱动已有数据库平滑重建切片。
export const CHUNKER_VERSION = 2;

export const PLAIN_CHAPTER_RE =
  /^(?:第[零一二三四五六七八九十百千万两0-9]+(?:部分|卷|部|篇|章|回|节|集|话|编|幕|讲|课|辑|册)(?:[\s:：、.\-—]+.*)?|卷[零一二三四五六七八九十0-9]+(?:[\s:：、.\-—]+.*)?|Chapter\s+[0-9IVX]+(?:[\s:：.\-—]+.*)?|Part\s+[0-9IVX]+(?:[\s:：.\-—]+.*)?)$/i;

export function isPlainChapterHeading(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed || trimmed.length > 48) return false;
  return PLAIN_CHAPTER_RE.test(trimmed);
}

export interface Chunk {
  heading: string; // 标题路径，如 "架构 > 混合检索"；无标题为空串
  startLine: number; // 1-based，含
  endLine: number; // 1-based，含
  text: string;
}

export interface ChunkerOptions {
  targetChars?: number; // 目标片长（字符），默认 900
  maxChars?: number; // 硬上限，超长段落按行/句硬切，默认 1600
}

interface Block {
  heading: string;
  startLine: number;
  endLine: number;
  text: string;
}

function splitBlocks(lines: string[]): Block[] {
  const blocks: Block[] = [];
  const headingStack: string[] = [];
  let plainChapter = "";
  let para: string[] = [];
  let paraStart = 0;
  let inFence = false;

  const currentHeading = () => {
    const md = headingStack.filter(Boolean).join(" > ");
    return md || plainChapter;
  };

  const flush = (endLine: number) => {
    if (para.length) {
      blocks.push({ heading: currentHeading(), startLine: paraStart, endLine, text: para.join("\n") });
      para = [];
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineNo = i + 1;
    if (/^```/.test(line.trim())) inFence = !inFence;
    const headingMatch = !inFence && line.match(/^(#{1,6})\s+(.+)$/);
    if (headingMatch) {
      flush(lineNo - 1);
      const level = headingMatch[1].length;
      headingStack.length = level - 1;
      headingStack[level - 1] = headingMatch[2].trim();
      plainChapter = "";
      // 标题行本身作为小块并入后续段落的 heading 路径，不单独成片
      continue;
    }
    // 纯文本小说/长文遇章节行强制断片并记录章节标题，确保章节起点始终位于新 chunk 首行。
    if (!inFence && headingStack.length === 0 && isPlainChapterHeading(line)) {
      flush(lineNo - 1);
      plainChapter = line.trim();
      paraStart = lineNo;
      para.push(line);
      continue;
    }
    if (line.trim() === "" && !inFence) {
      flush(lineNo - 1);
      continue;
    }
    if (!para.length) paraStart = lineNo;
    para.push(line);
  }
  flush(lines.length);
  return blocks;
}

function hardSplit(block: Block, maxChars: number): Block[] {
  if (block.text.length <= maxChars) return [block];
  const lines = block.text.split("\n");
  const out: Block[] = [];
  let cur: string[] = [];
  let curStart = block.startLine;
  let curLen = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (curLen + line.length > maxChars && cur.length) {
      out.push({ heading: block.heading, startLine: curStart, endLine: block.startLine + i - 1, text: cur.join("\n") });
      cur = []; curLen = 0; curStart = block.startLine + i;
    }
    // 单行本身超长（无换行的长 txt）：按字符硬切，行号区间退化为该行
    if (line.length > maxChars) {
      if (cur.length) {
        out.push({ heading: block.heading, startLine: curStart, endLine: block.startLine + i - 1, text: cur.join("\n") });
        cur = []; curLen = 0;
      }
      for (let s = 0; s < line.length; s += maxChars) {
        out.push({ heading: block.heading, startLine: block.startLine + i, endLine: block.startLine + i, text: line.slice(s, s + maxChars) });
      }
      curStart = block.startLine + i + 1;
      continue;
    }
    cur.push(line);
    curLen += line.length + 1;
  }
  if (cur.length) out.push({ heading: block.heading, startLine: curStart, endLine: block.endLine, text: cur.join("\n") });
  return out;
}

export function chunkText(text: string, options: ChunkerOptions = {}): Chunk[] {
  const target = options.targetChars ?? 900;
  const max = options.maxChars ?? 1600;
  const lines = text.split("\n");
  const blocks = splitBlocks(lines).flatMap((b) => hardSplit(b, max));

  const chunks: Chunk[] = [];
  let cur: Block[] = [];
  let curLen = 0;
  const flush = () => {
    if (!cur.length) return;
    chunks.push({
      heading: cur[0].heading,
      startLine: cur[0].startLine,
      endLine: cur[cur.length - 1].endLine,
      text: cur.map((b) => b.text).join("\n\n"),
    });
    cur = []; curLen = 0;
  };

  for (const block of blocks) {
    const headingChanged = cur.length > 0 && block.heading !== cur[0].heading;
    if (cur.length && (headingChanged || curLen + block.text.length > target)) flush();
    cur.push(block);
    curLen += block.text.length + 2;
    if (curLen >= target) flush();
  }
  flush();
  return chunks.filter((c) => c.text.trim().length > 0);
}
