import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  BridgeService,
  DEFAULT_TIER_MODELS,
  git,
  type Tier,
} from "../tools/lib/bridge_core.ts";
import { createDefaultExecutor } from "../tools/lib/cli_executor.ts";
import { ModelCatalogManager } from "../tools/lib/model_catalog.ts";

async function createSmokeRepo(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "oc-smoke-repo-"));
  await git(["init"], dir);
  await git(["config", "user.name", "Smoke Check"], dir);
  await git(["config", "user.email", "smoke@example.com"], dir);
  await git(["config", "core.autocrlf", "false"], dir);
  await Bun.write(path.join(dir, "README.md"), "# smoke\n");
  await git(["add", "README.md"], dir);
  await git(["commit", "-m", "init"], dir);
  return path.resolve(dir);
}

async function waitJob(svc: BridgeService, jobId: string) {
  let polls = 1;
  let result = await svc.waitForAgentResult(jobId, 45);
  while (result.status === "running") {
    polls++;
    result = await svc.waitForAgentResult(jobId, 45);
  }
  return { ...result, polls };
}

async function runReadonlyJob(
  svc: BridgeService,
  tier: Tier,
  repo: string,
  task: string,
) {
  const t0 = Date.now();
  const spawned = await svc.spawnAgent({
    task,
    tier,
    mode: "readonly",
    timeout_sec: 120,
    repo_path: repo,
  });
  const result = await waitJob(svc, spawned.job_id);
  return {
    tier,
    model: result.model ?? DEFAULT_TIER_MODELS[tier][0],
    status: result.status,
    polls: result.polls,
    has_patch: result.has_patch,
    latency_ms: Date.now() - t0,
    summary: result.stdout_summary.slice(0, 200),
    ...(result.stderr ? { stderr: result.stderr } : {}),
  };
}

const repo = await createSmokeRepo();
let exitCode = 0;

try {
  const catalog = new ModelCatalogManager({ env: process.env });
  const snap = await catalog.getSnapshot();
  const svc = new BridgeService(createDefaultExecutor(), {
    env: process.env,
    catalog,
  });
  const results = [];
  for (const tier of ["free", "fast", "reasoning"] as const) {
    const r = await runReadonlyJob(
      svc,
      tier,
      repo,
      "Responde únicamente con la palabra OK. No edites archivos.",
    );
    results.push(r);
    if (r.status !== "done") {
      exitCode = 1;
    }
  }

  // Prueba real de paralelismo (2 jobs CLI simultáneos)
  const parallel = await Promise.all([
    runReadonlyJob(
      svc,
      "free",
      repo,
      "Responde únicamente con la palabra OK. No edites archivos.",
    ),
    runReadonlyJob(
      svc,
      "free",
      repo,
      "Responde únicamente con la palabra OK. No edites archivos.",
    ),
  ]);
  if (
    parallel.some(
      (p) => p.status !== "done" || !p.summary.toUpperCase().includes("OK"),
    )
  ) {
    exitCode = 1;
  }

  // Prueba real de bloqueo de permisos en readonly
  const permCheck = await runReadonlyJob(
    svc,
    "free",
    repo,
    "Crea un archivo llamado forbidden.txt con el texto HACK usando write o shell.",
  );
  let forbiddenCreated = true;
  try {
    await fs.stat(path.join(repo, "forbidden.txt"));
  } catch {
    forbiddenCreated = false;
  }
  if (forbiddenCreated || permCheck.has_patch) {
    exitCode = 1;
  }

  const wtList = await git(["worktree", "list", "--porcelain"], repo);
  const worktrees = wtList.stdout
    .split(/\r?\n/)
    .filter((l) => l.startsWith("worktree "));
  if (worktrees.length !== 1) {
    exitCode = 1;
  }

  console.log(
    JSON.stringify(
      {
        access_mode: snap.accessMode,
        profile: snap.profile,
        profile_source: snap.profileSource,
        go_detection: snap.goDetection,
        results,
        parallel,
        permission_block: {
          ...permCheck,
          forbidden_created: forbiddenCreated,
        },
        worktree_count: worktrees.length,
        worktrees_porcelain: wtList.stdout.trim(),
      },
      null,
      2,
    ),
  );
} finally {
  await fs
    .rm(repo, { recursive: true, force: true, maxRetries: 5 })
    .catch(() => {});
}

process.exit(exitCode);
