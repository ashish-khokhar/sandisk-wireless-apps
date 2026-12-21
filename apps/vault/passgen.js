// Password and passphrase generator + strength estimate. Randomness comes from crypto.getRandomValues
// (available on plain-http pages, unlike crypto.subtle).
import { wordlist } from './lib/crypto.js';

export function randInt(n) { // unbiased
  const a = new Uint32Array(1), max = Math.floor(0x100000000 / n) * n;
  do crypto.getRandomValues(a); while (a[0] >= max);
  return a[0] % n;
}
export const SETS = {
  lower: 'abcdefghijklmnopqrstuvwxyz', upper: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', digits: '0123456789',
  symbols: '!@#$%^&*()-_=+[]{};:,.<>/?~',
};
const AMBIGUOUS = 'Il1O0o|`\'"';

export function generatePassword({ length = 20, lower = true, upper = true, digits = true, symbols = true, extra = '', excludeAmbiguous = false, exclude = '', requireEach = true } = {}) {
  const bad = new Set((exclude + (excludeAmbiguous ? AMBIGUOUS : '')).split(''));
  const classes = [];
  for (const [on, set] of [[lower, SETS.lower], [upper, SETS.upper], [digits, SETS.digits], [symbols, SETS.symbols], [!!extra, extra]]) {
    if (!on) continue;
    const s = [...new Set(set.split(''))].filter((c) => !bad.has(c));
    if (s.length) classes.push(s);
  }
  if (!classes.length) throw new Error('Pick at least one character type');
  length = Math.max(1, Math.min(512, length | 0));
  const all = [...new Set(classes.flat())];
  const out = [];
  if (requireEach && length >= classes.length) for (const c of classes) out.push(c[randInt(c.length)]);
  while (out.length < length) out.push(all[randInt(all.length)]);
  for (let i = out.length - 1; i > 0; i--) { const j = randInt(i + 1); [out[i], out[j]] = [out[j], out[i]]; }
  return out.join('');
}
export function generatePassphrase({ words = 5, separator = '-', capitalize = false, number = false } = {}) {
  const w = [];
  for (let i = 0; i < Math.max(2, Math.min(20, words)); i++) { let x = wordlist[randInt(wordlist.length)]; if (capitalize) x = x[0].toUpperCase() + x.slice(1); w.push(x); }
  if (number) w[randInt(w.length)] += String(randInt(10));
  return w.join(separator);
}

const COMMON = new Set(('password 123456 12345678 123456789 1234567890 qwerty qwertyuiop abc123 letmein welcome admin iloveyou monkey dragon football baseball master login princess sunshine shadow superman trustno1 passw0rd p@ssw0rd password1 password123 000000 111111 654321 1q2w3e4r qazwsx zaq12wsx changeme secret hello freedom whatever starwars batman test guest').split(' '));
const WORDS = new Set(wordlist);
const ROWS = ['qwertyuiop', 'asdfghjkl', 'zxcvbnm', 'abcdefghijklmnopqrstuvwxyz', '0123456789'];

/** Rough entropy estimate in bits. Deliberately conservative; it is a nudge, not a guarantee. */
export function estimate(pw) {
  if (!pw) return { bits: 0, label: 'empty', score: 0 };
  const lower = pw.toLowerCase();
  let bits;
  if (COMMON.has(lower)) bits = 6;
  else {
    let pool = 0;
    if (/[a-z]/.test(pw)) pool += 26; if (/[A-Z]/.test(pw)) pool += 26; if (/\d/.test(pw)) pool += 10; if (/[ -\/:-@\[-`{-~]/.test(pw)) pool += 33; if (/[^\x00-\x7f]/.test(pw)) pool += 100;
    const per = Math.log2(Math.max(pool, 2));
    bits = 0;
    const chars = [...pw];
    for (let i = 0; i < chars.length;) {
      // dictionary word (4+ letters)?
      const m = /^[a-zA-Z]{4,}/.exec(pw.slice(i));
      if (m && WORDS.has(m[0].toLowerCase())) { bits += 11 + (m[0][0] !== m[0][0].toLowerCase() ? 1 : 0); i += m[0].length; continue; }
      const c = chars[i], p = chars[i - 1];
      if (i > 0 && c === p) bits += 0.3;
      else if (i > 0 && ROWS.some((r) => { const a = r.indexOf(p.toLowerCase()), b = r.indexOf(c.toLowerCase()); return a >= 0 && b >= 0 && Math.abs(a - b) === 1; })) bits += 1.5;
      else bits += per;
      i++;
    }
  }
  const label = bits < 28 ? 'very weak' : bits < 45 ? 'weak' : bits < 60 ? 'fair' : bits < 80 ? 'good' : 'strong';
  return { bits: Math.round(bits), label, score: bits < 28 ? 0 : bits < 45 ? 1 : bits < 60 ? 2 : bits < 80 ? 3 : 4 };
}
