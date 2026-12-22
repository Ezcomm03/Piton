// Génère les icônes PNG de CLIMB sans dépendance (node tools/make-icons.mjs).
import { writeFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';

const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc = (buf) => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };

function png(size, pixel) {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    for (let x = 0; x < size; x++) {
      const [r, g, b] = pixel(x, y, size);
      const o = y * (size * 4 + 1) + 1 + x * 4; raw[o] = r; raw[o + 1] = g; raw[o + 2] = b; raw[o + 3] = 255;
    }
  }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

const inPoly = (px, py, poly) => { let ins = false; for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) { const [xi, yi] = poly[i]; const [xj, yj] = poly[j]; if ((yi > py) !== (yj > py) && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) ins = !ins; } return ins; };
// Coordonnées normalisées 0..1
const back = [[0.14, 0.74], [0.40, 0.40], [0.50, 0.52], [0.66, 0.30], [0.86, 0.74]];
const front = [[0.14, 0.74], [0.40, 0.40], [0.56, 0.60], [0.66, 0.48], [0.86, 0.74]];
const arrow = [[0.60, 0.20], [0.80, 0.20], [0.80, 0.40], [0.74, 0.34], [0.60, 0.48], [0.56, 0.44], [0.70, 0.30], [0.64, 0.24]];
const BG = [11, 17, 27]; const BG2 = [18, 53, 40]; const G1 = [34, 176, 125]; const G2 = [123, 224, 182]; const W = [232, 237, 245];
const mix = (a, b, t) => a.map((v, i) => Math.round(v + (b[i] - v) * t));

function shade(u, v) {
  if (inPoly(u, v, arrow)) return W;
  if (inPoly(u, v, front)) return mix(G1, G2, (0.74 - v) / 0.44);
  if (inPoly(u, v, back)) return mix(G1, BG, 0.45);
  return mix(BG2, BG, Math.min(1, (u + v) / 1.3));
}

for (const [name, size] of [['icon-192', 192], ['icon-512', 512], ['apple-touch-icon', 180]]) {
  const SS = 3;
  const buf = png(size, (x, y, s) => {
    const acc = [0, 0, 0];
    for (let i = 0; i < SS; i++) for (let j = 0; j < SS; j++) {
      const c = shade((x + (i + 0.5) / SS) / s, (y + (j + 0.5) / SS) / s);
      acc[0] += c[0]; acc[1] += c[1]; acc[2] += c[2];
    }
    return acc.map((v) => Math.round(v / (SS * SS)));
  });
  writeFileSync(new URL(`../icons/${name}.png`, import.meta.url), buf);
}
console.log('icônes générées');
