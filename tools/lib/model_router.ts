import type { AgentSource, ResolvedAgentProfile } from "./agent_registry.ts";
import type { CatalogModelSummary, ModelProfile, Tier } from "./bridge_core.ts";
import type {
  AgentModelPerformance,
  ModelTelemetryStats,
} from "./telemetry_store.ts";

export type StopReason =
  | "completed"
  | "max_steps"
  | "ttft_timeout"
  | "idle_stall"
  | "loop_detected"
  | "hard_timeout"
  | "rate_limited"
  | "error";

export type AgentCapabilityKind = "explore" | "docs" | "review" | "code" | "deep";

export interface TaskSignals {
  charLength: number;
  fileRefCount: number;
  bulletCount: number;
  isExtensive: boolean;
  isComplexReasoning: boolean;
  reasons: string[];
}

export interface AgentSelectionMeta {
  strategy: "auto" | "explicit" | "legacy";
  selected: string;
  source: AgentSource;
  reason: string;
}

export interface RoutingAttemptSummary {
  model: string;
  tier: Tier;
  stop_reason: StopReason;
  steps: number;
  duration_ms: number;
  handoff?: boolean;
}

export interface RoutingPlan {
  requestedTier?: Tier;
  agentDefaultTier: Tier;
  effectiveTier: Tier;
  promotedFrom?: Tier;
  promotionReasons: string[];
  tierCascade: Tier[];
  signals: TaskSignals;
  capability: AgentCapabilityKind;
}

const FILE_REF_RE =
  /(?:^|[\s`"'(])([\w./-]+(?:\/[\w./-]+|\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|md|json|ya?ml|sql|css|html|sh)))\b/gi;
const BULLET_LINE_RE = /^\s*(?:[-*•]|\d+[.)])\s+/;
const EXTENSIVE_TASK_RE =
  /\b(todos los|toda la|cada archivo|m[uú]ltiples|multi-?archivo|migra\w*|renombra\w*\s+todo|en lote|batch|masiv\w*|extens\w*|todo el repo|across all|every file|entire codebase|refactor\w*)\b/i;
const COMPLEX_REASONING_RE =
  /\b(race condition|deadlock|memory leak|causa ra[ií]z|root cause|concurren\w*|seguridad|vulnerabilidad|security|arquitectura|corrupci[oó]n|intermitente|flaky|regresi[oó]n|regression|stack ?trace)\b/i;

const DEEP_AGENT_RE =
  /\b(debug|bug|root[- ]?cause|causa ra[ií]z|stacktrace|diagnos\w*|deadlock|race|leak|architect\w*|arquitectura|forens\w*)\b/i;
const REVIEW_AGENT_RE =
  /\b(review\w*|revis\w*|audit\w*|diff|security|seguridad|lint\w*|inspect\w*)\b/i;
const DOCS_AGENT_RE =
  /\b(doc|docs|readme|markdown|guide|gu[ií]a|comment\w*|comentario\w*|changelog)\b/i;

const WORKER_INTENT_RE =
  /\b(implement\w*|crea\w*|create|add|a[ñn]ade|fix\w*|corrige|arregla|edit\w*|edita|modific\w*|actualiza|update|refactor\w*|migra\w*|write\s+tests?|escribe\s+tests?|document\w*)\b/i;

function normalizeText(raw: string): string {
  return raw
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
}

function tokenizeWords(raw: string): Set<string> {
  const tokens = normalizeText(raw).match(/[a-z0-9_-]{3,}/g) ?? [];
  return new Set(tokens);
}

/**
 * Extracts deterministic complexity and scope signals from a task prompt.
 */
export function analyzeTaskSignals(opts: {
  task: string;
  maxSteps: number;
  isResume?: boolean;
  resumePrevStopReason?: StopReason;
}): TaskSignals {
  const task = opts.task ?? "";
  const charLength = task.length;

  const fileRefs = new Set<string>();
  for (const match of task.matchAll(FILE_REF_RE)) {
    const ref = match[1]?.trim();
    if (ref) fileRefs.add(ref.toLowerCase());
  }
  const fileRefCount = fileRefs.size;

  const bulletCount = task
    .split(/\r?\n/)
    .filter((line) => BULLET_LINE_RE.test(line)).length;

  const reasons: string[] = [];
  if (charLength >= 600) reasons.push(`prompt_extenso(${charLength}_chars)`);
  if (fileRefCount >= 3) reasons.push(`multi_archivo(${fileRefCount}_rutas)`);
  if (bulletCount >= 4) reasons.push(`multi_paso(${bulletCount}_items)`);
  if (opts.maxSteps >= 10) reasons.push(`max_steps_alto(${opts.maxSteps})`);
  if (EXTENSIVE_TASK_RE.test(task)) reasons.push("alcance_masivo_o_refactor");

  const isExtensive = reasons.length > 0;

  const complexReasons: string[] = [];
  if (COMPLEX_REASONING_RE.test(task)) {
    complexReasons.push("complejidad_tecnica_alta");
  }
  if (
    opts.isResume &&
    (opts.resumePrevStopReason === "loop_detected" ||
      opts.resumePrevStopReason === "idle_stall")
  ) {
    complexReasons.push(`reanudacion_tras_${opts.resumePrevStopReason}`);
  }

  return {
    charLength,
    fileRefCount,
    bulletCount,
    isExtensive,
    isComplexReasoning: complexReasons.length > 0,
    reasons: [...reasons, ...complexReasons],
  };
}

/**
 * Infers a generic capability profile for any built-in or custom agent using its declared metadata.
 */
export function inferAgentCapabilityProfile(
  profile: ResolvedAgentProfile,
): AgentCapabilityKind {
  const combined = normalizeText(
    [profile.name, profile.description, ...(profile.tags ?? [])].join(" "),
  );

  if (profile.mode === "readonly") {
    if (profile.defaultTier === "reasoning" || DEEP_AGENT_RE.test(combined)) {
      return "deep";
    }
    if (profile.hasShellAllow || REVIEW_AGENT_RE.test(combined)) {
      return "review";
    }
    if (DOCS_AGENT_RE.test(combined)) {
      return "docs";
    }
    return "explore";
  }

  if (!profile.hasShellAllow && DOCS_AGENT_RE.test(combined)) {
    return "docs";
  }
  if (DEEP_AGENT_RE.test(combined) && profile.defaultTier === "reasoning") {
    return "deep";
  }
  return "code";
}

const DOMAIN_SYNONYMS: ReadonlyArray<{
  taskRe: RegExp;
  agentKeywords: string[];
}> = [
  {
    taskRe: /\b(bug|error|fallo|crash|exception|stack ?trace|causa raiz|root cause|diagnos)/i,
    agentKeywords: ["bug", "debug", "diagnos", "trace", "error", "hunter", "root"],
  },
  {
    taskRe: /\b(review|revis|audit|diff|hallazgo|pr\b|seguridad|security|sql|migraci)/i,
    agentKeywords: ["review", "audit", "diff", "security", "sql", "revis"],
  },
  {
    taskRe: /\b(refactor|limpi|cleanup|duplic|extrae|extract|reestruct)/i,
    agentKeywords: ["refactor", "clean", "limpi", "structure"],
  },
  {
    taskRe: /\b(test|tests|prueba|pruebas|spec|tdd|coverage|vitest|jest|bun test)/i,
    agentKeywords: ["test", "spec", "tdd", "qa", "coverage"],
  },
  {
    taskRe: /\b(doc|docs|readme|markdown|comentario|guide|guia|changelog)/i,
    agentKeywords: ["doc", "docs", "readme", "markdown", "comment"],
  },
  {
    taskRe: /\b(busca|buscar|localiza|encuentra|donde|where|find|search|symbol|simbolo|dependen)/i,
    agentKeywords: ["scout", "search", "explore", "locate", "find", "grep"],
  },
  {
    taskRe: /\b(implement|crea|create|add|feature|fix|corrige|construy|build)/i,
    agentKeywords: ["implement", "build", "feature", "code", "worker", "fix"],
  },
];

/**
 * Selects the best matching discovered agent for `agent: "auto"`, prioritizing Project > Global > Built-in
 * whenever custom agents match the task domain.
 */
export function selectAgentForTask(opts: {
  task: string;
  mode?: "readonly" | "worker";
  agents: ReadonlyMap<string, ResolvedAgentProfile>;
}): { profile: ResolvedAgentProfile; selection: AgentSelectionMeta } {
  const candidates = [...opts.agents.values()].filter(
    (a) => !a.isLegacyAlias && (!opts.mode || a.mode === opts.mode),
  );
  if (candidates.length === 0) {
    throw new Error(
      opts.mode
        ? `No hay agentes disponibles para mode='${opts.mode}'.`
        : "No hay agentes descubiertos disponibles.",
    );
  }

  const taskNorm = normalizeText(opts.task);
  const taskTokens = tokenizeWords(opts.task);
  const prefersWorker =
    opts.mode === "worker" ||
    (opts.mode === undefined && WORKER_INTENT_RE.test(taskNorm));

  let best = candidates[0]!;
  let bestScore = -Infinity;
  let bestReason = "fallback_default";

  for (const agent of candidates) {
    const agentTokens = new Set<string>([
      ...tokenizeWords(agent.name.replace(/[-_]/g, " ")),
      ...tokenizeWords(agent.description),
      ...(agent.tags ?? []).flatMap((t) => [...tokenizeWords(t)]),
    ]);

    let matchScore = 0;
    const matchedReasons: string[] = [];

    // Direct name mention in task
    const agentNormName = normalizeText(agent.name);
    if (taskNorm.includes(agentNormName)) {
      matchScore += 30;
      matchedReasons.push(`mencion_directa:${agent.name}`);
    }

    // Tag overlap
    for (const tag of agent.tags ?? []) {
      const tagNorm = normalizeText(tag);
      if (taskTokens.has(tagNorm) || taskNorm.includes(tagNorm)) {
        matchScore += 14;
        matchedReasons.push(`tag:${tag}`);
      }
    }

    // Description / name token overlap
    let overlapCount = 0;
    for (const tok of taskTokens) {
      if (agentTokens.has(tok)) overlapCount++;
    }
    if (overlapCount > 0) {
      matchScore += Math.min(20, overlapCount * 6);
      matchedReasons.push(`tokens:${overlapCount}`);
    }

    // Domain semantic bucket boost
    const combinedAgent = normalizeText(
      [agent.name, agent.description, ...(agent.tags ?? [])].join(" "),
    );
    for (const bucket of DOMAIN_SYNONYMS) {
      if (
        bucket.taskRe.test(taskNorm) &&
        bucket.agentKeywords.some((kw) => combinedAgent.includes(kw))
      ) {
        matchScore += 12;
        matchedReasons.push(`dominio:${bucket.agentKeywords[0]}`);
      }
    }

    // Precedence bonus (Project > Global > Built-in) applies when there is semantic relevance,
    // or a modest bias so custom agents aren't ignored when modes align.
    const sourceBonus =
      matchScore > 0
        ? agent.source === "project"
          ? 25
          : agent.source === "global"
            ? 15
            : 0
        : agent.source === "project"
          ? 4
          : agent.source === "global"
            ? 2
            : 0;

    // Mode alignment when caller didn't constrain mode
    const modeBias =
      opts.mode === undefined
        ? prefersWorker
          ? agent.mode === "worker"
            ? 8
            : 0
          : agent.mode === "readonly"
            ? 8
            : 0
        : 0;

    // Built-in default fallbacks when nothing matched semantically
    const defaultBias =
      matchScore === 0
        ? prefersWorker && agent.name === "implementer"
          ? 5
          : !prefersWorker && agent.name === "scout"
            ? 5
            : 0
        : 0;

    const total = matchScore + sourceBonus + modeBias + defaultBias;
    if (total > bestScore) {
      bestScore = total;
      best = agent;
      bestReason =
        matchedReasons.length > 0
          ? `${agent.source}:${matchedReasons.slice(0, 3).join("+")}`
          : `${agent.source}:default_${agent.mode}`;
    }
  }

  return {
    profile: best,
    selection: {
      strategy: "auto",
      selected: best.name,
      source: best.source,
      reason: bestReason,
    },
  };
}

export function resolveFreeBurstLimit(
  env: Record<string, string | undefined> = process.env,
): number {
  const raw = env.OPENCODE_BRIDGE_FREE_BURST_LIMIT;
  if (!raw || !raw.trim()) return 3;
  const parsed = Number(raw.trim());
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 20 ? parsed : 3;
}

export function resolveFreeBurstWindowMs(
  env: Record<string, string | undefined> = process.env,
): number {
  const raw = env.OPENCODE_BRIDGE_FREE_BURST_WINDOW_SEC;
  if (!raw || !raw.trim()) return 600_000;
  const parsed = Number(raw.trim());
  return Number.isInteger(parsed) && parsed >= 60 && parsed <= 3600
    ? parsed * 1000
    : 600_000;
}

/**
 * Tracks recent pressure on the `free` tier using a sliding window to detect repetitive bursts
 * and distribute load across healthy free models.
 */
export class FreePressureTracker {
  private readonly events: Array<{ at: number; model: string }> = [];

  constructor(
    private readonly now: () => number = Date.now,
    private readonly burstLimit = 3,
    private readonly windowMs = 600_000,
  ) {}

  private prune(current = this.now()): void {
    const cutoff = current - this.windowMs;
    while (this.events.length > 0 && this.events[0]!.at < cutoff) {
      this.events.shift();
    }
  }

  recordFreeAttempt(model: string): void {
    const current = this.now();
    this.prune(current);
    this.events.push({ at: current, model });
  }

  getSnapshot(
    freeModels: readonly string[],
    cooldowns: Readonly<Record<string, number>>,
  ): {
    recentFreeRuns: number;
    cooldownCount: number;
    cooldownRatio: number;
    isUnderPressure: boolean;
    allFreeInCooldown: boolean;
    modelUsageCounts: Record<string, number>;
  } {
    const current = this.now();
    this.prune(current);
    const modelUsageCounts: Record<string, number> = {};
    for (const ev of this.events) {
      modelUsageCounts[ev.model] = (modelUsageCounts[ev.model] ?? 0) + 1;
    }

    let cooldownCount = 0;
    for (const m of freeModels) {
      if ((cooldowns[m] ?? 0) > 0) cooldownCount++;
    }
    const cooldownRatio =
      freeModels.length > 0 ? cooldownCount / freeModels.length : 0;
    const allFreeInCooldown =
      freeModels.length > 0 && cooldownCount >= freeModels.length;
    const isUnderPressure =
      this.events.length >= this.burstLimit || cooldownRatio >= 0.5;

    return {
      recentFreeRuns: this.events.length,
      cooldownCount,
      cooldownRatio,
      isUnderPressure,
      allFreeInCooldown,
      modelUsageCounts,
    };
  }
}

const PROGRESSIVE_COOLDOWN_MS = [120_000, 300_000, 900_000] as const;

export function parseRetryAfterMs(stderr?: string): number | undefined {
  if (!stderr) return undefined;
  const match =
    /(?:retry[- ]after|try again in|espera)\s*[:=]?\s*(\d+)\s*(ms|s|sec|seconds|segundos|m|min|minutes|minutos)?/i.exec(
      stderr,
    );
  if (!match) return undefined;
  const val = Number(match[1]);
  if (!Number.isFinite(val) || val <= 0) return undefined;
  const unit = (match[2] ?? "s").toLowerCase();
  const ms = unit.startsWith("ms")
    ? val
    : unit.startsWith("m")
      ? val * 60_000
      : val * 1000;
  return Math.max(30_000, Math.min(1_800_000, Math.round(ms)));
}

/**
 * Progressive circuit breaker: backs off 2m -> 5m -> 15m across consecutive quota failures
 * and resets strikes on success. Supports transient cooldowns for TTFT hangs.
 */
export class ProgressiveCircuitBreaker {
  private readonly cooldowns = new Map<string, number>();
  private readonly strikes = new Map<string, number>();

  constructor(
    private readonly now: () => number = Date.now,
    private readonly scheduleMs: readonly number[] = PROGRESSIVE_COOLDOWN_MS,
  ) {}

  pickAvailable(models: readonly string[]): string | undefined {
    const current = this.now();
    return models.find((m) => (this.cooldowns.get(m) ?? 0) <= current);
  }

  markRateLimited(model: string, stderr?: string): number {
    const nextStrike = (this.strikes.get(model) ?? 0) + 1;
    this.strikes.set(model, nextStrike);
    const idx = Math.min(nextStrike - 1, this.scheduleMs.length - 1);
    const baseMs = this.scheduleMs[idx] ?? 900_000;
    const hintMs = parseRetryAfterMs(stderr) ?? 0;
    const durationMs = Math.max(baseMs, hintMs);
    this.cooldowns.set(model, this.now() + durationMs);
    return durationMs;
  }

  markTransientFailure(model: string, cooldownMs = 60_000): void {
    const until = this.now() + Math.max(5_000, cooldownMs);
    const existing = this.cooldowns.get(model) ?? 0;
    this.cooldowns.set(model, Math.max(existing, until));
  }

  markSuccess(model: string): void {
    this.strikes.delete(model);
    this.cooldowns.delete(model);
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

/**
 * Resolves the initial tier, proactive promotions, and fallback escalation cascade for a job.
 */
export function resolveRoutingPlan(opts: {
  profile: ModelProfile;
  agentProfile: ResolvedAgentProfile;
  requestedTier?: Tier;
  maxSteps: number;
  task: string;
  isResume?: boolean;
  resumePrevStopReason?: StopReason;
  resumePrevTier?: Tier;
  freePressure: {
    recentFreeRuns: number;
    isUnderPressure: boolean;
    allFreeInCooldown: boolean;
  };
  allowReasoningEscalation?: boolean;
}): RoutingPlan {
  const capability = inferAgentCapabilityProfile(opts.agentProfile);
  const signals = analyzeTaskSignals({
    task: opts.task,
    maxSteps: opts.maxSteps,
    isResume: opts.isResume,
    resumePrevStopReason: opts.resumePrevStopReason,
  });

  const agentDefaultTier = opts.agentProfile.defaultTier;
  const baseTier = opts.requestedTier ?? agentDefaultTier;
  const allowEscalation = opts.agentProfile.allowEscalation !== false;
  const allowReasoning =
    (opts.allowReasoningEscalation ?? true) && allowEscalation;

  if (opts.profile !== "go") {
    return {
      ...(opts.requestedTier ? { requestedTier: opts.requestedTier } : {}),
      agentDefaultTier,
      effectiveTier: baseTier,
      promotionReasons: [],
      tierCascade: [baseTier],
      signals,
      capability,
    };
  }

  const promotionReasons: string[] = [];
  let effectiveTier: Tier = baseTier;

  if (baseTier === "free") {
    const explicitFree = opts.requestedTier === "free";
    if (opts.freePressure.allFreeInCooldown) {
      effectiveTier = "fast";
      promotionReasons.push("free_pool_en_cooldown");
    } else if (!explicitFree && allowEscalation) {
      if (signals.isComplexReasoning && capability !== "explore") {
        effectiveTier = allowReasoning ? "reasoning" : "fast";
        promotionReasons.push(...signals.reasons);
      } else if (signals.isExtensive) {
        effectiveTier = "fast";
        promotionReasons.push(...signals.reasons);
      } else if (opts.freePressure.isUnderPressure) {
        effectiveTier = "fast";
        promotionReasons.push(
          `presion_free(${opts.freePressure.recentFreeRuns}_recientes)`,
        );
      } else if (opts.isResume && opts.resumePrevTier === "free") {
        effectiveTier = "fast";
        promotionReasons.push("reanudacion_desde_free");
      } else if (
        !opts.agentProfile.tierExplicit &&
        (capability === "review" || capability === "code")
      ) {
        effectiveTier = "fast";
        promotionReasons.push(`perfil_custom_${capability}`);
      } else if (capability === "deep") {
        effectiveTier = allowReasoning ? "reasoning" : "fast";
        promotionReasons.push("perfil_diagnostico_profundo");
      }
    }
  } else if (
    baseTier === "fast" &&
    !opts.requestedTier &&
    allowReasoning &&
    (signals.isComplexReasoning || capability === "deep")
  ) {
    effectiveTier = "reasoning";
    promotionReasons.push(
      ...(signals.isComplexReasoning
        ? signals.reasons
        : ["perfil_diagnostico_profundo"]),
    );
  }

  let tierCascade: Tier[];
  if (!allowEscalation) {
    tierCascade = [effectiveTier];
  } else if (effectiveTier === "free") {
    tierCascade = allowReasoning
      ? ["free", "fast", "reasoning"]
      : ["free", "fast"];
  } else if (effectiveTier === "fast") {
    tierCascade = allowReasoning ? ["fast", "reasoning"] : ["fast"];
  } else {
    tierCascade = ["reasoning"];
  }

  return {
    ...(opts.requestedTier ? { requestedTier: opts.requestedTier } : {}),
    agentDefaultTier,
    effectiveTier,
    ...(effectiveTier !== baseTier ? { promotedFrom: baseTier } : {}),
    promotionReasons,
    tierCascade,
    signals,
    capability,
  };
}

type ModelClass = "pro" | "standard" | "flash" | "lightning";

function inferModelClass(modelId: string): ModelClass {
  const low = modelId.toLowerCase();
  if (/(^|[-/])(pro|max|plus|argon|opus|sonnet|reasoning)\b/.test(low)) {
    return "pro";
  }
  if (/(lightning|mini|nano|haiku|lite)\b/.test(low)) {
    return "lightning";
  }
  if (/flash/.test(low)) {
    return "flash";
  }
  return "standard";
}

function matchesPreferredModel(
  candidate: string,
  preferred: readonly string[],
): number {
  const low = candidate.toLowerCase();
  const slash = low.indexOf("/");
  const idPart = slash !== -1 ? low.slice(slash + 1) : low;
  for (let i = 0; i < preferred.length; i++) {
    const p = preferred[i]!.trim().toLowerCase();
    if (!p) continue;
    if (low === p || idPart === p) {
      // Earlier entries in preferred_models get slightly higher boost
      return 18 - Math.min(6, i * 2);
    }
  }
  return 0;
}

/**
 * Ranks candidate models within a tier using composite multi-factor scoring:
 * 1) Empirical health for (agent, model) + 24h global health
 * 2) Capability, context window, and agent preferences (`preferred_models`)
 * 3) Quota efficiency and UTC peak multiplier penalty
 *
 * Manual env CSV overrides preserve user order while pushing unhealthy models to the end.
 */
export function scoreCandidateModels(
  models: readonly string[],
  ctx: {
    tier: Tier;
    capability: AgentCapabilityKind;
    signals: TaskSignals;
    catalogEntries: readonly CatalogModelSummary[];
    modelStats?: Readonly<Record<string, ModelTelemetryStats>>;
    agentModelStats?: Readonly<Record<string, AgentModelPerformance>>;
    preferredModels?: readonly string[];
    freeModelUsageCounts?: Readonly<Record<string, number>>;
    isEnvOverride?: boolean;
  },
): string[] {
  if (models.length <= 1) return [...models];

  const modelStats = ctx.modelStats ?? {};
  const agentStats = ctx.agentModelStats ?? {};

  if (ctx.isEnvOverride) {
    const healthy: string[] = [];
    const degraded: string[] = [];
    for (const m of models) {
      const isHealthy = modelStats[m]?.healthy ?? true;
      (isHealthy ? healthy : degraded).push(m);
    }
    return [...healthy, ...degraded];
  }

  const entryMap = new Map<string, CatalogModelSummary>();
  for (const e of ctx.catalogEntries) {
    entryMap.set(e.model.toLowerCase(), e);
  }

  const preferred = ctx.preferredModels ?? [];
  const hasCatalogMeta = ctx.catalogEntries.length > 0;

  const scored = models.map((model, idx) => {
    const entry = entryMap.get(model.toLowerCase());
    const gStat = modelStats[model];
    const aStat = agentStats[model];

    // A. Empirical health (45 pts)
    let healthScore = 0;
    if (aStat && aStat.runs > 0) {
      const smoothedRate = (aStat.okRuns + 3 * 0.75) / (aStat.runs + 3);
      const stallPenalty = (aStat.timedOutRuns / aStat.runs) * 0.35;
      const maxStepsPenalty = (aStat.maxStepsRuns / aStat.runs) * 0.15;
      healthScore +=
        30 * Math.max(0, smoothedRate - stallPenalty - maxStepsPenalty);
    } else {
      healthScore += 30 * 0.75;
    }

    if (gStat) {
      if (!gStat.healthy) {
        healthScore -= 100;
      } else if (gStat.totalRuns >= 2) {
        healthScore += 15 * gStat.successRate;
      } else {
        healthScore += 15 * 0.75;
      }
    } else {
      healthScore += 15 * 0.75;
    }

    // B. Capability, context & preferred_models (35 pts + boost)
    let capabilityScore = 0;
    if (preferred.length > 0) {
      capabilityScore += matchesPreferredModel(model, preferred);
    }

    if (entry || hasCatalogMeta) {
      const isAlphaOrBeta = entry?.isAlphaOrBeta === true;
      const supportsReasoning = entry?.reasoning !== false;
      const contextK = entry?.contextK ?? 200;
      const mClass = inferModelClass(model);

      capabilityScore += isAlphaOrBeta ? 0 : 8;
      capabilityScore += supportsReasoning ? 5 : 0;

      const ctxWeight =
        ctx.signals.isExtensive ||
        ctx.capability === "review" ||
        ctx.capability === "deep"
          ? 14
          : 10;
      capabilityScore += Math.min(ctxWeight, (contextK / 1000) * ctxWeight);

      if (
        ctx.tier === "reasoning" ||
        ctx.capability === "deep" ||
        ctx.signals.isComplexReasoning
      ) {
        capabilityScore +=
          mClass === "pro"
            ? 12
            : mClass === "standard"
              ? 8
              : mClass === "flash"
                ? 4
                : 0;
      } else if (
        ctx.tier === "fast" &&
        (ctx.capability === "code" || ctx.capability === "review")
      ) {
        capabilityScore +=
          mClass === "standard"
            ? 10
            : mClass === "pro"
              ? 8
              : mClass === "flash"
                ? 8
                : 2;
      } else {
        capabilityScore +=
          mClass === "standard"
            ? 8
            : mClass === "flash"
              ? 7
              : mClass === "pro"
                ? 6
                : 3;
      }
    }

    // Load-balance across healthy free models only after >= 2 hits in burst window
    if (ctx.tier === "free" && ctx.freeModelUsageCounts) {
      const recentHits = ctx.freeModelUsageCounts[model] ?? 0;
      if (recentHits >= 2) {
        capabilityScore -= Math.min(15, (recentHits - 1) * 5);
      }
    }

    // C. Quota & peak multiplier efficiency (20 pts)
    let efficiencyScore = 0;
    if (entry) {
      const mult = entry.activeMultiplier ?? 1;
      const peakPenalty = mult > 1 ? Math.min(18, (mult - 1) * 10) : 0;
      let costScore = 5;
      if (entry.quotaCostPct !== undefined) {
        costScore = Math.max(0, 10 - entry.quotaCostPct * 0.8);
      } else if (entry.effectiveCost !== undefined) {
        costScore = Math.max(0, 10 - Math.min(10, entry.effectiveCost * 1.2));
      }
      efficiencyScore = Math.max(0, 10 + costScore - peakPenalty);
    }

    return {
      model,
      idx,
      score: Math.round((healthScore + capabilityScore + efficiencyScore) * 100) / 100,
    };
  });

  scored.sort((a, b) => {
    if (Math.abs(b.score - a.score) > 0.01) {
      return b.score - a.score;
    }
    return a.idx - b.idx;
  });

  return scored.map((s) => s.model);
}
