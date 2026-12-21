// Database model on top of the lossless XML tree: groups, entries, history, recycle bin, attachments, settings.
import { decryptDatabase, encryptDatabase, transformKey, compositeKey, newKdf, describeKdf, kdfKey, CIPHER, rand, b64, unb64, hex, fromHex, KdbxError } from './format.js';
import { el, kid, kids, txt, setTxt, rm, clone } from './xml.js';
import * as C from '../lib/crypto.js';
import { estimate } from '../passgen.js';

export { KdbxError, CIPHER };
const EPOCH = 62135596800; // seconds from 0001-01-01 to 1970-01-01
export function parseTime(s) {
  if (!s) return null;
  if (/^\d{4}-\d\d-\d\d/.test(s)) { const d = new Date(s); return isNaN(d) ? null : d; }
  try { const b = unb64(s); if (b.length !== 8) return null; return new Date((Number(new DataView(b.buffer).getBigInt64(0, true)) - EPOCH) * 1000); } catch { return null; }
}
export function fmtTime(d = new Date()) { const b = new Uint8Array(8); new DataView(b.buffer).setBigInt64(0, BigInt(Math.floor(d.getTime() / 1000) + EPOCH), true); return b64(b); }
const TIME_NODES = new Set(['CreationTime', 'LastModificationTime', 'LastAccessTime', 'ExpiryTime', 'LocationChanged', 'DeletionTime', 'DatabaseNameChanged', 'DatabaseDescriptionChanged', 'DefaultUserNameChanged', 'MasterKeyChanged', 'RecycleBinChanged', 'EntryTemplatesGroupChanged', 'SettingsChanged']);
function normalizeTimes(n) { if (TIME_NODES.has(n.n) && /^\d{4}-\d\d-\d\d/.test(n.t)) { const d = parseTime(n.t); if (d) n.t = fmtTime(d); } for (const c of n.c) normalizeTimes(c); }

const ZERO_UUID = 'AAAAAAAAAAAAAAAAAAAAAA==';
const STD = ['Title', 'UserName', 'Password', 'URL', 'Notes'];
const bool = (s) => String(s).toLowerCase() === 'true';
const newUuid = () => b64(rand(16));
const tagList = (s) => (s || '').split(/[;,]/).map((x) => x.trim()).filter(Boolean);

export class Entry {
  constructor(db, node, group) { this.db = db; this.node = node; this.group = group; }
  get uuid() { return txt(this.node, 'UUID'); }
  field(key) { const s = kids(this.node, 'String').find((x) => txt(x, 'Key') === key); return s ? txt(s, 'Value') : ''; }
  get title() { return this.field('Title'); }
  get username() { return this.field('UserName'); }
  get password() { return this.field('Password'); }
  get url() { return this.field('URL'); }
  get notes() { return this.field('Notes'); }
  get icon() { return +txt(this.node, 'IconID', '0'); }
  get customIcon() { return txt(this.node, 'CustomIconUUID'); }
  get tags() { return tagList(txt(this.node, 'Tags')); }
  get fgColor() { return txt(this.node, 'ForegroundColor'); }
  get bgColor() { return txt(this.node, 'BackgroundColor'); }
  get times() { const t = kid(this.node, 'Times'); const g = (k) => (t ? parseTime(txt(t, k)) : null); return { created: g('CreationTime'), modified: g('LastModificationTime'), accessed: g('LastAccessTime'), expiry: g('ExpiryTime'), moved: g('LocationChanged') }; }
  get expires() { const t = kid(this.node, 'Times'); return !!t && bool(txt(t, 'Expires', 'False')); }
  get expired() { const e = this.times.expiry; return this.expires && !!e && e < new Date(); }
  /** custom string fields (everything that is not Title/UserName/Password/URL/Notes) */
  get fields() { return kids(this.node, 'String').filter((s) => !STD.includes(txt(s, 'Key'))).map((s) => { const v = kid(s, 'Value'); return { key: txt(s, 'Key'), value: v ? v.t : '', protected: !!v && v.a.Protected === 'True' }; }); }
  get attachments() {
    return kids(this.node, 'Binary').map((b) => { const v = kid(b, 'Value'); const ref = v ? +v.a.Ref : -1; const bin = this.db.binaries[ref]; return { name: txt(b, 'Key'), size: bin ? bin.data.length : 0, ref }; });
  }
  attachment(name) { const a = this.attachments.find((x) => x.name === name); return a && this.db.binaries[a.ref] ? this.db.binaries[a.ref].data : null; }
  get history() { const h = kid(this.node, 'History'); return h ? kids(h, 'Entry').map((n) => new Entry(this.db, n, this.group)).sort((a, b) => b.times.modified - a.times.modified) : []; }
  get totp() { return this.field('otp') || ''; }
  get legacyTotp() { return this.field('TOTP Seed') ? { seed: this.field('TOTP Seed'), settings: this.field('TOTP Settings') } : null; }
  get path() { return this.group ? this.group.path : []; }
}

export class Group {
  constructor(db, node, parent) { this.db = db; this.node = node; this.parent = parent; }
  get uuid() { return txt(this.node, 'UUID'); }
  get name() { return txt(this.node, 'Name'); }
  get notes() { return txt(this.node, 'Notes'); }
  get icon() { return +txt(this.node, 'IconID', '48'); }
  get expanded() { return bool(txt(this.node, 'IsExpanded', 'True')); }
  get path() { const p = []; for (let g = this; g && g.parent; g = g.parent) p.unshift(g.name); return p; }
  get isRoot() { return !this.parent; }
  get isRecycleBin() { return this.uuid === this.db.recycleBinUuid; }
  get groups() { return kids(this.node, 'Group').map((n) => new Group(this.db, n, this)); }
  get entries() { return kids(this.node, 'Entry').map((n) => new Entry(this.db, n, this)); }
  get searchable() { return txt(this.node, 'EnableSearching', 'null') !== 'False'; }
}

export class Database {
  constructor(m) {
    this.model = m; this.root = m.root; this.binaries = m.binaries; this.rev = 0; this.dirty = false;
    this._kdfSig = kdfKey(m.kdf);
    this.transformCache = new Map();
    if (m.transformedKey) this.transformCache.set(this._kdfSig + hex(m.compositeKey), m.transformedKey);
  }

  // ---- create / open / save ------------------------------------------------------------------
  static async open(bytes, creds = {}) {
    const m = await decryptDatabase(bytes, creds);
    const db = new Database(m);
    if (creds.transformedKeyCache) db.transformCache = creds.transformedKeyCache;
    return db;
  }
  static async create({ name = 'Passwords', password, keyfile, kdf, cipher = 'chacha20', onProgress } = {}) {
    const composite = compositeKey({ password, keyfile });
    const now = fmtTime();
    const g = (n, icon) => el('Group', '', {}, [el('UUID', newUuid()), el('Name', n), el('Notes'), el('IconID', String(icon)), timesNode(now), el('IsExpanded', 'True'), el('DefaultAutoTypeSequence'), el('EnableAutoType', 'null'), el('EnableSearching', 'null'), el('LastTopVisibleEntry', ZERO_UUID)]);
    const root = el('KeePassFile', '', {}, [
      el('Meta', '', {}, [
        el('Generator', 'StickOS Vault'), el('DatabaseName', name), el('DatabaseNameChanged', now), el('DatabaseDescription'), el('DatabaseDescriptionChanged', now),
        el('DefaultUserName'), el('DefaultUserNameChanged', now), el('MaintenanceHistoryDays', '365'), el('Color'), el('MasterKeyChanged', now), el('MasterKeyChangeRec', '-1'), el('MasterKeyChangeForce', '-1'),
        el('MemoryProtection', '', {}, [el('ProtectTitle', 'False'), el('ProtectUserName', 'False'), el('ProtectPassword', 'True'), el('ProtectURL', 'False'), el('ProtectNotes', 'False')]),
        el('CustomIcons'), el('RecycleBinEnabled', 'True'), el('RecycleBinUUID', ZERO_UUID), el('RecycleBinChanged', now), el('EntryTemplatesGroup', ZERO_UUID), el('EntryTemplatesGroupChanged', now),
        el('LastSelectedGroup', ZERO_UUID), el('LastTopVisibleGroup', ZERO_UUID), el('HistoryMaxItems', '10'), el('HistoryMaxSize', '6291456'), el('CustomData'),
      ]),
      el('Root', '', {}, [g(name, 49), el('DeletedObjects')]),
    ]);
    const vd = newKdf(kdf);
    const transformed = await transformKey(composite, vd, onProgress);
    const db = new Database({ major: 4, minor: 0, cipher: cipher === 'aes' ? CIPHER.AES : CIPHER.CHACHA20, compression: true, kdf: vd, publicCustomData: null, root, binaries: [], compositeKey: composite, transformedKey: transformed });
    db.dirty = true;
    return db;
  }
  /** Serialise as KDBX 4. Reuses the cached transformed key, so saving is fast (the KDF only runs again after a credential/KDF change). */
  async save({ onProgress } = {}) {
    await this._ensureTransformed(onProgress);
    normalizeTimes(this.root);
    return encryptDatabase({ ...this.model, root: this.root, binaries: this.binaries });
  }
  markSaved() { this.dirty = false; }
  async _ensureTransformed(onProgress) {
    const m = this.model, ck = kdfKey(m.kdf) + hex(m.compositeKey);
    if (!this.transformCache.has(ck)) this.transformCache.set(ck, await transformKey(m.compositeKey, m.kdf, onProgress));
    m.transformedKey = this.transformCache.get(ck);
  }

  _touch() { this.rev++; this.dirty = true; this._idx = null; }

  // ---- meta/settings ---------------------------------------------------------------------------
  get meta() { return kid(this.root, 'Meta'); }
  get rootNode() { return kid(this.root, 'Root'); }
  get rootGroupNode() { return kid(this.rootNode, 'Group'); }
  get deletedNode() { let d = kid(this.rootNode, 'DeletedObjects'); if (!d) { d = el('DeletedObjects'); this.rootNode.c.push(d); } return d; }
  get settings() {
    const g = (k, d = '') => txt(this.meta, k, d);
    return {
      name: g('DatabaseName'), description: g('DatabaseDescription'), defaultUser: g('DefaultUserName'),
      recycleBin: bool(g('RecycleBinEnabled', 'True')), historyMaxItems: +g('HistoryMaxItems', '10'), historyMaxSize: +g('HistoryMaxSize', '6291456'),
      generator: g('Generator'), version: `${this.model.major}.${this.model.minor}`, cipher: this.model.cipher === CIPHER.CHACHA20 ? 'chacha20' : 'aes',
      compression: this.model.compression, kdf: describeKdf(this.model.kdf), masterKeyChanged: parseTime(g('MasterKeyChanged')),
    };
  }
  updateSettings(s) {
    const now = fmtTime();
    const set = (k, v, changed) => { setTxt(this.meta, k, v); if (changed) setTxt(this.meta, changed, now); };
    if (s.name !== undefined) { set('DatabaseName', s.name, 'DatabaseNameChanged'); setTxt(this.rootGroupNode, 'Name', s.name); }
    if (s.description !== undefined) set('DatabaseDescription', s.description, 'DatabaseDescriptionChanged');
    if (s.defaultUser !== undefined) set('DefaultUserName', s.defaultUser, 'DefaultUserNameChanged');
    if (s.recycleBin !== undefined) set('RecycleBinEnabled', s.recycleBin ? 'True' : 'False');
    if (s.historyMaxItems !== undefined) set('HistoryMaxItems', String(s.historyMaxItems));
    if (s.historyMaxSize !== undefined) set('HistoryMaxSize', String(s.historyMaxSize));
    if (s.cipher) this.model.cipher = s.cipher === 'aes' ? CIPHER.AES : CIPHER.CHACHA20;
    if (s.compression !== undefined) this.model.compression = !!s.compression;
    this._touch();
  }
  /** New password / key file. Also draws a fresh KDF salt. */
  async changeCredentials({ password, keyfile, onProgress }) {
    this.model.compositeKey = compositeKey({ password, keyfile });
    await this.setKdf(describeKdfForNew(this.model.kdf), onProgress);
    setTxt(this.meta, 'MasterKeyChanged', fmtTime());
    this._touch();
  }
  async setKdf(params, onProgress) {
    this.model.kdf = newKdf(params);
    this.transformCache = new Map();
    await this._ensureTransformed(onProgress);
    this._touch();
  }
  get recycleBinUuid() { const u = txt(this.meta, 'RecycleBinUUID', ZERO_UUID); return u === ZERO_UUID ? '' : u; }

  // ---- tree --------------------------------------------------------------------------------------
  get rootGroup() { return new Group(this, this.rootGroupNode, null); }
  _index() {
    if (this._idx) return this._idx;
    const groups = new Map(), entries = new Map();
    const walk = (g) => { groups.set(g.uuid, g); for (const e of g.entries) entries.set(e.uuid, e); for (const s of g.groups) walk(s); };
    walk(this.rootGroup);
    return (this._idx = { groups, entries });
  }
  group(uuid) { return this._index().groups.get(uuid) || null; }
  entry(uuid) { return this._index().entries.get(uuid) || null; }
  allEntries() { return [...this._index().entries.values()]; }
  allGroups() { return [...this._index().groups.values()]; }
  get recycleBin() { return this.recycleBinUuid ? this.group(this.recycleBinUuid) : null; }
  isInRecycleBin(item) { for (let g = item instanceof Entry ? item.group : item.parent; g; g = g.parent) if (g.isRecycleBin) return true; return false; }
  _protect(key) {
    const mp = kid(this.meta, 'MemoryProtection');
    const name = { Title: 'ProtectTitle', UserName: 'ProtectUserName', Password: 'ProtectPassword', URL: 'ProtectURL', Notes: 'ProtectNotes' }[key];
    return name ? bool(mp ? txt(mp, name, key === 'Password' ? 'True' : 'False') : key === 'Password' ? 'True' : 'False') : false;
  }

  // ---- groups ------------------------------------------------------------------------------------
  addGroup(parentUuid, name, { icon = 48, notes = '' } = {}) {
    const parent = this.group(parentUuid) || this.rootGroup;
    const now = fmtTime();
    const n = el('Group', '', {}, [el('UUID', newUuid()), el('Name', name), el('Notes', notes), el('IconID', String(icon)), timesNode(now), el('IsExpanded', 'True'), el('DefaultAutoTypeSequence'), el('EnableAutoType', 'null'), el('EnableSearching', 'null'), el('LastTopVisibleEntry', ZERO_UUID)]);
    parent.node.c.push(n);
    this._touch(); return this.group(txt(n, 'UUID'));
  }
  updateGroup(uuid, { name, notes, icon, expanded }) {
    const g = this.group(uuid); if (!g) throw new Error('Group not found');
    if (name !== undefined) setTxt(g.node, 'Name', name);
    if (notes !== undefined) setTxt(g.node, 'Notes', notes);
    if (icon !== undefined) setTxt(g.node, 'IconID', String(icon));
    if (expanded !== undefined) setTxt(g.node, 'IsExpanded', expanded ? 'True' : 'False');
    if (name !== undefined || notes !== undefined || icon !== undefined) setTime(g.node, 'LastModificationTime');
    if (uuid === this.rootGroup.uuid && name !== undefined) setTxt(this.meta, 'DatabaseName', name);
    this._touch();
  }
  moveGroup(uuid, newParentUuid) {
    const g = this.group(uuid), p = this.group(newParentUuid);
    if (!g || !p || g.isRoot) throw new Error('Cannot move this group');
    for (let x = p; x; x = x.parent) if (x.uuid === uuid) throw new Error('A group cannot be moved into itself');
    if (g.parent.uuid === p.uuid) return;
    rm(g.parent.node, g.node); p.node.c.push(g.node); setTime(g.node, 'LocationChanged'); this._touch();
  }
  _ensureRecycleBin() {
    let bin = this.recycleBin; if (bin) return bin;
    const root = this.rootGroup; const n = this.addGroup(root.uuid, 'Recycle Bin', { icon: 43 });
    setTxt(n.node, 'EnableAutoType', 'False'); setTxt(n.node, 'EnableSearching', 'False');
    setTxt(this.meta, 'RecycleBinUUID', n.uuid); setTxt(this.meta, 'RecycleBinChanged', fmtTime());
    this._touch(); return this.group(n.uuid);
  }
  _recordDeletedAt(uuid, t) { const d = this.deletedNode; const ex = kids(d, 'DeletedObject').find((x) => txt(x, 'UUID') === uuid); if (ex) setTxt(ex, 'DeletionTime', fmtTime(new Date(t))); else d.c.push(el('DeletedObject', '', {}, [el('UUID', uuid), el('DeletionTime', fmtTime(new Date(t)))])); }
  async merge(other) { return (await import('./merge.js')).mergeInto(this, other); }
  _recordDeleted(node) { // node + everything below it
    const now = fmtTime(); const d = this.deletedNode;
    (function w(x) { if (x.n === 'Entry' || x.n === 'Group') d.c.push(el('DeletedObject', '', {}, [el('UUID', txt(x, 'UUID')), el('DeletionTime', now)])); if (x.n === 'Group') for (const c of x.c) if (c.n === 'Entry' || c.n === 'Group') w(c); })(node);
  }
  deleteGroup(uuid, { permanent = false } = {}) {
    const g = this.group(uuid); if (!g || g.isRoot || g.isRecycleBin) throw new Error('Cannot delete this group');
    if (!permanent && this.settings.recycleBin && !this.isInRecycleBin(g)) { this.moveGroup(uuid, this._ensureRecycleBin().uuid); return 'recycled'; }
    this._recordDeleted(g.node); rm(g.parent.node, g.node); this._touch(); return 'deleted';
  }

  // ---- entries -----------------------------------------------------------------------------------
  addEntry(groupUuid, fields = {}) {
    const group = this.group(groupUuid) || this.rootGroup;
    const now = fmtTime();
    const n = el('Entry', '', {}, [el('UUID', newUuid()), el('IconID', String(fields.icon ?? 0)), el('ForegroundColor', fields.fgColor || ''), el('BackgroundColor', fields.bgColor || ''), el('OverrideURL'), el('Tags', (fields.tags || []).join(';')), timesNode(now), el('AutoType', '', {}, [el('Enabled', 'True'), el('DataTransferObfuscation', '0'), el('DefaultSequence')]), el('History')]);
    group.node.c.push(n);
    const e = new Entry(this, n, group);
    this._applyFields(n, { title: '', username: this.settings.defaultUser, password: '', url: '', notes: '', ...fields });
    if (fields.expires) { const t = kid(n, 'Times'); setTxt(t, 'Expires', 'True'); setTxt(t, 'ExpiryTime', fmtTime(new Date(fields.expiryTime))); }
    this._touch(); return this.entry(e.uuid);
  }
  _applyFields(node, p) {
    const setStr = (key, value, protect) => {
      let s = kids(node, 'String').find((x) => txt(x, 'Key') === key);
      if (!s) { s = el('String', '', {}, [el('Key', key), el('Value', '')]); const hist = kid(node, 'History'); const bin = node.c.find((x) => x.n === 'Binary' || x.n === 'AutoType'); const at = bin ? node.c.indexOf(bin) : hist ? node.c.indexOf(hist) : node.c.length; node.c.splice(at, 0, s); }
      const v = kid(s, 'Value'); v.t = value; v.c = [];
      if (protect) v.a.Protected = 'True'; else delete v.a.Protected;
    };
    const map = { title: 'Title', username: 'UserName', password: 'Password', url: 'URL', notes: 'Notes' };
    for (const [k, key] of Object.entries(map)) if (p[k] !== undefined) setStr(key, p[k], this._protect(key));
    // make sure all five standard strings exist (stable order for other clients)
    for (const key of STD) if (!kids(node, 'String').some((x) => txt(x, 'Key') === key)) setStr(key, '', this._protect(key));
    if (p.fields) {
      const keep = new Set(p.fields.map((f) => f.key));
      node.c = node.c.filter((x) => !(x.n === 'String' && !STD.includes(txt(x, 'Key')) && !keep.has(txt(x, 'Key'))));
      for (const f of p.fields) if (f.key && !STD.includes(f.key)) setStr(f.key, f.value, !!f.protected);
    }
    if (p.tags !== undefined) setTxt(node, 'Tags', p.tags.join(';'));
    if (p.icon !== undefined) setTxt(node, 'IconID', String(p.icon));
    if (p.fgColor !== undefined) setTxt(node, 'ForegroundColor', p.fgColor);
    if (p.bgColor !== undefined) setTxt(node, 'BackgroundColor', p.bgColor);
  }
  /**
   * Edit an entry. Stores the previous version in its history when anything changed.
   * patch: {title,username,password,url,notes,tags[],icon,fgColor,bgColor,fields[{key,value,protected}],expires,expiryTime,
   *         addAttachments[{name,data}], removeAttachments[name]}
   */
  updateEntry(uuid, patch) {
    const e = this.entry(uuid); if (!e) throw new Error('Entry not found');
    const node = e.node, before = JSON.stringify(sigOf(node)), snap = clone(node);
    this._applyFields(node, patch);
    if (patch.expires !== undefined || patch.expiryTime !== undefined) {
      const t = kid(node, 'Times');
      if (patch.expires !== undefined) setTxt(t, 'Expires', patch.expires ? 'True' : 'False');
      if (patch.expiryTime !== undefined && patch.expiryTime) setTxt(t, 'ExpiryTime', fmtTime(new Date(patch.expiryTime)));
    }
    for (const name of patch.removeAttachments || []) { const b = kids(node, 'Binary').find((x) => txt(x, 'Key') === name); if (b) rm(node, b); }
    for (const a of patch.addAttachments || []) {
      const old = kids(node, 'Binary').find((x) => txt(x, 'Key') === a.name); if (old) rm(node, old);
      this.binaries.push({ data: a.data, protected: false });
      const b = el('Binary', '', {}, [el('Key', a.name), el('Value', '', { Ref: String(this.binaries.length - 1) })]);
      const at = node.c.findIndex((x) => x.n === 'AutoType' || x.n === 'History'); node.c.splice(at < 0 ? node.c.length : at, 0, b);
    }
    if (JSON.stringify(sigOf(node)) !== before) {
      const hist = kid(node, 'History') || (node.c.push(el('History')), kid(node, 'History'));
      snap.c = snap.c.filter((x) => x.n !== 'History');
      hist.c.push(snap);
      this._pruneHistory(node);
      setTime(node, 'LastModificationTime'); this._touch();
    }
    return this.entry(uuid);
  }
  _pruneHistory(node) {
    const h = kid(node, 'History'); if (!h) return;
    const { historyMaxItems: maxItems, historyMaxSize: maxSize } = this.settings;
    h.c.sort((a, b) => (parseTime(txt(kid(a, 'Times'), 'LastModificationTime')) || 0) - (parseTime(txt(kid(b, 'Times'), 'LastModificationTime')) || 0));
    if (maxItems >= 0) while (h.c.length > maxItems) h.c.shift();
    const size = (n) => JSON.stringify(n).length + kids(n, 'Binary').reduce((s, b) => s + ((this.binaries[+kid(b, 'Value').a.Ref] || { data: [] }).data.length), 0);
    if (maxSize >= 0) while (h.c.length && h.c.reduce((s, x) => s + size(x), 0) > maxSize) h.c.shift();
  }
  restoreVersion(uuid, historyIndex) {
    const e = this.entry(uuid); const h = e.history[historyIndex]; if (!h) throw new Error('No such version');
    const patch = { title: h.title, username: h.username, password: h.password, url: h.url, notes: h.notes, tags: h.tags, icon: h.icon, fields: h.fields };
    const keepAtt = new Set(h.attachments.map((a) => a.name));
    patch.removeAttachments = e.attachments.filter((a) => !keepAtt.has(a.name)).map((a) => a.name);
    patch.addAttachments = h.attachments.filter((a) => { const cur = e.attachment(a.name); const hv = h.attachment(a.name); return !cur || cur.length !== hv.length || cur.some((b, i) => b !== hv[i]); }).map((a) => ({ name: a.name, data: h.attachment(a.name) }));
    return this.updateEntry(uuid, patch);
  }
  moveEntry(uuid, groupUuid) {
    const e = this.entry(uuid), g = this.group(groupUuid); if (!e || !g) throw new Error('Not found');
    if (e.group.uuid === g.uuid) return;
    rm(e.group.node, e.node); g.node.c.push(e.node); setTime(e.node, 'LocationChanged'); this._touch();
  }
  cloneEntry(uuid) {
    const e = this.entry(uuid); const n = clone(e.node);
    setTxt(n, 'UUID', newUuid());
    kid(n, 'History').c = [];
    const t = kid(n, 'Times'); const now = fmtTime(); for (const k of ['CreationTime', 'LastModificationTime', 'LastAccessTime', 'LocationChanged']) setTxt(t, k, now);
    const title = kids(n, 'String').find((s) => txt(s, 'Key') === 'Title'); if (title) kid(title, 'Value').t += ' - Copy';
    e.group.node.c.push(n); this._touch(); return this.entry(txt(n, 'UUID'));
  }
  deleteEntry(uuid, { permanent = false } = {}) {
    const e = this.entry(uuid); if (!e) return 'gone';
    if (!permanent && this.settings.recycleBin && !this.isInRecycleBin(e)) { this.moveEntry(uuid, this._ensureRecycleBin().uuid); return 'recycled'; }
    this._recordDeleted(e.node); rm(e.group.node, e.node); this._touch(); return 'deleted';
  }
  emptyRecycleBin() {
    const bin = this.recycleBin; if (!bin) return 0; let n = 0;
    for (const e of bin.entries) { this._recordDeleted(e.node); rm(bin.node, e.node); n++; }
    for (const g of bin.groups) { this._recordDeleted(g.node); rm(bin.node, g.node); n++; }
    this._touch(); return n;
  }

  // ---- search / reports -----------------------------------------------------------------------------
  search(query, { group = null, inRecycleBin = false, fieldsToo = true } = {}) {
    const q = query.trim().toLowerCase(); const terms = q.split(/\s+/).filter(Boolean);
    const pool = group ? this._descendants(group) : this.allEntries();
    return pool.filter((e) => (inRecycleBin || !this.isInRecycleBin(e)) && (e.group.searchable || inRecycleBin) && terms.every((t) => {
      const hay = [e.title, e.username, e.url, e.notes, e.tags.join(' '), e.path.join('/'), ...(fieldsToo ? e.fields.filter((f) => !f.protected).map((f) => f.key + ' ' + f.value) : [])].join('\n').toLowerCase();
      return hay.includes(t);
    }));
  }
  _descendants(g) { const out = [...g.entries]; for (const s of g.groups) out.push(...this._descendants(s)); return out; }
  /** weak / reused / expired / soon / old / empty */
  health({ weakBelow = 60, oldDays = 365, soonDays = 30 } = {}) {
    const live = this.allEntries().filter((e) => !this.isInRecycleBin(e));
    const byPw = new Map();
    for (const e of live) if (e.password) { const k = e.password; (byPw.get(k) || byPw.set(k, []).get(k)).push(e); }
    const now = Date.now();
    return {
      total: live.length,
      weak: live.filter((e) => e.password && estimate(e.password).bits < weakBelow),
      reused: [...byPw.values()].filter((a) => a.length > 1),
      expired: live.filter((e) => e.expired),
      expiringSoon: live.filter((e) => e.expires && e.times.expiry && !e.expired && e.times.expiry - now < soonDays * 864e5),
      old: live.filter((e) => e.password && e.times.modified && now - e.times.modified > oldDays * 864e5),
      noPassword: live.filter((e) => !e.password),
    };
  }
  get tags() { const s = new Map(); for (const e of this.allEntries()) if (!this.isInRecycleBin(e)) for (const t of e.tags) s.set(t, (s.get(t) || 0) + 1); return [...s.entries()].sort((a, b) => a[0].localeCompare(b[0])); }

  // ---- CSV ------------------------------------------------------------------------------------------
  exportCsv() {
    const rows = [['Group', 'Title', 'Username', 'Password', 'URL', 'Notes', 'TOTP', 'Tags', 'Created', 'Last Modified', 'Expires']];
    for (const e of this.allEntries()) {
      if (this.isInRecycleBin(e)) continue;
      const t = e.times;
      rows.push([e.path.join('/'), e.title, e.username, e.password, e.url, e.notes, e.totp, e.tags.join(';'), t.created ? t.created.toISOString() : '', t.modified ? t.modified.toISOString() : '', e.expires && t.expiry ? t.expiry.toISOString() : '']);
    }
    return rows.map((r) => r.map((c) => '"' + String(c ?? '').replace(/"/g, '""') + '"').join(',')).join('\r\n') + '\r\n';
  }
  /** Generic CSV import (KeePassXC, Chrome, Bitwarden, 1Password, LastPass column names are recognised). Returns count. */
  importCsv(text, intoGroupUuid) {
    const rows = parseCsv(text); if (rows.length < 2) return 0;
    const head = rows[0].map((h) => h.trim().toLowerCase());
    const col = (...names) => { for (const n of names) { const i = head.indexOf(n); if (i >= 0) return i; } return -1; };
    const ix = { group: col('group', 'folder', 'grouping', 'category'), title: col('title', 'name'), user: col('username', 'login_username', 'user name', 'login'), pass: col('password', 'login_password'), url: col('url', 'login_uri', 'website', 'web site'), notes: col('notes', 'note', 'extra'), totp: col('totp', 'login_totp', 'otpauth'), tags: col('tags') };
    const target = this.group(intoGroupUuid) || this.rootGroup; let n = 0;
    const cache = new Map();
    const groupFor = (path) => {
      let g = target;
      for (const part of (path || '').split('/').filter(Boolean)) { const k = g.uuid + '/' + part; let nx = cache.get(k) || g.groups.find((x) => x.name === part); if (!nx) nx = this.addGroup(g.uuid, part); cache.set(k, nx); g = nx; }
      return g;
    };
    for (const r of rows.slice(1)) {
      if (r.every((c) => !c)) continue;
      const v = (i) => (i >= 0 ? r[i] || '' : '');
      const g = groupFor(v(ix.group));
      const e = this.addEntry(g.uuid, { title: v(ix.title), username: v(ix.user), password: v(ix.pass), url: v(ix.url), notes: v(ix.notes), tags: tagList(v(ix.tags)) });
      if (v(ix.totp)) this.updateEntry(e.uuid, { fields: [{ key: 'otp', value: v(ix.totp), protected: true }] });
      n++;
    }
    return n;
  }
}

function describeKdfForNew(vd) { const d = describeKdf(vd); return d.type === 'aes' ? { type: 'aes', rounds: d.rounds } : { type: d.type, memoryKiB: d.memoryKiB, iterations: d.iterations, parallelism: d.parallelism }; }
function timesNode(now) { return el('Times', '', {}, [el('CreationTime', now), el('LastModificationTime', now), el('LastAccessTime', now), el('ExpiryTime', now), el('Expires', 'False'), el('UsageCount', '0'), el('LocationChanged', now)]); }
function setTime(node, key) { const t = kid(node, 'Times'); if (t) setTxt(t, key, fmtTime()); }
// what makes two versions of an entry "different" for history purposes (times and history excluded)
function sigOf(node) { return node.c.filter((x) => x.n !== 'History' && x.n !== 'Times').map((x) => (x.n === 'Binary' ? [x.n, txt(x, 'Key'), kid(x, 'Value').a.Ref] : x)); }

export function parseCsv(text) {
  const rows = []; let row = [], cur = '', q = false;
  text = text.replace(/^\ufeff/, '');
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c; }
    else if (c === '"') q = true;
    else if (c === ',') { row.push(cur); cur = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && text[i + 1] === '\n') i++; row.push(cur); rows.push(row); row = []; cur = ''; }
    else cur += c;
  }
  if (cur || row.length) { row.push(cur); rows.push(row); }
  return rows;
}
