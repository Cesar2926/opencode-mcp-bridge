import { describe, expect, test } from "bun:test";
import type { ResolvedAgentProfile } from "../tools/lib/agent_registry.ts";
import {
  analyzeTaskSignals,
  FreePressureTracker,
  inferAgentCapabilityProfile,
  parseRetryAfterMs,
  ProgressiveCircuitBreaker,
  resolveRoutingPlan,
  scoreCandidateModels,
  selectAgentForTask,
} from "../tools/lib/model_router.ts";

function makeAgent(
  overrides: Partial<ResolvedAgentProfile> & { name: string },
): ResolvedAgentProfile {
  return {
    description: "Agente de prueba",
    source: "builtin",
    filePath: `/tmp/${overrides.name}.md`,
    mode: "readonly",
    defaultTier: "free",
    tierExplicit: false,
    maxSteps: 8,
    systemPrompt: "Prompt",
    permissions: [],
    hasShellAllow: false,
    ...overrides,
  };
}

describe("model_router", () => {
  test("analyzeTaskSignals detects extensive scope and complex reasoning", () => {
    const short = analyzeTaskSignals({
      task: "Busca dónde está definida la función parseToken.",
      maxSteps: 6,
    });
    expect(short.isExtensive).toBe(false);
    expect(short.isComplexReasoning).toBe(false);

    const multiFile = analyzeTaskSignals({
      task: "Revisa src/a.ts, src/b.ts y tests/c.test.ts para validar contratos.",
      maxSteps: 8,
    });
    expect(multiFile.fileRefCount).toBe(3);
    expect(multiFile.isExtensive).toBe(true);

    const longPrompt = analyzeTaskSignals({
      task: "a".repeat(620),
      maxSteps: 6,
    });
    expect(longPrompt.isExtensive).toBe(true);

    const complex = analyzeTaskSignals({
      task: "Investiga el deadlock intermitente y posible race condition en el pool.",
      maxSteps: 8,
    });
    expect(complex.isComplexReasoning).toBe(true);

    const resumedLoop = analyzeTaskSignals({
      task: "Continúa corrigiendo auth.ts",
      maxSteps: 8,
      isResume: true,
      resumePrevStopReason: "loop_detected",
    });
    expect(resumedLoop.isComplexReasoning).toBe(true);
  });

  test("inferAgentCapabilityProfile works generically for custom agents", () => {
    expect(
      inferAgentCapabilityProfile(
        makeAgent({
          name: "sql-auditor",
          description: "Audita migraciones SQL y seguridad",
          mode: "readonly",
          tags: ["sql", "audit"],
        }),
      ),
    ).toBe("review");

    expect(
      inferAgentCapabilityProfile(
        makeAgent({
          name: "trace-sleuth",
          description: "Diagnostica causa raíz y stacktrace en logs",
          mode: "readonly",
          tierExplicit: true,
          defaultTier: "reasoning",
        }),
      ),
    ).toBe("deep");

    expect(
      inferAgentCapabilityProfile(
        makeAgent({
          name: "changelog-writer",
          description: "Actualiza guías Markdown y documentación",
          mode: "worker",
          hasShellAllow: false,
        }),
      ),
    ).toBe("docs");

    expect(
      inferAgentCapabilityProfile(
        makeAgent({
          name: "frontend-builder",
          description: "Construye componentes React y pruebas",
          mode: "worker",
          hasShellAllow: true,
        }),
      ),
    ).toBe("code");
  });

  test("selectAgentForTask prioritizes Project > Global > Built-in when domain matches without hijacking unrelated tasks", () => {
    const agents = new Map<string, ResolvedAgentProfile>([
      [
        "scout",
        makeAgent({
          name: "scout",
          source: "builtin",
          mode: "readonly",
          tags: ["search", "explore", "symbols"],
          description: "Localiza símbolos y rutas",
        }),
      ],
      [
        "reviewer",
        makeAgent({
          name: "reviewer",
          source: "builtin",
          mode: "readonly",
          hasShellAllow: true,
          tags: ["review", "diff", "audit"],
          description: "Auditoría de diffs",
        }),
      ],
      [
        "implementer",
        makeAgent({
          name: "implementer",
          source: "builtin",
          mode: "worker",
          hasShellAllow: true,
          tags: ["implement", "feature", "code"],
          description: "Implementa cambios acotados",
        }),
      ],
      [
        "sql-auditor",
        makeAgent({
          name: "sql-auditor",
          source: "project",
          mode: "readonly",
          tags: ["sql", "postgres", "migrations", "audit"],
          description: "Audita consultas SQL y migraciones Postgres",
        }),
      ],
      [
        "security-global",
        makeAgent({
          name: "security-global",
          source: "global",
          mode: "readonly",
          tags: ["security", "oauth", "xss"],
          description: "Audita vulnerabilidades de seguridad",
        }),
      ],
    ]);

    // Domain match goes to project custom agent over built-in reviewer
    const sqlPick = selectAgentForTask({
      task: "Audita las migraciones SQL de Postgres en db/migrations/001.sql",
      agents,
    });
    expect(sqlPick.profile.name).toBe("sql-auditor");
    expect(sqlPick.selection.source).toBe("project");

    // Global security agent beats built-in reviewer on security audit
    const secPick = selectAgentForTask({
      task: "Revisa vulnerabilidades XSS y flujo OAuth en auth.ts",
      agents,
    });
    expect(secPick.profile.name).toBe("security-global");
    expect(secPick.selection.source).toBe("global");

    // Unrelated worker task is NOT hijacked by project sql-auditor
    const implPick = selectAgentForTask({
      task: "Implementa un nuevo botón en el formulario de perfil",
      agents,
    });
    expect(implPick.profile.name).toBe("implementer");
  });

  test("FreePressureTracker detects burst limit and cooldown ratio in sliding window", () => {
    let clock = 1_000_000;
    const tracker = new FreePressureTracker(() => clock, 3, 600_000);
    const freeModels = ["m1", "m2", "m3", "m4"];

    tracker.recordFreeAttempt("m1");
    tracker.recordFreeAttempt("m1");
    let snap = tracker.getSnapshot(freeModels, {});
    expect(snap.isUnderPressure).toBe(false);
    expect(snap.modelUsageCounts["m1"]).toBe(2);

    tracker.recordFreeAttempt("m2");
    snap = tracker.getSnapshot(freeModels, {});
    expect(snap.isUnderPressure).toBe(true);
    expect(snap.recentFreeRuns).toBe(3);

    // After window passes, burst resets
    clock += 600_001;
    snap = tracker.getSnapshot(freeModels, {});
    expect(snap.isUnderPressure).toBe(false);
    expect(snap.recentFreeRuns).toBe(0);

    // >= 50% models in cooldown triggers pressure
    snap = tracker.getSnapshot(freeModels, { m1: 100, m2: 100 });
    expect(snap.isUnderPressure).toBe(true);
    expect(snap.allFreeInCooldown).toBe(false);

    snap = tracker.getSnapshot(freeModels, { m1: 100, m2: 100, m3: 100, m4: 100 });
    expect(snap.allFreeInCooldown).toBe(true);
  });

  test("resolveRoutingPlan promotes free -> fast -> reasoning smartly while respecting floor & allow_escalation", () => {
    const scout = makeAgent({
      name: "scout",
      mode: "readonly",
      defaultTier: "free",
      tierExplicit: true,
    });
    const customReviewer = makeAgent({
      name: "custom-reviewer",
      source: "project",
      mode: "readonly",
      defaultTier: "free",
      tierExplicit: false,
      description: "Revisa diffs de código",
    });
    const lockedAgent = makeAgent({
      name: "locked-free",
      source: "project",
      mode: "readonly",
      defaultTier: "free",
      tierExplicit: true,
      allowEscalation: false,
    });

    // Extensive task promotes scout from free to fast
    const extPlan = resolveRoutingPlan({
      profile: "go",
      agentProfile: scout,
      maxSteps: 12,
      task: "Busca todos los usos de foo en src/a.ts, src/b.ts y src/c.ts",
      freePressure: { recentFreeRuns: 0, isUnderPressure: false, allFreeInCooldown: false },
    });
    expect(extPlan.effectiveTier).toBe("fast");
    expect(extPlan.promotedFrom).toBe("free");
    expect(extPlan.tierCascade).toEqual(["fast", "reasoning"]);

    // Burst pressure promotes short scout task to fast
    const burstPlan = resolveRoutingPlan({
      profile: "go",
      agentProfile: scout,
      maxSteps: 8,
      task: "Busca SymbolX",
      freePressure: { recentFreeRuns: 3, isUnderPressure: true, allFreeInCooldown: false },
    });
    expect(burstPlan.effectiveTier).toBe("fast");
    expect(burstPlan.promotionReasons.some((r) => r.includes("presion_free"))).toBe(true);

    // Custom readonly review agent without explicit tier promotes to fast automatically
    const customPlan = resolveRoutingPlan({
      profile: "go",
      agentProfile: customReviewer,
      maxSteps: 8,
      task: "Revisa este cambio",
      freePressure: { recentFreeRuns: 0, isUnderPressure: false, allFreeInCooldown: false },
    });
    expect(customPlan.effectiveTier).toBe("fast");

    // Explicit tier: "free" stays on free initially (unless all free in cooldown) and cascades to fast/reasoning
    const explicitFree = resolveRoutingPlan({
      profile: "go",
      agentProfile: scout,
      requestedTier: "free",
      maxSteps: 12,
      task: "Busca todos los archivos",
      freePressure: { recentFreeRuns: 0, isUnderPressure: false, allFreeInCooldown: false },
    });
    expect(explicitFree.effectiveTier).toBe("free");
    expect(explicitFree.tierCascade).toEqual(["free", "fast", "reasoning"]);

    // allow_escalation: false keeps agent strictly on its tier
    const lockedPlan = resolveRoutingPlan({
      profile: "go",
      agentProfile: lockedAgent,
      maxSteps: 12,
      task: "Busca todos los archivos",
      freePressure: { recentFreeRuns: 5, isUnderPressure: true, allFreeInCooldown: false },
    });
    expect(lockedPlan.effectiveTier).toBe("free");
    expect(lockedPlan.tierCascade).toEqual(["free"]);

    // allowReasoningEscalation: false caps fast cascade at ["fast"]
    const noReasonPlan = resolveRoutingPlan({
      profile: "go",
      agentProfile: makeAgent({ name: "impl", mode: "worker", defaultTier: "fast", tierExplicit: true }),
      maxSteps: 10,
      task: "Investiga deadlock en worker",
      freePressure: { recentFreeRuns: 0, isUnderPressure: false, allFreeInCooldown: false },
      allowReasoningEscalation: false,
    });
    expect(noReasonPlan.effectiveTier).toBe("fast");
    expect(noReasonPlan.tierCascade).toEqual(["fast"]);
  });

  test("scoreCandidateModels ranks by agent health, context/capability, preferred_models, and peak multiplier without flash-free bias", () => {
    const signals = analyzeTaskSignals({
      task: "Revisa src/a.ts, src/b.ts y src/c.ts",
      maxSteps: 10,
    });

    const rankedFree = scoreCandidateModels(
      [
        "opencode/deepseek-v4.1-flash-free",
        "opencode/hy4-flash-free",
        "opencode/mimo-v2.6-flash-free",
      ],
      {
        tier: "free",
        capability: "review",
        signals,
        catalogEntries: [
          { model: "opencode/deepseek-v4.1-flash-free", contextK: 200, reasoning: true, isAlphaOrBeta: false },
          { model: "opencode/hy4-flash-free", contextK: 1000, reasoning: true, isAlphaOrBeta: false },
          { model: "opencode/mimo-v2.6-flash-free", contextK: 262, reasoning: true, isAlphaOrBeta: false },
        ],
      },
    );
    expect(rankedFree[0]).toBe("opencode/hy4-flash-free");

    // Agent telemetry + peak multiplier outweigh raw lowest price
    const rankedGo = scoreCandidateModels(
      [
        "opencode-go/cheap-peak",
        "opencode-go/reliable-pro",
        "opencode-go/degraded-model",
      ],
      {
        tier: "fast",
        capability: "code",
        signals,
        catalogEntries: [
          { model: "opencode-go/cheap-peak", contextK: 200, activeMultiplier: 2.5, quotaCostPct: 0.5, isAlphaOrBeta: false },
          { model: "opencode-go/reliable-pro", contextK: 1000, activeMultiplier: 1, quotaCostPct: 2.0, isAlphaOrBeta: false },
          { model: "opencode-go/degraded-model", contextK: 1000, activeMultiplier: 1, quotaCostPct: 0.2, isAlphaOrBeta: false },
        ],
        modelStats: {
          "opencode-go/degraded-model": {
            totalRuns: 5,
            okRuns: 1,
            failedRuns: 4,
            rateLimitedRuns: 0,
            timedOutRuns: 0,
            successRate: 0.2,
            avgDurationMs: 1000,
            healthy: false,
          },
          "opencode-go/reliable-pro": {
            totalRuns: 5,
            okRuns: 5,
            failedRuns: 0,
            rateLimitedRuns: 0,
            timedOutRuns: 0,
            successRate: 1,
            avgDurationMs: 1000,
            healthy: true,
          },
        },
        agentModelStats: {
          "opencode-go/reliable-pro": {
            model: "opencode-go/reliable-pro",
            runs: 4,
            okRuns: 4,
            maxStepsRuns: 0,
            failedRuns: 0,
            rateLimitedRuns: 0,
            timedOutRuns: 0,
            avgSteps: 5,
            totalCostUsd: 0.02,
          },
        },
      },
    );
    expect(rankedGo[0]).toBe("opencode-go/reliable-pro");
    expect(rankedGo[rankedGo.length - 1]).toBe("opencode-go/degraded-model");

    // preferred_models boosts matching healthy model
    const withPreferred = scoreCandidateModels(
      ["opencode-go/model-a", "opencode-go/model-b"],
      {
        tier: "fast",
        capability: "review",
        signals,
        catalogEntries: [
          { model: "opencode-go/model-a", contextK: 500, isAlphaOrBeta: false },
          { model: "opencode-go/model-b", contextK: 500, isAlphaOrBeta: false },
        ],
        preferredModels: ["model-b"],
      },
    );
    expect(withPreferred[0]).toBe("opencode-go/model-b");

    // Env overrides preserve manual order while pushing unhealthy models to the end
    const envRanked = scoreCandidateModels(
      ["m-bad", "m-first", "m-second"],
      {
        tier: "fast",
        capability: "code",
        signals,
        catalogEntries: [],
        modelStats: {
          "m-bad": {
            totalRuns: 4,
            okRuns: 0,
            failedRuns: 4,
            rateLimitedRuns: 0,
            timedOutRuns: 0,
            successRate: 0,
            avgDurationMs: 100,
            healthy: false,
          },
        },
        isEnvOverride: true,
      },
    );
    expect(envRanked).toEqual(["m-first", "m-second", "m-bad"]);
  });

  test("ProgressiveCircuitBreaker backs off 2m -> 5m -> 15m, parses retry-after, and resets on success", () => {
    let clock = 1_000_000;
    const breaker = new ProgressiveCircuitBreaker(() => clock);

    expect(parseRetryAfterMs("Retry-After: 45s")).toBe(45_000);
    expect(parseRetryAfterMs("try again in 3 minutes")).toBe(180_000);

    // 1st strike -> 120s
    const d1 = breaker.markRateLimited("m1");
    expect(d1).toBe(120_000);
    expect(breaker.pickAvailable(["m1", "m2"])).toBe("m2");

    clock += 120_001;
    expect(breaker.pickAvailable(["m1", "m2"])).toBe("m1");

    // 2nd strike -> 300s (or retry-after if larger)
    const d2 = breaker.markRateLimited("m1");
    expect(d2).toBe(300_000);

    clock += 300_001;
    // 3rd strike -> 900s
    const d3 = breaker.markRateLimited("m1");
    expect(d3).toBe(900_000);

    // markSuccess clears cooldown and resets strikes back to 120s on future failure
    breaker.markSuccess("m1");
    expect(breaker.pickAvailable(["m1"])).toBe("m1");
    expect(breaker.markRateLimited("m1", "Retry-After: 180s")).toBe(180_000);

    // Transient failure sets short 60s cooldown
    breaker.markTransientFailure("m2", 60_000);
    expect(breaker.getCooldowns()["m2"]).toBe(60);
  });
});
