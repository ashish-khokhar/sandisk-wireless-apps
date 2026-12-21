// Merge another copy of the same vault (e.g. the file on the stick changed since we opened it) into this one.
// Follows KeePass semantics: objects are matched by UUID, the newer LastModificationTime wins, the loser is kept
// in the entry's history, deletions (DeletedObjects) propagate unless the object was edited after being deleted.
import { el, kid, kids, txt, setTxt, rm, clone } from './xml.js';
import { parseTime, fmtTime } from './db.js';
import * as C from '../lib/crypto.js';
import { hex } from './format.js';

const ms = (node, key) => { const t = kid(node, 'Times'); const d = t && parseTime(txt(t, key)); return d ? d.getTime() : 0; };
const modOf = (n) => ms(n, 'LastModificationTime');
const movedOf = (n) => ms(n, 'LocationChanged');

export function mergeInto(local, remote) {
  const stats = { added: 0, updated: 0, moved: 0, deleted: 0, versions: 0 };
  const li = local._index(), ri = remote._index();
  const lDel = new Map(kids(local.deletedNode, 'DeletedObject').map((d) => [txt(d, 'UUID'), parseTime(txt(d, 'DeletionTime'))?.getTime() || 0]));
  const rDel = new Map(kids(remote.deletedNode, 'DeletedObject').map((d) => [txt(d, 'UUID'), parseTime(txt(d, 'DeletionTime'))?.getTime() || 0]));

  // binaries: copy what an incoming node references into the local pool (deduplicated)
  const known = new Map(local.binaries.map((b, i) => [hex(C.sha256(b.data)) + (b.protected ? 'p' : ''), i]));
  const importBinaries = (node) => {
    (function w(n) {
      if (n.n === 'Binary') { const v = kid(n, 'Value'); const b = v && remote.binaries[+v.a.Ref]; if (b) { const h = hex(C.sha256(b.data)) + (b.protected ? 'p' : ''); if (!known.has(h)) { known.set(h, local.binaries.length); local.binaries.push({ data: b.data.slice(), protected: b.protected }); } v.a.Ref = String(known.get(h)); } }
      for (const c of n.c) w(c);
    })(node);
    return node;
  };

  // 1. deletions made remotely
  for (const [uuid, t] of rDel) {
    const e = li.entries.get(uuid);
    if (e && modOf(e.node) <= t) { rm(e.group.node, e.node); local._recordDeletedAt(uuid, t); stats.deleted++; }
  }
  local._idx = null; let idx = local._index();

  // 2. groups (parents before children)
  const rootMap = ri.groups.size ? [...ri.groups.values()].find((g) => g.isRoot) : null;
  const mapGroup = (rg) => {
    if (!rg) return local.rootGroup;
    return idx.groups.get(rg.uuid) || (rg.isRoot ? local.rootGroup : null);
  };
  const walkG = (rg) => {
    for (const sub of rg.groups) {
      const u = sub.uuid, lg = idx.groups.get(u);
      if (!lg) {
        if (lDel.has(u) && lDel.get(u) >= modOf(sub.node)) continue; // deleted here after the other side last touched it
        const parent = mapGroup(rg) || local.rootGroup;
        const n = clone(sub.node); n.c = n.c.filter((x) => x.n !== 'Group' && x.n !== 'Entry');
        parent.node.c.push(n); stats.added++; local._idx = null; idx = local._index();
      } else {
        if (modOf(sub.node) > modOf(lg.node)) {
          const keep = lg.node.c.filter((x) => x.n === 'Group' || x.n === 'Entry');
          const fresh = clone(sub.node).c.filter((x) => x.n !== 'Group' && x.n !== 'Entry');
          lg.node.c = [...fresh, ...keep]; stats.updated++;
        }
        const target = mapGroup(rg);
        if (target && lg.parent && lg.parent.uuid !== target.uuid && movedOf(sub.node) > movedOf(lg.node) && !isDescendant(target, lg)) {
          rm(lg.parent.node, lg.node); target.node.c.push(lg.node); setTxt(kid(lg.node, 'Times'), 'LocationChanged', fmtTime(new Date(movedOf(sub.node)))); stats.moved++; local._idx = null; idx = local._index();
        }
      }
      walkG(sub);
    }
  };
  walkG(rootMap || remote.rootGroup);

  // 3. entries
  for (const re of ri.entries.values()) {
    const u = re.uuid;
    if (lDel.has(u) && lDel.get(u) >= modOf(re.node)) continue;
    const le = idx.entries.get(u);
    const target = mapGroup(re.group) || local.rootGroup;
    if (!le) {
      target.node.c.push(importBinaries(clone(re.node))); stats.added++; local._idx = null; idx = local._index(); continue;
    }
    const lm = modOf(le.node), rm_ = modOf(re.node);
    if (rm_ !== lm || histKey(le.node) !== histKey(re.node)) {
      const winner = rm_ > lm ? re.node : le.node, loser = rm_ > lm ? le.node : re.node;
      const items = new Map();
      for (const n of [...histOf(le.node), ...histOf(re.node)]) items.set(modOf(n), n.n === 'Entry' ? n : n);
      const snap = clone(loser); snap.c = snap.c.filter((x) => x.n !== 'History');
      if (rm_ !== lm) items.set(modOf(loser), items.get(modOf(loser)) || snap);
      items.delete(modOf(winner));
      const before = histOf(le.node).length;
      const next = rm_ > lm ? importBinaries(clone(re.node)) : le.node;
      const hist = [...items.values()].sort((a, b) => modOf(a) - modOf(b)).map((n) => (n === snap || remote.binaries.length && re.node.c.includes(n) ? importBinaries(clone(n)) : n));
      if (rm_ > lm) { le.node.c = next.c; le.node.a = next.a; stats.updated++; }
      let h = kid(le.node, 'History'); if (!h) { h = el('History'); le.node.c.push(h); }
      h.c = hist; h.t = '';
      stats.versions += Math.max(0, hist.length - before);
      local._pruneHistory(le.node);
    }
    if (le.group.uuid !== target.uuid && movedOf(re.node) > movedOf(le.node) && !target.isRecycleBin === !local.isInRecycleBin(target)) {
      rm(le.group.node, le.node); target.node.c.push(le.node); stats.moved++; local._idx = null; idx = local._index();
    } else if (le.group.uuid !== target.uuid && movedOf(re.node) > movedOf(le.node)) {
      rm(le.group.node, le.node); target.node.c.push(le.node); stats.moved++; local._idx = null; idx = local._index();
    }
  }

  // 4. remote group deletions (only when nothing is left inside)
  for (const [uuid, t] of rDel) {
    const g = idx.groups.get(uuid);
    if (g && !g.isRoot && !g.isRecycleBin && modOf(g.node) <= t && !g.groups.length && !g.entries.length) { rm(g.parent.node, g.node); local._recordDeletedAt(uuid, t); stats.deleted++; local._idx = null; idx = local._index(); }
  }
  for (const [uuid, t] of rDel) if (!lDel.has(uuid) && !kids(local.deletedNode, 'DeletedObject').some((d) => txt(d, 'UUID') === uuid)) local._recordDeletedAt(uuid, t);

  // 5. meta
  for (const [k, ch] of [['DatabaseName', 'DatabaseNameChanged'], ['DatabaseDescription', 'DatabaseDescriptionChanged'], ['DefaultUserName', 'DefaultUserNameChanged']]) {
    const lt = parseTime(txt(local.meta, ch))?.getTime() || 0, rt = parseTime(txt(remote.meta, ch))?.getTime() || 0;
    if (rt > lt) { setTxt(local.meta, k, txt(remote.meta, k)); setTxt(local.meta, ch, txt(remote.meta, ch)); }
  }
  if (!local.recycleBinUuid && remote.recycleBinUuid && idx.groups.get(remote.recycleBinUuid)) setTxt(local.meta, 'RecycleBinUUID', remote.recycleBinUuid);
  const lIcons = kid(local.meta, 'CustomIcons'), rIcons = kid(remote.meta, 'CustomIcons');
  if (rIcons && lIcons) for (const ic of kids(rIcons, 'Icon')) if (!kids(lIcons, 'Icon').some((x) => txt(x, 'UUID') === txt(ic, 'UUID'))) lIcons.c.push(clone(ic));

  const total = stats.added + stats.updated + stats.moved + stats.deleted + stats.versions;
  if (total) local._touch();
  return { ...stats, total };
}

function histOf(node) { const h = kid(node, 'History'); return h ? kids(h, 'Entry') : []; }
const histKey = (n) => histOf(n).map(modOf).join(',');
function isDescendant(candidate, group) { for (let g = candidate; g; g = g.parent) if (g.uuid === group.uuid) return true; return false; }
