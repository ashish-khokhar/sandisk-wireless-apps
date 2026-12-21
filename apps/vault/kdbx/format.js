// KDBX 3.x (read) and 4.x (read/write) container format: header, key derivation, ciphers, block streams.
// Pure JS crypto (lib/crypto.js) because crypto.subtle is unavailable on the stick's plain-http pages.
import * as C from '../lib/crypto.js';
import { parseXml, serializeXml, kid, kids, el } from './xml.js';

export class KdbxError extends Error { constructor(code, msg) { super(msg); this.code = code; } }
// codes: NOT_KDBX, UNSUPPORTED, BAD_CREDENTIALS, CORRUPT

export const CIPHER = { AES: '31c1f2e6bf714350be5805216afc5aff', CHACHA20: 'd6038a2b8b6f4cb5a524339a31dbb59a', TWOFISH: 'ad68f29f576f4bb9a36ad47af965346c' };
export const KDF = { AES4: 'c9d9f39a628a4460bf740d08c18a4fea', AES3: '7c02bb8279a74ac0927d114a00648238', ARGON2D: 'ef636ddf8c29444b91f7a9a403e30a0c', ARGON2ID: '9e298b1956db4773b23dfc3ec6f0a1e6' };

const te = new TextEncoder(), td = new TextDecoder();
export const hex = (u) => [...u].map((b) => b.toString(16).padStart(2, '0')).join('');
export const fromHex = (s) => Uint8Array.from(s.match(/../g) || [], (h) => parseInt(h, 16));
export const rand = (n) => crypto.getRandomValues(new Uint8Array(n));
export function b64(u) { let s = ''; for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000)); return btoa(s); }
export const unb64 = (s) => Uint8Array.from(atob(s.replace(/\s+/g, '')), (c) => c.charCodeAt(0));
export function concat(...a) { const o = new Uint8Array(a.reduce((n, x) => n + x.length, 0)); let p = 0; for (const x of a) { o.set(x, p); p += x.length; } return o; }
export function eq(a, b) { if (a.length !== b.length) return false; let d = 0; for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i]; return d === 0; }
const u32 = (n) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n, true); return b; };
const u64 = (n) => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, BigInt(n), true); return b; };
const tick = () => new Promise((r) => setTimeout(r, 0));

// --- VariantDictionary (KDF parameters, public custom data) ----------------
export function parseVariantDict(data) {
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  if ((dv.getUint16(0, true) >> 8) !== 1) throw new KdbxError('UNSUPPORTED', 'Unsupported variant dictionary version');
  let p = 2; const out = {};
  for (;;) {
    const type = data[p++]; if (type === 0) break;
    const kl = dv.getInt32(p, true); p += 4; const key = td.decode(data.subarray(p, p + kl)); p += kl;
    const vl = dv.getInt32(p, true); p += 4; const raw = data.slice(p, p + vl); p += vl;
    const d = new DataView(raw.buffer);
    let v;
    switch (type) {
      case 0x04: v = d.getUint32(0, true); break;
      case 0x05: v = d.getBigUint64(0, true); break;
      case 0x08: v = raw[0] !== 0; break;
      case 0x0c: v = d.getInt32(0, true); break;
      case 0x0d: v = d.getBigInt64(0, true); break;
      case 0x18: v = td.decode(raw); break;
      case 0x42: v = raw; break;
      default: throw new KdbxError('UNSUPPORTED', 'Unknown variant type ' + type);
    }
    out[key] = { t: type, v };
  }
  return out;
}
export function writeVariantDict(vd) {
  const parts = [new Uint8Array([0x00, 0x01])];
  for (const [k, { t, v }] of Object.entries(vd)) {
    let raw;
    switch (t) {
      case 0x04: raw = u32(v); break;
      case 0x05: raw = u64(v); break;
      case 0x08: raw = new Uint8Array([v ? 1 : 0]); break;
      case 0x0c: raw = new Uint8Array(4); new DataView(raw.buffer).setInt32(0, v, true); break;
      case 0x0d: raw = new Uint8Array(8); new DataView(raw.buffer).setBigInt64(0, BigInt(v), true); break;
      case 0x18: raw = te.encode(v); break;
      case 0x42: raw = v; break;
      default: throw new Error('bad variant type');
    }
    const kb = te.encode(k);
    parts.push(new Uint8Array([t]), u32(kb.length), kb, u32(raw.length), raw);
  }
  parts.push(new Uint8Array([0]));
  return concat(...parts);
}
const num = (x) => (typeof x === 'bigint' ? Number(x) : x);

/** Friendly KDF description used by the UI and by newKdf(). */
export function describeKdf(vd) {
  const id = hex(vd.$UUID.v);
  if (id === KDF.ARGON2D || id === KDF.ARGON2ID) return { type: id === KDF.ARGON2ID ? 'argon2id' : 'argon2d', memoryKiB: num(vd.M.v) / 1024, iterations: num(vd.I.v), parallelism: num(vd.P.v) };
  if (id === KDF.AES4 || id === KDF.AES3) return { type: 'aes', rounds: num(vd.R.v) };
  return { type: 'unknown' };
}
export function newKdf({ type = 'argon2id', memoryKiB = 32768, iterations = 4, parallelism = 2, rounds = 600000 } = {}) {
  if (type === 'aes') return { $UUID: { t: 0x42, v: fromHex(KDF.AES4) }, S: { t: 0x42, v: rand(32) }, R: { t: 0x05, v: BigInt(rounds) } };
  return {
    $UUID: { t: 0x42, v: fromHex(type === 'argon2d' ? KDF.ARGON2D : KDF.ARGON2ID) }, S: { t: 0x42, v: rand(32) },
    P: { t: 0x04, v: parallelism }, M: { t: 0x05, v: BigInt(memoryKiB) * 1024n }, I: { t: 0x05, v: BigInt(iterations) }, V: { t: 0x04, v: 0x13 },
  };
}
export const kdfKey = (vd) => hex(writeVariantDict(vd)); // identity of "same KDF + same salt" for caching transformed keys

// --- keys ---------------------------------------------------------------------
export function keyFileKey(bytes) {
  const text = td.decode(bytes).replace(/^\ufeff/, '').trim();
  if (text.startsWith('<')) {
    try {
      const root = parseXml(text);
      if (root.n === 'KeyFile') {
        const ver = (kid(kid(root, 'Meta') || el('x'), 'Version') || {}).t || '1.0';
        const data = kid(kid(root, 'Key'), 'Data');
        if (ver.startsWith('2')) {
          const k = fromHex(data.t.replace(/\s+/g, ''));
          if (data.a.Hash) { const h = hex(C.sha256(k).subarray(0, 4)).toUpperCase(); if (h !== data.a.Hash.replace(/\s+/g, '').toUpperCase()) throw new KdbxError('BAD_CREDENTIALS', 'Key file is damaged (hash mismatch)'); }
          return k;
        }
        const k = unb64(data.t);
        if (k.length === 32) return k;
        return C.sha256(k);
      }
    } catch (e) { if (e instanceof KdbxError) throw e; /* not a key file XML: fall through to hashing */ }
  }
  if (bytes.length === 32) return bytes;
  if (bytes.length === 64 && /^[0-9a-fA-F]{64}$/.test(td.decode(bytes))) return fromHex(td.decode(bytes));
  return C.sha256(bytes);
}

export function compositeKey({ password, keyfile } = {}) {
  const parts = [];
  if (password) parts.push(C.sha256(te.encode(password)));
  if (keyfile) parts.push(keyFileKey(keyfile));
  if (!parts.length) throw new KdbxError('BAD_CREDENTIALS', 'A password or a key file is required');
  return C.sha256(concat(...parts));
}

export async function transformKey(composite, vd, onProgress) {
  const id = hex(vd.$UUID.v);
  if (id === KDF.AES4 || id === KDF.AES3) return aesKdf(composite, vd.S.v, num(vd.R.v), onProgress);
  if (id === KDF.ARGON2D || id === KDF.ARGON2ID) {
    const fn = id === KDF.ARGON2ID ? C.argon2idAsync : C.argon2dAsync;
    return fn(composite, vd.S.v, {
      t: num(vd.I.v), m: num(vd.M.v) / 1024, p: num(vd.P.v), version: vd.V ? num(vd.V.v) : 0x13, dkLen: 32,
      key: vd.K ? vd.K.v : undefined, personalization: vd.A ? vd.A.v : undefined, asyncTick: 25, onProgress,
    });
  }
  throw new KdbxError('UNSUPPORTED', 'Unsupported key derivation function');
}
async function aesKdf(composite, seed, rounds, onProgress) {
  const xk = C._expandKeyLE(seed);
  const buf = Uint8Array.from(composite);
  const b1 = buf.subarray(0, 16), b2 = buf.subarray(16, 32);
  const CH = 50000;
  for (let r = 0; r < rounds;) {
    const end = Math.min(rounds, r + CH);
    for (; r < end; r++) { C._encryptBlock(xk, b1); C._encryptBlock(xk, b2); }
    if (onProgress) onProgress(r / rounds);
    await tick();
  }
  return C.sha256(buf);
}

// --- inner random stream (protects passwords inside the XML) ----------------------
function keystream(id, key, len) {
  const zeros = new Uint8Array(len);
  if (id === 3) { const h = C.sha512(key); return C.chacha20(h.subarray(0, 32), h.subarray(32, 44), zeros); }
  if (id === 2) return C.salsa20(C.sha256(key), fromHex('e830094b97205d2a'), zeros);
  throw new KdbxError('UNSUPPORTED', 'Unsupported inner stream cipher (' + id + ')');
}
const protectedValues = (root) => { const out = []; (function w(n) { if (n.n === 'Value' && n.a.Protected === 'True') out.push(n); for (const c of n.c) w(c); })(root); return out; };

function decryptProtected(root, id, key) {
  const vals = protectedValues(root);
  const raws = vals.map((v) => (v.t ? unb64(v.t) : new Uint8Array(0)));
  const total = raws.reduce((n, r) => n + r.length, 0);
  if (!total) return;
  const ks = keystream(id, key, total);
  let p = 0;
  vals.forEach((v, i) => { const r = raws[i]; const o = new Uint8Array(r.length); for (let j = 0; j < r.length; j++) o[j] = r[j] ^ ks[p + j]; p += r.length; v.t = td.decode(o); });
}
function encryptProtected(root, id, key) { // root must be a private copy
  const vals = protectedValues(root);
  const raws = vals.map((v) => te.encode((v.t || '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')));
  const total = raws.reduce((n, r) => n + r.length, 0);
  const ks = total ? keystream(id, key, total) : new Uint8Array(0);
  let p = 0;
  vals.forEach((v, i) => { const r = raws[i]; const o = new Uint8Array(r.length); for (let j = 0; j < r.length; j++) o[j] = r[j] ^ ks[p + j]; p += r.length; v.t = b64(o); });
}

// --- header -----------------------------------------------------------------------
const SIG1 = 0x9aa2d903, SIG2 = 0xb54bfb67;
function parseHeader(buf) {
  if (buf.length < 12) throw new KdbxError('NOT_KDBX', 'File is too small to be a KeePass database');
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  if (dv.getUint32(0, true) !== SIG1) throw new KdbxError('NOT_KDBX', 'This is not a KeePass database file');
  const s2 = dv.getUint32(4, true);
  if (s2 === 0xb54bfb65) throw new KdbxError('UNSUPPORTED', 'KeePass 1.x (.kdb) files are not supported');
  if (s2 !== SIG2) throw new KdbxError('NOT_KDBX', 'This is not a KeePass 2 database file');
  const minor = dv.getUint16(8, true), major = dv.getUint16(10, true);
  if (major < 3 || major > 4) throw new KdbxError('UNSUPPORTED', `Unsupported KDBX version ${major}.${minor}`);
  let p = 12; const f = new Map();
  for (;;) {
    if (p >= buf.length) throw new KdbxError('CORRUPT', 'Header is truncated');
    const id = buf[p++];
    const size = major >= 4 ? dv.getUint32(p, true) : dv.getUint16(p, true); p += major >= 4 ? 4 : 2;
    if (p + size > buf.length) throw new KdbxError('CORRUPT', 'Header is truncated');
    f.set(id, buf.slice(p, p + size)); p += size;
    if (id === 0) break;
  }
  return { major, minor, fields: f, end: p };
}

// --- payload streams ----------------------------------------------------------------
const blockKey = (i, base) => C.sha512(concat(u64(i), base));
function readHmacBlocks(buf, pos, base) {
  const out = []; const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  for (let i = 0; ; i++) {
    if (pos + 36 > buf.length) throw new KdbxError('CORRUPT', 'Database is truncated');
    const mac = buf.subarray(pos, pos + 32); const size = dv.getUint32(pos + 32, true);
    if (pos + 36 + size > buf.length) throw new KdbxError('CORRUPT', 'Database is truncated');
    const data = buf.subarray(pos + 36, pos + 36 + size);
    const want = C.hmac(C.sha256, blockKey(i, base), concat(u64(i), u32(size), data));
    if (!eq(mac, want)) throw new KdbxError('CORRUPT', 'Database is damaged (block checksum failed)');
    pos += 36 + size;
    if (size === 0) break;
    out.push(data);
  }
  return concat(...out);
}
function writeHmacBlocks(data, base) {
  const BLOCK = 1 << 20, out = [];
  let i = 0;
  for (let p = 0; p < data.length; p += BLOCK, i++) {
    const d = data.subarray(p, p + BLOCK);
    out.push(C.hmac(C.sha256, blockKey(i, base), concat(u64(i), u32(d.length), d)), u32(d.length), d);
  }
  out.push(C.hmac(C.sha256, blockKey(i, base), concat(u64(i), u32(0))), u32(0));
  return concat(...out);
}
function readHashedBlocks(buf) { // KDBX 3
  const out = []; const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength); let p = 0;
  for (;;) {
    if (p + 40 > buf.length) throw new KdbxError('CORRUPT', 'Database is truncated');
    const hash = buf.subarray(p + 4, p + 36), size = dv.getUint32(p + 36, true); p += 40;
    if (size === 0) break;
    const data = buf.subarray(p, p + size); p += size;
    if (!eq(C.sha256(data), hash)) throw new KdbxError('CORRUPT', 'Database is damaged (block hash failed)');
    out.push(data);
  }
  return concat(...out);
}

function cipherDecrypt(cipherHex, key, iv, data) {
  if (cipherHex === CIPHER.AES) return C.cbc(key, iv).decrypt(data);
  if (cipherHex === CIPHER.CHACHA20) return C.chacha20(key, iv, data);
  if (cipherHex === CIPHER.TWOFISH) throw new KdbxError('UNSUPPORTED', 'This database uses the Twofish cipher, which is not supported. Re-save it with AES or ChaCha20 in KeePassXC.');
  throw new KdbxError('UNSUPPORTED', 'Unknown cipher');
}
function cipherEncrypt(cipherHex, key, iv, data) {
  if (cipherHex === CIPHER.AES) return C.cbc(key, iv).encrypt(data);
  if (cipherHex === CIPHER.CHACHA20) return C.chacha20(key, iv, data);
  throw new KdbxError('UNSUPPORTED', 'Unsupported cipher');
}

// --- binaries -------------------------------------------------------------------------
/** returns pool [{data, protected}] and rewrites refs so that Ref attributes index the pool */
function liftV3Binaries(root) {
  const meta = kid(root, 'Meta'); const bins = meta && kid(meta, 'Binaries');
  const pool = [], map = new Map();
  if (bins) {
    for (const b of kids(bins, 'Binary')) {
      let data = b.t ? unb64(b.t) : new Uint8Array(0);
      if (b.a.Compressed === 'True' && data.length) data = C.gunzipSync(data);
      map.set(b.a.ID, pool.length); pool.push({ data, protected: b.a.Protected === 'True' });
    }
    meta.c = meta.c.filter((x) => x !== bins);
  }
  (function w(n) {
    if (n.n === 'Binary' && kid(n, 'Value') && kid(n, 'Value').a.Ref !== undefined) { const v = kid(n, 'Value'); if (map.has(v.a.Ref)) v.a.Ref = String(map.get(v.a.Ref)); }
    for (const c of n.c) w(c);
  })(root);
  return pool;
}

// --- open --------------------------------------------------------------------------------
/**
 * @param bytes  database file
 * @param opts   {password, keyfile(Uint8Array)} | {compositeKey}; {transformedKeyCache: Map} optional; onProgress(0..1)
 */
export async function decryptDatabase(bytes, opts = {}) {
  const h = parseHeader(bytes);
  const F = h.fields;
  const cipher = hex(F.get(2) || new Uint8Array(0));
  const compression = F.get(3) ? new DataView(F.get(3).buffer).getUint32(0, true) : 1;
  const composite = opts.compositeKey || compositeKey(opts);
  const headerBytes = bytes.subarray(0, h.end);
  const iv = F.get(7), seed = F.get(4);
  if (!iv || !seed || !cipher) throw new KdbxError('CORRUPT', 'Header is incomplete');

  let kdfVD, transformed, payload, innerId, innerKey, pool = [], publicCustomData = null;

  const getTransformed = async (vd) => {
    const key = kdfKey(vd);
    const cache = opts.transformedKeyCache;
    if (cache && cache.has(key + hex(composite))) return cache.get(key + hex(composite));
    const t = await transformKey(composite, vd, opts.onProgress);
    if (cache) cache.set(key + hex(composite), t);
    return t;
  };

  if (h.major >= 4) {
    if (!F.get(11)) throw new KdbxError('CORRUPT', 'Missing KDF parameters');
    kdfVD = parseVariantDict(F.get(11));
    if (F.get(12)) publicCustomData = F.get(12);
    if (!eq(C.sha256(headerBytes), bytes.subarray(h.end, h.end + 32))) throw new KdbxError('CORRUPT', 'Database header is damaged');
    transformed = await getTransformed(kdfVD);
    const base = C.sha512(concat(seed, transformed, new Uint8Array([1])));
    const hmacKey = C.sha512(concat(u64(0xffffffffffffffffn), base));
    if (!eq(C.hmac(C.sha256, hmacKey, headerBytes), bytes.subarray(h.end + 32, h.end + 64))) throw new KdbxError('BAD_CREDENTIALS', 'Wrong password or key file');
    let enc = readHmacBlocks(bytes, h.end + 64, base);
    let dec = cipherDecrypt(cipher, C.sha256(concat(seed, transformed)), iv, enc);
    if (compression === 1) dec = C.gunzipSync(dec);
    // inner header
    const dv = new DataView(dec.buffer, dec.byteOffset, dec.byteLength); let p = 0;
    for (;;) {
      const id = dec[p++]; const size = dv.getUint32(p, true); p += 4; const d = dec.subarray(p, p + size); p += size;
      if (id === 0) break;
      if (id === 1) innerId = new DataView(d.buffer, d.byteOffset).getUint32(0, true);
      else if (id === 2) innerKey = d.slice();
      else if (id === 3) pool.push({ data: d.slice(1), protected: (d[0] & 1) === 1 });
    }
    payload = td.decode(dec.subarray(p));
  } else {
    // KDBX 3.x
    const ts = F.get(5), rounds = F.get(6), ssb = F.get(9);
    if (!ts || !rounds || !ssb || !F.get(8)) throw new KdbxError('CORRUPT', 'Header is incomplete');
    kdfVD = { $UUID: { t: 0x42, v: fromHex(KDF.AES3) }, S: { t: 0x42, v: ts }, R: { t: 0x05, v: new DataView(rounds.buffer, rounds.byteOffset).getBigUint64(0, true) } };
    transformed = await getTransformed(kdfVD);
    let dec;
    try { dec = cipherDecrypt(cipher, C.sha256(concat(seed, transformed)), iv, bytes.subarray(h.end)); } catch (e) { if (e instanceof KdbxError) throw e; throw new KdbxError('BAD_CREDENTIALS', 'Wrong password or key file'); }
    if (!eq(dec.subarray(0, 32), ssb)) throw new KdbxError('BAD_CREDENTIALS', 'Wrong password or key file');
    let data = readHashedBlocks(dec.subarray(32));
    if (compression === 1) data = C.gunzipSync(data);
    payload = td.decode(data);
    innerId = F.get(10) ? new DataView(F.get(10).buffer).getUint32(0, true) : 2;
    innerKey = F.get(8);
  }

  let root;
  try { root = parseXml(payload); } catch (e) { throw new KdbxError('CORRUPT', 'Database content is damaged: ' + e.message); }
  if (root.n !== 'KeePassFile') throw new KdbxError('CORRUPT', 'Unexpected database content');
  if (h.major < 4) pool = liftV3Binaries(root);
  decryptProtected(root, innerId, innerKey);
  return {
    major: h.major, minor: h.minor, cipher, compression: compression === 1, kdf: kdfVD, publicCustomData,
    root, binaries: pool, compositeKey: composite, transformedKey: transformed,
    comment: F.get(1) || null,
  };
}

// --- save (always KDBX 4) ---------------------------------------------------------------------
/** model: {minor, cipher, compression, kdf, publicCustomData, root(xml tree), binaries, compositeKey, transformedKey|null} */
export async function encryptDatabase(model, { onProgress } = {}) {
  if (!model.transformedKey) model.transformedKey = await transformKey(model.compositeKey, model.kdf, onProgress);
  const seed = rand(32);
  const iv = rand(model.cipher === CIPHER.CHACHA20 ? 12 : 16);
  const hdr = [u32(SIG1), u32(SIG2), new Uint8Array([model.minor || 0, 0, 4, 0])];
  const field = (id, data) => hdr.push(new Uint8Array([id]), u32(data.length), data);
  field(2, fromHex(model.cipher));
  field(3, u32(model.compression ? 1 : 0));
  field(4, seed);
  field(7, iv);
  field(11, writeVariantDict(model.kdf));
  if (model.publicCustomData) field(12, model.publicCustomData);
  field(0, new Uint8Array([13, 10, 13, 10]));
  const headerBytes = concat(...hdr);

  // private copy of the tree: re-index attachments, then encrypt protected values in document order
  const tree = JSON.parse(JSON.stringify(model.root));
  const pool = compactBinaries(tree, model.binaries);
  const innerKey = rand(64);
  encryptProtected(tree, 3, innerKey);
  const inner = [new Uint8Array([1]), u32(4), u32(3), new Uint8Array([2]), u32(64), innerKey];
  for (const b of pool) inner.push(new Uint8Array([3]), u32(b.data.length + 1), new Uint8Array([b.protected ? 1 : 0]), b.data);
  inner.push(new Uint8Array([0]), u32(0));
  let plain = concat(...inner, te.encode(serializeXml(tree)));
  if (model.compression) plain = C.gzipSync(plain);
  const enc = cipherEncrypt(model.cipher, C.sha256(concat(seed, model.transformedKey)), iv, plain);
  const base = C.sha512(concat(seed, model.transformedKey, new Uint8Array([1])));
  const hmacKey = C.sha512(concat(u64(0xffffffffffffffffn), base));
  return concat(headerBytes, C.sha256(headerBytes), C.hmac(C.sha256, hmacKey, headerBytes), writeHmacBlocks(enc, base));
}

/** Keep only referenced attachments, dedupe identical ones, and rewrite Ref indexes (in a private tree). */
export function compactBinaries(tree, pool) {
  const out = [], byHash = new Map(), remap = new Map();
  (function w(n) {
    if (n.n === 'Binary') {
      const v = kid(n, 'Value');
      if (v && v.a.Ref !== undefined && pool[+v.a.Ref]) {
        const old = +v.a.Ref;
        if (!remap.has(old)) {
          const b = pool[old], h = hex(C.sha256(b.data)) + (b.protected ? 'p' : '');
          if (!byHash.has(h)) { byHash.set(h, out.length); out.push(b); }
          remap.set(old, byHash.get(h));
        }
        v.a.Ref = String(remap.get(old));
      }
    }
    for (const c of n.c) w(c);
  })(tree);
  return out;
}
