// End-to-end smoke check: real search, real cover, real mpv playback, headless screen.
// Usage: bun scripts/e2e.ts "query"
import { createTestRenderer } from "@opentui/core/testing";
import { App } from "../src/app";
import { findExecutable, Player } from "../src/player";
import * as yt from "../src/ytmusic";
import { getCover } from "../src/cover";

const query = process.argv.slice(2).join(" ") || "daft punk get lucky";
const t0 = performance.now();
const results = await yt.search(query);
console.log(`search: ${results.length} results in ${Math.round(performance.now() - t0)}ms`);
for (const r of results.slice(0, 3)) console.log(`  ${r.id}  ${r.title} — ${r.artist} [${r.album ?? "-"}] ${r.duration ?? "?"}s`);
const first = results[0]!;
const sections = await yt.home();
console.log(`home: ${sections.length} sections (${yt.hasAuth() ? "signed in" : "anonymous"})`);
for (const sec of sections.slice(0, 6)) console.log(`  # ${sec.title}: ${sec.items.length} items, first = ${sec.items[0]!.kind === "song" ? (sec.items[0] as any).track.title : (sec.items[0] as any).title}`);
const list = sections.flatMap((s) => s.items).find((i) => i.kind === "list");
if (list && list.kind === "list") console.log(`playlist "${list.title}": ${(await yt.playlistQueue(list.playlistId, list.videoId)).length} tracks`);
const c = await getCover(first);
console.log(`cover: ${c ? "ok" : "FAILED"}, accent #${c?.accent.toString(16).padStart(6, "0")}`);

const player = new Player({ mpv: findExecutable("mpv")!, ytdlp: findExecutable("yt-dlp"), volume: 0 });
await player.start();
const setup = await createTestRenderer({ width: 90, height: 34 });
const app = new App(setup.renderer, player, { ytdlp: null, settings: { volume: 0, style: "ascii", radio: true }, onQuit: () => {} });
app.playNow(first);
const p0 = performance.now();
while (player.time == null || player.time < 1) {
  if (performance.now() - p0 > 30000) throw new Error("playback did not start within 30s");
  await Bun.sleep(100);
}
console.log(`playback started after ${Math.round(performance.now() - p0)}ms, duration ${player.duration}s`);
await Bun.sleep(3000);
console.log(`after 3s: time=${player.time?.toFixed(2)} level=${player.level.toFixed(2)} queue=${app.queue.length} (radio)`);
await setup.renderOnce();
console.log(setup.captureCharFrame());
await app.next();
await Bun.sleep(400);
await setup.renderOnce();
console.log("--- mid-transition after `next` ---");
console.log(setup.captureCharFrame().split("\n").slice(0, 26).join("\n"));
await player.quit();
await setup.dispose();
process.exit(0);
