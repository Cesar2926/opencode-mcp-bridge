import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import path from "node:path";

export type TelemetryRunStatus = "ok" | "failed" | "rate_limited" | "timed_out";

export interface ModelTelemetryStats {
  totalRuns: number;
  okRuns: number;
  failedRuns: number;
  rateLimitedRuns: number;
  timedOutRuns: number;
  successRate: number;
  avgDurationMs: number;
  healthy: boolean;
}

export interface ModelTelemetryStoreOptions {
  dbPath?: string;
  env?: Record<string, string | undefined>;
  now?: () => number;
  maxRows?: number;
  windowMs?: number;
}

export interface TelemetryStatsOptions {
  minRuns?: number;
  minSuccessRate?: number;
  windowMs?: number;
}

const DEFAULT_MAX_ROWS = 500;
const DEFAULT_MIN_RUNS = 3;
const DEFAULT_MIN_SUCCESS_RATE = 0.6;
const DEFAULT_WINDOW_MS = 24 * 3_600_000;

interface RunRow {
  model: string;
  status: string;
  duration_ms: number;
}

interface ModelAccumulator {
  total: number;
  ok: number;
  failed: number;
  rateLimited: number;
  timedOut: number;
  durationSum: number;
}

export class ModelTelemetryStore {
  private readonly db: Database;
  private readonly now: () => number;
  private readonly maxRows: number;
  private readonly windowMs: number;
  readonly dbPath: string;

  constructor(opts?: ModelTelemetryStoreOptions) {
    const env = opts?.env ?? process.env;
    this.now = opts?.now ?? Date.now;
    this.maxRows = opts?.maxRows ?? DEFAULT_MAX_ROWS;
    this.windowMs = opts?.windowMs ?? DEFAULT_WINDOW_MS;
    this.dbPath =
      opts?.dbPath ??
      path.join(
        env.PLUGIN_DATA || path.resolve(import.meta.dir, "..", "..", ".cache"),
        "telemetry.db",
      );

    if (this.dbPath !== ":memory:") {
      mkdirSync(path.dirname(this.dbPath), { recursive: true });
    }
    this.db = new Database(this.dbPath);
    if (this.dbPath !== ":memory:") {
      this.db.run("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
    }

    this.db.run(`
      CREATE TABLE IF NOT EXISTS model_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        model TEXT NOT NULL,
        tier TEXT NOT NULL,
        status TEXT NOT NULL,
        duration_ms INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_model_runs_created_at
        ON model_runs(created_at DESC);
    `);
  }

  recordRun(input: {
    model: string;
    tier: string;
    status: TelemetryRunStatus;
    durationMs: number;
  }): void {
    const durationMs = Number.isFinite(input.durationMs)
      ? Math.max(0, Math.round(input.durationMs))
      : 0;
    this.db
      .query(
        `INSERT INTO model_runs (model, tier, status, duration_ms, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        input.model,
        input.tier,
        input.status,
        durationMs,
        this.now(),
      );
    this.enforceRetention();
  }

  private enforceRetention(): void {
    if (this.maxRows <= 0) {
      this.db.query("DELETE FROM model_runs").run();
      return;
    }
    this.db
      .query(
        `DELETE FROM model_runs WHERE id IN (
           SELECT id FROM model_runs
           ORDER BY created_at DESC, id DESC
           LIMIT -1 OFFSET ?
         )`,
      )
      .run(this.maxRows);
  }

  getModelStats(opts?: TelemetryStatsOptions): Record<string, ModelTelemetryStats> {
    const minRuns = opts?.minRuns ?? DEFAULT_MIN_RUNS;
    const minSuccessRate = opts?.minSuccessRate ?? DEFAULT_MIN_SUCCESS_RATE;
    const windowMs = opts?.windowMs ?? this.windowMs;

    const rows =
      Number.isFinite(windowMs) && windowMs > 0
        ? (this.db
            .query(
              "SELECT model, status, duration_ms FROM model_runs WHERE created_at >= ?",
            )
            .all(this.now() - windowMs) as RunRow[])
        : (this.db
            .query("SELECT model, status, duration_ms FROM model_runs")
            .all() as RunRow[]);

    const acc = new Map<string, ModelAccumulator>();
    for (const row of rows) {
      let entry = acc.get(row.model);
      if (!entry) {
        entry = { total: 0, ok: 0, failed: 0, rateLimited: 0, timedOut: 0, durationSum: 0 };
        acc.set(row.model, entry);
      }
      entry.total++;
      entry.durationSum += row.duration_ms;
      if (row.status === "ok") entry.ok++;
      else if (row.status === "failed") entry.failed++;
      else if (row.status === "rate_limited") entry.rateLimited++;
      else if (row.status === "timed_out") entry.timedOut++;
    }

    const result: Record<string, ModelTelemetryStats> = {};
    for (const [model, a] of acc.entries()) {
      const successRate =
        a.total > 0 ? Math.round((a.ok / a.total) * 10_000) / 10_000 : 0;
      result[model] = {
        totalRuns: a.total,
        okRuns: a.ok,
        failedRuns: a.failed,
        rateLimitedRuns: a.rateLimited,
        timedOutRuns: a.timedOut,
        successRate,
        avgDurationMs: a.total > 0 ? Math.round(a.durationSum / a.total) : 0,
        healthy: a.total < minRuns ? true : successRate >= minSuccessRate,
      };
    }
    return result;
  }

  isHealthy(model: string, opts?: TelemetryStatsOptions): boolean {
    const stats = this.getModelStats(opts)[model];
    return stats ? stats.healthy : true;
  }

  orderByHealth(
    models: readonly string[],
    opts?: TelemetryStatsOptions,
  ): string[] {
    const stats = this.getModelStats(opts);
    const healthy: string[] = [];
    const degraded: string[] = [];
    for (const model of models) {
      (stats[model]?.healthy ?? true ? healthy : degraded).push(model);
    }
    return [...healthy, ...degraded];
  }

  clear(): { deleted: number } {
    const res = this.db.query("DELETE FROM model_runs").run();
    return { deleted: res.changes };
  }

  close(): void {
    this.db.close();
  }
}
