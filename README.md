# opencode-mcp-bridge

Plugin nativo de Antigravity con servidor MCP (`stdio`, Bun/TypeScript) para delegar tareas acotadas de forma asíncrona a subagentes OpenCode dentro de `git worktree` temporales aislados.

## Requisitos

- [Bun](https://bun.sh/) `>= 1.4`
- `git` en `PATH`
- [OpenCode](https://opencode.ai/) `>= v2.5.0` autenticado

## Instalación

```bash
git clone https://github.com/Cesar2926/opencode-mcp-bridge.git OpenCodeSubAgent
cd OpenCodeSubAgent
bun install
```

Verifica tus credenciales guardadas de OpenCode y OpenCode Go:

```bash
opencode auth list
```

> Si solo cuentas con la capa gratuita (`opencode/*-free`) u otros modelos autenticados, configura las variables `OPENCODE_BRIDGE_*_MODELS` (ver abajo) antes de iniciar Antigravity.

## Registro como plugin en Antigravity

### Opción A: Clonar en el directorio global de plugins

Clona o mueve el repositorio directamente dentro de:

```text
~/.gemini/config/plugins/opencode-mcp-bridge/
```

Ejecuta `bun install` dentro de esa carpeta y Antigravity lo descubrirá automáticamente.

### Opción B: Registrar vía `~/.gemini/config/plugins.json`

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
| `scout` | `readonly` | `free` | `8` | `read`, `glob`, `grep`, `list` (sin `shell`) | Localiza símbolos, rutas y dependencias. |
| `bug-hunter` | `readonly` | `reasoning` | `10` | `read`/`glob`/`grep`/`list` + `git diff*`, `git log*` | Diagnóstico de causa raíz desde logs e historial. |
| `reviewer` | `readonly` | `free` | `8` | `read`/`glob`/`grep`/`list` + `git diff*`/`status*`/`log*` | Auditoría inicial de un diff ordenada por severidad. |
| `implementer` | `worker` | `fast` | `15` | `edit` + `shell` (bajo *hard floor*) | Implementa cambios acotados y sus tests en un spawn. |
| `test-writer` | `worker` | `fast` | `12` | `edit` + `shell` (bajo *hard floor*) | Escribe o repara suites independientes. |
| `refactorer` | `worker` | `free` | `12` | `edit` + `shell` (bajo *hard floor*) | Limpieza estructural verificando typecheck/tests. |
| `doc-updater` | `worker` | `free` | `8` | `edit` (sin `shell`) | Sincroniza documentación con el código actual. |

Puedes sobrescribir o añadir especialistas propios colocando archivos `*.md` (frontmatter YAML + prompt) con precedencia `<repo>/.opencode/agents/` > `~/.opencode/agents/` > built-ins (`agents/`). Consulta [skills/import-agents/SKILL.md](skills/import-agents/SKILL.md) si deseas migrar agentes previos de `.gemini/` o `.claude/` bajo revisión manual.

```markdown
---
name: sql-auditor
description: Audita consultas SQL y migraciones en solo lectura.
mode: readonly
tier: free
max_steps: 8
---
Revisa únicamente consultas SQL e índices. No edites archivos.
```

## Herramientas MCP

| Herramienta | Parámetros clave | Descripción |
| :--- | :--- | :--- |
| `spawn_opencode_agent` | `task`, `agent?`, `tier?` (`free` \| `fast` \| `reasoning`), `mode?` (`readonly` \| `worker`), `max_steps?` (`1..30`), `timeout_sec?` (`10..180`, ampliable hasta `600` con `OPENCODE_BRIDGE_MAX_TIMEOUT_SEC`), `repo_path?`, `context_topic?`, `use_memory?`, `require_zdr?`, `exclude_family?` | Resuelve el especialista (o alias legacy si omites `agent`), crea un `git worktree` temporal, inyecta contexto táctico si aplica y lanza el subagente con `--archived`; retorna `job_id`, `agent` y `max_steps`. |
| `get_agent_result` | `job_id`, `wait_sec?` (`0..60`), `include_diff?` (`boolean`) | Devuelve `status` (`running` \| `done` \| `max_steps` \| `failed` \| `rate_limited`), `agent`, `agent_source`, `model`, `usage` (`steps`, `max_steps`, tokens, `context_pct`, `cost_usd`), `stdout_summary` (≤4000 chars), `diff_stat`, `diff_preview?`, `has_patch` y `applied`. |
| `apply_agent_changes` | `job_id`, `allow_partial?` (`boolean`) | Valida con `git apply --check` y aplica el parche sobre el repo del job (`done`, o `max_steps` únicamente con `allow_partial: true`). |
| `get_model_matrix` | `repo_path?`, `view?` (`full` \| `agents`), `refresh?` (`boolean`) | Con `view: "agents"` devuelve únicamente la lista compacta de especialistas descubiertos y `warnings[]` (sin cargar el catálogo); con `view: "full"` incluye además cascadas, cooldowns, salud (`telemetry`) y agregados por agente (`telemetry_by_agent`, ventana 7 días). |
| `subagent_memory` | `action` (`save` \| `search` \| `clear`), `repo_path?`, `topic?`, `content?`, `query?`, `limit?` | Memoria táctica compartida por repo en `bun:sqlite` FTS5 (`.cache/memory.db`) sin añadir esquemas MCP al subagente. |

## Variables de entorno opcionales

| Variable | Uso |
| :--- | :--- |
| `OPENCODE_BRIDGE_PROFILE` | Modo del perfil: `"auto"` por defecto (detecta automáticamente `free` vs `free+go` verificando `opencode models` + sonda cacheada y degrada en caliente a `free` si Go devuelve `401`/`403`), `"free"` (fuerza solo `opencode/*-free`) o `"go"` (fuerza cascadas `opencode-go/*` sin sonda). |
| `OPENCODE_BRIDGE_MAX_CONCURRENT_JOBS` | Límite máximo de subagentes CLI ejecutándose en paralelo (entero `>= 1`, por defecto `3`). |
| `OPENCODE_BRIDGE_MAX_TIMEOUT_SEC` | Amplía el límite superior de `timeout_sec` en `spawn_opencode_agent` (entero `10..600`; por defecto `180`). |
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
bun test
bun run smoke
```

> **Advertencia:** `bun run smoke` ejecuta consultas reales contra los 3 tiers (`free`, `fast`, `reasoning`), el especialista `scout`, 2 jobs en paralelo, una prueba de bloqueo de permisos y un job `worker` E2E reportando `usage` usando las credenciales locales de `opencode auth`, por lo que **consume cuota real** de OpenCode (o OpenCode Go si `OPENCODE_BRIDGE_PROFILE=go`).
