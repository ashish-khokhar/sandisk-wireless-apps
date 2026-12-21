import { StickFS, join } from '/myconnect/stickos/sdk/stick.js';
import { installPackage, uninstallApp, loadRegistry, migrateLegacy, sha256Hex, cmpVer, APPS_DIR } from '/myconnect/stickos/sdk/installer.js';
import { unzipSync } from '/myconnect/stickos/lib/fflate.js';

window.__stickosOk = true;
const $ = (id) => document.getElementById(id);
const fs = new StickFS();
let reg = { apps: [] };

const store = {
  get: (k) => { try { return localStorage.getItem(k); } catch { return null; } },
  set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* private mode etc. */ } },
};

function say(text, kind = '') { const m = $('msg'); m.textContent = text; m.className = kind; }

async function refresh() {
  try { if (new URLSearchParams(location.search).has('migrate')) { const m = await migrateLegacy(fs); say(m.length ? `Moved ${m.length} old folder(s) into /stickos.` : 'Nothing to move.'); } reg = await loadRegistry(fs); } catch (e) { say('Cannot read the app list: ' + e.message, 'err'); }
  const grid = $('grid');
  grid.textContent = '';
  for (const a of reg.apps) {
    const t = document.createElement('div');
    t.className = 'tile'; t.setAttribute('role', 'listitem'); t.tabIndex = 0;
    const icon = a.icon ? (() => { const i = document.createElement('img'); i.alt = ''; i.dataset.src = `/myconnect${APPS_DIR}/${a.id}/${a.icon}`; return i; })()
      : Object.assign(document.createElement('div'), { className: 'ph', textContent: a.name[0].toUpperCase() });
    const n = Object.assign(document.createElement('span'), { className: 'n', textContent: a.name });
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

async function space() {
  try {
    const r = await fetch('/myconnect/', { cache: 'no-store' });
    const m = (await r.text()).match(/id="spaceStatus" free="(\d+)" total="(\d+)" block="(\d+)"/);
    if (m) { const f = (+m[1] * +m[3]) / 1e9, t = (+m[2] * +m[3]) / 1e9; $('space').textContent = `${f.toFixed(0)} of ${t.toFixed(0)} GB free`; }
  } catch { /* cosmetic */ }
}

function openApp(a) {
  $('home').hidden = true; $('frame').hidden = false; $('back').hidden = false; $('menuBtn').hidden = true;
  $('title').textContent = a.name;
  $('frame').src = `/myconnect${APPS_DIR}/${a.id}/${a.entry}`;
  history.pushState({ app: a.id }, '');
}
function closeApp() {
  $('frame').src = 'about:blank'; $('frame').hidden = true; $('home').hidden = false; $('back').hidden = true; $('menuBtn').hidden = false;
  $('title').textContent = 'StickOS';
}
$('back').onclick = () => history.back();
addEventListener('popstate', () => { if (!$('frame').hidden) closeApp(); });

// --- app details / uninstall -------------------------------------------
let current = null;
function showApp(a) {
  current = a;
  $('adName').textContent = `${a.name} ${a.version}`;
  $('adInfo').textContent = (a.description || '') + (a.permissions?.length ? `  Declares: ${a.permissions.join(', ')}` : '');
  $('adData').checked = false;
  $('appDlg').showModal();
}
$('adUninstall').onclick = async () => {
  if (!current || !confirm(`Uninstall ${current.name}?`)) return;
  try { await uninstallApp(fs, current.id, { keepData: !$('adData').checked }); } catch (e) { alert(e.message); }
  $('appDlg').close(); refresh();
};

// --- install ------------------------------------------------------------
$('menuBtn').onclick = () => { say(''); $('progress').hidden = true; $('installDlg').showModal(); };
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
    say(`${r.upgraded ? 'Upgraded' : 'Installed'} ${r.manifest.name} ${r.manifest.version}`, 'ok');
    await refresh();
  } catch (e) { say(e.message, 'err'); }
  $('progress').hidden = true;
}
async function installFile(file) { say('Reading ' + file.name + '\u2026'); await runInstall(new Uint8Array(await file.arrayBuffer())); }

// --- catalog (optional; needs internet via the stick's pass-through) ------
$('catUrl').value = store.get('stickos.catalog') || '';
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
      b.textContent = !have ? 'Install' : cmpVer(a.version, have.version) > 0 ? 'Update' : 'Reinstall';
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

refresh();
