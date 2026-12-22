import { listVaults, Session, fs, config as storeConfig } from './store.js';
import { Database, KdbxError } from './kdbx/db.js';
import { generatePassword, generatePassphrase, estimate } from './passgen.js';
import { parseOtp, totp } from './totp.js';
import { generateKeyfile } from './keyfile.js';

const $ = (id) => document.getElementById(id);
const h = (tag, props = {}, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') e.className = v; else if (k.startsWith('on')) e.addEventListener(k.slice(2), v); else if (k === 'value') e.value = v; else if (k === 'checked') e.checked = !!v; else e.setAttribute(k, v === true ? '' : v);
  }
  for (const c of kids.flat()) if (c != null && c !== false) e.append(c.nodeType ? c : document.createTextNode(String(c)));
  return e;
};
const PREF = { lockMin: 5, clipSec: 20, autosave: true, safeSave: false, ...(() => { try { return JSON.parse(localStorage.getItem('vault.prefs') || '{}'); } catch { return {}; } })() };
storeConfig.safe = !!PREF.safeSave;
const savePrefs = () => { try { localStorage.setItem('vault.prefs', JSON.stringify(PREF)); } catch {} };
const KDF_PRESETS = { fast: { type: 'argon2id', memoryKiB: 8192, iterations: 3, parallelism: 2 }, balanced: { type: 'argon2id', memoryKiB: 32768, iterations: 4, parallelism: 2 }, strong: { type: 'argon2id', memoryKiB: 65536, iterations: 6, parallelism: 2 }, aes: { type: 'aes', rounds: 600000 } };

let S = null;            // Session
let view = { group: null, tag: null, special: null, entry: null, q: '', sort: 'title' };
let timers = { lock: null, clip: null, save: null, otp: null };
let saving = false, pendingSave = false;

// ---------- helpers ----------
function toast(msg, err) { const t = $('toast'); t.textContent = msg; t.className = 'on' + (err ? ' err' : ''); clearTimeout(toast.t); toast.t = setTimeout(() => (t.className = ''), err ? 5000 : 1800); }
const fmtDate = (d) => (d ? d.toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '—');
const download = (name, data, type = 'application/octet-stream') => { const a = h('a', { href: URL.createObjectURL(new Blob([data], { type })), download: name }); document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 5000); };
const pickFile = (accept) => new Promise((res) => { const i = h('input', { type: 'file', accept: accept || '' }); i.onchange = async () => res(i.files[0] ? { name: i.files[0].name, bytes: new Uint8Array(await i.files[0].arrayBuffer()) } : null); i.oncancel = () => res(null); i.click(); });
function copyText(text) {
  const ta = h('textarea', { style: 'position:fixed;left:-999px;top:0' }); ta.value = text; document.body.append(ta); ta.select(); ta.setSelectionRange(0, 1e6);
  let ok = false; try { ok = document.execCommand('copy'); } catch {} ta.remove();
  if (!ok && navigator.clipboard) navigator.clipboard.writeText(text).then(() => (ok = true)).catch(() => {});
  return ok;
}
function copy(text, what) {
  if (!copyText(text)) return toast('Copy was blocked by the browser', true);
  toast(`${what} copied` + (PREF.clipSec ? ` (clears in ${PREF.clipSec}s)` : ''));
  clearTimeout(timers.clip);
  if (PREF.clipSec) timers.clip = setTimeout(() => { copyText(' '); }, PREF.clipSec * 1000);
}
const errText = (e) => (e instanceof KdbxError ? e.message : e && e.message ? e.message : String(e));
function dlg(title, body, buttons, { onClose } = {}) {
  const d = h('dialog', {}, h('h2', {}, title), body, h('div', { class: 'btns' }, buttons));
  d.addEventListener('close', () => { d.remove(); onClose && onClose(); });
  document.body.append(d); d.showModal(); return d;
}
const closeBtn = (d, label = 'Close') => h('button', { onclick: () => d.close() }, label);
function confirmDlg(title, text, okLabel = 'OK', danger = false) {
  return new Promise((res) => { let r = false; const d = dlg(title, h('p', {}, text), [h('button', { onclick: () => d.close() }, 'Cancel'), h('button', { class: danger ? 'danger' : 'pri', onclick: () => { r = true; d.close(); } }, okLabel)], { onClose: () => res(r) }); });
}
function promptDlg(title, label, value = '') {
  return new Promise((res) => { let r = null; const i = h('input', { value }); const go = () => { r = i.value; d.close(); };
    i.addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); }); // (an on* handler that returns false cancels the keystroke)
    const d = dlg(title, h('div', {}, h('label', {}, label), i), [h('button', { onclick: () => d.close() }, 'Cancel'), h('button', { class: 'pri', onclick: go }, 'OK')], { onClose: () => res(r) }); i.focus(); });
}
function progressUI() { const el = h('div', { class: 'muted' }); return { el, cb: (p) => { el.textContent = typeof p === 'number' ? `Working… ${Math.round(p * 100)}%` : 'Working…'; } }; }
const strengthBar = (pw) => { const e = estimate(pw); const b = h('div', { class: 'bar' }, h('i', { style: `width:${Math.min(100, e.bits)}%;background:${['#c0392b', '#d97706', '#ca8a04', '#65a30d', '#15803d'][e.score]}` })); return h('div', {}, b, h('small', { class: 'muted' }, `${e.label} · ~${e.bits} bits`)); };

// ---------- lock screen ----------
let lockMsg = '';
async function showLock(msg = '') {
  S = null; lockMsg = msg; clearTimeout(timers.lock); clearInterval(timers.otp);
  document.querySelectorAll('dialog').forEach((d) => d.remove());
  $('app').hidden = true; const L = $('lock'); L.hidden = false; L.textContent = '';
  L.append(h('h1', {}, '🔒 Vault'), h('div', { class: 'muted' }, 'KeePass-compatible · file stays encrypted on the stick'));
  if (msg) L.append(h('p', { class: 'err' }, msg));
  let vaults = []; try { vaults = await listVaults(); } catch (e) { L.append(h('p', { class: 'err' }, 'Cannot reach the stick: ' + errText(e))); }
  const sel = h('select', {}, vaults.map((v) => h('option', { value: v.name }, `${v.name}  (${Math.round(v.size / 1024)} KB)`)));
  const pw = h('input', { type: 'password', placeholder: 'Master password', autocomplete: 'off' });
  let keyfile = null; const kfLabel = h('span', { class: 'muted' }, 'no key file');
  const kfBtn = h('button', { onclick: async () => { const f = await pickFile(); if (f) { keyfile = f.bytes; kfLabel.textContent = f.name; } } }, 'Key file…');
  const status = h('div', { class: 'muted' }); const openBtn = h('button', { class: 'pri' }, 'Unlock');
  const go = async () => {
    if (!sel.value) return; openBtn.disabled = true; const pr = progressUI(); status.replaceChildren(pr.el); pr.cb(0);
    try { S = await Session.open(sel.value, { password: pw.value || undefined, keyfile: keyfile || undefined, onProgress: pr.cb }); pw.value = ''; enterApp(); }
    catch (e) { S = null; status.replaceChildren(h('span', { class: 'err' }, e.code === 'BAD_CREDENTIALS' ? 'Wrong password or key file.' : errText(e))); openBtn.disabled = false; }
  };
  openBtn.onclick = go; pw.addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
  if (vaults.length) L.append(h('div', { class: 'card' }, h('label', {}, 'Database'), sel, h('label', {}, 'Password'), pw, h('div', { class: 'row', style: 'margin-top:8px' }, kfBtn, kfLabel), h('div', { style: 'margin-top:12px' }, openBtn), status));
  else L.append(h('div', { class: 'card muted' }, 'No databases on the stick yet. Create one or import an existing .kdbx file.'));
  L.append(h('div', { class: 'row' }, h('button', { onclick: createDialog }, 'New database…'), h('button', { onclick: importDialog }, 'Import .kdbx…')));
  if (vaults.length) pw.focus();
}
function createDialog() {
  const name = h('input', { value: 'Passwords' }), p1 = h('input', { type: 'password', autocomplete: 'new-password' }), p2 = h('input', { type: 'password', autocomplete: 'new-password' });
  let keyfile = null; const kfLabel = h('span', { class: 'muted' }, 'none');
  const kdf = h('select', {}, h('option', { value: 'fast' }, 'Fast — Argon2id 8 MiB (older phones)'), h('option', { value: 'balanced', selected: true }, 'Balanced — Argon2id 32 MiB'), h('option', { value: 'strong' }, 'Strong — Argon2id 64 MiB (slow unlock)'), h('option', { value: 'aes' }, 'AES-KDF 600k rounds (compatible with very old apps)'));
  const cipher = h('select', {}, h('option', { value: 'chacha20' }, 'ChaCha20'), h('option', { value: 'aes' }, 'AES-256'));
  const meter = h('div'); p1.oninput = () => meter.replaceChildren(strengthBar(p1.value));
  const err = h('div', { class: 'err' }); const pr = progressUI();
  const mk = h('button', { class: 'pri', onclick: async () => {
    err.textContent = '';
    const n = name.value.trim().replace(/[\\/:*?"<>|]/g, '_'); if (!n) return (err.textContent = 'Give the database a name');
    if (p1.value !== p2.value) return (err.textContent = 'Passwords do not match');
    if (!p1.value && !keyfile) return (err.textContent = 'Set a password and/or a key file');
    if (p1.value && estimate(p1.value).bits < 40 && !(await confirmDlg('Weak password', 'This password is easy to guess. Use it anyway?', 'Use it', true))) return;
    mk.disabled = true;
    try {
      const file = n.endsWith('.kdbx') ? n : n + '.kdbx';
      if ((await listVaults()).some((v) => v.name === file)) throw new Error(file + ' already exists');
      S = await Session.create(file, { name: n.replace(/\.kdbx$/, ''), password: p1.value || undefined, keyfile: keyfile || undefined, kdf: KDF_PRESETS[kdf.value], cipher: cipher.value, onProgress: pr.cb });
      d.close(); enterApp();
    } catch (e) { err.textContent = errText(e); mk.disabled = false; }
  } }, 'Create');
  const d = dlg('New database', h('div', {}, h('label', {}, 'Name'), name, h('label', {}, 'Master password'), p1, meter, h('label', {}, 'Repeat password'), p2,
    h('label', {}, 'Key file (optional second factor)'), h('div', { class: 'row' }, h('button', { onclick: async () => { const f = await pickFile(); if (f) { keyfile = f.bytes; kfLabel.textContent = f.name; } } }, 'Choose…'),
      h('button', { onclick: () => { keyfile = generateKeyfile(); download((name.value || 'vault') + '.keyx', keyfile); kfLabel.textContent = 'new key file (saved to your downloads — keep it safe!)'; } }, 'Generate'), kfLabel),
    h('label', {}, 'Key derivation'), kdf, h('label', {}, 'Encryption'), cipher, err, pr.el), [h('button', { onclick: () => d.close() }, 'Cancel'), mk]);
}
async function importDialog() {
  const f = await pickFile('.kdbx'); if (!f) return;
  try {
    if (!/\.kdbx$/i.test(f.name)) throw new Error('Choose a .kdbx file');
    if (f.bytes[0] !== 0x03 || f.bytes[1] !== 0xd9 || f.bytes[2] !== 0xa2 || f.bytes[3] !== 0x9a) throw new Error('This is not a KeePass 2.x database');
    if ((await listVaults()).some((v) => v.name === f.name)) { if (!(await confirmDlg('Replace?', `${f.name} already exists on the stick. Replace it? A .bak copy of the old one is kept.`, 'Replace', true))) return; try { await fs.write('/' + f.name + '.bak', await fs.readBytes('/' + f.name)); } catch {} }
    await fs.writeAtomic('/' + f.name, f.bytes); toast('Imported ' + f.name); showLock();
  } catch (e) { toast(errText(e), true); }
}

// ---------- main app ----------
function enterApp() {
  $('lock').hidden = true; $('app').hidden = false; view = { group: S.db.rootGroup.uuid, tag: null, special: null, entry: null, q: '', sort: view.sort || 'title' };
  $('q').value = ''; renderAll(); bumpLock(); setState();
  clearInterval(timers.otp); timers.otp = setInterval(tickOtp, 1000);
}
const db = () => S.db;
function renderAll() { renderTree(); renderList(); renderDetail(); }
function setState() { const dirty = S && db().dirty; $('state').textContent = !S ? '' : saving ? 'Saving…' : dirty ? '● Unsaved' : S.lastSaved ? 'Saved' : ''; $('btnSave').disabled = !dirty || saving; $('btnSave').classList.toggle('pri', !!dirty); }
function changed() { renderAll(); setState(); bumpLock(); if (PREF.autosave) { clearTimeout(timers.save); timers.save = setTimeout(save, 1200); } }
async function save({ quiet } = {}) {
  if (!S || !db().dirty) return; if (saving) { pendingSave = true; return; }
  saving = true; setState(); clearTimeout(timers.save);
  try {
    const r = await S.save();
    if (r.merged && r.merged.total) { toast(`Merged ${r.merged.total} change(s) made elsewhere`); renderAll(); } else if (!quiet) toast('Saved');
  } catch (e) { toast('Save failed: ' + errText(e), true); }
  saving = false; setState(); if (pendingSave) { pendingSave = false; save(); }
}
async function sync(silent) {
  try { const r = await S.refresh(); if (r) { toast(r.total ? `Merged ${r.total} change(s) from the stick` : 'Already up to date'); renderAll(); setState(); } else if (!silent) toast('Already up to date'); if (db().dirty) save(); }
  catch (e) { toast('Sync failed: ' + errText(e), true); }
}
function lockNow(msg) { clearTimeout(timers.save); if (S && db().dirty) { save({ quiet: true }).finally(() => showLock(msg)); } else showLock(msg); }
function bumpLock() { clearTimeout(timers.lock); if (S && PREF.lockMin) timers.lock = setTimeout(() => lockNow('Locked after inactivity.'), PREF.lockMin * 60000); }
for (const ev of ['pointerdown', 'keydown']) document.addEventListener(ev, () => S && bumpLock(), true);
window.addEventListener('beforeunload', (e) => { if (S && db().dirty) { e.preventDefault(); e.returnValue = ''; } });
document.addEventListener('keydown', (e) => { if ((e.ctrlKey || e.metaKey) && e.key === 's' && S) { e.preventDefault(); save(); } });

// ---------- tree ----------
function renderTree() {
  const T = $('tree'); T.textContent = ''; const d = db(); const bin = d.recycleBin;
  const count = (g) => d._descendants(g).filter((e) => !d.isInRecycleBin(e)).length;
  const node = (label, sel, onclick, n, depth = 0, extra) => h('div', { class: 'node' + (sel ? ' sel' : ''), style: `padding-left:${6 + depth * 14}px`, onclick }, extra || null, label, n != null ? h('span', { class: 'n' }, n) : null);
  const walk = (g, depth) => {
    const subs = g.groups.filter((x) => !x.isRecycleBin); const open = g.expanded;
    T.append(node('📁 ' + (g.name || '(unnamed)'), view.group === g.uuid && !view.tag && !view.special, () => { view.group = g.uuid; view.tag = view.special = null; view.q = ''; $('q').value = ''; view.entry = null; $('tree').classList.remove('open'); renderAll(); }, count(g), depth,
      subs.length ? h('span', { class: 'tw', onclick: (e) => { e.stopPropagation(); d.updateGroup(g.uuid, { expanded: !open }); renderTree(); } }, open ? '▾' : '▸') : h('span', { class: 'tw' }, '')));
    if (open) for (const s of subs) walk(s, depth + 1);
  };
  walk(d.rootGroup, 0);
  const special = (id, label, n) => node(label, view.special === id, () => { view.special = id; view.tag = null; view.entry = null; view.q = ''; $('q').value = ''; $('tree').classList.remove('open'); renderAll(); }, n);
  T.append(h('div', { class: 'sep' }, 'Views'), special('all', '📚 All entries', count(d.rootGroup)), special('health', '🩺 Health report'), special('expiring', '⏰ Expired / expiring'));
  if (bin) T.append(special('bin', '🗑 Recycle Bin', bin.entries.length + bin.groups.length));
  const tags = d.tags; if (tags.length) { T.append(h('div', { class: 'sep' }, 'Tags')); for (const [t, n] of tags) T.append(node('# ' + t, view.tag === t, () => { view.tag = t; view.special = null; view.entry = null; $('tree').classList.remove('open'); renderAll(); }, n)); }
  T.append(h('div', { class: 'sep' }, 'Groups'), h('div', { class: 'row', style: 'padding:0 6px' }, h('button', { onclick: () => groupDialog('add') }, '＋ Group'), h('button', { onclick: () => groupDialog('edit') }, 'Edit group')));
}
function groupDialog(mode) {
  const d = db(); const cur = d.group(view.group) || d.rootGroup;
  const name = h('input', { value: mode === 'edit' ? cur.name : '' }), notes = h('textarea', {}, mode === 'edit' ? cur.notes : '');
  const parent = h('select', {}, d.allGroups().filter((g) => !g.isRecycleBin && !d.isInRecycleBin(g)).map((g) => h('option', { value: g.uuid, selected: g.uuid === (mode === 'edit' ? cur.parent?.uuid : cur.uuid) }, '— '.repeat(g.path.length) + (g.name || '(root)'))));
  const del = h('button', { class: 'danger', onclick: async () => { if (await confirmDlg('Delete group', `Delete "${cur.name}" and everything in it?` + (d.settings.recycleBin ? ' It goes to the Recycle Bin.' : ' This cannot be undone.'), 'Delete', true)) { d.deleteGroup(cur.uuid); view.group = d.rootGroup.uuid; dd.close(); changed(); } } }, 'Delete');
  const ok = h('button', { class: 'pri', onclick: () => {
    try {
      if (!name.value.trim()) return; if (mode === 'add') { const g = d.addGroup(parent.value, name.value.trim(), { notes: notes.value }); view.group = g.uuid; view.special = view.tag = null; }
      else { d.updateGroup(cur.uuid, { name: name.value.trim(), notes: notes.value }); if (!cur.isRoot && parent.value !== cur.parent.uuid) d.moveGroup(cur.uuid, parent.value); }
      dd.close(); changed();
    } catch (e) { toast(errText(e), true); }
  } }, mode === 'add' ? 'Add' : 'Save');
  const dd = dlg(mode === 'add' ? 'New group' : 'Edit group', h('div', {}, h('label', {}, 'Name'), name, h('label', {}, mode === 'add' ? 'Inside' : 'Parent'), cur.isRoot && mode === 'edit' ? h('div', { class: 'muted' }, '(root group)') : parent, h('label', {}, 'Notes'), notes), [mode === 'edit' && !cur.isRoot && !cur.isRecycleBin ? del : null, h('button', { onclick: () => dd.close() }, 'Cancel'), ok]);
  name.focus();
}

// ---------- list ----------
function currentEntries() {
  const d = db(); let es;
  if (view.q) es = d.search(view.q, { inRecycleBin: view.special === 'bin' });
  else if (view.special === 'all') es = d.allEntries().filter((e) => !d.isInRecycleBin(e));
  else if (view.special === 'bin') es = d.recycleBin ? d._descendants(d.recycleBin) : [];
  else if (view.special === 'expiring') { const soon = Date.now() + 30 * 864e5; es = d.allEntries().filter((e) => !d.isInRecycleBin(e) && e.expires && e.times.expiry && +e.times.expiry < soon); }
  else if (view.tag) es = d.allEntries().filter((e) => !d.isInRecycleBin(e) && e.tags.includes(view.tag));
  else es = (d.group(view.group) || d.rootGroup).entries;
  const key = { title: (e) => e.title.toLowerCase(), user: (e) => e.username.toLowerCase(), modified: (e) => -(e.times.modified || 0), created: (e) => -(e.times.created || 0) }[view.sort];
  return es.slice().sort((a, b) => (key(a) > key(b) ? 1 : key(a) < key(b) ? -1 : 0));
}
function renderList() {
  const L = $('list'); L.textContent = '';
  if (view.special === 'health') return renderHealth(L);
  const es = currentEntries();
  const sort = h('select', { onchange: () => { view.sort = sort.value; renderList(); } }, [['title', 'Sort: title'], ['user', 'Sort: username'], ['modified', 'Sort: modified'], ['created', 'Sort: created']].map(([v, t]) => h('option', { value: v, selected: v === view.sort }, t)));
  L.append(h('div', { class: 'row', style: 'padding:6px' }, h('span', { class: 'muted grow' }, (view.q ? `Search “${view.q}”: ` : '') + es.length + ' entries'), h('div', { style: 'width:130px' }, sort)));
  if (view.special === 'bin' && es.length) L.append(h('div', { style: 'padding:0 6px 6px' }, h('button', { class: 'danger', onclick: async () => { if (await confirmDlg('Empty Recycle Bin', 'Permanently delete everything in the Recycle Bin?', 'Empty', true)) { db().emptyRecycleBin(); view.entry = null; changed(); } } }, 'Empty Recycle Bin')));
  if (!es.length) L.append(h('div', { class: 'empty' }, view.q ? 'No matches.' : 'No entries here.'));
  for (const e of es) L.append(h('div', { class: 'item' + (view.entry === e.uuid ? ' sel' : '') + (e.expired ? ' expired' : ''), onclick: () => { view.entry = e.uuid; document.body.classList.add('det'); renderList(); renderDetail(); } },
    h('b', {}, e.title || '(untitled)'), h('span', {}, e.username || e.url || ' '), (view.q || view.special || view.tag) ? h('span', {}, '📁 ' + e.path.join(' / ')) : null));
}
function renderHealth(L) {
  const d = db(), r = d.health(); L.append(h('div', { class: 'item' }, h('b', {}, 'Health report'), h('span', {}, r.total + ' entries checked')));
  const sec = (title, list, show) => { L.append(h('div', { class: 'sep', style: 'padding:6px 12px' }, `${title} (${list.length})`)); for (const e of list.slice(0, 200)) L.append(h('div', { class: 'item', onclick: () => { view.special = null; view.tag = null; view.group = e.group.uuid; view.entry = e.uuid; document.body.classList.add('det'); renderAll(); } }, h('b', {}, e.title || '(untitled)'), h('span', {}, show ? show(e) : e.path.join(' / ')))); };
  sec('Weak passwords', r.weak, (e) => estimate(e.password).label); sec('Reused passwords', r.reused.flat(), (e) => 'shared with ' + (d.allEntries().filter((x) => x.password === e.password && x !== e && !d.isInRecycleBin(x)).length) + ' other(s)');
  sec('Expired', r.expired); sec('Expiring within 30 days', r.expiringSoon, (e) => 'expires ' + fmtDate(e.times.expiry)); sec('Not changed for a year', r.old, (e) => 'modified ' + fmtDate(e.times.modified)); sec('No password', r.noPassword);
  $('detail').replaceChildren(h('div', { class: 'empty' }, 'Pick an entry to open it.'));
}

// ---------- detail ----------
let revealed = new Set();
function fieldRow(label, value, { secret, key, mono, link, onCopy } = {}) {
  if (value === '' || value == null) return null;
  const k = (view.entry || '') + ':' + (key || label); const shown = !secret || revealed.has(k);
  const span = h('span', { class: mono ? 'mono' : '' }, shown ? value : '••••••••••');
  const row = h('div', { class: 'v' }, link && shown ? h('a', { href: link, target: '_blank', rel: 'noopener noreferrer', class: 'grow', style: 'overflow-wrap:anywhere' }, value) : span);
  if (secret) row.append(h('button', { onclick: () => { revealed.has(k) ? revealed.delete(k) : revealed.add(k); renderDetail(); } }, shown ? 'Hide' : 'Show'));
  row.append(h('button', { onclick: () => copy(value, label) }, 'Copy'));
  return h('div', { class: 'field' }, h('small', {}, label), row);
}
function renderDetail() {
  const D = $('detail'); clearInterval(timers.otpOld);
  const e = view.entry && db().entry(view.entry);
  if (!e) { D.replaceChildren(h('div', { class: 'empty' }, view.special === 'health' ? 'Pick an entry to open it.' : 'Select an entry or add a new one.')); return; }
  const d = db(), inBin = d.isInRecycleBin(e), t = e.times;
  const url = /^https?:\/\//i.test(e.url) ? e.url : null;
  const out = [h('div', { class: 'row' }, h('button', { class: 'icon', onclick: () => document.body.classList.remove('det'), style: 'display:' + (innerWidth <= 820 ? 'inline-block' : 'none') }, '←'), h('h2', { class: 'grow', style: 'margin:0' }, e.title || '(untitled)')),
    h('div', { class: 'muted' }, '📁 ' + (e.path.join(' / ') || 'Root') + (inBin ? ' (in Recycle Bin)' : '')),
    h('div', { class: 'row', style: 'margin:10px 0;flex-wrap:wrap' }, h('button', { class: 'pri', onclick: () => editEntry(e.uuid) }, 'Edit'), h('button', { onclick: () => { const c = d.cloneEntry(e.uuid); view.entry = c.uuid; changed(); } }, 'Clone'), h('button', { onclick: () => moveDialog(e.uuid) }, 'Move'),
      h('button', { class: 'danger', onclick: async () => { const perm = inBin || !d.settings.recycleBin; if (!perm || await confirmDlg('Delete permanently', `Delete "${e.title}" forever?`, 'Delete', true)) { d.deleteEntry(e.uuid); view.entry = null; document.body.classList.remove('det'); changed(); } } }, inBin ? 'Delete forever' : 'Delete'))];
  if (e.expired) out.push(h('div', { class: 'err' }, '⚠ This entry expired on ' + fmtDate(t.expiry)));
  out.push(fieldRow('Username', e.username), fieldRow('Password', e.password, { secret: true, mono: true }), e.password ? strengthBar(e.password) : null, fieldRow('URL', e.url, { link: url }));
  const cfg = parseOtp({ otp: e.totp, seed: e.legacyTotp?.seed, settings: e.legacyTotp?.settings });
  if (cfg) { const codeEl = h('span', { class: 'otp' }), rem = h('small', { class: 'muted' }); out.push(h('div', { class: 'field', 'data-otp': '1' }, h('small', {}, 'One-time password'), h('div', { class: 'v' }, codeEl, rem, h('button', { onclick: () => copy(totp(cfg).code, 'Code') }, 'Copy')))); renderDetail.otp = { cfg, codeEl, rem }; } else renderDetail.otp = null;
  for (const f of e.fields) if (f.key !== 'otp' && !/^TOTP (Seed|Settings)$/.test(f.key)) out.push(fieldRow(f.key, f.value, { secret: f.protected, key: 'f:' + f.key }));
  if (e.notes) out.push(h('div', { class: 'field' }, h('small', {}, 'Notes'), h('div', { class: 'v' }, h('span', {}, e.notes), h('button', { onclick: () => copy(e.notes, 'Notes') }, 'Copy'))));
  if (e.tags.length) out.push(h('div', {}, e.tags.map((x) => h('span', { class: 'chip', style: 'cursor:pointer', onclick: () => { view.tag = x; view.special = null; renderAll(); } }, '# ' + x))));
  if (e.attachments.length) out.push(h('div', { class: 'field' }, h('small', {}, 'Attachments'), e.attachments.map((a) => h('div', { class: 'v' }, h('span', {}, `${a.name} · ${a.size < 1024 ? a.size + ' B' : Math.round(a.size / 1024) + ' KB'}`), h('button', { onclick: () => download(a.name, e.attachment(a.name)) }, 'Download')))));
  out.push(h('dl', { class: 'kv', style: 'margin-top:14px' }, h('dt', {}, 'Created'), h('dd', {}, fmtDate(t.created)), h('dt', {}, 'Modified'), h('dd', {}, fmtDate(t.modified)), e.expires ? [h('dt', {}, 'Expires'), h('dd', {}, fmtDate(t.expiry))] : null));
  const hist = e.history; if (hist.length) out.push(h('button', { onclick: () => historyDialog(e.uuid) }, `History (${hist.length})`));
  if (inBin) out.push(h('button', { style: 'margin-left:6px', onclick: () => moveDialog(e.uuid) }, 'Restore to group…'));
  D.replaceChildren(...out.filter(Boolean)); tickOtp();
}
function tickOtp() { const o = renderDetail.otp; if (!o || !o.codeEl.isConnected) return; const r = totp(o.cfg); const s = r.code.length > 4 && !o.cfg.steam ? r.code.slice(0, r.code.length / 2) + ' ' + r.code.slice(r.code.length / 2) : r.code; o.codeEl.textContent = s; o.rem.textContent = r.remaining + 's'; }
function moveDialog(uuid) {
  const d = db(), e = d.entry(uuid); const sel = h('select', {}, d.allGroups().filter((g) => !g.isRecycleBin && !d.isInRecycleBin(g)).map((g) => h('option', { value: g.uuid, selected: g.uuid === e.group.uuid }, '— '.repeat(g.path.length) + (g.name || '(root)'))));
  const dd = dlg('Move entry', sel, [h('button', { onclick: () => dd.close() }, 'Cancel'), h('button', { class: 'pri', onclick: () => { d.moveEntry(uuid, sel.value); view.group = sel.value; view.special = null; dd.close(); changed(); } }, 'Move')]);
}
function historyDialog(uuid) {
  const e = db().entry(uuid); const list = h('div', {});
  e.history.forEach((v, i) => list.append(h('div', { class: 'field' }, h('small', {}, fmtDate(v.times.modified)), h('div', {}, v.title + (v.username ? ' · ' + v.username : '')), h('div', { class: 'v' }, h('span', { class: 'mono' }, '••••••••'), h('button', { onclick: function () { this.previousSibling.textContent = this.previousSibling.textContent.includes('•') ? v.password || '(empty)' : '••••••••'; } }, 'Show'), h('button', { onclick: () => copy(v.password, 'Password') }, 'Copy'), h('button', { class: 'pri', onclick: () => { db().restoreVersion(uuid, i); dd.close(); changed(); toast('Version restored'); } }, 'Restore')))));
  const dd = dlg('History', list, []); dd.querySelector('.btns').append(closeBtn(dd));
}

// ---------- editor ----------
function editEntry(uuid) {
  const d = db(); const e = uuid ? d.entry(uuid) : null;
  const gUuid = e ? e.group.uuid : (d.group(view.group) && !d.group(view.group).isRecycleBin ? view.group : d.rootGroup.uuid);
  const f = { title: h('input', { value: e?.title || '' }), username: h('input', { value: e ? e.username : d.settings.defaultUser, autocomplete: 'off' }), password: h('input', { value: e?.password || '', class: 'mono', autocomplete: 'off', spellcheck: 'false', type: 'password' }),
    url: h('input', { value: e?.url || '', placeholder: 'https://' }), notes: h('textarea', {}, e?.notes || ''), tags: h('input', { value: (e?.tags || []).join(', '), placeholder: 'comma separated' }),
    otp: h('input', { value: e?.totp || (e?.legacyTotp ? '' : ''), class: 'mono', placeholder: 'otpauth://… or base32 secret', autocomplete: 'off' }),
    expires: h('input', { type: 'checkbox', checked: e?.expires }), expiry: h('input', { type: 'datetime-local', value: e?.times.expiry ? new Date(+e.times.expiry - new Date().getTimezoneOffset() * 6e4).toISOString().slice(0, 16) : '' }) };
  const meter = h('div'); const upd = () => meter.replaceChildren(strengthBar(f.password.value)); f.password.oninput = upd; upd();
  const custom = (e?.fields || []).filter((x) => x.key !== 'otp' && !/^TOTP (Seed|Settings)$/.test(x.key)).map((x) => ({ ...x }));
  const hidden = (e?.fields || []).filter((x) => /^TOTP (Seed|Settings)$/.test(x.key)); // keep legacy TOTP fields untouched
  const cf = h('div'); const drawCustom = () => { cf.textContent = ''; custom.forEach((c, i) => cf.append(h('div', { class: 'row', style: 'margin:4px 0' }, h('div', { class: 'grow' }, h('input', { value: c.key, placeholder: 'Name', oninput: (ev) => (c.key = ev.target.value) })), h('div', { class: 'grow' }, h('input', { value: c.value, placeholder: 'Value', class: c.protected ? 'mono' : '', oninput: (ev) => (c.value = ev.target.value) })), h('label', { style: 'margin:0;white-space:nowrap' }, h('input', { type: 'checkbox', checked: c.protected, style: 'width:auto', onchange: (ev) => (c.protected = ev.target.checked) }), ' hide'), h('button', { class: 'danger', onclick: () => { custom.splice(i, 1); drawCustom(); } }, '✕')))); }; drawCustom();
  let atts = (e?.attachments || []).map((a) => ({ name: a.name, size: a.size, data: null })); const removed = [], added = [];
  const af = h('div'); const drawAtt = () => { af.textContent = ''; atts.forEach((a, i) => af.append(h('div', { class: 'row', style: 'margin:3px 0' }, h('span', { class: 'grow' }, `${a.name} (${Math.round(a.size / 1024)} KB)`), h('button', { class: 'danger', onclick: () => { atts.splice(i, 1); if (!a.data) removed.push(a.name); else added.splice(added.findIndex((x) => x.name === a.name), 1); drawAtt(); } }, '✕')))); }; drawAtt();
  const gsel = h('select', {}, d.allGroups().filter((g) => !g.isRecycleBin && !d.isInRecycleBin(g)).map((g) => h('option', { value: g.uuid, selected: g.uuid === gUuid }, '— '.repeat(g.path.length) + (g.name || '(root)'))));
  const show = h('button', { onclick: () => { f.password.type = f.password.type === 'password' ? 'text' : 'password'; } }, 'Show');
  const body = h('div', {}, h('label', {}, 'Title'), f.title, h('label', {}, 'Username'), f.username, h('label', {}, 'Password'), h('div', { class: 'row' }, h('div', { class: 'grow' }, f.password), show, h('button', { onclick: () => generatorDialog((pw) => { f.password.value = pw; f.password.type = 'text'; upd(); }) }, 'Generate')), meter,
    h('label', {}, 'URL'), f.url, h('label', {}, 'Notes'), f.notes, h('label', {}, 'Tags'), f.tags, h('label', {}, 'One-time password (TOTP)'), f.otp,
    h('label', {}, 'Group'), gsel, h('label', {}, h('input', { type: 'checkbox', style: 'width:auto', checked: f.expires, onchange: (ev) => (f.expires.checked = ev.target.checked) }), ' Expires'), f.expiry,
    h('label', {}, 'Custom fields'), cf, h('button', { onclick: () => { custom.push({ key: '', value: '', protected: false }); drawCustom(); } }, '＋ Field'),
    h('label', {}, 'Attachments'), af, h('button', { onclick: async () => { const p = await pickFile(); if (!p) return; if (p.bytes.length > 8e6 && !(await confirmDlg('Large file', 'This attachment is over 8 MB and will make every save slower. Add it anyway?', 'Add'))) return; atts = atts.filter((a) => a.name !== p.name); atts.push({ name: p.name, size: p.bytes.length, data: p.bytes }); added.push({ name: p.name, data: p.bytes }); drawAtt(); } }, '＋ Attach file'));
  const ok = h('button', { class: 'pri', onclick: () => {
    try {
      const fields = [...custom.filter((c) => c.key.trim()).map((c) => ({ ...c, key: c.key.trim() })), ...hidden];
      if (f.otp.value.trim()) fields.push({ key: 'otp', value: f.otp.value.trim(), protected: true });
      if (new Set(fields.map((x) => x.key)).size !== fields.length) throw new Error('Custom field names must be unique');
      const p = { title: f.title.value, username: f.username.value, password: f.password.value, url: f.url.value.trim(), notes: f.notes.value, tags: f.tags.value.split(/[;,]/).map((x) => x.trim()).filter(Boolean), fields, expires: f.expires.checked, expiryTime: f.expiry.value ? new Date(f.expiry.value).getTime() : undefined, removeAttachments: removed, addAttachments: added };
      if (p.expires && !p.expiryTime) throw new Error('Pick an expiry date');
      let id;
      if (e) { d.updateEntry(e.uuid, p); id = e.uuid; if (gsel.value !== e.group.uuid) d.moveEntry(e.uuid, gsel.value); }
      else { const n = d.addEntry(gsel.value, p); if (p.removeAttachments.length || p.addAttachments.length) d.updateEntry(n.uuid, { addAttachments: p.addAttachments }); id = n.uuid; }
      view.entry = id; view.group = d.entry(id).group.uuid; if (!view.q) view.special = view.special === 'bin' ? null : view.special; dd.close(); changed(); document.body.classList.add('det');
    } catch (er) { toast(errText(er), true); }
  } }, e ? 'Save' : 'Add');
  const dd = dlg(e ? 'Edit entry' : 'New entry', body, [h('button', { onclick: () => dd.close() }, 'Cancel'), ok]); f.title.focus();
}

// ---------- generator ----------
function generatorDialog(onUse) {
  const g = { mode: 'chars', length: 20, lower: true, upper: true, digits: true, symbols: true, ambiguous: false, words: 5, sep: '-', cap: false, num: false };
  try { Object.assign(g, JSON.parse(localStorage.getItem('vault.gen') || '{}')); } catch {}
  const out = h('input', { class: 'mono', readonly: true }); const meter = h('div'); const opts = h('div');
  const gen = () => { try { out.value = g.mode === 'chars' ? generatePassword({ length: g.length, lower: g.lower, upper: g.upper, digits: g.digits, symbols: g.symbols, excludeAmbiguous: g.ambiguous }) : generatePassphrase({ words: g.words, separator: g.sep, capitalize: g.cap, number: g.num }); } catch (e) { out.value = ''; toast(errText(e), true); } meter.replaceChildren(strengthBar(out.value)); try { localStorage.setItem('vault.gen', JSON.stringify(g)); } catch {} };
  const chk = (k, label) => h('label', { style: 'display:inline-block;margin-right:12px;font-size:.9rem;opacity:1' }, h('input', { type: 'checkbox', style: 'width:auto', checked: g[k], onchange: (ev) => { g[k] = ev.target.checked; gen(); } }), ' ' + label);
  const num = (k, min, max, label) => h('div', {}, h('label', {}, label + ': ' + g[k]), h('input', { type: 'range', min, max, value: g[k], oninput: (ev) => { g[k] = +ev.target.value; ev.target.previousSibling.textContent = label + ': ' + g[k]; gen(); } }));
  const draw = () => { opts.textContent = ''; if (g.mode === 'chars') opts.append(num('length', 4, 128, 'Length'), chk('lower', 'a-z'), chk('upper', 'A-Z'), chk('digits', '0-9'), chk('symbols', '!@#…'), chk('ambiguous', 'no look-alikes (l 1 O 0)')); else opts.append(num('words', 3, 12, 'Words'), h('label', {}, 'Separator'), h('input', { value: g.sep, style: 'width:6em', oninput: (ev) => { g.sep = ev.target.value; gen(); } }), h('div', { style: 'margin-top:6px' }, chk('cap', 'Capitalise'), chk('num', 'Add digit'))); gen(); };
  const mode = h('select', { onchange: () => { g.mode = mode.value; draw(); } }, h('option', { value: 'chars', selected: g.mode === 'chars' }, 'Random characters'), h('option', { value: 'words', selected: g.mode === 'words' }, 'Passphrase (words)'));
  const dd = dlg('Password generator', h('div', {}, mode, h('div', { class: 'row', style: 'margin-top:10px' }, h('div', { class: 'grow' }, out), h('button', { onclick: gen }, '↻')), meter, opts),
    [h('button', { onclick: () => copy(out.value, 'Password') }, 'Copy'), h('button', { onclick: () => dd.close() }, 'Close'), onUse ? h('button', { class: 'pri', onclick: () => { onUse(out.value); dd.close(); } }, 'Use') : null]); draw();
}

// ---------- settings ----------
function settingsDialog() {
  const d = db(), s = d.settings; const err = h('div', { class: 'err' }); const pr = progressUI();
  const f = { name: h('input', { value: s.name }), desc: h('input', { value: s.description }), user: h('input', { value: s.defaultUser }), bin: h('input', { type: 'checkbox', checked: s.recycleBin, style: 'width:auto' }),
    hi: h('input', { type: 'number', value: s.historyMaxItems, min: -1 }), hs: h('input', { type: 'number', value: Math.round(s.historyMaxSize / 1024 / 1024 * 10) / 10, step: 0.5, min: -1 }),
    cipher: h('select', {}, h('option', { value: 'chacha20', selected: s.cipher === 'chacha20' }, 'ChaCha20'), h('option', { value: 'aes', selected: s.cipher === 'aes' }, 'AES-256')),
    lock: h('input', { type: 'number', value: PREF.lockMin, min: 0 }), clip: h('input', { type: 'number', value: PREF.clipSec, min: 0 }), auto: h('input', { type: 'checkbox', checked: PREF.autosave, style: 'width:auto' }), safe: h('input', { type: 'checkbox', checked: PREF.safeSave, style: 'width:auto' }) };
  const kdfInfo = h('div', { class: 'muted' }, s.kdf.type === 'aes' ? `AES-KDF · ${s.kdf.rounds.toLocaleString()} rounds` : `${s.kdf.type === 'argon2id' ? 'Argon2id' : 'Argon2d'} · ${Math.round(s.kdf.memoryKiB / 1024)} MiB · ${s.kdf.iterations} iterations · ${s.kdf.parallelism} lanes`);
  const preset = h('select', {}, h('option', { value: '' }, 'Change key derivation…'), ['fast', 'balanced', 'strong', 'aes'].map((k) => h('option', { value: k }, { fast: 'Fast — 8 MiB', balanced: 'Balanced — 32 MiB', strong: 'Strong — 64 MiB', aes: 'AES-KDF 600k rounds' }[k])));
  const bench = h('button', { onclick: async () => { const t0 = performance.now(); const { Database: D } = await import('./kdbx/db.js'); await D.create({ password: 'x', kdf: { type: 'argon2id', memoryKiB: 4096, iterations: 2, parallelism: 2 } }); const ms = performance.now() - t0; bench.textContent = `4 MiB×2 took ${Math.round(ms)} ms → Strong ≈ ${(ms * 16 * 3 / 1000).toFixed(1)} s on this device`; } }, 'Benchmark this device');
  const applyKdf = async () => { if (!preset.value) return; try { await d.setKdf(KDF_PRESETS[preset.value], pr.cb); toast('Key derivation changed'); dd.close(); changed(); } catch (e) { err.textContent = errText(e); } };
  const ok = h('button', { class: 'pri', onclick: () => { try { d.updateSettings({ name: f.name.value, description: f.desc.value, defaultUser: f.user.value, recycleBin: f.bin.checked, historyMaxItems: +f.hi.value, historyMaxSize: f.hs.value < 0 ? -1 : Math.round(f.hs.value * 1048576), cipher: f.cipher.value }); PREF.lockMin = Math.max(0, +f.lock.value || 0); PREF.clipSec = Math.max(0, +f.clip.value || 0); PREF.autosave = f.auto.checked; PREF.safeSave = f.safe.checked; storeConfig.safe = PREF.safeSave; savePrefs(); bumpLock(); dd.close(); changed(); } catch (e) { err.textContent = errText(e); } } }, 'Save');
  const dd = dlg('Settings', h('div', {}, h('div', { class: 'sep' }, 'This database'), h('label', {}, 'Name'), f.name, h('label', {}, 'Description'), f.desc, h('label', {}, 'Default username for new entries'), f.user,
    h('label', {}, f.bin, ' Use Recycle Bin when deleting'), h('div', { class: 'row' }, h('div', { class: 'grow' }, h('label', {}, 'Keep history items per entry (-1 = unlimited)'), f.hi), h('div', { class: 'grow' }, h('label', {}, 'History size limit (MB)'), f.hs)), h('label', {}, 'Encryption'), f.cipher,
    h('label', {}, 'Key derivation'), kdfInfo, h('div', { class: 'row', style: 'margin-top:6px' }, h('div', { class: 'grow' }, preset), h('button', { onclick: applyKdf }, 'Apply')), bench,
    h('div', { style: 'margin-top:10px' }, h('button', { onclick: () => { dd.close(); credDialog(); } }, 'Change password / key file…')),
    h('div', { class: 'sep' }, 'This browser'), h('div', { class: 'row' }, h('div', { class: 'grow' }, h('label', {}, 'Auto-lock after (minutes, 0 = never)'), f.lock), h('div', { class: 'grow' }, h('label', {}, 'Clear clipboard after (s, 0 = never)'), f.clip)), h('label', {}, f.auto, ' Save automatically after each change'), h('label', {}, f.safe, ' Safe save: temp file + rename (off by default). Normally a save deletes the old file and writes the new one, and a .bak copy is kept.'),
    h('div', { class: 'sep' }, 'About'), h('dl', { class: 'kv' }, h('dt', {}, 'Format'), h('dd', {}, 'KDBX ' + s.version + ' (saved as KDBX 4)'), h('dt', {}, 'Last written by'), h('dd', {}, s.generator || '—'), h('dt', {}, 'Password changed'), h('dd', {}, fmtDate(s.masterKeyChanged)), h('dt', {}, 'Entries'), h('dd', {}, String(d.allEntries().length))), err, pr.el), [h('button', { onclick: () => dd.close() }, 'Cancel'), ok]);
}
function credDialog() {
  const d = db(); const p1 = h('input', { type: 'password', autocomplete: 'new-password' }), p2 = h('input', { type: 'password', autocomplete: 'new-password' }); let kf = null; const kl = h('span', { class: 'muted' }, 'none'); const err = h('div', { class: 'err' }); const pr = progressUI(); const meter = h('div'); p1.oninput = () => meter.replaceChildren(strengthBar(p1.value));
  const ok = h('button', { class: 'pri', onclick: async () => {
    if (p1.value !== p2.value) return (err.textContent = 'Passwords do not match'); if (!p1.value && !kf) return (err.textContent = 'Set a password and/or key file');
    ok.disabled = true; try { await d.changeCredentials({ password: p1.value || undefined, keyfile: kf || undefined, onProgress: pr.cb }); dd.close(); changed(); toast('Credentials changed — saving…'); } catch (e) { err.textContent = errText(e); ok.disabled = false; }
  } }, 'Change');
  const dd = dlg('Change master credentials', h('div', {}, h('p', { class: 'muted' }, 'Other apps will need the new password/key file after this is saved.'), h('label', {}, 'New password'), p1, meter, h('label', {}, 'Repeat'), p2, h('label', {}, 'Key file'), h('div', { class: 'row' }, h('button', { onclick: async () => { const f = await pickFile(); if (f) { kf = f.bytes; kl.textContent = f.name; } } }, 'Choose…'), h('button', { onclick: () => { kf = generateKeyfile(); download('vault.keyx', kf); kl.textContent = 'new key file downloaded'; } }, 'Generate'), kl), err, pr.el), [h('button', { onclick: () => dd.close() }, 'Cancel'), ok]);
}

// ---------- menu ----------
function menu() {
  document.querySelector('.menu')?.remove();
  const m = h('div', { class: 'menu' }); const item = (label, fn) => m.append(h('button', { onclick: () => { m.remove(); fn(); } }, label));
  item('Sync with stick now', sync); item('Password generator…', () => generatorDialog()); item('Settings…', settingsDialog); m.append(h('hr'));
  item('Import CSV…', async () => { const f = await pickFile('.csv,text/csv'); if (!f) return; try { const n = db().importCsv(new TextDecoder().decode(f.bytes), view.group); toast(`Imported ${n} entries`); changed(); } catch (e) { toast(errText(e), true); } });
  item('Export CSV (plain text!)…', async () => { if (await confirmDlg('Export unencrypted', 'The CSV file contains all passwords in plain text. Delete it after use.', 'Export', true)) download(db().settings.name + '.csv', db().exportCsv(), 'text/csv'); });
  item('Download encrypted copy (.kdbx)', async () => { try { download(S.name, await db().save()); } catch (e) { toast(errText(e), true); } }); m.append(h('hr'));
  item('Lock', () => lockNow()); document.body.append(m);
  setTimeout(() => document.addEventListener('pointerdown', function f(ev) { if (!m.contains(ev.target)) { m.remove(); document.removeEventListener('pointerdown', f, true); } }, true), 0);
}
$('btnMenu').onclick = menu; $('btnLock').onclick = () => lockNow(); $('btnSave').onclick = () => save(); $('btnAdd').onclick = () => editEntry(null);
// The groups button: on a phone-sized window it slides the groups list over the entries; on a wide window (where the
// list is always there) it hides or shows it, and the choice is remembered.
const narrow = matchMedia('(max-width:820px)');
const syncTreeBtn = () => { const t = $('tree'); $('btnTree').setAttribute('aria-expanded', String(narrow.matches ? t.classList.contains('open') : !t.classList.contains('collapsed'))); };
$('tree').classList.toggle('collapsed', !!PREF.treeHidden);
$('btnTree').onclick = (e) => {
  e.stopPropagation();
  const t = $('tree');
  if (narrow.matches) t.classList.toggle('open');
  else { PREF.treeHidden = t.classList.toggle('collapsed'); savePrefs(); }
  syncTreeBtn();
};
document.addEventListener('click', (e) => { const t = $('tree'); if (narrow.matches && t.classList.contains('open') && !t.contains(e.target)) { t.classList.remove('open'); syncTreeBtn(); } });
narrow.addEventListener('change', () => { $('tree').classList.remove('open'); syncTreeBtn(); });
syncTreeBtn();
$('q').oninput = () => { view.q = $('q').value; view.entry = null; renderList(); renderDetail(); };
document.addEventListener('visibilitychange', () => { if (S && document.visibilityState === 'visible') sync(true).catch(() => {}); });
showLock();
