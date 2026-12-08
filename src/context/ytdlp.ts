/**
 * yt-dlp management + the two provider calls the transcript profile needs.
 *
 * The binary is Clipy's own (~/.clipy/bin), never a system install. Every
 * invocation is a spawn with an argument array — no shell — and always carries
 * --ignore-config --no-playlist so a user's yt-dlp config can't redirect what
 * we run or fan a single URL out into a channel.
 */

import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { MAX_ATTEMPTS, RETRY_BACKOFF_MS, classifyFailure, isRetriable, retryNotice, sleep } from "./retry.js";
import { ImportError } from "./errors.js";
import { pipeline } from "node:stream/promises";
import { createWriteStream } from "node:fs";

/**
 * NIGHTLY, not stable. yt-dlp's own README calls stable "often stale and prone
 * to external breakage" and names nightly "the recommended channel for regular
 * users" — and YouTube-side breakage in 2026 has repeatedly been fixed the same
 * week it appeared. A stable pin means shipping known-broken extraction for
 * weeks. See docs/research/2026-07-29-ytdlp-403-fallbacks.md §4.
 */
const RELEASE_BASE = "https://github.com/yt-dlp/yt-dlp-nightly-builds/releases/latest/download";
/** Past this, our managed copy is refreshed before it is used. */
const MAX_BINARY_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const STDERR_CAP = 16_384;

export function clipyBinDir(): string {
  return join(homedir(), ".clipy", "bin");
}

function assetName(): string {
  if (process.platform === "win32") return "yt-dlp.exe";
  if (process.platform === "darwin") return "yt-dlp_macos";
  return "yt-dlp";
}

function managedPath(): string {
  return join(clipyBinDir(), process.platform === "win32" ? "yt-dlp.exe" : "yt-dlp");
}

function onPath(): string | null {
  const dirs = (process.env.PATH ?? "").split(process.platform === "win32" ? ";" : ":");
  const names = process.platform === "win32" ? ["yt-dlp.exe"] : ["yt-dlp"];
  for (const dir of dirs) {
    if (!dir) continue;
    for (const name of names) {
      const candidate = join(dir, name);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

export interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function run(bin: string, args: string[], timeoutMs: number): Promise<RunResult> {
  return new Promise((resolveRun, reject) => {
    const child = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);

    child.stdout.on("data", (d: Buffer) => {
      stdout += d.toString("utf8");
    });
    child.stderr.on("data", (d: Buffer) => {
      if (stderr.length < STDERR_CAP) stderr += d.toString("utf8").slice(0, STDERR_CAP - stderr.length);
    });
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) {
        reject(new Error(`${bin} timed out after ${Math.round(timeoutMs / 1000)}s`));
        return;
      }
      resolveRun({ code, stdout, stderr });
    });
  });
}

/** Both halves of a failed auto-install: what we were doing, and how to do it
 *  by hand. A user staring at "HTTP 403" cannot act; a user told the URL and
 *  the destination can. */
function installFailure(url: string, reason: string): Error {
  return new Error(
    `could not install yt-dlp: ${reason}\n` +
      `  Clipy was downloading ${url}\n` +
      `  into ${clipyBinDir()} (its own copy — it never installs system-wide).\n` +
      `  To do it by hand: download that file, save it as ${managedPath()}, and \`chmod +x\` it.\n` +
      `  Or install yt-dlp any way you like (\`brew install yt-dlp\`, \`pipx install yt-dlp\`) — Clipy uses a copy on your PATH if it finds one.`,
  );
}

async function install(notify: (msg: string) => void): Promise<string> {
  const url = `${RELEASE_BASE}/${assetName()}`;
  notify(`yt-dlp is not installed. Downloading it into ${clipyBinDir()} (from ${url}) — Clipy keeps its own copy and never installs system-wide.`);

  mkdirSync(clipyBinDir(), { recursive: true });
  const target = managedPath();
  const tmp = `${target}.download`;

  let res: Response;
  try {
    res = await fetch(url, { redirect: "follow" });
  } catch (e) {
    throw installFailure(url, `the download could not start (${(e as Error).message}). Check your network or proxy.`);
  }
  if (!res.ok || !res.body) throw installFailure(url, `the download returned HTTP ${res.status}`);
  try {
    await pipeline(Readable.fromWeb(res.body as Parameters<typeof Readable.fromWeb>[0]), createWriteStream(tmp));
    renameSync(tmp, target);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw installFailure(url, `writing the binary failed (${(e as Error).message})`);
  }
  try {
    chmodSync(target, 0o755);
  } catch {
    // Windows has no POSIX modes.
  }
  notify(`Installed yt-dlp to ${clipyBinDir()} (one-time setup).`);
  return target;
}

let cached: string | null = null;

/**
 * Refreshes OUR copy if it has gone stale.
 *
 * Deliberately never touches a yt-dlp the user installed themselves: `-U` on a
 * Homebrew or pipx binary either fails or fights the package manager, and
 * either way it is not ours to modify. Failure here is always swallowed — a
 * stale binary might still work, and an unreachable GitHub must not block an
 * import that would otherwise succeed.
 */
async function refreshManagedBinary(bin: string, notify: (msg: string) => void): Promise<void> {
  if (bin !== managedPath()) return;
  let age: number;
  try {
    age = Date.now() - statSync(bin).mtimeMs;
  } catch {
    return;
  }
  if (age < MAX_BINARY_AGE_MS) return;

  notify(
    `Your yt-dlp copy is ${Math.floor(age / (24 * 60 * 60 * 1000))} days old — updating it (YouTube breaks extraction often; this is Clipy's own copy, not a system install)…`,
  );
  try {
    const res = await run(bin, ["-U"], 120_000);
    notify(
      res.code === 0
        ? "yt-dlp is up to date."
        : "yt-dlp could not update itself — continuing with the copy you have.",
    );
  } catch {
    notify("yt-dlp could not update itself — continuing with the copy you have.");
  }
  // Stamp it either way: a failed check should not be retried on every import.
  try {
    const now = new Date();
    utimesSync(bin, now, now);
  } catch {
    // Best effort.
  }
}

/**
 * Browsers yt-dlp can read a YouTube session from. Listed so the env var can
 * never smuggle an extra yt-dlp flag in: the value becomes one argv entry, and
 * it must name a known browser (optionally `:profile`).
 */
const COOKIE_BROWSERS = new Set([
  "brave",
  "chrome",
  "chromium",
  "edge",
  "firefox",
  "opera",
  "safari",
  "vivaldi",
  "whale",
]);

export const COOKIES_ENV = "CLIPY_YTDLP_COOKIES_FROM_BROWSER";

/**
 * Opt-in: `CLIPY_YTDLP_COOKIES_FROM_BROWSER=chrome` lets yt-dlp use the
 * browser's YouTube session on this machine when YouTube asks it to sign in.
 * yt-dlp reads the cookies locally; nothing is sent to Clipy. Unset, or an
 * unknown browser, adds nothing.
 */
export function cookieArgs(env: NodeJS.ProcessEnv = process.env): string[] {
  const raw = env[COOKIES_ENV]?.trim();
  if (!raw) return [];
  const browser = raw.split(":")[0].toLowerCase();
  if (!COOKIE_BROWSERS.has(browser)) return [];
  if (/\s/.test(raw) || raw.startsWith("-")) return [];
  return ["--cookies-from-browser", raw];
}

/** YouTube's "Sign in to confirm you're not a bot" wall, as yt-dlp reports it. */
export function isSignInWall(stderr: string): boolean {
  return /confirm you.{0,3}re not a bot|sign in to confirm/i.test(stderr);
}

export function signInWallError(lastLine: string): ImportError {
  const hasCookies = cookieArgs().length > 0;
  return new ImportError(
    "youtube_sign_in_required",
    `YouTube asked this machine to sign in before it would share the video's captions: ${lastLine}`,
    hasCookies
      ? `YouTube still refused with ${COOKIES_ENV} set. Sign in to YouTube in that browser, close it, and re-run; or run the import from another network.`
      : `This happens most on cloud servers, VPNs and CI. Run the same command on your own computer, or let yt-dlp use your browser's YouTube session on this machine (read locally, nothing is sent to Clipy): ${COOKIES_ENV}=chrome clipy context import <url>`,
  );
}

export async function resolveYtDlp(notify: (msg: string) => void): Promise<string> {
  if (cached) return cached;
  const managed = managedPath();
  if (existsSync(managed)) {
    await refreshManagedBinary(managed, notify);
    return (cached = managed);
  }
  const found = onPath();
  if (found) return (cached = found);
  return (cached = await install(notify));
}

export interface YoutubeMeta {
  id: string;
  title: string;
  /** The video's description box, raw; normalized when the manifest is built. */
  description?: string;
  durationMs: number;
  language?: string;
  /** YYYY-MM-DD when YouTube reports it. */
  uploadDate?: string;
  /** Track names only — nothing here is trusted as a path or command. */
  subtitleLangs: string[];
  autoCaptionLangs: string[];
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() ? v.trim() : undefined;
}

function langKeys(v: unknown): string[] {
  if (!v || typeof v !== "object") return [];
  return Object.keys(v as Record<string, unknown>).filter((k) => /^[A-Za-z0-9_.-]+$/.test(k));
}

/** yt-dlp's YYYYMMDD as YYYY-MM-DD; anything else is dropped. */
function uploadDateOf(v: unknown): string | undefined {
  return typeof v === "string" && /^\d{8}$/.test(v) ? `${v.slice(0, 4)}-${v.slice(4, 6)}-${v.slice(6, 8)}` : undefined;
}

/** yt-dlp -J on a single video. Only whitelisted fields survive. */
export async function fetchVideoMeta(bin: string, url: string): Promise<YoutubeMeta> {
  const res = await run(bin, ["--ignore-config", "--no-playlist", ...cookieArgs(), "-J", "--skip-download", url], 90_000);
  if (res.code !== 0) {
    const lastLine = res.stderr.trim().split("\n").pop() ?? `exit ${res.code}`;
    if (isSignInWall(res.stderr)) throw signInWallError(lastLine);
    throw new Error(`yt-dlp could not read that video: ${res.stderr.trim().split("\n").pop() ?? `exit ${res.code}`}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(res.stdout);
  } catch {
    throw new Error("yt-dlp returned output this version of Clipy could not parse");
  }
  const info = (parsed ?? {}) as Record<string, unknown>;
  const duration = Number(info.duration);
  return {
    id: str(info.id) ?? "",
    title: str(info.title) ?? "Untitled video",
    ...(str(info.description) ? { description: str(info.description) } : {}),
    durationMs: Number.isFinite(duration) && duration > 0 ? Math.round(duration * 1000) : 0,
    language: str(info.language),
    ...(uploadDateOf(info.upload_date) ? { uploadDate: uploadDateOf(info.upload_date) } : {}),
    subtitleLangs: langKeys(info.subtitles),
    autoCaptionLangs: langKeys(info.automatic_captions),
  };
}

/** Where a caption track's text came from. */
export interface CaptionProvenance {
  source: "creator_captions" | "auto_captions" | "auto_captions_translated";
  /** The real language of the text, e.g. "hi" — never a track name like "hi-orig". */
  language: string;
  /** Set only when the text is a machine translation and its source is known. */
  translatedFrom?: string;
  /** Speech captions on a video whose spoken language could not be identified. */
  originalUnknown?: true;
}

export interface FetchedCaptions extends CaptionProvenance {
  format: "json3" | "vtt";
  text: string;
}

/** yt-dlp marks a video's own caption track with an -orig suffix. */
function baseLang(track: string): string {
  return track.replace(/-orig$/i, "");
}

function isOrig(track: string): boolean {
  return /-orig$/i.test(track);
}

/** YouTube track names still use the retired ISO 639 codes. */
const LEGACY_CODES: Record<string, string> = { iw: "he", in: "id", ji: "yi", jw: "jv" };

function primaryLang(lang: string): string {
  const p = baseLang(lang).toLowerCase().split("-")[0];
  return LEGACY_CODES[p] ?? p;
}

/**
 * "en-US" and "en-orig" are both English, but pt-BR and pt-PT, or zh-Hans and
 * zh-Hant, are a translation apart: a bare code matches any region or script
 * of its language, two specific tags must agree.
 */
function sameLang(a: string, b: string): boolean {
  const x = baseLang(a).toLowerCase();
  const y = baseLang(b).toLowerCase();
  if (x === y) return true;
  if (primaryLang(x) !== primaryLang(y)) return false;
  return !x.includes("-") || !y.includes("-");
}

/**
 * Whether an auto track is the original's own speech rather than a
 * translation of it. YouTube's speech tracks use bare codes, so a regional
 * track such as pt-PT under a pt original is a translation, while an en track
 * under en-US metadata is not.
 */
function isSpeechOf(orig: string, track: string): boolean {
  if (!sameLang(orig, track)) return false;
  const t = baseLang(track).toLowerCase();
  return isOrig(track) || !t.includes("-") || t === baseLang(orig).toLowerCase();
}

/**
 * An auto-dubbed video lists one -orig track per audio track (RBreC9k03kQ has
 * 21), and each of its plain tracks bundles translations from all of them, so
 * on such a video a plain track's source language cannot be known.
 */
function isDubbed(meta: YoutubeMeta): boolean {
  return meta.autoCaptionLangs.filter(isOrig).length > 1;
}

/**
 * The language the video was actually spoken in, if we can tell. The -orig
 * track name is the strongest signal (YouTube adds it precisely to distinguish
 * the source track from its ~200 auto-translations); the metadata `language`
 * field is the fallback.
 *
 * On a dubbed video the -orig tracks only say which dubs exist. The metadata
 * language picks the spoken one; if it is missing or matches none of them, we
 * claim nothing.
 */
function originalLanguage(meta: YoutubeMeta): string | undefined {
  const tagged = [...meta.subtitleLangs, ...meta.autoCaptionLangs].filter(isOrig);
  if (tagged.length <= 1) return tagged[0] ?? meta.language;
  const spoken = meta.language;
  return spoken ? tagged.find((l) => sameLang(l, spoken)) : undefined;
}

/**
 * pickLang for auto-captions, preferring the language's own -orig track. On a
 * dubbed video the plain track is a translation: for RBreC9k03kQ, yt-dlp's
 * "en" downloads English translated from the Arabic dub, while "en-orig" is
 * the English speech. Translations are also what YouTube rate-limits with
 * HTTP 429. On an ordinary video the two are the same file. A requested region
 * or script is honoured exactly.
 */
function pickAutoLang(available: string[], want: string): string | null {
  if (baseLang(want).includes("-")) {
    const exact = available.find((l) => l.toLowerCase() === want.toLowerCase());
    if (exact) return exact;
  }
  return (
    available.find((l) => isOrig(l) && !baseLang(l).includes("-") && sameLang(l, want)) ??
    pickLang(available, want)
  );
}

/**
 * Picks one caption track and downloads only that track. Creator captions beat
 * auto-captions; an exact language match beats a regional variant (en-US for
 * a request of `en`), and he finds YouTube's iw.
 */
function pickLang(available: string[], want: string): string | null {
  const lower = want.toLowerCase();
  const lang = primaryLang(want);
  // YouTube advertises auto-TRANSLATED tracks for ~200 languages, so falling
  // back to "whatever is first" would silently hand back a machine translation
  // of the video into Abkhazian. Only the requested language counts.
  return (
    available.find((l) => l.toLowerCase() === lower) ??
    available.find((l) => !l.includes("-") && primaryLang(l) === lang) ??
    available.find((l) => primaryLang(l) === lang) ??
    null
  );
}

export interface CaptionAttempt extends CaptionProvenance {
  /** The track name to ask yt-dlp for — may carry the -orig suffix. */
  track: string;
  flag: "--write-subs" | "--write-auto-subs";
}

/** Whether an auto track is speech or a translation, and of what. */
function autoProvenance(
  track: string,
  orig: string | undefined,
  dubbed: boolean,
): Omit<CaptionProvenance, "language"> {
  if (dubbed && !isOrig(track)) return { source: "auto_captions_translated" };
  if (!orig) return { source: "auto_captions", originalUnknown: true };
  if (isSpeechOf(orig, track)) return { source: "auto_captions" };
  return { source: "auto_captions_translated", translatedFrom: baseLang(orig) };
}

/**
 * Which caption track to try, in order. Exported for tests: the ranking is the
 * whole feature, and it is worth asserting without a network round trip.
 *
 * An explicit --language is obeyed and nothing else is attempted — silently
 * importing a different language than the one asked for would be worse than
 * failing. Otherwise: creator captions beat machine ones, and within the
 * machine ones the video's ORIGINAL language beats a translation of it,
 * because YouTube's auto-translations are a translation OF a transcription and
 * degrade twice over.
 */
export function planCaptionAttempts(meta: YoutubeMeta, explicitLanguage?: string): CaptionAttempt[] {
  const attempts: CaptionAttempt[] = [];
  const seen = new Set<string>();
  const orig = originalLanguage(meta);
  const dubbed = isDubbed(meta);

  const add = (
    track: string | null | undefined,
    kind: "creator" | "auto",
  ): void => {
    if (!track || seen.has(`${kind}:${track}`)) return;
    seen.add(`${kind}:${track}`);
    const language = baseLang(track);
    attempts.push(
      kind === "creator"
        ? { track, language, source: "creator_captions", flag: "--write-subs" }
        : { track, language, ...autoProvenance(track, orig, dubbed), flag: "--write-auto-subs" },
    );
  };

  if (explicitLanguage) {
    add(pickLang(meta.subtitleLangs, explicitLanguage), "creator");
    add(pickAutoLang(meta.autoCaptionLangs, explicitLanguage), "auto");
    return attempts;
  }

  // 2. Any creator track, the original language for preference.
  add(orig ? pickLang(meta.subtitleLangs, orig) : null, "creator");
  add(meta.subtitleLangs[0], "creator");

  // 3-4. Auto: original language, then English.
  add(orig ? pickAutoLang(meta.autoCaptionLangs, orig) : null, "auto");
  add(pickAutoLang(meta.autoCaptionLangs, "en"), "auto");
  // 5. Last resort: any speech track, else whatever is listed. Not on a dubbed
  // video whose original is known: every other track there is another dub or
  // a translation, and failing with no_captions says more than an Arabic
  // transcript of an English video.
  if (!(dubbed && orig)) add(meta.autoCaptionLangs.find(isOrig) ?? meta.autoCaptionLangs[0], "auto");

  return attempts;
}

/** One human-readable phrase for a track's provenance. */
export function describeCaptions(c: CaptionProvenance): string {
  if (c.source === "creator_captions") return `${c.language}, creator-provided`;
  if (c.source === "auto_captions_translated") {
    return c.translatedFrom
      ? `${c.language}, auto-translated from ${c.translatedFrom}`
      : `${c.language}, auto-translated`;
  }
  if (c.originalUnknown) return `${c.language}, auto-generated; the video's original language is unknown`;
  return `${c.language}, auto-generated, in the video's original language`;
}

function provenanceOf({ track: _track, flag: _flag, ...provenance }: CaptionAttempt): CaptionProvenance {
  return provenance;
}

export async function fetchCaptions(
  bin: string,
  url: string,
  meta: YoutubeMeta,
  opts: { language?: string; notify?: (msg: string) => void; onFailure?: (reason: string) => void } = {},
): Promise<FetchedCaptions | null> {
  const attempts = planCaptionAttempts(meta, opts.language);
  // A track can be listed and still refuse to download — YouTube rate-limits
  // (HTTP 429) under exactly the retry patterns an import produces. Reporting
  // that as "this video has no captions" sends the user to fix the wrong thing.
  let lastFailure: string | null = null;

  for (const attempt of attempts) {
    opts.notify?.(`Downloading captions (${describeCaptions(attempt)})…`);

    // Retrying the PREFERRED track before dropping to the next language is what
    // keeps re-runs idempotent: a transient 403/429 on the original-language
    // track must not silently promote a machine translation, because that would
    // change the transcript under a bundle fingerprint that has not changed and
    // the server would reject the re-upload as a content conflict.
    for (let tryN = 1; tryN <= MAX_ATTEMPTS; tryN += 1) {
      let stderr = "";
      for (const format of ["json3", "vtt"] as const) {
        const dir = mkdtempSync(join(tmpdir(), "clipy-subs-"));
        try {
          const res = await run(
            bin,
            [
              "--ignore-config",
              "--no-playlist",
              ...cookieArgs(),
              "--skip-download",
              attempt.flag,
              "--sub-langs",
              attempt.track,
              "--sub-format",
              format,
              "-o",
              join(dir, "track.%(ext)s"),
              url,
            ],
            180_000,
          );
          if (res.code !== 0) {
            stderr = res.stderr.trim();
            const line = stderr.split("\n").filter(Boolean).pop();
            if (line) lastFailure = `${attempt.track}: ${line}`;
            continue;
          }
          const file = readdirSync(dir).find((f) => f.endsWith(`.${format}`));
          if (!file) continue;
          const text = readFileSync(join(dir, file), "utf8");
          if (!text.trim()) continue;
          return {
            format,
            text,
            ...provenanceOf(attempt),
          };
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }

      const kind = classifyFailure(stderr);
      if (!stderr || !isRetriable(kind) || tryN === MAX_ATTEMPTS) break;
      opts.notify?.(retryNotice(stderr, kind, tryN + 1, MAX_ATTEMPTS));
      await sleep(RETRY_BACKOFF_MS[tryN - 1] ?? 5_000);
    }
  }
  if (lastFailure) opts.onFailure?.(lastFailure);
  return null;
}

export interface PlaylistEntry {
  /** 1-based position in the playlist, as YouTube orders it. */
  position: number;
  id: string;
  title: string;
  durationMs: number;
}

export interface PlaylistInfo {
  id: string;
  title: string;
  channel?: string;
  entries: PlaylistEntry[];
  /** Entries yt-dlp listed but that cannot be imported (deleted, private, no id). */
  unavailable: number;
}

const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;

/**
 * Lists a playlist without touching any video in it: one flat yt-dlp call, so
 * a 200-video playlist costs one request, not 200. The order is YouTube's.
 * Only whitelisted fields survive, and every id is re-validated, because each
 * one becomes a URL we build and a folder we create.
 */
export async function fetchPlaylist(bin: string, playlistUrl: string): Promise<PlaylistInfo> {
  const res = await run(
    bin,
    ["--ignore-config", "--yes-playlist", "--flat-playlist", ...cookieArgs(), "-J", playlistUrl],
    180_000,
  );
  if (res.code !== 0) {
    const lastLine = res.stderr.trim().split("\n").pop() ?? `exit ${res.code}`;
    if (isSignInWall(res.stderr)) throw signInWallError(lastLine);
    throw new ImportError(
      "invalid_url",
      `yt-dlp could not read that playlist: ${lastLine}`,
      "Open the playlist in a browser to check it is public (or unlisted) and still exists, then re-run.",
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(res.stdout);
  } catch {
    throw new Error("yt-dlp returned output this version of Clipy could not parse");
  }
  const info = (parsed ?? {}) as Record<string, unknown>;
  const rawEntries = Array.isArray(info.entries) ? info.entries : [];
  const entries: PlaylistEntry[] = [];
  let unavailable = 0;
  rawEntries.forEach((raw, index) => {
    const e = (raw ?? {}) as Record<string, unknown>;
    const id = str(e.id);
    const title = str(e.title);
    // YouTube keeps deleted and private videos in the list as placeholders.
    if (!id || !VIDEO_ID.test(id) || title === "[Deleted video]" || title === "[Private video]") {
      unavailable += 1;
      return;
    }
    const duration = Number(e.duration);
    entries.push({
      position: index + 1,
      id,
      title: title ?? "Untitled video",
      durationMs: Number.isFinite(duration) && duration > 0 ? Math.round(duration * 1000) : 0,
    });
  });
  return {
    id: str(info.id) ?? "",
    title: str(info.title) ?? "YouTube playlist",
    ...(str(info.channel) ?? str(info.uploader) ? { channel: str(info.channel) ?? str(info.uploader) } : {}),
    entries,
    unavailable,
  };
}
