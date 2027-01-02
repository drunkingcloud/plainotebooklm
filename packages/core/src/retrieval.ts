// 混合检索编排：向量路 + FTS 路各自召回，RRF 融合，可选重排精排。
// scope 白名单在 db 层 SQL 先过滤；本层不做任何越界放行。
// 单文件命中过多时按行号位置分桶轮询抽取，避免长文检索结果全挤在开头。
import type { KnowledgeBase } from "./db.ts";
import type { EmbedFn, RerankFn } from "./providers.ts";
import type { Scope, SourceLocator } from "./types.ts";

export interface SearchOptions {
  topK?: number; // 最终返回数，默认 8
  candidateK?: number; // 每路召回数，默认 30
  neighborRadius?: number; // 命中片前后各带几片上下文，默认 0
  maxPerFile?: number; // 多文件检索时单文件第一轮最大占槽数
  diversity?: boolean; // 单文件命中按位置分桶轮询均衡，默认 true
  aliasGroups?: string[][]; // 术语/译名别名组；缺省时从笔记本配置读取
  sortBy?: "position" | "relevance"; // 结果排序：position 按文档位置（默认，适合拼接上下文），relevance 按相关度降序（适合外部检索工具）
}

export interface HybridSearchDetail {
  locators: SourceLocator[];
  totalCandidates: number; // 融合后参与精选的候选总数（含被 topK 淘汰的）
  distribution: string; // 候选行号分布提示，如「命中分布: L1-L300(4) | ...」；无分布信息时为空串
}

export interface RetrieverDeps {
  kb: KnowledgeBase;
  embeddingProfileId: string;
  embed?: EmbedFn; // 缺省时退化为纯 FTS 检索（无模型配置的降级模式）
  rerank?: RerankFn | null;
}

interface Candidate {
  locator: SourceLocator;
  rrf: number;
}

// 位置分桶数：候选越多桶越多，夹在 5~8 之间。
function positionBucketCount(candidateCount: number): number {
  return Math.min(8, Math.max(5, Math.ceil(candidateCount / 4)));
}

// 按 startLine 从最小到最大行号等宽分桶；桶内保持传入顺序（rerank 或 RRF 降序）。
function positionBuckets(
  locators: SourceLocator[],
  bucketCount: number,
): { startLine: number; endLine: number; items: SourceLocator[] }[] {
  const lines = locators.map((l) => l.startLine);
  const minLine = Math.min(...lines);
  const maxLine = Math.max(...lines);
  const width = (maxLine - minLine + 1) / bucketCount;
  const starts = Array.from({ length: bucketCount }, (_, i) => minLine + Math.ceil(i * width));
  const buckets = starts.map((startLine, i) => ({
    startLine,
    endLine: i === bucketCount - 1 ? maxLine : starts[i + 1] - 1,
    items: [] as SourceLocator[],
  }));
  for (const locator of locators) {
    let idx = 0;
    while (idx + 1 < bucketCount && buckets[idx + 1].startLine <= locator.startLine) idx++;
    buckets[idx].items.push(locator);
  }
  return buckets;
}

// 跨桶轮询（Round-Robin）抽取：各桶按桶内顺序轮流出片，直到凑满 topK。
function pickRoundRobin(buckets: { items: SourceLocator[] }[], topK: number): SourceLocator[] {
  const selected: SourceLocator[] = [];
  for (let round = 0; selected.length < topK; round++) {
    let tookAny = false;
    for (const bucket of buckets) {
      if (selected.length >= topK) break;
      const item = bucket.items[round];
      if (item === undefined) continue;
      selected.push(item);
      tookAny = true;
    }
    if (!tookAny) break; // 全部桶取空仍未凑满（topK > 候选数）
  }
  return selected;
}

export async function hybridSearchDetailed(
  deps: RetrieverDeps,
  scope: Scope,
  query: string,
  options: SearchOptions = {},
): Promise<HybridSearchDetail> {
  const topK = options.topK ?? 8;
  const candidateK = options.candidateK ?? 30;

  const vectorHits = deps.embed
    ? deps.kb.vectorSearch(scope, deps.embeddingProfileId, (await deps.embed([query], "query"))[0], candidateK)
    : [];
  const ftsHits = deps.kb.ftsSearch(scope, query, candidateK);

  // 术语/译名别名展开：查询命中任一组内词条时，对其余词条各补一次同 scope FTS 召回。
  const aliasGroups = options.aliasGroups ?? deps.kb.getNotebookAliases(scope.notebookId);
  const queryLower = query.toLowerCase();
  const aliasHits: SourceLocator[][] = [];
  for (const group of aliasGroups) {
    const terms = group.map((t) => t.trim()).filter(Boolean);
    if (terms.length < 2) continue;
    if (!terms.some((term) => queryLower.includes(term.toLowerCase()))) continue;
    for (const alias of terms) {
      if (queryLower.includes(alias.toLowerCase())) continue;
      const hits = deps.kb.ftsSearch(scope, alias, candidateK);
      if (hits.length) aliasHits.push(hits);
    }
  }

  const fused = new Map<number, Candidate>();
  for (const hits of [vectorHits, ftsHits, ...aliasHits]) {
    hits.forEach((locator, rank) => {
      const entry = fused.get(locator.chunkId) ?? { locator, rrf: 0 };
      entry.rrf += 1 / (60 + rank + 1);
      fused.set(locator.chunkId, entry);
    });
  }
  let candidates: Candidate[] = [...fused.values()].sort((a, b) => b.rrf - a.rrf).slice(0, candidateK);

  if (deps.rerank && candidates.length > 1) {
    const ranked = await deps.rerank(query, candidates.map((c) => c.locator.text));
    candidates = ranked.map(({ index, score }) => ({
      locator: { ...candidates[index].locator, score },
      rrf: candidates[index].rrf,
    }));
  }

  const totalCandidates = candidates.length;
  const uniqueFileCount = new Set(candidates.map((c) => c.locator.file)).size;
  const lineSpread =
    totalCandidates > 0 &&
    Math.max(...candidates.map((c) => c.locator.startLine)) > Math.min(...candidates.map((c) => c.locator.startLine));
  // 位置分桶：分布提示与单文件均衡共用同一份桶
  const buckets =
    totalCandidates > topK && lineSpread
      ? positionBuckets(candidates.map((c) => c.locator), positionBucketCount(totalCandidates))
      : null;

  let selected: SourceLocator[] = [];
  if (uniqueFileCount > 1) {
    const cap = options.maxPerFile ?? Math.max(3, Math.ceil(topK / 2));
    const perFile = new Map<string, number>();
    const overflow: SourceLocator[] = [];
    for (const { locator } of candidates) {
      if (selected.length >= topK) break;
      const used = perFile.get(locator.file) ?? 0;
      if (used < cap) {
        perFile.set(locator.file, used + 1);
        selected.push(locator);
      } else {
        overflow.push(locator);
      }
    }
    for (const locator of overflow) {
      if (selected.length >= topK) break;
      selected.push(locator);
    }
  } else if (buckets && options.diversity !== false) {
    // 单文件长文：位置分桶轮询，命中覆盖前/中/后段而非全挤在开头
    selected = pickRoundRobin(buckets, topK);
  } else {
    selected = candidates.slice(0, topK).map((c) => c.locator);
  }

  const distribution = buckets
    ? `命中分布: ${buckets.map((b) => `L${b.startLine}-L${b.endLine}(${b.items.length})`).join(" | ")}`
    : "";

  const radius = options.neighborRadius ?? 0;
  let finalList: SourceLocator[];
  if (radius <= 0) {
    finalList = selected;
  } else {
    const byChunkId = new Map<number, SourceLocator>();
    for (const hit of selected) {
      byChunkId.set(hit.chunkId, hit);
    }
    for (const hit of selected) {
      for (const neighbor of deps.kb.readChunk(scope, hit.chunkId, radius)) {
        if (!byChunkId.has(neighbor.chunkId)) {
          byChunkId.set(neighbor.chunkId, neighbor);
        }
      }
    }
    finalList = [...byChunkId.values()];
  }
  const sorted = options.sortBy === "relevance" && radius <= 0
    ? finalList.sort((a, b) =>
        (b.score ?? -Infinity) - (a.score ?? -Infinity)
        || a.file.localeCompare(b.file)
        || a.startLine - b.startLine
        || a.chunkId - b.chunkId,
      )
    : finalList.sort((a, b) =>
        a.file.localeCompare(b.file) || a.startLine - b.startLine || a.chunkId - b.chunkId,
      );
  return {
    locators: sorted,
    totalCandidates,
    distribution,
  };
}

// 兼容入口：只要定位列表，行为与 hybridSearchDetailed 完全一致。
export async function hybridSearch(
  deps: RetrieverDeps,
  scope: Scope,
  query: string,
  options: SearchOptions = {},
): Promise<SourceLocator[]> {
  const { locators } = await hybridSearchDetailed(deps, scope, query, options);
  return locators;
}
