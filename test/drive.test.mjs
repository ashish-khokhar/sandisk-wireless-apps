// Drive's pure helpers: EXIF thumbnail extraction and ID3 tags. (The UI is exercised in a real browser, see README.)
import assert from 'node:assert/strict';
import { exifThumb } from '../apps/drive/exif.js';
import { parseID3 } from '../apps/drive/id3.js';
import { formEncode } from '../apps/drive/settings.js';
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
ok(formEncode({ group: 'saved', action: 'save', ssid: 'My Wi-Fi €', password: 'p@ss&w=d' }) === 'group=saved&action=save&ssid=My+Wi-Fi+%A4&password=p%40ss%26w%3Dd', 'form encoding (latin-9, reserved chars)');
console.log(`drive helpers: ${n} checks passed`);
