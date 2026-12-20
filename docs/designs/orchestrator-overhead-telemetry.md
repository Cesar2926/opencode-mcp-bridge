# Telemetría de Overhead del Orquestador (Antigravity)

* **Author:** Cesar Ostos
* **Status:** Implemented
* **Date:** 2026-12-20

--------------------------------------------------------------------------------

## Overview

El objetivo declarado del plugin es *optimizar el consumo de token de
Antigravity*, es decir, los tokens del **orquestador**. Hasta ahora toda la
telemetría (`usage`, `agent_daily_stats`) medía únicamente el lado del
**subagente OpenCode** (tokens/costo desde `step_finish`). Este documento añade
la pieza que faltaba: **medir el lado del orquestador por proxy**, contabilizando
el tráfico MCP que cruza hacia Antigravity.

## The Problem

No se puede "comparar" (ni demostrar ahorro) si no se mide la magnitud que se
quiere optimizar. El coste real de delegar, desde el punto de vista del
orquestador, es:

1. **`task`** que Antigravity escribe para delegar (tokens de salida propios).
2. **Respuesta de `spawn_opencode_agent`** (ack inmediato).
3. **Cada respuesta de `get_agent_result`** (sondas/polls), incluido el bloque
   `routing` y, opcionalmente, `diff_preview` (`include_diff`).
4. **Respuesta de `apply_agent_changes`**.

Antigravity no expone su contador de tokens al plugin, por lo que se usa un
proxy fiel: **los bytes de las peticiones y respuestas MCP**.

## Métrica

Por cada job se acumula un objeto `OrchestratorOverhead` (en memoria):

| Campo | Significado |
| :--- | :--- |
| `taskChars` | Longitud en caracteres del `task` enviado por el orquestador. |
| `spawnResponseChars` | Bytes JSON de la respuesta de `spawn_opencode_agent`. |
| `resultResponseChars` | Suma de bytes JSON de todas las respuestas de `get_agent_result`. |
| `applyResponseChars` | Suma de bytes JSON de las respuestas de `apply_agent_changes`. |
| `diffPreviewChars` | Bytes del `diff_preview` devuelto (subset de `resultResponseChars`). |
| `includeDiffUsed` | Si el orquestador pidió `include_diff: true`. |
| `polls` | Número de llamadas a `get_agent_result` (sondas). |

Estimación de tokens (heurística `chars / 4`):

```
estimated_tokens = ceil((taskChars + spawnResponseChars + resultResponseChars + applyResponseChars) / 4)
```

> `diffPreviewChars` **no** se suma al total (ya está contenido en
> `resultResponseChars`); solo sirve para diagnóstico. El bloque `orchestrator`
> devuelto dentro de `get_agent_result` tampoco se contabiliza a sí mismo.

## Superficie MCP (aditiva, sin cambiar comportamiento)

* **`get_agent_result`** añade un bloque `orchestrator` compacto:
  `{ task_chars, spawn_response_chars, result_response_chars,
  apply_response_chars, diff_preview_chars, include_diff_used, polls,
  estimated_tokens }`, y un bloque `usage_total` con la **suma de tokens/costo
  de todos los intentos** (reintentos y handoffs): `{ attempts, steps,
  input_tokens, output_tokens, cache_read_tokens, cost_usd }` (complementario a
  `usage`, que sigue reflejando solo el intento final).
* **`get_model_matrix(view="full")`** añade `orchestrator_overhead` (agregado
  por especialista, ventana de 7 días).

## Persistencia (`orchestrator_daily_stats`)

Tabla nueva en `telemetry.db` con clave `(date_bucket, agent, model)` y
retención de 90 días (UTC). Semántica de escritura:

* Se registra **una vez por job** la primera vez que el orquestador lee el
  estado terminal (`get_agent_result` con `status !== "running"`), con
  `runs += 1` y la suma de `task/spawn/result/polls/estimated`.
* Si después se llama a `apply_agent_changes`, se hace un incremento de
  `apply_response_chars` y `estimated_tokens` sobre la misma fila (sin
  incrementar `runs`).

`getOrchestratorStats(days = 7)` agrega por `agent` con desglose en `models`.

## Cómo medir y comparar

```bash
bun run bench                 # dry: ejecutor en memoria, sin cuota
bun run bench --live          # real: consume cuota OpenCode/Go
bun run bench --repo <dir>    # apunta a un repo concreto (live)
bun run bench --direct-chars 4000   # baseline "directa" estimada
```

El script imprime JSON y escribe `orchestrator-overhead-report.csv` con, por
tarea: `polls`, `task_chars`, `result_response_chars`, `apply_response_chars`,
`orchestrator_tokens`, `subagent_input_tokens`, `subagent_output_tokens`,
`subagent_cost_usd` y `direct_baseline_chars`.

Para la comparación A/B: `orchestrator_tokens` + `subagent_input/output_tokens`
es el coste de **delegar**; `direct_baseline_tokens` es el coste estimado de
**hacerlo directo**. Si `direct_baseline` se informa, el script calcula
`delta_vs_direct_tokens = direct - (orchestrator + subagent)`.

## Limitaciones conocidas

* `usage` (subagente) refleja **solo el intento final** del job; para el total
  usa `usage_total`, que suma los tokens/costo de todos los intentos con
  eventos `step_finish` (los intentos que fallan antes de emitir eventos no
  aportan tokens medibles y quedan fuera de la suma).
* El `task` que se mide es el crudo que envía el orquestador (`input.task`), no
  el prompt efectivo que recibe el subagente (que añade memoria/continuación).
* La estimación `chars / 4` es una heurística; no sustituye el contador real de
  tokens de Antigravity si estuviera disponible.
