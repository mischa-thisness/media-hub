#!/usr/bin/env node
/**
 * Cross-platform MediaHub icon generator (zero dependencies, pure Node.js).
 * Recreates the exact obsidian-indigo squircle + cyan/violet aura + frosted medallion +
 * rounded white play prism from make_icon.swift and packs a multi-resolution Windows .ico
 * (16, 24, 32, 48, 64, 128, 256 px PNG-in-ICO) plus optional PNG output.
 *
 * Usage:
 *   node scripts/make-icon.mjs [output.ico] [optional-preview.png]
 */

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const SIZES = [16, 24, 32, 48, 64, 128, 256];

function clamp(v, lo = 0, hi = 1) {
  return v < lo ? lo : v > hi ? hi : v;
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

// Standard Porter-Duff source-over compositing in straight alpha [r,g,b,a]
function blendOver(dst, sr, sg, sb, sa) {
  if (sa <= 0) return;
  const da = dst[3];
  const outA = sa + da * (1 - sa);
  if (outA <= 1e-6) return;
  dst[0] = (sr * sa + dst[0] * da * (1 - sa)) / outA;
  dst[1] = (sg * sa + dst[1] * da * (1 - sa)) / outA;
  dst[2] = (sb * sa + dst[2] * da * (1 - sa)) / outA;
  dst[3] = outA;
}

// Signed distance to axis-aligned rounded rectangle centered at (cx, cy)
function sdRoundRect(px, py, cx, cy, halfW, halfH, r) {
  const qx = Math.abs(px - cx) - (halfW - r);
  const qy = Math.abs(py - cy) - (halfH - r);
  const mx = Math.max(qx, 0);
  const my = Math.max(qy, 0);
  return Math.hypot(mx, my) + Math.min(Math.max(qx, qy), 0) - r;
}

// Signed distance to a triangle (negative inside, positive outside)
function sdTriangle(px, py, ax, ay, bx, by, cx, cy) {
  const e0x = bx - ax, e0y = by - ay;
  const e1x = cx - bx, e1y = cy - by;
  const e2x = ax - cx, e2y = ay - cy;

  const v0x = px - ax, v0y = py - ay;
  const v1x = px - bx, v1y = py - by;
  const v2x = px - cx, v2y = py - cy;

  const t0 = clamp((v0x * e0x + v0y * e0y) / (e0x * e0x + e0y * e0y));
  const t1 = clamp((v1x * e1x + v1y * e1y) / (e1x * e1x + e1y * e1y));
  const t2 = clamp((v2x * e2x + v2y * e2y) / (e2x * e2x + e2y * e2y));

  const pq0x = v0x - e0x * t0, pq0y = v0y - e0y * t0;
  const pq1x = v1x - e1x * t1, pq1y = v1y - e1y * t1;
  const pq2x = v2x - e2x * t2, pq2y = v2y - e2y * t2;

  const s = Math.sign(e0x * e2y - e0y * e2x) || 1;
  const d0 = pq0x * pq0x + pq0y * pq0y;
  const d1 = pq1x * pq1x + pq1y * pq1y;
  const d2 = pq2x * pq2x + pq2y * pq2y;

  const c0 = s * (v0x * e0y - v0y * e0x);
  const c1 = s * (v1x * e1y - v1y * e1x);
  const c2 = s * (v2x * e2y - v2y * e2x);

  const dist = Math.sqrt(Math.min(d0, d1, d2));
  const inside = c0 > 0 && c1 > 0 && c2 > 0;
  return inside ? -dist : dist;
}

// Compute inset triangle vertices by shifting each edge inward by `r`
function insetTriangle(p1, p2, p3, r) {
  const pts = [p1, p2, p3];
  const area2 = (p2[0] - p1[0]) * (p3[1] - p1[1]) - (p2[1] - p1[1]) * (p3[0] - p1[0]);
  const sign = area2 >= 0 ? 1 : -1;

  // Offset lines: a*x + b*y = c (inward normal points inside)
  const lines = [];
  for (let i = 0; i < 3; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % 3];
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const len = Math.hypot(dx, dy);
    const nx = (-dy / len) * sign;
    const ny = (dx / len) * sign;
    const c = nx * a[0] + ny * a[1] + r;
    lines.push([nx, ny, c]);
  }

  const out = [];
  for (let i = 0; i < 3; i++) {
    const [a1, b1, c1] = lines[(i + 2) % 3];
    const [a2, b2, c2] = lines[i];
    const det = a1 * b2 - a2 * b1;
    out.push([(c1 * b2 - c2 * b1) / det, (a1 * c2 - a2 * c1) / det]);
  }
  return out;
}

function renderRgba(size) {
  const buf = Buffer.alloc(size * size * 4);
  const s = size;
  const pad = s * 0.085;
  const rectX = pad;
  const rectY = pad;
  const rectW = s - pad * 2;
  const rectH = s - pad * 2;
  const midX = rectX + rectW / 2;
  const midY = rectY + rectH / 2;
  const halfW = rectW / 2;
  const halfH = rectH / 2;
  const corner = rectW * 0.225;

  const ringRadius = rectW * 0.31;
  const ringStroke = Math.max(1.2, s * 0.012);
  const rimStroke = Math.max(1.0, s * 0.01);

  const playCx = midX + rectW * 0.025;
  const playCy = midY;
  const triR = rectW * 0.175;
  const p1 = [playCx - triR * 0.72, playCy - triR * 0.88];
  const p2 = [playCx + triR * 0.98, playCy];
  const p3 = [playCx - triR * 0.72, playCy + triR * 0.88];
  const playRad = s * 0.036;
  const [q1, q2, q3] = insetTriangle(p1, p2, p3, playRad);

  const auraCx = rectX + rectW - rectW * 0.22;
  const auraCy = rectY + rectH * 0.18;
  const auraR = rectW * 0.78;

  const warmCx = rectX + rectW * 0.2;
  const warmCy = rectY + rectH - rectH * 0.2;
  const warmR = rectW * 0.58;

  const aa = size <= 64 ? 4 : size <= 128 ? 3 : 2;
  const invAa = 1 / aa;
  const invSamples = 1 / (aa * aa);

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let accR = 0, accG = 0, accB = 0, accA = 0;

      for (let sy = 0; sy < aa; sy++) {
        for (let sx = 0; sx < aa; sx++) {
          const px = x + (sx + 0.5) * invAa;
          const py = y + (sy + 0.5) * invAa;
          const col = [0, 0, 0, 0];

          // 1. Soft squircle drop shadow (offset down by 0.025*s)
          const sdShadow = sdRoundRect(px, py - s * 0.025, midX, midY, halfW, halfH, corner);
          if (sdShadow < s * 0.075) {
            const blurSigma = Math.max(0.8, s * 0.026);
            const t = sdShadow <= 0 ? 1 : Math.exp(-(sdShadow * sdShadow) / (2 * blurSigma * blurSigma));
            blendOver(col, 0, 0, 0, 0.45 * t);
          }

          // 2. Squircle interior
          const sdSq = sdRoundRect(px, py, midX, midY, halfW, halfH, corner);
          if (sdSq <= 0.5) {
            const cov = clamp(0.5 - sdSq, 0, 1);

            // Base obsidian-indigo diagonal gradient (top-left -> bottom-right)
            const tDiag = clamp(((px - rectX) / rectW + (py - rectY) / rectH) * 0.5, 0, 1);
            let br, bg, bb;
            if (tDiag < 0.55) {
              const u = tDiag / 0.55;
              br = lerp(0.11, 0.055, u);
              bg = lerp(0.13, 0.068, u);
              bb = lerp(0.24, 0.115, u);
            } else {
              const u = (tDiag - 0.55) / 0.45;
              br = lerp(0.055, 0.035, u);
              bg = lerp(0.068, 0.042, u);
              bb = lerp(0.115, 0.075, u);
            }
            const inner = [br, bg, bb, 1];

            // Top-right luminous indigo -> cyan aura
            const da = clamp(Math.hypot(px - auraCx, py - auraCy) / auraR, 0, 1);
            if (da < 1) {
              if (da < 0.48) {
                const u = da / 0.48;
                blendOver(inner, lerp(0.36, 0.18, u), lerp(0.42, 0.78, u), lerp(0.98, 0.95, u), lerp(0.55, 0.22, u));
              } else {
                const u = (da - 0.48) / 0.52;
                blendOver(inner, lerp(0.18, 0.10, u), lerp(0.78, 0.12, u), lerp(0.95, 0.25, u), lerp(0.22, 0.0, u));
              }
            }

            // Bottom-left subtle violet warmth
            const dw = clamp(Math.hypot(px - warmCx, py - warmCy) / warmR, 0, 1);
            if (dw < 1) {
              blendOver(inner, 0.58, 0.26, 0.96, 0.38 * (1 - dw));
            }

            // Frosted center medallion circle + luminous rim
            const distCenter = Math.hypot(px - midX, py - midY);
            const sdRingFill = distCenter - ringRadius;
            if (sdRingFill < 0.5) {
              blendOver(inner, 1, 1, 1, 0.075 * clamp(0.5 - sdRingFill, 0, 1));
            }
            const sdRingEdge = Math.abs(distCenter - ringRadius) - ringStroke * 0.5;
            if (sdRingEdge < 0.5) {
              blendOver(inner, 0.56, 0.72, 1.0, 0.38 * clamp(0.5 - sdRingEdge, 0, 1));
            }

            // Play prism soft blue glow
            const sdPlayGlow = sdTriangle(px, py - s * 0.015, q1[0], q1[1], q2[0], q2[1], q3[0], q3[1]) - playRad;
            if (sdPlayGlow < s * 0.08) {
              const gSigma = Math.max(0.7, s * 0.024);
              const gt = sdPlayGlow <= 0 ? 1 : Math.exp(-(sdPlayGlow * sdPlayGlow) / (2 * gSigma * gSigma));
              blendOver(inner, 0.32, 0.56, 1.0, 0.58 * gt);
            }

            // Rounded white -> ice-blue play prism
            const sdPlay = sdTriangle(px, py, q1[0], q1[1], q2[0], q2[1], q3[0], q3[1]) - playRad;
            if (sdPlay < 0.5) {
              const pt = clamp(((px - (playCx - triR)) / (2 * triR) + (py - (playCy - triR)) / (2 * triR)) * 0.5, 0, 1);
              blendOver(inner, lerp(1.0, 0.84, pt), lerp(1.0, 0.92, pt), 1.0, clamp(0.5 - sdPlay, 0, 1));
            }

            // Specular inner rim along squircle border
            const sdRim = Math.abs(sdSq + rimStroke * 0.5) - rimStroke * 0.5;
            if (sdRim < 0.5) {
              blendOver(inner, 1, 1, 1, 0.16 * clamp(0.5 - sdRim, 0, 1));
            }

            blendOver(col, inner[0], inner[1], inner[2], cov);
          }

          // Premultiplied accumulation for clean anti-aliasing
          accR += col[0] * col[3];
          accG += col[1] * col[3];
          accB += col[2] * col[3];
          accA += col[3];
        }
      }

      const finalA = accA * invSamples;
      const idx = (y * size + x) * 4;
      if (finalA > 1e-6) {
        buf[idx] = Math.round(clamp((accR * invSamples) / finalA) * 255);
        buf[idx + 1] = Math.round(clamp((accG * invSamples) / finalA) * 255);
        buf[idx + 2] = Math.round(clamp((accB * invSamples) / finalA) * 255);
        buf[idx + 3] = Math.round(clamp(finalA) * 255);
      }
    }
  }
  return buf;
}

// CRC32 table for PNG chunk encoding
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function encodePng(width, height, rgba) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter None
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const compressed = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function packIco(entries) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type 1 = ICO
  header.writeUInt16LE(entries.length, 4);

  const dir = Buffer.alloc(entries.length * 16);
  let offset = 6 + dir.length;
  for (let i = 0; i < entries.length; i++) {
    const { size, png } = entries[i];
    const base = i * 16;
    dir[base] = size >= 256 ? 0 : size;
    dir[base + 1] = size >= 256 ? 0 : size;
    dir[base + 2] = 0; // palette count
    dir[base + 3] = 0; // reserved
    dir.writeUInt16LE(1, base + 4); // color planes
    dir.writeUInt16LE(32, base + 6); // bpp
    dir.writeUInt32LE(png.length, base + 8);
    dir.writeUInt32LE(offset, base + 12);
    offset += png.length;
  }
  return Buffer.concat([header, dir, ...entries.map((e) => e.png)]);
}

const outIco = path.resolve(process.argv[2] || path.join('windows', 'MediaHubApp', 'MediaHub.ico'));
const outPreviewPng = process.argv[3] ? path.resolve(process.argv[3]) : null;

const entries = SIZES.map((size) => {
  const rgba = renderRgba(size);
  return { size, png: encodePng(size, size, rgba) };
});

fs.mkdirSync(path.dirname(outIco), { recursive: true });
fs.writeFileSync(outIco, packIco(entries));
console.log(`Generated ${outIco} (${entries.length} sizes: ${SIZES.join(', ')}px)`);

if (outPreviewPng) {
  const largest = entries[entries.length - 1];
  fs.mkdirSync(path.dirname(outPreviewPng), { recursive: true });
  fs.writeFileSync(outPreviewPng, largest.png);
  console.log(`Generated ${outPreviewPng} (${largest.size}x${largest.size})`);
}
