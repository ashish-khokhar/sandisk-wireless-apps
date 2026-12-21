// Builds build/stage/: what actually goes on the stick.
// The stick is tiny and closes every connection after one request, so a page that pulls in a dozen modules in
// parallel is hard on it. Here each page becomes ONE html file (css inlined) plus ONE js file (modules bundled).
import fs from 'node:fs';
import path from 'node:path';
import { build } from 'esbuild';

const OUT = 'build/stage';
const alias = {
  '/myconnect/stickos/sdk/stick.js': path.resolve('device/stickos/sdk/stick.js'),
  '/myconnect/stickos/sdk/installer.js': path.resolve('device/stickos/sdk/installer.js'),
  '/myconnect/stickos/lib/fflate.js': path.resolve('device/stickos/lib/fflate.js'),
};
const aliasPlugin = { name: 'stick-alias', setup(b) { b.onResolve({ filter: /^\/myconnect\// }, (a) => (alias[a.path] ? { path: alias[a.path] } : null)); } };

function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    if (e.name.startsWith('.')) continue;
    const s = path.join(src, e.name), d = path.join(dst, e.name);
    e.isDirectory() ? copyDir(s, d) : fs.copyFileSync(s, d);
  }
}
const CORE_VERSION = JSON.parse(fs.readFileSync('package.json', 'utf8')).version;
async function bundle(entry, outfile) {
  await build({ entryPoints: [entry], outfile, define: { __CORE_VERSION__: JSON.stringify(CORE_VERSION) }, bundle: true, format: 'esm', minify: true, target: 'es2020', plugins: [aliasPlugin], legalComments: 'none', logLevel: 'error' });
}
/** Inline <link rel=stylesheet> into <style>; return the list of css files used. */
function inlineCss(htmlPath, baseDir, resolveHref) {
  let html = fs.readFileSync(htmlPath, 'utf8'); const used = [];
  html = html.replace(/<link rel="stylesheet" href="([^"]+)">/g, (_, href) => {
    const f = resolveHref(href); used.push(f);
    return '<style>' + fs.readFileSync(f, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\n\s*/g, '\n') + '</style>';
  });
  fs.writeFileSync(htmlPath, html); return used;
}

export async function stage() {
  fs.rmSync(OUT, { recursive: true, force: true });
  // launcher + SDK (the sdk/ and lib/ files stay as-is for third-party apps that import them)
  const dev = path.join(OUT, 'device'); copyDir('device', dev);
  const l = path.join(dev, 'stickos');
  await bundle('device/stickos/launcher.js', path.join(l, 'launcher.js'));
  for (const f of inlineCss(path.join(l, 'launcher.html'), l, () => path.join(l, 'launcher.css'))) fs.rmSync(f);
  // apps
  for (const d of fs.readdirSync('apps', { withFileTypes: true }).filter((e) => e.isDirectory())) {
    const src = path.join('apps', d.name), dst = path.join(OUT, 'apps', d.name);
    const html = fs.readFileSync(path.join(src, 'index.html'), 'utf8');
    const m = /<script type="module" src="([^"]+)"/.exec(html);
    if (!m) { copyDir(src, dst); continue; }
    fs.mkdirSync(dst, { recursive: true });
    for (const e of fs.readdirSync(src, { withFileTypes: true })) if (e.isFile() && !/\.(js|css)$/.test(e.name)) fs.copyFileSync(path.join(src, e.name), path.join(dst, e.name));
    await bundle(path.join(src, m[1]), path.join(dst, m[1]));
    inlineCss(path.join(dst, 'index.html'), dst, (h) => path.join(src, h));
  }
  return { device: dev, apps: path.join(OUT, 'apps') };
}
export const stagedApp = (id) => path.join(OUT, 'apps', id);

if (process.argv[1] === new URL(import.meta.url).pathname) { await stage(); console.log('staged into ' + OUT); }
