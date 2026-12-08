/**
 * `clipy context import <youtube-playlist-url>`: one bundle per video, in
 * playlist order, plus an index of the whole list.
 *
 * Layout, under --output (default: the current directory):
 *
 *   <Playlist title>/
 *     index.md       the videos in order: title, date, length, status, links
 *     index.json     the same, for agents and scripts
 *     01 - <Video title>/recording.arec …
 *     02 - <Video title>/recording.arec …
 *
 * Re-running the same command resumes: videos an earlier run imported are
 * skipped (unless --force), so a run cut short by a rate limit, a closed laptop
 * or Ctrl-C picks up where it stopped. One video failing (no captions, private)
 * never stops the rest; only a failure that would hit every later video too
 * (sign-in wall, rate limit that does not clear, a sync key problem) stops the
 * run early, and the index says which videos were not attempted.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";

import { AREC_CANONICAL_FILENAME } from "../context-core/index.js";
import { ImportError, type ImportErrorCode, type ImportWarning } from "./errors.js";
import { shellArg } from "./shellArg.js";
import { importSingle, type ImportOptions } from "./importCmd.js";
import { folderNameFromTitle } from "./bundleName.js";
import { fetchPlaylist, resolveYtDlp, type PlaylistInfo } from "./ytdlp.js";
import { canonicalPlaylistUrl, canonicalYoutubeUrl } from "./youtubeUrl.js";

export const INDEX_KIND = "clipy-playlist-index";
const INDEX_VERSION = 1;
/** The server's own limit on a library folder name. */
const LIBRARY_FOLDER_MAX = 60;

export type EntryStatus = "imported" | "skipped" | "failed" | "not_attempted";

export interface IndexEntry {
  position: number;
  id: string;
  title: string;
  url: string;
  durationMs: number;
  uploadDate?: string;
  status: EntryStatus;
  /** Folder name, relative to the playlist folder. */
  bundle?: string;
  /** recording.arec, relative to the playlist folder. */
  contextPath?: string;
  synced: boolean;
  publicId?: string;
  frames?: number;
  warnings?: ImportWarning[];
  error?: { code: ImportErrorCode; error: string; remediation: string };
}

export interface PlaylistIndex {
  kind: typeof INDEX_KIND;
  version: number;
  playlist: { id: string; title: string; url: string; channel?: string };
  updatedAt: string;
  /** Videos YouTube still lists but nobody can watch (deleted or private). */
  unavailable: number;
  entries: IndexEntry[];
}

function notify(message: string): void {
  process.stderr.write(`${message}\n`);
}

function envMs(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function fmtClock(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const ss = String(total % 60).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}

function readIndex(path: string): PlaylistIndex | null {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as PlaylistIndex;
    return parsed && parsed.kind === INDEX_KIND && Array.isArray(parsed.entries) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * The folder for this playlist: the one an earlier run used (found by the
 * playlist id in its index.json, so a renamed playlist keeps its folder), or a
 * new one named after the playlist.
 */
function choosePlaylistDir(outputDir: string, playlistId: string, title: string): string {
  if (existsSync(outputDir)) {
    for (const entry of readdirSync(outputDir)) {
      if (entry.startsWith(".")) continue;
      const candidate = join(outputDir, entry);
      try {
        if (!statSync(candidate).isDirectory()) continue;
      } catch {
        continue;
      }
      if (readIndex(join(candidate, "index.json"))?.playlist.id === playlistId) return candidate;
    }
  }
  const base = folderNameFromTitle(title) || `playlist-${playlistId}`;
  for (const name of [base, `${base} (${playlistId.slice(-8)})`]) {
    const candidate = join(outputDir, name);
    if (!existsSync(candidate)) return candidate;
    // An existing folder is only reusable if it is clearly ours and empty of
    // anything else; otherwise try the next name rather than mixing in.
    if (statSync(candidate).isDirectory() && readdirSync(candidate).length === 0) return candidate;
  }
  return join(outputDir, `playlist-${playlistId}`);
}

/** Pipes and line breaks would break the Markdown table; brackets the link. */
function cell(raw: string): string {
  return raw.replace(/[\r\n]+/g, " ").replace(/\|/g, "\\|").replace(/[[\]]/g, "").trim();
}

/**
 * A relative Markdown link to a bundle folder. Each path segment is
 * percent-encoded, so a title with `#`, `?`, `%`, parentheses or spaces ("C# tutorial")
 * still links to the folder instead of being read as a fragment or query.
 */
export function indexLink(path: string): string {
  // encodeURIComponent leaves !'()* alone; an unmatched ")" ends a Markdown
  // link destination, so encode those too.
  return path
    .split("/")
    .map((segment) =>
      encodeURIComponent(segment).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`),
    )
    .join("/");
}

const STATUS_LABEL: Record<EntryStatus, string> = {
  imported: "Imported",
  skipped: "Imported earlier",
  failed: "Failed",
  not_attempted: "Not attempted",
};

export function renderIndexMarkdown(index: PlaylistIndex): string {
  const lines: string[] = [];
  lines.push(`# ${cell(index.playlist.title)}`);
  lines.push("");
  lines.push(
    `YouTube playlist${index.playlist.channel ? ` by ${cell(index.playlist.channel)}` : ""}: ${index.playlist.url}`,
  );
  const done = index.entries.filter((e) => e.status === "imported" || e.status === "skipped").length;
  lines.push("");
  lines.push(
    `${done} of ${index.entries.length} video${index.entries.length === 1 ? "" : "s"} imported${
      index.unavailable ? ` (${index.unavailable} more listed on YouTube but deleted or private)` : ""
    }. Updated ${index.updatedAt}.`,
  );
  lines.push("");
  lines.push(
    "Each folder holds one video's `recording.arec` (transcript, description and links, timestamps and any frames). Hand an agent this file to see the whole course, or one `recording.arec` for a single video.",
  );
  lines.push("");
  lines.push("| # | Title | Uploaded | Length | Status | Context |");
  lines.push("| ---: | :--- | :--- | ---: | :--- | :--- |");
  for (const e of index.entries) {
    const context = e.contextPath ? `[recording.arec](${indexLink(e.contextPath)})` : "";
    lines.push(
      `| ${e.position} | [${cell(e.title)}](${e.url}) | ${e.uploadDate ?? ""} | ${e.durationMs ? fmtClock(e.durationMs) : ""} | ${STATUS_LABEL[e.status]} | ${context} |`,
    );
  }
  const problems = index.entries.filter((e) => e.error);
  if (problems.length > 0) {
    lines.push("");
    lines.push("## Not imported");
    lines.push("");
    for (const e of problems) {
      lines.push(`- ${e.position}. ${cell(e.title)}: ${cell(e.error!.error)} To fix: ${cell(e.error!.remediation)}`);
    }
  }
  lines.push("");
  return lines.join("\n");
}

/** Temp file then rename, so an interrupted run never leaves half an index. */
function writeAtomic(path: string, body: string): void {
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, body);
  renameSync(tmp, path);
}

function writeIndex(dir: string, index: PlaylistIndex): void {
  index.updatedAt = new Date().toISOString();
  writeAtomic(join(dir, "index.json"), `${JSON.stringify(index, null, 2)}\n`);
  writeAtomic(join(dir, "index.md"), renderIndexMarkdown(index));
}

/** Failures that will hit every later video just the same. */
const STOP_CODES = new Set<ImportErrorCode>([
  "auth_required",
  "wrong_scope",
  "quota_exceeded",
  "server_unreachable",
  "ytdlp_missing",
]);

function isRateLimit(e: ImportError): boolean {
  return e.code === "youtube_sign_in_required" || /\b429\b|rate.?limit|too many requests/i.test(e.message);
}

function asImportError(e: unknown): ImportError {
  if (e instanceof ImportError) return e;
  return new ImportError("unknown", (e as Error).message ?? String(e), "Re-run the same command; finished videos are skipped.");
}

function playlistRerunCommand(url: string, opts: ImportOptions): string {
  const quote = shellArg;
  const parts = ["clipy", "context", "import", quote(url)];
  if (opts.outputDir) parts.push("--output", quote(opts.outputDir));
  if (opts.language) parts.push("--language", quote(opts.language));
  if (opts.folder) parts.push("--folder", quote(opts.folder));
  for (const tag of opts.tags) parts.push("--tag", quote(tag));
  if (opts.limit) parts.push("--limit", String(opts.limit));
  if (opts.sync) parts.push("--sync");
  if (opts.sync && !opts.frames) parts.push("--no-frames");
  return parts.join(" ");
}

export async function cmdPlaylistImport(playlistId: string, opts: ImportOptions): Promise<void> {
  if (opts.transcriptPath || opts.title || opts.frameAtMs.length > 0) {
    const flag = opts.transcriptPath ? "--transcript" : opts.title ? "--title" : "--frame-at";
    throw new ImportError(
      "invalid_option",
      `${flag} names one video, so it does not apply to a playlist import.`,
      `Drop ${flag}, or import that one video on its own: clipy context import "https://www.youtube.com/watch?v=<id>" ${flag} …`,
    );
  }

  const url = canonicalPlaylistUrl(playlistId);
  const bin = await resolveYtDlp(notify);
  notify("Reading the playlist…");
  const info: PlaylistInfo = await fetchPlaylist(bin, url);
  if (info.entries.length === 0) {
    throw new ImportError(
      "invalid_url",
      `this playlist has no videos that can be imported${info.unavailable ? ` (${info.unavailable} are deleted or private)` : ""}.`,
      "Open the playlist in a browser to check it is public (or unlisted) and has videos.",
    );
  }
  const selected = opts.limit ? info.entries.slice(0, opts.limit) : info.entries;
  const selectedIds = new Set(selected.map((v) => v.id));
  notify(
    `Found: "${info.title}" (${info.entries.length} video${info.entries.length === 1 ? "" : "s"}${
      info.unavailable ? `, ${info.unavailable} deleted or private` : ""
    })${selected.length < info.entries.length ? `; importing the first ${selected.length}` : ""}.`,
  );

  const outputDir = resolve(opts.outputDir ?? process.cwd());
  mkdirSync(outputDir, { recursive: true });
  const playlistDir = choosePlaylistDir(outputDir, info.id || playlistId, info.title);
  mkdirSync(playlistDir, { recursive: true });

  const previous = readIndex(join(playlistDir, "index.json"));
  const previousById = new Map((previous?.entries ?? []).map((e) => [e.id, e]));
  const width = Math.max(2, String(info.entries[info.entries.length - 1]?.position ?? 1).length);
  // Synced videos land in a library folder named after the playlist unless
  // the user named one, so the course stays together in the Knowledge Base.
  const libraryFolder = opts.folder ?? folderNameFromTitle(info.title).slice(0, LIBRARY_FOLDER_MAX).trim();

  const index: PlaylistIndex = {
    kind: INDEX_KIND,
    version: INDEX_VERSION,
    playlist: { id: info.id || playlistId, title: info.title, url, ...(info.channel ? { channel: info.channel } : {}) },
    updatedAt: "",
    unavailable: info.unavailable,
    // Every listed video is in the index, in order, even past --limit: a
    // later run with a smaller --limit must not forget what an earlier one did.
    entries: info.entries.map((v) => {
      const prev = previousById.get(v.id);
      const base: IndexEntry = {
        position: v.position,
        id: v.id,
        title: v.title,
        url: canonicalYoutubeUrl(v.id),
        durationMs: v.durationMs || prev?.durationMs || 0,
        ...(prev?.uploadDate ? { uploadDate: prev.uploadDate } : {}),
        status: "not_attempted",
        synced: false,
      };
      if (!prev) return base;
      // Keep what an earlier run recorded until this run actually redoes the
      // video, so a run that stops early never forgets finished work. A video
      // finished earlier reads as "imported earlier" until it is touched.
      return {
        ...prev,
        position: v.position,
        url: base.url,
        status: prev.status === "imported" ? "skipped" : prev.status,
      };
    }),
  };
  writeIndex(playlistDir, index);

  const delayMs = envMs("CLIPY_PLAYLIST_DELAY_MS", 2_000);
  const rateLimitWaitMs = envMs("CLIPY_PLAYLIST_RATE_LIMIT_WAIT_MS", 60_000);
  let stopped: ImportError | null = null;
  let touchedNetwork = false;

  const queue = index.entries.filter((e) => selectedIds.has(e.id));
  for (const [i, entry] of queue.entries()) {
    const label = `[${i + 1}/${queue.length}]`;
    const prev = previousById.get(entry.id);
    const prevBundle = prev?.bundle ? join(playlistDir, prev.bundle) : null;
    // A video with warnings (frames that failed to extract or upload) is not
    // finished: a rerun retries it, so fixing ffmpeg or the network fills in
    // the missing evidence. Its warnings stay in the index until then.
    const alreadyDone =
      prev &&
      (prev.status === "imported" || prev.status === "skipped") &&
      !prev.warnings?.length &&
      prevBundle &&
      existsSync(join(prevBundle, AREC_CANONICAL_FILENAME)) &&
      (!opts.sync || prev.synced);
    if (alreadyDone && !opts.force) {
      Object.assign(entry, {
        status: "skipped",
        bundle: prev.bundle,
        contextPath: prev.contextPath,
        synced: prev.synced,
        ...(prev.publicId ? { publicId: prev.publicId } : {}),
        ...(prev.frames ? { frames: prev.frames } : {}),
      });
      notify(`${label} Already imported: ${entry.title}`);
      writeIndex(playlistDir, index);
      continue;
    }

    if (touchedNetwork && delayMs > 0) await sleep(delayMs);
    touchedNetwork = true;
    notify(`${label} Importing: ${entry.title}`);

    const videoOpts: ImportOptions = {
      ...opts,
      outputDir: playlistDir,
      bundleName: `${String(entry.position).padStart(width, "0")} - ${folderNameFromTitle(entry.title) || entry.id}`,
      ...(libraryFolder ? { folder: libraryFolder } : {}),
      json: false,
    };

    let attempt = 0;
    for (;;) {
      attempt += 1;
      try {
        const result = await importSingle(entry.url, videoOpts);
        const rel = basename(result.bundlePath);
        delete entry.warnings;
        Object.assign(entry, {
          status: "imported",
          bundle: rel,
          contextPath: `${rel}/${AREC_CANONICAL_FILENAME}`,
          title: result.compiled.manifest.title,
          durationMs: result.compiled.manifest.durationMs || entry.durationMs,
          ...(result.compiled.uploadDate ? { uploadDate: result.compiled.uploadDate } : {}),
          synced: Boolean(result.synced),
          ...(result.synced?.publicId ? { publicId: result.synced.publicId } : {}),
          frames: result.uploadedFrames.length,
          ...(result.warnings.length ? { warnings: result.warnings } : {}),
        });
        delete entry.error;
        notify(`${label} Imported → ${rel}`);
        break;
      } catch (raw) {
        const e = asImportError(raw);
        if (isRateLimit(e) && attempt === 1 && rateLimitWaitMs > 0) {
          notify(`${label} YouTube is rate-limiting this machine; waiting ${Math.round(rateLimitWaitMs / 1000)}s and trying once more…`);
          await sleep(rateLimitWaitMs);
          continue;
        }
        entry.status = "failed";
        entry.error = { code: e.code, error: e.message, remediation: e.remediation };
        notify(`${label} Failed: ${e.message}`);
        if (STOP_CODES.has(e.code) || isRateLimit(e)) stopped = e;
        break;
      }
    }
    writeIndex(playlistDir, index);
    if (stopped) break;
  }

  const count = (s: EntryStatus) => index.entries.filter((e) => e.status === s).length;
  const imported = count("imported");
  const skipped = count("skipped");
  const failed = count("failed");
  const notAttempted = count("not_attempted");
  const incomplete = index.entries.filter((e) => e.warnings?.length).length;
  const indexPath = join(playlistDir, "index.md");
  const rerun = playlistRerunCommand(url, opts);

  if (imported + skipped === 0) {
    // Nothing usable came out: this is a failure, reported like any other.
    const first = queue.find((e) => e.error)?.error;
    throw new ImportError(
      first?.code ?? "unknown",
      `no video in the playlist could be imported. First error: ${first?.error ?? "unknown"}`,
      first?.remediation ?? "Re-run the same command.",
      { playlistDir, indexPath },
    );
  }

  if (opts.json) {
    process.stdout.write(
      `${JSON.stringify(
        {
          ok: true,
          playlist: index.playlist,
          playlistDir,
          indexPath,
          indexJsonPath: join(playlistDir, "index.json"),
          total: index.entries.length,
          imported,
          skipped,
          failed,
          notAttempted,
          unavailable: index.unavailable,
          ...(stopped ? { stoppedEarly: { code: stopped.code, error: stopped.message, remediation: stopped.remediation } } : {}),
          ...(incomplete ? { incomplete } : {}),
          ...(failed + notAttempted + incomplete > 0 ? { rerunCommand: rerun } : {}),
          entries: index.entries.map((e) => ({
            ...e,
            ...(e.bundle ? { bundlePath: join(playlistDir, e.bundle) } : {}),
          })),
        },
        null,
        2,
      )}\n`,
    );
    return;
  }

  process.stdout.write(`\nPlaylist ${JSON.stringify(info.title)}: ${imported + skipped} of ${index.entries.length} imported.\n`);
  process.stdout.write(`  → index: ${indexPath}\n`);
  process.stdout.write(`  → folders: ${playlistDir}\n`);
  if (opts.sync && libraryFolder) process.stdout.write(`  → library folder: ${JSON.stringify(libraryFolder)}\n`);
  if (failed > 0) process.stdout.write(`  → ${failed} failed; reasons are listed at the end of index.md\n`);
  if (stopped) process.stdout.write(`  → stopped early: ${stopped.message}\n     to fix: ${stopped.remediation}\n`);
  if (incomplete > 0) process.stdout.write(`  → ${incomplete} imported without all their frames; a re-run fills them in\n`);
  if (failed + notAttempted + incomplete > 0) process.stdout.write(`  → re-run to retry the rest (finished videos are skipped): ${rerun}\n`);
  process.stdout.write("\n");
}
