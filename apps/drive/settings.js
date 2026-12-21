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
