import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import {
  BridgeService,
  buildModelMatrixResponse,
  cleanupStalePatches,
  computeWatchdogEpoch,
  resolveRepo,
} from "./lib/bridge_core.ts";
import { createDefaultExecutor } from "./lib/cli_executor.ts";
import { ModelCatalogManager } from "./lib/model_catalog.ts";
import { SubagentMemoryStore } from "./lib/memory_store.ts";
import { ModelTelemetryStore } from "./lib/telemetry_store.ts";

const catalog = new ModelCatalogManager();
void catalog.getSnapshot().catch((e) => {
  console.error("[opencode-mcp-bridge] catalog init:", e);
});
void cleanupStalePatches().catch(() => {});

const BRIDGE_VERSION = "0.3.0";

const memory = new SubagentMemoryStore();
const telemetry = new ModelTelemetryStore();
try {
  const epochCheck = telemetry.ensureWatchdogEpoch(
    computeWatchdogEpoch(process.env, BRIDGE_VERSION),
  );
  if (epochCheck.reset) {
    console.error(
      `[opencode-mcp-bridge] watchdog epoch updated: cleared ${epochCheck.deletedRuns} stale model_runs`,
    );
  }
} catch (e) {
  console.error("[opencode-mcp-bridge] telemetry epoch check:", e);
}
const service = new BridgeService(createDefaultExecutor(), {
  catalog,
  memory,
  telemetry,
});

const server = new McpServer({
  name: "opencode-mcp-bridge",
  version: BRIDGE_VERSION,
});

function ok(data: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data) }],
  };
}

function fail(err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  return {
    content: [{ type: "text" as const, text: JSON.stringify({ error: message }) }],
    isError: true,
  };
}

server.registerTool(
  "spawn_opencode_agent",
  {
    description:
      "Lanza un subagente OpenCode (`agent` explícito, `'auto'` priorizando Proyecto>Global>Built-in, o por modo) en un git worktree aislado con enrutamiento inteligente, selección opcional de `model` explícito, watchdog por actividad y soporte opcional de continuación (`resume_from_job_id`).",
    inputSchema: {
      task: z.string().min(1),
      agent: z.string().trim().min(1).optional(),
      tier: z.enum(["free", "fast", "reasoning"]).optional(),
      model: z.string().trim().min(1).optional(),
      mode: z.enum(["readonly", "worker"]).optional(),
      max_steps: z.number().int().min(1).max(30).optional(),
      timeout_sec: z.number().int().optional(),
      repo_path: z.string().optional(),
      context_topic: z.string().optional(),
      use_memory: z.boolean().optional(),
      require_zdr: z.boolean().optional(),
      exclude_family: z.string().optional(),
      resume_from_job_id: z.string().trim().min(1).optional(),
    },
  },
  async (args) => {
    try {
      return ok(await service.spawnAgent(args));
    } catch (err) {
      return fail(err);
    }
  },
);

server.registerTool(
  "get_agent_result",
  {
    description:
      "Consulta el estado (`running`, `done`, `max_steps`, `failed`, `rate_limited`), `stop_reason`, `progress` en vivo mientras corre, `routing`, especialista (`agent`), bloque `usage` compacto, salida resumida (<=4000 chars), `can_resume` y diff --stat; admite long-poll `wait_sec` (0..60) e `include_diff`.",
    inputSchema: {
      job_id: z.string().min(1),
      wait_sec: z.number().int().min(0).max(60).optional(),
      include_diff: z.boolean().optional(),
    },
  },
  async ({ job_id, wait_sec, include_diff }) => {
    try {
      return ok(
        await service.waitForAgentResult(job_id, wait_sec, {
          includeDiff: include_diff,
        }),
      );
    } catch (err) {
      return fail(err);
    }
  },
);

server.registerTool(
  "apply_agent_changes",
  {
    description:
      "Valida con git apply --check y aplica sobre el repositorio destino el parche de un job worker (`done`, o cualquier parche parcial como `max_steps`/`idle_stall`/`loop_detected`/`hard_timeout` únicamente con `allow_partial: true`).",
    inputSchema: {
      job_id: z.string().min(1),
      allow_partial: z.boolean().optional(),
    },
  },
  async ({ job_id, allow_partial }) => {
    try {
      return ok(
        await service.applyAgentChanges(job_id, {
          allowPartial: allow_partial,
        }),
      );
    } catch (err) {
      return fail(err);
    }
  },
);

server.registerTool(
  "get_model_matrix",
  {
    description:
      "Devuelve el catálogo de agentes descubiertos (`view: 'agents'`) o la matriz completa de modelos, cascadas, cooldowns, agentes y telemetría multi-día por especialista (`view: 'full'`). Admite `reset_telemetry: true` para limpiar la telemetría acumulada.",
    inputSchema: {
      repo_path: z.string().optional(),
      view: z.enum(["full", "agents"]).optional(),
      refresh: z.boolean().optional(),
      reset_telemetry: z.boolean().optional(),
    },
  },
  async ({ repo_path, view, refresh, reset_telemetry }) => {
    try {
      return ok(
        await buildModelMatrixResponse({
          repoPath: repo_path,
          view,
          refresh,
          resetTelemetry: reset_telemetry,
          env: process.env,
          catalog,
          telemetry,
          getCooldowns: () => service.getCooldowns(),
        }),
      );
    } catch (err) {
      return fail(err);
    }
  },
);

server.registerTool(
  "subagent_memory",
  {
    description:
      "Guarda, busca (FTS5) o limpia notas tácticas compartidas por repositorio en SQLite local sin usar tokens MCP en los subagentes.",
    inputSchema: {
      action: z.enum(["save", "search", "clear"]),
      repo_path: z.string().optional(),
      topic: z.string().optional(),
      content: z.string().optional(),
      query: z.string().optional(),
      limit: z.number().int().min(1).max(20).optional(),
    },
  },
  async (args) => {
    try {
      const repoPath = await resolveRepo(args.repo_path);
      if (args.action === "save") {
        if (!args.topic?.trim() || !args.content?.trim()) {
          throw new Error("save requiere topic y content no vacíos.");
        }
        return ok(
          memory.save({
            repoPath,
            topic: args.topic,
            content: args.content,
            source: "orchestrator",
          }),
        );
      }
      if (args.action === "search") {
        const entries = memory.search({
          repoPath,
          query: args.query,
          topic: args.topic,
          limit: args.limit,
        });
        return ok({ repo_path: repoPath, count: entries.length, entries });
      }
      return ok(memory.clear({ repoPath, topic: args.topic }));
    } catch (err) {
      return fail(err);
    }
  },
);

const transport = new StdioServerTransport();
await server.connect(transport);
console.error("[opencode-mcp-bridge] MCP stdio server ready");
