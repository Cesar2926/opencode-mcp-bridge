import { existsSync } from "node:fs";
import path from "node:path";

/**
 * Resuelve la raíz del plugin priorizando PLUGIN_ROOT y buscando plugin.json hacia arriba.
 */
export function resolvePluginRoot(
  fromDir = import.meta.dir,
  env: Record<string, string | undefined> = process.env,
): string {
  const fromEnv = env.PLUGIN_ROOT?.trim();
  if (fromEnv) {
    return path.resolve(fromEnv);
  }

  let dir = path.resolve(fromDir);
  for (let i = 0; i < 4; i++) {
    if (existsSync(path.join(dir, "plugin.json"))) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return path.resolve(fromDir, "..", "..");
}

/**
 * Resuelve el directorio persistente de datos/caché priorizando PLUGIN_DATA.
 */
export function resolvePluginDataDir(
  fromDir = import.meta.dir,
  env: Record<string, string | undefined> = process.env,
): string {
  const fromEnv = env.PLUGIN_DATA?.trim();
  if (fromEnv) {
    return path.resolve(fromEnv);
  }
  return path.join(resolvePluginRoot(fromDir, env), ".cache");
}
