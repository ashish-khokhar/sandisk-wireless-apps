// App package installer. Shared by the launcher (browser) and tools/deploy.mjs (Node).
// Package = zip containing manifest.json + static files (.stickapp is just a renamed .zip).
import { join, normPath } from './stick.js';

export const APPS_DIR = '/stickos/apps';
export const DATA_DIR = '/stickos/appdata';
export const REGISTRY = '/stickos/registry.json';
export const LIMITS = { files: 400, totalBytes: 24 * 1024 * 1024, fileBytes: 12 * 1024 * 1024 };
const ID_RE = /^[a-z0-9][a-z0-9-]{1,31}$/;
const VER_RE = /^\d+\.\d+\.\d+$/;

export const cmpVer = (a, b) => {
  const x = a.split('.').map(Number), y = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  return 0;
};

export function validateManifest(m, files) {
  const err = [];
  if (!m || typeof m !== 'object') return ['manifest.json is not an object'];
  if (!ID_RE.test(m.id || '')) err.push('id must match ' + ID_RE);
  if (!m.name || typeof m.name !== 'string') err.push('name is required');
  if (!VER_RE.test(m.version || '')) err.push('version must be x.y.z');
  if (!m.entry || !files[m.entry]) err.push(`entry "${m.entry}" not found in package`);
  if (m.permissions && !Array.isArray(m.permissions)) err.push('permissions must be an array');
  return err;
}

/** Unzip + validate. Returns {manifest, files:{path:Uint8Array}} or throws. */
export function readPackage(bytes, unzipSync) {
  let raw;
  try { raw = unzipSync(bytes); } catch (e) { throw new Error('Not a valid zip: ' + e.message); }
  const files = {};
  let total = 0, n = 0;
  for (const [name, data] of Object.entries(raw)) {
    if (name.endsWith('/')) continue; // folder entries
    const clean = name.replace(/^\.\//, '');
    if (clean.startsWith('/') || clean.includes('\\') || clean.split('/').includes('..')) throw new Error('Unsafe path in package: ' + name);
    normPath(clean); // rejects exFAT-illegal characters
    if (data.length > LIMITS.fileBytes) throw new Error(`${clean} is too large`);
    total += data.length; n++;
    files[clean] = data;
  }
  if (n > LIMITS.files) throw new Error('Too many files in package');
  if (total > LIMITS.totalBytes) throw new Error('Package too large');
  if (!files['manifest.json']) throw new Error('manifest.json missing');
  let manifest;
  try { manifest = JSON.parse(new TextDecoder().decode(files['manifest.json'])); } catch { throw new Error('manifest.json is not valid JSON'); }
  const errs = validateManifest(manifest, files);
  if (errs.length) throw new Error('Invalid manifest: ' + errs.join('; '));
  return { manifest, files };
}

export async function loadRegistry(fs) {
  const r = await fs.readJSON(REGISTRY, null).catch((e) => { if (e.status === 404) return null; throw e; });
  return r && Array.isArray(r.apps) ? r : { version: 1, apps: [] };
}
/** Everything lives under /stickos now. Move apps and data from the old root-level /apps and /appdata (one-off, safe to call every start). */
export async function migrateLegacy(fs) {
  const moved = [];
  for (const [oldDir, newDir] of [['/apps', APPS_DIR], ['/appdata', DATA_DIR]]) {
    let kids; try { kids = await fs.list(oldDir); } catch (e) { if (e.status === 404) continue; throw e; }
    await fs.mkdirp(newDir);
    const have = new Set((await fs.list(newDir)).map((x) => x.name));
    for (const k of kids) {
      if (have.has(k.name) || /\.(new|old)-/.test(k.name)) continue;
      await fs.move(join(oldDir, k.name), join(newDir, k.name)); moved.push(join(oldDir, k.name));
    }
  }
  return moved;
}
const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
/**
 * The stick sometimes corrupts files it already holds: a later write can land on top of an older file (seen in the
 * wild: launcher.js starting with the text of registry.json). So after writing, read everything back and compare;
 * rewrite whatever differs and check the whole set again, because a rewrite can damage a neighbour.
 * items: [{ path, bytes }]. Returns the paths that were repaired. Throws if it can't get a clean pass.
 */
export async function verifyAndRepair(fs, items, { rounds = 4, onLog = () => {} } = {}) {
  const repaired = new Set();
  for (let round = 1; round <= rounds; round++) {
    const bad = [];
    for (const it of items) {
      let got = null;
      try { got = await fs.readBytes(it.path); } catch { /* missing counts as bad */ }
      if (!got || !same(got, it.bytes)) bad.push(it);
    }
    if (!bad.length) return [...repaired];
    onLog(`round ${round}: ${bad.length} file(s) did not read back correctly, rewriting`);
    for (const it of bad) {
      repaired.add(it.path);
      await fs.remove(it.path).catch(() => {});
      await fs.write(it.path, it.bytes);
    }
  }
  throw new Error('The stick keeps returning damaged data for: ' + items.map((i) => i.path).slice(0, 5).join(', ') + '. Try again after restarting the stick.');
}

export async function saveRegistry(fs, reg) { await fs.writeJSONAtomic(REGISTRY, reg); }

/**
 * Install or upgrade an app in place (see the note in the body about why nothing is deleted).
 * onProgress(done, total, label)
 */
export async function installPackage(fs, bytes, { unzipSync, onProgress = () => {}, allowDowngrade = false } = {}) {
  const { manifest, files } = readPackage(bytes, unzipSync);
  if (typeof fs.checkWritable === 'function') await fs.checkWritable('/stickos');
  const reg = await loadRegistry(fs);
  const cur = reg.apps.find((a) => a.id === manifest.id);
  if (cur && !allowDowngrade && cmpVer(manifest.version, cur.version) < 0) {
    throw new Error(`${manifest.id} ${cur.version} is already installed (package is ${manifest.version})`);
  }
  // Files are written straight into the app's folder, replacing older versions. No staging folder and no rename
  // (this stick handled the old folder swap badly). Files that a newer version no longer ships are left behind,
  // which is harmless. verifyAndRepair below catches a half-written install.
  const final = join(APPS_DIR, manifest.id);
  const names = Object.keys(files);
  let done = 0;
  await fs.mkdirp(final);
  for (const name of names) {
    onProgress(done++, names.length, name);
    await fs.writeAtomic(join(final, name), files[name]); // delete, then write: this stick doesn't overwrite reliably
  }
  // read back what we just installed (see verifyAndRepair)
  const expected = names.map((name) => ({ path: join(final, name), bytes: files[name] }));
  await verifyAndRepair(fs, expected, { onLog: (m) => onProgress(done, names.length, m) });
  const entry = {
    id: manifest.id, name: manifest.name, version: manifest.version, entry: manifest.entry,
    icon: manifest.icon || null, description: manifest.description || '', permissions: manifest.permissions || [],
    ...(Array.isArray(manifest.replaces) && manifest.replaces.length ? { replaces: manifest.replaces } : {}),
    installedAt: new Date().toISOString(),
  };
  const fresh = await loadRegistry(fs); // re-read: someone else may have installed meanwhile
  fresh.apps = fresh.apps.filter((a) => a.id !== entry.id).concat(entry).sort((a, b) => a.name.localeCompare(b.name));
  await saveRegistry(fs, fresh);
  // the registry write is the one most likely to land on top of something: check the app files again, and the registry itself
  await verifyAndRepair(fs, expected, { onLog: (m) => onProgress(done, names.length, m) });
  const back = await loadRegistry(fs);
  if (!back.apps.some((a) => a.id === entry.id)) await saveRegistry(fs, fresh);
  // An app that took over from another one (manifest "replaces": ["old-id"]) removes the old app and its data,
  // only now that the new one is fully installed.
  const removed = [];
  for (const old of Array.isArray(manifest.replaces) ? manifest.replaces : []) {
    if (old === manifest.id || !ID_RE.test(old) || !back.apps.concat(fresh.apps).some((a) => a.id === old)) continue;
    onProgress(done, names.length, 'removing ' + old);
    await uninstallApp(fs, old, { keepData: false });
    removed.push(old);
  }
  return { manifest, upgraded: !!cur, from: cur?.version, expected, removed };
}

export async function uninstallApp(fs, id, { keepData = true } = {}) {
  if (!ID_RE.test(id)) throw new Error('bad id');
  await fs.removeAll(join(APPS_DIR, id));
  if (!keepData) await fs.removeAll(join(DATA_DIR, id));
  const reg = await loadRegistry(fs);
  reg.apps = reg.apps.filter((a) => a.id !== id);
  await saveRegistry(fs, reg);
}

// Pure-JS SHA-256: crypto.subtle does not exist on plain http pages (the stick has no TLS), so we bring our own.
export function sha256Js(bytes) {
  const K = new Uint32Array([0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2]);
  const H = new Uint32Array([0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19]);
  const n = bytes.length, padded = new Uint8Array(((n + 9 + 63) >> 6) << 6);
  padded.set(bytes); padded[n] = 0x80;
  const dv = new DataView(padded.buffer);
  dv.setUint32(padded.length - 8, Math.floor(n / 0x20000000)); dv.setUint32(padded.length - 4, (n << 3) >>> 0);
  const w = new Uint32Array(64), rr = (x, k) => (x >>> k) | (x << (32 - k));
  for (let o = 0; o < padded.length; o += 64) {
    for (let i = 0; i < 16; i++) w[i] = dv.getUint32(o + i * 4);
    for (let i = 16; i < 64; i++) { const a = rr(w[i-15],7)^rr(w[i-15],18)^(w[i-15]>>>3), b = rr(w[i-2],17)^rr(w[i-2],19)^(w[i-2]>>>10); w[i] = (w[i-16]+a+w[i-7]+b)|0; }
    let [a,b,c,d,e,f,g,h] = H;
    for (let i = 0; i < 64; i++) {
      const t1 = (h + (rr(e,6)^rr(e,11)^rr(e,25)) + ((e&f)^(~e&g)) + K[i] + w[i]) | 0;
      const t2 = ((rr(a,2)^rr(a,13)^rr(a,22)) + ((a&b)^(a&c)^(b&c))) | 0;
      h=g; g=f; f=e; e=(d+t1)|0; d=c; c=b; b=a; a=(t1+t2)|0;
    }
    H[0]+=a; H[1]+=b; H[2]+=c; H[3]+=d; H[4]+=e; H[5]+=f; H[6]+=g; H[7]+=h;
  }
  return [...H].map((x) => (x >>> 0).toString(16).padStart(8, '0')).join('');
}
export async function sha256Hex(bytes) {
  if (globalThis.crypto?.subtle) {
    const d = await crypto.subtle.digest('SHA-256', bytes);
    return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
  }
  return sha256Js(bytes);
}
