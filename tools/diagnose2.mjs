// Which PUT payloads does the stick reject?   node tools/diagnose2.mjs http://172.25.63.1
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const origin = process.argv[2];
if (!origin) { console.error('usage: node tools/diagnose2.mjs http://172.25.63.1'); process.exit(1); }
const R = origin + '/myconnect', D = R + '/_diag2';
const here = path.dirname(fileURLToPath(import.meta.url));
const css = new Uint8Array(fs.readFileSync(path.join(here, '..', 'device/stickos/launcher.css')));
const created = [];
const t = async (label, method, url, opts = {}) => {
  let line;
  try {
    const t0 = Date.now();
    const r = await fetch(url, { method, cache: 'no-store', ...opts });
    const txt = (await r.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 70);
    line = `${String(r.status).padEnd(4)} ${label.padEnd(62)} ${Date.now() - t0}ms ${r.status >= 400 ? txt : ''}`;
    if (r.status < 300 && method === 'PUT') created.push(url);
  } catch (e) { line = `ERR  ${label.padEnd(62)} ${e.cause?.code || e.message}`; }
  console.log(line);
};
const put = (label, name, body, type = 'text/plain') => t(label, 'PUT', `${D}/${name}`, { body, headers: { 'Content-Type': type } });
const filler = (n) => 'x'.repeat(n);

await t('MKCOL _diag2', 'MKCOL', D);
console.log('\n-- size ladder, string body');
for (const n of [100, 1000, 2000, 3000, 3633, 4096, 8192, 65536, 1048576]) await put(`PUT ${n} bytes (string)`, `s${n}.txt`, filler(n));
console.log('\n-- same sizes as Uint8Array');
for (const n of [100, 3633, 8192]) await put(`PUT ${n} bytes (Uint8Array)`, `u${n}.txt`, new Uint8Array(n).fill(120));
console.log('\n-- the real launcher.css');
await put('launcher.css content, as text/css', 'launcher.css', css, 'text/css');
await put('launcher.css content, as text/plain, name a.txt', 'a.txt', css, 'text/plain');
await put('launcher.css content as string, name b.txt', 'b.txt', new TextDecoder().decode(css));
await put('3633 random bytes, name c.bin', 'c.bin', crypto.getRandomValues(new Uint8Array(3633)), 'application/octet-stream');
console.log('\n-- the folder deploy was using');
await t('GET /myconnect/stickos/ (does it exist? what is in it?)', 'GET', R + '/stickos/');
await t('PUT /stickos/zz.txt (5 bytes)', 'PUT', R + '/stickos/zz.txt', { body: 'hello', headers: { 'Content-Type': 'text/plain' } });
await t('PUT /stickos/launcher.css (real content)', 'PUT', R + '/stickos/launcher.css', { body: css, headers: { 'Content-Type': 'text/css' } });
console.log('\n-- speed of back-to-back requests');
for (let i = 0; i < 5; i++) await put(`rapid ${i + 1}`, `r${i}.txt`, filler(500));

console.log('\ncleaning up');
for (const u of created) await fetch(u, { method: 'DELETE' }).catch(() => {});
await fetch(R + '/stickos/zz.txt', { method: 'DELETE' }).catch(() => {});
await t('DELETE _diag2', 'DELETE', D);
