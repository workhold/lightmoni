import { generateKeyPairSync, sign } from "node:crypto";
import { loadBundledCatalog } from "../../src/ops/appstore.js";
import type { CatalogManifest } from "../../src/ops/appstore-package.js";

export function appstoreFixture() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const manifest = loadBundledCatalog().manifest;
  const envelope = (catalog: CatalogManifest) => {
    const bytes = Buffer.from(JSON.stringify(catalog));
    return {
      payload: bytes.toString("base64"),
      signature: sign(null, bytes, privateKey).toString("base64"),
    };
  };
  return { manifest, envelope, bundle: { raw: JSON.stringify(envelope(manifest)), key: publicKey } };
}
