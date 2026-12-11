import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  BridgeService,
  cleanupStalePatches,
  DEFAULT_TIER_MODELS,
  FREE_TIER_MODELS,
  GO_TIER_MODELS,
  git,
  resolveMaxTimeoutSec,
  resolveTierModels,
  type SessionExecutor,
  type SessionRunInput,
  type SessionRunOutput,
} from "../tools/lib/bridge_core.ts";
import {
  buildCliArgs,
  CliSessionExecutor,
  parseCliNdjson,
} from "../tools/lib/cli_executor.ts";
import {
  classifyModels,
  computeActiveMultiplier,
  ModelCatalogManager,
} from "../tools/lib/model_catalog.ts";
import { SubagentMemoryStore } from "../tools/lib/memory_store.ts";
import { ModelTelemetryStore } from "../tools/lib/telemetry_store.ts";

class MockExecutor implements SessionExecutor {
  calls: SessionRunInput[] = [];
  constructor(
    private readonly handler: (
      input: SessionRunInput,
    ) => Promise<SessionRunOutput> | SessionRunOutput,
  ) {}

  async run(input: SessionRunInput): Promise<SessionRunOutput> {
    this.calls.push(input);
    return await this.handler(input);
  }
}

const tempDirs: string[] = [];
const tempFiles: string[] = [];

async function createTempRepo(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "oc-bridge-test-"));
  tempDirs.push(dir);
  await git(["init"], dir);
  await git(["config", "user.name", "Test User"], dir);
  await git(["config", "user.email", "test@example.com"], dir);
  await git(["config", "core.autocrlf", "false"], dir);
  await Bun.write(path.join(dir, "a.txt"), "linea 1\nlinea 2\n");
  await git(["add", "a.txt"], dir);
  await git(["commit", "-m", "init"], dir);
  return path.resolve(dir);
}

async function waitDone(svc: BridgeService, jobId: string) {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const res = svc.getAgentResult(jobId);
    if (res.status !== "running") return res;
    await Bun.sleep(25);
  }
  throw new Error(`Timeout esperando job ${jobId}`);
}

async function exists(p: string): Promise<boolean> {
  try {
    await fs.stat(p);
    return true;
  } catch {
    return false;
  }
}

afterEach(async () => {
  for (const f of tempFiles.splice(0)) {
    await fs.rm(f, { force: true }).catch(() => {});
  }
  for (const d of tempDirs.splice(0)) {
    await fs.rm(d, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
  }
});

describe("BridgeService & WorktreeManager", () => {
  test("1. captura estado sucio (git stash create) en el worktree", async () => {
    const repo = await createTempRepo();
    await Bun.write(path.join(repo, "a.txt"), "contenido sucio sin commit\n");

    let seenInWorktree = "";
    const svc = new BridgeService(
      new MockExecutor(async (input) => {
        seenInWorktree = await Bun.file(
          path.join(input.worktreeDir, "a.txt"),
        ).text();
        return { stdout: "leido ok" };
      }),
    );

    const spawned = await svc.spawnAgent({
      task: "leer a.txt",
      tier: "free",
      mode: "readonly",
      repo_path: repo,
    });
    const res = await waitDone(svc, spawned.job_id);
    expect(res.status).toBe("done");
    expect(seenInWorktree).toBe("contenido sucio sin commit\n");
    expect(res.has_patch).toBe(false);
  });

  test("2. incluye archivos untracked con git add -N . y los aplica", async () => {
    const repo = await createTempRepo();
    const svc = new BridgeService(
      new MockExecutor(async (input) => {
        await Bun.write(path.join(input.worktreeDir, "nuevo.txt"), "hola mundo\n");
        return { stdout: "creado nuevo.txt" };
      }),
    );

    const spawned = await svc.spawnAgent({
      task: "crear nuevo.txt",
      tier: "fast",
      mode: "worker",
      repo_path: repo,
    });
    const res = await waitDone(svc, spawned.job_id);
    expect(res.status).toBe("done");
    expect(res.has_patch).toBe(true);
    expect(res.diff_stat).toContain("nuevo.txt");

    const applied = await svc.applyAgentChanges(spawned.job_id);
    expect(applied.applied).toBe(true);
    expect(await Bun.file(path.join(repo, "nuevo.txt")).text()).toBe(
      "hola mundo\n",
    );
  });

  test("3. running inmediato, truncado <=4000, apply limpio, doble apply y conflicto", async () => {
    const repo = await createTempRepo();
    const longOutput = "x".repeat(5000);
    const svc = new BridgeService(
      new MockExecutor(async (input) => {
        await Bun.write(path.join(input.worktreeDir, "a.txt"), "actualizado\n");
        return { stdout: longOutput };
      }),
    );

    const spawned = await svc.spawnAgent({
      task: "actualizar a.txt",
      mode: "worker",
      repo_path: repo,
    });
    expect(spawned.status).toBe("running");

    const res = await waitDone(svc, spawned.job_id);
    expect(res.status).toBe("done");
    expect(res.stdout_summary.length).toBeLessThanOrEqual(4000);
    expect(res.stdout_summary).not.toContain("diff --git");

    const patchPath = path.join(os.tmpdir(), `opencode-patch-${spawned.job_id}.patch`);
    expect(await exists(patchPath)).toBe(true);

    const firstApply = await svc.applyAgentChanges(spawned.job_id);
    expect(firstApply.applied).toBe(true);
    expect(await exists(patchPath)).toBe(false);

    const secondApply = await svc.applyAgentChanges(spawned.job_id);
    expect(secondApply.applied).toBe(false);

    // Conflicto en segundo job
    const svcConflict = new BridgeService(
      new MockExecutor(async (input) => {
        await Bun.write(path.join(input.worktreeDir, "a.txt"), "cambio en conflicto\n");
        return { stdout: "listo" };
      }),
    );
    const job2 = await svcConflict.spawnAgent({
      task: "otro cambio en a.txt",
      mode: "worker",
      repo_path: repo,
    });
    const r2 = await waitDone(svcConflict, job2.job_id);
    expect(r2.has_patch).toBe(true);
    const conflictPatch = path.join(os.tmpdir(), `opencode-patch-${job2.job_id}.patch`);
    tempFiles.push(conflictPatch);

    await Bun.write(path.join(repo, "a.txt"), "conflicto externo\n");
    const conflictApply = await svcConflict.applyAgentChanges(job2.job_id);
    expect(conflictApply.applied).toBe(false);
    expect(conflictApply.error).toContain("git apply --check");
    expect(await Bun.file(path.join(repo, "a.txt")).text()).toBe(
      "conflicto externo\n",
    );
    expect(await exists(conflictPatch)).toBe(true);
  });

  test("4. circuit breaker 15 min, reset del worktree en 429 y estado rate_limited", async () => {
    const repo = await createTempRepo();
    let clock = 1_000_000;
    const exec = new MockExecutor(async (input) => {
      if (input.model === DEFAULT_TIER_MODELS.free[0]) {
        await Bun.write(path.join(input.worktreeDir, "basura.txt"), "parcial");
        return { stdout: "", stderr: "HTTP 429 Too Many Requests", rateLimited: true };
      }
      const hasBasura = await exists(path.join(input.worktreeDir, "basura.txt"));
      expect(hasBasura).toBe(false);
      await Bun.write(path.join(input.worktreeDir, "limpio.txt"), "ok\n");
      return { stdout: "listo con fallback" };
    });

    const svc = new BridgeService(exec, { now: () => clock });
    const j1 = await svc.spawnAgent({
      task: "fallback",
      tier: "free",
      mode: "worker",
      repo_path: repo,
    });
    const r1 = await waitDone(svc, j1.job_id);
    expect(r1.status).toBe("done");
    expect(r1.model).toBe(DEFAULT_TIER_MODELS.free[1]);
    expect(r1.diff_stat).toContain("limpio.txt");
    expect(r1.diff_stat).not.toContain("basura.txt");

    // Dentro de los 15 minutos, el modelo 0 no debe volver a llamarse
    clock += 60_000;
    const callsBefore = exec.calls.length;
    const j2 = await svc.spawnAgent({
      task: "siguiente",
      tier: "free",
      mode: "readonly",
      repo_path: repo,
    });
    const r2 = await waitDone(svc, j2.job_id);
    expect(r2.status).toBe("done");
    expect(exec.calls.slice(callsBefore).map((c) => c.model)).toEqual([
      DEFAULT_TIER_MODELS.free[1],
    ]);

    // Si todos los modelos fallan por cuota -> rate_limited
    const allLimitedSvc = new BridgeService(
      new MockExecutor(() => ({ stdout: "", stderr: "quota exceeded" })),
      {
        env: { OPENCODE_BRIDGE_FREE_MODELS: "m1,m2" },
      },
    );
    const j3 = await allLimitedSvc.spawnAgent({
      task: "agotado",
      tier: "free",
      mode: "readonly",
      repo_path: repo,
    });
    const r3 = await waitDone(allLimitedSvc, j3.job_id);
    expect(r3.status).toBe("rate_limited");
  });

  test("5. limpieza garantizada tras excepción y timeout sin huérfanos en worktree list", async () => {
    const repo = await createTempRepo();
    const svcFail = new BridgeService(
      new MockExecutor(() => {
        throw new Error("fallo inesperado");
      }),
    );
    const jFail = await svcFail.spawnAgent({
      task: "explotar",
      mode: "worker",
      repo_path: repo,
    });
    const rFail = await waitDone(svcFail, jFail.job_id);
    expect(rFail.status).toBe("failed");
    expect(rFail.stderr).toContain("fallo inesperado");
    expect(await exists(path.join(os.tmpdir(), `opencode-wt-${jFail.job_id}`))).toBe(false);

    const svcTimeout = new BridgeService(
      new MockExecutor(() => ({
        stdout: "",
        timedOut: true,
        stderr: "Timeout alcanzado",
      })),
    );
    const jTo = await svcTimeout.spawnAgent({
      task: "lento",
      mode: "worker",
      repo_path: repo,
      timeout_sec: 10,
    });
    const rTo = await waitDone(svcTimeout, jTo.job_id);
    expect(rTo.status).toBe("failed");
    expect(await exists(path.join(os.tmpdir(), `opencode-wt-${jTo.job_id}`))).toBe(false);

    const wtList = await git(["worktree", "list", "--porcelain"], repo);
    const worktreeLines = wtList.stdout
      .split(/\r?\n/)
      .filter((line) => line.startsWith("worktree "));
    expect(worktreeLines).toHaveLength(1);
  });

  test("6. portabilidad de repo_path, fallback REPO_PATH y overrides CSV de modelos", async () => {
    const repo = await createTempRepo();
    const subDir = path.join(repo, "src", "nested");
    await fs.mkdir(subDir, { recursive: true });

    const svcNoEnv = new BridgeService(
      new MockExecutor(() => ({ stdout: "ok" })),
      { env: {} },
    );
    const fromSub = await svcNoEnv.spawnAgent({
      task: "desde subcarpeta",
      mode: "readonly",
      repo_path: subDir,
    });
    expect(fromSub.repo_path).toBe(repo);
    await waitDone(svcNoEnv, fromSub.job_id);

    await expect(
      svcNoEnv.spawnAgent({ task: "sin repo", mode: "readonly" }),
    ).rejects.toThrow(/repo_path|REPO_PATH/);

    const nonRepo = await fs.mkdtemp(path.join(os.tmpdir(), "oc-nonrepo-"));
    tempDirs.push(nonRepo);
    await expect(
      svcNoEnv.spawnAgent({
        task: "no es repo",
        mode: "readonly",
        repo_path: nonRepo,
      }),
    ).rejects.toThrow(/repositorio Git/);

    const svcWithEnv = new BridgeService(
      new MockExecutor(() => ({ stdout: "ok" })),
      { env: { REPO_PATH: repo } },
    );
    const fromEnv = await svcWithEnv.spawnAgent({
      task: "desde env",
      mode: "readonly",
    });
    expect(fromEnv.repo_path).toBe(repo);
    await waitDone(svcWithEnv, fromEnv.job_id);

    const def = resolveTierModels({});
    expect(def.free).toEqual([...FREE_TIER_MODELS.free]);
    expect(def.fast).toEqual([...FREE_TIER_MODELS.fast]);
    expect(def.reasoning).toEqual([...FREE_TIER_MODELS.reasoning]);

    const goProfile = resolveTierModels({ OPENCODE_BRIDGE_PROFILE: "go" });
    expect(goProfile.free).toEqual([...GO_TIER_MODELS.free]);
    expect(goProfile.fast).toEqual([...GO_TIER_MODELS.fast]);
    expect(goProfile.reasoning).toEqual([...GO_TIER_MODELS.reasoning]);

    const custom = resolveTierModels({
      OPENCODE_BRIDGE_PROFILE: "go",
      OPENCODE_BRIDGE_FREE_MODELS: " m1 , , m2 ",
      OPENCODE_BRIDGE_FAST_MODELS: "m-fast",
      OPENCODE_BRIDGE_REASONING_MODELS: "   ",
    });
    expect(custom.free).toEqual(["m1", "m2"]);
    expect(custom.fast).toEqual(["m-fast"]);
    expect(custom.reasoning).toEqual([...GO_TIER_MODELS.reasoning]);

    expect(() =>
      resolveTierModels({ OPENCODE_BRIDGE_PROFILE: "invalido" }),
    ).toThrow(/OPENCODE_BRIDGE_PROFILE/);
  });

  test("7. handshake MCP stdio sin REPO_PATH lista exactamente las 5 herramientas", async () => {
    const cleanEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (k !== "REPO_PATH" && v !== undefined) {
        cleanEnv[k] = v;
      }
    }

    const transport = new StdioClientTransport({
      command: "bun",
      args: ["run", "tools/opencode_bridge.ts"],
      cwd: path.resolve(import.meta.dir, ".."),
      env: cleanEnv,
    });
    const client = new Client({ name: "bridge-test-client", version: "0.1.0" });

    try {
      await client.connect(transport);
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual([
        "apply_agent_changes",
        "get_agent_result",
        "get_model_matrix",
        "spawn_opencode_agent",
        "subagent_memory",
      ]);
    } finally {
      await client.close();
    }
  });

  test("8. parseCliNdjson deduplica por último messageID y captura errores", () => {
    const ndjson = [
      JSON.stringify({
        type: "text",
        part: { messageID: "m1", text: "OK" },
      }),
      JSON.stringify({
        type: "step_finish",
        part: { reason: "stop" },
      }),
      JSON.stringify({
        type: "text",
        part: { messageID: "m2", text: "OK" },
      }),
    ].join("\n");
    expect(parseCliNdjson(ndjson)).toEqual({ text: "OK", errorText: undefined });

    const errNdjson = JSON.stringify({
      type: "error",
      error: { status: 429, message: "Free usage limit reached" },
    });
    expect(parseCliNdjson(errNdjson).errorText).toContain("429");
    expect(parseCliNdjson(errNdjson).errorText).toContain("Free usage limit reached");
  });

  test("9. semáforo de concurrencia limita jobs simultáneos y limpia worktrees", async () => {
    const repo = await createTempRepo();
    let inFlight = 0;
    let maxInFlight = 0;
    const svc = new BridgeService(
      new MockExecutor(async () => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await Bun.sleep(80);
        inFlight--;
        return { stdout: "ok" };
      }),
      { maxConcurrent: 2 },
    );

    const spawned = await Promise.all([
      svc.spawnAgent({ task: "j1", tier: "free", mode: "readonly", repo_path: repo }),
      svc.spawnAgent({ task: "j2", tier: "free", mode: "readonly", repo_path: repo }),
      svc.spawnAgent({ task: "j3", tier: "free", mode: "readonly", repo_path: repo }),
      svc.spawnAgent({ task: "j4", tier: "free", mode: "readonly", repo_path: repo }),
    ]);
    const results = await Promise.all(
      spawned.map((s) => waitDone(svc, s.job_id)),
    );
    expect(results.every((r) => r.status === "done")).toBe(true);
    expect(maxInFlight).toBe(2);

    const wtList = await git(["worktree", "list", "--porcelain"], repo);
    const worktreeLines = wtList.stdout
      .split(/\r?\n/)
      .filter((line) => line.startsWith("worktree "));
    expect(worktreeLines).toHaveLength(1);
  });

  test("10. classifyModels, computeActiveMultiplier y precedencia de resolveTierModels", () => {
    const multipliers = [
      {
        factor: 2,
        when: {
          utc_days: { in: ["mon", "tue", "wed", "thu", "fri"] },
          any: [
            { all: [{ utc_hours: { gte: "01:00" } }, { utc_hours: { lt: "04:00" } }] },
          ],
        },
      },
    ];
    expect(computeActiveMultiplier(multipliers, new Date("2026-12-07T02:00:00Z"))).toBe(2);
    expect(computeActiveMultiplier(multipliers, new Date("2026-12-07T15:00:00Z"))).toBe(1);

    const local = [
      "opencode/deepseek-v4.1-flash-free",
      "opencode/hy4-flash-free",
      "opencode/old-deprecated-free",
      "opencode-go/iceman-contributor-free",
      "opencode-go/hy4-flash",
      "opencode-go/mimo-v2.6-flash",
      "opencode-go/deepseek-v4.1-flash",
      "opencode-go/mimo-v2.6-pro",
      "opencode-go/gemini-4-argon",
      "opencode-go/no-tools",
      "mistral/mistral-large",
    ];
    const remote = {
      opencode: {
        models: {
          "deepseek-v4.1-flash-free": {
            status: "active",
            limit: { context: 200000 },
            capabilities: { tools: { supported: true }, reasoning: { supported: true } },
            cost: { text: { input: { price: 0 }, output: { price: 0 } } },
          },
          "hy4-flash-free": {
            status: "active",
            limit: { context: 1049000 },
            capabilities: { tools: { supported: true }, reasoning: { supported: true } },
            cost: { text: { input: { price: 0 }, output: { price: 0 } } },
          },
          "old-deprecated-free": {
            status: "deprecated",
            limit: { context: 200000 },
            capabilities: { tools: { supported: true }, reasoning: { supported: true } },
            cost: { text: { input: { price: 0 }, output: { price: 0 } } },
          },
        },
      },
      "opencode-go": {
        models: {
          "iceman-contributor-free": {
            status: "active",
            limit: { context: 262000 },
            capabilities: { tools: { supported: true }, reasoning: { supported: true } },
            cost: { text: { input: { price: 0 }, output: { price: 0 } } },
          },
          "hy4-flash": {
            status: "active",
            limit: { context: 1049000 },
            capabilities: { tools: { supported: true }, reasoning: { supported: true } },
            cost: { text: { input: { price: 0.07 }, output: { price: 0.28 } } },
          },
          "mimo-v2.6-flash": {
            status: "active",
            limit: { context: 1049000 },
            capabilities: { tools: { supported: true }, reasoning: { supported: true } },
            cost: { text: { input: { price: 0.14 }, output: { price: 0.28 } } },
          },
          "deepseek-v4.1-flash": {
            status: "active",
            limit: { context: 1000000 },
            capabilities: { tools: { supported: true }, reasoning: { supported: true } },
            cost: {
              text: { input: { price: 0.15 }, output: { price: 0.6 } },
              multipliers,
            },
          },
          "mimo-v2.6-pro": {
            status: "active",
            limit: { context: 1049000 },
            capabilities: { tools: { supported: true }, reasoning: { supported: true } },
            cost: { text: { input: { price: 0.435 }, output: { price: 0.87 } } },
          },
          "gemini-4-argon": {
            status: "active",
            limit: { context: 1049000 },
            capabilities: { tools: { supported: true }, reasoning: { supported: true } },
            cost: { text: { input: { price: 4 }, output: { price: 20 } } },
          },
          "no-tools": {
            status: "active",
            limit: { context: 200000 },
            capabilities: { tools: { supported: false }, reasoning: { supported: true } },
            cost: { text: { input: { price: 0.1 }, output: { price: 0.2 } } },
          },
        },
      },
    };

    const peak = classifyModels(local, remote, {
      nowUtc: new Date("2026-12-07T02:00:00Z"),
      profile: "go",
    });
    const peakIds = peak.models.map((m) => m.model);
    expect(peakIds).not.toContain("opencode/old-deprecated-free");
    expect(peakIds).not.toContain("opencode-go/no-tools");
    expect(peakIds).not.toContain("opencode-go/iceman-contributor-free");
    expect(peakIds).not.toContain("mistral/mistral-large");
    expect(peak.tiers.go.fast[0]).toBe("opencode-go/hy4-flash");
    expect(peak.tiers.go.fast[1]).toBe("opencode-go/mimo-v2.6-flash");
    expect(peak.tiers.go.fast).not.toContain("opencode-go/gemini-4-argon");
    expect(peak.tiers.go.reasoning).toContain("opencode-go/mimo-v2.6-pro");
    expect(peak.tiers.go.reasoning).not.toContain("opencode-go/gemini-4-argon");

    const withContrib = classifyModels(local, remote, {
      nowUtc: new Date("2026-12-07T15:00:00Z"),
      allowContributor: true,
      profile: "go",
    });
    expect(withContrib.models.map((m) => m.model)).toContain(
      "opencode-go/iceman-contributor-free",
    );

    const heuristic = classifyModels(local, null, { profile: "free" });
    expect(heuristic.tiers.free.free.length).toBeGreaterThan(0);
    expect(heuristic.models.every((m) => m.source === "heuristic")).toBe(true);

    // Precedencia: env CSV > caché > defaults embebidos
    const cachedTiers = {
      free: ["cached/free-1"],
      fast: ["cached/fast-1"],
      reasoning: ["cached/reason-1"],
    };
    const fromCache = resolveTierModels({}, cachedTiers);
    expect(fromCache.free).toEqual(["cached/free-1"]);
    const envWins = resolveTierModels(
      { OPENCODE_BRIDGE_FREE_MODELS: "env/free-1" },
      cachedTiers,
    );
    expect(envWins.free).toEqual(["env/free-1"]);
    expect(envWins.fast).toEqual(["cached/fast-1"]);
  });

  test("11. ModelCatalogManager persiste caché en disco, respeta TTL y refresca bajo demanda", async () => {
    const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), "oc-cat-test-"));
    tempDirs.push(cacheDir);
    let clock = 1_700_000_000_000;
    let fetchCalls = 0;

    const mgr = new ModelCatalogManager({
      cacheDir,
      now: () => clock,
      env: { OPENCODE_BRIDGE_CATALOG_TTL_HOURS: "6" },
      listLocalModels: async () => [
        "opencode/deepseek-v4.1-flash-free",
        "opencode/hy4-flash-free",
      ],
      fetchRemoteCatalog: async () => {
        fetchCalls++;
        return null;
      },
    });

    const snap1 = await mgr.getSnapshot();
    expect(fetchCalls).toBe(1);
    expect(snap1.source).toBe("opencode+heuristic");
    const paths = mgr.getCachePaths();
    expect(await exists(paths.catalogJson)).toBe(true);
    expect(await exists(paths.modelsEnv)).toBe(true);
    expect(await exists(paths.matrixMd)).toBe(true);
    const envText = await Bun.file(paths.modelsEnv).text();
    expect(envText).toContain("OPENCODE_BRIDGE_FREE_MODELS=");

    // Dentro del TTL no re-consulta fetchRemoteCatalog
    clock += 3_600_000;
    const snap2 = await mgr.getSnapshot();
    expect(fetchCalls).toBe(1);
    expect(snap2.updatedAt).toBe(snap1.updatedAt);

    // Con refresh: true actualiza caché y timestamp
    clock += 60_000;
    const snap3 = await mgr.getSnapshot({ refresh: true });
    expect(fetchCalls).toBe(2);
    expect(snap3.updatedAt).not.toBe(snap1.updatedAt);
  });

  test("12. SubagentMemoryStore FTS5 aisla repos, inyecta contexto y auto-guarda resumen", async () => {
    const repoA = await createTempRepo();
    const repoB = await createTempRepo();
    const mem = new SubagentMemoryStore({ dbPath: ":memory:" });

    try {
      mem.save({
        repoPath: repoA,
        topic: "auth-jwt",
        content: "Usar guard JwtAuthGuard en controllers/auth.ts",
      });
      mem.save({
        repoPath: repoB,
        topic: "db-prisma",
        content: "Usar PrismaService solo en repositorios",
      });

      const hitsA = mem.search({
        repoPath: repoA,
        query: '¿Cómo va "auth-jwt" y JwtAuthGuard?!',
      });
      expect(hitsA).toHaveLength(1);
      expect(hitsA[0]?.topic).toBe("auth-jwt");
      expect(mem.search({ repoPath: repoB, query: "JwtAuthGuard" }).map((e) => e.topic)).not.toContain("auth-jwt");

      const seenPrompts: string[] = [];
      const svc = new BridgeService(
        new MockExecutor((input) => {
          seenPrompts.push(input.task);
          return { stdout: `hecho-${seenPrompts.length}` };
        }),
        { memory: mem },
      );

      const j1 = await svc.spawnAgent({
        task: "Implementar endpoint login con JwtAuthGuard",
        tier: "free",
        mode: "readonly",
        repo_path: repoA,
        context_topic: "auth-jwt",
      });
      await waitDone(svc, j1.job_id);
      expect(seenPrompts[0]).toContain("## Contexto compartido del repositorio");
      expect(seenPrompts[0]).toContain("JwtAuthGuard");

      // El segundo job recibe el resumen auto-guardado por el primero
      const j2 = await svc.spawnAgent({
        task: "Revisar auth-jwt",
        tier: "free",
        mode: "readonly",
        repo_path: repoA,
        context_topic: "auth-jwt:last",
      });
      await waitDone(svc, j2.job_id);
      expect(seenPrompts[1]).toContain("hecho-1");

      // use_memory: false desactiva la inyección
      const j3 = await svc.spawnAgent({
        task: "Sin memoria",
        tier: "free",
        mode: "readonly",
        repo_path: repoA,
        context_topic: "auth-jwt",
        use_memory: false,
      });
      await waitDone(svc, j3.job_id);
      expect(seenPrompts[2]).toBe("Sin memoria");

      const cleared = mem.clear({ repoPath: repoA });
      expect(cleared.deleted).toBeGreaterThanOrEqual(2);
      expect(mem.search({ repoPath: repoA })).toHaveLength(0);
    } finally {
      mem.close();
    }
  });

  test("13. autodetección free vs free+go, override por env y degradación en caliente ante 401/403", async () => {
    // 1. Sin modelos opencode-go -> accessMode: free, profile: free, probeCalls === 0
    const cacheDir1 = await fs.mkdtemp(path.join(os.tmpdir(), "oc-auto-1-"));
    tempDirs.push(cacheDir1);
    let probeCalls1 = 0;
    const mgrNoGo = new ModelCatalogManager({
      cacheDir: cacheDir1,
      env: {},
      listLocalModels: async () => ["opencode/deepseek-v4.1-flash-free"],
      fetchRemoteCatalog: async () => null,
      probeGoModel: async () => {
        probeCalls1++;
        return { ok: true, reason: "ok" };
      },
    });
    const snap1 = await mgrNoGo.getSnapshot();
    expect(probeCalls1).toBe(0);
    expect(snap1.accessMode).toBe("free");
    expect(snap1.profile).toBe("free");
    expect(snap1.profileSource).toBe("auto");

    // 2. Con modelos opencode-go + sonda 401 Invalid credential -> accessMode: free
    const cacheDir2 = await fs.mkdtemp(path.join(os.tmpdir(), "oc-auto-2-"));
    tempDirs.push(cacheDir2);
    const mgrGoDenied = new ModelCatalogManager({
      cacheDir: cacheDir2,
      env: {},
      listLocalModels: async () => [
        "opencode/deepseek-v4.1-flash-free",
        "opencode-go/hy4-flash",
      ],
      fetchRemoteCatalog: async () => null,
      probeGoModel: async () => ({
        ok: false,
        reason: "401 Invalid credential",
      }),
    });
    const snap2 = await mgrGoDenied.getSnapshot();
    expect(snap2.accessMode).toBe("free");
    expect(snap2.profile).toBe("free");
    expect(snap2.goDetection.checked).toBe(true);
    expect(snap2.goDetection.available).toBe(false);
    const envText2 = await Bun.file(mgrGoDenied.getCachePaths().modelsEnv).text();
    expect(envText2).toContain("OPENCODE_BRIDGE_DETECTED_ACCESS=free");
    expect(envText2).toContain("OPENCODE_BRIDGE_ACTIVE_PROFILE=free");

    // 3. Con modelos opencode-go + sonda { ok: true } -> accessMode: free+go
    const cacheDir3 = await fs.mkdtemp(path.join(os.tmpdir(), "oc-auto-3-"));
    tempDirs.push(cacheDir3);
    const mgrGoOk = new ModelCatalogManager({
      cacheDir: cacheDir3,
      env: {},
      listLocalModels: async () => [
        "opencode/deepseek-v4.1-flash-free",
        "opencode-go/hy4-flash",
      ],
      fetchRemoteCatalog: async () => null,
      probeGoModel: async () => ({ ok: true, reason: "ok" }),
    });
    const snap3 = await mgrGoOk.getSnapshot();
    expect(snap3.accessMode).toBe("free+go");
    expect(snap3.profile).toBe("go");
    expect(snap3.envVars.OPENCODE_BRIDGE_FAST_MODELS).toContain("opencode-go/");

    // 4. Con modelos opencode-go + sonda { ok: true, rateLimited: true } -> accessMode: free+go
    const cacheDir4 = await fs.mkdtemp(path.join(os.tmpdir(), "oc-auto-4-"));
    tempDirs.push(cacheDir4);
    const mgrGoRate = new ModelCatalogManager({
      cacheDir: cacheDir4,
      env: {},
      listLocalModels: async () => [
        "opencode/deepseek-v4.1-flash-free",
        "opencode-go/hy4-flash",
      ],
      fetchRemoteCatalog: async () => null,
      probeGoModel: async () => ({
        ok: true,
        rateLimited: true,
        reason: "rate_limited_but_authenticated",
      }),
    });
    const snap4 = await mgrGoRate.getSnapshot();
    expect(snap4.accessMode).toBe("free+go");
    expect(snap4.profile).toBe("go");

    // 5. Overrides explícitos OPENCODE_BRIDGE_PROFILE=free y =go -> sin sonda
    const cacheDir5 = await fs.mkdtemp(path.join(os.tmpdir(), "oc-auto-5-"));
    tempDirs.push(cacheDir5);
    let probeCalls5 = 0;
    const mgrEnvFree = new ModelCatalogManager({
      cacheDir: cacheDir5,
      env: { OPENCODE_BRIDGE_PROFILE: "free" },
      listLocalModels: async () => [
        "opencode/deepseek-v4.1-flash-free",
        "opencode-go/hy4-flash",
      ],
      fetchRemoteCatalog: async () => null,
      probeGoModel: async () => {
        probeCalls5++;
        return { ok: true, reason: "ok" };
      },
    });
    const snap5Free = await mgrEnvFree.getSnapshot();
    expect(probeCalls5).toBe(0);
    expect(snap5Free.profile).toBe("free");
    expect(snap5Free.profileSource).toBe("env");

    const mgrEnvGo = new ModelCatalogManager({
      cacheDir: cacheDir5,
      env: { OPENCODE_BRIDGE_PROFILE: "go" },
      listLocalModels: async () => ["opencode/deepseek-v4.1-flash-free"],
      fetchRemoteCatalog: async () => null,
      probeGoModel: async () => {
        probeCalls5++;
        return { ok: false, reason: "should_not_run" };
      },
    });
    const snap5Go = await mgrEnvGo.getSnapshot();
    expect(probeCalls5).toBe(0);
    expect(snap5Go.profile).toBe("go");
    expect(snap5Go.accessMode).toBe("free+go");
    expect(snap5Go.profileSource).toBe("env");

    // 6. Degradación en caliente en BridgeService ante 403 provider.auth
    const repo = await createTempRepo();
    const triedModels: string[] = [];
    const exec = new MockExecutor((input) => {
      triedModels.push(input.model);
      if (input.model.startsWith("opencode-go/")) {
        return {
          stdout: "",
          stderr: "403 provider.auth: An active OpenCode Go subscription is required",
        };
      }
      return { stdout: "ok-free-fallback" };
    });
    const svc = new BridgeService(exec, {
      env: {},
      catalog: mgrGoOk,
    });
    const job = await svc.spawnAgent({
      task: "probar degradación a free",
      tier: "fast",
      mode: "readonly",
      repo_path: repo,
    });
    const res = await waitDone(svc, job.job_id);
    expect(res.status).toBe("done");
    expect(res.model).toStartWith("opencode/");
    expect(res.model).toEndWith("-free");
    expect(triedModels[0]).toStartWith("opencode-go/");
    expect(mgrGoOk.getEffectiveProfileSync()).toBe("free");
  });

  test("14. waitForAgentResult long-poll despierta al terminar, respeta timeout y valida rango", async () => {
    const repo = await createTempRepo();
    const svc = new BridgeService(
      new MockExecutor(async (input) => {
        const delayMs = input.task === "rapido" ? 120 : 1500;
        await Bun.sleep(delayMs);
        return { stdout: `ok-${input.task}` };
      }),
    );

    const t0 = Date.now();
    const fastJob = await svc.spawnAgent({
      task: "rapido",
      tier: "free",
      mode: "readonly",
      repo_path: repo,
    });
    const fastRes = await svc.waitForAgentResult(fastJob.job_id, 5);
    const elapsedFast = Date.now() - t0;
    expect(fastRes.status).toBe("done");
    expect(fastRes.stdout_summary).toBe("ok-rapido");
    expect(elapsedFast).toBeLessThan(2000);

    const slowJob = await svc.spawnAgent({
      task: "lento",
      tier: "free",
      mode: "readonly",
      repo_path: repo,
    });
    const firstWait = await svc.waitForAgentResult(slowJob.job_id, 1);
    expect(firstWait.status).toBe("running");
    const secondWait = await svc.waitForAgentResult(slowJob.job_id, 5);
    expect(secondWait.status).toBe("done");
    expect(secondWait.stdout_summary).toBe("ok-lento");

    await expect(svc.waitForAgentResult(fastJob.job_id, -1)).rejects.toThrow(/wait_sec/);
    await expect(svc.waitForAgentResult(fastJob.job_id, 61)).rejects.toThrow(/wait_sec/);
    await expect(svc.waitForAgentResult(fastJob.job_id, 1.5)).rejects.toThrow(/wait_sec/);
  });

  test("15. untracked seguros en worktree, exclusión de .env, include_diff y cleanupStalePatches", async () => {
    const repo = await createTempRepo();
    await Bun.write(path.join(repo, "app.ts"), "export const val = 1;\n");
    await git(["add", "app.ts"], repo);
    await git(["commit", "-m", "add app"], repo);

    await fs.mkdir(path.join(repo, "specs", "feat"), { recursive: true });
    await Bun.write(path.join(repo, "specs", "feat", "context.md"), "# Spec inicial\n");
    await Bun.write(path.join(repo, ".env.local"), "SECRET=super-secret\n");

    let sawContext = false;
    let sawEnv = true;
    const svc = new BridgeService(
      new MockExecutor(async (input) => {
        sawContext = await exists(path.join(input.worktreeDir, "specs", "feat", "context.md"));
        sawEnv = await exists(path.join(input.worktreeDir, ".env.local"));
        if (input.task === "edit-app") {
          await Bun.write(path.join(input.worktreeDir, "app.ts"), "export const val = 2;\n");
        } else {
          await Bun.write(
            path.join(input.worktreeDir, "specs", "feat", "context.md"),
            "# Spec inicial\nActualizado\n",
          );
        }
        return { stdout: "listo" };
      }),
    );

    const j1 = await svc.spawnAgent({
      task: "edit-app",
      tier: "free",
      mode: "worker",
      repo_path: repo,
    });
    const r1 = await svc.waitForAgentResult(j1.job_id, 5, { includeDiff: true });
    expect(r1.status).toBe("done");
    expect(sawContext).toBe(true);
    expect(sawEnv).toBe(false);
    expect(r1.diff_preview).toContain("app.ts");
    expect(r1.diff_preview).not.toContain("context.md");

    const applied1 = await svc.applyAgentChanges(j1.job_id);
    expect(applied1.applied).toBe(true);
    expect(await Bun.file(path.join(repo, "app.ts")).text()).toBe("export const val = 2;\n");

    // Modificar archivo que aún es untracked en repo debe aplicar limpio
    const j2 = await svc.spawnAgent({
      task: "edit-untracked",
      tier: "free",
      mode: "worker",
      repo_path: repo,
    });
    const r2 = await svc.waitForAgentResult(j2.job_id, 5, { includeDiff: true });
    expect(r2.status).toBe("done");
    expect(r2.diff_preview).toContain("Actualizado");
    const applied2 = await svc.applyAgentChanges(j2.job_id);
    expect(applied2.applied).toBe(true);
    expect(
      await Bun.file(path.join(repo, "specs", "feat", "context.md")).text(),
    ).toBe("# Spec inicial\nActualizado\n");

    // Truncado de diff_preview > 8000 chars
    const bigLine = "x".repeat(9000);
    await Bun.write(path.join(repo, "big.txt"), "init\n");
    await git(["add", "big.txt"], repo);
    await git(["commit", "-m", "add big"], repo);
    const svcBig = new BridgeService(
      new MockExecutor(async (input) => {
        await Bun.write(path.join(input.worktreeDir, "big.txt"), `${bigLine}\n`);
        return { stdout: "big" };
      }),
    );
    const jBig = await svcBig.spawnAgent({
      task: "big-diff",
      tier: "free",
      mode: "worker",
      repo_path: repo,
    });
    const rBig = await svcBig.waitForAgentResult(jBig.job_id, 5, { includeDiff: true });
    expect(rBig.status).toBe("done");
    expect(rBig.diff_preview?.length).toBe(8000);
    expect(rBig.diff_preview?.endsWith("...")).toBe(true);

    // cleanupStalePatches elimina solo parches antiguos
    const patchDir = await fs.mkdtemp(path.join(os.tmpdir(), "oc-stale-patch-"));
    tempDirs.push(patchDir);
    const stalePatch = path.join(patchDir, "opencode-patch-stale-test.patch");
    const keepOther = path.join(patchDir, "unrelated.txt");
    await Bun.write(stalePatch, "diff");
    await Bun.write(keepOther, "keep");
    const cleaned = await cleanupStalePatches(0, patchDir, Date.now() + 1000);
    expect(cleaned).toBe(1);
    expect(await exists(stalePatch)).toBe(false);
    expect(await exists(keepOther)).toBe(true);
  });

  test("16. auto-guardado selectivo en subagent_memory evita ruido de lecturas sueltas", async () => {
    const repo = await createTempRepo();
    const mem = new SubagentMemoryStore({ dbPath: ":memory:" });
    try {
      const svc = new BridgeService(
        new MockExecutor(async (input) => {
          if (input.task.includes("worker-con-diff")) {
            await Bun.write(path.join(input.worktreeDir, "nuevo.txt"), "cambio\n");
          }
          return { stdout: "resumen-ok" };
        }),
        { memory: mem },
      );

      // 1. readonly sin context_topic NO guarda en memory.db
      const jRead = await svc.spawnAgent({
        task: "lectura-suelta",
        tier: "free",
        mode: "readonly",
        repo_path: repo,
      });
      await waitDone(svc, jRead.job_id);
      expect(mem.search({ repoPath: repo })).toHaveLength(0);

      // 2. readonly CON context_topic SÍ guarda <topic>:last
      const jTopic = await svc.spawnAgent({
        task: "lectura-tema",
        tier: "free",
        mode: "readonly",
        repo_path: repo,
        context_topic: "slice-1",
      });
      await waitDone(svc, jTopic.job_id);
      const afterTopic = mem.search({ repoPath: repo });
      expect(afterTopic).toHaveLength(1);
      expect(afterTopic[0]?.topic).toBe("slice-1:last");

      // 3. worker sin context_topic CON diffStat SÍ guarda
      const jWorker = await svc.spawnAgent({
        task: "worker-con-diff",
        tier: "free",
        mode: "worker",
        repo_path: repo,
      });
      await waitDone(svc, jWorker.job_id);
      expect(mem.search({ repoPath: repo })).toHaveLength(2);
    } finally {
      mem.close();
    }
  });

  test("17. buildCliArgs omite task de argv y respeta readonly vs worker (--auto)", () => {
    const task = 'tarea "con comillas"\ny saltos de linea';
    const readonlyArgs = buildCliArgs({ mode: "readonly", model: "m-1" });
    expect(readonlyArgs).toEqual([
      "opencode",
      "run",
      "--standalone",
      "--format",
      "json",
      "--agent",
      "subagent-readonly",
      "-m",
      "m-1",
    ]);
    expect(readonlyArgs).not.toContain(task);
    expect(readonlyArgs).not.toContain("--auto");

    const workerArgs = buildCliArgs({ mode: "worker", model: "m-2" });
    expect(workerArgs).toContain("--auto");
    expect(workerArgs.filter((a) => a === "--auto")).toHaveLength(1);
    expect(workerArgs[workerArgs.indexOf("--agent") + 1]).toBe(
      "subagent-worker",
    );
    expect(workerArgs).not.toContain(task);
    expect(workerArgs.lastIndexOf(task)).toBe(-1);

    // Incluso pasando task dentro del input, nunca llega a argv
    const withTask = buildCliArgs({
      mode: "readonly",
      model: "m-3",
      task,
    } as SessionRunInput);
    expect(withTask).not.toContain(task);

    // commandPrefix reemplaza el binario por defecto
    const prefixed = buildCliArgs(
      { mode: "worker", model: "m-4" },
      ["custom-bin", "arg1"],
    );
    expect(prefixed.slice(0, 2)).toEqual(["custom-bin", "arg1"]);
    expect(prefixed).toContain("--auto");
  });

  test("18. CliSessionExecutor envia prompt multilinea >10000 chars por stdin como NDJSON", async () => {
    const workDir = await fs.mkdtemp(path.join(os.tmpdir(), "oc-cli-stdin-"));
    tempDirs.push(workDir);

    const bunScript = path.join(workDir, "echo_task.ts");
    await Bun.write(
      bunScript,
      [
        "const task = await new Response(Bun.stdin.stream()).text();",
        'console.log(JSON.stringify({ type: "text", part: { messageID: "m1", text: task } }));',
      ].join("\n"),
    );

    const executor = new CliSessionExecutor([process.execPath, bunScript]);
    const task = [
      'Primera linea "con comillas dobles" y \'simples\'',
      "Segunda linea con barra invertida \\ y tabulacion\ttab",
      "x".repeat(10240),
      "Última línea con acentos: ñáéíóú",
    ].join("\n");
    expect(task.length).toBeGreaterThan(10000);

    const out = await executor.run({
      worktreeDir: workDir,
      repoPath: workDir,
      task,
      model: "test-model",
      mode: "readonly",
      timeoutMs: 15_000,
    });

    expect(out.timedOut).toBeFalsy();
    expect(out.stderr).toBeUndefined();
    // El stdout es NDJSON con el task exacto, comillas y saltos de linea intactos
    expect(out.stdout).toBe(task);
  });

  test("19. OPENCODE_BRIDGE_MAX_TIMEOUT_SEC amplía timeout_sec, rechaza valores fuera de rango y usa 180 por defecto", async () => {
    expect(resolveMaxTimeoutSec({})).toBe(180);
    expect(resolveMaxTimeoutSec({ OPENCODE_BRIDGE_MAX_TIMEOUT_SEC: "300" })).toBe(300);
    expect(resolveMaxTimeoutSec({ OPENCODE_BRIDGE_MAX_TIMEOUT_SEC: "  240  " })).toBe(240);
    expect(() =>
      resolveMaxTimeoutSec({ OPENCODE_BRIDGE_MAX_TIMEOUT_SEC: "abc" }),
    ).toThrow(/OPENCODE_BRIDGE_MAX_TIMEOUT_SEC/);
    expect(() =>
      resolveMaxTimeoutSec({ OPENCODE_BRIDGE_MAX_TIMEOUT_SEC: "601" }),
    ).toThrow(/OPENCODE_BRIDGE_MAX_TIMEOUT_SEC/);
    expect(() =>
      resolveMaxTimeoutSec({ OPENCODE_BRIDGE_MAX_TIMEOUT_SEC: "5" }),
    ).toThrow(/OPENCODE_BRIDGE_MAX_TIMEOUT_SEC/);
    expect(() =>
      resolveMaxTimeoutSec({ OPENCODE_BRIDGE_MAX_TIMEOUT_SEC: "10.5" }),
    ).toThrow(/OPENCODE_BRIDGE_MAX_TIMEOUT_SEC/);

    const repo = await createTempRepo();

    // Con max 300, timeout_sec: 240 es válido y el job corre
    const svcWide = new BridgeService(new MockExecutor(() => ({ stdout: "ok" })), {
      env: { OPENCODE_BRIDGE_MAX_TIMEOUT_SEC: "300" },
    });
    const jWide = await svcWide.spawnAgent({
      task: "timeout ampliado",
      tier: "free",
      mode: "readonly",
      repo_path: repo,
      timeout_sec: 240,
    });
    const rWide = await waitDone(svcWide, jWide.job_id);
    expect(rWide.status).toBe("done");

    // Rechaza timeout_sec > 300
    await expect(
      svcWide.spawnAgent({
        task: "demasiado largo",
        tier: "free",
        mode: "readonly",
        repo_path: repo,
        timeout_sec: 301,
      }),
    ).rejects.toThrow(/entre 10 y 300/);

    // Sin la variable, el maximo sigue siendo 180
    const svcDefault = new BridgeService(
      new MockExecutor(() => ({ stdout: "ok" })),
      { env: {} },
    );
    await expect(
      svcDefault.spawnAgent({
        task: "sin variable",
        tier: "free",
        mode: "readonly",
        repo_path: repo,
        timeout_sec: 181,
      }),
    ).rejects.toThrow(/entre 10 y 180/);

    // Con max < 120 (ej. 60), omitir timeout_sec acota el default a 60s
    const execCap = new MockExecutor(() => ({ stdout: "ok" }));
    const svcCap = new BridgeService(execCap, {
      env: { OPENCODE_BRIDGE_MAX_TIMEOUT_SEC: "60" },
    });
    const jCap = await svcCap.spawnAgent({
      task: "default acotado",
      tier: "free",
      mode: "readonly",
      repo_path: repo,
    });
    const rCap = await waitDone(svcCap, jCap.job_id);
    expect(rCap.status).toBe("done");
    expect(execCap.calls[0]?.timeoutMs).toBe(60_000);
    await expect(
      svcCap.spawnAgent({
        task: "sobre max 60",
        tier: "free",
        mode: "readonly",
        repo_path: repo,
        timeout_sec: 61,
      }),
    ).rejects.toThrow(/entre 10 y 60/);
  });

  test("20. computeActiveMultiplier soporta when.date (gte/gt/lt/lte como YYYY-MM-DD)", () => {
    const gte = [{ factor: 3, when: { date: { gte: "2026-12-01" } } }];
    expect(computeActiveMultiplier(gte, new Date("2026-12-01T00:00:00Z"))).toBe(3);
    expect(computeActiveMultiplier(gte, new Date("2026-12-05T10:30:00Z"))).toBe(3);
    expect(computeActiveMultiplier(gte, new Date("2026-11-30T23:59:00Z"))).toBe(1);

    const gt = [{ factor: 2, when: { date: { gt: "2026-12-01" } } }];
    expect(computeActiveMultiplier(gt, new Date("2026-12-02T00:00:00Z"))).toBe(2);
    expect(computeActiveMultiplier(gt, new Date("2026-12-01T12:00:00Z"))).toBe(1);

    const lt = [{ factor: 2, when: { date: { lt: "2026-12-01" } } }];
    expect(computeActiveMultiplier(lt, new Date("2026-11-30T00:00:00Z"))).toBe(2);
    expect(computeActiveMultiplier(lt, new Date("2026-12-01T00:00:00Z"))).toBe(1);

    const lte = [{ factor: 2, when: { date: { lte: "2026-12-01" } } }];
    expect(computeActiveMultiplier(lte, new Date("2026-12-01T00:00:00Z"))).toBe(2);
    expect(computeActiveMultiplier(lte, new Date("2026-12-02T00:00:00Z"))).toBe(1);

    // Se combina con reglas existentes por día/hora
    const combined = [
      {
        factor: 5,
        when: {
          utc_days: { in: ["mon"] },
          date: { gte: "2026-12-01" },
        },
      },
    ];
    expect(
      computeActiveMultiplier(combined, new Date("2026-12-07T10:00:00Z")),
    ).toBe(5);
    expect(
      computeActiveMultiplier(combined, new Date("2026-11-23T10:00:00Z")),
    ).toBe(1);
  });

  test("21. classifyModels: metadata Go (family/zdr/training/cuota), fail-closed ZDR, excludeModels y tabla Markdown", () => {
    const local = [
      "opencode-go/model-a",
      "opencode-go/model-b",
      "opencode-go/model-c",
      "opencode-go/model-d",
      "opencode-go/model-e",
    ];
    const remote = {
      "opencode-go": {
        models: {
          "model-a": {
            status: "active",
            limit: { context: 200000 },
            capabilities: { tools: { supported: true }, reasoning: { supported: true } },
            cost: { text: { input: { price: 0.1 }, output: { price: 0.4 } } },
            go: {
              family: "alpha-family",
              zdr: true,
              training: false,
              monthly_usage: { go: 10 },
            },
          },
          "model-b": {
            status: "active",
            limit: { context: 200000 },
            capabilities: { tools: { supported: true }, reasoning: { supported: true } },
            cost: { text: { input: { price: 0.2 }, output: { price: 0.8 } } },
            go: {
              family: "deepseek",
              zdr: false,
              training: false,
              monthly_usage: { go: 10 },
            },
          },
          "model-c": {
            status: "active",
            limit: { context: 200000 },
            capabilities: { tools: { supported: true }, reasoning: { supported: true } },
            cost: { text: { input: { price: 0.1 }, output: { price: 0.4 } } },
            go: { family: "kimi", zdr: true, training: true },
          },
          "model-d": {
            status: "active",
            limit: { context: 200000 },
            capabilities: { tools: { supported: true }, reasoning: { supported: true } },
            cost: { text: { input: { price: 0.1 }, output: { price: 0.4 } } },
          },
          // model-e sin metadata ZDR (zdr: undefined)
          "model-e": {
            status: "active",
            limit: { context: 200000 },
            capabilities: { tools: { supported: true }, reasoning: { supported: true } },
            cost: { text: { input: { price: 0.1 }, output: { price: 0.4 } } },
          },
        },
      },
    };
    const goModelsById = {
      "model-d": {
        family: "qwen",
        zdr: true,
        training: false,
        monthly_usage: { go: 5 },
      },
    };

    const snap = classifyModels(local, remote, {
      nowUtc: new Date("2026-12-07T15:00:00Z"),
      profile: "go",
      goModelsById,
    });
    const entryA = snap.models.find((m) => m.id === "model-a")!;
    expect(entryA.family).toBe("alpha-family");
    expect(entryA.zdr).toBe(true);
    expect(entryA.trainsOnData).toBe(false);
    expect(entryA.goMonthlyLimitUsd).toBe(10);
    // (((3*0.1 + 0.4) / 4) * 1) / 10 * 100 = 1.75
    expect(entryA.quotaCostPct).toBe(1.75);

    // model-c (training: true) queda excluido sin allowContributor
    const ids = snap.models.map((m) => m.id);
    expect(ids).not.toContain("model-c");
    expect(ids).toContain("model-a");
    expect(ids).toContain("model-b");
    expect(ids).toContain("model-d");

    // model-d toma la metadata de goModelsById (remoto no trae `go`)
    const entryD = snap.models.find((m) => m.id === "model-d")!;
    expect(entryD.family).toBe("qwen");
    expect(entryD.zdr).toBe(true);
    expect(entryD.goMonthlyLimitUsd).toBe(5);
    // (((3*0.1 + 0.4) / 4) * 1) / 5 * 100 = 3.5
    expect(entryD.quotaCostPct).toBe(3.5);

    // Con allowContributor sí entra el modelo entrenado con datos de usuarios
    const withContrib = classifyModels(local, remote, {
      nowUtc: new Date("2026-12-07T15:00:00Z"),
      profile: "go",
      allowContributor: true,
      goModelsById,
    });
    expect(withContrib.models.map((m) => m.id)).toContain("model-c");

    // requireZdr fail-closed: excluye zdr === false (model-b) y zdr === undefined (model-e)
    const zdrOnly = classifyModels(local, remote, {
      nowUtc: new Date("2026-12-07T15:00:00Z"),
      profile: "go",
      requireZdr: true,
      goModelsById,
    });
    const zdrIds = zdrOnly.models.map((m) => m.id);
    expect(zdrIds).not.toContain("model-b");
    expect(zdrIds).not.toContain("model-e");
    expect(zdrIds).toContain("model-a");
    expect(zdrIds).toContain("model-d");

    // excludeModels por full o por id, case-insensitive
    const excluded = classifyModels(local, remote, {
      nowUtc: new Date("2026-12-07T15:00:00Z"),
      profile: "go",
      excludeModels: ["OPENCODE-GO/MODEL-A", "model-d"],
      goModelsById,
    });
    const exIds = excluded.models.map((m) => m.id);
    expect(exIds).not.toContain("model-a");
    expect(exIds).not.toContain("model-d");
    expect(exIds).toContain("model-b");

    // La tabla Markdown tiene el mismo número de columnas en cabecera, separador y filas
    const countCols = (line: string) =>
      line.split("|").filter((c) => c.trim().length > 0).length;
    const nivelCLines = (md: string) =>
      md.split("## Nivel C")[1]!.trim().split("\n").slice(1);

    expect(snap.matrixMarkdown).toContain("ZDR");
    expect(snap.matrixMarkdown).toContain("Cuota %/1M");
    expect(snap.matrixMarkdown).toContain("1.75%");
    const quotaTable = nivelCLines(snap.matrixMarkdown);
    expect(countCols(quotaTable[0]!)).toBe(9);
    expect(countCols(quotaTable[1]!)).toBe(9);
    expect(countCols(quotaTable[2]!)).toBe(9);

    // Sin quotaCostPct (perfil free) y con catálogo vacío: todas las líneas miden 8 columnas
    const freeSnap = classifyModels(["opencode/hy4-flash-free"], null, { profile: "free" });
    const freeTable = nivelCLines(freeSnap.matrixMarkdown);
    expect(countCols(freeTable[0]!)).toBe(8);
    expect(countCols(freeTable[1]!)).toBe(8);
    expect(countCols(freeTable[2]!)).toBe(8);

    const emptySnap = classifyModels([], null, { profile: "free" });
    const emptyTable = nivelCLines(emptySnap.matrixMarkdown);
    expect(countCols(emptyTable[0]!)).toBe(8);
    expect(countCols(emptyTable[1]!)).toBe(8);
    expect(countCols(emptyTable[2]!)).toBe(8);
  });

  test("22. spawnAgent filtra candidatos con require_zdr (fail-closed), exclude_family y env vars", async () => {
    const repo = await createTempRepo();
    const catalog = {
      getEffectiveProfileSync: () => "free" as const,
      getCachedTiersSync: () => undefined,
      maybeRefreshInBackground: () => {},
      getModelEntriesSync: () => [
        { model: "opencode/alpha-free", zdr: false },
        { model: "opencode/unknown-free" },
        { model: "opencode/beta-free", zdr: true, family: "deepseek" },
        { model: "opencode/gamma-free", zdr: true, family: "zephyr" },
      ],
    };
    const seen: string[] = [];
    const makeExecutor = () =>
      new MockExecutor((input) => {
        seen.push(input.model);
        return { stdout: "ok" };
      });

    const svc = new BridgeService(makeExecutor(), {
      env: {
        OPENCODE_BRIDGE_FREE_MODELS:
          "opencode/alpha-free,opencode/unknown-free,opencode/beta-free,opencode/gamma-free",
      },
      catalog,
    });

    // 1. require_zdr fail-closed excluye zdr:false (alpha) Y zdr:undefined (unknown); entra beta
    const j1 = await svc.spawnAgent({
      task: "zdr-ok",
      tier: "free",
      mode: "readonly",
      repo_path: repo,
      require_zdr: true,
    });
    const r1 = await waitDone(svc, j1.job_id);
    expect(r1.status).toBe("done");
    expect(r1.model).toBe("opencode/beta-free");
    expect(seen).toEqual(["opencode/beta-free"]);

    // 2. exclude_family (case-insensitive) excluye beta -> cae a alpha
    seen.length = 0;
    const j2 = await svc.spawnAgent({
      task: "sin-deepseek",
      tier: "free",
      mode: "readonly",
      repo_path: repo,
      exclude_family: "DeepSeek",
    });
    const r2 = await waitDone(svc, j2.job_id);
    expect(r2.status).toBe("done");
    expect(r2.model).toBe("opencode/alpha-free");
    expect(seen).toEqual(["opencode/alpha-free"]);

    // 3. Filtros combinados que vacían la lista -> failed con mensaje claro
    const svc2 = new BridgeService(makeExecutor(), {
      env: {
        OPENCODE_BRIDGE_FREE_MODELS: "opencode/alpha-free,opencode/unknown-free,opencode/beta-free",
      },
      catalog,
    });
    const j3 = await svc2.spawnAgent({
      task: "sin-candidatos",
      tier: "free",
      mode: "readonly",
      repo_path: repo,
      require_zdr: true,
      exclude_family: "deepseek",
    });
    const r3 = await waitDone(svc2, j3.job_id);
    expect(r3.status).toBe("failed");
    expect(r3.model).toBeUndefined();
    expect(r3.stderr).toContain("require_zdr=true");
    expect(r3.stderr).toContain("exclude_family='deepseek'");

    // 4. Catálogo vacío con require_zdr=true falla (fail-closed)
    const svcCold = new BridgeService(makeExecutor(), {
      env: { OPENCODE_BRIDGE_FREE_MODELS: "opencode/beta-free" },
    });
    const jCold = await svcCold.spawnAgent({
      task: "zdr-en-frio",
      tier: "free",
      mode: "readonly",
      repo_path: repo,
      require_zdr: true,
    });
    const rCold = await waitDone(svcCold, jCold.job_id);
    expect(rCold.status).toBe("failed");

    // 5. exclude_family: "go" no excluye opencode-go/glm-5.3 por el prefijo de proveedor
    seen.length = 0;
    const svcGoPrefix = new BridgeService(makeExecutor(), {
      env: { OPENCODE_BRIDGE_PROFILE: "go", OPENCODE_BRIDGE_FAST_MODELS: "opencode-go/glm-5.3" },
      catalog: {
        ...catalog,
        getModelEntriesSync: () => [
          { model: "opencode-go/glm-5.3", zdr: true, family: "glm" },
        ],
      },
    });
    const jGo = await svcGoPrefix.spawnAgent({
      task: "prefijo-go",
      tier: "fast",
      mode: "readonly",
      repo_path: repo,
      exclude_family: "go",
    });
    const rGo = await waitDone(svcGoPrefix, jGo.job_id);
    expect(rGo.status).toBe("done");
    expect(rGo.model).toBe("opencode-go/glm-5.3");

    // 6. OPENCODE_BRIDGE_REQUIRE_ZDR y OPENCODE_BRIDGE_EXCLUDE_MODELS aplican incluso sobre CSV override
    seen.length = 0;
    const svcEnvFilters = new BridgeService(makeExecutor(), {
      env: {
        OPENCODE_BRIDGE_REQUIRE_ZDR: "true",
        OPENCODE_BRIDGE_EXCLUDE_MODELS: "beta-free",
        OPENCODE_BRIDGE_FREE_MODELS:
          "opencode/alpha-free,opencode/beta-free,opencode/gamma-free",
      },
      catalog,
    });
    const jEnv = await svcEnvFilters.spawnAgent({
      task: "env-filters-csv",
      tier: "free",
      mode: "readonly",
      repo_path: repo,
    });
    const rEnv = await waitDone(svcEnvFilters, jEnv.job_id);
    expect(rEnv.status).toBe("done");
    expect(rEnv.model).toBe("opencode/gamma-free");

    // 7. El downgrade a free también respeta los filtros: si vacían, failed
    const goCatalog = {
      getEffectiveProfileSync: () => "go" as const,
      getCachedTiersSync: (profile: "free" | "go") =>
        profile === "go"
          ? {
              free: ["opencode/only-free"],
              fast: ["opencode-go/only-go"],
              reasoning: ["opencode-go/only-go"],
            }
          : {
              free: ["opencode/only-free"],
              fast: ["opencode/only-free"],
              reasoning: ["opencode/only-free"],
            },
      maybeRefreshInBackground: () => {},
      notifyGoAuthFailure: () => {},
      getModelEntriesSync: () => [
        { model: "opencode-go/only-go", zdr: true, family: "goonly" },
        { model: "opencode/only-free", zdr: true, family: "zephyr" },
      ],
    };
    const tried: string[] = [];
    const makeGoExecutor = () =>
      new MockExecutor((input) => {
        tried.push(input.model);
        if (input.model.startsWith("opencode-go/")) {
          return { stdout: "", stderr: "403 provider.auth: Go required" };
        }
        return { stdout: "ok-free" };
      });

    const svc3 = new BridgeService(makeGoExecutor(), {
      env: {},
      catalog: goCatalog,
    });
    const j4 = await svc3.spawnAgent({
      task: "downgrade-filtrado-vacio",
      tier: "fast",
      mode: "readonly",
      repo_path: repo,
      exclude_family: "zephyr",
    });
    const r4 = await waitDone(svc3, j4.job_id);
    // only-go corre (familia 'goonly'), falla con 403 y el downgrade a free
    // solo ofrecería only-free (familia 'zephyr') -> lista vacía -> failed
    expect(r4.status).toBe("failed");
    expect(r4.model).toBe("opencode-go/only-go");
    expect(r4.stderr).toContain("Tras el downgrade a free");
    expect(tried).toEqual(["opencode-go/only-go"]);

    // 8. Con require_zdr y ambos modelos ZDR, el downgrade a free termina done
    tried.length = 0;
    const svc4 = new BridgeService(makeGoExecutor(), {
      env: {},
      catalog: goCatalog,
    });
    const j5 = await svc4.spawnAgent({
      task: "downgrade-filtrado-ok",
      tier: "fast",
      mode: "readonly",
      repo_path: repo,
      require_zdr: true,
    });
    const r5 = await waitDone(svc4, j5.job_id);
    expect(r5.status).toBe("done");
    expect(r5.model).toBe("opencode/only-free");
    expect(tried).toEqual(["opencode-go/only-go", "opencode/only-free"]);
  });

  test("23. goAffordable filtra por quotaCostPct <= 15 cuando hay metadata Go (incluye glm-5.3 y kimi-k3.1-pro, excluye argon)", () => {
    const local = [
      "opencode-go/hy4-flash",
      "opencode-go/glm-5.3",
      "opencode-go/kimi-k3.1-pro",
      "opencode-go/gemini-4-argon",
    ];
    const remote = {
      "opencode-go": {
        models: {
          "hy4-flash": {
            status: "active",
            limit: { context: 1000000 },
            capabilities: { tools: { supported: true }, reasoning: { supported: true } },
            cost: { text: { input: { price: 0.07 }, output: { price: 0.281 } } },
            go: { zdr: true, training: false, monthly_usage: { go: 100 } },
          },
          "glm-5.3": {
            status: "active",
            limit: { context: 1000000 },
            capabilities: { tools: { supported: true }, reasoning: { supported: true } },
            cost: { text: { input: { price: 1.4 }, output: { price: 4.4 } } },
            go: { zdr: true, training: false, monthly_usage: { go: 200 } },
          },
          "kimi-k3.1-pro": {
            status: "active",
            limit: { context: 1048576 },
            capabilities: { tools: { supported: true }, reasoning: { supported: true } },
            cost: { text: { input: { price: 2 }, output: { price: 10 } } },
            go: { zdr: true, training: false, monthly_usage: { go: 60 } },
          },
          "gemini-4-argon": {
            status: "active",
            limit: { context: 1048576 },
            capabilities: { tools: { supported: true }, reasoning: { supported: true } },
            cost: { text: { input: { price: 4 }, output: { price: 20 } } },
            go: { zdr: false, training: false, monthly_usage: { go: 15 } },
          },
        },
      },
    };

    const snap = classifyModels(local, remote, {
      nowUtc: new Date("2026-12-06T13:00:00Z"),
      profile: "go",
    });

    expect(snap.tiers.go.fast).toEqual(["opencode-go/hy4-flash"]);
    expect(snap.tiers.go.reasoning).toEqual([
      "opencode-go/glm-5.3",
      "opencode-go/kimi-k3.1-pro",
    ]);
    expect(snap.tiers.go.fast).not.toContain("opencode-go/gemini-4-argon");
    expect(snap.tiers.go.reasoning).not.toContain("opencode-go/gemini-4-argon");

    // Formato real de /inference/go/v1/models (campos anidados bajo entry.go)
    const nestedSnap = classifyModels(
      ["opencode-go/glm-5.3"],
      {
        "opencode-go": {
          models: {
            "glm-5.3": {
              status: "active",
              limit: { context: 1000000 },
              capabilities: { tools: { supported: true }, reasoning: { supported: true } },
              cost: { text: { input: { price: 1.4 }, output: { price: 4.4 } } },
            },
          },
        },
      },
      {
        nowUtc: new Date("2026-12-06T13:00:00Z"),
        profile: "go",
        goModelsById: {
          "glm-5.3": {
            id: "glm-5.3",
            family: "glm",
            go: { zdr: true, training: false, monthly_usage: { go: 200 } },
          },
        },
      },
    );
    const glmEntry = nestedSnap.models.find((m) => m.id === "glm-5.3")!;
    expect(glmEntry.family).toBe("glm");
    expect(glmEntry.zdr).toBe(true);
    expect(glmEntry.goMonthlyLimitUsd).toBe(200);
    expect(glmEntry.quotaCostPct).toBe(1.075);
    expect(nestedSnap.tiers.go.reasoning).toContain("opencode-go/glm-5.3");
  });

  test("24. ModelCatalogManager integra fetchGoModels en paralelo, getModelEntriesSync e invalida caché al cambiar filtros", async () => {
    const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), "oc-go-meta-cache-"));
    tempDirs.push(cacheDir);
    let clock = 1_700_000_000_000;
    let goFetches = 0;

    const listLocalModels = async () => [
      "opencode-go/glm-5.3",
      "opencode-go/grok-4.7",
    ];
    const fetchGoModels = async () => {
      goFetches++;
      return {
        "glm-5.3": {
          id: "glm-5.3",
          family: "glm",
          go: { zdr: true, training: false, monthly_usage: { go: 200 } },
        },
        "grok-4.7": {
          id: "grok-4.7",
          family: "grok",
          go: { zdr: false, training: false, monthly_usage: { go: 15 } },
        },
      };
    };

    // Aunque fetchRemoteCatalog devuelva null, fetchGoModels corre igual y enriquece heurística
    const mgr1 = new ModelCatalogManager({
      cacheDir,
      now: () => clock,
      env: { OPENCODE_BRIDGE_PROFILE: "go" },
      listLocalModels,
      fetchRemoteCatalog: async () => null,
      fetchGoModels,
    });
    const snap1 = await mgr1.getSnapshot();
    expect(goFetches).toBe(1);
    expect(mgr1.getModelEntriesSync().map((m) => m.id)).toEqual([
      "glm-5.3",
      "grok-4.7",
    ]);
    expect(mgr1.getModelEntriesSync().find((m) => m.id === "glm-5.3")?.zdr).toBe(true);
    expect(mgr1.getModelEntriesSync().find((m) => m.id === "glm-5.3")?.quotaCostPct).toBeDefined();

    // Nueva instancia con mismos filtros usa la caché en disco sin re-consultar
    const mgrSame = new ModelCatalogManager({
      cacheDir,
      now: () => clock + 60_000,
      env: { OPENCODE_BRIDGE_PROFILE: "go" },
      listLocalModels,
      fetchRemoteCatalog: async () => null,
      fetchGoModels,
    });
    await mgrSame.getSnapshot();
    expect(goFetches).toBe(1);

    // Al activar OPENCODE_BRIDGE_REQUIRE_ZDR en el mismo cacheDir, invalida caché y refresca de inmediato
    const mgrZdr = new ModelCatalogManager({
      cacheDir,
      now: () => clock + 120_000,
      env: {
        OPENCODE_BRIDGE_PROFILE: "go",
        OPENCODE_BRIDGE_REQUIRE_ZDR: "true",
      },
      listLocalModels,
      fetchRemoteCatalog: async () => null,
      fetchGoModels,
    });
    const snapZdr = await mgrZdr.getSnapshot();
    expect(goFetches).toBe(2);
    expect(snapZdr.models.map((m) => m.id)).toEqual(["glm-5.3"]);

    // Al activar OPENCODE_BRIDGE_EXCLUDE_MODELS, vuelve a invalidar caché
    const mgrExcl = new ModelCatalogManager({
      cacheDir,
      now: () => clock + 180_000,
      env: {
        OPENCODE_BRIDGE_PROFILE: "go",
        OPENCODE_BRIDGE_REQUIRE_ZDR: "true",
        OPENCODE_BRIDGE_EXCLUDE_MODELS: "glm-5.3",
      },
      listLocalModels,
      fetchRemoteCatalog: async () => null,
      fetchGoModels,
    });
    const snapExcl = await mgrExcl.getSnapshot();
    expect(goFetches).toBe(3);
    expect(snapExcl.models).toEqual([]);
  });

  test("25. ModelTelemetryStore registra corridas, ventana 24h, sanitiza NaN y cap de retención", () => {
    let clock = 1_700_000_000_000;
    const store = new ModelTelemetryStore({
      dbPath: ":memory:",
      now: () => clock,
    });
    try {
      // < 3 corridas -> siempre healthy
      store.recordRun({ model: "m-a", tier: "fast", status: "ok", durationMs: 100 });
      store.recordRun({ model: "m-a", tier: "fast", status: "ok", durationMs: 200 });
      let stats = store.getModelStats();
      expect(stats["m-a"].totalRuns).toBe(2);
      expect(stats["m-a"].okRuns).toBe(2);
      expect(stats["m-a"].failedRuns).toBe(0);
      expect(stats["m-a"].successRate).toBe(1);
      expect(stats["m-a"].avgDurationMs).toBe(150);
      expect(stats["m-a"].healthy).toBe(true);

      // 3 corridas con 66.67% de éxito -> healthy (>= 0.6)
      store.recordRun({ model: "m-a", tier: "fast", status: "failed", durationMs: 300 });
      stats = store.getModelStats();
      expect(stats["m-a"].totalRuns).toBe(3);
      expect(stats["m-a"].failedRuns).toBe(1);
      expect(stats["m-a"].successRate).toBe(0.6667);
      expect(stats["m-a"].avgDurationMs).toBe(200);
      expect(stats["m-a"].healthy).toBe(true);

      // >= 3 corridas con < 60% de éxito -> degradado
      store.recordRun({ model: "m-b", tier: "free", status: "failed", durationMs: 50 });
      store.recordRun({ model: "m-b", tier: "free", status: "rate_limited", durationMs: 50 });
      store.recordRun({ model: "m-b", tier: "free", status: "timed_out", durationMs: 50 });
      store.recordRun({ model: "m-d", tier: "free", status: "failed", durationMs: 40 });
      store.recordRun({ model: "m-d", tier: "free", status: "failed", durationMs: 40 });
      store.recordRun({ model: "m-d", tier: "free", status: "failed", durationMs: 40 });
      stats = store.getModelStats();
      expect(stats["m-b"].okRuns).toBe(0);
      expect(stats["m-b"].rateLimitedRuns).toBe(1);
      expect(stats["m-b"].timedOutRuns).toBe(1);
      expect(stats["m-b"].successRate).toBe(0);
      expect(stats["m-b"].healthy).toBe(false);
      expect(stats["m-d"].healthy).toBe(false);
      expect(store.isHealthy("m-b")).toBe(false);
      expect(store.isHealthy("m-a")).toBe(true);
      expect(store.isHealthy("desconocido")).toBe(true);

      // orderByHealth: orden estable, degradados al final en su orden relativo
      expect(store.orderByHealth(["m-b", "m-a", "m-d", "m-c"])).toEqual([
        "m-a",
        "m-c",
        "m-b",
        "m-d",
      ]);

      // Umbrales personalizados
      const strict = store.getModelStats({ minRuns: 2, minSuccessRate: 0.8 });
      expect(strict["m-a"].healthy).toBe(false);

      // durationMs: NaN se sanitiza a 0 sin romper restricción NOT NULL
      store.recordRun({ model: "m-nan", tier: "free", status: "ok", durationMs: Number.NaN });
      expect(store.getModelStats()["m-nan"].avgDurationMs).toBe(0);

      // Ventana deslizante 24h: al pasar 24h, los fallos antiguos expiran y m-b se recupera
      clock += 24 * 3_600_000 + 1;
      expect(store.getModelStats()["m-b"]).toBeUndefined();
      expect(store.isHealthy("m-b")).toBe(true);
      expect(store.orderByHealth(["m-b", "m-other"])).toEqual(["m-b", "m-other"]);

      // Cap de retención: solo sobreviven los últimos maxRows registros
      const capped = new ModelTelemetryStore({ dbPath: ":memory:", maxRows: 10 });
      for (let i = 0; i < 25; i++) {
        capped.recordRun({ model: `m-${i}`, tier: "fast", status: "ok", durationMs: 1 });
      }
      const kept = capped.getModelStats();
      expect(Object.keys(kept)).toHaveLength(10);
      expect(kept["m-14"]).toBeUndefined();
      expect(kept["m-15"].totalRuns).toBe(1);
      expect(kept["m-24"].totalRuns).toBe(1);

      // clear() borra todo
      expect(capped.clear()).toEqual({ deleted: 10 });
      expect(capped.getModelStats()).toEqual({});
      capped.close();
    } finally {
      store.close();
    }
  });

  test("26. BridgeService con telemetría: prioriza sano, es no bloqueante y no ensucia salud en 401/403", async () => {
    const repo = await createTempRepo();
    let clock = 1_000_000;
    const store = new ModelTelemetryStore({
      dbPath: ":memory:",
      now: () => clock,
    });
    try {
      // 2 fallos previos -> m1 aún healthy (< minRuns = 3)
      store.recordRun({ model: "m1", tier: "free", status: "failed", durationMs: 10 });
      store.recordRun({ model: "m1", tier: "free", status: "failed", durationMs: 10 });
      expect(store.isHealthy("m1")).toBe(true);

      const exec = new MockExecutor(async (input) => {
        if (input.model === "m1") {
          return { stdout: "", stderr: "HTTP 429 Too Many Requests", rateLimited: true };
        }
        return { stdout: "ok desde fallback" };
      });
      const svc = new BridgeService(exec, {
        env: { OPENCODE_BRIDGE_FREE_MODELS: "m1,m2" },
        now: () => clock,
        telemetry: store,
      });

      // Job 1: m1 se intenta primero (aún healthy), agota cuota -> rate_limited
      // en telemetría; m2 tiene éxito -> ok
      const j1 = await svc.spawnAgent({
        task: "primera corrida",
        tier: "free",
        mode: "readonly",
        repo_path: repo,
      });
      const r1 = await waitDone(svc, j1.job_id);
      expect(r1.status).toBe("done");
      expect(exec.calls.map((c) => c.model)).toEqual(["m1", "m2"]);
      expect(r1.model).toBe("m2");

      const stats = store.getModelStats();
      expect(stats["m1"].totalRuns).toBe(3);
      expect(stats["m1"].failedRuns).toBe(2);
      expect(stats["m1"].rateLimitedRuns).toBe(1);
      expect(stats["m1"].okRuns).toBe(0);
      expect(stats["m1"].successRate).toBe(0);
      expect(stats["m1"].healthy).toBe(false);
      expect(stats["m2"].totalRuns).toBe(1);
      expect(stats["m2"].okRuns).toBe(1);
      expect(stats["m2"].successRate).toBe(1);
      expect(stats["m2"].healthy).toBe(true);
      expect(stats["m2"].avgDurationMs).toBeGreaterThanOrEqual(0);

      // Job 2: el cooldown del breaker ya expiró, pero m1 está degradado por
      // telemetría -> el fallback sano m2 se intenta primero
      clock += 900_001;
      const callsBefore = exec.calls.length;
      const j2 = await svc.spawnAgent({
        task: "segunda corrida",
        tier: "free",
        mode: "readonly",
        repo_path: repo,
      });
      const r2 = await waitDone(svc, j2.job_id);
      expect(r2.status).toBe("done");
      expect(exec.calls.slice(callsBefore).map((c) => c.model)).toEqual(["m2"]);
      expect(r2.model).toBe("m2");
      expect(store.isHealthy("m1")).toBe(false);

      // Si orderByHealth() lanza error, el job continúa sin bloquearse
      const svcBrokenTel = new BridgeService(
        new MockExecutor(() => ({ stdout: "ok sin telemetria" })),
        {
          env: { OPENCODE_BRIDGE_FREE_MODELS: "m1,m2" },
          telemetry: {
            recordRun: () => {
              throw new Error("sqlite locked");
            },
            orderByHealth: () => {
              throw new Error("sqlite busy");
            },
          },
        },
      );
      const jBroken = await svcBrokenTel.spawnAgent({
        task: "telemetria rota",
        tier: "free",
        mode: "readonly",
        repo_path: repo,
      });
      const rBroken = await waitDone(svcBrokenTel, jBroken.job_id);
      expect(rBroken.status).toBe("done");
      expect(rBroken.model).toBe("m1");

      // Un downgrade 403 Go->free en modo auto NO registra fallo para el modelo Go
      const goStore = new ModelTelemetryStore({ dbPath: ":memory:" });
      try {
        const goCatalog = {
          getEffectiveProfileSync: () => "go" as const,
          getCachedTiersSync: (profile: "free" | "go") =>
            profile === "go"
              ? {
                  free: ["opencode/free-fb"],
                  fast: ["opencode-go/go-main"],
                  reasoning: ["opencode-go/go-main"],
                }
              : {
                  free: ["opencode/free-fb"],
                  fast: ["opencode/free-fb"],
                  reasoning: ["opencode/free-fb"],
                },
          maybeRefreshInBackground: () => {},
          notifyGoAuthFailure: () => {},
        };
        const svcGoAuth = new BridgeService(
          new MockExecutor((input) => {
            if (input.model.startsWith("opencode-go/")) {
              return { stdout: "", stderr: "403 provider.auth: Go required" };
            }
            return { stdout: "ok-free" };
          }),
          { env: {}, catalog: goCatalog, telemetry: goStore },
        );
        const jGo = await svcGoAuth.spawnAgent({
          task: "downgrade no ensucia go",
          tier: "fast",
          mode: "readonly",
          repo_path: repo,
        });
        const rGo = await waitDone(svcGoAuth, jGo.job_id);
        expect(rGo.status).toBe("done");
        expect(rGo.model).toBe("opencode/free-fb");
        const goStats = goStore.getModelStats();
        expect(goStats["opencode-go/go-main"]).toBeUndefined();
        expect(goStats["opencode/free-fb"].okRuns).toBe(1);
      } finally {
        goStore.close();
      }
    } finally {
      store.close();
    }
  });

  test("27. preserva stdout parcial y parche del worktree en timeout para poder aplicarlo", async () => {
    // 1. CliSessionExecutor conserva NDJSON parcial cuando vence timeoutMs
    const cliDir = await fs.mkdtemp(path.join(os.tmpdir(), "oc-cli-to-"));
    tempDirs.push(cliDir);
    const slowScript = path.join(cliDir, "slow_partial.ts");
    await Bun.write(
      slowScript,
      [
        'console.log(JSON.stringify({ type: "text", part: { messageID: "m1", text: "progreso parcial" } }));',
        "await new Promise((r) => setTimeout(r, 5000));",
      ].join("\n"),
    );

    const cliExec = new CliSessionExecutor([process.execPath, slowScript]);
    const cliOut = await cliExec.run({
      worktreeDir: cliDir,
      repoPath: cliDir,
      task: "lento con progreso",
      model: "test-model",
      mode: "readonly",
      timeoutMs: 150,
    });
    expect(cliOut.timedOut).toBe(true);
    expect(cliOut.stdout).toBe("progreso parcial");
    expect(cliOut.stderr).toContain("Timeout alcanzado");

    // 2. BridgeService captura el diff parcial en worker y permite applyAgentChanges
    const repo = await createTempRepo();
    const svc = new BridgeService(
      new MockExecutor(async (input) => {
        await Bun.write(path.join(input.worktreeDir, "parcial.txt"), "avance 1\n");
        return {
          stdout: "edite parcial.txt antes del timeout",
          timedOut: true,
          stderr: "Timeout alcanzado tras 10s",
        };
      }),
    );

    const job = await svc.spawnAgent({
      task: "hacer cambios parciales",
      tier: "free",
      mode: "worker",
      repo_path: repo,
      timeout_sec: 10,
    });
    const res = await waitDone(svc, job.job_id);
    expect(res.status).toBe("failed");
    expect(res.timed_out).toBe(true);
    expect(res.stdout_summary).toContain("edite parcial.txt");
    expect(res.has_patch).toBe(true);
    expect(res.diff_stat).toContain("parcial.txt");

    const withDiff = svc.getAgentResult(job.job_id, { includeDiff: true });
    expect(withDiff.diff_preview).toContain("avance 1");

    const applied = await svc.applyAgentChanges(job.job_id);
    expect(applied.applied).toBe(true);
    expect(await Bun.file(path.join(repo, "parcial.txt")).text()).toBe("avance 1\n");
    expect(await exists(path.join(os.tmpdir(), `opencode-wt-${job.job_id}`))).toBe(false);
  });
});
