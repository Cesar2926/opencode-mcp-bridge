# opencode-mcp-bridge

Plugin nativo de Antigravity con servidor MCP (`stdio`, Bun/TypeScript) para delegar tareas acotadas de forma asíncrona a subagentes OpenCode dentro de `git worktree` temporales aislados.

## Requisitos

- [Bun](https://bun.sh/) `>= 1.4`
- `git` en `PATH`
- [OpenCode](https://opencode.ai/) `v2.0.10` autenticado

## Instalación

```bash
git clone <URL_DEL_REPO> OpenCodeSubAgent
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

Si clonaste el repositorio en otra carpeta (por ejemplo `~/Projects/OpenCodeSubAgent`), decláralo en `~/.gemini/config/plugins.json`. El cargador escanea **un solo nivel** bajo `path`, por lo que `path` debe apuntar a la carpeta **padre** e `include_only` al nombre exacto de la carpeta clonada:

```json
{
  "entries": [
    {
      "path": "~/Projects",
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
| `spawn_opencode_agent` | `task`, `tier?` (`free` \| `fast` \| `reasoning`), `mode?` (`readonly` \| `worker`), `timeout_sec?` (`10..180`), `repo_path?` | Crea un `git worktree` temporal y lanza el subagente en segundo plano; retorna `job_id` inmediato. |
| `get_agent_result` | `job_id` | Devuelve `status`, `model`, `stdout_summary` (≤4000 chars), `diff_stat`, `has_patch` y `applied`. |
| `apply_agent_changes` | `job_id` | Valida con `git apply --check`, aplica el parche sobre el repo del job y elimina el `.patch` temporal. |

## Variables de entorno opcionales

| Variable | Uso |
| :--- | :--- |
| `REPO_PATH` | Repositorio destino por defecto cuando no se envía `repo_path`. |
| `OPENCODE_API_KEY` | Token opcional si no usas credenciales guardadas en `opencode auth`. |
| `OPENCODE_BRIDGE_FREE_MODELS` | Lista CSV ordenada de modelos para el tier `free`. |
| `OPENCODE_BRIDGE_FAST_MODELS` | Lista CSV ordenada de modelos para el tier `fast`. |
| `OPENCODE_BRIDGE_REASONING_MODELS` | Lista CSV ordenada de modelos para el tier `reasoning`. |

## Verificación

```bash
bun run typecheck
bun test
```

> Nota: la implementación real de `SdkSessionExecutor` (`@opencode/sdk`) y el comando `bun run smoke` pertenecen al slice S2.
