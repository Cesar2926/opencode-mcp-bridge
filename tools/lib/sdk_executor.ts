import type { SessionExecutor, SessionRunInput, SessionRunOutput } from "./bridge_core.ts";

// shortcut: S2 implementa @opencode/sdk y @opencode/plugin
export class SdkSessionExecutor implements SessionExecutor {
  async run(_input: SessionRunInput): Promise<SessionRunOutput> {
    throw new Error("SdkSessionExecutor pendiente (slice S2)");
  }
}
