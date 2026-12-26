#!/usr/bin/env node
/**
 * Generates the app icons from code so no binary asset has to be hand-kept.
 *
 * Mark: a warm amber rounded square with a white "M" cut out, matching the rail
 * logo. Rasterised here with a tiny PNG encoder (zlib + CRC), then packed into
 * an ICO that embeds PNG frames, which Windows Vista and later accept.
 */
import { deflateSync } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.resolve(here, '..', 'src-tauri', 'icons');
mkdirSync(outDir, { recursive: true });

const BG = [240, 162, 74, 255]; // --accent
const FG = [26, 18, 7, 255]; // --accent-contrast

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

/** Is (x, y) inside a rounded square of the given size? */
function insideRoundedSquare(x, y, size, radius) {
  const cx = Math.min(Math.max(x, radius), size - radius);
  const cy = Math.min(Math.max(y, radius), size - radius);
  return (x - cx) ** 2 + (y - cy) ** 2 <= radius ** 2;
}

/**
 * The M glyph, defined in a 0..1 unit box as strokes, and tested by distance so
 * it stays crisp at 32px without a font.
 */
function onGlyph(u, v) {
  const left = 0.28;
  const right = 0.72;
  const top = 0.3;
  const bottom = 0.7;
  const width = 0.075;
  // Two verticals.
  if (u >= left - width / 2 && u <= left + width / 2 && v >= top && v <= bottom) return true;
  if (u >= right - width / 2 && u <= right + width / 2 && v >= top && v <= bottom) return true;
  // Two diagonals meeting in the middle.
  const half = bottom - top;
  const t = (v - top) / half; // 0 at top, 1 at bottom
  const diagA = left + (0.5 - left) * t;
  const diagB = right - (right - 0.5) * t;
  if (v >= top && v <= bottom && Math.abs(u - diagA) <= width / 2) return true;
  if (v >= top && v <= bottom && Math.abs(u - diagB) <= width / 2) return true;
  return false;
}

function renderPng(size) {
  const raw = Buffer.alloc(size * (size * 4 + 1));
  const radius = size * 0.22;
  // 4x4 supersampling for smooth edges at small sizes.
  const samples = 4;
  for (let y = 0; y < size; y++) {
    const rowStart = y * (size * 4 + 1);
    raw[rowStart] = 0; // filter: none
    for (let x = 0; x < size; x++) {
      let bgHits = 0;
      let fgHits = 0;
      for (let sy = 0; sy < samples; sy++) {
        for (let sx = 0; sx < samples; sx++) {
          const px = x + (sx + 0.5) / samples;
          const py = y + (sy + 0.5) / samples;
          if (!insideRoundedSquare(px, py, size, radius)) continue;
          bgHits++;
          if (onGlyph(px / size, py / size)) fgHits++;
        }
      }
      const total = samples * samples;
      const alpha = Math.round((bgHits / total) * 255);
      const fg = fgHits / Math.max(bgHits, 1);
      const offset = rowStart + 1 + x * 4;
      raw[offset] = Math.round(BG[0] * (1 - fg) + FG[0] * fg);
      raw[offset + 1] = Math.round(BG[1] * (1 - fg) + FG[1] * fg);
      raw[offset + 2] = Math.round(BG[2] * (1 - fg) + FG[2] * fg);
      raw[offset + 3] = alpha;
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** ICO with PNG-compressed frames (supported by Windows Vista and later). */
function buildIco(frames) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2); // icon
  header.writeUInt16LE(frames.length, 4);

  const entries = [];
  let offset = 6 + frames.length * 16;
  for (const { size, png } of frames) {
    const entry = Buffer.alloc(16);
    entry[0] = size >= 256 ? 0 : size;
    entry[1] = size >= 256 ? 0 : size;
    entry[2] = 0; // palette
    entry[3] = 0;
    entry.writeUInt16LE(1, 4); // colour planes
    entry.writeUInt16LE(32, 6); // bits per pixel
    entry.writeUInt32LE(png.length, 8);
    entry.writeUInt32LE(offset, 12);
    offset += png.length;
    entries.push(entry);
  }
  return Buffer.concat([header, ...entries, ...frames.map((f) => f.png)]);
}

const targets = [
  ['32x32.png', 32],
  ['128x128.png', 128],
  ['128x128@2x.png', 256],
  ['icon.png', 512],
];
const rendered = new Map();
for (const [name, size] of targets) {
  const png = renderPng(size);
  rendered.set(size, png);
  writeFileSync(path.join(outDir, name), png);
  console.log(`wrote ${name} (${size}px)`);
}

const icoFrames = [16, 32, 48, 64, 128, 256].map((size) => {
  const png = rendered.get(size) ?? renderPng(size);
  return { size, png };
});
writeFileSync(path.join(outDir, 'icon.ico'), buildIco(icoFrames));
console.log('wrote icon.ico');
