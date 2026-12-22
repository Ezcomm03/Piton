// Génère le logo Piton (PNG + SVG) sans dépendance : node tools/make-icons.mjs
// Un piton d'escalade planté dans la roche, avec son anneau : le point qui sécurise la montée.
import { writeFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';

// ---------- Géométrie (coordonnées 0..1) ----------
const ROCK = [[0, 0], [0.25, 0], [0.29, 0.16], [0.23, 0.33], [0.30, 0.50], [0.26, 0.68], [0.32, 0.85], [0.28, 1], [0, 1]];
const BLADE = [[0.10, 0.385], [0.10, 0.405], [0.56, 0.425], [0.56, 0.345]]; // lame effilée, plantée dans la paroi
const EYE = { cx: 0.60, cy: 0.385, r: 0.125, hole: 0.058 };                // tête percée
const RING = { cx: 0.60, cy: 0.585, r: 0.20, w: 0.046 };                   // anneau qui pend dans l'œil

const C = {
  bg1: [18, 53, 40], bg2: [11, 17, 27], rock: [27, 37, 54], rockEdge: [38, 50, 71],
  steel1: [240, 244, 250], steel2: [150, 163, 184], g1: [34, 176, 125], g2: [123, 224, 182],
};
const hex = (c) => `#${c.map((v) => v.toString(16).padStart(2, '0')).join('')}`;
const mix = (a, b, t) => a.map((v, i) => Math.round(v + (b[i] - v) * Math.max(0, Math.min(1, t))));
const inPoly = (px, py, poly) => { let ins = false; for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) { const [xi, yi] = poly[i]; const [xj, yj] = poly[j]; if ((yi > py) !== (yj > py) && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) ins = !ins; } return ins; };
const dist = (x, y, cx, cy) => Math.hypot(x - cx, y - cy);

function shade(u, v) {
  const dr = dist(u, v, RING.cx, RING.cy);
  const onRing = Math.abs(dr - RING.r) < RING.w / 2;
  const de = dist(u, v, EYE.cx, EYE.cy);
  const onEye = de < EYE.r && de > EYE.hole;
  const inHole = de <= EYE.hole;
  // L'anneau passe DANS le trou : dessiné derrière la tête sauf dans le trou et au-dessus d'elle.
  const ringFront = onRing && (inHole || de >= EYE.r || u < EYE.cx);
  if (ringFront) return mix(C.g2, C.g1, (v - 0.12) / 0.3);
  if (onEye) return mix(C.steel1, C.steel2, (u + v - 0.8) / 0.4);
  if (inPoly(u, v, BLADE) && !inPoly(u, v, ROCK)) return mix(C.steel1, C.steel2, (u - v + 0.4) / 0.5);
  if (onRing) return mix(C.g2, C.g1, (v - 0.12) / 0.3);
  if (inPoly(u, v, ROCK)) return mix(C.rockEdge, C.rock, (0.3 - u) * 5 + v * 0.3);
  return mix(C.bg1, C.bg2, (u + v) / 1.3);
}

// ---------- PNG ----------
const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc = (buf) => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
function png(size) {
  const SS = 4; const row = size * 4 + 1; const raw = Buffer.alloc(row * size);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const acc = [0, 0, 0];
    for (let i = 0; i < SS; i++) for (let j = 0; j < SS; j++) {
      const c = shade((x + (i + 0.5) / SS) / size, (y + (j + 0.5) / SS) / size);
      acc[0] += c[0]; acc[1] += c[1]; acc[2] += c[2];
    }
    const o = y * row + 1 + x * 4;
    raw[o] = Math.round(acc[0] / SS ** 2); raw[o + 1] = Math.round(acc[1] / SS ** 2); raw[o + 2] = Math.round(acc[2] / SS ** 2); raw[o + 3] = 255;
  }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

// ---------- SVG (même dessin, pour l'en-tête et le favicon) ----------
const P = (pts) => pts.map(([x, y]) => `${(x * 100).toFixed(1)},${(y * 100).toFixed(1)}`).join(' ');
const s = (n) => (n * 100).toFixed(1);
function svg(withBg) {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">
<defs>
<linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${hex(C.bg1)}"/><stop offset=".75" stop-color="${hex(C.bg2)}"/></linearGradient>
<linearGradient id="st" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${hex(C.steel1)}"/><stop offset="1" stop-color="${hex(C.steel2)}"/></linearGradient>
<linearGradient id="gr" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${hex(C.g2)}"/><stop offset="1" stop-color="${hex(C.g1)}"/></linearGradient>
<mask id="hole"><rect width="100" height="100" fill="#fff"/><circle cx="${s(EYE.cx)}" cy="${s(EYE.cy)}" r="${s(EYE.hole)}" fill="#000"/></mask>
<clipPath id="front"><circle cx="${s(EYE.cx)}" cy="${s(EYE.cy)}" r="${s(EYE.hole)}"/><rect x="0" y="0" width="${s(EYE.cx)}" height="100"/></clipPath>
</defs>
${withBg ? '<rect width="100" height="100" fill="url(#bg)"/>' : ''}
<circle cx="${s(RING.cx)}" cy="${s(RING.cy)}" r="${s(RING.r)}" fill="none" stroke="url(#gr)" stroke-width="${s(RING.w)}"/>
<polygon points="${P(BLADE)}" fill="url(#st)"/>
<circle cx="${s(EYE.cx)}" cy="${s(EYE.cy)}" r="${s(EYE.r)}" fill="url(#st)" mask="url(#hole)"/>
<circle cx="${s(RING.cx)}" cy="${s(RING.cy)}" r="${s(RING.r)}" fill="none" stroke="url(#gr)" stroke-width="${s(RING.w)}" clip-path="url(#front)"/>
<polygon points="${P(ROCK)}" fill="${hex(C.rock)}"/>
</svg>
`;
}

for (const [name, size] of [['icon-192', 192], ['icon-512', 512], ['apple-touch-icon', 180]]) {
  writeFileSync(new URL(`../icons/${name}.png`, import.meta.url), png(size));
}
writeFileSync(new URL('../icons/logo.svg', import.meta.url), svg(true));
writeFileSync(new URL('../icons/mark.svg', import.meta.url), svg(false));
console.log('logo généré');
