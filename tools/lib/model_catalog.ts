import { readFileSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import {
  FREE_TIER_MODELS,
  GO_TIER_MODELS,
  resolveModelProfile,
  type ModelProfile,
  type Tier,
} from "./bridge_core.ts";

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
}

export interface CatalogSnapshot {
  updatedAt: string;
  ttlHours: number;
  source: "opencode+remote" | "opencode+heuristic" | "defaults+remote" | "defaults+heuristic";
  profile: ModelProfile;
  models: CatalogModelEntry[];
  tiers: {
    free: Record<Tier, string[]>;
    go: Record<Tier, string[]>;
  };
  envVars: {
    OPENCODE_BRIDGE_FREE_MODELS: string;
    OPENCODE_BRIDGE_FAST_MODELS: string;
    OPENCODE_BRIDGE_REASONING_MODELS: string;
  };
  matrixMarkdown: string;
}

const UTC_DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;
const REMOTE_CATALOG_URL = "https://models.opencode.ai/experimental/v2.0/api.json";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function matchCondition(cond: any, utcDay: string, utcHHMM: string): boolean {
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
  if (Array.isArray(cond.all)) {
    if (!cond.all.every((sub: unknown) => matchCondition(sub, utcDay, utcHHMM))) return false;
  }
  if (Array.isArray(cond.any)) {
    if (!cond.any.some((sub: unknown) => matchCondition(sub, utcDay, utcHHMM))) return false;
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

  let factor = 1;
  for (const rule of multipliers) {
    if (rule?.when && matchCondition(rule.when, utcDay, utcHHMM)) {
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

function freeFastRank(id: string): number {
  if (id === "deepseek-v4.1-flash-free") return 0;
  if (id === "hy4-flash-free") return 1;
  if (id === "mimo-v2.6-flash-free") return 3;
  if (id === "nemotron-3.5-lightning-free") return 4;
  return 2;
}

function formatMatrixMarkdown(
  profile: ModelProfile,
  tiers: { free: Record<Tier, string[]>; go: Record<Tier, string[]> },
  byModel: Map<string, CatalogModelEntry>,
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

  return [
    `# Matriz de selección OpenCode (perfil activo: \`${profile}\`)`,
    ``,
    `Actualizado: \`${updatedAt}\``,
    ``,
    `## Nivel A — Antigravity vs OpenCode (ahorro de tokens)`,
    `| Tarea | Destino recomendado | Motivo |`,
    `| :--- | :--- | :--- |`,
    `| Cambio <~20 líneas en 1 archivo | Directo en Antigravity | Evita overhead de worktree y prompt inicial |`,
    `| Lectura, resumen o revisión media | OpenCode \`free\` + \`readonly\` | Costo $0 en cuota Antigravity; salida ≤4000 chars |`,
    `| Ediciones mecánicas / tests con verificación | OpenCode \`free\` o \`fast\` + \`worker\` | Descarga generación de código fuera de Antigravity |`,
    `| Implementación acotada de un slice | OpenCode \`fast\` + \`worker\` | Prioriza modelos económicos sin recargo 2x |`,
    `| Debugging no trivial / fallo tras \`fast\` | OpenCode \`reasoning\` | Razonamiento económico antes de escalar a Hydrogen/Argon |`,
    `| Arquitectura, seguridad, auth, migraciones | Directo en Hydrogen / Argon | Evita retrabajo costoso |`,
    ``,
    `## Nivel B — Cascadas activas (top por eficiencia)`,
    `| Tier | Orden de cascada (perfil \`${profile}\`) |`,
    `| :--- | :--- |`,
    `| \`free\` | ${describe(active.free)} |`,
    `| \`fast\` | ${describe(active.fast)} |`,
    `| \`reasoning\` | ${describe(active.reasoning)} |`,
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
  },
): Omit<CatalogSnapshot, "updatedAt" | "ttlHours" | "source"> {
  const nowUtc = opts?.nowUtc ?? new Date();
  const allowContributor = opts?.allowContributor ?? false;
  const profile = opts?.profile ?? "free";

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
    seen.add(full);

    const remote = remoteCatalog?.[provider]?.models?.[id];
    if (!remote) {
      entries.push(heuristicEntry(full, provider, id));
      continue;
    }

    const status = String(remote.status ?? "active");
    const tools = remote.capabilities?.tools?.supported !== false;
    if (status === "deprecated" || !tools) continue;

    const reasoning = remote.capabilities?.reasoning?.supported !== false;
    const inputPrice = Number(remote.cost?.text?.input?.price ?? 0);
    const outputPrice = Number(remote.cost?.text?.output?.price ?? 0);
    const contextK = remote.limit?.context
      ? Math.round(Number(remote.limit.context) / 1000)
      : 200;
    const activeMultiplier = computeActiveMultiplier(remote.cost?.multipliers, nowUtc);
    const effectiveCost = (inputPrice + 3 * outputPrice) * activeMultiplier;
    const isAlphaOrBeta = status === "beta" || /(^|-)alpha(-|$)/i.test(id);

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
    });
  }

  const freePool = entries.filter((e) => e.provider === "opencode");
  const freeFastList = [...freePool]
    .sort((a, b) => {
      if (a.isAlphaOrBeta !== b.isAlphaOrBeta) return a.isAlphaOrBeta ? 1 : -1;
      const ra = freeFastRank(a.id);
      const rb = freeFastRank(b.id);
      if (ra !== rb) return ra - rb;
      return b.contextK - a.contextK;
    })
    .slice(0, 6)
    .map((e) => e.model);

  const freeReasonList = [...freePool]
    .sort((a, b) => {
      if (a.isAlphaOrBeta !== b.isAlphaOrBeta) return a.isAlphaOrBeta ? 1 : -1;
      if (b.contextK !== a.contextK) return b.contextK - a.contextK;
      return freeFastRank(a.id) - freeFastRank(b.id);
    })
    .slice(0, 6)
    .map((e) => e.model);

  const goPool = entries.filter((e) => e.provider === "opencode-go");
  const goAffordable = goPool.filter((e) => e.effectiveCost <= 12);
  const goBase =
    goAffordable.length > 0
      ? goAffordable
      : [...goPool].sort((a, b) => a.effectiveCost - b.effectiveCost).slice(0, 4);

  const goFastList = [...goBase]
    .filter((e) => !e.isAlphaOrBeta && e.effectiveCost <= 2.5)
    .sort((a, b) => a.effectiveCost - b.effectiveCost || b.contextK - a.contextK)
    .slice(0, 6)
    .map((e) => e.model);

  const goReasonList = [...goBase]
    .filter((e) => !e.isAlphaOrBeta && e.reasoning && e.effectiveCost > 2.0)
    .sort((a, b) => a.effectiveCost - b.effectiveCost || b.contextK - a.contextK)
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
  const envVars = {
    OPENCODE_BRIDGE_FREE_MODELS: active.free.join(","),
    OPENCODE_BRIDGE_FAST_MODELS: active.fast.join(","),
    OPENCODE_BRIDGE_REASONING_MODELS: active.reasoning.join(","),
  };

  const byModel = new Map(entries.map((e) => [e.model, e]));
  const matrixMarkdown = formatMatrixMarkdown(
    profile,
    tiers,
    byModel,
    nowUtc.toISOString(),
  );

  return { profile, models: entries, tiers, envVars, matrixMarkdown };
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

export interface ModelCatalogOptions {
  env?: Record<string, string | undefined>;
  cacheDir?: string;
  now?: () => number;
  listLocalModels?: () => Promise<string[]>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  fetchRemoteCatalog?: () => Promise<Record<string, any> | null>;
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
  private cached?: CatalogSnapshot;
  private inFlightRefresh?: Promise<CatalogSnapshot>;

  constructor(opts?: ModelCatalogOptions) {
    this.env = opts?.env ?? process.env;
    this.cacheDir =
      opts?.cacheDir ??
      (this.env.PLUGIN_DATA || path.resolve(import.meta.dir, "..", "..", ".cache"));
    this.now = opts?.now ?? Date.now;
    const rawTtl = Number(this.env.OPENCODE_BRIDGE_CATALOG_TTL_HOURS);
    this.ttlHours = Number.isFinite(rawTtl) && rawTtl > 0 ? rawTtl : 6;
    this.ttlMs = this.ttlHours * 3_600_000;
    this.listLocalModels = opts?.listLocalModels;
    this.fetchRemoteCatalog = opts?.fetchRemoteCatalog ?? defaultFetchRemoteCatalog;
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
        return parsed;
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

  getCachedTiersSync(profile: ModelProfile): Record<Tier, string[]> | undefined {
    if (!this.cached) {
      this.cached = this.loadDiskCacheSync();
    }
    return this.cached?.tiers?.[profile];
  }

  maybeRefreshInBackground(): void {
    if (!this.cached || this.isExpired(this.cached)) {
      void this.refresh().catch(() => {});
    }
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

  private async doRefresh(): Promise<CatalogSnapshot> {
    const localResult = this.listLocalModels
      ? { models: await this.listLocalModels(), usedDefaults: false }
      : await defaultListLocalModels();
    const remoteCatalog = await this.fetchRemoteCatalog();

    const profile = resolveModelProfile(this.env);
    const allowContributor = ["1", "true"].includes(
      this.env.OPENCODE_BRIDGE_ALLOW_CONTRIBUTOR?.trim().toLowerCase() ?? "",
    );
    const nowDate = new Date(this.now());

    const classified = classifyModels(localResult.models, remoteCatalog, {
      nowUtc: nowDate,
      allowContributor,
      profile,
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
      ...classified,
    };

    await fs.mkdir(this.cacheDir, { recursive: true });
    const paths = this.getCachePaths();
    const envContent = [
      `# Generado automáticamente por opencode-mcp-bridge (perfil: ${profile}, source: ${source})`,
      `# Actualizado: ${snapshot.updatedAt}`,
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

    this.cached = snapshot;
    return snapshot;
  }
}
