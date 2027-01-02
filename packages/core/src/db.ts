// SQLite 存储层薄封装：隔离 node:sqlite 仍在演进的 API。
// FTS5（bigram 预切分）+ 预归一化 Float32 BLOB 向量；白名单在 SQL 层先过滤。
import { DatabaseSync } from "node:sqlite";
import { toFtsText, toFtsQuery } from "./tokenizer.ts";
import { l2Normalize, vecToBlob, blobToVec, topKCosine } from "./vector-math.ts";
import { CHUNKER_VERSION, type Chunk } from "./chunker.ts";
import type { Scope, SourceLocator } from "./types.ts";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS notebooks (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  root_path TEXT NOT NULL,
  cloud_indexing_consent INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS files (
  id INTEGER PRIMARY KEY,
  notebook_id TEXT NOT NULL REFERENCES notebooks(id),
  rel_path TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  encoding TEXT NOT NULL,
  char_count INTEGER NOT NULL,
  is_ai_note INTEGER NOT NULL DEFAULT 0,
  summary TEXT,
  chunker_version INTEGER NOT NULL DEFAULT 1,
  indexed_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(notebook_id, rel_path)
);
CREATE TABLE IF NOT EXISTS chunks (
  id INTEGER PRIMARY KEY,
  file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  heading TEXT NOT NULL DEFAULT '',
  start_line INTEGER NOT NULL,
  end_line INTEGER NOT NULL,
  text TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chunks_file ON chunks(file_id, seq);
CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(body);
CREATE TABLE IF NOT EXISTS section_summaries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  section_index INTEGER NOT NULL,
  heading TEXT NOT NULL DEFAULT '',
  start_chunk_id INTEGER NOT NULL,
  start_line INTEGER NOT NULL,
  end_line INTEGER NOT NULL,
  chunk_count INTEGER NOT NULL,
  summary TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(file_id, section_index)
);
CREATE TABLE IF NOT EXISTS embeddings (
  chunk_id INTEGER NOT NULL REFERENCES chunks(id) ON DELETE CASCADE,
  profile_id TEXT NOT NULL,
  dim INTEGER NOT NULL,
  vector BLOB NOT NULL,
  PRIMARY KEY (chunk_id, profile_id)
);
CREATE TABLE IF NOT EXISTS conversations (
  id INTEGER PRIMARY KEY,
  notebook_id TEXT NOT NULL REFERENCES notebooks(id),
  title TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY,
  conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS citations (
  id INTEGER PRIMARY KEY,
  message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  display_no INTEGER NOT NULL,
  chunk_id INTEGER,
  file_rel_path TEXT NOT NULL,
  file_sha256 TEXT NOT NULL,
  heading TEXT NOT NULL DEFAULT '',
  start_line INTEGER NOT NULL,
  end_line INTEGER NOT NULL,
  quote_snapshot TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  notebook_id TEXT NOT NULL REFERENCES notebooks(id) ON DELETE CASCADE,
  template_key TEXT NOT NULL,
  title TEXT NOT NULL,
  prompt TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL,
  citations_json TEXT NOT NULL DEFAULT '[]',
  mode TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_reports_notebook ON reports(notebook_id, created_at DESC);
`;

export interface FileRecord {
  id: number; notebookId: string; relPath: string; sha256: string;
  encoding: string; charCount: number; isAiNote: boolean; summary: string | null;
  suggestedQuestions: string[];
}

export interface StoredCitation {
  displayNo: number;
  locator: SourceLocator;
}

export interface StoredMessage {
  id: number;
  role: "user" | "assistant";
  content: string;
  mode: string | null; // assistant 消息的生成模式 full-read / retrieval，旧数据为 null
  citations: StoredCitation[];
}

export interface ConversationRecord {
  id: number;
  notebookId: string;
  title: string;
  messages: StoredMessage[];
}

export interface StoredReport {
  id: number;
  notebookId: string;
  templateKey: string;
  title: string;
  prompt: string;
  content: string;
  citations: StoredCitation[];
  mode: string;
  createdAt: string;
}

export class KnowledgeBase {
  private db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
    this.db.exec(SCHEMA);
    const cols = this.db.prepare("PRAGMA table_info(files)").all() as { name: string }[];
    if (!cols.some((c) => c.name === "suggested_questions")) {
      this.db.exec("ALTER TABLE files ADD COLUMN suggested_questions TEXT");
    }
    if (!cols.some((c) => c.name === "chunker_version")) {
      this.db.exec("ALTER TABLE files ADD COLUMN chunker_version INTEGER NOT NULL DEFAULT 1");
    }
    const msgCols = this.db.prepare("PRAGMA table_info(messages)").all() as { name: string }[];
    if (!msgCols.some((c) => c.name === "mode")) {
      this.db.exec("ALTER TABLE messages ADD COLUMN mode TEXT");
    }
    const convCols = this.db.prepare("PRAGMA table_info(conversations)").all() as { name: string }[];
    if (!convCols.some((c) => c.name === "updated_at")) {
      this.db.exec("ALTER TABLE conversations ADD COLUMN updated_at TEXT");
    }
    try {
      this.db.exec("ALTER TABLE notebooks ADD COLUMN aliases_json TEXT NOT NULL DEFAULT '[]'");
    } catch { /* 重复列错误：列已存在时忽略 */ }
    try {
      this.db.exec("ALTER TABLE notebooks ADD COLUMN is_auto_named INTEGER NOT NULL DEFAULT 0");
    } catch { /* 重复列错误：列已存在时忽略 */ }
  }

  close(): void { this.db.close(); }

  assertFts5(): boolean {
    const rows = this.db.prepare("PRAGMA compile_options").all() as { compile_options: string }[];
    return rows.some((r) => r.compile_options === "ENABLE_FTS5");
  }

  findNotebookIdByRootPath(rootPath: string): string | null {
    const normalize = (p: string) => p.replace(/[\\/]+$/, "").toLowerCase();
    const target = normalize(rootPath);
    if (!target) return null;
    const rows = this.db.prepare("SELECT id, root_path FROM notebooks").all() as { id: string; root_path: string }[];
    const match = rows.find((r) => normalize(r.root_path) === target);
    return match ? match.id : null;
  }

  upsertNotebook(id: string, name: string, rootPath: string): void {
    const byId = this.db.prepare("SELECT id, name FROM notebooks WHERE id = ?").get(id) as { id: string; name: string } | undefined;
    if (byId) {
      const nameTaken = this.db.prepare("SELECT id FROM notebooks WHERE name = ? AND id != ?").get(name, id) as { id: string } | undefined;
      const finalName = nameTaken ? byId.name : name;
      this.db.prepare("UPDATE notebooks SET name = ?, root_path = ? WHERE id = ?").run(finalName, rootPath, id);
      return;
    }
    let finalName = name;
    const isTaken = (n: string) => Boolean(this.db.prepare("SELECT 1 FROM notebooks WHERE name = ?").get(n));
    if (isTaken(finalName)) {
      const suffix = id.slice(0, 6);
      finalName = `${name} (${suffix})`;
      let seq = 2;
      while (isTaken(finalName)) {
        finalName = `${name} (${suffix}-${seq++})`;
      }
    }
    this.db.prepare("INSERT INTO notebooks(id, name, root_path) VALUES (?, ?, ?)").run(id, finalName, rootPath);
  }

  listNotebooks(): {
    id: string; name: string; rootPath: string; cloudIndexingConsent: boolean;
    isAutoNamed: boolean;
    fileCount: number; chunkCount: number; embeddingCount: number;
  }[] {
    const rows = this.db.prepare(`
      SELECT n.id, n.name, n.root_path, n.cloud_indexing_consent, n.is_auto_named,
        (SELECT COUNT(*) FROM files f WHERE f.notebook_id = n.id) AS file_count,
        (SELECT COUNT(*) FROM chunks c JOIN files f ON f.id = c.file_id WHERE f.notebook_id = n.id) AS chunk_count,
        (SELECT COUNT(*) FROM embeddings e JOIN chunks c ON c.id = e.chunk_id JOIN files f ON f.id = c.file_id WHERE f.notebook_id = n.id) AS embedding_count
      FROM notebooks n ORDER BY n.created_at DESC
    `).all() as Record<string, unknown>[];
    return rows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      rootPath: String(r.root_path),
      cloudIndexingConsent: Number(r.cloud_indexing_consent) === 1,
      isAutoNamed: Number(r.is_auto_named) === 1,
      fileCount: Number(r.file_count),
      chunkCount: Number(r.chunk_count),
      embeddingCount: Number(r.embedding_count),
    }));
  }

  getStats(): {
    notebookCount: number; fileCount: number; chunkCount: number;
    embeddingCount: number; conversationCount: number; messageCount: number;
  } {
    const count = (sql: string) => Number((this.db.prepare(sql).get() as { n: number }).n);
    return {
      notebookCount: count("SELECT COUNT(*) AS n FROM notebooks"),
      fileCount: count("SELECT COUNT(*) AS n FROM files"),
      chunkCount: count("SELECT COUNT(*) AS n FROM chunks"),
      embeddingCount: count("SELECT COUNT(*) AS n FROM embeddings"),
      conversationCount: count("SELECT COUNT(*) AS n FROM conversations"),
      messageCount: count("SELECT COUNT(*) AS n FROM messages"),
    };
  }

  deleteConversation(conversationId: number): boolean {
    const info = this.db.prepare("DELETE FROM conversations WHERE id = ?").run(conversationId);
    return Number(info.changes) > 0;
  }

  getNotebook(notebookId: string): {
    id: string; name: string; rootPath: string; cloudIndexingConsent: boolean; isAutoNamed: boolean;
  } | null {
    const row = this.db.prepare(
      "SELECT id, name, root_path, cloud_indexing_consent, is_auto_named FROM notebooks WHERE id = ?",
    ).get(notebookId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      id: String(row.id),
      name: String(row.name),
      rootPath: String(row.root_path),
      cloudIndexingConsent: Number(row.cloud_indexing_consent) === 1,
      isAutoNamed: Number(row.is_auto_named) === 1,
    };
  }

  setNotebookAutoNamed(notebookId: string, isAutoNamed: boolean): void {
    this.db.prepare("UPDATE notebooks SET is_auto_named = ? WHERE id = ?").run(isAutoNamed ? 1 : 0, notebookId);
  }

  autoRenameNotebook(notebookId: string, candidateName: string): string | null {
    const trimmed = String(candidateName ?? "").trim();
    if (!trimmed) return null;
    const exists = this.db.prepare("SELECT id FROM notebooks WHERE id = ?").get(notebookId) as { id: string } | undefined;
    if (!exists) return null;
    let finalName = trimmed;
    const isTaken = (n: string) =>
      Boolean(this.db.prepare("SELECT 1 FROM notebooks WHERE name = ? AND id != ?").get(n, notebookId));
    if (isTaken(finalName)) {
      let seq = 2;
      while (isTaken(`${trimmed} (${seq})`)) seq++;
      finalName = `${trimmed} (${seq})`;
    }
    this.db.prepare("UPDATE notebooks SET name = ?, is_auto_named = 0 WHERE id = ?").run(finalName, notebookId);
    return finalName;
  }

  renameNotebook(notebookId: string, newName: string): string {
    const trimmed = String(newName ?? "").trim();
    if (!trimmed) throw new Error("笔记本名称不能为空。");
    const exists = this.db.prepare("SELECT id FROM notebooks WHERE id = ?").get(notebookId) as { id: string } | undefined;
    if (!exists) throw new Error("目标笔记本不存在。");
    const dup = this.db.prepare("SELECT id FROM notebooks WHERE name = ? AND id != ?").get(trimmed, notebookId) as { id: string } | undefined;
    if (dup) throw new Error(`已存在同名笔记本「${trimmed}」。`);
    this.db.prepare("UPDATE notebooks SET name = ?, is_auto_named = 0 WHERE id = ?").run(trimmed, notebookId);
    return trimmed;
  }

  deleteFile(notebookId: string, fileId: number): { relPath: string } | null {
    const row = this.db.prepare(
      "SELECT id, rel_path FROM files WHERE id = ? AND notebook_id = ?",
    ).get(fileId, notebookId) as { id: number; rel_path: string } | undefined;
    if (!row) return null;
    this.db.exec("BEGIN");
    try {
      const oldChunks = this.db.prepare("SELECT id FROM chunks WHERE file_id = ?").all(fileId) as { id: number }[];
      for (const { id } of oldChunks) this.db.prepare("DELETE FROM chunks_fts WHERE rowid = ?").run(id);
      this.db.prepare("DELETE FROM files WHERE id = ?").run(fileId);
      this.db.exec("COMMIT");
      return { relPath: String(row.rel_path) };
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  deleteNotebook(notebookId: string): { rootPath: string } | null {
    const row = this.db.prepare("SELECT id, root_path FROM notebooks WHERE id = ?").get(notebookId) as
      { id: string; root_path: string } | undefined;
    if (!row) return null;
    this.db.exec("BEGIN");
    try {
      const oldChunks = this.db.prepare(
        "SELECT c.id FROM chunks c JOIN files f ON f.id = c.file_id WHERE f.notebook_id = ?",
      ).all(notebookId) as { id: number }[];
      for (const { id } of oldChunks) this.db.prepare("DELETE FROM chunks_fts WHERE rowid = ?").run(id);
      this.db.prepare("DELETE FROM reports WHERE notebook_id = ?").run(notebookId);
      this.db.prepare("DELETE FROM conversations WHERE notebook_id = ?").run(notebookId);
      this.db.prepare("DELETE FROM files WHERE notebook_id = ?").run(notebookId);
      this.db.prepare("DELETE FROM notebooks WHERE id = ?").run(notebookId);
      this.db.exec("COMMIT");
      return { rootPath: String(row.root_path) };
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  setCloudIndexingConsent(notebookId: string, consent: boolean): void {
    this.db.prepare("UPDATE notebooks SET cloud_indexing_consent = ? WHERE id = ?").run(consent ? 1 : 0, notebookId);
  }

  cloudIndexingConsent(notebookId: string): boolean {
    const row = this.db.prepare("SELECT cloud_indexing_consent AS c FROM notebooks WHERE id = ?").get(notebookId) as { c: number } | undefined;
    return row?.c === 1;
  }

  // 写入/更新一个文件及其切片；内容哈希与切片器版本均未变时跳过，返回 null。
  indexFile(
    notebookId: string,
    relPath: string,
    sha256: string,
    encoding: string,
    chunks: Chunk[],
    isAiNote = false,
    chunkerVersion = CHUNKER_VERSION,
  ): number[] | null {
    const existing = this.db.prepare("SELECT id, sha256, chunker_version FROM files WHERE notebook_id = ? AND rel_path = ?").get(notebookId, relPath) as
      | { id: number; sha256: string; chunker_version: number }
      | undefined;
    if (existing && existing.sha256 === sha256 && Number(existing.chunker_version) === chunkerVersion) return null;
    const charCount = chunks.reduce((s, c) => s + c.text.length, 0);
    this.db.exec("BEGIN");
    try {
      let fileId: number;
      if (existing) {
        fileId = existing.id;
        const old = this.db.prepare("SELECT id FROM chunks WHERE file_id = ?").all(fileId) as { id: number }[];
        for (const { id } of old) this.db.prepare("DELETE FROM chunks_fts WHERE rowid = ?").run(id);
        this.db.prepare("DELETE FROM section_summaries WHERE file_id = ?").run(fileId);
        this.db.prepare("DELETE FROM chunks WHERE file_id = ?").run(fileId);
        if (existing.sha256 === sha256) {
          // 仅切片规则升级（内容未变）：保留已有文件摘要与推荐问题，仅更新切片与版本号
          this.db.prepare(
            "UPDATE files SET encoding = ?, char_count = ?, chunker_version = ?, indexed_at = datetime('now') WHERE id = ?",
          ).run(encoding, charCount, chunkerVersion, fileId);
        } else {
          this.db.prepare(
            "UPDATE files SET sha256 = ?, encoding = ?, char_count = ?, chunker_version = ?, summary = NULL, suggested_questions = NULL, indexed_at = datetime('now') WHERE id = ?",
          ).run(sha256, encoding, charCount, chunkerVersion, fileId);
        }
      } else {
        const info = this.db.prepare(
          "INSERT INTO files(notebook_id, rel_path, sha256, encoding, char_count, is_ai_note, chunker_version) VALUES (?, ?, ?, ?, ?, ?, ?)",
        ).run(notebookId, relPath, sha256, encoding, charCount, isAiNote ? 1 : 0, chunkerVersion);
        fileId = Number(info.lastInsertRowid);
      }
      const chunkIds: number[] = [];
      const insertChunk = this.db.prepare("INSERT INTO chunks(file_id, seq, heading, start_line, end_line, text) VALUES (?, ?, ?, ?, ?, ?)");
      const insertFts = this.db.prepare("INSERT INTO chunks_fts(rowid, body) VALUES (?, ?)");
      chunks.forEach((chunk, seq) => {
        const info = insertChunk.run(fileId, seq, chunk.heading, chunk.startLine, chunk.endLine, chunk.text);
        const chunkId = Number(info.lastInsertRowid);
        insertFts.run(chunkId, toFtsText(chunk.heading + " " + chunk.text));
        chunkIds.push(chunkId);
      });
      this.db.exec("COMMIT");
      return chunkIds;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  hasOutdatedChunkerFiles(notebookId: string, targetVersion = CHUNKER_VERSION): boolean {
    const row = this.db
      .prepare("SELECT 1 AS hit FROM files WHERE notebook_id = ? AND chunker_version < ? LIMIT 1")
      .get(notebookId, targetVersion) as { hit: number } | undefined;
    return Boolean(row);
  }

  missingEmbeddingChunks(notebookId: string, relPath: string, profileId: string): { chunkId: number; text: string }[] {
    return this.db.prepare(`
      SELECT c.id AS chunkId, c.text AS text
      FROM chunks c
      JOIN files f ON f.id = c.file_id
      LEFT JOIN embeddings e ON e.chunk_id = c.id AND e.profile_id = ?
      WHERE f.notebook_id = ? AND f.rel_path = ? AND e.chunk_id IS NULL
      ORDER BY c.seq
    `).all(profileId, notebookId, relPath) as { chunkId: number; text: string }[];
  }

  storeEmbeddings(profileId: string, entries: { chunkId: number; vector: Float32Array }[]): void {
    const stmt = this.db.prepare(
      "INSERT INTO embeddings(chunk_id, profile_id, dim, vector) VALUES (?, ?, ?, ?) ON CONFLICT(chunk_id, profile_id) DO UPDATE SET dim = excluded.dim, vector = excluded.vector",
    );
    this.db.exec("BEGIN");
    try {
      for (const e of entries) {
        const normalized = l2Normalize(e.vector);
        stmt.run(e.chunkId, profileId, normalized.length, vecToBlob(normalized));
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  listFiles(scope: Scope): FileRecord[] {
    const rows = this.db.prepare(
      "SELECT id, notebook_id, rel_path, sha256, encoding, char_count, is_ai_note, summary, suggested_questions FROM files WHERE notebook_id = ? ORDER BY rel_path",
    ).all(scope.notebookId) as Record<string, unknown>[];
    return rows
      .filter((r) => !scope.allowedFileIds || scope.allowedFileIds.includes(Number(r.id)))
      .map((r) => ({
        id: Number(r.id), notebookId: String(r.notebook_id), relPath: String(r.rel_path),
        sha256: String(r.sha256), encoding: String(r.encoding), charCount: Number(r.char_count),
        isAiNote: Number(r.is_ai_note) === 1, summary: (r.summary as string) ?? null,
        suggestedQuestions: r.suggested_questions ? JSON.parse(String(r.suggested_questions)) : [],
      }));
  }

  outline(scope: Scope, fileId?: number): { file: string; heading: string; startLine: number; chunkCount: number }[] {
    const files = this.listFiles(scope).filter((f) => fileId === undefined || f.id === fileId);
    const out: { file: string; heading: string; startLine: number; chunkCount: number }[] = [];
    const stmt = this.db.prepare(
      "SELECT heading, MIN(start_line) AS start_line, COUNT(*) AS n FROM chunks WHERE file_id = ? GROUP BY heading ORDER BY MIN(seq)",
    );
    for (const f of files) {
      for (const r of stmt.all(f.id) as Record<string, unknown>[]) {
        out.push({ file: f.relPath, heading: String(r.heading), startLine: Number(r.start_line), chunkCount: Number(r.n) });
      }
    }
    return out;
  }

  // 只读辅助：按文件返回全部切片（seq 升序），用于无标题长文本生成虚拟导航锚点。
  listFileChunks(scope: Scope, fileId: number): SourceLocator[] {
    if (!this.listFiles(scope).some((f) => f.id === fileId)) return [];
    const rows = this.db.prepare("SELECT id FROM chunks WHERE file_id = ? ORDER BY seq").all(fileId) as { id: number }[];
    return rows.map((r) => this.locator(r.id)).filter((x): x is SourceLocator => x !== null);
  }

  // 按 seq 升序返回 scope 内指定文件的全部切片，供章节切分使用。
  listFileChunksOrdered(scope: Scope, fileId: number): SourceLocator[] {
    if (!this.scopeFileIds(scope).includes(fileId)) return [];
    const rows = this.db.prepare("SELECT id FROM chunks WHERE file_id = ? ORDER BY seq").all(fileId) as { id: number }[];
    return rows.map((r) => this.locator(r.id)).filter((x): x is SourceLocator => x !== null);
  }

  replaceSectionSummaries(
    fileId: number,
    sections: {
      sectionIndex: number; heading: string; startChunkId: number;
      startLine: number; endLine: number; chunkCount: number; summary: string;
    }[],
  ): void {
    this.db.exec("BEGIN");
    try {
      this.db.prepare("DELETE FROM section_summaries WHERE file_id = ?").run(fileId);
      const stmt = this.db.prepare(
        `INSERT INTO section_summaries
         (file_id, section_index, heading, start_chunk_id, start_line, end_line, chunk_count, summary, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const now = Date.now();
      for (const s of sections) {
        stmt.run(
          fileId, s.sectionIndex, s.heading, s.startChunkId,
          s.startLine, s.endLine, s.chunkCount, s.summary, now,
        );
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  listSectionSummaries(scope: Scope, fileId?: number): {
    fileId: number; file: string; sectionIndex: number; heading: string;
    startChunkId: number; startLine: number; endLine: number; chunkCount: number; summary: string;
  }[] {
    const ids = this.scopeFileIds(scope).filter((id) => fileId === undefined || id === fileId);
    if (!ids.length) return [];
    const placeholders = ids.map(() => "?").join(",");
    const rows = this.db.prepare(
      `SELECT ss.file_id, f.rel_path, ss.section_index, ss.heading, ss.start_chunk_id,
              ss.start_line, ss.end_line, ss.chunk_count, ss.summary
       FROM section_summaries ss JOIN files f ON f.id = ss.file_id
       WHERE ss.file_id IN (${placeholders})
       ORDER BY f.rel_path, ss.section_index`,
    ).all(...ids) as Record<string, unknown>[];
    return rows.map((r) => ({
      fileId: Number(r.file_id),
      file: String(r.rel_path),
      sectionIndex: Number(r.section_index),
      heading: String(r.heading),
      startChunkId: Number(r.start_chunk_id),
      startLine: Number(r.start_line),
      endLine: Number(r.end_line),
      chunkCount: Number(r.chunk_count),
      summary: String(r.summary),
    }));
  }

  updateSectionSummary(scope: Scope, fileId: number, sectionIndex: number, summary: string): boolean {
    if (!this.scopeFileIds(scope).includes(fileId)) return false;
    const text = String(summary ?? "").replace(/\s+/g, " ").trim();
    const info = this.db.prepare(
      "UPDATE section_summaries SET summary = ?, updated_at = ? WHERE file_id = ? AND section_index = ?",
    ).run(text || "(无摘要)", Date.now(), fileId, sectionIndex);
    return Number(info.changes) > 0;
  }

  // 全书多词精确字面扫描（受 scope 严格约束，不走 Top-K 截断）：
  // 统计每个词在全书的命中行数，并返回按文件与行号排序的紧凑命中摘要列表。
  grepChunks(
    scope: Scope,
    terms: string[],
    limit = 40,
  ): {
    termCounts: Record<string, number>;
    totalMatchedChunks: number;
    hits: {
      chunkId: number;
      file: string;
      heading: string;
      startLine: number;
      endLine: number;
      matchedTerms: string[];
      preview: string;
    }[];
  } {
    const cleanTerms = [...new Set((terms ?? []).map((t) => String(t ?? "").trim()).filter(Boolean))].slice(0, 12);
    const termCounts: Record<string, number> = Object.fromEntries(cleanTerms.map((t) => [t, 0]));
    if (!cleanTerms.length) return { termCounts, totalMatchedChunks: 0, hits: [] };
    const fileIds = this.scopeFileIds(scope);
    if (!fileIds.length) return { termCounts, totalMatchedChunks: 0, hits: [] };

    const lowerTerms = cleanTerms.map((t) => t.toLowerCase());
    const cap = Math.min(Math.max(Number(limit) || 40, 1), 80);
    const placeholders = fileIds.map(() => "?").join(",");
    const rows = this.db.prepare(
      `SELECT c.id, c.heading, c.start_line, c.end_line, c.text, f.rel_path
       FROM chunks c JOIN files f ON f.id = c.file_id
       WHERE c.file_id IN (${placeholders})
       ORDER BY f.rel_path, c.seq`,
    ).all(...fileIds) as Record<string, unknown>[];

    let totalMatchedChunks = 0;
    const hits: {
      chunkId: number;
      file: string;
      heading: string;
      startLine: number;
      endLine: number;
      matchedTerms: string[];
      preview: string;
    }[] = [];

    for (const r of rows) {
      const text = String(r.text ?? "");
      const low = text.toLowerCase();
      const matchedTerms: string[] = [];
      for (let i = 0; i < cleanTerms.length; i++) {
        if (low.includes(lowerTerms[i])) matchedTerms.push(cleanTerms[i]);
      }
      if (!matchedTerms.length) continue;
      totalMatchedChunks += 1;

      const lines = text.split("\n");
      const previews: string[] = [];
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) continue;
        const lineLow = line.toLowerCase();
        let lineHit = false;
        for (let i = 0; i < cleanTerms.length; i++) {
          if (lineLow.includes(lowerTerms[i])) {
            termCounts[cleanTerms[i]] += 1;
            lineHit = true;
          }
        }
        if (lineHit && previews.length < 2) {
          previews.push(line.length > 110 ? `${line.slice(0, 110)}…` : line);
        }
      }

      if (hits.length < cap) {
        hits.push({
          chunkId: Number(r.id),
          file: String(r.rel_path),
          heading: String(r.heading ?? ""),
          startLine: Number(r.start_line),
          endLine: Number(r.end_line),
          matchedTerms,
          preview: previews.join(" / "),
        });
      }
    }
    return { termCounts, totalMatchedChunks, hits };
  }

  getNotebookAliases(notebookId: string): string[][] {
    const row = this.db.prepare("SELECT aliases_json FROM notebooks WHERE id = ?").get(notebookId) as
      { aliases_json: string } | undefined;
    if (!row?.aliases_json) return [];
    try {
      const parsed = JSON.parse(row.aliases_json) as unknown;
      if (!Array.isArray(parsed)) return [];
      const groups: string[][] = [];
      for (const rawGroup of parsed) {
        if (!Array.isArray(rawGroup)) continue;
        const seen = new Set<string>();
        const cleaned: string[] = [];
        for (const item of rawGroup) {
          if (typeof item !== "string") continue;
          const term = item.trim();
          if (!term || seen.has(term)) continue;
          seen.add(term);
          cleaned.push(term);
        }
        if (cleaned.length >= 2) groups.push(cleaned);
      }
      return groups;
    } catch {
      return [];
    }
  }

  setNotebookAliases(notebookId: string, groups: string[][]): void {
    const normalized: string[][] = [];
    for (const group of groups) {
      if (!Array.isArray(group)) continue;
      const seen = new Set<string>();
      const cleaned: string[] = [];
      for (const item of group) {
        if (typeof item !== "string") continue;
        const term = item.trim();
        if (!term || seen.has(term)) continue;
        seen.add(term);
        cleaned.push(term);
      }
      if (cleaned.length >= 2) normalized.push(cleaned);
    }
    this.db.prepare("UPDATE notebooks SET aliases_json = ? WHERE id = ?")
      .run(JSON.stringify(normalized), notebookId);
  }

  // 只读辅助：文件在 scope 内时返回全部切片的导航元数据（行号 + 首行预览），
  // 供无标题长文生成虚拟导航锚点使用；scope 外文件返回 null。
  chunkDigest(scope: Scope, fileId: number): { chunkId: number; startLine: number; endLine: number; preview: string }[] | null {
    if (!this.listFiles(scope).some((f) => f.id === fileId)) return null;
    const rows = this.db.prepare(
      "SELECT id, start_line, end_line, substr(text, 1, 120) AS head FROM chunks WHERE file_id = ? ORDER BY seq",
    ).all(fileId) as Record<string, unknown>[];
    return rows.map((r) => ({
      chunkId: Number(r.id),
      startLine: Number(r.start_line),
      endLine: Number(r.end_line),
      preview: String(r.head).split("\n")[0].slice(0, 30),
    }));
  }

  private scopeFileIds(scope: Scope): number[] {
    return this.listFiles(scope).map((f) => f.id);
  }

  private locator(chunkId: number, score?: number): SourceLocator | null {
    const r = this.db.prepare(
      `SELECT c.id, c.heading, c.start_line, c.end_line, c.text, f.notebook_id, f.rel_path, f.sha256
       FROM chunks c JOIN files f ON f.id = c.file_id WHERE c.id = ?`,
    ).get(chunkId) as Record<string, unknown> | undefined;
    if (!r) return null;
    return {
      chunkId: Number(r.id), notebookId: String(r.notebook_id), file: String(r.rel_path),
      fileSha256: String(r.sha256), heading: String(r.heading),
      startLine: Number(r.start_line), endLine: Number(r.end_line), text: String(r.text), score,
    };
  }

  ftsSearch(scope: Scope, query: string, k: number): SourceLocator[] {
    const fileIds = this.scopeFileIds(scope);
    if (!fileIds.length) return [];
    const ftsQuery = toFtsQuery(query);
    if (!ftsQuery) return [];
    const placeholders = fileIds.map(() => "?").join(",");
    const rows = this.db.prepare(
      `SELECT chunks_fts.rowid AS chunk_id, bm25(chunks_fts) AS score
       FROM chunks_fts JOIN chunks c ON c.id = chunks_fts.rowid
       WHERE chunks_fts MATCH ? AND c.file_id IN (${placeholders})
       ORDER BY bm25(chunks_fts) LIMIT ?`,
    ).all(ftsQuery, ...fileIds, k) as Record<string, unknown>[];
    return rows.map((r) => this.locator(Number(r.chunk_id), Number(r.score))).filter((x): x is SourceLocator => x !== null);
  }

  vectorSearch(scope: Scope, profileId: string, queryVector: Float32Array, k: number): SourceLocator[] {
    const fileIds = this.scopeFileIds(scope);
    if (!fileIds.length) return [];
    const placeholders = fileIds.map(() => "?").join(",");
    const rows = this.db.prepare(
      `SELECT e.chunk_id, e.dim, e.vector FROM embeddings e
       JOIN chunks c ON c.id = e.chunk_id
       WHERE e.profile_id = ? AND c.file_id IN (${placeholders})`,
    ).all(profileId, ...fileIds) as Record<string, unknown>[];
    if (!rows.length) return [];
    const dim = queryVector.length;
    const validRows = rows.filter((r) => Number(r.dim) === dim);
    if (!validRows.length) return [];
    const matrix = new Float32Array(validRows.length * dim);
    validRows.forEach((r, i) => matrix.set(blobToVec(r.vector as Buffer), i * dim));
    return topKCosine(matrix, validRows.length, dim, queryVector, Math.min(k, validRows.length))
      .map(({ index, score }) => this.locator(Number(validRows[index].chunk_id), score))
      .filter((x): x is SourceLocator => x !== null);
  }

  setInsight(fileId: number, summary: string, suggestedQuestions: string[]): void {
    this.db.prepare("UPDATE files SET summary = ?, suggested_questions = ? WHERE id = ?")
      .run(summary, JSON.stringify(suggestedQuestions), fileId);
  }

  // 摘要生成用的文本采样：取文件切片拼接，截断到上限，避免整本小说塞进提示词。
  fileTextSample(fileId: number, maxChars = 12000): string {
    const rows = this.db.prepare("SELECT heading, text FROM chunks WHERE file_id = ? ORDER BY seq").all(fileId) as Record<string, unknown>[];
    let out = "";
    for (const r of rows) {
      const piece = (r.heading ? `# ${r.heading}\n` : "") + String(r.text) + "\n\n";
      if (out.length + piece.length > maxChars) break;
      out += piece;
    }
    return out;
  }

  readChunk(scope: Scope, chunkId: number, neighborRadius = 0): SourceLocator[] {
    const fileIds = new Set(this.scopeFileIds(scope));
    const center = this.db.prepare("SELECT file_id, seq FROM chunks WHERE id = ?").get(chunkId) as { file_id: number; seq: number } | undefined;
    if (!center || !fileIds.has(center.file_id)) return [];
    const rows = this.db.prepare(
      "SELECT id FROM chunks WHERE file_id = ? AND seq BETWEEN ? AND ? ORDER BY seq",
    ).all(center.file_id, center.seq - neighborRadius, center.seq + neighborRadius) as { id: number }[];
    return rows.map((r) => this.locator(r.id)).filter((x): x is SourceLocator => x !== null);
  }

  // scope 内全部切片（全文直读的引用单位），按文件、seq 排序。
  listChunks(scope: Scope): SourceLocator[] {
    const fileIds = this.scopeFileIds(scope);
    if (!fileIds.length) return [];
    const placeholders = fileIds.map(() => "?").join(",");
    const rows = this.db.prepare(
      `SELECT c.id FROM chunks c JOIN files f ON f.id = c.file_id
       WHERE c.file_id IN (${placeholders}) ORDER BY f.rel_path, c.seq`,
    ).all(...fileIds) as { id: number }[];
    return rows.map((r) => this.locator(r.id)).filter((x): x is SourceLocator => x !== null);
  }

  // ---- 对话持久化：conversations / messages / citations ----
  // 引用存快照（quote + 文件 + 行号 + sha），文件改版或 chunk 被删后仍可还原当时依据。

  createConversation(notebookId: string, title = ""): number {
    const info = this.db.prepare(
      "INSERT INTO conversations(notebook_id, title, updated_at) VALUES (?, ?, datetime('now'))",
    ).run(notebookId, title);
    return Number(info.lastInsertRowid);
  }

  listConversations(notebookId: string): { id: number; title: string; messageCount: number }[] {
    const rows = this.db.prepare(
      `SELECT c.id, c.title, COUNT(m.id) AS n FROM conversations c
       LEFT JOIN messages m ON m.conversation_id = c.id
       WHERE c.notebook_id = ? GROUP BY c.id
       ORDER BY COALESCE(c.updated_at, c.created_at) DESC, c.id DESC`,
    ).all(notebookId) as Record<string, unknown>[];
    return rows.map((r) => ({ id: Number(r.id), title: String(r.title), messageCount: Number(r.n) }));
  }

  latestConversationId(notebookId: string): number | null {
    const row = this.db.prepare(
      `SELECT id FROM conversations WHERE notebook_id = ?
       ORDER BY COALESCE(updated_at, created_at) DESC, id DESC LIMIT 1`,
    ).get(notebookId) as { id: number } | undefined;
    return row ? Number(row.id) : null;
  }

  // 一轮问答原子落库：user + assistant 消息，assistant 的引用快照随行写入。
  appendExchange(
    conversationId: number,
    question: string,
    answer: string,
    citations: StoredCitation[],
    mode: string,
  ): { userMessageId: number; assistantMessageId: number } {
    this.db.exec("BEGIN");
    try {
      const userInfo = this.db.prepare(
        "INSERT INTO messages(conversation_id, role, content) VALUES (?, 'user', ?)",
      ).run(conversationId, question);
      const asstInfo = this.db.prepare(
        "INSERT INTO messages(conversation_id, role, content, mode) VALUES (?, 'assistant', ?, ?)",
      ).run(conversationId, answer, mode);
      const assistantMessageId = Number(asstInfo.lastInsertRowid);
      const insertCitation = this.db.prepare(
        `INSERT INTO citations(message_id, display_no, chunk_id, file_rel_path, file_sha256, heading, start_line, end_line, quote_snapshot)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const { displayNo, locator } of citations) {
        insertCitation.run(
          assistantMessageId, displayNo, locator.chunkId, locator.file, locator.fileSha256,
          locator.heading, locator.startLine, locator.endLine, locator.text,
        );
      }
      this.db.prepare(
        `UPDATE conversations SET updated_at = datetime('now'),
           title = CASE WHEN title = '' THEN ? ELSE title END WHERE id = ?`,
      ).run(question.slice(0, 60), conversationId);
      this.db.exec("COMMIT");
      return { userMessageId: Number(userInfo.lastInsertRowid), assistantMessageId };
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  getConversation(conversationId: number): ConversationRecord | null {
    const conv = this.db.prepare(
      "SELECT id, notebook_id, title FROM conversations WHERE id = ?",
    ).get(conversationId) as Record<string, unknown> | undefined;
    if (!conv) return null;
    const notebookId = String(conv.notebook_id);
    const msgRows = this.db.prepare(
      "SELECT id, role, content, mode FROM messages WHERE conversation_id = ? ORDER BY id",
    ).all(conversationId) as Record<string, unknown>[];
    const citStmt = this.db.prepare(
      `SELECT display_no, chunk_id, file_rel_path, file_sha256, heading, start_line, end_line, quote_snapshot
       FROM citations WHERE message_id = ? ORDER BY display_no`,
    );
    const messages: StoredMessage[] = msgRows.map((m) => ({
      id: Number(m.id),
      role: String(m.role) === "assistant" ? "assistant" : "user",
      content: String(m.content),
      mode: (m.mode as string) ?? null,
      citations: (citStmt.all(Number(m.id)) as Record<string, unknown>[]).map((c) => ({
        displayNo: Number(c.display_no),
        locator: {
          chunkId: c.chunk_id === null ? -1 : Number(c.chunk_id),
          notebookId,
          file: String(c.file_rel_path),
          fileSha256: String(c.file_sha256),
          heading: String(c.heading),
          startLine: Number(c.start_line),
          endLine: Number(c.end_line),
          text: String(c.quote_snapshot),
        },
      })),
    }));
    return { id: Number(conv.id), notebookId, title: String(conv.title), messages };
  }

  // ---- 报告模式持久化：reports ----

  createReport(params: {
    notebookId: string;
    templateKey: string;
    title: string;
    prompt?: string;
    content: string;
    citations: StoredCitation[];
    mode: string;
  }): StoredReport {
    const info = this.db.prepare(
      `INSERT INTO reports(notebook_id, template_key, title, prompt, content, citations_json, mode)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      params.notebookId,
      params.templateKey,
      params.title,
      params.prompt ?? "",
      params.content,
      JSON.stringify(params.citations ?? []),
      params.mode ?? "",
    );
    return this.getReport(Number(info.lastInsertRowid))!;
  }

  listReports(notebookId: string): StoredReport[] {
    const rows = this.db.prepare(
      `SELECT id, notebook_id, template_key, title, prompt, content, citations_json, mode, created_at
       FROM reports WHERE notebook_id = ? ORDER BY created_at DESC, id DESC`,
    ).all(notebookId) as Record<string, unknown>[];
    return rows.map((r) => this.mapReportRow(r));
  }

  getReport(reportId: number): StoredReport | null {
    const row = this.db.prepare(
      `SELECT id, notebook_id, template_key, title, prompt, content, citations_json, mode, created_at
       FROM reports WHERE id = ?`,
    ).get(reportId) as Record<string, unknown> | undefined;
    return row ? this.mapReportRow(row) : null;
  }

  deleteReport(reportId: number): boolean {
    const info = this.db.prepare("DELETE FROM reports WHERE id = ?").run(reportId);
    return Number(info.changes) > 0;
  }

  private mapReportRow(r: Record<string, unknown>): StoredReport {
    let citations: StoredCitation[] = [];
    try {
      const parsed = JSON.parse(String(r.citations_json ?? "[]"));
      if (Array.isArray(parsed)) citations = parsed as StoredCitation[];
    } catch { /* ignore */ }
    return {
      id: Number(r.id),
      notebookId: String(r.notebook_id),
      templateKey: String(r.template_key),
      title: String(r.title),
      prompt: String(r.prompt ?? ""),
      content: String(r.content),
      citations,
      mode: String(r.mode ?? ""),
      createdAt: String(r.created_at ?? ""),
    };
  }
}
