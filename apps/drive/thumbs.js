// Thumbnails. The stick has no thumbnail service (the old app made them on the phone too), so we make them in the
// browser and keep them in IndexedDB. Phone JPEGs usually carry a small embedded EXIF thumbnail near the start of
// the file: we ask for just the first 128 KB and use that, which is far lighter on the stick than a 5 MB photo.
import { asyncPool } from './util.js';
import { exifThumb } from './exif.js';

const SIZE = 240;
const queue = asyncPool();
let dbp;
const db = () => (dbp ||= new Promise((res, rej) => {
  const q = indexedDB.open('stickos-drive', 1);
  q.onupgradeneeded = () => { q.result.createObjectStore('thumbs'); q.result.createObjectStore('lib'); };
  q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error);
}));
export async function idbGet(store, key) { try { const d = await db(); return await new Promise((res) => { const r = d.transaction(store).objectStore(store).get(key); r.onsuccess = () => res(r.result); r.onerror = () => res(undefined); }); } catch { return undefined; } }
export async function idbPut(store, key, val) { try { const d = await db(); await new Promise((res) => { const t = d.transaction(store, 'readwrite'); t.objectStore(store).put(val, key); t.oncomplete = res; t.onerror = res; }); } catch { /* private mode etc: no cache, still works */ } }

async function toThumb(blobOrBitmap, w, h) {
  const s = Math.min(1, SIZE / Math.max(w, h)), cw = Math.max(1, Math.round(w * s)), ch = Math.max(1, Math.round(h * s));
  const c = document.createElement('canvas'); c.width = cw; c.height = ch;
  c.getContext('2d').drawImage(blobOrBitmap, 0, 0, cw, ch);
  return new Promise((res) => c.toBlob(res, 'image/jpeg', 0.7));
}
async function decode(blob) {
  if (window.createImageBitmap) { try { const bm = await createImageBitmap(blob); return { src: bm, w: bm.width, h: bm.height, done: () => bm.close && bm.close() }; } catch { /* fall back */ } }
  const url = URL.createObjectURL(blob);
  const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = url; });
  return { src: img, w: img.naturalWidth, h: img.naturalHeight, done: () => URL.revokeObjectURL(url) };
}

async function makeImage(e, fast) {
  if (fast && /\.jpe?g$/i.test(e.name)) {
    try {
      const r = await fetch(e.url, { headers: { Range: 'bytes=0-131071' } });
      const buf = new Uint8Array(await r.arrayBuffer());
      const t = exifThumb(buf);
      if (t) { const d = await decode(new Blob([t], { type: 'image/jpeg' })); const out = await toThumb(d.src, d.w, d.h); d.done(); return out; }
    } catch { /* no usable EXIF thumb: do it the slow way */ }
  }
  if (e.size > 40e6) return null; // don't pull a huge file just for a thumbnail
  const r = await fetch(e.url); if (!r.ok) return null;
  const d = await decode(await r.blob()); const out = await toThumb(d.src, d.w, d.h); d.done(); return out;
}
async function makeVideo(e) {
  const v = document.createElement('video'); v.muted = true; v.preload = 'metadata'; v.playsInline = true; v.src = e.url;
  try {
    await new Promise((res, rej) => { v.onloadeddata = res; v.onerror = () => rej(new Error('video')); setTimeout(() => rej(new Error('timeout')), 15000); });
    v.currentTime = Math.min(1, (v.duration || 2) / 2);
    await new Promise((res) => { v.onseeked = res; setTimeout(res, 4000); });
    return await toThumb(v, v.videoWidth || 320, v.videoHeight || 180);
  } finally { v.removeAttribute('src'); v.load(); }
}

const mem = new Map();
/** Resolves to an object URL for the entry's thumbnail, or null if none could be made. One at a time, cached. */
export function thumbFor(e, kind) {
  const key = `${e.path}|${e.size}|${+e.mtime || 0}`;
  if (mem.has(key)) return mem.get(key);
  const p = queue(async () => {
    let blob = await idbGet('thumbs', key);
    if (!blob) {
      try { blob = kind === 'video' ? await makeVideo(e) : await makeImage(e, true); } catch { blob = null; }
      if (blob) await idbPut('thumbs', key, blob);
    }
    return blob ? URL.createObjectURL(blob) : null;
  });
  mem.set(key, p);
  return p;
}

/** Call img/tile loading only when scrolled into view. */
const io = 'IntersectionObserver' in window ? new IntersectionObserver((ents) => {
  for (const en of ents) if (en.isIntersecting) { io.unobserve(en.target); en.target._load && en.target._load(); }
}, { rootMargin: '300px' }) : null;
export function lazy(el, load) { el._load = load; io ? io.observe(el) : load(); }
