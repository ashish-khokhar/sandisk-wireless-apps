// Pull the small JPEG that phones embed in a photo's EXIF block, from just the first bytes of the file.
/** The embedded JPEG thumbnail of a JPEG's first bytes, or null. */
export function exifThumb(b) {
  if (b[0] !== 0xff || b[1] !== 0xd8) return null;
  let p = 2;
  while (p + 4 < b.length) {
    if (b[p] !== 0xff) return null;
    const m = b[p + 1], len = (b[p + 2] << 8) | b[p + 3];
    if (m === 0xe1 && String.fromCharCode(b[p + 4], b[p + 5], b[p + 6], b[p + 7]) === 'Exif') {
      const t = p + 10, le = b[t] === 0x49, dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
      const u16 = (o) => dv.getUint16(t + o, le), u32 = (o) => dv.getUint32(t + o, le);
      const ifd0 = u32(4); if (ifd0 + 2 > len) return null;
      const n0 = u16(ifd0), ifd1 = u32(ifd0 + 2 + n0 * 12); if (!ifd1 || ifd1 + 2 > len) return null;
      const n1 = u16(ifd1); let off = 0, size = 0;
      for (let i = 0; i < n1; i++) { const e = ifd1 + 2 + i * 12, tag = u16(e); if (tag === 0x201) off = u32(e + 8); if (tag === 0x202) size = u32(e + 8); }
      if (!off || !size || t + off + size > b.length) return null;
      const out = b.slice(t + off, t + off + size);
      return out[0] === 0xff && out[1] === 0xd8 ? out : null;
    }
    if (m === 0xda) return null;
    p += 2 + len;
  }
  return null;
}
