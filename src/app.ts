// The player screen: the cover, minimal track info, and ASCII animations, all painted
// cell by cell into one full-screen renderable every frame.

import { ImageRenderable, Renderable, RGBA, TextAttributes, resolveImageRenderProtocol, type CliRenderer, type KeyEvent, type OptimizedBuffer, type RenderContext } from "@opentui/core";
import {
  KeychainUnavailableError, LoginCancelledError, clearAuth, cookieFromPaste, cookiesFromBrowser, detectBrowsers, findChromiumBrowser,
  loginWithBrowserWindow, saveAuth, unlockAuth,
  type AuthLoadResult, type AuthProtection, type AuthStoreOptions, type Browser, type ChromiumBrowser, type SavedAuth,
} from "./account";
import { QUADRANTS, coverNow, fitQuadrant, getCover, getCoverFor, quadsOf, sizedPixels, type Cover } from "./cover";
import type { Player } from "./player";
import * as yt from "./ytmusic";
import type { Account, HomeItem, HomeSection, Track } from "./ytmusic";
import {
  clamp, easeInOutCubic, easeOutCubic, fit, fmtTime, graphemes, hash2, lerp, luma, mix, noise1, pad, rgb, scale, strWidth, wrap,
} from "./util";

export type Style = "blocks" | "ascii" | "mono";
const STYLES: Style[] = ["blocks", "ascii", "mono"];
const STYLE_NAMES: Record<Style, string> = { blocks: "capa", ascii: "ascii colorido", mono: "ascii mono" };

export interface Settings {
  volume: number;
  style: Style;
  radio: boolean;
}

type Src = { kind: "vinyl" } | { kind: "cover"; cover: Cover };
type Overlay = "search" | "queue" | "help" | "home" | "account";
type HomeRow = { kind: "header"; title: string } | { kind: "item"; item: HomeItem };
type ListItem = Extract<HomeItem, { kind: "list" }>;
type Cell = { ch: string; fg: number; bg: number };
/** How one cover source fills cells: quadrant glyphs for the image styles, one color per cell for ASCII. */
interface CellSrc {
  quad(cx: number, cy: number, out: Cell): void;
  avg(cx: number, cy: number): number;
}
type Placement = { cover: Cover; x: number; y: number; w: number; h: number };

const BG = 0x09090d;
const PANEL = 0x111118;
const FG = 0xeeeef2;
const MUTED = 0x8a8a98;
const FAINT = 0x3a3a46;
const RAMP = " .:-=+*#%@";
const SPARKS = "░▒▓█@#*+=:;";
const DECODE = "!<>-_\\/[]{}=+*^?#%&";
const SPIN = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";
const BARS = " ▁▂▃▄▅▆▇█";
const BOLD = TextAttributes.BOLD;

// ---------------------------------------------------------------------------------------------
// Painting

const colorCache = new Map<number, RGBA>();
function C(c: number): RGBA {
  let v = colorCache.get(c);
  if (!v) {
    if (colorCache.size > 30000) colorCache.clear();
    v = RGBA.fromInts((c >> 16) & 255, (c >> 8) & 255, c & 255, 255);
    colorCache.set(c, v);
  }
  return v;
}

class Paint {
  buf!: OptimizedBuffer;
  x0 = 0;
  y0 = 0;
  w = 0;
  h = 0;
  /** Brightness multiplier applied to everything drawn (used to dim the scene behind panels). */
  dim = 1;

  private d(c: number) {
    return this.dim === 1 ? c : scale(c, this.dim);
  }

  set(x: number, y: number, ch: string, fg: number, bg: number, attr = 0) {
    if (x < 0 || y < 0 || x >= this.w || y >= this.h) return;
    this.buf.setCell(this.x0 + x, this.y0 + y, ch, C(this.d(fg)), C(this.d(bg)), attr);
  }

  text(x: number, y: number, s: string, fg: number, bg = BG, attr = 0) {
    if (y < 0 || y >= this.h || !s) return;
    if (x < 0) {
      const gs = graphemes(s);
      let cut = 0;
      while (x < 0 && cut < gs.length) x += strWidth(gs[cut++]!);
      s = gs.slice(cut).join("");
    }
    s = fit(s, this.w - x);
    if (s) this.buf.drawText(s, this.x0 + x, this.y0 + y, C(this.d(fg)), C(this.d(bg)), attr);
  }

  center(y: number, s: string, fg: number, bg = BG, attr = 0) {
    this.text(Math.floor((this.w - strWidth(s)) / 2), y, s, fg, bg, attr);
  }

  fill(x: number, y: number, w: number, h: number, bg: number) {
    const x1 = Math.max(0, x), y1 = Math.max(0, y);
    const x2 = Math.min(this.w, x + w), y2 = Math.min(this.h, y + h);
    if (x2 > x1 && y2 > y1) this.buf.fillRect(this.x0 + x1, this.y0 + y1, x2 - x1, y2 - y1, C(this.d(bg)));
  }
}

class Stage extends Renderable {
  constructor(ctx: RenderContext, private app: App) {
    super(ctx, { id: "stage", width: "100%", height: "100%" });
  }
  protected override renderSelf(buffer: OptimizedBuffer, deltaTime: number): void {
    this.app.draw(buffer, this.x, this.y, this.width, this.height, deltaTime);
  }
}

// ---------------------------------------------------------------------------------------------

export class App {
  queue: Track[] = [];
  idx = -1;
  radio: boolean;
  style: Style;

  private paint = new Paint();
  private startedAt = performance.now();
  private trackT0 = performance.now();

  // Cover transitions
  private display: Src = { kind: "vinyl" };
  private trans: { from: Src; to: Src; t0: number; dur: number } | null = null;
  private styleFrom: Style;
  private styleT0 = 0;
  private pauseFrom = 0;
  private pauseTo = 0;
  private pauseT0 = 0;
  private lastPaused = false;

  // Audio-reactive state
  private lvl = 0;
  private bars = new Float32Array(0);
  private peaks = new Float32Array(0);
  private accent = 0xc8c8d4;
  private accentTarget = 0xc8c8d4;

  // UI state
  private overlay: Overlay | null = null;
  private overlayT0 = 0;
  private closing = false;
  private toast: { text: string; t0: number } | null = null;
  private flash: { name: string; t0: number } | null = null;
  private volT0 = -1e9;
  private styleNameT0 = -1e9;
  private search = {
    query: "",
    results: [] as Track[],
    sel: 0,
    scroll: 0,
    loading: false,
    error: "",
    searched: "",
    t0: 0,
    seq: 0,
    timer: null as ReturnType<typeof setTimeout> | null,
  };
  private qsel = 0;
  private qscroll = 0;
  private radioLoading = false;

  // Account and recommendations
  private account: Account | null = null;
  private authCookie: string | null = null;
  private authProtection: AuthProtection | null = null;
  private authLocked = false;
  private pendingAuth: SavedAuth | null = null;
  private loginAbort: AbortController | null = null;
  private chromiumBrowser: ChromiumBrowser | null = findChromiumBrowser();
  private detectedBrowsers: Browser[] = detectBrowsers();
  private home = { rows: [] as HomeRow[], sel: 0, scroll: 0, loading: false, error: "", t0: 0, loadedAt: 0 };
  private acct = {
    mode: "menu" as "menu" | "paste" | "unlock" | "set-pass",
    sel: 0,
    busy: "",
    error: "",
    ok: "",
    buf: "",
    pass1: "",
    passStep: 1 as 1 | 2,
  };
  private thumbKey = "";
  private thumbT0 = 0;
  private coverImg: ImageRenderable;
  private thumbImg: ImageRenderable;
  private wanted = new Map<ImageRenderable, Placement>();
  private cell: Cell = { ch: " ", fg: 0, bg: 0 };

  constructor(
    private renderer: CliRenderer,
    private player: Player,
    private opts: {
      ytdlp: string | null;
      settings: Settings;
      onQuit: (s: Settings) => void;
      auth?: AuthLoadResult;
      authStore?: AuthStoreOptions;
    },
  ) {
    this.radio = opts.settings.radio;
    this.style = this.styleFrom = opts.settings.style;
    const authState = opts.auth;
    if (authState?.status === "ok" || authState?.status === "plaintext-unmigrated") {
      yt.setAuth(authState.auth);
      this.authCookie = authState.auth.cookie;
      this.account = authState.auth.account ?? null;
      this.authProtection = authState.status === "ok" ? authState.protection : null;
      if (authState.status === "ok" && authState.migrated) {
        this.showToast("🔒 sessão migrada para armazenamento criptografado");
      } else if (authState.status === "plaintext-unmigrated") {
        this.showToast("⚠ sessão sem criptografia · c para proteger com senha");
      }
      const saved = authState.auth;
      yt.account()
        .then((a) => {
          if (this.authCookie !== saved.cookie) return;
          if (a) {
            const changed = a.name !== saved.account?.name || a.handle !== saved.account?.handle;
            this.account = a;
            if (this.authProtection === "keychain" && changed) {
              saveAuth({ cookie: saved.cookie, account: a }, { mode: "keychain" }, this.opts.authStore).catch(() => {});
            }
          } else {
            yt.setAuth(null);
            this.authCookie = null;
            this.account = null;
            this.showToast("sua sessão do YouTube expirou: c para entrar de novo");
          }
        })
        .catch(() => {});
    } else if (authState?.status === "locked") {
      this.authLocked = true;
      this.authProtection = "passphrase";
      this.showToast("🔒 sessão protegida por senha · c para destravar");
    } else if (authState?.status === "corrupt") {
      this.showToast("sessão salva ilegível · c para entrar de novo");
    }
    renderer.root.add(new Stage(renderer, this));
    // Real-pixel covers for terminals with kitty or sixel graphics; painted above the cell stage.
    const image = (id: string) => {
      const r = new ImageRenderable(renderer, { id, position: "absolute", left: 0, top: 0, width: 1, height: 1, fit: "cover", visible: false, zIndex: 10 });
      renderer.root.add(r);
      return r;
    };
    this.coverImg = image("cover-image");
    this.thumbImg = image("thumb-image");
    renderer.keyInput.on("keypress", (k: KeyEvent) => this.onKey(k));
    renderer.keyInput.on("paste", (e: { bytes: Uint8Array }) => this.onPaste(new TextDecoder().decode(e.bytes)));
    player.onEnd = (reason, err) => this.onTrackEnd(reason, err);
  }

  get current(): Track | undefined {
    return this.queue[this.idx];
  }

  // -------------------------------------------------------------------------------------------
  // Playback and queue

  playNow(track: Track) {
    this.queue = [{ ...track, queued: false }];
    this.setTrack(0);
    if (this.radio) this.extendRadio(track.id);
  }

  addToQueue(track: Track) {
    if (this.idx < 0) return this.playNow(track);
    let pos = this.idx + 1;
    while (this.queue[pos]?.queued) pos++;
    this.queue.splice(pos, 0, { ...track, queued: true });
    this.showToast(`+ na fila: ${track.title}`);
    if (pos === this.idx + 1) getCover(track);
  }

  setTrack(i: number) {
    const t = this.queue[i];
    if (!t) return;
    this.idx = i;
    this.trackT0 = performance.now();
    this.player.load(yt.watchUrl(t.id));
    const ready = coverNow(t.id);
    this.go(ready ? { kind: "cover", cover: ready } : { kind: "vinyl" }, ready ? 900 : 450);
    if (ready) this.accentTarget = ready.accent;
    getCover(t).then((c) => {
      if (!c || this.current?.id !== t.id) return;
      this.go({ kind: "cover", cover: c }, 900);
      this.accentTarget = c.accent;
    });
    const nx = this.queue[i + 1];
    if (nx) getCover(nx);
    if (this.radio && i >= this.queue.length - 3) this.extendRadio();
  }

  async next(auto = false) {
    if (this.idx + 1 < this.queue.length) return this.setTrack(this.idx + 1);
    if (this.radio && this.queue.length) {
      await this.extendRadio();
      if (this.idx + 1 < this.queue.length) return this.setTrack(this.idx + 1);
    }
    if (!auto) this.showToast("fim da fila");
  }

  prev() {
    if ((this.player.position ?? 0) > 4 || this.idx <= 0) return this.player.restart();
    this.setTrack(this.idx - 1);
  }

  private async extendRadio(seedId?: string) {
    if (this.radioLoading) return;
    const seed = seedId ?? this.queue.at(-1)?.id;
    if (!seed) return;
    this.radioLoading = true;
    try {
      const have = new Set(this.queue.map((t) => t.id));
      const more = (await yt.radio(seed)).filter((t) => !have.has(t.id));
      this.queue.push(...more.slice(0, 25));
      const nx = this.queue[this.idx + 1];
      if (nx) getCover(nx);
    } catch {
      // Radio is a nice-to-have; the current track keeps playing.
    } finally {
      this.radioLoading = false;
    }
  }

  private onTrackEnd(reason: string, error?: string) {
    if (reason === "eof") this.next(true);
    else if (reason === "error") {
      this.showToast(`não consegui tocar: ${error ?? "erro"}`);
      setTimeout(() => this.next(true), 1200);
    }
  }

  // -------------------------------------------------------------------------------------------
  // Animation helpers

  private go(to: Src, dur: number) {
    const from = this.display;
    const same = from.kind === to.kind && (from.kind === "vinyl" || (to.kind === "cover" && from.cover === to.cover));
    if (same) return;
    this.trans = { from, to, t0: performance.now(), dur };
    this.display = to;
  }

  private showToast(text: string) {
    this.toast = { text, t0: performance.now() };
  }

  private press(name: string) {
    this.flash = { name, t0: performance.now() };
  }

  private openOverlay(o: Overlay) {
    this.overlay = o;
    this.closing = false;
    this.overlayT0 = performance.now();
  }

  private closeOverlay() {
    if (!this.overlay || this.closing) return;
    if (this.overlay === "account") {
      this.acct.buf = "";
      this.acct.pass1 = "";
      this.pendingAuth = null;
    }
    this.closing = true;
    this.overlayT0 = performance.now();
  }

  private overlayProgress(now: number): number {
    if (!this.overlay) return 0;
    const p = clamp((now - this.overlayT0) / (this.closing ? 160 : 220));
    if (this.closing && p >= 1) {
      this.overlay = null;
      this.closing = false;
      return 0;
    }
    return this.closing ? 1 - easeOutCubic(p) : easeOutCubic(p);
  }

  private pauseMix(now: number): number {
    const paused = this.player.paused && this.idx >= 0;
    if (paused !== this.lastPaused) {
      this.pauseFrom = this.pauseValue(now);
      this.pauseTo = paused ? 1 : 0;
      this.pauseT0 = now;
      this.lastPaused = paused;
    }
    return this.pauseValue(now);
  }

  private pauseValue(now: number) {
    return lerp(this.pauseFrom, this.pauseTo, easeInOutCubic((now - this.pauseT0) / 500));
  }

  // -------------------------------------------------------------------------------------------
  // Input

  private onPaste(text: string) {
    if (this.overlay === "account" && !this.closing) {
      if (this.acct.mode === "paste") {
        this.acct.buf = text;
        return void this.loginWithPaste();
      }
      if (this.acct.mode === "unlock" || this.acct.mode === "set-pass") {
        this.acct.buf += text.replace(/[\r\n]+/g, "");
        return;
      }
    }
    if (this.overlay === "search" && !this.closing) {
      this.search.query += text.replace(/[\r\n]+/g, " ");
      this.scheduleSearch();
    }
  }

  private onKey(k: KeyEvent) {
    if (k.ctrl && k.name === "c") return void this.quit();
    if (this.overlay && !this.closing) {
      if (this.overlay === "search") return this.onSearchKey(k);
      if (this.overlay === "queue") return this.onQueueKey(k);
      if (this.overlay === "home") return this.onHomeKey(k);
      if (this.overlay === "account") return this.onAccountKey(k);
      return this.closeOverlay();
    }
    const s = k.sequence;
    switch (true) {
      case k.name === "space":
        if (this.idx < 0) return this.openOverlay("search");
        this.press("play");
        return this.player.togglePause();
      case k.name === "n" || s === ">":
        this.press("next");
        return void this.next();
      case k.name === "p" || s === "<":
        this.press("prev");
        return this.prev();
      case k.name === "right":
        return this.player.seek(10);
      case k.name === "left":
        return this.player.seek(-10);
      case k.name === "up" || s === "+" || s === "=":
        this.volT0 = performance.now();
        return this.player.setVolume(this.player.volume + 5);
      case k.name === "down" || s === "-":
        this.volT0 = performance.now();
        return this.player.setVolume(this.player.volume - 5);
      case s === "/" || k.name === "s":
        return this.openOverlay("search");
      case k.name === "f":
        this.qsel = Math.max(0, this.idx);
        return this.openOverlay("queue");
      case k.name === "i":
        return this.openHome();
      case k.name === "c":
        this.chromiumBrowser = findChromiumBrowser();
        this.detectedBrowsers = detectBrowsers();
        this.acct = {
          mode: this.authLocked ? "unlock" : "menu",
          sel: 0,
          busy: "",
          error: "",
          ok: "",
          buf: "",
          pass1: "",
          passStep: 1,
        };
        return this.openOverlay("account");
      case k.name === "v": {
        this.styleFrom = this.style;
        this.style = STYLES[(STYLES.indexOf(this.style) + 1) % STYLES.length]!;
        this.styleT0 = this.styleNameT0 = performance.now();
        return;
      }
      case k.name === "r":
        this.radio = !this.radio;
        this.showToast(this.radio ? "∞ rádio ligado: a fila continua sozinha" : "rádio desligado");
        if (this.radio && this.idx >= this.queue.length - 3) this.extendRadio();
        return;
      case s === "?" || k.name === "h":
        return this.openOverlay("help");
      case k.name === "q":
        return void this.quit();
    }
  }

  private scheduleSearch() {
    if (this.search.timer) clearTimeout(this.search.timer);
    this.search.timer = setTimeout(() => this.runSearch(), 350);
  }

  private async runSearch() {
    const st = this.search;
    if (st.timer) clearTimeout(st.timer);
    st.timer = null;
    const q = st.query.trim();
    if (!q || q === st.searched) return;
    const seq = ++st.seq;
    st.loading = true;
    st.error = "";
    try {
      let res: Track[];
      try {
        res = await yt.search(q);
      } catch (e) {
        if (!this.opts.ytdlp) throw e;
        res = await yt.searchWithYtDlp(this.opts.ytdlp, q);
      }
      if (seq !== st.seq) return;
      st.results = res;
      st.sel = st.scroll = 0;
      st.searched = q;
      st.t0 = performance.now();
      res.slice(0, 3).forEach((t) => getCover(t));
    } catch (e) {
      if (seq === st.seq) st.error = (e as Error).message;
    } finally {
      if (seq === st.seq) st.loading = false;
    }
  }

  private onSearchKey(k: KeyEvent) {
    const st = this.search;
    const pick = st.results[st.sel];
    switch (k.name) {
      case "escape":
        return this.closeOverlay();
      case "return":
      case "enter":
      case "linefeed":
        if (st.query.trim() && st.query.trim() !== st.searched) return void this.runSearch();
        if (pick) {
          this.playNow(pick);
          this.closeOverlay();
        }
        return;
      case "tab":
        if (pick) this.addToQueue(pick);
        return;
      case "up":
      case "down": {
        st.sel = clamp(st.sel + (k.name === "up" ? -1 : 1), 0, Math.max(0, st.results.length - 1));
        const t = st.results[st.sel];
        if (t) getCover(t);
        return;
      }
      case "backspace":
        st.query = k.ctrl || k.meta ? st.query.replace(/\S+\s*$/, "") : graphemes(st.query).slice(0, -1).join("");
        return this.scheduleSearch();
    }
    if (k.ctrl && k.name === "u") {
      st.query = "";
      return;
    }
    const s = k.sequence;
    if (!k.ctrl && !k.meta && s && s.length >= 1 && s.codePointAt(0)! >= 32 && s !== "\x7f") {
      st.query += s;
      this.scheduleSearch();
    }
  }

  private onQueueKey(k: KeyEvent) {
    switch (k.name) {
      case "escape":
      case "f":
      case "q":
        return this.closeOverlay();
      case "up":
        this.qsel = Math.max(0, this.qsel - 1);
        return;
      case "down":
        this.qsel = Math.min(this.queue.length - 1, this.qsel + 1);
        return;
      case "return":
      case "enter":
        if (this.queue[this.qsel]) this.setTrack(this.qsel);
        return this.closeOverlay();
      case "d":
      case "delete":
        if (this.qsel !== this.idx && this.queue[this.qsel]) {
          this.queue.splice(this.qsel, 1);
          if (this.qsel < this.idx) this.idx--;
          this.qsel = Math.min(this.qsel, this.queue.length - 1);
        }
        return;
    }
  }

  async quit() {
    this.loginAbort?.abort();
    this.loginAbort = null;
    this.authCookie = null;
    this.pendingAuth = null;
    this.acct.buf = "";
    this.acct.pass1 = "";
    yt.setAuth(null);
    this.opts.onQuit({ volume: this.player.volume, style: this.style, radio: this.radio });
    await this.player.quit();
    this.renderer.destroy();
    await this.renderer.closed;
    process.exit(0);
  }

  // -------------------------------------------------------------------------------------------
  // Drawing

  draw(buf: OptimizedBuffer, x0: number, y0: number, W: number, H: number, dtMs: number) {
    const now = performance.now();
    const dt = Math.min(0.1, (dtMs || 16) / 1000);
    const p = this.paint;
    p.buf = buf;
    p.x0 = x0;
    p.y0 = y0;
    p.w = W;
    p.h = H;

    const ov = this.overlayProgress(now);
    p.dim = 1 - 0.55 * ov;
    this.accent = mix(this.accent, this.accentTarget, 1 - Math.exp(-dt * 4));
    const playing = this.idx >= 0 && !this.player.paused && !this.player.loading;
    this.lvl = lerp(this.lvl, playing ? this.player.level : 0, 1 - Math.exp(-dt * 14));

    p.fill(0, 0, W, H, mix(BG, this.accent, 0.035));
    if (W < 24 || H < 8) {
      p.text(0, 0, this.current ? `${this.current.title} — ${this.current.artist}` : "terminal pequeno demais", FG);
      return;
    }

    // Layout: the cover is a square on screen. Cells are about twice as tall as wide (measured from
    // the terminal's pixel size when it reports one), so it spans S columns x `rows` rows.
    // Below the cover: gap, title, artist, gap, 2 bar rows, progress, gap, controls; plus a hint row at the bottom.
    const aspect = this.cellAspect();
    const infoRows = 9;
    let S = Math.min(W - 6, Math.floor((H - infoRows - 3) * aspect), 160);
    const showCover = S >= 10;
    if (!showCover) S = Math.min(W - 4, 40);
    const rows = showCover ? Math.max(1, Math.round(S / aspect)) : 0;
    this.wanted.clear();
    const blockH = rows + infoRows;
    const top = Math.max(1, Math.floor((H - 1 - blockH) / 2));
    const X = Math.floor((W - S) / 2);
    const bg = mix(BG, this.accent, 0.035);

    if (showCover) this.drawCover(p, X, top, S, rows, now, bg, ov);

    const y = top + rows + 1;
    const infoW = Math.max(S, Math.min(W - 4, 48));
    this.drawInfo(p, y, infoW, now, bg);
    this.drawBars(p, Math.floor((W - S) / 2), y + 3, S, now, dt, bg);
    this.drawProgress(p, y + 5, infoW, now, bg);
    this.drawControls(p, y + 7, infoW, now, bg);
    this.drawHints(p, W, H, now, bg);
    this.drawToast(p, Math.max(0, top - 1), now, bg);

    p.dim = 1;
    if (this.overlay && ov > 0) {
      if (this.overlay === "search") this.drawSearch(p, ov, now);
      else if (this.overlay === "queue") this.drawQueue(p, ov, now);
      else if (this.overlay === "home") this.drawHome(p, ov, now);
      else if (this.overlay === "account") this.drawAccount(p, ov, now);
      else this.drawHelp(p, ov);
    }
    this.placeImages();
  }

  // -------------------------------------------------------------------------------------------
  // Real-pixel images (kitty / sixel)

  private cellAspect(): number {
    const r = this.renderer.resolution;
    const tw = this.renderer.terminalWidth, th = this.renderer.terminalHeight;
    if (r && tw > 0 && th > 0 && r.width > 0 && r.height > 0) {
      const a = r.height / th / (r.width / tw);
      if (a > 1.2 && a < 3.5) return a;
    }
    return 2;
  }

  /** True when the terminal can show real pixels (kitty or sixel), unless turned off with YTM_GRAPHICS=off. */
  graphics(): boolean {
    if (process.env.YTM_GRAPHICS === "off") return false;
    const caps = this.renderer.capabilities;
    if (!caps) return false;
    return resolveImageRenderProtocol("auto", caps, !!this.renderer.resolution) !== "blocks";
  }

  /** Asks for `cover` to be shown as real pixels this frame over the given cells. */
  private wantImage(r: ImageRenderable, cover: Cover, x: number, y: number, w: number, h: number) {
    if (this.graphics()) this.wanted.set(r, { cover, x: this.paint.x0 + x, y: this.paint.y0 + y, w, h });
  }

  private placeImages() {
    for (const r of [this.coverImg, this.thumbImg]) {
      const want = this.wanted.get(r);
      if (!want) {
        if (r.visible) r.visible = false;
        continue;
      }
      if (r.source !== want.cover.image) r.source = want.cover.image;
      if (r.x !== want.x) r.left = want.x;
      if (r.y !== want.y) r.top = want.y;
      if (r.width !== want.w) r.width = want.w;
      if (r.height !== want.h) r.height = want.h;
      if (!r.visible) r.visible = true;
    }
  }

  private cellSource(src: Src, S: number, R: number, now: number): CellSrc {
    if (src.kind === "cover") {
      const q = quadsOf(src.cover, S, R);
      const a = sizedPixels(src.cover, S, R);
      return {
        quad(cx, cy, out) {
          const i = cy * S + cx;
          out.ch = q.ch[i]!;
          out.fg = q.fg[i]!;
          out.bg = q.bg[i]!;
        },
        avg(cx, cy) {
          const o = (cy * S + cx) * 3;
          return (a[o]! << 16) | (a[o + 1]! << 8) | a[o + 2]!;
        },
      };
    }
    // A spinning vinyl record, drawn procedurally while there is no cover.
    const t = now / 1000;
    const rot = t * 3.5;
    const acc = this.accent;
    const bg = mix(BG, acc, 0.035);
    const vinyl = (u: number, v: number) => {
      const r = Math.hypot(u, v);
      if (r > 0.97 || r < 0.04) return bg;
      const a = Math.atan2(v, u);
      const da = Math.abs(((((a - rot) % (2 * Math.PI)) + 3 * Math.PI) % (2 * Math.PI)) - Math.PI);
      if (r < 0.34) {
        let c = scale(acc, 0.55 + 0.15 * Math.cos(a * 3 - rot));
        if (da < 0.35 && r > 0.1) c = mix(c, 0xffffff, 0.45);
        if (r > 0.32) c = scale(c, 0.5);
        return c;
      }
      const groove = 0.5 + 0.5 * Math.sin(r * S * 1.4);
      const sheen = Math.max(0, Math.cos(2 * (a - 0.7))) ** 10 * (55 + 25 * Math.sin(t * 1.7 + r * 9));
      const spark = da < 0.05 ? 30 : 0;
      const g = 16 + groove * 9 + sheen + spark + (r > 0.95 ? 22 : 0);
      return rgb(g, g, g + 5);
    };
    const U = (sx: number) => (sx / (2 * S)) * 2 - 1;
    const V = (sy: number) => (sy / (2 * R)) * 2 - 1;
    const fit: [number, number, number] = [0, 0, 0];
    return {
      quad(cx, cy, out) {
        const x0 = 2 * cx + 0.5, y0 = 2 * cy + 0.5;
        fitQuadrant(vinyl(U(x0), V(y0)), vinyl(U(x0 + 1), V(y0)), vinyl(U(x0), V(y0 + 1)), vinyl(U(x0 + 1), V(y0 + 1)), fit);
        out.ch = QUADRANTS[fit[0]]!;
        out.fg = fit[1];
        out.bg = fit[2];
      },
      avg(cx, cy) {
        return vinyl(U(2 * cx + 1), V(2 * cy + 1));
      },
    };
  }

  private drawCover(p: Paint, X: number, Y: number, S: number, R: number, now: number, bg: number, ov: number) {
    let tr = this.trans;
    let tp = 1;
    if (tr) {
      tp = clamp((now - tr.t0) / tr.dur);
      if (tp >= 1) tr = this.trans = null;
    }
    const sp = (now - this.styleT0) / 650;
    const sm = easeInOutCubic(sp);
    const pm = this.pauseMix(now);
    const pulse = 0.9 + 0.22 * this.lvl;
    const front = easeInOutCubic(tp) * 1.3 - 0.15;
    const srcA = this.cellSource(tr ? tr.from : this.display, S, R, now);
    const srcB = tr ? this.cellSource(tr.to, S, R, now) : srcA;
    const frame = Math.floor(now / 60);
    const acc = this.accent;
    const k = S / R; // rows -> columns, to measure distances in screen proportions
    const cell = this.cell;

    // Soft glow around the cover that breathes with the music.
    const glow = (0.05 + 0.3 * this.lvl) * (1 - pm);
    if (glow > 0.01) {
      for (let gy = -1; gy <= R; gy++)
        for (let gx = -3; gx < S + 3; gx++) {
          if (gy >= 0 && gy < R && gx >= 0 && gx < S) continue;
          const dx = gx < 0 ? -gx : gx >= S ? gx - S + 1 : 0;
          const dy = gy < 0 ? -gy : gy >= R ? gy - R + 1 : 0;
          const g = 1 - Math.hypot(dx / 3, dy / 1.2) / 1.3;
          if (g > 0) p.set(X + gx, Y + gy, " ", bg, mix(bg, acc, glow * g));
        }
    }

    for (let cy = 0; cy < R; cy++) {
      for (let cx = 0; cx < S; cx++) {
        let style = hash2(cx, cy, 23) < sm ? this.style : this.styleFrom;
        if (hash2(cx, cy, 37) < pm) style = "mono";
        let src = srcA;
        if (tr) {
          // Dissolve from the center outward with noise: old cover -> ASCII -> sparks -> ASCII -> new cover.
          const d = Math.hypot(cx - S / 2, (cy - R / 2) * k) / S;
          const diff = hash2(cx, cy, 11) * 0.6 + d * 0.55 - front;
          if (Math.abs(diff) < 0.07) {
            const h = hash2(cx, cy, frame);
            p.set(X + cx, Y + cy, SPARKS[Math.floor(h * SPARKS.length)]!, mix(acc, 0xffffff, h * 0.6), bg);
            continue;
          }
          src = diff < 0 ? srcB : srcA;
          if (Math.abs(diff) < 0.32 && style === "blocks") style = "ascii";
        }
        if (style === "blocks") {
          src.quad(cx, cy, cell);
          p.set(X + cx, Y + cy, cell.ch, scale(cell.fg, pulse), scale(cell.bg, pulse));
          continue;
        }
        const avg = src.avg(cx, cy);
        const shimmer = (hash2(cx, cy, frame >> 1) - 0.5) * 0.06;
        const l = clamp(luma(avg) * (0.85 + 0.35 * this.lvl) + shimmer);
        const ch = RAMP[Math.round(l * (RAMP.length - 1))]!;
        const fg = style === "ascii" ? mix(scale(avg, 1.15), 0xffffff, 0.12) : scale(mix(0x9a9aa8, acc, 0.3), 0.45 + 0.7 * l);
        p.set(X + cx, Y + cy, ch, fg, bg);
      }
    }

    // Style name flashes over the cover after switching with `v`.
    const sn = (now - this.styleNameT0) / 1400;
    if (sn < 1) {
      const label = ` ${STYLE_NAMES[this.style]} `;
      const a = sn < 0.15 ? sn / 0.15 : sn > 0.7 ? (1 - sn) / 0.3 : 1;
      p.text(X + Math.floor((S - strWidth(label)) / 2), Y + R - 2, label, mix(bg, FG, a), mix(bg, PANEL, a), BOLD);
    }

    // Once nothing is animating, swap the cells for the real image where the terminal supports it.
    const settled = !tr && pm < 0.001 && sp >= 1 && sn >= 1 && ov === 0 && this.style === "blocks";
    if (settled && this.display.kind === "cover") this.wantImage(this.coverImg, this.display.cover, X, Y, S, R);
  }

  private decode(s: string, t0: number, now: number, seed: number): string {
    const p = (now - t0) / 700;
    if (p >= 1.3) return s;
    const gs = graphemes(s);
    const tick = Math.floor(now / 45);
    return gs
      .map((g, i) => {
        const f = i / Math.max(1, gs.length);
        if (f < p) return g;
        if (f < p + 0.3) return DECODE[Math.floor(hash2(i, tick, seed) * DECODE.length)]!;
        return " ";
      })
      .join("");
  }

  private marquee(s: string, w: number, t0: number, now: number): string {
    if (strWidth(s) <= w) return s;
    const gs = graphemes(s + "     •     ");
    const elapsed = now - t0 - 2500;
    const off = elapsed > 0 ? Math.floor(elapsed / 140) % gs.length : 0;
    return fit(gs.slice(off).concat(gs.slice(0, off)).join(""), w);
  }

  private drawInfo(p: Paint, y: number, w: number, now: number, bg: number) {
    const t = this.current;
    if (!t) {
      const msg = this.decode("nada tocando", this.startedAt, now, 3);
      p.center(y, msg, FG, bg, BOLD);
      const blink = 0.55 + 0.45 * Math.sin(now / 420);
      p.center(y + 1, "/ para buscar · i para recomendações", mix(bg, MUTED, blink), bg);
      return;
    }
    const title = this.decode(this.marquee(t.title, w, this.trackT0, now), this.trackT0, now, 5);
    p.center(y, fit(title, w), FG, bg, BOLD);
    const sub = [t.artist, t.album].filter(Boolean).join(" • ");
    const subA = clamp((now - this.trackT0 - 250) / 500);
    p.center(y + 1, fit(sub, w), mix(bg, MUTED, subA), bg);
  }

  private drawBars(p: Paint, X: number, y: number, S: number, now: number, dt: number, bg: number) {
    const n = Math.max(1, Math.floor((S + 1) / 2));
    if (this.bars.length !== n) {
      this.bars = new Float32Array(n);
      this.peaks = new Float32Array(n);
    }
    const t = now / 1000;
    const active = this.idx >= 0 && !this.player.paused && !this.player.loading;
    const punch = clamp((this.player.peak - this.lvl) * 2.5);
    for (let i = 0; i < n; i++) {
      const shape = 0.35 + 0.65 * noise1(i * 0.45 + t * 2.2, 7) * (0.6 + 0.4 * noise1(i * 0.12 - t * 0.7, 9));
      const target = active ? clamp(this.lvl * 1.25 * shape + punch * 0.35 * hash2(i, Math.floor(t * 12), 3)) : 0;
      const cur = this.bars[i]!;
      this.bars[i] = target > cur ? lerp(cur, target, 1 - Math.exp(-dt * 30)) : Math.max(target, cur - dt * 1.4);
      this.peaks[i] = Math.max(this.bars[i]!, this.peaks[i]! - dt * 0.5);
    }
    for (let i = 0; i < n; i++) {
      const h = this.bars[i]! * 16;
      const x = X + i * 2;
      const lowCh = BARS[Math.round(clamp(h, 0, 8))]!;
      const highCh = BARS[Math.round(clamp(h - 8, 0, 8))]!;
      const col = mix(this.accent, 0xffffff, this.bars[i]! * 0.5);
      p.set(x, y + 1, h < 0.5 ? "▁" : lowCh, h < 0.5 ? FAINT : col, bg);
      const pk = Math.round(this.peaks[i]! * 16);
      if (highCh !== " ") p.set(x, y, highCh, col, bg);
      else if (pk > 9 && active) p.set(x, y, "▔", scale(this.accent, 0.6), bg);
    }
  }

  private drawProgress(p: Paint, y: number, w: number, now: number, bg: number) {
    const pos = this.player.position;
    const dur = this.player.duration ?? this.current?.duration ?? null;
    const left = fmtTime(this.idx >= 0 ? pos ?? 0 : null);
    const right = fmtTime(dur);
    const bw = Math.max(6, w - strWidth(left) - strWidth(right) - 2);
    const x = Math.floor((p.w - (bw + strWidth(left) + strWidth(right) + 2)) / 2);
    p.text(x, y, left, MUTED, bg);
    p.text(x + strWidth(left) + 2 + bw, y, " " + right, MUTED, bg);
    const bx = x + strWidth(left) + 1;
    const frac = dur && pos != null ? clamp(pos / dur) : 0;
    const filled = Math.round(frac * (bw - 1));
    const loading = this.player.loading && this.idx >= 0;
    for (let i = 0; i < bw; i++) {
      if (loading) {
        // A light that sweeps along the empty track while the stream buffers.
        const sweep = ((now / 900) % 1.4) * bw - 0.2 * bw;
        const k = clamp(1 - Math.abs(i - sweep) / 6);
        p.set(bx + i, y, "─", mix(FAINT, this.accent, k), bg);
      } else if (i < filled) p.set(bx + i, y, "━", mix(scale(this.accent, 0.6), this.accent, i / Math.max(1, filled)), bg);
      else if (i === filled && this.idx >= 0) p.set(bx + i, y, "●", mix(this.accent, 0xffffff, 0.3 + 0.5 * this.lvl), bg);
      else p.set(bx + i, y, "─", FAINT, bg);
    }
    if (loading) p.set(bx + Math.floor(bw / 2), y, SPIN[Math.floor(now / 80) % SPIN.length]!, this.accent, bg);
  }

  private drawControls(p: Paint, y: number, w: number, now: number, bg: number) {
    const x0 = Math.floor((p.w - w) / 2);
    const lit = (name: string) => (this.flash?.name === name ? clamp(1 - (now - this.flash.t0) / 250) : 0);
    const btn = (s: string, name: string, base: number) => ({ s, fg: mix(base, 0xffffff, lit(name)), bg: mix(bg, this.accent, lit(name) * 0.5) });
    const paused = this.player.paused || this.idx < 0;
    const items = [btn(" ◂◂ ", "prev", MUTED), { s: "  ", fg: bg, bg }, btn(paused ? " ▶  " : " ❚❚ ", "play", FG), { s: "  ", fg: bg, bg }, btn(" ▸▸ ", "next", MUTED)];
    let cx = Math.floor((p.w - items.reduce((a, b) => a + strWidth(b.s), 0)) / 2);
    for (const it of items) {
      p.text(cx, y, it.s, it.fg, it.bg, BOLD);
      cx += strWidth(it.s);
    }
    p.text(x0, y, this.radio ? "∞ rádio" : "· rádio", this.radio ? this.accent : FAINT, bg);
    const vt = (now - this.volT0) / 1500;
    let vol = `♪ ${this.player.volume}%`;
    let volFg = MUTED;
    if (vt < 1) {
      const cells = 8;
      const on = Math.round((Math.min(this.player.volume, 100) / 100) * cells);
      vol = `${"▮".repeat(on)}${"▯".repeat(cells - on)} ${this.player.volume}%`;
      volFg = mix(this.accent, MUTED, clamp((vt - 0.6) / 0.4));
    }
    p.text(x0 + w - strWidth(vol), y, vol, volFg, bg);
  }

  private drawHints(p: Paint, W: number, H: number, now: number, bg: number) {
    const age = (now - this.startedAt) / 1000;
    const full = "espaço tocar/pausar · n/p faixa · ←/→ ±10s · ↑/↓ volume · / buscar · i para você · f fila · c conta · v estilo · ? ajuda · q sair";
    if (age < 9) {
      const a = age < 0.6 ? age / 0.6 : age > 7.5 ? (9 - age) / 1.5 : 1;
      p.center(H - 1, fit(full, W - 2), mix(bg, MUTED, a * 0.8), bg);
    } else {
      p.text(W - 9, H - 1, "? ajuda", mix(bg, FAINT, clamp(age - 9)), bg);
      if (this.account) p.text(1, H - 1, fit(`● ${this.account.name}`, W - 12), mix(bg, MUTED, clamp(age - 9) * 0.8), bg);
      else if (this.authLocked) p.text(1, H - 1, fit("🔒 sessão trancada (c)", W - 12), mix(bg, MUTED, clamp(age - 9) * 0.8), bg);
    }
  }

  private drawToast(p: Paint, y: number, now: number, bg: number) {
    if (!this.toast) return;
    const t = (now - this.toast.t0) / 2600;
    if (t >= 1) return void (this.toast = null);
    const a = t < 0.06 ? t / 0.06 : t > 0.8 ? (1 - t) / 0.2 : 1;
    const s = ` ${fit(this.toast.text, p.w - 6)} `;
    p.center(y, s, mix(bg, FG, a), mix(bg, mix(PANEL, this.accent, 0.25), a));
  }

  // -------------------------------------------------------------------------------------------
  // Panels

  private panel(p: Paint, title: string, w: number, h: number, prog: number) {
    w = Math.min(w, p.w - 2);
    h = Math.min(h, p.h - 2);
    const ah = Math.max(2, Math.round(h * prog));
    const x = Math.floor((p.w - w) / 2);
    const y = Math.floor((p.h - ah) / 2);
    const border = mix(PANEL, this.accent, 0.4 + 0.6 * prog);
    p.fill(x, y, w, ah, PANEL);
    for (let i = 1; i < w - 1; i++) {
      p.set(x + i, y, "─", border, PANEL);
      p.set(x + i, y + ah - 1, "─", border, PANEL);
    }
    for (let j = 1; j < ah - 1; j++) {
      p.set(x, y + j, "│", border, PANEL);
      p.set(x + w - 1, y + j, "│", border, PANEL);
    }
    p.set(x, y, "╭", border, PANEL);
    p.set(x + w - 1, y, "╮", border, PANEL);
    p.set(x, y + ah - 1, "╰", border, PANEL);
    p.set(x + w - 1, y + ah - 1, "╯", border, PANEL);
    p.text(x + 2, y, ` ${title} `, FG, PANEL, BOLD);
    // Contents appear once the panel is mostly open.
    return prog > 0.85 ? { x: x + 2, y: y + 1, w: w - 4, h: ah - 2 } : null;
  }

  private drawSearch(p: Paint, prog: number, now: number) {
    const st = this.search;
    const wide = p.w >= 108;
    const raw = this.panel(p, "⌕ buscar no YouTube Music", wide ? 104 : 76, 24, prog);
    if (!raw) return;
    const box = wide ? { ...raw, w: raw.w - 28 } : raw;
    const picked = st.results[st.sel];
    if (wide && picked) this.drawThumb(p, box.x + box.w + 2, raw.y + 2, 24, picked.id, [picked.thumb, `https://i.ytimg.com/vi/${picked.id}/hqdefault.jpg`], now);
    const cursor = Math.floor(now / 530) % 2 ? " " : "▌";
    p.text(box.x, box.y, "› ", this.accent, PANEL, BOLD);
    p.text(box.x + 2, box.y, fit(st.query, box.w - 4) + cursor, FG, PANEL);
    for (let i = 0; i < box.w; i++) p.set(box.x + i, box.y + 1, "─", FAINT, PANEL);
    if (st.loading) p.text(box.x + box.w - 12, box.y + 1, ` ${SPIN[Math.floor(now / 80) % SPIN.length]} buscando `, this.accent, PANEL);

    const listY = box.y + 2;
    const listH = box.h - 4;
    if (st.error) p.text(box.x, listY, fit(`erro: ${st.error}`, box.w), 0xff7a7a, PANEL);
    else if (!st.results.length) {
      const msg = st.searched && !st.loading ? "nada encontrado" : st.query ? "" : "digite o nome de uma música, artista ou álbum";
      p.text(box.x, listY, msg, MUTED, PANEL);
    }
    if (st.sel < st.scroll) st.scroll = st.sel;
    if (st.sel >= st.scroll + listH) st.scroll = st.sel - listH + 1;
    const durW = 6;
    const titleW = Math.floor((box.w - durW - 4) * 0.58);
    const artistW = box.w - durW - 4 - titleW;
    for (let i = 0; i < listH; i++) {
      const k = st.scroll + i;
      const t = st.results[k];
      if (!t) break;
      // Rows slide in one after another.
      const a = clamp((now - st.t0 - i * 28) / 180);
      if (a <= 0) continue;
      const sel = k === st.sel;
      const rowBg = sel ? mix(PANEL, this.accent, 0.22) : PANEL;
      const off = Math.round((1 - easeOutCubic(a)) * 4);
      p.fill(box.x, listY + i, box.w, 1, rowBg);
      const line = `${sel ? "▶ " : "  "}${pad(t.title, titleW)}  ${pad(t.artist, artistW)}${fmtTime(t.duration ?? null).padStart(durW)}`;
      p.text(box.x + off, listY + i, fit(line, box.w - off), mix(rowBg, sel ? 0xffffff : FG, a), rowBg, sel ? BOLD : 0);
    }
    p.text(box.x, box.y + box.h - 1, fit("enter tocar · tab pôr na fila · ↑/↓ escolher · esc fechar", box.w), MUTED, PANEL);
  }

  private drawQueue(p: Paint, prog: number, now: number) {
    const box = this.panel(p, `fila · ${this.queue.length} músicas${this.radio ? " · ∞ rádio" : ""}`, 70, 22, prog);
    if (!box) return;
    const listH = box.h - 1;
    if (!this.queue.length) p.text(box.x, box.y, "fila vazia — / para buscar", MUTED, PANEL);
    if (this.qsel < this.qscroll) this.qscroll = this.qsel;
    if (this.qsel >= this.qscroll + listH) this.qscroll = this.qsel - listH + 1;
    for (let i = 0; i < listH; i++) {
      const k = this.qscroll + i;
      const t = this.queue[k];
      if (!t) break;
      const sel = k === this.qsel;
      const rowBg = sel ? mix(PANEL, this.accent, 0.22) : PANEL;
      const mark = k === this.idx ? (Math.floor(now / 400) % 2 ? "♫ " : "♪ ") : t.queued ? "+ " : "  ";
      const fg = k < this.idx ? MUTED : k === this.idx ? this.accent : FG;
      p.fill(box.x, box.y + i, box.w, 1, rowBg);
      p.text(box.x, box.y + i, fit(`${mark}${t.title} — ${t.artist}`, box.w), fg, rowBg, k === this.idx ? BOLD : 0);
    }
    p.text(box.x, box.y + box.h - 1, fit("enter tocar · d remover · esc fechar", box.w), MUTED, PANEL);
  }

  private drawHelp(p: Paint, prog: number) {
    const keys: [string, string][] = [
      ["espaço", "tocar / pausar"],
      ["n  p", "próxima / anterior"],
      ["←  →", "voltar / avançar 10s"],
      ["↑  ↓", "volume"],
      ["/", "buscar música"],
      ["i", "para você: mixes e recomendações"],
      ["c", "conta do YouTube (entrar / sair)"],
      ["tab", "(na busca) pôr na fila"],
      ["f", "ver a fila"],
      ["v", "estilo da capa: capa, ascii colorido, ascii mono"],
      ["r", "rádio infinito liga/desliga"],
      ["q", "sair"],
    ];
    const box = this.panel(p, "atalhos", 62, keys.length + 4, prog);
    if (!box) return;
    keys.forEach(([k, d], i) => {
      p.text(box.x, box.y + i + 1, pad(k, 9), this.accent, PANEL, BOLD);
      p.text(box.x + 9, box.y + i + 1, fit(d, box.w - 9), FG, PANEL);
    });
  }

  // -------------------------------------------------------------------------------------------
  // "Para você": the YouTube Music home feed

  private openHome() {
    this.openOverlay("home");
    const h = this.home;
    if (!h.loading && (!h.loadedAt || performance.now() - h.loadedAt > 10 * 60_000)) this.loadHome();
  }

  private async loadHome() {
    const h = this.home;
    h.loading = true;
    h.error = "";
    try {
      const sections: HomeSection[] = await yt.home();
      if (this.account) {
        sections.unshift({
          title: "Sua biblioteca",
          items: [{ kind: "list", title: "Músicas curtidas", subtitle: "tudo que você curtiu", playlistId: "LM" }],
        });
      }
      h.rows = sections.flatMap((sec): HomeRow[] => [{ kind: "header", title: sec.title }, ...sec.items.map((item) => ({ kind: "item" as const, item }))]);
      h.sel = h.rows.findIndex((r) => r.kind === "item");
      h.scroll = 0;
      h.loadedAt = h.t0 = performance.now();
    } catch (e) {
      h.error = (e as Error).message;
    } finally {
      h.loading = false;
    }
  }

  private moveHome(delta: number) {
    const h = this.home;
    let i = h.sel;
    for (let step = 0; step < Math.abs(delta); step++) {
      let j = i + Math.sign(delta);
      while (h.rows[j]?.kind === "header") j += Math.sign(delta);
      if (!h.rows[j]) break;
      i = j;
    }
    h.sel = i;
  }

  private onHomeKey(k: KeyEvent) {
    const row = this.home.rows[this.home.sel];
    const item = row?.kind === "item" ? row.item : null;
    switch (k.name) {
      case "escape":
      case "i":
      case "q":
        return this.closeOverlay();
      case "up":
      case "k":
        return this.moveHome(-1);
      case "down":
      case "j":
        return this.moveHome(1);
      case "pageup":
        return this.moveHome(-10);
      case "pagedown":
        return this.moveHome(10);
      case "r":
        if (!this.home.loading) this.loadHome();
        return;
      case "return":
      case "enter":
        if (!item) return;
        if (item.kind === "song") this.playNow(item.track);
        else void this.playList(item);
        return this.closeOverlay();
      case "tab":
        if (!item) return;
        if (item.kind === "song") this.addToQueue(item.track);
        else void this.playList(item, true);
        return;
    }
  }

  private async playList(it: ListItem, append = false) {
    this.showToast(`${SPIN[0]} abrindo ${it.title}…`);
    try {
      const tracks = await yt.playlistQueue(it.playlistId, it.videoId);
      if (!tracks.length) throw new Error("lista vazia");
      if (append && this.idx >= 0) {
        let pos = this.idx + 1;
        while (this.queue[pos]?.queued) pos++;
        const have = new Set(this.queue.map((t) => t.id));
        const add = tracks.filter((t) => !have.has(t.id)).map((t) => ({ ...t, queued: true }));
        this.queue.splice(pos, 0, ...add);
        this.showToast(`+ ${add.length} músicas de ${it.title} na fila`);
      } else {
        this.queue = tracks;
        this.setTrack(0);
        this.showToast(`▶ ${it.title} · ${tracks.length} músicas`);
      }
    } catch (e) {
      this.showToast(`não deu para abrir ${it.title}: ${(e as Error).message}`);
    }
  }

  private itemCover(item: HomeItem): [string, (string | undefined)[]] {
    return item.kind === "song"
      ? [item.track.id, [item.track.thumb, `https://i.ytimg.com/vi/${item.track.id}/hqdefault.jpg`]]
      : [`pl:${item.playlistId}`, [item.thumb]];
  }

  private drawHome(p: Paint, prog: number, now: number) {
    const h = this.home;
    const title = this.account ? `para você · ${this.account.name}` : "para você · recomendações gerais";
    const wide = p.w >= 96;
    const raw = this.panel(p, title, wide ? 110 : 76, 30, prog);
    if (!raw) return;
    const box = wide ? { ...raw, w: raw.w - 28 } : raw;
    const listH = box.h - 2;
    if (h.loading && !h.rows.length) {
      p.text(box.x, box.y, `${SPIN[Math.floor(now / 80) % SPIN.length]} carregando recomendações…`, this.accent, PANEL);
    } else if (h.error) {
      p.text(box.x, box.y, fit(`erro: ${h.error}`, box.w), 0xff7a7a, PANEL);
    } else if (!h.rows.length) {
      p.text(box.x, box.y, "nada por aqui ainda", MUTED, PANEL);
    }
    if (h.sel < h.scroll + 1) h.scroll = Math.max(0, h.sel - 1);
    if (h.sel >= h.scroll + listH) h.scroll = h.sel - listH + 1;
    for (let i = 0; i < listH; i++) {
      const k = h.scroll + i;
      const row = h.rows[k];
      if (!row) break;
      const a = clamp((now - h.t0 - i * 22) / 180);
      if (a <= 0) continue;
      const y = box.y + i;
      if (row.kind === "header") {
        p.text(box.x, y, fit(row.title.toUpperCase(), box.w), mix(PANEL, this.accent, a), PANEL, BOLD);
        continue;
      }
      const sel = k === h.sel;
      const rowBg = sel ? mix(PANEL, this.accent, 0.22) : PANEL;
      const it = row.item;
      const icon = it.kind === "song" ? "♪" : "▤";
      const main = it.kind === "song" ? it.track.title : it.title;
      const sub = it.kind === "song" ? it.track.artist : it.subtitle;
      const mainW = Math.floor((box.w - 4) * 0.55);
      const off = Math.round((1 - easeOutCubic(a)) * 4);
      p.fill(box.x, y, box.w, 1, rowBg);
      p.text(box.x + off, y, `${sel ? "▶" : " "} ${icon} ${pad(main, mainW)} `, mix(rowBg, sel ? 0xffffff : FG, a), rowBg, sel ? BOLD : 0);
      p.text(box.x + off + mainW + 5, y, fit(sub, box.w - mainW - 5 - off), mix(rowBg, MUTED, a), rowBg);
    }
    const hint = this.account
      ? "enter tocar · tab pôr na fila · r recarregar · esc fechar"
      : this.authLocked
        ? "enter tocar · tab pôr na fila · c destravar conta com senha"
        : "enter tocar · tab pôr na fila · c entrar na conta para personalizar";
    p.text(box.x, box.y + box.h - 1, fit(hint, box.w), MUTED, PANEL);
    const row = h.rows[h.sel];
    if (wide && row?.kind === "item") {
      const [key, urls] = this.itemCover(row.item);
      this.drawThumb(p, box.x + box.w + 2, box.y + 1, 24, key, urls, now);
    }
  }

  /** A small cover inside a panel that materializes cell by cell when the selection changes. */
  private drawThumb(p: Paint, x: number, y: number, S: number, key: string, urls: (string | undefined)[], now: number) {
    const R = Math.max(1, Math.round(S / this.cellAspect()));
    const c = coverNow(key);
    if (key !== this.thumbKey) {
      this.thumbKey = key;
      this.thumbT0 = now;
    }
    const well = mix(PANEL, BG, 0.5);
    if (!c) {
      void getCoverFor(key, urls);
      for (let cy = 0; cy < R; cy++)
        for (let cx = 0; cx < S; cx++) p.set(x + cx, y + cy, (cx + cy) % 4 ? " " : "·", FAINT, well);
      p.text(x + Math.floor(S / 2) - 1, y + Math.floor(R / 2), SPIN[Math.floor(now / 80) % SPIN.length]!, this.accent, well);
      return;
    }
    const q = quadsOf(c, S, R);
    const t = (now - this.thumbT0) / 380;
    const reveal = easeOutCubic(t) * 1.2;
    const frame = Math.floor(now / 60);
    for (let cy = 0; cy < R; cy++)
      for (let cx = 0; cx < S; cx++) {
        const n = hash2(cx, cy, 5);
        if (n > reveal) {
          p.set(x + cx, y + cy, " ", PANEL, well);
          continue;
        }
        if (n > reveal - 0.12) {
          p.set(x + cx, y + cy, SPARKS[Math.floor(hash2(cx, cy, frame) * SPARKS.length)]!, mix(c.accent, 0xffffff, 0.3), PANEL);
          continue;
        }
        const i = cy * S + cx;
        p.set(x + cx, y + cy, q.ch[i]!, q.fg[i]!, q.bg[i]!);
      }
    if (t >= 1) this.wantImage(this.thumbImg, c, x, y, S, R);
  }

  // -------------------------------------------------------------------------------------------
  // Account

  private accountOptions(): { label: string; run: () => void }[] {
    if (this.account) {
      const opts: { label: string; run: () => void }[] = [
        { label: "ver recomendações", run: () => { this.home.loadedAt = 0; this.openHome(); } },
      ];
      if (this.authProtection === "passphrase") {
        opts.push(
          { label: "alterar senha da sessão", run: () => this.openSetPass() },
          { label: "desbloqueio automático (cofre do sistema)", run: () => void this.switchToKeychain() },
        );
      } else {
        opts.push({ label: "proteger sessão com senha", run: () => this.openSetPass() });
      }
      opts.push({ label: "sair da conta", run: () => void this.logout() });
      return opts;
    }
    if (this.authLocked) {
      return [
        { label: "destravar sessão com senha", run: () => { this.acct.mode = "unlock"; this.acct.error = ""; this.acct.ok = ""; this.acct.buf = ""; } },
        { label: "esqueci a senha (apagar sessão salva)", run: () => void this.logout() },
      ];
    }
    const opts: { label: string; run: () => void }[] = [];
    if (this.chromiumBrowser) {
      const b = this.chromiumBrowser;
      opts.push({ label: `fazer login pelo navegador (${b.name})`, run: () => void this.loginWithWindow(b) });
    }
    const direct = process.platform === "win32"
      ? this.detectedBrowsers.filter((b) => b.id === "firefox")
      : this.detectedBrowsers;
    for (const b of direct) {
      opts.push({ label: `entrar com o login do ${b.name}`, run: () => void this.loginWithBrowser(b.id, b.name) });
    }
    opts.push({ label: "colar o cookie manualmente", run: () => { this.acct.mode = "paste"; this.acct.error = ""; this.acct.buf = ""; } });
    return opts;
  }

  private async loginWithWindow(browser: ChromiumBrowser) {
    const ac = new AbortController();
    this.loginAbort = ac;
    this.acct.busy = `faça login na janela do ${browser.name} e feche-a quando o YouTube Music abrir…`;
    this.acct.error = this.acct.ok = "";
    try {
      const cookie = await loginWithBrowserWindow({
        browser,
        signal: ac.signal,
        onPhase: (phase) => {
          if (phase === "reading") this.acct.busy = `lendo sessão do ${browser.name} e limpando perfil temporário…`;
        },
      });
      this.acct.busy = "conferindo a conta…";
      await this.finishLogin(cookie);
    } catch (e) {
      this.acct.error = e instanceof LoginCancelledError ? "login cancelado" : (e as Error).message;
    } finally {
      if (this.loginAbort === ac) this.loginAbort = null;
      this.acct.busy = "";
    }
  }

  private openSetPass() {
    this.acct.mode = "set-pass";
    this.acct.passStep = 1;
    this.acct.pass1 = "";
    this.acct.buf = "";
    this.acct.error = "";
    this.acct.ok = "";
  }

  private async loginWithBrowser(id: string, name: string) {
    if (!this.opts.ytdlp) return void (this.acct.error = "precisa do yt-dlp para ler os cookies do navegador");
    this.acct.busy = `lendo o login do YouTube no ${name}…`;
    this.acct.error = this.acct.ok = "";
    try {
      await this.finishLogin(await cookiesFromBrowser(this.opts.ytdlp, id, name));
    } catch (e) {
      const msg = (e as Error).message;
      this.acct.error = msg;
      if (msg.includes("cole o cookie manualmente")) {
        this.acct.sel = Math.max(0, this.accountOptions().length - 1);
      }
    } finally {
      this.acct.busy = "";
    }
  }

  private async loginWithPaste() {
    const cookie = cookieFromPaste(this.acct.buf);
    this.acct.buf = "";
    if (!cookie) {
      this.acct.error = "não achei os cookies do YouTube no texto colado (precisa ter SAPISID)";
      return;
    }
    this.acct.busy = "conferindo a conta…";
    this.acct.error = "";
    try {
      await this.finishLogin(cookie);
    } catch (e) {
      this.acct.error = (e as Error).message;
    } finally {
      this.acct.busy = "";
    }
  }

  private async finishLogin(cookie: string) {
    yt.setAuth({ cookie });
    let a: Account | null = null;
    try {
      a = await yt.account();
    } catch {}
    if (!a) {
      yt.setAuth(this.authCookie ? { cookie: this.authCookie } : null);
      throw new Error("esses cookies não estão logados no YouTube; entre na conta no navegador e tente de novo");
    }
    const nextAuth: SavedAuth = { cookie, account: a };
    this.account = a;
    this.authCookie = cookie;
    this.authLocked = false;
    this.acct.sel = 0;
    this.home.loadedAt = 0;
    try {
      await saveAuth(nextAuth, { mode: "keychain" }, this.opts.authStore);
      this.authProtection = "keychain";
      this.pendingAuth = null;
      this.acct.mode = "menu";
      this.acct.ok = `conectado como ${a.name}${a.handle ? ` (${a.handle})` : ""}`;
      this.showToast(`● conectado como ${a.name}`);
    } catch (e) {
      if (e instanceof KeychainUnavailableError) {
        this.authProtection = null;
        this.pendingAuth = nextAuth;
        this.openSetPass();
        this.acct.error = "cofre do sistema indisponível; defina uma senha para criptografar a sessão";
        return;
      }
      throw e;
    }
  }

  private async submitPassphrase() {
    const a = this.acct;
    if (a.passStep === 1) {
      if (a.buf.length < 4) {
        a.error = "use uma senha com pelo menos 4 caracteres";
        return;
      }
      a.pass1 = a.buf;
      a.buf = "";
      a.passStep = 2;
      a.error = "";
      return;
    }
    const pass1 = a.pass1;
    const pass2 = a.buf;
    a.pass1 = "";
    a.buf = "";
    if (pass2 !== pass1) {
      a.passStep = 1;
      a.error = "as senhas não conferem; tente de novo";
      return;
    }
    const target: SavedAuth | null = this.pendingAuth ?? (this.authCookie ? { cookie: this.authCookie, ...(this.account ? { account: this.account } : {}) } : null);
    if (!target) {
      a.mode = "menu";
      a.error = "nenhuma sessão ativa para proteger";
      return;
    }
    a.busy = "criptografando a sessão…";
    a.error = a.ok = "";
    try {
      await saveAuth(target, { mode: "passphrase", passphrase: pass2 }, this.opts.authStore);
      this.authProtection = "passphrase";
      this.pendingAuth = null;
      a.mode = "menu";
      a.sel = 0;
      a.ok = "sessão protegida com senha";
      this.showToast("🔒 sessão protegida com senha");
    } catch (e) {
      a.passStep = 1;
      a.error = (e as Error).message;
    } finally {
      a.busy = "";
    }
  }

  private async submitUnlock() {
    const a = this.acct;
    const passphrase = a.buf;
    a.buf = "";
    if (!passphrase) {
      a.error = "digite a senha da sessão";
      return;
    }
    a.busy = "destravando a sessão…";
    a.error = a.ok = "";
    try {
      const saved = await unlockAuth(passphrase, this.opts.authStore);
      if (!saved) {
        a.error = "senha incorreta; tente de novo";
        return;
      }
      yt.setAuth(saved);
      this.authCookie = saved.cookie;
      this.account = saved.account ?? null;
      this.authLocked = false;
      this.authProtection = "passphrase";
      this.home.loadedAt = 0;
      let verified = saved.account ?? null;
      try {
        const live = await yt.account();
        if (live) {
          verified = live;
          this.account = live;
        } else {
          yt.setAuth(null);
          this.authCookie = null;
          this.account = null;
          a.mode = "menu";
          a.sel = 0;
          a.error = "sua sessão do YouTube expirou; entre na conta de novo";
          return;
        }
      } catch {
        // Network error while verifying: keep unlocked session so playback/home can retry.
      }
      a.mode = "menu";
      a.sel = 0;
      const label = verified ? `${verified.name}${verified.handle ? ` (${verified.handle})` : ""}` : "conta";
      a.ok = `conectado como ${label}`;
      this.showToast(`● conectado como ${verified?.name ?? "conta"}`);
    } catch (e) {
      a.error = (e as Error).message;
    } finally {
      a.busy = "";
    }
  }

  private async switchToKeychain() {
    if (!this.authCookie) return;
    const a = this.acct;
    a.busy = "salvando chave no cofre do sistema…";
    a.error = a.ok = "";
    try {
      await saveAuth({ cookie: this.authCookie, ...(this.account ? { account: this.account } : {}) }, { mode: "keychain" }, this.opts.authStore);
      this.authProtection = "keychain";
      a.sel = 0;
      a.ok = "desbloqueio automático ativado";
      this.showToast("● chave salva no cofre do sistema");
    } catch (e) {
      a.error = e instanceof KeychainUnavailableError
        ? "cofre do sistema indisponível; mantendo proteção por senha"
        : (e as Error).message;
    } finally {
      a.busy = "";
    }
  }

  private async logout() {
    await clearAuth(this.opts.authStore);
    yt.setAuth(null);
    this.account = null;
    this.authCookie = null;
    this.authProtection = null;
    this.authLocked = false;
    this.pendingAuth = null;
    this.home.loadedAt = 0;
    this.home.rows = [];
    this.acct = { mode: "menu", sel: 0, busy: "", error: "", ok: "", buf: "", pass1: "", passStep: 1 };
    this.showToast("você saiu da conta");
  }

  private onAccountKey(k: KeyEvent) {
    const a = this.acct;
    if (a.busy) {
      if (k.name === "escape" && this.loginAbort) this.loginAbort.abort();
      return;
    }
    if (a.mode === "paste") {
      if (k.name === "escape") {
        a.mode = "menu";
        a.error = "";
        a.buf = "";
        return;
      }
      if (k.name === "return" || k.name === "enter" || k.name === "linefeed") return void this.loginWithPaste();
      if (k.name === "backspace") return void (a.buf = graphemes(a.buf).slice(0, -1).join(""));
      if (k.ctrl && k.name === "u") return void (a.buf = "");
      const s = k.sequence;
      if (!k.ctrl && !k.meta && s && s.codePointAt(0)! >= 32 && s !== "\x7f") a.buf += s;
      return;
    }
    if (a.mode === "unlock" || a.mode === "set-pass") {
      if (k.name === "escape") {
        if (a.mode === "unlock") return this.closeOverlay();
        a.mode = "menu";
        a.buf = "";
        a.pass1 = "";
        a.passStep = 1;
        a.error = "";
        this.pendingAuth = null;
        return;
      }
      if (k.name === "tab" && a.mode === "unlock") {
        a.mode = "menu";
        a.sel = 0;
        a.buf = "";
        a.error = "";
        return;
      }
      if (k.name === "return" || k.name === "enter" || k.name === "linefeed") {
        return void (a.mode === "unlock" ? this.submitUnlock() : this.submitPassphrase());
      }
      if (k.name === "backspace") {
        a.buf = k.ctrl || k.meta ? "" : graphemes(a.buf).slice(0, -1).join("");
        return;
      }
      if (k.ctrl && k.name === "u") return void (a.buf = "");
      const s = k.sequence;
      if (!k.ctrl && !k.meta && s && s.codePointAt(0)! >= 32 && s !== "\x7f") a.buf += s;
      return;
    }
    const opts = this.accountOptions();
    switch (k.name) {
      case "escape":
      case "c":
      case "q":
        return this.closeOverlay();
      case "up":
        a.sel = Math.max(0, a.sel - 1);
        return;
      case "down":
        a.sel = Math.min(opts.length - 1, a.sel + 1);
        return;
      case "return":
      case "enter":
      case "linefeed":
        return opts[a.sel]?.run();
    }
  }

  private drawAccount(p: Paint, prog: number, now: number) {
    const a = this.acct;
    const panelW = Math.min(76, p.w - 2);
    const innerW = Math.max(10, panelW - 4);
    const statusText = a.busy ? `${SPIN[Math.floor(now / 80) % SPIN.length]} ${a.busy}` : a.error ? a.error : a.ok ? `✓ ${a.ok}` : "";
    const statusLines = statusText ? wrap(statusText, innerW).slice(0, 3) : [];
    const statusRows = statusLines.length ? 1 + statusLines.length : 0;

    let bodyRows = 0;
    let opts: { label: string; run: () => void }[] = [];
    if (a.mode === "paste") bodyRows = 7;
    else if (a.mode === "unlock" || a.mode === "set-pass") bodyRows = 4;
    else {
      opts = this.accountOptions();
      bodyRows = 3 + opts.length;
    }

    const desiredH = Math.max(a.mode === "paste" ? 18 : 15, bodyRows + statusRows + 5);
    const box = this.panel(p, "conta do YouTube", panelW, desiredH, prog);
    if (!box) return;
    let y = box.y;
    const cursor = Math.floor(now / 530) % 2 ? " " : "▌";
    if (a.mode === "paste") {
      const steps = [
        "1. abra music.youtube.com no navegador, já logado",
        "2. F12 → aba Rede (Network) → recarregue a página",
        "3. clique numa requisição \"browse\" → Cabeçalhos da solicitação",
        "4. copie o valor de \"cookie\" (ou \"Copiar como cURL\" / \"fetch\")",
        "5. cole aqui com ctrl+v",
      ];
      for (const s of steps) p.text(box.x, y++, fit(s, box.w), FG, PANEL);
      y++;
      const shown = a.buf ? `${a.buf.length} caracteres colados` : "";
      p.text(box.x, y++, `› ${shown}${cursor}`, this.accent, PANEL);
    } else if (a.mode === "unlock") {
      p.text(box.x, y++, fit("sessão salva protegida por senha", box.w), FG, PANEL, BOLD);
      p.text(box.x, y++, fit("digite a senha para destravar sua conta", box.w), MUTED, PANEL);
      y++;
      const masked = "•".repeat(graphemes(a.buf).length);
      p.text(box.x, y++, fit(`› ${masked}${cursor}`, box.w), this.accent, PANEL);
    } else if (a.mode === "set-pass") {
      const title = a.passStep === 1 ? "defina uma senha para criptografar a sessão" : "confirme a senha digitada";
      const sub = this.pendingAuth
        ? "sem cofre no sistema, a senha protege o arquivo no disco"
        : "nenhuma chave fica salva no computador (precisa digitar ao abrir)";
      p.text(box.x, y++, fit(title, box.w), FG, PANEL, BOLD);
      p.text(box.x, y++, fit(sub, box.w), MUTED, PANEL);
      y++;
      const masked = "•".repeat(graphemes(a.buf).length);
      p.text(box.x, y++, fit(`› ${masked}${cursor}`, box.w), this.accent, PANEL);
    } else {
      if (this.account) {
        p.text(box.x, y++, fit(`● ${this.account.name}${this.account.handle ? `  ${this.account.handle}` : ""}`, box.w), this.accent, PANEL, BOLD);
        p.text(box.x, y++, fit("recomendações, rádio e busca vêm da sua conta", box.w), MUTED, PANEL);
      } else if (this.authLocked) {
        p.text(box.x, y++, fit("🔒 sessão salva protegida por senha", box.w), FG, PANEL, BOLD);
        p.text(box.x, y++, fit("destrave para carregar seus mixes, curtidas e recomendações", box.w), MUTED, PANEL);
      } else {
        p.text(box.x, y++, fit("entre para ver seus mixes, curtidas e recomendações", box.w), FG, PANEL);
        const sub = this.chromiumBrowser
          ? "abre uma janela isolada do navegador; o perfil temporário é apagado na hora"
          : "o app usa o login que já está no seu navegador";
        p.text(box.x, y++, fit(sub, box.w), MUTED, PANEL);
      }
      y++;
      opts.forEach((o, i) => {
        const sel = i === a.sel;
        const rowBg = sel ? mix(PANEL, this.accent, 0.22) : PANEL;
        p.fill(box.x, y, box.w, 1, rowBg);
        p.text(box.x, y++, fit(`${sel ? "▶" : " "} ${o.label}`, box.w), sel ? 0xffffff : FG, rowBg, sel ? BOLD : 0);
      });
    }
    if (statusLines.length) {
      y++;
      const statusFg = a.busy ? this.accent : a.error ? 0xff7a7a : 0x7adf9a;
      for (const line of statusLines) {
        if (y >= box.y + box.h - 2) break;
        p.text(box.x, y++, line, statusFg, PANEL);
      }
    }
    const securityNote =
      this.authProtection === "passphrase" || this.authLocked || a.mode === "unlock" || a.mode === "set-pass"
        ? "sessão criptografada (AES-256-GCM + scrypt) · chave nunca fica no disco"
        : this.account && this.authProtection === null
          ? "aviso: sessão antiga sem criptografia · defina uma senha acima"
          : "sessão criptografada (AES-256-GCM) · chave no cofre do sistema";
    const hintLine =
      a.busy && this.loginAbort
        ? "esc cancelar login"
        : a.mode === "paste"
          ? "enter confirmar · esc voltar"
          : a.mode === "unlock"
            ? "enter destravar · tab opções · esc fechar"
            : a.mode === "set-pass"
              ? "enter confirmar · esc voltar"
              : "enter escolher · esc fechar";
    p.text(box.x, box.y + box.h - 2, fit(securityNote, box.w), this.account && this.authProtection === null && a.mode === "menu" ? 0xffc864 : FAINT, PANEL);
    p.text(box.x, box.y + box.h - 1, fit(hintLine, box.w), MUTED, PANEL);
  }
}
