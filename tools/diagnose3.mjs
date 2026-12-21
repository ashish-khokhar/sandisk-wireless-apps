// Why does the stick reject PUT bodies over ~1.5 KB from Node?   node tools/diagnose3.mjs http://172.25.63.1
// Sends the same 4000-byte PUT with different packetisation and header sets, using raw sockets.
import net from 'node:net';
const origin = process.argv[2];
if (!origin) { console.error('usage: node tools/diagnose3.mjs http://172.25.63.1'); process.exit(1); }
const u = new URL(origin), host = u.hostname, port = +(u.port || 80);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const body = Buffer.alloc(4000, 120);

function raw(label, { headers, steps }) {
  return new Promise((resolve) => {
    const s = net.connect(port, host);
    s.setNoDelay(true);
    let data = '', t0 = Date.now();
    s.on('data', (d) => { data += d; });
    const done = () => { const m = data.match(/^HTTP\/1\.\d (\d+)/); console.log(String(m ? m[1] : 'none').padEnd(5), label.padEnd(60), Date.now() - t0 + 'ms'); resolve(m ? +m[1] : 0); };
    s.on('close', done); s.on('error', () => { data ||= ''; });
    s.setTimeout(8000, () => s.destroy());
    s.on('connect', async () => {
      const head = Buffer.from(`PUT /myconnect/_diag3/${label.replace(/\W+/g, '_').slice(0, 20)}.txt HTTP/1.1\r\nHost: ${host}\r\n${headers}Content-Length: ${body.length}\r\n\r\n`);
      await steps(s, head);
    });
  });
}
const MIN = 'Content-Type: text/plain\r\nConnection: close\r\n';
const CHROME = 'Connection: keep-alive\r\nCache-Control: no-cache\r\nPragma: no-cache\r\nAccept: */*\r\nDNT: 1\r\nOrigin: ' + origin + '\r\nReferer: ' + origin + '/myconnect/\r\nUser-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36\r\nAccept-Encoding: gzip, deflate\r\nAccept-Language: en-US,en;q=0.9\r\nContent-Type: text/plain\r\n';
const one = async (s, h) => { s.write(Buffer.concat([h, body])); };
const split = (gap) => async (s, h) => { s.write(h); await sleep(gap); s.write(body); };
const chunks = (n, gap) => async (s, h) => { s.write(h); for (let i = 0; i < body.length; i += n) { await sleep(gap); s.write(body.subarray(i, i + n)); } };

// make folder first
await fetch(origin + '/myconnect/_diag3', { method: 'MKCOL' }).catch(() => {});
console.log('4000-byte PUT, different ways of sending it:\n');
await raw('A minimal headers, one write', { headers: MIN, steps: one });
await raw('B minimal headers, header then body after 50ms', { headers: MIN, steps: split(50) });
await raw('C minimal headers, body in 500-byte chunks/20ms', { headers: MIN, steps: chunks(500, 20) });
await raw('D chrome-like headers, one write', { headers: CHROME, steps: one });
await raw('E chrome-like headers, header then body 50ms', { headers: CHROME, steps: split(50) });
await raw('F chrome-like headers, 1000-byte chunks', { headers: CHROME, steps: chunks(1000, 5) });
await raw('G minimal, headers + first 500 bytes then rest', { headers: MIN, steps: async (s, h) => { s.write(Buffer.concat([h, body.subarray(0, 500)])); await sleep(30); s.write(body.subarray(500)); } });
// Node's own client for comparison
const http = await import('node:http');
await new Promise((res) => { const t0 = Date.now(); const r = http.request({ host, port, method: 'PUT', path: '/myconnect/_diag3/node_http.txt', headers: { 'Content-Type': 'text/plain', 'Content-Length': body.length } }, (x) => { x.resume(); x.on('end', () => { console.log(String(x.statusCode).padEnd(5), 'H node:http default'.padEnd(60), Date.now() - t0 + 'ms'); res(); }); }); r.on('error', (e) => { console.log('ERR  node:http', e.code); res(); }); r.end(body); });
console.log('\ncleaning up');
const l = await (await fetch(origin + '/myconnect/_diag3/')).text();
for (const m of l.matchAll(/class="MedText DocumentLink">([^<]+)</g)) await fetch(`${origin}/myconnect/_diag3/${encodeURIComponent(m[1])}`, { method: 'DELETE' }).catch(() => {});
console.log('DELETE folder ->', (await fetch(origin + '/myconnect/_diag3', { method: 'DELETE' }).catch(() => ({ status: 'err' }))).status);
