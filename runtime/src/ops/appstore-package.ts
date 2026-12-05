import { verify, type KeyObject } from "node:crypto";
import { z } from "zod";
import { desiredJSON } from "../shared/desired-state.js";
import { fail } from "../shared/http.js";

export const bundleLimit = 512 * 1024;

const id = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/).refine((value) => value !== "constructor");
const serviceName = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$/).refine((value) => value !== "constructor");
const environmentName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/);
const parameterKey = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/);
const version = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/);
const image = z.string().max(512).regex(/^(?:[a-z0-9.-]+(?::[0-9]+)?\/)?[a-z0-9][a-z0-9._/-]*(?::[A-Za-z0-9_][A-Za-z0-9_.-]{0,127})?(?:@sha256:[a-f0-9]{64})?$/);
const path = z.string().max(200).regex(/^\/(?:[A-Za-z0-9_-][A-Za-z0-9._-]*\/)*[A-Za-z0-9_-][A-Za-z0-9._-]*$/);
const title = z.string().min(1).max(120);
const description = z.string().min(1).max(500);
const website = z.string().max(500).regex(/^https:\/\/[A-Za-z0-9.-]+(?:\/[^\s?#]*)?$/);

const parameter = z.strictObject({
  key: parameterKey,
  label: title,
  label_en: title.optional(),
  type: z.enum(["string", "password", "secret", "number"]),
  required: z.boolean().optional(),
});
const recipe = z.strictObject({
  name: title,
  description,
  description_en: description.optional(),
  homepage: website.optional(),
  category: z.enum(["database", "middleware", "devops", "ai", "tools", "web", "search", "storage"]),
  architectures: z.array(z.enum(["amd64", "arm64"])).min(1).max(2),
  resources: z.strictObject({ cpu: z.number().min(0.01).max(128), memory_mb: z.number().int().min(16).max(262144) }),
  parameters: z.array(parameter).max(20).optional(),
  services: z.record(serviceName, z.strictObject({
    environment: z.record(environmentName, z.union([
      z.string().max(4096).regex(/^[^\0\r\n]*$/),
      z.strictObject({ parameter: parameterKey }),
    ])).optional(),
    volumes: z.array(z.strictObject({ name: id, target: path })).max(16).optional(),
  })),
  ports: z.array(z.strictObject({
    name: id,
    service: serviceName,
    container_port: z.number().int().min(1).max(65535),
    protocol: z.enum(["tcp", "udp"]),
    app_protocol: z.enum(["http", "https", "tcp", "udp"]),
  })).max(20),
});
const release = z.strictObject({
  version,
  images: z.record(serviceName, image),
  upgrade_from: z.array(version).max(100).optional(),
});

export const catalogManifestSchema = z.strictObject({
  schema_version: z.literal(1),
  revision: z.number().int().positive(),
  apps: z.array(z.strictObject({ id, recipe: recipe.optional(), releases: z.array(release).min(1).max(200) })).min(1).max(250),
});

export type CatalogManifest = z.infer<typeof catalogManifestSchema>;
export type CatalogApp = CatalogManifest["apps"][number];
export type CatalogRelease = CatalogApp["releases"][number];

const envelopeSchema = z.strictObject({
  payload: z.string().min(1).max(bundleLimit).regex(/^[A-Za-z0-9+/]+={0,2}$/),
  signature: z.string().length(88).regex(/^[A-Za-z0-9+/]+==$/),
});

export function verifyCatalogBundle(raw: string, key: KeyObject) {
  if (Buffer.byteLength(raw) > bundleLimit) fail(413, "catalog_bundle_too_large");
  let checked: ReturnType<typeof envelopeSchema.safeParse>;
  try {
    checked = envelopeSchema.safeParse(JSON.parse(raw));
  } catch {
    return fail(400, "invalid_catalog_bundle");
  }
  if (!checked.success) fail(400, "invalid_catalog_bundle");
  const { payload, signature } = checked.data;
  const bytes = Buffer.from(payload, "base64");
  if (!verify(null, bytes, key, Buffer.from(signature, "base64"))) fail(400, "invalid_catalog_signature");
  let parsed: ReturnType<typeof catalogManifestSchema.safeParse>;
  try {
    parsed = catalogManifestSchema.safeParse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
  } catch {
    return fail(400, "unsupported_catalog_manifest");
  }
  if (!parsed.success) fail(400, "unsupported_catalog_manifest");
  validateCatalogManifest(parsed.data);
  return parsed.data;
}

function sameNames(left: string[], right: string[]) {
  return left.length === right.length && left.every((value) => right.includes(value));
}

export function validateCatalogManifest(manifest: CatalogManifest) {
  const apps = new Set<string>();
  for (const app of manifest.apps) {
    if (apps.has(app.id)) fail(400, "invalid_catalog_manifest");
    apps.add(app.id);
    const names = Object.keys(app.releases[0].images);
    const versions = app.releases.map((entry) => entry.version);
    if (names.length === 0 || names.length > 12 || new Set(versions).size !== versions.length)
      fail(400, "invalid_catalog_manifest");
    for (const [index, entry] of app.releases.entries()) {
      if (!sameNames(names, Object.keys(entry.images))) fail(400, "invalid_catalog_manifest");
      if (entry.upgrade_from?.some((from) => versions.indexOf(from) >= index)) fail(400, "invalid_catalog_manifest");
      if (app.recipe && Object.values(entry.images).some((ref) => !ref.includes("@sha256:")))
        fail(400, "invalid_catalog_manifest");
    }
    if (!app.recipe) continue;
    const { services, ports, parameters = [] } = app.recipe;
    const parameterKeys = new Set(parameters.map((field) => field.key));
    if (!sameNames(names, Object.keys(services)) || parameterKeys.size !== parameters.length ||
        new Set(ports.map((port) => port.name)).size !== ports.length ||
        ports.some((port) => !Object.hasOwn(services, port.service)))
      fail(400, "invalid_catalog_manifest");
    for (const service of Object.values(services)) {
      if (new Set(service.volumes?.map((volume) => volume.target)).size !== (service.volumes?.length ?? 0))
        fail(400, "invalid_catalog_manifest");
      for (const value of Object.values(service.environment ?? {}))
        if (typeof value !== "string" && !parameterKeys.has(value.parameter))
          fail(400, "invalid_catalog_manifest");
    }
  }
}

export function assertCatalogHistory(previous: CatalogManifest, candidate: CatalogManifest) {
  const incoming = new Map(candidate.apps.map((app) => [app.id, app]));
  for (const app of previous.apps) {
    const next = incoming.get(app.id);
    if (!next || desiredJSON(app.recipe) !== desiredJSON(next.recipe) ||
        app.releases.some((entry, index) => desiredJSON(entry) !== desiredJSON(next.releases[index])))
      fail(409, "catalog_history_changed");
  }
}
