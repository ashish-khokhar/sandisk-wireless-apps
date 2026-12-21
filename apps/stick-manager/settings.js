// The stick's /settings.xml (what the stock app called "settings"): read it, and change a few safe things.
// The field names come from the SanDisk Connect Drive 2.1.1 app, which GETs and form-POSTs this same file.
const flat = (node, prefix, out) => {
  for (const c of node.children) {
    const key = prefix ? prefix + '/' + c.tagName : c.tagName;
    if (c.children.length) flat(c, key, out);
    else out[key] = c.textContent.trim();
    for (const a of c.attributes) out[key + '@' + a.name] = a.value;
  }
  return out;
};

export async function readSettings() {
  const r = await fetch('/settings.xml', { cache: 'no-store' });
  if (!r.ok) throw new Error('settings.xml answered ' + r.status);
  const text = await r.text();
  const doc = new DOMParser().parseFromString(text, 'text/xml');
  if (doc.querySelector('parsererror')) throw new Error('settings.xml is not valid XML');
  const values = flat(doc.documentElement, '', {});
  const get = (...names) => { for (const n of names) { const k = Object.keys(values).find((x) => x === n || x.endsWith('/' + n)); if (k && values[k] !== '') return values[k]; } return ''; };
  return { values, get, raw: text };
}

/** Free/total bytes from the directory listing header (counts are in 'block'-byte units). */
export async function readSpace() {
  const r = await fetch('/myconnect/', { cache: 'no-store' });
  const m = (await r.text()).match(/<span[^>]*SpaceHeader[^>]*>/);
  if (!m) return null;
  const n = (k) => +((m[0].match(new RegExp(k + '="(\\d+)"')) || [])[1] || 0);
  const block = n('block') || 512;
  return { free: n('free') * block, total: n('total') * block };
}

/** POST a form to /settings.xml, exactly like the stock app does. */
export async function postSettings(fields, { restart = false } = {}) {
  const body = new URLSearchParams(fields);
  if (restart) body.set('restart', 'allowed');
  const r = await fetch('/settings.xml', { method: 'POST', body, headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
  const text = await r.text();
  if (!r.ok) throw new Error('POST answered ' + r.status);
  return text;
}

// ---- home Wi-Fi ("pass-through") and the stick's own Wi-Fi security ------------------------------------------------
// Worked out from the SanDisk Connect Drive app (com.wearable.sdk.data.Device / SecurityModel / PBKDF2):
//  * Wi-Fi passwords are never sent as typed. For WPA the app sends the 32-byte WPA key itself:
//    PBKDF2-HMAC-SHA1(passphrase, salt = network name, 4096 rounds), as raw bytes in the form.
//  * The stick publishes <wpapsk> = MD5(that key) and <authhash> = MD5("owner:" + its Wi-Fi name + ":" + password),
//    which lets us check a password before changing anything.
//  * Network names go out as UTF-8 bytes. Replies: <status>ok|bad|full|notfound|locked|duplicate|scanning|none</status>.
import { pbkdf2 } from '@noble/hashes/pbkdf2.js';
import { sha1, md5 } from '@noble/hashes/legacy.js';

const utf8 = (s) => new TextEncoder().encode(String(s));
const hex = (b) => [...b].map((x) => x.toString(16).padStart(2, '0')).join('');

/** The WPA/WPA2 pre-shared key for a passphrase on a network (IEEE 802.11i). */
export const wpaKey = (passphrase, ssid) => pbkdf2(sha1, utf8(passphrase), utf8(ssid), { c: 4096, dkLen: 32 });
/** What the stick shows as <wpapsk> for a passphrase. */
export const wpaCheck = (passphrase, ssid) => hex(md5(wpaKey(passphrase, ssid)));
/** What the stick shows as <authhash> (its web login, user "owner") for a password. */
export const authHash = (password, ssid, user = 'owner') => hex(md5(utf8(`${user}:${ssid}:${password}`)));
/** The app's own rule for WPA passphrases: 8 to 63 printable ASCII characters. */
export const validWpaPassphrase = (p) => /^[\x20-\x7e]{8,63}$/.test(p);

/** application/x-www-form-urlencoded, byte for byte like the old app: strings as UTF-8, Uint8Array values raw. */
export function formEncode(fields) {
  const enc = (v) => [...(v instanceof Uint8Array ? v : utf8(v))].map((b) => {
    const c = String.fromCharCode(b);
    return /[A-Za-z0-9*\-._]/.test(c) ? c : b === 0x20 ? '+' : '%' + b.toString(16).toUpperCase().padStart(2, '0');
  }).join('');
  return Object.entries(fields).map(([k, v]) => `${enc(k)}=${enc(v)}`).join('&');
}

const MEANING = {
  bad: 'the stick rejected the settings',
  full: 'the stick\u2019s list of saved networks is full: forget one first',
  notfound: 'the stick doesn\u2019t have that network saved',
  locked: 'the stick is busy',
};
export class StickRefused extends Error { constructor(status, what) { super(`${what}: ${MEANING[status] || 'the stick answered \u201C' + status + '\u201D'}`); this.status = status; } }

/** POST a form; resolve the <status> text, throw StickRefused on anything but ok/duplicate. Retries while "locked". */
async function form(fields, what = 'Change') {
  for (let attempt = 0; ; attempt++) {
    const r = await fetch('/settings.xml', { method: 'POST', body: formEncode(fields), headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
    const text = await r.text();
    if (!r.ok) throw new Error(`${what}: the stick answered HTTP ${r.status}`);
    const status = ((text.match(/<status[^>]*>([^<]*)<\/status>/) || [])[1] || '').trim();
    if (status === 'locked' && attempt < 4) { await sleepMs(1500); continue; }
    if (status === '' || status === 'ok' || status === 'duplicate') return status || 'ok';
    throw new StickRefused(status, what);
  }
}
const parseNets = (text) => [...new DOMParser().parseFromString(text, 'text/xml').getElementsByTagName('ssid')].map((e) => {
  const g = (k) => e.getAttribute(k) ?? e.getElementsByTagName(k)[0]?.textContent ?? '';
  return { name: g('name') || e.textContent.trim(), security: (g('security') || 'none').toLowerCase(), rssi: g('rssi') === '' ? null : +g('rssi'), connected: g('connected') === 'true' };
}).filter((n) => n.name);
const getGroup = async (g) => (await fetch('/settings.xml?group=' + g, { cache: 'no-store' })).text();
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

/** Ask the stick to look for Wi-Fi networks, then wait for the list (it takes several seconds). */
export async function scanNetworks(onTick) {
  await form({ group: 'scan' }, 'Scan');
  for (let i = 0; i < 20; i++) {
    await sleepMs(2000); onTick?.(i);
    const t = await getGroup('scan');
    if (/<status[^>]*>\s*scanning/.test(t)) continue;
    const nets = parseNets(t); if (nets.length) return nets.sort((a, b) => (b.rssi ?? -999) - (a.rssi ?? -999));
  }
  return [];
}
export const savedNetworks = async () => { const t = await getGroup('saved'); return /<status[^>]*>\s*locked/.test(t) ? null : parseNets(t); };

/** Save a home network. security: 'wpa' (WPA/WPA2), 'wep' or 'none'. */
export function saveNetwork(ssid, security, password) {
  const f = { group: 'saved', action: 'save', ssid };
  if (security === 'wpa') {
    if (!validWpaPassphrase(password)) throw new Error('A WPA password is 8 to 63 characters (letters, digits, symbols, spaces; no emoji or accents).');
    Object.assign(f, { security: 'wpa', password: wpaKey(password, ssid) });
  } else if (security === 'wep') {
    const p = String(password || '');
    let key;
    if (/^([0-9a-f]{10}|[0-9a-f]{26})$/i.test(p)) key = Uint8Array.from(p.match(/../g).map((h) => parseInt(h, 16)));
    else if (p.length === 5 || p.length === 13) key = utf8(p);
    else throw new Error('A WEP key is 5 or 13 characters, or 10 or 26 hex digits.');
    Object.assign(f, { security: 'wep', password: key });
  } else f.security = 'none';
  return form(f, `Saving \u201C${ssid}\u201D`);
}
export const removeNetwork = (ssid) => form({ group: 'saved', action: 'delete', ssid }, `Forgetting \u201C${ssid}\u201D`);
export const connectNetwork = (ssid) => form({ group: 'saved', action: 'connect', ssid }, `Connecting to \u201C${ssid}\u201D`);
export const setSidelink = (on) => form({ sidelinken: on ? 'true' : 'false' }, 'Home Wi-Fi switch');
export const setAp = (on) => form({ ap: on ? 'true' : 'false', restart: 'allowed' }, 'Own Wi-Fi switch');
/** Home-network state out of a parsed settings.xml. */
export const homeState = (st) => ({ enabled: st.get('sidelink@enabled', 'sidelink/enabled', 'sidelinken') === 'true', status: st.get('client@status', 'client/status'), ip: st.get('client@ip', 'client/ip'), ap: st.get('ap/enabled', 'ap@enabled', 'ap'), ssid: st.get('client@ssid', 'client/ssid', 'client/name') });

// ---- everything else the stock app could change ---------------------------------------------------------------------
// All of these are a form POST to /settings.xml. "restart=allowed" lets the stick restart its Wi-Fi to apply them.

/**
 * Check a password against what the stick publishes, before changing anything that depends on it.
 * Returns { wifi: true|false|null, web: true|false|null } (null: the stick doesn't publish that check).
 */
export function checkPasswords(st, password) {
  const ssid = st.get('ssid'), wpapsk = st.get('wpapsk'), ah = st.get('authhash');
  return {
    wifi: wpapsk && /^[0-9a-f]{32}$/i.test(wpapsk) ? wpaCheck(password, ssid) === wpapsk.toLowerCase() : null,
    web: ah && /^[0-9a-f]{32}$/i.test(ah) ? authHash(password, ssid, st.get('authowner') || 'owner') === ah.toLowerCase() : null,
  };
}

/** Set (or change) the stick's own Wi-Fi password: WPA2 with the derived key, like the old app. */
export function setWifiPassword(st, password) {
  if (!validWpaPassphrase(password)) throw new Error('The password must be 8 to 63 characters (letters, digits, symbols, spaces).');
  const ssid = st.get('ssid');
  const f = { security: 'wpa', password: wpaKey(password, ssid), restart: 'allowed' };
  return form(f, 'Setting the Wi-Fi password');
}

/**
 * The stick's web login: an HTTP Digest login (realm = the stick's Wi-Fi name) that the stick asks for when it is
 * reached through the home network. It is not asked on the stick's own Wi-Fi, so it can always be fixed from there.
 * The stick only stores MD5(user:realm:password).
 */
export const validWebUser = (u) => /^[A-Za-z0-9._-]{1,32}$/.test(u);
export function setWebLogin(st, user, password) {
  if (!validWebUser(user)) throw new Error('The user name is 1 to 32 letters, digits, dots, dashes or underscores.');
  if (!/^[\x20-\x7e]{1,63}$/.test(password)) throw new Error('The password is 1 to 63 characters: letters, digits, symbols or spaces.');
  return form({ auth: 'all', authowner: user, authhash: authHash(password, st.get('ssid'), user), restart: 'allowed' }, 'Setting the web login');
}
export const removeWebLogin = () => form({ auth: 'none', restart: 'allowed' }, 'Turning the web login off');
export const removeWifiPassword = () => form({ security: 'none', restart: 'allowed' }, 'Removing the Wi-Fi password');

/**
 * Rename the stick's Wi-Fi. The WPA key and the web-login hash both include the name, so with a password set they
 * must be re-sent for the new name, using the current password (checked first).
 */
export function setWifiName(st, newSsid, password) {
  if (!newSsid || utf8(newSsid).length > 32) throw new Error('The name must be 1 to 32 bytes.');
  const f = { ssid: newSsid, restart: 'allowed' };
  const secured = (st.get('security') || 'none') !== 'none';
  const webAuth = st.get('auth') === 'all';
  if (secured || webAuth) {
    const ok = checkPasswords(st, password || '');
    if (secured && ok.wifi !== true) throw new Error('That isn\u2019t the stick\u2019s current Wi-Fi password, so it can\u2019t be carried over to the new name. Nothing was changed.');
    if (secured) Object.assign(f, { security: 'wpa', password: wpaKey(password, newSsid) });
    if (webAuth) {
      if (ok.web !== true) throw new Error('The web login is tied to the Wi-Fi name too, and its password is different from the Wi-Fi password you typed. Turn the web login off first (and back on after renaming), or use the same password for both. Nothing was changed.');
      const user = st.get('authowner') || 'owner';
      Object.assign(f, { auth: 'all', authowner: user, authhash: authHash(password, newSsid, user) });
    }
  }
  return form(f, 'Renaming the Wi-Fi');
}
export const setPowerSave = (minutes) => form({ timeout: String(minutes), restart: 'allowed' }, 'Power-save timer');
export const setChannel = (ch) => form({ channel: String(ch), restart: 'allowed' }, 'Wi-Fi channel');

/** One readable summary of what settings.xml holds. Field names are the ones the stock app parses. */
export function describe(st) {
  const g = (...k) => st.get(...k);
  const card = {}; for (const [k, v] of Object.entries(st.values)) { const m = k.match(/^(?:cards\/)?card[/@](.+)$/); if (m) card[m[1]] = v; }
  const err = {}; for (const [k, v] of Object.entries(st.values)) { const m = k.match(/^storederror[/@](.+)$/); if (m) err[m[1]] = v; }
  const feats = {}; for (const [k, v] of Object.entries(st.values)) { const m = k.match(/^features\/([^@]+)$/); if (m) feats[m[1]] = v; }
  return {
    model: g('model'), buildModel: g('buildmodel'), host: g('hostname'), mac: g('serial'), ssid: g('ssid'),
    firmware: g('version'), firmwareCode: g('numericversion'), pendingFirmware: g('pendingfirmware/build', 'pendingfirmware@build', 'pendingfirmware'),
    wifiSecurity: g('security'), webAuth: g('auth'), channel: g('channel'), timeout: g('timeout'),
    apEnabled: g('ap/enabled', 'ap@enabled'), clients: g('ap/clients', 'ap@clients', 'clients'),
    battery: g('battery@status', 'battery/status'), voltage: g('battery@voltage', 'battery/voltage'),
    usb: g('usb', 'usbmode'), bitrateWarn: g('bitrate@warn', 'bitrate/warn'), bitrateCritical: g('bitrate@critical', 'bitrate/critical'),
    expectedApp: g('appversion/android', 'appversion@android'), card, error: Object.keys(err).length ? err : null, features: feats, home: homeState(st),
  };
}

/** Text dump of everything the stick will tell us, with the password hashes blanked. For sharing when something's off. */
export async function diagnostics() {
  const grab = async (url, opts) => { try { const r = await fetch(url, { cache: 'no-store', ...opts }); const hd = [...r.headers].map(([k, v]) => `${k}: ${v}`).join('\n'); return `HTTP ${r.status}\n${hd}\n\n${await r.text()}`; } catch (e) { return 'failed: ' + e.message; } };
  const scrub = (t) => t.replace(/(<(wpapsk|authhash|password)[^>]*>)[^<]*/gi, '$1[hidden]').replace(/((wpapsk|authhash|password)=")[^"]*/gi, '$1[hidden]');
  const parts = [
    ['when', new Date().toString()], ['page', location.href], ['browser', navigator.userAgent],
    ['GET /settings.xml', scrub(await grab('/settings.xml'))],
    ['GET /settings.xml?group=saved', scrub(await grab('/settings.xml?group=saved'))],
    ['GET /static/licenses.txt (first 2 KB)', (await grab('/static/licenses.txt')).slice(0, 2048)],
    ['HEAD /myconnect/', await grab('/myconnect/', { method: 'HEAD' })],
    ['listing header', ((await grab('/myconnect/')).match(/<span[^>]*SpaceHeader[^>]*>/) || ['none'])[0]],
  ];
  return parts.map(([k, v]) => `===== ${k}\n${v}`).join('\n\n') + '\n';
}
