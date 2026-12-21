// Small helpers shared by the Stick Manager views.
export const $ = (id) => document.getElementById(id);

/** h('div', {class: 'x', onclick}, child, 'text') */
export function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k in el && k !== 'list') el[k] = v;
    else el.setAttribute(k, v);
  }
  for (const c of kids.flat()) if (c != null && c !== false) el.append(c.nodeType ? c : document.createTextNode(String(c)));
  return el;
}

export function fmtSize(n) {
  if (n == null || isNaN(n)) return '';
  const u = ['B', 'KB', 'MB', 'GB', 'TB']; let i = 0;
  while (n >= 1000 && i < u.length - 1) { n /= 1000; i++; }
  return (i ? n.toFixed(n < 10 ? 1 : 0) : n) + ' ' + u[i];
}
export const fmtDate = (d) => (d && !isNaN(d) ? d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : '');
export const fmtTime = (s) => { if (!isFinite(s)) return '0:00'; s = Math.floor(s); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); };

const EXT = (name) => (name.includes('.') ? name.split('.').pop().toLowerCase() : '');
const SETS = {
  image: ['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'svg', 'avif'],
  video: ['mp4', 'm4v', 'mov', 'webm', 'mkv', 'avi', '3gp', 'ogv', 'mpg', 'mpeg', 'ts', 'mts'],
  audio: ['mp3', 'm4a', 'aac', 'wav', 'ogg', 'oga', 'opus', 'flac'],
  text: ['txt', 'md', 'json', 'csv', 'log', 'xml', 'ini', 'cfg', 'yaml', 'yml', 'html', 'css', 'js', 'vcf', 'srt'],
  pdf: ['pdf'],
};
export function kindOf(name) {
  const e = EXT(name);
  for (const [k, list] of Object.entries(SETS)) if (list.includes(e)) return k;
  return 'file';
}
export const ICON = { dir: '📁', image: '🖼️', video: '🎞️', audio: '🎵', text: '📄', pdf: '📕', file: '📦' };

let toastTimer;
export function toast(msg, ms = 3500) {
  const t = $('toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, ms);
}
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const sortBy = (key, dir = 1) => (a, b) => {
  if (a.type !== b.type && a.type && b.type) return a.type === 'dir' ? -1 : 1;
  let r;
  if (key === 'size') r = a.size - b.size;
  else if (key === 'date') r = (a.mtime || 0) - (b.mtime || 0);
  else r = a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
  return r * dir;
};
export function asyncPool() {
  // one job at a time: the stick answers one request at a time, so everything heavy goes through a queue
  let chain = Promise.resolve();
  return (fn) => { const p = chain.then(fn, fn); chain = p.catch(() => {}); return p; };
}
