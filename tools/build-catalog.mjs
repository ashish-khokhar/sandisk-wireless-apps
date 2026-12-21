// Builds dist/*.stickapp + dist/catalog.json for every folder in apps/.
// The GitHub workflow publishes dist/ to GitHub Pages (which sends CORS headers, so the launcher can fetch it).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { packDir } from './pack.mjs';
import { stage } from './stage.mjs';
import { zipSync } from 'fflate';
const staged = await stage();

const out = process.argv[2] || 'dist';
fs.mkdirSync(out, { recursive: true });
for (const f of fs.readdirSync(out)) if (/\.stickapp$|^stickos-core-.*\.zip$/.test(f)) fs.rmSync(path.join(out, f)); // drop packages of older versions
const apps = [];
for (const d of fs.readdirSync(staged.apps, { withFileTypes: true }).filter((e) => e.isDirectory())) {
  const { bytes, manifest } = packDir(path.join(staged.apps, d.name));
  const file = `${manifest.id}-${manifest.version}.stickapp`;
  fs.writeFileSync(path.join(out, file), bytes);
  apps.push({
    id: manifest.id, name: manifest.name, version: manifest.version, description: manifest.description || '',
    permissions: manifest.permissions || [], ...(manifest.replaces?.length ? { replaces: manifest.replaces } : {}), file, size: bytes.length,
    sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
  });
}
// The launcher itself (launcher, SDK, libs) as a zip, so the launcher can update itself without the bootstrap page.
const coreVersion = JSON.parse(fs.readFileSync('package.json', 'utf8')).version;
const coreFiles = {};
(function walk(d) { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else coreFiles[path.relative(staged.device, p).split(path.sep).join('/')] = new Uint8Array(fs.readFileSync(p)); } })(staged.device);
const coreBytes = zipSync(coreFiles, { level: 9, mtime: 315532800000 });
const coreName = `stickos-core-${coreVersion}.zip`;
fs.writeFileSync(path.join(out, coreName), coreBytes);
const core = { version: coreVersion, file: coreName, size: coreBytes.length, sha256: crypto.createHash('sha256').update(coreBytes).digest('hex') };
fs.writeFileSync(path.join(out, 'catalog.json'), JSON.stringify({ version: 1, core, apps }, null, 1) + '\n');
console.log(`catalog with ${apps.length} app(s) + core ${coreVersion} written to ${out}/`);
