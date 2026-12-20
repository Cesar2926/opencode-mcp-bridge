import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { resolvePluginDataDir } from "./plugin_paths.ts";

export type TelemetryRunStatus = "ok" | "failed" | "rate_limited" | "timed_out";
export type AgentDailyRunStatus = TelemetryRunStatus | "max_steps";

export interface AgentDailyStatsInput {
  agent: string;
  model: string;
  status: AgentDailyRunStatus;
  steps: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  costUsd: number;
}

export interface AgentTelemetryStats {
  runs: number;
  okRuns: number;
  maxStepsRuns: number;
  failedRuns: number;
  rateLimitedRuns: number;
  timedOutRuns: number;
  avgSteps: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  totalCostUsd: number;
  models: Record<string, { runs: number; okRuns: number; totalCostUsd: number }>;
}

export interface AgentModelPerformance {
  model: string;
  runs: number;
  okRuns: number;
  maxStepsRuns: number;
  failedRuns: number;
  rateLimitedRuns: number;
  timedOutRuns: number;
  avgSteps: number;
  totalCostUsd: number;
}

export interface OrchestratorOverheadStatsInput {
  agent: string;
  model: string;
  taskChars: number;
  spawnResponseChars: number;
  resultResponseChars: number;
  applyResponseChars: number;
  diffPreviewChars: number;
  polls: number;
  estimatedTokens: number;
}

export interface OrchestratorTelemetryStats {
  runs: number;
  taskChars: number;
  spawnResponseChars: number;
  resultResponseChars: number;
  applyResponseChars: number;
  diffPreviewChars: number;
  polls: number;
  estimatedTokens: number;
  avgEstimatedTokens: number;
  models: Record<string, { runs: number; estimatedTokens: number }>;
}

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
  halfLifeMs?: number;
}

export interface TelemetryStatsOptions {
  minRuns?: number;
  minSuccessRate?: number;
  windowMs?: number;
  halfLifeMs?: number;
}

const DEFAULT_MAX_ROWS = 500;
const DEFAULT_MIN_RUNS = 3;
const DEFAULT_MIN_SUCCESS_RATE = 0.6;
const DEFAULT_WINDOW_MS = 24 * 3_600_000;
const DEFAULT_HALF_LIFE_MS = 6 * 3_600_000;
const AGENT_RETENTION_DAYS = 90;
const MS_PER_DAY = 86_400_000;

function formatUtcDateBucket(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function sanitizeNonNegInt(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0;
}

function sanitizeNonNegFloat(value: number): number {
  return Number.isFinite(value) ? Math.max(0, value) : 0;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function round6(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

interface RunRow {
  model: string;
  status: string;
  duration_ms: number;
  created_at: number;
}

interface ModelAccumulator {
  total: number;
  ok: number;
  failed: number;
  rateLimited: number;
  timedOut: number;
  durationSum: number;
  weightedTotal: number;
  weightedOk: number;
}

export class ModelTelemetryStore {
  private readonly db: Database;
  private readonly now: () => number;
  private readonly maxRows: number;
  private readonly windowMs: number;
  private readonly halfLifeMs: number;
  readonly dbPath: string;

  constructor(opts?: ModelTelemetryStoreOptions) {
    const env = opts?.env ?? process.env;
    this.now = opts?.now ?? Date.now;
    this.maxRows = opts?.maxRows ?? DEFAULT_MAX_ROWS;
    this.windowMs = opts?.windowMs ?? DEFAULT_WINDOW_MS;
    const envHalfLifeHours = Number(
      env.OPENCODE_BRIDGE_TELEMETRY_HALF_LIFE_HOURS,
    );
    this.halfLifeMs =
      opts?.halfLifeMs !== undefined
        ? opts.halfLifeMs
        : Number.isFinite(envHalfLifeHours) && envHalfLifeHours > 0
          ? envHalfLifeHours * 3_600_000
          : DEFAULT_HALF_LIFE_MS;
    this.dbPath =
      opts?.dbPath ??
      path.join(resolvePluginDataDir(import.meta.dir, env), "telemetry.db");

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
      CREATE TABLE IF NOT EXISTS agent_daily_stats (
        date_bucket TEXT NOT NULL,
        agent TEXT NOT NULL,
        model TEXT NOT NULL,
        runs INTEGER NOT NULL DEFAULT 0,
        ok_runs INTEGER NOT NULL DEFAULT 0,
        max_steps_runs INTEGER NOT NULL DEFAULT 0,
        failed_runs INTEGER NOT NULL DEFAULT 0,
        rate_limited_runs INTEGER NOT NULL DEFAULT 0,
        timed_out_runs INTEGER NOT NULL DEFAULT 0,
        steps_sum INTEGER NOT NULL DEFAULT 0,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        cache_read_tokens INTEGER NOT NULL DEFAULT 0,
        cost_usd REAL NOT NULL DEFAULT 0,
        PRIMARY KEY (date_bucket, agent, model)
      );
      CREATE TABLE IF NOT EXISTS telemetry_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS orchestrator_daily_stats (
        date_bucket TEXT NOT NULL,
        agent TEXT NOT NULL,
        model TEXT NOT NULL,
        runs INTEGER NOT NULL DEFAULT 0,
        task_chars INTEGER NOT NULL DEFAULT 0,
        spawn_response_chars INTEGER NOT NULL DEFAULT 0,
        result_response_chars INTEGER NOT NULL DEFAULT 0,
        apply_response_chars INTEGER NOT NULL DEFAULT 0,
        diff_preview_chars INTEGER NOT NULL DEFAULT 0,
        polls INTEGER NOT NULL DEFAULT 0,
        estimated_tokens INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (date_bucket, agent, model)
      );
    `);
  }

  recordAgentDailyStats(entry: AgentDailyStatsInput): void {
    const nowMs = this.now();
    const dateBucket = formatUtcDateBucket(nowMs);
    const cutoff90d = formatUtcDateBucket(
      nowMs - (AGENT_RETENTION_DAYS - 1) * MS_PER_DAY,
    );

    const steps = sanitizeNonNegInt(entry.steps);
    const inputTokens = sanitizeNonNegInt(entry.inputTokens);
    const outputTokens = sanitizeNonNegInt(entry.outputTokens);
    const cacheReadTokens = sanitizeNonNegInt(entry.cacheReadTokens);
    const costUsd = sanitizeNonNegFloat(entry.costUsd);

    const okInc = entry.status === "ok" ? 1 : 0;
    const maxStepsInc = entry.status === "max_steps" ? 1 : 0;
    const failedInc = entry.status === "failed" ? 1 : 0;
    const rateLimitedInc = entry.status === "rate_limited" ? 1 : 0;
    const timedOutInc = entry.status === "timed_out" ? 1 : 0;

    this.db
      .query(
        `INSERT INTO agent_daily_stats (
           date_bucket, agent, model,
           runs, ok_runs, max_steps_runs, failed_runs, rate_limited_runs, timed_out_runs,
           steps_sum, input_tokens, output_tokens, cache_read_tokens, cost_usd
         ) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(date_bucket, agent, model) DO UPDATE SET
           runs = runs + 1,
           ok_runs = ok_runs + excluded.ok_runs,
           max_steps_runs = max_steps_runs + excluded.max_steps_runs,
           failed_runs = failed_runs + excluded.failed_runs,
           rate_limited_runs = rate_limited_runs + excluded.rate_limited_runs,
           timed_out_runs = timed_out_runs + excluded.timed_out_runs,
           steps_sum = steps_sum + excluded.steps_sum,
           input_tokens = input_tokens + excluded.input_tokens,
           output_tokens = output_tokens + excluded.output_tokens,
           cache_read_tokens = cache_read_tokens + excluded.cache_read_tokens,
           cost_usd = cost_usd + excluded.cost_usd`,
      )
      .run(
        dateBucket,
        entry.agent,
        entry.model,
        okInc,
        maxStepsInc,
        failedInc,
        rateLimitedInc,
        timedOutInc,
        steps,
        inputTokens,
        outputTokens,
        cacheReadTokens,
        costUsd,
      );

    this.db
      .query("DELETE FROM agent_daily_stats WHERE date_bucket < ?")
      .run(cutoff90d);
  }

  getAgentStats(days = 7): Record<string, AgentTelemetryStats> {
    const safeDays = Math.max(
      1,
      Math.floor(Number.isFinite(days) ? days : 7),
    );
    const cutoffDate = formatUtcDateBucket(
      this.now() - (safeDays - 1) * MS_PER_DAY,
    );

    const rows = this.db
      .query(
        `SELECT
           agent,
           model,
           SUM(runs) AS runs,
           SUM(ok_runs) AS ok_runs,
           SUM(max_steps_runs) AS max_steps_runs,
           SUM(failed_runs) AS failed_runs,
           SUM(rate_limited_runs) AS rate_limited_runs,
           SUM(timed_out_runs) AS timed_out_runs,
           SUM(steps_sum) AS steps_sum,
           SUM(input_tokens) AS input_tokens,
           SUM(output_tokens) AS output_tokens,
           SUM(cache_read_tokens) AS cache_read_tokens,
           SUM(cost_usd) AS cost_usd
         FROM agent_daily_stats
         WHERE date_bucket >= ?
         GROUP BY agent, model`,
      )
      .all(cutoffDate) as Array<{
      agent: string;
      model: string;
      runs: number;
      ok_runs: number;
      max_steps_runs: number;
      failed_runs: number;
      rate_limited_runs: number;
      timed_out_runs: number;
      steps_sum: number;
      input_tokens: number;
      output_tokens: number;
      cache_read_tokens: number;
      cost_usd: number;
    }>;

    const acc = new Map<
      string,
      {
        runs: number;
        okRuns: number;
        maxStepsRuns: number;
        failedRuns: number;
        rateLimitedRuns: number;
        timedOutRuns: number;
        stepsSum: number;
        inputTokens: number;
        outputTokens: number;
        cacheReadTokens: number;
        costSum: number;
        models: Record<string, { runs: number; okRuns: number; totalCostUsd: number }>;
      }
    >();

    for (const row of rows) {
      let cur = acc.get(row.agent);
      if (!cur) {
        cur = {
          runs: 0,
          okRuns: 0,
          maxStepsRuns: 0,
          failedRuns: 0,
          rateLimitedRuns: 0,
          timedOutRuns: 0,
          stepsSum: 0,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          costSum: 0,
          models: {},
        };
        acc.set(row.agent, cur);
      }
      cur.runs += row.runs;
      cur.okRuns += row.ok_runs;
      cur.maxStepsRuns += row.max_steps_runs;
      cur.failedRuns += row.failed_runs;
      cur.rateLimitedRuns += row.rate_limited_runs;
      cur.timedOutRuns += row.timed_out_runs;
      cur.stepsSum += row.steps_sum;
      cur.inputTokens += row.input_tokens;
      cur.outputTokens += row.output_tokens;
      cur.cacheReadTokens += row.cache_read_tokens;
      cur.costSum += row.cost_usd;
      cur.models[row.model] = {
        runs: row.runs,
        okRuns: row.ok_runs,
        totalCostUsd: round6(row.cost_usd),
      };
    }

    const out: Record<string, AgentTelemetryStats> = {};
    for (const [agent, item] of acc.entries()) {
      out[agent] = {
        runs: item.runs,
        okRuns: item.okRuns,
        maxStepsRuns: item.maxStepsRuns,
        failedRuns: item.failedRuns,
        rateLimitedRuns: item.rateLimitedRuns,
        timedOutRuns: item.timedOutRuns,
        avgSteps: item.runs > 0 ? round2(item.stepsSum / item.runs) : 0,
        inputTokens: item.inputTokens,
        outputTokens: item.outputTokens,
        cacheReadTokens: item.cacheReadTokens,
        totalCostUsd: round6(item.costSum),
        models: item.models,
      };
    }
    return out;
  }

  getAgentModelStats(
    agent: string,
    days = 14,
  ): Record<string, AgentModelPerformance> {
    const cleanAgent = agent.trim();
    if (!cleanAgent) return {};
    const safeDays = Math.max(
      1,
      Math.floor(Number.isFinite(days) ? days : 14),
    );
    const cutoffDate = formatUtcDateBucket(
      this.now() - (safeDays - 1) * MS_PER_DAY,
    );

    const rows = this.db
      .query(
        `SELECT
           model,
           SUM(runs) AS runs,
           SUM(ok_runs) AS ok_runs,
           SUM(max_steps_runs) AS max_steps_runs,
           SUM(failed_runs) AS failed_runs,
           SUM(rate_limited_runs) AS rate_limited_runs,
           SUM(timed_out_runs) AS timed_out_runs,
           SUM(steps_sum) AS steps_sum,
           SUM(cost_usd) AS cost_usd
         FROM agent_daily_stats
         WHERE date_bucket >= ? AND agent = ?
         GROUP BY model`,
      )
      .all(cutoffDate, cleanAgent) as Array<{
      model: string;
      runs: number;
      ok_runs: number;
      max_steps_runs: number;
      failed_runs: number;
      rate_limited_runs: number;
      timed_out_runs: number;
      steps_sum: number;
      cost_usd: number;
    }>;

    const out: Record<string, AgentModelPerformance> = {};
    for (const row of rows) {
      out[row.model] = {
        model: row.model,
        runs: row.runs,
        okRuns: row.ok_runs,
        maxStepsRuns: row.max_steps_runs,
        failedRuns: row.failed_runs,
        rateLimitedRuns: row.rate_limited_runs,
        timedOutRuns: row.timed_out_runs,
        avgSteps: row.runs > 0 ? round2(row.steps_sum / row.runs) : 0,
        totalCostUsd: round6(row.cost_usd),
      };
    }
    return out;
  }

  recordOrchestratorDailyStats(entry: OrchestratorOverheadStatsInput): void {
    const nowMs = this.now();
    const dateBucket = formatUtcDateBucket(nowMs);
    const cutoff90d = formatUtcDateBucket(
      nowMs - (AGENT_RETENTION_DAYS - 1) * MS_PER_DAY,
    );

    const taskChars = sanitizeNonNegInt(entry.taskChars);
    const spawnResponseChars = sanitizeNonNegInt(entry.spawnResponseChars);
    const resultResponseChars = sanitizeNonNegInt(entry.resultResponseChars);
    const applyResponseChars = sanitizeNonNegInt(entry.applyResponseChars);
    const diffPreviewChars = sanitizeNonNegInt(entry.diffPreviewChars);
    const polls = sanitizeNonNegInt(entry.polls);
    const estimatedTokens = sanitizeNonNegInt(entry.estimatedTokens);

    this.db
      .query(
        `INSERT INTO orchestrator_daily_stats (
           date_bucket, agent, model, runs,
           task_chars, spawn_response_chars, result_response_chars,
           apply_response_chars, diff_preview_chars, polls, estimated_tokens
         ) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(date_bucket, agent, model) DO UPDATE SET
           runs = runs + 1,
           task_chars = task_chars + excluded.task_chars,
           spawn_response_chars = spawn_response_chars + excluded.spawn_response_chars,
           result_response_chars = result_response_chars + excluded.result_response_chars,
           apply_response_chars = apply_response_chars + excluded.apply_response_chars,
           diff_preview_chars = diff_preview_chars + excluded.diff_preview_chars,
           polls = polls + excluded.polls,
           estimated_tokens = estimated_tokens + excluded.estimated_tokens`,
      )
      .run(
        dateBucket,
        entry.agent,
        entry.model,
        taskChars,
        spawnResponseChars,
        resultResponseChars,
        applyResponseChars,
        diffPreviewChars,
        polls,
        estimatedTokens,
      );

    this.db
      .query("DELETE FROM orchestrator_daily_stats WHERE date_bucket < ?")
      .run(cutoff90d);
  }

  appendOrchestratorApply(input: {
    agent: string;
    model: string;
    applyResponseChars: number;
    estimatedTokens: number;
  }): void {
    const dateBucket = formatUtcDateBucket(this.now());
    this.db
      .query(
        `INSERT INTO orchestrator_daily_stats (
           date_bucket, agent, model, runs,
           task_chars, spawn_response_chars, result_response_chars,
           apply_response_chars, diff_preview_chars, polls, estimated_tokens
         ) VALUES (?, ?, ?, 0, 0, 0, 0, ?, 0, 0, ?)
         ON CONFLICT(date_bucket, agent, model) DO UPDATE SET
           apply_response_chars = apply_response_chars + excluded.apply_response_chars,
           estimated_tokens = estimated_tokens + excluded.estimated_tokens`,
      )
      .run(
        dateBucket,
        input.agent,
        input.model,
        sanitizeNonNegInt(input.applyResponseChars),
        sanitizeNonNegInt(input.estimatedTokens),
      );
  }

  getOrchestratorStats(days = 7): Record<string, OrchestratorTelemetryStats> {
    const safeDays = Math.max(1, Math.floor(Number.isFinite(days) ? days : 7));
    const cutoffDate = formatUtcDateBucket(
      this.now() - (safeDays - 1) * MS_PER_DAY,
    );

    const rows = this.db
      .query(
        `SELECT
           agent,
           model,
           SUM(runs) AS runs,
           SUM(task_chars) AS task_chars,
           SUM(spawn_response_chars) AS spawn_response_chars,
           SUM(result_response_chars) AS result_response_chars,
           SUM(apply_response_chars) AS apply_response_chars,
           SUM(diff_preview_chars) AS diff_preview_chars,
           SUM(polls) AS polls,
           SUM(estimated_tokens) AS estimated_tokens
         FROM orchestrator_daily_stats
         WHERE date_bucket >= ?
         GROUP BY agent, model`,
      )
      .all(cutoffDate) as Array<{
      agent: string;
      model: string;
      runs: number;
      task_chars: number;
      spawn_response_chars: number;
      result_response_chars: number;
      apply_response_chars: number;
      diff_preview_chars: number;
      polls: number;
      estimated_tokens: number;
    }>;

    const acc = new Map<
      string,
      {
        runs: number;
        taskChars: number;
        spawnResponseChars: number;
        resultResponseChars: number;
        applyResponseChars: number;
        diffPreviewChars: number;
        polls: number;
        estimatedTokens: number;
        models: Record<string, { runs: number; estimatedTokens: number }>;
      }
    >();

    for (const row of rows) {
      let cur = acc.get(row.agent);
      if (!cur) {
        cur = {
          runs: 0,
          taskChars: 0,
          spawnResponseChars: 0,
          resultResponseChars: 0,
          applyResponseChars: 0,
          diffPreviewChars: 0,
          polls: 0,
          estimatedTokens: 0,
          models: {},
        };
        acc.set(row.agent, cur);
      }
      cur.runs += row.runs;
      cur.taskChars += row.task_chars;
      cur.spawnResponseChars += row.spawn_response_chars;
      cur.resultResponseChars += row.result_response_chars;
      cur.applyResponseChars += row.apply_response_chars;
      cur.diffPreviewChars += row.diff_preview_chars;
      cur.polls += row.polls;
      cur.estimatedTokens += row.estimated_tokens;
      cur.models[row.model] = {
        runs: row.runs,
        estimatedTokens: row.estimated_tokens,
      };
    }

    const out: Record<string, OrchestratorTelemetryStats> = {};
    for (const [agent, item] of acc.entries()) {
      out[agent] = {
        runs: item.runs,
        taskChars: item.taskChars,
        spawnResponseChars: item.spawnResponseChars,
        resultResponseChars: item.resultResponseChars,
        applyResponseChars: item.applyResponseChars,
        diffPreviewChars: item.diffPreviewChars,
        polls: item.polls,
        estimatedTokens: item.estimatedTokens,
        avgEstimatedTokens:
          item.runs > 0 ? round2(item.estimatedTokens / item.runs) : 0,
        models: item.models,
      };
    }
    return out;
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
    const halfLifeMs = opts?.halfLifeMs ?? this.halfLifeMs;
    const nowMs = this.now();

    const rows =
      Number.isFinite(windowMs) && windowMs > 0
        ? (this.db
            .query(
              "SELECT model, status, duration_ms, created_at FROM model_runs WHERE created_at >= ?",
            )
            .all(nowMs - windowMs) as RunRow[])
        : (this.db
            .query("SELECT model, status, duration_ms, created_at FROM model_runs")
            .all() as RunRow[]);

    const acc = new Map<string, ModelAccumulator>();
    for (const row of rows) {
      let entry = acc.get(row.model);
      if (!entry) {
        entry = {
          total: 0,
          ok: 0,
          failed: 0,
          rateLimited: 0,
          timedOut: 0,
          durationSum: 0,
          weightedTotal: 0,
          weightedOk: 0,
        };
        acc.set(row.model, entry);
      }
      const ageMs = Math.max(0, nowMs - row.created_at);
      const weight =
        Number.isFinite(halfLifeMs) && halfLifeMs > 0
          ? Math.pow(0.5, ageMs / halfLifeMs)
          : 1;
      entry.total++;
      entry.durationSum += row.duration_ms;
      entry.weightedTotal += weight;
      if (row.status === "ok") {
        entry.ok++;
        entry.weightedOk += weight;
      } else if (row.status === "failed") entry.failed++;
      else if (row.status === "rate_limited") entry.rateLimited++;
      else if (row.status === "timed_out") entry.timedOut++;
    }

    const result: Record<string, ModelTelemetryStats> = {};
    for (const [model, a] of acc.entries()) {
      const successRate =
        a.weightedTotal > 0
          ? Math.round((a.weightedOk / a.weightedTotal) * 10_000) / 10_000
          : 0;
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

  clearModelRuns(): { deleted: number } {
    const res = this.db.query("DELETE FROM model_runs").run();
    return { deleted: res.changes };
  }

  ensureWatchdogEpoch(epoch: string): {
    reset: boolean;
    previousEpoch?: string;
    deletedRuns: number;
  } {
    const row = this.db
      .query("SELECT value FROM telemetry_meta WHERE key = 'watchdog_epoch'")
      .get() as { value: string } | null;
    const previousEpoch = row?.value;
    if (previousEpoch === epoch) {
      return { reset: false, previousEpoch, deletedRuns: 0 };
    }
    const existingCountRow = this.db
      .query("SELECT COUNT(*) AS cnt FROM model_runs")
      .get() as { cnt: number } | null;
    const hasLegacyRuns = (existingCountRow?.cnt ?? 0) > 0;
    let deletedRuns = 0;
    if (previousEpoch !== undefined || hasLegacyRuns) {
      deletedRuns = this.clearModelRuns().deleted;
    }
    this.db
      .query(
        "INSERT OR REPLACE INTO telemetry_meta (key, value) VALUES ('watchdog_epoch', ?)",
      )
      .run(epoch);
    return {
      reset: deletedRuns > 0 || previousEpoch !== undefined,
      ...(previousEpoch !== undefined ? { previousEpoch } : {}),
      deletedRuns,
    };
  }

  clear(): { deleted: number } {
    const modelRunsRes = this.db.query("DELETE FROM model_runs").run();
    const agentStatsRes = this.db.query("DELETE FROM agent_daily_stats").run();
    const orchStatsRes = this.db
      .query("DELETE FROM orchestrator_daily_stats")
      .run();
    return {
      deleted:
        modelRunsRes.changes + agentStatsRes.changes + orchStatsRes.changes,
    };
  }

  close(): void {
    this.db.close();
  }
}
