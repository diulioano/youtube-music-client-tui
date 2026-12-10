// Album covers: download, crop to a square, and turn into terminal cells.
//
// Two ways to show a cover:
// - Real pixels (kitty / sixel graphics) through OpenTUI's ImageRenderable, using `Cover.image`.
// - Character cells, for terminals without graphics and for the ASCII animations: each cell is
//   a quadrant-block glyph (▘▝▀▖▌▞▛▗▚▐▜▄▙▟█) that shows 2x2 sub-pixels with the two colors
//   that fit them best, twice the detail of plain half blocks.

import { NativeImage } from "@opentui/core";
import type { Track } from "./ytmusic";
import { rgb, mix, luma } from "./util";

export interface Cover {
  /** The square crop at source resolution, for graphics protocols. */
  image: NativeImage;
  accent: number;
  sized: Map<string, Uint8Array>;
  quads: Map<string, Quads>;
}

/** Per-cell glyph and colors for a cover drawn with quadrant blocks. */
export interface Quads {
  cols: number;
  rows: number;
  ch: string[];
  fg: Int32Array;
  bg: Int32Array;
}

const cache = new Map<string, Promise<Cover | null>>();
const ready = new Map<string, Cover>();

export function coverNow(id: string): Cover | undefined {
  return ready.get(id);
}

export function getCover(track: Track): Promise<Cover | null> {
  return getCoverFor(track.id, [
    track.thumb,
    `https://i.ytimg.com/vi/${track.id}/maxresdefault.jpg`,
    `https://i.ytimg.com/vi/${track.id}/hqdefault.jpg`,
  ]);
}

/** Loads the first URL that works and caches the result under `key`. */
export function getCoverFor(key: string, urls: (string | undefined)[]): Promise<Cover | null> {
  let p = cache.get(key);
  if (!p) {
    p = loadAny(urls.filter(Boolean) as string[]).then((c) => {
      if (c) ready.set(key, c);
      else cache.delete(key); // retry next time
      return c;
    });
    cache.set(key, p);
  }
  return p;
}

async function loadAny(urls: string[]): Promise<Cover | null> {
  for (const url of urls) {
    try {
      return await load(url);
    } catch {}
  }
  return null;
}

async function load(url: string): Promise<Cover> {
  const img = await NativeImage.load(url);
  try {
    const { width: w, height: h, stride, data } = img.raw("rgba8");
    const px = (x: number, y: number) => {
      const o = y * stride + x * 4;
      return data[o]! + data[o + 1]! + data[o + 2]!;
    };
    // Video thumbnails come letterboxed: trim dark bars before taking the centered square.
    const dark = 3 * 24;
    let top = 0, bottom = h - 1, left = 0, right = w - 1;
    const rowDark = (y: number) => {
      for (let x = 0; x < w; x += 4) if (px(x, y) > dark) return false;
      return true;
    };
    const colDark = (x: number) => {
      for (let y = top; y <= bottom; y += 4) if (px(x, y) > dark) return false;
      return true;
    };
    while (top < bottom - 8 && rowDark(top)) top++;
    while (bottom > top + 8 && rowDark(bottom)) bottom--;
    while (left < right - 8 && colDark(left)) left++;
    while (right > left + 8 && colDark(right)) right--;
    const cw = right - left + 1, ch = bottom - top + 1;
    const side = Math.min(cw, ch);
    const square = img.extract({ left: left + Math.floor((cw - side) / 2), top: top + Math.floor((ch - side) / 2), width: side, height: side });
    const cover: Cover = { image: square, accent: 0, sized: new Map(), quads: new Map() };
    cover.accent = accentOf(sizedPixels(cover, 64, 64));
    return cover;
  } finally {
    img.dispose();
  }
}

/**
 * The cover resampled to w x h RGB pixels: area-averaged by the native resizer, then lightly
 * sharpened, since averaging many source pixels into one cell softens edges a lot.
 */
export function sizedPixels(c: Cover, w: number, h: number): Uint8Array {
  const key = `${w}x${h}`;
  let s = c.sized.get(key);
  if (s) return s;
  const small = c.image.resize({ width: w, height: h, kernel: "area" });
  const out = new Uint8Array(w * h * 3);
  try {
    const raw = small.raw("rgba8");
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        const i = y * raw.stride + x * 4;
        const o = (y * w + x) * 3;
        out[o] = raw.data[i]!;
        out[o + 1] = raw.data[i + 1]!;
        out[o + 2] = raw.data[i + 2]!;
      }
  } finally {
    small.dispose();
  }
  s = w >= 24 ? sharpen(out, w, h, 0.45) : out;
  if (c.sized.size > 12) c.sized.clear();
  c.sized.set(key, s);
  return s;
}

/** Unsharp mask with a 3x3 box blur. */
function sharpen(src: Uint8Array, w: number, h: number, amount: number): Uint8Array {
  const out = new Uint8Array(src.length);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++)
      for (let k = 0; k < 3; k++) {
        let sum = 0, n = 0;
        for (let dy = -1; dy <= 1; dy++) {
          const yy = y + dy;
          if (yy < 0 || yy >= h) continue;
          for (let dx = -1; dx <= 1; dx++) {
            const xx = x + dx;
            if (xx < 0 || xx >= w) continue;
            sum += src[(yy * w + xx) * 3 + k]!;
            n++;
          }
        }
        const o = (y * w + x) * 3 + k;
        const v = src[o]! + amount * (src[o]! - sum / n);
        out[o] = v < 0 ? 0 : v > 255 ? 255 : v;
      }
  return out;
}

// Quadrant glyph for each mask of lit sub-pixels: bit 0 top-left, 1 top-right, 2 bottom-left, 3 bottom-right.
export const QUADRANTS = [" ", "▘", "▝", "▀", "▖", "▌", "▞", "▛", "▗", "▚", "▐", "▜", "▄", "▙", "▟", "█"];

const qr = new Int32Array(4), qg = new Int32Array(4), qb = new Int32Array(4);

/**
 * Picks the quadrant glyph and the two colors that best reproduce four sub-pixels
 * (top-left, top-right, bottom-left, bottom-right). Returns [glyph index, fg, bg].
 */
export function fitQuadrant(p0: number, p1: number, p2: number, p3: number, out: [number, number, number]) {
  const ps = [p0, p1, p2, p3];
  for (let i = 0; i < 4; i++) {
    qr[i] = (ps[i]! >> 16) & 255;
    qg[i] = (ps[i]! >> 8) & 255;
    qb[i] = ps[i]! & 255;
  }
  let best = Infinity, bestMask = 0, bestFg = 0, bestBg = 0;
  // Masks 1..7 cover every split of four pixels into two groups (bit 3 always on the bg side);
  // mask 0 is a single flat color.
  for (let mask = 0; mask < 8; mask++) {
    let fr = 0, fg = 0, fb = 0, fn = 0, br = 0, bg = 0, bb = 0, bn = 0;
    for (let i = 0; i < 4; i++) {
      if (mask & (1 << i)) { fr += qr[i]!; fg += qg[i]!; fb += qb[i]!; fn++; }
      else { br += qr[i]!; bg += qg[i]!; bb += qb[i]!; bn++; }
    }
    if (fn) { fr /= fn; fg /= fn; fb /= fn; }
    br /= bn; bg /= bn; bb /= bn;
    let err = 0;
    for (let i = 0; i < 4; i++) {
      const on = mask & (1 << i);
      const dr = qr[i]! - (on ? fr : br), dg = qg[i]! - (on ? fg : bg), db = qb[i]! - (on ? fb : bb);
      err += dr * dr * 0.3 + dg * dg * 0.59 + db * db * 0.11;
    }
    if (err < best - 1e-6) {
      best = err;
      bestMask = mask;
      bestFg = fn ? rgb(fr, fg, fb) : rgb(br, bg, bb);
      bestBg = rgb(br, bg, bb);
    }
  }
  out[0] = bestMask;
  out[1] = bestFg;
  out[2] = bestBg;
}

/** Quadrant cells for the cover at cols x rows cells, cached per size. */
export function quadsOf(c: Cover, cols: number, rows: number): Quads {
  const key = `${cols}x${rows}`;
  let q = c.quads.get(key);
  if (q) return q;
  const W = cols * 2;
  const px = sizedPixels(c, W, rows * 2);
  const at = (x: number, y: number) => {
    const o = (y * W + x) * 3;
    return (px[o]! << 16) | (px[o + 1]! << 8) | px[o + 2]!;
  };
  q = { cols, rows, ch: new Array(cols * rows), fg: new Int32Array(cols * rows), bg: new Int32Array(cols * rows) };
  const r: [number, number, number] = [0, 0, 0];
  for (let y = 0; y < rows; y++)
    for (let x = 0; x < cols; x++) {
      fitQuadrant(at(2 * x, 2 * y), at(2 * x + 1, 2 * y), at(2 * x, 2 * y + 1), at(2 * x + 1, 2 * y + 1), r);
      const i = y * cols + x;
      q.ch[i] = QUADRANTS[r[0]]!;
      q.fg[i] = r[1];
      q.bg[i] = r[2];
    }
  if (c.quads.size > 8) c.quads.clear();
  c.quads.set(key, q);
  return q;
}

/** A vivid, reasonably bright color that represents the cover. */
function accentOf(px: Uint8Array): number {
  const buckets = new Map<number, { r: number; g: number; b: number; n: number }>();
  for (let i = 0; i < px.length; i += 3) {
    const r = px[i]!, g = px[i + 1]!, b = px[i + 2]!;
    const key = ((r >> 5) << 6) | ((g >> 5) << 3) | (b >> 5);
    const e = buckets.get(key) ?? { r: 0, g: 0, b: 0, n: 0 };
    e.r += r; e.g += g; e.b += b; e.n++;
    buckets.set(key, e);
  }
  let best = rgb(200, 200, 210), bestScore = -1;
  for (const e of buckets.values()) {
    const r = e.r / e.n, g = e.g / e.n, b = e.b / e.n;
    const max = Math.max(r, g, b), min = Math.min(r, g, b);
    const sat = max === 0 ? 0 : (max - min) / max;
    const val = max / 255;
    const score = Math.sqrt(e.n) * (0.15 + sat) * (0.2 + val) * (val < 0.15 ? 0.1 : 1);
    if (score > bestScore) {
      bestScore = score;
      best = rgb(r, g, b);
    }
  }
  // Lift dark accents so text and bars stay readable on the dark background.
  const l = luma(best);
  if (l < 0.5) best = mix(best, 0xffffff, (0.5 - l) * 0.9);
  return best;
}
