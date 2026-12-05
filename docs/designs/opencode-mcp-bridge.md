# Servidor MCP Local de Delegación Asíncrona a OpenCode

*   **Author:** Cesar Ostos
*   **Status:** Proposed
*   **Date:** 2026-12-04

--------------------------------------------------------------------------------

## Overview

Este diseño define un servidor MCP local en TypeScript sobre Bun (`@modelcontextprotocol/sdk` con transporte `stdio`) que embebe OpenCode v2 en memoria mediante `@opencode/sdk`. Permite al orquestador de Antigravity delegar tareas acotadas de forma asíncrona a subagentes que operan dentro de `git worktree` temporales aislados, enrutar por `tier` (`free`, `fast`, `reasoning`) sobre modelos verificados de la capa gratuita de OpenCode y de la suscripción OpenCode Go, y devolver resultados compactos más un parche verificable en disco para su aplicación controlada sobre el repositorio principal.

## The Problem

En el flujo actual existen tres fricciones operativas al delegar tareas hacia OpenCode desde Antigravity:

1.  **Aislamiento limitado o inseguro:** El esquema previo por scripts (`delegar.sh` + `parche.sh`) ejecuta `opencode` fuera del repositorio, obligando a pasar cada archivo manualmente con `-f` y a reconstruir archivos completos desde texto en lugar de usar herramientas nativas de lectura/edición y `git diff`. Ejecutar OpenCode directamente sobre el working tree principal expone cambios no commiteados a corrupción, deja ediciones parciales cuando una tarea falla o excede el timeout y permite comandos destructivos si los permisos no se restringen de forma explícita.
2.  **Bloqueo síncrono y saturación de contexto:** Invocar agentes de forma bloqueante detiene al orquestador durante decenas de segundos o minutos. Devolver diffs completos o salidas extensas en la respuesta llena la ventana de contexto del orquestador con contenido que aún no se decidió aplicar.
3.  **Acoplamiento a CLI frágil y modelos volátiles:** Envolver `opencode run` como subproceso externo obliga a parsear texto de terminal para detectar límites de cuota (`429`) y a lidiar con permisos `"ask"` heredados de la configuración global (`~/.config/opencode/opencode.json`). Además, los modelos `opencode/*-free` cambian con frecuencia y alcanzan límites de tasa, mientras `opencode-go/*` separa modelos rápidos y de razonamiento.

La solución embebe OpenCode directamente mediante `@opencode/sdk` detrás de tres herramientas MCP, combinando control programático de agentes, permisos de sesión, eventos y cancelación (`AbortSignal`) con aislamiento determinista mediante `git worktree` y parches Git verificables.

## Goals

*   **Delegación asíncrona mediante 3 herramientas MCP:** Exponer exactamente `spawn_opencode_agent`, `get_agent_result` y `apply_agent_changes` sobre transporte `stdio` usando TypeScript/Bun (`@modelcontextprotocol/sdk`), devolviendo un `job_id` inmediato sin bloquear al orquestador.
*   **Integración nativa en proceso con `@opencode/sdk`:** Ejecutar los subagentes mediante un host embebido `OpenCode.create()` (sin puertos HTTP ni subprocesos `opencode run`), recibiendo respuestas y errores estructurados, cancelación mediante `AbortSignal` y liberación explícita de recursos (`close()`).
*   **Aislamiento de estado sucio y limpieza garantizada:** Sembrar cada `git worktree` temporal desde el estado actual del repo resuelto (`repo_path` o fallback `REPO_PATH`) mediante `git stash create` (o `HEAD` si no hay cambios rastreados), capturar archivos nuevos (*untracked*) con `git add -N .` antes de `git diff <base_ref>`, y garantizar en bloques `try/finally` el cierre del host embebido, `git worktree remove --force`, borrado de residuos en `%TEMP%` y `git worktree prune`.
*   **Control de contexto y aplicación atómica:** Guardar el parche en disco en un archivo temporal (devolviendo únicamente `git diff --stat` y un resumen truncado de la salida de texto de hasta 4000 caracteres) y aplicar sobre `REPO_PATH` solo tras validar con `git apply --check`, abortando sin corromper el working tree ante conflictos y eliminando el archivo de parche tras aplicarlo con éxito.
*   **Enrutamiento por `tier` y protección de cuota:** Mapear internamente `free`, `fast` y `reasoning` únicamente a modelos verificados de `opencode/*-free` y `opencode-go/*`, con un circuit breaker en memoria de 15 minutos ante señales o errores de `429`, `rate limit` o `quota` y reintento automático en el siguiente modelo del mismo tier.
*   **Mínimo privilegio y límites duros:** Definir los perfiles `subagent-readonly` (sin escritura, edición ni shell) y `subagent-worker` (con escritura/edición/shell y denegación explícita de `git push*`, `rm -rf*`, `external_directory` y operaciones destructivas) tanto en `opencode.json` como reforzados por reglas de sesión en `@opencode/sdk`; aplicar un timeout duro (120 s por defecto, 180 s máximo) e inyectar `REPO_PATH` y `OPENCODE_API_KEY` únicamente por variables de entorno.
*   **Entregables de configuración y validación reproducible:** Incluir `opencode.json`, snippet JSON de registro MCP para Antigravity, regla de enrutamiento para workspace rules, prueba real mínima en modo `readonly` contra el modelo principal de cada tier y suite automatizada con `bun test` usando mocks de `@opencode/sdk`.

## Non-Goals

*   **Reemplazar al orquestador en decisiones críticas:** La arquitectura, refactors multiarchivo complejos, cambios de seguridad/autenticación/migraciones y la revisión final siguen bajo responsabilidad de Antigravity (Hydrogen/Argon).
*   **Servidor MCP en Python o wrapper de CLI:** Tras evaluar `opencode.ai/docs/build/`, se descarta implementar el puente en Python (`FastMCP` + `pytest`) y lanzar subprocesos `opencode run`.
*   **Exposición en red o multiusuario:** No se implementará transporte HTTP/SSE, servidor remoto ni soporte multitenant; el servidor corre localmente por `stdio` en Windows 11.
*   **Persistencia de jobs entre reinicios:** El estado de los jobs y los tiempos de enfriamiento del circuit breaker viven únicamente en memoria del proceso.
*   **Automatización de Git de alto nivel:** El servidor no crea commits, no hace `git push`, no abre PRs ni resuelve conflictos de parches automáticamente.
*   **Uso de modelos Zen de pago o Mistral:** Los 43 modelos `opencode/*` sin sufijo `-free` y los 17 modelos `mistral/*` quedan fuera de las tablas de enrutamiento.

## Open Questions

*   **Archivos *untracked* ajenos a `opencode.json` en `REPO_PATH`:** `git stash create` captura únicamente cambios sobre archivos rastreados por Git. Los perfiles `subagent-readonly` y `subagent-worker` quedan garantizados por el plugin del SDK sin depender de `opencode.json` commiteado, pero otros archivos nuevos sin `git add` en `REPO_PATH` no estarán visibles dentro del worktree salvo que en el futuro se añada copia explícita.

## Critical User Journeys (CUJs)

### CUJ 1: Delegación de cambios en modo `worker` y aplicación controlada

*   **Given**: `REPO_PATH` apunta a un repositorio Git con cambios locales no commiteados sobre archivos rastreados, el servidor MCP en Bun/TypeScript está conectado por `stdio` y `@opencode/sdk` carga los perfiles restringidos.
*   **When**: El orquestador invoca `spawn_opencode_agent(task, tier="fast", mode="worker", timeout_sec=120)`, consulta `get_agent_result(job_id)` hasta recibir `status="done"`, inspecciona `git diff --stat` y la salida truncada, y llama a `apply_agent_changes(job_id)`.
*   **Then**: `spawn_opencode_agent` responde de inmediato con `job_id` y `status="running"`; el subagente trabaja en el worktree sembrado con `git stash create`; los archivos nuevos (*untracked*) se incluyen vía `git add -N .`; el host y el worktree se limpian al terminar la ejecución; y `apply_agent_changes` valida con `git apply --check`, aplica sobre `REPO_PATH` y elimina el archivo temporal del parche.

### CUJ 2: Consulta en modo `readonly` sobre capa gratuita

*   **Given**: El orquestador requiere lectura o resumen de código sin riesgo de mutación.
*   **When**: Invoca `spawn_opencode_agent(task, tier="free", mode="readonly")` y consulta `get_agent_result(job_id)`.
*   **Then**: La sesión corre bajo `subagent-readonly` con denegación efectiva de escritura, edición, shell y `external_directory`; no se genera archivo de parche; se devuelve el modelo utilizado y el resumen truncado a un máximo de 4000 caracteres; y el worktree temporal queda eliminado.

### CUJ 3: Circuit breaker por cuota agotada y fallback en el mismo tier

*   **Given**: El modelo principal del tier solicitado falla con error o señal de `429`, `rate limit` o `quota`.
*   **When**: El puente detecta la condición en el error estructurado o salida del turno.
*   **Then**: Marca ese modelo en enfriamiento durante 15 minutos en memoria y reintenta automáticamente con el siguiente modelo disponible del mismo tier; si todos los modelos del tier están en enfriamiento o devuelven error de cuota, el job finaliza con `status="rate_limited"`.

### CUJ 4: Recuperación ante timeout, error de ejecución o conflicto de parche

*   **Given**: Un subagente supera `timeout_sec` (máximo 180 s), lanza un error en `@opencode/sdk` o produce un parche incompatible porque `REPO_PATH` cambió antes de aplicarlo.
*   **When**: Vence el temporizador (`AbortSignal`) o el orquestador llama a `apply_agent_changes(job_id)`.
*   **Then**: Ante timeout o fallo, la ejecución se cancela, el host embebido se cierra y `try/finally` elimina el worktree, limpia `%TEMP%` y ejecuta `git worktree prune` sin dejar entradas en `git worktree list`. Ante conflicto en `git apply --check`, la operación aborta sin alterar `REPO_PATH` y reporta el error al orquestador.

## Technical Plan (Architecture)

### 1. Arquitectura general y flujo de datos

El servidor MCP corre como un único proceso local Bun (`stdio`) invocado por Antigravity. Cada tarea delegada crea un `git worktree` temporal en `%TEMP%` y un host embebido efímero `@opencode/sdk` con `OPENCODE_DB=:memory:` (verificado empíricamente con `opencode auth list`: mantiene acceso a las credenciales almacenadas de `OpenCode` y `OpenCode Go` sin tocar ni bloquear el `opencode.db` personal).

```text
Antigravity (Hydrogen / Argon)
   │  MCP over stdio (JSON-RPC)
   ▼
┌────────────────────────────────────────────────────────────────────┐
│  OpenCode MCP Bridge (Bun 1.4.2 + TypeScript)                      │
│                                                                    │
│  ┌──────────────────────┐   ┌───────────────────────────────────┐  │
│  │ MCP Tool Layer       │──▶│ JobStore (in-memory Map<id, Job>) │  │
│  │ - spawn_opencode_... │   └───────────────┬───────────────────┘  │
│  │ - get_agent_result   │                   │ async background run │
│  │ - apply_agent_changes│                   ▼                      │
│  └──────────────────────┘   ┌───────────────────────────────────┐  │
│                             │ TierRouter + CircuitBreaker       │  │
│                             │ (free | fast | reasoning, 15m CD) │  │
│                             └───────────────┬───────────────────┘  │
│                                             │                      │
│              ┌──────────────────────────────┼───────────────────┐  │
│              ▼                                                  ▼  │
│  ┌──────────────────────────────┐     ┌──────────────────────────┐ │
│  │ WorktreeManager (Git CLI)    │     │ SdkRunner (@opencode/sdk)│ │
│  │ - git stash create / HEAD    │     │ - OPENCODE_DB=:memory:   │ │
│  │ - git worktree add --detach  │────▶│ - OpenCode.create(plugin)│ │
│  │ - git add -N . & git diff    │     │ - session permissions    │ │
│  │ - git apply --check / apply  │     │ - wait + AbortSignal     │ │
│  │ - try/finally remove + prune │     │ - interrupt + close()    │ │
│  └──────────────┬───────────────┘     └──────────────────────────┘ │
└─────────────────┼──────────────────────────────────────────────────┘
                  │
       ┌──────────┴──────────┐
       ▼                     ▼
  REPO_PATH          %TEMP%\opencode-wt-<job_id>
                     %TEMP%\opencode-patch-<job_id>.patch
```

### 2. Componentes y contratos internos

#### A. Capa MCP (`@modelcontextprotocol/sdk`, transporte `stdio`)
Expone exactamente tres herramientas con validación estricta de entrada antes de crear jobs:
- `tier`: debe pertenecer a `{"free", "fast", "reasoning"}` (por defecto `"fast"`).
- `mode`: debe pertenecer a `{"readonly", "worker"}` (por defecto `"worker"`).
- `timeout_sec`: entero acotado a `[10, 180]` (por defecto `120`; valores `<= 0` o `> 180` se rechazan con error de validación).
- `task`: cadena no vacía.

#### B. `JobStore` (estado en memoria y ejecución en segundo plano)
Mantiene un `Map<string, JobRecord>` en memoria con identificadores `crypto.randomUUID()`:
- Estados posibles: `"running" | "done" | "failed" | "rate_limited"`.
- Campos almacenados: `job_id`, `status`, `tier`, `mode`, `model_used`, `stdout_summary` (truncado a 4000 caracteres), `stderr` (mensaje de error/diagnóstico si falló), `diff_stat`, `patch_path` (ruta interna al archivo `.patch` en `%TEMP%`, nunca expuesta como diff crudo en `get_agent_result`), `applied` (booleano para impedir doble aplicación) y marcas de tiempo (`started_at`, `finished_at`).
- `spawn_opencode_agent` registra el job en `"running"`, dispara la promesa de fondo (`void runJob(jobId)`) protegida por un `try/catch/finally` global para que ninguna excepción no capturada deje un job eternamente en `"running"`, y retorna de inmediato.

#### C. `TierRouter` y Circuit Breaker (modelos verificados en Fase 0)
El orquestador nunca pasa nombres de modelo. Las tablas usan únicamente identificadores reales devueltos por `opencode models`:

| Tier | Proveedor | Orden de cascada |
| :--- | :--- | :--- |
| `free` | Capa gratuita (`opencode/*-free`) | `opencode/deepseek-v4.1-flash-free` → `opencode/mimo-v2.6-flash-free` → `opencode/nemotron-3.5-lightning-free` → `opencode/hy4-flash-free` |
| `fast` | Suscripción `opencode-go/*` | `opencode-go/deepseek-v4.1-flash` → `opencode-go/glm-5.3-flash` → `opencode-go/qwen3.8-flash` → `opencode-go/mimo-v2.6-flash` |
| `reasoning` | Suscripción `opencode-go/*` | `opencode-go/deepseek-v4-pro` → `opencode-go/glm-5.4` → `opencode-go/kimi-k3.1-pro` → `opencode-go/qwen4-max` |

- **Enfriamiento (15 minutos):** un `Map<string, number>` almacena `cooldownUntil = Date.now() + 900_000` por cada modelo que falle con señales de cuota/tasa.
- **Detección de cuota:** insensible a mayúsculas sobre error estructurado del SDK, código HTTP o texto de salida buscando `429`, `rate limit`, `rate_limit`, `quota` o `too many requests`.
- **Reintento limpio dentro del mismo tier:** si un modelo falla por cuota durante un job `worker`, antes de pasar al siguiente candidato el puente resetea el worktree (`git reset --hard <base_ref>` y `git clean -fd`) para no arrastrar ediciones parciales del intento fallido. Si todos los modelos del tier están en enfriamiento o devuelven límite de cuota, el job termina en `status: "rate_limited"`.

#### D. `WorktreeManager` (aislamiento, parche y limpieza en Windows)
Todas las llamadas a `git` se ejecutan con `Bun.spawn` pasando argumentos como arreglo (sin interpolación de shell) para evitar inyección de comandos:
1. **Resolución y validación del repo destino por job:** no se exige `REPO_PATH` al iniciar el servidor. En cada `spawn_opencode_agent`, resuelve `repo_path ?? process.env.REPO_PATH` (error explícito si falta), valida `git -C <p> rev-parse --is-inside-work-tree === "true"` y normaliza la raíz con `path.resolve` sobre `git -C <p> rev-parse --show-toplevel`.
2. **Captura de estado sucio:** ejecuta `git stash create` en `REPO_PATH`. Si produce un SHA no vacío, `base_ref = <sha>`; en caso contrario, `base_ref = HEAD`.
3. **Creación del worktree:** genera `%TEMP%\opencode-wt-<job_id>` y ejecuta `git worktree add --detach <temp_dir> <base_ref>`.
4. **Generación del parche (solo `mode === "worker"`):** tras finalizar con éxito el agente, ejecuta dentro de `<temp_dir>`:
   - `git add -N .` para registrar archivos nuevos (*untracked*) como *intent-to-add*.
   - `git diff --binary <base_ref>` para capturar el parche completo (incluidos archivos nuevos).
   - `git diff --stat <base_ref>` para el resumen compacto.
   - Si el parche no está vacío, se guarda en `%TEMP%\opencode-patch-<job_id>.patch`.
5. **Aplicación controlada (`apply_agent_changes`):**
   - Valida que el `job_id` exista, esté en `status === "done"`, sea `mode === "worker"`, no haya sido aplicado antes y tenga archivo de parche en disco (si no hubo cambios, retorna éxito informativo sin invocar `git apply`).
   - Ejecuta `git apply --check <patch_path>` en `REPO_PATH`. Si falla, aborta sin modificar `REPO_PATH`, conserva el archivo de parche para diagnóstico y devuelve el error exacto de Git.
   - Si `--check` pasa, ejecuta `git apply <patch_path>`, elimina el archivo `.patch` temporal y marca `applied = true`.
6. **Limpieza garantizada (`try/finally`):**
   - Siempre ocurre **después** de `await opencode.close()` para garantizar que el watcher del SDK ya liberó los *handles* en Windows.
   - Ejecuta `git worktree remove --force <temp_dir>` con 3 reintentos y espera corta (100 ms, 300 ms, 600 ms) para absorber latencias de liberación de archivos en Windows.
   - Borra cualquier residuo de `<temp_dir>` con `fs.rm(..., { recursive: true, force: true })`.
   - Ejecuta `git worktree prune` en `REPO_PATH`.

#### E. `SdkRunner` (host embebido `@opencode/sdk`, permisos y timeout)
Encapsula la interacción con `@opencode/sdk` detrás de una interfaz inyectable `SessionExecutor` (que permite mockear el SDK limpiamente en `bun test`):
- **Aislamiento de base de datos y credenciales:** configura `OPENCODE_DB=":memory:"` para el host embebido. Conserva las credenciales almacenadas de `OpenCode` y `OpenCode Go` y respeta `OPENCODE_API_KEY` si está presente en el entorno (sin exigirla si ya hay autenticación local y sin escribirla jamás en logs).
- **Perfiles y refuerzo de permisos:** además de mantener `opencode.json` en el repositorio, el host se crea con un plugin inline (`Plugin.define`) que registra `subagent-readonly` y `subagent-worker` vía `ctx.agent.transform(...)`, y sobre cada sesión recién creada invoca `sessions.update({ sessionID, permissions })`. En OpenCode v2, las reglas a nivel de sesión se evalúan **después** de las reglas globales de `~/.config/opencode/opencode.json` con política *last matching rule wins*, garantizando que ningún `"ask"` o `"allow"` global anule el sandbox:
  - `subagent-readonly`: `deny` a `*:*`; `allow` únicamente a `read:*`, `glob:*`, `grep:*`; `deny` explícito a `write:*`, `edit:*`, `shell:*`, `external_directory:*`, `question:*`, `subagent:*` y archivos sensibles (`**/.env*`, `**/*.key`, `**/*.pem`).
  - `subagent-worker`: `allow` dentro del worktree; `deny` explícito a `external_directory:*`, `question:*`, `subagent:*`, lectura de secretos (`**/.env*`, `**/*.key`, `**/*.pem`) y patrones destructivos en `shell` (`git push*`, `rm -rf*`, `rm -fr*`, `Remove-Item*`, `del /s*`, `rmdir /s*`, `git reset --hard*`, `git clean*`, `ssh*`, `scp*`, `rsync*`, `sftp*`).
- **Guardia fail-closed de permisos:** si durante una sesión se emite una solicitud pendiente en `/api/session/{sessionID}/permission`, el runner la rechaza automáticamente (`permission.reply(..., { decision: "reject" })`) para que ninguna ejecución headless se bloquee esperando confirmación humana.
- **Ejecución y timeout duro:**
  1. Crea sesión con `sessions.create({ location: { directory: temp_dir } })`.
  2. Aplica permisos de sesión (`sessions.update`), agente (`sessions.switchAgent`) y modelo (`sessions.switchModel`).
  3. Envía el prompt (`sessions.prompt({ sessionID, text: task })`) y espera finalización con `experimental.session.wait({ sessionID }, { signal: AbortSignal.timeout(timeout_sec * 1000) })` (aislado en un adaptador para poder sustituirlo por suscripción a eventos `session.execution.*` si cambiara el endpoint experimental).
  4. Si salta `AbortError` (timeout): llama a `sessions.interrupt({ sessionID })`, cierra el host en `finally` (`await opencode.close()`) y marca el job como `failed` por timeout.
  5. Si termina normalmente: recupera la respuesta y posibles errores vía `sessions.message`, extrae texto del asistente truncado a 4000 caracteres y cierra sesión + host en `finally`.

### 3. Contratos exactos de las 3 herramientas MCP

1. **`spawn_opencode_agent(task: str, tier: str = "fast", mode: str = "worker", timeout_sec: int = 120, repo_path?: str) -> str`**
   - Retorna inmediatamente JSON:
     ```json
     {
       "job_id": "uuid",
       "status": "running",
       "tier": "fast",
       "mode": "worker",
       "repo_path": "C:\\ruta\\al\\repo"
     }
     ```
2. **`get_agent_result(job_id: str) -> str`**
   - Retorna JSON compacto:
     ```json
     {
       "job_id": "uuid",
       "status": "running | done | failed | rate_limited",
       "model": "opencode-go/deepseek-v4.1-flash",
       "stdout_summary": "... (máx. 4000 chars)",
       "stderr": "... (solo si falló o rate_limited)",
       "diff_stat": " src/foo.ts | 12 +++++++-----\n 1 file changed...",
       "has_patch": true,
       "applied": false
     }
     ```
3. **`apply_agent_changes(job_id: str) -> str`**
   - Retorna JSON:
     ```json
     {
       "job_id": "uuid",
       "applied": true,
       "message": "Parche aplicado limpiamente y archivo temporal eliminado."
     }
     ```
   - Ante conflicto en `git apply --check`:
     ```json
     {
       "job_id": "uuid",
       "applied": false,
       "error": "git apply --check falló: <detalle exacto sin modificar REPO_PATH>"
     }
     ```

### 4. Entregables de configuración y enrutamiento

- **`opencode.json`:** declara los perfiles `subagent-readonly` y `subagent-worker` con el esquema v2.0.10 (alineado con `permission` y `agent`) para documentación versionable del repo y uso consistente desde CLI si se invocara manualmente.
- **Snippet de registro MCP para Antigravity:** configura el comando `bun run <ruta>/tools/opencode_bridge.ts` con transporte `stdio`, inyectando `REPO_PATH` y `OPENCODE_API_KEY` exclusivamente en el bloque `env` (usando placeholders/variables del entorno local, nunca secretos escritos en archivos rastreados por Git).
- **Regla de enrutamiento para workspace rules:** bloque conciso en Markdown que define cuándo ejecutar directamente en Hydrogen/Argon (decisiones de arquitectura, refactors multiarchivo, seguridad, auth, datos, migraciones, cambios pequeños <~20 líneas) y cuándo delegar a OpenCode (`free` para lectura/resúmenes/análisis `readonly` y ediciones mecánicas con tests; `fast` para implementación acotada dentro de un slice con verificación; `reasoning` para depuración no trivial o tareas donde `fast` falló antes de escalar a Hydrogen/Argon).

## Alternatives Considered

### Alternative A: Servidor MCP en Python (`FastMCP`) envolviendo `opencode run --standalone` por subproceso

*   **Pros**: Usa la interfaz CLI de automatización estable (`/docs/cli/`), no depende de rutas HTTP marcadas como experimentales, requiere poco código de integración y garantiza la liberación completa de memoria y *handles* en Windows al terminar el subproceso.
*   **Cons**: Arranca un proceso `opencode.exe` + `serve --stdio` nuevo con recarga de plugins en cada llamada (~150–300 ms por tarea), requiere crear un virtualenv de Python adicional (`mcp` y `pytest` no están en el Python 3.15 global), obliga a detectar `429`/errores parseando salida de terminal y carece de control programático de permisos a nivel de sesión en tiempo de ejecución.
*   **Reason for Rejection**: Rejected by author: se priorizó una integración nativa más ligera en procesos y directamente alineada con el contrato tipado de OpenCode v2 mediante `@opencode/sdk` en TypeScript/Bun.

### Alternative B: Servidor MCP en Python (`FastMCP`) contra la HTTP API local de OpenCode v2

*   **Pros**: Mantiene Python/`pytest` como stack del servidor y elimina el arranque repetido del CLI por tarea cuando apunta al servicio local existente.
*   **Cons**: Consume directamente endpoints marcados como experimentales (`POST /api/experimental/session/{sessionID}/wait`, rutas de `Session` y `Permission`) sin tipos generados, generando riesgo de rupturas silenciosas en tiempo de ejecución; además, apuntar al servicio compartido en Windows (`http://127.0.0.1:49374`) mantiene watchers abiertos sobre los worktrees y provoca *file locking* al intentar eliminarlos.
*   **Reason for Rejection**: Rejected by author: menor compatibilidad frente a cambios de contrato de OpenCode v2 y riesgo directo de bloqueo de archivos en Windows.

### Alternative C: Host `@opencode/sdk` único compartido durante toda la vida del servidor MCP

*   **Pros**: Elimina el costo de inicialización por job (~150 ms), reduce el consumo de RAM bajo concurrencia y centraliza el acceso al almacenamiento en un único host.
*   **Cons**: En Windows, los Location services y watchers (`backend=windows`) del host compartido pueden mantener *handles* abiertos sobre los directorios temporales de worktrees ya finalizados, provocando fallos en `git worktree remove --force` y dejando residuos en `%TEMP%`; forzar `location.reload()` no es viable porque cancelaría otras sesiones concurrentes activas.
*   **Reason for Rejection**: Rejected by author: compromete la garantía de limpieza determinista de worktrees en Windows cuando se ejecutan varios subagentes en paralelo.

### Alternative D: Host `@opencode/sdk` efímero por job usando el `opencode.db` estándar del usuario

*   **Pros**: Libera los watchers de Windows al cerrar cada host antes de borrar el worktree y no altera la ruta de base de datos por defecto de OpenCode.
*   **Cons**: Varios jobs paralelos compiten por escritura sobre el mismo archivo SQLite (`C:\Users\cesar\.local\share\opencode\opencode.db`), exponiendo a errores `SQLITE_BUSY`, y dejan sesiones efímeras registradas en la base de datos personal del usuario ante fallos abruptos.
*   **Reason for Rejection**: Rejected by author: al verificarse empíricamente que `OPENCODE_DB=:memory:` conserva las credenciales almacenadas (`OpenCode`, `OpenCode Go` y `OpenCode Go 2`), el aislamiento de BD elimina la contención SQLite y evita ensuciar `opencode.db` sin perder autenticación.

### Alternative E: Worktrees gestionados exclusivamente con `opencode.worktree.create()` en lugar de `git stash create`

*   **Pros**: Reutiliza la gestión nativa de worktrees y los scripts de configuración del proyecto en OpenCode v2.
*   **Cons**: `opencode.worktree.create()` opera sobre el checkout canónico guardado del proyecto y no replica cambios locales no commiteados presentes en `REPO_PATH`, incumpliendo el aislamiento de estado sucio exigido por el flujo de delegación.
*   **Reason for Rejection**: Rejected by author: el subagente debe trabajar sobre el estado actual con cambios locales no commiteados de `REPO_PATH` y generar un parche limpio aplicable de vuelta sobre ese mismo estado.

--------------------------------------------------------------------------------

## Non-Functional Requirements

*   **Security & Privacy**:
    *   El repo resuelto (`repo_path` explícito o fallback `REPO_PATH`) se valida contra `git rev-parse`; `OPENCODE_API_KEY` (si aplica) se lee únicamente del entorno local y ningún secreto se escribe en archivos rastreados por Git ni se registra en `stdout`, `stderr` o respuestas JSON.
    *   Los permisos de sesión en `@opencode/sdk` (`sessions.update`) se evalúan después de las reglas globales de `~/.config/opencode/opencode.json` (*last matching rule wins*), bloqueando `external_directory`, lectura de archivos sensibles (`**/.env*`, `**/*.key`, `**/*.pem`), comandos destructivos (`git push*`, `rm -rf*`, `Remove-Item*`, `del /s*`, `rmdir /s*`, `git reset --hard*`, `git clean*`) y cualquier solicitud interactiva de permiso (guardia *fail-closed* con `decision: "reject"`).
    *   Todas las invocaciones a `git` usan arreglos de argumentos en `Bun.spawn` (sin interpolación de shell) y validan que `patch_path` pertenezca al job registrado en memoria.
*   **Performance, Latency & Resource Limits**:
    *   `spawn_opencode_agent` responde de forma inmediata (<50 ms) antes de crear el worktree o iniciar el host embebido.
    *   Las respuestas de `get_agent_result` truncan `stdout_summary` a 4000 caracteres y nunca incluyen el diff crudo (solo `git diff --stat`), protegiendo el presupuesto de contexto del orquestador.
    *   Timeout duro por ejecución (120 s por defecto, 180 s máximo) aplicado con `AbortSignal.timeout()` + `sessions.interrupt()` + `opencode.close()`.
    *   En Windows, la eliminación de worktrees aplica reintentos breves (100/300/600 ms) tras `opencode.close()` para absorber retrasos de cierre de *handles* del sistema operativo.
*   **Contract Resilience & Rollback**:
    *   Dado que `experimental.session.wait` está marcado como experimental en OpenCode v2, el puente aísla la interacción de espera detrás de la interfaz `SessionExecutor`, permitiendo cambiar la espera a eventos `session.execution.*` (`events.subscribe`) sin alterar `JobStore`, `TierRouter` ni la capa MCP.
    *   Si `git apply --check` falla, `REPO_PATH` permanece sin cambios y el archivo `.patch` temporal se conserva para inspección manual; no se realiza ninguna mutación parcial.

### Future Improvements

*   **Límite explícito de concurrencia:** añadir una cola/semáforo configurable (`MAX_CONCURRENT_JOBS`) si en uso real se lanzan más de 4–5 subagentes simultáneos y se requiere acotar el pico de memoria de hosts embebidos.
*   **Propagación opcional de archivos *untracked* no ignorados:** evaluar en una iteración posterior un modo opt-in para copiar o incluir archivos nuevos sin `git add` de `REPO_PATH` si el flujo de trabajo lo llega a requerir.
*   **Métricas de uso por tier:** registrar en memoria o en un log TSV local la latencia y tasa de fallback por modelo para recalibrar periódicamente las cascadas de `free`, `fast` y `reasoning`.

--------------------------------------------------------------------------------

## Detailed Implementation Plan

Todas las rutas a continuación son relativas a la raíz del repositorio del plugin (`./`).

### Target Files to Create/Modify

#### 1. `./package.json` (Create)

*   **Type / Scope**: Configuración de paquete y scripts de Bun.
*   **Rationale**: Declara el runtime Bun/TypeScript, las dependencias exactas necesarias (`@modelcontextprotocol/sdk`, `@opencode/sdk`, `@opencode/plugin`, `zod`, `@types/bun`, `typescript`) y los comandos reproducibles de verificación sin instalar herramientas fuera de alcance.
*   **Proposed Changes**:
    *   Configurar `"type": "module"`.
    *   Definir scripts: `"start": "bun run tools/opencode_bridge.ts"`, `"typecheck": "bunx tsc --noEmit"`, `"test": "bun test"`, `"smoke": "bun run scripts/smoke_tiers.ts"`.

#### 2. `./tsconfig.json` (Create)

*   **Type / Scope**: Configuración del compilador TypeScript.
*   **Rationale**: Garantiza verificación estricta de tipos sobre el contrato de `@opencode/sdk`, `@modelcontextprotocol/sdk` y los módulos internos del puente antes de ejecutar pruebas.
*   **Proposed Changes**:
    *   Activar `strict: true`, `noEmit: true`, `moduleResolution: "bundler"`, `target: "ESNext"`, `module: "ESNext"`, `types: ["bun"]` e incluir `tools/**/*.ts`, `tests/**/*.ts`, `scripts/**/*.ts`.

#### 3. `./.gitignore` (Create)

*   **Type / Scope**: Reglas de exclusión de Git.
*   **Rationale**: Evita rastrear dependencias instaladas, variables de entorno locales y archivos de parche residuales.
*   **Proposed Changes**:
    *   Ignorar `node_modules/`, `.env`, `.env.*`, `*.patch` y archivos temporales locales.

#### 4. `./opencode.json` (Create)

*   **Type / Scope**: Configuración de perfiles de OpenCode v2.0.10.
*   **Rationale**: Entrega la definición declarativa y versionable de los dos perfiles obligatorios (`subagent-readonly` y `subagent-worker`) alineada con el esquema de permisos v2.0.10 (`write`, `edit`, `shell`, `external_directory`, `read`).
*   **Proposed Changes**:
    *   Definir `$schema: "https://opencode.ai/config.json"` y el bloque `agent` con dos perfiles:
        *   `subagent-readonly`: `mode: "subagent"`, permisos `write: "deny"`, `edit: "deny"`, `bash: "deny"`, `shell: "deny"`, `external_directory: "deny"`, `question: "deny"`, `subagent: "deny"`, permitiendo únicamente lectura/búsqueda (`read`, `glob`, `grep`) dentro del worktree y denegando secretos (`**/.env*`, `**/*.key`, `**/*.pem`).
        *   `subagent-worker`: `mode: "subagent"`, permisos `write: "allow"`, `edit: "allow"`, `external_directory: "deny"`, `question: "deny"`, `subagent: "deny"`, denegación de lectura de secretos y bloque `bash`/`shell` con `"*": "allow"` seguido de `"deny"` explícito para `git push*`, `rm -rf*`, `rm -fr*`, `Remove-Item*`, `del /s*`, `rmdir /s*`, `git reset --hard*`, `git clean*`, `ssh*`, `scp*`, `rsync*`, `sftp*`.

#### 5. `./tools/lib/bridge_core.ts` (Create)

*   **Type / Scope**: Módulo núcleo de orquestación, enrutamiento por tier, worktrees y parches (desacoplado de `stdio` y del SDK real para pruebas unitarias e integración con mocks).
*   **Rationale**: Concentra toda la lógica determinista de negocio (estado de jobs, circuit breaker, comandos Git y limpieza en `try/finally`) detrás de la interfaz `SessionExecutor`, permitiendo probar cada caso borde con repositorios Git reales y un ejecutor simulado sin consumir tokens de LLM.
*   **Proposed Changes**:
    *   Definir tipos e interfaces principales (contrato de referencia):
        ```ts
        type Tier = "free" | "fast" | "reasoning";
        type AgentMode = "readonly" | "worker";
        type JobStatus = "running" | "done" | "failed" | "rate_limited";

        interface SessionRunInput {
          worktreeDir: string;
          task: string;
          model: string;
          mode: AgentMode;
          timeoutMs: number;
        }

        interface SessionRunOutput {
          stdout: string;
          stderr?: string;
          rateLimited?: boolean;
          timedOut?: boolean;
        }

        interface SessionExecutor {
          run(input: SessionRunInput): Promise<SessionRunOutput>;
        }
        ```
    *   Declarar `TIER_MODELS: Record<Tier, readonly string[]>` con las listas verificadas en Fase 0 (`free`, `fast`, `reasoning`).
    *   Implementar `TierCircuitBreaker`: `cooldownMs = 900_000` (15 min), `pickAvailable(tier, now)`, `markRateLimited(model, now)` y `detectRateLimit(text)` (insensible a mayúsculas para `429`, `rate limit`, `rate_limit`, `quota`, `too many requests`).
    *   Implementar `WorktreeManager` sobre `Bun.spawn(["git", ...])` (sin shell):
        *   `assertGitRepo(repoPath)`: valida `git rev-parse --is-inside-work-tree`.
        *   `createWorktree(repoPath, jobId)`: ejecuta `git stash create` → `baseRef = sha || "HEAD"` → `git worktree add --detach <tempDir> <baseRef>`.
        *   `resetWorktree(worktreeDir, baseRef)`: ejecuta `git reset --hard <baseRef>` y `git clean -fd` antes de reintentar tras `429`.
        *   `capturePatch(worktreeDir, baseRef, jobId)`: ejecuta `git add -N .`, `git diff --binary <baseRef>`, `git diff --stat <baseRef>`, y escribe `%TEMP%/opencode-patch-<jobId>.patch` solo si el diff no está vacío.
        *   `applyPatch(repoPath, patchPath)`: ejecuta `git apply --check <patchPath>` y, si pasa, `git apply <patchPath>` seguido de `fs.unlink(patchPath)`.
        *   `cleanupWorktree(repoPath, worktreeDir)`: ejecuta `git worktree remove --force <worktreeDir>` con 3 reintentos (`100ms`, `300ms`, `600ms`), `fs.rm(worktreeDir, { recursive: true, force: true })` y `git worktree prune`.
    *   Implementar `BridgeService` (`spawnAgent`, `getAgentResult`, `applyAgentChanges`):
        *   Valida `task`, `tier`, `mode`, `timeout_sec` (`10..180`, default `120`).
        *   Registra el job en `"running"` y lanza `runJob(jobId)` en segundo plano con `try/catch/finally` estricto garantizando limpieza incluso ante timeout o excepción.
        *   Trunca `stdout_summary` a un máximo de 4000 caracteres y nunca expone el diff crudo en `getAgentResult`.

#### 6. `./tools/lib/sdk_executor.ts` (Create)

*   **Type / Scope**: Adaptador de ejecución sobre `@opencode/sdk` y `@opencode/plugin`.
*   **Rationale**: Aísla todos los detalles del SDK embebido (host efímero, BD en memoria, plugin de agentes, reglas de permisos a nivel de sesión, espera experimental e interrupción por timeout) en un único módulo reemplazable.
*   **Proposed Changes**:
    *   Construir el plugin inline `createSubagentPlugin()` usando `Plugin.define` + `ctx.agent.transform(...)` para asegurar la existencia de `subagent-readonly` y `subagent-worker` independientemente de que `opencode.json` esté commiteado en `REPO_PATH`.
    *   Construir `buildSessionPermissions(mode: AgentMode)` retornando la lista exacta de reglas `action/resource/effect` evaluadas al final (*last matching rule wins*) para neutralizar reglas `"ask"`/`"allow"` heredadas de `~/.config/opencode/opencode.json`.
    *   Implementar `SdkSessionExecutor.run(input)`:
        *   Crea un host efímero `await OpenCode.create({ plugins: [plugin] })` con `OPENCODE_DB=":memory:"` ya inicializado en el proceso.
        *   Dentro de `try/finally` (que siempre cierra `await opencode.close()` antes de retornar el control a `WorktreeManager.cleanupWorktree`):
            1. Crea sesión con `sessions.create({ location: { directory: input.worktreeDir } })`.
            2. Aplica `sessions.update({ sessionID, permissions })`, `sessions.switchAgent` y `sessions.switchModel`.
            3. Inicia suscripción *fail-closed* a eventos/permisos pendientes de la sesión para rechazar automáticamente (`decision: "reject"`) cualquier solicitud interactiva inesperada.
            4. Envía `sessions.prompt({ sessionID, text: input.task })` y espera con `waitForSession(opencode, sessionID, AbortSignal.timeout(input.timeoutMs))` (encapsulando `experimental.session.wait` con fallback planificado a `events.subscribe`).
            5. Ante `AbortError`: invoca `sessions.interrupt({ sessionID })`, retorna `{ timedOut: true, stderr: "Timeout alcanzado..." }`.
            6. Lee mensajes finales (`sessions.message`), extrae texto del asistente y errores del turno (marcando `rateLimited` si corresponde) y elimina la sesión (`sessions.remove`).

#### 7. `./tools/opencode_bridge.ts` (Create)

*   **Type / Scope**: Punto de entrada ejecutable del servidor MCP (`stdio`).
*   **Rationale**: Conecta `BridgeService` + `SdkSessionExecutor` al transporte `StdioServerTransport` de `@modelcontextprotocol/sdk`, protegiendo `stdout` para tráfico JSON-RPC exclusivo y leyendo `REPO_PATH` / `OPENCODE_API_KEY` únicamente desde `process.env`.
*   **Proposed Changes**:
    *   Fijar `process.env.OPENCODE_DB ??= ":memory:"` antes de cualquier carga del host embebido.
    *   Validar la presencia de `process.env.REPO_PATH` al arrancar (fallar rápido por `stderr` si falta o no es repositorio Git).
    *   Preservar `process.env.OPENCODE_API_KEY` solo en entorno (sin exigirla si hay auth local guardada y sin imprimirla jamás).
    *   Registrar en `McpServer` exactamente las 3 herramientas con esquemas `zod`:
        1. `spawn_opencode_agent(task, tier="fast", mode="worker", timeout_sec=120)`
        2. `get_agent_result(job_id)`
        3. `apply_agent_changes(job_id)`
    *   Conectar `StdioServerTransport` y dirigir cualquier diagnóstico exclusivamente a `console.error`.

#### 8. `./tests/opencode_bridge.test.ts` (Create)

*   **Type / Scope**: Suite de pruebas automatizadas (`bun test`) con repositorios Git reales temporales y mocks de `SessionExecutor`.
*   **Rationale**: Valida los 5 requisitos obligatorios del protocolo de validación y los casos borde de seguridad/concurrencia de forma determinista y repetible en Windows sin realizar llamadas reales a LLMs.
*   **Proposed Changes**:
    *   Utilidad de fixture en `%TEMP%` que inicializa un repo Git real con commit inicial y lo limpia en `afterEach`.
    *   Casos de prueba obligatorios:
        1. **Captura de estado sucio (`git stash create`):** modifica un archivo rastreado sin commitear en `REPO_PATH` y verifica que el worktree recibido por el mock contiene el contenido modificado.
        2. **Inclusión de archivos nuevos (*untracked*):** el mock crea un archivo nuevo en el worktree; verifica que `git add -N .` lo incluya en el parche, que `diff_stat` lo reporte y que `apply_agent_changes` lo cree en `REPO_PATH`.
        3. **Ciclo `running -> done`, truncado y aplicación limpia/conflictos:** verifica respuesta inmediata `running`, truncado a ≤4000 chars sin diff crudo en `get_agent_result`, aplicación limpia y borrado del `.patch` tras `apply_agent_changes`, rechazo de doble aplicación, y aborto limpio sin corromper `REPO_PATH` cuando `git apply --check` detecta conflicto.
        4. **Circuit breaker y fallback ante `429`:** simula error `429` / `rate limit` en el primer modelo de un tier, verifica enfriamiento de 15 min (con reloj inyectable `now()`), reseteo limpio del worktree, reintento automático con el segundo modelo y estado final `rate_limited` cuando todos los modelos del tier quedan en enfriamiento.
        5. **Limpieza tras fallo forzado o timeout:** simula excepción y timeout duro; verifica que `status === "failed"`, que no quedan carpetas residuales en `%TEMP%` y que `git worktree list --porcelain` contiene únicamente el repositorio principal.

#### 9. `./scripts/smoke_tiers.ts` (Create)

*   **Type / Scope**: Script de validación real en modo `readonly` para los tres tiers.
*   **Rationale**: Automatiza el Paso 1 del protocolo de validación obligatorio comprobando que el modelo principal de `free`, `fast` y `reasoning` responde correctamente bajo la autenticación real del entorno y deja `git worktree list` limpio.
*   **Proposed Changes**:
    *   Ejecuta una consulta mínima `readonly` (ej. devolver una confirmación corta sin editar archivos) contra:
        *   `free`: `opencode/deepseek-v4.1-flash-free`
        *   `fast`: `opencode-go/deepseek-v4.1-flash`
        *   `reasoning`: `opencode-go/deepseek-v4-pro`
    *   Imprime en JSON el modelo efectivo, estado, latencia y resultado de `git worktree list --porcelain`, saliendo con código distinto de 0 si algún tier falla por modelo inexistente o autenticación.

#### 10. `./mcp_config.json`, `./rules/AGENTS.md` y `./plugin.json` (Create)

*   **Type / Scope**: Manifiesto del plugin nativo de Antigravity, configuración MCP y regla de enrutamiento.
*   **Rationale**: Empaqueta el servidor como plugin compartible sin rutas locales ni secretos hardcodeados.
*   **Proposed Changes**:
    *   `./plugin.json`: manifiesto válido de Antigravity (`name`, `displayName`, `version`, `description`, `author`, `suggestedPrompts`).
    *   `./mcp_config.json`: registra el servidor MCP `opencode-mcp-bridge` por `stdio` con `"command": "bun"` y `"args": ["run", "tools/opencode_bridge.ts"]`.
    *   `./rules/AGENTS.md`: regla en Markdown plano (sin frontmatter) con el árbol de decisión entre Hydrogen/Argon y los tiers `free`, `fast` y `reasoning` de OpenCode, pasando `repo_path`.

### Verification Plan

*   **Typecheck**: `bun run typecheck` (`bunx tsc --noEmit`) — debe terminar con 0 errores.
*   **Unit & Integration Tests**: `bun test` sobre `./tests/opencode_bridge.test.ts` — 100 % de los casos en verde (estado sucio con `git stash create`, *untracked* con `git add -N .`, ciclo `running -> done` + `apply_agent_changes` + conflictos, circuit breaker 15 min + fallback `429`, limpieza garantizada tras fallo/timeout sin huérfanos en `git worktree list`).
*   **Live Tier Smoke Check**: `bun run smoke` (`./scripts/smoke_tiers.ts`) — verificación real en modo `readonly` del modelo principal de `free`, `fast` y `reasoning` sin errores de autenticación ni modelo inexistente.
*   **Environment & Hygiene Checks**:
    *   Comprobar `git worktree list` tras `bun test` y `bun run smoke`: solo debe existir el working tree principal.
    *   Verificar que ningún archivo rastreado contenga claves o tokens reales y que el arranque de `bun run tools/opencode_bridge.ts` responda al handshake MCP `initialize`/`tools/list` por `stdio` listando exactamente las 3 herramientas.

--------------------------------------------------------------------------------

<!-- Provenance: Indicates initial structural drafting via EGM. -->

*Drafted with EGM*

--------------------------------------------------------------------------------

## Delta: empaquetado como plugin de Antigravity (2026-12-04)

Para compartir el servidor como plugin nativo de Antigravity sin acoplamiento a rutas locales ni configuración por workspace:

1. **Estructura del plugin en raíz:** `plugin.json` (solo campos soportados), `mcp_config.json`, `rules/AGENTS.md` (Markdown plano sin frontmatter), `opencode.json`, `tools/`, `tests/`, `scripts/` y `README.md`.
2. **CWD y `PLUGIN_ROOT`:** Antigravity ejecuta los servidores MCP de un plugin con el directorio de trabajo en la carpeta del plugin e inyecta `PLUGIN_ROOT`. Por eso `mcp_config.json` usa `"command": "bun"` y `"args": ["run", "tools/opencode_bridge.ts"]` sin rutas absolutas ni secretos.
3. **Resolución de repositorio por job:** el servidor arranca sin exigir `REPO_PATH`. `spawn_opencode_agent` recibe `repo_path?: string` (fallback a `process.env.REPO_PATH`), valida con `git -C <p> rev-parse --is-inside-work-tree` y normaliza la raíz con `path.resolve(git -C <p> rev-parse --show-toplevel)`. El job almacena `repoPath` y `apply_agent_changes` opera sobre él.
4. **Overrides opcionales de modelos y perfil `free`/`go`:** `OPENCODE_BRIDGE_PROFILE` selecciona `"free"` por defecto (los 3 tiers usan la cascada `opencode/*-free`) o `"go"` (restaura `opencode-go/*` en `fast` y `reasoning`). Encima de ese perfil, `OPENCODE_BRIDGE_FREE_MODELS`, `OPENCODE_BRIDGE_FAST_MODELS` y `OPENCODE_BRIDGE_REASONING_MODELS` aceptan listas CSV ordenadas con máxima prioridad.
5. **Entrega incremental (S1 / S2):**
   - **S1:** Repositorio Git, manifiesto y configuración del plugin, `bridge_core.ts`, stub de `sdk_executor.ts`, `opencode_bridge.ts`, `README.md` y suite `bun test` con mocks + handshake `tools/list`.
   - **S2:** Implementación de `cli_executor.ts` + `sdk_executor.ts` (`RoutedSessionExecutor`), `scripts/smoke_tiers.ts` (`bun run smoke`) y verificación del plugin en Antigravity (`GetAllPlugins`).
     - **Enrutamiento `opencode/*-free` vs `opencode-go/*`:** OpenCode restringe los modelos `opencode/*-free` al cliente CLI oficial (devolviendo `429 FreeUsageLimitError` cuando `@opencode/sdk` envía `x-opencode-client: sdk`). Por eso `RoutedSessionExecutor` enruta `opencode/*-free` a `CliSessionExecutor` (`opencode run --standalone --format json` con `OPENCODE_CONFIG=<plugin_root>/opencode.json` cargando `subagent-readonly`/`subagent-worker`) y `opencode-go/*` (u otros proveedores) a `SdkSessionExecutor` (`@opencode/sdk@2.4.5`). Así el plugin funciona sin suscripción Go (`OPENCODE_BRIDGE_PROFILE=free`) y con Go (`OPENCODE_BRIDGE_PROFILE=go`), manteniendo `tier: "free"` operativo en ambos casos.
     - **Agentes built-in (`plan` / `build`) en `SdkSessionExecutor`:** `AgentEditor` en `@opencode/plugin@2.4.5` solo expone `list/get/default/update/remove` (sin `add`/`create`). Para modelos `opencode-go/*` vía SDK, el ejecutor usa los agentes integrados `plan` (`readonly`) y `build` (`worker`), reforzados por `sessions.update({ permissions })` (*last matching rule wins*) y la guardia *fail-closed* sobre `permission.asked`.
     - **Aislamiento de BD y credenciales en Windows (`SdkSessionExecutor`):** `OpenCode.create({ fs: { filewatcher: false } })` corre con `OPENCODE_DB=":memory:"` (evitando bloqueos de *handles* y contención SQLite) y desactiva el filewatcher nativo. Como `@opencode/sdk@2.4.5` en `:memory:` no importa credenciales de `opencode.db` (v2.0.10), `hydrateCredentials()` lee en modo `readonly` las credenciales activas (`opencode`, `opencode-go`) desde `~/.local/share/opencode/opencode.db` con `bun:sqlite` y las inyecta al host efímero vía `opencode.credential.create()`, con fallback a `OPENCODE_API_KEY`.
