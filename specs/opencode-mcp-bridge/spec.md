# Spec: opencode-mcp-bridge (Plugin Nativo de Antigravity)

Plugin compartible de Antigravity con servidor MCP (`stdio`, Bun/TypeScript) para delegar tareas acotadas a subagentes OpenCode CLI en `git worktree` aislados.

## Slices

- **S1 / S2 — Base del plugin, MCP y smoke inicial (Done):**
  - Estructura de plugin (`plugin.json`, `mcp_config.json`, `rules/AGENTS.md`, `opencode.json`, `README.md`), resolución de `repo_path`, circuit breaker 15 min, captura/aplicación de parches y registro en Antigravity (`plugins.json`).

- **C1 — Migración 100 % CLI, endurecimiento de permisos y concurrencia (Hecho):**
  - Eliminados `@opencode/sdk`, `@opencode/plugin` y `sdk_executor.ts`; ejecución unificada sobre `CliSessionExecutor` (`opencode run --standalone --format json --agent subagent-readonly|subagent-worker`, `OPENCODE_CONFIG` al `opencode.json` del plugin).
  - Endurecimiento de `opencode.json` (`"git commit*": "deny"` en `bash` y `shell` de `subagent-worker`).
  - Semáforo FIFO `OPENCODE_BRIDGE_MAX_CONCURRENT_JOBS` (default `3`) en `BridgeService`.
  - Verificación real en `smoke`: 3 tiers, 2 jobs paralelos y bloqueo efectivo de escritura en `readonly`.

- **C2 — Catálogo dinámico periódico, variables generadas y matriz de decisión (Done):**
  - `tools/lib/model_catalog.ts`: cruce `opencode models` × `models.opencode.ai` (fallback heurístico), TTL 6 h, filtro por costo/multiplicador pico UTC, generación de `.cache/models.env`, `.cache/model-matrix.md` y `.cache/catalog.json`.
  - Precedencia en `resolveTierModels()`: env CSV > caché generado > defaults embebidos.
  - 4.ª herramienta MCP `get_model_matrix(refresh?)` y script `bun run sync-models`.

- **C3 — Memoria táctica SQLite FTS5 y recorte de MCPs en OpenCode (Done):**
  - Limpieza de MCPs pesados (`codegraph`, `context7`, `engram`, `servers`) en `~/.config/opencode/opencode.json` (respaldo `.bak`).
  - `tools/lib/memory_store.ts`: almacén `bun:sqlite` + FTS5 en `.cache/memory.db` indexado por `repo_path`, inyección automática ≤1500 chars (`context_topic`, `use_memory`) y auto-guardado compacto ≤600 chars al terminar jobs.
  - 5.ª herramienta MCP `subagent_memory(action: "save" | "search" | "clear", ...)`.

- **C4 — Telemetría SQLite local y ordenamiento por salud (Done):**
  - `tools/lib/telemetry_store.ts` (`ModelTelemetryStore` sobre `bun:sqlite` en `.cache/telemetry.db` o `$PLUGIN_DATA/telemetry.db`, retención de 500 registros, ventana deslizante de 24 h).
  - Registro no bloqueante por intento en `BridgeService`, reordenamiento por salud (`< 3` corridas → sano; `>= 3` → `successRate >= 0.6`, excluyendo downgrades `401`/`403` Go→free) y exposición de `telemetry` en `get_model_matrix`.

## Diferido

- Propagación opt-in de archivos *untracked* no ignorados desde el repo destino al worktree.
