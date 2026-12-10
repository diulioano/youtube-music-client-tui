// Audio playback through an mpv child process, driven over its JSON IPC socket
// (a named pipe on Windows). mpv resolves YouTube URLs with yt-dlp.

import net from "node:net";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { clamp } from "./util";

const IS_WIN = process.platform === "win32";

/** Finds an executable on PATH, or in common user install dirs when PATH is stale. */
export function findExecutable(name: string): string | null {
  const onPath = Bun.which(name);
  if (onPath) return onPath;
  if (!IS_WIN) {
    const unixCandidates = [
      path.join(os.homedir(), ".local", "bin", name),
      path.join("/usr/local/bin", name),
      path.join("/opt/homebrew/bin", name),
    ];
    return (
      unixCandidates.find((c) => {
        try {
          fs.accessSync(c, fs.constants.X_OK);
          return fs.statSync(c).isFile();
        } catch {
          return false;
        }
      }) ?? null
    );
  }
  const exe = `${name}.exe`;
  const local = process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local");
  const candidates = [
    path.join(local, "Microsoft", "WinGet", "Links", exe),
    path.join(os.homedir(), "scoop", "shims", exe),
    path.join(process.env.ProgramFiles ?? "C:\\Program Files", name, exe),
  ];
  const pkgs = path.join(local, "Microsoft", "WinGet", "Packages");
  try {
    for (const dir of fs.readdirSync(pkgs)) {
      if (!dir.toLowerCase().includes(name)) continue;
      candidates.push(path.join(pkgs, dir, exe));
      try {
        for (const sub of fs.readdirSync(path.join(pkgs, dir))) candidates.push(path.join(pkgs, dir, sub, exe));
      } catch {}
    }
  } catch {}
  return candidates.find((c) => fs.existsSync(c)) ?? null;
}

const dbToLinear = (db: unknown) => {
  const v = typeof db === "string" ? parseFloat(db) : typeof db === "number" ? db : NaN;
  return Number.isFinite(v) ? clamp((v + 48) / 48) : 0;
};

export interface PlayerOptions {
  mpv: string;
  ytdlp: string | null;
  volume: number;
}

export class Player {
  time: number | null = null;
  duration: number | null = null;
  paused = false;
  idle = true;
  buffering = false;
  volume: number;
  /** Loudness of the audio being played, 0..1, updated ~17 times a second. */
  level = 0;
  peak = 0;
  error: string | null = null;

  onEnd?: (reason: string, error?: string) => void;

  private proc: ReturnType<typeof Bun.spawn> | null = null;
  private sock: net.Socket | null = null;
  private buf = "";
  private timeAt = 0;
  private reqId = 1;
  private pending = new Map<number, (msg: any) => void>();
  private readonly ipcPath = IS_WIN ? `\\\\.\\pipe\\ytm-tui-${process.pid}` : path.join(os.tmpdir(), `ytm-tui-${process.pid}.sock`);

  constructor(private opts: PlayerOptions) {
    this.volume = opts.volume;
  }

  async start(): Promise<void> {
    const args = [
      this.opts.mpv,
      "--config=no",
      "--no-video",
      "--idle=yes",
      "--no-terminal",
      "--force-window=no",
      "--audio-display=no",
      `--input-ipc-server=${this.ipcPath}`,
      "--ytdl-format=bestaudio/best",
      `--volume=${this.volume}`,
      "--volume-max=130",
      "--af=@viz:lavfi=[astats=metadata=1:reset=1:measure_overall=none:measure_perchannel=RMS_level+Peak_level]",
    ];
    if (this.opts.ytdlp) args.push(`--script-opts=ytdl_hook-ytdl_path=${this.opts.ytdlp}`);
    if (process.env.YTM_DEBUG) args.push(`--log-file=${path.join(os.tmpdir(), "ytm-tui-mpv.log")}`);
    this.proc = Bun.spawn(args, { stdin: "ignore", stdout: "ignore", stderr: "ignore" });

    const deadline = Date.now() + 8000;
    while (!this.sock) {
      try {
        this.sock = await this.connect();
      } catch (e) {
        if (Date.now() > deadline) throw new Error(`não consegui falar com o mpv (${(e as Error).message})`);
        await Bun.sleep(100);
      }
    }
    this.sock.on("data", (d) => this.onData(d.toString("utf8")));
    this.sock.on("close", () => (this.sock = null));
    for (const [i, name] of ["time-pos", "duration", "pause", "idle-active", "volume", "paused-for-cache", "af-metadata/viz"].entries()) {
      this.command(["observe_property", i + 1, name]);
    }
  }

  private connect(): Promise<net.Socket> {
    return new Promise((resolve, reject) => {
      const s = net.connect(this.ipcPath);
      s.once("connect", () => resolve(s));
      s.once("error", reject);
    });
  }

  private onData(chunk: string) {
    this.buf += chunk;
    let nl: number;
    while ((nl = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, nl);
      this.buf = this.buf.slice(nl + 1);
      if (!line.trim()) continue;
      let msg: any;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.request_id && this.pending.has(msg.request_id)) {
        this.pending.get(msg.request_id)!(msg);
        this.pending.delete(msg.request_id);
      }
      if (msg.event === "property-change") this.onProperty(msg.name, msg.data);
      else if (msg.event === "start-file") {
        this.time = null;
        this.buffering = true;
        this.error = null;
      } else if (msg.event === "playback-restart") this.buffering = false;
      else if (msg.event === "end-file") {
        this.level = this.peak = 0;
        if (msg.reason === "error") this.error = msg.file_error ?? "erro ao tocar";
        this.onEnd?.(msg.reason, msg.file_error);
      }
    }
  }

  private onProperty(name: string, data: any) {
    switch (name) {
      case "time-pos":
        this.time = typeof data === "number" ? data : null;
        this.timeAt = performance.now();
        break;
      case "duration":
        this.duration = typeof data === "number" ? data : null;
        break;
      case "pause":
        this.paused = !!data;
        this.timeAt = performance.now();
        break;
      case "idle-active":
        this.idle = !!data;
        break;
      case "volume":
        if (typeof data === "number") this.volume = Math.round(data);
        break;
      case "paused-for-cache":
        this.buffering = !!data;
        break;
      case "af-metadata/viz":
        if (data) {
          this.level = (dbToLinear(data["lavfi.astats.1.RMS_level"]) + dbToLinear(data["lavfi.astats.2.RMS_level"] ?? data["lavfi.astats.1.RMS_level"])) / 2;
          this.peak = Math.max(dbToLinear(data["lavfi.astats.1.Peak_level"]), dbToLinear(data["lavfi.astats.2.Peak_level"]));
        }
        break;
    }
  }

  command(cmd: unknown[]): Promise<any> {
    const id = this.reqId++;
    return new Promise((resolve) => {
      if (!this.sock) return resolve({ error: "not connected" });
      this.pending.set(id, resolve);
      this.sock.write(JSON.stringify({ command: cmd, request_id: id }) + "\n");
    });
  }

  /** Playback position, interpolated between mpv's updates so the progress bar moves smoothly. */
  get position(): number | null {
    if (this.time == null) return null;
    if (this.paused || this.buffering) return this.time;
    const t = this.time + (performance.now() - this.timeAt) / 1000;
    return this.duration ? Math.min(t, this.duration) : t;
  }

  get loading(): boolean {
    return !this.idle && (this.time == null || this.buffering);
  }

  load(url: string) {
    this.time = null;
    this.duration = null;
    this.buffering = true;
    this.idle = false;
    this.error = null;
    this.command(["loadfile", url, "replace"]);
    if (this.paused) this.command(["set_property", "pause", false]);
  }

  togglePause() {
    this.command(["cycle", "pause"]);
  }

  seek(seconds: number) {
    this.command(["seek", seconds, "relative+exact"]);
    if (this.time != null) {
      this.time = Math.max(0, this.position! + seconds);
      this.timeAt = performance.now();
    }
  }

  restart() {
    this.command(["seek", 0, "absolute"]);
  }

  setVolume(v: number) {
    this.volume = Math.round(clamp(v, 0, 130));
    this.command(["set_property", "volume", this.volume]);
  }

  stop() {
    this.command(["stop"]);
  }

  async quit() {
    try {
      await Promise.race([this.command(["quit"]), Bun.sleep(300)]);
    } catch {}
    this.kill();
  }

  /** Synchronous cleanup for process exit handlers. */
  kill() {
    this.sock?.destroy();
    this.sock = null;
    if (this.proc && this.proc.exitCode == null) this.proc.kill();
  }
}
