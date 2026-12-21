// TOTP (RFC 6238) for KeePassXC-style `otp` fields (otpauth:// URI) and the older "TOTP Seed"/"TOTP Settings" pair.
import { hmac, sha1, sha256, sha512 } from './lib/crypto.js';

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export function base32decode(s) {
  s = s.replace(/[\s=-]/g, '').toUpperCase();
  let bits = 0, val = 0; const out = [];
  for (const ch of s) {
    const i = B32.indexOf(ch); if (i < 0) throw new Error('Invalid base32 secret');
    val = (val << 5) | i; bits += 5;
    if (bits >= 8) { out.push((val >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Uint8Array.from(out);
}
export function parseOtp({ otp, seed, settings }) {
  try {
    if (otp) {
      if (/^otpauth:/i.test(otp.trim())) {
        const u = new URL(otp.trim()); const q = u.searchParams;
        const secret = q.get('secret'); if (!secret) return null;
        return { secret: base32decode(secret), digits: +(q.get('digits') || 6), period: +(q.get('period') || 30), algo: (q.get('algorithm') || 'SHA1').toUpperCase(), steam: (q.get('encoder') || '').toLowerCase() === 'steam' || u.protocol.toLowerCase().startsWith('steam') };
      }
      return { secret: base32decode(otp), digits: 6, period: 30, algo: 'SHA1', steam: false }; // bare secret
    }
    if (seed) {
      const [per, dig] = (settings || '30;6').split(';');
      return { secret: base32decode(seed), digits: dig === 'S' ? 5 : +dig || 6, period: +per || 30, algo: 'SHA1', steam: dig === 'S' };
    }
  } catch { return null; }
  return null;
}
const HASH = { SHA1: sha1, SHA256: sha256, SHA512: sha512 };
const STEAM = '23456789BCDFGHJKMNPQRTVWXY';
export function totp(cfg, now = Date.now()) {
  const t = Math.floor(now / 1000 / cfg.period);
  const msg = new Uint8Array(8); new DataView(msg.buffer).setBigUint64(0, BigInt(t));
  const h = hmac(HASH[cfg.algo] || sha1, cfg.secret, msg);
  const o = h[h.length - 1] & 15;
  let bin = ((h[o] & 0x7f) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  let code;
  if (cfg.steam) { code = ''; for (let i = 0; i < 5; i++) { code += STEAM[bin % 26]; bin = Math.floor(bin / 26); } }
  else code = String(bin % 10 ** cfg.digits).padStart(cfg.digits, '0');
  return { code, remaining: cfg.period - (Math.floor(now / 1000) % cfg.period), period: cfg.period };
}
