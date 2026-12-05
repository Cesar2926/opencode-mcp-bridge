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

## Herramientas MCP

| Herramienta | Parámetros clave | Descripción |
| :--- | :--- | :--- |
| `spawn_opencode_agent` | `task`, `tier?` (`free` \| `fast` \| `reasoning`), `mode?` (`readonly` \| `worker`), `timeout_sec?` (`10..180`), `repo_path?`, `context_topic?`, `use_memory?` | Crea un `git worktree` temporal, inyecta contexto táctico si aplica y lanza el subagente en segundo plano; retorna `job_id` inmediato. |
| `get_agent_result` | `job_id` | Devuelve `status`, `model`, `stdout_summary` (≤4000 chars), `diff_stat`, `has_patch` y `applied`. |
| `apply_agent_changes` | `job_id` | Valida con `git apply --check`, aplica el parche sobre el repo del job y elimina el `.patch` temporal. |
| `get_model_matrix` | `refresh?` (`boolean`) | Devuelve cascadas eficientes por perfil, variables generadas, cooldowns activos y la matriz de decisión. |
| `subagent_memory` | `action` (`save` \| `search` \| `clear`), `repo_path?`, `topic?`, `content?`, `query?`, `limit?` | Memoria táctica compartida por repo en `bun:sqlite` FTS5 (`.cache/memory.db`) sin añadir esquemas MCP al subagente. |

## Variables de entorno opcionales

| Variable | Uso |
| :--- | :--- |
| `OPENCODE_BRIDGE_PROFILE` | Perfil de modelos: `"free"` por defecto (todos los tiers usan `opencode/*-free` vía CLI oficial `opencode run --standalone`, sin requerir Go) o `"go"` (activa `opencode-go/*` vía CLI oficial en `fast` y `reasoning`, manteniendo `tier: "free"` operativo). |
| `OPENCODE_BRIDGE_MAX_CONCURRENT_JOBS` | Límite máximo de subagentes CLI ejecutándose en paralelo (entero `>= 1`, por defecto `3`). |
| `OPENCODE_BRIDGE_CATALOG_TTL_HOURS` | Intervalo de refresco automático del catálogo local (horas, por defecto `6`). |
| `OPENCODE_BRIDGE_ALLOW_CONTRIBUTOR` | `1` / `true` para incluir modelos `*-contributor*` en la selección automática (excluidos por defecto). |
| `REPO_PATH` | Repositorio destino por defecto cuando no se envía `repo_path`. |
| `OPENCODE_API_KEY` | Token opcional si no usas credenciales guardadas en `opencode auth`. |
| `OPENCODE_BRIDGE_FREE_MODELS` | Lista CSV ordenada de modelos para el tier `free` (prioridad sobre el perfil). |
| `OPENCODE_BRIDGE_FAST_MODELS` | Lista CSV ordenada de modelos para el tier `fast` (prioridad sobre el perfil). |
| `OPENCODE_BRIDGE_REASONING_MODELS` | Lista CSV ordenada de modelos para el tier `reasoning` (prioridad sobre el perfil). |

### Activar modelos de OpenCode Go

Cuando actives o renueves tu suscripción de **OpenCode Go** en `opencode auth`, puedes cambiar el plugin de `free` a los modelos Go de dos formas (en 1 paso):

1. **Variable de entorno del sistema:** define `OPENCODE_BRIDGE_PROFILE=go` antes de iniciar Antigravity.
2. **En `mcp_config.json` del plugin:** añade un bloque `"env"` al servidor `opencode-mcp-bridge`:
   ```json
   "env": {
     "OPENCODE_BRIDGE_PROFILE": "go"
   }
   ```

## Verificación y catálogo de modelos

El servidor refresca de forma perezosa (TTL 6 h) la lista local de `opencode models` cruzada con `models.opencode.ai` (y fallback heurístico sin red), escribiendo `.cache/catalog.json`, `.cache/models.env`, `.cache/model-matrix.md` y `.cache/memory.db` (o bajo `$PLUGIN_DATA` si está definido). Los overrides `OPENCODE_BRIDGE_*_MODELS` siempre tienen prioridad sobre el catálogo generado.

```bash
bun run sync-models
bun run typecheck
bun test
bun run smoke
```

> **Advertencia:** `bun run smoke` ejecuta consultas reales en modo `readonly` contra los 3 tiers (`free`, `fast`, `reasoning`), 2 jobs en paralelo y una prueba de bloqueo de permisos usando las credenciales locales de `opencode auth`, por lo que **consume cuota real** de OpenCode (o OpenCode Go si `OPENCODE_BRIDGE_PROFILE=go`).
