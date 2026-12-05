import path from "node:path";
import {
  detectRateLimit,
  type SessionExecutor,
  type SessionRunInput,
  type SessionRunOutput,
} from "./bridge_core.ts";
import { SdkSessionExecutor } from "./sdk_executor.ts";

export function isFreeModel(model: string): boolean {
  return model.startsWith("opencode/") && model.endsWith("-free");
}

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

export class CliSessionExecutor implements SessionExecutor {
  private readonly opencodeConfigPath = path.resolve(
    import.meta.dir,
    "..",
    "..",
    "opencode.json",
  );

  async run(input: SessionRunInput): Promise<SessionRunOutput> {
    const agent =
      input.mode === "readonly" ? "subagent-readonly" : "subagent-worker";
    const args = [
      "opencode",
      "run",
      "--standalone",
      "--format",
      "json",
      "--agent",
      agent,
      ...(input.mode === "worker" ? ["--auto"] : []),
      "-m",
      input.model,
      input.task,
    ];

    const proc = Bun.spawn(args, {
      cwd: input.worktreeDir,
      env: { ...process.env, OPENCODE_CONFIG: this.opencodeConfigPath },
      stdout: "pipe",
      stderr: "pipe",
    });

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill();
    }, input.timeoutMs);

    try {
      const [code, rawStdout, rawStderr] = await Promise.all([
        proc.exited,
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]);

      if (timedOut) {
        const secs = Math.round(input.timeoutMs / 1000);
        return {
          stdout: "",
          timedOut: true,
          stderr: `Timeout alcanzado tras ${secs}s`,
        };
      }

      const { text, errorText } = parseCliNdjson(rawStdout);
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
    }
  }
}

export class RoutedSessionExecutor implements SessionExecutor {
  constructor(
    private readonly cli: SessionExecutor,
    private readonly sdk: SessionExecutor,
  ) {}

  run(input: SessionRunInput): Promise<SessionRunOutput> {
    return isFreeModel(input.model)
      ? this.cli.run(input)
      : this.sdk.run(input);
  }
}

export function createDefaultExecutor(): SessionExecutor {
  return new RoutedSessionExecutor(
    new CliSessionExecutor(),
    new SdkSessionExecutor(),
  );
}
