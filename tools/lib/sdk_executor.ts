import { Database } from "bun:sqlite";
import os from "node:os";
import path from "node:path";
import type { OpenCode } from "@opencode/sdk";
import {
  detectRateLimit,
  type AgentMode,
  type SessionExecutor,
  type SessionRunInput,
  type SessionRunOutput,
} from "./bridge_core.ts";

export interface SessionPermissionRule {
  readonly action: string;
  readonly resource: string;
  readonly effect: "allow" | "deny" | "ask";
}

const DESTRUCTIVE_SHELL_PATTERNS = [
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

const SECRET_READ_PATTERNS = [
  "**/.env*",
  "**/*.key",
  "**/*.pem",
] as const;

export function buildSessionPermissions(
  mode: AgentMode,
): SessionPermissionRule[] {
  const secretDenies: SessionPermissionRule[] = SECRET_READ_PATTERNS.map(
    (resource) => ({ action: "read", resource, effect: "deny" }),
  );

  if (mode === "readonly") {
    return [
      { action: "*", resource: "*", effect: "deny" },
      { action: "read", resource: "*", effect: "allow" },
      { action: "glob", resource: "*", effect: "allow" },
      { action: "grep", resource: "*", effect: "allow" },
      ...secretDenies,
      { action: "write", resource: "*", effect: "deny" },
      { action: "edit", resource: "*", effect: "deny" },
      { action: "shell", resource: "*", effect: "deny" },
      { action: "external_directory", resource: "*", effect: "deny" },
      { action: "question", resource: "*", effect: "deny" },
      { action: "subagent", resource: "*", effect: "deny" },
    ];
  }

  return [
    { action: "*", resource: "*", effect: "allow" },
    { action: "external_directory", resource: "*", effect: "deny" },
    { action: "question", resource: "*", effect: "deny" },
    { action: "subagent", resource: "*", effect: "deny" },
    ...secretDenies,
    ...DESTRUCTIVE_SHELL_PATTERNS.map(
      (resource): SessionPermissionRule => ({
        action: "shell",
        resource,
        effect: "deny",
      }),
    ),
  ];
}

function parseModelRef(model: string): { providerID: string; id: string } {
  const idx = model.indexOf("/");
  if (idx <= 0 || idx === model.length - 1) {
    throw new Error(
      `Formato de modelo inválido (esperado provider/id): ${model}`,
    );
  }
  return {
    providerID: model.slice(0, idx),
    id: model.slice(idx + 1),
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function formatStructuredError(err: any): string {
  return [err?.status, err?.type, err?.message, err?.response?.body]
    .filter(Boolean)
    .join(" ");
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function extractAssistantResult(messages: ReadonlyArray<any>): {
  text: string;
  errorText?: string;
} {
  let text = "";
  let errorText: string | undefined;

  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (!errorText && (msg?.error || (msg?.type === "idle" && msg?.outcome === "failed"))) {
      errorText = msg?.error
        ? formatStructuredError(msg.error)
        : "La sesión finalizó con estado failed.";
    }
    if (!text && msg?.type === "assistant") {
      const parts = Array.isArray(msg.content) ? msg.content : [];
      text = parts
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        .filter((p: any) => p?.type === "text" && typeof p.text === "string")
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        .map((p: any) => p.text as string)
        .join("");
    }
    if (text && errorText) break;
  }
  return { text, errorText };
}

interface StoredCredentialRow {
  integration_id: string;
  label: string | null;
  value: string;
}

async function hydrateCredentials(
  opencode: OpenCode.Interface,
  env: Record<string, string | undefined> = process.env,
): Promise<void> {
  const dbPath = path.join(os.homedir(), ".local", "share", "opencode", "opencode.db");
  let rows: StoredCredentialRow[] = [];
  let db: Database | undefined;

  try {
    db = new Database(dbPath, { readonly: true });
    rows = db
      .query(
        "SELECT integration_id, label, value FROM credential WHERE active = 1 AND integration_id IN ('opencode', 'opencode-go')",
      )
      .all() as StoredCredentialRow[];
  } catch {
    rows = [];
  } finally {
    db?.close();
  }

  let hasOpenCode = false;
  for (const row of rows) {
    if (row.integration_id === "opencode") hasOpenCode = true;
    await opencode.credential.create({
      integrationID: row.integration_id,
      label: row.label ?? undefined,
      value: JSON.parse(row.value),
      activate: true,
    });
  }

  if (env.OPENCODE_API_KEY && !hasOpenCode) {
    await opencode.credential.create({
      integrationID: "opencode",
      label: "env",
      value: { type: "key", key: env.OPENCODE_API_KEY },
      activate: true,
    });
  }
}

export class SdkSessionExecutor implements SessionExecutor {
  async run(input: SessionRunInput): Promise<SessionRunOutput> {
    process.env.OPENCODE_DB ??= ":memory:";
    const { OpenCode } = await import("@opencode/sdk");
    const opencode = await OpenCode.create({ fs: { filewatcher: false } });
    const eventAbort = new AbortController();
    let sessionID: string | undefined;
    let eventError: string | undefined;

    try {
      await hydrateCredentials(opencode);

      const agent = input.mode === "readonly" ? "plan" : "build";
      const model = parseModelRef(input.model);

      const session = await opencode.sessions.create({
        location: { directory: input.worktreeDir },
      });
      sessionID = session.id;

      await opencode.sessions.update({
        sessionID,
        permissions: buildSessionPermissions(input.mode),
      });
      await opencode.sessions.switchAgent({ sessionID, agent });
      await opencode.sessions.switchModel({ sessionID, model });

      // Fail-closed permission guard and execution error capture
      void (async () => {
        try {
          const stream = opencode.events.subscribe({
            types: [
              "permission.asked",
              "session.execution.failed",
              "session.step.failed",
            ],
            signal: eventAbort.signal,
          });
          for await (const ev of stream) {
            if (ev.type === "permission.asked" && ev.data.sessionID === sessionID) {
              await opencode.permission
                .reply({
                  sessionID,
                  requestID: ev.data.id,
                  decision: "reject",
                })
                .catch(() => {});
            } else if (
              ev.type === "session.execution.failed" &&
              ev.data.sessionID === sessionID
            ) {
              eventError = formatStructuredError(ev.data.error);
            }
          }
        } catch {
          // Aborted on cleanup
        }
      })();

      await opencode.sessions.prompt({ sessionID, text: input.task });

      const timeoutSignal = AbortSignal.timeout(input.timeoutMs);
      try {
        await opencode.experimental.session.wait(
          { sessionID },
          { signal: timeoutSignal },
        );
      } catch (err) {
        if (
          timeoutSignal.aborted ||
          (err instanceof Error &&
            (err.name === "AbortError" || err.name === "TimeoutError"))
        ) {
          await opencode.sessions.interrupt({ sessionID }).catch(() => {});
          const secs = Math.round(input.timeoutMs / 1000);
          return {
            stdout: "",
            timedOut: true,
            stderr: `Timeout alcanzado tras ${secs}s`,
          };
        }
        throw err;
      }

      const messages = await opencode.sessions.context({ sessionID });
      const { text, errorText } = extractAssistantResult(messages);
      const combinedErr = errorText || eventError;

      if (combinedErr) {
        return {
          stdout: text,
          stderr: combinedErr,
          rateLimited: detectRateLimit(combinedErr),
        };
      }
      return { stdout: text };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (detectRateLimit(msg)) {
        return { stdout: "", stderr: msg, rateLimited: true };
      }
      throw err;
    } finally {
      eventAbort.abort();
      if (sessionID) {
        await opencode.sessions.remove({ sessionID }).catch(() => {});
      }
      await opencode.close().catch(() => {});
    }
  }
}
