import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import {
  BridgeService,
  cleanupStalePatches,
  resolveRepo,
  resolveTierModels,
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

const memory = new SubagentMemoryStore();
const telemetry = new ModelTelemetryStore();
const service = new BridgeService(createDefaultExecutor(), {
  catalog,
  memory,
  telemetry,
});

const server = new McpServer({
  name: "opencode-mcp-bridge",
  version: "0.1.0",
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
      "Lanza un subagente OpenCode asíncrono en un git worktree aislado (admite filtros opcionales require_zdr y exclude_family) y retorna su job_id inmediatamente.",
    inputSchema: {
      task: z.string().min(1),
      tier: z.enum(["free", "fast", "reasoning"]).optional(),
      mode: z.enum(["readonly", "worker"]).optional(),
      timeout_sec: z.number().int().optional(),
      repo_path: z.string().optional(),
      context_topic: z.string().optional(),
      use_memory: z.boolean().optional(),
      require_zdr: z.boolean().optional(),
      exclude_family: z.string().optional(),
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
      "Consulta el estado, salida resumida (<=4000 chars) y diff --stat de un job de OpenCode; admite long-poll con wait_sec (0..60) e include_diff (diff_preview <= 8000 chars).",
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
      "Valida con git apply --check y aplica sobre el repositorio destino el parche generado por un job worker.",
    inputSchema: {
      job_id: z.string().min(1),
    },
  },
  async ({ job_id }) => {
    try {
      return ok(await service.applyAgentChanges(job_id));
    } catch (err) {
      return fail(err);
    }
  },
);

server.registerTool(
  "get_model_matrix",
  {
    description:
      "Devuelve la matriz de selección eficiente de tokens, cascadas activas por tier, variables generadas, cooldowns en curso y telemetría local de salud/latencia.",
    inputSchema: {
      refresh: z.boolean().optional(),
    },
  },
  async ({ refresh }) => {
    try {
      const snap = await catalog.getSnapshot({ refresh });
      let modelTelemetry: Record<string, unknown> = {};
      try {
        modelTelemetry = telemetry.getModelStats();
      } catch {
        modelTelemetry = {};
      }
      return ok({
        access_mode: snap.accessMode,
        profile: snap.profile,
        profile_source: snap.profileSource,
        go_detection: snap.goDetection,
        updated_at: snap.updatedAt,
        source: snap.source,
        env_vars: snap.envVars,
        tiers: resolveTierModels(process.env, snap.tiers[snap.profile], snap.profile),
        cooldowns: service.getCooldowns(),
        cache_files: catalog.getCachePaths(),
        matrix_markdown: snap.matrixMarkdown,
        telemetry: modelTelemetry,
      });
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
