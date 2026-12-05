# Enrutamiento de tareas con OpenCode MCP Bridge

Usa las herramientas de `opencode-mcp-bridge` para delegar tareas acotadas en worktrees aislados sin bloquear ni saturar el contexto del orquestador.

## Qué NO delegar (hacer directo en Hydrogen / Argon)
- Decisiones de arquitectura, diseño de contratos o especificaciones.
- Refactors multiarchivo complejos.
- Seguridad, autenticación, manejo de datos sensibles o migraciones de esquema.
- Cambios pequeños o triviales (<~20 líneas en un solo archivo).

## Selección de tier y modo en OpenCode
Todos los tiers operan por defecto con el perfil `free` (sin requerir OpenCode Go) y escalan automáticamente a `opencode-go/*` cuando `OPENCODE_BRIDGE_PROFILE=go`:
- `tier: "free"`, `mode: "readonly"`: lectura, resúmenes de módulos y análisis de código sin mutar archivos.
- `tier: "free"` o `"fast"`, `mode: "worker"`: ediciones mecánicas acotadas respaldadas por tests automáticos.
- `tier: "fast"`, `mode: "worker"`: implementación acotada dentro de un slice vertical con verificación.
- `tier: "reasoning"`, `mode: "readonly" | "worker"`: depuración no trivial o reintento cuando `fast` falló, antes de escalar a Hydrogen/Argon.

## Reglas obligatorias de uso
1. Pasa siempre `repo_path` con la ruta absoluta de la raíz del workspace actual al llamar a `spawn_opencode_agent`.
2. Flujo obligatorio: `spawn_opencode_agent` → sondear con `get_agent_result(job_id)` → revisar `diff_stat` y `stdout_summary` → `apply_agent_changes(job_id)`.
3. **Pauta de sondeo:** espera ~10–15 s entre llamadas a `get_agent_result(job_id)` (o aprovecha el intervalo para trabajo independiente en paralelo) en lugar de sondear en bucle rápido.
4. Si necesitas ver costos, cascadas activas o cooldowns en curso, consulta `get_model_matrix` (usa `refresh: true` solo si cambiaste modelos o suscripción).
5. Usa `subagent_memory` (`save` / `search` / `clear`) para compartir decisiones tácticas entre subagentes del mismo repo sin gastar tokens MCP dentro de ellos; pasa `context_topic` en `spawn_opencode_agent` si quieres priorizar un tema.
6. Nunca llames a `apply_agent_changes` sin inspeccionar antes `diff_stat` y confirmar que el resultado coincide con lo pedido.
