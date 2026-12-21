// Stick Manager's pure helpers: EXIF thumbnail extraction and ID3 tags. (The UI is exercised in a real browser, see README.)
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
globalThis.DOMParser ??= class {};
import { exifThumb } from '../apps/stick-manager/exif.js';
import { parseID3 } from '../apps/stick-manager/id3.js';
import { parseBattery, percentFromVoltage, batteryShort } from '../device/stickos/sdk/battery.js';
import { formEncode, wpaKey, wpaCheck, authHash, validWpaPassphrase } from '../apps/stick-manager/settings.js';
let n = 0; const ok = (c, m) => { assert.ok(c, m); n++; };

// a minimal JPEG: SOI, APP1(Exif, little-endian TIFF, IFD0 empty, IFD1 -> thumbnail), then image data
const thumb = Uint8Array.from([0xff, 0xd8, 1, 2, 3, 4, 5, 0xff, 0xd9]);
const tiff = [];
const w16 = (v) => tiff.push(v & 255, v >> 8), w32 = (v) => tiff.push(v & 255, (v >> 8) & 255, (v >> 16) & 255, v >>> 24);
tiff.push(0x49, 0x49, 42, 0); w32(8);                 // header, IFD0 at 8
w16(0); w32(14);                                      // IFD0: 0 entries, next IFD at 14
w16(2); w16(0x201); w16(4); w32(1); w32(14 + 2 + 24 + 4); w16(0x202); w16(4); w32(1); w32(thumb.length); w32(0); // IFD1
tiff.push(...thumb);
const app1 = [...Buffer.from('Exif\0\0'), ...tiff]; const len = app1.length + 2;
const jpeg = Uint8Array.from([0xff, 0xd8, 0xff, 0xe1, len >> 8, len & 255, ...app1, 0xff, 0xda, 0, 2]);
const got = exifThumb(jpeg);
ok(got && got.length === thumb.length && got.every((v, i) => v === thumb[i]), 'exif thumbnail extracted');
ok(exifThumb(Uint8Array.from([0xff, 0xd8, 0xff, 0xda, 0, 2, 0, 0])) === null, 'jpeg without exif -> null');
ok(exifThumb(Uint8Array.from([1, 2, 3])) === null, 'not a jpeg -> null');

// ID3v2.3 tag with title + artist (latin-1)
const frame = (id, text) => { const body = [0, ...Buffer.from(text, 'latin1')]; return [...Buffer.from(id), 0, 0, 0, body.length, 0, 0, ...body]; };
const frames = [...frame('TIT2', 'Hello'), ...frame('TPE1', 'World')];
const syn = (x) => [(x >> 21) & 127, (x >> 14) & 127, (x >> 7) & 127, x & 127];
const tag = Uint8Array.from([...Buffer.from('ID3'), 3, 0, 0, ...syn(frames.length), ...frames]);
const t = parseID3(tag);
ok(t.title === 'Hello' && t.artist === 'World', 'id3 title/artist');
ok(Object.keys(parseID3(Uint8Array.from([1, 2, 3]))).length === 0, 'no tag -> empty');
ok(formEncode({ group: 'saved', action: 'save', ssid: 'My Wi-Fi \u20ac', x: 'p@ss&w=d' }) === 'group=saved&action=save&ssid=My+Wi-Fi+%E2%82%AC&x=p%40ss%26w%3Dd', 'form encoding: UTF-8 names, reserved characters escaped');
ok(formEncode({ password: Uint8Array.from([0, 65, 32, 255]) }) === 'password=%00A+%FF', 'form encoding of raw key bytes');
// IEEE 802.11i test vector: passphrase "password", SSID "IEEE"
ok(Buffer.from(wpaKey('password', 'IEEE')).toString('hex') === 'f42c6fc52df0ebef9ebb4b90b38a5f902e83fe1b135a70e23aed762e9710a12e', 'WPA key derivation (802.11i vector)');
ok(wpaCheck('password', 'IEEE') === crypto.createHash('md5').update(Buffer.from('f42c6fc52df0ebef9ebb4b90b38a5f902e83fe1b135a70e23aed762e9710a12e', 'hex')).digest('hex'), 'wpapsk check value = MD5 of the key');
ok(authHash('secret', 'Stick') === crypto.createHash('md5').update('owner:Stick:secret').digest('hex'), 'web login hash');
ok(validWpaPassphrase('12345678') && !validWpaPassphrase('1234567') && !validWpaPassphrase('x'.repeat(64)) && !validWpaPassphrase('pässword'), 'WPA passphrase rules');
// battery (one copy in the core SDK, one in Stick Manager: they must stay the same)
ok(fs.readFileSync('apps/stick-manager/battery.js', 'utf8') === fs.readFileSync('device/stickos/sdk/battery.js', 'utf8'), 'battery.js copies are identical');
const b1 = parseBattery('<settings><battery status="med" voltage="3861"/></settings>');
ok(b1.label === 'Medium' && b1.percent === 62 && !b1.charging && !b1.low, 'battery: medium, about 62% at 3.86 V');
const b2 = parseBattery('<battery status="charging" voltage="4865"/>');
ok(b2.charging && b2.percent === null && batteryShort(b2) === 'Charging', 'battery: charging, no percentage from the charger voltage');
ok(parseBattery('<battery status="critical" voltage="3390"/>').low && percentFromVoltage(3390) === 0 && percentFromVoltage(4300) === 100, 'battery: critical is low, voltage clamps');
ok(parseBattery('<settings/>') === null, 'battery: none reported -> null');
console.log(`stick manager helpers: ${n} checks passed`);
