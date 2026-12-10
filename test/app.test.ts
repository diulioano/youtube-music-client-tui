import { afterEach, expect, test } from "bun:test";
import { createTestRenderer, type TestRendererSetup } from "@opentui/core/testing";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { saveAuth, type AuthLoadResult, type AuthStoreOptions } from "../src/account";
import { App } from "../src/app";
import type { Player } from "../src/player";
import { fit, fmtTime, parseDuration, wrap } from "../src/util";

class FakePlayer {
  time: number | null = null;
  duration: number | null = null;
  paused = false;
  idle = true;
  buffering = false;
  volume = 70;
  level = 0.6;
  peak = 0.8;
  loaded: string[] = [];
  onEnd?: (reason: string, error?: string) => void;
  get position() {
    return this.time;
  }
  get loading() {
    return !this.idle && this.time == null;
  }
  load(url: string) {
    this.loaded.push(url);
    this.idle = false;
    this.time = 12;
    this.duration = 200;
  }
  togglePause() {
    this.paused = !this.paused;
  }
  seek(s: number) {
    this.time = (this.time ?? 0) + s;
  }
  restart() {
    this.time = 0;
  }
  setVolume(v: number) {
    this.volume = v;
  }
  async quit() {}
}

let setup: TestRendererSetup | null = null;
const tempDirs: string[] = [];

afterEach(async () => {
  await setup?.dispose();
  setup = null;
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function make(width = 100, height = 40, extra?: { auth?: AuthLoadResult; authStore?: AuthStoreOptions }) {
  setup = await createTestRenderer({ width, height });
  const player = new FakePlayer();
  const app = new App(setup.renderer, player as unknown as Player, {
    ytdlp: null,
    settings: { volume: 70, style: "blocks", radio: false },
    onQuit: () => {},
    ...extra,
  });
  return { ...setup, app, player };
}

test("empty state shows the vinyl and the search hint", async () => {
  const { renderOnce, captureCharFrame } = await make();
  await Bun.sleep(950); // let the title's decode animation finish
  await renderOnce();
  const frame = captureCharFrame();
  expect(frame).toContain("nada tocando");
  expect(frame).toContain("/ para buscar · i para recomendações");
  expect(frame).toContain("rádio");
});

test("slash opens the search panel and typing fills the query", async () => {
  const { renderOnce, captureCharFrame, mockInput } = await make();
  mockInput.pressKey("/");
  await Bun.sleep(260);
  await renderOnce();
  await mockInput.typeText("daft");
  await renderOnce();
  const frame = captureCharFrame();
  expect(frame).toContain("buscar no YouTube Music");
  expect(frame).toContain("› daft");
});

test("playing a track loads it, shows its title, and space pauses", async () => {
  const { renderOnce, captureCharFrame, mockInput, app, player } = await make();
  app.playNow({ id: "abc123", title: "Get Lucky", artist: "Daft Punk", album: "Random Access Memories", duration: 369 });
  expect(player.loaded).toEqual(["https://music.youtube.com/watch?v=abc123"]);
  await Bun.sleep(1000);
  await renderOnce();
  let frame = captureCharFrame();
  expect(frame).toContain("Get Lucky");
  expect(frame).toContain("Daft Punk • Random Access Memories");
  expect(frame).toContain("0:12");
  expect(frame).toContain("3:20");
  mockInput.pressKey(" ");
  expect(player.paused).toBe(true);
  await renderOnce();
  frame = captureCharFrame();
  expect(frame).toContain("▶");
});

test("tab in search queues after the current track; n advances", async () => {
  const { app, player } = await make();
  app.playNow({ id: "a", title: "A", artist: "x" });
  app.queue.push({ id: "radio1", title: "R", artist: "y" });
  app.addToQueue({ id: "b", title: "B", artist: "z" });
  expect(app.queue.map((t) => t.id)).toEqual(["a", "b", "radio1"]);
  await app.next();
  expect(player.loaded.at(-1)).toContain("v=b");
});

test("cycling styles and resizing keep rendering", async () => {
  const { renderOnce, captureCharFrame, mockInput, resize } = await make(60, 24);
  mockInput.pressKey("v");
  await renderOnce();
  resize(30, 12);
  await renderOnce();
  resize(20, 6);
  await renderOnce();
  expect(captureCharFrame()).toContain("terminal pequeno");
});

test("c opens the account panel with sign-in options", async () => {
  const { renderOnce, captureCharFrame, mockInput } = await make(100, 40);
  mockInput.pressKey("c");
  await Bun.sleep(260);
  await renderOnce();
  const frame = captureCharFrame();
  expect(frame).toContain("conta do YouTube");
  expect(frame).toContain("colar o cookie manualmente");
  mockInput.pressKey("ARROW_DOWN");
  mockInput.pressKey("ARROW_DOWN");
  mockInput.pressKey("ARROW_DOWN");
  mockInput.pressKey("ARROW_DOWN");
  mockInput.pressEnter();
  await renderOnce();
  expect(captureCharFrame()).toContain("F12");
});

test("account panel wraps long Chrome error without truncation", async () => {
  const { renderOnce, captureCharFrame, mockInput, app } = await make(100, 40);
  mockInput.pressKey("c");
  await Bun.sleep(260);
  (app as any).acct.error = "o Chrome criptografa os cookies e não deixa ler; use o Firefox ou cole o cookie manualmente";
  await renderOnce();
  const frame = captureCharFrame();
  expect(frame).toContain("o Chrome criptografa os cookies");
  expect(frame).toContain("cole o");
  expect(frame).toContain("cookie manualmente");
  expect(frame).not.toContain("deixa ler…");
  expect(frame).not.toContain("manualmente…");
});

test("locked passphrase session opens unlock prompt, rejects wrong password, and exposes reset menu on Tab", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ytm-tui-app-test-"));
  tempDirs.push(dir);
  const store = new Map<string, string>();
  const authStore: AuthStoreOptions = {
    file: path.join(dir, "auth.json"),
    service: "ytm-tui-app-test",
    scryptN: 16384,
    secrets: {
      async get({ service, name }) { return store.get(`${service}:${name}`) ?? null; },
      async set({ service, name, value }) { store.set(`${service}:${name}`, value); },
      async delete({ service, name }) { return store.delete(`${service}:${name}`); },
    },
  };
  await saveAuth({ cookie: "SAPISID=sap1; __Secure-3PAPISID=sap3", account: { name: "LockedUser" } }, { mode: "passphrase", passphrase: "correct-horse" }, authStore);

  const { renderOnce, captureCharFrame, mockInput } = await make(100, 40, { auth: { status: "locked" }, authStore });
  mockInput.pressKey("c");
  await Bun.sleep(260);
  await renderOnce();
  expect(captureCharFrame()).toContain("sessão salva protegida por senha");
  expect(captureCharFrame()).toContain("digite a senha para destravar sua conta");

  await mockInput.typeText("wrong-pass");
  mockInput.pressEnter();
  await Bun.sleep(150);
  await renderOnce();
  expect(captureCharFrame()).toContain("senha incorreta; tente de novo");

  mockInput.pressKey("TAB");
  await renderOnce();
  expect(captureCharFrame()).toContain("esqueci a senha (apagar sessão salva)");
});

test("account panel shows browser login option and Esc cancels an in-progress login window", async () => {
  const { renderOnce, captureCharFrame, mockInput, app } = await make(100, 40);
  mockInput.pressKey("c");
  await Bun.sleep(260);
  (app as any).chromiumBrowser = { name: "Chrome", executable: "chrome.exe" };
  await renderOnce();
  expect(captureCharFrame()).toContain("fazer login pelo navegador (Chrome)");

  const ac = new AbortController();
  (app as any).loginAbort = ac;
  (app as any).acct.busy = "faça login na janela do Chrome e feche-a quando o YouTube Music abrir…";
  await renderOnce();
  expect(captureCharFrame()).toContain("esc cancelar login");
  mockInput.pressEscape();
  await Bun.sleep(60);
  expect(ac.signal.aborted).toBe(true);
});

test("i loads the home feed as soon as it opens", async () => {
  const { mockInput, app } = await make(100, 40);
  mockInput.pressKey("i");
  expect((app as any).home.loading).toBe(true);
});

test("helpers", () => {
  expect(fmtTime(369)).toBe("6:09");
  expect(fmtTime(3725)).toBe("1:02:05");
  expect(parseDuration("6:10")).toBe(370);
  expect(parseDuration("Daft Punk")).toBeUndefined();
  expect(fit("abcdef", 4)).toBe("abc…");
  expect(wrap("um dois tres quatro cinco", 10)).toEqual(["um dois", "tres", "quatro", "cinco"]);
  expect(wrap("abcdefghij", 4)).toEqual(["abcd", "efgh", "ij"]);
  expect(wrap("linha1\n\nlinha2", 20)).toEqual(["linha1", "", "linha2"]);
  expect(wrap("abc", 0)).toEqual([]);
});
