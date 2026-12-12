import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import type { AgentMode, Tier } from "./bridge_core.ts";
import { resolvePluginRoot } from "./plugin_paths.ts";

export type AgentSource = "project" | "global" | "builtin";

export const OPENCODE_ACTIONS = [
  "read",
  "glob",
  "grep",
  "list",
  "edit",
  "shell",
  "external_directory",
  "question",
  "subagent",
] as const;

export type OpencodeAction = (typeof OPENCODE_ACTIONS)[number];

export interface OpencodePermissionRule {
  action: OpencodeAction;
  resource: string;
  effect: "allow" | "deny";
}

export interface CompiledPermissionRule {
  action: OpencodeAction | "*";
  resource: string;
  effect: "allow" | "deny";
}

export interface OpencodeEffectiveConfig {
  $schema: string;
  agents: Record<
    string,
    {
      mode: "subagent";
      description: string;
      system: string;
      permissions: CompiledPermissionRule[];
    }
  >;
}

export interface AgentDiscoveryWarning {
  filePath: string;
  reason: string;
}

export interface ResolvedAgentProfile {
  name: string;
  description: string;
  source: AgentSource;
  filePath: string;
  mode: AgentMode;
  defaultTier: Tier;
  tierExplicit?: boolean;
  maxSteps: number;
  systemPrompt: string;
  permissions: OpencodePermissionRule[];
  hasShellAllow: boolean;
  tags?: string[];
  preferredModels?: string[];
  excludeFamily?: string;
  allowEscalation?: boolean;
  idleTimeoutSec?: number;
  isLegacyAlias?: boolean;
}

export type ParseAgentResult =
  | { ok: true; profile: ResolvedAgentProfile }
  | { ok: false; warning: AgentDiscoveryWarning };

export const AGENT_NAME_RE = /^[a-z0-9][a-z0-9_-]*$/;

export const RESERVED_LEGACY_NAMES = new Set([
  "auto",
  "subagent-readonly",
  "subagent-worker",
]);

export const SHELL_DENY_PATTERNS = [
  "git commit*",
  "git push*",
  "rm -rf*",
  "rm -fr*",
  "Remove-Item*",
  "del /s*",
  "rmdir /s*",
  "git reset --hard*",
  "git clean*",
  "ssh*",
  "scp*",
  "rsync*",
  "sftp*",
] as const;

const SECRET_READ_GREP_PATTERNS = [
  "*.env",
  "*.env.*",
  "**/.env*",
  "*.key",
  "**/*.key",
  "*.pem",
  "**/*.pem",
] as const;

const SECRET_ALLOW_PATTERNS = ["*.env.example", "**/.env.example"] as const;

const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)([\s\S]*)$/;

const PermissionRuleSchema = z
  .object({
    action: z.enum(OPENCODE_ACTIONS),
    resource: z.string().min(1),
    effect: z.enum(["allow", "deny"]),
  })
  .strict();

const FrontmatterSchema = z.object({
  name: z.string().regex(AGENT_NAME_RE).optional(),
  description: z.string().trim().min(1),
  mode: z.enum(["readonly", "worker"]).optional(),
  tier: z.enum(["free", "fast", "reasoning"]).optional(),
  max_steps: z.number().int().min(1).max(30).optional(),
  permissions: z.array(PermissionRuleSchema).optional(),
  tags: z.array(z.string().trim().min(1)).max(20).optional(),
  preferred_models: z.array(z.string().trim().min(1)).max(10).optional(),
  exclude_family: z.string().trim().min(1).optional(),
  allow_escalation: z.boolean().optional(),
  idle_timeout_sec: z.number().int().min(10).max(600).optional(),
});

const LEGACY_ALIASES: readonly ResolvedAgentProfile[] = [
  {
    name: "subagent-readonly",
    description: "Subagente de solo lectura dentro del worktree temporal.",
    source: "builtin",
    filePath: "<builtin:subagent-readonly>",
    mode: "readonly",
    defaultTier: "fast",
    tierExplicit: false,
    maxSteps: 8,
    systemPrompt:
      "Eres un subagente de solo lectura. Inspecciona el repositorio y responde de forma concisa y precisa. No edites archivos.",
    permissions: [],
    hasShellAllow: false,
    isLegacyAlias: true,
  },
  {
    name: "subagent-worker",
    description: "Subagente con edición y shell restringidos al worktree temporal.",
    source: "builtin",
    filePath: "<builtin:subagent-worker>",
    mode: "worker",
    defaultTier: "fast",
    tierExplicit: false,
    maxSteps: 15,
    systemPrompt:
      "Eres un subagente de implementación dentro de un git worktree temporal. Aplica únicamente los cambios solicitados y ejecuta la verificación indicada.",
    permissions: [{ action: "shell", resource: "*", effect: "allow" }],
    hasShellAllow: true,
    isLegacyAlias: true,
  },
];

function failParse(filePath: string, reason: string): ParseAgentResult {
  return { ok: false, warning: { filePath, reason } };
}

function normalizeUniqueList(
  items: readonly string[] | undefined,
  lowercase = false,
): string[] | undefined {
  if (!items || items.length === 0) return undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const val = lowercase ? item.trim().toLowerCase() : item.trim();
    if (!val || seen.has(val)) continue;
    seen.add(val);
    out.push(val);
  }
  return out.length > 0 ? out : undefined;
}

/**
 * Parses a Markdown agent definition with YAML frontmatter and validates it against the v2 schema.
 */
export function parseAgentMarkdown(
  raw: string,
  filePath: string,
  source: AgentSource,
): ParseAgentResult {
  const normalized = raw.replace(/^\uFEFF/, "");
  const match = FRONTMATTER_RE.exec(normalized);
  if (!match) {
    return failParse(filePath, "Falta bloque frontmatter YAML");
  }

  const [, yamlBlock, body] = match;
  let parsedYaml: unknown;
  try {
    parsedYaml = Bun.YAML.parse(yamlBlock);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return failParse(filePath, `YAML inválido: ${message}`);
  }

  if (
    typeof parsedYaml !== "object" ||
    parsedYaml === null ||
    Array.isArray(parsedYaml)
  ) {
    return failParse(
      filePath,
      "El frontmatter YAML debe ser un objeto con propiedades",
    );
  }

  const validated = FrontmatterSchema.safeParse(parsedYaml);
  if (!validated.success) {
    const reason = validated.error.issues
      .map((issue) => {
        const key = issue.path.length > 0 ? `${issue.path.join(".")}: ` : "";
        return `${key}${issue.message}`;
      })
      .join("; ");
    return failParse(filePath, reason);
  }

  const data = validated.data;
  const name =
    data.name ?? path.basename(filePath, path.extname(filePath));
  if (!AGENT_NAME_RE.test(name)) {
    return failParse(
      filePath,
      `Nombre de agente inválido ('${name}'); debe cumplir ${AGENT_NAME_RE}`,
    );
  }

  const systemPrompt = body.trim();
  if (!systemPrompt) {
    return failParse(filePath, "El cuerpo Markdown del agente está vacío");
  }

  const mode: AgentMode = data.mode ?? "readonly";
  const tierExplicit = data.tier !== undefined;
  const defaultTier: Tier =
    data.tier ?? (mode === "readonly" ? "free" : "fast");
  const maxSteps = data.max_steps ?? (mode === "readonly" ? 8 : 12);
  const permissions: OpencodePermissionRule[] = data.permissions ?? [];
  const hasShellAllow = permissions.some(
    (r) => r.action === "shell" && r.effect === "allow",
  );
  const tags = normalizeUniqueList(data.tags, true);
  const preferredModels = normalizeUniqueList(data.preferred_models, false);

  return {
    ok: true,
    profile: {
      name,
      description: data.description,
      source,
      filePath,
      mode,
      defaultTier,
      tierExplicit,
      maxSteps,
      systemPrompt,
      permissions,
      hasShellAllow,
      ...(tags ? { tags } : {}),
      ...(preferredModels ? { preferredModels } : {}),
      ...(data.exclude_family ? { excludeFamily: data.exclude_family } : {}),
      ...(data.allow_escalation !== undefined
        ? { allowEscalation: data.allow_escalation }
        : {}),
      ...(data.idle_timeout_sec !== undefined
        ? { idleTimeoutSec: data.idle_timeout_sec }
        : {}),
    },
  };
}

function readAgentDirectory(dir: string): string[] {
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return [];
    }
    throw err;
  }

  return entries
    .filter((entry) => {
      const lower = entry.toLowerCase();
      if (!lower.endsWith(".md")) return false;
      if (lower.startsWith("_") || lower === "readme.md") return false;
      try {
        return fs.statSync(path.join(dir, entry)).isFile();
      } catch {
        return false;
      }
    })
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * Discovers agents in strict precedence order: Project > Global > Built-in.
 */
export function discoverAgents(opts?: {
  repoPath?: string;
  homeDir?: string;
  builtinDir?: string;
}): {
  agents: Map<string, ResolvedAgentProfile>;
  warnings: AgentDiscoveryWarning[];
} {
  const homeDir = opts?.homeDir ?? os.homedir();
  const builtinDir =
    opts?.builtinDir ?? path.join(resolvePluginRoot(), "agents");

  const searchDirs: Array<{ dir: string; source: AgentSource }> = [
    { dir: builtinDir, source: "builtin" },
    { dir: path.join(homeDir, ".agents", "agents"), source: "global" },
    { dir: path.join(homeDir, ".opencode", "agents"), source: "global" },
  ];

  if (opts?.repoPath) {
    searchDirs.push(
      { dir: path.join(opts.repoPath, ".agents", "agents"), source: "project" },
      {
        dir: path.join(opts.repoPath, ".opencode", "agents"),
        source: "project",
      },
    );
  }

  const agents = new Map<string, ResolvedAgentProfile>();
  const warnings: AgentDiscoveryWarning[] = [];

  for (const { dir, source } of searchDirs) {
    const files = readAgentDirectory(dir);
    for (const file of files) {
      const filePath = path.join(dir, file);
      let raw: string;
      try {
        raw = fs.readFileSync(filePath, "utf8");
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        warnings.push({ filePath, reason: `No se pudo leer: ${message}` });
        continue;
      }

      const parsed = parseAgentMarkdown(raw, filePath, source);
      if (!parsed.ok) {
        warnings.push(parsed.warning);
        continue;
      }

      if (RESERVED_LEGACY_NAMES.has(parsed.profile.name)) {
        warnings.push({
          filePath,
          reason: `Nombre reservado para alias legacy ('${parsed.profile.name}') ignorado`,
        });
        continue;
      }

      agents.set(parsed.profile.name, parsed.profile);
    }
  }

  for (const alias of LEGACY_ALIASES) {
    agents.set(alias.name, {
      ...alias,
      permissions: alias.permissions.map((rule) => ({ ...rule })),
    });
  }

  return { agents, warnings };
}

/**
 * Returns the internal non-colliding compiled agent ID used in ephemeral OPENCODE_CONFIG.
 */
export function toCompiledAgentId(name: string): string {
  return `_ocb-${name}`;
}

/**
 * Compiles an effective OpenCode v2.5.0 configuration with 3-layer last-match-wins permissions.
 */
export function buildEffectiveOpencodeConfig(
  profile: ResolvedAgentProfile,
  maxSteps = profile.maxSteps,
): OpencodeEffectiveConfig {
  const system = `${profile.systemPrompt.trim()}\n\nPresupuesto: máximo ${maxSteps} pasos; reserva el último paso para síntesis final o verificación.`;

  const permissions: CompiledPermissionRule[] = [
    // Capa 1: default-deny inicial para bloquear herencia global.
    { action: "*", resource: "*", effect: "deny" },
    // Capa 2: permisos base del modo + reglas declaradas por el agente.
    { action: "read", resource: "*", effect: "allow" },
    { action: "glob", resource: "*", effect: "allow" },
    { action: "grep", resource: "*", effect: "allow" },
    { action: "list", resource: "*", effect: "allow" },
    ...(profile.mode === "worker"
      ? [{ action: "edit" as const, resource: "*", effect: "allow" as const }]
      : []),
    ...profile.permissions.map((rule) => ({ ...rule })),
  ];

  // Capa 3: hard floor común de secretos y aislamiento.
  for (const action of ["read", "grep"] as const) {
    for (const pattern of SECRET_READ_GREP_PATTERNS) {
      permissions.push({ action, resource: pattern, effect: "deny" });
    }
    for (const allowPattern of SECRET_ALLOW_PATTERNS) {
      permissions.push({
        action,
        resource: allowPattern,
        effect: "allow",
      });
    }
  }

  permissions.push(
    { action: "external_directory", resource: "*", effect: "deny" },
    { action: "question", resource: "*", effect: "deny" },
    { action: "subagent", resource: "*", effect: "deny" },
  );

  if (profile.mode === "readonly") {
    permissions.push({ action: "edit", resource: "*", effect: "deny" });
  }

  if (profile.hasShellAllow) {
    for (const pattern of SHELL_DENY_PATTERNS) {
      permissions.push({ action: "shell", resource: pattern, effect: "deny" });
    }
  }

  return {
    $schema: "https://opencode.ai/config.json",
    agents: {
      [toCompiledAgentId(profile.name)]: {
        mode: "subagent",
        description: profile.description,
        system,
        permissions,
      },
    },
  };
}
