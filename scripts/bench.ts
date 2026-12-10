// Measures how long one frame takes to draw on a large terminal, per cover style.
import { createTestRenderer } from "@opentui/core/testing";
import { App, type Style } from "../src/app";
import type { Player } from "../src/player";
import * as yt from "../src/ytmusic";
import { getCover } from "../src/cover";

const t = (await yt.search("daft punk random access memories"))[0]!;
await getCover(t);
const fake = { time: 30, duration: 300, paused: false, idle: false, buffering: false, volume: 50, level: 0.5, peak: 0.7, position: 30, loading: false, load() {}, togglePause() {}, seek() {}, restart() {}, setVolume() {}, async quit() {} };
for (const style of ["blocks", "ascii", "mono"] as Style[]) {
  const setup = await createTestRenderer({ width: 220, height: 64 });
  const app = new App(setup.renderer, fake as unknown as Player, { ytdlp: null, settings: { volume: 50, style, radio: false }, onQuit: () => {} });
  app.playNow(t);
  for (let i = 0; i < 10; i++) await setup.renderOnce();
  const n = 120;
  const t0 = performance.now();
  for (let i = 0; i < n; i++) await setup.renderOnce();
  console.log(`${style.padEnd(6)} 220x64: ${((performance.now() - t0) / n).toFixed(2)} ms/frame (includes test-renderer overhead)`);
  await setup.dispose();
}
process.exit(0);
