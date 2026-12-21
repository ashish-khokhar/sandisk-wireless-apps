// A local stand-in for the stick, built from what the HAR shows, for developing without hardware.
//   node tools/mock-stick.mjs [--port 8080] [--dir .mockstick] [--move-no-overwrite] [--no-direct]
// Conservative on purpose: PUT needs an existing parent (409), DELETE of a non-empty folder is refused (409),
// MKCOL on an existing name is 405, `Connection: close` on everything.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

/** %XX form decoding to raw bytes ('+' is a space). */
const decodeBytes = (s) => { const out = []; for (let i = 0; i < s.length; i++) { const c = s[i]; if (c === '%' && i + 2 < s.length + 0) { out.push(parseInt(s.slice(i + 1, i + 3), 16)); i += 2; } else out.push(c === '+' ? 32 : c.charCodeAt(0)); } return Buffer.from(out); };

const MIME = { html: 'text/html', js: 'text/javascript', css: 'text/css', json: 'application/json', svg: 'image/svg+xml',
  png: 'image/png', txt: 'text/plain', wasm: 'application/wasm' };

export function startMock(opts = {}) {
  const { port = 8080, dir = '.mockstick', moveNoOverwrite = false, noDirect = false, log = false, cacheLong = false } = opts;
  const root = path.resolve(dir, 'myconnect');
  fs.mkdirSync(root, { recursive: true });
  const token = (p, st) => (crypto.createHash('sha1').update(p + st.mtimeMs).digest('hex').slice(0, 8).toUpperCase()
    + 'DEADBEEFFEEDFACEDEADBEEF' + '0'.repeat(32));
  const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const safe = (rel) => {
    const p = path.resolve(root, '.' + path.posix.normalize('/' + rel));
    return p === root || p.startsWith(root + path.sep) ? p : null;
  };

  const m = { posted: [], saved: [], sidelink: 'false', security: 'none', ap: 'true', ssid: 'MockStick', timeout: '30', channel: '11',
    homeNets: { HomeNet: 'home-passphrase' }, battery: { status: 'med', voltage: 3861, ...opts.battery } };
  // tests can give the stick a Wi-Fi password and web login up front
  if (opts.stickPassword) { m.security = 'wpa'; m.psk = crypto.pbkdf2Sync(opts.stickPassword, m.ssid, 4096, 32, 'sha1'); m.authhash = crypto.createHash('md5').update(`owner:${m.ssid}:${opts.stickPassword}`).digest('hex'); }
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
      // Shaped like a real SDWS4 (firmware 4.1.0 / 2050) answer, captured from a real stick. Passwords are checked the
      // way the stick does: the form carries the 32-byte WPA key (PBKDF2 of passphrase and network name), not the text.
      const q = new URL(req.url, 'http://x').searchParams;
      if (req.method === 'POST') { const chunks = []; req.on('data', (c) => chunks.push(c)); return req.on('end', () => {
        const body = Buffer.concat(chunks).toString('latin1'); m.posted.push(body);
        const f = {}; for (const part of body.split('&')) { const [k, v = ''] = part.split('='); f[decodeBytes(k).toString('latin1')] = decodeBytes(v); }
        const str = (k) => (f[k] ? f[k].toString('utf8') : undefined);
        const reply = (s) => send(200, `<status>${s}</status>`, { 'Content-Type': 'text/xml' });
        if (str('group') === 'scan') { m.scanAt = Date.now(); return reply('ok'); }
        if (str('group') === 'saved') {
          const ssid = str('ssid'), action = str('action');
          if (action === 'save') {
            const sec = str('security');
            if (sec === 'wpa' && (!f.password || f.password.length !== 32)) return reply('bad');   // a typed password is refused
            if (sec === 'wpa' && m.homeNets[ssid] && !f.password.equals(crypto.pbkdf2Sync(m.homeNets[ssid], ssid, 4096, 32, 'sha1'))) m.wrongKey = true;
            m.saved = m.saved.filter((n) => n.name !== ssid); m.saved.push({ name: ssid, security: sec }); return reply('ok');
          }
          if (action === 'delete') { m.saved = m.saved.filter((n) => n.name !== ssid); return reply('ok'); }
          if (action === 'connect') {
            if (!m.saved.some((n) => n.name === ssid)) return reply('notfound');
            m.client = { ssid, status: m.wrongKey ? 'failed' : 'connecting', at: Date.now() }; return reply('ok');
          }
        }
        if (f.sidelinken) m.sidelink = str('sidelinken');
        if (f.ap) m.ap = str('ap');
        if (f.ssid && !f.group) m.ssid = str('ssid');
        if (f.security) {
          m.security = str('security');
          if (m.security === 'wpa') { if (!f.password || f.password.length !== 32) return reply('bad'); m.psk = f.password; }
        }
        if (f.auth) { if (str('auth') === 'none') m.authhash = null; }
        if (f.authhash) m.authhash = str('authhash');
        if (f.authowner) m.authowner = str('authowner');
        if (f.timeout) m.timeout = str('timeout');
        if (f.channel) m.channel = str('channel');
        return reply('ok');
      }); }
      const nets = (l) => l.map((n) => `<ssid name="${n.name}" security="${n.security}" rssi="${n.rssi ?? -60}" connected="${m.client?.status === 'connected' && m.client.ssid === n.name}"/>`).join('');
      if (q.get('group') === 'scan') return send(200, Date.now() - (m.scanAt || 0) < 1500 ? '<status>scanning</status>' : `<ssidlist>${nets([{ name: 'HomeNet', security: 'wpa2', rssi: -48 }, { name: 'Neighbour', security: 'wep', rssi: -80 }])}</ssidlist>`, { 'Content-Type': 'text/xml' });
      if (q.get('group') === 'saved') return send(200, `<ssidlist>${nets(m.saved)}</ssidlist>`, { 'Content-Type': 'text/xml' });
      if (m.client?.status === 'connecting' && Date.now() - m.client.at > 2500) m.client.status = 'connected';
      const md5 = (b) => crypto.createHash('md5').update(b).digest('hex');
      const client = m.client ? `<client ssid="${m.client.ssid}" status="${m.client.status}" ip="${m.client.status === 'connected' ? '192.168.1.50' : '0.0.0.0'}"/>` : '';
      return send(200, `<settings><model>A03S</model><hostname>sandiskFC3CE9.local</hostname><ssid>${m.ssid}</ssid><ap enabled="${m.ap}" clients="1"/><sidelink enabled="${m.sidelink}"/>${client}<version>4.1.0</version><buildmodel>A03E</buildmodel><numericversion>2050</numericversion><storederror description="LMW_PLATFORM" file="lwh " line="666" version="2050" address="0" pc="138e97" timestamp="1797870217"/><battery status="${m.battery.status}" voltage="${m.battery.voltage}"/><bitrate warn="5000" critical="8000"/><appversion><ios>2.2.3</ios><android>2.2.5</android></appversion><serial>D0:E4:0B:00:00:01</serial><security>${m.security}</security>${m.security === 'wpa' ? `<wpapsk hash="md5">${md5(m.psk)}</wpapsk>` : ''}<auth>${m.authhash ? 'all' : 'none'}</auth>${m.authhash ? `<authhash hash="md5">${m.authhash}</authhash><authowner>${m.authowner || 'owner'}</authowner>` : ''}<channel>${m.channel}</channel><timeout>${m.timeout}</timeout><cards><card status="mounted" format="exfat" serial="67FFE6E0" path="/myconnect/" label="AK-1TB" free="1100791040" total="1999912960" blocksize="512"/></cards><pendingfirmware build=""/><features><exfat version="1">1</exfat><security version="1">1</security><cachent version="1">1</cachent><coex version="1">1</coex><firmwareupdate version="2">2</firmwareupdate><restart verison="1">1</restart></features></settings>`, { 'Content-Type': 'text/xml; charset=utf-8' });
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
