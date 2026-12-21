// Builds the web part of the phone app: mobile/android/app/src/main/assets/www/
//   _app/                      the app's own screens (connect, settings, updates)
//   _app/bundle.json           which apps ship inside the app, with versions
//   myconnect/stickos/...      launcher, SDK and the built-in apps, exactly as they'd be on the stick
// The app serves this code itself; only data comes from the stick.
import fs from 'node:fs';
import path from 'node:path';
import { stage } from './stage.mjs';

export async function buildMobile(out = 'mobile/android/app/src/main/assets/www') {
  const staged = await stage();
  fs.rmSync(out, { recursive: true, force: true });
  const cp = (src, dst) => fs.cpSync(src, dst, { recursive: true });
  cp('mobile/shell', path.join(out, '_app'));
  cp(path.join(staged.device, 'stickos'), path.join(out, 'myconnect/stickos'));
  const apps = [];
  for (const d of fs.readdirSync(staged.apps, { withFileTypes: true }).filter((e) => e.isDirectory())) {
    cp(path.join(staged.apps, d.name), path.join(out, 'myconnect/stickos/apps', d.name));
    const m = JSON.parse(fs.readFileSync(path.join(staged.apps, d.name, 'manifest.json'), 'utf8'));
    apps.push({ id: m.id, name: m.name, version: m.version, entry: m.entry, icon: m.icon, description: m.description, ...(m.replaces ? { replaces: m.replaces } : {}) });
  }
  const core = JSON.parse(fs.readFileSync('package.json', 'utf8')).version;
  fs.writeFileSync(path.join(out, '_app/bundle.json'), JSON.stringify({ core, apps }, null, 1));
  return { out, core, apps };
}

if (process.argv[1] && import.meta.url.endsWith(path.basename(process.argv[1]))) {
  const r = await buildMobile(process.argv[2]);
  console.log(`app bundle: StickOS ${r.core} + ${r.apps.map((a) => a.id + ' ' + a.version).join(', ')} -> ${r.out}`);
}
