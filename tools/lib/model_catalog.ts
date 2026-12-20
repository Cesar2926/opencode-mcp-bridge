import { readFileSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import {
  detectGeoBlockedError,
  detectRateLimit,
  FREE_TIER_MODELS,
  GO_TIER_MODELS,
  parseBoolEnv,
  parseCsvEnv,
  resolveProfileConfig,
  type AccessMode,
  type ModelProfile,
  type Tier,
} from "./bridge_core.ts";
import {
  buildCliArgs,
  killProcessTree,
  parseCliNdjson,
} from "./cli_executor.ts";
import { resolvePluginDataDir, resolvePluginRoot } from "./plugin_paths.ts";

export interface GoProbeResult {
  ok: boolean;
  rateLimited?: boolean;
  reason: string;
}

export interface GoDetectionInfo {
  checked: boolean;
  available: boolean;
  probeModel?: string;
  reason: string;
}

export interface CatalogModelEntry {
  model: string;
  provider: "opencode" | "opencode-go";
  id: string;
  inputPrice: number;
  outputPrice: number;
  contextK: number;
  tools: boolean;
  reasoning: boolean;
  status: string;
  activeMultiplier: number;
  effectiveCost: number;
  isAlphaOrBeta: boolean;
  source: "remote" | "heuristic";
  family?: string;
  zdr?: boolean;
  trainsOnData?: boolean;
  goMonthlyLimitUsd?: number;
  quotaCostPct?: number;
}

export interface CatalogSnapshot {
  updatedAt: string;
  ttlHours: number;
  source: "opencode+remote" | "opencode+heuristic" | "defaults+remote" | "defaults+heuristic";
  profile: ModelProfile;
  accessMode: AccessMode;
  profileSource: "auto" | "env";
  goDetection: GoDetectionInfo;
  models: CatalogModelEntry[];
  tiers: {
    free: Record<Tier, string[]>;
    go: Record<Tier, string[]>;
  };
  envVars: {
    OPENCODE_BRIDGE_DETECTED_ACCESS: AccessMode;
    OPENCODE_BRIDGE_ACTIVE_PROFILE: ModelProfile;
    OPENCODE_BRIDGE_FREE_MODELS: string;
    OPENCODE_BRIDGE_FAST_MODELS: string;
    OPENCODE_BRIDGE_REASONING_MODELS: string;
  };
  appliedFilters?: {
    allowContributor: boolean;
    requireZdr: boolean;
    excludeModels: string[];
  };
  matrixMarkdown: string;
}

const UTC_DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;
const REMOTE_CATALOG_URL = "https://models.opencode.ai/experimental/v2.0/api.json";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function matchCondition(
  cond: any,
  utcDay: string,
  utcHHMM: string,
  utcDateStr: string,
): boolean {
  if (!cond || typeof cond !== "object") return false;
  if (cond.utc_days?.in && Array.isArray(cond.utc_days.in)) {
    if (!cond.utc_days.in.includes(utcDay)) return false;
  }
  if (cond.utc_hours && typeof cond.utc_hours === "object") {
    if (typeof cond.utc_hours.gte === "string" && utcHHMM < cond.utc_hours.gte) return false;
    if (typeof cond.utc_hours.gt === "string" && utcHHMM <= cond.utc_hours.gt) return false;
    if (typeof cond.utc_hours.lt === "string" && utcHHMM >= cond.utc_hours.lt) return false;
    if (typeof cond.utc_hours.lte === "string" && utcHHMM > cond.utc_hours.lte) return false;
  }
  if (cond.date && typeof cond.date === "object") {
    if (typeof cond.date.gte === "string" && utcDateStr < cond.date.gte) return false;
    if (typeof cond.date.gt === "string" && utcDateStr <= cond.date.gt) return false;
    if (typeof cond.date.lt === "string" && utcDateStr >= cond.date.lt) return false;
    if (typeof cond.date.lte === "string" && utcDateStr > cond.date.lte) return false;
  }
  if (Array.isArray(cond.all)) {
    if (!cond.all.every((sub: unknown) => matchCondition(sub, utcDay, utcHHMM, utcDateStr))) return false;
  }
  if (Array.isArray(cond.any)) {
    if (!cond.any.some((sub: unknown) => matchCondition(sub, utcDay, utcHHMM, utcDateStr))) return false;
  }
  return true;
}

export function computeActiveMultiplier(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  multipliers: ReadonlyArray<any> | undefined,
  nowUtc: Date,
): number {
  if (!Array.isArray(multipliers) || multipliers.length === 0) return 1;
  const utcDay = UTC_DAYS[nowUtc.getUTCDay()]!;
  const hh = String(nowUtc.getUTCHours()).padStart(2, "0");
  const mm = String(nowUtc.getUTCMinutes()).padStart(2, "0");
  const utcHHMM = `${hh}:${mm}`;
  const utcDateStr = nowUtc.toISOString().slice(0, 10);

  let factor = 1;
  for (const rule of multipliers) {
    if (rule?.when && matchCondition(rule.when, utcDay, utcHHMM, utcDateStr)) {
      const f = Number(rule.factor);
      if (Number.isFinite(f) && f > factor) factor = f;
    }
  }
  return factor;
}

function heuristicEntry(
  model: string,
  provider: "opencode" | "opencode-go",
  id: string,
): CatalogModelEntry {
  const isAlphaOrBeta = /(^|-)alpha(-|$)|beta/i.test(id);
  if (provider === "opencode") {
    const ctxK = /(hy4|super-vl|alpha|savant)/i.test(id) ? 1000 : 200;
    return {
      model,
      provider,
      id,
      inputPrice: 0,
      outputPrice: 0,
      contextK: ctxK,
      tools: true,
      reasoning: true,
      status: "active",
      activeMultiplier: 1,
      effectiveCost: 0,
      isAlphaOrBeta,
      source: "heuristic",
    };
  }
  let inputPrice = 0.3;
  let outputPrice = 1.2;
  if (/flash|haiku|luna/i.test(id)) {
    inputPrice = 0.15;
    outputPrice = 0.5;
  } else if (/max|argon|kimi-k3$|grok/i.test(id)) {
    inputPrice = 2.5;
    outputPrice = 10.0;
  } else if (/pro|plus|hy4|minimax-m4/i.test(id)) {
    inputPrice = 0.6;
    outputPrice = 1.8;
  }
  return {
    model,
    provider,
    id,
    inputPrice,
    outputPrice,
    contextK: 1000,
    tools: true,
    reasoning: true,
    status: "active",
    activeMultiplier: 1,
    effectiveCost: inputPrice + 3 * outputPrice,
    isAlphaOrBeta,
    source: "heuristic",
  };
}

function computeQuotaCostPct(
  inputPrice: number,
  outputPrice: number,
  activeMultiplier: number,
  goMonthlyLimitUsd: number | undefined,
): number | undefined {
  if (goMonthlyLimitUsd === undefined) return undefined;
  return (
    Math.round(
      ((((3 * inputPrice + outputPrice) / 4) * activeMultiplier) /
        goMonthlyLimitUsd) *
        100 *
        10_000,
    ) / 10_000
  );
}

function compareByQuotaOrCost(a: CatalogModelEntry, b: CatalogModelEntry): number {
  const aHas = a.quotaCostPct !== undefined;
  const bHas = b.quotaCostPct !== undefined;
  if (aHas && bHas) {
    return a.quotaCostPct! - b.quotaCostPct! || b.contextK - a.contextK;
  }
  if (aHas !== bHas) return aHas ? -1 : 1;
  return a.effectiveCost - b.effectiveCost || b.contextK - a.contextK;
}

function compareFreeModels(a: CatalogModelEntry, b: CatalogModelEntry): number {
  if (a.isAlphaOrBeta !== b.isAlphaOrBeta) return a.isAlphaOrBeta ? 1 : -1;
  if (a.reasoning !== b.reasoning) return a.reasoning ? -1 : 1;
  if (b.contextK !== a.contextK) return b.contextK - a.contextK;
  return a.id.localeCompare(b.id);
}

function buildEnvVars(
  profile: ModelProfile,
  accessMode: AccessMode,
  active: Record<Tier, string[]>,
): CatalogSnapshot["envVars"] {
  return {
    OPENCODE_BRIDGE_DETECTED_ACCESS: accessMode,
    OPENCODE_BRIDGE_ACTIVE_PROFILE: profile,
    OPENCODE_BRIDGE_FREE_MODELS: active.free.join(","),
    OPENCODE_BRIDGE_FAST_MODELS: active.fast.join(","),
    OPENCODE_BRIDGE_REASONING_MODELS: active.reasoning.join(","),
  };
}

function assignedTierForModel(
  model: string,
  active: Record<Tier, string[]>,
): string {
  const roles: Tier[] = [];
  if (active.free.includes(model)) roles.push("free");
  if (active.fast.includes(model)) roles.push("fast");
  if (active.reasoning.includes(model)) roles.push("reasoning");
  return roles.length > 0 ? roles.map((r) => `\`${r}\``).join(", ") : "reserva";
}

function formatMatrixMarkdown(
  profile: ModelProfile,
  accessMode: AccessMode,
  profileSource: "auto" | "env",
  goDetection: GoDetectionInfo,
  tiers: { free: Record<Tier, string[]>; go: Record<Tier, string[]> },
  byModel: Map<string, CatalogModelEntry>,
  entries: readonly CatalogModelEntry[],
  updatedAt: string,
): string {
  const active = tiers[profile];
  const describe = (models: string[]) =>
    models
      .map((m) => {
        const e = byModel.get(m);
        if (!e) return `\`${m}\``;
        const price = e.inputPrice === 0 && e.outputPrice === 0
          ? "$0"
          : `$${e.inputPrice}/$${e.outputPrice}`;
        const peak = e.activeMultiplier > 1 ? ` [${e.activeMultiplier}x pico]` : "";
        return `\`${m}\` (${price}, ${e.contextK}k${peak})`;
      })
      .join(" → ");

  const activeGoSet = new Set([...active.fast, ...active.reasoning]);
  const visibleEntries = entries
    .filter((e) => {
      if (e.provider === "opencode") return true;
      return accessMode === "free+go" && activeGoSet.has(e.model);
    })
    .sort((a, b) => a.effectiveCost - b.effectiveCost || b.contextK - a.contextK);

  const zdrMark = (e: CatalogModelEntry): string =>
    e.zdr === true ? "sí" : e.zdr === false ? "no" : "?";
  const hasQuotaCost = visibleEntries.some((e) => e.quotaCostPct !== undefined);

  const tableHeader = hasQuotaCost
    ? `| Modelo | Proveedor | Precio in/out | Contexto | Multiplicador | Costo efectivo | ZDR | Cuota %/1M | Tier asignado |`
    : `| Modelo | Proveedor | Precio in/out | Contexto | Multiplicador | Costo efectivo | ZDR | Tier asignado |`;

  const tableRows = visibleEntries.map((e) => {
    const price = e.inputPrice === 0 && e.outputPrice === 0
      ? "$0 / $0"
      : `$${e.inputPrice} / $${e.outputPrice}`;
    const eff = e.effectiveCost === 0 ? "$0" : `$${e.effectiveCost.toFixed(2)}`;
    const quota = e.quotaCostPct !== undefined ? `${e.quotaCostPct}%` : "-";
    const rowCore = [
      `\`${e.model}\``,
      `\`${e.provider}\``,
      price,
      `${e.contextK}k`,
      `${e.activeMultiplier}x`,
      eff,
      zdrMark(e),
    ];
    return hasQuotaCost
      ? `| ${rowCore.join(" | ")} | ${quota} | ${assignedTierForModel(e.model, active)} |`
      : `| ${rowCore.join(" | ")} | ${assignedTierForModel(e.model, active)} |`;
  });

  const probeNote = goDetection.probeModel
    ? `${goDetection.reason} (${goDetection.probeModel})`
    : goDetection.reason;

  return [
    `# Matriz de selección OpenCode (acceso: \`${accessMode}\` | perfil activo: \`${profile}\` [${profileSource}])`,
    ``,
    `Actualizado: \`${updatedAt}\` | Sonda Go: \`${probeNote}\``,
    ``,
    `## Nivel A — Catálogo de especialistas (v2)`,
    `Consulta los perfiles activos por precedencia (\`Proyecto > Global > Built-in\`), permisos y telemetría por especialista invocando \`get_model_matrix(repo_path=..., view="agents")\`.`,
    ``,
    `## Nivel B — Cascadas activas (top por eficiencia)`,
    `| Tier | Orden de cascada (perfil \`${profile}\`) |`,
    `| :--- | :--- |`,
    `| \`free\` | ${describe(active.free)} |`,
    `| \`fast\` | ${describe(active.fast)} |`,
    `| \`reasoning\` | ${describe(active.reasoning)} |`,
    ``,
    `## Nivel C — Modelos disponibles detectados (\`${accessMode}\`)`,
    tableHeader,
    `| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |${hasQuotaCost ? " :--- |" : ""}`,
    ...(tableRows.length > 0
      ? tableRows
      : [
          "| _(sin modelos en catálogo; usando defaults embebidos)_ | - | - | - | - | - | - | - |",
        ]),
  ].join("\n");
}

export function classifyModels(
  localModels: readonly string[],
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  remoteCatalog: Record<string, any> | null,
  opts?: {
    nowUtc?: Date;
    allowContributor?: boolean;
    profile?: ModelProfile;
    accessMode?: AccessMode;
    profileSource?: "auto" | "env";
    goDetection?: GoDetectionInfo;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    goModelsById?: Record<string, any> | null;
    requireZdr?: boolean;
    excludeModels?: readonly string[];
  },
): Omit<CatalogSnapshot, "updatedAt" | "ttlHours" | "source"> {
  const nowUtc = opts?.nowUtc ?? new Date();
  const allowContributor = opts?.allowContributor ?? false;
  const requireZdr = opts?.requireZdr ?? false;
  const excludeModels = new Set(
    (opts?.excludeModels ?? []).map((m) => m.trim().toLowerCase()).filter(Boolean),
  );
  const goModelsById = opts?.goModelsById;
  const profile = opts?.profile ?? "free";
  const accessMode: AccessMode = opts?.accessMode ?? (profile === "go" ? "free+go" : "free");
  const profileSource = opts?.profileSource ?? "auto";
  const goDetection: GoDetectionInfo = opts?.goDetection ?? {
    checked: false,
    available: accessMode === "free+go",
    reason: accessMode === "free+go" ? "go_assumed" : "free_only",
  };

  const entries: CatalogModelEntry[] = [];
  const seen = new Set<string>();

  for (const raw of localModels) {
    const full = raw.trim();
    if (!full || seen.has(full)) continue;
    const match = /^(opencode|opencode-go)\/(.+)$/.exec(full);
    if (!match) continue;
    const provider = match[1] as "opencode" | "opencode-go";
    const id = match[2]!;
    if (provider === "opencode" && !id.endsWith("-free")) continue;
    if (!allowContributor && /contributor/i.test(id)) continue;
    if (
      excludeModels.has(full.toLowerCase()) ||
      excludeModels.has(id.toLowerCase())
    ) {
      continue;
    }
    seen.add(full);

    const remote = remoteCatalog?.[provider]?.models?.[id];
    if (!remote) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const rawGoHeuristic = goModelsById?.[id] as any | undefined;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const goMetaHeuristic = (rawGoHeuristic?.go ?? rawGoHeuristic) as any | undefined;
      const family = rawGoHeuristic?.family ?? goMetaHeuristic?.family;
      const zdr = typeof goMetaHeuristic?.zdr === "boolean" ? goMetaHeuristic.zdr : undefined;
      const trainsOnData =
        typeof goMetaHeuristic?.training === "boolean"
          ? goMetaHeuristic.training
          : undefined;
      if (!allowContributor && trainsOnData === true) continue;
      if (requireZdr && zdr !== true) continue;

      const base = heuristicEntry(full, provider, id);
      const goMonthlyLimitRaw = Number(goMetaHeuristic?.monthly_usage?.go);
      const goMonthlyLimitUsd =
        Number.isFinite(goMonthlyLimitRaw) && goMonthlyLimitRaw > 0
          ? goMonthlyLimitRaw
          : undefined;
      const quotaCostPct = computeQuotaCostPct(
        base.inputPrice,
        base.outputPrice,
        base.activeMultiplier,
        goMonthlyLimitUsd,
      );
      entries.push({
        ...base,
        ...(family !== undefined ? { family } : {}),
        ...(zdr !== undefined ? { zdr } : {}),
        ...(trainsOnData !== undefined ? { trainsOnData } : {}),
        ...(goMonthlyLimitUsd !== undefined ? { goMonthlyLimitUsd } : {}),
        ...(quotaCostPct !== undefined ? { quotaCostPct } : {}),
      });
      continue;
    }

    const status = String(remote.status ?? "active");
    const tools = remote.capabilities?.tools?.supported !== false;
    if (status === "deprecated" || !tools) continue;

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const rawGoEntry = goModelsById?.[id] as any | undefined;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const goMeta = (remote.go ?? rawGoEntry?.go ?? rawGoEntry) as any | undefined;
    const family = remote.family ?? rawGoEntry?.family ?? goMeta?.family;
    const zdr = typeof goMeta?.zdr === "boolean" ? goMeta.zdr : undefined;
    const trainsOnData =
      typeof goMeta?.training === "boolean" ? goMeta.training : undefined;
    if (!allowContributor && trainsOnData === true) continue;
    if (requireZdr && zdr !== true) continue;

    const reasoning = remote.capabilities?.reasoning?.supported !== false;
    const inputPrice = Number(remote.cost?.text?.input?.price ?? 0);
    const outputPrice = Number(remote.cost?.text?.output?.price ?? 0);
    const contextK = remote.limit?.context
      ? Math.round(Number(remote.limit.context) / 1000)
      : 200;
    const activeMultiplier = computeActiveMultiplier(remote.cost?.multipliers, nowUtc);
    const effectiveCost = (inputPrice + 3 * outputPrice) * activeMultiplier;
    const isAlphaOrBeta = status === "beta" || /(^|-)alpha(-|$)/i.test(id);

    const goMonthlyLimitRaw = Number(goMeta?.monthly_usage?.go);
    const goMonthlyLimitUsd =
      Number.isFinite(goMonthlyLimitRaw) && goMonthlyLimitRaw > 0
        ? goMonthlyLimitRaw
        : undefined;
    const quotaCostPct = computeQuotaCostPct(
      inputPrice,
      outputPrice,
      activeMultiplier,
      goMonthlyLimitUsd,
    );

    entries.push({
      model: full,
      provider,
      id,
      inputPrice,
      outputPrice,
      contextK,
      tools,
      reasoning,
      status,
      activeMultiplier,
      effectiveCost,
      isAlphaOrBeta,
      source: "remote",
      ...(family !== undefined ? { family } : {}),
      ...(zdr !== undefined ? { zdr } : {}),
      ...(trainsOnData !== undefined ? { trainsOnData } : {}),
      ...(goMonthlyLimitUsd !== undefined ? { goMonthlyLimitUsd } : {}),
      ...(quotaCostPct !== undefined ? { quotaCostPct } : {}),
    });
  }

  const freePool = entries.filter((e) => e.provider === "opencode");
  const freeFastList = [...freePool]
    .sort(compareFreeModels)
    .slice(0, 6)
    .map((e) => e.model);

  const freeReasonList = [...freePool]
    .sort((a, b) => {
      if (a.isAlphaOrBeta !== b.isAlphaOrBeta) return a.isAlphaOrBeta ? 1 : -1;
      if (a.reasoning !== b.reasoning) return a.reasoning ? -1 : 1;
      if (b.contextK !== a.contextK) return b.contextK - a.contextK;
      return a.id.localeCompare(b.id);
    })
    .slice(0, 6)
    .map((e) => e.model);

  const goPool = entries.filter((e) => e.provider === "opencode-go");
  const goAffordable = goPool.filter((e) =>
    e.quotaCostPct !== undefined ? e.quotaCostPct <= 15 : e.effectiveCost <= 12,
  );
  const goBase =
    goAffordable.length > 0
      ? goAffordable
      : [...goPool].sort(compareByQuotaOrCost).slice(0, 4);

  const goFastList = [...goBase]
    .filter((e) => !e.isAlphaOrBeta && e.effectiveCost <= 2.5)
    .sort(compareByQuotaOrCost)
    .slice(0, 6)
    .map((e) => e.model);

  const goReasonList = [...goBase]
    .filter((e) => !e.isAlphaOrBeta && e.reasoning && e.effectiveCost > 2.0)
    .sort(compareByQuotaOrCost)
    .slice(0, 6)
    .map((e) => e.model);

  const freeTier: Record<Tier, string[]> = {
    free: freeFastList.length > 0 ? freeFastList : [...FREE_TIER_MODELS.free],
    fast: freeFastList.length > 0 ? freeFastList : [...FREE_TIER_MODELS.fast],
    reasoning:
      freeReasonList.length > 0 ? freeReasonList : [...FREE_TIER_MODELS.reasoning],
  };

  const goFastFinal =
    goFastList.length > 0 ? goFastList : [...GO_TIER_MODELS.fast];
  const goTier: Record<Tier, string[]> = {
    free: freeTier.free,
    fast: goFastFinal,
    reasoning:
      goReasonList.length > 0
        ? goReasonList
        : goFastList.length > 0
          ? goFastList
          : [...GO_TIER_MODELS.reasoning],
  };

  const tiers = { free: freeTier, go: goTier };
  const active = tiers[profile];
  const envVars = buildEnvVars(profile, accessMode, active);

  const byModel = new Map(entries.map((e) => [e.model, e]));
  const matrixMarkdown = formatMatrixMarkdown(
    profile,
    accessMode,
    profileSource,
    goDetection,
    tiers,
    byModel,
    entries,
    nowUtc.toISOString(),
  );

  return {
    profile,
    accessMode,
    profileSource,
    goDetection,
    models: entries,
    tiers,
    envVars,
    matrixMarkdown,
  };
}

async function defaultListLocalModels(): Promise<{
  models: string[];
  usedDefaults: boolean;
}> {
  try {
    const proc = Bun.spawn(["opencode", "models"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const timer = setTimeout(() => proc.kill(), 10_000);
    try {
      const [code, stdout] = await Promise.all([
        proc.exited,
        new Response(proc.stdout).text(),
      ]);
      if (code === 0) {
        const list = stdout
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean);
        if (list.length > 0) return { models: list, usedDefaults: false };
      }
    } finally {
      clearTimeout(timer);
    }
  } catch {
    // Fallback to built-in defaults
  }
  return {
    models: Array.from(
      new Set([
        ...FREE_TIER_MODELS.free,
        ...GO_TIER_MODELS.fast,
        ...GO_TIER_MODELS.reasoning,
      ]),
    ),
    usedDefaults: true,
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function defaultFetchRemoteCatalog(): Promise<Record<string, any> | null> {
  try {
    const res = await fetch(REMOTE_CATALOG_URL, {
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return null;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return (await res.json()) as Record<string, any>;
  } catch {
    return null;
  }
}

const GO_MODELS_URL = "https://opencode.ai/inference/go/v1/models";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function defaultFetchGoModels(): Promise<Record<string, any> | null> {
  try {
    const res = await fetch(GO_MODELS_URL, {
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return null;
    const json = (await res.json()) as { data?: Array<Record<string, unknown>> };
    if (!Array.isArray(json?.data)) return null;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const byId: Record<string, any> = {};
    for (const entry of json.data) {
      const id = typeof entry?.id === "string" ? entry.id : undefined;
      if (id) byId[id] = entry;
    }
    return Object.keys(byId).length > 0 ? byId : null;
  } catch {
    return null;
  }
}

async function defaultProbeGoModel(model: string): Promise<GoProbeResult> {
  const opencodeConfigPath = path.join(resolvePluginRoot(), "opencode.json");
  try {
    const proc = Bun.spawn(
      [...buildCliArgs({ mode: "readonly", model }), "Reply OK"],
      {
        env: { ...process.env, OPENCODE_CONFIG: opencodeConfigPath },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      void killProcessTree(proc.pid);
    }, 15_000);
    try {
      const [code, stdout, stderr] = await Promise.all([
        proc.exited,
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]);
      if (timedOut) {
        return { ok: false, reason: "timeout" };
      }
      const { errorText } = parseCliNdjson(stdout);
      if (code === 0 && !errorText) {
        return { ok: true, reason: "ok" };
      }
      const combined = errorText || stderr.trim() || `exit_${code}`;
      if (detectRateLimit(combined)) {
        return {
          ok: true,
          rateLimited: true,
          reason: "rate_limited_but_authenticated",
        };
      }
      return { ok: false, reason: combined.slice(0, 160) };
    } finally {
      clearTimeout(timer);
    }
  } catch (err) {
    return {
      ok: false,
      reason: (err instanceof Error ? err.message : String(err)).slice(0, 160),
    };
  }
}

export interface ModelCatalogOptions {
  env?: Record<string, string | undefined>;
  cacheDir?: string;
  now?: () => number;
  listLocalModels?: () => Promise<string[]>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  fetchRemoteCatalog?: () => Promise<Record<string, any> | null>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  fetchGoModels?: () => Promise<Record<string, any> | null>;
  probeGoModel?: (model: string) => Promise<GoProbeResult>;
}

export class ModelCatalogManager {
  private readonly env: Record<string, string | undefined>;
  readonly cacheDir: string;
  private readonly now: () => number;
  private readonly ttlHours: number;
  private readonly ttlMs: number;
  private readonly listLocalModels?: () => Promise<string[]>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private readonly fetchRemoteCatalog: () => Promise<Record<string, any> | null>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private readonly fetchGoModels: () => Promise<Record<string, any> | null>;
  private readonly probeGoModel: (model: string) => Promise<GoProbeResult>;
  private cached?: CatalogSnapshot;
  private inFlightRefresh?: Promise<CatalogSnapshot>;

  constructor(opts?: ModelCatalogOptions) {
    this.env = opts?.env ?? process.env;
    this.cacheDir =
      opts?.cacheDir ?? resolvePluginDataDir(import.meta.dir, this.env);
    this.now = opts?.now ?? Date.now;
    const rawTtl = Number(this.env.OPENCODE_BRIDGE_CATALOG_TTL_HOURS);
    this.ttlHours = Number.isFinite(rawTtl) && rawTtl > 0 ? rawTtl : 6;
    this.ttlMs = this.ttlHours * 3_600_000;
    this.listLocalModels = opts?.listLocalModels;
    this.fetchRemoteCatalog = opts?.fetchRemoteCatalog ?? defaultFetchRemoteCatalog;
    this.fetchGoModels =
      opts?.fetchGoModels ??
      (opts?.fetchRemoteCatalog ? async () => null : defaultFetchGoModels);
    this.probeGoModel = opts?.probeGoModel ?? defaultProbeGoModel;
    this.cached = this.loadDiskCacheSync();
  }

  getCachePaths() {
    return {
      catalogJson: path.join(this.cacheDir, "catalog.json"),
      modelsEnv: path.join(this.cacheDir, "models.env"),
      matrixMd: path.join(this.cacheDir, "model-matrix.md"),
    };
  }

  private loadDiskCacheSync(): CatalogSnapshot | undefined {
    try {
      const raw = readFileSync(this.getCachePaths().catalogJson, "utf8");
      const parsed = JSON.parse(raw) as CatalogSnapshot;
      if (parsed?.tiers?.free && parsed?.tiers?.go && parsed?.updatedAt) {
        const profile = parsed.profile === "go" ? "go" : "free";
        const accessMode: AccessMode =
          parsed.accessMode ?? (profile === "go" ? "free+go" : "free");
        const profileSource = parsed.profileSource ?? "auto";
        const goDetection: GoDetectionInfo = parsed.goDetection ?? {
          checked: false,
          available: accessMode === "free+go",
          reason: "legacy_cache",
        };
        return {
          ...parsed,
          profile,
          accessMode,
          profileSource,
          goDetection,
          envVars: buildEnvVars(profile, accessMode, parsed.tiers[profile]),
        };
      }
    } catch {
      // No disk cache yet
    }
    return undefined;
  }

  private isExpired(snap: CatalogSnapshot): boolean {
    const ts = Date.parse(snap.updatedAt);
    if (!Number.isFinite(ts)) return true;
    return this.now() - ts >= this.ttlMs;
  }

  hasCachedSnapshotSync(): boolean {
    if (!this.cached) {
      this.cached = this.loadDiskCacheSync();
    }
    return Boolean(this.cached);
  }

  async ensureInitialized(timeoutMs = 8000): Promise<ModelProfile> {
    const cfg = resolveProfileConfig(this.env);
    if (cfg === "free" || cfg === "go") {
      return cfg;
    }
    if (this.hasCachedSnapshotSync() && this.filtersMatchCache(this.cached!)) {
      return this.cached!.profile;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const snap = await Promise.race([
        this.getSnapshot(),
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), Math.max(100, timeoutMs));
        }),
      ]);
      if (snap) {
        return snap.profile;
      }
    } catch {
      // Fallback al perfil sincrono actual si la sonda inicial falla
    } finally {
      if (timer) clearTimeout(timer);
    }
    return this.getEffectiveProfileSync();
  }

  getEffectiveProfileSync(): ModelProfile {
    const cfg = resolveProfileConfig(this.env);
    if (cfg === "free" || cfg === "go") {
      return cfg;
    }
    if (!this.cached) {
      this.cached = this.loadDiskCacheSync();
    }
    return this.cached?.profile ?? "free";
  }

  getCachedTiersSync(profile: ModelProfile): Record<Tier, string[]> | undefined {
    if (!this.cached) {
      this.cached = this.loadDiskCacheSync();
    }
    return this.cached?.tiers?.[profile];
  }

  getModelEntriesSync(): readonly CatalogModelEntry[] {
    if (!this.cached) {
      this.cached = this.loadDiskCacheSync();
    }
    return this.cached?.models ?? [];
  }

  private readEnvFilters() {
    return {
      allowContributor: parseBoolEnv(this.env.OPENCODE_BRIDGE_ALLOW_CONTRIBUTOR),
      requireZdr: parseBoolEnv(this.env.OPENCODE_BRIDGE_REQUIRE_ZDR),
      excludeModels: parseCsvEnv(this.env.OPENCODE_BRIDGE_EXCLUDE_MODELS)
        .map((s) => s.toLowerCase())
        .sort(),
    };
  }

  private filtersMatchCache(snap: CatalogSnapshot): boolean {
    if (!snap.appliedFilters) return false;
    const current = this.readEnvFilters();
    const cachedEx = [...snap.appliedFilters.excludeModels].sort();
    return (
      snap.appliedFilters.allowContributor === current.allowContributor &&
      snap.appliedFilters.requireZdr === current.requireZdr &&
      cachedEx.length === current.excludeModels.length &&
      cachedEx.every((v, idx) => v === current.excludeModels[idx])
    );
  }

  maybeRefreshInBackground(): void {
    if (
      !this.cached ||
      this.isExpired(this.cached) ||
      !this.filtersMatchCache(this.cached)
    ) {
      void this.refresh().catch(() => {});
    }
  }

  notifyGoAuthFailure(reason?: string): void {
    if (resolveProfileConfig(this.env) !== "auto") return;
    if (!this.cached) {
      this.cached = this.loadDiskCacheSync();
    }
    if (!this.cached || this.cached.profile !== "go") return;

    const nowDate = new Date(this.now());
    const goDetection: GoDetectionInfo = {
      checked: true,
      available: false,
      probeModel: this.cached.goDetection?.probeModel,
      reason: (reason ?? "runtime_auth_error").slice(0, 160),
    };
    const envVars = buildEnvVars("free", "free", this.cached.tiers.free);
    const byModel = new Map(this.cached.models.map((m) => [m.model, m]));
    const matrixMarkdown = formatMatrixMarkdown(
      "free",
      "free",
      "auto",
      goDetection,
      this.cached.tiers,
      byModel,
      this.cached.models,
      nowDate.toISOString(),
    );

    const updated: CatalogSnapshot = {
      ...this.cached,
      updatedAt: nowDate.toISOString(),
      profile: "free",
      accessMode: "free",
      profileSource: "auto",
      goDetection,
      envVars,
      matrixMarkdown,
    };
    this.cached = updated;
    void this.writeCacheFiles(updated).catch(() => {});
  }

  async getSnapshot(opts?: { refresh?: boolean }): Promise<CatalogSnapshot> {
    if (opts?.refresh) {
      return await this.refresh();
    }
    if (!this.cached) {
      this.cached = this.loadDiskCacheSync();
    }
    if (!this.cached) {
      return await this.refresh();
    }
    const cfg = resolveProfileConfig(this.env);
    if (
      (cfg === "free" || cfg === "go") &&
      (this.cached.profile !== cfg || this.cached.profileSource !== "env")
    ) {
      return await this.refresh();
    }
    if (cfg === "auto" && this.cached.profileSource === "env") {
      return await this.refresh();
    }
    if (!this.filtersMatchCache(this.cached)) {
      return await this.refresh();
    }
    if (this.isExpired(this.cached)) {
      this.maybeRefreshInBackground();
    }
    return this.cached;
  }

  async refresh(): Promise<CatalogSnapshot> {
    if (this.inFlightRefresh) {
      return await this.inFlightRefresh;
    }
    this.inFlightRefresh = this.doRefresh().finally(() => {
      this.inFlightRefresh = undefined;
    });
    return await this.inFlightRefresh;
  }

  private async writeCacheFiles(snapshot: CatalogSnapshot): Promise<void> {
    await fs.mkdir(this.cacheDir, { recursive: true });
    const paths = this.getCachePaths();
    const envContent = [
      `# Generado automáticamente por opencode-mcp-bridge (acceso: ${snapshot.accessMode}, perfil: ${snapshot.profile} [${snapshot.profileSource}], source: ${snapshot.source})`,
      `# Actualizado: ${snapshot.updatedAt}`,
      `OPENCODE_BRIDGE_DETECTED_ACCESS=${snapshot.envVars.OPENCODE_BRIDGE_DETECTED_ACCESS}`,
      `OPENCODE_BRIDGE_ACTIVE_PROFILE=${snapshot.envVars.OPENCODE_BRIDGE_ACTIVE_PROFILE}`,
      `OPENCODE_BRIDGE_FREE_MODELS=${snapshot.envVars.OPENCODE_BRIDGE_FREE_MODELS}`,
      `OPENCODE_BRIDGE_FAST_MODELS=${snapshot.envVars.OPENCODE_BRIDGE_FAST_MODELS}`,
      `OPENCODE_BRIDGE_REASONING_MODELS=${snapshot.envVars.OPENCODE_BRIDGE_REASONING_MODELS}`,
      "",
    ].join("\n");

    await Promise.all([
      Bun.write(paths.catalogJson, JSON.stringify(snapshot, null, 2)),
      Bun.write(paths.modelsEnv, envContent),
      Bun.write(paths.matrixMd, snapshot.matrixMarkdown + "\n"),
    ]);
  }

  private async doRefresh(): Promise<CatalogSnapshot> {
    const localResult = this.listLocalModels
      ? { models: await this.listLocalModels(), usedDefaults: false }
      : await defaultListLocalModels();
    const [remoteCatalog, goModelsById] = await Promise.all([
      this.fetchRemoteCatalog(),
      this.fetchGoModels(),
    ]);

    const profileConfig = resolveProfileConfig(this.env);
    const appliedFilters = this.readEnvFilters();
    const { allowContributor, requireZdr, excludeModels } = appliedFilters;
    const nowDate = new Date(this.now());

    const prelim = classifyModels(localResult.models, remoteCatalog, {
      nowUtc: nowDate,
      allowContributor,
      goModelsById,
      requireZdr,
      excludeModels,
      profile: "free",
    });

    const hasListedGo = prelim.models.some((m) => m.provider === "opencode-go");
    const probeCandidates = Array.from(
      new Set([...prelim.tiers.go.fast, ...GO_TIER_MODELS.fast]),
    ).slice(0, 3);
    const geoBlockedModels = new Set<string>();

    let profile: ModelProfile;
    let accessMode: AccessMode;
    let profileSource: "auto" | "env";
    let goDetection: GoDetectionInfo;

    if (profileConfig === "free") {
      profile = "free";
      accessMode = "free";
      profileSource = "env";
      goDetection = { checked: false, available: false, reason: "forced_by_env_free" };
    } else if (profileConfig === "go") {
      profile = "go";
      accessMode = "free+go";
      profileSource = "env";
      goDetection = { checked: false, available: true, reason: "forced_by_env_go" };
    } else if (!hasListedGo) {
      profile = "free";
      accessMode = "free";
      profileSource = "auto";
      goDetection = { checked: false, available: false, reason: "no_go_models_listed" };
    } else {
      profileSource = "auto";
      let resolvedProbe: GoProbeResult = { ok: false, reason: "no_probe_candidates" };
      let resolvedProbeModel = probeCandidates[0];
      for (const candidate of probeCandidates) {
        const probe = await this.probeGoModel(candidate);
        resolvedProbe = probe;
        resolvedProbeModel = candidate;
        if (probe.ok) {
          break;
        }
        if (detectGeoBlockedError(probe.reason)) {
          geoBlockedModels.add(candidate.toLowerCase());
          continue;
        }
        break;
      }
      profile = resolvedProbe.ok ? "go" : "free";
      accessMode = resolvedProbe.ok ? "free+go" : "free";
      goDetection = {
        checked: true,
        available: resolvedProbe.ok,
        probeModel: resolvedProbeModel,
        reason: resolvedProbe.reason,
      };
    }

    const effectiveExcludeModels =
      geoBlockedModels.size > 0
        ? Array.from(new Set([...excludeModels, ...geoBlockedModels]))
        : excludeModels;

    const classified = classifyModels(localResult.models, remoteCatalog, {
      nowUtc: nowDate,
      allowContributor,
      goModelsById,
      requireZdr,
      excludeModels: effectiveExcludeModels,
      profile,
      accessMode,
      profileSource,
      goDetection,
    });

    const source: CatalogSnapshot["source"] = localResult.usedDefaults
      ? remoteCatalog
        ? "defaults+remote"
        : "defaults+heuristic"
      : remoteCatalog
        ? "opencode+remote"
        : "opencode+heuristic";

    const snapshot: CatalogSnapshot = {
      updatedAt: nowDate.toISOString(),
      ttlHours: this.ttlHours,
      source,
      appliedFilters,
      ...classified,
    };

    await this.writeCacheFiles(snapshot);
    this.cached = snapshot;
    return snapshot;
  }
}
