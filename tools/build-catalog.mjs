// Builds dist/*.stickapp + dist/catalog.json for every folder in apps/.
// The GitHub workflow publishes dist/ to GitHub Pages (which sends CORS headers, so the launcher can fetch it).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { packDir } from './pack.mjs';
import { stage } from './stage.mjs';
const staged = await stage();

const out = process.argv[2] || 'dist';
fs.mkdirSync(out, { recursive: true });
const apps = [];
for (const d of fs.readdirSync(staged.apps, { withFileTypes: true }).filter((e) => e.isDirectory())) {
  const { bytes, manifest } = packDir(path.join(staged.apps, d.name));
  const file = `${manifest.id}-${manifest.version}.stickapp`;
  fs.writeFileSync(path.join(out, file), bytes);
  apps.push({
    id: manifest.id, name: manifest.name, version: manifest.version, description: manifest.description || '',
    permissions: manifest.permissions || [], file, size: bytes.length,
    sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
  });
}
fs.writeFileSync(path.join(out, 'catalog.json'), JSON.stringify({ version: 1, generated: new Date().toISOString(), apps }, null, 1));
console.log(`catalog with ${apps.length} app(s) written to ${out}/`);
