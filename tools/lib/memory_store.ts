import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { resolvePluginDataDir } from "./plugin_paths.ts";

export interface MemoryEntry {
  topic: string;
  content: string;
  source: string;
  updated_at: number;
}

export interface SubagentMemoryOptions {
  dbPath?: string;
  env?: Record<string, string | undefined>;
  now?: () => number;
}

const MAX_CONTENT_CHARS = 2000;
const MAX_SUBAGENT_ENTRIES_PER_REPO = 50;

export function buildFtsQuery(raw: string): string {
  const matches = raw.match(/[\p{L}\p{N}_]{2,}/gu) ?? [];
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const tok of matches) {
    const low = tok.toLowerCase();
    if (seen.has(low)) continue;
    seen.add(low);
    unique.push(`"${low}"`);
    if (unique.length >= 8) break;
  }
  return unique.join(" OR ");
}

export class SubagentMemoryStore {
  private readonly db: Database;
  private readonly now: () => number;
  readonly dbPath: string;

  constructor(opts?: SubagentMemoryOptions) {
    const env = opts?.env ?? process.env;
    this.now = opts?.now ?? Date.now;
    this.dbPath =
      opts?.dbPath ??
      path.join(resolvePluginDataDir(import.meta.dir, env), "memory.db");

    if (this.dbPath !== ":memory:") {
      mkdirSync(path.dirname(this.dbPath), { recursive: true });
    }
    this.db = new Database(this.dbPath);
    if (this.dbPath !== ":memory:") {
      this.db.run("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
    }

    this.db.run(`
      CREATE TABLE IF NOT EXISTS memories (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        repo_path TEXT NOT NULL,
        topic TEXT NOT NULL,
        content TEXT NOT NULL,
        source TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE(repo_path, topic)
      );
      CREATE INDEX IF NOT EXISTS idx_memories_repo_updated
        ON memories(repo_path, updated_at DESC);
      CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
        topic, content, content='memories', content_rowid='id'
      );
      CREATE TRIGGER IF NOT EXISTS memories_ai AFTER INSERT ON memories BEGIN
        INSERT INTO memories_fts(rowid, topic, content)
        VALUES (new.id, new.topic, new.content);
      END;
      CREATE TRIGGER IF NOT EXISTS memories_ad AFTER DELETE ON memories BEGIN
        INSERT INTO memories_fts(memories_fts, rowid, topic, content)
        VALUES ('delete', old.id, old.topic, old.content);
      END;
      CREATE TRIGGER IF NOT EXISTS memories_au AFTER UPDATE ON memories BEGIN
        INSERT INTO memories_fts(memories_fts, rowid, topic, content)
        VALUES ('delete', old.id, old.topic, old.content);
        INSERT INTO memories_fts(rowid, topic, content)
        VALUES (new.id, new.topic, new.content);
      END;
    `);
  }

  save(input: {
    repoPath: string;
    topic: string;
    content: string;
    source?: string;
  }) {
    const repoPath = input.repoPath?.trim();
    const topic = input.topic?.trim();
    const rawContent = input.content?.trim();
    if (!repoPath) throw new Error("repoPath requerido.");
    if (!topic) throw new Error("topic requerido para guardar memoria.");
    if (!rawContent) throw new Error("content requerido para guardar memoria.");

    const content =
      rawContent.length > MAX_CONTENT_CHARS
        ? `${rawContent.slice(0, MAX_CONTENT_CHARS - 3)}...`
        : rawContent;
    const source = input.source?.trim() || "orchestrator";
    const ts = this.now();

    this.db
      .query(
        `INSERT INTO memories (repo_path, topic, content, source, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(repo_path, topic) DO UPDATE SET
           content = excluded.content,
           source = excluded.source,
           updated_at = excluded.updated_at`,
      )
      .run(repoPath, topic, content, source, ts);

    if (source === "subagent") {
      this.db
        .query(
          `DELETE FROM memories WHERE id IN (
             SELECT id FROM memories
             WHERE repo_path = ? AND source = 'subagent'
             ORDER BY updated_at DESC
             LIMIT -1 OFFSET ?
           )`,
        )
        .run(repoPath, MAX_SUBAGENT_ENTRIES_PER_REPO);
    }

    return { repo_path: repoPath, topic, saved: true, length: content.length };
  }

  search(input: {
    repoPath: string;
    query?: string;
    topic?: string;
    limit?: number;
  }): MemoryEntry[] {
    const repoPath = input.repoPath?.trim();
    if (!repoPath) return [];
    const limit = Math.max(1, Math.min(20, input.limit ?? 5));
    const results: MemoryEntry[] = [];
    const seen = new Set<string>();

    const add = (rows: MemoryEntry[]) => {
      for (const r of rows) {
        if (seen.has(r.topic)) continue;
        seen.add(r.topic);
        results.push(r);
        if (results.length >= limit) break;
      }
    };

    const exactTopic = input.topic?.trim();
    if (exactTopic) {
      const exact = this.db
        .query(
          `SELECT topic, content, source, updated_at
           FROM memories WHERE repo_path = ? AND topic = ? LIMIT 1`,
        )
        .all(repoPath, exactTopic) as MemoryEntry[];
      add(exact);
    }

    if (results.length < limit && input.query?.trim()) {
      const fts = buildFtsQuery(input.query);
      if (fts) {
        const hits = this.db
          .query(
            `SELECT m.topic, m.content, m.source, m.updated_at
             FROM memories_fts f
             JOIN memories m ON m.id = f.rowid
             WHERE memories_fts MATCH ? AND m.repo_path = ?
             ORDER BY bm25(memories_fts), m.updated_at DESC
             LIMIT ?`,
          )
          .all(fts, repoPath, limit) as MemoryEntry[];
        add(hits);
      }
    }

    if (results.length === 0 || !input.query?.trim()) {
      if (results.length < limit) {
        const recent = this.db
          .query(
            `SELECT topic, content, source, updated_at
             FROM memories WHERE repo_path = ?
             ORDER BY updated_at DESC LIMIT ?`,
          )
          .all(repoPath, limit) as MemoryEntry[];
        add(recent);
      }
    }

    return results.slice(0, limit);
  }

  buildContextBlock(input: {
    repoPath: string;
    task: string;
    topic?: string;
    maxChars?: number;
  }): string {
    const maxChars = input.maxChars ?? 1500;
    const entries = this.search({
      repoPath: input.repoPath,
      query: input.task,
      topic: input.topic,
      limit: 3,
    });
    if (entries.length === 0) return "";

    const header = "## Contexto compartido del repositorio (solo referencia)\n";
    const lines = entries.map((e) => `- [${e.topic}]: ${e.content}`);
    const full = header + lines.join("\n");
    return full.length > maxChars
      ? `${full.slice(0, Math.max(0, maxChars - 3))}...`
      : full;
  }

  clear(input: { repoPath: string; topic?: string }) {
    const repoPath = input.repoPath?.trim();
    if (!repoPath) throw new Error("repoPath requerido.");
    const topic = input.topic?.trim();
    const res = topic
      ? this.db
          .query("DELETE FROM memories WHERE repo_path = ? AND topic = ?")
          .run(repoPath, topic)
      : this.db.query("DELETE FROM memories WHERE repo_path = ?").run(repoPath);
    return { repo_path: repoPath, deleted: res.changes };
  }

  close(): void {
    this.db.close();
  }
}
