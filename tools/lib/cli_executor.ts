import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  detectRateLimit,
  type SessionExecutor,
  type SessionRunInput,
  type SessionRunOutput,
  type SessionUsage,
} from "./bridge_core.ts";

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
    if (cur[i] > req[i]) return 1;
    if (cur[i] < req[i]) return -1;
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

/**
 * Creates an O(1)-memory NDJSON streaming accumulator for OpenCode `--format json` output.
 */
export function createNdjsonAccumulator(maxSteps?: number) {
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

  const commitActiveText = () => {
    if (activeText) {
      lastNonEmptyText = activeText;
    }
  };

  const feedLine = (rawLine: string): { hitMaxSteps: boolean } => {
    const line = rawLine.trim();
    if (!line) return { hitMaxSteps: false };
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const ev = JSON.parse(line) as any;
      jsonEvents++;
      if (jsonEvents === 1) fallbackLines.length = 0;

      if (ev?.type === "text" && typeof ev?.part?.text === "string") {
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
        }
        return { hitMaxSteps: false };
      }

      if (ev?.type === "error") {
        const msg =
          [
            ev.error?.status,
            ev.error?.message || ev.message || ev.error?.data?.message,
          ]
            .filter(Boolean)
            .join(" ") ||
          (ev.error ? JSON.stringify(ev.error) : "Error en opencode CLI");
        errorText = msg;
        return { hitMaxSteps: false };
      }

      if (ev?.type === "step_finish") {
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

        if (
          maxSteps !== undefined &&
          maxSteps > 0 &&
          steps >= maxSteps &&
          ev.part?.reason === "tool-calls"
        ) {
          stoppedByMaxSteps = true;
          return { hitMaxSteps: true };
        }
      }
      return { hitMaxSteps: false };
    } catch {
      if (jsonEvents === 0) fallbackLines.push(rawLine);
      return { hitMaxSteps: false };
    }
  };

  const getResult = (): {
    text: string;
    errorText?: string;
    usage?: SessionUsage;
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
    return { text, errorText, ...(usage ? { usage } : {}) };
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
  private readonly opencodeConfigPath = path.resolve(
    import.meta.dir,
    "..",
    "..",
    "opencode.json",
  );

  constructor(private readonly commandPrefix?: readonly string[]) {}

  async run(input: SessionRunInput): Promise<SessionRunOutput> {
    if (!this.commandPrefix || this.commandPrefix.length === 0) {
      await ensureMinOpencodeVersion("2.5.0");
    }

    let tempCfgPath: string | undefined;
    let configPath = this.opencodeConfigPath;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let stoppedByMaxSteps = false;
    let timedOut = false;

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
      const acc = createNdjsonAccumulator(input.maxSteps);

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

      timer = setTimeout(() => {
        timedOut = true;
        void reader?.cancel().catch(() => {});
        void killProcessTree(proc.pid);
      }, input.timeoutMs);

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        pendingLine += decoder.decode(value, { stream: true });
        let nlIdx = pendingLine.indexOf("\n");
        while (nlIdx !== -1) {
          const line = pendingLine.slice(0, nlIdx).replace(/\r$/, "");
          pendingLine = pendingLine.slice(nlIdx + 1);
          if (acc.feedLine(line).hitMaxSteps) {
            stoppedByMaxSteps = true;
            await reader.cancel().catch(() => {});
            await killProcessTree(proc.pid);
            break;
          }
          nlIdx = pendingLine.indexOf("\n");
        }
        if (stoppedByMaxSteps) break;
      }

      if (!stoppedByMaxSteps && !timedOut) {
        pendingLine += decoder.decode();
        if (pendingLine.trim()) {
          for (const line of pendingLine.split(/\r?\n/)) {
            if (acc.feedLine(line).hitMaxSteps) {
              stoppedByMaxSteps = true;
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
          usage: { ...fallbackUsage, stoppedByMaxSteps: true },
        };
      }

      if (timedOut) {
        const secs = Math.round(input.timeoutMs / 1000);
        return {
          stdout: parsed.text,
          timedOut: true,
          stderr: parsed.errorText
            ? `Timeout alcanzado tras ${secs}s (${parsed.errorText})`
            : `Timeout alcanzado tras ${secs}s`,
          ...(parsed.usage ? { usage: parsed.usage } : {}),
        };
      }

      if (code !== 0 || parsed.errorText) {
        const rawStderr = await stderrPromise;
        const combinedErr =
          parsed.errorText ||
          rawStderr.trim() ||
          `opencode CLI salió con código ${code}`;
        return {
          stdout: parsed.text,
          stderr: combinedErr,
          rateLimited: detectRateLimit(combinedErr),
          ...(parsed.usage ? { usage: parsed.usage } : {}),
        };
      }

      return {
        stdout: parsed.text,
        ...(parsed.usage ? { usage: parsed.usage } : {}),
      };
    } finally {
      if (timer) clearTimeout(timer);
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
