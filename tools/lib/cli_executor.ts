import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  detectRateLimit,
  resolveIdleTimeoutSec,
  resolveLoopThreshold,
  resolveToolIdleTimeoutSec,
  resolveTtftTimeoutSec,
  type SessionExecutor,
  type SessionProgressEvent,
  type SessionRunInput,
  type SessionRunOutput,
  type SessionUsage,
  type StopReason,
} from "./bridge_core.ts";
import { resolvePluginRoot } from "./plugin_paths.ts";

let verifiedOpencodeOk = false;

function toNonNegNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : 0;
}

/**
 * Compares two semver strings (`v?X.Y.Z[-pre]`). Returns -1 if current < min or unparseable.
 */
export function compareSemver(current: string, min: string): number {
  const parse = (raw: string): [number, number, number] | null => {
    const match = /v?(\d+)\.(\d+)\.(\d+)/i.exec(raw.trim());
    if (!match) return null;
    return [Number(match[1]), Number(match[2]), Number(match[3])];
  };
  const cur = parse(current);
  const req = parse(min);
  if (!cur || !req) return -1;
  for (let i = 0; i < 3; i++) {
    if (cur[i]! > req[i]!) return 1;
    if (cur[i]! < req[i]!) return -1;
  }
  return 0;
}

/**
 * Verifies once per process that the installed `opencode` CLI meets `minVersion`.
 */
export async function ensureMinOpencodeVersion(
  minVersion = "2.5.0",
): Promise<void> {
  if (verifiedOpencodeOk) return;
  let versionOut = "";
  let code = -1;
  try {
    const proc = Bun.spawn(["opencode", "--version"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const [exitCode, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    code = exitCode;
    versionOut = `${stdout}\n${stderr}`.trim();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(
      `No se pudo verificar la versión de OpenCode CLI (se requiere >= ${minVersion}): ${msg}`,
    );
  }

  if (code !== 0 || compareSemver(versionOut, minVersion) < 0) {
    throw new Error(
      `OpenCode CLI >= ${minVersion} requerido (detectado: '${versionOut || `exit ${code}`}'). Actualiza OpenCode CLI antes de continuar.`,
    );
  }
  verifiedOpencodeOk = true;
}

export interface NdjsonFeedResult {
  hitMaxSteps: boolean;
  hitLoop: boolean;
  loopDetail?: string;
  isJsonEvent: boolean;
  eventType: string;
  inToolPhase: boolean;
  activeTool?: string;
  steps: number;
}

/**
 * Creates an O(1)-memory NDJSON streaming accumulator for OpenCode `--format json` output,
 * tracking token usage, max-step backstop, tool-phase transitions, and repetitive loops.
 */
export function createNdjsonAccumulator(
  maxSteps?: number,
  loopThreshold = 3,
) {
  let activeMessageId: string | undefined;
  let activeText = "";
  let lastNonEmptyText = "";
  const fallbackLines: string[] = [];
  let jsonEvents = 0;
  let errorText: string | undefined;

  let steps = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let lastStepContextTokens = 0;
  let costUsd = 0;
  let stoppedByMaxSteps = false;
  let endedByLength = false;

  let inToolPhase = false;
  let activeTool: string | undefined;
  let lastCallId: string | undefined;
  let lastToolSig: string | undefined;
  let consecutiveToolSigCount = 0;
  let lastToolErrSig: string | undefined;
  let consecutiveToolErrCount = 0;
  let consecutiveLengthCount = 0;

  const commitActiveText = () => {
    if (activeText) {
      lastNonEmptyText = activeText;
    }
  };

  const feedLine = (rawLine: string): NdjsonFeedResult => {
    const line = rawLine.trim();
    if (!line) {
      return {
        hitMaxSteps: false,
        hitLoop: false,
        isJsonEvent: false,
        eventType: "empty",
        inToolPhase,
        activeTool,
        steps,
      };
    }
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const ev = JSON.parse(line) as any;
      jsonEvents++;
      if (jsonEvents === 1) fallbackLines.length = 0;
      const eventType = typeof ev?.type === "string" ? ev.type : "unknown";

      if (eventType === "text" && typeof ev?.part?.text === "string") {
        inToolPhase = false;
        activeTool = undefined;
        const msgId =
          typeof ev.part.messageID === "string"
            ? ev.part.messageID
            : "__default__";
        if (activeMessageId !== msgId) {
          commitActiveText();
          activeMessageId = msgId;
          activeText = "";
        }
        activeText += ev.part.text;
        if (activeText) {
          lastNonEmptyText = activeText;
          if (ev.part.text.trim().length > 0) {
            consecutiveToolSigCount = 0;
            consecutiveToolErrCount = 0;
            consecutiveLengthCount = 0;
          }
        }
        return {
          hitMaxSteps: false,
          hitLoop: false,
          isJsonEvent: true,
          eventType,
          inToolPhase,
          activeTool,
          steps,
        };
      }

      if (eventType === "reasoning" || eventType === "step_start") {
        inToolPhase = false;
        activeTool = undefined;
        return {
          hitMaxSteps: false,
          hitLoop: false,
          isJsonEvent: true,
          eventType,
          inToolPhase,
          activeTool,
          steps,
        };
      }

      if (
        eventType === "tool_use" ||
        eventType === "tool" ||
        eventType === "tool-call" ||
        eventType === "tool_call" ||
        eventType === "tool_result"
      ) {
        const toolName = String(
          ev.part?.tool ?? ev.part?.name ?? ev.tool ?? ev.name ?? "tool",
        );
        const status = String(
          ev.part?.state?.status ?? ev.part?.status ?? ev.status ?? "",
        ).toLowerCase();
        const callId =
          typeof (ev.part?.callID ?? ev.callID) === "string"
            ? String(ev.part?.callID ?? ev.callID)
            : undefined;
        const inputObj =
          ev.part?.state?.input ?? ev.part?.input ?? ev.part?.args ?? ev.input;
        const errObj =
          ev.part?.state?.error ?? ev.part?.error ?? ev.error;

        let hitLoop = false;
        let loopDetail: string | undefined;

        if (eventType !== "tool_result" && (!callId || callId !== lastCallId)) {
          if (callId) lastCallId = callId;
          const argsStr =
            typeof inputObj === "string"
              ? inputObj.slice(0, 180)
              : JSON.stringify(inputObj ?? "").slice(0, 180);
          const sig = `${toolName}:${argsStr}`;
          if (sig === lastToolSig) {
            consecutiveToolSigCount++;
          } else {
            lastToolSig = sig;
            consecutiveToolSigCount = 1;
          }
          if (consecutiveToolSigCount >= loopThreshold) {
            hitLoop = true;
            loopDetail = `tool repetida ${loopThreshold}x (${toolName})`;
          }
        }

        if (
          status === "pending" ||
          status === "running" ||
          (eventType !== "tool_result" && !status)
        ) {
          inToolPhase = true;
          activeTool = toolName;
        } else if (
          status === "completed" ||
          status === "error" ||
          eventType === "tool_result"
        ) {
          inToolPhase = false;
          activeTool = undefined;
          if (status === "error" || errObj) {
            const errSig = `${toolName}:${String(errObj ?? "error").slice(0, 120)}`;
            if (errSig === lastToolErrSig) {
              consecutiveToolErrCount++;
            } else {
              lastToolErrSig = errSig;
              consecutiveToolErrCount = 1;
            }
            if (!hitLoop && consecutiveToolErrCount >= loopThreshold) {
              hitLoop = true;
              loopDetail = `errores repetidos ${loopThreshold}x en tool (${toolName})`;
            }
          } else {
            consecutiveToolErrCount = 0;
            lastToolErrSig = undefined;
          }
        }

        return {
          hitMaxSteps: false,
          hitLoop,
          ...(loopDetail ? { loopDetail } : {}),
          isJsonEvent: true,
          eventType,
          inToolPhase,
          activeTool,
          steps,
        };
      }

      if (eventType === "error") {
        inToolPhase = false;
        activeTool = undefined;
        const msg =
          [
            ev.error?.status,
            ev.error?.message || ev.message || ev.error?.data?.message,
          ]
            .filter(Boolean)
            .join(" ") ||
          (ev.error ? JSON.stringify(ev.error) : "Error en opencode CLI");
        errorText = msg;
        return {
          hitMaxSteps: false,
          hitLoop: false,
          isJsonEvent: true,
          eventType,
          inToolPhase,
          activeTool,
          steps,
        };
      }

      if (eventType === "step_finish") {
        steps++;
        const tokens = ev.part?.tokens;
        const input = toNonNegNumber(tokens?.input);
        const cacheWrite = toNonNegNumber(tokens?.cache?.write);
        const cacheRead = toNonNegNumber(tokens?.cache?.read);
        const output = toNonNegNumber(tokens?.output);
        const reasoning = toNonNegNumber(tokens?.reasoning);
        const cost = toNonNegNumber(ev.part?.cost);

        inputTokens += input + cacheWrite;
        outputTokens += output + reasoning;
        cacheReadTokens += cacheRead;
        lastStepContextTokens = input + cacheRead + cacheWrite;
        costUsd += cost;

        const reason = ev.part?.reason;
        endedByLength = reason === "length";
        let hitLoop = false;
        let loopDetail: string | undefined;

        if (reason === "tool-calls") {
          inToolPhase = true;
          consecutiveLengthCount = 0;
        } else if (reason === "length") {
          inToolPhase = false;
          activeTool = undefined;
          consecutiveLengthCount++;
          if (consecutiveLengthCount >= loopThreshold) {
            hitLoop = true;
            loopDetail = `truncamiento repetido ${loopThreshold}x por límite de salida (length)`;
          }
        } else {
          inToolPhase = false;
          activeTool = undefined;
          consecutiveLengthCount = 0;
        }

        if (
          maxSteps !== undefined &&
          maxSteps > 0 &&
          steps >= maxSteps &&
          reason === "tool-calls"
        ) {
          stoppedByMaxSteps = true;
          return {
            hitMaxSteps: true,
            hitLoop: false,
            isJsonEvent: true,
            eventType,
            inToolPhase,
            activeTool,
            steps,
          };
        }

        return {
          hitMaxSteps: false,
          hitLoop,
          ...(loopDetail ? { loopDetail } : {}),
          isJsonEvent: true,
          eventType,
          inToolPhase,
          activeTool,
          steps,
        };
      }

      return {
        hitMaxSteps: false,
        hitLoop: false,
        isJsonEvent: true,
        eventType,
        inToolPhase,
        activeTool,
        steps,
      };
    } catch {
      if (jsonEvents === 0) fallbackLines.push(rawLine);
      return {
        hitMaxSteps: false,
        hitLoop: false,
        isJsonEvent: false,
        eventType: "raw",
        inToolPhase,
        activeTool,
        steps,
      };
    }
  };

  const getResult = (): {
    text: string;
    errorText?: string;
    usage?: SessionUsage;
    endedByLength: boolean;
  } => {
    commitActiveText();
    let text = lastNonEmptyText;
    if (jsonEvents === 0 && fallbackLines.length > 0) {
      text = fallbackLines.join("\n").trim();
    }
    const usage: SessionUsage | undefined =
      steps > 0
        ? {
            steps,
            ...(maxSteps !== undefined ? { maxSteps } : {}),
            inputTokens,
            outputTokens,
            cacheReadTokens,
            lastStepContextTokens,
            costUsd,
            stoppedByMaxSteps,
          }
        : undefined;
    return {
      text,
      errorText,
      endedByLength,
      ...(usage ? { usage } : {}),
    };
  };

  return { feedLine, getResult };
}

export function parseCliNdjson(stdout: string): {
  text: string;
  errorText?: string;
} {
  const acc = createNdjsonAccumulator();
  for (const rawLine of stdout.split(/\r?\n/)) {
    acc.feedLine(rawLine);
  }
  const { text, errorText } = acc.getResult();
  return { text, errorText };
}

export function buildCliArgs(
  input: Pick<SessionRunInput, "mode" | "model" | "agentName" | "allowAuto">,
  commandPrefix?: readonly string[],
): string[] {
  const agent =
    input.agentName ??
    (input.mode === "readonly" ? "subagent-readonly" : "subagent-worker");
  const allowAuto = input.allowAuto ?? input.mode === "worker";
  return [
    ...(commandPrefix && commandPrefix.length > 0
      ? commandPrefix
      : ["opencode"]),
    "run",
    "--standalone",
    "--archived",
    "--format",
    "json",
    "--agent",
    agent,
    ...(allowAuto ? ["--auto"] : []),
    "-m",
    input.model,
  ];
}

/**
 * Terminates a subprocess and its descendant tree on Windows or POSIX.
 */
export async function killProcessTree(pid?: number): Promise<void> {
  if (!pid || pid <= 0) return;
  if (process.platform === "win32") {
    let killed = false;
    try {
      const killer = Bun.spawn(
        ["taskkill", "/PID", String(pid), "/T", "/F"],
        { stdout: "ignore", stderr: "ignore" },
      );
      killed = (await killer.exited) === 0;
    } catch {
      // Ignorar y usar fallback
    }
    if (!killed) {
      try {
        process.kill(pid);
      } catch {
        // Ignorar si el proceso ya finalizó
      }
    }
    return;
  }

  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Ignorar si el proceso ya finalizó
    }
  }
}

export class CliSessionExecutor implements SessionExecutor {
  private readonly opencodeConfigPath = path.join(
    resolvePluginRoot(),
    "opencode.json",
  );

  constructor(private readonly commandPrefix?: readonly string[]) {}

  async run(input: SessionRunInput): Promise<SessionRunOutput> {
    if (!this.commandPrefix || this.commandPrefix.length === 0) {
      await ensureMinOpencodeVersion("2.5.0");
    }

    const hardTimeoutMs = Math.max(100, input.timeoutMs);
    const ttftTimeoutMs = Math.min(
      input.ttftTimeoutMs ?? resolveTtftTimeoutSec(process.env) * 1000,
      hardTimeoutMs,
    );
    const idleTimeoutMs = Math.min(
      input.idleTimeoutMs ?? resolveIdleTimeoutSec(process.env) * 1000,
      hardTimeoutMs,
    );
    const toolIdleTimeoutMs = Math.min(
      input.toolIdleTimeoutMs ?? resolveToolIdleTimeoutSec(process.env) * 1000,
      hardTimeoutMs,
    );
    const loopThreshold =
      input.loopThreshold ?? resolveLoopThreshold(process.env);

    let tempCfgPath: string | undefined;
    let configPath = this.opencodeConfigPath;
    let hardTimer: ReturnType<typeof setTimeout> | undefined;
    let activityTimer: ReturnType<typeof setTimeout> | undefined;
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let stoppedByMaxSteps = false;
    let hitLoop = false;
    let loopDetail: string | undefined;
    const timeoutState: {
      triggered: boolean;
      reason: "ttft_timeout" | "idle_stall" | "hard_timeout";
      durationMs: number;
    } = {
      triggered: false,
      reason: "hard_timeout",
      durationMs: hardTimeoutMs,
    };

    try {
      if (input.effectiveOpencodeConfig) {
        const safeJobId = input.jobId ?? crypto.randomUUID();
        tempCfgPath = path.join(os.tmpdir(), `opencode-cfg-${safeJobId}.json`);
        await fs.writeFile(
          tempCfgPath,
          JSON.stringify(input.effectiveOpencodeConfig),
          "utf8",
        );
        configPath = tempCfgPath;
      }

      const args = buildCliArgs(input, this.commandPrefix);
      const acc = createNdjsonAccumulator(input.maxSteps, loopThreshold);

      const proc = Bun.spawn(args, {
        cwd: input.worktreeDir,
        env: { ...process.env, OPENCODE_CONFIG: configPath },
        stdin: new TextEncoder().encode(input.task),
        stdout: "pipe",
        stderr: "pipe",
      });

      reader = proc.stdout.getReader();
      const decoder = new TextDecoder("utf-8");
      let pendingLine = "";
      const stderrPromise = new Response(proc.stderr).text().catch(() => "");

      const abortForTimeout = (
        reason: "ttft_timeout" | "idle_stall" | "hard_timeout",
        durationMs: number,
      ) => {
        if (timeoutState.triggered || stoppedByMaxSteps || hitLoop) return;
        timeoutState.triggered = true;
        timeoutState.reason = reason;
        timeoutState.durationMs = durationMs;
        if (hardTimer) clearTimeout(hardTimer);
        if (activityTimer) clearTimeout(activityTimer);
        void reader?.cancel().catch(() => {});
        void killProcessTree(proc.pid);
      };

      const armActivityTimer = (
        ms: number,
        reason: "ttft_timeout" | "idle_stall",
      ) => {
        if (activityTimer) clearTimeout(activityTimer);
        if (timeoutState.triggered || stoppedByMaxSteps || hitLoop) return;
        activityTimer = setTimeout(() => {
          abortForTimeout(reason, ms);
        }, ms);
      };

      hardTimer = setTimeout(() => {
        abortForTimeout("hard_timeout", hardTimeoutMs);
      }, hardTimeoutMs);
      armActivityTimer(ttftTimeoutMs, "ttft_timeout");

      let lastInToolPhase = false;
      let lastProgressAt = 0;

      const emitProgress = (
        ev: SessionProgressEvent,
        forceImmediate: boolean,
      ) => {
        if (!input.onProgress) return;
        const now = ev.lastEventAt;
        if (!forceImmediate && now - lastProgressAt < 400) return;
        lastProgressAt = now;
        try {
          input.onProgress(ev);
        } catch {
          // No interrumpir streaming si el listener falla
        }
      };

      const handleLine = (line: string): boolean => {
        const feed = acc.feedLine(line);
        lastInToolPhase = feed.inToolPhase;
        if (feed.isJsonEvent) {
          emitProgress(
            {
              steps: feed.steps,
              lastEventType: feed.eventType,
              lastEventAt: Date.now(),
              inToolPhase: feed.inToolPhase,
              ...(feed.activeTool ? { activeTool: feed.activeTool } : {}),
            },
            feed.eventType !== "text",
          );
        }
        if (feed.hitMaxSteps) {
          stoppedByMaxSteps = true;
          return true;
        }
        if (feed.hitLoop) {
          hitLoop = true;
          loopDetail = feed.loopDetail;
          return true;
        }
        return false;
      };

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = decoder.decode(value, { stream: true });
        const hasChunkContent = chunk.trim().length > 0;
        pendingLine += chunk;
        let sawLineActivity = false;
        let nlIdx = pendingLine.indexOf("\n");
        while (nlIdx !== -1) {
          const line = pendingLine.slice(0, nlIdx).replace(/\r$/, "");
          pendingLine = pendingLine.slice(nlIdx + 1);
          if (line.trim().length > 0) sawLineActivity = true;
          if (handleLine(line)) {
            await reader.cancel().catch(() => {});
            await killProcessTree(proc.pid);
            break;
          }
          nlIdx = pendingLine.indexOf("\n");
        }
        if (stoppedByMaxSteps || hitLoop || timeoutState.triggered) break;
        if (hasChunkContent || sawLineActivity) {
          const nextIdleMs = lastInToolPhase ? toolIdleTimeoutMs : idleTimeoutMs;
          armActivityTimer(nextIdleMs, "idle_stall");
        }
      }

      if (!stoppedByMaxSteps && !hitLoop && !timeoutState.triggered) {
        pendingLine += decoder.decode();
        if (pendingLine.trim()) {
          for (const line of pendingLine.split(/\r?\n/)) {
            if (handleLine(line)) {
              await killProcessTree(proc.pid);
              break;
            }
          }
        }
      }

      const code = await proc.exited;
      const parsed = acc.getResult();

      if (stoppedByMaxSteps) {
        const fallbackUsage: SessionUsage = parsed.usage ?? {
          steps: input.maxSteps ?? 0,
          ...(input.maxSteps !== undefined ? { maxSteps: input.maxSteps } : {}),
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          lastStepContextTokens: 0,
          costUsd: 0,
          stoppedByMaxSteps: true,
        };
        return {
          stdout: parsed.text,
          stopReason: "max_steps",
          usage: { ...fallbackUsage, stoppedByMaxSteps: true },
        };
      }

      if (hitLoop) {
        return {
          stdout: parsed.text,
          stopReason: "loop_detected",
          loopDetail,
          stderr: `Bucle repetitivo detectado: ${loopDetail ?? "sin avance"}`,
          ...(parsed.usage ? { usage: parsed.usage } : {}),
        };
      }

      if (timeoutState.triggered) {
        const secs = Math.max(1, Math.round(timeoutState.durationMs / 1000));
        let msg: string;
        if (timeoutState.reason === "ttft_timeout") {
          msg = `Timeout de arranque (TTFT) tras ${secs}s sin respuesta del modelo`;
        } else if (timeoutState.reason === "idle_stall") {
          msg = `Inactividad detectada (idle_stall) tras ${secs}s sin progreso`;
        } else {
          msg = `Timeout alcanzado tras ${secs}s (techo máximo)`;
        }
        if (parsed.errorText) {
          msg = `${msg} (${parsed.errorText})`;
        }
        return {
          stdout: parsed.text,
          timedOut: true,
          stopReason: timeoutState.reason,
          stderr: msg,
          ...(parsed.usage ? { usage: parsed.usage } : {}),
        };
      }

      if (code !== 0 || parsed.errorText) {
        const rawStderr = await stderrPromise;
        const combinedErr =
          parsed.errorText ||
          rawStderr.trim() ||
          `opencode CLI salió con código ${code}`;
        const isRl = detectRateLimit(combinedErr);
        const stopReason: StopReason = isRl ? "rate_limited" : "error";
        return {
          stdout: parsed.text,
          stderr: combinedErr,
          rateLimited: isRl,
          stopReason,
          endedByLength: parsed.endedByLength,
          ...(parsed.usage ? { usage: parsed.usage } : {}),
        };
      }

      return {
        stdout: parsed.text,
        stopReason: "completed",
        endedByLength: parsed.endedByLength,
        ...(parsed.usage ? { usage: parsed.usage } : {}),
      };
    } finally {
      if (hardTimer) clearTimeout(hardTimer);
      if (activityTimer) clearTimeout(activityTimer);
      await reader?.cancel().catch(() => {});
      if (tempCfgPath) {
        await fs.unlink(tempCfgPath).catch(() => {});
      }
    }
  }
}

export function createDefaultExecutor(): SessionExecutor {
  return new CliSessionExecutor();
}
