// End-to-end test against the mock stick: node test/run.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { zipSync, unzipSync } from 'fflate';
import { startMock } from '../tools/mock-stick.mjs';
import { deploy } from '../tools/deploy.mjs';
import { packDir } from '../tools/pack.mjs';
import { StickFS, appStorage, normPath, stickDate } from '../device/stickos/sdk/stick.js';
import { installPackage, uninstallApp, loadRegistry, readPackage, sha256Js, migrateLegacy, verifyAndRepair } from '../device/stickos/sdk/installer.js';

let n = 0;
const ok = (name) => console.log(`  ok ${++n} ${name}`);
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'stick-'));
const enc = (s) => new TextEncoder().encode(s);

async function suite(label, mockOpts) {
  console.log(label);
  const mock = await startMock({ port: 0, dir: tmp(), ...mockOpts });
  const origin = `http://localhost:${mock.port}`;
  try {
    const sfs = await deploy(origin, { apps: ['apps/notes'], log: () => {} });
    assert.ok(fs.existsSync(path.join(mock.root, 'stickos/launcher.html'))); ok('deploy puts launcher + sdk on the stick');
    assert.ok(fs.existsSync(path.join(mock.root, 'stickos/apps/notes/app.js'))); ok('app installed under /stickos/apps/notes');
    let reg = await loadRegistry(sfs);
    assert.equal(reg.apps.length, 1); assert.equal(reg.apps[0].id, 'notes'); ok('registry lists the app');

    // listing parser
    const root = await sfs.list('/');
    assert.deepEqual(root.map((e) => e.name).sort(), ['stickos']); ok('list() parses folders');
    const st = await sfs.stat('/stickos/apps/notes/manifest.json');
    assert.equal(st.type, 'file'); assert.ok(st.size > 50); assert.match(st.url, /\/cache\/[0-9A-F]{64}\/myconnect\/stickos\/apps\/notes\/manifest\.json$/); ok('stat() returns size and cache-token url');

    // odd names
    for (const name of ['a b.txt', 'ünï.txt', "it's.txt", 'a&b.txt', 'a+b.txt', 'a#b.txt']) {
      await sfs.write('/t/' + name, enc('hi ' + name));
      assert.equal(await sfs.readText('/t/' + name), 'hi ' + name);
      assert.ok((await sfs.list('/t')).some((e) => e.name === name), name);
    }
    ok('names with spaces, unicode, quotes, &, +, # round-trip');

    // overwrite + atomic write (with and without MOVE overwrite support)
    await sfs.writeAtomic('/t/doc.json', '{"v":1}'); await sfs.writeAtomic('/t/doc.json', '{"v":2}');
    assert.deepEqual(await sfs.readJSON('/t/doc.json'), { v: 2 });
    assert.ok(!(await sfs.list('/t')).some((e) => e.name.includes('.tmp'))); ok('writeAtomic replaces and leaves no temp files');

    // remove non-empty
    await sfs.removeAll('/t'); assert.equal(await sfs.stat('/t'), null); ok('removeAll deletes a tree even though DELETE refuses non-empty folders');

    // scoped storage cannot escape
    const notes = new StickFS({ origin }).scope('/stickos/appdata/notes');
    await notes.writeJSON('/n1.json', { a: 1 }); assert.deepEqual(await notes.readJSON('/n1.json'), { a: 1 });
    await assert.rejects(() => notes.readText('/../../stickos/apps/notes/manifest.json'), /\.\./);
    { // the stick has been seen to put one file's bytes on top of another: verifyAndRepair must notice and fix it
      const good = new TextEncoder().encode('console.log("hello from launcher");'.repeat(20));
      await sfs.write('/stickos/vtest.js', good);
      const onDisk = path.join(mock.root, 'stickos/vtest.js');
      fs.writeFileSync(onDisk, Buffer.concat([Buffer.from('{"apps":[]}'), fs.readFileSync(onDisk).subarray(11)]));
      const fixed = await verifyAndRepair(sfs, [{ path: '/stickos/vtest.js', bytes: good }]);
      assert.deepEqual(fixed, ['/stickos/vtest.js']); assert.equal(fs.readFileSync(onDisk).toString(), Buffer.from(good).toString()); await sfs.remove('/stickos/vtest.js'); ok('damaged file is detected and rewritten');
    }
    { // legacy layout (/apps, /appdata at the drive root) is moved under /stickos
      await sfs.write('/appdata/old/a.json', '{}'); await sfs.write('/apps/old/index.html', 'x');
      const mv = await migrateLegacy(sfs);
      assert.ok(fs.existsSync(path.join(mock.root, 'stickos/appdata/old/a.json')) && fs.existsSync(path.join(mock.root, 'stickos/apps/old/index.html')) && mv.length === 2);
      assert.ok(!fs.existsSync(path.join(mock.root, 'appdata/old')) && !fs.existsSync(path.join(mock.root, 'apps/old'))); // moved, nothing deleted
      await sfs.removeAll('/stickos/appdata/old'); await sfs.removeAll('/stickos/apps/old'); ok('legacy /apps and /appdata migrate into /stickos');
    }
    assert.ok(fs.existsSync(path.join(mock.root, 'stickos/appdata/notes/n1.json'))); ok('scope() is confined to its folder');
    assert.equal(await notes.readJSON('/missing.json', 'dflt'), 'dflt'); ok('readJSON fallback on 404');

    // upgrade, downgrade refusal, uninstall
    const dir = tmp(); fs.cpSync('apps/notes', dir, { recursive: true });
    const m = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'))); m.version = '1.1.0'; fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(m));
    fs.writeFileSync(path.join(dir, 'new-file.txt'), 'x');
    const up = await installPackage(sfs, packDir(dir).bytes, { unzipSync });
    assert.ok(up.upgraded && up.from === '1.0.0'); assert.ok(fs.existsSync(path.join(mock.root, 'stickos/apps/notes/new-file.txt')));
    assert.deepEqual(fs.readdirSync(path.join(mock.root, 'stickos/apps')), ['notes']); ok('upgrade in place, no .new/.old leftovers');
    await assert.rejects(() => installPackage(sfs, packDir('apps/notes').bytes, { unzipSync }), /already installed/); ok('downgrade refused');
    assert.ok(fs.existsSync(path.join(mock.root, 'stickos/appdata/notes/n1.json'))); ok('upgrade keeps app data');
    await uninstallApp(sfs, 'notes', { keepData: true });
    assert.ok(!fs.existsSync(path.join(mock.root, 'stickos/apps/notes')) && fs.existsSync(path.join(mock.root, 'stickos/appdata/notes/n1.json'))); ok('uninstall keeps data by default');
    await uninstallApp(sfs, 'notes', { keepData: false });
    assert.ok(!fs.existsSync(path.join(mock.root, 'stickos/appdata/notes'))); assert.equal((await loadRegistry(sfs)).apps.length, 0); ok('uninstall with keepData=false removes data');

    // an app that replaces another (Stick Manager replacing the old "drive" app) removes the old one once installed
    const old = tmp(); fs.cpSync('apps/notes', old, { recursive: true });
    fs.writeFileSync(path.join(old, 'manifest.json'), JSON.stringify({ id: 'drive', name: 'Drive', version: '1.4.0', entry: 'index.html' }));
    await installPackage(sfs, packDir(old).bytes, { unzipSync });
    await sfs.writeJSON('/stickos/appdata/drive/diag.json', { x: 1 });
    const nu = tmp(); fs.cpSync('apps/notes', nu, { recursive: true });
    fs.writeFileSync(path.join(nu, 'manifest.json'), JSON.stringify({ id: 'stick-manager', name: 'Stick Manager', version: '1.5.0', entry: 'index.html', replaces: ['drive'] }));
    const rep = await installPackage(sfs, packDir(nu).bytes, { unzipSync });
    assert.deepEqual(rep.removed, ['drive']);
    assert.ok(!fs.existsSync(path.join(mock.root, 'stickos/apps/drive')) && !fs.existsSync(path.join(mock.root, 'stickos/appdata/drive')));
    assert.deepEqual((await loadRegistry(sfs)).apps.map((x) => x.id), ['stick-manager']); ok('replacing app removes the old app, its data and its registry entry');

    // a stick that refuses some writes (seen: 403 over the home network) must never be left without a file
    let refuse = null;
    const picky = new StickFS({ origin, fetch: (u, o = {}) => (refuse && refuse(String(u), o.method || 'GET') ? Promise.resolve(new Response('Forbidden', { status: 403 })) : fetch(u, o)), retries: 0 });
    await sfs.write('/keep/me.txt', enc('old'));
    let fails = 2; // write() retries a PUT once by itself: refuse both tries of the swap, then let the restore through
    refuse = (u, m) => { if (m === 'PUT' && u.endsWith('/keep/me.txt') && fails > 0) { fails--; return true; } return false; };
    await assert.rejects(picky.writeAtomic('/keep/me.txt', enc('new')), /put back/);
    refuse = null;
    assert.equal(await sfs.readText('/keep/me.txt'), 'old'); assert.deepEqual((await sfs.list('/keep')).map((e) => e.name), ['me.txt']); ok('write failing mid-swap: the old file is put back, no leftovers');
    refuse = (u, m) => m === 'PUT';
    await assert.rejects(picky.writeAtomic('/keep/me.txt', enc('new')), /403/);
    refuse = null;
    assert.equal(await sfs.readText('/keep/me.txt'), 'old'); ok('stick refusing every write: the old file is never deleted');
    await picky.writeAtomic('/keep/me.txt', enc('new'));
    assert.equal(await sfs.readText('/keep/me.txt'), 'new'); assert.deepEqual((await sfs.list('/keep')).map((e) => e.name), ['me.txt']); ok('normal replace leaves no temporary file');
    refuse = (u, m) => m === 'PUT';
    const before = JSON.stringify(await loadRegistry(sfs));
    await assert.rejects(installPackage(picky, packDir('apps/notes').bytes, { unzipSync, allowDowngrade: true }), /refused to save a file .*nothing was changed/);
    refuse = null;
    assert.equal(JSON.stringify(await loadRegistry(sfs)), before); ok('install on a stick that refuses writes stops before touching anything');
    await uninstallApp(sfs, 'stick-manager', { keepData: false });
    return sfs;
  } finally { await mock.close(); }
}

await suite('mock: default behaviour');
await suite('mock: MOVE refuses to overwrite', { moveNoOverwrite: true });

console.log('mock: direct URLs 404 (only /cache/<token>/ links work)');
{
  const mock = await startMock({ port: 0, dir: tmp(), noDirect: true });
  const sfs = new StickFS({ origin: `http://localhost:${mock.port}` });
  await sfs.write('/x/hello.txt', enc('via token'));
  assert.equal(await sfs.readText('/x/hello.txt'), 'via token'); assert.equal(sfs.directWorks, false); ok('read falls back to listing token URLs');
  await mock.close();
}

console.log('packages & helpers');
for (const [label, files, re] of [
  ['path traversal', { 'manifest.json': enc('{}'), '../evil.txt': enc('x') }, /Unsafe path/],
  ['no manifest', { 'a.txt': enc('x') }, /manifest\.json missing/],
  ['bad id', { 'manifest.json': enc('{"id":"Bad ID","name":"x","version":"1.0.0","entry":"i.html"}'), 'i.html': enc('x') }, /id must match/],
  ['entry missing', { 'manifest.json': enc('{"id":"okid","name":"x","version":"1.0.0","entry":"nope.html"}') }, /entry/],
  ['illegal exFAT char', { 'manifest.json': enc('{"id":"okid","name":"x","version":"1.0.0","entry":"i.html"}'), 'i.html': enc('x'), 'a:b.txt': enc('x') }, /Illegal/],
]) { assert.throws(() => readPackage(zipSync(files), unzipSync), re, label); }
ok('malicious or broken packages are rejected');
for (const len of [0, 1, 55, 56, 63, 64, 1000]) { const b = crypto.randomBytes(len); assert.equal(sha256Js(b), crypto.createHash('sha256').update(b).digest('hex')); }
ok('pure-JS sha256 matches node crypto');
assert.equal(normPath('//a/./b/'), '/a/b'); assert.throws(() => normPath('/a/../b')); ok('normPath');
assert.match(stickDate(new Date(2026, 11, 21, 13, 24, 41)), /^2026-12-21 13:24:41[+-]\d{4}$/); ok('stickDate format');
assert.throws(() => appStorage('Bad_ID')); ok('appStorage validates id');

{
  const mock = await startMock({ port: 0, dir: tmp() });
  const sfs = new StickFS({ origin: `http://localhost:${mock.port}`, retries: 0 });
  await sfs.write('/a/b/c/file.txt', enc('deep')); assert.equal(await sfs.readText('/a/b/c/file.txt'), 'deep');
  await sfs.removeAll('/a'); await sfs.write('/a/b/c/file.txt', enc('again')); assert.equal(await sfs.readText('/a/b/c/file.txt'), 'again');
  console.log('  ok PUT into missing folders (stick answers 500) creates parents, even after the folder was deleted');
  await mock.close();
}
console.log("\ndone: all checks passed");
