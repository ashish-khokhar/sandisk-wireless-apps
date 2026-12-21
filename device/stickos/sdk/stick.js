// StickFS: storage client for the SanDisk Connect Wireless Stick (AirStash firmware).
// Works in browsers (same-origin, served from the stick) and in Node 18+ (deploy tools, tests).
//
// Wire protocol, taken from the stick's own web UI (see docs/API.md):
//   GET    /myconnect/<dir>/            HTML listing (rows carry size=, date= and the file link)
//   GET    /myconnect/<file>            file bytes (links in the listing use /cache/<token>/myconnect/<file>)
//   PUT    /myconnect/<file>            create/overwrite, 204. Optional X-AirStash-Date header (mtime)
//   MKCOL  /myconnect/<dir>             create folder, 201
//   MOVE   /myconnect/<a>  Destination: <absolute url>   rename/move, 201
//   DELETE /myconnect/<file|dir>        204

const MIME = {
  html: 'text/html', htm: 'text/html', js: 'text/javascript', css: 'text/css', json: 'application/json',
  svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
  webp: 'image/webp', txt: 'text/plain', md: 'text/markdown', wasm: 'application/wasm', ico: 'image/x-icon',
  mp3: 'audio/mpeg', mp4: 'video/mp4', woff2: 'font/woff2', webmanifest: 'application/manifest+json',
};
export const mimeFor = (name) => MIME[(name.split('.').pop() || '').toLowerCase()] || 'application/octet-stream';

const EXFAT_BAD = /[\\:*?"<>|\x00-\x1f]/;

export function normPath(p) {
  const out = [];
  for (const s of String(p).split('/')) {
    if (!s || s === '.') continue;
    if (s === '..') throw new Error('Path may not contain ..: ' + p);
    if (EXFAT_BAD.test(s)) throw new Error('Illegal character in file name: ' + s);
    out.push(s);
  }
  return '/' + out.join('/');
}
export const encPath = (p) => p.split('/').map(encodeURIComponent).join('/');
export const dirname = (p) => p.slice(0, p.lastIndexOf('/')) || '/';
export const basename = (p) => p.slice(p.lastIndexOf('/') + 1);
export const join = (...a) => normPath(a.join('/'));

// "2026-12-21 13:24:41+1030" (what the stock UI sends, minus its sign bug)
export function stickDate(d = new Date()) {
  const z = (n, w = 2) => String(Math.abs(n)).padStart(w, '0');
  const off = -d.getTimezoneOffset();
  return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())} ${z(d.getHours())}:${z(d.getMinutes())}:${z(d.getSeconds())}` +
    `${off >= 0 ? '+' : '-'}${z(Math.trunc(off / 60))}${z(off % 60)}`;
}

const ENT = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&#x27;': "'", '&nbsp;': ' ' };
const unesc = (s) => s.replace(/&(amp|lt|gt|quot|nbsp|#39|#x27);/g, (m) => ENT[m]);

/** fetch()-compatible wrapper around XMLHttpRequest. The stock UI uploads with XHR, which the stick is known to accept. */
export function xhrFetch(url, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const x = new XMLHttpRequest();
    x.open(method, url, true);
    x.responseType = 'arraybuffer';
    for (const [k, v] of Object.entries(headers)) { if (!/^(cache-control|pragma)$/i.test(k)) x.setRequestHeader(k, v); }
    x.onerror = () => reject(new TypeError('network error'));
    x.ontimeout = () => reject(new TypeError('timeout'));
    x.onload = () => {
      const buf = x.response;
      resolve({
        status: x.status, ok: x.status >= 200 && x.status < 300,
        headers: { get: (k) => x.getResponseHeader(k) },
        text: async () => new TextDecoder().decode(buf), arrayBuffer: async () => buf,
      });
    };
    x.send(body === undefined ? null : body);
  });
}

export class StickError extends Error {
  constructor(msg, status, method, path) { super(msg); this.status = status; this.method = method; this.path = path; }
}

export class StickFS {
  /**
   * @param {object} o
   * @param {string} [o.origin]       e.g. "http://172.25.63.1" (default: location.origin)
   * @param {string} [o.root]         URL prefix of the volume, default "/myconnect"
   * @param {function} [o.fetch]
   * @param {number} [o.concurrency]  the stick is tiny (Connection: close), default 1
   * @param {boolean} [o.sendDate]    send X-AirStash-Date on PUT/MKCOL (default false: the stick answered 500 to our date format)
   */
  constructor({ origin, root = '/myconnect', fetch: f, concurrency = 1, sendDate = false, retries = 2 } = {}) {
    this.origin = origin ?? (typeof location !== 'undefined' ? location.origin : '');
    this.root = root.replace(/\/$/, '');
    this._fetch = f ?? globalThis.fetch.bind(globalThis);
    this.sendDate = sendDate;
    this.retries = retries;
    this._dirs = new Set(['/']); // folders known to exist (the stick answers 500, not 404, for a PUT into a missing folder)
    this.directWorks = true; // flips to false if direct GET 404s on a file the listing shows
    this._q = []; this._active = 0; this._max = concurrency;
    this.stats = { requests: 0, retried: 0 };
  }

  url(path) { return this.origin + this.root + encPath(normPath(path)); }

  // --- request plumbing -------------------------------------------------
  _slot() {
    return new Promise((res) => {
      const go = () => { this._active++; res(() => { this._active--; const n = this._q.shift(); if (n) n(); }); };
      this._active < this._max ? go() : this._q.push(go);
    });
  }

  async _req(method, url, { headers = {}, body, ok = [200, 201, 204, 206], path = '' } = {}) {
    const release = await this._slot();
    try {
      let last;
      for (let i = 0; i <= this.retries; i++) {
        try {
          this.stats.requests++;
          const r = await this._fetch(url, { method, headers, body, cache: 'no-store' });
          if (!ok.includes(r.status)) {
            let body = ''; try { body = (await r.text()).replace(/\s+/g, ' ').slice(0, 160); } catch { /* ignore */ }
            const e = new StickError(`${method} ${path || url} -> ${r.status}${body ? ' ' + body : ''}`, r.status, method, path);
            if (r.status >= 500 && i < this.retries) { last = e; this.stats.retried++; await new Promise((s) => setTimeout(s, 300 * (i + 1))); continue; }
            throw e;
          }
          return r;
        } catch (e) {
          if (e instanceof StickError) throw e;
          last = e; // network hiccup (the stick drops connections now and then)
          this.stats.retried++;
          await new Promise((s) => setTimeout(s, 300 * (i + 1)));
        }
      }
      throw last;
    } finally { release(); }
  }

  // --- reads ------------------------------------------------------------
  /** @returns {Promise<{name,path,type:'file'|'dir',size:number,mtime:Date|null,url:string}[]>} */
  async list(path = '/') {
    path = normPath(path);
    const r = await this._req('GET', this.url(path) + (path === '/' ? '' : '/'), { path });
    const html = await r.text();
    const out = [];
    const re = /<tr size="(-?\d+)" date="([^"]*)">\s*<td[^>]*><\/td>\s*<td[^>]*>\s*<a href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/g;
    let m;
    while ((m = re.exec(html))) {
      const size = +m[1];
      if (size === -2) continue; // header row
      const name = unesc(m[4].trim());
      const isDir = size === -1;
      const href = unesc(m[3]);
      out.push({
        name, path: join(path, name), type: isDir ? 'dir' : 'file', size: isDir ? 0 : size,
        mtime: m[2] ? new Date(m[2]) : null,
        url: isDir ? this.url(join(path, name)) : (href.startsWith('/') ? this.origin + href : this.url(join(path, name))),
      });
    }
    return out;
  }

  async stat(path) {
    path = normPath(path);
    if (path === '/') return { name: '', path, type: 'dir', size: 0, mtime: null, url: this.url('/') };
    let entries;
    try { entries = await this.list(dirname(path)); } catch (e) { if (e.status === 404) return null; throw e; }
    return entries.find((e) => e.name === basename(path)) || null;
  }
  async exists(path) { return !!(await this.stat(path)); }

  async _getResponse(path) {
    path = normPath(path);
    if (this.directWorks) {
      try { return await this._req('GET', this.url(path), { path, ok: [200, 206] }); }
      catch (e) {
        if (!(e instanceof StickError) || e.status !== 404) throw e;
        const st = await this.stat(path);
        if (!st || st.type !== 'file') throw e;
        this.directWorks = false; // listing says it exists but direct URL 404s: use cache-token URLs from now on
      }
    }
    const st = await this.stat(path);
    if (!st || st.type !== 'file') throw new StickError(`GET ${path} -> 404`, 404, 'GET', path);
    return this._req('GET', st.url, { path, ok: [200, 206] });
  }

  async readBytes(path) { return new Uint8Array(await (await this._getResponse(path)).arrayBuffer()); }
  async readText(path) { return (await this._getResponse(path)).text(); }
  async readJSON(path, fallback) {
    try { return JSON.parse(await this.readText(path)); }
    catch (e) { if (e instanceof StickError && e.status === 404 && fallback !== undefined) return fallback; throw e; }
  }

  // --- writes -----------------------------------------------------------
  async mkdir(path) {
    path = normPath(path);
    try {
      await this._req('MKCOL', this.url(path), { path, headers: this.sendDate ? { 'X-AirStash-Date': stickDate() } : {}, ok: [200, 201, 204] });
    } catch (e) {
      // already there -> fine (405 per WebDAV, 409/412 on some servers)
      if (e instanceof StickError && [405, 409, 412].includes(e.status) && (await this.stat(path))?.type === 'dir') return;
      throw e;
    }
  }
  async mkdirp(path) {
    const parts = normPath(path).split('/').filter(Boolean);
    let cur = '';
    for (const p of parts) {
      cur += '/' + p;
      if (this._dirs.has(cur)) continue;
      if (!(await this.stat(cur))) await this.mkdir(cur);
      this._dirs.add(cur);
    }
  }
  async _ensureDir(dir) { if (!this._dirs.has(dir)) await this.mkdirp(dir); }
  _forget(p) { for (const d of [...this._dirs]) if (d === p || d.startsWith(p + '/')) this._dirs.delete(d); }

  /** PUT. Creates missing parent folders unless {parents:false}. */
  async write(path, data, { type, parents = true, mtime } = {}) {
    path = normPath(path);
    if (typeof data === 'string') data = new TextEncoder().encode(data);
    const headers = { 'Content-Type': type || mimeFor(path) };
    if (this.sendDate) headers['X-AirStash-Date'] = stickDate(mtime);
    const put = () => this._req('PUT', this.url(path), { path, headers, body: data, ok: [200, 201, 204] });
    if (parents) await this._ensureDir(dirname(path));
    try { await put(); }
    catch (e) {
      // folder may have been removed behind our back: forget it, recreate, retry once
      if (parents && e instanceof StickError && e.status >= 400) { this._forget(dirname(path)); await this._ensureDir(dirname(path)); await put(); }
      else throw e;
    }
  }
  async writeJSON(path, obj, opts) { return this.write(path, JSON.stringify(obj, null, 1), { type: 'application/json', ...opts }); }

  async move(from, to, { overwrite = false } = {}) {
    from = normPath(from); to = normPath(to);
    const headers = { Destination: this.url(to), Overwrite: overwrite ? 'T' : 'F' };
    await this._req('MOVE', this.url(from), { path: from, headers, ok: [200, 201, 204] });
    this._forget(from);
  }

  async remove(path) { path = normPath(path); await this._req('DELETE', this.url(path), { path, ok: [200, 204] }); this._forget(path); }

  /** Delete a folder tree (children first; the stick may refuse non-empty DELETE). */
  async removeAll(path) {
    path = normPath(path);
    const st = await this.stat(path);
    if (!st) return;
    if (st.type === 'dir') for (const c of await this.list(path)) await this.removeAll(c.path);
    await new Promise((r) => setTimeout(r, 250)); // pace deletes: the stick can drop its Wi-Fi under a burst of them
    await this.remove(path);
  }

  /**
   * Crash-safe-ish replace: write <path>.tmpXXXX, then MOVE over the target.
   * If the stick refuses to overwrite on MOVE, delete the target first (small window where it is missing).
   */
  async writeAtomic(path, data, opts) {
    path = normPath(path);
    // Default: delete the old file, then write the new one. No rename (MOVE), which this stick handles badly.
    // There is a short moment with no file if the Wi-Fi drops between the two steps, so callers keep a .bak.
    // Pass { safe: true } for the temp-file-and-rename behaviour instead.
    if (!(opts && opts.safe)) {
      // First prove the stick takes the new bytes, under a temporary name: if it refuses (it has answered 403 to
      // writes over the home network), nothing has been touched. Then swap, keeping the old bytes in hand so a
      // failure in the middle puts the old file back instead of leaving nothing.
      const tmp = `${path}.new-${Math.random().toString(36).slice(2, 8)}`;
      await this.write(tmp, data, opts);
      let old = null;
      try { old = await this.readBytes(path); } catch (e) { if (e.status !== 404) { await this.remove(tmp).catch(() => {}); throw e; } }
      if (old) await this.remove(path).catch((e) => { if (e.status !== 404) throw e; });
      try { await this.write(path, data, opts); }
      catch (e) {
        let back = false;
        if (old) { try { await this.write(path, old, opts); back = true; } catch { /* reported below */ } }
        if (back || !old) await this.remove(tmp).catch(() => {});
        e.message += back ? ' (the previous copy was put back)' : old ? ` (the new copy is saved as ${basename(tmp)})` : '';
        throw e;
      }
      await this.remove(tmp).catch(() => {});
      return;
    }
    const tmp = `${path}.tmp${Math.random().toString(36).slice(2, 8)}`;
    await this.write(tmp, data, opts);
    try { await this.move(tmp, path, { overwrite: true }); }
    catch (e) {
      if (!(e instanceof StickError)) { await this.remove(tmp).catch(() => {}); throw e; }
      try { await this.remove(path).catch((x) => { if (x.status !== 404) throw x; }); await this.move(tmp, path); }
      catch (e2) { await this.remove(tmp).catch(() => {}); throw e2; }
    }
  }
  /**
   * Before changing many files (an update, an install): check that the stick takes a write and a delete here at all,
   * so a refusal stops us before anything was touched. Throws a StickError with a plain explanation.
   */
  async checkWritable(dir = '/stickos') {
    const p = join(dir, `write-check-${Math.random().toString(36).slice(2, 8)}.txt`);
    const explain = (e, what) => {
      const why = e.status === 401 ? 'it wants its web login, and this browser didn\u2019t give it'
        : e.status === 403 ? 'it answered 403 Forbidden'
        : e.status ? `it answered ${e.status}` : e.message;
      return new StickError(`The stick refused to ${what} (${why}), so nothing was changed. Try again from the stick\u2019s own Wi-Fi.`, e.status, e.method, p);
    };
    try { await this.write(p, 'ok', { type: 'text/plain' }); } catch (e) { throw explain(e, 'save a file'); }
    try { await this.remove(p); } catch (e) { throw explain(e, 'delete a file'); }
  }

  async writeJSONAtomic(path, obj, opts) { return this.writeAtomic(path, JSON.stringify(obj, null, 1), { type: 'application/json', ...opts }); }

  /** A StickFS-like view limited to one folder. Apps get this and can't path-escape (normPath rejects ..). */
  scope(base) {
    base = normPath(base);
    const s = this, P = (p) => join(base, p);
    const api = {
      base,
      list: async (p = '/') => (await s.list(P(p))).map((e) => ({ ...e, path: e.path.slice(base.length) || '/' })),
      stat: (p) => s.stat(P(p)), exists: (p) => s.exists(P(p)),
      readBytes: (p) => s.readBytes(P(p)), readText: (p) => s.readText(P(p)), readJSON: (p, f) => s.readJSON(P(p), f),
      write: (p, d, o) => s.write(P(p), d, o), writeJSON: (p, o, x) => s.writeJSON(P(p), o, x),
      writeAtomic: (p, d, o) => s.writeAtomic(P(p), d, o), writeJSONAtomic: (p, o, x) => s.writeJSONAtomic(P(p), o, x),
      mkdir: (p) => s.mkdir(P(p)), mkdirp: (p) => s.mkdirp(P(p)), move: (a, b, o) => s.move(P(a), P(b), o),
      remove: (p) => s.remove(P(p)), removeAll: (p) => s.removeAll(P(p)), url: (p) => s.url(P(p)),
    };
    // a bad path must reject (not throw synchronously), so callers can always use await/.catch
    for (const k of Object.keys(api)) if (typeof api[k] === 'function' && k !== 'url') { const f = api[k]; api[k] = async (...a) => f(...a); }
    return api;
  }
}

/** For apps: `const fs = StickOS.appStorage('notes')` -> scoped to /stickos/appdata/notes (created on first write). */
export function appStorage(appId, opts) {
  if (!/^[a-z0-9][a-z0-9-]{1,31}$/.test(appId)) throw new Error('bad app id');
  return new StickFS(opts).scope('/stickos/appdata/' + appId);
}
export const connect = (opts) => new StickFS(opts);
