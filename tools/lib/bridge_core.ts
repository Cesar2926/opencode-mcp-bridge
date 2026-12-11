import { readFileSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { TelemetryRunStatus } from "./telemetry_store.ts";

export type Tier = "free" | "fast" | "reasoning";
export type AgentMode = "readonly" | "worker";
export type JobStatus = "running" | "done" | "failed" | "rate_limited";

export interface SessionRunInput {
  worktreeDir: string;
  repoPath: string;
  task: string;
  model: string;
  mode: AgentMode;
  timeoutMs: number;
}

export interface SessionRunOutput {
  stdout: string;
  stderr?: string;
  rateLimited?: boolean;
  timedOut?: boolean;
}

export interface SessionExecutor {
  run(input: SessionRunInput): Promise<SessionRunOutput>;
}

export type ModelProfile = "free" | "go";
export type ProfileConfig = "auto" | ModelProfile;
export type AccessMode = "free" | "free+go";

const FREE_MODELS_CASCADE = [
  "opencode/deepseek-v4.1-flash-free",
  "opencode/mimo-v2.6-flash-free",
  "opencode/nemotron-3.5-lightning-free",
  "opencode/hy4-flash-free",
] as const;

export const FREE_TIER_MODELS: Record<Tier, readonly string[]> = {
  free: FREE_MODELS_CASCADE,
  fast: FREE_MODELS_CASCADE,
  reasoning: FREE_MODELS_CASCADE,
};

export const GO_TIER_MODELS: Record<Tier, readonly string[]> = {
  free: FREE_MODELS_CASCADE,
  fast: [
    "opencode-go/deepseek-v4.1-flash",
    "opencode-go/glm-5.3-flash",
    "opencode-go/qwen3.8-flash",
    "opencode-go/mimo-v2.6-flash",
  ],
  reasoning: [
    "opencode-go/deepseek-v4-pro",
    "opencode-go/glm-5.4",
    "opencode-go/kimi-k3.1-pro",
    "opencode-go/qwen4-max",
  ],
};

export const DEFAULT_TIER_MODELS: Record<Tier, readonly string[]> = FREE_TIER_MODELS;

const TIER_ENV_KEYS: Record<Tier, string> = {
  free: "OPENCODE_BRIDGE_FREE_MODELS",
  fast: "OPENCODE_BRIDGE_FAST_MODELS",
  reasoning: "OPENCODE_BRIDGE_REASONING_MODELS",
};

const MAX_STDOUT_CHARS = 4000;
const MAX_DIFF_PREVIEW_CHARS = 8000;
const MAX_UNTRACKED_FILE_BYTES = 2 * 1024 * 1024;
const MAX_UNTRACKED_FILES = 100;
const SENSITIVE_PATH_RE = /(^|[\\/])\.env($|\.|[\\/])|\.(key|pem)$/i;
const RATE_LIMIT_RE = /429|rate[ _]limit|quota|too many requests/i;
const AUTH_ERROR_RE =
  /\b401\b|\b403\b|provider\.auth|subscription|invalid credential|unauthorized/i;

export function parseBoolEnv(raw?: string): boolean {
  return ["1", "true"].includes(raw?.trim().toLowerCase() ?? "");
}

export function parseCsvEnv(raw?: string): string[] {
  return (raw ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

export function detectAuthError(text?: string): boolean {
  return Boolean(text && AUTH_ERROR_RE.test(text));
}

export function resolveProfileConfig(
  env: Record<string, string | undefined> = process.env,
): ProfileConfig {
  const rawProfile = env.OPENCODE_BRIDGE_PROFILE?.trim().toLowerCase() || "auto";
  if (rawProfile !== "auto" && rawProfile !== "free" && rawProfile !== "go") {
    throw new Error(
      `OPENCODE_BRIDGE_PROFILE inválido: "${rawProfile}". Valores permitidos: "auto", "free" o "go".`,
    );
  }
  return rawProfile;
}

export function resolveModelProfile(
  env: Record<string, string | undefined> = process.env,
  detectedProfile?: ModelProfile,
): ModelProfile {
  const cfg = resolveProfileConfig(env);
  if (cfg === "free" || cfg === "go") {
    return cfg;
  }
  return detectedProfile ?? "free";
}

export function resolveTierModels(
  env: Record<string, string | undefined> = process.env,
  cachedTiers?: Partial<Record<Tier, readonly string[]>>,
  detectedProfile?: ModelProfile,
): Record<Tier, string[]> {
  const profile = resolveModelProfile(env, detectedProfile);
  const base = profile === "go" ? GO_TIER_MODELS : FREE_TIER_MODELS;
  const result = {} as Record<Tier, string[]>;
  for (const tier of ["free", "fast", "reasoning"] as const) {
    const raw = env[TIER_ENV_KEYS[tier]];
    const parsed = raw
      ? raw.split(",").map((s) => s.trim()).filter(Boolean)
      : [];
    const cached = cachedTiers?.[tier];
    result[tier] =
      parsed.length > 0
        ? parsed
        : cached && cached.length > 0
          ? [...cached]
          : [...base[tier]];
  }
  return result;
}

export function detectRateLimit(text?: string): boolean {
  return Boolean(text && RATE_LIMIT_RE.test(text));
}

export function resolveMaxTimeoutSec(
  env: Record<string, string | undefined> = process.env,
): number {
  const raw = env.OPENCODE_BRIDGE_MAX_TIMEOUT_SEC;
  if (raw === undefined || raw.trim() === "") {
    return 180;
  }
  const parsed = Number(raw.trim());
  if (!Number.isInteger(parsed) || parsed < 10 || parsed > 600) {
    throw new Error(
      `OPENCODE_BRIDGE_MAX_TIMEOUT_SEC inválido: "${raw}". Debe ser un entero entre 10 y 600.`,
    );
  }
  return parsed;
}

export async function git(
  args: string[],
  cwd: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { code, stdout, stderr };
}

export async function resolveRepo(
  repoPath?: string,
  env: Record<string, string | undefined> = process.env,
): Promise<string> {
  const candidate = repoPath?.trim() || env.REPO_PATH?.trim();
  if (!candidate) {
    throw new Error(
      "Falta repo_path y no está definido REPO_PATH en el entorno.",
    );
  }
  const inside = await git(
    ["-C", candidate, "rev-parse", "--is-inside-work-tree"],
    process.cwd(),
  );
  if (inside.code !== 0 || inside.stdout.trim() !== "true") {
    throw new Error(`La ruta no es un repositorio Git válido: ${candidate}`);
  }
  const top = await git(
    ["-C", candidate, "rev-parse", "--show-toplevel"],
    process.cwd(),
  );
  if (top.code !== 0 || !top.stdout.trim()) {
    throw new Error(`No se pudo resolver la raíz Git de: ${candidate}`);
  }
  return path.resolve(top.stdout.trim());
}

export class TierCircuitBreaker {
  private readonly cooldowns = new Map<string, number>();

  constructor(
    private readonly now: () => number = Date.now,
    private readonly cooldownMs = 900_000,
  ) {}

  pickAvailable(models: readonly string[]): string | undefined {
    const current = this.now();
    return models.find((m) => (this.cooldowns.get(m) ?? 0) <= current);
  }

  markRateLimited(model: string): void {
    this.cooldowns.set(model, this.now() + this.cooldownMs);
  }

  getCooldowns(): Record<string, number> {
    const current = this.now();
    const active: Record<string, number> = {};
    for (const [model, until] of this.cooldowns.entries()) {
      const remainingSec = Math.ceil((until - current) / 1000);
      if (remainingSec > 0) {
        active[model] = remainingSec;
      }
    }
    return active;
  }
}

export async function createWorktree(
  repoPath: string,
  jobId: string,
): Promise<{ worktreeDir: string; baseRef: string }> {
  const stash = await git(["stash", "create"], repoPath);
  const initialRef = stash.code === 0 && stash.stdout.trim()
    ? stash.stdout.trim()
    : "HEAD";
  const worktreeDir = path.join(os.tmpdir(), `opencode-wt-${jobId}`);
  const added = await git(
    ["worktree", "add", "--detach", worktreeDir, initialRef],
    repoPath,
  );
  if (added.code !== 0) {
    throw new Error(`git worktree add falló: ${added.stderr.trim()}`);
  }

  let baseRef = initialRef;
  const untracked = await git(
    ["ls-files", "--others", "--exclude-standard", "-z"],
    repoPath,
  );
  if (untracked.code === 0 && untracked.stdout) {
    const candidates = untracked.stdout.split("\0").filter(Boolean);
    let copiedCount = 0;
    for (const rel of candidates) {
      if (copiedCount >= MAX_UNTRACKED_FILES) break;
      if (SENSITIVE_PATH_RE.test(rel)) continue;
      if (rel.split(/[\\/]/).includes("..")) continue;
      const src = path.join(repoPath, rel);
      try {
        const st = await fs.lstat(src);
        if (!st.isFile() || st.size > MAX_UNTRACKED_FILE_BYTES) continue;
        const dest = path.join(worktreeDir, rel);
        await fs.mkdir(path.dirname(dest), { recursive: true });
        await fs.copyFile(src, dest);
        copiedCount++;
      } catch {
        // Ignorar archivos ilegibles o desaparecidos en vuelo
      }
    }

    if (copiedCount > 0) {
      const staged = await git(["add", "-A"], worktreeDir);
      if (staged.code === 0) {
        const committed = await git(
          [
            "-c",
            "user.name=opencode-bridge",
            "-c",
            "user.email=bridge@local",
            "commit",
            "--no-gpg-sign",
            "--no-verify",
            "-m",
            "bridge-base",
          ],
          worktreeDir,
        );
        if (committed.code === 0) {
          const head = await git(["rev-parse", "HEAD"], worktreeDir);
          if (head.code === 0 && head.stdout.trim()) {
            baseRef = head.stdout.trim();
          }
        }
      }
    }
  }

  return { worktreeDir, baseRef };
}

export async function cleanupStalePatches(
  maxAgeMs = 24 * 3_600_000,
  dir = os.tmpdir(),
  nowMs = Date.now(),
): Promise<number> {
  let deleted = 0;
  try {
    const names = await fs.readdir(dir);
    for (const name of names) {
      if (!/^opencode-patch-.+\.patch$/.test(name)) continue;
      const fullPath = path.join(dir, name);
      try {
        const st = await fs.stat(fullPath);
        if (nowMs - st.mtimeMs >= maxAgeMs) {
          await fs.unlink(fullPath);
          deleted++;
        }
      } catch {
        // Ignorar errores por archivo individual
      }
    }
  } catch {
    // Ignorar errores al listar tmpdir
  }
  return deleted;
}

export async function resetWorktree(
  worktreeDir: string,
  baseRef: string,
): Promise<void> {
  const reset = await git(["reset", "--hard", baseRef], worktreeDir);
  if (reset.code !== 0) {
    throw new Error(`git reset --hard falló: ${reset.stderr.trim()}`);
  }
  const clean = await git(["clean", "-fd"], worktreeDir);
  if (clean.code !== 0) {
    throw new Error(`git clean -fd falló: ${clean.stderr.trim()}`);
  }
}

export async function capturePatch(
  worktreeDir: string,
  baseRef: string,
  jobId: string,
): Promise<{ patchPath?: string; diffStat: string }> {
  const add = await git(["add", "-N", "."], worktreeDir);
  if (add.code !== 0) {
    throw new Error(`git add -N . falló: ${add.stderr.trim()}`);
  }
  const [diff, stat] = await Promise.all([
    git(["-c", "core.autocrlf=false", "diff", "--binary", baseRef], worktreeDir),
    git(["-c", "core.autocrlf=false", "diff", "--stat", baseRef], worktreeDir),
  ]);
  if (diff.code !== 0) {
    throw new Error(`git diff falló: ${diff.stderr.trim()}`);
  }
  const diffStat = stat.stdout.trim();
  if (!diff.stdout.trim()) {
    return { diffStat };
  }
  const patchPath = path.join(os.tmpdir(), `opencode-patch-${jobId}.patch`);
  await Bun.write(patchPath, diff.stdout);
  return { patchPath, diffStat };
}

export async function applyPatch(
  repoPath: string,
  patchPath: string,
): Promise<void> {
  const check = await git(
    ["-c", "core.autocrlf=false", "apply", "--check", patchPath],
    repoPath,
  );
  if (check.code !== 0) {
    throw new Error(
      `git apply --check falló: ${check.stderr.trim() || check.stdout.trim()}`,
    );
  }
  const apply = await git(
    ["-c", "core.autocrlf=false", "apply", patchPath],
    repoPath,
  );
  if (apply.code !== 0) {
    throw new Error(
      `git apply falló: ${apply.stderr.trim() || apply.stdout.trim()}`,
    );
  }
  await fs.unlink(patchPath);
}

export async function cleanupWorktree(
  repoPath: string,
  worktreeDir: string,
): Promise<void> {
  for (const delay of [100, 300, 600]) {
    const res = await git(
      ["worktree", "remove", "--force", worktreeDir],
      repoPath,
    );
    if (res.code === 0) break;
    await Bun.sleep(delay);
  }
  await fs
    .rm(worktreeDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
    .catch(() => {});
  await git(["worktree", "prune"], repoPath);
}

interface JobRecord {
  jobId: string;
  repoPath: string;
  task: string;
  tier: Tier;
  mode: AgentMode;
  timeoutSec: number;
  contextTopic?: string;
  useMemory: boolean;
  require_zdr?: boolean;
  exclude_family?: string;
  status: JobStatus;
  modelUsed?: string;
  stdoutSummary: string;
  stderr?: string;
  timedOut?: boolean;
  diffStat?: string;
  patchPath?: string;
  applied: boolean;
  startedAt: number;
  finishedAt?: number;
  waiters: Array<() => void>;
}

function truncateSummary(text: string): string {
  return text.length > MAX_STDOUT_CHARS
    ? `${text.slice(0, MAX_STDOUT_CHARS - 3)}...`
    : text;
}

export interface SpawnInput {
  task: string;
  tier?: Tier;
  mode?: AgentMode;
  timeout_sec?: number;
  repo_path?: string;
  context_topic?: string;
  use_memory?: boolean;
  require_zdr?: boolean;
  exclude_family?: string;
}

export interface CatalogModelSummary {
  model: string;
  family?: string;
  zdr?: boolean;
}

export interface CatalogProvider {
  getEffectiveProfileSync(): ModelProfile;
  getCachedTiersSync(profile: ModelProfile): Record<Tier, string[]> | undefined;
  maybeRefreshInBackground(): void;
  notifyGoAuthFailure?(reason?: string): void;
  getModelEntriesSync?(): readonly CatalogModelSummary[];
}

/**
 * Aplica filtros de privacidad ZDR, exclusión por familia/tokens y lista
 * negra de modelos sobre los candidatos de un tier. `requireZdr` opera en
 * modo fail-closed: exige `zdr: true` explícito en el catálogo.
 */
export function filterCandidateModels(
  models: readonly string[],
  entries: readonly CatalogModelSummary[],
  opts?: {
    requireZdr?: boolean;
    excludeFamily?: string;
    excludeModels?: readonly string[];
  },
): string[] {
  const requireZdr = opts?.requireZdr === true;
  const excludeFamily = opts?.excludeFamily?.trim().toLowerCase() || "";
  const excludeSet = new Set(
    (opts?.excludeModels ?? []).map((m) => m.trim().toLowerCase()).filter(Boolean),
  );
  if (!requireZdr && !excludeFamily && excludeSet.size === 0) {
    return [...models];
  }

  const byModel = new Map<string, CatalogModelSummary>();
  for (const entry of entries) {
    const full = entry.model.trim().toLowerCase();
    if (!full) continue;
    byModel.set(full, entry);
  }

  return models.filter((m) => {
    const lower = m.trim().toLowerCase();
    const slash = lower.indexOf("/");
    const idPart = slash !== -1 ? lower.slice(slash + 1) : lower;
    if (excludeSet.has(lower) || excludeSet.has(idPart)) return false;

    const entry = byModel.get(lower);
    if (requireZdr && entry?.zdr !== true) return false;
    if (excludeFamily) {
      const family = entry?.family?.toLowerCase() ?? "";
      if (family.includes(excludeFamily) || idPart.includes(excludeFamily)) {
        return false;
      }
    }
    return true;
  });
}

export interface MemoryStoreProvider {
  buildContextBlock(input: {
    repoPath: string;
    task: string;
    topic?: string;
    maxChars?: number;
  }): string;
  save(input: {
    repoPath: string;
    topic: string;
    content: string;
    source?: string;
  }): unknown;
}

export interface TelemetryStoreProvider {
  recordRun(input: {
    model: string;
    tier: string;
    status: TelemetryRunStatus;
    durationMs: number;
  }): void;
  orderByHealth(
    models: readonly string[],
    opts?: { minRuns?: number; minSuccessRate?: number; windowMs?: number },
  ): string[];
}

export class BridgeService {
  private readonly jobs = new Map<string, JobRecord>();
  private readonly env: Record<string, string | undefined>;
  private readonly now: () => number;
  private readonly breaker: TierCircuitBreaker;
  private readonly maxConcurrent: number;
  private readonly catalog?: CatalogProvider;
  private readonly memory?: MemoryStoreProvider;
  private readonly telemetry?: TelemetryStoreProvider;
  private activeJobs = 0;
  private readonly waitQueue: Array<() => void> = [];

  constructor(
    private readonly executor: SessionExecutor,
    opts?: {
      env?: Record<string, string | undefined>;
      now?: () => number;
      maxConcurrent?: number;
      catalog?: CatalogProvider;
      memory?: MemoryStoreProvider;
      telemetry?: TelemetryStoreProvider;
    },
  ) {
    this.env = opts?.env ?? process.env;
    this.now = opts?.now ?? Date.now;
    this.breaker = new TierCircuitBreaker(this.now);
    this.catalog = opts?.catalog;
    this.memory = opts?.memory;
    this.telemetry = opts?.telemetry;
    const parsedMax = Number(this.env.OPENCODE_BRIDGE_MAX_CONCURRENT_JOBS);
    this.maxConcurrent =
      opts?.maxConcurrent ??
      (Number.isInteger(parsedMax) && parsedMax >= 1 ? parsedMax : 3);
  }

  getCooldowns(): Record<string, number> {
    return this.breaker.getCooldowns();
  }

  private acquireSlot(): Promise<void> {
    if (this.activeJobs < this.maxConcurrent) {
      this.activeJobs++;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.waitQueue.push(() => {
        this.activeJobs++;
        resolve();
      });
    });
  }

  private releaseSlot(): void {
    this.activeJobs = Math.max(0, this.activeJobs - 1);
    const next = this.waitQueue.shift();
    if (next) next();
  }

  async spawnAgent(input: SpawnInput) {
    const task = input.task?.trim();
    if (!task) throw new Error("task debe ser una cadena no vacía.");

    const tier = input.tier ?? "fast";
    if (!["free", "fast", "reasoning"].includes(tier)) {
      throw new Error(`tier inválido: ${tier}`);
    }
    const mode = input.mode ?? "worker";
    if (!["readonly", "worker"].includes(mode)) {
      throw new Error(`mode inválido: ${mode}`);
    }
    const maxTimeoutSec = resolveMaxTimeoutSec(this.env);
    const timeoutSec = input.timeout_sec ?? Math.min(120, maxTimeoutSec);
    if (
      !Number.isInteger(timeoutSec) ||
      timeoutSec < 10 ||
      timeoutSec > maxTimeoutSec
    ) {
      throw new Error(
        `timeout_sec debe ser un entero entre 10 y ${maxTimeoutSec}.`,
      );
    }

    const repoPath = await resolveRepo(input.repo_path, this.env);
    const jobId = crypto.randomUUID();
    this.jobs.set(jobId, {
      jobId,
      repoPath,
      task,
      tier,
      mode,
      timeoutSec,
      contextTopic: input.context_topic?.trim() || undefined,
      useMemory: input.use_memory ?? true,
      require_zdr: input.require_zdr === true ? true : undefined,
      exclude_family: input.exclude_family?.trim() || undefined,
      status: "running",
      stdoutSummary: "",
      applied: false,
      startedAt: this.now(),
      waiters: [],
    });

    void this.runJob(jobId);
    return {
      job_id: jobId,
      status: "running" as const,
      tier,
      mode,
      repo_path: repoPath,
    };
  }

  private orderModelsByHealth(models: string[]): string[] {
    if (!this.telemetry || models.length <= 1) return models;
    try {
      return this.telemetry.orderByHealth(models);
    } catch {
      return models;
    }
  }

  private recordAttempt(
    model: string,
    tier: Tier,
    attemptStart: number,
    out: SessionRunOutput,
  ): void {
    if (!this.telemetry) return;
    const status: TelemetryRunStatus = out.timedOut
      ? "timed_out"
      : out.rateLimited || detectRateLimit(out.stderr)
        ? "rate_limited"
        : out.stderr
          ? "failed"
          : "ok";
    try {
      this.telemetry.recordRun({
        model,
        tier,
        status,
        durationMs: this.now() - attemptStart,
      });
    } catch {
      // Non-blocking telemetry persistence
    }
  }

  private async runJob(jobId: string): Promise<void> {
    const job = this.jobs.get(jobId);
    if (!job) return;
    let worktreeDir: string | undefined;
    let nextStatus: JobStatus = "failed";
    let acquired = false;

    try {
      await this.acquireSlot();
      acquired = true;
      const created = await createWorktree(job.repoPath, jobId);
      worktreeDir = created.worktreeDir;
      const baseRef = created.baseRef;
      const profileConfig = resolveProfileConfig(this.env);
      const profile =
        profileConfig === "auto"
          ? (this.catalog?.getEffectiveProfileSync() ?? "free")
          : profileConfig;
      const cachedTiers = this.catalog?.getCachedTiersSync(profile);
      this.catalog?.maybeRefreshInBackground();
      const catalogEntries = this.catalog?.getModelEntriesSync?.() ?? [];
      const envRequireZdr = parseBoolEnv(this.env.OPENCODE_BRIDGE_REQUIRE_ZDR);
      const envExcludeModels = parseCsvEnv(this.env.OPENCODE_BRIDGE_EXCLUDE_MODELS);
      const filters = {
        requireZdr: job.require_zdr === true || envRequireZdr,
        excludeFamily: job.exclude_family,
        excludeModels: envExcludeModels,
      };
      let models = filterCandidateModels(
        resolveTierModels(this.env, cachedTiers, profile)[job.tier],
        catalogEntries,
        filters,
      );
      if (models.length === 0) {
        nextStatus = "failed";
        job.stderr =
          `Filtros de privacidad descartaron todos los candidatos del tier '${job.tier}' ` +
          `(require_zdr=${filters.requireZdr ? "true" : "false"}, ` +
          `exclude_family='${job.exclude_family ?? ""}'). Job abortado sin ejecutar el subagente.`;
        return;
      }
      models = this.orderModelsByHealth(models);
      let downgradedToFree = false;
      const ctx =
        this.memory && job.useMemory
          ? this.memory.buildContextBlock({
              repoPath: job.repoPath,
              task: job.task,
              topic: job.contextTopic,
            })
          : "";
      const effectiveTask = ctx ? `${ctx}\n\n## Tarea\n${job.task}` : job.task;

      for (let i = 0; i < models.length; i++) {
        const model = this.breaker.pickAvailable(models);
        if (!model) {
          nextStatus = "rate_limited";
          job.stderr = "Todos los modelos del tier están en enfriamiento por cuota.";
          return;
        }
        job.modelUsed = model;
        const attemptStart = this.now();
        const out = await this.executor.run({
          worktreeDir,
          repoPath: job.repoPath,
          task: effectiveTask,
          model,
          mode: job.mode,
          timeoutMs: job.timeoutSec * 1000,
        });
        const isGoAuthDowngrade = Boolean(
          out.stderr &&
            profileConfig === "auto" &&
            !downgradedToFree &&
            model.startsWith("opencode-go/") &&
            detectAuthError(out.stderr),
        );
        if (!isGoAuthDowngrade) {
          this.recordAttempt(model, job.tier, attemptStart, out);
        }

        if (out.timedOut) {
          nextStatus = "failed";
          job.timedOut = true;
          job.stdoutSummary = truncateSummary(out.stdout ?? "");
          job.stderr = out.stderr || "Timeout alcanzado.";
          if (job.mode === "worker") {
            try {
              const cap = await capturePatch(worktreeDir, baseRef, jobId);
              job.patchPath = cap.patchPath;
              job.diffStat = cap.diffStat;
            } catch {
              // No bloquear el reporte de timeout si falla la captura parcial
            }
          }
          return;
        }
        if (out.rateLimited || detectRateLimit(out.stderr)) {
          this.breaker.markRateLimited(model);
          if (job.mode === "worker") {
            await resetWorktree(worktreeDir, baseRef);
          }
          continue;
        }
        if (out.stderr) {
          if (isGoAuthDowngrade) {
            downgradedToFree = true;
            this.catalog?.notifyGoAuthFailure?.(out.stderr);
            if (job.mode === "worker") {
              await resetWorktree(worktreeDir, baseRef);
            }
            models = filterCandidateModels(
              resolveTierModels(
                this.env,
                this.catalog?.getCachedTiersSync("free"),
                "free",
              )[job.tier],
              this.catalog?.getModelEntriesSync?.() ?? catalogEntries,
              filters,
            );
            if (models.length === 0) {
              nextStatus = "failed";
              job.stderr =
                `Tras el downgrade a free, ningún candidato cumple los filtros ` +
                `(require_zdr=${filters.requireZdr ? "true" : "false"}, ` +
                `exclude_family='${job.exclude_family ?? ""}'). Job abortado.`;
              return;
            }
            models = this.orderModelsByHealth(models);
            i = -1;
            continue;
          }
          nextStatus = "failed";
          job.stdoutSummary = truncateSummary(out.stdout ?? "");
          job.stderr = out.stderr;
          return;
        }

        job.stdoutSummary = truncateSummary(out.stdout ?? "");
        if (job.mode === "worker") {
          const cap = await capturePatch(worktreeDir, baseRef, jobId);
          job.patchPath = cap.patchPath;
          job.diffStat = cap.diffStat;
        }
        const shouldAutoSave = Boolean(
          job.contextTopic || (job.mode === "worker" && job.diffStat),
        );
        if (this.memory && job.useMemory && shouldAutoSave) {
          const summaryParts = [
            job.diffStat ? `diff: ${job.diffStat}` : "",
            job.stdoutSummary,
          ]
            .filter(Boolean)
            .join(" | ");
          if (summaryParts) {
            const compact =
              summaryParts.length > 600
                ? `${summaryParts.slice(0, 597)}...`
                : summaryParts;
            const autoTopic = job.contextTopic
              ? `${job.contextTopic}:last`
              : `job:${job.jobId.slice(0, 8)}`;
            try {
              this.memory.save({
                repoPath: job.repoPath,
                topic: autoTopic,
                content: compact,
                source: "subagent",
              });
            } catch {
              // Non-blocking memory persistence
            }
          }
        }
        nextStatus = "done";
        return;
      }

      nextStatus = "rate_limited";
      job.stderr = "Todos los modelos del tier devolvieron límite de cuota.";
    } catch (err) {
      nextStatus = "failed";
      job.stderr = err instanceof Error ? err.message : String(err);
    } finally {
      if (worktreeDir) {
        await cleanupWorktree(job.repoPath, worktreeDir);
      }
      if (acquired) {
        this.releaseSlot();
      }
      job.status = nextStatus;
      job.finishedAt = this.now();
      for (const wake of job.waiters.splice(0)) {
        wake();
      }
    }
  }

  getAgentResult(jobId: string, opts?: { includeDiff?: boolean }) {
    const job = this.jobs.get(jobId);
    if (!job) throw new Error(`Job no encontrado: ${jobId}`);
    let diffPreview: string | undefined;
    if (opts?.includeDiff && job.patchPath) {
      try {
        const raw = readFileSync(job.patchPath, "utf8");
        diffPreview =
          raw.length > MAX_DIFF_PREVIEW_CHARS
            ? `${raw.slice(0, MAX_DIFF_PREVIEW_CHARS - 3)}...`
            : raw;
      } catch {
        diffPreview = undefined;
      }
    }
    return {
      job_id: job.jobId,
      status: job.status,
      ...(job.timedOut ? { timed_out: true } : {}),
      ...(job.modelUsed ? { model: job.modelUsed } : {}),
      stdout_summary: job.stdoutSummary,
      ...(job.stderr ? { stderr: job.stderr } : {}),
      ...(job.diffStat !== undefined ? { diff_stat: job.diffStat } : {}),
      ...(diffPreview !== undefined ? { diff_preview: diffPreview } : {}),
      has_patch: Boolean(job.patchPath),
      applied: job.applied,
    };
  }

  async waitForAgentResult(
    jobId: string,
    waitSec = 0,
    opts?: { includeDiff?: boolean },
  ) {
    if (!Number.isInteger(waitSec) || waitSec < 0 || waitSec > 60) {
      throw new Error("wait_sec debe ser un entero entre 0 y 60.");
    }
    const job = this.jobs.get(jobId);
    if (!job) throw new Error(`Job no encontrado: ${jobId}`);
    if (waitSec === 0 || job.status !== "running") {
      return this.getAgentResult(jobId, opts);
    }

    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const idx = job.waiters.indexOf(done);
        if (idx !== -1) job.waiters.splice(idx, 1);
        resolve();
      };
      const timer = setTimeout(done, waitSec * 1000);
      job.waiters.push(done);
    });

    return this.getAgentResult(jobId, opts);
  }

  async applyAgentChanges(jobId: string) {
    const job = this.jobs.get(jobId);
    if (!job) {
      return { job_id: jobId, applied: false, error: `Job no encontrado: ${jobId}` };
    }
    const canApplyTimedOut =
      job.status === "failed" && job.timedOut === true && Boolean(job.patchPath);
    if (job.status !== "done" && !canApplyTimedOut) {
      return {
        job_id: jobId,
        applied: false,
        error: `El job está en estado '${job.status}', debe ser 'done'.`,
      };
    }
    if (job.mode !== "worker") {
      return {
        job_id: jobId,
        applied: false,
        error: "No se pueden aplicar cambios de un job en modo 'readonly'.",
      };
    }
    if (job.applied) {
      return {
        job_id: jobId,
        applied: false,
        error: "Los cambios de este job ya fueron aplicados.",
      };
    }
    if (!job.patchPath) {
      job.applied = true;
      return {
        job_id: jobId,
        applied: true,
        message: "No hubo cambios que aplicar.",
      };
    }

    try {
      await applyPatch(job.repoPath, job.patchPath);
      job.applied = true;
      job.patchPath = undefined;
      return {
        job_id: jobId,
        applied: true,
        message: "Parche aplicado limpiamente y archivo temporal eliminado.",
      };
    } catch (err) {
      return {
        job_id: jobId,
        applied: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }
}
