// node tools/pack.mjs apps/notes [dist]   -> dist/notes-1.0.0.stickapp
import fs from 'node:fs';
import path from 'node:path';
import { zipSync } from 'fflate';
import { fileURLToPath } from 'node:url';
import { readPackage } from '../device/stickos/sdk/installer.js';
import { unzipSync } from 'fflate';

function walk(dir, base = dir, out = {}) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name.startsWith('.') || e.name === 'node_modules') continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, base, out);
    else out[path.relative(base, p).split(path.sep).join('/')] = new Uint8Array(fs.readFileSync(p));
  }
  return out;
}

export function packDir(dir) {
  const files = walk(dir);
  const bytes = zipSync(files, { level: 9, mtime: 315532800000 }); // fixed timestamp: same input, same bytes, same sha256
  const { manifest } = readPackage(bytes, unzipSync); // validates
  return { bytes, manifest, files: Object.keys(files).length };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [dir, out = 'dist'] = process.argv.slice(2);
  if (!dir) { console.error('usage: node tools/pack.mjs <app-dir> [out-dir]'); process.exit(1); }
  const { bytes, manifest, files } = packDir(dir);
  fs.mkdirSync(out, { recursive: true });
  const file = path.join(out, `${manifest.id}-${manifest.version}.stickapp`);
  fs.writeFileSync(file, bytes);
  console.log(`${file}  (${files} files, ${bytes.length} bytes)`);
}
