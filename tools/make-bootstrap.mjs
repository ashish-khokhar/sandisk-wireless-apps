// Builds dist/stickos-bootstrap.html: ONE file you upload with the stick's own web UI, open, and click Install.
// It carries the launcher, SDK and the Notes app, and uploads them from your browser (the way the stock UI does).
import fs from 'node:fs';
import path from 'node:path';
import { zipSync } from 'fflate';
import { packDir } from './pack.mjs';
import { stage } from './stage.mjs';
const staged = await stage();

const dev = staged.device;
const files = {};
(function walk(d) {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) walk(p); else files[path.relative(dev, p).split(path.sep).join('/')] = new Uint8Array(fs.readFileSync(p));
  }
})(dev);
const b64 = (u8) => Buffer.from(u8).toString('base64');
const apps = {};
for (const d of fs.readdirSync(staged.apps, { withFileTypes: true }).filter((e) => e.isDirectory())) apps[d.name] = b64(packDir(path.join(staged.apps, d.name)).bytes);
const payload = {
  device: b64(zipSync(files, { level: 9, mtime: 315532800000 })),
  apps,
  src: {
    stick: fs.readFileSync(`${dev}/stickos/sdk/stick.js`, 'utf8'),
    installer: fs.readFileSync(`${dev}/stickos/sdk/installer.js`, 'utf8'),
    fflate: fs.readFileSync(`${dev}/stickos/lib/fflate.js`, 'utf8'),
  },
};
const json = JSON.stringify(payload).replace(/</g, '\\u003c');
const html = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Install StickOS</title>
<style>body{font:16px/1.45 system-ui,sans-serif;max-width:640px;margin:24px auto;padding:0 16px}button{font:inherit;padding:10px 18px;border-radius:8px;border:0;background:#0b6e4f;color:#fff;cursor:pointer}
button:disabled{opacity:.5}pre{background:#8881;padding:10px;border-radius:8px;white-space:pre-wrap;min-height:6em;font-size:13px}progress{width:100%}.err{color:#c0392b}.ok{color:#0b8a5f}</style></head>
<body><h1>Install StickOS</h1>
<p>Puts the launcher, SDK and the Notes app on this stick. Keep this page open until it says <b>Done</b>.</p>
<p><label><input type="checkbox" id="xhr" checked> upload the way the stock web UI does (XHR). Leave this on.</label></p>
<button id="go">Install</button> <progress id="p" value="0" max="1" hidden></progress>
<pre id="log"></pre>
<script id="payload" type="application/json">${json}</script>
<script type="module">
const P = JSON.parse(document.getElementById('payload').textContent);
const log = (t, c = '') => { const l = document.getElementById('log'); l.insertAdjacentHTML('beforeend', '<span class="' + c + '">' + String(t).replace(/</g, '&lt;') + '</span>\\n'); };
const blob = (src) => URL.createObjectURL(new Blob([src], { type: 'text/javascript' }));
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
document.getElementById('go').onclick = async (ev) => {
  ev.target.disabled = true; const bar = document.getElementById('p'); bar.hidden = false;
  try {
    const fflate = await import(blob(P.src.fflate));
    const stickUrl = blob(P.src.stick);
    const stick = await import(stickUrl);
    const installer = await import(blob(P.src.installer.replace("'./stick.js'", JSON.stringify(stickUrl))));
    const fs = new stick.StickFS(document.getElementById('xhr').checked ? { fetch: stick.xhrFetch } : {});
    await fs.list('/'); log('Connected to ' + location.origin);
    const files = fflate.unzipSync(unb64(P.device)); const names = Object.keys(files); let i = 0;
    for (const n of names) { bar.max = names.length; bar.value = i++; log('uploading /' + n + ' (' + files[n].length + ' bytes)'); await fs.write('/' + n, files[n]); }
    const all = names.map((n) => ({ path: '/' + n, bytes: files[n] }));
    for (const [id, b] of Object.entries(P.apps)) {
      log('installing app ' + id);
      const r = await installer.installPackage(fs, unb64(b), { unzipSync: fflate.unzipSync, onProgress: (d, t, l) => { if (/round/.test(l)) log(l); } });
      all.push(...r.expected);
    }
    log('checking every file by reading it back...');
    const fixed = await installer.verifyAndRepair(fs, all, { onLog: log });
    log(fixed.length ? 'repaired: ' + fixed.join(', ') : 'all ' + all.length + ' files read back correctly', 'ok');
    bar.value = bar.max;
    log('Done. Open the launcher:', 'ok');
    document.getElementById('log').insertAdjacentHTML('beforeend', '<a href="/myconnect/stickos/launcher.html">/myconnect/stickos/launcher.html</a>\\n');
  } catch (e) { log('FAILED: ' + e.message, 'err'); ev.target.disabled = false; }
};
</script></body></html>`;
fs.mkdirSync('dist', { recursive: true });
fs.writeFileSync('dist/stickos-bootstrap.html', html);
console.log('dist/stickos-bootstrap.html', (html.length / 1024).toFixed(0) + ' KB');
