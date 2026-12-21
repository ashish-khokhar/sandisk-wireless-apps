import { sha256 } from './lib/crypto.js';
import { hex } from './kdbx/format.js';
/** KeePass XML key file v2.0 (what KeePassXC creates). */
export function generateKeyfile() {
  const key = crypto.getRandomValues(new Uint8Array(32));
  const hx = hex(key).toUpperCase();
  const hash = hex(sha256(key)).slice(0, 8).toUpperCase();
  const groups = hx.match(/.{8}/g);
  const text = `<?xml version="1.0" encoding="UTF-8"?>\n<KeyFile>\n\t<Meta>\n\t\t<Version>2.0</Version>\n\t</Meta>\n\t<Key>\n\t\t<Data Hash="${hash}">\n\t\t\t${groups.slice(0, 4).join(' ')}\n\t\t\t${groups.slice(4).join(' ')}\n\t\t</Data>\n\t</Key>\n</KeyFile>\n`;
  return new TextEncoder().encode(text);
}
