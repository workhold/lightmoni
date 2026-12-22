import { readdir, readFile, writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { brotliCompress, constants, gzip } from 'node:zlib';

const assets = new URL('../runtime/public/assets/', import.meta.url);
const brotli = promisify(brotliCompress);
const gzipAsync = promisify(gzip);
for (const name of await readdir(assets)) {
  if (!/-[\w-]{8}\.(?:m?js|css)$/.test(name)) continue;
  const source = await readFile(new URL(name, assets));
  if (source.length < 1024) continue;
  const [br, gz] = await Promise.all([
    brotli(source, { params: { [constants.BROTLI_PARAM_QUALITY]: 5 } }),
    gzipAsync(source),
  ]);
  for (const [suffix, bytes] of [['br', br], ['gz', gz]]) {
    if (bytes.length < source.length) await writeFile(new URL(name + '.' + suffix, assets), bytes);
  }
}
