// StickOS app: the screens around the launcher. Finding the stick, joining its Wi-Fi, settings and updates.
// Talks to the native side through window.StickNative; the native side answers with window.__stickEvent(name, data).
'use strict';
(function () {
  const N = window.StickNative;
  const $ = (id) => document.getElementById(id);
  const view = $('view');
  const LAUNCHER = '/myconnect/stickos/launcher.html';
  let S = null;          // latest connection state from native
  let U = null;          // latest update check result
  let firstRunForm = null;

  function h(tag, props, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v; else if (k.startsWith('on')) el.addEventListener(k.slice(2), v); else if (k in el) el[k] = v; else el.setAttribute(k, v);
    }
    for (const c of kids.flat()) if (c != null && c !== false) el.append(c.nodeType ? c : document.createTextNode(String(c)));
    return el;
  }
  const parse = (s) => { try { return JSON.parse(s); } catch { return null; } };
  const call = (name, ...args) => { try { return N[name](...args); } catch (e) { console.error(name, e); return null; } };
  const viaText = (st) => (st.via === 'home' ? `On your home Wi-Fi · ${st.host}` : st.via === 'stick' ? "On the stick's Wi-Fi" : '');

  if (!N) { view.append(h('div', { class: 'card' }, h('h2', {}, 'Open this inside the StickOS app'), h('p', { class: 'muted' }, 'This page is part of the phone app.'))); return; }

  function goLauncher() {
    let to = LAUNCHER;
    try { const r = sessionStorage.getItem('stickos.return'); if (r && r.startsWith(LAUNCHER)) to = r; sessionStorage.removeItem('stickos.return'); } catch { /* ignore */ }
    location.replace(to);
  }

  // ---------------------------------------------------------------- connect flow
  function renderConnect() {
    view.textContent = '';
    if (!S) { view.append(h('div', { class: 'spin' })); return; }
    if (S.phase === 'connected') { goLauncher(); return; }

    if (S.phase === 'searching' || S.phase === 'joining') {
      view.append(h('div', { class: 'card' },
        h('h2', {}, S.phase === 'joining' ? "Joining the stick's Wi-Fi" : 'Looking for your stick'),
        h('div', { class: 'spin' }),
        h('ul', { class: 'steps' }, (S.steps || []).map((s) => h('li', { class: s.status }, s.label))),
        S.phase === 'joining' && h('p', { class: 'muted' }, S.platform === 'ios' ? 'When iOS asks to join the network, tap Join.' : 'If Android asks, tap the stick in the list and then Connect. The phone keeps mobile data for the internet while it is on the stick.'),
        h('div', { class: 'btns' }, h('button', { onclick: () => call('cancel') }, 'Cancel'))));
      return;
    }

    if (S.phase === 'needsLogin') { renderLogin(); return; }
    if (!S.saved) { renderFirstRun(); return; }

    const pw = h('input', { type: 'password', placeholder: S.saved.hasPassword ? 'Saved (type to change)' : 'No password saved', autocomplete: 'off' });
    view.append(h('div', { class: 'card' },
      h('h2', {}, "Can't reach your stick"),
      h('p', {}, S.message || 'It isn’t on this Wi-Fi network and the phone hasn’t joined its own Wi-Fi.'),
      h('p', { class: 'muted' }, `Stick Wi-Fi: ${S.saved.ssid || 'any SanDisk stick nearby'}${S.saved.homeIp ? ` · home address ${S.saved.homeIp}` : ''}`),
      h('div', { class: 'btns' },
        h('button', { class: 'pri', onclick: () => call('join', pw.value || '') }, "Join the stick's Wi-Fi"),
        h('button', { onclick: () => call('search', false) }, 'Search again')),
      h('details', {}, h('summary', {}, "Stick's Wi-Fi password changed?"), h('label', {}, 'New password (leave empty for none)'), pw,
        h('div', { class: 'btns' }, h('button', { onclick: () => { call('setPassword', pw.value); call('join', pw.value); } }, 'Save and join')))),
      h('div', { class: 'btns' }, h('button', { onclick: () => { location.hash = '#settings'; } }, 'Settings')));
  }

  // The stick's web login (HTTP Digest), asked for when it is reached through the home network.
  function renderLogin() {
    const user = h('input', { value: (S.saved && S.saved.webUser) || 'owner', autocomplete: 'username', autocapitalize: 'off' });
    const pw = h('input', { type: 'password', autocomplete: 'current-password' });
    view.append(h('div', { class: 'card' },
      h('h2', {}, 'Your stick asks for a login'),
      h('p', {}, S.message || 'The stick\u2019s web login is on.'),
      h('p', { class: 'muted' }, 'It\u2019s asked for only when the stick is reached through your home network. If you never set one, try user \u201Cowner\u201D with the stick\u2019s Wi-Fi password (that\u2019s what the old SanDisk app set up).'),
      h('label', {}, 'User name'), user, h('label', {}, 'Password'), pw,
      h('p', { class: 'muted' }, 'Kept on this phone, encrypted.'),
      h('div', { class: 'btns' },
        h('button', { class: 'pri', onclick: () => { if (!pw.value) { pw.focus(); return; } call('saveWebLogin', user.value.trim() || 'owner', pw.value); } }, 'Log in'),
        h('button', { onclick: () => call('join', '') }, "Use the stick's own Wi-Fi instead"))));
    pw.focus();
  }

  function renderFirstRun() {
    const ios = S.platform === 'ios';
    const ssid = h('input', { placeholder: ios ? 'As shown in Settings \u2192 Wi-Fi' : 'Leave empty to find any SanDisk stick', autocomplete: 'off', autocapitalize: 'off' });
    const pw = h('input', { type: 'password', placeholder: 'Leave empty if it has none', autocomplete: 'off' });
    if (firstRunForm) { ssid.value = firstRunForm.ssid; pw.value = firstRunForm.pw; }
    view.append(h('div', { class: 'card' },
      h('h2', {}, 'Set up your stick'),
      h('p', {}, 'Turn the stick on. The app looks for it on your home Wi-Fi first, and if it isn’t there it joins the stick’s own Wi-Fi.'),
      S.message && h('p', { class: 'err' }, S.message),
      h('label', {}, "Stick's Wi-Fi name"), ssid,
      h('label', {}, "Stick's Wi-Fi password"), pw,
      h('p', { class: 'muted' }, ios ? 'The password stays in this iPhone\u2019s keychain.' : 'The password stays on this phone, encrypted with a key Android keeps in its secure hardware.'),
      h('div', { class: 'btns' }, h('button', { class: 'pri', onclick: () => { if (ios && !ssid.value.trim()) { ssid.focus(); ssid.placeholder = 'Needed on iPhone'; return; } firstRunForm = { ssid: ssid.value, pw: pw.value }; call('setup', ssid.value.trim(), pw.value); } }, 'Find my stick'))));
  }

  // ---------------------------------------------------------------- settings
  function renderSettings() {
    view.textContent = '';
    if (!S) return;
    const st = S.stick || {};
    const rows = [['Connected', S.phase === 'connected' ? viaText(S) : 'No'], ['Stick Wi-Fi', st.ssid || S.saved?.ssid], ['Model', st.model], ['Firmware', st.firmware],
      ['MAC address', st.mac || S.saved?.mac], ['Home network', st.homeIp ? `${st.homeIp} (${st.homeStatus || 'connected'})` : st.homeEnabled ? 'turned on, not connected' : 'not set up']];
    view.append(h('div', { class: 'card' }, h('h2', {}, 'Your stick'),
      h('table', {}, rows.filter((r) => r[1]).map(([a, b]) => h('tr', {}, h('td', {}, a), h('td', {}, b)))),
      S.phase === 'connected' && !st.homeIp && h('p', { class: 'muted' }, 'Tip: put the stick on your home Wi-Fi so everyone at home can use it without switching networks.'),
      h('div', { class: 'btns' },
        S.phase === 'connected' && h('button', { onclick: () => location.assign(LAUNCHER + '#app=stick-manager&at=index.html%23device') }, 'Home Wi-Fi and stick settings'),
        h('button', { onclick: () => call('search', false) }, 'Reconnect'))));

    const pw = h('input', { type: 'password', placeholder: S.saved?.hasPassword ? 'Saved (type a new one)' : 'None saved', autocomplete: 'off' });
    const ssid = h('input', { value: S.saved?.ssid || '', placeholder: 'Any SanDisk stick', autocapitalize: 'off' });
    const webUser = h('input', { value: S.saved?.webUser || 'owner', autocapitalize: 'off', style: 'max-width:9em' });
    const webPw = h('input', { type: 'password', placeholder: S.saved?.hasWebPassword ? 'Saved (type to change)' : 'Same as Wi-Fi unless set', autocomplete: 'off' });
    const third = h('input', { type: 'checkbox', checked: !!S.allowThirdParty });
    third.onchange = () => {
      if (third.checked && !confirm('Apps installed directly on the stick are not checked. Anyone who can reach the stick can change them, and they run with access to everything the app can reach, including your Vault data. Allow them anyway?')) { third.checked = false; return; }
      call('setAllowThirdParty', third.checked);
    };
    view.append(h('div', { class: 'card' }, h('h2', {}, 'Connection'),
      h('label', {}, "Stick's Wi-Fi name"), ssid, h('label', {}, "Stick's Wi-Fi password"), pw,
      h('div', { class: 'btns' }, h('button', { onclick: () => { call('saveWifi', ssid.value.trim(), pw.value, pw.value !== ''); pw.value = ''; } }, 'Save')),
      h('label', {}, 'Web login (asked for through your home network)'),
      h('div', { class: 'row' }, webUser, webPw),
      h('div', { class: 'btns' }, h('button', { onclick: () => { if (!webPw.value) { webPw.focus(); return; } call('saveWebLogin', webUser.value.trim() || 'owner', webPw.value); webPw.value = ''; } }, 'Save web login')),
      h('div', { class: 'switch' }, third, h('div', {}, h('b', {}, 'Allow apps installed on the stick'), h('div', { class: 'muted' }, 'Off by default. Built-in apps (Stick Manager, Vault, Notes) always run from inside this app, so nobody on the network can tamper with them.')))));

    const up = h('div');
    view.append(h('div', { class: 'card' }, h('h2', {}, 'Updates'), up, h('div', { class: 'btns' }, h('button', { onclick: () => { up.textContent = 'Checking…'; call('checkUpdates'); } }, 'Check for updates'))));
    renderUpdates(up);

    const info = parse(call('appInfo')) || {};
    view.append(h('div', { class: 'card' }, h('h2', {}, 'About'),
      h('table', {}, h('tr', {}, h('td', {}, 'App'), h('td', {}, info.version || '?')), h('tr', {}, h('td', {}, 'StickOS'), h('td', {}, info.core || '?')),
        (info.apps || []).map((a) => h('tr', {}, h('td', {}, a.name), h('td', {}, a.version)))),
      h('div', { class: 'btns' }, h('button', { class: 'danger', onclick: () => { if (confirm('Forget this stick? You will set it up again next time.')) call('forget'); } }, 'Forget this stick'))));
    view.append(h('div', { class: 'btns' }, h('button', { class: 'pri', onclick: () => (S.phase === 'connected' ? goLauncher() : (location.hash = '')) }, S.phase === 'connected' ? 'Back to apps' : 'Back')));
  }

  function renderUpdates(box) {
    box = box || document.querySelector('#updBox');
    if (!box) return;
    box.id = 'updBox'; box.textContent = '';
    if (!U) { box.append(h('p', { class: 'muted' }, 'Apps and StickOS update from the catalog in your GitHub repo over HTTPS, and every download is checked against its published checksum.')); return; }
    if (U.error) { box.append(h('p', { class: 'err' }, U.error)); return; }
    const items = [];
    if (U.core && U.core.update) items.push({ id: 'core', label: `StickOS ${U.core.available}`, sub: `installed ${U.core.installed}` });
    for (const a of U.apps || []) if (a.update || a.isNew) items.push({ id: a.id, label: `${a.name} ${a.available}`, sub: a.isNew ? 'new app' : `installed ${a.installed}` });
    if (!items.length && !(U.apk && U.apk.update)) box.append(h('p', { class: 'ok' }, 'Everything is up to date.'));
    for (const it of items) box.append(h('div', { class: 'row' }, h('div', { class: 'grow' }, h('b', {}, it.label), h('small', {}, it.sub)), h('button', { onclick: (e) => { e.target.disabled = true; e.target.textContent = 'Installing…'; call('installUpdate', it.id); } }, it.sub === 'new app' ? 'Install' : 'Update')));
    if (items.length > 1) box.append(h('div', { class: 'btns' }, h('button', { class: 'pri', onclick: () => call('installUpdate', 'all') }, 'Update all')));
    if (U.apk && U.apk.update) box.append(h('div', { class: 'row' }, h('div', { class: 'grow' }, h('b', {}, `App ${U.apk.available}`), h('small', {}, `installed ${U.apk.installed}. Downloads the new APK; open it to install.`)), h('button', { onclick: () => call('openExternal', U.apk.url) }, 'Download')));
  }

  // ---------------------------------------------------------------- wiring
  function render() {
    $('via').textContent = S && S.phase === 'connected' ? viaText(S) : '';
    $('toLauncher').hidden = !(S && S.phase === 'connected' && location.hash === '#settings');
    if (location.hash === '#settings') renderSettings(); else renderConnect();
  }
  $('toLauncher').onclick = goLauncher;
  window.__stickEvent = (name, data) => {
    if (name === 'state') { S = data; render(); }
    else if (name === 'updates') { U = data; renderUpdates(); }
    else if (name === 'updateProgress') { const b = document.querySelector('#updBox'); if (b) { b.textContent = ''; b.append(h('p', {}, data.text)); } }
    else if (name === 'toast') { const t = h('div', { class: 'card ' + (data.error ? 'err' : 'ok') }, data.text); view.prepend(t); setTimeout(() => t.remove(), 5000); }
  };
  addEventListener('hashchange', render);
  S = parse(call('getState'));
  render();
  if (S && (S.phase === 'idle' || S.phase === 'lost') && S.saved) call('search', true);
})();
