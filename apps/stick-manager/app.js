// Stick Manager: a stand-in for the SanDisk Connect Drive app (discontinued). Runs from the stick itself, in any browser.
// Files, photos, videos, music, phone backup and device status. Storage is the stick's own WebDAV-style API.
import { join, dirname, basename, mimeFor } from '/myconnect/stickos/sdk/stick.js';
import { $, h, fmtSize, fmtDate, fmtTime, kindOf, ICON, toast, sleep, sortBy } from './util.js';
import { thumbFor, lazy } from './thumbs.js';
import { fs, scan, cached } from './library.js';
import { readTags } from './id3.js';
import { parseBattery, watchBattery, batteryShort } from './battery.js';
import { readSettings, readSpace, postSettings, scanNetworks, savedNetworks, saveNetwork, removeNetwork, connectNetwork, setSidelink, setAp, homeState, describe, diagnostics, setPowerSave, setChannel, setWifiName, setWifiPassword, removeWifiPassword, checkPasswords, validWpaPassphrase, setWebLogin, removeWebLogin, validWebUser } from './settings.js';

const view = $('view');
// Opened inside the launcher, which already shows the name and a back button: don't show them twice.
if (window.top !== window) { $('home').hidden = true; document.querySelector('#top h1').hidden = true; }
// Battery in the header when opened on its own (inside the launcher, the launcher's bar already shows it)
else {
  const el = h('span', { id: 'batt', hidden: true }); document.querySelector('#top h1').after(el);
  watchBattery((b) => {
    if (!b) { el.hidden = true; return; }
    el.hidden = false; el.className = b.low ? 'low' : b.charging || b.charged ? 'power' : '';
    el.textContent = (b.charging ? '\u26A1 ' : '\u{1F50B} ') + batteryShort(b);
  }, { every: 15000 });
}
const TABS = [['files', 'Files'], ['photos', 'Photos'], ['videos', 'Videos'], ['music', 'Music'], ['backup', 'Backup'], ['device', 'Device']];
// Settings saved by the app when it was still called Drive: move them over once.
try {
  for (const k of Object.keys(localStorage)) if (k.startsWith('drive.')) { if (localStorage.getItem('stick-manager.' + k.slice(6)) === null) localStorage.setItem('stick-manager.' + k.slice(6), localStorage.getItem(k)); localStorage.removeItem(k); }
} catch { /* storage unavailable */ }
const store = { get: (k, d) => { try { return JSON.parse(localStorage.getItem('stick-manager.' + k)) ?? d; } catch { return d; } }, set: (k, v) => { try { localStorage.setItem('stick-manager.' + k, JSON.stringify(v)); } catch { /* storage unavailable */ } } };
const S = { tab: 'files', cwd: '/', sel: new Set(), selecting: false, sort: store.get('sort', 'name'), dir: store.get('dir', 1), filter: '', hidden: false };
let gen = 0; // bumped on every navigation so late async results from the old view are ignored

// ---------------------------------------------------------------- small dialogs
function askText(msg, value = '', ok = 'OK') {
  const d = $('ask'); $('askMsg').textContent = msg; const i = $('askInput'); i.value = value; i.hidden = false; $('askOk').textContent = ok;
  d.returnValue = ''; d.showModal(); i.focus(); i.select();
  return new Promise((res) => d.addEventListener('close', () => res(d.returnValue === 'ok' ? i.value.trim() : null), { once: true }));
}
function confirmBox(msg, ok = 'OK') {
  const d = $('ask'); $('askMsg').textContent = msg; $('askInput').hidden = true; $('askOk').textContent = ok; d.returnValue = ''; d.showModal();
  return new Promise((res) => d.addEventListener('close', () => res(d.returnValue === 'ok'), { once: true }));
}
function pickFolder(start = '/') {
  const d = $('picker'); let cur = start;
  const draw = async () => {
    const path = $('pickPath'); path.textContent = cur;
    const list = $('pickList'); list.textContent = 'Loading…';
    let es = []; try { es = (await fs.list(cur)).filter((e) => e.type === 'dir' && !(cur === '/' && e.name === 'stickos')).sort(sortBy('name')); } catch (e) { toast(e.message); }
    list.textContent = '';
    if (cur !== '/') list.append(h('div', { class: 'row', onclick: () => { cur = dirname(cur); draw(); } }, h('span', { class: 'ic' }, '↰'), h('span', { class: 'nm' }, h('b', {}, '..'))));
    for (const e of es) list.append(h('div', { class: 'row', onclick: () => { cur = e.path; draw(); } }, h('span', { class: 'ic' }, ICON.dir), h('span', { class: 'nm' }, h('b', {}, e.name))));
    if (!es.length) list.append(h('p', { class: 'muted' }, 'No sub-folders here.'));
  };
  d.showModal(); draw();
  return new Promise((res) => {
    const done = (v) => { d.close(); res(v); };
    $('pickOk').onclick = () => done(cur); $('pickCancel').onclick = () => done(null);
  });
}

// ---------------------------------------------------------------- uploads (XHR so we get progress; one request at a time)
async function putFile(path, file, onProgress) {
  await fs.mkdirp(dirname(path));
  const release = await fs._slot();
  try {
    await new Promise((res, rej) => {
      const x = new XMLHttpRequest(); x.open('PUT', fs.url(path));
      x.setRequestHeader('Content-Type', file.type || mimeFor(file.name));
      x.upload.onprogress = (e) => onProgress?.(e.loaded, e.total);
      x.onload = () => (x.status < 300 ? res() : rej(new Error(`upload of ${basename(path)} failed (${x.status})`)));
      x.onerror = () => rej(new Error(`upload of ${basename(path)} failed (network)`));
      x.send(file);
    });
  } finally { release(); }
}
function progressBox(title) {
  const bar = h('progress', { max: 1, value: 0 }), label = h('div', { class: 'muted' }, title);
  const cancel = h('button', {}, 'Cancel'); const box = h('div', { class: 'card' }, label, bar, cancel);
  const st = { cancelled: false, box, set: (t, v) => { label.textContent = t; if (v != null) bar.value = v; } };
  cancel.onclick = () => { st.cancelled = true; cancel.disabled = true; };
  return st;
}
async function uploadFiles(files, destDir, { renameTo } = {}) {
  files = [...files]; if (!files.length) return;
  const pb = progressBox('Starting…'); view.prepend(pb.box);
  let done = 0, skipped = 0, failed = 0; let existing = new Map();
  try { existing = new Map((await fs.list(destDir)).map((e) => [e.name, e])); } catch { /* new folder */ }
  const clash = files.filter((f) => existing.has(renameTo?.(f) || f.name));
  let replace = true;
  if (clash.length) replace = await confirmBox(`${clash.length} file(s) already exist in ${destDir}. Replace them?`, 'Replace');
  for (const f of files) {
    if (pb.cancelled) break;
    const name = renameTo?.(f) || f.name;
    if (!replace && existing.has(name)) { skipped++; continue; }
    try {
      if (replace && existing.has(name)) await fs.remove(join(destDir, name)); // the stick won't overwrite a PUT reliably
      await putFile(join(destDir, name), f, (l, t) => pb.set(`${name}  (${done + 1}/${files.length})  ${fmtSize(l)} of ${fmtSize(t)}`, t ? l / t : 0));
      done++;
    } catch (e) { failed++; toast(e.message, 6000); }
  }
  pb.box.remove();
  toast(`Uploaded ${done}${skipped ? `, skipped ${skipped}` : ''}${failed ? `, ${failed} failed` : ''}${pb.cancelled ? ' (cancelled)' : ''}`);
  return { done, skipped, failed };
}

// ---------------------------------------------------------------- viewer (images, video, audio, text, pdf)
let VW = { list: [], i: 0, timer: null };
function showViewer(list, i) {
  VW = { list, i, timer: null }; $('viewer').showModal(); drawViewer();
}
function drawViewer() {
  const e = VW.list[VW.i]; if (!e) return;
  const body = $('vbody'); body.textContent = ''; $('vtitle').textContent = `${e.name}  ·  ${VW.i + 1}/${VW.list.length}`;
  const kind = kindOf(e.name); const url = e.url || fs.url(e.path); const tools = $('vtools'); tools.textContent = '';
  tools.append(h('a', { href: url, download: e.name }, h('button', {}, 'Download')));
  if (kind === 'image') {
    body.append(h('img', { src: url, alt: e.name }));
    const sl = h('button', {}, VW.timer ? 'Stop' : 'Slideshow');
    sl.onclick = () => { if (VW.timer) { clearInterval(VW.timer); VW.timer = null; } else VW.timer = setInterval(() => step(1), 4000); drawViewer(); };
    tools.prepend(sl);
  } else if (kind === 'video') body.append(h('video', { src: url, controls: true, autoplay: true, playsInline: true }));
  else if (kind === 'audio') body.append(h('audio', { src: url, controls: true, autoplay: true }));
  else if (kind === 'pdf') body.append(h('iframe', { src: url }));
  else if (kind === 'text' && e.size < 1e6) {
    const ta = h('textarea', { spellcheck: false }); body.append(ta); ta.value = 'Loading…'; ta.disabled = true;
    fs.readText(e.path).then((t) => { ta.value = t; ta.disabled = false; }).catch((err) => { ta.value = err.message; });
    const save = h('button', {}, 'Save'); save.onclick = async () => { try { await fs.writeAtomic(e.path, ta.value, { type: mimeFor(e.name) }); toast('Saved'); } catch (err) { toast(err.message, 6000); } };
    tools.prepend(save);
  } else body.append(h('p', {}, `${fmtSize(e.size)} — no preview for this file type. Use Download.`));
  $('vprev').hidden = $('vnext').hidden = VW.list.length < 2;
}
function step(d) { VW.i = (VW.i + d + VW.list.length) % VW.list.length; drawViewer(); }
function closeViewer() { clearInterval(VW.timer); $('vbody').textContent = ''; $('viewer').close(); }
$('vclose').onclick = closeViewer; $('vprev').onclick = () => step(-1); $('vnext').onclick = () => step(1);
$('viewer').addEventListener('cancel', () => { clearInterval(VW.timer); $('vbody').textContent = ''; });
document.addEventListener('keydown', (e) => { if ($('viewer').open && !/TEXTAREA|INPUT/.test(e.target.tagName)) { if (e.key === 'ArrowRight') step(1); if (e.key === 'ArrowLeft') step(-1); } });
{ let x0 = null; const v = $('viewer');
  v.addEventListener('touchstart', (e) => { x0 = e.touches[0].clientX; }, { passive: true });
  v.addEventListener('touchend', (e) => { if (x0 == null || e.target.closest('video,audio,textarea')) return; const dx = e.changedTouches[0].clientX - x0; if (Math.abs(dx) > 70) step(dx < 0 ? 1 : -1); x0 = null; }, { passive: true }); }

// ---------------------------------------------------------------- Files
function crumbs(path, go) {
  const parts = path.split('/').filter(Boolean), out = [h('a', { onclick: () => go('/') }, 'Card')]; let acc = '';
  for (const p of parts) { acc += '/' + p; const to = acc; out.push(h('span', {}, '›'), h('a', { onclick: () => go(to) }, p)); }
  return h('div', { class: 'crumbs' }, out);
}
async function filesView() {
  const my = ++gen; view.textContent = ''; remember(); 
  const go = (p) => { S.cwd = p; S.sel.clear(); S.selecting = false; S.filter = ''; filesView(); };
  let entries;
  try { entries = await fs.list(S.cwd); } catch (e) { view.append(h('p', {}, 'Could not open this folder: ' + e.message), h('button', { onclick: () => go('/') }, 'Back to the top')); return; }
  if (my !== gen) return;
  if (S.cwd === '/' && !S.hidden) entries = entries.filter((e) => e.name !== 'stickos');
  const q = S.filter.toLowerCase();
  const shown = entries.filter((e) => !q || e.name.toLowerCase().includes(q)).sort(sortBy(S.sort, S.dir));

  const fileInput = h('input', { type: 'file', multiple: true, hidden: true, onchange: async () => { await uploadFiles(fileInput.files, S.cwd); filesView(); } });
  const sortSel = h('select', { onchange: () => { S.sort = sortSel.value; store.set('sort', S.sort); filesView(); } }, [['name', 'Name'], ['date', 'Date'], ['size', 'Size']].map(([v, t]) => h('option', { value: v, selected: v === S.sort }, t)));
  const filter = h('input', { class: 'grow', placeholder: 'Filter this folder', value: S.filter, oninput: () => { S.filter = filter.value; drawRows(); } });
  view.append(crumbs(S.cwd, go), h('div', { class: 'bar' },
    h('button', { class: 'primary', onclick: () => fileInput.click() }, 'Upload'), fileInput,
    h('button', { onclick: async () => { const n = await askText('New folder name', '', 'Create'); if (!n) return; if (/[\\/:*?"<>|]/.test(n)) return toast('A folder name can’t contain \\ / : * ? " < > |'); try { await fs.mkdir(join(S.cwd, n)); filesView(); } catch (e) { toast(e.message, 6000); } } }, 'New folder'),
    h('button', { onclick: () => { S.selecting = !S.selecting; S.sel.clear(); drawRows(); } }, 'Select'),
    sortSel, h('button', { title: 'Reverse order', onclick: () => { S.dir *= -1; store.set('dir', S.dir); filesView(); } }, S.dir > 0 ? '↑' : '↓'), filter));
  const list = h('div', { id: 'rows' }); const actions = h('div', { class: 'actions', hidden: true });
  view.append(list, actions);
  view.ondragover = (e) => { e.preventDefault(); view.classList.add('drop'); };
  view.ondragleave = () => view.classList.remove('drop');
  view.ondrop = async (e) => { e.preventDefault(); view.classList.remove('drop'); if (e.dataTransfer.files.length) { await uploadFiles(e.dataTransfer.files, S.cwd); filesView(); } };

  function drawActions() {
    actions.textContent = ''; actions.hidden = !S.selecting; if (!S.selecting) return;
    const picked = shown.filter((e) => S.sel.has(e.path)); const n = picked.length;
    actions.append(h('span', { class: 'muted' }, `${n} selected`),
      h('button', { onclick: () => { picked.length === shown.length ? S.sel.clear() : shown.forEach((e) => S.sel.add(e.path)); drawRows(); } }, 'All'),
      h('button', { disabled: !n || picked.some((e) => e.type === 'dir'), onclick: async () => { for (const e of picked) { const a = h('a', { href: e.url, download: e.name }); document.body.append(a); a.click(); a.remove(); await sleep(500); } } }, 'Download'),
      h('button', { disabled: n !== 1, onclick: async () => { const e = picked[0]; const nn = await askText('Rename to', e.name, 'Rename'); if (!nn || nn === e.name) return; if (/[\\/:*?"<>|]/.test(nn)) return toast('That name has characters a card can’t store.'); try { await fs.move(e.path, join(S.cwd, nn)); S.sel.clear(); S.selecting = false; filesView(); } catch (er) { toast(er.message, 6000); } } }, 'Rename'),
      h('button', { disabled: !n, onclick: async () => {
        const dest = await pickFolder(S.cwd); if (dest == null || dest === S.cwd) return;
        let moved = 0; for (const e of picked) { try { await fs.move(e.path, join(dest, e.name)); moved++; await sleep(150); } catch (er) { toast(`${e.name}: ${er.message}`, 6000); } }
        toast(`Moved ${moved} item(s)`); S.sel.clear(); S.selecting = false; filesView(); } }, 'Move'),
      h('button', { class: 'danger', disabled: !n, onclick: async () => {
        const dirs = picked.filter((e) => e.type === 'dir').length;
        const ok = await confirmBox(`Delete ${n} item(s)${dirs ? `, including ${dirs} folder(s) and everything in them` : ''}? This can't be undone.\n\nHeads-up: some sticks drop their Wi-Fi during big deletes. Folders are deleted slowly, one file at a time, to be gentle.`, 'Delete');
        if (!ok) return;
        let k = 0; for (const e of picked) { try { toast(`Deleting ${e.name}…`, 60000); e.type === 'dir' ? await fs.removeAll(e.path) : await fs.remove(e.path); k++; await sleep(300); } catch (er) { toast(`${e.name}: ${er.message}`, 6000); } }
        toast(`Deleted ${k} item(s)`); S.sel.clear(); S.selecting = false; filesView(); } }, 'Delete'));
  }
  function drawRows() {
    list.textContent = '';
    const q2 = S.filter.toLowerCase();
    const rows = entries.filter((e) => !q2 || e.name.toLowerCase().includes(q2)).sort(sortBy(S.sort, S.dir));
    shown.length = 0; shown.push(...rows);
    if (!rows.length) list.append(h('p', { class: 'muted' }, entries.length ? 'Nothing matches.' : 'This folder is empty. Upload something or drop files here.'));
    const media = rows.filter((e) => e.type === 'file' && ['image', 'video', 'audio', 'text', 'pdf'].includes(kindOf(e.name)));
    for (const e of rows) {
      const kind = e.type === 'dir' ? 'dir' : kindOf(e.name); const ic = h('span', { class: 'ic' }, ICON[kind]);
      if (kind === 'image' || kind === 'video') lazy(ic, async () => { const u = await thumbFor({ ...e, mtime: e.mtime }, kind); if (u) { ic.textContent = ''; ic.append(h('img', { src: u, alt: '' })); } });
      const row = h('div', { class: 'row' + (S.sel.has(e.path) ? ' sel' : '') },
        S.selecting && h('input', { type: 'checkbox', checked: S.sel.has(e.path), onclick: (ev) => ev.stopPropagation(), onchange: (ev) => { ev.target.checked ? S.sel.add(e.path) : S.sel.delete(e.path); row.classList.toggle('sel', ev.target.checked); drawActions(); } }),
        ic, h('span', { class: 'nm' }, h('b', {}, e.name), h('small', {}, [e.type === 'dir' ? 'Folder' : fmtSize(e.size), fmtDate(e.mtime)].filter(Boolean).join(' · '))));
      row.onclick = () => {
        if (S.selecting) { row.querySelector('input').click(); return; }
        if (e.type === 'dir') return go(e.path);
        const k = media.indexOf(e); if (k >= 0) showViewer(media, k); else showViewer([e], 0);
      };
      list.append(row);
    }
    drawActions();
  }
  drawRows();
}

// ---------------------------------------------------------------- media library (photos, videos, music)
const LIB = { items: null, at: 0, scanning: null, progress: '' };
async function ensureLibrary(onTick) {
  if (!LIB.items) { const c = await cached(); if (c) { LIB.items = c.items; LIB.at = c.at; } }
  return LIB;
}
function startScan(onTick) {
  if (LIB.scanning) return LIB.scanning;
  const ctl = new AbortController(); LIB.abort = ctl;
  LIB.scanning = scan({ signal: ctl.signal, onProgress: (f, n, left) => { LIB.progress = `Scanning… ${f} folders looked at, ${n} media files found, ${left} folders to go`; onTick?.(); } })
    .then((items) => { if (!ctl.signal.aborted) { LIB.items = items; LIB.at = Date.now(); } }).catch((e) => toast('Scan failed: ' + e.message, 6000))
    .finally(() => { LIB.scanning = null; LIB.progress = ''; onTick?.(); });
  return LIB.scanning;
}
function libHeader(label, redraw, kind) {
  const status = h('span', { class: 'muted grow' });
  const upd = () => { status.textContent = LIB.scanning ? LIB.progress || 'Scanning…' : LIB.items ? `${LIB.items.filter((x) => x.kind === kind).length} ${label} · scanned ${new Date(LIB.at).toLocaleString()}` : ''; };
  upd();
  const btn = h('button', { onclick: () => {
    if (LIB.scanning) { LIB.abort.abort(); return; }
    startScan(() => { upd(); if (!LIB.scanning) redraw(); }); upd(); btn.textContent = 'Stop'; } }, LIB.scanning ? 'Stop' : 'Rescan');
  return { el: h('div', { class: 'bar' }, status, btn), upd };
}
async function mediaView(kind) {
  const my = ++gen; view.textContent = '';
  await ensureLibrary();
  const redraw = () => { if (my === gen) mediaView(kind); };
  const { el } = libHeader(kind === 'image' ? 'photos' : 'videos', redraw, kind); view.append(el);
  if (!LIB.items && !LIB.scanning) { startScan(redraw); view.append(h('p', { class: 'muted' }, 'First visit: looking through the card for media. This can take a while on a big card; results show up when it finishes.')); return; }
  if (LIB.scanning) { startScan(); LIB.scanning.then(redraw); }
  const items = (LIB.items || []).filter((x) => x.kind === kind).sort((a, b) => b.mtime - a.mtime);
  if (!items.length) { view.append(h('p', { class: 'muted' }, LIB.scanning ? 'Still scanning…' : 'Nothing found.')); return; }
  const gridBox = h('div'); view.append(gridBox);
  let shownN = 0, lastMonth = '', grid; const CH = 150;
  const sentinel = h('div', { style: 'height:40px' });
  const more = () => {
    for (const e of items.slice(shownN, shownN + CH)) {
      const m = new Date(e.mtime).toLocaleDateString(undefined, { year: 'numeric', month: 'long' });
      if (m !== lastMonth || !grid) { lastMonth = m; gridBox.append(h('h3', { class: 'month' }, m)); grid = h('div', { class: 'grid' }); gridBox.append(grid); }
      const tile = h('div', { class: 'tile', title: e.name }, h('span', { class: 'ph' }, ICON[kind]), kind === 'video' && h('span', { class: 'badge' }, '▶'));
      lazy(tile, async () => { const u = await thumbFor(e, kind); if (u) { tile.querySelector('.ph')?.remove(); tile.prepend(h('img', { src: u, alt: '' })); } });
      const idx = shownN + (grid.children.length); tile.onclick = () => showViewer(items, items.indexOf(e)); void idx;
      grid.append(tile);
    }
    shownN += CH; if (shownN >= items.length) { sentinel.remove(); obs?.disconnect(); }
  };
  const obs = 'IntersectionObserver' in window ? new IntersectionObserver((en) => { if (en[0].isIntersecting) more(); }, { rootMargin: '600px' }) : null;
  more(); view.append(sentinel); obs ? obs.observe(sentinel) : (shownN < items.length && more());
}

// ---------------------------------------------------------------- music + player
const PL = { q: [], i: -1, shuffle: false, audio: new Audio() };
PL.audio.preload = 'metadata';
PL.audio.onended = () => next(1);
PL.audio.ontimeupdate = () => { const r = $('seek'); if (r && !r._drag) { r.max = PL.audio.duration || 0; r.value = PL.audio.currentTime; $('tm').textContent = `${fmtTime(PL.audio.currentTime)} / ${fmtTime(PL.audio.duration)}`; } };
PL.audio.onplay = PL.audio.onpause = () => { const b = $('pp'); if (b) b.textContent = PL.audio.paused ? '▶' : '⏸'; };
function next(d) {
  if (!PL.q.length) return;
  PL.i = PL.shuffle && d > 0 ? Math.floor(Math.random() * PL.q.length) : (PL.i + d + PL.q.length) % PL.q.length;
  playCurrent();
}
async function playCurrent() {
  const e = PL.q[PL.i]; const a = PL.audio; a.src = e.url || fs.url(e.path); a.play().catch(() => {});
  const p = $('player'); p.hidden = false; p.textContent = '';
  const cover = h('img', { alt: '', hidden: true }), title = h('b', {}, e.name.replace(/\.[^.]+$/, '')), sub = h('small', { class: 'muted' }, dirname(e.path));
  const seek = h('input', { type: 'range', id: 'seek', min: 0, max: 0, value: 0, step: 'any' });
  seek.oninput = () => { seek._drag = true; }; seek.onchange = () => { a.currentTime = +seek.value; seek._drag = false; };
  p.append(cover, h('div', { class: 'meta' }, title, sub, seek, h('small', { id: 'tm', class: 'muted' }, '0:00')),
    h('button', { onclick: () => next(-1) }, '⏮'), h('button', { id: 'pp', onclick: () => (a.paused ? a.play() : a.pause()) }, '⏸'), h('button', { onclick: () => next(1) }, '⏭'),
    h('button', { title: 'Shuffle', onclick: (ev) => { PL.shuffle = !PL.shuffle; ev.target.style.background = PL.shuffle ? 'var(--card)' : ''; } }, '🔀'), h('button', { title: 'Close player', onclick: () => { a.pause(); p.hidden = true; } }, '✕'));
  const t = await readTags(a.src); if (PL.q[PL.i] !== e) return;
  if (t.title) title.textContent = t.title; sub.textContent = [t.artist, t.album].filter(Boolean).join(' — ') || dirname(e.path);
  let art; if (t.cover) { art = URL.createObjectURL(t.cover); cover.src = art; cover.hidden = false; }
  if ('mediaSession' in navigator && window.MediaMetadata) {
    navigator.mediaSession.metadata = new MediaMetadata({ title: t.title || e.name, artist: t.artist || '', album: t.album || '', artwork: art ? [{ src: art }] : [] });
    navigator.mediaSession.setActionHandler('previoustrack', () => next(-1)); navigator.mediaSession.setActionHandler('nexttrack', () => next(1));
  }
}
async function musicView() {
  const my = ++gen; view.textContent = ''; await ensureLibrary();
  const redraw = () => { if (my === gen) musicView(); };
  view.append(libHeader('songs', redraw, 'audio').el);
  if (!LIB.items && !LIB.scanning) { startScan(redraw); view.append(h('p', { class: 'muted' }, 'Looking for music on the card…')); return; }
  if (LIB.scanning) { startScan(); LIB.scanning.then(redraw); }
  const songs = (LIB.items || []).filter((x) => x.kind === 'audio').sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true }));
  if (!songs.length) { view.append(h('p', { class: 'muted' }, LIB.scanning ? 'Still scanning…' : 'No music found.')); return; }
  const list = h('div'); let filter = '';
  const draw = () => {
    list.textContent = ''; const q = filter.toLowerCase(); const rows = songs.filter((s) => !q || s.path.toLowerCase().includes(q)); let dir = '';
    for (const s of rows.slice(0, 1500)) {
      const d = dirname(s.path); if (d !== dir) { dir = d; list.append(h('h3', { class: 'month' }, d === '/' ? 'Card' : d.slice(1))); }
      list.append(h('div', { class: 'row', onclick: () => { PL.q = rows; PL.i = rows.indexOf(s); playCurrent(); } }, h('span', { class: 'ic' }, '🎵'), h('span', { class: 'nm' }, h('b', {}, s.name.replace(/\.[^.]+$/, '')), h('small', {}, fmtSize(s.size)))));
    }
    if (rows.length > 1500) list.append(h('p', { class: 'muted' }, `Showing the first 1500 of ${rows.length}. Use the filter.`));
  };
  const f = h('input', { class: 'grow', placeholder: 'Filter songs', oninput: () => { filter = f.value; draw(); } });
  view.append(h('div', { class: 'bar' }, h('button', { class: 'primary', onclick: () => { PL.q = songs; PL.shuffle = false; PL.i = 0; playCurrent(); } }, 'Play all'), h('button', { onclick: () => { PL.q = songs; PL.shuffle = true; next(1); } }, 'Shuffle'), f), list);
  draw();
}

// ---------------------------------------------------------------- Backup (phone -> stick) and contacts
const stamp = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
async function backupView() {
  const my = ++gen; view.textContent = '';
  const dest = h('input', { value: store.get('backupDir', '/Backup/Photos') }), byMonth = h('input', { type: 'checkbox', checked: store.get('byMonth', true) });
  const pick = h('input', { type: 'file', multiple: true, accept: 'image/*,video/*', hidden: true });
  const folder = h('input', { type: 'file', hidden: true, webkitdirectory: true, multiple: true });
  const out = h('div'), seen = new Set(store.get('backed', []));
  const run = async (files, keepPaths) => {
    files = [...files].filter((f) => !seen.has(`${f.name}|${f.size}|${f.lastModified}`)); const base = dest.value.trim().replace(/\/+$/, '') || '/Backup';
    store.set('backupDir', dest.value); store.set('byMonth', byMonth.checked);
    if (!files.length) return toast('Everything you picked has already been backed up.');
    // group by target folder so we only list each folder once
    const groups = new Map();
    for (const f of files) { const rel = keepPaths && f.webkitRelativePath ? dirname('/' + f.webkitRelativePath) : byMonth.checked ? '/' + stamp(new Date(f.lastModified)) : '/'; const d = join(base, rel); (groups.get(d) || groups.set(d, []).get(d)).push(f); }
    const pb = progressBox('Backing up…'); out.prepend(pb.box); let done = 0, skipped = 0, failed = 0, n = 0;
    for (const [d, fl] of groups) {
      let have = new Map(); try { have = new Map((await fs.list(d)).map((e) => [e.name, e.size])); } catch { /* folder not there yet */ }
      for (const f of fl) {
        if (pb.cancelled) break; n++;
        const key = `${f.name}|${f.size}|${f.lastModified}`;
        if (have.get(f.name) === f.size) { skipped++; seen.add(key); continue; }
        try { await putFile(join(d, f.name), f, (l, t) => pb.set(`${f.name}  (${n}/${files.length})  ${fmtSize(l)} of ${fmtSize(t)}`, t ? l / t : 0)); done++; seen.add(key); }
        catch (e) { failed++; toast(e.message, 6000); }
      }
    }
    store.set('backed', [...seen].slice(-20000)); pb.box.remove();
    out.prepend(h('p', {}, `Backup finished: ${done} copied, ${skipped} already on the stick${failed ? `, ${failed} failed` : ''}${pb.cancelled ? ' (cancelled)' : ''}.`));
  };
  pick.onchange = () => run(pick.files, false); folder.onchange = () => run(folder.files, true);
  const vcf = h('input', { type: 'file', accept: '.vcf,text/vcard,text/x-vcard', hidden: true });
  const cList = h('div');
  const drawContacts = async () => {
    cList.textContent = ''; let es = []; try { es = (await fs.list('/Backup/Contacts')).filter((e) => e.type === 'file').sort(sortBy('date', -1)); } catch { /* none yet */ }
    if (!es.length) cList.append(h('p', { class: 'muted' }, 'No contact backups yet.'));
    for (const e of es) cList.append(h('div', { class: 'row' }, h('span', { class: 'ic' }, '👤'), h('span', { class: 'nm' }, h('b', {}, e.name), h('small', {}, fmtSize(e.size) + ' · ' + fmtDate(e.mtime))), h('a', { href: e.url, download: e.name }, h('button', {}, 'Restore'))));
  };
  vcf.onchange = async () => { const f = vcf.files[0]; if (!f) return; const d = new Date(); const z = (n) => String(n).padStart(2, '0'); const name = `Backup_${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}_${z(d.getHours())}-${z(d.getMinutes())}-${z(d.getSeconds())}.vcf`; /* same naming as the old app */ try { await putFile('/Backup/Contacts/' + name, f); toast('Contacts saved'); drawContacts(); } catch (e) { toast(e.message, 6000); } };
  view.append(
    h('div', { class: 'card' }, h('h2', {}, 'Back up photos and videos'),
      h('p', { class: 'muted' }, 'Pick the photos and videos on this device. Ones already copied (same name and size) are skipped, so you can run it again any time. Browsers can’t run in the background, so this is a button you press, not an automatic backup.'),
      h('p', {}, 'Save into ', dest), h('p', {}, h('label', {}, byMonth, ' Sort into a folder per month')),
      h('div', { class: 'bar' }, h('button', { class: 'primary', onclick: () => pick.click() }, 'Choose photos & videos'), h('button', { onclick: () => folder.click() }, 'Back up a whole folder (computer)'), pick, folder), out),
    h('div', { class: 'card' }, h('h2', {}, 'Contacts'),
      h('p', { class: 'muted' }, 'Browsers can’t read your address book directly. Export your contacts as a .vcf file from your Contacts app, then save it here. Restore by downloading the file and opening it on a phone.'),
      h('div', { class: 'bar' }, h('button', { class: 'primary', onclick: () => vcf.click() }, 'Save a contacts file (.vcf)'), vcf), cList));
  drawContacts();
  if (my !== gen) return;
}

// ---------------------------------------------------------------- Device
const STATUS_HELP = { connected: 'connected', connecting: 'trying to connect', failed: 'could not connect (wrong password or out of range?)', unknown: 'not connected', none: 'not connected' };
const TIMEOUTS = [[0, 'Never'], [15, '15 minutes'], [30, '30 minutes'], [60, '1 hour']]; // the choices the stock app offered
async function deviceView() {
  const my = ++gen; view.textContent = 'Reading the stick…';
  let st = null, space = null, err = '';
  try { st = await readSettings(); } catch (e) { err = e.message; }
  try { space = await readSpace(); } catch { /* optional */ }
  if (my !== gen) return; view.textContent = '';
  const tr = (rows) => h('table', { class: 'kv' }, rows.filter(([, v]) => v !== '' && v != null).map(([a, b]) => h('tr', {}, h('td', {}, a), h('td', {}, b))));
  if (space) {
    const used = space.total - space.free;
    view.append(h('div', { class: 'card' }, h('h2', {}, 'Storage'), h('div', { class: 'meter' }, h('i', { style: `width:${Math.max(1, Math.round((used / space.total) * 100))}%` })), h('p', {}, `${fmtSize(used)} used of ${fmtSize(space.total)} · ${fmtSize(space.free)} free`)));
  }
  view.append(batteryCard(st, my));
  view.append(diagCard());
  if (!st) { view.append(h('div', { class: 'card' }, h('h2', {}, 'Settings'), h('p', {}, 'This stick didn’t give up its settings (' + err + '). Everything else in Stick Manager still works.'))); return; }
  const d = describe(st);
  if (d.error && (d.error.description || d.error.file)) {
    view.append(h('div', { class: 'card' }, h('h2', {}, 'Last firmware error'), h('p', { class: 'muted' }, 'The stick keeps a note of its last internal crash. Useful if its Wi-Fi keeps dropping.'),
      tr([['What', d.error.description], ['Where', d.error.file && `${d.error.file}:${d.error.line}`], ['Firmware', d.error.version], ['Address / PC', [d.error.address, d.error.pc].filter(Boolean).map((x) => '0x' + x).join(' / ')], ['When', /^\d{9,11}$/.test(d.error.timestamp || '') ? new Date(+d.error.timestamp * 1000).toLocaleString() : d.error.timestamp]])));
  }
  const fw = d.firmware ? `${d.firmware}${d.firmwareCode ? ' (' + d.firmwareCode + ')' : ''}` : '';
  view.append(h('div', { class: 'card' }, h('h2', {}, 'This device'), tr([
    ['Model', [d.model, d.buildModel].filter(Boolean).join(' / ')], ['Wi-Fi name', d.ssid], ['Host name', d.host], ['MAC address', d.mac],
    ['Firmware', fw + (/2050/.test(fw) || /^4\.1\.0/.test(d.firmware) ? ' — the last version SanDisk released' : '')], ['Firmware waiting to install', d.pendingFirmware && d.pendingFirmware !== '0' ? d.pendingFirmware : ''],
    ['USB mode', d.usb],
    ['Own Wi-Fi security', d.wifiSecurity || 'none'], ['Web login', d.webAuth === 'all' ? `on, user \u201C${st.get('authowner') || 'owner'}\u201D (asked for through the home network only)` : d.webAuth ? 'off' : ''],
    ['Own Wi-Fi (access point)', d.apEnabled === 'false' ? 'off' : d.apEnabled ? 'on' : ''], ['Devices on its Wi-Fi', d.clients], ['Wi-Fi channel', d.channel],
    ['Power-save timer', d.timeout === '0' ? 'never' : d.timeout && d.timeout + ' min'],
    ['Home network', d.home.enabled ? `on, ${STATUS_HELP[d.home.status] || d.home.status || ''}${d.home.ssid ? ' (' + d.home.ssid + ')' : ''}${d.home.ip && d.home.ip !== '0.0.0.0' ? ' · ' + d.home.ip : ''}` : 'off'],
    ['Video bitrate limits', [d.bitrateWarn && 'warn ' + d.bitrateWarn, d.bitrateCritical && 'max ' + d.bitrateCritical].filter(Boolean).join(' · ')],
    ['Card', Object.entries(d.card).filter(([k]) => !/^(path|blocksize)$/.test(k)).map(([k, v]) => `${k}: ${/^(free|total)$/.test(k) && /^\d+$/.test(v) ? fmtSize(+v * (+d.card.blocksize || 1)) : v}`).join(' · ')],
    ['Firmware features', Object.entries(d.features).map(([k, v]) => `${k} v${v}`).join(' · ')],
  ])));
  view.append(homeCard(st), webLoginCard(d, st), settingsCard(d, st));
  view.append(h('details', { class: 'card' }, h('summary', {}, 'Everything the stick reported (raw)'), tr(Object.entries(st.values).map(([a, b]) => [a, /wpapsk|authhash/i.test(a) ? '[hidden]' : b]))));
}

// Battery: what the stick reports, refreshed every 10 seconds while this tab is open.
function batteryCard(st, my) {
  const big = h('div', { class: 'battbig' }), meter = h('div', { class: 'meter batt' }, h('i')), rows = h('p', { class: 'muted' }), when = h('p', { class: 'muted small' });
  const card = h('div', { class: 'card' }, h('h2', {}, 'Battery'), big, meter, rows, when,
    h('p', { class: 'muted small' }, 'The stick reports one of six levels (critical, low, medium, high, charging, fully charged) and its cell voltage. The percentage is my estimate from the voltage, so treat it as a guide. Over about 4.3 V it\u2019s reading the charger, not the battery.'));
  let last = 0;
  const show = (b, err) => {
    if (!b) { big.textContent = err ? 'Couldn\u2019t read the battery: ' + err.message : 'The stick didn\u2019t report a battery.'; return; }
    last = Date.now();
    big.textContent = b.charging ? '\u26A1 Charging' : b.charged ? '\u26A1 Fully charged (on power)' : `${b.label}${b.percent != null ? ` \u00B7 about ${b.percent}%` : ''}`;
    big.className = 'battbig' + (b.low ? ' low' : b.charging || b.charged ? ' power' : '');
    const level = b.charging || b.charged ? 100 : b.percent ?? { high: 85, med: 55, low: 20, critical: 5 }[b.status] ?? 50;
    meter.firstChild.style.width = Math.max(2, level) + '%'; meter.className = 'meter batt' + (b.low ? ' low' : '') + (b.charging ? ' charging' : '');
    rows.textContent = [`Stick says: ${b.status || 'unknown'}`, b.voltage && `${(b.voltage / 1000).toFixed(2)} V`, b.low && !b.charging ? 'Plug it in soon: the stick switches off when the battery is critical' : ''].filter(Boolean).join(' \u00B7 ');
  };
  const tickWhen = () => { when.textContent = last ? `Updated ${Math.round((Date.now() - last) / 1000)} s ago` : ''; };
  if (st) show(parseBattery(st.raw));
  const stop = watchBattery((b, e) => { if (my !== gen || !card.isConnected) { stop(); clearInterval(clock); return; } show(b, e); tickWhen(); }, { every: 10000 });
  const clock = setInterval(() => { if (my !== gen || !card.isConnected) { clearInterval(clock); return; } tickWhen(); }, 1000);
  return card;
}

function diagCard() {
  const out = h('p', { class: 'muted' });
  return h('div', { class: 'card' }, h('h2', {}, 'Diagnostics'),
    h('p', { class: 'muted' }, 'Saves everything the stick reports (settings, saved networks, headers) into one text file on the stick, with password hashes blanked out. Send it to whoever is helping you.'),
    h('div', { class: 'bar' }, h('button', { onclick: async () => {
      out.textContent = 'Collecting…';
      try { const text = await diagnostics(); const name = `diagnostics-${new Date().toISOString().slice(0, 19).replace(/[T:]/g, '-')}.txt`; await fs.write('/stickos/appdata/stick-manager/' + name, text, { type: 'text/plain' });
        const a = h('a', { href: URL.createObjectURL(new Blob([text], { type: 'text/plain' })), download: name }, 'Download it'); out.textContent = `Saved as /stickos/appdata/stick-manager/${name}. `; out.append(a);
      } catch (e) { out.textContent = 'Failed: ' + e.message; } } }, 'Collect diagnostics')), out);
}

// The web login: what the stick asks for when someone opens it through the home network (HTTP Digest).
function webLoginCard(d, st) {
  const on = d.webAuth === 'all';
  const user = h('input', { value: st.get('authowner') || 'owner', autocomplete: 'off', autocapitalize: 'off', style: 'max-width:12em' });
  const pw = h('input', { type: 'password', placeholder: 'Password', autocomplete: 'new-password' }), pw2 = h('input', { type: 'password', placeholder: 'Same again', autocomplete: 'new-password' });
  const apply = async (what, fn) => { if (!(await confirmBox(what, 'Apply'))) return; try { await fn(); toast('Saved. The stick may restart its Wi-Fi; reload this page in a moment.', 7000); } catch (e) { toast(e.message, 8000); } };
  return h('div', { class: 'card' }, h('h2', {}, 'Web login'),
    h('p', { class: 'muted' }, 'A user name and password the stick asks for when someone opens it through your home network, so other devices at home can\u2019t browse your files. It is never asked on the stick\u2019s own Wi-Fi, so you can always come back here and change it.'),
    h('p', {}, on ? `On, user \u201C${st.get('authowner') || 'owner'}\u201D.` : 'Off: anyone on your home network can open the stick once it has joined.'),
    h('p', { class: 'muted' }, 'Tip: it\u2019s plain HTTP, so treat this as a lock on the door rather than a safe, and use a password you don\u2019t use anywhere else. The stick stores only a hash of it, and that hash is tied to the stick\u2019s Wi-Fi name: renaming the Wi-Fi needs the web login password too.'),
    h('div', { class: 'bar' }, h('label', {}, 'User ', user), pw, pw2),
    h('div', { class: 'bar' },
      h('button', { class: 'primary', onclick: () => {
        if (!validWebUser(user.value)) return toast('User name: 1 to 32 letters, digits, dots, dashes or underscores.');
        if (!pw.value) return toast('Enter a password.'); if (pw.value !== pw2.value) return toast('The two passwords don\u2019t match.');
        if (pw.value.length < 8 && !confirm('That password is short. Use it anyway?')) return;
        apply(`${on ? 'Change' : 'Turn on'} the web login for user \u201C${user.value}\u201D?`, () => setWebLogin(st, user.value, pw.value));
      } }, on ? 'Change login' : 'Turn on'),
      on && h('button', { class: 'danger', onclick: () => apply('Turn the web login off? Anyone on your home network will be able to open the stick.', removeWebLogin) }, 'Turn off')));
}

function settingsCard(d, st) {
  const apply = async (what, warn, fn) => { if (!(await confirmBox(`${what}\n\n${warn}`, 'Apply'))) return; try { const r = await fn(); toast(r === 'ok' ? 'Done. If the Wi-Fi restarts, reconnect and reload this page.' : 'The stick answered: ' + r, 6000); } catch (e) { toast(e.message, 6000); } };
  const ssid = h('input', { value: d.ssid, maxLength: 32 });
  const secured = (d.wifiSecurity && d.wifiSecurity !== 'none') || d.webAuth === 'all';
  const renamePw = h('input', { type: 'password', placeholder: 'Current Wi-Fi password', autocomplete: 'current-password' });
  const tmo = h('select', {}, TIMEOUTS.map(([v, t]) => h('option', { value: v, selected: String(v) === d.timeout }, t)));
  const ch = h('select', {}, Array.from({ length: 11 }, (_, i) => h('option', { value: i + 1, selected: String(i + 1) === d.channel }, 'Channel ' + (i + 1))));
  const pw = h('input', { type: 'password', placeholder: 'New Wi-Fi password', autocomplete: 'new-password' }), pw2 = h('input', { type: 'password', placeholder: 'Same again', autocomplete: 'new-password' });
  const ap = h('input', { type: 'checkbox', checked: d.apEnabled !== 'false' });
  const homeOk = d.home.status === 'connected' && d.home.ip && d.home.ip !== '0.0.0.0';
  return h('div', { class: 'card' }, h('h2', {}, 'Stick settings'),
    h('p', { class: 'muted' }, 'The same settings the old app had. Most make the stick restart its Wi-Fi, so this page drops for 10–30 seconds; reload it after.'),
    h('h3', { class: 'month' }, 'Wi-Fi name'),
    secured && h('p', { class: 'muted' }, 'The stick\u2019s Wi-Fi key and web login are both tied to its name, so renaming needs the current password to carry them over.'),
    h('div', { class: 'bar' }, ssid, secured && renamePw, h('button', { onclick: () => { const n = ssid.value.trim(); if (!n) return toast('Enter a name.'); apply(`Rename the stick\u2019s Wi-Fi to \u201C${n}\u201D?`, 'Your phone will need to join the new name.', () => setWifiName(st, n, renamePw.value)); } }, 'Change')),
    h('h3', { class: 'month' }, 'Power-save timer'), h('p', { class: 'muted' }, 'How long the stick waits with nobody connected before switching off. "Never" drains the battery but keeps it reachable on the home network.'),
    h('div', { class: 'bar' }, tmo, h('button', { onclick: () => apply(`Set the power-save timer to ${tmo.selectedOptions[0].text}?`, 'Takes effect after the Wi-Fi restarts.', () => setPowerSave(tmo.value)) }, 'Change')),
    h('h3', { class: 'month' }, 'Wi-Fi channel'), h('p', { class: 'muted' }, 'Pick 1, 6 or 11 if a neighbour’s network is slowing it down. While it’s on your home network it probably has to use your router’s channel, since it has one radio.'),
    h('div', { class: 'bar' }, ch, h('button', { onclick: () => apply(`Switch the stick’s Wi-Fi to channel ${ch.value}?`, 'Wi-Fi restarts.', () => setChannel(ch.value)) }, 'Change')),
    h('h3', { class: 'month' }, 'Wi-Fi password'), h('p', { class: 'muted' }, `Right now: ${d.wifiSecurity && d.wifiSecurity !== 'none' ? d.wifiSecurity.toUpperCase() + ' password set' : 'open, anyone nearby can join'}. 8 to 63 characters. Write it down: I don’t know of a reset that clears it.`),
    h('div', { class: 'bar' }, pw, pw2, h('button', { onclick: () => {
      if (!validWpaPassphrase(pw.value)) return toast('The password must be 8 to 63 characters: letters, digits, symbols or spaces.'); if (pw.value !== pw2.value) return toast('The two passwords don\u2019t match.');
      apply('Set this password on the stick\u2019s Wi-Fi?', 'Every phone has to rejoin with the new password.', () => setWifiPassword(st, pw.value)); } }, 'Set password'),
      d.wifiSecurity && d.wifiSecurity !== 'none' && h('button', { class: 'danger', onclick: () => apply('Remove the Wi-Fi password?', 'Anyone in range will be able to join the stick and read the card.', removeWifiPassword) }, 'Remove password')),
    h('h3', { class: 'month' }, 'Own Wi-Fi (access point)'),
    h('p', { class: 'muted' }, homeOk ? `Turning this off leaves the stick reachable only through your home network (${d.home.ip}). I don’t know whether it turns its own Wi-Fi back on by itself if that network disappears, so only do this once home Wi-Fi has been reliable for a while.` : 'Only available while the stick is connected to your home network, so you can’t lock yourself out.'),
    h('div', { class: 'bar' }, h('label', {}, ap, ' Stick broadcasts its own Wi-Fi'), h('button', { disabled: !homeOk, onclick: () => apply(ap.checked ? 'Turn the stick’s own Wi-Fi on?' : 'Turn the stick’s own Wi-Fi off?', ap.checked ? '' : `From now on open http://${d.home.ip}/myconnect/stickos/launcher.html on your home network.`, () => setAp(ap.checked)) }, 'Apply')));
}

// Home Wi-Fi: let the stick join your router, so the whole family can reach it any time (the old app called it pass-through).
function homeCard(st) {
  const hs = homeState(st); const box = h('div', { class: 'card' }); const out = h('div'); const saved = h('div'); const scanBox = h('div');
  const msg = (t) => { out.textContent = t; };
  const stateText = () => (hs.status === 'connected' ? `Connected to your router${hs.ssid ? ' “' + hs.ssid + '”' : ''}. Address: ${hs.ip || 'unknown'}` : hs.status ? `Status: ${hs.status}` : 'Not connected to a router.');
  const ssid = h('input', { placeholder: 'Network name (SSID)' }), pw = h('input', { type: 'password', placeholder: 'Password', autocomplete: 'off' });
  const sec = h('select', {}, [['wpa', 'WPA / WPA2'], ['wep', 'WEP'], ['none', 'Open (no password)']].map(([v, t]) => h('option', { value: v }, t)));
  const useHome = h('input', { type: 'checkbox', checked: hs.enabled, onchange: async () => { try { await setSidelink(useHome.checked); msg(useHome.checked ? 'Home Wi-Fi turned on.' : 'Home Wi-Fi turned off.'); } catch (e) { useHome.checked = !useHome.checked; msg(e.message); } } });
  const host = st.get('hostname'); const hostTip = host ? `, or try http://${host}/ (computers usually find it by that name)` : '';
  async function waitConnected(name) {
    for (let i = 0; i < 25; i++) {
      await sleep(2500); let s2; try { s2 = homeState(await readSettings()); } catch { msg('Waiting for the stick (its Wi-Fi may be restarting)…'); continue; }
      let savedNow = []; try { savedNow = (await savedNetworks()) || []; } catch { /* busy */ }
      if (s2.status !== 'connected' && savedNow.some((n) => n.name === name && n.connected)) s2.status = 'connected';
      if (s2.status === 'connected') { Object.assign(hs, s2); msg(s2.ip ? `Connected to \u201C${name}\u201D. The stick\u2019s address on your home network is ${s2.ip}. Open http://${s2.ip}/myconnect/stickos/launcher.html from any device on that network${hostTip}.` : `Connected to \u201C${name}\u201D. Its address on the home network shows up in your router${hostTip}.`); return; }
      if (s2.status === 'failed') { msg('The stick couldn’t join that network. Check the password and that the router is in range.'); return; }
      msg(`Connecting to “${name}”… (${s2.status || 'working'})`);
    }
    msg('Still not connected after a minute. Check the password, or try again closer to the router.');
  }
  async function connect(name) { try { await connectNetwork(name); msg(`Connecting to “${name}”…`); await waitConnected(name); } catch (e) { msg('Connect failed: ' + e.message); } }
  async function drawSaved() {
    saved.textContent = 'Loading…'; let l = null; try { l = await savedNetworks(); } catch (e) { saved.textContent = 'Could not read saved networks: ' + e.message; return; }
    saved.textContent = ''; if (l === null) { saved.append(h('p', { class: 'muted' }, 'The stick is busy; try again in a moment.')); return; }
    if (!l.length) saved.append(h('p', { class: 'muted' }, 'No saved networks yet.'));
    for (const n of l) saved.append(h('div', { class: 'row' }, h('span', { class: 'ic' }, '📶'), h('span', { class: 'nm' }, h('b', {}, n.name), h('small', {}, n.connected ? 'Connected' : n.security)),
      h('button', { onclick: () => connect(n.name) }, 'Connect'),
      h('button', { class: 'danger', onclick: async () => { if (await confirmBox(`Forget “${n.name}”?`, 'Forget')) { try { await removeNetwork(n.name); drawSaved(); } catch (e) { msg(e.message); } } } }, 'Forget')));
  }
  const scanBtn = h('button', { onclick: async () => {
    scanBtn.disabled = true; scanBox.textContent = 'Looking for networks… (about 10 seconds)';
    try { const nets = await scanNetworks(); scanBox.textContent = ''; if (!nets.length) scanBox.append(h('p', { class: 'muted' }, 'No networks found. Try again.'));
      for (const n of nets) scanBox.append(h('div', { class: 'row', onclick: () => { ssid.value = n.name; sec.value = n.security.startsWith('wpa') ? 'wpa' : n.security === 'wep' ? 'wep' : 'none'; pw.focus(); } }, h('span', { class: 'ic' }, '📶'), h('span', { class: 'nm' }, h('b', {}, n.name), h('small', {}, `${n.security}${n.rssi != null ? ' · ' + n.rssi + ' dBm' : ''}`))));
    } catch (e) { scanBox.textContent = 'Scan failed: ' + e.message; } scanBtn.disabled = false; } }, 'Scan for networks');
  box.append(h('h2', {}, 'Home Wi-Fi'),
    h('p', { class: 'muted' }, 'Lets the stick join your home router, so you and your family can use it from any device at home without switching Wi-Fi. The stick keeps its own Wi-Fi too, so you can always get back in.'),
    h('p', {}, stateText()), h('p', {}, h('label', {}, useHome, ' Use home Wi-Fi')),
    h('h3', { class: 'month' }, 'Saved networks'), saved,
    h('h3', { class: 'month' }, 'Add a network'), h('div', { class: 'bar' }, scanBtn), scanBox,
    h('div', { class: 'bar' }, ssid, sec, pw),
    h('div', { class: 'bar' }, h('button', { class: 'primary', onclick: async () => {
      const name = ssid.value.trim(); if (!name) return msg('Enter the network name first.');
      if (sec.value !== 'none' && !pw.value) return msg('Enter the Wi-Fi password.');
      try { msg('Saving…'); await saveNetwork(name, sec.value, pw.value); await setSidelink(true); useHome.checked = true; pw.value = ''; await drawSaved(); await connect(name); } catch (e) { msg('Could not save: ' + e.message + (e.status === 'bad' ? '. Check the password, and that the network is 2.4 GHz with WPA2 or WPA2/WPA3 mixed: the stick can\u2019t join 5 GHz-only or WPA3-only networks.' : '')); } } }, 'Save and connect')), out);
  drawSaved(); return box;
}

// ---------------------------------------------------------------- tabs
function show(tab) {
  S.tab = tab; store.set('tab', tab); remember();
  for (const b of $('tabs').children) b.classList.toggle('on', b.dataset.tab === tab);
  ({ files: filesView, photos: () => mediaView('image'), videos: () => mediaView('video'), music: musicView, backup: backupView, device: deviceView })[tab]();
}
for (const [id, label] of TABS) $('tabs').append(h('button', { dataset: { tab: id }, onclick: () => show(id) }, label));
// #<tab> or #files:<folder> in the address, so a refresh comes back to the same place (location.replace: no extra Back steps)
function remember() { const h = '#' + S.tab + (S.tab === 'files' && S.cwd !== '/' ? ':' + encodeURIComponent(S.cwd) : ''); if (location.hash !== h) location.replace(h); }
{ const [t, dir] = decodeURIComponent(location.hash.slice(1)).split(/:(.*)/s);
  if (t === 'files' && dir) S.cwd = dir;
  show(TABS.some(([x]) => x === t) ? t : store.get('tab', 'files')); }
