// Minimal XML tree for KDBX: nodes are {n: name, a: {attrs}, c: [child nodes], t: text}.
// Order-preserving and lossless for unknown elements, which is what keeps other KeePass clients' data intact.

const ENT = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
const decode = (s) => s.replace(/&(#x[0-9a-fA-F]+|#\d+|lt|gt|amp|quot|apos);/g, (m, g) => {
  if (g[0] === '#') return String.fromCodePoint(g[1] === 'x' ? parseInt(g.slice(2), 16) : parseInt(g.slice(1), 10));
  return ENT[g];
});

export function parseXml(src) {
  let i = 0;
  const n = src.length;
  const stack = [];
  let root = null;
  const err = (m) => { throw new Error(`XML error at ${i}: ${m}`); };
  if (src.charCodeAt(0) === 0xfeff) i = 1;
  while (i < n) {
    if (src[i] !== '<') { // text
      const j = src.indexOf('<', i); const end = j < 0 ? n : j;
      const top = stack[stack.length - 1];
      if (top) top._txt += src.slice(i, end);
      i = end; continue;
    }
    if (src.startsWith('<!--', i)) { const j = src.indexOf('-->', i + 4); if (j < 0) err('unterminated comment'); i = j + 3; continue; }
    if (src.startsWith('<![CDATA[', i)) { const j = src.indexOf(']]>', i); if (j < 0) err('unterminated CDATA'); const top = stack[stack.length - 1]; if (top) top._cd = (top._cd || '') + src.slice(i + 9, j); i = j + 3; continue; }
    if (src[i + 1] === '?' || src[i + 1] === '!') { const j = src.indexOf('>', i); if (j < 0) err('bad declaration'); i = j + 1; continue; }
    if (src[i + 1] === '/') { // close tag
      const j = src.indexOf('>', i); const name = src.slice(i + 2, j).trim();
      const node = stack.pop();
      if (!node || node.n !== name) err(`mismatched </${name}>`);
      finish(node);
      i = j + 1; continue;
    }
    // open tag
    let j = i + 1;
    while (j < n && !/[\s/>]/.test(src[j])) j++;
    const node = { n: src.slice(i + 1, j), a: {}, c: [], t: '', _txt: '' };
    for (;;) {
      while (j < n && /\s/.test(src[j])) j++;
      if (src[j] === '>' || (src[j] === '/' && src[j + 1] === '>')) break;
      let k = j; while (k < n && !/[\s=]/.test(src[k])) k++;
      const an = src.slice(j, k);
      while (/\s/.test(src[k])) k++;
      if (src[k] !== '=') err('bad attribute');
      k++; while (/\s/.test(src[k])) k++;
      const q = src[k]; if (q !== '"' && q !== "'") err('unquoted attribute');
      const e = src.indexOf(q, k + 1);
      node.a[an] = decode(src.slice(k + 1, e));
      j = e + 1;
    }
    const parent = stack[stack.length - 1];
    if (parent) parent.c.push(node); else if (root) err('multiple roots'); else root = node;
    if (src[j] === '/') { finish(node); i = j + 2; } else { stack.push(node); i = j + 1; }
  }
  if (stack.length) err('unclosed element');
  if (!root) err('no root');
  return root;
  function finish(node) {
    // leaf elements keep their text exactly; elements with children ignore whitespace between them
    node.t = node.c.length ? '' : decode((node._txt || '')) + (node._cd || '');
    delete node._txt; delete node._cd;
  }
}

// characters XML 1.0 cannot carry
const BAD = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;
const escT = (s) => s.replace(BAD, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\r/g, '&#13;');
const escA = (s) => s.replace(BAD, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;').replace(/\r/g, '&#13;').replace(/\n/g, '&#10;').replace(/\t/g, '&#9;');

export function serializeXml(root) {
  const out = ['<?xml version="1.0" encoding="utf-8" standalone="yes"?>\n'];
  (function w(nd) {
    out.push('<', nd.n);
    for (const k in nd.a) out.push(' ', k, '="', escA(nd.a[k]), '"');
    out.push('>');
    if (nd.c.length) for (const ch of nd.c) w(ch); else out.push(escT(nd.t || ''));
    out.push('</', nd.n, '>');
  })(root);
  return out.join('');
}

// --- tree helpers -----------------------------------------------------------
export const el = (n, t = '', a = {}, c = []) => ({ n, a, c, t });
export const kid = (nd, name) => nd.c.find((x) => x.n === name);
export const kids = (nd, name) => nd.c.filter((x) => x.n === name);
export const txt = (nd, name, d = '') => { const k = kid(nd, name); return k ? k.t : d; };
export function setTxt(nd, name, value, before) {
  let k = kid(nd, name);
  if (!k) { k = el(name); if (before) { const i = nd.c.findIndex((x) => before.includes(x.n)); if (i >= 0) nd.c.splice(i, 0, k); else nd.c.push(k); } else nd.c.push(k); }
  k.t = String(value); k.c = [];
  return k;
}
export const rm = (nd, child) => { const i = nd.c.indexOf(child); if (i >= 0) nd.c.splice(i, 1); };
export const clone = (nd) => JSON.parse(JSON.stringify(nd));
