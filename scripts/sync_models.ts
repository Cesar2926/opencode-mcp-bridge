import { ModelCatalogManager } from "../tools/lib/model_catalog.ts";

const manager = new ModelCatalogManager();
const snap = await manager.refresh();

console.log(
  JSON.stringify(
    {
      profile: snap.profile,
      source: snap.source,
      updated_at: snap.updatedAt,
      ttl_hours: snap.ttlHours,
      env_vars: snap.envVars,
      cache_files: manager.getCachePaths(),
      models_count: snap.models.length,
    },
    null,
    2,
  ),
);
