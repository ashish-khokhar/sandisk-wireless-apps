// Notes: one JSON file per note in /stickos/appdata/notes/. Shows the whole SDK surface an app needs.
import { appStorage } from '/myconnect/stickos/sdk/stick.js';
const fs = appStorage('notes');
const $ = (id) => document.getElementById(id);
let notes = [], cur = null, timer = null, seq = 0;

const setStatus = (t) => { $('status').textContent = t; };
const newId = () => Date.now().toString(36) + (seq++).toString(36);

async function load() {
  let entries = [];
  try { entries = await fs.list('/'); } catch (e) { if (e.status !== 404) throw e; }
  notes = [];
  for (const e of entries.filter((x) => x.name.endsWith('.json'))) {
    try { notes.push(await fs.readJSON('/' + e.name)); } catch { /* skip unreadable file */ }
  }
  notes.sort((a, b) => b.updated - a.updated);
  render();
  select(notes[0] || null);
  setStatus(notes.length + ' note(s)');
}
function render() {
  const ul = $('list'); ul.textContent = '';
  for (const n of notes) {
    const li = document.createElement('li'); li.textContent = n.title || 'Untitled';
    if (cur && cur.id === n.id) li.className = 'sel';
    li.onclick = () => select(n); ul.append(li);
  }
}
function select(n) { cur = n; $('title').value = n?.title || ''; $('body').value = n?.body || ''; $('title').disabled = $('body').disabled = !n; render(); }

function queueSave() {
  if (!cur) return;
  cur.title = $('title').value; cur.body = $('body').value; cur.updated = Date.now();
  setStatus('Saving...'); clearTimeout(timer);
  timer = setTimeout(async () => {
    try { await fs.writeJSONAtomic(`/${cur.id}.json`, cur); setStatus('Saved'); render(); }
    catch (e) { setStatus('Save failed: ' + e.message); }
  }, 600);
}
$('title').oninput = $('body').oninput = queueSave;
$('new').onclick = async () => {
  const n = { id: newId(), title: '', body: '', updated: Date.now() };
  notes.unshift(n); select(n); await fs.writeJSON(`/${n.id}.json`, n); $('title').focus();
};
$('del').onclick = async () => {
  if (!cur || !confirm('Delete this note?')) return;
  await fs.remove(`/${cur.id}.json`).catch(() => {});
  notes = notes.filter((n) => n.id !== cur.id); select(notes[0] || null); setStatus('Deleted');
};
load().catch((e) => setStatus('Error: ' + e.message));
