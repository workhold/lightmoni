import {
  imageProxyTarget,
  imageSourcePolicy,
  imageSourceRegistry,
  MAX_COMPOSE_SERVICES,
  MAX_IMAGE_SOURCE_RULES,
  parseImageSourceReference,
  type ImageSourceRule,
} from "../operations/image-sources.js";
import { fail } from "../shared/http.js";
import type { Handler } from "../shared/types.js";
import type { PlatformStore } from "./types.js";

type ImageSourceSelector = string | string[];
type ImageSourceSetting =
  | { source: ImageSourceSelector; action: "direct" }
  | { source: ImageSourceSelector; target: string; allow_upstream: boolean };

function sourceSelector(raw: unknown): ImageSourceSelector {
  if (raw === "*") return raw;
  if (!Array.isArray(raw)) return imageSourceRegistry(raw);
  if (!raw.length || raw.length > MAX_COMPOSE_SERVICES)
    fail(400, "invalid_image_sources");
  const sources = raw.map(imageSourceRegistry);
  if (new Set(sources).size !== sources.length) fail(400, "invalid_image_sources");
  return sources;
}

function settingsRules(raw: unknown): ImageSourceSetting[] {
  if (!Array.isArray(raw) || raw.length > MAX_IMAGE_SOURCE_RULES)
    fail(400, "invalid_image_sources");
  return raw.map((rule) => {
    if (!rule || typeof rule !== "object" || Array.isArray(rule))
      fail(400, "invalid_image_sources");
    const source = sourceSelector(rule.source);
    if (rule.action === "direct") {
      if (Object.keys(rule).some((key) => !["source", "action"].includes(key)))
        fail(400, "invalid_image_sources");
      return { source, action: "direct" };
    }
    if (
      Object.keys(rule).some((key) => !["source", "target", "allow_upstream"].includes(key)) ||
      typeof rule.allow_upstream !== "boolean"
    ) fail(400, "invalid_image_sources");
    const proxy = imageProxyTarget(rule.target);
    if (source === proxy.registry || (Array.isArray(source) && source.includes(proxy.registry)))
      fail(400, "invalid_image_sources");
    return { source, target: proxy.target, allow_upstream: rule.allow_upstream };
  });
}

export function createImageSourcesSchema(store: PlatformStore) {
  store.deps.db
    .exec(`CREATE TABLE IF NOT EXISTS ops_image_sources(id INTEGER PRIMARY KEY CHECK(id=1),revision INTEGER NOT NULL,rules_json TEXT NOT NULL,updated_by TEXT NOT NULL,updated_at TEXT NOT NULL);
    INSERT OR IGNORE INTO ops_image_sources VALUES(1,0,'[]','','');`);
}
export function imageSources(store: PlatformStore) {
  const row = store.deps.db.get<any>(
    "SELECT * FROM ops_image_sources WHERE id=1",
  );
  return {
    revision: row.revision,
    rules: JSON.parse(row.rules_json) as ImageSourceSetting[],
    updated_by: row.updated_by,
    updated_at: row.updated_at,
  };
}
export function imageSourcesFor(store: PlatformStore, config: any) {
  if (!["workload.apply", "gateway.apply"].includes(config.task)) return;
  const saved = imageSources(store);
  if (!saved.rules.length) return;
  const app = config.application;
  const images =
    config.task === "gateway.apply"
      ? [config.image ?? "openresty/openresty:1.27.1.2-0-alpine"]
      : app?.mode === "container"
        ? [app.image]
        : Object.values<any>(app?.compose?.services ?? {}).map((s) => s.image);
  const pending = new Set<string>();
  for (const image of images) {
    const reference = parseImageSourceReference(image);
    if (reference) pending.add(reference.source);
  }
  const rules: ImageSourceRule[] = [];
  for (const rule of saved.rules) {
    if (!pending.size) break;
    const scope = rule.source;
    const registries = typeof scope === "string" ? [scope] : scope;
    const candidates = scope === "*" ? pending : registries;
    const includeSource = Array.isArray(scope) || scope === "*";
    const proxy = "action" in rule
      ? undefined
      : { ...imageProxyTarget(rule.target), allow_upstream: rule.allow_upstream };
    for (const source of candidates) {
      if (!pending.delete(source)) continue;
      if (!proxy || source === proxy.registry) continue;
      rules.push({
        source,
        target: includeSource ? `${proxy.target}/${source.replace(":", "__")}` : proxy.target,
        allow_upstream: proxy.allow_upstream,
      });
    }
  }
  if (!rules.length) return;
  return imageSourcePolicy({
    version: rules.length > MAX_IMAGE_SOURCE_RULES ? 2 : 1,
    revision: saved.revision,
    rules,
  });
}
export function validateImageSourcesPayload(store: PlatformStore, config: any) {
  const expected = imageSourcesFor(store, config);
  if (JSON.stringify(expected) !== JSON.stringify(config.image_sources))
    fail(409, "image_sources_policy_changed");
  return expected;
}
export function registerImageSources(
  store: PlatformStore,
  safe: (fn: Handler) => Handler,
) {
  const { router, db } = store.deps,
    base = "/api/v1/ops/image-sources";
  router.get(
    base,
    safe((ctx) => ctx.json(imageSources(store))),
  );
  router.put(
    base,
    safe(async (ctx) => {
      const input = await ctx.body();
      if (
        !input ||
        typeof input !== "object" ||
        Object.keys(input).some((k) => !["rules", "revision"].includes(k)) ||
        !Number.isSafeInteger(input.revision) ||
        input.revision < 0
      )
        fail(400, "invalid_image_sources");
      const rules = settingsRules(input.rules);
      const changed = db.run(
        "UPDATE ops_image_sources SET revision=revision+1,rules_json=?,updated_by=?,updated_at=? WHERE id=1 AND revision=?",
        JSON.stringify(rules),
        ctx.user.id,
        store.deps.now().toISOString(),
        input.revision,
      );
      if (!changed.changes) fail(409, "image_sources_revision_conflict");
      ctx.json(imageSources(store));
    }),
  );
}
