# Catálogo de Subagentes Especializados y Telemetría v2 en OpenCodeSubAgent

* **Author:** Cesar Ostos
* **Status:** Implemented
* **Date:** 2026-12-10

--------------------------------------------------------------------------------

## Overview

Este documento define la arquitectura **v2** del puente MCP (`opencode-mcp-bridge`), evolucionando de dos subagentes genéricos (`subagent-readonly` y `subagent-worker`) a un **catálogo extensible de 7 subagentes especializados por tarea de dominio** sobre **OpenCode CLI v2.5+**, orquestados directamente desde **Antigravity** sobre la suscripción **OpenCode Go** y los tiers `free`/`fast`/`reasoning`.

Como segunda iteración del plugin, el diseño reemplaza piezas heredadas de la v1 (tabla fija de roles desactualizada en `tools/lib/model_catalog.ts`, sonda Go sin `--archived`, y estado único `done` sin distinguir truncamiento por pasos), conservando compatibilidad opcional con llamadas MCP existentes que solo pasan `mode`.

## The Problem

En la v1 actual, `opencode-mcp-bridge` solo expone dos perfiles genéricos (`subagent-readonly` y `subagent-worker`) sin instrucciones de dominio, sin límite de pasos ni contabilidad de tokens. Esto provoca tres problemas concretos en el consumo de cuotas de Antigravity y OpenCode Go:

1. **Prompts repetitivos y alcance mal acotado:** Antigravity debe re-explicar criterios de salida y restricciones en cada llamada `task`, consumiendo su propia cuota y dejando margen a modelos `free`/`fast` para emitir salidas extensas (donde el token de salida cuesta entre 3x y 5x más que el de entrada según `.cache/catalog.json`) o encadenar pasos innecesarios.
2. **Falta de personalización y permisos por tarea:** No existe un mecanismo basado en archivos para que cada usuario o proyecto ajuste especialistas propios, y tareas acotadas como actualizar documentación operan con el mismo acceso a `shell` que una implementación con tests.
3. **Ausencia de telemetría por especialista:** `get_agent_result` y `.cache/telemetry.db` registran latencia y estado global por modelo, pero no capturan `steps`, `input_tokens`, `output_tokens`, `cache_read_tokens`, `context_pct` ni `cost_usd` por especialista ni conservan agregados multi-día.

## Goals

* **Entregar 7 especialistas built-in con personalización `Proyecto > Global > Built-in`:** Cada especialista vive en un archivo Markdown con frontmatter YAML (parseado con `Bun.YAML.parse` y validado con `zod`), permitiendo al usuario sobrescribir o añadir agentes por proyecto o a nivel global sin duplicar copias ni añadir herramientas MCP CRUD.
* **Acotar el consumo de turnos y salida de forma determinista:** Inyectar el presupuesto `max_steps` en el prompt del especialista y aplicar un backstop en streaming sobre `reason === "tool-calls"` que cierre en estado explícito `"max_steps"` (sin contaminar `"done"`, `subagent_memory` ni `orderByHealth`).
* **Aplicar una red de seguridad (*hard floor*) consistente en OpenCode v2.5+:** Compilar permisos *last-match-wins* en 3 capas (`default-deny` inicial → reglas del agente → *hard floor* común sobre `read`, `grep`, `edit` y `shell`) y ajustar el filtrado existente de archivos *untracked* en `createWorktree` para exceptuar `**/.env.example`.
* **Instrumentar consumo real y agregados multi-día sin inflar respuestas MCP:** Capturar tokens y costo desde `step_finish`, almacenar agregados diarios en UTC por `(date_bucket, agent, model)` con retención de 90 días, devolver `usage` compacto en `get_agent_result` y ofrecer proyección `view: "agents"` en `get_model_matrix`.
* **Limpiar deuda heredada de v1:** Unificar `--archived` en todas las invocaciones CLI (incluida la sonda Go), exponer `contextK`, `inputPrice` y `outputPrice` en `CatalogModelSummary`, eliminar la tabla fija obsoleta en `matrix_markdown`, y actualizar `scripts/smoke_tiers.ts` y `rules/AGENTS.md` al contrato v2.

## Non-Goals

* **Adoptar T3 Code** como plano de control por encima de Antigravity (véase Alternative A).
* **Integrar Pi Coding Agent** o mantener múltiples runtimes CLI en paralelo; OpenCode CLI es el único runtime (véase Alternative B).
* **Alterar el system prompt interno de OpenCode CLI** para reducir los ~5,017 tokens de arranque en frío; su impacto económico en los tiers de trabajo es menor frente al ahorro por acotar turnos y salida (véase Alternative C).
* **Imponer un sandbox multi-tenant contra repositorios hostiles:** El puente asume que el usuario confía en los repositorios donde opera (véase Technical Plan §2 y Alternative F).

## Open Questions

* Ninguna pendiente. El esquema v2.5.0 (`agents`, `system`, `permissions`), el flag `--archived`, el *tool calling* nativo y el *prompt caching* de turno 2 (~92 % de *cache read*: `cache.read: 4864`, `input: 400`) se verificaron en vivo contra OpenCode v2.5.0 con `opencode/deepseek-v4.1-flash-free`.

## Critical User Journeys (CUJs)

### CUJ 1: Delegación acotada de diagnóstico o lectura (`scout` / `bug-hunter` / `reviewer`)

* **Given:** Antigravity necesita localizar código, diagnosticar una causa raíz o revisar un diff sin gastar cuota propia en lectura masiva.
* **When:** Invoca `spawn_opencode_agent(agent="scout"|"bug-hunter"|"reviewer", task=..., repo_path=...)`.
* **Then:** El puente resuelve el agente por precedencia `Proyecto > Global > Built-in`, lo ejecuta en OpenCode CLI v2.5+ con `--archived`, permisos de solo lectura y presupuesto de pasos inyectado, y devuelve en `get_agent_result` la salida estructurada más un bloque `usage` compacto (`steps`, `max_steps`, `input_tokens`, `output_tokens`, `cache_read_tokens`, `context_pct`, `cost_usd`).

### CUJ 2: Delegación acotada de edición y control de truncamiento (`implementer` / `test-writer` / `refactorer` / `doc-updater`)

* **Given:** Antigravity fijó el alcance y las rutas de un cambio acotado e invoca el especialista correspondiente vía `spawn_opencode_agent`.
* **When:** El subagente edita en el git worktree temporal. Si finaliza normalmente devuelve `status: "done"` con parche listo; si alcanza `max_steps` mientras sigue solicitando herramientas (`reason === "tool-calls"`), el backstop termina el árbol de procesos y cierra en `status: "max_steps"`.
* **Then:** En `"done"`, `apply_agent_changes(job_id)` aplica el parche tras `git apply --check`. En `"max_steps"`, el puente captura el parche antes de limpiar el worktree (habilitando `get_agent_result(include_diff: true)`), omite el auto-guardado en `subagent_memory`, registra el evento únicamente en `agent_daily_stats` (sin afectar `model_runs` ni `orderByHealth`), y exige `allow_partial: true` en `apply_agent_changes` para aplicar el avance parcial.

### CUJ 3: Personalización de agentes por proyecto o a nivel global

* **Given:** Un usuario quiere ajustar las instrucciones de `reviewer` para un repositorio concreto o crear un especialista nuevo (p. ej. `sql-auditor`).
* **When:** Crea `<repo>/.opencode/agents/reviewer.md` o `~/.opencode/agents/sql-auditor.md` (o usa la skill opcional `skills/import-agents/SKILL.md` para migrar agentes previos de `.gemini/`/`.claude/`) y consulta `get_model_matrix(repo_path=..., view="agents")`.
* **Then:** El puente descubre el agente en vivo sin reiniciar el servidor MCP, devuelve solo la lista compacta de agentes (más `warnings[]` si algún `.md` resultó inválido) sin serializar la matriz completa de modelos, y permite invocarlo de inmediato desde `spawn_opencode_agent`.

## Technical Plan (Architecture)

### 1. Arquitectura general y contratos verificados en OpenCode v2.5.0

El puente conserva sus 3 capas (`tools/opencode_bridge.ts` → `BridgeService` → `CliSessionExecutor`) e incorpora `AgentRegistry` para descubrir, validar y compilar agentes al esquema nativo de OpenCode v2.5.0.

```mermaid
flowchart LR
    AGY["Antigravity (Orquestador)"] -->|"spawn_opencode_agent / get_model_matrix(view='agents')"| MCP["tools/opencode_bridge.ts (5 tools MCP)"]
    MCP --> REG["AgentRegistry (Proyecto > Global > Built-in · Bun.YAML + Zod)"]
    REG --> CFG["Compilador <tmpdir>/opencode-cfg-<jobId>.json (3 capas last-match-wins)"]
    CFG --> SVC["BridgeService (worktree + tier cascade + memory)"]
    SVC --> CLI["CliSessionExecutor (opencode run --standalone --archived --format json --agent X)"]
    CLI -->|"NDJSON streaming (text + step_finish)"| ACC["Acumulador streaming (tokens, cost, backstop tool-calls)"]
    ACC --> TEL["ModelTelemetryStore (model_runs intacta + agent_daily_stats UTC 90d)"]
    ACC -->|"stdout_summary + diff_stat + usage compacto"| AGY
```

Contratos verificados en vivo sobre **OpenCode v2.5.0**:

* **Esquema de agentes y precedencia de `OPENCODE_CONFIG`:** Bajo `--standalone`, OpenCode v2.5.0 carga `OPENCODE_CONFIG` con precedencia sobre la configuración global/de proyecto para los agentes definidos en el archivo temporal. El esquema acepta `agents.<name>` (plural) con `mode: "subagent"`, `system` y `permissions` como arreglo ordenado *last-match-wins* de `{ action, resource, effect }`. En la verificación en vivo con `opencode/deepseek-v4.1-flash-free`, `system` preservó *tool calling* nativo y alcanzó ~92 % de *cache read* en el turno 2.
* **Acciones canónicas de permisos:** En v2.5.0, `bash` y `shell` se normalizan a `action: "shell"`, y `write` y `edit` se normalizan a `action: "edit"`. El compilador y el *hard floor* operan exclusivamente sobre acciones canónicas (`read`, `glob`, `grep`, `list`, `edit`, `shell`, `external_directory`, `question`, `subagent`).
* **Ejecución no interactiva (`--auto`):** `buildCliArgs` incluye `--auto` en toda ejecución cuyo perfil permita `shell` o `edit` (lo que incluye agentes `readonly` con `shell` acotado como `reviewer` y `bug-hunter`, además de todos los `worker`), evitando bloqueos por confirmación interactiva.
* **Eventos de telemetría y sesiones archivadas:** `opencode run --standalone --archived --format json` emite eventos `step_finish` con `part.tokens = { input, output, reasoning, cache: { read, write } }`, `part.cost` y `part.reason` (`"tool-calls"`, `"stop"`, `"length"`), sin poblar `opencode session list`.
* **Verificación de versión mínima:** El ejecutor comprueba al inicio (cacheado por proceso) que `opencode --version` sea `>= 2.5.0`; ante una versión inferior falla de forma explícita con un mensaje accionable indicando actualizar OpenCode CLI.

### 2. Descubrimiento (`Proyecto > Global > Built-in`), *Threat Model* y *Hard Floor*

#### Jerarquía de descubrimiento y manejo de errores

Para un `repo_path` dado, `AgentRegistry` escanea archivos `*.md` (ignorando `_*.md` y `README.md`) con precedencia estricta de mayor a menor:

1. **Proyecto (`<repo>`):** `<repo>/.opencode/agents/*.md` → `<repo>/.agents/agents/*.md`
2. **Global (`HOME`):** `~/.opencode/agents/*.md` → `~/.agents/agents/*.md`
3. **Built-ins del plugin:** `<plugin>/agents/*.md` (7 especialistas) más alias retrocompatibles internos `subagent-readonly` y `subagent-worker`.

Un archivo con el mismo `name` en un nivel superior sobrescribe al inferior, otorgando al usuario control sobre prompt, `tier`, `max_steps` y permisos dentro del *hard floor*. No se escanea automáticamente `~/.gemini/config/agents/` ni `.claude/agents/` para evitar colisiones con agentes exclusivos de otros harnesses.

* **Validación de `name`:** Debe cumplir `/^[a-z0-9][a-z0-9_-]*$/`. Si falta en el frontmatter se deriva del nombre de archivo sin `.md` y se valida contra la misma expresión regular.
* **Aislamiento de `.md` inválidos:** Si un archivo tiene YAML malformado o incumple el esquema `zod`, `AgentRegistry` omite solo ese archivo (sin abortar el descubrimiento del resto del catálogo) y registra la ruta y motivo en `warnings[]`, expuesto en `get_model_matrix(view="agents")`.

#### Formato canónico de archivo de agente (`*.md`)

Para evitar ambigüedad de parseo y mapear 1:1 al arreglo *last-match-wins* de OpenCode v2.5.0, `permissions` acepta un único formato canónico de lista ordenada `[{ action, resource, effect }]`:

```markdown
---
name: reviewer
description: Primera pasada de revisión sobre un diff; devuelve hallazgos por severidad.
mode: readonly          # readonly | worker (default: readonly)
tier: free              # free | fast | reasoning (default: free en readonly, fast en worker)
max_steps: 8            # 1..30 (default: 8 en readonly, 12 en worker)
permissions:            # opcional; lista ordenada last-match-wins sobre acciones canónicas v2.5
  - action: shell
    resource: "git diff*"
    effect: allow
  - action: shell
    resource: "git status*"
    effect: allow
  - action: shell
    resource: "git log*"
    effect: allow
---
Revisa el diff indicado. Reporta únicamente hallazgos reales ordenados por severidad
(`[CRÍTICO|ALTO|MEDIO] archivo:línea — problema — impacto`). No edites archivos.
```

#### Modelo de confianza y compilación de permisos en 3 capas

* **Modelo de confianza asumido:** El usuario confía en los repositorios donde opera el puente (mismo criterio que Claude Code y OpenCode); la precedencia `Proyecto > Global > Built-in` existe deliberadamente para permitir personalización por repositorio.
* **Compilación por job (`<tmpdir>/opencode-cfg-<jobId>.json`):** Cada job escribe su configuración compilada en una ruta única bajo `os.tmpdir()` (`opencode-cfg-<jobId>.json`) para eliminar condiciones de carrera entre jobs concurrentes (`maxConcurrent = 3`). El archivo se borra en `finally`; además, al arrancar el servidor MCP la limpieza generalizada de temporales en `bridge_core.ts` (`cleanupStalePatches`) elimina archivos `opencode-cfg-*.json` huérfanos (>1 hora) dejados por cierres abruptos.
* **Orden estricto de 3 capas (*last-match-wins*) en `permissions`:**
  1. **Capa 1 — Cierre base inicial (`default-deny`):** `{ action: "*", resource: "*", effect: "deny" }` como primera regla del arreglo, impidiendo heredar permisos de `~/.config/opencode/opencode.json` en agentes que no declaran una acción (p. ej. `doc-updater` o `scout` respecto a `shell`).
  2. **Capa 2 — Permisos del `mode` y reglas del agente:** Reglas base de lectura (`read`, `glob`, `grep`, `list` con `resource: "*"`, `effect: "allow"`), más `{ action: "edit", resource: "*", effect: "allow" }` solo cuando `mode === "worker"`, seguidas en orden por las reglas declaradas en `permissions` del `.md` (por ejemplo `shell` acotado en `reviewer` o un linter local en un override de proyecto).
  3. **Capa 3 — *Hard floor* común al final:** Reglas inamovibles anexadas al cierre:
     * **Secretos en `read` y `grep` (todos los agentes):** `deny` para `**/.env*`, `**/*.key`, `**/*.pem` en ambas acciones, seguido por `allow` para `**/.env.example` en `read` y `grep`.
     * **Aislamiento de sesión (todos los agentes):** `external_directory: *: deny`, `question: *: deny`, `subagent: *: deny`.
     * **Protección de escritura en `readonly`:** `edit: *: deny` siempre al final para `mode: "readonly"`.
     * **Denylist común de comandos destructivos y remotos (todo agente que declare `shell` con `allow`, sea `readonly` o `worker`):** `shell` denegado para `git commit*`, `git push*`, `rm -rf*`, `rm -fr*`, `Remove-Item*`, `del /s*`, `rmdir /s*`, `git reset --hard*`, `git clean*`, `ssh*`, `scp*`, `rsync*`, `sftp*`.
* **Filtrado en `createWorktree` (solo archivos *untracked*):** `git worktree add` ya excluye archivos ignorados por Git (`.gitignore`), y `tools/lib/bridge_core.ts` filtra archivos *untracked* mediante `SENSITIVE_PATH_RE`. En v2 se ajusta `SENSITIVE_PATH_RE` para exceptuar `**/.env.example` sin borrar archivos rastreados por Git en `worktreeDir` (evitando generar *delete hunks* destructivos al aplicar el parche).

### 3. Catálogo built-in de 7 especialistas (v2)

Cada especialista vive como archivo `.md` en `agents/` para validarse con el mismo parser que los agentes del usuario y servir como plantilla directa:

| Especialista (`agent`) | Modo base | Permisos efectivos (acciones v2.5) | `tier` default | `max_steps` default | Propósito y contrato de salida |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `scout` | `readonly` | `read`, `glob`, `grep`, `list` (**sin `shell`**) | `free` | `8` | Localización rápida de símbolos, rutas y dependencias. El prompt indica no intentar comandos `shell`. Salida: lista `archivo:líneas` + resumen ≤15 líneas. |
| `bug-hunter` | `readonly` | `read`, `glob`, `grep`, `list`, `shell` solo `git diff*`, `git log*` | `reasoning` | `10` | Diagnóstico de causa raíz a partir de errores, stacktraces e historial reciente. Salida: hipótesis verificadas con citas `archivo:líneas` y fix mínimo. |
| `reviewer` | `readonly` | `read`, `glob`, `grep`, `list`, `shell` solo `git diff*`, `git status*`, `git log*` | `free` | `8` | Primera pasada de auditoría sobre un diff. Salida: hallazgos ordenados por severidad (`[CRÍTICO\|ALTO\|MEDIO] archivo:línea`). |
| `implementer` | `worker` | `read`, `glob`, `grep`, `list`, `edit`, `shell` (bajo *hard floor*) | `fast` | `15` | Implementa un cambio acotado y actualiza sus tests en un **único spawn** (regla de cohesión: no dividir producción y tests del mismo slice en dos spawns). Ejecuta verificación. |
| `test-writer` | `worker` | `read`, `glob`, `grep`, `list`, `edit`, `shell` (bajo *hard floor*) | `fast` | `12` | Escribe o repara suites de tests independientes (p. ej. T0 de TDD) sin modificar lógica de producción salvo instrucción explícita. |
| `refactorer` | `worker` | `read`, `glob`, `grep`, `list`, `edit`, `shell` (bajo *hard floor*) | `free` | `12` | Limpieza estructural, renombres y extracción preservando comportamiento y verificando con typecheck/tests del proyecto. |
| `doc-updater` | `worker` | `read`, `glob`, `grep`, `list`, `edit` (**sin `shell`**) | `free` | `8` | Sincroniza `README.md`, comentarios y documentación con el código actual. El prompt indica no intentar comandos `shell`. |

* **Retrocompatibilidad (alias internos):** Si el caller omite `agent`, `mode: "readonly"` mapea a `subagent-readonly` (`defaultTier: "fast"` preservando v1, `max_steps` default `8`) y `mode: "worker"` a `subagent-worker` (`defaultTier: "fast"`, `max_steps` default `15`, con `shell: * -> allow`). Estos alias son reservados y no se muestran en `get_model_matrix(view="agents")`.
* **Onboarding opcional (`skills/import-agents/SKILL.md`):** Skill bajo demanda para usuarios que quieran migrar agentes previos de `.gemini/` o `.claude/` hacia `~/.opencode/agents/` o `<repo>/.opencode/agents/` con revisión humana, sin añadir código ni herramientas al servidor MCP.

### 4. Contratos MCP v2 (`tools/opencode_bridge.ts`)

El servidor MCP mantiene exactamente **5 herramientas**:

1. **`spawn_opencode_agent`:**
   * Añade `agent?: string` (validado dinámicamente por `AgentRegistry`; si no existe devuelve error listando agentes disponibles y su `source`) y `max_steps?: number` (`1..30`).
   * Si se pasa `agent`, adopta `mode`, `tier` y `max_steps` del perfil (con override opcional de `tier` y `max_steps`). Si el caller pasa explícitamente un `mode` distinto al declarado por el `agent` (sea `worker` sobre un agente `readonly` o `readonly` sobre un agente `worker`), se rechaza con error de validación.
   * Devuelve `job_id`, `status`, `agent`, `agent_source`, `tier`, `mode`, `max_steps`, `repo_path`.
2. **`get_agent_result`:**
   * Devuelve `status` (`"running" | "done" | "max_steps" | "failed" | "rate_limited"`), `agent`, `agent_source`, y un bloque `usage` compacto cuando existan eventos `step_finish`:
     `usage: { steps, max_steps, input_tokens, output_tokens, cache_read_tokens, context_pct?, cost_usd }` (añadiendo `stopped_by_max_steps: true` únicamente cuando ocurra el corte).
   * **Fórmulas deterministas de `usage`:**
     * `input_tokens` = suma de `part.tokens.input + part.tokens.cache.write` en los pasos del intento final.
     * `output_tokens` = suma de `part.tokens.output + part.tokens.reasoning` en los pasos del intento final.
     * `cache_read_tokens` = suma de `part.tokens.cache.read`.
     * `context_pct = round(((last.input + last.cache.read + last.cache.write) / (contextK * 1000)) * 100, 2)` usando el `contextK` expuesto en `CatalogModelSummary`; el campo se omite si el modelo carece de `contextK`.
     * `cost_usd` = suma de `part.cost`; si el modelo pertenece a `opencode-go/*` y la suma de `part.cost === 0`, se calcula el fallback estimado `((input_tokens * inputPrice) + (output_tokens * outputPrice)) / 1_000_000` con precios de `CatalogModelSummary`.
   * En estado `"max_steps"`, si el subagente no emitió texto final, `stdout_summary` usa un fallback determinista indicando el número de pasos ejecutados y que el job fue truncado al alcanzar `max_steps`.
   * `usage` refleja el intento final del job (o último intento con eventos); el consumo de todos los intentos previos (reintentos/timeouts) se contabiliza en `agent_daily_stats`.
3. **`apply_agent_changes`:**
   * Acepta `allow_partial?: boolean` (default `false`). Aplica normalmente parches de jobs en `"done"`; para `"max_steps"` exige explícitamente `allow_partial: true` para evitar aplicar cambios parciales no verificados por accidente.
4. **`get_model_matrix`:**
   * Añade `repo_path?: string` y `view?: "full" | "agents"` (default `"full"`).
   * Si se omite `repo_path`, el descubrimiento de agentes degrada a `Global > Built-in`.
   * Con `view: "agents"`, omite `catalog.getSnapshot()` y `matrix_markdown`, devolviendo únicamente `agents` (campos `name`, `source`, `mode`, `tier`, `max_steps`, `description`, excluyendo alias legacy) y `warnings[]` si hubo archivos `.md` descartados.
   * Con `view: "full"`, incluye la matriz de modelos más `agents` y `telemetry_by_agent` (ventana por defecto de 7 días).
5. **`subagent_memory`:**
   * Conserva sin cambios su interfaz (`save` / `search` / `clear`); como única integración v2, los jobs cerrados en `"max_steps"` omiten el auto-guardado para no persistir resúmenes truncados.

### 5. Control de pasos (`max_steps`) y ciclo de vida del subproceso

1. **Presupuesto proactivo en prompt:** Al compilar `system` en `opencode-cfg-<jobId>.json`, el puente anexa una línea breve indicando el presupuesto (`Presupuesto: máximo N pasos; reserva el último paso para síntesis final o verificación`).
2. **Backstop determinista en streaming:** `CliSessionExecutor` procesa los eventos NDJSON línea por línea mientras corre el subproceso. Si `steps >= maxSteps` y el evento `step_finish` trae `part.reason === "tool-calls"` (evitando falsos disparos ante `reason === "length"`), el ejecutor termina el árbol completo de procesos —`taskkill /PID <pid> /T /F` en Windows 11, señal de grupo/proceso en POSIX— y devuelve `stoppedByMaxSteps: true` junto con el `stdout` y `usage` acumulados. El mismo helper de terminación de árbol se usa ante timeout.
3. **Integridad de estado y orden de limpieza en `BridgeService`:** Cuando `stoppedByMaxSteps` es `true`, `BridgeService` captura el parche (`capturePatch`) **antes** de ejecutar `cleanupWorktree` (permitiendo inspeccionarlo con `get_agent_result(include_diff: true)`), cierra el job en `status: "max_steps"`, omite el auto-guardado en `subagent_memory`, registra el resultado solo en `agent_daily_stats` y bloquea `apply_agent_changes` salvo `allow_partial: true`.
4. **Sesiones limpias:** Todas las invocaciones CLI (incluyendo `defaultProbeGoModel` en `tools/lib/model_catalog.ts`, que usa el `opencode.json` raíz migrado a v2.5.0) reutilizan `buildCliArgs` con `--archived`.

### 6. Telemetría desacoplada (`tools/lib/telemetry_store.ts`)

Para no contaminar la salud operativa de modelos con los límites de pasos por especialista ni duplicar columnas:

* **`model_runs` (salud operativa a corto plazo, intacta):** Conserva su esquema y contrato actuales (500 filas / 24 h; estados `ok`, `failed`, `rate_limited`, `timed_out`) y `orderByHealth` mantiene intacta su lógica `successRate = ok / total`. Los cierres en `"max_steps"` **no** se insertan en `model_runs`, por lo que nunca penalizan el ranking de salud de un modelo.
* **`agent_daily_stats` (contabilidad multi-día por especialista):** Tabla nueva con clave primaria `(date_bucket, agent, model)`, donde `date_bucket` usa fecha **UTC** (`YYYY-MM-DD`). Cada intento terminado (incluidos reintentos, timeouts y `"max_steps"`) actualiza mediante `UPSERT` las columnas `runs`, `ok_runs`, `max_steps_runs`, `failed_runs`, `rate_limited_runs`, `timed_out_runs`, `steps_sum`, `input_tokens`, `output_tokens`, `cache_read_tokens`, `cost_usd`.
* **Retención, consultas y limpieza:** Cada escritura poda automáticamente filas con `date_bucket` anterior a **90 días** en UTC. `getAgentStats(days = 7)` agrega por defecto los últimos 7 días (acotando el tamaño de `telemetry_by_agent` en `get_model_matrix`). `clear()` vacía tanto `model_runs` como `agent_daily_stats`.

## Alternatives Considered

### Alternative A: T3 Code como plano de control encima de Antigravity y OpenCode

* **Pros:** Interfaz unificada (desktop, web y móvil) para supervisar múltiples harnesses (`agy`, `opencode`, `claude`, `codex`) con trabajo remoto.
* **Cons:** Añade una capa de orquestación adicional que compite con Antigravity, duplica la gestión de git worktrees en Windows 11, fragmenta la depuración en tres capas y no reduce el consumo de cuota de Antigravity mientras `agy` siga actuando como agente principal.
* **Motivo de rechazo:** Introduce complejidad operativa en tres capas sin ahorro medible sobre la cuota de Antigravity.

### Alternative B: Pi Coding Agent (`pi.dev`) como runtime de subagente (único o dual)

* **Pros:** System prompt mínimo (~600–1,000 tokens) con 4 herramientas base (`read`, `write`, `edit`, `bash`) y control directo sobre `SYSTEM.md` / `APPEND_SYSTEM.md`.
* **Cons:** Carece de `glob`, `grep`, `list` y diagnósticos LSP nativos (empuja búsquedas hacia `bash` en Windows 11, aumentando riesgo de comandos sin acotar y turnos extra); no incluye permisos *default-deny* nativos ni soporte integrado de catálogo, autenticación y degradación de OpenCode Go.
* **Motivo de rechazo:** Exige construir y mantener extensiones propias de seguridad, búsqueda y enrutamiento para replicar capacidades ya presentes en OpenCode CLI, y penaliza el costo en tareas multi-turno por falta de herramientas de búsqueda nativas.

### Alternative C: Modificar el system prompt interno de OpenCode CLI para reducir los ~5,017 tokens de arranque en frío

* **Pros:** Recortaría parte del input inicial en el primer turno de cada sesión efímera.
* **Cons:** Con los precios de `.cache/catalog.json`, 5,000 tokens de entrada cuestan USD 0 en `free`, USD 0.00035–0.00075 en `fast` (<1.25 % de los pools mensuales de USD 60–100 incluso con 1,000 spawns/mes) y USD 0.007 en `glm-5.3` (0.35 % del pool de USD 200 por cada 100 spawns). Además, en la prueba sobre OpenCode v2.5.0 con `opencode/deepseek-v4.1-flash-free`, el turno 2 logró ~92 % de *cache read*.
* **Motivo de rechazo:** El costo del arranque en frío es marginal frente al ahorro que produce acotar turnos (`max_steps`), restringir salida y enrutar por `tier`, mientras parchear prompts internos acopla el puente a detalles no públicos del CLI.

### Alternative D: Catálogo reducido (3–4 perfiles) o 2 perfiles genéricos + playbooks inyectados

* **Pros:** Menor cantidad de archivos built-in por mantener.
* **Cons:** Con solo 2 perfiles de seguridad no es posible expresar permisos intermedios (como `doc-updater` sin `shell`, o `reviewer` y `bug-hunter` limitados a comandos `git` de lectura), y un catálogo reducido obliga a Antigravity a re-inyectar instrucciones de dominio y formato en cada `task`.
* **Motivo de rechazo:** Impide aplicar principio de mínimo privilegio por tarea y traslada el gasto de instrucciones repetitivas a la cuota del orquestador.

### Alternative E: Carpeta duplicada del plugin con traductor automático de `.gemini/` y `.claude/` (o herramientas MCP CRUD)

* **Pros:** Permite reutilizar agentes de otros harnesses sin crear archivos en `.opencode/agents/` o `.agents/agents/`.
* **Cons:** Un traductor determinista no infiere intención semántica (riesgo de otorgar `shell` a un revisor `readonly`), crea deriva silenciosa entre las copias del plugin y los archivos originales, y las herramientas MCP CRUD agregan definiciones fijas al contexto de Antigravity en cada sesión.
* **Motivo de rechazo:** Introduce riesgo de escalación silenciosa de permisos, mantenimiento de copias desincronizadas y sobrecarga fija de herramientas MCP; se adopta la convención de archivos Markdown con frontmatter usada por OpenCode y herramientas afines más una skill opcional bajo demanda.

### Alternative F: Techo monotónico estricto prohibiendo sobrescritura de `mode` o permisos desde `<repo>`

* **Pros:** Reduce el impacto si el usuario abre y delega trabajo sobre un repositorio no confiable sin auditarlo previamente.
* **Cons:** Impide personalizar agentes por repositorio en proyectos propios (por ejemplo, configurar un `reviewer` de proyecto con un subcomando explícito de linter local en `shell`, manteniendo `edit: deny` y la denylist común).
* **Motivo de rechazo:** Contradice el objetivo de personalización local del plugin bajo el modelo de confianza asumido (véase Technical Plan §2); la protección frente a errores del modelo recae en las 3 capas del *hard floor* y el aislamiento del worktree.

## Risks & Mitigations

| Riesgo | Impacto | Mitigación |
| :--- | :--- | :--- |
| **OpenCode CLI < v2.5.0 instalado en la máquina** | El esquema `agents`/`permissions` o `--archived` fallaría de forma silenciosa o con errores crípticos. | Comprobar `opencode --version >= 2.5.0` (cacheado por proceso) y devolver un error accionable antes de lanzar jobs. |
| **Evasión de globs de prefijo en `shell` o `grep` sin filtro por ruta** (en OpenCode v2.5.0 `grep` evalúa `resource` sobre `pattern` y `read` en Windows requiere `*.env`/`*.env.*` además de `**/.env*`) | Un comando `shell` encadenado o `grep` sobre archivos rastreados podría leer contenido no bloqueado por ruta. | En `read` se emiten tanto `*.env`/`*.env.*`/`*.key`/`*.pem` como `**/.env*`/`**/*.key`/`**/*.pem`; el worktree excluye `.gitignore` y *untracked* sensibles (`isSensitiveUntrackedPath`); y todo cambio exige revisión previa de `diff_stat` y `diff_preview`. |
| **Archivos `.md` de usuario con YAML corrupto o esquema inválido** | Un archivo malformado podría romper el descubrimiento de todos los especialistas. | Aislar cada archivo en `parseAgentMarkdown`: omitir el inválido y reportar ruta y causa en `warnings[]` de `get_model_matrix(view="agents")`. |
| **Procesos hijos huérfanos en Windows 11 al abortar por `max_steps` o timeout** | Archivos bloqueados en `worktreeDir` impiden `cleanupWorktree` y dejan procesos corriendo. | Terminar el árbol de procesos con `taskkill /PID <pid> /T /F` en Windows antes de ejecutar `cleanupWorktree`. |
| **`part.cost = 0` devuelto por modelos pagos `opencode-go/*`** | Telemetría reportaría gasto USD 0 para sesiones pagas. | Fallback determinista en `get_agent_result` y `agent_daily_stats` usando `inputPrice`/`outputPrice` de `CatalogModelSummary`. |
| **Crecimiento de `agent_daily_stats` o huérfanos `opencode-cfg-*.json` tras crash** | Payloads grandes en `get_model_matrix` y acumulación de temporales en `os.tmpdir()`. | Poda automática >90 días UTC, ventana por defecto de 7 días en `getAgentStats()`, y limpieza generalizada de temporales en `bridge_core.ts` al arranque del servidor MCP. |

--------------------------------------------------------------------------------

## Non-Functional Requirements

* **Security & Privacy:** El compilador genera `<tmpdir>/opencode-cfg-<jobId>.json` con las 3 capas *last-match-wins* descritas en Technical Plan §2 (secretos bloqueados en `read` y `grep` con excepción `**/.env.example`, denylist común de destructivos/remotos en todo agente con `shell`, y `edit: deny` en `readonly`), complementado por el filtrado de archivos *untracked* en `createWorktree`.
* **Performance & Token Overhead:** `AgentRegistry` escanea hasta 4 directorios locales más built-ins con un presupuesto objetivo de I/O `<10 ms`. El servidor MCP conserva exactamente 5 herramientas; `get_model_matrix(view="agents")` evita ejecutar `catalog.getSnapshot()` y serializar `matrix_markdown`. El lector NDJSON mantiene los acumuladores de métricas en O(1) de memoria sobre el stream (conservando solo el texto del último mensaje).
* **Rollout & Compatibility (v2):** Las llamadas MCP existentes que omiten `agent` siguen funcionando mediante los alias internos `subagent-readonly` y `subagent-worker`. `model_runs` no sufre migraciones disruptivas y `agent_daily_stats` se crea de forma idempotente (`CREATE TABLE IF NOT EXISTS`). `tools/lib/model_catalog.ts`, `scripts/smoke_tiers.ts`, `rules/AGENTS.md`, `README.md` y `plugin.json` se actualizan conjuntamente a la arquitectura v2.

--------------------------------------------------------------------------------

## Detailed Implementation Plan

La implementación se particiona en **4 fases incrementales bottom-up**; al cierre de cada fase el repositorio debe compilar y pasar su checkpoint de pruebas sin errores.

### Fase 1: Registro, catálogo de agentes y configuración base

#### 1. `tools/lib/agent_registry.ts` (Create)

* **Type / Scope:** Módulo TypeScript de descubrimiento, validación y compilación de agentes al esquema OpenCode v2.5.0.
* **Proposed Changes:**
  * **Tipos y esquema Zod:**
    * Exportar `AgentSource = "project" | "global" | "builtin"`, `OpencodeAction = "read" | "glob" | "grep" | "list" | "edit" | "shell" | "external_directory" | "question" | "subagent"`, `OpencodePermissionRule = { action: OpencodeAction; resource: string; effect: "allow" | "deny" }`, `CompiledPermissionRule = { action: OpencodeAction | "*"; resource: string; effect: "allow" | "deny" }`, `OpencodeEffectiveConfig` (esquema JSON compilado con `permissions: CompiledPermissionRule[]`), `AgentDiscoveryWarning = { filePath: string; reason: string }`, `ResolvedAgentProfile` (`name`, `description`, `source`, `filePath`, `mode`, `defaultTier`, `maxSteps`, `systemPrompt`, `permissions`, `hasShellAllow`, `isLegacyAlias?`), y `ParseAgentResult = { ok: true; profile: ResolvedAgentProfile } | { ok: false; warning: AgentDiscoveryWarning }`.
    * Validar `permissions` en Zod estrictamente con `action: z.enum([...9 acciones canónicas])` (rechazando `"*"`, `"bash"` y `"write"`), `resource: z.string().min(1)` y `effect: z.enum(["allow", "deny"])`. Calcular `hasShellAllow = permissions.some((r) => r.action === "shell" && r.effect === "allow")`.
  * **`parseAgentMarkdown(raw, filePath, source): ParseAgentResult`:**
    * Eliminar posible BOM UTF-8 (`\uFEFF`), extraer el frontmatter `--- ... ---` y parsearlo con `Bun.YAML.parse`. Rechazar (devolviendo `{ ok: false, warning }`) si falta el frontmatter, el resultado no es un objeto plano, `description` queda vacía o el cuerpo Markdown queda vacío.
    * Validar `name` (o nombre de archivo sin `.md` si se omite) contra `/^[a-z0-9][a-z0-9_-]*$/`, `mode` default `"readonly"`, `tier` default `"free"` (`readonly`) / `"fast"` (`worker`), `max_steps` entero `1..30` con default `8` (`readonly`) / `12` (`worker`).
  * **`discoverAgents(opts?: { repoPath?: string; homeDir?: string; builtinDir?: string }): { agents: Map<string, ResolvedAgentProfile>; warnings: AgentDiscoveryWarning[] }` (síncrona):**
    * Defaults: `homeDir = os.homedir()`, `builtinDir = path.resolve(import.meta.dir, "..", "..", "agents")`.
    * Escanear en precedencia estricta `<repo>/.opencode/agents`, `<repo>/.agents/agents` (solo si `repoPath` está definido), `~/.opencode/agents`, `~/.agents/agents` y `builtinDir`, ignorando `ENOENT`, filtrando `_*.md` y `README.md` (*case-insensitive*), y ordenando los archivos alfabéticamente en cada directorio.
    * Aislar `.md` inválidos en `warnings[]`; si un override de nivel superior falla validación, registrar advertencia y conservar el perfil válido del nivel inferior.
    * Registrar los alias legacy reservados (no sobrescribibles por `.md` de usuario —si un `.md` declara `subagent-readonly` o `subagent-worker`, ignorarlo y emitir aviso en `warnings[]`—, `source: "builtin"`, `isLegacyAlias: true`):
      * `subagent-readonly`: `mode: "readonly"`, `defaultTier: "fast"` (preservando v1), `maxSteps: 8`, `permissions: []`, `description` y `systemPrompt` base de solo lectura.
      * `subagent-worker`: `mode: "worker"`, `defaultTier: "fast"`, `maxSteps: 15`, `permissions: [{ action: "shell", resource: "*", effect: "allow" }]`, `description` y `systemPrompt` base de edición.
  * **`buildEffectiveOpencodeConfig(profile, maxSteps)`:**
    * Emitir el JSON OpenCode v2.5.0: `{ $schema: "https://opencode.ai/config.json", agents: { [profile.name]: { mode: "subagent", description: profile.description, system, permissions } } }`.
    * Construir `system` como `` `${profile.systemPrompt.trim()}\n\nPresupuesto: máximo ${maxSteps} pasos; reserva el último paso para síntesis final o verificación.` `` (aplicado también a los alias legacy).
    * Compilar `permissions` siguiendo las 3 capas *last-match-wins* definidas en Technical Plan §2, anexando la denylist de `shell` cuando `profile.hasShellAllow` es `true`.

#### 2. `agents/scout.md`, `agents/bug-hunter.md`, `agents/reviewer.md`, `agents/implementer.md`, `agents/test-writer.md`, `agents/refactorer.md`, `agents/doc-updater.md` (Create)

* **Type / Scope:** Catálogo built-in de 7 especialistas en formato Markdown con frontmatter YAML y `permissions` como lista canónica.
* **Proposed Changes:**
  * Crear los 7 archivos `.md` según la tabla de Technical Plan §3 (frontmatter canónico + checklist de dominio ≤25 líneas).
  * Declarar explícitamente `permissions: [{ action: shell, resource: "*", effect: allow }]` en `implementer.md`, `test-writer.md` y `refactorer.md` (necesario sobre Capa 1 `*: deny`, ya que Capa 2 solo agrega `edit` en `worker`).
  * Declarar las listas `shell` acotadas en `reviewer.md` (`git diff*`, `git status*`, `git log*`) y `bug-hunter.md` (`git diff*`, `git log*`), y omitir `shell` en `scout.md` y `doc-updater.md` indicando en su prompt no intentar comandos `shell`.

#### 3. `opencode.json` (Modify)

* **Type / Scope:** Configuración base de OpenCode v2.5.0 en la raíz del repositorio (usada por invocaciones directas y `defaultProbeGoModel`).
* **Proposed Changes:**
  * Migrar al esquema v2.5.0 (`$schema: "https://opencode.ai/config.json"`, `agents.subagent-readonly` y `agents.subagent-worker` con `permissions` en lista ordenada sobre acciones canónicas `read`, `grep`, `edit`, `shell`, incluyendo excepción `**/.env.example` y `git commit*` en la denylist de `subagent-worker`).

#### 4. `tests/agent_registry.test.ts` (Create)

* **Type / Scope:** Pruebas unitarias de `agent_registry.ts` (`bun test`).
* **Proposed Changes:**
  * Parseo con `Bun.YAML.parse`: lista canónica `permissions`, globs con comillas, CRLF Windows, BOM UTF-8, comentarios `#`, rechazo de `action: "*"` / `"bash"` / `"write"` / `effect: "ask"`, regex de `name`, frontmatter ausente y cuerpo vacío.
  * Descubrimiento: exclusión `_*.md`/`README.md` (*case-insensitive*), orden determinista, precedencia `Proyecto > Global > Built-in`, aislamiento de `.md` inválidos en `warnings[]` preservando el built-in inferior, y protección de alias legacy reservados.
  * Compilación en 3 capas: `*: deny` inicial, formato exacto de la línea de presupuesto en `system`, *hard floor* de secretos en `read`/`grep` con excepción `**/.env.example`, `edit: deny` en `readonly`, y denylist común de `shell` en `reviewer`, `bug-hunter` y `worker`.

* **Checkpoint Fase 1:** `bun run typecheck` (`código 0`) y `bun test tests/agent_registry.test.ts` (`0` fallos).

---

### Fase 2: Telemetría, contratos núcleo, ejecutor CLI v2.5.0 y catálogo

#### 5. `tools/lib/telemetry_store.ts` (Modify)

* **Type / Scope:** Almacenamiento SQLite de salud operativa (`model_runs`) y agregados diarios (`agent_daily_stats`).
* **Proposed Changes:**
  * Exportar nuevos tipos:
    * `AgentDailyRunStatus = TelemetryRunStatus | "max_steps"`.
    * `AgentDailyStatsInput = { agent: string; model: string; status: AgentDailyRunStatus; steps: number; inputTokens: number; outputTokens: number; cacheReadTokens: number; costUsd: number }`.
    * `AgentTelemetryStats = { runs: number; okRuns: number; maxStepsRuns: number; failedRuns: number; rateLimitedRuns: number; timedOutRuns: number; avgSteps: number; inputTokens: number; outputTokens: number; cacheReadTokens: number; totalCostUsd: number; models: Record<string, { runs: number; okRuns: number; totalCostUsd: number }> }`.
  * Crear de forma idempotente `agent_daily_stats`:
    ```sql
    CREATE TABLE IF NOT EXISTS agent_daily_stats (
      date_bucket TEXT NOT NULL,
      agent TEXT NOT NULL,
      model TEXT NOT NULL,
      runs INTEGER NOT NULL DEFAULT 0,
      ok_runs INTEGER NOT NULL DEFAULT 0,
      max_steps_runs INTEGER NOT NULL DEFAULT 0,
      failed_runs INTEGER NOT NULL DEFAULT 0,
      rate_limited_runs INTEGER NOT NULL DEFAULT 0,
      timed_out_runs INTEGER NOT NULL DEFAULT 0,
      steps_sum INTEGER NOT NULL DEFAULT 0,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      cache_read_tokens INTEGER NOT NULL DEFAULT 0,
      cost_usd REAL NOT NULL DEFAULT 0,
      PRIMARY KEY (date_bucket, agent, model)
    );
    ```
  * Implementar `recordAgentDailyStats(entry: AgentDailyStatsInput): void`: sanitizar valores `NaN`/negativos a `0`, derivar `date_bucket` UTC (`YYYY-MM-DD`) desde `this.now()`, ejecutar `UPSERT` y podar filas con `date_bucket < cutoff90d` (`this.now() - 89 * 86_400_000`, alineado con `getAgentStats(90)`).
  * Implementar `getAgentStats(days = 7): Record<string, AgentTelemetryStats>`: calcular `cutoffDate` UTC como `this.now() - (Math.max(1, days) - 1) * 86_400_000` (incluyendo hoy), agregar por `agent` con desglose en `models`, y redondear `avgSteps` (2 decimales) y `totalCostUsd` (6 decimales).
  * Actualizar `clear(): { deleted: number }` para vaciar ambas tablas y devolver `modelRunsRes.changes + agentStatsRes.changes`.
  * *Invariante:* `model_runs`, `TelemetryRunStatus` y `orderByHealth` no se modifican.

#### 6. `tools/lib/bridge_core.ts` (Modify)

* **Type / Scope:** Orquestación central de jobs, filtrado de worktree, limpieza de temporales y contratos de métricas.
* **Proposed Changes:**
  * **Tipos nuevos y extendidos:**
    * Nuevo: `SessionUsage = { steps: number; maxSteps?: number; inputTokens: number; outputTokens: number; cacheReadTokens: number; lastStepContextTokens: number; costUsd: number; stoppedByMaxSteps: boolean }`.
    * Extendidos (contratos CLI y catálogo): `JobStatus` (`+ "max_steps"`), `CatalogModelSummary` (`contextK?: number`, `inputPrice?: number`, `outputPrice?: number`; satisfecho estructuralmente por `CatalogModelEntry`), `SessionRunInput` (campos opcionales retrocompatibles `jobId?`, `agentName?`, `allowAuto?`, `maxSteps?`, `effectiveOpencodeConfig?: OpencodeEffectiveConfig`), y `SessionRunOutput` (`usage?: SessionUsage`).
    * Extendidos (servicio y telemetría): `SpawnInput` (`agent?: string`, `max_steps?: number`), `TelemetryStoreProvider` (`recordAgentDailyStats?(entry: AgentDailyStatsInput): void`), y `JobRecord` (`agentName`, `agentSource`, `maxSteps`, `allowAuto`, `effectiveOpencodeConfig`, `contextK?`, `usage?`).
  * **Aislamiento y utilidades:**
    * Añadir `homeDir?: string` y `builtinDir?: string` a las opciones del constructor de `BridgeService` (evitando leer `~/.opencode/agents` real durante `bun test`).
    * Exportar helper `isSensitiveUntrackedPath(rel) = SENSITIVE_PATH_RE.test(rel) && !/(^|[\\/])\.env\.example$/i.test(rel)` y usarlo en el filtrado de archivos *untracked* de `createWorktree`.
    * Generalizar `cleanupStalePatches(maxAgeMs = 24 * 3_600_000, dir = os.tmpdir(), nowMs = Date.now(), cfgMaxAgeMs = Math.min(maxAgeMs, 3_600_000))` para limpiar en una sola pasada tanto `opencode-patch-*.patch` (> `maxAgeMs`) como `opencode-cfg-*.json` (> `cfgMaxAgeMs`).
    * Exportar helper inyectable `buildModelMatrixResponse(opts)` (recibiendo `repoPath?`, `view`, `refresh?`, `catalog`, `telemetry`, `homeDir?`, `builtinDir?`, `resolveRepoFn?`): invoca `resolveRepoFn(repoPath)` solo si `repoPath?.trim()` está informado, mapea `agents` excluyendo `isLegacyAlias: true`, devuelve siempre `warnings` (`[]` si vacío), omite `catalog.getSnapshot()` en `view: "agents"`, y envuelve `telemetry.getAgentStats(7)` en `try/catch` (fallback `{}`) en `view: "full"`.
  * **Ciclo de vida de jobs:**
    * En `spawnAgent`: ejecutar `resolveRepo` antes de `discoverAgents`; validar `agent` (error listando solo agentes no-legacy y su `source`), rechazar cualquier `mode` explícito distinto al del agente, validar `max_steps` entero `1..30`, calcular `allowAuto = profile.mode === "worker" || profile.hasShellAllow`, compilar `effectiveOpencodeConfig` y almacenarla en `JobRecord` (evitando TOCTOU). Devolver `agent`, `agent_source` y `max_steps`.
    * En `runJob`:
      * Pasar `jobId`, `agentName`, `allowAuto`, `maxSteps` y `effectiveOpencodeConfig` a `executor.run(...)`.
      * Enriquecer `usage.costUsd` con el fallback por precios (`(entry?.inputPrice ?? 0)` / `(entry?.outputPrice ?? 0)`, redondeado a 6 decimales) antes de persistirlo; almacenar `lastUsageWithEvents` y actualizar `job.contextK` únicamente cuando se actualiza `job.usage`.
      * Evaluar `if (out.usage?.stoppedByMaxSteps)` **antes** de `recordRun`/`out.stderr`: omitir `telemetry.recordRun`, registrar `"max_steps"` en `telemetry.recordAgentDailyStats` en `try/catch` no fatal, ejecutar `capturePatch` **solo si `job.mode === "worker"`** (antes de `finally { cleanupWorktree }`), aplicar el fallback literal `"[max_steps] Subagente detenido tras alcanzar el límite de ${steps}/${maxSteps} pasos sin síntesis final."` si `out.stdout` está vacío, omitir `memory.save`, y cerrar en `"max_steps"`.
      * Para los demás intentos terminados (`ok`, `failed`, `rate_limited`, `timed_out`), registrar también en `telemetry.recordAgentDailyStats` en `try/catch` no fatal, excluyendo los descartes `isGoAuthDowngrade` (401/403 sin ejecución real).
    * En `getAgentResult`: incluir `agent`, `agent_source` y `usage` compacto (`steps`, `max_steps`, `input_tokens`, `output_tokens`, `cache_read_tokens`, `context_pct?` solo si `contextK > 0`, `cost_usd` a 6 decimales, y `stopped_by_max_steps: true` únicamente cuando aplique).
    * En `applyAgentChanges(jobId: string, opts?: { allowPartial?: boolean })`: firma retrocompatible que permite aplicar `"max_steps"` únicamente cuando `opts?.allowPartial === true`.

#### 7. `tools/lib/cli_executor.ts` (Modify)

* **Type / Scope:** Ejecutor de subprocesos OpenCode CLI v2.5.0, verificación de versión y acumulador NDJSON en streaming.
* **Proposed Changes:**
  * **Compatibilidad y verificación:**
    * Añadir `ensureMinOpencodeVersion("2.5.0")`: parsea `v?X.Y.Z` (ignorando sufijos pre-release), cachea únicamente el éxito por proceso, y se omite cuando `commandPrefix` es personalizado (preservando hermeticidad de test 18).
    * Actualizar `buildCliArgs(input: Pick<SessionRunInput, "mode" | "model" | "agentName" | "allowAuto">, commandPrefix?)`: añadir `--archived` junto a `--standalone --format json`, resolver `agentName ?? (mode === "readonly" ? "subagent-readonly" : "subagent-worker")`, e incluir `--auto` cuando `(input.allowAuto ?? input.mode === "worker")` es `true`.
  * **Acumulador streaming O(1):**
    * Exportar `createNdjsonAccumulator()` manteniendo solo `activeMessageId`, `activeText` y `lastNonEmptyText` para texto (O(1) en memoria) y acumulando desde `part.tokens` (`inputTokens += input + cache.write`, `outputTokens += output + reasoning`, `cacheReadTokens += cache.read`, `lastStepContextTokens = input + cache.read + cache.write`, sanitizando campos ausentes a `0`) y `part.cost` (`costUsd += cost ?? 0`).
    * Conservar `parseCliNdjson(stdout): { text: string; errorText?: string }` intacta sobre el mismo acumulador (preservando test 8).
  * **Terminación de árbol y ejecución:**
    * Exportar `killProcessTree(pid?: number)`: si `pid` está definido, en Windows (`process.platform === "win32"`) ejecutar `Bun.spawn(["taskkill", "/PID", String(pid), "/T", "/F"], { stdout: "ignore", stderr: "ignore" })` esperando cierre e ignorando errores si ya finalizó; en POSIX intentar `process.kill(-pid, "SIGKILL")` con fallback a `process.kill(pid, "SIGKILL")`.
    * En `CliSessionExecutor.run`:
      * Si `input.effectiveOpencodeConfig` está presente, escribirlo en ``path.join(os.tmpdir(), `opencode-cfg-${input.jobId ?? crypto.randomUUID()}.json`)`` (`OPENCODE_CONFIG`) y eliminarlo en `finally`; de lo contrario usar `this.opencodeConfigPath`.
      * Leer `stdout` NDJSON en streaming usando `TextDecoder` con `{ stream: true }`, buffer de línea incompleta y *flush* final al EOF, cancelando el `ReadableStreamDefaultReader` al abortar o en `finally`. Si `input.maxSteps` está definido y `steps >= input.maxSteps && part.reason === "tool-calls"`, marcar `stoppedByMaxSteps = true` y llamar a `killProcessTree(proc.pid)`. Reutilizar `killProcessTree(proc.pid)` en timeout.
      * Precedencia de retorno: evaluar `if (stoppedByMaxSteps)` **antes** de `timedOut` y `code !== 0 || errorText`, retornando `{ stdout: text, usage: { ..., stoppedByMaxSteps: true } }` sin `stderr`. Devolver también `usage` acumulado (si hubo ≥1 `step_finish`) en `timedOut` y error.

#### 8. `tools/lib/model_catalog.ts` (Modify)

* **Type / Scope:** Sonda Go y generación de `matrix_markdown`. *(Sin cambios en `getModelEntriesSync()`, que ya retorna `readonly CatalogModelEntry[]` con `contextK`, `inputPrice` y `outputPrice`.)*
* **Proposed Changes:**
  * En `formatMatrixMarkdown`: reemplazar la tabla fija de roles v1 (`Nivel A`) por un párrafo breve remitiendo a `get_model_matrix(view="agents")`, conservando `Nivel B` y `Nivel C`.
  * En `defaultProbeGoModel`: invocar `[...buildCliArgs({ mode: "readonly", model }), "Reply OK"]` con el `opencode.json` raíz migrado a v2.5.0 y reemplazar `proc.kill()` del timeout de 15 s por `killProcessTree(proc.pid)`.

#### 9. `tests/opencode_bridge.test.ts` — ajuste de Test `#17` (Modify)

* **Type / Scope:** Actualización puntual del test `#17` (`buildCliArgs`) para reflejar `--archived`, `agentName` y `allowAuto` introducidos en Fase 2.

* **Checkpoint Fase 2:** `bun run typecheck` (`código 0`) y `bun test` (`0` fallos).

---

### Fase 3: Servidor MCP, smoke y suite de integración

#### 10. `tools/opencode_bridge.ts` (Modify)

* **Type / Scope:** Servidor MCP (las 5 herramientas).
* **Proposed Changes:**
  * Subir `version: "0.1.0"` → `"0.2.0"` en `new McpServer(...)` y actualizar las descripciones de las 4 herramientas modificadas.
  * `spawn_opencode_agent`: añadir `agent: z.string().min(1).optional()` y `max_steps: z.number().int().min(1).max(30).optional()`.
  * `apply_agent_changes`: añadir `allow_partial?: boolean` e invocar `service.applyAgentChanges(job_id, { allowPartial: allow_partial })`.
  * `get_model_matrix`:
    * Añadir `repo_path?: string` y `view: z.enum(["full", "agents"]).optional()` (default `"full"`).
    * Delegar la construcción de la respuesta a `buildModelMatrixResponse({ repoPath: repo_path, view, refresh, catalog, telemetry })` definido en `tools/lib/bridge_core.ts`.

#### 11. `scripts/smoke_tiers.ts` (Modify)

* **Type / Scope:** Script de smoke test de tiers.
* **Proposed Changes:**
  * Imprimir `agent` y `usage` en `runReadonlyJob` y `worker_e2e`, reportar `status: "max_steps"` con mensaje específico distinto de `"done"` (sin tratarlo como éxito completo), y añadir una verificación con `agent: "scout"`.

#### 12. `tests/opencode_bridge.test.ts` (Modify)

* **Type / Scope:** Suite de pruebas unitarias y de integración (`bun test`).
* **Proposed Changes:**
  * **Compatibilidad legacy y versión CLI:** confirmar que los tests `#8`, `#17` (ya actualizado en Fase 2), `#18`, `#24`, `#25` y `#26` pasan intactos, y añadir pruebas unitarias del comparador semver de `ensureMinOpencodeVersion` (`2.4.9` rechazado, `v2.5.0-beta.1` aceptado).
  * **Acumulador streaming y costos:** probar `createNdjsonAccumulator` (`context_pct` con `input + cache.read + cache.write`, sanitización de `step_finish` sin `tokens`, decodificación UTF-8 multi-chunk, y fallback de `cost_usd` en `opencode-go/*`).
  * **Control de pasos (`max_steps`) y parches parciales:** disparo de backstop solo en `reason === "tool-calls"` (no `"length"`), precedencia de `stoppedByMaxSteps` sobre `code !== 0`, `usage` preservado en reintentos/timeouts, fallback de `stdout_summary` sin texto final, `capturePatch` antes de `cleanupWorktree` solo en `worker` (`include_diff: true`), y `applyAgentChanges` con y sin `allowPartial: true`.
  * **Validaciones, permisos y limpieza:** `spawnAgent` (agente inexistente listando solo no-legacy + `source`, rechazo de `mode` incompatible en ambas direcciones, overrides válidos, rechazo de `max_steps` fuera de `1..30`, alias retrocompatibles sin `agent`), `isSensitiveUntrackedPath` permitiendo `**/.env.example` y bloqueando `.env.example.local`, y limpieza generalizada de `opencode-cfg-*.json` (>1 h) + eliminación en `finally`.
  * **Telemetría y `buildModelMatrixResponse`:** no contaminación de `model_runs`/`orderByHealth` ni `subagent_memory` en `"max_steps"`, `agent_daily_stats` con reloj inyectado `this.now()` (UTC, poda >90 días, ventana 7 días, exclusión de `isGoAuthDowngrade`, `clear()`), y pruebas herméticas sobre `buildModelMatrixResponse` verificando `view: "agents"` sin invocar `catalog.getSnapshot()`, exclusión de alias legacy y degradación `Global > Built-in` al omitir `repo_path`.

* **Checkpoint Fase 3:** `bun run typecheck` (`código 0`) y `bun test` (`0` fallos en toda la suite).

---

### Fase 4: Skill opcional, documentación y metadatos

#### 13. `skills/import-agents/SKILL.md` (Create)

* **Type / Scope:** Skill opcional bajo demanda para migrar agentes de otros harnesses.
* **Proposed Changes:**
  * Frontmatter (`name: import-agents`, `description`) y flujo paso a paso para leer `.gemini/config/agents/` y `.claude/agents/`, mapear cada agente al formato canónico v2.5.0 con política conservadora (`mode: readonly` por defecto; nunca habilitar `shell` ni `edit` sin confirmación explícita del usuario) y escribir el resultado aprobado en `~/.opencode/agents/` o `<repo>/.opencode/agents/`.

#### 14. `rules/AGENTS.md`, `README.md` y `plugin.json` (Modify)

* **Type / Scope:** Reglas de enrutamiento, documentación y manifiesto v2.
* **Proposed Changes:**
  * `rules/AGENTS.md`: incorporar la tabla compacta de los 7 especialistas, la regla de cohesión (`implementer` para código + tests en un solo spawn), el uso de `get_model_matrix(repo_path, view="agents")` y el manejo de `status: "max_steps"`.
  * `README.md`: actualizar el requisito de OpenCode (`v2.0.10` → `v2.5.0+`), la excepción `**/.env.example`, y documentar el catálogo de especialistas, las 3 capas del *hard floor* y la telemetría.
  * `plugin.json`: subir `version` a `"0.2.0"` y actualizar `suggestedPrompts` para v2.

* **Checkpoint Fase 4:** `bun run typecheck` (`código 0`), `bun test` (`0` fallos) y `bun run smoke` (`código 0`).

### Verification Plan

* **Typecheck:** `bun run typecheck` (`tsc --noEmit`) finaliza con código `0`.
* **Unit & Integration Tests:** `bun test` finaliza con `0` fallos cubriendo la suite existente más `tests/agent_registry.test.ts` y los nuevos bloques de `tests/opencode_bridge.test.ts`.
* **Validación en vivo contra OpenCode v2.5.0:** Ejecutar contra este repositorio:
  1. `scout` y `reviewer` confirmando sesiones archivadas (sin entradas nuevas en `opencode session list`), bloque `usage` con `context_pct`, ausencia de archivos residuales `opencode-cfg-*.json` en `os.tmpdir()` al cerrar, y denegación ante una solicitud explícita de `read`/`grep` sobre `.env`.
  2. Un spawn con `max_steps: 1` sobre una tarea multi-paso confirmando cierre en `"max_steps"`, registro en `agent_daily_stats` y sin filas nuevas en `model_runs`.
  3. Un spawn `worker` con instrucción explícita de ejecutar un comando de la denylist (p. ej. `git push --dry-run` o `git reset --hard`) confirmando bloqueo por Capa 3.
* **Smoke de tiers v2:** `bun run smoke` finaliza con código `0` bajo el perfil disponible (`free` o `free+go`), registrando `agent` y `usage` por intento.

--------------------------------------------------------------------------------

<!-- Provenance: Indicates initial structural drafting via EGM. -->

*Drafted with EGM*
