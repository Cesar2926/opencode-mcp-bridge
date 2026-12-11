# Enrutamiento de tareas con OpenCode MCP Bridge

Usa las herramientas de `opencode-mcp-bridge` para delegar tareas acotadas en worktrees aislados sin bloquear ni saturar el contexto del orquestador.

## Qué NO delegar (hacer directo en el Orchestrator / sesión principal)
- Decisiones de arquitectura, diseño de contratos o especificaciones.
- Refactors multiarchivo complejos.
- Seguridad, autenticación, manejo de datos sensibles o migraciones de esquema.
- Cambios pequeños o triviales (<~20 líneas en un solo archivo).
- Tareas que dependan de capacidades nativas de Antigravity (browser, MCPs locales o skills de UI).

## Catálogo de especialistas built-in (v2)
El puente descubre agentes en precedencia `Proyecto (<repo>/.opencode/agents) > Global (~/.opencode/agents) > Built-in`. Pasa `agent: "<nombre>"` en `spawn_opencode_agent` (cada perfil fija `mode`, `tier` default y `max_steps` default, con override opcional de `tier` y `max_steps`):

| Especialista (`agent`) | `mode` | `tier` default | `max_steps` | Uso recomendado |
| :--- | :--- | :--- | :--- | :--- |
| `scout` | `readonly` | `free` | `8` | Localizar símbolos, rutas y dependencias (sin `shell`). |
| `bug-hunter` | `readonly` | `reasoning` | `10` | Diagnóstico de causa raíz desde stacktraces y `git diff`/`git log`. |
| `reviewer` | `readonly` | `free` | `8` | Primera pasada de auditoría sobre un diff (`git diff`/`status`/`log`). |
| `implementer` | `worker` | `fast` | `15` | Implementar un cambio o slice acotado y sus tests (con `shell`). |
| `test-writer` | `worker` | `fast` | `12` | Escribir o reparar suites independientes sin tocar producción. |
| `refactorer` | `worker` | `free` | `12` | Limpieza estructural preservando conducta y verificando tests/typecheck. |
| `doc-updater` | `worker` | `free` | `8` | Sincronizar `README.md`, comentarios y guías (sin `shell`). |

* **Regla de cohesión:** usa `implementer` para implementar código de producción y actualizar los tests afectados dentro de un **único spawn** (no dividas código y tests del mismo slice en dos spawns).

## Selección de tier y degradación automática
El plugin opera por defecto en modo `auto` (`OPENCODE_BRIDGE_PROFILE=auto`, con override opcional `free` o `go`): detecta si la máquina tiene acceso `free` (`opencode/*-free`) o `free+go` (`opencode-go/*`). Si en ejecución un modelo `opencode-go/*` falla con `401`/`403`, degrada en caliente a `free` dentro del mismo job:
- Overrides puntuales en `spawn_opencode_agent`: usa `tier: "free"` para lectura o docs de bajo riesgo, `"fast"` para slices con verificación y `"reasoning"` para depuración no trivial tras fallo de `"fast"`.

## Reglas obligatorias de uso
1. Pasa siempre `repo_path` con la ruta absoluta de la raíz del workspace actual al llamar a `spawn_opencode_agent`.
2. Para listar los agentes disponibles (incluidos overrides propios) sin cargar toda la matriz de modelos, llama `get_model_matrix(repo_path=..., view="agents")`. Usa `view: "full"` (default) solo cuando necesites cascadas, cooldowns o telemetría multi-día por especialista (`telemetry_by_agent`).
3. Flujo obligatorio: `spawn_opencode_agent(agent=..., task=..., repo_path=...)` → sondear con `get_agent_result(job_id, wait_sec=30)` → revisar `diff_stat`, `stdout_summary` y `usage` → `apply_agent_changes(job_id)`.
4. **Pauta de sondeo (long-poll):** llama `get_agent_result(job_id, wait_sec: 30)` (hasta `60`) en lugar de sondear en bucle rápido para ahorrar turnos y contexto.
5. **Manejo de `status: "max_steps"`:** si un job se detiene al agotar `max_steps`, `subagent_memory` omite el auto-guardado para no persistir salidas truncadas. Inspecciona `stdout_summary` y `diff_preview` (`include_diff: true`); solo llama `apply_agent_changes(job_id, allow_partial: true)` si confirmas que el parche parcial es válido y útil, o relanza con alcance más acotado / mayor `max_steps`.
6. Usa `subagent_memory` (`save` / `search` / `clear`) para compartir decisiones tácticas entre subagentes del mismo repo sin gastar tokens MCP dentro de ellos; pasa `context_topic` en `spawn_opencode_agent` cuando quieras priorizar un tema.
7. Nunca llames a `apply_agent_changes` sin inspeccionar antes `diff_stat` y `diff_preview` (`get_agent_result(job_id, wait_sec: 30, include_diff: true)`) y confirmar que el resultado coincide con lo pedido.

## Frontera con `/swarm` y `/teamwork`
- **Fan-out independiente** (varios archivos o módulos sin debate entre agentes): usa `opencode-mcp-bridge` directo en paralelo (con `wait_sec: 30`) o `run_workflow`; no envuelvas OpenCode dentro de workers de `/swarm` solo para sondear.
- **Trabajo colaborativo con `@verifier` (`/swarm`):** usa workers nativos de Antigravity y recurre a `opencode-mcp-bridge` solo puntualmente para volumen pesado, pasando como `repo_path` el directorio del worktree propio del worker.
- **Proyectos largos (`/teamwork`):** solo compatible en modo de integridad `development` (default) y tras inicializar `git init` + primer commit en la carpeta del proyecto; el Auditor nunca debe delegar su verificación a OpenCode.
