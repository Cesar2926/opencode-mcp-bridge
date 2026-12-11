import path from "node:path";
import {
  detectRateLimit,
  type SessionExecutor,
  type SessionRunInput,
  type SessionRunOutput,
} from "./bridge_core.ts";

export function parseCliNdjson(stdout: string): {
  text: string;
  errorText?: string;
} {
  const byMessage = new Map<string, string>();
  const fallbackLines: string[] = [];
  let jsonEvents = 0;
  let errorText: string | undefined;

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const ev = JSON.parse(line) as any;
      jsonEvents++;
      if (ev?.type === "text" && typeof ev?.part?.text === "string") {
        const msgId =
          typeof ev.part.messageID === "string" ? ev.part.messageID : "__default__";
        byMessage.set(msgId, (byMessage.get(msgId) ?? "") + ev.part.text);
      } else if (ev?.type === "error") {
        const msg =
          [ev.error?.status, ev.error?.message || ev.message || ev.error?.data?.message]
            .filter(Boolean)
            .join(" ") || (ev.error ? JSON.stringify(ev.error) : "Error en opencode CLI");
        errorText = msg;
      }
    } catch {
      fallbackLines.push(rawLine);
    }
  }

  let text = "";
  for (const value of byMessage.values()) {
    if (value) text = value;
  }
  if (jsonEvents === 0 && fallbackLines.length > 0) {
    text = fallbackLines.join("\n").trim();
  }
  return { text, errorText };
}

export function buildCliArgs(
  input: Pick<SessionRunInput, "mode" | "model">,
  commandPrefix?: readonly string[],
): string[] {
  const agent =
    input.mode === "readonly" ? "subagent-readonly" : "subagent-worker";
  return [
    ...(commandPrefix && commandPrefix.length > 0
      ? commandPrefix
      : ["opencode"]),
    "run",
    "--standalone",
    "--format",
    "json",
    "--agent",
    agent,
    ...(input.mode === "worker" ? ["--auto"] : []),
    "-m",
    input.model,
  ];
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
    const args = buildCliArgs(input, this.commandPrefix);

    const proc = Bun.spawn(args, {
      cwd: input.worktreeDir,
      env: { ...process.env, OPENCODE_CONFIG: this.opencodeConfigPath },
      stdin: new TextEncoder().encode(input.task),
      stdout: "pipe",
      stderr: "pipe",
    });

    let timedOut = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill();
      killTimer = setTimeout(() => {
        try {
          proc.kill("SIGKILL");
        } catch {
          // El proceso ya terminó
        }
      }, 2000);
    }, input.timeoutMs);

    try {
      const [code, rawStdout, rawStderr] = await Promise.all([
        proc.exited.finally(() => {
          if (killTimer) clearTimeout(killTimer);
        }),
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]);

      const { text, errorText } = parseCliNdjson(rawStdout);

      if (timedOut) {
        const secs = Math.round(input.timeoutMs / 1000);
        const partialErr = errorText || rawStderr.trim();
        return {
          stdout: text,
          timedOut: true,
          stderr: partialErr
            ? `Timeout alcanzado tras ${secs}s (${partialErr})`
            : `Timeout alcanzado tras ${secs}s`,
        };
      }

      if (code !== 0 || errorText) {
        const combinedErr =
          errorText ||
          rawStderr.trim() ||
          `opencode CLI salió con código ${code}`;
        return {
          stdout: text,
          stderr: combinedErr,
          rateLimited: detectRateLimit(combinedErr),
        };
      }
      return { stdout: text };
    } finally {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
    }
  }
}

export function createDefaultExecutor(): SessionExecutor {
  return new CliSessionExecutor();
}
