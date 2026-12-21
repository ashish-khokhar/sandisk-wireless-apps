// The stick's battery, from /settings.xml: <battery status="charging|charged|high|med|low|critical" voltage="<mV>"/>.
// The stick itself only reports one of those six words. The percentage below is my estimate from the cell voltage
// (one Li-ion cell, read while the stick is running), so it's shown as "about". While charging, the voltage is the
// charger's, so no percentage is given then.
// Kept identical in apps/stick-manager/battery.js (a test checks), so Stick Manager doesn't depend on the core version.

export const LEVELS = { charging: 'Charging', charged: 'Fully charged', high: 'High', med: 'Medium', low: 'Low', critical: 'Critical' };
const CURVE = [[3400, 0], [3550, 5], [3650, 12], [3700, 22], [3750, 35], [3800, 48], [3850, 60], [3900, 70], [3950, 78], [4000, 84], [4100, 93], [4180, 100]];

export function percentFromVoltage(mv) {
  if (!(mv > 0)) return null;
  if (mv <= CURVE[0][0]) return 0;
  for (let i = 1; i < CURVE.length; i++) {
    const [v1, p1] = CURVE[i - 1], [v2, p2] = CURVE[i];
    if (mv <= v2) return Math.round(p1 + ((mv - v1) * (p2 - p1)) / (v2 - v1));
  }
  return 100;
}

/** { status, voltage (mV), charging, charged, low, percent (estimate or null), label } or null if the stick said nothing. */
export function parseBattery(xml) {
  const tag = (xml.match(/<battery\b[^>]*>/) || [])[0];
  if (!tag) return null;
  const attr = (k) => (tag.match(new RegExp(`\\b${k}="([^"]*)"`)) || [])[1];
  const status = (attr('status') || '').toLowerCase(), voltage = +attr('voltage') || null;
  const charging = status === 'charging', charged = status === 'charged';
  const percent = charging || charged ? null : percentFromVoltage(voltage);
  return { status, voltage, charging, charged, low: status === 'low' || status === 'critical', percent, label: LEVELS[status] || status || 'Unknown' };
}

export async function readBattery(f = fetch) {
  const r = await f('/settings.xml', { cache: 'no-store' });
  if (!r.ok) throw new Error('settings.xml answered ' + r.status);
  return parseBattery(await r.text());
}

/** Short text for a header: "Charging", "Fully charged", "about 64%", or the stick's own word. */
export const batteryShort = (b) => (!b ? '' : b.charging || b.charged || b.percent == null ? b.label : `${b.percent}%`);

/** Calls back with fresh readings every `every` ms while the page is visible, and right away when it becomes visible. */
export function watchBattery(cb, { every = 15000 } = {}) {
  let t = null, stopped = false;
  const tick = async () => {
    clearTimeout(t);
    if (stopped) return;
    if (!document.hidden) { try { cb(await readBattery()); } catch (e) { cb(null, e); } }
    if (!stopped) t = setTimeout(tick, every);
  };
  const vis = () => { if (!document.hidden) tick(); };
  document.addEventListener('visibilitychange', vis);
  tick();
  return () => { stopped = true; clearTimeout(t); document.removeEventListener('visibilitychange', vis); };
}
