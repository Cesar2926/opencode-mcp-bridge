---
name: import-agents
description: Migra agentes personalizados existentes desde .gemini/config/agents/ o .claude/agents/ al formato canónico Markdown v2.5.0 de opencode-mcp-bridge (~/.opencode/agents/ o <repo>/.opencode/agents/) con aprobación explícita.
---

# Importar Agentes a `opencode-mcp-bridge` (v2.5.0)

Convierte definiciones existentes de otros harnesses al formato Markdown con frontmatter YAML de `opencode-mcp-bridge` bajo supervisión del usuario.

## 1. Rutas de origen soportadas (bajo demanda)

Escanea únicamente cuando el usuario solicite migrar sus agentes:
* Globales: `~/.gemini/config/agents/*.md`, `~/.claude/agents/*.md`
* Por repositorio: `<repo>/.gemini/agents/*.md`, `<repo>/.claude/agents/*.md`

Ignora `_*.md` y `README.md`.

## 2. Esquema canónico de destino (OpenCode v2.5.0)

* **Precedencia:** `<repo>/.opencode/agents/<name>.md` > `~/.opencode/agents/<name>.md` > built-ins del plugin.
* **Frontmatter requerido:**
  * `name`: debe cumplir `/^[a-z0-9][a-z0-9_-]*$/` y **no** usar los nombres reservados `subagent-readonly` ni `subagent-worker`.
  * `description`: 1 línea no vacía.
  * `mode`: `readonly` (default) | `worker`.
  * `tier`: `free` (default en `readonly`) | `fast` (default en `worker`) | `reasoning`.
  * `max_steps`: entero `1..30` (defaults: `8` en `readonly`, `12` en `worker`).
  * `tags` *(opcional)*: lista de palabras clave de dominio para mejorar el emparejamiento cuando se use `agent: "auto"`.
  * `preferred_models` *(opcional)*: lista de modelos preferidos (`provider/id` o `id`) dentro del tier cuando estén sanos.
  * `exclude_family` *(opcional)*: familia de modelos a excluir para este agente.
  * `allow_escalation` *(opcional)*: booleano (`true` por defecto); pon `false` si este agente no debe escalar de tier automáticamente.
  * `idle_timeout_sec` *(opcional)*: entero `10..600` para ajustar el watchdog de inactividad en agentes con comandos largos.
  * `permissions` *(opcional)*: lista ordenada *last-match-wins* de `{ action, resource, effect }` usando únicamente las 9 acciones canónicas (`read`, `glob`, `grep`, `list`, `edit`, `shell`, `external_directory`, `question`, `subagent`) y `effect: "allow" | "deny"`.

## 3. Política conservadora de conversión

1. **Principio de mínimo privilegio:** asigna `mode: readonly` y **omite `shell` y `edit` por defecto**.
2. **Sin inferencia peligrosa:** nunca traduzcas herramientas desconocidas o genéricas (MCPs externos, subagentes nativos, comandos amplios) a `shell` ni habilites `edit` sin confirmación explícita del usuario.
3. Si el agente origen depende de MCPs o herramientas exclusivas de Antigravity/Claude Code sin equivalente en OpenCode, informa al usuario que conviene mantenerlo como agente nativo del orquestador en lugar de portarlo.

## 4. Flujo de aprobación y verificación

1. Presenta al usuario el borrador `.md` completo de cada agente convertido junto con la ruta destino propuesta (`~/.opencode/agents/<name>.md` o `<repo>/.opencode/agents/<name>.md`) y las diferencias de permisos respecto al original.
2. Escribe los archivos **solo después** de recibir aprobación explícita.
3. Ejecuta `get_model_matrix(repo_path=..., view="agents")` para confirmar que los agentes aparecen descubiertos sin entradas en `warnings[]`.
