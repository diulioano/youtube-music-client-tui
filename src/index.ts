#!/usr/bin/env bun
// Entry point: check the external tools, start mpv, then open the player screen.

import { createCliRenderer } from "@opentui/core";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { App, type Settings } from "./app";
import { loadAuth } from "./account";
import { findExecutable, Player } from "./player";
import * as yt from "./ytmusic";

const SETTINGS_FILE = path.join(os.homedir(), ".ytm-tui.json");
const DEFAULTS: Settings = { volume: 70, style: "blocks", radio: true };

function loadSettings(): Settings {
  try {
    return { ...DEFAULTS, ...JSON.parse(fs.readFileSync(SETTINGS_FILE, "utf8")) };
  } catch {
    return { ...DEFAULTS };
  }
}

function saveSettings(s: Settings) {
  try {
    fs.writeFileSync(SETTINGS_FILE, JSON.stringify(s, null, 2));
  } catch {}
}

const mpv = findExecutable("mpv");
const ytdlp = findExecutable("yt-dlp");
if (!mpv || !ytdlp) {
  const missing = [!mpv && "mpv", !ytdlp && "yt-dlp"].filter(Boolean).join(" e ");
  console.error(`\n  Falta ${missing} para tocar música.\n`);
  if (process.platform === "win32") {
    if (!mpv) console.error("    winget install mpv-player.mpv-CI.MSVC");
    if (!ytdlp) console.error("    winget install yt-dlp.yt-dlp");
  } else if (process.platform === "darwin") {
    console.error("    brew install mpv yt-dlp");
  } else {
    console.error("    curl -fsSL https://diuliano.com/ytmusic/install.sh | sh");
    console.error("    ou instale pelo gerenciador de pacotes da sua distro (ex: apt/dnf/pacman install mpv yt-dlp)");
  }
  console.error("");
  process.exit(1);
}

const settings = loadSettings();
const player = new Player({ mpv, ytdlp, volume: settings.volume });
try {
  await player.start();
} catch (e) {
  console.error(`\n  ${(e as Error).message}\n`);
  process.exit(1);
}
process.on("exit", () => player.kill());

const renderer = await createCliRenderer({ exitOnCtrlC: false, targetFps: 30, useMouse: false, backgroundColor: "#09090d" });
const authState = await loadAuth();
if (authState.status === "ok" || authState.status === "plaintext-unmigrated") yt.setAuth(authState.auth);
const app = new App(renderer, player, { ytdlp, settings, onQuit: saveSettings, auth: authState });
renderer.start();

// `bun start "artist - song"` plays the first match right away.
const initial = process.argv.slice(2).join(" ").trim();
if (initial) {
  yt.search(initial)
    .then((r) => r[0] && app.playNow(r[0]))
    .catch(() => {});
}
