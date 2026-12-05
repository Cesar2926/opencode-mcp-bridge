# Spec: opencode-mcp-bridge (Plugin Nativo de Antigravity)

Plugin compartible de Antigravity con servidor MCP (`stdio`, Bun/TypeScript) para delegar tareas acotadas a subagentes OpenCode en `git worktree` aislados.

## Slices

- **S1 — Esqueleto del plugin, core, entrada MCP y tests con mocks (Done):**
  - Estructura de plugin (`plugin.json`, `mcp_config.json`, `rules/AGENTS.md`, `opencode.json`, `README.md`) y diseño actualizado en `docs/designs/opencode-mcp-bridge.md`.
  - `tools/lib/bridge_core.ts`: resolución de `repo_path` (argumento -> `REPO_PATH` -> error, validado y normalizado con `git rev-parse`), override CSV de tiers (`OPENCODE_BRIDGE_*_MODELS`), circuit breaker 15 min, ciclo `worktree`/`patch` con `git stash create`, `git add -N .` y limpieza en Windows.
  - `tools/opencode_bridge.ts` (3 herramientas MCP) y `tests/opencode_bridge.test.ts` (repos Git reales + mocks + handshake `tools/list`).

- **S2 — Ejecutor real `@opencode/sdk`, smoke de 3 tiers y registro en Antigravity (Implementado):**
  - `tools/lib/cli_executor.ts` + `tools/lib/sdk_executor.ts` (`RoutedSessionExecutor`): `opencode/*-free` corre vía CLI oficial (`opencode run --standalone --format json`, `OPENCODE_CONFIG` al `opencode.json` del plugin); `opencode-go/*` corre vía `@opencode/sdk@2.4.5` (`OPENCODE_DB=":memory:"`, `fs.filewatcher: false`, hidratación read-only desde `opencode.db`, agentes `plan`/`build` con `buildSessionPermissions(mode)`, guardia fail-closed y captura de errores en `idle`/`assistant`).
  - Perfil `OPENCODE_BRIDGE_PROFILE` (`"free"` por defecto | `"go"` para activar `opencode-go/*` en `fast` y `reasoning`) en `resolveTierModels()`.
  - `scripts/smoke_tiers.ts` (`bun run smoke`) validando `free`, `fast` y `reasoning` en modo `readonly` con cascada completa.
  - Registro y verificación del plugin en Antigravity (`~/.gemini/config/plugins.json` + `GetAllPlugins`).

## Diferido

- Límite configurable de concurrencia (`MAX_CONCURRENT_JOBS`).
- Propagación opt-in de archivos *untracked* no ignorados desde el repo destino al worktree.
- Log TSV local de métricas de latencia y fallback por tier.
