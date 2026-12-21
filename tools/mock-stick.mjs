// A local stand-in for the stick, built from what the HAR shows, for developing without hardware.
//   node tools/mock-stick.mjs [--port 8080] [--dir .mockstick] [--move-no-overwrite] [--no-direct]
// Conservative on purpose: PUT needs an existing parent (409), DELETE of a non-empty folder is refused (409),
// MKCOL on an existing name is 405, `Connection: close` on everything.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const MIME = { html: 'text/html', js: 'text/javascript', css: 'text/css', json: 'application/json', svg: 'image/svg+xml',
  png: 'image/png', txt: 'text/plain', wasm: 'application/wasm' };

export function startMock({ port = 8080, dir = '.mockstick', moveNoOverwrite = false, noDirect = false, log = false, cacheLong = false } = {}) {
  const root = path.resolve(dir, 'myconnect');
  fs.mkdirSync(root, { recursive: true });
  const token = (p, st) => (crypto.createHash('sha1').update(p + st.mtimeMs).digest('hex').slice(0, 8).toUpperCase()
    + 'DEADBEEFFEEDFACEDEADBEEF' + '0'.repeat(32));
  const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const safe = (rel) => {
    const p = path.resolve(root, '.' + path.posix.normalize('/' + rel));
    return p === root || p.startsWith(root + path.sep) ? p : null;
  };

  const m = { posted: [], saved: [], sidelink: 'false', security: 'none', ap: 'true' };
  const server = http.createServer(async (req, res) => {
    const send = (code, body = '', headers = {}) => { res.writeHead(code, { Connection: 'close', ...headers }); res.end(body); };
    let u;
    try { u = decodeURIComponent(new URL(req.url, 'http://x').pathname); } catch { return send(400, 'Bad URL'); }
    if (log) console.log(req.method, u);
    // /cache/<token>/myconnect/... is the same file, with a cache-busting prefix
    let viaCache = false;
    const cm = u.match(/^\/cache\/[0-9A-F]{64}(\/myconnect\/.*)$/);
    if (cm) { u = cm[1]; viaCache = true; }
    if (u === '/settings.xml') {
      // shaped after the fields the stock SanDisk app reads (SSID, firmware, battery, card...); the real layout isn't documented
      const q = new URL(req.url, 'http://x').searchParams;
      if (req.method === 'POST') { let body = ''; req.on('data', (c) => (body += c)); return req.on('end', () => {
        m.posted.push(body); const f = new URLSearchParams(body);
        if (f.get('group') === 'scan') m.scanAt = Date.now();
        if (f.get('group') === 'saved' && f.get('action') === 'save') { m.saved = m.saved.filter((n) => n.name !== f.get('ssid')); m.saved.push({ name: f.get('ssid'), security: f.get('security') }); }
        if (f.get('group') === 'saved' && f.get('action') === 'delete') m.saved = m.saved.filter((n) => n.name !== f.get('ssid'));
        if (f.get('group') === 'saved' && f.get('action') === 'connect') { m.client = { ssid: f.get('ssid'), status: 'connecting', at: Date.now() }; }
        if (f.has('sidelinken')) m.sidelink = f.get('sidelinken');
        if (f.has('security')) m.security = f.get('security');
        if (f.has('ap')) m.ap = f.get('ap');
        send(200, '<status>ok</status>', { 'Content-Type': 'text/xml' }); }); }
      const nets = (l) => l.map((n) => `<ssid name="${n.name}" security="${n.security}" rssi="${n.rssi ?? -60}" connected="${m.client?.status === 'connected' && m.client.ssid === n.name}"/>`).join('');
      if (q.get('group') === 'scan') return send(200, Date.now() - (m.scanAt || 0) < 1500 ? '<status>scanning</status>' : `<scan>${nets([{ name: 'HomeNet', security: 'wpa2', rssi: -48 }, { name: 'Neighbour', security: 'wep', rssi: -80 }])}</scan>`, { 'Content-Type': 'text/xml' });
      if (q.get('group') === 'saved') return send(200, `<saved>${nets(m.saved)}</saved>`, { 'Content-Type': 'text/xml' });
      if (m.client?.status === 'connecting' && Date.now() - m.client.at > 2500) m.client.status = 'connected';
      return send(200, `<?xml version="1.0"?><settings><ssid>MockStick</ssid><version>4.1.0 (2050S)</version><numericversion>2050</numericversion><serial>D0:E4:0B:00:00:01</serial><model>A03S</model><buildmodel>WFD</buildmodel><hostname>airstash</hostname><security>${m.security}</security><auth>none</auth><channel>6</channel><timeout>15</timeout><ap><enabled>${m.ap}</enabled><clients>1</clients></ap><sidelink><enabled>${m.sidelink}</enabled></sidelink><client ssid="${m.client?.ssid || ''}" status="${m.client?.status || 'unknown'}" ip="${m.client?.status === 'connected' ? '192.168.1.50' : '0.0.0.0'}"/><battery status="high" voltage="3950"/><bitrate warn="6000" critical="8000"/><storederror><description>Watchdog reset</description><file>wifi.c</file><line>812</line><version>2050</version><address>2001F3A0</address><pc>0800C1D4</pc><timestamp>2026-12-20-213344</timestamp></storederror><card><format>exfat</format><label>CONNECT</label><serial>1234ABCD</serial><free>1100795904</free><total>1999912960</total><blocksize>512</blocksize><mounted>true</mounted><readonly>false</readonly></card><features><exfat>1</exfat><security>1</security><cachent>1</cachent><firmwareupdate>2</firmwareupdate><restart>1</restart></features></settings>`, { 'Content-Type': 'text/xml' });
    }
    if (!u.startsWith('/myconnect')) return send(404, 'Not found');
    if (noDirect && req.method === 'GET' && !viaCache && !u.endsWith('/')) return send(404, 'Not found');
    const rel = u.slice('/myconnect'.length);
    const p = safe(rel);
    if (!p) return send(403);
    const exists = fs.existsSync(p);
    const st = exists ? fs.statSync(p) : null;

    try {
      if (req.method === 'GET' || req.method === 'HEAD') {
        if (!exists) return send(404, 'Not found');
        if (st.isDirectory()) {
          let rows = '';
          const ents = fs.readdirSync(p, { withFileTypes: true });
          for (const e of ents) {
            const es = fs.statSync(path.join(p, e.name));
            const date = es.mtime.toUTCString();
            if (e.isDirectory()) rows += `<tr size="-1" date="${date}"><td></td><td><a href="${encodeURIComponent(e.name)}" class="MedText FolderLink">${esc(e.name)}</a></td><td></td><td></td><td></td></tr>\n`;
            else {
              const href = `/cache/${token(rel + '/' + e.name, es)}/myconnect${(rel.replace(/\/$/, '') + '/' + e.name).split('/').map(encodeURIComponent).join('/')}`;
              rows += `<tr size="${es.size}" date="${date}"><td></td><td>\n<a href="${href}" class="MedText DocumentLink">${esc(e.name)}</a></td><td></td><td></td><td></td></tr>\n`;
            }
          }
          return send(200, `<!DOCTYPE html><html><body><span class="SpaceHeader" id="spaceStatus" free="1100795904" total="1999912960" block="512"></span><table id="rows"><tbody>
<tr style="height:40px" size="-2" date="-2"><td></td></tr>
<div id="sorts">\n${rows}</div></tbody></table></body></html>`, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache, no-store' });
        }
        const ext = path.extname(p).slice(1).toLowerCase();
        res.writeHead(200, { Connection: 'close', 'Content-Type': (MIME[ext] || 'application/octet-stream') + (MIME[ext]?.startsWith('text') ? '; charset=utf-8' : ''),
          'Content-Length': st.size, ETag: `"${st.mtimeMs | 0}"`, 'Accept-Ranges': 'bytes', 'Cache-Control': cacheLong ? 'max-age=86400' : 'max-age=0, must-revalidate' });
        return req.method === 'HEAD' ? res.end() : fs.createReadStream(p).pipe(res);
      }
      if (req.method === 'PUT') {
        const parent = path.dirname(p);
        if (!fs.existsSync(parent) || !fs.statSync(parent).isDirectory()) { req.resume(); return send(500, 'Internal Server Error'); } // a real stick answers 404 here; kept as 500 to exercise the retry-with-mkdir path
        if (exists && st.isDirectory()) { req.resume(); return send(405); }
        const ws = fs.createWriteStream(p);
        req.pipe(ws);
        return ws.on('finish', () => send(204)).on('error', () => send(500));
      }
      if (req.method === 'MKCOL') {
        if (exists) return send(405, 'Exists');
        if (!fs.existsSync(path.dirname(p))) return send(409);
        fs.mkdirSync(p); return send(201, '<html><body><h1>Created</h1></body></html>', { 'Content-Type': 'text/html' });
      }
      if (req.method === 'MOVE') {
        if (!exists) return send(404);
        const dest = safe(decodeURIComponent(new URL(req.headers.destination).pathname).slice('/myconnect'.length));
        if (!dest || !fs.existsSync(path.dirname(dest))) return send(409);
        if (fs.existsSync(dest)) { if (moveNoOverwrite || req.headers.overwrite === 'F') return send(412); fs.rmSync(dest, { recursive: true }); }
        fs.renameSync(p, dest); return send(201, '<html><body><h1>Created</h1></body></html>', { 'Content-Type': 'text/html' });
      }
      if (req.method === 'DELETE') {
        if (!exists) return send(404);
        if (st.isDirectory()) { if (fs.readdirSync(p).length) return send(409, 'Not empty'); fs.rmdirSync(p); } else fs.unlinkSync(p);
        return send(204);
      }
      return send(405);
    } catch (e) { return send(500, String(e)); }
  });
  return new Promise((r) => server.listen(port, () => r(Object.assign(m, { server, port: server.address().port, root, close: () => new Promise((c) => server.close(c)) }))));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const a = process.argv.slice(2);
  const opt = (k, d) => (a.includes(k) ? a[a.indexOf(k) + 1] : d);
  const m = await startMock({ port: +opt('--port', 8080), dir: opt('--dir', '.mockstick'), moveNoOverwrite: a.includes('--move-no-overwrite'), noDirect: a.includes('--no-direct'), log: true });
  console.log(`mock stick on http://localhost:${m.port}/myconnect/   (data in ${m.root})`);
}
