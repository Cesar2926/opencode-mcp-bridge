# opencode-mcp-bridge

Plugin nativo de Antigravity con servidor MCP (`stdio`, Bun/TypeScript) para delegar tareas acotadas de forma asíncrona a subagentes OpenCode dentro de `git worktree` temporales aislados.

## Requisitos

- [Bun](https://bun.sh/) `>= 1.4`
- `git` en `PATH`
- [OpenCode](https://opencode.ai/) `v2.0.10` autenticado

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

Cada worktree temporal hereda `HEAD`, cambios trackeados locales (`git stash create`) y archivos *untracked* seguros no ignorados (≤ 2 MiB, máx. 100 archivos, excluyendo `.env*`, `*.key` y `*.pem`) fijados sobre un commit detached efímero dentro del worktree. Los perfiles de [opencode.json](opencode.json) operan bajo política *default-deny* (`"*": "deny"`), habilitando únicamente las herramientas permitidas para `readonly` o `worker`.

## Herramientas MCP

| Herramienta | Parámetros clave | Descripción |
| :--- | :--- | :--- |
| `spawn_opencode_agent` | `task`, `tier?` (`free` \| `fast` \| `reasoning`), `mode?` (`readonly` \| `worker`), `timeout_sec?` (`10..180`, ampliable hasta `600` con `OPENCODE_BRIDGE_MAX_TIMEOUT_SEC`), `repo_path?`, `context_topic?`, `use_memory?`, `require_zdr?`, `exclude_family?` | Crea un `git worktree` temporal, inyecta contexto táctico si aplica, filtra por ZDR/familia y lanza el subagente en segundo plano; retorna `job_id` inmediato. |
| `get_agent_result` | `job_id`, `wait_sec?` (`0..60`), `include_diff?` (`boolean`) | Devuelve `status`, `model`, `stdout_summary` (≤4000 chars), `diff_stat`, `diff_preview?` (≤8000 chars si `include_diff: true`), `has_patch` y `applied`; con `wait_sec > 0` espera al finalizar o vencer el intervalo (long-poll). |
| `apply_agent_changes` | `job_id` | Valida con `git apply --check`, aplica el parche sobre el repo del job y elimina el `.patch` temporal. |
| `get_model_matrix` | `refresh?` (`boolean`) | Devuelve cascadas eficientes por perfil, variables generadas, cooldowns activos, telemetría local (`telemetry`: salud y latencia por modelo) y la matriz de decisión. |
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

El servidor refresca de forma perezosa (TTL 6 h) la lista local de `opencode models` cruzada con `models.opencode.ai` (y fallback heurístico sin red), escribiendo `.cache/catalog.json`, `.cache/models.env`, `.cache/model-matrix.md`, `.cache/memory.db` y `.cache/telemetry.db` (o bajo `$PLUGIN_DATA` si está definido). Los overrides `OPENCODE_BRIDGE_*_MODELS` siempre tienen prioridad sobre el catálogo generado, y `ModelTelemetryStore` reordena dinámicamente los modelos degradados al final de la cascada usando una ventana deslizante de 24 h (cap de 500 registros).

```bash
bun run sync-models
bun run typecheck
bun test
bun run smoke
```

> **Advertencia:** `bun run smoke` ejecuta consultas reales en modo `readonly` contra los 3 tiers (`free`, `fast`, `reasoning`), 2 jobs en paralelo y una prueba de bloqueo de permisos usando las credenciales locales de `opencode auth`, por lo que **consume cuota real** de OpenCode (o OpenCode Go si `OPENCODE_BRIDGE_PROFILE=go`).
