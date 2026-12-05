# Spec: opencode-mcp-bridge (Plugin Nativo de Antigravity)

Plugin compartible de Antigravity con servidor MCP (`stdio`, Bun/TypeScript) para delegar tareas acotadas a subagentes OpenCode en `git worktree` aislados.

## Slices

- **S1 — Esqueleto del plugin, core, entrada MCP y tests con mocks:**
  - Estructura de plugin (`plugin.json`, `mcp_config.json`, `rules/AGENTS.md`, `opencode.json`, `README.md`) y diseño actualizado en `docs/designs/opencode-mcp-bridge.md`.
  - `tools/lib/bridge_core.ts`: resolución de `repo_path` (argumento -> `REPO_PATH` -> error, validado y normalizado con `git rev-parse`), override CSV de tiers (`OPENCODE_BRIDGE_*_MODELS`), circuit breaker 15 min, ciclo `worktree`/`patch` con `git stash create`, `git add -N .` y limpieza en Windows.
  - `tools/lib/sdk_executor.ts` (stub en S1) y `tools/opencode_bridge.ts` (3 herramientas MCP).
  - `tests/opencode_bridge.test.ts` (repos Git reales + mocks + handshake `tools/list`).

- **S2 — Ejecutor real `@opencode/sdk`, smoke de 3 tiers y registro en Antigravity:**
  - Implementar `SdkSessionExecutor` con `@opencode/sdk` y `@opencode/plugin` (`OPENCODE_DB=":memory:"`, permisos de sesión, guardia fail-closed, timeout `AbortSignal` + `interrupt` + `close`).
  - `scripts/smoke_tiers.ts` (`bun run smoke`) validando `free`, `fast` y `reasoning` en modo `readonly`.
  - Verificación del plugin en Antigravity (`GetAllPlugins`).

## Diferido

- Límite configurable de concurrencia (`MAX_CONCURRENT_JOBS`).
- Propagación opt-in de archivos *untracked* no ignorados desde el repo destino al worktree.
- Log TSV local de métricas de latencia y fallback por tier.
