// Finds every photo / video / song on the card by walking the folders (the stick has no media index).
// The result is cached in IndexedDB so the next visit is instant; "Rescan" refreshes it.
import { connect } from '/myconnect/stickos/sdk/stick.js';
import { kindOf } from './util.js';
import { idbGet, idbPut } from './thumbs.js';

export const fs = connect();
const SKIP = new Set(['/stickos', '/System Volume Information', '/$RECYCLE.BIN', '/.Trash', '/.Spotlight-V100']);

export const cached = async () => (await idbGet('lib', 'all')) || null;

/** Walk the tree one folder at a time. onProgress(foldersDone, itemsFound). */
export async function scan({ root = '/', onProgress, signal } = {}) {
  const items = [], todo = [root]; let folders = 0;
  while (todo.length) {
    if (signal?.aborted) break;
    const dir = todo.shift(); let list;
    try { list = await fs.list(dir); } catch { continue; }
    folders++;
    for (const e of list) {
      if (SKIP.has(e.path) || e.name.startsWith('.')) continue;
      if (e.type === 'dir') { todo.push(e.path); continue; }
      const kind = kindOf(e.name);
      if (kind === 'image' || kind === 'video' || kind === 'audio') items.push({ name: e.name, path: e.path, size: e.size, mtime: +e.mtime || 0, url: fs.url(e.path), kind });
    }
    onProgress?.(folders, items.length, todo.length);
  }
  if (!signal?.aborted) await idbPut('lib', 'all', { at: Date.now(), items });
  return items;
}
