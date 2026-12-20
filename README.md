# opencode-mcp-bridge

Plugin nativo de Antigravity con servidor MCP (`stdio`, Bun/TypeScript) para delegar tareas acotadas de forma asíncrona a subagentes OpenCode dentro de `git worktree` temporales aislados.

## Requisitos

- [Bun](https://bun.sh/) `>= 1.4`
- `git` en `PATH`
- [OpenCode](https://opencode.ai/) `>= v2.5.0` autenticado

## Instalación y registro en Antigravity

### Opción recomendada: Instalación directa desde GitHub (`agy plugin install`)

El repositorio incluye el servidor MCP precompilado en `dist/opencode_bridge.js` (`bun run build`), por lo que los usuarios finales **no necesitan** clonar manualmente ni ejecutar `bun install` / `node_modules/`:

```bash
agy plugin install https://github.com/Cesar2926/opencode-mcp-bridge
```

Verifica tus credenciales guardadas de OpenCode y OpenCode Go:

```bash
opencode auth list
```

> Si solo cuentas con la capa gratuita (`opencode/*-free`) u otros modelos autenticados, configura las variables `OPENCODE_BRIDGE_*_MODELS` (ver abajo) antes de iniciar Antigravity.

Para actualizar manualmente a la última versión desde GitHub:

```bash
agy plugin uninstall opencode-mcp-bridge
agy plugin install https://github.com/Cesar2926/opencode-mcp-bridge
```

### Desarrollo local (clon manual)

Si quieres modificar el código fuente o ejecutar tests:

```bash
git clone https://github.com/Cesar2926/opencode-mcp-bridge.git OpenCodeSubAgent
cd OpenCodeSubAgent
bun install
bun run build
```

#### Opción A: Clonar en el directorio global de plugins

Clona o mueve el repositorio directamente dentro de:

```text
~/.gemini/config/plugins/opencode-mcp-bridge/
```

#### Opción B: Registrar vía `~/.gemini/config/plugins.json`

Si clonaste el repositorio en otra carpeta (por ejemplo `C:/Users/<tu-usuario>/Projects/OpenCodeSubAgent`), decláralo en `~/.gemini/config/plugins.json` (UTF-8 sin BOM). El cargador escanea **un solo nivel** bajo `path`, por lo que `path` debe apuntar a la carpeta **padre** (en Windows usa ruta absoluta con `/` si `~/` no resuelve) e `include_only` al nombre exacto de la carpeta clonada:

```json
{
  "entries": [
    {
      "path": "C:/Users/<tu-usuario>/Projects",
      "include_only": ["OpenCodeSubAgent"]
    }
  ]
}
```

## Uso portátil entre workspaces

No necesitas editar `mcp_config.json` por proyecto ni fijar `REPO_PATH` globalmente. Al invocar `spawn_opencode_agent`, pasa `repo_path` con la ruta del workspace (o cualquier subdirectorio dentro del repositorio Git); el puente valida y normaliza la raíz con `git rev-parse --show-toplevel`, y solo usa `process.env.REPO_PATH` como fallback.

Cada worktree temporal hereda `HEAD`, cambios trackeados locales (`git stash create`) y archivos *untracked* seguros no ignorados (≤ 2 MiB, máx. 100 archivos, excluyendo `.env*`, `*.key` y `*.pem` salvo `**/.env.example`) fijados sobre un commit detached efímero dentro del worktree.

Para cada job, el puente compila una configuración temporal de OpenCode v2.5.0 en 3 capas (*last-match-wins*): cierre base inicial (`*: deny`), permisos base del modo + reglas del especialista, y un *hard floor* final común que deniega lectura/grep de secretos (permitiendo `**/.env.example`), deshabilita `external_directory`/`question`/`subagent`, deniega `edit` en `readonly` y bloquea comandos destructivos/remotos en todo perfil con `shell`.

## Catálogo de especialistas y personalización (`Proyecto > Global > Built-in`)

| Especialista (`agent`) | `mode` | `tier` default | `max_steps` | Permisos clave | Propósito |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `scout` | `readonly` | `free` | `8` | `read`, `glob`, `grep`, `list` (sin `shell`) | Localiza símbolos, rutas y dependencias breves (autopromociona a `fast` si es extenso). |
| `bug-hunter` | `readonly` | `reasoning` | `10` | `read`/`glob`/`grep`/`list` + `git diff*`, `git log*` | Diagnóstico de causa raíz desde logs e historial. |
| `reviewer` | `readonly` | `fast` | `8` | `read`/`glob`/`grep`/`list` + `git diff*`/`status*`/`log*` | Auditoría inicial de un diff ordenada por severidad. |
| `implementer` | `worker` | `fast` | `15` | `edit` + `shell` (bajo *hard floor*) | Implementa cambios acotados y sus tests en un spawn. |
| `test-writer` | `worker` | `fast` | `12` | `edit` + `shell` (bajo *hard floor*) | Escribe o repara suites independientes. |
| `refactorer` | `worker` | `fast` | `12` | `edit` + `shell` (bajo *hard floor*) | Limpieza estructural verificando typecheck/tests. |
| `doc-updater` | `worker` | `free` | `8` | `edit` (sin `shell`) | Sincroniza documentación corta con el código (autopromociona a `fast` si es extenso). |

Puedes sobrescribir o añadir especialistas propios colocando archivos `*.md` (frontmatter YAML + prompt) con precedencia `<repo>/.opencode/agents/` > `~/.opencode/agents/` > built-ins (`agents/`). Además de `name`, `description`, `mode`, `tier`, `max_steps` y `permissions`, puedes declarar campos opcionales de enrutamiento (`tags`, `preferred_models`, `exclude_family`, `allow_escalation`, `idle_timeout_sec`). Al usar `agent: "auto"` (o consultar `get_model_matrix(view="agents")`), el puente prioriza los agentes personalizados (`project` > `global` > `builtin`). Consulta [skills/import-agents/SKILL.md](skills/import-agents/SKILL.md) si deseas migrar agentes previos de `.gemini/` o `.claude/` bajo revisión manual.

```markdown
---
name: sql-auditor
description: Audita consultas SQL y migraciones en solo lectura.
mode: readonly
tier: fast
max_steps: 8
tags: [sql, database, migrations, audit]
preferred_models: [opencode-go/glm-5.3-flash]
---
Revisa únicamente consultas SQL e índices. No edites archivos.
```

## Herramientas MCP

| Herramienta | Parámetros clave | Descripción |
| :--- | :--- | :--- |
| `spawn_opencode_agent` | `task`, `agent?` (nombre, `'auto'` o legacy por modo), `tier?` (`free` \| `fast` \| `reasoning`), `mode?` (`readonly` \| `worker`), `max_steps?` (`1..30`), `timeout_sec?` (`10..600`, ampliable hasta `1800` con `OPENCODE_BRIDGE_MAX_TIMEOUT_SEC`), `repo_path?`, `context_topic?`, `use_memory?`, `require_zdr?`, `exclude_family?`, `resume_from_job_id?` | Resuelve el especialista (incluyendo `agent: "auto"` con prioridad `project > global > builtin`), aplica enrutamiento inteligente híbrido (`free+go`), re-siembra parche previo si se pasa `resume_from_job_id` y lanza el subagente con watchdog multi-señal. |
| `get_agent_result` | `job_id`, `wait_sec?` (`0..60`), `include_diff?` (`boolean`) | Devuelve `status` (`running` \| `done` \| `max_steps` \| `failed` \| `rate_limited`), `stop_reason`, `progress` en vivo mientras corre, `routing`, `agent`, `agent_source`, `model`, `usage` (intento final), `usage_total` (suma de todos los intentos), `orchestrator` (overhead del orquestador en tokens estimados), `stdout_summary` (≤4000 chars), `diff_stat`, `diff_preview?`, `has_patch`, `applied` y `can_resume`. |
| `apply_agent_changes` | `job_id`, `allow_partial?` (`boolean`) | Valida con `git apply --check` y aplica el parche sobre el repo del job (`done`; cualquier parche parcial como `max_steps`, `idle_stall`, `loop_detected` o `hard_timeout` exige `allow_partial: true`). |
| `get_model_matrix` | `repo_path?`, `view?` (`full` \| `agents`), `refresh?` (`boolean`) | Con `view: "agents"` devuelve únicamente la lista compacta de especialistas ordenada por `project > global > builtin` y `warnings[]` (sin cargar el catálogo); con `view: "full"` incluye además cascadas, cooldowns, salud (`telemetry`) y agregados por agente (`telemetry_by_agent`, ventana 7 días). |
| `subagent_memory` | `action` (`save` \| `search` \| `clear`), `repo_path?`, `topic?`, `content?`, `query?`, `limit?` | Memoria táctica compartida por repo en `bun:sqlite` FTS5 (`.cache/memory.db`) sin añadir esquemas MCP al subagente. |

## Variables de entorno opcionales

| Variable | Uso |
| :--- | :--- |
| `OPENCODE_BRIDGE_PROFILE` | Modo del perfil: `"auto"` por defecto (espera inicialización del catálogo al primer job para evitar caer a `free`, detecta `free` vs `free+go` y degrada en caliente a `free` ante `401`/`403`), `"free"` o `"go"`. |
| `OPENCODE_BRIDGE_MAX_CONCURRENT_JOBS` | Límite máximo de subagentes CLI ejecutándose en paralelo (entero `>= 1`, por defecto `3`). |
| `OPENCODE_BRIDGE_MAX_TIMEOUT_SEC` | Techo máximo de seguridad de `timeout_sec` en `spawn_opencode_agent` (entero `10..1800`; por defecto `600`). |
| `OPENCODE_BRIDGE_TTFT_TIMEOUT_SEC` | Timeout de arranque hasta el primer evento NDJSON del modelo (entero `5..300`; por defecto `40`). Si expira, hace fallback automático. |
| `OPENCODE_BRIDGE_IDLE_TIMEOUT_SEC` | Timeout de inactividad entre eventos NDJSON (entero `10..600`; por defecto `60`). |
| `OPENCODE_BRIDGE_TOOL_IDLE_TIMEOUT_SEC` | Timeout de inactividad extendido mientras corre una herramienta/shell (entero `15..900`; por defecto `120`). |
| `OPENCODE_BRIDGE_LOOP_THRESHOLD` | Repeticiones consecutivas idénticas (tool, error o `length`) antes de cortar un bucle y escalar/handoff (entero `2..10`; por defecto `3`). |
| `OPENCODE_BRIDGE_FREE_BURST_LIMIT` | Lanzamientos `free` en la ventana deslizante tras los cuales el router promociona automáticamente a `fast` (entero `1..20`; por defecto `3`). |
| `OPENCODE_BRIDGE_FREE_BURST_WINDOW_SEC` | Ventana deslizante del detector de ráfagas `free` (entero `60..3600` segundos; por defecto `600`). |
| `OPENCODE_BRIDGE_ALLOW_REASONING_ESCALATION` | `true` por defecto; pon `false` para limitar el escalado automático hasta `fast` sin subir a `reasoning`. |
| `OPENCODE_BRIDGE_CATALOG_TTL_HOURS` | Intervalo de refresco automático del catálogo local (horas, por defecto `6`). |
| `OPENCODE_BRIDGE_ALLOW_CONTRIBUTOR` | `1` / `true` para incluir modelos `*-contributor*` y modelos con `training: true` en la selección automática (excluidos por defecto). |
| `OPENCODE_BRIDGE_REQUIRE_ZDR` | `1` / `true` para exigir Zero Data Retention (`zdr: true`, modo *fail-closed*) en la selección automática y al ejecutar jobs. |
| `OPENCODE_BRIDGE_EXCLUDE_MODELS` | Lista CSV de modelos (`provider/id` o `id`) excluidos del catálogo y de la ejecución de jobs. |
| `REPO_PATH` | Repositorio destino por defecto cuando no se envía `repo_path`. |
| `OPENCODE_API_KEY` | Token opcional si no usas credenciales guardadas en `opencode auth`. |
| `OPENCODE_BRIDGE_FREE_MODELS` | Lista CSV ordenada de modelos para el tier `free` (prioridad sobre el perfil). |
| `OPENCODE_BRIDGE_FAST_MODELS` | Lista CSV ordenada de modelos para el tier `fast` (prioridad sobre el perfil). |
| `OPENCODE_BRIDGE_REASONING_MODELS` | Lista CSV ordenada de modelos para el tier `reasoning` (prioridad sobre el perfil). |

### Autodetección `free` vs `free+go` y overrides

Por defecto (`OPENCODE_BRIDGE_PROFILE=auto`), el catálogo comprueba si existen modelos `opencode-go/*` en `opencode models` y ejecuta una sola sonda ligera cacheada por TTL (6 h). Según el resultado fija automáticamente `OPENCODE_BRIDGE_DETECTED_ACCESS` (`free` o `free+go`), `OPENCODE_BRIDGE_ACTIVE_PROFILE` (`free` o `go`), las cascadas en `.cache/models.env` y la tabla completa de modelos en `.cache/model-matrix.md`.

Si un job en modo `auto` recibe `401`/`403` de suscripción en un modelo Go, `BridgeService` degrada ese job y el catálogo efectivo a `free` en caliente sin perder el trabajo.

Para forzar un perfil manualmente (por ejemplo al activar o depurar **OpenCode Go**), define `OPENCODE_BRIDGE_PROFILE=go` (o `free`) en el entorno o en el bloque `"env"` de `mcp_config.json`:

```json
"env": {
  "OPENCODE_BRIDGE_PROFILE": "go"
}
```

## Verificación y catálogo de modelos

El servidor refresca de forma perezosa (TTL 6 h) la lista local de `opencode models` cruzada con `models.opencode.ai` (y fallback heurístico sin red), escribiendo `.cache/catalog.json`, `.cache/models.env`, `.cache/model-matrix.md`, `.cache/memory.db` y `.cache/telemetry.db` (o bajo `$PLUGIN_DATA` si está definido). Los overrides `OPENCODE_BRIDGE_*_MODELS` siempre tienen prioridad sobre el catálogo generado; `ModelTelemetryStore` mantiene `model_runs` (24 h / 500 registros) para reordenar modelos degradados sin contaminarse por cortes `max_steps`, y agrega consumo diario por especialista y modelo en `agent_daily_stats` (UTC, retención de 90 días, consulta por defecto de 7 días).

```bash
bun run sync-models
bun run typecheck
bun run build
bun test
bun run smoke
```

> **Advertencia:** `bun run smoke` ejecuta consultas reales contra los 3 tiers (`free`, `fast`, `reasoning`), el especialista `scout`, 2 jobs en paralelo, una prueba de bloqueo de permisos y un job `worker` E2E reportando `usage` usando las credenciales locales de `opencode auth`, por lo que **consume cuota real** de OpenCode (o OpenCode Go si `OPENCODE_BRIDGE_PROFILE=go`).
