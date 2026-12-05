import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  BridgeService,
  DEFAULT_TIER_MODELS,
  FREE_TIER_MODELS,
  GO_TIER_MODELS,
  git,
  resolveTierModels,
  type SessionExecutor,
  type SessionRunInput,
  type SessionRunOutput,
} from "../tools/lib/bridge_core.ts";
import {
  buildSessionPermissions,
  extractAssistantResult,
  type SessionPermissionRule,
} from "../tools/lib/sdk_executor.ts";
import {
  parseCliNdjson,
  RoutedSessionExecutor,
} from "../tools/lib/cli_executor.ts";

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

  test("7. handshake MCP stdio sin REPO_PATH lista exactamente las 3 herramientas", async () => {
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
        "spawn_opencode_agent",
      ]);
    } finally {
      await client.close();
    }
  });

  test("8. buildSessionPermissions aplica last-matching-rule-wins para readonly y worker", () => {
    const globMatch = (pattern: string, value: string): boolean => {
      const escaped = pattern
        .replace(/[.+^${}()|[\]\\]/g, "\\$&")
        .replace(/\*\*\//g, "(?:.*/)?")
        .replace(/\*/g, ".*");
      return new RegExp(`^${escaped}$`).test(value);
    };

    const evalRules = (
      rules: SessionPermissionRule[],
      action: string,
      resource: string,
    ) => {
      let effect: "allow" | "deny" | "ask" = "deny";
      for (const r of rules) {
        if (globMatch(r.action, action) && globMatch(r.resource, resource)) {
          effect = r.effect;
        }
      }
      return effect;
    };

    const ro = buildSessionPermissions("readonly");
    expect(evalRules(ro, "write", "x.ts")).toBe("deny");
    expect(evalRules(ro, "edit", "x.ts")).toBe("deny");
    expect(evalRules(ro, "shell", "ls")).toBe("deny");
    expect(evalRules(ro, "read", "src/app.ts")).toBe("allow");
    expect(evalRules(ro, "read", ".env.local")).toBe("deny");

    const wk = buildSessionPermissions("worker");
    expect(evalRules(wk, "shell", "git push origin main")).toBe("deny");
    expect(evalRules(wk, "shell", "rm -rf /")).toBe("deny");
    expect(evalRules(wk, "shell", "ls")).toBe("allow");
    expect(evalRules(wk, "external_directory", "../other")).toBe("deny");
    expect(evalRules(wk, "read", "certs/server.key")).toBe("deny");
  });

  test("9. extractAssistantResult extrae texto asistente y errores en idle/assistant", () => {
    const ok = extractAssistantResult([
      { type: "user", text: "hola" },
      { type: "assistant", content: [{ type: "text", text: "OK" }] },
    ]);
    expect(ok).toEqual({ text: "OK", errorText: undefined });

    const idleNoRoute = extractAssistantResult([
      { type: "user", text: "hola" },
      {
        type: "idle",
        outcome: "failed",
        error: { type: "provider.no-route", message: "Model unavailable" },
      },
    ]);
    expect(idleNoRoute.text).toBe("");
    expect(idleNoRoute.errorText).toContain("provider.no-route");
    expect(idleNoRoute.errorText).toContain("Model unavailable");

    const idleAfterEmptyAssistant = extractAssistantResult([
      { type: "assistant", content: [] },
      {
        type: "idle",
        outcome: "failed",
        error: { status: 403, type: "provider.auth", message: "Subscription ended" },
      },
    ]);
    expect(idleAfterEmptyAssistant.errorText).toContain("403");
    expect(idleAfterEmptyAssistant.errorText).toContain("Subscription ended");
  });

  test("10. parseCliNdjson deduplica por último messageID y RoutedSessionExecutor enruta free vs go", async () => {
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

    const cliCalls: string[] = [];
    const sdkCalls: string[] = [];
    const routed = new RoutedSessionExecutor(
      new MockExecutor((i) => {
        cliCalls.push(i.model);
        return { stdout: "cli" };
      }),
      new MockExecutor((i) => {
        sdkCalls.push(i.model);
        return { stdout: "sdk" };
      }),
    );

    const rFree = await routed.run({
      worktreeDir: ".",
      repoPath: ".",
      task: "t",
      model: "opencode/deepseek-v4.1-flash-free",
      mode: "readonly",
      timeoutMs: 10000,
    });
    expect(rFree.stdout).toBe("cli");

    const rGo = await routed.run({
      worktreeDir: ".",
      repoPath: ".",
      task: "t",
      model: "opencode-go/deepseek-v4.1-flash",
      mode: "readonly",
      timeoutMs: 10000,
    });
    expect(rGo.stdout).toBe("sdk");
    expect(cliCalls).toEqual(["opencode/deepseek-v4.1-flash-free"]);
    expect(sdkCalls).toEqual(["opencode-go/deepseek-v4.1-flash"]);
  });
});
