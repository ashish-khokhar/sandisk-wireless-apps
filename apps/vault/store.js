// Vault files on the stick: /stickos/appdata/vault/<name>.kdbx. Conflict-safe, atomic saves with one .bak per session.
import { appStorage } from '/myconnect/stickos/sdk/stick.js';
import { Database } from './kdbx/db.js';
import { sha256 } from './lib/crypto.js';
import { hex } from './kdbx/format.js';

export const fs = appStorage('vault');
/** safe = write a temp file and rename it over the database. Safer if the Wi-Fi drops mid-save, but the rename makes the stick delete a file, which can crash it. */
export const config = { safe: false };
const sig = (st) => (st ? `${st.size}|${st.mtime ? +st.mtime : ''}` : '');
const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);

export async function listVaults() {
  try { return (await fs.list('/')).filter((e) => e.type === 'file' && /\.kdbx$/i.test(e.name)).sort((a, b) => a.name.localeCompare(b.name)); }
  catch (e) { if (e.status === 404) return []; throw e; }
}

/** An open vault bound to a file on the stick (or null path = local-only copy). */
export class Session {
  constructor(db, name, bytes, stat) { this.db = db; this.name = name; this.loaded = bytes; this.sig = sig(stat); this.bakDone = false; this.lastSaved = null; }
  static async open(name, creds) {
    const path = '/' + name;
    const bytes = await fs.readBytes(path);
    const db = await Database.open(bytes, creds);
    return new Session(db, name, bytes, await fs.stat(path));
  }
  static async create(name, opts) {
    const db = await Database.create(opts);
    const s = new Session(db, name, null, null);
    await s.save({ allowCreate: true });
    return s;
  }
  /** Save with merge-on-conflict. Returns {merged: stats|null, bytes}. */
  async save({ onProgress, allowCreate = false } = {}) {
    const path = '/' + this.name;
    let merged = null;
    const cur = await fs.stat(path);
    if (cur && !allowCreate && sig(cur) !== this.sig) {
      // someone else changed the file since we opened it: fold their changes into ours first
      const theirs = await fs.readBytes(path);
      if (!this.loaded || !same(theirs, this.loaded)) {
        const other = await Database.open(theirs, { compositeKey: this.db.model.compositeKey, transformedKeyCache: this.db.transformCache });
        merged = await this.db.merge(other);
      }
    }
    if (cur && !this.bakDone) {
      try { await fs.write(`/${this.name}.bak`, this.loaded && sig(cur) === this.sig ? this.loaded : await fs.readBytes(path), { type: 'application/octet-stream' }); this.bakDone = true; } catch { /* a failed backup must not block saving */ }
    }
    const bytes = await this.db.save({ onProgress });
    await fs.writeAtomic(path, bytes, { type: 'application/octet-stream', safe: config.safe });
    const back = await fs.readBytes(path);
    if (back.length !== bytes.length || hex(sha256(back)) !== hex(sha256(bytes))) throw new Error('Read-back check failed: the stick returned different data than was written. The previous copy is in ' + this.name + '.bak');
    this.loaded = bytes; this.sig = sig(await fs.stat(path)); this.db.markSaved(); this.lastSaved = new Date();
    return { merged, bytes };
  }
  /** Re-read the file and merge in changes without saving. */
  async refresh() {
    const path = '/' + this.name;
    const st = await fs.stat(path);
    if (!st || sig(st) === this.sig) return null;
    const theirs = await fs.readBytes(path);
    const other = await Database.open(theirs, { compositeKey: this.db.model.compositeKey, transformedKeyCache: this.db.transformCache });
    const r = await this.db.merge(other);
    return r;
  }
}
