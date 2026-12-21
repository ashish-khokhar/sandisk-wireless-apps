// node test/vault.test.mjs   (needs no network; third-party fixtures are optional: see tools/fetch-fixtures.sh)
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { Database } from '../apps/vault/kdbx/db.js';
import { parseOtp, totp } from '../apps/vault/totp.js';
import { generatePassword, generatePassphrase, estimate } from '../apps/vault/passgen.js';
import { generateKeyfile } from '../apps/vault/keyfile.js';

let n = 0; const ok = (m) => console.log('  ok', m, ++n && '');
const fast = { type: 'argon2id', memoryKiB: 512, iterations: 2, parallelism: 2 };
const dec = (u) => new TextDecoder().decode(u);

// --- third-party fixtures (KeePass 3.1 / 4.x written by other software) ---
const fx = new URL('./fixtures/', import.meta.url).pathname;
if (fs.existsSync(fx + 'expected.json')) {
  const exp = JSON.parse(fs.readFileSync(fx + 'expected.json', 'utf8'));
  for (const [name, x] of Object.entries(exp)) {
    if (!x.password && !x.keyfile) continue;
    try {
      const d = await Database.open(new Uint8Array(fs.readFileSync(fx + name + '.kdbx')), { password: x.password || undefined, keyfile: x.keyfile ? new Uint8Array(fs.readFileSync(fx + x.keyfile)) : undefined });
      const got = d.allEntries().map((e) => [e.title, e.password]).sort().join('|'), want = x.entries.map((e) => [e.title, e.password]).sort().join('|');
      assert.equal(got, want, name); ok('fixture ' + name);
    } catch (e) { if (/Twofish/i.test(e.message)) ok('fixture ' + name + ' (Twofish: clear unsupported error)'); else throw e; }
  }
} else console.log('  (no third-party fixtures; skipped)');

// --- round trip: every field type, history, attachments ---
const db = await Database.create({ name: 'RT', password: 'pw', kdf: fast });
const g = db.addGroup(db.rootGroup.uuid, 'Sub');
const e = db.addEntry(g.uuid, { title: 'T', username: 'u', password: 'p1', url: 'https://x', notes: 'n\nl2 <&> "q"', tags: ['a', 'b'], fields: [{ key: 'k', value: 'v', protected: true }, { key: 'plain', value: 'w' }] });
db.updateEntry(e.uuid, { password: 'p2', addAttachments: [{ name: 'f.bin', data: Uint8Array.from([0, 1, 2, 255]) }] });
db.updateEntry(e.uuid, { password: 'p2' }); // no change -> no extra history
assert.equal(db.entry(e.uuid).history.length, 1); ok('history only on real change');
for (const cipher of ['chacha20', 'aes']) {
  db.updateSettings({ cipher });
  const d2 = await Database.open(await db.save(), { password: 'pw' }); const e2 = d2.entry(e.uuid);
  assert.deepEqual([e2.title, e2.password, e2.notes, e2.tags.join()], ['T', 'p2', 'n\nl2 <&> "q"', 'a,b']);
  assert.deepEqual(e2.fields.map((f) => [f.key, f.value, f.protected]), [['k', 'v', true], ['plain', 'w', false]]);
  assert.deepEqual([...e2.attachment('f.bin')], [0, 1, 2, 255]); assert.equal(e2.history[0].password, 'p1'); ok('round trip ' + cipher);
}
await assert.rejects(Database.open(await db.save(), { password: 'wrong' }), (x) => x.code === 'BAD_CREDENTIALS'); ok('wrong password rejected');
const kf = generateKeyfile(); const dk = await Database.create({ password: 'pw', keyfile: kf, kdf: fast });
await Database.open(await dk.save(), { password: 'pw', keyfile: kf }); await assert.rejects(Database.open(await dk.save(), { password: 'pw' })); ok('key file required and accepted');
const flipped = await db.save(); flipped[flipped.length - 5] ^= 1; await assert.rejects(Database.open(flipped, { password: 'pw' })); ok('tampered file rejected');

// --- recycle bin, restore version, move, clone, DeletedObjects ---
assert.equal(db.deleteEntry(e.uuid), 'recycled'); assert.ok(db.isInRecycleBin(db.entry(e.uuid))); db.moveEntry(e.uuid, g.uuid);
db.restoreVersion(e.uuid, 0); assert.equal(db.entry(e.uuid).password, 'p1'); const c = db.cloneEntry(e.uuid); assert.ok(c.title.endsWith('Copy'));
assert.equal(db.deleteEntry(c.uuid, { permanent: true }), 'deleted'); assert.equal(db.entry(c.uuid), null); ok('recycle / restore / clone / delete');

// --- merge ---
const base = await db.save(); const A = await Database.open(base, { password: 'pw' }), B = await Database.open(base, { password: 'pw' });
A.addEntry(A.rootGroup.uuid, { title: 'onlyA' }); B.addEntry(B.rootGroup.uuid, { title: 'onlyB' });
await new Promise((r) => setTimeout(r, 1100)); B.updateEntry(e.uuid, { notes: 'edited in B' });
const r = await A.merge(B);
assert.deepEqual(A.allEntries().map((x) => x.title).sort(), ['T', 'onlyA', 'onlyB']); assert.equal(A.entry(e.uuid).notes, 'edited in B'); assert.ok(r.total >= 2); ok('merge adds and updates');
const C2 = await Database.open(base, { password: 'pw' }); C2.deleteEntry(e.uuid, { permanent: true });
const D2 = await Database.open(base, { password: 'pw' }); await D2.merge(C2); assert.equal(D2.entry(e.uuid), null); ok('merge propagates deletion');

// --- CSV ---
const csv = db.exportCsv(); const d3 = await Database.create({ password: 'x', kdf: fast }); assert.equal(d3.importCsv(csv), 1); assert.equal(d3.allEntries()[0].password, 'p1'); ok('CSV export/import');

// --- TOTP (RFC 6238 appendix B, SHA1 key "12345678901234567890") ---
const s1 = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
for (const [t, code] of [[59, '94287082'], [1111111109, '07081804'], [1111111111, '14050471'], [1234567890, '89005924'], [2000000000, '69279037']]) assert.equal(totp(parseOtp({ otp: `otpauth://totp/x?secret=${s1}&digits=8` }), t * 1000).code, code);
assert.equal(totp(parseOtp({ seed: s1, settings: '30;6' }), 59000).code, '287082'); ok('TOTP vectors (otpauth + legacy)');

// --- generator ---
assert.equal(generatePassword({ length: 40 }).length, 40); assert.match(generatePassword({ length: 30, lower: false, upper: false, symbols: false }), /^\d{30}$/);
assert.equal(generatePassphrase({ words: 6 }).split('-').length, 6); assert.ok(estimate('password').bits < 20 && estimate('xK#9vLq!2mZp@4Tn').bits > 70); ok('generator + strength');
console.log('vault: all checks passed');
