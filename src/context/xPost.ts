/**
 * An X (Twitter) post with a video, read without an account.
 *
 * X's embed widget reads a post from a public endpoint,
 * `cdn.syndication.twimg.com/tweet-result`, the same one every embedded post
 * on the web uses. It returns the post text, the author and the video's MP4
 * renditions on `video.twimg.com`, which download over plain HTTPS with no
 * cookie, no token and no login. So, like the Loom path, nothing here shells
 * out: no yt-dlp, no browser, no key.
 *
 * Downloaded media is someone else's content. It goes to a temp directory, is
 * bounded in size and time, and the caller deletes it once the local take has
 * its own copy.
 */
import { createWriteStream, statSync } from "node:fs";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { ImportError } from "./errors.js";

/** Where the embed endpoint lives. A test points this at a local server. */
export const DEFAULT_SYNDICATION_ORIGIN = "https://cdn.syndication.twimg.com";
/** The only host a real post's video is downloaded from. */
const MEDIA_HOST = "video.twimg.com";
/** Past this the file is not "a post's video" any more. */
export const MAX_X_VIDEO_BYTES = 1_500_000_000;
const DOWNLOAD_TIMEOUT_MS = 20 * 60 * 1000;
const META_TIMEOUT_MS = 30_000;
/** Short side of the rendition we prefer: enough for frames, small to fetch. */
const PREFERRED_MAX_SHORT_SIDE = 720;

const X_HOSTS = new Set(["x.com", "twitter.com"]);
/** Link "fixers" people paste to get a rich preview; the path is X's own. */
const X_MIRROR_HOSTS = new Set(["fxtwitter.com", "vxtwitter.com", "fixupx.com", "fixvx.com", "girlcockx.com"]);
const SHORT_LINK_HOST = "t.co";

function bareHost(host: string): string {
  return host.toLowerCase().replace(/\.$/, "").replace(/^(www|mobile|m|d)\./, "");
}

/** x.com, twitter.com and their www/mobile forms, plus the link fixers and t.co. */
export function isXHost(host: string): boolean {
  const h = bareHost(host);
  return X_HOSTS.has(h) || X_MIRROR_HOSTS.has(h) || h === SHORT_LINK_HOST;
}

export function isXShortLink(host: string): boolean {
  return bareHost(host) === SHORT_LINK_HOST;
}

/** `x.com/user/status/1` as people paste it from an address bar: no scheme. */
const SCHEMELESS_X = /^(?:(?:www|mobile|m)\.)?(?:x\.com|twitter\.com|t\.co)\//i;

function toUrl(raw: string): URL | null {
  // Shell-escaped input (`status\?s\=20`) still has to parse.
  let unescaped = raw.trim().replace(/\\/g, "");
  if (SCHEMELESS_X.test(unescaped)) unescaped = `https://${unescaped}`;
  try {
    const url = new URL(unescaped);
    return url.protocol === "http:" || url.protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}

/** The input as an absolute URL string (adds https:// to a pasted scheme-less X link). */
export function normalizeXInput(raw: string): string {
  return toUrl(raw)?.toString() ?? raw.trim();
}

/** True for anything this module should handle, including links it will refuse. */
export function isXUrl(raw: string): boolean {
  const url = toUrl(raw);
  return url !== null && isXHost(url.hostname);
}

export interface XStatusRef {
  postId: string;
  /** 1-based, from a `/video/<n>` link; null means "the first one". */
  videoIndex: number | null;
}

/**
 * The post id from any status URL shape X has used:
 * `/<user>/status/<id>`, `/i/status/<id>`, `/i/web/status/<id>`,
 * `/<user>/statuses/<id>`, `/statuses/<id>`, with an optional
 * `/video/<n>` or `/photo/<n>` and any query string.
 */
export function parseXStatus(raw: string): XStatusRef | null {
  const url = toUrl(raw);
  if (!url || !isXHost(url.hostname) || isXShortLink(url.hostname)) return null;
  const path = url.pathname.replace(/\/+$/, "");
  const m =
    /^\/(?:[A-Za-z0-9_]{1,50}|i|i\/web)\/status(?:es)?\/(\d{1,20})(?:\/(video|photo)\/(\d{1,2}))?(?:\/.*)?$/.exec(path) ??
    /^\/statuses\/(\d{1,20})(?:\/(video|photo)\/(\d{1,2}))?(?:\/.*)?$/.exec(path);
  if (!m) return null;
  const index = m[2] === "video" && m[3] ? Number(m[3]) : null;
  return { postId: m[1], videoIndex: index && index > 0 ? index : null };
}

/** Why a non-status X URL cannot be watched, phrased for the error line. */
export function describeUnsupportedXUrl(raw: string): string {
  const url = toUrl(raw);
  const path = url?.pathname ?? "";
  if (/^\/i\/spaces\//.test(path)) return "X Spaces are live audio rooms, not a post with a video";
  if (/^\/i\/broadcasts\//.test(path)) return "X live broadcasts are not supported";
  if (/\/article\//.test(path)) return "X Articles are not supported, only posts with a video";
  if (/^\/(search|hashtag|explore|home|notifications|messages|i\/lists|i\/communities)\b/.test(path)) {
    return "that is a feed or search page, not a single post";
  }
  return "it is not a link to a single post";
}

export function canonicalXUrl(postId: string, screenName?: string): string {
  return screenName ? `https://x.com/${screenName}/status/${postId}` : `https://x.com/i/status/${postId}`;
}

/**
 * The token the embed widget sends with every lookup. The endpoint accepts
 * almost anything today, but sending the real one keeps a stricter check from
 * breaking imports.
 */
export function syndicationToken(postId: string): string {
  return ((Number(postId) / 1e15) * Math.PI).toString(36).replace(/(0+|\.)/g, "");
}

export interface XVideoVariant {
  url: string;
  bitrate: number;
  width: number | null;
  height: number | null;
}

export interface XVideo {
  kind: "video" | "gif";
  durationMs: number;
  variants: XVideoVariant[];
}

export interface XPostCore {
  postId: string;
  /** Every media item in post order. X numbers /photo/<n> and /video/<n> by this position. */
  media: Array<"photo" | XVideo>;
  screenName: string;
  authorName: string;
  text: string;
  createdAt: string | null;
  videos: XVideo[];
  photoCount: number;
}

export interface XPost extends XPostCore {
  quoted: XPostCore | null;
}

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

function parseVariants(raw: unknown): XVideoVariant[] {
  if (!Array.isArray(raw)) return [];
  const out: XVideoVariant[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const v = item as Record<string, unknown>;
    const url = str(v.url);
    const type = str(v.content_type) || str(v.type);
    if (!url || type !== "video/mp4") continue;
    const size = /\/(\d{2,5})x(\d{2,5})\//.exec(url);
    out.push({
      url,
      bitrate: Number(v.bitrate) || 0,
      width: size ? Number(size[1]) : null,
      height: size ? Number(size[2]) : null,
    });
  }
  return out;
}

/** The post text a reader saw: a long post's full text, minus the trailing media link. */
function postText(t: Record<string, unknown>): string {
  const note = (t.note_tweet as { note_tweet_results?: { result?: { text?: unknown } } } | undefined)?.note_tweet_results?.result?.text;
  if (typeof note === "string" && note.trim()) return note.trim();
  let text = str(t.text);
  const range = t.display_text_range;
  if (Array.isArray(range) && range.length === 2 && Number.isFinite(range[1])) {
    // Code points, not UTF-16 units: emoji count once.
    text = Array.from(text).slice(0, Number(range[1])).join("");
  }
  return text.trim();
}

function parseCore(t: Record<string, unknown>, fallbackId: string): XPostCore {
  const user = (t.user && typeof t.user === "object" ? t.user : {}) as Record<string, unknown>;
  const videos: XVideo[] = [];
  const ordered: Array<"photo" | XVideo> = [];
  let photoCount = 0;
  const media = Array.isArray(t.mediaDetails) ? t.mediaDetails : [];
  for (const item of media) {
    if (!item || typeof item !== "object") continue;
    const m = item as Record<string, unknown>;
    const type = str(m.type);
    if (type === "photo") {
      photoCount++;
      ordered.push("photo");
      continue;
    }
    if (type !== "video" && type !== "animated_gif") continue;
    const info = (m.video_info && typeof m.video_info === "object" ? m.video_info : {}) as Record<string, unknown>;
    const variants = parseVariants(info.variants);
    if (variants.length === 0) continue;
    const video: XVideo = {
      kind: type === "animated_gif" ? "gif" : "video",
      durationMs: Number(info.duration_millis) || 0,
      variants,
    };
    videos.push(video);
    ordered.push(video);
  }
  return {
    postId: str(t.id_str) || fallbackId,
    media: ordered,
    screenName: str(user.screen_name),
    authorName: str(user.name),
    text: postText(t),
    createdAt: str(t.created_at) || null,
    videos,
    photoCount,
  };
}

/** Pure: the endpoint's JSON to an XPost, or the reason it cannot be read. */
export function parseSyndication(body: unknown, postId: string): XPost {
  if (!body || typeof body !== "object" || Object.keys(body).length === 0) {
    throw new ImportError(
      "source_private",
      `X did not share post ${postId}. It may be from a protected account, deleted, or age-restricted.`,
      "Open the link in a private browser window to check it is public. Clipy does not sign in to X.",
    );
  }
  const t = body as Record<string, unknown>;
  if (t.__typename === "TweetTombstone") {
    const reason = str((t.tombstone as { text?: { text?: unknown } } | undefined)?.text?.text);
    throw new ImportError(
      "source_private",
      `X will not show post ${postId} without signing in${reason ? `: ${reason}` : ""}.`,
      "Only public posts can be watched. Clipy does not sign in to X.",
    );
  }
  const quotedRaw = t.quoted_tweet && typeof t.quoted_tweet === "object" ? (t.quoted_tweet as Record<string, unknown>) : null;
  return { ...parseCore(t, postId), quoted: quotedRaw ? parseCore(quotedRaw, "") : null };
}

/**
 * The rendition to download: the largest MP4 whose short side is at most 720,
 * else the smallest one there is. Never the HLS playlist.
 */
export function pickVariant(variants: XVideoVariant[]): XVideoVariant {
  const shortSide = (v: XVideoVariant) => (v.width && v.height ? Math.min(v.width, v.height) : null);
  const fitting = variants.filter((v) => {
    const s = shortSide(v);
    return s !== null && s <= PREFERRED_MAX_SHORT_SIDE;
  });
  const bySize = (a: XVideoVariant, b: XVideoVariant) => (shortSide(a) ?? 0) - (shortSide(b) ?? 0) || a.bitrate - b.bitrate;
  if (fitting.length > 0) return [...fitting].sort(bySize).pop()!;
  return [...variants].sort((a, b) => a.bitrate - b.bitrate || bySize(a, b))[0];
}

export interface XVideoChoice {
  video: XVideo;
  /** 1-based position in the post it came from. */
  index: number;
  /** How many videos that post has. */
  of: number;
  /** The video is the quoted post's, because the post itself has none. */
  fromQuoted: boolean;
}

/** The video a link points at, or why there is none. */
export function chooseVideo(post: XPost, ref: XStatusRef): XVideoChoice {
  const own = post.videos;
  const source = own.length > 0 ? own : post.quoted?.videos ?? [];
  const fromQuoted = own.length === 0 && source.length > 0;
  if (source.length === 0) {
    const what = post.photoCount > 0 ? `${post.photoCount} photo${post.photoCount === 1 ? "" : "s"} and no video` : "no video";
    throw new ImportError(
      "no_video",
      `X post ${post.postId} has ${what}, so there is nothing to watch.`,
      "Pass a link to a post that has a video. The post text alone can be read in a browser.",
    );
  }
  if (ref.videoIndex === null || fromQuoted) {
    return { video: source[0], index: 1, of: source.length, fromQuoted };
  }
  // X numbers /video/<n> by the item's position among ALL the post's media
  // (a photo then a video is /video/2), so look there first; a link counted
  // over videos alone still works when that position is not a video.
  const n = ref.videoIndex;
  const atPosition = post.media[n - 1];
  const video = atPosition && atPosition !== "photo" ? atPosition : source[n - 1];
  if (!video) {
    throw new ImportError(
      "invalid_url",
      `the link asks for video ${n}, but post ${post.postId} has ${source.length === 1 ? "one video" : `${source.length} videos`}${
        post.photoCount ? ` and ${post.photoCount} photo${post.photoCount === 1 ? "" : "s"}` : ""
      }.`,
      "Use the post link without /video/ for its first video.",
    );
  }
  return { video, index: source.indexOf(video) + 1, of: source.length, fromQuoted };
}

function syndicationOrigin(): string {
  return (process.env.CLIPY_X_SYNDICATION_ORIGIN ?? DEFAULT_SYNDICATION_ORIGIN).replace(/\/+$/, "");
}

const USER_AGENT = "Mozilla/5.0 (compatible; clipy-cli; +https://clipy.online)";

async function timedFetch(url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function unreachable(detail: string): ImportError {
  return new ImportError(
    "x_unreachable",
    `X's public embed service did not answer usefully: ${detail}`,
    "This is usually transient. Re-run the same command in a minute. If it persists, check your network or proxy: Clipy reaches cdn.syndication.twimg.com and video.twimg.com directly.",
  );
}

/** Reads one post from the public embed endpoint. */
export async function fetchXPost(postId: string): Promise<XPost> {
  const url = `${syndicationOrigin()}/tweet-result?id=${postId}&token=${syndicationToken(postId)}&lang=en`;
  let res: Response;
  try {
    res = await timedFetch(url, { headers: { "User-Agent": USER_AGENT, Accept: "application/json" } }, META_TIMEOUT_MS);
  } catch (e) {
    throw unreachable((e as Error).message);
  }
  if (res.status === 404) {
    throw new ImportError(
      "invalid_url",
      `X has no public post ${postId}. It may have been deleted, or the link is mistyped.`,
      "Open the link in a browser to check it plays, then re-run with the URL it lands on.",
    );
  }
  if (!res.ok) throw unreachable(`HTTP ${res.status}`);
  const text = await res.text();
  if (!text.trim()) return parseSyndication({}, postId);
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw unreachable("the answer was not JSON");
  }
  return parseSyndication(body, postId);
}

/** Only X's own video host, or the test server standing in for X. */
export function isAllowedMediaUrl(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (process.env.CLIPY_X_SYNDICATION_ORIGIN) {
    try {
      if (url.origin === new URL(process.env.CLIPY_X_SYNDICATION_ORIGIN).origin) return true;
    } catch {
      // fall through to the real rule
    }
  }
  return url.protocol === "https:" && url.hostname === MEDIA_HOST;
}

/** Downloads one rendition into `dest`, bounded in bytes and time. */
export async function downloadXVideo(variant: XVideoVariant, dest: string): Promise<{ bytes: number }> {
  if (!isAllowedMediaUrl(variant.url)) {
    throw unreachable(`the video is on an unexpected host (${(() => {
      try {
        return new URL(variant.url).hostname;
      } catch {
        return "unparseable URL";
      }
    })()}), so it was not downloaded`);
  }
  let res: Response;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS);
  try {
    try {
      res = await fetch(variant.url, { headers: { "User-Agent": USER_AGENT }, signal: controller.signal });
    } catch (e) {
      throw unreachable(`downloading the video failed: ${(e as Error).message}`);
    }
    if (!res.ok || !res.body) throw unreachable(`downloading the video failed: HTTP ${res.status}`);
    // fetch follows redirects: the host it ended on must pass the same rule.
    if (res.url && !isAllowedMediaUrl(res.url)) {
      await res.body.cancel().catch(() => {});
      throw unreachable("the video download was redirected off X's video host, so it was stopped");
    }
    const declared = Number(res.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > MAX_X_VIDEO_BYTES) {
      throw new ImportError(
        "source_unreadable",
        `the video is ${Math.round(declared / 1e6)} MB, over Clipy's ${MAX_X_VIDEO_BYTES / 1e9} GB limit for a post's video.`,
        "Download it yourself and import the file: clipy context import ./<file> --local",
      );
    }
    let seen = 0;
    const cap = new Transform({
      transform(chunk: Buffer, _enc, done) {
        seen += chunk.length;
        if (seen > MAX_X_VIDEO_BYTES) done(new Error(`the video passed the ${MAX_X_VIDEO_BYTES / 1e9} GB limit`));
        else done(null, chunk);
      },
    });
    try {
      await pipeline(Readable.fromWeb(res.body as import("node:stream/web").ReadableStream), cap, createWriteStream(dest));
    } catch (e) {
      throw unreachable(`downloading the video failed: ${(e as Error).message}`);
    }
  } finally {
    clearTimeout(timer);
  }
  const bytes = statSync(dest).size;
  if (bytes === 0) throw unreachable("the video download was empty");
  return { bytes };
}

/**
 * Follows a t.co short link to the post it names. Only an X status URL is
 * accepted at the end: t.co can point anywhere, and this command does not
 * fetch arbitrary pages.
 */
export async function resolveXShortLink(raw: string): Promise<string> {
  let current = raw.trim().replace(/\\/g, "");
  for (let hop = 0; hop < 3; hop++) {
    const url = toUrl(current);
    if (!url) break;
    if (!isXShortLink(url.hostname)) break;
    let res: Response;
    try {
      res = await timedFetch(current, { method: "GET", redirect: "manual", headers: { "User-Agent": "curl/8" } }, META_TIMEOUT_MS);
    } catch (e) {
      throw unreachable(`could not follow the t.co link: ${(e as Error).message}`);
    }
    const location = res.headers.get("location");
    if (!location || res.status < 300 || res.status >= 400) break;
    current = new URL(location, current).toString();
  }
  if (!parseXStatus(current)) {
    throw new ImportError(
      "invalid_url",
      `the short link ${raw} does not lead to an X post${current !== raw ? ` (it leads to ${current})` : ""}.`,
      "Pass the post's own link, e.g. https://x.com/<user>/status/<id>.",
    );
  }
  return current;
}
