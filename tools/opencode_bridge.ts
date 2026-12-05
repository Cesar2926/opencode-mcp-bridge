import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import {
  BridgeService,
  resolveTierModels,
} from "./lib/bridge_core.ts";
import { createDefaultExecutor } from "./lib/cli_executor.ts";
import { ModelCatalogManager } from "./lib/model_catalog.ts";

const catalog = new ModelCatalogManager();
void catalog.getSnapshot().catch((e) => {
  console.error("[opencode-mcp-bridge] catalog init:", e);
});

const service = new BridgeService(createDefaultExecutor(), { catalog });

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
      "Lanza un subagente OpenCode asíncrono en un git worktree aislado y retorna su job_id inmediatamente.",
    inputSchema: {
      task: z.string().min(1),
      tier: z.enum(["free", "fast", "reasoning"]).optional(),
      mode: z.enum(["readonly", "worker"]).optional(),
      timeout_sec: z.number().int().optional(),
      repo_path: z.string().optional(),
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
      "Consulta el estado, salida resumida (<=4000 chars) y diff --stat de un job de OpenCode.",
    inputSchema: {
      job_id: z.string().min(1),
    },
  },
  async ({ job_id }) => {
    try {
      return ok(service.getAgentResult(job_id));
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
      "Devuelve la matriz de selección eficiente de tokens, cascadas activas por tier, variables generadas y cooldowns en curso.",
    inputSchema: {
      refresh: z.boolean().optional(),
    },
  },
  async ({ refresh }) => {
    try {
      const snap = await catalog.getSnapshot({ refresh });
      return ok({
        profile: snap.profile,
        updated_at: snap.updatedAt,
        source: snap.source,
        env_vars: snap.envVars,
        tiers: resolveTierModels(process.env, snap.tiers[snap.profile]),
        cooldowns: service.getCooldowns(),
        cache_files: catalog.getCachePaths(),
        matrix_markdown: snap.matrixMarkdown,
      });
    } catch (err) {
      return fail(err);
    }
  },
);

const transport = new StdioServerTransport();
await server.connect(transport);
console.error("[opencode-mcp-bridge] MCP stdio server ready");
