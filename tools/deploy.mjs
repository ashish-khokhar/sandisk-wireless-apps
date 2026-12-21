// Put the launcher + SDK on the stick, optionally install apps.
//   node tools/deploy.mjs http://172.25.63.1 [--app apps/notes] [--app apps/other] [--package some.stickapp]
// The stick's own web UI can't upload folders, hence this script.
import fs from 'node:fs';
import path from 'node:path';
import { unzipSync } from 'fflate';
import { StickFS } from '../device/stickos/sdk/stick.js';
import { installPackage } from '../device/stickos/sdk/installer.js';
import { packDir } from './pack.mjs';
import { stage } from './stage.mjs';
import { fileURLToPath } from 'node:url';

function* walk(dir, base = dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) yield* walk(p, base);
    else yield [path.relative(base, p).split(path.sep).join('/'), p];
  }
}

export async function deploy(origin, { apps = [], packages = [], log = console.log } = {}) {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const fs_ = new StickFS({ origin });
  await fs_.list('/'); // fail fast if the stick isn't reachable
  const staged = await stage();
  const device = staged.device;
  let n = 0;
  for (const [rel, abs] of walk(device)) {
    process.stdout.write?.(`\r  uploading ${++n}: ${rel}`.padEnd(70));
    await fs_.write('/' + rel, new Uint8Array(fs.readFileSync(abs)));
  }
  log(`\n  launcher + SDK uploaded (${n} files)`);
  const pkgs = [...apps.map((d) => packDir(path.join(staged.apps, path.basename(d))).bytes), ...packages.map((f) => new Uint8Array(fs.readFileSync(f)))];
  for (const bytes of pkgs) {
    const r = await installPackage(fs_, bytes, { unzipSync, onProgress: (d, t, l) => process.stdout.write?.(`\r  installing ${d}/${t} ${l}`.padEnd(70)) });
    log(`\n  ${r.upgraded ? 'upgraded' : 'installed'} ${r.manifest.id} ${r.manifest.version}`);
  }
  return fs_;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const a = process.argv.slice(2);
  const origin = a.find((x) => x.startsWith('http'));
  if (!origin) { console.error('usage: node tools/deploy.mjs http://172.25.63.1 [--app dir] [--package file]'); process.exit(1); }
  const all = (k) => a.flatMap((x, i) => (x === k ? [a[i + 1]] : []));
  await deploy(origin, { apps: all('--app'), packages: all('--package') });
  console.log(`\nOpen: ${origin}/myconnect/stickos/launcher.html`);
}
