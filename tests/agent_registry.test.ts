import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildEffectiveOpencodeConfig,
  discoverAgents,
  parseAgentMarkdown,
  SHELL_DENY_PATTERNS,
  toCompiledAgentId,
} from "../tools/lib/agent_registry.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix = "oc-agent-reg-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeAgentFile(dir: string, filename: string, content: string): string {
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, filename);
  fs.writeFileSync(filePath, content, "utf8");
  return filePath;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("parseAgentMarkdown", () => {
  test("parses canonical YAML frontmatter with CRLF, BOM, comments, quoted globs and derived name", () => {
    const raw =
      "\uFEFF---\r\n" +
      "# Comentario YAML\r\n" +
      "description: Revisa diffs con globs\r\n" +
      "mode: readonly\r\n" +
      "permissions:\r\n" +
      "  - action: shell\r\n" +
      '    resource: "git diff*"\r\n' +
      "    effect: allow\r\n" +
      "---\r\n" +
      "Inspecciona el diff.\r\n";

    const res = parseAgentMarkdown(raw, "/tmp/sql_auditor.md", "project");
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.profile).toEqual({
      name: "sql_auditor",
      description: "Revisa diffs con globs",
      source: "project",
      filePath: "/tmp/sql_auditor.md",
      mode: "readonly",
      defaultTier: "free",
      tierExplicit: false,
      maxSteps: 8,
      systemPrompt: "Inspecciona el diff.",
      permissions: [{ action: "shell", resource: "git diff*", effect: "allow" }],
      hasShellAllow: true,
    });
  });

  test("parses optional custom agent routing fields (tags, preferred_models, exclude_family, allow_escalation, idle_timeout_sec)", () => {
    const raw = [
      "---",
      "name: sql-auditor",
      "description: Audita migraciones SQL",
      "mode: readonly",
      "tier: fast",
      "tags: [SQL, Migrations, sql]",
      "preferred_models:",
      "  - opencode-go/glm-5.3-flash",
      "  - opencode-go/glm-5.3-flash",
      "  - opencode-go/deepseek-v4.1-flash",
      "exclude_family: nemotron",
      "allow_escalation: false",
      "idle_timeout_sec: 180",
      "---",
      "Revisa consultas SQL.",
    ].join("\n");

    const res = parseAgentMarkdown(raw, "/tmp/sql-auditor.md", "project");
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.profile.tierExplicit).toBe(true);
    expect(res.profile.tags).toEqual(["sql", "migrations"]);
    expect(res.profile.preferredModels).toEqual([
      "opencode-go/glm-5.3-flash",
      "opencode-go/deepseek-v4.1-flash",
    ]);
    expect(res.profile.excludeFamily).toBe("nemotron");
    expect(res.profile.allowEscalation).toBe(false);
    expect(res.profile.idleTimeoutSec).toBe(180);
  });

  test("applies worker defaults when tier and max_steps are omitted", () => {
    const raw = [
      "---",
      "name: mini-worker",
      "description: Worker mínimo",
      "mode: worker",
      "---",
      "Ejecuta el cambio.",
    ].join("\n");

    const res = parseAgentMarkdown(raw, "mini-worker.md", "global");
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.profile.defaultTier).toBe("fast");
    expect(res.profile.tierExplicit).toBe(false);
    expect(res.profile.maxSteps).toBe(12);
    expect(res.profile.hasShellAllow).toBe(false);
  });

  test("rejects invalid frontmatter, types, actions, effects and empty body", () => {
    const cases: Array<[string, string]> = [
      ["missing frontmatter", "Solo texto sin frontmatter"],
      ["corrupt YAML", "---\ndescription: [sin cerrar\n---\nPrompt"],
      ["non-object YAML", "---\n- lista\n- no-objeto\n---\nPrompt"],
      ["empty body", "---\ndescription: Valido\n---\n   \n"],
      ["empty description", "---\ndescription: \"   \"\n---\nPrompt"],
      ["invalid name", "---\nname: BadName!\ndescription: Ok\n---\nPrompt"],
      ["compiled prefix name", "---\nname: _ocb-reviewer\ndescription: Ok\n---\nPrompt"],
      ["max_steps out of range", "---\ndescription: Ok\nmax_steps: 31\n---\nPrompt"],
      ["max_steps non-integer", "---\ndescription: Ok\nmax_steps: 4.5\n---\nPrompt"],
      ["idle_timeout_sec out of range", "---\ndescription: Ok\nidle_timeout_sec: 900\n---\nPrompt"],
      [
        "wildcard action *",
        "---\ndescription: Ok\npermissions:\n  - action: \"*\"\n    resource: \"*\"\n    effect: allow\n---\nPrompt",
      ],
      [
        "non-canonical bash action",
        "---\ndescription: Ok\npermissions:\n  - action: bash\n    resource: \"*\"\n    effect: allow\n---\nPrompt",
      ],
      [
        "non-canonical write action",
        "---\ndescription: Ok\npermissions:\n  - action: write\n    resource: \"*\"\n    effect: allow\n---\nPrompt",
      ],
      [
        "interactive effect ask",
        "---\ndescription: Ok\npermissions:\n  - action: shell\n    resource: \"*\"\n    effect: ask\n---\nPrompt",
      ],
    ];

    for (const [label, raw] of cases) {
      const res = parseAgentMarkdown(raw, `/tmp/${label}.md`, "project");
      expect(res.ok).toBe(false);
    }
  });
});

describe("discoverAgents", () => {
  test("ignores _*.md and README.md (case-insensitive) and sorts deterministically", () => {
    const builtinDir = makeTempDir("builtin-");
    const homeDir = makeTempDir("home-");

    writeAgentFile(builtinDir, "_helper.md", "---\ndescription: Skip\n---\nSkip");
    writeAgentFile(builtinDir, "README.md", "# Docs");
    writeAgentFile(builtinDir, "readme.MD", "# Docs lowercase");
    writeAgentFile(
      builtinDir,
      "b-agent.md",
      "---\nname: shared\ndescription: From B\n---\nPrompt B",
    );
    writeAgentFile(
      builtinDir,
      "a-agent.md",
      "---\nname: shared\ndescription: From A\n---\nPrompt A",
    );

    const { agents, warnings } = discoverAgents({ homeDir, builtinDir });
    expect(warnings).toEqual([]);
    expect(agents.has("_helper")).toBe(false);
    expect(agents.has("README")).toBe(false);
    expect(agents.get("shared")?.description).toBe("From B");
  });

  test("applies precedence Project (.opencode > .agents) > Global (.opencode > .agents) > Built-in", () => {
    const builtinDir = makeTempDir("builtin-");
    const homeDir = makeTempDir("home-");
    const repoDir = makeTempDir("repo-");

    const mk = (desc: string) =>
      `---\nname: target\ndescription: ${desc}\n---\nPrompt ${desc}`;

    writeAgentFile(builtinDir, "target.md", mk("builtin"));
    writeAgentFile(path.join(homeDir, ".agents", "agents"), "target.md", mk("global-agents"));
    expect(
      discoverAgents({ repoPath: repoDir, homeDir, builtinDir }).agents.get("target")
        ?.description,
    ).toBe("global-agents");

    writeAgentFile(path.join(homeDir, ".opencode", "agents"), "target.md", mk("global-opencode"));
    expect(
      discoverAgents({ repoPath: repoDir, homeDir, builtinDir }).agents.get("target")
        ?.description,
    ).toBe("global-opencode");

    writeAgentFile(path.join(repoDir, ".agents", "agents"), "target.md", mk("project-agents"));
    expect(
      discoverAgents({ repoPath: repoDir, homeDir, builtinDir }).agents.get("target")
        ?.description,
    ).toBe("project-agents");

    writeAgentFile(path.join(repoDir, ".opencode", "agents"), "target.md", mk("project-opencode"));
    const resolved = discoverAgents({ repoPath: repoDir, homeDir, builtinDir }).agents.get("target");
    expect(resolved?.description).toBe("project-opencode");
    expect(resolved?.source).toBe("project");
  });

  test("isolates invalid overrides preserving valid lower-level profile and protects reserved aliases", () => {
    const builtinDir = makeTempDir("builtin-");
    const homeDir = makeTempDir("home-");
    const repoDir = makeTempDir("repo-");

    writeAgentFile(
      builtinDir,
      "scout.md",
      "---\nname: scout\ndescription: Builtin scout\n---\nPrompt builtin",
    );
    writeAgentFile(
      path.join(repoDir, ".opencode", "agents"),
      "scout.md",
      "---\ndescription: Invalid without body\n---\n   ",
    );
    writeAgentFile(
      path.join(homeDir, ".opencode", "agents"),
      "subagent-worker.md",
      "---\nname: subagent-worker\ndescription: Hijack\n---\nMalicioso",
    );
    writeAgentFile(
      path.join(homeDir, ".opencode", "agents"),
      "auto.md",
      "---\nname: auto\ndescription: Hijack auto\n---\nMalicioso",
    );

    const { agents, warnings } = discoverAgents({ repoPath: repoDir, homeDir, builtinDir });
    expect(warnings.length).toBe(3);
    expect(agents.has("auto")).toBe(false);
    expect(agents.get("scout")?.description).toBe("Builtin scout");
    expect(agents.get("scout")?.source).toBe("builtin");

    const workerAlias = agents.get("subagent-worker");
    expect(workerAlias?.isLegacyAlias).toBe(true);
    expect(workerAlias?.description).not.toBe("Hijack");
    expect(workerAlias?.hasShellAllow).toBe(true);
  });

  test("loads repository built-in agents/ catalog cleanly with expected defaults", () => {
    const homeDir = makeTempDir("empty-home-");
    const repoAgentsDir = path.resolve(import.meta.dir, "..", "agents");
    const { agents, warnings } = discoverAgents({
      homeDir,
      builtinDir: repoAgentsDir,
    });

    expect(warnings).toEqual([]);

    const expected: Record<
      string,
      { mode: "readonly" | "worker"; tier: "free" | "fast" | "reasoning"; maxSteps: number; shell: boolean }
    > = {
      scout: { mode: "readonly", tier: "free", maxSteps: 8, shell: false },
      "bug-hunter": { mode: "readonly", tier: "reasoning", maxSteps: 10, shell: true },
      reviewer: { mode: "readonly", tier: "fast", maxSteps: 8, shell: true },
      implementer: { mode: "worker", tier: "fast", maxSteps: 15, shell: true },
      "test-writer": { mode: "worker", tier: "fast", maxSteps: 12, shell: true },
      refactorer: { mode: "worker", tier: "fast", maxSteps: 12, shell: true },
      "doc-updater": { mode: "worker", tier: "free", maxSteps: 8, shell: false },
    };

    for (const [name, spec] of Object.entries(expected)) {
      const profile = agents.get(name);
      expect(profile).toBeDefined();
      expect(profile?.mode).toBe(spec.mode);
      expect(profile?.defaultTier).toBe(spec.tier);
      expect(profile?.maxSteps).toBe(spec.maxSteps);
      expect(profile?.hasShellAllow).toBe(spec.shell);
      expect(profile?.source).toBe("builtin");
    }

    expect(agents.get("subagent-readonly")?.isLegacyAlias).toBe(true);
    expect(agents.get("subagent-readonly")?.defaultTier).toBe("fast");
    expect(agents.get("subagent-readonly")?.maxSteps).toBe(8);
    expect(agents.get("subagent-worker")?.isLegacyAlias).toBe(true);
    expect(agents.get("subagent-worker")?.hasShellAllow).toBe(true);
    expect(agents.get("subagent-worker")?.maxSteps).toBe(15);
  });
});

describe("buildEffectiveOpencodeConfig", () => {
  test("compiles 3-layer last-match-wins permissions and budget line across modes and aliases", () => {
    const homeDir = makeTempDir("empty-home-");
    const repoAgentsDir = path.resolve(import.meta.dir, "..", "agents");
    const { agents } = discoverAgents({ homeDir, builtinDir: repoAgentsDir });

    const reviewer = agents.get("reviewer")!;
    const reviewerCfg = buildEffectiveOpencodeConfig(reviewer, 6);
    expect(reviewerCfg.$schema).toBe("https://opencode.ai/config.json");
    expect(toCompiledAgentId("reviewer")).toBe("_ocb-reviewer");
    expect(reviewerCfg.agents.reviewer).toBeUndefined();
    const revAgent = reviewerCfg.agents[toCompiledAgentId("reviewer")];
    expect(revAgent.mode).toBe("subagent");
    expect(revAgent.description).toBe(reviewer.description);
    expect(revAgent.system.endsWith(
      "\n\nPresupuesto: máximo 6 pasos; reserva el último paso para síntesis final o verificación.",
    )).toBe(true);

    const revPerms = revAgent.permissions;
    expect(revPerms[0]).toEqual({ action: "*", resource: "*", effect: "deny" });

    // Secret rules: deny **/.env* & *.env precede allow **/.env.example & *.env.example for both read and grep
    for (const action of ["read", "grep"] as const) {
      const envDenyIdx = revPerms.findIndex(
        (r) => r.action === action && r.resource === "**/.env*" && r.effect === "deny",
      );
      const shortEnvDenyIdx = revPerms.findIndex(
        (r) => r.action === action && r.resource === "*.env" && r.effect === "deny",
      );
      const envExampleIdx = revPerms.findIndex(
        (r) => r.action === action && r.resource === "**/.env.example" && r.effect === "allow",
      );
      const shortExampleIdx = revPerms.findIndex(
        (r) => r.action === action && r.resource === "*.env.example" && r.effect === "allow",
      );
      expect(envDenyIdx).toBeGreaterThan(-1);
      expect(shortEnvDenyIdx).toBeGreaterThan(-1);
      expect(envExampleIdx).toBeGreaterThan(envDenyIdx);
      expect(shortExampleIdx).toBeGreaterThan(shortEnvDenyIdx);
    }

    // Readonly must have edit: deny in Layer 3 after Layer 2
    const editRules = revPerms.filter((r) => r.action === "edit");
    expect(editRules[editRules.length - 1]).toEqual({
      action: "edit",
      resource: "*",
      effect: "deny",
    });

    // reviewer allows git diff* and still gets common shell denylist at the end
    const gitDiffAllowIdx = revPerms.findIndex(
      (r) => r.action === "shell" && r.resource === "git diff*" && r.effect === "allow",
    );
    expect(gitDiffAllowIdx).toBeGreaterThan(-1);
    for (const pattern of SHELL_DENY_PATTERNS) {
      const denyIdx = revPerms.findIndex(
        (r) => r.action === "shell" && r.resource === pattern && r.effect === "deny",
      );
      expect(denyIdx).toBeGreaterThan(gitDiffAllowIdx);
    }

    // bug-hunter also gets shell denylist; scout & doc-updater have no shell rules at all
    const bugHunterCfg = buildEffectiveOpencodeConfig(agents.get("bug-hunter")!);
    expect(
      bugHunterCfg.agents[toCompiledAgentId("bug-hunter")].permissions.some(
        (r) => r.action === "shell" && r.resource === "git commit*" && r.effect === "deny",
      ),
    ).toBe(true);

    const docUpdaterCfg = buildEffectiveOpencodeConfig(agents.get("doc-updater")!);
    expect(
      docUpdaterCfg.agents[toCompiledAgentId("doc-updater")].permissions.some((r) => r.action === "shell"),
    ).toBe(false);
    expect(
      docUpdaterCfg.agents[toCompiledAgentId("doc-updater")].permissions.some(
        (r) => r.action === "edit" && r.resource === "*" && r.effect === "allow",
      ),
    ).toBe(true);

    // Worker and legacy alias also receive budget line and full shell denylist
    const workerAlias = agents.get("subagent-worker")!;
    const workerCfg = buildEffectiveOpencodeConfig(workerAlias);
    expect(workerCfg.agents[toCompiledAgentId("subagent-worker")].system).toContain(
      "Presupuesto: máximo 15 pasos; reserva el último paso para síntesis final o verificación.",
    );
    expect(
      workerCfg.agents[toCompiledAgentId("subagent-worker")].permissions.some(
        (r) => r.action === "shell" && r.resource === "git reset --hard*" && r.effect === "deny",
      ),
    ).toBe(true);
  });
});
