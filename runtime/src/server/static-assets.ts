import { stat } from "node:fs/promises";

const encodings = ["br", "gzip", "identity"] as const;
const suffix = { br: ".br", gzip: ".gz", identity: "" };

export async function fileSize(path: string) {
  try {
    const info = await stat(path);
    return info.isFile() ? info.size : undefined;
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return undefined;
    throw error;
  }
}

export async function selectAsset(path: string, size: number, accept: string | undefined) {
  const weights = new Map<string, number>();
  for (const item of accept?.toLowerCase().split(",") ?? []) {
    const [name, ...params] = item.trim().split(/\s*;\s*/);
    const q = /^q\s*=\s*(0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/.exec(params.join(";"));
    weights.set(name, params.length === 0 ? 1 : q ? Number(q[1]) : 0);
  }
  // An implicit identity is the fallback, unless the client excluded it.
  const quality = (name: string) => weights.get(name) ?? (name === "identity" ? 0 : weights.get("*") ?? 0);
  const choices = encodings.filter(name => quality(name) > 0).sort((a, b) => quality(b) - quality(a));
  for (const encoding of choices) {
    if (encoding === "identity") return { path, size, encoding };
    const variant = path + suffix[encoding];
    const bytes = await fileSize(variant);
    if (bytes !== undefined) return { path: variant, size: bytes, encoding };
  }
  if (!weights.has("identity") && weights.get("*") !== 0) return { path, size, encoding: "identity" as const };
  return undefined;
}
