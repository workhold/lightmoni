import { createPublicKey, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Dependencies } from "../shared/types.js";
import { HTTPError, fail } from "../shared/http.js";
import { desiredJSON } from "../shared/desired-state.js";
import { assertCatalogHistory, bundleLimit, verifyCatalogBundle, type CatalogManifest } from "./appstore-package.js";
import { createCatalogView, type CatalogView } from "./catalog.js";

export const catalogReleaseURL = "https://github.com/workhold/lightmoni-appstore/releases/latest/download/catalog.bundle.json";
const refreshEvery = 24 * 60 * 60 * 1000;
const bundledDirectory = new URL("../../appstore/", import.meta.url);

type CatalogSource = "bundled" | "online" | "imported";
type AcceptedCatalog = {
  manifest: CatalogManifest;
  view: CatalogView;
  source: CatalogSource;
  activatedAt?: string;
};
type SavedCatalog = {
  envelope: string;
  revision: number;
  source: "online" | "imported";
  activated_at: string;
};

export interface AppStoreOptions {
  online?: boolean;
  fetch?: typeof fetch;
  bundle?: { raw: string; key: KeyObject };
}

function decode(raw: string, key: KeyObject, source: CatalogSource, activatedAt?: string): AcceptedCatalog {
  const manifest = verifyCatalogBundle(raw, key);
  return { manifest, view: createCatalogView(manifest.apps), source, activatedAt };
}

function readBundledPackage() {
  return {
    key: createPublicKey(readFileSync(new URL("publisher.pem", bundledDirectory))),
    raw: readFileSync(new URL("catalog.bundle.json", bundledDirectory), "utf8"),
  };
}

export function loadBundledCatalog() {
  const { raw, key } = readBundledPackage();
  return decode(raw, key, "bundled");
}

async function downloadCatalog(fetcher: typeof fetch, signal: AbortSignal) {
  const response = await fetcher(catalogReleaseURL, {
    signal,
    headers: { Accept: "application/json, application/octet-stream" },
  });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    fail(502, "catalog_download_failed");
  }
  if (Number(response.headers.get("content-length")) > bundleLimit) {
    await response.body.cancel();
    fail(413, "catalog_bundle_too_large");
  }
  const reader = response.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(parts, size).toString("utf8");
      size += value.byteLength;
      if (size > bundleLimit) fail(413, "catalog_bundle_too_large");
      parts.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export function createAppStore(deps: Pick<Dependencies, "db" | "logger" | "now">, options: AppStoreOptions = {}) {
  const { db, now } = deps;
  const { raw: bundled, key } = options.bundle ?? readBundledPackage();
  let active = decode(bundled, key, "bundled");
  let checkedAt: string | undefined;
  let error: string | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let inflight: Promise<void> | undefined;
  const shutdown = new AbortController();

  db.exec(`CREATE TABLE IF NOT EXISTS ops_application_catalog(
    id INTEGER PRIMARY KEY CHECK (id = 1),
    revision INTEGER NOT NULL,
    envelope TEXT NOT NULL,
    source TEXT NOT NULL CHECK (source IN ('online', 'imported')),
    activated_at TEXT NOT NULL
  )`);

  const readSaved = () => db.get<SavedCatalog>("SELECT revision,envelope,source,activated_at FROM ops_application_catalog WHERE id=1");
  const restore = (saved: SavedCatalog) => {
    const restored = decode(saved.envelope, key, saved.source, saved.activated_at);
    if (restored.manifest.revision !== saved.revision) fail(400, "invalid_catalog_bundle");
    return restored;
  };

  function newerSavedCatalog() {
    const saved = readSaved();
    if (!saved || saved.revision <= active.manifest.revision) return;
    try {
      const restored = restore(saved);
      assertCatalogHistory(active.manifest, restored.manifest);
      return restored;
    } catch {
      error = "catalog_cache_invalid";
      deps.logger.warn("Cached application catalog could not be verified");
    }
  }
  active = newerSavedCatalog() ?? active;
  const status = () => ({
    revision: active.manifest.revision,
    source: active.source,
    online_enabled: options.online === true,
    checking: !!inflight,
    checked_at: checkedAt,
    activated_at: active.activatedAt,
    error,
  });

  function activate(raw: string, source: SavedCatalog["source"]) {
    const candidate = decode(raw, key, source, now().toISOString());
    active = db.transaction(() => {
      const current = newerSavedCatalog() ?? active;
      if (candidate.manifest.revision < current.manifest.revision) fail(409, "catalog_revision_older");
      if (candidate.manifest.revision === current.manifest.revision) {
        if (desiredJSON(candidate.manifest) !== desiredJSON(current.manifest)) fail(409, "catalog_revision_conflict");
        return current;
      }
      assertCatalogHistory(current.manifest, candidate.manifest);
      db.run(`INSERT INTO ops_application_catalog(id,revision,envelope,source,activated_at) VALUES(1,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,envelope=excluded.envelope,source=excluded.source,activated_at=excluded.activated_at`,
        candidate.manifest.revision, raw, source, candidate.activatedAt);
      return candidate;
    });
    error = undefined;
  }

  async function checkOnline() {
    try {
      const signal = AbortSignal.any([shutdown.signal, AbortSignal.timeout(10000)]);
      const raw = await downloadCatalog(options.fetch ?? fetch, signal);
      if (!shutdown.signal.aborted) activate(raw, "online");
    } catch (reason) {
      if (!shutdown.signal.aborted)
        error = reason instanceof HTTPError ? reason.message : "catalog_download_failed";
    } finally {
      if (!shutdown.signal.aborted) checkedAt = now().toISOString();
      inflight = undefined;
    }
  }

  async function refresh() {
    if (options.online && !shutdown.signal.aborted) {
      inflight ??= checkOnline();
      await inflight;
    }
    return status();
  }

  return {
    catalog: () => active.view,
    status,
    refresh,
    importBundle(raw: string) {
      activate(raw, "imported");
      return status();
    },
    start() {
      if (!options.online || timer) return;
      timer = setInterval(() => void refresh(), refreshEvery + Math.floor(Math.random() * 60 * 60 * 1000));
      timer.unref();
      void refresh();
    },
    async close() {
      if (timer) clearInterval(timer);
      shutdown.abort();
      await inflight;
    },
  };
}
