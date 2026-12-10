// Small math, color and text helpers shared by the renderer and the effects.

export const clamp = (v: number, lo = 0, hi = 1) => (v < lo ? lo : v > hi ? hi : v);
export const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
export const easeOutCubic = (t: number) => 1 - (1 - clamp(t)) ** 3;
export const easeInOutCubic = (t: number) => {
  t = clamp(t);
  return t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2;
};
export const smoothstep = (t: number) => {
  t = clamp(t);
  return t * t * (3 - 2 * t);
};

/** Deterministic hash of two ints and a seed, in [0, 1). */
export function hash2(x: number, y: number, seed = 0): number {
  let h = (Math.imul(x | 0, 374761393) + Math.imul(y | 0, 668265263) + Math.imul(seed | 0, 1442695041)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

/** Smooth 1D value noise in [0, 1). */
export function noise1(x: number, seed = 0): number {
  const i = Math.floor(x);
  const f = x - i;
  return lerp(hash2(i, 0, seed), hash2(i + 1, 0, seed), smoothstep(f));
}

// Colors are packed 0xRRGGBB ints.
const c255 = (v: number) => (v < 0 ? 0 : v > 255 ? 255 : v | 0);
export const rgb = (r: number, g: number, b: number) => (c255(r) << 16) | (c255(g) << 8) | c255(b);
export const cr = (c: number) => (c >> 16) & 255;
export const cg = (c: number) => (c >> 8) & 255;
export const cb = (c: number) => c & 255;
export function mix(a: number, b: number, t: number): number {
  t = clamp(t);
  return rgb(lerp(cr(a), cr(b), t), lerp(cg(a), cg(b), t), lerp(cb(a), cb(b), t));
}
export const scale = (c: number, k: number) => rgb(cr(c) * k, cg(c) * k, cb(c) * k);
export const luma = (c: number) => (0.2126 * cr(c) + 0.7152 * cg(c) + 0.0722 * cb(c)) / 255;
export const hex = (s: string) => parseInt(s.replace("#", ""), 16);

export function fmtTime(sec: number | null | undefined): string {
  if (sec == null || !Number.isFinite(sec) || sec < 0) return "--:--";
  const s = Math.floor(sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}

export function parseDuration(s: string | undefined): number | undefined {
  if (!s || !/^\d+(:\d{1,2}){1,2}$/.test(s.trim())) return undefined;
  return s
    .trim()
    .split(":")
    .reduce((acc, p) => acc * 60 + Number(p), 0);
}

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
export const graphemes = (s: string) => Array.from(segmenter.segment(s), (g) => g.segment);
export const strWidth = (s: string) => Bun.stringWidth(s);

/** Cuts `s` to at most `w` display cells, ending with an ellipsis when cut. */
export function fit(s: string, w: number): string {
  if (w <= 0) return "";
  if (strWidth(s) <= w) return s;
  let out = "";
  let used = 0;
  for (const g of graphemes(s)) {
    const gw = strWidth(g);
    if (used + gw > w - 1) break;
    out += g;
    used += gw;
  }
  return out + "…";
}

/** Pads or cuts `s` to exactly `w` display cells. */
export function pad(s: string, w: number): string {
  const f = fit(s, w);
  return f + " ".repeat(Math.max(0, w - strWidth(f)));
}

/** Word-wraps `s` to lines of at most `w` display cells. */
export function wrap(s: string, w: number): string[] {
  if (w <= 0) return [];
  const out: string[] = [];
  for (const para of s.split(/\r?\n/)) {
    const words = para.trim() ? para.trim().split(/\s+/) : [];
    if (!words.length) {
      out.push("");
      continue;
    }
    let line = "";
    let lineW = 0;
    for (const word of words) {
      const ww = strWidth(word);
      if (line) {
        if (lineW + 1 + ww <= w) {
          line += " " + word;
          lineW += 1 + ww;
          continue;
        }
        out.push(line);
        line = "";
        lineW = 0;
      }
      if (ww <= w) {
        line = word;
        lineW = ww;
      } else {
        for (const g of graphemes(word)) {
          const gw = strWidth(g);
          if (lineW > 0 && lineW + gw > w) {
            out.push(line);
            line = "";
            lineW = 0;
          }
          line += g;
          lineW += gw;
        }
      }
    }
    if (line) out.push(line);
  }
  return out;
}
