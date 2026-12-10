// Signing in: borrow the YouTube cookies of a browser where the user is already logged in,
// either through yt-dlp's cookie extraction or by pasting the request's cookie header.
// Only youtube.com cookies are kept, encrypted at rest with AES-256-GCM in the user's home folder.

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { sapisidOf, type Account, type Auth } from "./ytmusic";

const AUTH_FILE = path.join(os.homedir(), ".ytm-tui-auth.json");
const DEFAULT_SERVICE = "ytm-tui";
const KEY_NAME = "auth-key";
const DEFAULT_SCRYPT_N = 65536;
const MIN_SCRYPT_N = 16384;
const MAX_SCRYPT_N = 131072;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const AAD_KEYCHAIN = Buffer.from("ytm-tui:auth:v1:keychain", "utf8");
const AAD_PASSPHRASE = Buffer.from("ytm-tui:auth:v1:passphrase", "utf8");

export interface SavedAuth extends Auth {
  account?: Account;
}

export type AuthProtection = "keychain" | "passphrase";

export type AuthLoadResult =
  | { status: "none" }
  | { status: "ok"; auth: SavedAuth; protection: AuthProtection; migrated?: boolean }
  | { status: "locked" }
  | { status: "plaintext-unmigrated"; auth: SavedAuth; reason: string }
  | { status: "corrupt"; reason: string };

export interface SecretStore {
  get(opts: { service: string; name: string }): Promise<string | null>;
  set(opts: { service: string; name: string; value: string; persist?: "local" | "enterprise" }): Promise<void>;
  delete(opts: { service: string; name: string }): Promise<boolean>;
}

export interface AuthStoreOptions {
  file?: string;
  secrets?: SecretStore;
  service?: string;
  scryptN?: number;
}

export type SaveAuthMode = { mode: "keychain" } | { mode: "passphrase"; passphrase: string };

export class KeychainUnavailableError extends Error {
  constructor(message = "cofre do sistema indisponível", options?: ErrorOptions) {
    super(message, options);
    this.name = "KeychainUnavailableError";
  }
}

export class LoginCancelledError extends Error {
  constructor(message = "login cancelado") {
    super(message);
    this.name = "LoginCancelledError";
  }
}

export interface ChromiumBrowser {
  name: string;
  executable: string;
}

export interface CdpCookie {
  name: string;
  value: string;
  domain: string;
  path?: string;
  expires?: number;
}

const DEFAULT_SECRETS: SecretStore = {
  get: (o) => Bun.secrets.get(o),
  set: (o) => Bun.secrets.set(o),
  delete: (o) => Bun.secrets.delete(o),
};

function resolveStore(opts?: AuthStoreOptions) {
  return {
    file: opts?.file ?? AUTH_FILE,
    secrets: opts?.secrets ?? DEFAULT_SECRETS,
    service: opts?.service ?? DEFAULT_SERVICE,
  };
}

function isValidScryptN(n: unknown): n is number {
  return typeof n === "number" && Number.isInteger(n) && n >= MIN_SCRYPT_N && n <= MAX_SCRYPT_N && (n & (n - 1)) === 0;
}

function decodeB64(v: unknown, expectedBytes?: number): Buffer | null {
  if (typeof v !== "string" || v.length === 0 || v.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(v)) return null;
  const buf = Buffer.from(v, "base64");
  if (expectedBytes !== undefined && buf.length !== expectedBytes) return null;
  return buf;
}

function toSavedAuth(v: unknown): SavedAuth | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const raw = v as Record<string, unknown>;
  if (typeof raw.cookie !== "string" || !sapisidOf(raw.cookie)) return null;
  const out: SavedAuth = { cookie: raw.cookie };
  if (raw.account && typeof raw.account === "object" && !Array.isArray(raw.account)) {
    const acc = raw.account as Record<string, unknown>;
    if (typeof acc.name === "string" && acc.name) {
      out.account = {
        name: acc.name,
        ...(typeof acc.handle === "string" && acc.handle ? { handle: acc.handle } : {}),
      };
    }
  }
  return out;
}

function scryptAsync(passphrase: string, salt: Buffer, N: number, r: number, p: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const maxmem = Math.max(128 * 1024 * 1024, 256 * N * r);
    crypto.scrypt(passphrase.normalize("NFC"), salt, 32, { N, r, p, maxmem }, (err, key) => {
      if (err) reject(err);
      else resolve(key);
    });
  });
}

function encryptPayload(auth: SavedAuth, key: Buffer, aad: Buffer): { iv: string; tag: string; data: string } {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
  cipher.setAAD(aad);
  const data = Buffer.concat([cipher.update(JSON.stringify(auth), "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return { iv: iv.toString("base64"), tag: tag.toString("base64"), data: data.toString("base64") };
}

function decryptPayload(ivB64: unknown, tagB64: unknown, dataB64: unknown, key: Buffer, aad: Buffer): SavedAuth | null {
  const iv = decodeB64(ivB64, 12);
  const tag = decodeB64(tagB64, 16);
  const data = decodeB64(dataB64);
  if (!iv || !tag || !data || data.length === 0) return null;
  try {
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
    return toSavedAuth(JSON.parse(plain));
  } catch {
    return null;
  }
}

interface ParsedPassphraseEnvelope {
  N: number;
  r: number;
  p: number;
  salt: Buffer;
  iv: string;
  tag: string;
  data: string;
}

function parsePassphraseEnvelope(raw: Record<string, unknown>): ParsedPassphraseEnvelope | null {
  if (raw.v !== 1 || raw.mode !== "passphrase" || raw.alg !== "aes-256-gcm") return null;
  if (!raw.kdf || typeof raw.kdf !== "object" || Array.isArray(raw.kdf)) return null;
  const kdf = raw.kdf as Record<string, unknown>;
  if (kdf.name !== "scrypt" || !isValidScryptN(kdf.N)) return null;
  if (typeof kdf.r !== "number" || !Number.isInteger(kdf.r) || kdf.r < 1 || kdf.r > 16) return null;
  if (typeof kdf.p !== "number" || !Number.isInteger(kdf.p) || kdf.p < 1 || kdf.p > 4) return null;
  const salt = decodeB64(kdf.salt, 16);
  const iv = decodeB64(raw.iv, 12);
  const tag = decodeB64(raw.tag, 16);
  const data = decodeB64(raw.data);
  if (!salt || !iv || !tag || !data || data.length === 0) return null;
  return { N: kdf.N, r: kdf.r, p: kdf.p, salt, iv: raw.iv as string, tag: raw.tag as string, data: raw.data as string };
}

function parseKeychainEnvelope(raw: Record<string, unknown>): { iv: string; tag: string; data: string } | null {
  if (raw.v !== 1 || raw.mode !== "keychain" || raw.alg !== "aes-256-gcm") return null;
  const iv = decodeB64(raw.iv, 12);
  const tag = decodeB64(raw.tag, 16);
  const data = decodeB64(raw.data);
  if (!iv || !tag || !data || data.length === 0) return null;
  return { iv: raw.iv as string, tag: raw.tag as string, data: raw.data as string };
}

function writeFileAtomic(file: string, content: string) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.ytm-tui-auth.${crypto.randomBytes(8).toString("hex")}.tmp`);
  try {
    fs.writeFileSync(tmp, content, { encoding: "utf8", mode: 0o600 });
    if (process.platform !== "win32") fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

function wipeFile(file: string) {
  try {
    if (!fs.existsSync(file)) return;
    const st = fs.statSync(file);
    if (st.isFile() && st.size > 0) {
      const fd = fs.openSync(file, "r+");
      try {
        fs.writeSync(fd, Buffer.alloc(st.size), 0, st.size, 0);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    }
  } catch {
  } finally {
    fs.rmSync(file, { force: true });
  }
}

export async function saveAuth(a: SavedAuth, saveMode: SaveAuthMode = { mode: "keychain" }, opts?: AuthStoreOptions): Promise<void> {
  const clean = toSavedAuth(a);
  if (!clean) throw new Error("sessão inválida (cookies sem SAPISID)");
  const { file, secrets, service } = resolveStore(opts);

  if (saveMode.mode === "keychain") {
    let existingRaw: string | null;
    try {
      existingRaw = await secrets.get({ service, name: KEY_NAME });
    } catch (e) {
      throw new KeychainUnavailableError("cofre do sistema indisponível", { cause: e });
    }
    let key = decodeB64(existingRaw, 32);
    if (!key) {
      key = crypto.randomBytes(32);
      try {
        // Store only the 32-byte key in the OS vault: Windows Credential Manager rejects blobs > 2560 bytes,
        // while YouTube cookies routinely exceed that limit.
        await secrets.set({ service, name: KEY_NAME, value: key.toString("base64"), persist: "local" });
      } catch (e) {
        key.fill(0);
        throw new KeychainUnavailableError("cofre do sistema indisponível", { cause: e });
      }
    }
    try {
      const enc = encryptPayload(clean, key, AAD_KEYCHAIN);
      writeFileAtomic(file, JSON.stringify({ v: 1, mode: "keychain", alg: "aes-256-gcm", ...enc }, null, 2));
    } finally {
      key.fill(0);
    }
    return;
  }

  if (!saveMode.passphrase) throw new Error("a senha não pode ficar vazia");
  const N = opts?.scryptN ?? DEFAULT_SCRYPT_N;
  if (!isValidScryptN(N)) throw new Error("parâmetro scrypt inválido");
  const salt = crypto.randomBytes(16);
  const key = await scryptAsync(saveMode.passphrase, salt, N, SCRYPT_R, SCRYPT_P);
  try {
    const enc = encryptPayload(clean, key, AAD_PASSPHRASE);
    writeFileAtomic(
      file,
      JSON.stringify(
        {
          v: 1,
          mode: "passphrase",
          alg: "aes-256-gcm",
          kdf: { name: "scrypt", N, r: SCRYPT_R, p: SCRYPT_P, salt: salt.toString("base64") },
          ...enc,
        },
        null,
        2,
      ),
    );
  } finally {
    key.fill(0);
  }
  await secrets.delete({ service, name: KEY_NAME }).catch(() => {});
}

export async function loadAuth(opts?: AuthStoreOptions): Promise<AuthLoadResult> {
  const { file, secrets, service } = resolveStore(opts);
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return { status: "none" };
    return { status: "corrupt", reason: "não foi possível ler o arquivo de sessão" };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { status: "corrupt", reason: "arquivo de sessão corrompido" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { status: "corrupt", reason: "arquivo de sessão corrompido" };
  }
  const raw = parsed as Record<string, unknown>;

  if (raw.v === 1 && raw.mode === "passphrase") {
    return parsePassphraseEnvelope(raw) ? { status: "locked" } : { status: "corrupt", reason: "arquivo de sessão inválido" };
  }

  if (raw.v === 1 && raw.mode === "keychain") {
    const env = parseKeychainEnvelope(raw);
    if (!env) return { status: "corrupt", reason: "arquivo de sessão inválido" };
    let keyRaw: string | null;
    try {
      keyRaw = await secrets.get({ service, name: KEY_NAME });
    } catch {
      return { status: "corrupt", reason: "não foi possível acessar o cofre do sistema" };
    }
    const key = decodeB64(keyRaw, 32);
    if (!key) return { status: "corrupt", reason: "chave da sessão ausente no cofre do sistema" };
    let auth: SavedAuth | null;
    try {
      auth = decryptPayload(env.iv, env.tag, env.data, key, AAD_KEYCHAIN);
    } finally {
      key.fill(0);
    }
    if (!auth) return { status: "corrupt", reason: "não foi possível descriptografar a sessão salva" };
    return { status: "ok", auth, protection: "keychain" };
  }

  if (raw.v === undefined) {
    const legacy = toSavedAuth(raw);
    if (legacy) {
      try {
        await saveAuth(legacy, { mode: "keychain" }, opts);
        return { status: "ok", auth: legacy, protection: "keychain", migrated: true };
      } catch (e) {
        return { status: "plaintext-unmigrated", auth: legacy, reason: (e as Error).message };
      }
    }
  }

  return { status: "corrupt", reason: "formato de sessão desconhecido" };
}

export async function unlockAuth(passphrase: string, opts?: AuthStoreOptions): Promise<SavedAuth | null> {
  if (!passphrase) return null;
  const { file } = resolveStore(opts);
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const env = parsePassphraseEnvelope(parsed as Record<string, unknown>);
  if (!env) return null;
  const key = await scryptAsync(passphrase, env.salt, env.N, env.r, env.p);
  try {
    return decryptPayload(env.iv, env.tag, env.data, key, AAD_PASSPHRASE);
  } finally {
    key.fill(0);
  }
}

export async function clearAuth(opts?: AuthStoreOptions): Promise<void> {
  const { file, secrets, service } = resolveStore(opts);
  wipeFile(file);
  await secrets.delete({ service, name: KEY_NAME }).catch(() => {});
}

export interface Browser {
  id: string;
  name: string;
}

const LOGIN_URL = "https://accounts.google.com/ServiceLogin?ltmpl=music&service=youtube&continue=https%3A%2F%2Fmusic.youtube.com%2F";

/** Locates an installed Chromium-based browser executable for the interactive login window. */
export function findChromiumBrowser(): ChromiumBrowser | null {
  if (process.platform === "win32") {
    const pf = process.env.ProgramFiles ?? "C:\\Program Files";
    const pf86 = process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)";
    const local = process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local");
    const candidates: [string, string][] = [
      ["Chrome", path.join(pf, "Google", "Chrome", "Application", "chrome.exe")],
      ["Chrome", path.join(pf86, "Google", "Chrome", "Application", "chrome.exe")],
      ["Chrome", path.join(local, "Google", "Chrome", "Application", "chrome.exe")],
      ["Edge", path.join(pf86, "Microsoft", "Edge", "Application", "msedge.exe")],
      ["Edge", path.join(pf, "Microsoft", "Edge", "Application", "msedge.exe")],
      ["Edge", path.join(local, "Microsoft", "Edge", "Application", "msedge.exe")],
      ["Brave", path.join(pf, "BraveSoftware", "Brave-Browser", "Application", "brave.exe")],
      ["Brave", path.join(pf86, "BraveSoftware", "Brave-Browser", "Application", "brave.exe")],
      ["Brave", path.join(local, "BraveSoftware", "Brave-Browser", "Application", "brave.exe")],
      ["Vivaldi", path.join(local, "Vivaldi", "Application", "vivaldi.exe")],
      ["Vivaldi", path.join(pf, "Vivaldi", "Application", "vivaldi.exe")],
      ["Chromium", path.join(local, "Chromium", "Application", "chrome.exe")],
      ["Chromium", path.join(pf, "Chromium", "Application", "chrome.exe")],
    ];
    for (const [name, executable] of candidates) {
      if (fs.existsSync(executable)) return { name, executable };
    }
    return null;
  }

  if (process.platform === "darwin") {
    const candidates: [string, string][] = [
      ["Chrome", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"],
      ["Edge", "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"],
      ["Brave", "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser"],
      ["Vivaldi", "/Applications/Vivaldi.app/Contents/MacOS/Vivaldi"],
      ["Chromium", "/Applications/Chromium.app/Contents/MacOS/Chromium"],
    ];
    for (const [name, executable] of candidates) {
      if (fs.existsSync(executable)) return { name, executable };
    }
    return null;
  }

  const bins: [string, string][] = [
    ["Chrome", "google-chrome"],
    ["Chrome", "google-chrome-stable"],
    ["Chromium", "chromium"],
    ["Chromium", "chromium-browser"],
    ["Edge", "microsoft-edge"],
    ["Brave", "brave-browser"],
    ["Vivaldi", "vivaldi"],
  ];
  for (const [name, bin] of bins) {
    const executable = Bun.which(bin);
    if (executable) return { name, executable };
  }
  return null;
}

/** Turns CDP Storage.getCookies results into a cookie header with only youtube.com / music.youtube.com cookies. */
export function youtubeCookiesFromCdp(cookies: CdpCookie[], nowSec = Date.now() / 1000): string {
  const relevant = cookies
    .filter((c) => {
      if (typeof c?.name !== "string" || !c.name || typeof c.value !== "string" || typeof c.domain !== "string") return false;
      if (typeof c.expires === "number" && c.expires > 0 && c.expires < nowSec) return false;
      const d = c.domain.replace(/^\./, "").toLowerCase();
      return d === "youtube.com" || d === "music.youtube.com";
    })
    .sort((a, b) => {
      const da = a.domain.replace(/^\./, "").toLowerCase() === "music.youtube.com" ? 1 : 0;
      const db = b.domain.replace(/^\./, "").toLowerCase() === "music.youtube.com" ? 1 : 0;
      return da - db;
    });
  const pairs = new Map<string, string>();
  for (const c of relevant) pairs.set(c.name, c.value);
  return [...pairs].map(([k, v]) => `${k}=${v}`).join("; ");
}

async function readCdpCookiesFromProfile(executable: string, userDataDir: string, signal?: AbortSignal): Promise<CdpCookie[]> {
  const portFile = path.join(userDataDir, "DevToolsActivePort");
  fs.rmSync(portFile, { force: true });

  const proc = Bun.spawn(
    [
      executable,
      "--headless=new",
      `--user-data-dir=${userDataDir}`,
      "--remote-debugging-port=0",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-mode",
      "about:blank",
    ],
    { stdout: "ignore", stderr: "pipe" },
  );

  let stderrWsUrl = "";
  const reader = proc.stderr.getReader();
  const stderrTask = (async () => {
    const dec = new TextDecoder();
    let acc = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        acc += dec.decode(value, { stream: true });
        const m = acc.match(/DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[^\s]+)/);
        if (m?.[1]) {
          stderrWsUrl = m[1];
          break;
        }
      }
    } catch {
    } finally {
      reader.cancel().catch(() => {});
    }
  })();

  const onAbort = () => {
    try {
      proc.kill();
    } catch {}
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    let wsUrl = "";
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      if (signal?.aborted) throw new LoginCancelledError();
      if (stderrWsUrl) {
        wsUrl = stderrWsUrl;
        break;
      }
      if (fs.existsSync(portFile)) {
        try {
          const lines = fs.readFileSync(portFile, "utf8").trim().split(/\r?\n/);
          if (lines[0] && lines[1]) {
            wsUrl = `ws://127.0.0.1:${lines[0]}${lines[1]}`;
            break;
          }
        } catch {}
      }
      if (proc.exitCode != null) break;
      await Bun.sleep(50);
    }
    if (signal?.aborted) throw new LoginCancelledError();
    if (!wsUrl) throw new Error("não consegui ler os cookies da janela de login (DevTools não respondeu)");

    return await new Promise<CdpCookie[]>((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      let settled = false;
      const done = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", abortWs);
        fn();
      };
      const abortWs = () => done(() => { ws.close(); reject(new LoginCancelledError()); });
      signal?.addEventListener("abort", abortWs, { once: true });
      const timer = setTimeout(() => done(() => { ws.close(); reject(new Error("tempo esgotado lendo os cookies do login")); }), 8000);

      ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: "Storage.getCookies" }));
      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(String(ev.data)) as { id?: number; result?: { cookies?: CdpCookie[] }; error?: { message?: string } };
          if (msg.id !== 1) return;
          try {
            ws.send(JSON.stringify({ id: 2, method: "Browser.close" }));
          } catch {}
          done(() => {
            ws.close();
            if (msg.error) reject(new Error(msg.error.message ?? "erro ao ler cookies"));
            else resolve(msg.result?.cookies ?? []);
          });
        } catch {}
      };
      ws.onerror = () => done(() => reject(new Error("erro de conexão com a janela de login")));
      ws.onclose = () => done(() => reject(new Error("a conexão com o navegador fechou antes de ler os cookies")));
    });
  } finally {
    signal?.removeEventListener("abort", onAbort);
    reader.cancel().catch(() => {});
    await Promise.race([proc.exited, Bun.sleep(1500)]);
    if (proc.exitCode == null) {
      try {
        proc.kill();
      } catch {}
      await Promise.race([proc.exited, Bun.sleep(1000)]);
    }
    await Promise.race([stderrTask, Bun.sleep(200)]);
  }
}

async function removeProfileDir(dir: string) {
  const cookieFiles = [
    path.join(dir, "Default", "Network", "Cookies"),
    path.join(dir, "Default", "Network", "Cookies-journal"),
    path.join(dir, "Default", "Cookies"),
    path.join(dir, "Default", "Cookies-journal"),
  ];
  for (const f of cookieFiles) wipeFile(f);
  for (let i = 0; i < 8; i++) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return;
    } catch {
      await Bun.sleep(150);
    }
  }
}

/**
 * Opens a clean browser window with an isolated temporary profile directly on Google / YouTube Music login.
 * No automation or debugging flags are set during sign-in; after the user closes the window, only the
 * youtube.com cookies are read from that dedicated temporary profile via CDP and the profile is wiped.
 */
export async function loginWithBrowserWindow(opts?: {
  browser?: ChromiumBrowser;
  signal?: AbortSignal;
  onPhase?: (phase: "waiting" | "reading") => void;
}): Promise<string> {
  const browser = opts?.browser ?? findChromiumBrowser();
  if (!browser) throw new Error("não achei Chrome, Edge ou Brave instalado; use o Firefox ou cole o cookie manualmente");

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ytm-tui-login-"));
  if (process.platform !== "win32") fs.chmodSync(dir, 0o700);
  try {
    if (opts?.signal?.aborted) throw new LoginCancelledError();
    opts?.onPhase?.("waiting");
    const proc = Bun.spawn(
      [
        browser.executable,
        `--user-data-dir=${dir}`,
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-background-mode",
        "--window-size=980,740",
        LOGIN_URL,
      ],
      { stdout: "ignore", stderr: "ignore" },
    );

    const onAbort = () => {
      try {
        proc.kill();
      } catch {}
    };
    opts?.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      await proc.exited;
    } finally {
      opts?.signal?.removeEventListener("abort", onAbort);
    }

    if (opts?.signal?.aborted) throw new LoginCancelledError();
    await Bun.sleep(250);
    opts?.onPhase?.("reading");

    const cookies = await readCdpCookiesFromProfile(browser.executable, dir, opts?.signal);
    const cookie = youtubeCookiesFromCdp(cookies);
    if (sapisidOf(cookie)) return cookie;
    throw new Error("não encontrei login do YouTube na janela; entre na conta, aguarde o YouTube Music abrir e só então feche a janela");
  } finally {
    await removeProfileDir(dir);
  }
}

/** Browsers with a profile on this machine, in the order they are most likely to work. */
export function detectBrowsers(): Browser[] {
  const local = process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local");
  const roaming = process.env.APPDATA ?? path.join(os.homedir(), "AppData", "Roaming");
  const home = os.homedir();
  const all: (Browser & { dirs: string[] })[] = [
    { id: "firefox", name: "Firefox", dirs: [path.join(roaming, "Mozilla", "Firefox", "Profiles"), path.join(home, ".mozilla", "firefox"), path.join(home, "Library", "Application Support", "Firefox")] },
    { id: "edge", name: "Edge", dirs: [path.join(local, "Microsoft", "Edge", "User Data"), path.join(home, ".config", "microsoft-edge"), path.join(home, "Library", "Application Support", "Microsoft Edge")] },
    { id: "chrome", name: "Chrome", dirs: [path.join(local, "Google", "Chrome", "User Data"), path.join(home, ".config", "google-chrome"), path.join(home, "Library", "Application Support", "Google", "Chrome")] },
    { id: "brave", name: "Brave", dirs: [path.join(local, "BraveSoftware", "Brave-Browser", "User Data"), path.join(home, ".config", "BraveSoftware", "Brave-Browser")] },
    { id: "vivaldi", name: "Vivaldi", dirs: [path.join(local, "Vivaldi", "User Data"), path.join(home, ".config", "vivaldi")] },
    { id: "opera", name: "Opera", dirs: [path.join(roaming, "Opera Software", "Opera Stable")] },
  ];
  return all.filter((b) => b.dirs.some((d) => fs.existsSync(d))).map(({ id, name }) => ({ id, name }));
}

/** Turns a Netscape cookies.txt into a cookie header with only the youtube.com cookies. */
export function youtubeCookiesFromJar(jar: string): string {
  const pairs = new Map<string, string>();
  for (const raw of jar.split(/\r?\n/)) {
    const line = raw.startsWith("#HttpOnly_") ? raw.slice("#HttpOnly_".length) : raw;
    if (!line || line.startsWith("#")) continue;
    const f = line.split("\t");
    if (f.length < 7) continue;
    const domain = f[0]!.replace(/^\./, "");
    if (domain === "youtube.com" || domain.endsWith(".youtube.com")) pairs.set(f[5]!, f[6]!);
  }
  return [...pairs].map(([k, v]) => `${k}=${v}`).join("; ");
}

/**
 * Reads the browser's YouTube cookies through yt-dlp. yt-dlp dumps the whole cookie jar to a
 * private temporary directory; it is reduced to youtube.com cookies and wiped right away.
 */
export async function cookiesFromBrowser(ytdlp: string, browser: string, displayName = browser): Promise<string> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ytm-tui-jar-"));
  if (process.platform !== "win32") fs.chmodSync(dir, 0o700);
  const tmp = path.join(dir, "cookies.txt");
  try {
    const proc = Bun.spawn([ytdlp, "--cookies-from-browser", browser, "--cookies", tmp, "--flat-playlist", "--skip-download", "ytsearch0:x"], {
      stdout: "ignore",
      stderr: "pipe",
    });
    const err = await new Response(proc.stderr).text();
    await proc.exited;
    const jar = fs.existsSync(tmp) ? fs.readFileSync(tmp, "utf8") : "";
    const cookie = youtubeCookiesFromJar(jar);
    if (sapisidOf(cookie)) return cookie;
    throw new Error(explain(err, displayName));
  } finally {
    wipeFile(tmp);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function explain(stderr: string, browser: string): string {
  const s = stderr.toLowerCase();
  if (s.includes("could not copy") || s.includes("permission denied") || s.includes("being used by another process"))
    return `feche o ${browser} por completo e tente de novo (o arquivo de cookies está travado)`;
  if (s.includes("app-bound") || s.includes("v20") || s.includes("failed to decrypt"))
    return `o ${browser} criptografa os cookies e não deixa ler; use o Firefox ou cole o cookie manualmente`;
  if (s.includes("could not find") || s.includes("no such file")) return `não achei o perfil do ${browser}`;
  return `não achei login do YouTube no ${browser}; abra music.youtube.com nele, entre na conta e tente de novo`;
}

function unescapeCmd(s: string): string {
  return s.replace(/\^(.)|%%/g, (_, ch: string | undefined) => ch ?? "%");
}

/**
 * Accepts a raw cookie string, a "cookie: ..." header line, a block of request headers,
 * a cURL command (bash or Windows cmd), a `fetch()` snippet, or a Netscape cookies.txt block.
 */
export function cookieFromPaste(text: string): string | null {
  const t = text.trim();
  if (!t) return null;

  const candidates: string[] = [];

  // 1. Chrome on Windows "Copy as cURL (cmd)" uses caret-escaped quotes ^"..."^
  const cmdB = t.match(/(?:^|\s)(?:-b|--cookie)\s+\^"(.+?)\^"/s);
  if (cmdB?.[1]) candidates.push(unescapeCmd(cmdB[1]).trim());
  const cmdH = t.match(/(?:^|\s)-H\s+\^"cookie:\s*(.+?)\^"/is);
  if (cmdH?.[1]) candidates.push(unescapeCmd(cmdH[1]).trim());

  // 2. Standard cURL (bash)
  const curlB = t.match(/(?:^|\s)(?:-b|--cookie)\s+(['"])(.+?)\1/s);
  if (curlB?.[2]) candidates.push(curlB[2].trim());

  // 3. Copy as fetch / JSON header object
  const fetchMatch = t.match(/["']cookie["']\s*:\s*(["'])([^\r\n]+?)\1/i);
  if (fetchMatch?.[2]) candidates.push(fetchMatch[2].trim());

  // 4. Raw HTTP header line or two-line DevTools header copy
  const header = t.match(/(?:^|[\s'"])cookie:\s*([^\r\n'"]+)/i);
  if (header?.[1]) candidates.push(header[1].trim());
  const twoLine = t.match(/(?:^|\r?\n)\s*cookie:?\s*\r?\n([^\r\n]+)/i);
  if (twoLine?.[1]) candidates.push(twoLine[1].trim());

  // 5. Netscape cookies.txt paste
  if (t.includes("\t")) candidates.push(youtubeCookiesFromJar(t));

  // 6. Raw single-line cookie string
  if (t.includes("=") && !t.includes("\n")) candidates.push(t);

  for (const c of candidates) {
    if (c && sapisidOf(c)) return c;
  }
  return null;
}
