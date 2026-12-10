// YouTube Music metadata through its public web API (InnerTube, WEB_REMIX client).
// Search and the radio ("up next") queue come from here; audio is resolved by mpv + yt-dlp.

import { parseDuration } from "./util";

export interface Track {
  id: string;
  title: string;
  artist: string;
  album?: string;
  duration?: number;
  thumb?: string;
  /** Added by the user with Tab, as opposed to filled in by the radio. */
  queued?: boolean;
}

const BASE = "https://music.youtube.com/youtubei/v1";
const CONTEXT = { client: { clientName: "WEB_REMIX", clientVersion: "1.20241127.01.00", hl: "pt", gl: "BR" } };
/** Search filter: songs only. */
const SONGS_FILTER = "EgWKAQIIAWoKEAkQBRAKEAMQBA%3D%3D";
const TYPE_LABELS = new Set(["Música", "Song", "Vídeo", "Video", "Episódio", "Episode"]);

// ---------------------------------------------------------------------------------------------
// Account: requests carry the browser's YouTube cookies plus the SAPISIDHASH header the web app
// sends, so search, radio and the home feed come back personalized.

export interface Auth {
  /** `name=value; name=value` cookies for youtube.com. */
  cookie: string;
}

let auth: Auth | null = null;
export const setAuth = (a: Auth | null) => void (auth = a);
export const hasAuth = () => auth != null;

const ORIGIN = "https://music.youtube.com";

export function cookieValue(cookie: string, name: string): string | undefined {
  for (const part of cookie.split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return undefined;
}

export const sapisidOf = (cookie: string) => cookieValue(cookie, "__Secure-3PAPISID") ?? cookieValue(cookie, "SAPISID");

function authHeaders(a: Auth): Record<string, string> {
  const sapisid = sapisidOf(a.cookie);
  if (!sapisid) return {};
  const ts = Math.floor(Date.now() / 1000);
  const hash = new Bun.CryptoHasher("sha1").update(`${ts} ${sapisid} ${ORIGIN}`).digest("hex");
  return { cookie: a.cookie, authorization: `SAPISIDHASH ${ts}_${hash}`, "x-goog-authuser": "0", "x-origin": ORIGIN };
}

async function call(endpoint: string, payload: object, signal?: AbortSignal, query = ""): Promise<any> {
  const res = await fetch(`${BASE}/${endpoint}?prettyPrint=false${query}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: ORIGIN,
      referer: `${ORIGIN}/`,
      "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36",
      ...(auth ? authHeaders(auth) : {}),
    },
    body: JSON.stringify({ context: CONTEXT, ...payload }),
    signal,
  });
  if (res.status === 401 || res.status === 403) throw new Error(auth ? "a sessão expirou: entre na conta de novo (c)" : `acesso negado (${res.status})`);
  if (!res.ok) throw new Error(`YouTube Music respondeu ${res.status}`);
  return res.json();
}

export interface Account {
  name: string;
  handle?: string;
}

/** Who the current cookies belong to, or null when they are not signed in. */
export async function account(): Promise<Account | null> {
  const j = await call("account/account_menu", {});
  const h = j?.actions?.[0]?.openPopupAction?.popup?.multiPageMenuRenderer?.header?.activeAccountHeaderRenderer;
  const name = runsText(h?.accountName?.runs);
  return name ? { name, handle: runsText(h?.channelHandle?.runs) || undefined } : null;
}

const runsText = (runs: any[] | undefined) => (runs ?? []).map((r) => r.text ?? "").join("");

/** Album art URLs on googleusercontent accept a size suffix; ask for a large square. */
export function bigThumb(url: string | undefined): string | undefined {
  if (!url) return undefined;
  if (/googleusercontent\.com|ggpht\.com/.test(url)) return url.replace(/=w\d+-h\d+.*$/, "=w1200-h1200-l90-rj");
  return url;
}

function parseListItem(item: any): Track | null {
  const r = item?.musicResponsiveListItemRenderer;
  if (!r) return null;
  const cols = r.flexColumns ?? [];
  const titleRuns = cols[0]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs;
  const id =
    r.playlistItemData?.videoId ??
    titleRuns?.[0]?.navigationEndpoint?.watchEndpoint?.videoId ??
    r.overlay?.musicItemThumbnailOverlayRenderer?.content?.musicPlayButtonRenderer?.playNavigationEndpoint?.watchEndpoint?.videoId;
  if (!id) return null;
  const meta = runsText(cols[1]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs)
    .split(" • ")
    .map((s) => s.trim())
    .filter((s) => s && !TYPE_LABELS.has(s));
  let duration: number | undefined;
  if (meta.length && parseDuration(meta.at(-1)) !== undefined) duration = parseDuration(meta.pop());
  const thumbs = r.thumbnail?.musicThumbnailRenderer?.thumbnail?.thumbnails;
  return {
    id,
    title: runsText(titleRuns) || "(sem título)",
    artist: meta[0] ?? "",
    album: meta.length > 1 && !/^\d{4}$/.test(meta[1]!) ? meta[1] : undefined,
    duration,
    thumb: bigThumb(thumbs?.at(-1)?.url),
  };
}

function collectListItems(node: any, out: Track[], seen: Set<string>) {
  if (!node || typeof node !== "object") return;
  if (node.musicResponsiveListItemRenderer) {
    const t = parseListItem(node);
    if (t && !seen.has(t.id)) {
      seen.add(t.id);
      out.push(t);
    }
    return;
  }
  for (const v of Array.isArray(node) ? node : Object.values(node)) collectListItems(v, out, seen);
}

export async function search(query: string, signal?: AbortSignal): Promise<Track[]> {
  const out: Track[] = [];
  const seen = new Set<string>();
  collectListItems(await call("search", { query, params: SONGS_FILTER }, signal), out, seen);
  // Some queries (live sets, covers) only exist as videos: fall back to an unfiltered search.
  if (out.length === 0) collectListItems(await call("search", { query }, signal), out, seen);
  return out;
}

function parsePanelVideo(v: any): Track | null {
  if (!v?.videoId) return null;
  const meta = runsText(v.longBylineText?.runs)
    .split(" • ")
    .map((s) => s.trim());
  return {
    id: v.videoId,
    title: runsText(v.title?.runs) || "(sem título)",
    artist: meta[0] ?? "",
    album: meta[1] && !/^\d{4}$/.test(meta[1]) ? meta[1] : undefined,
    duration: parseDuration(runsText(v.lengthText?.runs)),
    thumb: bigThumb(v.thumbnail?.thumbnails?.at(-1)?.url),
  };
}

/** The YouTube Music radio for a track: similar songs, starting with the track itself. */
export async function radio(videoId: string, signal?: AbortSignal): Promise<Track[]> {
  return parseQueue(await call("next", { videoId, playlistId: `RDAMVM${videoId}`, isAudioOnly: true }, signal));
}

/** The tracks of a playlist, album or mix, as the web player would queue them. */
export async function playlistQueue(playlistId: string, videoId?: string): Promise<Track[]> {
  return parseQueue(await call("next", { playlistId, ...(videoId ? { videoId } : {}), isAudioOnly: true }));
}

function parseQueue(j: any): Track[] {
  const items =
    j?.contents?.singleColumnMusicWatchNextResultsRenderer?.tabbedRenderer?.watchNextTabbedResultsRenderer?.tabs?.[0]
      ?.tabRenderer?.content?.musicQueueRenderer?.content?.playlistPanelRenderer?.contents ?? [];
  const out: Track[] = [];
  for (const it of items) {
    const v = it.playlistPanelVideoRenderer ?? it.playlistPanelVideoWrapperRenderer?.primaryRenderer?.playlistPanelVideoRenderer;
    const t = parsePanelVideo(v);
    if (t) out.push(t);
  }
  return out;
}

/** Fallback search through yt-dlp when the web API is unavailable. Titles only, covers come from i.ytimg.com. */
export async function searchWithYtDlp(ytdlp: string, query: string): Promise<Track[]> {
  const url = `https://music.youtube.com/search?q=${encodeURIComponent(query)}#songs`;
  const proc = Bun.spawn([ytdlp, "--flat-playlist", "-J", "--playlist-items", "1:20", url], { stdout: "pipe", stderr: "ignore" });
  const text = await new Response(proc.stdout).text();
  await proc.exited;
  const j = JSON.parse(text);
  return (j.entries ?? [])
    .filter((e: any) => e?.id)
    .map((e: any) => ({ id: e.id, title: e.title ?? e.id, artist: e.channel ?? e.uploader ?? "", duration: e.duration ?? undefined }));
}

export const watchUrl = (id: string) => `https://music.youtube.com/watch?v=${id}`;

// ---------------------------------------------------------------------------------------------
// Home feed: the shelves of the YouTube Music start page (personalized when signed in).

export type HomeItem =
  | { kind: "song"; track: Track }
  | { kind: "list"; title: string; subtitle: string; playlistId: string; videoId?: string; thumb?: string };

export interface HomeSection {
  title: string;
  items: HomeItem[];
}

function parseTwoRow(r: any): HomeItem | null {
  const title = runsText(r.title?.runs);
  const subtitle = runsText(r.subtitle?.runs);
  const thumb = bigThumb(r.thumbnailRenderer?.musicThumbnailRenderer?.thumbnail?.thumbnails?.at(-1)?.url);
  const play = r.thumbnailOverlay?.musicItemThumbnailOverlayRenderer?.content?.musicPlayButtonRenderer?.playNavigationEndpoint;
  const watch = r.navigationEndpoint?.watchEndpoint ?? play?.watchEndpoint;
  const playlistId = play?.watchPlaylistEndpoint?.playlistId;
  if (watch?.videoId && !playlistId) {
    const parts = subtitle.split(" • ").map((x) => x.trim()).filter((x) => x && !TYPE_LABELS.has(x));
    return { kind: "song", track: { id: watch.videoId, title: title || "(sem título)", artist: parts[0] ?? "", thumb } };
  }
  const pl = playlistId ?? watch?.playlistId;
  return pl ? { kind: "list", title, subtitle, playlistId: pl, videoId: playlistId ? undefined : watch?.videoId, thumb } : null;
}

function parseShelves(contents: any[], out: HomeSection[]) {
  for (const s of contents ?? []) {
    const key = Object.keys(s ?? {})[0];
    const shelf = key ? s[key] : null;
    if (!shelf?.contents?.length) continue;
    const header = shelf.header?.musicCarouselShelfBasicHeaderRenderer ?? shelf.header?.musicImmersiveCarouselShelfBasicHeaderRenderer;
    const title = runsText(header?.title?.runs ?? shelf.title?.runs);
    const items: HomeItem[] = [];
    for (const c of shelf.contents) {
      if (c.musicTwoRowItemRenderer) {
        const it = parseTwoRow(c.musicTwoRowItemRenderer);
        if (it) items.push(it);
      } else if (c.musicResponsiveListItemRenderer) {
        const t = parseListItem(c);
        if (t) items.push({ kind: "song", track: t });
      }
    }
    if (title && items.length) out.push({ title, items });
  }
}

export async function home(maxPages = 3): Promise<HomeSection[]> {
  const out: HomeSection[] = [];
  const j = await call("browse", { browseId: "FEmusic_home" });
  let list = j?.contents?.singleColumnBrowseResultsRenderer?.tabs?.[0]?.tabRenderer?.content?.sectionListRenderer;
  parseShelves(list?.contents, out);
  let token: string | undefined = list?.continuations?.[0]?.nextContinuationData?.continuation;
  for (let page = 1; page < maxPages && token; page++) {
    const c = await call("browse", { browseId: "FEmusic_home" }, undefined, `&ctoken=${encodeURIComponent(token)}&continuation=${encodeURIComponent(token)}&type=next`);
    list = c?.continuationContents?.sectionListContinuation;
    parseShelves(list?.contents, out);
    token = list?.continuations?.[0]?.nextContinuationData?.continuation;
  }
  return out;
}
