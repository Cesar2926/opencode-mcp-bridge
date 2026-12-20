# Enrutamiento de tareas con OpenCode MCP Bridge

Usa las herramientas de `opencode-mcp-bridge` para delegar tareas acotadas en worktrees aislados sin bloquear ni saturar el contexto del orquestador.

## Qué NO delegar (hacer directo en el Orchestrator / sesión principal)
- Decisiones de arquitectura, diseño de contratos o especificaciones.
- Refactors multiarchivo complejos.
- Seguridad, autenticación, manejo de datos sensibles o migraciones de esquema.
- Cambios pequeños o triviales (<~20 líneas en un solo archivo).
- Tareas que dependan de capacidades nativas de Antigravity (browser, MCPs locales o skills de UI).

## Catálogo y prioridad de especialistas (`Proyecto > Global > Built-in`)
El puente descubre agentes en precedencia `Proyecto (<repo>/.opencode/agents, .agents/agents) > Global (~/.opencode/agents, ~/.agents/agents) > Built-in`.
- **Prioriza agentes personalizados:** antes de elegir un built-in en un repositorio nuevo, consulta `get_model_matrix(repo_path=..., view="agents")` (ordenado por `project` → `global` → `builtin`). Si existe un agente de proyecto o global adecuado para la tarea, úsalo explícitamente; o pasa `agent: "auto"` para que el bridge seleccione automáticamente priorizando `project` > `global` > `builtin`.

| Especialista built-in (`agent`) | `mode` | `tier` default | `max_steps` | Uso recomendado |
| :--- | :--- | :--- | :--- | :--- |
| `scout` | `readonly` | `free` | `8` | Localizar símbolos, rutas y dependencias breves (sin `shell`; autopromociona a `fast` si es extenso). |
| `bug-hunter` | `readonly` | `reasoning` | `10` | Diagnóstico de causa raíz desde stacktraces y `git diff`/`git log`. |
| `reviewer` | `readonly` | `fast` | `8` | Auditoría de un diff (`git diff`/`status`/`log`). |
| `implementer` | `worker` | `fast` | `15` | Implementar un cambio o slice acotado y sus tests (con `shell`). |
| `test-writer` | `worker` | `fast` | `12` | Escribir o reparar suites independientes sin tocar producción. |
| `refactorer` | `worker` | `fast` | `12` | Limpieza estructural preservando conducta y verificando tests/typecheck. |
| `doc-updater` | `worker` | `free` | `8` | Sincronizar `README.md`, comentarios y guías cortas (sin `shell`; autopromociona a `fast` si es extenso). |

* **Regla de cohesión:** usa `implementer` para implementar código de producción y actualizar los tests afectados dentro de un **único spawn** (no dividas código y tests del mismo slice en dos spawns).

## Tamaño de slice y reparto real (ahorro de tokens)
- **Slices de 2–3 archivos máximo por spawn:** código + su test en el mismo `implementer`. Evita mandar módulos completos de 8–10 archivos en un solo spawn (agota `max_steps` y obliga al orquestador a rehacer el trabajo).
- **Reparto por capacidad:**
  - **`free` (`opencode/iceman-free`, $0):** slices muy acotados de 1–2 archivos (DTOs, helpers puros, docs).
  - **`fast` (`deepseek-v4.1-flash` / `qwen3.8-flash` / `hy4-flash` / `glm-5.3-flash`):** slices de módulo con `shell` y tests.
- **Evita `test-writer` y `refactorer` separados** salvo casos puntuales muy acotados (absorbe los tests dentro de `implementer`).

## Enrutamiento inteligente, watchdog y continuación
El plugin opera por defecto en modo `auto` (`OPENCODE_BRIDGE_PROFILE=auto`, con override opcional `free` o `go`):
- **Selección inteligente híbrida (`free+go`):** cuando omites `tier`, el bridge evalúa el especialista (incluido cualquier agente personalizado), señales de extensión/complejidad de la tarea, presión reciente sobre `free` y telemetría histórica `(agent, model)` para elegir tier y modelo (sin sesgo fijo a `flash-free`). Ante `429`, `ttft_timeout`, `idle_stall` o bucle repetitivo, escala automáticamente (`free → fast → reasoning`) y conserva el progreso mediante auto-handoff interno.
- **Overrides puntuales de `tier`:** si pasas `tier` explícito actúa como piso mínimo (puede escalar si agota cuota); usa `tier: "free"` solo si deseas iniciar en capa gratuita y `"reasoning"` para depuración compleja.
- **Selección explícita de `model`:** opcionalmente puedes pasar `model` en `spawn_opencode_agent` (ej. `model: "opencode-go/deepseek-v4.1-flash"` o `"deepseek-v4.1-flash"`) para priorizar ese modelo exacto en el primer intento, manteniendo el resto del tier como fallback ante `429` o geo-bloqueo.
- **Watchdog por actividad (techo `600s`):** el bridge ya no corta sesiones vivas a los `120s`; vigila arranque TTFT (`40s`), inactividad (`60s`, extendida a `120s` en `shell`/tools) y bucles (`3` repeticiones). Durante la ejecución, `get_agent_result` expone `progress` en vivo (`steps`, `elapsed_sec`, `idle_sec`, `last_event`, `active_tool`).

## Reglas obligatorias de uso
1. Pasa siempre `repo_path` con la ruta absoluta de la raíz del workspace actual al llamar a `spawn_opencode_agent`.
2. Para listar los agentes disponibles (incluidos overrides y personalizados `project`/`global`) sin cargar toda la matriz de modelos, llama `get_model_matrix(repo_path=..., view="agents")`. Usa `view: "full"` (default) solo cuando necesites cascadas, cooldowns o telemetría multi-día por especialista (`telemetry_by_agent`). Tras cambios de configuración o watchdog, puedes limpiar historial viejo con `get_model_matrix(reset_telemetry: true)`.
3. Flujo obligatorio: `spawn_opencode_agent(agent=..., task=..., repo_path=...)` → sondear con `get_agent_result(job_id, wait_sec=60)` → revisar `diff_stat`, `stdout_summary`, `stop_reason` y `usage` → `apply_agent_changes(job_id)`.
4. **Pauta de sondeo (long-poll):** llama `get_agent_result(job_id, wait_sec: 60)` (1–2 consultas por job) en lugar de sondear en bucle rápido para ahorrar turnos y contexto en el hilo principal.
5. **Manejo de cierres parciales (`max_steps`, `idle_stall`, `loop_detected`, `hard_timeout`):** si un job se detiene con `can_resume: true`, `subagent_memory` omite el auto-guardado para no persistir salidas truncadas. Puedes continuar desde el progreso exacto llamando `spawn_opencode_agent(resume_from_job_id=job_id, task=..., repo_path=...)`, o inspeccionar `diff_preview` (`include_diff: true`) y aplicar explícitamente con `apply_agent_changes(job_id, allow_partial: true)` (obligatorio para todo parche parcial).
6. Usa `subagent_memory` (`save` / `search` / `clear`) para compartir decisiones tácticas entre subagentes del mismo repo sin gastar tokens MCP dentro de ellos; pasa `context_topic` en `spawn_opencode_agent` cuando quieras priorizar un tema.
7. Nunca llames a `apply_agent_changes` sin inspeccionar antes `diff_stat` y `diff_preview` (`get_agent_result(job_id, wait_sec: 60, include_diff: true)`) y confirmar que el resultado coincide con lo pedido.

## Frontera con `/swarm` y `/teamwork`
- **Fan-out independiente** (varios archivos o módulos sin debate entre agentes): usa `opencode-mcp-bridge` directo en paralelo (con `wait_sec: 30`) o `run_workflow`; no envuelvas OpenCode dentro de workers de `/swarm` solo para sondear.
- **Trabajo colaborativo con `@verifier` (`/swarm`):** usa workers nativos de Antigravity y recurre a `opencode-mcp-bridge` solo puntualmente para volumen pesado, pasando como `repo_path` el directorio del worktree propio del worker.
- **Proyectos largos (`/teamwork`):** solo compatible en modo de integridad `development` (default) y tras inicializar `git init` + primer commit en la carpeta del proyecto; el Auditor nunca debe delegar su verificación a OpenCode.
