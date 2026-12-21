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

// ---- home Wi-Fi ("pass-through"): the stick joins your router so everyone at home can reach it ----------------------
// Requests as the stock app makes them: POST group=scan; GET ?group=scan / ?group=saved; POST group=saved with
// action=save|delete|connect; POST sidelinken=true|false. SSIDs and passwords go out as single-byte text (ISO-8859-x).
const LATIN9 = { '€': 0xa4, 'Š': 0xa6, 'š': 0xa8, 'Ž': 0xb4, 'ž': 0xb8, 'Œ': 0xbc, 'œ': 0xbd, 'Ÿ': 0xbe };
export function formEncode(fields) {
  const enc = (s) => [...String(s)].map((ch) => {
    const c = ch.codePointAt(0), b = LATIN9[ch] ?? (c < 256 ? c : 0x3f);
    return /[A-Za-z0-9*\-._]/.test(ch) ? ch : b === 0x20 ? '+' : '%' + b.toString(16).toUpperCase().padStart(2, '0');
  }).join('');
  return Object.entries(fields).map(([k, v]) => `${enc(k)}=${enc(v)}`).join('&');
}
async function form(fields) {
  const r = await fetch('/settings.xml', { method: 'POST', body: formEncode(fields), headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
  const text = await r.text();
  if (!r.ok) throw new Error('the stick answered ' + r.status);
  return (text.match(/<status[^>]*>([^<]*)<\/status>/) || [])[1] || '';
}
const parseNets = (text) => [...new DOMParser().parseFromString(text, 'text/xml').getElementsByTagName('ssid')].map((e) => {
  const g = (k) => e.getAttribute(k) ?? e.getElementsByTagName(k)[0]?.textContent ?? '';
  return { name: g('name') || e.textContent.trim(), security: (g('security') || 'none').toLowerCase(), rssi: +g('rssi') || null, connected: g('connected') === 'true' };
}).filter((n) => n.name);
const getGroup = async (g) => (await fetch('/settings.xml?group=' + g, { cache: 'no-store' })).text();
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

/** Ask the stick to look for Wi-Fi networks, then wait for the list (it takes several seconds). */
export async function scanNetworks(onTick) {
  await form({ group: 'scan' });
  for (let i = 0; i < 20; i++) {
    await sleepMs(2000); onTick?.(i);
    const t = await getGroup('scan');
    if (/<status[^>]*>\s*scanning/.test(t)) continue;
    const nets = parseNets(t); if (nets.length) return nets.sort((a, b) => (b.rssi ?? -999) - (a.rssi ?? -999));
  }
  return [];
}
export const savedNetworks = async () => { const t = await getGroup('saved'); return /<status[^>]*>\s*locked/.test(t) ? null : parseNets(t); };
export const saveNetwork = (ssid, security, password) => form({ group: 'saved', action: 'save', ssid, security, ...(security !== 'none' ? { password } : {}) });
export const removeNetwork = (ssid) => form({ group: 'saved', action: 'delete', ssid });
export const connectNetwork = (ssid) => form({ group: 'saved', action: 'connect', ssid });
export const setSidelink = (on) => form({ sidelinken: on ? 'true' : 'false' });
export const setAp = (on) => form({ ap: on ? 'true' : 'false' });
/** Home-network state out of a parsed settings.xml. */
export const homeState = (st) => ({ enabled: st.get('sidelink/enabled', 'sidelink@enabled', 'sidelinken') === 'true', status: st.get('client@status', 'client/status'), ip: st.get('client@ip', 'client/ip'), ap: st.get('ap/enabled', 'ap@enabled', 'ap'), ssid: st.get('client@ssid', 'client/ssid', 'client/name') });

// ---- everything else the stock app could change ---------------------------------------------------------------------
// All of these are a form POST to /settings.xml. "restart=allowed" lets the stick restart its Wi-Fi to apply them.
export const setPowerSave = (minutes) => form({ timeout: String(minutes), restart: 'allowed' });
export const setChannel = (ch) => form({ channel: String(ch), restart: 'allowed' });
export const setWifiName = (ssid) => form({ ssid, restart: 'allowed' });
/** Password for the stick's own Wi-Fi (WPA2-PSK, 8-63 characters). */
export const setWifiPassword = (password) => form({ security: 'wpa', password, restart: 'allowed' });
export const removeWifiPassword = () => form({ security: 'none', restart: 'allowed' });

/** One readable summary of what settings.xml holds. Field names are the ones the stock app parses. */
export function describe(st) {
  const g = (...k) => st.get(...k);
  const card = {}; for (const [k, v] of Object.entries(st.values)) { const m = k.match(/^card[/@](.+)$/); if (m) card[m[1]] = v; }
  const err = {}; for (const [k, v] of Object.entries(st.values)) { const m = k.match(/^storederror[/@](.+)$/); if (m) err[m[1]] = v; }
  const feats = {}; for (const [k, v] of Object.entries(st.values)) { const m = k.match(/^features[/@](.+)$/); if (m) feats[m[1]] = v; }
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
