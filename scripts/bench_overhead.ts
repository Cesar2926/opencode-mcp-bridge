import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  BridgeService,
  git,
  type SessionExecutor,
  type SessionRunInput,
  type SessionRunOutput,
  type SessionUsage,
  type Tier,
} from "../tools/lib/bridge_core.ts";
import { createDefaultExecutor } from "../tools/lib/cli_executor.ts";
import { ModelTelemetryStore } from "../tools/lib/telemetry_store.ts";

/**
 * Benchmark de overhead del orquestador (Antigravity) por job.
 *
 * Modo por defecto (dry): usa un ejecutor determinista en memoria, sin consumir
 * cuota de OpenCode. Mide con precisión el tráfico MCP (task + respuestas de
 * spawn/poll/apply) y lo contrasta con el uso del subagente.
 *
 * Modo live (`--live`): usa `createDefaultExecutor()` (opencode CLI real) y
 * consume cuota real de OpenCode / OpenCode Go.
 *
 * Uso:
 *   bun run scripts/bench_overhead.ts               # dry
 *   bun run scripts/bench_overhead.ts --live        # real (consume cuota)
 *   bun run scripts/bench_overhead.ts --repo <dir>  # repo destino (live)
 *   bun run scripts/bench_overhead.ts --direct-chars 4000  # baseline directa
 */

const CHARS_PER_TOKEN = 4;

interface BenchTask {
  label: string;
  task: string;
  agent: string;
  tier: Tier;
  mode: "readonly" | "worker";
  apply?: boolean;
}

const TASKS: BenchTask[] = [
  {
    label: "scout-localizar",
    task: "Localiza el archivo que define la función add y reporta archivo:línea.",
    agent: "scout",
    tier: "free",
    mode: "readonly",
  },
  {
    label: "reviewer-diff",
    task: "Revisa el diff actual y lista los hallazgos ordenados por severidad.",
    agent: "reviewer",
    tier: "fast",
    mode: "readonly",
  },
  {
    label: "implementer-fix",
    task: "Corrige la función add en src/math.ts para que retorne a + b.",
    agent: "implementer",
    tier: "fast",
    mode: "worker",
    apply: true,
  },
  {
    label: "doc-updater-readme",
    task: "Actualiza README.md para documentar la función add de src/math.ts.",
    agent: "doc-updater",
    tier: "free",
    mode: "worker",
    apply: true,
  },
];

class BenchExecutor implements SessionExecutor {
  constructor(
    private readonly live: boolean,
    private readonly real: SessionExecutor,
  ) {}

  async run(input: SessionRunInput): Promise<SessionRunOutput> {
    if (this.live) {
      return this.real.run(input);
    }
    // Simula un turno corto para que el estado "running" sea observable.
    await Bun.sleep(120);
    if (input.mode === "worker") {
      // Simula una edición en el worktree para ejercitar capturePatch/apply.
      await fs
        .appendFile(path.join(input.worktreeDir, "src", "math.ts"), "\n// mock\n")
        .catch(() => {});
    }
    const usage: SessionUsage = {
      steps: 3,
      inputTokens: 1200,
      outputTokens: 400,
      cacheReadTokens: 3000,
      lastStepContextTokens: 4200,
      costUsd: 0.001,
      stoppedByMaxSteps: false,
    };
    return {
      stdout: `[mock:${input.agentName ?? input.mode}] resultado simulado`,
      usage,
    };
  }
}

async function createFixtureRepo(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "oc-bench-repo-"));
  await git(["init"], dir);
  await git(["config", "user.name", "Bench"], dir);
  await git(["config", "user.email", "bench@example.com"], dir);
  await git(["config", "core.autocrlf", "false"], dir);
  await fs.mkdir(path.join(dir, "src"), { recursive: true });
  await Bun.write(
    path.join(dir, "src", "math.ts"),
    "export function add(a: number, b: number): number {\n  return a - b;\n}\n",
  );
  await Bun.write(path.join(dir, "README.md"), "# Fixture\n");
  await git(["add", "-A"], dir);
  await git(["commit", "-m", "init"], dir);
  return path.resolve(dir);
}

function parseArgs(argv: string[]) {
  let live = false;
  let repo: string | undefined;
  let directChars = 0;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--live") live = true;
    else if (a === "--repo" && argv[i + 1]) repo = argv[++i];
    else if (a === "--direct-chars" && argv[i + 1]) {
      directChars = Number(argv[++i]) || 0;
    }
  }
  return { live, repo, directChars };
}

async function pollUntilDone(svc: BridgeService, jobId: string) {
  let r = await svc.waitForAgentResult(jobId, 30);
  while (r.status === "running") {
    r = await svc.waitForAgentResult(jobId, 30);
  }
  return r;
}

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

const { live, repo: repoArg, directChars } = parseArgs(process.argv.slice(2));
const repo = repoArg ? path.resolve(repoArg) : await createFixtureRepo();
const telemetry = new ModelTelemetryStore({ dbPath: ":memory:" });
const svc = new BridgeService(new BenchExecutor(live, createDefaultExecutor()), {
  env: process.env,
  telemetry,
});

const rows: Array<Record<string, unknown>> = [];
try {
  for (const t of TASKS) {
    const spawned = await svc.spawnAgent({
      task: t.task,
      agent: t.agent,
      tier: t.tier,
      mode: t.mode,
      repo_path: repo,
    });
    const result = await pollUntilDone(svc, spawned.job_id);

    let apply: unknown = null;
    if (t.apply && result.has_patch) {
      apply = await svc.applyAgentChanges(spawned.job_id);
    }

    const orch = (result as { orchestrator?: Record<string, unknown> })
      .orchestrator;
    const usage = (result as { usage?: Record<string, unknown> }).usage;

    const applyChars = apply ? JSON.stringify(apply).length : 0;
    const orchTokens = Math.ceil(
      (num(orch?.task_chars) +
        num(orch?.spawn_response_chars) +
        num(orch?.result_response_chars) +
        applyChars) /
        CHARS_PER_TOKEN,
    );
    const subTokens = num(usage?.input_tokens) + num(usage?.output_tokens);
    const directTokens =
      directChars > 0 ? Math.ceil(directChars / CHARS_PER_TOKEN) : 0;

    rows.push({
      label: t.label,
      agent: t.agent,
      tier: t.tier,
      mode: t.mode,
      status: result.status,
      task_chars: num(orch?.task_chars),
      polls: num(orch?.polls),
      result_response_chars: num(orch?.result_response_chars),
      apply_response_chars: applyChars,
      diff_preview_chars: num(orch?.diff_preview_chars),
      orchestrator_tokens: orchTokens,
      subagent_input_tokens: num(usage?.input_tokens),
      subagent_output_tokens: num(usage?.output_tokens),
      subagent_cache_read_tokens: num(usage?.cache_read_tokens),
      subagent_cost_usd: num(usage?.cost_usd),
      direct_baseline_chars: directChars,
      direct_baseline_tokens: directTokens,
      ...(directTokens > 0
        ? { delta_vs_direct_tokens: directTokens - (orchTokens + subTokens) }
        : {}),
      applied: apply ? (apply as { applied?: boolean }).applied : null,
    });
  }

  const report = {
    mode: live ? "live" : "dry",
    repo,
    chars_per_token: CHARS_PER_TOKEN,
    note:
      "orchestrator_tokens = task + spawn + poll responses + apply (estimado a 4 chars/token). " +
      "subagent_* = uso del subagente OpenCode (intento final). " +
      "direct_baseline_* = valor provisto con --direct-chars (0 = desconocido).",
    rows,
    orchestrator_aggregate: telemetry.getOrchestratorStats(7),
  };

  console.log(JSON.stringify(report, null, 2));

  const header = [
    "label",
    "agent",
    "tier",
    "mode",
    "status",
    "polls",
    "task_chars",
    "result_response_chars",
    "apply_response_chars",
    "orchestrator_tokens",
    "subagent_input_tokens",
    "subagent_output_tokens",
    "subagent_cost_usd",
    "direct_baseline_chars",
  ];
  const csvPath = path.join(process.cwd(), "orchestrator-overhead-report.csv");
  const csvLines = [
    header.join(","),
    ...rows.map((r) =>
      header
        .map((h) => String(r[h] ?? ""))
        .join(","),
    ),
  ];
  await Bun.write(csvPath, csvLines.join("\n") + "\n");
  console.error(`CSV escrito en: ${csvPath}`);
} finally {
  telemetry.close();
  if (!repoArg) {
    await fs.rm(repo, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
  }
}
