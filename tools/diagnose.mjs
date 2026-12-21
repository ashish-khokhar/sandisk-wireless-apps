// Finds out which PUT variant the real stick accepts.   node tools/diagnose.mjs http://172.25.63.1
const origin = process.argv[2];
if (!origin) { console.error('usage: node tools/diagnose.mjs http://172.25.63.1'); process.exit(1); }
const R = origin + '/myconnect';
const show = async (label, method, url, opts = {}) => {
  try {
    const r = await fetch(url, { method, cache: 'no-store', ...opts });
    const t = (await r.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 100);
    console.log(String(r.status).padEnd(4), label.padEnd(58), t);
    return r.status;
  } catch (e) { console.log('ERR '.padEnd(4), label.padEnd(58), e.cause?.code || e.message); return 0; }
};
const z = (n) => String(n).padStart(2, '0');
const d = new Date();
const base = `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())} ${z(d.getHours())}:${z(d.getMinutes())}:${z(d.getSeconds())}`;
const off = -d.getTimezoneOffset(), h = Math.trunc(off / 60), m = Math.abs(off % 60);
// what the stock UI's JavaScript produces (it has a sign/padding quirk)
const oh = (d.getTimezoneOffset() / 60) | 0, uiTz = (oh < 0 ? '+' : '-') + (oh < 10 ? '0' + oh : oh) + z(m);
const body = 'hello';
console.log('stick:', origin, '\n');
await show('GET /myconnect/', 'GET', R + '/');
await show('MKCOL /myconnect/_diag  (no headers)', 'MKCOL', R + '/_diag');
await show('MKCOL again (exists)', 'MKCOL', R + '/_diag');
const D = R + '/_diag';
const put = (label, name, headers) => show(label, 'PUT', `${D}/${name}`, { body, headers });
await put('PUT no headers at all', 'a1.txt', {});
await put('PUT Content-Type: text/plain', 'a2.txt', { 'Content-Type': 'text/plain' });
await put('PUT Content-Type: text/css', 'a3.css', { 'Content-Type': 'text/css' });
await put('PUT + date, my format  (+hhmm)', 'a4.txt', { 'Content-Type': 'text/plain', 'X-AirStash-Date': `${base}${off >= 0 ? '+' : '-'}${z(Math.abs(h))}${z(m)}` });
await put('PUT + date, UTC  (+0000)', 'a5.txt', { 'Content-Type': 'text/plain', 'X-AirStash-Date': `${base}+0000` });
await put('PUT + date, exactly like the stock UI', 'a6.txt', { 'Content-Type': 'text/plain', 'X-AirStash-Date': `${base}${uiTz}` });
await put('PUT + browser-like Origin/Referer', 'a7.txt', { 'Content-Type': 'text/plain', Origin: origin, Referer: origin + '/myconnect/' });
await show('PUT at volume root /myconnect/_diag_root.txt', 'PUT', `${R}/_diag_root.txt`, { body });
await show('PUT into MISSING folder /myconnect/_nodir/x.txt', 'PUT', `${R}/_nodir/x.txt`, { body });
await show('GET the file back (a1.txt)', 'GET', `${D}/a1.txt`);
await show('GET listing of _diag', 'GET', `${D}/`);
console.log('\ncleaning up');
for (const f of ['a1.txt', 'a2.txt', 'a3.css', 'a4.txt', 'a5.txt', 'a6.txt', 'a7.txt']) await fetch(`${D}/${f}`, { method: 'DELETE' }).catch(() => {});
await fetch(`${R}/_diag_root.txt`, { method: 'DELETE' }).catch(() => {});
await show('DELETE _diag folder', 'DELETE', D);
