import { readFileSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  buildEffectiveOpencodeConfig,
  discoverAgents,
  toCompiledAgentId,
  type AgentDiscoveryWarning,
  type AgentSource,
  type OpencodeEffectiveConfig,
  type ResolvedAgentProfile,
} from "./agent_registry.ts";
import {
  FreePressureTracker,
  ProgressiveCircuitBreaker,
  resolveFreeBurstLimit,
  resolveFreeBurstWindowMs,
  resolveRoutingPlan,
  scoreCandidateModels,
  selectAgentForTask,
  type AgentSelectionMeta,
  type RoutingAttemptSummary,
  type RoutingPlan,
  type StopReason,
} from "./model_router.ts";
import type {
  AgentDailyRunStatus,
  AgentDailyStatsInput,
  AgentModelPerformance,
  AgentTelemetryStats,
  ModelTelemetryStats,
  OrchestratorOverheadStatsInput,
  TelemetryRunStatus,
} from "./telemetry_store.ts";

export type Tier = "free" | "fast" | "reasoning";
export type AgentMode = "readonly" | "worker";
export type JobStatus =
  | "running"
  | "done"
  | "max_steps"
  | "failed"
  | "rate_limited";

export type { StopReason };

export interface SessionUsage {
  steps: number;
  maxSteps?: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  lastStepContextTokens: number;
  costUsd: number;
  stoppedByMaxSteps: boolean;
}

/**
 * Suma de tokens/costo/step de TODOS los intentos de un job (reintentos y
 * handoffs incluidos). Complementa a `SessionUsage`, que refleja solo el
 * intento final.
 */
export interface SessionUsageTotal {
  attempts: number;
  steps: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  costUsd: number;
}

/**
 * Overhead de tokens del orquestador (Antigravity) para un job, medido por
 * proxy a partir del tráfico MCP que cruza hacia él. Se contabiliza en
 * caracteres y se estima en tokens con `estimateOrchestratorTokens`.
 */
export interface OrchestratorOverhead {
  taskChars: number;
  spawnResponseChars: number;
  resultResponseChars: number;
  applyResponseChars: number;
  diffPreviewChars: number;
  includeDiffUsed: boolean;
  polls: number;
}

export function estimateOrchestratorTokens(o: OrchestratorOverhead): number {
  const total =
    o.taskChars +
    o.spawnResponseChars +
    o.resultResponseChars +
    o.applyResponseChars;
  return Math.max(1, Math.ceil(total / 4));
}

function buildOrchestratorPayload(o: OrchestratorOverhead) {
  return {
    task_chars: o.taskChars,
    spawn_response_chars: o.spawnResponseChars,
    result_response_chars: o.resultResponseChars,
    apply_response_chars: o.applyResponseChars,
    diff_preview_chars: o.diffPreviewChars,
    include_diff_used: o.includeDiffUsed,
    polls: o.polls,
    estimated_tokens: estimateOrchestratorTokens(o),
  };
}

export interface ApplyAgentChangesResult {
  job_id: string;
  applied: boolean;
  message?: string;
  error?: string;
}

export interface SessionProgressEvent {
  steps: number;
  lastEventType: string;
  lastEventAt: number;
  inToolPhase: boolean;
  activeTool?: string;
}

export interface SessionRunInput {
  worktreeDir: string;
  repoPath: string;
  task: string;
  model: string;
  mode: AgentMode;
  timeoutMs: number;
  ttftTimeoutMs?: number;
  idleTimeoutMs?: number;
  toolIdleTimeoutMs?: number;
  loopThreshold?: number;
  onProgress?: (ev: SessionProgressEvent) => void;
  jobId?: string;
  agentName?: string;
  allowAuto?: boolean;
  maxSteps?: number;
  effectiveOpencodeConfig?: OpencodeEffectiveConfig;
}

export interface SessionRunOutput {
  stdout: string;
  stderr?: string;
  rateLimited?: boolean;
  timedOut?: boolean;
  stopReason?: StopReason;
  loopDetail?: string;
  endedByLength?: boolean;
  usage?: SessionUsage;
}

export interface SessionExecutor {
  run(input: SessionRunInput): Promise<SessionRunOutput>;
}

export type ModelProfile = "free" | "go";
export type ProfileConfig = "auto" | ModelProfile;
export type AccessMode = "free" | "free+go";

const FREE_MODELS_CASCADE = [
  "opencode/hy4-flash-free",
  "opencode/mimo-v2.6-flash-free",
  "opencode/deepseek-v4.1-flash-free",
  "opencode/nemotron-3.5-lightning-free",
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
const GEO_BLOCK_ERROR_RE =
  /not available in your country|not available in your region|geo[- ]?block|region.*not supported|unsupported.*(?:country|region)/i;

export function isSensitiveUntrackedPath(rel: string): boolean {
  return (
    SENSITIVE_PATH_RE.test(rel) && !/(^|[\\/])\.env\.example$/i.test(rel)
  );
}

export function parseBoolEnv(raw?: string): boolean {
  return ["1", "true"].includes(raw?.trim().toLowerCase() ?? "");
}

export function parseCsvEnv(raw?: string): string[] {
  return (raw ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

export function detectGeoBlockedError(text?: string): boolean {
  return Boolean(text && GEO_BLOCK_ERROR_RE.test(text));
}

export function detectAuthError(text?: string): boolean {
  if (!text || detectGeoBlockedError(text)) return false;
  return AUTH_ERROR_RE.test(text);
}

/**
 * Resuelve un identificador de modelo explícito (completo `provider/id` o corto `id`)
 * usando el catálogo disponible y el perfil activo como respaldo.
 */
export function resolveRequestedModel(
  rawModel: string,
  entries: readonly CatalogModelSummary[],
  profile: ModelProfile,
): string {
  const trimmed = rawModel.trim();
  if (trimmed.includes("/")) {
    return trimmed;
  }
  const lower = trimmed.toLowerCase();
  const matched = entries.find((e) => {
    const full = e.model.trim().toLowerCase();
    const slash = full.indexOf("/");
    const idPart = slash !== -1 ? full.slice(slash + 1) : full;
    return full === lower || idPart === lower;
  });
  if (matched) {
    return matched.model;
  }
  if (lower.endsWith("-free") || profile === "free") {
    return `opencode/${trimmed}`;
  }
  return `opencode-go/${trimmed}`;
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

function resolveIntEnv(
  env: Record<string, string | undefined>,
  key: string,
  defaultValue: number,
  min: number,
  max: number,
): number {
  const raw = env[key];
  if (raw === undefined || raw.trim() === "") {
    return defaultValue;
  }
  const parsed = Number(raw.trim());
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(
      `${key} inválido: "${raw}". Debe ser un entero entre ${min} y ${max}.`,
    );
  }
  return parsed;
}

export function resolveMaxTimeoutSec(
  env: Record<string, string | undefined> = process.env,
): number {
  return resolveIntEnv(env, "OPENCODE_BRIDGE_MAX_TIMEOUT_SEC", 600, 10, 1800);
}

export function resolveTtftTimeoutSec(
  env: Record<string, string | undefined> = process.env,
): number {
  return resolveIntEnv(env, "OPENCODE_BRIDGE_TTFT_TIMEOUT_SEC", 40, 5, 300);
}

export function resolveIdleTimeoutSec(
  env: Record<string, string | undefined> = process.env,
): number {
  return resolveIntEnv(env, "OPENCODE_BRIDGE_IDLE_TIMEOUT_SEC", 60, 10, 600);
}

export function resolveToolIdleTimeoutSec(
  env: Record<string, string | undefined> = process.env,
): number {
  return resolveIntEnv(
    env,
    "OPENCODE_BRIDGE_TOOL_IDLE_TIMEOUT_SEC",
    120,
    15,
    900,
  );
}

export function resolveLoopThreshold(
  env: Record<string, string | undefined> = process.env,
): number {
  return resolveIntEnv(env, "OPENCODE_BRIDGE_LOOP_THRESHOLD", 3, 2, 10);
}

/**
 * Calcula una huella determinista de la versión y los límites de watchdog activos.
 * Cuando cambia, `ModelTelemetryStore.ensureWatchdogEpoch()` invalida `model_runs` antiguos.
 */
export function computeWatchdogEpoch(
  env: Record<string, string | undefined> = process.env,
  bridgeVersion = "0.3.0",
): string {
  return [
    bridgeVersion,
    `max=${resolveMaxTimeoutSec(env)}`,
    `ttft=${resolveTtftTimeoutSec(env)}`,
    `idle=${resolveIdleTimeoutSec(env)}`,
    `tool=${resolveToolIdleTimeoutSec(env)}`,
    `loop=${resolveLoopThreshold(env)}`,
  ].join("|");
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

  const baseHead = await git(["rev-parse", "HEAD"], worktreeDir);
  let baseRef =
    baseHead.code === 0 && baseHead.stdout.trim()
      ? baseHead.stdout.trim()
      : initialRef;
  const untracked = await git(
    ["ls-files", "--others", "--exclude-standard", "-z"],
    repoPath,
  );
  if (untracked.code === 0 && untracked.stdout) {
    const candidates = untracked.stdout.split("\0").filter(Boolean);
    let copiedCount = 0;
    for (const rel of candidates) {
      if (copiedCount >= MAX_UNTRACKED_FILES) break;
      if (isSensitiveUntrackedPath(rel)) continue;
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
  cfgMaxAgeMs = Math.min(maxAgeMs, 3_600_000),
): Promise<number> {
  let deleted = 0;
  try {
    const names = await fs.readdir(dir);
    for (const name of names) {
      const isPatch = /^opencode-patch-.+\.patch$/.test(name);
      const isCfg = /^opencode-cfg-.+\.json$/.test(name);
      if (!isPatch && !isCfg) continue;
      const threshold = isPatch ? maxAgeMs : cfgMaxAgeMs;
      const fullPath = path.join(dir, name);
      try {
        const st = await fs.stat(fullPath);
        if (nowMs - st.mtimeMs >= threshold) {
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

export async function applySeedPatch(
  worktreeDir: string,
  patchPath: string,
): Promise<string | undefined> {
  const check = await git(
    ["-c", "core.autocrlf=false", "apply", "--check", patchPath],
    worktreeDir,
  );
  if (check.code !== 0) {
    throw new Error(
      `No se pudo re-aplicar el parche del job previo (git apply --check): ${check.stderr.trim() || check.stdout.trim()}`,
    );
  }
  const apply = await git(
    ["-c", "core.autocrlf=false", "apply", patchPath],
    worktreeDir,
  );
  if (apply.code !== 0) {
    throw new Error(
      `No se pudo re-aplicar el parche del job previo (git apply): ${apply.stderr.trim() || apply.stdout.trim()}`,
    );
  }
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
        "bridge-resume-seed",
      ],
      worktreeDir,
    );
    if (committed.code === 0) {
      const head = await git(["rev-parse", "HEAD"], worktreeDir);
      if (head.code === 0 && head.stdout.trim()) {
        return head.stdout.trim();
      }
    }
  }
  return undefined;
}

export async function hasWorktreeChanges(
  worktreeDir: string,
  cleanRef: string,
): Promise<boolean> {
  const [status, head] = await Promise.all([
    git(["status", "--porcelain"], worktreeDir),
    git(["rev-parse", "HEAD"], worktreeDir),
  ]);
  if (status.code === 0 && status.stdout.trim().length > 0) {
    return true;
  }
  if (head.code === 0 && head.stdout.trim() && head.stdout.trim() !== cleanRef) {
    return true;
  }
  return false;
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

interface ResumeContextData {
  prevJobId: string;
  prevAgent: string;
  prevModel?: string;
  prevTier: Tier;
  prevStopReason?: StopReason;
  prevSteps: number;
  prevDiffStat?: string;
  prevSummary: string;
  prevPatchPath?: string;
}

interface JobRecord {
  jobId: string;
  repoPath: string;
  task: string;
  agentProfile: ResolvedAgentProfile;
  agentName: string;
  agentSource: AgentSource;
  agentSelection: AgentSelectionMeta;
  requestedTier?: Tier;
  requestedModel?: string;
  tier: Tier;
  activeTier?: Tier;
  mode: AgentMode;
  maxSteps: number;
  allowAuto: boolean;
  effectiveOpencodeConfig: OpencodeEffectiveConfig;
  timeoutSec: number;
  contextTopic?: string;
  useMemory: boolean;
  require_zdr?: boolean;
  exclude_family?: string;
  resumeFromJobId?: string;
  resumeContext?: ResumeContextData;
  status: JobStatus;
  stopReason?: StopReason;
  modelUsed?: string;
  contextK?: number;
  usage?: SessionUsage;
  totalUsage?: SessionUsageTotal;
  liveProgress?: SessionProgressEvent;
  routingPlan?: RoutingPlan;
  routingAttempts: RoutingAttemptSummary[];
  stdoutSummary: string;
  stderr?: string;
  timedOut?: boolean;
  diffStat?: string;
  patchPath?: string;
  applied: boolean;
  startedAt: number;
  finishedAt?: number;
  waiters: Array<() => void>;
  overhead: OrchestratorOverhead;
  overheadPersisted?: boolean;
}

function truncateSummary(text: string): string {
  return text.length > MAX_STDOUT_CHARS
    ? `${text.slice(0, MAX_STDOUT_CHARS - 3)}...`
    : text;
}

function round6(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function enrichUsageCost(
  usage: SessionUsage,
  model: string,
  entries: readonly CatalogModelSummary[],
): { usage: SessionUsage; contextK?: number } {
  const entry = entries.find((e) => e.model === model);
  let costUsd = Number.isFinite(usage.costUsd) ? Math.max(0, usage.costUsd) : 0;
  if (costUsd === 0 && model.startsWith("opencode-go/")) {
    const inPrice = entry?.inputPrice ?? 0;
    const outPrice = entry?.outputPrice ?? 0;
    costUsd =
      (usage.inputTokens * inPrice + usage.outputTokens * outPrice) / 1_000_000;
  }
  return {
    usage: {
      ...usage,
      costUsd: round6(costUsd),
    },
    contextK: entry?.contextK,
  };
}

export interface SpawnInput {
  task: string;
  agent?: string;
  tier?: Tier;
  model?: string;
  mode?: AgentMode;
  max_steps?: number;
  timeout_sec?: number;
  repo_path?: string;
  context_topic?: string;
  use_memory?: boolean;
  require_zdr?: boolean;
  exclude_family?: string;
  resume_from_job_id?: string;
}

export interface CatalogModelSummary {
  model: string;
  provider?: "opencode" | "opencode-go";
  family?: string;
  zdr?: boolean;
  contextK?: number;
  inputPrice?: number;
  outputPrice?: number;
  reasoning?: boolean;
  activeMultiplier?: number;
  effectiveCost?: number;
  quotaCostPct?: number;
  isAlphaOrBeta?: boolean;
}

export interface CatalogProvider {
  getEffectiveProfileSync(): ModelProfile;
  getCachedTiersSync(profile: ModelProfile): Record<Tier, string[]> | undefined;
  maybeRefreshInBackground(): void;
  notifyGoAuthFailure?(reason?: string): void;
  getModelEntriesSync?(): readonly CatalogModelSummary[];
  hasCachedSnapshotSync?(): boolean;
  ensureInitialized?(timeoutMs?: number): Promise<ModelProfile>;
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
  getModelStats?(opts?: {
    minRuns?: number;
    minSuccessRate?: number;
    windowMs?: number;
  }): Record<string, ModelTelemetryStats>;
  getAgentModelStats?(
    agent: string,
    days?: number,
  ): Record<string, AgentModelPerformance>;
  recordAgentDailyStats?(entry: AgentDailyStatsInput): void;
  recordOrchestratorDailyStats?(entry: OrchestratorOverheadStatsInput): void;
  appendOrchestratorApply?(input: {
    agent: string;
    model: string;
    applyResponseChars: number;
    estimatedTokens: number;
  }): void;
}

const MAX_ATTEMPTS_PER_JOB = 6;
const MAX_HANDOFFS_PER_JOB = 2;

export class BridgeService {
  private readonly jobs = new Map<string, JobRecord>();
  private readonly env: Record<string, string | undefined>;
  private readonly now: () => number;
  private readonly breaker: ProgressiveCircuitBreaker;
  private readonly freePressure: FreePressureTracker;
  private readonly maxConcurrent: number;
  private readonly catalog?: CatalogProvider;
  private readonly memory?: MemoryStoreProvider;
  private readonly telemetry?: TelemetryStoreProvider;
  private readonly homeDir?: string;
  private readonly builtinDir?: string;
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
      homeDir?: string;
      builtinDir?: string;
    },
  ) {
    this.env = opts?.env ?? process.env;
    this.now = opts?.now ?? Date.now;
    this.breaker = new ProgressiveCircuitBreaker(this.now);
    this.freePressure = new FreePressureTracker(
      this.now,
      resolveFreeBurstLimit(this.env),
      resolveFreeBurstWindowMs(this.env),
    );
    this.catalog = opts?.catalog;
    this.memory = opts?.memory;
    this.telemetry = opts?.telemetry;
    this.homeDir = opts?.homeDir;
    this.builtinDir = opts?.builtinDir;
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

    const maxTimeoutSec = resolveMaxTimeoutSec(this.env);
    const timeoutSec = input.timeout_sec ?? Math.min(600, maxTimeoutSec);
    if (
      !Number.isInteger(timeoutSec) ||
      timeoutSec < 10 ||
      timeoutSec > maxTimeoutSec
    ) {
      throw new Error(
        `timeout_sec debe ser un entero entre 10 y ${maxTimeoutSec}.`,
      );
    }

    const resumeId = input.resume_from_job_id?.trim();
    let prevJob: JobRecord | undefined;
    if (resumeId) {
      prevJob = this.jobs.get(resumeId);
      if (!prevJob) {
        throw new Error(`Job previo no encontrado para reanudar: ${resumeId}`);
      }
      if (prevJob.status === "running") {
        throw new Error(
          `No se puede reanudar el job '${resumeId}' porque sigue en estado 'running'.`,
        );
      }
    }

    const repoPath = await resolveRepo(
      input.repo_path?.trim() || prevJob?.repoPath,
      this.env,
    );
    if (prevJob && repoPath !== prevJob.repoPath) {
      throw new Error(
        `repo_path incompatible para reanudar '${resumeId}': el job previo pertenece a '${prevJob.repoPath}'.`,
      );
    }

    const { agents } = discoverAgents({
      repoPath,
      homeDir: this.homeDir,
      builtinDir: this.builtinDir,
    });

    if (input.agent !== undefined && !input.agent.trim()) {
      throw new Error("agent debe ser una cadena no vacía.");
    }
    const requestedAgent = input.agent?.trim();
    let profile: ResolvedAgentProfile;
    let agentSelection: AgentSelectionMeta;

    if (requestedAgent === "auto") {
      const autoPick = selectAgentForTask({
        task,
        mode: input.mode,
        agents,
      });
      profile = autoPick.profile;
      agentSelection = autoPick.selection;
    } else if (requestedAgent) {
      const found = agents.get(requestedAgent);
      if (!found || found.isLegacyAlias) {
        const available = [...agents.values()]
          .filter((a) => !a.isLegacyAlias)
          .map((a) => `${a.name} (${a.source})`)
          .join(", ");
        throw new Error(
          `Agente desconocido: '${requestedAgent}'. Disponibles: ${available || "ninguno"}.`,
        );
      }
      if (input.mode !== undefined && input.mode !== found.mode) {
        throw new Error(
          `Modo incompatible para el agente '${found.name}': declaró '${found.mode}', pero se pasó '${input.mode}'.`,
        );
      }
      profile = found;
      agentSelection = {
        strategy: "explicit",
        selected: found.name,
        source: found.source,
        reason: `explicit:${found.source}`,
      };
    } else if (prevJob && input.mode === undefined) {
      profile = agents.get(prevJob.agentName) ?? prevJob.agentProfile;
      agentSelection = {
        strategy: "explicit",
        selected: profile.name,
        source: profile.source,
        reason: `inherited_from:${prevJob.jobId.slice(0, 8)}`,
      };
    } else {
      const legacyMode = input.mode ?? "worker";
      if (!["readonly", "worker"].includes(legacyMode)) {
        throw new Error(`mode inválido: ${legacyMode}`);
      }
      const aliasName =
        legacyMode === "readonly" ? "subagent-readonly" : "subagent-worker";
      profile = agents.get(aliasName)!;
      agentSelection = {
        strategy: "legacy",
        selected: profile.name,
        source: profile.source,
        reason: `legacy_mode:${legacyMode}`,
      };
    }

    if (input.tier !== undefined && !["free", "fast", "reasoning"].includes(input.tier)) {
      throw new Error(`tier inválido: ${input.tier}`);
    }
    if (input.model !== undefined && !input.model.trim()) {
      throw new Error("model debe ser una cadena no vacía.");
    }
    const requestedModel = input.model?.trim() || undefined;
    const tier = input.tier ?? profile.defaultTier;

    const maxSteps = input.max_steps ?? profile.maxSteps;
    if (!Number.isInteger(maxSteps) || maxSteps < 1 || maxSteps > 30) {
      throw new Error("max_steps debe ser un entero entre 1 y 30.");
    }

    const allowAuto = profile.mode === "worker" || profile.hasShellAllow;
    const effectiveOpencodeConfig = buildEffectiveOpencodeConfig(
      profile,
      maxSteps,
    );

    const resumeContext: ResumeContextData | undefined = prevJob
      ? {
          prevJobId: prevJob.jobId,
          prevAgent: prevJob.agentName,
          prevModel: prevJob.modelUsed,
          prevTier: prevJob.activeTier ?? prevJob.tier,
          prevStopReason: prevJob.stopReason,
          prevSteps: prevJob.usage?.steps ?? 0,
          prevDiffStat: prevJob.diffStat,
          prevSummary: prevJob.stdoutSummary,
          prevPatchPath:
            !prevJob.applied && prevJob.patchPath ? prevJob.patchPath : undefined,
        }
      : undefined;

    const jobId = crypto.randomUUID();
    this.jobs.set(jobId, {
      jobId,
      repoPath,
      task,
      agentProfile: profile,
      agentName: profile.name,
      agentSource: profile.source,
      agentSelection,
      requestedTier: input.tier,
      requestedModel,
      tier,
      mode: profile.mode,
      maxSteps,
      allowAuto,
      effectiveOpencodeConfig,
      timeoutSec,
      contextTopic: input.context_topic?.trim() || undefined,
      useMemory: input.use_memory ?? true,
      require_zdr: input.require_zdr === true ? true : undefined,
      exclude_family: input.exclude_family?.trim() || undefined,
      resumeFromJobId: prevJob?.jobId,
      resumeContext,
      status: "running",
      routingAttempts: [],
      stdoutSummary: "",
      applied: false,
      startedAt: this.now(),
      waiters: [],
      overhead: {
        taskChars: 0,
        spawnResponseChars: 0,
        resultResponseChars: 0,
        applyResponseChars: 0,
        diffPreviewChars: 0,
        includeDiffUsed: false,
        polls: 0,
      },
    });

    void this.runJob(jobId);
    const spawnPayload = {
      job_id: jobId,
      status: "running" as const,
      agent: profile.name,
      agent_source: profile.source,
      tier,
      ...(requestedModel ? { requested_model: requestedModel } : {}),
      mode: profile.mode,
      max_steps: maxSteps,
      repo_path: repoPath,
      ...(resumeId ? { resumed_from_job_id: resumeId } : {}),
    };
    const jobRecord = this.jobs.get(jobId)!;
    jobRecord.overhead.taskChars = task.length;
    jobRecord.overhead.spawnResponseChars = JSON.stringify(spawnPayload).length;
    return spawnPayload;
  }

  private orderModelsByHealthFallback(models: string[]): string[] {
    if (!this.telemetry || models.length <= 1) return models;
    try {
      return this.telemetry.orderByHealth(models);
    } catch {
      return models;
    }
  }

  private recordAttemptStatus(
    model: string,
    tier: Tier,
    attemptStart: number,
    status: TelemetryRunStatus,
  ): void {
    if (this.telemetry) {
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
  }

  private recordDailyAttempt(
    agent: string,
    model: string,
    status: AgentDailyRunStatus,
    usage?: SessionUsage,
  ): void {
    if (!this.telemetry?.recordAgentDailyStats) return;
    try {
      this.telemetry.recordAgentDailyStats({
        agent,
        model,
        status,
        steps: usage?.steps ?? 0,
        inputTokens: usage?.inputTokens ?? 0,
        outputTokens: usage?.outputTokens ?? 0,
        cacheReadTokens: usage?.cacheReadTokens ?? 0,
        costUsd: usage?.costUsd ?? 0,
      });
    } catch {
      // Registro best-effort sin abortar el job
    }
  }

  private persistOrchestrator(job: JobRecord): void {
    if (job.overheadPersisted) return;
    const model = job.modelUsed;
    if (!model) return;
    try {
      this.telemetry?.recordOrchestratorDailyStats?.({
        agent: job.agentName,
        model,
        taskChars: job.overhead.taskChars,
        spawnResponseChars: job.overhead.spawnResponseChars,
        resultResponseChars: job.overhead.resultResponseChars,
        applyResponseChars: job.overhead.applyResponseChars,
        diffPreviewChars: job.overhead.diffPreviewChars,
        polls: job.overhead.polls,
        estimatedTokens: estimateOrchestratorTokens(job.overhead),
      });
      job.overheadPersisted = true;
    } catch {
      // Telemetría best-effort; no aborta el job
    }
  }

  private trackApplyOverhead(job: JobRecord, payload: unknown): void {
    const chars = JSON.stringify(payload).length;
    job.overhead.applyResponseChars += chars;
    if (job.overheadPersisted) {
      try {
        this.telemetry?.appendOrchestratorApply?.({
          agent: job.agentName,
          model: job.modelUsed ?? "none",
          applyResponseChars: chars,
          estimatedTokens: Math.max(1, Math.ceil(chars / 4)),
        });
      } catch {
        // Telemetría best-effort; no aborta el apply
      }
    } else if (job.status !== "running") {
      this.persistOrchestrator(job);
    }
  }

  private buildHandoffTask(
    baseTask: string,
    opts: {
      model: string;
      stopReason: StopReason;
      detail?: string;
      steps: number;
      maxSteps: number;
      stdout: string;
      diffStat?: string;
    },
  ): string {
    const snippet = opts.stdout.trim();
    const compactOut =
      snippet.length > 1200 ? `${snippet.slice(0, 1197)}...` : snippet;
    const header = [
      `## Handoff automático de intento previo (modelo: ${opts.model}, motivo: ${opts.stopReason})`,
      `- Pasos ejecutados antes del corte: ${opts.steps}/${opts.maxSteps}`,
      ...(opts.detail ? [`- Detalle del corte: ${opts.detail} (evita repetir este patrón)`] : []),
      `- Archivos modificados actualmente en el worktree: ${opts.diffStat || "ninguno"}`,
      ...(compactOut ? [`- Avance previo:\n${compactOut}`] : []),
      `Continúa exactamente desde el estado actual del worktree sin rehacer lo ya completado.`,
    ].join("\n");
    return `${header}\n\n${baseTask}`;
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
      const patchBaseRef = created.baseRef;
      let cleanRef = patchBaseRef;

      if (job.resumeContext?.prevPatchPath) {
        const seededRef = await applySeedPatch(
          worktreeDir,
          job.resumeContext.prevPatchPath,
        );
        if (seededRef) {
          cleanRef = seededRef;
        }
      }

      const profileConfig = resolveProfileConfig(this.env);
      if (profileConfig === "auto" && this.catalog?.ensureInitialized) {
        await this.catalog.ensureInitialized(8000);
      }
      let currentProfile: ModelProfile =
        profileConfig === "auto"
          ? (this.catalog?.getEffectiveProfileSync() ?? "free")
          : profileConfig;
      this.catalog?.maybeRefreshInBackground();

      const envRequireZdr = parseBoolEnv(this.env.OPENCODE_BRIDGE_REQUIRE_ZDR);
      const envExcludeModels = parseCsvEnv(this.env.OPENCODE_BRIDGE_EXCLUDE_MODELS);
      const requireZdr = job.require_zdr === true || envRequireZdr;
      const excludeFamilies = [job.exclude_family, job.agentProfile.excludeFamily]
        .map((s) => s?.trim())
        .filter((s): s is string => Boolean(s));

      const applyCandidateFilters = (
        models: readonly string[],
        entries: readonly CatalogModelSummary[],
      ): string[] => {
        let out = filterCandidateModels(models, entries, {
          requireZdr,
          excludeFamily: excludeFamilies[0],
          excludeModels: envExcludeModels,
        });
        for (let idx = 1; idx < excludeFamilies.length; idx++) {
          out = filterCandidateModels(out, entries, {
            excludeFamily: excludeFamilies[idx],
          });
        }
        return out;
      };

      const catalogEntries = this.catalog?.getModelEntriesSync?.() ?? [];
      const resolvedModel = job.requestedModel
        ? resolveRequestedModel(job.requestedModel, catalogEntries, currentProfile)
        : undefined;
      if (resolvedModel?.startsWith("opencode-go/") && currentProfile !== "go") {
        nextStatus = "failed";
        job.stopReason = "error";
        job.stderr =
          `El modelo solicitado '${resolvedModel}' requiere el perfil 'go', pero el perfil activo es 'free'. ` +
          `Verifica tu acceso a OpenCode Go o fuerza OPENCODE_BRIDGE_PROFILE=go en la configuración del MCP.`;
        return;
      }
      const cachedTiers = this.catalog?.getCachedTiersSync(currentProfile);
      const freeModels = applyCandidateFilters(
        resolveTierModels(this.env, cachedTiers, currentProfile).free,
        catalogEntries,
      );
      const freeSnapshot = this.freePressure.getSnapshot(
        freeModels,
        this.breaker.getCooldowns(),
      );

      const rawAllowReasoning =
        this.env.OPENCODE_BRIDGE_ALLOW_REASONING_ESCALATION;
      const allowReasoningEscalation =
        rawAllowReasoning === undefined || rawAllowReasoning.trim() === ""
          ? true
          : !["0", "false", "no"].includes(
              rawAllowReasoning.trim().toLowerCase(),
            );

      const routingPlan = resolveRoutingPlan({
        profile: currentProfile,
        agentProfile: job.agentProfile,
        requestedTier: job.requestedTier,
        maxSteps: job.maxSteps,
        task: job.task,
        isResume: Boolean(job.resumeContext),
        resumePrevStopReason: job.resumeContext?.prevStopReason,
        resumePrevTier: job.resumeContext?.prevTier,
        freePressure: {
          recentFreeRuns: freeSnapshot.recentFreeRuns,
          isUnderPressure: freeSnapshot.isUnderPressure,
          allFreeInCooldown: freeSnapshot.allFreeInCooldown,
        },
        allowReasoningEscalation,
      });
      job.routingPlan = routingPlan;
      job.tier = routingPlan.effectiveTier;

      const ctx =
        this.memory && job.useMemory
          ? this.memory.buildContextBlock({
              repoPath: job.repoPath,
              task: job.task,
              topic: job.contextTopic,
            })
          : "";

      const resumePrefix = job.resumeContext
        ? [
            `## Continuación de sesión previa (${job.resumeContext.prevJobId.slice(0, 8)})`,
            `- Especialista previo: ${job.resumeContext.prevAgent} | Modelo: ${job.resumeContext.prevModel ?? "desconocido"} | Motivo de corte: ${job.resumeContext.prevStopReason ?? "parcial"}`,
            `- Pasos previos: ${job.resumeContext.prevSteps}`,
            ...(job.resumeContext.prevDiffStat
              ? [`- Cambios heredados en este worktree:\n${job.resumeContext.prevDiffStat}`]
              : []),
            ...(job.resumeContext.prevSummary
              ? [
                  `- Última salida previa:\n${
                    job.resumeContext.prevSummary.length > 1000
                      ? `${job.resumeContext.prevSummary.slice(0, 997)}...`
                      : job.resumeContext.prevSummary
                  }`,
                ]
              : []),
          ].join("\n")
        : "";

      const baseEffectiveTask = [
        ctx,
        resumePrefix,
        ctx || resumePrefix ? `## Tarea\n${job.task}` : job.task,
      ]
        .filter(Boolean)
        .join("\n\n");

      const getOrderedCandidatesForTier = (
        tier: Tier,
        profileNow: ModelProfile,
      ): { filtered: string[]; ordered: string[] } => {
        const entriesNow = this.catalog?.getModelEntriesSync?.() ?? catalogEntries;
        const tiersNow = this.catalog?.getCachedTiersSync(profileNow);
        const raw = resolveTierModels(this.env, tiersNow, profileNow)[tier];
        const filtered = applyCandidateFilters(raw, entriesNow);
        const shouldPinExplicit =
          Boolean(resolvedModel) &&
          tier === tierCascade[0] &&
          (job.require_zdr !== true ||
            filterCandidateModels([resolvedModel!], entriesNow, {
              requireZdr: true,
            }).length > 0);
        const pinExplicit = (orderedList: string[]) => {
          if (!shouldPinExplicit || !resolvedModel) {
            return { filtered, ordered: orderedList };
          }
          const lower = resolvedModel.toLowerCase();
          const rest = orderedList.filter((m) => m.toLowerCase() !== lower);
          return {
            filtered: filtered.length > 0 ? filtered : [resolvedModel],
            ordered: [resolvedModel, ...rest],
          };
        };
        if (filtered.length <= 1) {
          return pinExplicit(filtered);
        }
        const isEnvOverride = Boolean(this.env[TIER_ENV_KEYS[tier]]?.trim());

        let modelStats: Record<string, ModelTelemetryStats> | undefined;
        let agentModelStats: Record<string, AgentModelPerformance> | undefined;
        try {
          modelStats = this.telemetry?.getModelStats?.();
        } catch {
          modelStats = undefined;
        }
        try {
          agentModelStats = this.telemetry?.getAgentModelStats?.(job.agentName);
        } catch {
          agentModelStats = undefined;
        }

        // Preserve compatibility with minimal TelemetryStoreProvider mocks that only expose orderByHealth
        if (!modelStats && this.telemetry?.orderByHealth) {
          const fallbackOrdered = this.orderModelsByHealthFallback(filtered);
          return pinExplicit(fallbackOrdered);
        }

        const ordered = scoreCandidateModels(filtered, {
          tier,
          capability: routingPlan.capability,
          signals: routingPlan.signals,
          catalogEntries: entriesNow,
          modelStats,
          agentModelStats,
          preferredModels: job.agentProfile.preferredModels,
          freeModelUsageCounts: freeSnapshot.modelUsageCounts,
          isEnvOverride,
        });
        return pinExplicit(ordered);
      };

      const ttftTimeoutMs = resolveTtftTimeoutSec(this.env) * 1000;
      const idleTimeoutMs =
        (job.agentProfile.idleTimeoutSec ?? resolveIdleTimeoutSec(this.env)) *
        1000;
      const toolIdleTimeoutMs =
        Math.max(
          job.agentProfile.idleTimeoutSec ?? 0,
          resolveToolIdleTimeoutSec(this.env),
        ) * 1000;
      const loopThreshold = resolveLoopThreshold(this.env);

      let tierCascade = [...routingPlan.tierCascade];
      let tierIdx = 0;
      let attempts = 0;
      let handoffs = 0;
      let downgradedToFree = false;
      let currentTask = baseEffectiveTask;
      let lastStopReason: StopReason = "error";
      let lastOut: SessionRunOutput | undefined;
      let anyFilteredCandidates = false;
      const triedModels = new Set<string>();

      const hasMoreCandidates = (fromTierIdx: number): boolean => {
        for (let t = fromTierIdx; t < tierCascade.length; t++) {
          const { ordered } = getOrderedCandidatesForTier(
            tierCascade[t]!,
            currentProfile,
          );
          const remaining = ordered.filter((m) => !triedModels.has(m));
          if (this.breaker.pickAvailable(remaining)) {
            return true;
          }
        }
        return false;
      };

      while (tierIdx < tierCascade.length && attempts < MAX_ATTEMPTS_PER_JOB) {
        const activeTier = tierCascade[tierIdx]!;
        const { filtered, ordered } = getOrderedCandidatesForTier(
          activeTier,
          currentProfile,
        );
        if (filtered.length === 0) {
          if (tierIdx === 0 && tierCascade.length === 1) {
            nextStatus = "failed";
            job.stopReason = "error";
            job.stderr =
              `Filtros de privacidad descartaron todos los candidatos del tier '${activeTier}' ` +
              `(require_zdr=${requireZdr ? "true" : "false"}, ` +
              `exclude_family='${excludeFamilies.join(",") || ""}'). Job abortado sin ejecutar el subagente.`;
            return;
          }
          tierIdx++;
          continue;
        }
        anyFilteredCandidates = true;

        const remainingInTier = ordered.filter((m) => !triedModels.has(m));
        const model = this.breaker.pickAvailable(remainingInTier);
        if (!model) {
          tierIdx++;
          continue;
        }

        triedModels.add(model);
        attempts++;
        job.modelUsed = model;
        job.activeTier = activeTier;
        if (activeTier === "free") {
          this.freePressure.recordFreeAttempt(model);
        }

        const attemptStart = this.now();
        const out = await this.executor.run({
          worktreeDir,
          repoPath: job.repoPath,
          task: currentTask,
          model,
          mode: job.mode,
          timeoutMs: job.timeoutSec * 1000,
          ttftTimeoutMs,
          idleTimeoutMs,
          toolIdleTimeoutMs,
          loopThreshold,
          onProgress: (ev) => {
            job.liveProgress = ev;
          },
          jobId: job.jobId,
          agentName: toCompiledAgentId(job.agentName),
          allowAuto: job.allowAuto,
          maxSteps: job.maxSteps,
          effectiveOpencodeConfig: job.effectiveOpencodeConfig,
        });
        lastOut = out;

        const entriesNow =
          this.catalog?.getModelEntriesSync?.() ?? catalogEntries;
        let enrichedAttemptUsage: SessionUsage | undefined;
        if (out.usage) {
          const enriched = enrichUsageCost(out.usage, model, entriesNow);
          enrichedAttemptUsage = enriched.usage;
          job.usage = enriched.usage;
          job.contextK = enriched.contextK;
          const prev = job.totalUsage;
          job.totalUsage = {
            attempts: (prev?.attempts ?? 0) + 1,
            steps: (prev?.steps ?? 0) + enriched.usage.steps,
            inputTokens: (prev?.inputTokens ?? 0) + enriched.usage.inputTokens,
            outputTokens: (prev?.outputTokens ?? 0) + enriched.usage.outputTokens,
            cacheReadTokens:
              (prev?.cacheReadTokens ?? 0) + enriched.usage.cacheReadTokens,
            costUsd: (prev?.costUsd ?? 0) + enriched.usage.costUsd,
          };
        }

        const stopReason: StopReason = out.usage?.stoppedByMaxSteps
          ? "max_steps"
          : out.stopReason
            ? out.stopReason
            : out.timedOut
              ? "hard_timeout"
              : out.rateLimited || detectRateLimit(out.stderr)
                ? "rate_limited"
                : out.stderr
                  ? "error"
                  : "completed";
        lastStopReason = stopReason;

        const attemptRecord: RoutingAttemptSummary = {
          model,
          tier: activeTier,
          stop_reason: stopReason,
          steps: out.usage?.steps ?? 0,
          duration_ms: this.now() - attemptStart,
        };
        job.routingAttempts.push(attemptRecord);

        if (stopReason === "max_steps") {
          this.recordDailyAttempt(
            job.agentName,
            model,
            "max_steps",
            enrichedAttemptUsage,
          );
          const rawOut = out.stdout?.trim();
          job.stdoutSummary = rawOut
            ? truncateSummary(out.stdout)
            : `[max_steps] Subagente detenido tras alcanzar el límite de ${out.usage?.steps ?? job.maxSteps}/${job.maxSteps} pasos sin síntesis final.`;
          if (job.mode === "worker") {
            const cap = await capturePatch(worktreeDir, patchBaseRef, jobId);
            job.patchPath = cap.patchPath;
            job.diffStat = cap.diffStat;
          }
          job.stopReason = "max_steps";
          nextStatus = "max_steps";
          return;
        }

        const isGoAuthDowngrade = Boolean(
          out.stderr &&
            profileConfig === "auto" &&
            !downgradedToFree &&
            model.startsWith("opencode-go/") &&
            detectAuthError(out.stderr),
        );
        if (!isGoAuthDowngrade) {
          if (stopReason === "completed") {
            this.recordAttemptStatus(model, activeTier, attemptStart, "ok");
            this.recordDailyAttempt(
              job.agentName,
              model,
              "ok",
              enrichedAttemptUsage,
            );
          } else if (stopReason === "hard_timeout") {
            if ((out.usage?.steps ?? 0) < 2) {
              this.recordAttemptStatus(
                model,
                activeTier,
                attemptStart,
                "timed_out",
              );
            }
            this.recordDailyAttempt(
              job.agentName,
              model,
              "timed_out",
              enrichedAttemptUsage,
            );
          } else if (
            stopReason === "ttft_timeout" ||
            stopReason === "idle_stall"
          ) {
            this.recordAttemptStatus(
              model,
              activeTier,
              attemptStart,
              "timed_out",
            );
            this.recordDailyAttempt(
              job.agentName,
              model,
              "timed_out",
              enrichedAttemptUsage,
            );
          } else if (stopReason === "rate_limited") {
            this.recordAttemptStatus(
              model,
              activeTier,
              attemptStart,
              "rate_limited",
            );
            this.recordDailyAttempt(
              job.agentName,
              model,
              "rate_limited",
              enrichedAttemptUsage,
            );
          } else {
            this.recordAttemptStatus(model, activeTier, attemptStart, "failed");
            this.recordDailyAttempt(
              job.agentName,
              model,
              "failed",
              enrichedAttemptUsage,
            );
          }
        }

        const isGeoBlocked =
          stopReason !== "completed" && detectGeoBlockedError(out.stderr);
        if (isGeoBlocked) {
          this.breaker.markTransientFailure(model, 6 * 3_600_000);
          const hasProgress =
            (out.usage?.steps ?? 0) > 0 || (out.stdout?.trim().length ?? 0) > 0;
          if (job.mode === "worker" && !hasProgress) {
            await resetWorktree(worktreeDir, cleanRef);
          }
          if (attempts < MAX_ATTEMPTS_PER_JOB && hasMoreCandidates(tierIdx)) {
            continue;
          }
          nextStatus = "failed";
          job.stopReason = "error";
          job.stdoutSummary = truncateSummary(out.stdout ?? "");
          job.stderr = out.stderr;
          return;
        }

        if (isGoAuthDowngrade) {
          downgradedToFree = true;
          this.catalog?.notifyGoAuthFailure?.(out.stderr);
          currentProfile = "free";
          if (job.mode === "worker") {
            await resetWorktree(worktreeDir, cleanRef);
          }
          const { filtered: freeFiltered } = getOrderedCandidatesForTier(
            activeTier,
            "free",
          );
          if (freeFiltered.length === 0) {
            nextStatus = "failed";
            job.stopReason = "error";
            job.stderr =
              `Tras el downgrade a free, ningún candidato cumple los filtros ` +
              `(require_zdr=${requireZdr ? "true" : "false"}, ` +
              `exclude_family='${excludeFamilies.join(",") || ""}'). Job abortado.`;
            return;
          }
          tierCascade = [activeTier];
          tierIdx = 0;
          triedModels.clear();
          continue;
        }

        if (stopReason === "completed") {
          this.breaker.markSuccess(model);
          job.stdoutSummary = truncateSummary(out.stdout ?? "");
          if (job.mode === "worker") {
            const cap = await capturePatch(worktreeDir, patchBaseRef, jobId);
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
          job.stopReason = "completed";
          nextStatus = "done";
          return;
        }

        if (stopReason === "hard_timeout") {
          nextStatus = "failed";
          job.timedOut = true;
          job.stopReason = "hard_timeout";
          job.stdoutSummary = truncateSummary(out.stdout ?? "");
          job.stderr = out.stderr || "Timeout alcanzado.";
          if (job.mode === "worker") {
            try {
              const cap = await capturePatch(worktreeDir, patchBaseRef, jobId);
              job.patchPath = cap.patchPath;
              job.diffStat = cap.diffStat;
            } catch {
              // No bloquear el reporte de timeout si falla la captura parcial
            }
          }
          return;
        }

        if (stopReason === "ttft_timeout") {
          this.breaker.markTransientFailure(model, 60_000);
          if (job.mode === "worker") {
            await resetWorktree(worktreeDir, cleanRef);
          }
          if (attempts < MAX_ATTEMPTS_PER_JOB && hasMoreCandidates(tierIdx)) {
            continue;
          }
          nextStatus = "failed";
          job.timedOut = true;
          job.stopReason = "ttft_timeout";
          job.stdoutSummary = truncateSummary(out.stdout ?? "");
          job.stderr = out.stderr || "Timeout de arranque (TTFT).";
          return;
        }

        if (
          stopReason === "rate_limited" ||
          stopReason === "idle_stall" ||
          stopReason === "loop_detected"
        ) {
          if (stopReason === "rate_limited") {
            this.breaker.markRateLimited(model, out.stderr);
          } else {
            this.breaker.markTransientFailure(model, 60_000);
          }

          const hasStepProgress = (out.usage?.steps ?? 0) >= 1;
          const hasTextProgress = (out.stdout?.trim().length ?? 0) > 0;
          const hasMeaningfulProgress =
            stopReason === "rate_limited"
              ? hasStepProgress
              : hasStepProgress || hasTextProgress;

          // If a free model stalls or loops, escalate straight to the next tier when available
          if (
            stopReason !== "rate_limited" &&
            activeTier === "free" &&
            tierIdx + 1 < tierCascade.length
          ) {
            tierIdx++;
          }

          const canContinue =
            attempts < MAX_ATTEMPTS_PER_JOB && hasMoreCandidates(tierIdx);

          if (!hasMeaningfulProgress) {
            if (job.mode === "worker") {
              await resetWorktree(worktreeDir, cleanRef);
            }
            if (canContinue) {
              continue;
            }
          } else if (canContinue && handoffs < MAX_HANDOFFS_PER_JOB) {
            handoffs++;
            attemptRecord.handoff = true;
            let partialStat: string | undefined;
            if (job.mode === "worker") {
              try {
                await git(["add", "-N", "."], worktreeDir);
                const st = await git(
                  ["-c", "core.autocrlf=false", "diff", "--stat", patchBaseRef],
                  worktreeDir,
                );
                if (st.code === 0) partialStat = st.stdout.trim() || undefined;
              } catch {
                // Best effort diff stat
              }
            }
            currentTask = this.buildHandoffTask(baseEffectiveTask, {
              model,
              stopReason,
              detail: out.loopDetail || out.stderr,
              steps: out.usage?.steps ?? 0,
              maxSteps: job.maxSteps,
              stdout: out.stdout ?? "",
              diffStat: partialStat,
            });
            continue;
          }

          // Cannot retry/handoff further: preserve partial state & stop cleanly
          nextStatus = stopReason === "rate_limited" ? "rate_limited" : "failed";
          job.timedOut = stopReason === "idle_stall";
          job.stopReason = stopReason;
          job.stdoutSummary = truncateSummary(out.stdout ?? "");
          job.stderr = out.stderr;
          if (job.mode === "worker") {
            try {
              const cap = await capturePatch(worktreeDir, patchBaseRef, jobId);
              job.patchPath = cap.patchPath;
              job.diffStat = cap.diffStat;
            } catch {
              // Best effort capture
            }
          }
          return;
        }

        // Plain error
        nextStatus = "failed";
        job.stopReason = "error";
        job.stdoutSummary = truncateSummary(out.stdout ?? "");
        job.stderr = out.stderr;
        if (job.mode === "worker") {
          try {
            if (await hasWorktreeChanges(worktreeDir, cleanRef)) {
              const cap = await capturePatch(worktreeDir, patchBaseRef, jobId);
              job.patchPath = cap.patchPath;
              job.diffStat = cap.diffStat;
            }
          } catch {
            // Best effort capture
          }
        }
        return;
      }

      if (!anyFilteredCandidates) {
        nextStatus = "failed";
        job.stopReason = "error";
        job.stderr =
          `Filtros de privacidad descartaron todos los candidatos disponibles ` +
          `(require_zdr=${requireZdr ? "true" : "false"}, ` +
          `exclude_family='${excludeFamilies.join(",") || ""}'). Job abortado sin ejecutar el subagente.`;
        return;
      }

      if (lastStopReason === "rate_limited" || attempts === 0) {
        nextStatus = "rate_limited";
        job.stopReason = "rate_limited";
        job.stderr =
          attempts === 0
            ? "Todos los modelos del tier están en enfriamiento por cuota."
            : "Todos los modelos disponibles devolvieron límite de cuota.";
        if (job.mode === "worker" && lastOut) {
          try {
            const cap = await capturePatch(worktreeDir, patchBaseRef, jobId);
            job.patchPath = cap.patchPath;
            job.diffStat = cap.diffStat;
          } catch {
            // Best effort
          }
        }
        return;
      }

      nextStatus = "failed";
      job.stopReason = lastStopReason;
      job.timedOut =
        lastStopReason === "ttft_timeout" || lastStopReason === "idle_stall";
      job.stdoutSummary = truncateSummary(lastOut?.stdout ?? "");
      job.stderr = lastOut?.stderr || `Job detenido (${lastStopReason}).`;
      if (job.mode === "worker") {
        try {
          const cap = await capturePatch(worktreeDir, patchBaseRef, jobId);
          job.patchPath = cap.patchPath;
          job.diffStat = cap.diffStat;
        } catch {
          // Best effort
        }
      }
    } catch (err) {
      nextStatus = "failed";
      job.stopReason = "error";
      job.stderr = err instanceof Error ? err.message : String(err);
    } finally {
      if (worktreeDir) {
        try {
          await cleanupWorktree(job.repoPath, worktreeDir);
        } catch {
          // La limpieza es best-effort; no debe dejar el job en "running" ni el slot retenido
        }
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
    job.overhead.polls += 1;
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
    if (diffPreview !== undefined) {
      job.overhead.includeDiffUsed = true;
      job.overhead.diffPreviewChars = diffPreview.length;
    }
    let usagePayload:
      | {
          steps: number;
          max_steps: number;
          input_tokens: number;
          output_tokens: number;
          cache_read_tokens: number;
          context_pct?: number;
          cost_usd: number;
          stopped_by_max_steps?: true;
        }
      | undefined;

    if (job.usage) {
      const contextPct =
        job.contextK && job.contextK > 0
          ? Math.round(
              (job.usage.lastStepContextTokens / (job.contextK * 1000)) *
                100 *
                100,
            ) / 100
          : undefined;
      usagePayload = {
        steps: job.usage.steps,
        max_steps: job.maxSteps,
        input_tokens: job.usage.inputTokens,
        output_tokens: job.usage.outputTokens,
        cache_read_tokens: job.usage.cacheReadTokens,
        ...(contextPct !== undefined ? { context_pct: contextPct } : {}),
        cost_usd: round6(job.usage.costUsd),
        ...(job.usage.stoppedByMaxSteps
          ? { stopped_by_max_steps: true as const }
          : {}),
      };
    }

    let usageTotalPayload:
      | {
          attempts: number;
          steps: number;
          input_tokens: number;
          output_tokens: number;
          cache_read_tokens: number;
          cost_usd: number;
        }
      | undefined;

    if (job.totalUsage && job.totalUsage.attempts > 0) {
      usageTotalPayload = {
        attempts: job.totalUsage.attempts,
        steps: job.totalUsage.steps,
        input_tokens: job.totalUsage.inputTokens,
        output_tokens: job.totalUsage.outputTokens,
        cache_read_tokens: job.totalUsage.cacheReadTokens,
        cost_usd: round6(job.totalUsage.costUsd),
      };
    }

    const nowMs = this.now();
    const progressPayload =
      job.status === "running"
        ? {
            steps: job.liveProgress?.steps ?? 0,
            max_steps: job.maxSteps,
            elapsed_sec: Math.max(0, Math.round((nowMs - job.startedAt) / 1000)),
            idle_sec: Math.max(
              0,
              Math.round(
                (nowMs - (job.liveProgress?.lastEventAt ?? job.startedAt)) /
                  1000,
              ),
            ),
            last_event: job.liveProgress?.lastEventType ?? "starting",
            ...(job.liveProgress?.activeTool
              ? { active_tool: job.liveProgress.activeTool }
              : {}),
          }
        : undefined;

    const routingPayload = job.routingPlan
      ? {
          ...(job.routingPlan.requestedTier
            ? { requested_tier: job.routingPlan.requestedTier }
            : {}),
          ...(job.requestedModel
            ? { requested_model: job.requestedModel }
            : {}),
          effective_tier: job.activeTier ?? job.routingPlan.effectiveTier,
          ...(job.routingPlan.promotedFrom
            ? { promoted_from: job.routingPlan.promotedFrom }
            : {}),
          promotion_reasons: job.routingPlan.promotionReasons,
          agent_selection: job.agentSelection,
          attempts: job.routingAttempts,
        }
      : undefined;

    const canResume =
      job.status !== "running" &&
      job.status !== "done" &&
      Boolean(job.patchPath || job.stdoutSummary || job.usage?.steps);

    const payload = {
      job_id: job.jobId,
      status: job.status,
      ...(job.stopReason ? { stop_reason: job.stopReason } : {}),
      ...(job.timedOut ? { timed_out: true } : {}),
      agent: job.agentName,
      agent_source: job.agentSource,
      ...(job.modelUsed ? { model: job.modelUsed } : {}),
      ...(progressPayload ? { progress: progressPayload } : {}),
      ...(routingPayload ? { routing: routingPayload } : {}),
      stdout_summary: job.stdoutSummary,
      ...(job.stderr ? { stderr: job.stderr } : {}),
      ...(job.diffStat !== undefined ? { diff_stat: job.diffStat } : {}),
      ...(diffPreview !== undefined ? { diff_preview: diffPreview } : {}),
      ...(usagePayload ? { usage: usagePayload } : {}),
      ...(usageTotalPayload ? { usage_total: usageTotalPayload } : {}),
      has_patch: Boolean(job.patchPath),
      applied: job.applied,
      ...(job.status !== "running" ? { can_resume: canResume } : {}),
    };

    job.overhead.resultResponseChars += JSON.stringify(payload).length;

    if (job.status !== "running" && !job.overheadPersisted) {
      this.persistOrchestrator(job);
    }

    return {
      ...payload,
      orchestrator: buildOrchestratorPayload(job.overhead),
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

  async applyAgentChanges(
    jobId: string,
    opts?: { allowPartial?: boolean },
  ): Promise<ApplyAgentChangesResult> {
    const job = this.jobs.get(jobId);
    if (!job) {
      return { job_id: jobId, applied: false, error: `Job no encontrado: ${jobId}` };
    }
    const track = <T>(payload: T): T => {
      this.trackApplyOverhead(job, payload);
      return payload;
    };
    if (job.mode !== "worker") {
      return track({
        job_id: jobId,
        applied: false,
        error: "No se pueden aplicar cambios de un job en modo 'readonly'.",
      });
    }
    if (job.applied) {
      return track({
        job_id: jobId,
        applied: false,
        error: "Los cambios de este job ya fueron aplicados.",
      });
    }
    if (job.status !== "done") {
      if (!job.patchPath) {
        return track({
          job_id: jobId,
          applied: false,
          error: `El job está en estado '${job.status}'${job.stopReason ? ` (${job.stopReason})` : ""}, debe ser 'done'.`,
        });
      }
      if (opts?.allowPartial !== true) {
        return track({
          job_id: jobId,
          applied: false,
          error:
            `El job finalizó en estado parcial '${job.status}'` +
            `${job.stopReason ? ` (${job.stopReason})` : ""}. ` +
            `Pasa allow_partial: true tras revisar diff_preview si deseas aplicarlo, o reanuda con resume_from_job_id.`,
        });
      }
    }
    if (!job.patchPath) {
      job.applied = true;
      return track({
        job_id: jobId,
        applied: true,
        message: "No hubo cambios que aplicar.",
      });
    }

    try {
      await applyPatch(job.repoPath, job.patchPath);
      job.applied = true;
      job.patchPath = undefined;
      return track({
        job_id: jobId,
        applied: true,
        message: "Parche aplicado limpiamente y archivo temporal eliminado.",
      });
    } catch (err) {
      return track({
        job_id: jobId,
        applied: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

export interface AgentSummaryItem {
  name: string;
  source: AgentSource;
  mode: AgentMode;
  tier: Tier;
  max_steps: number;
  description: string;
  tags?: string[];
  preferred_models?: string[];
  exclude_family?: string;
  allow_escalation?: boolean;
  idle_timeout_sec?: number;
}

export interface ModelMatrixSnapshotLike {
  accessMode: AccessMode;
  profile: ModelProfile;
  profileSource: "auto" | "env";
  goDetection: unknown;
  updatedAt: string;
  source: string;
  envVars: unknown;
  tiers: Record<ModelProfile, Record<Tier, string[]>>;
  matrixMarkdown: string;
}

const SOURCE_ORDER: Record<AgentSource, number> = {
  project: 0,
  global: 1,
  builtin: 2,
};

/**
 * Builds the `get_model_matrix` payload cleanly with injectable dependencies for tests.
 */
export async function buildModelMatrixResponse(opts: {
  repoPath?: string;
  view?: "full" | "agents";
  refresh?: boolean;
  resetTelemetry?: boolean;
  env?: Record<string, string | undefined>;
  homeDir?: string;
  builtinDir?: string;
  resolveRepoFn?: (
    raw?: string,
    env?: Record<string, string | undefined>,
  ) => Promise<string>;
  catalog: {
    getSnapshot(opts?: { refresh?: boolean }): Promise<ModelMatrixSnapshotLike>;
    getCachePaths(): unknown;
  };
  telemetry?: {
    getModelStats(): Record<string, unknown>;
    getAgentStats?(days?: number): Record<string, AgentTelemetryStats>;
    clear?(): { deleted: number };
    getOrchestratorStats?(days?: number): Record<string, unknown>;
  };
  getCooldowns?: () => Record<string, number>;
}): Promise<Record<string, unknown>> {
  const env = opts.env ?? process.env;
  const view = opts.view ?? "full";
  let telemetryReset: { cleared: true; deleted: number } | undefined;
  if (opts.resetTelemetry === true && opts.telemetry?.clear) {
    try {
      const cleared = opts.telemetry.clear();
      telemetryReset = { cleared: true, deleted: cleared.deleted };
    } catch {
      // No bloquear la respuesta si falla la limpieza
    }
  }
  const resolvedRepo = opts.repoPath?.trim()
    ? await (opts.resolveRepoFn ?? resolveRepo)(opts.repoPath, env)
    : undefined;

  const discovered = discoverAgents({
    repoPath: resolvedRepo,
    homeDir: opts.homeDir,
    builtinDir: opts.builtinDir,
  });

  const agents: AgentSummaryItem[] = [...discovered.agents.values()]
    .filter((a) => !a.isLegacyAlias)
    .sort((a, b) => {
      const s = SOURCE_ORDER[a.source] - SOURCE_ORDER[b.source];
      return s !== 0 ? s : a.name.localeCompare(b.name);
    })
    .map((a) => ({
      name: a.name,
      source: a.source,
      mode: a.mode,
      tier: a.defaultTier,
      max_steps: a.maxSteps,
      description: a.description,
      ...(a.tags ? { tags: a.tags } : {}),
      ...(a.preferredModels ? { preferred_models: a.preferredModels } : {}),
      ...(a.excludeFamily ? { exclude_family: a.excludeFamily } : {}),
      ...(a.allowEscalation !== undefined
        ? { allow_escalation: a.allowEscalation }
        : {}),
      ...(a.idleTimeoutSec !== undefined
        ? { idle_timeout_sec: a.idleTimeoutSec }
        : {}),
    }));

  const warnings: AgentDiscoveryWarning[] = discovered.warnings;

  if (view === "agents") {
    return {
      view: "agents",
      ...(resolvedRepo ? { repo_path: resolvedRepo } : {}),
      agents,
      warnings,
      ...(telemetryReset ? { telemetry_reset: telemetryReset } : {}),
    };
  }

  const snap = await opts.catalog.getSnapshot({ refresh: opts.refresh });
  let modelTelemetry: Record<string, unknown> = {};
  try {
    modelTelemetry = opts.telemetry?.getModelStats() ?? {};
  } catch {
    modelTelemetry = {};
  }
  let agentTelemetry: Record<string, AgentTelemetryStats> = {};
  try {
    agentTelemetry = opts.telemetry?.getAgentStats?.(7) ?? {};
  } catch {
    agentTelemetry = {};
  }
  let orchestratorTelemetry: Record<string, unknown> = {};
  try {
    orchestratorTelemetry = opts.telemetry?.getOrchestratorStats?.(7) ?? {};
  } catch {
    orchestratorTelemetry = {};
  }

  return {
    access_mode: snap.accessMode,
    profile: snap.profile,
    profile_source: snap.profileSource,
    go_detection: snap.goDetection,
    updated_at: snap.updatedAt,
    source: snap.source,
    env_vars: snap.envVars,
    tiers: resolveTierModels(env, snap.tiers[snap.profile], snap.profile),
    cooldowns: opts.getCooldowns?.() ?? {},
    cache_files: opts.catalog.getCachePaths(),
    matrix_markdown: snap.matrixMarkdown,
    telemetry: modelTelemetry,
    agents,
    warnings,
    telemetry_by_agent: agentTelemetry,
    ...(telemetryReset ? { telemetry_reset: telemetryReset } : {}),
    orchestrator_overhead: orchestratorTelemetry,
  };
}
