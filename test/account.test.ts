import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  KeychainUnavailableError,
  LoginCancelledError,
  clearAuth,
  cookieFromPaste,
  loadAuth,
  loginWithBrowserWindow,
  saveAuth,
  unlockAuth,
  youtubeCookiesFromCdp,
  youtubeCookiesFromJar,
  type AuthStoreOptions,
  type SavedAuth,
  type SecretStore,
} from "../src/account";
import { cookieValue, sapisidOf } from "../src/ytmusic";

const RAW = "VISITOR_INFO1_LIVE=abc; SAPISID=sap123/xyz; __Secure-3PAPISID=sap3; SID=s1";

const tempDirs: string[] = [];

function makeMemorySecrets(initial: Record<string, string> = {}): {
  store: SecretStore;
  data: Map<string, string>;
  lastPersist: ("local" | "enterprise" | undefined)[];
} {
  const data = new Map<string, string>(Object.entries(initial));
  const lastPersist: ("local" | "enterprise" | undefined)[] = [];
  return {
    data,
    lastPersist,
    store: {
      async get({ service, name }) {
        return data.get(`${service}:${name}`) ?? null;
      },
      async set({ service, name, value, persist }) {
        lastPersist.push(persist);
        data.set(`${service}:${name}`, value);
      },
      async delete({ service, name }) {
        return data.delete(`${service}:${name}`);
      },
    },
  };
}

function makeTempStore(secrets?: SecretStore): { file: string; dir: string; opts: AuthStoreOptions } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ytm-tui-acct-test-"));
  tempDirs.push(dir);
  const file = path.join(dir, "auth.json");
  return {
    file,
    dir,
    opts: { file, secrets, service: "ytm-tui-test", scryptN: 16384 },
  };
}

afterEach(() => {
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

test("keeps only youtube.com cookies from a Netscape jar", () => {
  const jar = [
    "# Netscape HTTP Cookie File",
    ".youtube.com\tTRUE\t/\tTRUE\t2000000000\tSAPISID\tsap123",
    "#HttpOnly_.youtube.com\tTRUE\t/\tTRUE\t2000000000\tSID\ts1",
    "music.youtube.com\tFALSE\t/\tTRUE\t2000000000\tPREF\tf1",
    ".google.com\tTRUE\t/\tTRUE\t2000000000\tSAPISID\tgoogle-should-not-leak",
    ".notyoutube.com\tTRUE\t/\tTRUE\t2000000000\tX\tnope",
    ".bank.example\tTRUE\t/\tTRUE\t2000000000\tsession\tsecret",
  ].join("\n");
  expect(youtubeCookiesFromJar(jar)).toBe("SAPISID=sap123; SID=s1; PREF=f1");
});

test("reads the cookie from a raw string, a header line, and cURL commands", () => {
  expect(cookieFromPaste(RAW)).toBe(RAW);
  expect(cookieFromPaste(`accept: */*\ncookie: ${RAW}\nuser-agent: x`)).toBe(RAW);
  expect(cookieFromPaste(`curl 'https://music.youtube.com/youtubei/v1/browse' -H 'accept: */*' -H 'cookie: ${RAW}' --data-raw '{}'`)).toBe(RAW);
  expect(cookieFromPaste(`curl "https://music.youtube.com/" -b "${RAW}" -H "x: y"`)).toBe(RAW);
  expect(cookieFromPaste("hello world")).toBeNull();
  expect(cookieFromPaste("a=b; c=d")).toBeNull(); // no SAPISID: not a signed-in session
});

test("reads the cookie from Windows cmd cURL, fetch snippets, two-line headers, and Netscape jars", () => {
  const cmdCurlB = [
    'curl ^"https://music.youtube.com/youtubei/v1/browse^" ^',
    '  -H ^"accept: */*^" ^',
    '  -b ^"VISITOR=1^&2; SAPISID=sap123/xyz%%20q; __Secure-3PAPISID=sap3; SID=s1^"',
  ].join("\r\n");
  expect(cookieFromPaste(cmdCurlB)).toBe("VISITOR=1&2; SAPISID=sap123/xyz%20q; __Secure-3PAPISID=sap3; SID=s1");

  const cmdCurlH = 'curl ^"https://music.youtube.com/^" -H ^"cookie: SAPISID=sap^&1; SID=s2^"';
  expect(cookieFromPaste(cmdCurlH)).toBe("SAPISID=sap&1; SID=s2");

  const fetchSnippet = [
    'fetch("https://music.youtube.com/youtubei/v1/browse", {',
    '  "headers": {',
    '    "accept": "*/*",',
    `    "cookie": "${RAW}"`,
    "  }",
    "});",
  ].join("\n");
  expect(cookieFromPaste(fetchSnippet)).toBe(RAW);

  expect(cookieFromPaste(`cookie:\n${RAW}`)).toBe(RAW);
  expect(cookieFromPaste(`cookie\n${RAW}`)).toBe(RAW);

  const jarPaste = ".youtube.com\tTRUE\t/\tTRUE\t2000000000\tSAPISID\tsap999\n.youtube.com\tTRUE\t/\tTRUE\t2000000000\tSID\tsid999";
  expect(cookieFromPaste(jarPaste)).toBe("SAPISID=sap999; SID=sid999");
});

test("prefers the secure SAPISID variant", () => {
  expect(sapisidOf(RAW)).toBe("sap3");
  expect(sapisidOf("SAPISID=only")).toBe("only");
  expect(cookieValue(RAW, "SAPISID")).toBe("sap123/xyz");
});

test("saveAuth and loadAuth encrypt session in keychain mode without plaintext on disk", async () => {
  const mem = makeMemorySecrets();
  const { file, opts } = makeTempStore(mem.store);
  const auth: SavedAuth = { cookie: RAW, account: { name: "Maria", handle: "@maria" } };

  expect(await loadAuth(opts)).toEqual({ status: "none" });

  await saveAuth(auth, { mode: "keychain" }, opts);
  expect(mem.lastPersist).toEqual(["local"]);
  const storedKey = mem.data.get("ytm-tui-test:auth-key");
  expect(storedKey).toBeDefined();
  expect(Buffer.from(storedKey!, "base64").length).toBe(32);

  const rawFile = fs.readFileSync(file, "utf8");
  expect(rawFile).not.toContain("sap123");
  expect(rawFile).not.toContain("sap3");
  expect(rawFile).not.toContain("Maria");
  const json = JSON.parse(rawFile);
  expect(json).toMatchObject({ v: 1, mode: "keychain", alg: "aes-256-gcm" });

  const loaded = await loadAuth(opts);
  expect(loaded).toEqual({ status: "ok", auth, protection: "keychain" });
});

test("saveAuth handles cookies larger than Windows Credential Manager 2560-byte limit", async () => {
  const mem = makeMemorySecrets();
  const { opts } = makeTempStore(mem.store);
  const bigCookie = `${RAW}; BIG_COOKIE=${"x".repeat(4200)}`;
  const auth: SavedAuth = { cookie: bigCookie, account: { name: "BigUser" } };

  await saveAuth(auth, { mode: "keychain" }, opts);
  const loaded = await loadAuth(opts);
  expect(loaded).toEqual({ status: "ok", auth, protection: "keychain" });
});

test("tampering with ciphertext, tag, iv, mode, or missing key reports corrupt", async () => {
  const mem = makeMemorySecrets();
  const { file, opts } = makeTempStore(mem.store);
  await saveAuth({ cookie: RAW, account: { name: "Maria" } }, { mode: "keychain" }, opts);
  const orig = JSON.parse(fs.readFileSync(file, "utf8"));

  for (const field of ["data", "tag", "iv"] as const) {
    const mutated = { ...orig };
    const buf = Buffer.from(mutated[field], "base64");
    buf[0] = (buf[0] ?? 0) ^ 0xff;
    mutated[field] = buf.toString("base64");
    fs.writeFileSync(file, JSON.stringify(mutated));
    expect((await loadAuth(opts)).status).toBe("corrupt");
  }

  fs.writeFileSync(file, JSON.stringify({ ...orig, mode: "passphrase" }));
  expect((await loadAuth(opts)).status).toBe("corrupt");

  fs.writeFileSync(file, JSON.stringify(orig));
  mem.data.clear();
  expect((await loadAuth(opts)).status).toBe("corrupt");
});

test("clearAuth removes both file and keychain secret", async () => {
  const mem = makeMemorySecrets();
  const { file, opts } = makeTempStore(mem.store);
  await saveAuth({ cookie: RAW }, { mode: "keychain" }, opts);
  expect(fs.existsSync(file)).toBe(true);
  expect(mem.data.size).toBe(1);

  await clearAuth(opts);
  expect(fs.existsSync(file)).toBe(false);
  expect(mem.data.size).toBe(0);
  expect(await loadAuth(opts)).toEqual({ status: "none" });
});

test("legacy plaintext file auto-migrates to encrypted keychain storage", async () => {
  const mem = makeMemorySecrets();
  const { file, opts } = makeTempStore(mem.store);
  const legacy: SavedAuth = { cookie: RAW, account: { name: "LegacyUser" } };
  fs.writeFileSync(file, JSON.stringify(legacy));

  const res = await loadAuth(opts);
  expect(res).toEqual({ status: "ok", auth: legacy, protection: "keychain", migrated: true });

  const migratedRaw = fs.readFileSync(file, "utf8");
  expect(migratedRaw).not.toContain("sap123");
  expect(JSON.parse(migratedRaw).mode).toBe("keychain");
});

test("unavailable keychain throws KeychainUnavailableError without writing plaintext and flags legacy files", async () => {
  const failingSecrets: SecretStore = {
    async get() {
      throw new Error("no keyring daemon");
    },
    async set() {
      throw new Error("no keyring daemon");
    },
    async delete() {
      return false;
    },
  };
  const { file, opts } = makeTempStore(failingSecrets);

  await expect(saveAuth({ cookie: RAW }, { mode: "keychain" }, opts)).rejects.toBeInstanceOf(KeychainUnavailableError);
  expect(fs.existsSync(file)).toBe(false);

  const legacy: SavedAuth = { cookie: RAW, account: { name: "Legacy" } };
  fs.writeFileSync(file, JSON.stringify(legacy));
  const res = await loadAuth(opts);
  expect(res.status).toBe("plaintext-unmigrated");
  if (res.status === "plaintext-unmigrated") expect(res.auth).toEqual(legacy);
});

test("passphrase mode locks at rest, deletes keychain key, and unlocks with right password", async () => {
  const mem = makeMemorySecrets({ "ytm-tui-test:auth-key": Buffer.alloc(32, 7).toString("base64") });
  const { file, opts } = makeTempStore(mem.store);
  const auth: SavedAuth = { cookie: RAW, account: { name: "SecretUser", handle: "@sec" } };

  await saveAuth(auth, { mode: "passphrase", passphrase: "minha-senha-secreta" }, opts);
  expect(mem.data.has("ytm-tui-test:auth-key")).toBe(false);

  const rawFile = fs.readFileSync(file, "utf8");
  expect(rawFile).not.toContain("sap123");
  expect(rawFile).not.toContain("SecretUser");

  expect(await loadAuth(opts)).toEqual({ status: "locked" });
  expect(await unlockAuth("senha-errada", opts)).toBeNull();
  expect(await unlockAuth("minha-senha-secreta", opts)).toEqual(auth);
});

test("out-of-bounds scrypt N in passphrase envelope is rejected safely", async () => {
  const mem = makeMemorySecrets();
  const { file, opts } = makeTempStore(mem.store);
  await saveAuth({ cookie: RAW }, { mode: "passphrase", passphrase: "abcde" }, opts);

  const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  parsed.kdf.N = 1073741824;
  fs.writeFileSync(file, JSON.stringify(parsed));

  expect((await loadAuth(opts)).status).toBe("corrupt");
  expect(await unlockAuth("abcde", opts)).toBeNull();
});

test("youtubeCookiesFromCdp keeps only valid youtube.com / music.youtube.com cookies and prefers music.youtube.com", () => {
  const now = 1_700_000_000;
  const header = youtubeCookiesFromCdp(
    [
      { name: "PREF", value: "root-pref", domain: ".youtube.com", expires: now + 3600 },
      { name: "SAPISID", value: "sap123", domain: ".youtube.com", expires: -1 },
      { name: "__Secure-3PAPISID", value: "sap3", domain: ".youtube.com", expires: 0 },
      { name: "PREF", value: "music-pref", domain: "music.youtube.com", expires: now + 3600 },
      { name: "OLD", value: "expired", domain: ".youtube.com", expires: now - 10 },
      { name: "SID", value: "google-secret", domain: ".google.com", expires: now + 3600 },
      { name: "GAIA", value: "accounts-secret", domain: "accounts.google.com", expires: now + 3600 },
      { name: "STUDIO", value: "studio-only", domain: "studio.youtube.com", expires: now + 3600 },
    ],
    now,
  );
  expect(header).toBe("PREF=music-pref; SAPISID=sap123; __Secure-3PAPISID=sap3");
});

test("loginWithBrowserWindow rejects immediately with LoginCancelledError when signal is already aborted", async () => {
  const ac = new AbortController();
  ac.abort();
  await expect(
    loginWithBrowserWindow({ browser: { name: "Chrome", executable: "chrome" }, signal: ac.signal }),
  ).rejects.toBeInstanceOf(LoginCancelledError);
});
