import { afterEach, expect, test } from "bun:test";
import { createTestRenderer, setRendererCapabilities, type TestRendererSetup } from "@opentui/core/testing";
import { deflateSync } from "node:zlib";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { App } from "../src/app";
import { QUADRANTS, fitQuadrant, getCoverFor, quadsOf } from "../src/cover";
import type { Player } from "../src/player";

/** Writes a size x size PNG: left half red, right half blue, with a white top band. */
function writePng(file: string, size = 64) {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (b: Buffer) => {
    let c = 0xffffffff;
    for (const x of b) c = crcTable[(c ^ x) & 255]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type), data]);
    const c = Buffer.alloc(4);
    c.writeUInt32BE(crc(body));
    return Buffer.concat([len, body, c]);
  };
  const raw = Buffer.alloc(size * (size * 3 + 1));
  for (let y = 0; y < size; y++) {
    raw[y * (size * 3 + 1)] = 0;
    for (let x = 0; x < size; x++) {
      const o = y * (size * 3 + 1) + 1 + x * 3;
      const [r, g, b] = y < size / 4 ? [255, 255, 255] : x < size / 2 ? [220, 30, 30] : [30, 60, 220];
      raw[o] = r; raw[o + 1] = g; raw[o + 2] = b;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  fs.writeFileSync(file, Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]));
}

const PNG = path.join(os.tmpdir(), `ytm-tui-test-${process.pid}.png`);
writePng(PNG);

test("quadrant fitting picks the glyph and colors that match the four sub-pixels", () => {
  const out: [number, number, number] = [0, 0, 0];
  fitQuadrant(0xffffff, 0xffffff, 0x000000, 0x000000, out);
  expect([QUADRANTS[out[0]], out[1], out[2]]).toEqual(["▀", 0xffffff, 0x000000]);
  fitQuadrant(0xff0000, 0x0000ff, 0xff0000, 0x0000ff, out);
  expect([QUADRANTS[out[0]], out[1], out[2]]).toEqual(["▌", 0xff0000, 0x0000ff]);
  fitQuadrant(0x123456, 0x123456, 0x123456, 0x123456, out);
  expect(out[1]).toBe(0x123456);
  expect(out[2]).toBe(0x123456);
});

test("a cover becomes quadrant cells with the real edge between colors", async () => {
  const c = (await getCoverFor("test-quads", [PNG]))!;
  expect(c).not.toBeNull();
  const q = quadsOf(c, 8, 4);
  // Left column red, right column blue, top row mostly white.
  const red = q.fg[1 * 8 + 0]!, blue = q.fg[1 * 8 + 7]!;
  expect((red >> 16) & 255).toBeGreaterThan(150);
  expect(blue & 255).toBeGreaterThan(150);
  expect(q.ch.length).toBe(32);
});

let setup: TestRendererSetup | null = null;
afterEach(async () => {
  await setup?.dispose();
  setup = null;
});

const fake = () =>
  ({ time: 10, duration: 100, paused: false, idle: false, buffering: false, volume: 50, level: 0.4, peak: 0.6, position: 10, loading: false, load() {}, togglePause() {}, seek() {}, restart() {}, setVolume() {}, async quit() {} }) as unknown as Player;

async function settledApp(graphics: boolean) {
  setup = await createTestRenderer({ width: 100, height: 40 });
  if (graphics) setRendererCapabilities(setup.renderer, { kitty_graphics: true });
  const app = new App(setup.renderer, fake(), { ytdlp: null, settings: { volume: 50, style: "blocks", radio: false }, onQuit: () => {} });
  await getCoverFor("img1", [PNG]);
  app.playNow({ id: "img1", title: "Teste", artist: "Artista", thumb: PNG });
  for (let i = 0; i < 12; i++) {
    await setup.renderOnce();
    await Bun.sleep(100);
  }
  await setup.renderOnce();
  return app;
}

test("with kitty graphics the settled cover switches to a real image", async () => {
  const app = (await settledApp(true)) as any;
  expect(app.graphics()).toBe(true);
  expect(app.coverImg.visible).toBe(true);
  expect(app.coverImg.width).toBeGreaterThan(20);
  // Opening a panel hides the image so the panel (drawn in cells) stays on top.
  setup!.mockInput.pressKey("/");
  await setup!.renderOnce();
  expect(app.coverImg.visible).toBe(false);
});

test("without graphics support the cover stays in quadrant cells", async () => {
  const app = (await settledApp(false)) as any;
  expect(app.coverImg.visible).toBe(false);
  const frame = setup!.captureCharFrame();
  expect(/[▘▝▖▗▌▐▚▞▛▜▙▟▀▄█]/.test(frame)).toBe(true);
});
