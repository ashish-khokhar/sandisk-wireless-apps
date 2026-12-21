import { StickFS, join } from '/myconnect/stickos/sdk/stick.js';
import { installPackage, uninstallApp, loadRegistry, migrateLegacy, verifyAndRepair, sha256Hex, cmpVer, APPS_DIR } from '/myconnect/stickos/sdk/installer.js';
import { unzipSync } from '/myconnect/stickos/lib/fflate.js';
import { watchBattery, batteryShort } from './sdk/battery.js';

window.__stickosOk = true;
const CORE_VERSION = typeof __CORE_VERSION__ === 'undefined' ? '0.0.0' : __CORE_VERSION__;
// Where updates and new apps come from. It's a JSON file in the GitHub repo (raw.githubusercontent.com sends CORS headers).
const DEFAULT_CATALOG = 'https://raw.githubusercontent.com/ashish-khokhar/sandisk-wireless-apps/main/dist/catalog.json';
const $ = (id) => document.getElementById(id);
const fs = new StickFS();
let reg = { apps: [] };
// Inside the StickOS phone app the built-in apps come from the app itself (signed, can't be tampered with on the
// network); the app also owns updates and the connection. window.StickNative is how it talks to us.
const NATIVE = window.StickNative || null;
const native = (name, ...a) => { try { return JSON.parse(NATIVE[name](...a)); } catch { return null; } };

const store = {
  get: (k) => { try { return localStorage.getItem(k); } catch { return null; } },
  set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* private mode etc. */ } },
};

function say(text, kind = '') { const m = $('msg'); m.textContent = text; m.className = kind; }

async function refresh() {
  if (NATIVE) {
    const info = native('appInfo') || { apps: [] }; const st = native('getState') || {};
    let fromStick = [];
    if (st.allowThirdParty) { try { fromStick = (await loadRegistry(fs)).apps.filter((a) => !info.apps.some((t) => t.id === a.id)).map((a) => ({ ...a, untrusted: true })); } catch { /* stick unreachable */ } }
    reg = { apps: [...info.apps, ...fromStick] };
  } else try { if (new URLSearchParams(location.search).has('migrate')) { const m = await migrateLegacy(fs); say(m.length ? `Moved ${m.length} old folder(s) into /stickos.` : 'Nothing to move.'); } reg = await loadRegistry(fs); } catch (e) { say('Cannot read the app list: ' + e.message, 'err'); }
  const grid = $('grid');
  grid.textContent = '';
  for (const a of reg.apps) {
    const t = document.createElement('div');
    t.className = 'tile'; t.setAttribute('role', 'listitem'); t.tabIndex = 0;
    const icon = a.icon ? (() => { const i = document.createElement('img'); i.alt = ''; i.dataset.src = `/myconnect${APPS_DIR}/${a.id}/${a.icon}`; return i; })()
      : Object.assign(document.createElement('div'), { className: 'ph', textContent: a.name[0].toUpperCase() });
    const n = Object.assign(document.createElement('span'), { className: 'n', textContent: a.name + (a.untrusted ? ' \u26A0' : '') });
    if (a.untrusted) t.title = 'Installed on the stick, not verified by the app';
    const more = Object.assign(document.createElement('button'), { className: 'more', textContent: '\u22EF', title: 'Details' });
    more.onclick = (e) => { e.stopPropagation(); showApp(a); };
    t.append(icon, n, more);
    t.onclick = () => openApp(a);
    t.onkeydown = (e) => { if (e.key === 'Enter') openApp(a); };
    grid.append(t);
  }
  $('empty').hidden = reg.apps.length > 0;
  loadIcons([...grid.querySelectorAll('img[data-src]')]).then(space); // one request at a time: the stick is easily overwhelmed
}

function loadIcons(imgs) {
  return imgs.reduce((p, img) => p.then(() => new Promise((res) => { img.onload = img.onerror = () => res(); img.src = img.dataset.src; })), Promise.resolve());
}

// Battery in the top bar, refreshed every 15 seconds while the launcher is on screen (it stays on screen around apps too).
function showBattery(b) {
  const el = $('batt'); if (!el) return;
  if (!b) { el.hidden = true; return; }
  const level = b.charging || b.charged ? 100 : b.percent ?? { high: 85, med: 55, low: 20, critical: 5 }[b.status] ?? 50;
  el.hidden = false; el.className = b.low ? 'low' : b.charging || b.charged ? 'power' : '';
  el.textContent = '';
  const icon = document.createElement('i'); const fill = document.createElement('b'); fill.style.width = `calc(${Math.max(4, level)}% - 2px)`; icon.append(fill);
  el.append(icon, (b.charging ? '\u26A1 ' : '') + batteryShort(b));
  el.title = `Stick battery: ${b.label}${b.percent != null ? `, about ${b.percent}%` : ''}${b.voltage ? ` (${(b.voltage / 1000).toFixed(2)} V)` : ''}`;
}
watchBattery((b) => showBattery(b), { every: 15000 });

async function space() {
  try {
    const r = await fetch('/myconnect/', { cache: 'no-store' });
    const m = (await r.text()).match(/id="spaceStatus" free="(\d+)" total="(\d+)" block="(\d+)"/);
    if (m) { const f = (+m[1] * +m[3]) / 1e9, t = (+m[2] * +m[3]) / 1e9; $('space').textContent = `${f.toFixed(0)} of ${t.toFixed(0)} GB free`; }
  } catch { /* cosmetic */ }
}

// The open app lives in the address (#app=<id>&at=<where inside it>), so a refresh, a bookmark or a shared link
// reopens the same app at the same spot instead of dropping back to the app list.
const appFromHash = () => { const q = new URLSearchParams(location.hash.slice(1)); return { id: q.get('app'), at: q.get('at') || '' }; };
let openId = null, firstEntry = false;
// Change the frame's page without adding a history step (setting .src would add one, which breaks Back/Forward).
function goFrame(url) { const f = $('frame'); try { f.contentWindow.location.replace(url); } catch { f.src = url; } }
function setHash(id, at, push) {
  const h = id ? '#' + new URLSearchParams(at ? { app: id, at } : { app: id }) : location.pathname + location.search;
  push ? history.pushState({ app: id }, '', h) : history.replaceState({ app: id }, '', h);
}
function openApp(a, { push = true, at = '' } = {}) {
  $('home').hidden = true; $('frame').hidden = false; $('back').hidden = false; $('menuBtn').hidden = true;
  $('title').textContent = a.name;
  const base = `/myconnect${APPS_DIR}/${a.id}/`;
  // only reopen spots inside this app's own folder
  const inner = at && !/^[a-z]+:|^\/\/|\.\./i.test(at) ? at : a.entry;
  openId = a.id;
  goFrame(base + inner);
  setHash(a.id, at, push);
  firstEntry = !push;
}
// keep #at= in step with where the app is (its page and its own #hash), e.g. Drive's current tab
$('frame').addEventListener('load', () => {
  let w; try { w = $('frame').contentWindow; void w.location.href; } catch { return; }
  const track = () => {
    if (!openId) return;
    const base = `/myconnect${APPS_DIR}/${openId}/`;
    const l = w.location; if (!l.pathname.startsWith(base)) return;
    const at = l.pathname.slice(base.length) + l.search + l.hash;
    if (at !== appFromHash().at) setHash(openId, at, false);
  };
  track(); w.addEventListener('hashchange', track); w.addEventListener('popstate', track);
});
function closeApp() {
  openId = null;
  goFrame('about:blank'); $('frame').hidden = true; $('home').hidden = false; $('back').hidden = true; $('menuBtn').hidden = false;
  $('title').textContent = 'StickOS';
}
$('back').onclick = () => {
  // opened straight from the address (refresh or bookmark): there's no list page behind us in history
  if (firstEntry) { firstEntry = false; setHash(null, '', false); closeApp(); } else history.back();
};
addEventListener('popstate', () => {
  const { id, at } = appFromHash(); const a = id && findApp(id);
  if (a) { if (openId !== id) openApp(a, { push: false, at }); firstEntry = false; } else if (!$('frame').hidden) closeApp();
});
// links to an app that has since been replaced (e.g. #app=drive) open its successor
const findApp = (id) => reg.apps.find((x) => x.id === id) || reg.apps.find((x) => (x.replaces || []).includes(id));
function reopenFromHash() {
  const { id, at } = appFromHash(); if (!id) return;
  // links to an app that has since been replaced (e.g. #app=drive) open its successor
  const a = findApp(id);
  if (a) openApp(a, { push: false, at }); else setHash(null, '', false);
}

// --- app details / uninstall -------------------------------------------
let current = null;
function showApp(a) {
  current = a;
  $('adUninstall').hidden = !!(NATIVE && !a.untrusted);
  $('adName').textContent = `${a.name} ${a.version}`;
  $('adInfo').textContent = (a.description || '') + (a.permissions?.length ? `  Declares: ${a.permissions.join(', ')}` : '');
  if (NATIVE && !a.untrusted) $('adInfo').textContent += '  Built into the StickOS app; it updates from Settings \u2192 Updates.';
  $('adData').parentElement.hidden = !!(NATIVE && !a.untrusted);
  $('adData').checked = false;
  $('appDlg').showModal();
}
$('adUninstall').onclick = async () => {
  if (!current || !confirm(`Uninstall ${current.name}?`)) return;
  try { await uninstallApp(fs, current.id, { keepData: !$('adData').checked }); } catch (e) { alert(e.message); }
  $('appDlg').close(); refresh();
};

// --- install ------------------------------------------------------------
$('menuBtn').onclick = () => { say(''); $('progress').hidden = true; $('installDlg').showModal(); if (!$('catList').children.length) $('catLoad').click(); };
$('drop').onclick = () => $('pkgInput').click();
['dragover', 'dragenter'].forEach((ev) => $('drop').addEventListener(ev, (e) => { e.preventDefault(); $('drop').classList.add('over'); }));
['dragleave', 'drop'].forEach((ev) => $('drop').addEventListener(ev, (e) => { e.preventDefault(); $('drop').classList.remove('over'); }));
$('drop').addEventListener('drop', (e) => { const f = e.dataTransfer.files[0]; if (f) installFile(f); });
$('pkgInput').onchange = (e) => { const f = e.target.files[0]; if (f) installFile(f); e.target.value = ''; };

async function runInstall(bytes) {
  $('progress').hidden = false;
  try {
    const r = await installPackage(fs, bytes, {
      unzipSync,
      onProgress: (d, t, l) => { $('bar2').max = t; $('bar2').value = d; $('plabel').textContent = `${d}/${t} ${l}`; },
    });
    say(`${r.upgraded ? 'Upgraded' : 'Installed'} ${r.manifest.name} ${r.manifest.version}` + (r.removed?.length ? ` and removed ${r.removed.join(', ')}, which it replaces` : ''), 'ok');
    await refresh();
  } catch (e) { say(e.message, 'err'); }
  $('progress').hidden = true;
}
async function installFile(file) { say('Reading ' + file.name + '\u2026'); await runInstall(new Uint8Array(await file.arrayBuffer())); }

// --- catalog (optional; needs internet via the stick's pass-through) ------
$('catUrl').value = store.get('stickos.catalog') || DEFAULT_CATALOG;
$('catLoad').onclick = async () => {
  const url = $('catUrl').value.trim(); if (!url) return;
  store.set('stickos.catalog', url);
  const ul = $('catList'); ul.textContent = ''; say('Loading catalog\u2026');
  try {
    const cat = await (await fetch(url, { cache: 'no-store' })).json();
    const base = new URL(url, location.href);
    for (const a of cat.apps || []) {
      const have = reg.apps.find((x) => x.id === a.id);
      const li = document.createElement('li');
      const d = document.createElement('div');
      d.innerHTML = '<b></b><small></small>'; d.firstChild.textContent = `${a.name} ${a.version}`; d.lastChild.textContent = a.description || '';
      const b = document.createElement('button');
      const replaces = !have && (a.replaces || []).some((id) => reg.apps.some((x) => x.id === id));
      b.textContent = replaces ? 'Install (replaces old app)' : !have ? 'Install' : cmpVer(a.version, have.version) > 0 ? 'Update' : 'Reinstall';
      b.type = 'button';
      b.onclick = async () => {
        say('Downloading\u2026');
        try {
          const bytes = new Uint8Array(await (await fetch(new URL(a.file, base))).arrayBuffer());
          const h = await sha256Hex(bytes);
          if (a.sha256 && h !== a.sha256) throw new Error('Checksum mismatch, refusing to install');
          await runInstall(bytes);
        } catch (e) { say(e.message, 'err'); }
      };
      li.append(d, b); ul.append(li);
    }
    say(`${(cat.apps || []).length} app(s) in catalog`);
  } catch (e) { say('Could not load catalog: ' + e.message, 'err'); }
};

// --- updates: check the catalog now and then, offer to update the apps and the launcher itself ----------------
// raw.githubusercontent.com first; jsDelivr mirrors the same repo if raw is blocked (it may lag a few hours behind)
const MIRROR = (u) => u.replace(/^https:\/\/raw\.githubusercontent\.com\/([^/]+)\/([^/]+)\/([^/]+)\//, 'https://cdn.jsdelivr.net/gh/$1/$2@$3/');
async function fetchCatalog() {
  const url = store.get('stickos.catalog') || DEFAULT_CATALOG;
  let lastErr;
  for (const u of [...new Set([url, MIRROR(url)])]) {
    const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 8000);
    try {
      const r = await fetch(u + (u.includes('?') ? '&' : '?') + 't=' + Date.now(), { cache: 'no-store', signal: ctl.signal });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return { cat: await r.json(), base: new URL(u, location.href) };
    } catch (e) { lastErr = e.name === 'AbortError' ? new Error('no answer (no internet?)') : e; } finally { clearTimeout(t); }
  }
  throw lastErr;
}
/** After replacing files, make the browser drop its saved copies, or it keeps running the old version. */
async function refreshCaches(paths) {
  for (const p of paths) { try { await fetch(fs.url(p), { cache: 'reload' }); } catch { /* best effort */ } }
}
/** Install a StickOS core zip (launcher + SDK) from the catalog or from a file, then reload. */
async function applyCore(zipBytes, say2) {
  const files = unzipSync(zipBytes);
  const names = Object.keys(files).filter((n) => !n.endsWith('/'));
  if (!names.includes('stickos/launcher.html') || !names.includes('stickos/launcher.js')) throw new Error('that is not a StickOS update (no stickos/launcher.html inside)');
  const items = names.map((n) => ({ path: '/' + n, bytes: files[n] }));
  say2('Checking the stick takes changes…'); await fs.checkWritable('/stickos');
  let i = 0;
  for (const it of items) { say2(`Updating StickOS: ${++i}/${items.length} ${it.path.split('/').pop()}`); await fs.writeAtomic(it.path, it.bytes); }
  say2('Checking the files…'); await verifyAndRepair(fs, items);
  say2('Done. Reloading…'); await refreshCaches(items.map((x) => x.path));
  store.set('stickos.lastCheck', '0');
  location.reload();
}
async function download(entry, base) {
  const bytes = new Uint8Array(await (await fetch(new URL(entry.file, base), { cache: 'no-store' })).arrayBuffer());
  if (entry.sha256 && (await sha256Hex(bytes)) !== entry.sha256) throw new Error(entry.file + ': checksum mismatch, refusing to install');
  return bytes;
}
async function checkUpdates(manual) {
  const box = $('updates');
  if (!manual && Date.now() - (+store.get('stickos.lastCheck') || 0) < 3600e3) return; // at most hourly
  if (manual) { box.hidden = false; box.textContent = 'Checking for updates\u2026'; }
  let got; try { got = await fetchCatalog(); } catch (e) { if (manual) { box.textContent = `Could not reach the catalog: ${e.message}. Your phone needs internet: use the stick over your home Wi-Fi, or turn on its pass-through. Without internet, use + Install \u2192 Update StickOS \u2192 Update from a file.`; } return; }
  store.set('stickos.lastCheck', String(Date.now()));
  const { cat, base } = got;
  const installed = (id) => reg.apps.find((x) => x.id === id);
  // an app that replaces an installed one (e.g. Stick Manager replacing Drive) counts as an update of it
  const replacing = (a) => !installed(a.id) && (a.replaces || []).map(installed).filter(Boolean);
  const upd = (cat.apps || []).filter((a) => { const h = installed(a.id); return (h && cmpVer(a.version, h.version) > 0) || replacing(a).length; });
  const fresh = (cat.apps || []).filter((a) => !installed(a.id) && !replacing(a).length);
  const coreNew = cat.core && cmpVer(cat.core.version, CORE_VERSION) > 0;
  box.textContent = '';
  if (!upd.length && !coreNew && !fresh.length) { if (manual) { box.hidden = false; box.textContent = 'Everything is up to date (StickOS ' + CORE_VERSION + ').'; } else box.hidden = true; return; }
  box.hidden = false;
  const parts = [];
  if (upd.length || coreNew) parts.push('Updates: ' + [...upd.map((a) => { const r = replacing(a); return `${a.name} ${a.version}` + (r && r.length ? ` (replaces the old \u201C${r.map((x) => x.id).join('\u201D, \u201C')}\u201D app)` : ''); }), ...(coreNew ? ['StickOS ' + cat.core.version] : [])].join(', '));
  if (fresh.length) parts.push('New: ' + fresh.map((a) => a.name).join(', '));
  const msg = Object.assign(document.createElement('span'), { textContent: parts.join('. ') });
  box.append(msg);
  if (upd.length || coreNew) {
    const go = Object.assign(document.createElement('button'), { textContent: 'Update all', id: 'updAll' });
    go.onclick = async () => {
      go.disabled = true;
      try {
        for (const a of upd) { msg.textContent = `Updating ${a.name}\u2026`; const r = await installPackage(fs, await download(a, base), { unzipSync }); await refreshCaches((r.expected || []).map((x) => x.path)); if (r.removed?.length) store.set('stickos.lastCheck', '0'); }
        if (coreNew) {
          msg.textContent = 'Downloading StickOS\u2026';
          await applyCore(await download(cat.core, base), (t) => { msg.textContent = t; }); return;
        }
        store.set('stickos.lastCheck', '0'); await refresh(); await checkUpdates(true);
      } catch (e) { msg.textContent = 'Update failed: ' + e.message; go.disabled = false; }
    };
    box.append(go);
  }
  if (fresh.length) box.append(Object.assign(document.createElement('button'), { textContent: 'Browse new apps', onclick: () => $('menuBtn').click() }));
}
$('checkNow').onclick = () => { $('installDlg').close(); checkUpdates(true); };
$('updBtn').onclick = () => checkUpdates(true);
$('coreVer').textContent = CORE_VERSION;
$('coreInput').onchange = async () => {
  const f = $('coreInput').files[0]; if (!f) return;
  $('progress').hidden = false;
  try { await applyCore(new Uint8Array(await f.arrayBuffer()), (t) => say(t)); } catch (e) { say('StickOS update failed: ' + e.message, 'err'); }
  $('coreInput').value = '';
};
$('repairCore').onclick = async () => {
  say('Fetching StickOS from the catalog\u2026');
  try { const { cat, base } = await fetchCatalog(); if (!cat.core) throw new Error('the catalog has no StickOS entry'); await applyCore(await download(cat.core, base), (t) => say(t)); }
  catch (e) { say('Reinstall failed: ' + e.message, 'err'); }
};

if (NATIVE) {
  // The app handles updates and the connection: the + Install and refresh buttons open its settings instead.
  const toSettings = () => { try { sessionStorage.setItem('stickos.return', location.href); } catch { /* ignore */ } location.assign('/_app/index.html#settings'); };
  $('menuBtn').textContent = 'Settings'; $('menuBtn').onclick = toSettings; $('updBtn').hidden = true;
  // stick lost while using an app: go to the reconnect screen, and come back to the same place afterwards
  window.__stickEvent = (name, data) => {
    if (name === 'state' && data && data.phase !== 'connected') { try { sessionStorage.setItem('stickos.return', location.href); } catch { /* ignore */ } location.replace('/_app/index.html'); }
  };
  const st = native('getState');
  if (st && st.phase !== 'connected') window.__stickEvent('state', st);
  refresh().then(reopenFromHash);
} else refresh().then(() => { reopenFromHash(); setTimeout(() => checkUpdates(false), 1500); });
