// Just enough ID3v2 to show title / artist / album / cover for an mp3. Reads the first 256 KB with a Range request.
const dec = (enc, b) => {
  try { return new TextDecoder(enc === 1 ? 'utf-16' : enc === 2 ? 'utf-16be' : enc === 3 ? 'utf-8' : 'iso-8859-1').decode(b).replace(/\0+$/, '').replace(/^\uFEFF/, ''); } catch { return ''; }
};
export function parseID3(b) {
  if (b.length < 10 || String.fromCharCode(b[0], b[1], b[2]) !== 'ID3') return {};
  const ver = b[3], syn = (x) => (x[0] << 21) | (x[1] << 14) | (x[2] << 7) | x[3];
  const end = Math.min(b.length, 10 + syn(b.subarray(6, 10)));
  const out = {}; let p = 10;
  if (b[5] & 0x40) p += syn(b.subarray(10, 14)); // extended header
  while (p + 10 < end) {
    const id = String.fromCharCode(b[p], b[p + 1], b[p + 2], b[p + 3]);
    if (!/^[A-Z0-9]{4}$/.test(id)) break;
    const size = ver === 4 ? syn(b.subarray(p + 4, p + 8)) : ((b[p + 4] << 24) | (b[p + 5] << 16) | (b[p + 6] << 8) | b[p + 7]) >>> 0;
    const body = b.subarray(p + 10, p + 10 + size); p += 10 + size;
    if (!size || body.length < size) continue;
    if (id === 'TIT2') out.title = dec(body[0], body.subarray(1));
    else if (id === 'TPE1') out.artist = dec(body[0], body.subarray(1));
    else if (id === 'TALB') out.album = dec(body[0], body.subarray(1));
    else if (id === 'APIC' && !out.cover) {
      const enc = body[0]; let i = 1; while (body[i]) i++; const mime = new TextDecoder().decode(body.subarray(1, i)); i += 2; // mime, 0, picture type
      if (enc === 1 || enc === 2) { while (!(body[i] === 0 && body[i + 1] === 0)) i++; i += 2; } else { while (body[i]) i++; i++; }
      out.cover = new Blob([body.subarray(i)], { type: mime.includes('/') ? mime : 'image/jpeg' });
    }
  }
  return out;
}
export async function readTags(url) {
  try {
    const r = await fetch(url, { headers: { Range: 'bytes=0-262143' } });
    return parseID3(new Uint8Array(await r.arrayBuffer()));
  } catch { return {}; }
}
