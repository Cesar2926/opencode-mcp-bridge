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

async function runTier(tier: Tier, repo: string) {
  const svc = new BridgeService(createDefaultExecutor(), {
    env: process.env,
  });

  const t0 = Date.now();
  const spawned = await svc.spawnAgent({
    task: "Responde únicamente con la palabra OK. No edites archivos.",
    tier,
    mode: "readonly",
    timeout_sec: 120,
    repo_path: repo,
  });

  let result = svc.getAgentResult(spawned.job_id);
  while (result.status === "running") {
    await Bun.sleep(250);
    result = svc.getAgentResult(spawned.job_id);
  }

  return {
    tier,
    model: result.model ?? DEFAULT_TIER_MODELS[tier][0],
    status: result.status,
    latency_ms: Date.now() - t0,
    summary: result.stdout_summary.slice(0, 200),
    ...(result.stderr ? { stderr: result.stderr } : {}),
  };
}

const repo = await createSmokeRepo();
let exitCode = 0;

try {
  const results = [];
  for (const tier of ["free", "fast", "reasoning"] as const) {
    const r = await runTier(tier, repo);
    results.push(r);
    if (r.status !== "done") {
      exitCode = 1;
    }
  }

  const wtList = await git(["worktree", "list", "--porcelain"], repo);
  const worktrees = wtList.stdout
    .split(/\r?\n/)
    .filter((l) => l.startsWith("worktree "));
  if (worktrees.length !== 1) {
    exitCode = 1;
  }

  const profile = process.env.OPENCODE_BRIDGE_PROFILE?.trim().toLowerCase() || "free";
  console.log(
    JSON.stringify(
      {
        profile,
        results,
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
