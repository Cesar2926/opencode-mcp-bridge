# Enrutamiento de tareas con OpenCode MCP Bridge

Usa las herramientas de `opencode-mcp-bridge` para delegar tareas acotadas en worktrees aislados sin bloquear ni saturar el contexto del orquestador.

## Qué NO delegar (hacer directo en Hydrogen / Argon)
- Decisiones de arquitectura, diseño de contratos o especificaciones.
- Refactors multiarchivo complejos.
- Seguridad, autenticación, manejo de datos sensibles o migraciones de esquema.
- Cambios pequeños o triviales (<~20 líneas en un solo archivo).

## Selección de tier y modo en OpenCode
El plugin opera por defecto en modo `auto` (`OPENCODE_BRIDGE_PROFILE=auto`, con override opcional `free` o `go`): detecta automáticamente si la máquina solo tiene acceso `free` (`opencode/*-free`) o `free+go` (`opencode-go/*`), genera las variables en `.cache/models.env` y construye la tabla automática en `.cache/model-matrix.md`. Si en tiempo de ejecución un modelo `opencode-go/*` falla con `401`/`403` de suscripción, degrada en caliente a `free` dentro del mismo job:
- `tier: "free"`, `mode: "readonly"`: lectura, resúmenes de módulos y análisis de código sin mutar archivos.
- `tier: "free"` o `"fast"`, `mode: "worker"`: ediciones mecánicas acotadas respaldadas por tests automáticos.
- `tier: "fast"`, `mode: "worker"`: implementación acotada dentro de un slice vertical con verificación.
- `tier: "reasoning"`, `mode: "readonly" | "worker"`: depuración no trivial o reintento cuando `fast` falló, antes de escalar a Hydrogen/Argon.

## Reglas obligatorias de uso
1. Pasa siempre `repo_path` con la ruta absoluta de la raíz del workspace actual al llamar a `spawn_opencode_agent`.
2. Flujo obligatorio: `spawn_opencode_agent` → sondear con `get_agent_result(job_id)` → revisar `diff_stat` y `stdout_summary` → `apply_agent_changes(job_id)`.
3. **Pauta de sondeo (long-poll):** llama `get_agent_result(job_id, wait_sec: 30)` (hasta `60`) en lugar de sondear en bucle rápido para ahorrar turnos y contexto.
4. Si necesitas ver costos, cascadas activas o cooldowns en curso, consulta `get_model_matrix` (usa `refresh: true` solo si cambiaste modelos o suscripción).
5. Usa `subagent_memory` (`save` / `search` / `clear`) para compartir decisiones tácticas entre subagentes del mismo repo sin gastar tokens MCP dentro de ellos; pasa `context_topic` en `spawn_opencode_agent` si quieres priorizar un tema (el auto-guardado corre solo cuando hay `context_topic` o cuando un `worker` genera cambios reales).
6. Nunca llames a `apply_agent_changes` sin inspeccionar antes `diff_stat` y `diff_preview` (`get_agent_result(job_id, wait_sec: 30, include_diff: true)`) y confirmar que el resultado coincide con lo pedido.

## Frontera con `/swarm` y `/teamwork`
- **Fan-out independiente** (varios archivos o módulos sin debate entre agentes): usa `opencode-mcp-bridge` directo en paralelo (con `wait_sec: 30`) o `run_workflow`; no envuelvas OpenCode dentro de workers de `/swarm` solo para sondear.
- **Trabajo colaborativo con `@verifier` (`/swarm`):** usa workers nativos de Antigravity y recurre a `opencode-mcp-bridge` solo puntualmente para volumen pesado, pasando como `repo_path` el directorio del worktree propio del worker.
- **Proyectos largos (`/teamwork`):** solo compatible en modo de integridad `development` (default) y tras inicializar `git init` + primer commit en la carpeta del proyecto; el Auditor nunca debe delegar su verificación a OpenCode.
