#!/usr/bin/env node
/**
 * @clipy/cli — the Clipy command line.
 *
 * List, search, and read your Clipy screen recordings (transcripts, AI
 * summaries, key moments) from the terminal, download the MP4s, or export
 * subtitles — without opening a browser.
 *
 * Auth: a personal API key (`clipy_sk_live_…`). `clipy login` opens your
 * browser to approve this device (like `gh auth login`) and stores the key in
 * ~/.config/clipy/config.json (0600); `--key`/`--paste` store a key you pasted
 * from https://clipy.online/settings/api-keys instead. CLIPY_API_KEY / --key
 * override the stored key. Read-only unless the key carries the "ingest" scope.
 */

import { parseArgs } from "node:util";
import { appendFileSync, closeSync, copyFileSync, cpSync, createWriteStream, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync, chmodSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { createInterface } from "node:readline";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { createServer } from "node:net";
import { createServer as createHttpServer } from "node:http";
import { CLIPY_SKILL_MD } from "./skill.js";
import { joinMeeting } from "./meeting.js";
import {
  END_REASON_TEXT,
  hasCommand as meetingHasCommand,
  isMeetingPlatform,
  MEETING_ALONE_MS,
  MEETING_LOBBY_MS,
  MEETING_MAX_MS,
  parseMeetingLink,
  PLATFORM_NAMES,
} from "./meetingCapture.js";
import { attachCdpDiagnostics, type CdpDiagnostics, type DiagnosticsLevel } from "./cdpDiagnostics.js";
import {
  SETUP_TARGETS,
  detectSetupTarget,
  isSetupTarget,
  type McpRegistration,
  CLIPY_PLUGIN_LABELS,
  installClaudePlugins,
  type PluginSetup,
  registerMcpServer,
  renderSetupBox,
  shortPath,
  skillPathFor as setupSkillPathFor,
  type SetupEnv,
  type SetupTarget,
} from "./setup.js";
import {
  APP_NAME as CHROME_FOR_CLIPY_APP_NAME,
  appBundlePath as chromeForClipyAppPath,
  chromeStatus,
  DEFAULT_CDP_PORT,
  installApp as installChromeForClipyApp,
  startChrome as startChromeForClipy,
  startChromeForClipyCapture,
  markExtensionRecording,
  ownershipProbeStatus as chromeOwnershipProbeStatus,
  resolveChromeBinary,
  stopChrome as stopChromeForClipy,
  TAB_CAPTURE_TITLE_MARKER,
} from "./chromeForClipy.js";
import {
  ExtensionRecordingEndedError,
  abortExtensionRecording,
  ExtensionAlreadyUploadedError,
  extensionReadiness,
  extensionRecordingStatus,
  extensionStoreUrl,
  openTabForPerson,
  sendExtensionMark,
  startExtensionRecording,
  stopExtensionRecording,
} from "./chromeExtensionCapture.js";
import { browserLogin, LOGIN_SCOPES, shouldUseManualLogin, type BrowserLoginResult } from "./browserLogin.js";
import { openUrl } from "./openUrl.js";
import { cmdContextImport } from "./context/importCmd.js";
import { parseFrameAt } from "./context/frameAt.js";
import { cmdContextRead } from "./context/readCmd.js";
import { ImportError, errorEnvelope } from "./context/errors.js";
import {
  canonicalXUrl,
  chooseVideo,
  describeUnsupportedXUrl,
  downloadXVideo,
  fetchXPost,
  isXShortLink,
  isXUrl,
  normalizeXInput,
  parseXStatus,
  pickVariant,
  resolveXShortLink,
} from "./context/xPost.js";
import { supportsWebp } from "./context/ffmpeg.js";
import { renderProofFrames } from "./proofFrames.js";
import {
  checkSummary,
  formatSize,
  frameMomentSeconds,
  readImageSize,
  renderProofMarkdown,
  roundSeconds,
  watchLinkAt,
  type ImageSize,
  type ProofCheck,
  type ProofPair,
  type ProofVerdict,
} from "./proofEvidence.js";
import {
  cmdAnalytics,
  cmdComment,
  cmdComments,
  cmdDelete,
  cmdDiagnostics,
  cmdFolders,
  cmdInteractions,
  cmdOrganize,
  cmdShare,
  cmdUpdate,
  failure,
  type LibraryDeps,
} from "./library.js";
import { waitForAgentContext } from "./agentReadiness.js";
// Local mode (--local) is loaded on demand: type-only imports here, the code
// through localMode() below, so commands that upload never load it.
import type { LocalCheck, LocalEnv, LocalTakeRequest, PreparedTake, resultJson as LocalResultJson } from "./local/commands.js";
import { cmdRecheck, type RecheckDeps } from "./recheckCmd.js";
import { RECHECK_MAX_STEPS } from "./recheck.js";
import {
  BridgeUnavailableError,
  bridgeRequest,
  inspectBridge,
  listSources,
  readBridgeInfo,
  resolveCaptureSource,
  windowLabel,
  probeSocketOpenable,
  probeBridgeHandshake,
  bridgeInfoFromFile,
  bridgeAppOutdated,
  MIN_BRIDGE_APP_VERSION,
  type CaptureSource,
  type ResolvedSource,
  describeWindow,
  describeDisplay,
  type BridgeInfo,
  type BridgeDiagnostics,
  type BridgeEdition,
  bridgeAppName,
  isLocalTake,
  localTakeAppName,
  bridgeApplicable,
  resolveFromSources,
} from "./macBridge.js";
import {
  defaultDisplay,
  describeCaps,
  ffmpegCaps,
  isWaylandSession,
  listLinuxSources,
  orphanedCaptureProcesses,
  parseDisplaySize,
  realRunner,
  startScreenRecorder,
  startVirtualDisplay,
  type LinuxSources,
  type LinuxTarget,
  type ScreenRecorder,
  type VirtualDisplay,
} from "./linuxScreen.js";

// Exit quietly when stdout/stderr close early (e.g. `clipy list | head`).
for (const stream of [process.stdout, process.stderr]) {
  stream.on("error", (e: NodeJS.ErrnoException) => {
    if (e.code === "EPIPE") process.exit(0);
    throw e;
  });
}

const VERSION: string = (() => {
  try {
    return createRequire(import.meta.url)("../package.json").version as string;
  } catch {
    return "0.0.0";
  }
})();

// ---------------------------------------------------------------------------
// Terminal helpers
// ---------------------------------------------------------------------------

const useColor = process.stdout.isTTY && !process.env.NO_COLOR;
const c = {
  bold: (s: string) => (useColor ? `\x1b[1m${s}\x1b[22m` : s),
  dim: (s: string) => (useColor ? `\x1b[2m${s}\x1b[22m` : s),
  green: (s: string) => (useColor ? `\x1b[32m${s}\x1b[39m` : s),
  yellow: (s: string) => (useColor ? `\x1b[33m${s}\x1b[39m` : s),
  red: (s: string) => (useColor ? `\x1b[31m${s}\x1b[39m` : s),
  cyan: (s: string) => (useColor ? `\x1b[36m${s}\x1b[39m` : s),
};

function die(message: string, code = 1): never {
  process.stderr.write(`${c.red("error:")} ${message}\n`);
  process.exit(code);
}

/** The last value of a flag that may be repeated (single-value commands keep
 *  the old "last one wins" behaviour of a non-repeatable flag). */
function lastValue(v: unknown): string | undefined {
  const last = Array.isArray(v) ? v[v.length - 1] : v;
  return last == null ? undefined : String(last);
}

// ---------------------------------------------------------------------------
// Local mode (--local): record, session, proof and context import keep their
// capture exactly as it is, and instead of uploading run the local pipeline in
// src/local/ (transcribe, pick moments, extract frames, write recording.arec).
// No Clipy account, no request to Clipy.
// ---------------------------------------------------------------------------

type LocalModule = typeof import("./local/commands.js");
let localModuleCache: Promise<LocalModule> | null = null;
let localEnvCache: Promise<LocalEnv> | null = null;
/** --yes: a local take may download the speech engine without asking. */
let localAssumeYes = false;

function localModule(): Promise<LocalModule> {
  return (localModuleCache ??= import("./local/commands.js"));
}

async function localMode(): Promise<{ mod: LocalModule; env: LocalEnv }> {
  const mod = await localModule();
  const env = await (localEnvCache ??= mod.realLocalEnv(VERSION, { assumeYes: localAssumeYes }));
  return { mod, env };
}

/**
 * Runs the local pipeline on a finished capture and prints the result: the
 * AREC path last on stdout, or one JSON object with --json. Returns false (and
 * sets the exit code) on failure, so the caller's own cleanup still runs.
 */
async function finishLocalTake(req: LocalTakeRequest, extra: Record<string, unknown> = {}): Promise<boolean> {
  const { mod, env } = await localMode();
  try {
    const result = await mod.runLocalTake(req, env);
    mod.printLocalResult(result, req.json, env.io, extra);
    return true;
  } catch (error) {
    // A LocalTakeError says where the capture was kept; it is never deleted.
    mod.printLocalError(error, req.json, env.io);
    process.exitCode = error instanceof mod.UsageError ? 2 : 1;
    return false;
  }
}

/**
 * Settles everything a --local take needs before anything is recorded: the
 * config file and model provider, ffmpeg, and the output folder (claimed
 * here; a non-empty --out is refused unless --force). A mistake in any of them
 * exits now, with exit code 2 for a usage error, instead of after a capture.
 */
async function prepareLocalOrExit(opts: {
  out?: string;
  force?: boolean;
  json: boolean;
  inputs?: readonly string[];
  /** The take can carry speech, so on-device transcription needs the speech engine (asked for here). */
  speech?: boolean;
  /** A supplied file: speech is needed only when it has an audio track. */
  speechFile?: string;
}): Promise<PreparedTake> {
  const { mod, env } = await localMode();
  try {
    return await mod.prepareLocalTake(
      { out: opts.out, force: opts.force, inputs: opts.inputs, speech: opts.speech, speechFile: opts.speechFile, json: opts.json },
      env,
    );
  } catch (error) {
    mod.printLocalError(error, opts.json, env.io);
    process.exit(error instanceof mod.UsageError ? 2 : 1);
  }
}

/** Removes a claimed --local folder that stayed empty because the capture never started. */
async function releaseLocalOut(dir: string | undefined): Promise<void> {
  if (!dir) return;
  const { mod } = await localMode();
  await mod.releaseOutDir(dir);
}

/**
 * While a --local capture runs (headless --url, Linux --source screen),
 * Ctrl-C, SIGTERM and SIGHUP stop it early and the take is still built, instead
 * of killing the CLI and leaving ffmpeg or Xvfb running. Returns a disposer.
 */
function onStopSignal(stop: () => void): () => void {
  const signals: NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];
  const handler = () => stop();
  for (const sig of signals) process.on(sig, handler);
  return () => {
    for (const sig of signals) process.off(sig, handler);
  };
}

/** Narration notes in the local pipeline's shape. */
function localNarration(notes: readonly NarrationNote[]): Array<{ startMs: number; endMs?: number; text: string }> {
  return notes.map((n) => ({ startMs: n.startMs, ...(n.endMs !== undefined ? { endMs: n.endMs } : {}), text: n.text }));
}

/** --local real-screen takes through the desktop app (Clipy Local, or the official app on request). */
const LOCAL_MAC_PLATFORM =
  "--source mac-screen with --local records through the Clipy desktop app, which runs on macOS and Windows. " +
  "Use clipy record --local (the CLI's own screen recorder), a web page with --url, or clipy proof --local.";
const LOCAL_MAC_OUT =
  "--out and --force do not apply to --source mac-screen with --local: Clipy Local keeps each take in its own folder, reported as out";

/** `--source mac-screen`, or `--source screen` on macOS, with --local. */
function isLocalMacSource(source: unknown, platform: NodeJS.Platform = process.platform): boolean {
  return source === "mac-screen" || (source === "screen" && platform === "darwin");
}
const LOCAL_EXTENSION_REFUSAL =
  "--source chrome-extension is not available with --local: the Clipy extension uploads its own recordings. " +
  "Use --source chrome-for-clipy or --url with --local.";

function statusGlyph(status: string | null | undefined): string {
  switch (status) {
    case "ready":
      return c.green("ready");
    case "processing":
    case "pending":
    case "queued":
      return c.yellow(status);
    case "failed":
      return c.red("failed");
    case "none":
    case null:
    case undefined:
      return c.dim("—");
    default:
      return String(status);
  }
}

function fmtDuration(seconds: number | null | undefined): string {
  if (seconds == null || !Number.isFinite(seconds)) return "—";
  const s = Math.round(seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return h > 0
    ? `${h}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}`
    : `${m}:${String(sec).padStart(2, "0")}`;
}

function fmtDate(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toISOString().slice(0, 10);
}

/** Visible-width truncate with ellipsis (plain ASCII widths are fine here). */
function trunc(s: string, width: number): string {
  if (s.length <= width) return s;
  return `${s.slice(0, Math.max(0, width - 1))}…`;
}

// ---------------------------------------------------------------------------
// Config store (~/.config/clipy/config.json)
// ---------------------------------------------------------------------------

function configPath(): string {
  const base =
    process.env.XDG_CONFIG_HOME && process.env.XDG_CONFIG_HOME.trim()
      ? process.env.XDG_CONFIG_HOME
      : join(homedir(), ".config");
  return join(base, "clipy", "config.json");
}

interface CliConfig {
  apiKey?: string;
  apiUrl?: string;
}

function readConfig(): CliConfig {
  try {
    return JSON.parse(readFileSync(configPath(), "utf8")) as CliConfig;
  } catch {
    return {};
  }
}

function writeConfig(cfg: CliConfig): void {
  const p = configPath();
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, `${JSON.stringify(cfg, null, 2)}\n`, { mode: 0o600 });
  try {
    chmodSync(p, 0o600);
  } catch {
    // best-effort on platforms without POSIX modes
  }
}

// ---------------------------------------------------------------------------
// API client
// ---------------------------------------------------------------------------

interface Ctx {
  apiUrl: string;
  apiKey: string | null;
}

const FETCH_TIMEOUT_MS = 20_000;
// Timeout for a `clipy mark`/`chapter` control call to the session daemon.
// Generous (the daemon's event loop can stall during a heavy client recompile —
// two observed drops took ~5.6s/5.9s), env-overridable so tests don't wait it out.
const CONTROL_TIMEOUT_MS = (() => {
  const n = Number(process.env.CLIPY_CONTROL_TIMEOUT_MS);
  return Number.isFinite(n) && n > 0 ? n : 15_000;
})();
type Json = Record<string, unknown>;

function requireKey(ctx: Ctx): string {
  if (ctx.apiKey) return ctx.apiKey;
  die(
    `no API key. Run ${c.bold("clipy login")} to approve this device in your browser, or set CLIPY_API_KEY.`,
  );
}

async function api(
  ctx: Ctx,
  path: string,
  accept = "application/json",
  deadlineSignal?: AbortSignal,
): Promise<Response> {
  const key = requireKey(ctx);
  const controller = new AbortController();
  const abortForDeadline = () => controller.abort();
  if (deadlineSignal?.aborted) controller.abort();
  else deadlineSignal?.addEventListener("abort", abortForDeadline, { once: true });
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const response = await fetch(`${ctx.apiUrl}${path}`, {
      headers: {
        Authorization: `Bearer ${key}`,
        Accept: accept,
        "User-Agent": `clipy-cli/${VERSION}`,
      },
      signal: controller.signal,
    });
    const body = await response.arrayBuffer();
    return new Response(body.byteLength > 0 ? body : null, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  } catch (e) {
    if ((e as Error).name === "AbortError") {
      if (deadlineSignal?.aborted) throw e;
      die(`request timed out after ${FETCH_TIMEOUT_MS / 1000}s (${path})`);
    }
    throw e;
  } finally {
    clearTimeout(timer);
    deadlineSignal?.removeEventListener("abort", abortForDeadline);
  }
}

async function apiJson(ctx: Ctx, path: string): Promise<Json> {
  const res = await api(ctx, path);
  const text = await res.text();
  let body: Json = {};
  try {
    body = text ? (JSON.parse(text) as Json) : {};
  } catch {
    body = { raw: text };
  }
  if (!res.ok) {
    const msg = (typeof body.error === "string" && body.error) || `Clipy API error ${res.status}`;
    if (res.status === 401) {
      die(`${msg}. Run ${c.bold("clipy login")} to set a new key.`);
    }
    die(msg);
  }
  return body;
}

// Accepts a bare public id OR a full Clipy watch/share URL and returns the id.
function normalizeId(input: string, ctx: Ctx): string {
  const trimmed = input.trim().replace(/\/+$/, "");
  const hosts = new Set(["clipy.online", "www.clipy.online"]);
  try {
    hosts.add(new URL(ctx.apiUrl).hostname.toLowerCase());
  } catch {
    // ignore
  }
  try {
    const u = new URL(trimmed);
    if (hosts.has(u.hostname.toLowerCase())) {
      const m = u.pathname.match(/\/(?:video|embed)\/([A-Za-z0-9_-]+)/);
      if (m) return m[1];
    }
  } catch {
    // not a URL — treat as a bare id
  }
  return trimmed;
}

interface Recording {
  id: string;
  name: string;
  description: string | null;
  status: string;
  durationSeconds: number | null;
  sourcePlatform: string | null;
  transcriptStatus: string | null;
  summaryStatus: string | null;
  webUrl: string;
  videoUrl: string | null;
  thumbnailUrl: string | null;
  createdAt: string;
  updatedAt: string;
}

// ---------------------------------------------------------------------------
// Output helpers
// ---------------------------------------------------------------------------

/** The helpers library.ts commands need, bound to this invocation. */
function libraryDeps(ctx: Ctx, json: boolean): LibraryDeps {
  return {
    apiUrl: ctx.apiUrl,
    apiKey: ctx.apiKey,
    version: VERSION,
    json,
    normalizeId: (input) => normalizeId(input, ctx),
    die,
    printJson,
    color: c,
  };
}

/** `clipy recheck`: the library helpers plus Playwright and the proof upload. */
function recheckDeps(ctx: Ctx, json: boolean): RecheckDeps {
  return {
    ...libraryDeps(ctx, json),
    loadChromium: async () => (await loadChromium()) as unknown as Awaited<ReturnType<RecheckDeps["loadChromium"]>>,
    uploadFrames: (frames, meta) => uploadRecheckFrames(ctx, frames, meta),
  };
}

/** The same path as `clipy proof --frame`: one held frame per step, the step
 *  result as its timed caption. */
async function uploadRecheckFrames(
  ctx: Ctx,
  frames: { path: string; caption: string }[],
  meta: { name: string; description: string; log: (m: string) => void },
): Promise<{ id: string; shareUrl: string; contextUrl: string }> {
  requireKey(ctx);
  const holdSeconds = 3;
  // Private (mkdtemp is 0700): the video is made of screenshots of a
  // signed-in app. Removed on success, failure and Ctrl-C alike.
  const tmpDir = mkdtempSync(join(tmpdir(), "clipy-recheck-upload-"));
  const onSignal = (signal: NodeJS.Signals) => {
    rmSync(tmpDir, { recursive: true, force: true });
    process.exit(signal === "SIGINT" ? 130 : 143);
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    const videoPath = join(tmpDir, "recheck.mp4");
    meta.log(`assembling ${frames.length} step frame${frames.length === 1 ? "" : "s"}…`);
    await renderProofFrames({
      framePaths: frames.map((f) => f.path),
      outputPath: videoPath,
      holdSeconds,
      width: 1280,
      height: 720,
      notify: meta.log,
    });
    const notes: NarrationNote[] = frames.map((f, i) => ({
      startMs: Math.round(i * holdSeconds * 1000),
      endMs: Math.round((i + 1) * holdSeconds * 1000),
      text: f.caption,
    }));
    const uploaded = await uploadVideoToClipy(ctx, {
      videoPath,
      name: meta.name,
      nameIsUserProvided: true,
      description: meta.description,
      narration: { notes },
      // The server maps the cli-proof/ prefix to the CLI source platform.
      sourceVersion: `cli-proof/${VERSION}`,
      log: meta.log,
    });
    return { id: uploaded.publicId, shareUrl: uploaded.shareUrl, contextUrl: uploaded.contextUrl };
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

function printJson(data: unknown): void {
  process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
}

function printRecordingsTable(recordings: Recording[]): void {
  if (recordings.length === 0) {
    process.stdout.write(`${c.dim("no recordings")}\n`);
    return;
  }
  const rows = recordings.map((r) => ({
    id: r.id,
    title: trunc(r.name || "Untitled", 40),
    dur: fmtDuration(r.durationSeconds),
    status: r.status,
    transcript: r.transcriptStatus ?? "—",
    created: fmtDate(r.createdAt),
  }));
  const w = {
    id: Math.max(2, ...rows.map((r) => r.id.length)),
    title: Math.max(5, ...rows.map((r) => r.title.length)),
    dur: Math.max(3, ...rows.map((r) => r.dur.length)),
    status: Math.max(6, ...rows.map((r) => r.status.length)),
    transcript: Math.max(10, ...rows.map((r) => r.transcript.length)),
  };
  process.stdout.write(
    `${c.bold(
      `${"ID".padEnd(w.id)}  ${"TITLE".padEnd(w.title)}  ${"DUR".padEnd(w.dur)}  ${"STATUS".padEnd(w.status)}  ${"TRANSCRIPT".padEnd(w.transcript)}  CREATED`,
    )}\n`,
  );
  for (const r of rows) {
    const statusColored =
      r.status === "ready" ? c.green(r.status.padEnd(w.status)) : c.yellow(r.status.padEnd(w.status));
    process.stdout.write(
      `${c.cyan(r.id.padEnd(w.id))}  ${r.title.padEnd(w.title)}  ${r.dur.padEnd(w.dur)}  ${statusColored}  ${r.transcript.padEnd(w.transcript)}  ${c.dim(r.created)}\n`,
    );
  }
}

function srtTime(seconds: number, sep: "," | "."): string {
  const ms = Math.max(0, Math.round(seconds * 1000));
  const h = Math.floor(ms / 3_600_000);
  const m = Math.floor((ms % 3_600_000) / 60_000);
  const s = Math.floor((ms % 60_000) / 1000);
  const rem = ms % 1000;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}${sep}${String(rem).padStart(3, "0")}`;
}

interface Segment {
  start: number;
  end: number;
  text: string;
}

function toSrt(segments: Segment[]): string {
  return segments
    .map((seg, i) => `${i + 1}\n${srtTime(seg.start, ",")} --> ${srtTime(seg.end, ",")}\n${seg.text}\n`)
    .join("\n");
}

function toVtt(segments: Segment[]): string {
  const body = segments
    .map((seg) => `${srtTime(seg.start, ".")} --> ${srtTime(seg.end, ".")}\n${seg.text}\n`)
    .join("\n");
  return `WEBVTT\n\n${body}`;
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

// Session-mode safety rails (also shown in HELP, so declared before it).
const SESSION_DEFAULT_MAX_SEC = 600;
const SESSION_HARD_CAP_SEC = 1800;

const HELP = `${c.bold("clipy")} — the Clipy (https://clipy.online) command line, v${VERSION}

${c.bold("USAGE")}
  clipy <command> [arguments] [flags]

${c.bold("AUTH")}
  login                             Approve this device in your browser (like ${c.dim("gh auth login")})
  login --no-browser                Copy-code flow for SSH/headless: open the URL anywhere, paste the code back
  login --key <clipy_sk_live_…>     Skip the browser: store a key you pasted
  login --paste                     Prompt for a pasted key instead of the browser
  login --allow-delete              Also allow \`clipy delete\` (permanent; off by default)
  logout                            Delete the stored key
  whoami                            Check which key is active and that it works

${c.bold("RECORDINGS")}
  list [-n <N>] [--page <P>] [--status <s,…>] [--json]
                                    List your recordings (newest first)
  memory search <query> [--kind recording|context] [--limit N] [--json]
                                    Hybrid semantic + keyword search across your
                                    recordings AND imported/watched context;
                                    returns exact moments and deep links
  search <query> [--json]           Full-text search titles + descriptions
  show <id|url> [--json]            One recording's metadata + share link
  transcript <id> [--marks-only] [--srt|--vtt|--json]
                                    Print the transcript — one entry per line,
                                    timestamp-prefixed. --marks-only drops [auto]
                                    instrumentation lines (navigations, console
                                    errors), leaving the narration you wrote
  summary <id> [--json]             AI summary: TL;DR, key points, action items
  moments <id> [--json]             Key moments (timestamps + captions + click coords)
  context <id>                      Full agent-context bundle as markdown
  context import <youtube-url|loom-url|x-post-url|file> [--transcript <f>] [--output <dir>]
                                    Compile ANY video into a local Clipy context
                                    bundle (recording.arec + manifest.json +
                                    transcript.json). YouTube captions and Loom
                                    transcripts are fetched on your machine — no
                                    media leaves it, and Loom needs no yt-dlp at
                                    all. Local files need --transcript
                                    <.vtt|.srt|.json>. An X post's video is
                                    read with no account or login, then
                                    transcribed and framed on this machine,
                                    like a file with --local. The bundle
                                    folder is named after the video. A YouTube
                                    playlist link imports every video, in
                                    order, into "<playlist>/NN - <title>/"
                                    with an index.md and index.json; running it
                                    again resumes where it stopped.
    --language <code> Caption language preference (default en)
    --title <t>       Override the bundle title
    --tag <t>         Tag for --sync (repeatable)  ·  --folder <name>
    --sync            Also upload the derived bundle to your private library.
                      The server classifies it and, when the transcript is not
                      enough, names the timestamps worth a picture; those frames
                      are then extracted locally and added to the bundle
    --no-frames       With --sync: take the verdict but never download media
    --frame-at <t,…>  Also cut a frame at these times (90, 1:30, 1:02:03;
                      comma-separated or repeated), with or without --sync
                      (a synced document holds at most 12 frames)
    --playlist        Import the whole playlist for a watch link with &list=
    --limit <n>       Playlist: import only the first n videos
    --force           Playlist: re-import videos an earlier run finished
    --json            Print {bundlePath, profile, classification, frames, …}
  context read <bundle-path>        Print a local bundle's recording.arec
                    --wait waits (up to --timeout, default 300 s) while a
                    take is still being prepared, then prints it
  download <id> [-o <path>]         Download the MP4
  open <id>                         Open the share page in your browser
  wait <id> [--for transcript|summary|both] [--timeout <sec>]
                                    Block until processing artifacts are ready
  upload <file> [--title <t>] [--type kind] [--access mode] [--note '12: text']…
                                    Upload an existing WebM, MP4 or MOV file to
                                    your library (needs "ingest"). --wait, --json

${c.bold("MANAGE")} ${c.dim("(needs recordings:write; comments needs comments:read, comment comments:write, analytics analytics:read)")}
  update <id> [--title <t>] [--description <d> | --clear-description] [--expected <text>]
                                    Rename a recording or edit its description
  share <id> [public|restricted|private]
                                    Show or change who can open the share link
  organize <id> [--folder <name|id> | --no-folder] [--tag <t>]… [--untag <t>]…
                                    File into a folder and add or remove tags
  folders [--create <name>]         List folders (with ids), or create one
  comments <id> [--json]            The comment thread, with timestamps
  comment <id> "<text>" [--at <sec> | --reply-to <comment-id>]
                                    Comment at a moment, or reply, as you
  analytics <id> [--range <days>]   Lifetime views, unique viewers, completion,
                                    who watched (detail is Pro); --range sets
                                    the days in the daily series
  delete <id> --yes                 Permanently delete a recording. Needs a key
                                    from \`clipy login --allow-delete\`

${c.bold("BUG EVIDENCE")} ${c.dim("(captured by the Chrome extension's bug capture, or browsers Clipy drives)")}
  diagnostics <id> [--errors] [--console] [--network] [--json]
                                    Console logs, uncaught errors, network
                                    requests and the browser/OS/viewport of a
                                    recording. Alias: logs
    --errors          Only what went wrong: console errors, exceptions, failed
                      requests (combine with --console or --network to narrow)
    --levels <l,…>    Console levels: debug, info, log, warn, error
    --status <s>      Network status: 5xx, 4xx, 404, failed
    --method/--host   Narrow network requests
    --bodies <b>      Request/response bodies: none, errors, all
    --limit/--after   Page through long captures (max 500 per page)
  interactions <id> [--types click,dwell,…] [--from-ms N] [--to-ms N]
                                    Clicks, scrolls, typing and pauses with
                                    the element labels and frame evidence;
                                    page with --cursor <nextCursor>
  recheck <id> --url <start-url> [--plan] [--no-upload] [--out <dir>]
                                    Replay a recorded workflow in Chrome for
                                    Clipy and report each step: matched,
                                    control not found, different screen, error
                                    or could not map. --plan lists the steps only.
                                    Irreversible-looking controls (delete, pay,
                                    send) are not clicked without
                                    --allow-destructive

${c.bold("PROOF")} ${c.dim("(tool-neutral evidence; needs an ingest-scoped API key)")}
  proof --frame <png|jpg|webp> [--frame <image> ...]
                                    Turn screenshots from ANY agent/browser tool
                                    into one short proof video and upload it
    --caption <text>  Caption each frame in order (repeat once per --frame);
                      captions become timestamped agent narration
    --hold <sec>      Seconds to show each frame (default 3; 0.25–30)
    --width/--height  Even output dimensions, 320–3840 (default 1280×720)
  proof --video <webm|mp4>          Upload a video the agent/tool already recorded
    --check <claim> --verdict pass|fail [--observed <text>]
                      A claim the proof shows, with your verdict; repeat per
                      claim. With --frame, one per frame in order; with
                      --video, start the claim with its second ("12: ...")
  proof --before <img> --after <img> [--label <text>] ...
                                    Before/after screenshot pairs, shown in order.
                                    Each pair must be the same size (or pass
                                    --allow-size-mismatch); the video takes
                                    their size unless --width/--height is given
    --pr-markdown     Print a GitHub-ready Markdown table (claims or pairs, each
                      linked to its moment with ?t=) plus the watch and .arec
                      links; paste it into the PR. --json adds it as "markdown"
    --for <id|url>    Link the proof back to the recording it verifies
    --title/--description/--type/--note/--wait/--json
                      Same metadata, narration, processing wait, and JSON result
                      contract as record; no browser automation dependency

${c.bold("MEETINGS")} ${c.dim("(Linux only for now; needs an ingest-scoped API key unless --no-upload)")}
  meet join <meeting link>          Send a bot into a Google Meet, Microsoft Teams
                                    or Jitsi call as a guest, record it and upload
                                    it as a Clipy recording. The bot posts a notice
                                    in the meeting chat before recording anything
                                    and leaves if it cannot; "@clipy stop" in the
                                    chat or Ctrl-C ends it. ${c.dim("Needs Xvfb, PulseAudio,")}
                                    ${c.dim("ffmpeg and Google Chrome.")}
    --name <who>      Whose meeting it is: the bot joins as
                      "Clipy Notetaker (<who>)"
    --title <t>       Recording title
    --max <sec>       Leave after this long (default 14400, 4 hours)
    --lobby-timeout <sec>  Give up if nobody lets the bot in (default 600)
    --alone-timeout <sec>  Leave once everyone else has gone (default 120)
    --platform meet|teams|jitsi  For a self-hosted Jitsi or a test page
    --profile-dir <d> A Chrome profile signed in to Google (Meet often refuses
                      guests that join from servers)
    --no-upload       Keep the MP4 and its speaker timeline locally
    --out <dir>       Where the MP4 and meeting.speakers.json are written
    --json            Print {id, shareUrl, contextUrl, sizeBytes, meeting}

${c.bold("RECORD")} ${c.dim("(needs an API key with the \"ingest\" permission)")}
  record --url <http(s) url> [--for <sec>] [--title <t>] [--wait]
                                    Capture a web app headlessly and upload it as
                                    a Clipy recording. Prints the share link + the
                                    agent-context URL. ${c.dim("Requires Playwright:")}
                                    ${c.dim("npm i -g playwright && npx playwright install chromium")}
    --for <sec>       How long to record after load (default 15; per viewport)
    --viewports <l>   Record several sizes into ONE video, e.g.
                      mobile,tablet,desktop or 390x844,1440x900 (chapters marked)
    --title/--description  Recording metadata
    --type <kind>     What this recording IS, so the AI summary reads it right:
                      bug|feature|demo|walkthrough|feedback|discussion|other
                      (aliases of bug_report/feature_request/product_demo/…)
    --note "12: text" Timestamped narration note (repeatable). "12: text" is
                      absolute; "pass2: text" / "pass2@5: text" anchor to the
                      actual start of a --viewports pass. Silent captures → the
                      notes become the transcript
    --width/--height  Viewport + video size (default 1280×720)
    --wait            Block until the transcript is ready before printing
    --json            Print {id, shareUrl, contextUrl, sizeBytes}
    ${c.dim("auth (headless web capture only) — seed a logged-in session BEFORE the")}
    ${c.dim("first navigation, so an app's route guard sees it (never on --source mac-screen):")}
    --storage-state <f>   Playwright storageState JSON (cookies + localStorage)
    --cookie "n=v[; Domain=d; Path=p; Secure; HttpOnly; SameSite=Lax]"  (repeatable)
    --local-storage "k=v" Seed a localStorage pair for the target origin (repeatable)
    --init-script <f>     Run a JS file before every page load
    --user-data-dir <d>   Launch from a persistent Chromium user-data ROOT (its
                          whole logged-in identity). Excl. with --storage-state;
                          pass the root, not a profile subdir
    --profile-directory <name>  With --user-data-dir: pick a named profile
                          (e.g. "Profile 12"). Clipy copies it to a temp root and
                          records the copy — real profile untouched, deleted after

${c.bold("SESSION")} ${c.dim("(agent works, Clipy records — one active session per directory)")}
  ${c.dim("--source screen on record/session records the REAL screen: on macOS via the")}
  ${c.dim("running Clipy Mac app (consent-gated, indicator always visible; mac-screen is")}
  ${c.dim("the same thing), on Linux with the CLI's own X11 recorder (ffmpeg x11grab).")}
  ${c.dim("On start it prints the resolved surface — recording window: \"<title>\" (id N).")}
  ${c.dim("CONFIRM that matches what you are driving: attested marks prove what YOU saw,")}
  ${c.dim("not what the camera saw. Clipy never fronts a window/tab for you.")}
  ${c.dim("Target one window or display instead of the whole screen:")}
  sources [--json]                  List capturable displays + windows (ids for --window/--display).
                                    --json gives each entry a "source" {kind,id,title}
                                    matching what session start/record report, so you
                                    can compare pick-vs-camera directly
    --window "<title|app|id>"       Record that window by itself (e.g. --window Chrome):
                                    windows on top of it stay out, and it follows moves,
                                    only when --json says windowCapture "window" (Linux:
                                    covered parts are black without a compositor).
                                    "area" (an older Clipy Mac app, or ffmpeg < 5.1)
                                    records whatever is on top
    --display <id>                  Record a specific display
    --x-display :N                  Linux: the X display to record (default $DISPLAY)
    --virtual-display               Linux: start a private X display (--width/--height,
                                    default 1280x720) and record it. Launch apps there
                                    with DISPLAY=:N; session run sets it for the command.
                                    The user's screen, cursor and keyboard are untouched.
    --mic                           Opt IN to microphone capture (default: mic OFF —
                                    an agent recording for you is not the same consent
                                    as you clicking Record, so we never take the room)
    --no-system-audio               Opt OUT of system audio (default: system audio ON)
  session start --url <app> [--max <sec>] [--title <t>] [--type <kind>] [--expose-cdp]
                                    Start recording in a background daemon and
                                    return immediately (auto-stops + uploads at
                                    --max, default ${SESSION_DEFAULT_MAX_SEC}s, cap ${SESSION_HARD_CAP_SEC}s). --type sets
                                    the recording kind (see record). --expose-cdp
                                    opens a CDP endpoint so your tools can drive the
                                    page as it records (off by default; any local
                                    process could attach — CLIPY_DISABLE_CDP=1 forces off).
                                    Accepts the same auth flags as record
                                    (--storage-state/--cookie/--local-storage/--init-script)
                                    and --json (returns cdpUrl/cdpHttpUrl).
                                    Browser evidence (console, failed requests,
                                    GraphQL errors, WebSockets) is attached:
                                    --diagnostics off|errors|all (default errors);
                                    --network-detail also keeps headers and bodies
                                    (cookies/authorization never leave the machine).
                                    --source chrome-for-clipy records ONE TAB (with
                                    tab audio) inside the persistent Chrome for
                                    Clipy instance (started automatically; sign in
                                    once with clipy chrome start). CDP is always
                                    published there, so drivers attach to the same
                                    browser being recorded. --source chrome-extension
                                    records the same way through the Clipy extension
                                    installed there (marks become its transcript); run
                                    clipy chrome setup once first
  session run [start flags] -- <command …>
                                    Start a session, run the command (inherited
                                    stdio), then GUARANTEE cleanup: exit 0 uploads,
                                    any non-zero exit or signal discards and
                                    propagates the code. Sets CLIPY_SESSION=1 (+
                                    CLIPY_CDP_URL with --expose-cdp; with
                                    --source chrome-extension also
                                    CLIPY_TARGET_ID and CLIPY_PAGE_WS_URL for the
                                    recorded tab). Crash-safe
                                    wrapper for driver scripts: no dead-air uploads.
  mark "<what just happened>"       Drop a live timestamped note; marks become the
                                    recording's transcript. Attach evidence — one
                                    provenance per mark, never pooled:
    --observed "<values>" --verdict pass|fail
                                    DRIVER-ATTESTED: you drove the browser and report
                                    what you saw (works in every session type, incl.
                                    --source mac-screen). Clipy vouches you SAID it,
                                    not that Clipy verified it — put real values here
    --assert-selector <css>         CLIPY-VERIFIED (Clipy-owned page only): assert an
                                    element exists (observed text recorded)
    --assert-text <substr>          require that element's text to contain <substr>
    --assert-url <glob>             assert the page URL matches (**/* wildcards)
    --fail-mode warn|abort          warn (default) annotates ASSERT ✗; abort
                                    discards the whole session on a failed assertion
    --at <sec> | --ago <sec>        backdate the mark (absolute / N seconds ago)
  chapter "<label>"                 Split the recording into BEFORE/AFTER sections
                                    (demo base → chapter "AFTER" → demo the fix)
  session stop                      Finish: close browser, upload, print link
  session abort                     Discard the session — nothing is uploaded
  session status                    Show the active session's state

${c.bold("LOCAL")} ${c.dim("(--local: no Clipy account, nothing uploaded)")}
  ${c.dim("Add --local to record, session, proof or context import and Clipy builds the")}
  ${c.dim("recording into an AREC folder on this machine instead of uploading it: video,")}
  ${c.dim("transcript, key moments with a screenshot each, and recording.arec for your AI")}
  ${c.dim("agent (Claude Code, Codex, Cursor and others). The last line printed is the")}
  ${c.dim("absolute path of recording.arec; --json prints one object with it.")}
  ${c.dim("Where data goes: with no provider, or a model or transcription running on this")}
  ${c.dim("machine (Ollama, LM Studio, the downloadable speech models), nothing leaves it.")}
  ${c.dim("With a model provider, the transcript text, click labels and a bounded sample")}
  ${c.dim("of pointer and key events go to it. With a transcription key, the audio goes")}
  ${c.dim("to that provider. The video and screenshots never leave this machine.")}
  record --local [--max <sec>] [--mic] [--virtual-display] [--display|--window <id>]
                                    Record the screen until Enter, Ctrl-C, SIGTERM or
                                    --max. With no --max and stdin not a terminal, it
                                    also stops when stdin closes. --virtual-display
                                    (Linux) records a private Xvfb display. With
                                    --url: the headless web capture. With --source
                                    screen on Linux: the X11 recorder. With
                                    --source screen (or mac-screen) on macOS:
                                    Clipy Local, the open-source Mac app, records
                                    for --for seconds (default 15)
  session start ... --local         Same session, marks and chapters; stop builds
                                    the AREC (web, --source screen, chrome-for-clipy;
                                    on macOS --source screen drives Clipy Local)
  proof --frame <img>... --local    Proof from screenshots or --video, built locally;
                                    each frame and caption becomes a key moment
  context import <file> --local     Transcribe (unless --transcript), pick moments,
                                    extract frames. URLs keep their transcript-only
                                    bundle and never call Clipy; --sync is refused
    --out <dir>       Output folder (default ~/clipy/recordings/<date-time>/).
                      A folder that holds files is refused; --force replaces
                      the take in it. Checked, with the config, before recording
  sources --local                   Screens and windows the local recorder can use
                                    (add --source mac-screen for Clipy Local's ids)
  local setup [flags]               Choose who picks spoken moments and who transcribes
    --model-provider openrouter|openai|gemini|groq|ollama|lmstudio|custom|none
    --model-key -  --model <name>  --base-url <url>
    --transcribe local-english|local-multilingual|openai|groq|deepgram|assemblyai|elevenlabs|gemini|revai|none
    --transcribe-key -
                      ${c.dim("A key of - is read from stdin. Better still, set")}
                      ${c.dim("CLIPY_MODEL_API_KEY or CLIPY_TRANSCRIBE_API_KEY in your")}
                      ${c.dim("environment; a key typed on the command line can stay in")}
                      ${c.dim("shell history and the process list.")}
  local status [--json]             Config file, provider, transcription, models, capture
  models list | models download <english-fast|multilingual>
                                    On-device speech models (one-time download, about
                                    104 MB and 161 MB)
  speech status | speech install    The engine that runs them (sherpa-onnx-node, about
                                    35 MB). Not installed with the CLI: a take that
                                    needs it asks first. --yes or
                                    CLIPY_INSTALL_SPEECH_ENGINE=1 accepts up front
  ${c.dim("Want a share link anyone can watch, with no signup to watch? clipy upload <file>.")}

${c.bold("AGENTS")}
  setup [claude|codex|cursor|windsurf|opencode] [--with-browser] [--no-plugins]
                                    Wire Clipy into a coding agent in ONE command:
                                    sign in, install the skill, and register the MCP
                                    server in that agent's own config. Detects the
                                    agent it is running inside when you omit the name.
                                    --with-browser also starts Chrome for Clipy (the
                                    agent-owned automation browser) and installs its
                                    launcher on macOS; a browser failure never fails
                                    setup.
                                    For claude, also installs the Clipy plugins
                                    /record, /watch and the Record button from the
                                    Clipy marketplace (--no-plugins skips them).
                                    ${c.dim("Published instructions: clipy.online/agent-setup/prompt.md")}
  agents install <claude|codex|cursor|windsurf|opencode>
                                    Skill only — no MCP, no login prompt beyond the
                                    first-run one. Use ${c.bold("setup")} unless you deliberately
                                    want just the skill file
  agents status | uninstall <t>     Show / remove installed skills
  chrome <setup|start|stop|status|install-app> [--port <n>] [--foreground]
                                    "Chrome for Clipy": a dedicated, persistent
                                    automation browser with CDP exposed, picker-free
                                    tab capture (retitle a tab with the marker), and
                                    background throttling disabled. Sign in once;
                                    the profile persists. setup walks you through
                                    installing the Clipy extension and signing in
                                    there, then waits until it is ready. install-app
                                    saves a named macOS launcher in ~/Applications
  doctor [--json] [--local]         Health check: API key, Mac agent bridge,
                                    Playwright, and install mode, with fix hints.
                                    Also reports local mode (never a failure);
                                    --local checks only local mode, no request to Clipy
  guide --json                      Machine-readable manifest: every command,
                                    flag, env var, and exit code
  playwright-path [--json]          Print the node_modules dir of the Playwright
                                    this CLI resolves, for your own driver scripts:
                                    ${c.dim("NODE_PATH=$(clipy playwright-path) node driver.js")}
  transcript <id> --replace <file> --revision <sha256>
                                    Replace a transcript with agent-authored
                                    JSON ({segments} or {plaintext}); regenerates
                                    the summary ${c.dim("(needs the \"ingest\" permission)")}
  mcp                               Run the Clipy MCP server (wraps: npx -y @clipy/mcp)

${c.bold("GLOBAL FLAGS")}
  --key <key>       API key for this invocation (else CLIPY_API_KEY, else stored login)
  --api-url <url>   API base (else CLIPY_API_URL, default https://clipy.online)
  --json            Machine-readable output. Supported on: list, search, show,
                    transcript, summary, moments, wait, proof, record, session
                    start/stop/status, mark, chapter, setup, agents, doctor,
                    playwright-path
  -v, --version     Print version

${c.bold("EXIT CODES")}
  0 ok · 1 error · 2 usage · 3 artifact not ready (transcript/summary/wait)

  A PARTIAL success exits 0. On ${c.bold("context import")}, a transcript that synced
  with its frames missing is exit 0 with a "warnings" array — the document is in
  your library and readable. Do not treat it as a failure.

  With --json, ${c.bold("every")} outcome is exactly one JSON object on stdout, including
  failures: {"ok":false,"code":"<stable_code>","error":"…","remediation":"…",
  "partial":null}. Branch on "code" (stable), never on the message text.

${c.bold("SETUP")}
  ${c.bold("clipy setup claude")}   one command: sign in, install the skill, register MCP
                       ${c.dim("(also: codex · cursor · windsurf · opencode — or omit to auto-detect)")}

  Reading recordings by hand instead? ${c.bold("clipy login")}, then ${c.bold("clipy list")}.

Write commands — ${c.bold("proof")}, ${c.bold("record")}, ${c.bold("session")}/${c.bold("mark")}, and ${c.bold("transcript --replace")} — need a key
with the "ingest" permission. Everything else is read-only.
`;

async function cmdLogin(
  ctx: Ctx,
  opts: { key?: string; paste?: boolean; noBrowser?: boolean; allowDelete?: boolean },
): Promise<void> {
  const keyFlag = opts.key?.trim() || "";
  // A pasted key, an explicit --paste, or a non-interactive stdout all take the
  // paste path — without a terminal we can't run either interactive flow.
  if (keyFlag || opts.paste || !process.stdout.isTTY) {
    await loginWithPaste(ctx, keyFlag);
    return;
  }
  // --no-browser, SSH sessions, and display-less Linux take the copy-code
  // flow: this machine can't receive the loopback redirect (or can't open a
  // browser at all), so the approval page shows a code to paste back here.
  await loginWithBrowser(
    ctx,
    opts.noBrowser || shouldUseManualLogin(),
    opts.allowDelete ? [...LOGIN_SCOPES, "recordings:delete"] : undefined,
  );
}

/** Browser-approve flow (the default): open clipy.online, approve, store. */
async function loginWithBrowser(ctx: Ctx, manual: boolean, scopes?: string[]): Promise<void> {
  process.stderr.write(
    `${c.dim(manual ? "approve this device from a browser on any machine…" : "opening your browser to approve this device…")}\n`,
  );
  let result: BrowserLoginResult;
  try {
    result = await browserLogin({
      apiUrl: ctx.apiUrl,
      log: (m) => process.stderr.write(`${m}\n`),
      manual,
      scopes,
      promptCode: manual
        ? () => promptVisible("Paste the approval code shown in the browser: ")
        : undefined,
    });
  } catch (e) {
    die(
      `${(e as Error).message}\n` +
        `You can log in with a pasted key instead: ${c.bold("clipy login --key <clipy_sk_live_…>")} ` +
        `(create one at ${ctx.apiUrl}/settings/api-keys).`,
    );
  }
  // Browser-minted keys are stored BEFORE the verify round-trip: the secret
  // was just delivered once and is unrecoverable — a transient network blip
  // on the verify call must not lose it.
  await storeAndVerifyKey(ctx, result.apiKey, { scopes: result.scopes, email: result.email }, { storeFirst: true });
}

/** Paste flow (fallback): take a key from --key or a hidden prompt, store it. */
async function loginWithPaste(ctx: Ctx, keyFlag: string): Promise<void> {
  let key = keyFlag;
  if (!key) {
    key = await promptHidden(`Paste your Clipy API key (from ${ctx.apiUrl}/settings/api-keys): `);
  }
  if (!key.startsWith("clipy_sk_live_")) {
    die("that doesn't look like a Clipy API key (expected it to start with clipy_sk_live_)");
  }
  // Pasted keys still verify first — the user has the secret in hand, and
  // catching a typo'd/revoked key before storing it is the better failure.
  await storeAndVerifyKey(ctx, key, {}, { storeFirst: false });
}

/** Store a key (0600) + verify it against the API, order per `storeFirst`. */
async function storeAndVerifyKey(
  ctx: Ctx,
  key: string,
  meta: { scopes?: string[]; email?: string },
  opts: { storeFirst: boolean },
): Promise<void> {
  const store = (): void => {
    const cfg = readConfig();
    cfg.apiKey = key;
    if (ctx.apiUrl !== "https://clipy.online") cfg.apiUrl = ctx.apiUrl;
    writeConfig(cfg);
    ctx.apiKey = key;
  };
  if (opts.storeFirst) {
    store();
    try {
      await apiJson({ ...ctx, apiKey: key }, "/api/v1/recordings?limit=1");
    } catch (e) {
      process.stderr.write(
        `${c.yellow("!")} key saved to ${configPath()}, but verifying it failed (${(e as Error).message}).\n` +
          `  Check with: ${c.bold("clipy whoami")}\n`,
      );
      return;
    }
  } else {
    await apiJson({ ...ctx, apiKey: key }, "/api/v1/recordings?limit=1");
    store();
  }
  const bits: string[] = [];
  if (meta.email) bits.push(meta.email);
  if (meta.scopes?.length) bits.push(`scopes: ${meta.scopes.join(", ")}`);
  const detail = bits.length ? ` ${c.dim(`(${bits.join(" · ")})`)}` : "";
  process.stdout.write(`${c.green("✓")} logged in${detail} — key saved to ${c.dim(configPath())}\n`);
}

/** Plain visible readline prompt (for one-time codes the user just copied). */
function promptVisible(question: string): Promise<string> {
  return new Promise((resolvePrompt) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    rl.question(question, (answer) => {
      rl.close();
      resolvePrompt(answer.trim());
    });
  });
}

function promptHidden(question: string): Promise<string> {
  return new Promise((resolvePrompt) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    const anyRl = rl as unknown as { _writeToOutput?: (s: string) => void; output?: NodeJS.WritableStream };
    process.stdout.write(question);
    // Mute echoed input so the key isn't visible / in scrollback.
    anyRl._writeToOutput = () => {};
    rl.question("", (answer) => {
      anyRl._writeToOutput = undefined as unknown as (s: string) => void;
      process.stdout.write("\n");
      rl.close();
      resolvePrompt(answer.trim());
    });
  });
}

function cmdLogout(): void {
  const cfg = readConfig();
  if (!cfg.apiKey) {
    process.stdout.write("no stored key — nothing to do\n");
    return;
  }
  delete cfg.apiKey;
  if (Object.keys(cfg).length === 0) {
    try {
      rmSync(configPath());
    } catch {
      // ignore
    }
  } else {
    writeConfig(cfg);
  }
  process.stdout.write(`${c.green("✓")} stored key removed\n`);
}

async function cmdWhoami(ctx: Ctx): Promise<void> {
  const key = requireKey(ctx);
  const source = process.env.CLIPY_API_KEY === key ? "env CLIPY_API_KEY" : readConfig().apiKey === key ? configPath() : "--key flag";
  await apiJson(ctx, "/api/v1/recordings?limit=1");
  process.stdout.write(
    `${c.green("✓")} key ${c.bold(`${key.slice(0, 22)}…`)} is valid (${c.dim(source)}) against ${ctx.apiUrl}\n`,
  );
}

async function cmdList(ctx: Ctx, opts: { q?: string; n: number; page: number; status?: string; json: boolean }): Promise<void> {
  const params = new URLSearchParams();
  params.set("limit", String(opts.n));
  params.set("page", String(opts.page));
  if (opts.q) params.set("q", opts.q);
  if (opts.status) params.set("status", opts.status);
  const body = await apiJson(ctx, `/api/v1/recordings?${params.toString()}`);
  const recordings = (body.recordings ?? []) as Recording[];
  if (opts.json) {
    printJson(body);
    return;
  }
  printRecordingsTable(recordings);
  const pg = body.pagination as { page?: number; totalPages?: number; total?: number } | undefined;
  if (pg && typeof pg.total === "number" && recordings.length < pg.total) {
    process.stdout.write(
      c.dim(`page ${pg.page ?? opts.page}/${pg.totalPages ?? "?"} of ${pg.total} recordings — use --page/${"-n"} for more\n`),
    );
  }
}

async function cmdMemorySearch(
  ctx: Ctx,
  opts: { query: string; kinds: string[]; limit: number; json: boolean },
): Promise<void> {
  const validKinds = new Set(["recording", "context"]);
  const kinds = opts.kinds.flatMap((value) => value.split(",")).map((value) => value.trim()).filter(Boolean);
  const invalidKinds = kinds.filter((kind) => !validKinds.has(kind));
  if (invalidKinds.length > 0) {
    die(`--kind must be recording or context (unknown: ${invalidKinds.join(", ")})`, 2);
  }

  const params = new URLSearchParams({ q: opts.query, limit: String(opts.limit) });
  if (kinds.length > 0) params.set("kinds", [...new Set(kinds)].join(","));
  const body = await apiJson(ctx, `/api/v1/search?${params.toString()}`);
  if (opts.json) {
    printJson(body);
    return;
  }

  const semantic = body.semantic as { status?: string; reason?: string } | undefined;
  const degraded = Boolean(body.degraded);
  const results = (body.results ?? []) as Array<{
    kind?: string;
    title?: string;
    startMs?: number | null;
    endMs?: number | null;
    resolution?: string;
    snippet?: string;
    url?: string;
  }>;
  const semanticStatus = semantic?.status ?? (degraded ? "unavailable" : "unknown");
  process.stdout.write(
    `${c.dim(`semantic: ${semanticStatus}${degraded ? " (keyword-only fallback)" : ""} · ${results.length} result${results.length === 1 ? "" : "s"}`)}\n`,
  );
  if (results.length === 0) {
    if (degraded) {
      process.stdout.write(
        `${c.yellow("No keyword matches. Semantic search did not run; retry with more literal phrasing before concluding the memory is absent.")}\n`,
      );
    }
    return;
  }

  for (const result of results) {
    const startMs = typeof result.startMs === "number" ? result.startMs : null;
    const endMs = typeof result.endMs === "number" ? result.endMs : null;
    const resolution = result.resolution ?? "unknown";
    const time =
      startMs == null
        ? ""
        : resolution === "window" && endMs != null
          ? ` · ${fmtDuration(Math.floor(startMs / 1000))}–${fmtDuration(Math.floor(endMs / 1000))}`
          : ` · ${fmtDuration(Math.floor(startMs / 1000))}`;
    process.stdout.write(
      `\n${c.cyan(`[${result.kind ?? "result"}]`)} ${c.bold(result.title ?? "Untitled")}${c.dim(`${time} · ${resolution}`)}\n`,
    );
    if (result.snippet) process.stdout.write(`${result.snippet}\n`);
    if (result.url) process.stdout.write(`${c.dim(result.url)}\n`);
  }
}

async function cmdShow(ctx: Ctx, id: string, json: boolean): Promise<void> {
  const pid = encodeURIComponent(normalizeId(id, ctx));
  const body = await apiJson(ctx, `/api/v1/recordings/${pid}`);
  if (json) {
    printJson(body);
    return;
  }
  const r = body.recording as Recording | undefined;
  if (!r) die("unexpected response shape");
  process.stdout.write(`${c.bold(r.name || "Untitled")}\n`);
  if (r.description) process.stdout.write(`${r.description}\n`);
  process.stdout.write("\n");
  const kv: Array<[string, string]> = [
    ["id", c.cyan(r.id)],
    ["status", statusGlyph(r.status)],
    ["duration", fmtDuration(r.durationSeconds)],
    ["source", r.sourcePlatform ?? "—"],
    ["transcript", statusGlyph(r.transcriptStatus)],
    ["summary", statusGlyph(r.summaryStatus)],
    ["created", fmtDate(r.createdAt)],
    ["share", c.cyan(r.webUrl)],
    ["video", r.videoUrl ? c.dim(r.videoUrl) : "—"],
  ];
  const w = Math.max(...kv.map(([k]) => k.length));
  for (const [k, v] of kv) process.stdout.write(`${c.dim(k.padEnd(w))}  ${v}\n`);
}

async function cmdTranscript(
  ctx: Ctx,
  id: string,
  fmt: "text" | "srt" | "vtt" | "json",
  marksOnly = false,
): Promise<void> {
  const pid = encodeURIComponent(normalizeId(id, ctx));
  const body = await apiJson(ctx, `/api/v1/recordings/${pid}/transcript`);
  const status = String(body.status ?? "unknown");
  if (fmt === "json") {
    printJson(body);
    if (status !== "ready") process.exit(3);
    return;
  }
  if (status !== "ready") {
    process.stderr.write(`transcript not ready (status: ${status}). Try ${c.bold(`clipy wait ${normalizeId(id, ctx)}`)}\n`);
    process.exit(3);
  }
  // The ready payload nests under `transcript`; accept top-level too.
  const t = (body.transcript ?? body) as { plaintext?: string; segments?: Segment[] };
  if (fmt === "text") {
    // One entry per line, timestamp-prefixed, chronological — from the same
    // `segments` the --srt/--vtt paths use. An agent-narration transcript is a
    // list of discrete marks/[auto] entries, and concatenating them into one
    // run-on paragraph made it unreadable without piping through sed. Timestamped
    // lines are also how every transcript UI renders speech, so this is the
    // default for both kinds; `--json` still carries the raw `plaintext` for any
    // script that wants the old shape, and a transcript with no segments (or a
    // plaintext-only replacement) falls back to it.
    const segments = (t.segments ?? []) as Segment[];
    if (!segments.length) {
      process.stdout.write(`${String(t.plaintext ?? "")}\n`);
      return;
    }
    const lines = segments
      .map((s) => ({ start: Number(s.start) || 0, text: String(s.text ?? "").trim() }))
      .filter((s) => s.text)
      // --marks-only drops [auto] instrumentation (navigations, console errors),
      // leaving the narration a human actually wrote.
      .filter((s) => !(marksOnly && s.text.startsWith("[auto]")))
      // FLOOR, never round: a transcript timestamp is a seek target, so it must
      // never point past the entry it labels (2.5s must read 0:02, not 0:03).
      .map((s) => `${c.dim(fmtDuration(Math.floor(s.start)).padStart(7))}  ${s.text}`);
    process.stdout.write(lines.length ? `${lines.join("\n")}\n` : "");
    return;
  }
  const segments = (t.segments ?? []) as Segment[];
  if (!segments.length) die("transcript has no segments to export");
  process.stdout.write(fmt === "srt" ? toSrt(segments) : toVtt(segments));
}

async function cmdSummary(ctx: Ctx, id: string, json: boolean): Promise<void> {
  const pid = encodeURIComponent(normalizeId(id, ctx));
  const body = await apiJson(ctx, `/api/v1/recordings/${pid}/summary`);
  const status = String(body.status ?? "unknown");
  if (json) {
    printJson(body);
    if (status !== "ready") process.exit(3);
    return;
  }
  if (status !== "ready") {
    process.stderr.write(`summary not ready (status: ${status}). Try ${c.bold(`clipy wait ${normalizeId(id, ctx)} --for summary`)}\n`);
    process.exit(3);
  }
  const s = body.summary as { tldr?: string; keyPoints?: string[]; actionItems?: string[] } | null;
  if (!s) die("summary missing from response");
  process.stdout.write(`${c.bold("TL;DR")}\n${s.tldr ?? "—"}\n`);
  if (s.keyPoints?.length) {
    process.stdout.write(`\n${c.bold("Key points")}\n`);
    for (const p of s.keyPoints) process.stdout.write(`  • ${p}\n`);
  }
  if (s.actionItems?.length) {
    process.stdout.write(`\n${c.bold("Action items")}\n`);
    for (const a of s.actionItems) process.stdout.write(`  ☐ ${a}\n`);
  }
}

async function cmdMoments(ctx: Ctx, id: string, json: boolean): Promise<void> {
  const pid = encodeURIComponent(normalizeId(id, ctx));
  const body = await apiJson(ctx, `/api/v1/recordings/${pid}/key-moments`);
  if (json) {
    printJson(body);
    return;
  }
  const status = String(body.status ?? "unknown");
  const moments = (body.moments ?? []) as Array<{
    tMs: number;
    timeLabel: string;
    caption: string;
    x: number | null;
    y: number | null;
    frameUrl: string | null;
  }>;
  if (!moments.length) {
    process.stderr.write(`no key moments (status: ${status})\n`);
    process.exit(status === "ready" ? 0 : 3);
  }
  for (const m of moments) {
    const coord = m.x != null && m.y != null ? c.dim(` (click ${(m.x * 100).toFixed(0)}%,${(m.y * 100).toFixed(0)}%)`) : "";
    process.stdout.write(`${c.cyan(m.timeLabel.padStart(7))}  ${m.caption}${coord}\n`);
    if (m.frameUrl) process.stdout.write(`${" ".repeat(9)}${c.dim(m.frameUrl)}\n`);
  }
}

async function cmdContext(ctx: Ctx, id: string): Promise<void> {
  const publicId = normalizeId(id, ctx);
  const pid = encodeURIComponent(publicId);
  const waited = await waitForAgentContext(
    (signal) => api(
      ctx,
      `/api/agent-context/${pid}`,
      "text/markdown, text/plain, application/json",
      signal,
    ),
    {
      timeoutMs: 60_000,
      now: Date.now,
      sleep: (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
    },
  );
  const res = waited.response;
  if (waited.timedOut) {
    process.stderr.write(`${c.yellow("!")} recording is still preparing; returning the latest available context\n`);
  }
  const text = await res.text();
  if (!res.ok) {
    let msg = `Clipy API error ${res.status}`;
    try {
      const j = JSON.parse(text) as Json;
      if (typeof j.error === "string") msg = j.error;
    } catch {
      // not json
    }
    die(msg);
  }
  process.stdout.write(text.endsWith("\n") ? text : `${text}\n`);
  try {
    await ingestPostJson(ctx, `/api/v1/recordings/${pid}/agent-activity`, {
      kind: "read",
      source: "cli",
    });
  } catch (error) {
    // The context endpoint serves public recordings owned by anyone; the read
    // receipt is owner-only, so a 404 just means "not this key's recording" —
    // a normal shared-link read, not a failure worth warning about.
    if ((error as { status?: number }).status !== 404) {
      process.stderr.write(`${c.yellow("!")} agent read receipt failed: ${(error as Error).message}\n`);
    }
  }
}

async function cmdDownload(ctx: Ctx, id: string, outputPath: string | undefined): Promise<void> {
  const pid = normalizeId(id, ctx);
  const body = await apiJson(ctx, `/api/v1/recordings/${encodeURIComponent(pid)}`);
  const rec = body.recording as Recording | undefined;
  if (!rec?.videoUrl) {
    die(`recording ${pid} has no downloadable video yet (status: ${rec?.status ?? "unknown"})`);
  }
  const dest = outputPath ? resolve(outputPath) : join(process.cwd(), `clipy-${pid}.mp4`);
  const target = new URL(rec.videoUrl, ctx.apiUrl);
  if (target.protocol !== "http:" && target.protocol !== "https:") {
    die(`refusing to download non-http(s) URL: ${target.protocol}`);
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 600_000);
  try {
    const res = await fetch(target, { signal: controller.signal });
    if (!res.ok || !res.body) die(`failed to download video (HTTP ${res.status})`);
    const total = Number(res.headers.get("content-length") || 0);
    let done = 0;
    const progress = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        done += chunk.length;
        if (process.stderr.isTTY && total > 0) {
          process.stderr.write(`\r${c.dim(`downloading… ${Math.round((done / total) * 100)}% (${fmtBytes(done)}/${fmtBytes(total)})`)}`);
        }
        cb(null, chunk);
      },
    });
    await pipeline(
      Readable.fromWeb(res.body as Parameters<typeof Readable.fromWeb>[0]),
      progress,
      createWriteStream(dest),
    );
    if (process.stderr.isTTY && total > 0) process.stderr.write("\r\x1b[2K");
  } finally {
    clearTimeout(timer);
  }
  const bytes = statSync(dest).size;
  process.stdout.write(`${c.green("✓")} saved ${c.bold(dest)} (${fmtBytes(bytes)})\n`);
}

function fmtBytes(n: number): string {
  if (n >= 1_073_741_824) return `${(n / 1_073_741_824).toFixed(1)} GB`;
  if (n >= 1_048_576) return `${(n / 1_048_576).toFixed(1)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${n} B`;
}

async function cmdOpen(ctx: Ctx, id: string): Promise<void> {
  const pid = normalizeId(id, ctx);
  const url = `${ctx.apiUrl}/video/${pid}`;
  openUrl(url);
  process.stdout.write(`${c.green("✓")} opening ${c.cyan(url)}\n`);
}

async function cmdWait(
  ctx: Ctx,
  id: string,
  need: "transcript" | "summary" | "both",
  timeoutSec: number,
  json: boolean,
): Promise<void> {
  const pid = encodeURIComponent(normalizeId(id, ctx));
  const deadline = Date.now() + timeoutSec * 1000;
  const terminal = new Set(["ready", "failed", "none"]);
  const spin = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
  let tick = 0;
  for (;;) {
    const transcript = await apiJson(ctx, `/api/v1/recordings/${pid}/transcript`);
    const tStatus = String(transcript.status);
    let summary: Json | null = null;
    let sStatus = "skipped";
    if (need !== "transcript") {
      summary = await apiJson(ctx, `/api/v1/recordings/${pid}/summary`);
      sStatus = String(summary.status);
    }
    const transcriptDone = need === "summary" || terminal.has(tStatus);
    const summaryDone = need === "transcript" || terminal.has(sStatus);
    if (transcriptDone && summaryDone) {
      if (process.stderr.isTTY) process.stderr.write("\r\x1b[2K");
      if (json) {
        printJson({ id: normalizeId(id, ctx), transcript, ...(summary ? { summary } : {}) });
      } else {
        process.stdout.write(
          `transcript: ${statusGlyph(tStatus)}${need !== "transcript" ? `  summary: ${statusGlyph(sStatus)}` : ""}\n`,
        );
      }
      const failed = tStatus === "failed" || (need !== "transcript" && sStatus === "failed");
      process.exit(failed ? 1 : 0);
    }
    if (Date.now() >= deadline) {
      if (process.stderr.isTTY) process.stderr.write("\r\x1b[2K");
      process.stderr.write(`timed out after ${timeoutSec}s (transcript: ${tStatus}${need !== "transcript" ? `, summary: ${sStatus}` : ""})\n`);
      process.exit(3);
    }
    if (process.stderr.isTTY) {
      process.stderr.write(`\r${c.yellow(spin[tick++ % spin.length])} waiting… transcript: ${tStatus}${need !== "transcript" ? `, summary: ${sStatus}` : ""} `);
    }
    await new Promise((r) => setTimeout(r, 3000));
  }
}

function cmdMcp(): void {
  // `clipy mcp` IS the MCP server: it wraps `npx -y @clipy/mcp` with inherited
  // stdio, so MCP clients can be configured with `clipy mcp` directly.
  const npx = process.platform === "win32" ? "npx.cmd" : "npx";
  const child = spawn(npx, ["-y", "@clipy/mcp"], { stdio: "inherit" });
  child.on("exit", (code) => process.exit(code ?? 0));
  child.on("error", (e) => die(`failed to launch @clipy/mcp via npx: ${e.message}`));
}

// ---------------------------------------------------------------------------
// doctor — one-shot environment health check. Every dead end an agent hits
// (missing key, dead bridge, unresolvable Playwright, wrong install shape) is
// a PASS/FAIL line here with a fix hint, so a stuck agent can self-diagnose in
// one call instead of guessing. Read-only; --json for programmatic triage.
// ---------------------------------------------------------------------------

type CheckStatus = "pass" | "warn" | "fail" | "info" | "skip";

interface DoctorCheck {
  name: string;
  status: CheckStatus;
  detail: string;
  hint?: string;
  data?: Json;
}

/** Non-dying key probe for doctor — reuses the whoami round-trip endpoint but
 *  returns structured results (die() would exit before other checks run) and
 *  distinguishes offline from rejected so we can degrade gracefully. */
async function probeApiKey(
  ctx: Ctx,
): Promise<{ ok: boolean; offline: boolean; status: number; message: string }> {
  if (!ctx.apiKey) return { ok: false, offline: false, status: 0, message: "no key" };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(`${ctx.apiUrl}/api/v1/recordings?limit=1`, {
      headers: {
        Authorization: `Bearer ${ctx.apiKey}`,
        Accept: "application/json",
        "User-Agent": `clipy-cli/${VERSION}`,
      },
      signal: controller.signal,
    });
    if (res.ok) return { ok: true, offline: false, status: res.status, message: "ok" };
    let message = `HTTP ${res.status}`;
    try {
      const body = (await res.json()) as Json;
      if (typeof body.error === "string") message = body.error;
    } catch {
      // keep the HTTP status message
    }
    return { ok: false, offline: false, status: res.status, message };
  } catch (e) {
    const message = (e as Error).name === "AbortError" ? "request timed out" : (e as Error).message;
    return { ok: false, offline: true, status: 0, message };
  } finally {
    clearTimeout(timer);
  }
}

async function doctorAuthCheck(ctx: Ctx): Promise<DoctorCheck> {
  if (!ctx.apiKey) {
    return {
      name: "auth",
      status: "fail",
      detail: "no API key configured",
      hint: "run `clipy login` (or set CLIPY_API_KEY)",
      data: { hasKey: false },
    };
  }
  const source =
    process.env.CLIPY_API_KEY === ctx.apiKey
      ? "env CLIPY_API_KEY"
      : readConfig().apiKey === ctx.apiKey
        ? configPath()
        : "--key flag";
  const masked = `${ctx.apiKey.slice(0, 18)}…`;
  const probe = await probeApiKey(ctx);
  const data: Json = { hasKey: true, keySource: source, apiUrl: ctx.apiUrl };
  if (probe.ok) {
    return { name: "auth", status: "pass", detail: `key ${masked} valid (${source}) against ${ctx.apiUrl}`, data };
  }
  if (probe.offline) {
    return {
      name: "auth",
      status: "warn",
      detail: `key ${masked} present (${source}) but ${ctx.apiUrl} is unreachable: ${probe.message}`,
      hint: "check your connection — the key could not be verified",
      data: { ...data, offline: true },
    };
  }
  const hint =
    probe.status === 401
      ? "the key is invalid or revoked — run `clipy login`"
      : probe.status === 403
        ? `the key lacks a required scope — mint one at ${ctx.apiUrl}/settings/api-keys`
        : "check the key and --api-url";
  return {
    name: "auth",
    status: "fail",
    detail: `key ${masked} (${source}) rejected by ${ctx.apiUrl}: ${probe.message}`,
    hint,
    data: { ...data, status: probe.status },
  };
}

function fmtAge(ms: number): string {
  const sec = Math.max(0, Math.round(ms / 1000));
  if (sec < 90) return `${sec}s`;
  if (sec < 5400) return `${Math.round(sec / 60)}m`;
  return `${Math.round(sec / 3600)}h`;
}

/** The bridge produces several PASS/FAIL lines: the discovery FILE (validity +
 *  version), its MTIME freshness, the SOCKET's openability, and a live
 *  HANDSHAKE that confirms the running app answers and its version matches the
 *  file (catching the "stale artifact from an app that predates the bridge"
 *  case a pid check alone misses). */
async function doctorBridgeChecks(): Promise<DoctorCheck[]> {
  const b = inspectBridge();
  const fileData: Json = {
    path: b.path,
    exists: b.exists,
    appVersion: b.appVersion,
    pid: b.pid,
    pidAlive: b.pidAlive,
    minAppVersion: MIN_BRIDGE_APP_VERSION,
    mtimeMs: b.mtimeMs,
  };

  if (!b.applicable) {
    return [{ name: "bridge", status: "skip", detail: `n/a — ${b.detail}`, data: fileData }];
  }
  if (!b.exists) {
    return [
      {
        name: "bridge",
        status: "warn",
        detail: `${b.detail} (${b.path})`,
        hint: "only needed for --source mac-screen; open the Clipy app, or install/update it at https://clipy.online/download",
        data: fileData,
      },
    ];
  }

  const out: DoctorCheck[] = [];

  // 1) discovery file validity + version
  if (b.healthy) {
    out.push({ name: "bridge", status: "pass", detail: `${b.detail} at ${b.path}`, data: fileData });
  } else {
    const predate =
      (b.pidAlive === false && bridgeAppOutdated(b.appVersion)) || b.versionOk === false;
    const hint = predate
      ? `your installed Clipy app likely predates the agent bridge (needs v${MIN_BRIDGE_APP_VERSION}+) — update via https://clipy.online/download`
      : b.pidAlive === false
        ? "open the Clipy app (its previous process quit)"
        : "restart the Clipy app";
    out.push({ name: "bridge", status: "fail", detail: `${b.detail} (${b.path})`, hint, data: fileData });
  }

  // 2) mtime freshness (the app rewrites the file every launch on 0.1.41+)
  if (b.mtimeMs != null) {
    const age = fmtAge(Date.now() - b.mtimeMs);
    const staleShaped = b.pidAlive === false;
    out.push({
      name: "bridge mtime",
      status: staleShaped ? "warn" : "info",
      detail: staleShaped
        ? `discovery file last written ${age} ago but its pid is dead — stale artifact`
        : `discovery file written ${age} ago`,
      ...(staleShaped
        ? { hint: `a fresh Clipy launch should rewrite it; if it doesn't, the app predates the bridge (needs v${MIN_BRIDGE_APP_VERSION}+)` }
        : {}),
      data: { mtimeMs: b.mtimeMs },
    });
  }

  // 3) + 4) socket openability + live handshake (only when the file is complete)
  if (b.complete && b.socketPath) {
    const openable = await probeSocketOpenable(b.socketPath);
    out.push({
      name: "bridge socket",
      status: openable ? "pass" : "fail",
      detail: openable ? `socket openable at ${b.socketPath}` : `socket not answering at ${b.socketPath}`,
      ...(openable ? {} : { hint: "stale bridge artifact — restart the Clipy app" }),
      data: { socketPath: b.socketPath, openable },
    });
    if (openable) {
      const info = bridgeInfoFromFile();
      if (info) {
        const hs = await probeBridgeHandshake(info);
        if (hs.ok) {
          const match = !hs.appVersion || !b.appVersion || hs.appVersion === b.appVersion;
          out.push({
            name: "bridge handshake",
            status: match ? "pass" : "fail",
            detail: match
              ? `app answered "status" (v${hs.appVersion ?? "?"})`
              : `discovery file says v${b.appVersion} but the running app reports v${hs.appVersion} — stale bridge artifact`,
            ...(match ? {} : { hint: "restart the Clipy app so it rewrites the discovery file" }),
            data: { fileAppVersion: b.appVersion, liveAppVersion: hs.appVersion ?? null },
          });
        } else {
          out.push({
            name: "bridge handshake",
            status: "fail",
            detail: `no answer to a "status" handshake: ${hs.error}`,
            hint: bridgeAppOutdated(b.appVersion)
              ? `your installed Clipy app likely predates the agent bridge (needs v${MIN_BRIDGE_APP_VERSION}+) — update via https://clipy.online/download`
              : "stale bridge artifact — restart the Clipy app",
          });
        }
      }
    }
  }
  return out;
}

async function doctorPlaywrightCheck(): Promise<DoctorCheck> {
  const res = await resolvePlaywright();
  if (res.ok) {
    // "PASS" here only means Clipy can load Playwright — NOT that the user's own
    // --expose-cdp driver script will, since it resolves from a different cwd.
    // Report where we found it, and always hand back the NODE_PATH escape hatch.
    const nodeModulesDir = res.path ? nodeModulesDirOf(res.path) : null;
    return {
      name: "playwright",
      status: "pass",
      detail: `resolved via ${res.source}${res.path ? ` (${res.path})` : ""}`,
      hint:
        "your own scripts (e.g. --expose-cdp drivers) resolve Playwright independently — from another directory `require('playwright')` can fail; run them with NODE_PATH=$(clipy playwright-path) or install Playwright there",
      data: { source: res.source, path: res.path ?? null, nodeModulesDir },
    };
  }
  const { mode } = detectInstallMode();
  return {
    name: "playwright",
    status: "fail",
    detail: `${res.error} — record/session cannot launch a browser`,
    hint: playwrightInstallHint(mode),
    data: { installMode: mode },
  };
}

/** Chrome for Clipy (`--source chrome-for-clipy` / `chrome-extension`) needs a
 *  Chrome binary AND host tools that can prove a CDP listener is ours. Both
 *  used to fail only at record time, the second as a misleading "not owned".
 *  Optional for everyone else, so a gap is a warning, never a failure. */
function doctorChromeCheck(): DoctorCheck {
  const sources = "--source chrome-for-clipy / chrome-extension";
  const binary = resolveChromeBinary(process.env, process.platform, homedir());
  if (!binary) {
    const override = process.env.CLIPY_CHROME_BINARY?.trim();
    return {
      name: "chrome",
      status: "warn",
      detail: override
        ? `CLIPY_CHROME_BINARY points at a missing file (${override}); ${sources} unavailable`
        : `Google Chrome not found; ${sources} unavailable`,
      hint: "install Google Chrome, or set CLIPY_CHROME_BINARY to its executable",
      data: { binary: null },
    };
  }
  const probe = chromeOwnershipProbeStatus();
  if (!probe.ok) {
    return {
      name: "chrome",
      status: "warn",
      detail: `found ${binary}, but ${probe.error}; ${sources} cannot start`,
      hint: process.platform === "win32"
        ? "Chrome for Clipy needs netstat and Windows PowerShell (Get-CimInstance) from System32"
        : "Chrome for Clipy needs lsof and ps on PATH",
      data: { binary, ownershipProbe: false },
    };
  }
  return { name: "chrome", status: "pass", detail: `Chrome for Clipy can run (${binary})`, data: { binary, ownershipProbe: true } };
}

// --- context prerequisites -------------------------------------------------
// `clipy context import` needs yt-dlp (YouTube resolution) and ffmpeg/ffprobe
// (probing + frame extraction), and both fail LATE — after the user has already
// been told an import is running. Doctor probes them up front so an agent can
// see the missing piece before it hits ytdlp_missing / ffmpeg_missing. These
// probes deliberately do NOT auto-install: doctor is read-only, and a health
// check that silently downloads a binary is a health check nobody can trust.

/** Locate a context tool without installing it: Clipy's managed bin dir first
 *  (where the auto-installer puts it), then PATH. */
function findContextTool(names: readonly string[]): { path: string; source: "managed" | "path" } | null {
  const managedDir = join(homedir(), ".clipy", "bin");
  for (const name of names) {
    const candidate = join(managedDir, name);
    if (existsSync(candidate)) return { path: candidate, source: "managed" };
  }
  const sep = process.platform === "win32" ? ";" : ":";
  for (const dir of (process.env.PATH ?? "").split(sep)) {
    if (!dir) continue;
    for (const name of names) {
      const candidate = join(dir, name);
      if (existsSync(candidate)) return { path: candidate, source: "path" };
    }
  }
  return null;
}

/** Run `<bin> <args>` and capture stdout, with a short timeout. Never throws. */
function probeToolOutput(bin: string, args: string[], timeoutMs = 8000): Promise<string | null> {
  return new Promise((resolveOut) => {
    let out = "";
    let settled = false;
    const finish = (value: string | null) => {
      if (settled) return;
      settled = true;
      resolveOut(value);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"] });
    } catch {
      finish(null);
      return;
    }
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(null);
    }, timeoutMs);
    child.stdout?.on("data", (d) => {
      out += String(d);
    });
    child.stderr?.on("data", (d) => {
      out += String(d);
    });
    child.on("error", () => {
      clearTimeout(timer);
      finish(null);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      finish(code === 0 ? out : out || null);
    });
  });
}

async function doctorYtDlpCheck(): Promise<DoctorCheck> {
  const names = process.platform === "win32" ? ["yt-dlp.exe"] : ["yt-dlp", "yt-dlp_macos"];
  const found = findContextTool(names);
  if (!found) {
    return {
      name: "yt-dlp",
      status: "warn",
      // Deliberately narrow: a Loom import compiles its transcript over plain
      // HTTPS and needs this binary only if the server later asks for frames,
      // so this must not read as "context import is unavailable".
      detail: "not installed, so `clipy context import <youtube-url>` cannot resolve YouTube yet (a Loom import still works; yt-dlp is only needed there for frames)",
      hint: "Clipy auto-installs it into ~/.clipy/bin on first use; to pre-install run `brew install yt-dlp` (macOS), `pipx install yt-dlp`, or `python3 -m pip install -U yt-dlp`",
      data: { present: false, path: null, version: null },
    };
  }
  const raw = await probeToolOutput(found.path, ["--version"]);
  const version = raw?.trim().split(/\s+/)[0] ?? null;
  return {
    name: "yt-dlp",
    status: version ? "pass" : "warn",
    detail: version
      ? `${version} at ${found.path} (${found.source === "managed" ? "Clipy-managed" : "on PATH"})`
      : `found at ${found.path} but it did not answer --version`,
    ...(version
      ? {}
      : { hint: "the binary may be corrupt or blocked — delete it and let Clipy reinstall, or reinstall it yourself" }),
    data: { present: true, path: found.path, source: found.source, version },
  };
}

async function doctorFfmpegChecks(): Promise<DoctorCheck[]> {
  const out: DoctorCheck[] = [];
  const exe = (n: string) => (process.platform === "win32" ? `${n}.exe` : n);
  const hint =
    process.platform === "darwin"
      ? "brew install ffmpeg"
      : process.platform === "win32"
        ? "winget install Gyan.FFmpeg"
        : "sudo apt install ffmpeg";

  const ffmpeg = findContextTool([exe("ffmpeg")]);
  const ffprobe = findContextTool([exe("ffprobe")]);
  if (!ffmpeg || !ffprobe) {
    const missing = [!ffmpeg ? "ffmpeg" : null, !ffprobe ? "ffprobe" : null].filter(Boolean).join(" + ");
    out.push({
      name: "ffmpeg",
      status: "warn",
      detail: `${missing} not found — context imports can produce a transcript but NOT frames`,
      hint,
      data: { ffmpeg: ffmpeg?.path ?? null, ffprobe: ffprobe?.path ?? null },
    });
    return out;
  }
  const raw = await probeToolOutput(ffmpeg.path, ["-version"]);
  const version = raw?.match(/ffmpeg version (\S+)/)?.[1] ?? null;
  out.push({
    name: "ffmpeg",
    status: "pass",
    detail: `${version ?? "present"} at ${ffmpeg.path} (ffprobe at ${ffprobe.path})`,
    data: { ffmpeg: ffmpeg.path, ffprobe: ffprobe.path, version },
  });

  // Frames prefer WebP but fall back to JPEG, so a missing libwebp is INFO, not
  // a failure — reported anyway so nobody reads "image/jpeg" in a manifest and
  // wonders whether something went wrong.
  const webp = await supportsWebp(ffmpeg.path);
  out.push({
    name: "ffmpeg webp",
    status: webp ? "pass" : "info",
    detail: webp
      ? "libwebp encoder available — frames extract as WebP"
      : "no libwebp encoder in this build — frames extract as JPEG instead (slightly larger, same content)",
    ...(webp ? {} : { hint: `harmless; for WebP frames install a build with libwebp (${hint})` }),
    data: { webp, frameFormat: webp ? "webp" : "jpeg" },
  });
  return out;
}

/** API reachability, independent of whether a key exists — `auth` can only
 *  report "unreachable" when there is a key to send. */
async function doctorApiCheck(ctx: Ctx): Promise<DoctorCheck> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  const started = Date.now();
  try {
    const res = await fetch(`${ctx.apiUrl}/api/health`, {
      headers: { Accept: "application/json", "User-Agent": `clipy-cli/${VERSION}` },
      signal: controller.signal,
    });
    const ms = Date.now() - started;
    return {
      name: "api",
      status: res.ok ? "pass" : "warn",
      detail: res.ok
        ? `${ctx.apiUrl} reachable (${ms}ms)`
        : `${ctx.apiUrl} answered HTTP ${res.status}`,
      ...(res.ok ? {} : { hint: "the service may be degraded — --sync imports and all read commands will fail until it recovers" }),
      data: { apiUrl: ctx.apiUrl, status: res.status, latencyMs: ms },
    };
  } catch (e) {
    const message = (e as Error).name === "AbortError" ? "request timed out" : (e as Error).message;
    return {
      name: "api",
      status: "fail",
      detail: `${ctx.apiUrl} unreachable: ${message}`,
      hint: "check your connection or CLIPY_API_URL — local (non --sync) context imports still work and stay readable with `clipy context read`",
      data: { apiUrl: ctx.apiUrl, reachable: false },
    };
  } finally {
    clearTimeout(timer);
  }
}

function doctorInstallCheck(): DoctorCheck {
  const { mode, argv1 } = detectInstallMode();
  const label: Record<InstallMode, string> = {
    npx: "npx cache (isolated)",
    global: "global install",
    local: "project-local install",
    unknown: "unknown (running from source?)",
  };
  const hint =
    mode === "npx"
      ? "for repeated use, `npm i -g @clipy/cli` — a global install can load a global Playwright; the npx cache can't"
      : undefined;
  return {
    name: "install",
    status: "info",
    detail: `${label[mode]} — ${argv1 || "?"}`,
    hint,
    data: { mode, argv1 },
  };
}

function doctorGlyph(status: CheckStatus): string {
  switch (status) {
    case "pass":
      return c.green("PASS");
    case "warn":
      return c.yellow("WARN");
    case "fail":
      return c.red("FAIL");
    case "skip":
      return c.dim("SKIP");
    default:
      return c.dim("INFO");
  }
}

/**
 * `--source screen` on Linux: what this machine can record. Display capture
 * needs ffmpeg with x11grab; window capture also needs x11-utils (and
 * FFmpeg 5.1+ to capture by id); a private screen needs Xvfb. Warnings, never
 * failures: an agent on a box without them still has web and proof paths.
 */
function doctorLinuxScreenChecks(): DoctorCheck[] {
  if (process.platform !== "linux") return [];
  const caps = ffmpegCaps(realRunner);
  const has = (cmd: string) => realRunner("sh", ["-c", `command -v ${cmd}`], process.env).status === 0;
  const data: Json = {
    ffmpeg: caps.available,
    x11grab: caps.x11grab,
    windowIdCapture: caps.windowId,
    encoder: caps.encoder,
    display: process.env.DISPLAY ?? null,
    wayland: isWaylandSession(process.env),
    xwininfo: has("xwininfo"),
    xprop: has("xprop"),
    xvfb: has("Xvfb"),
    compositor: has("picom") || has("xcompmgr"),
  };
  const out: DoctorCheck[] = [];
  if (!caps.available || !caps.x11grab || !caps.encoder) {
    out.push({
      name: "screen",
      status: "warn",
      detail: `cannot record the screen: ${describeCaps(caps)}`,
      hint: "only needed for --source screen; install ffmpeg with x11grab and libx264 (Debian/Ubuntu: sudo apt install ffmpeg)",
      data,
    });
    return out;
  }
  const where = process.env.DISPLAY
    ? isWaylandSession(process.env)
      ? `Wayland session (the real screen needs the desktop's consent; use --virtual-display or --x-display)`
      : `X display ${process.env.DISPLAY}`
    : "no DISPLAY (use --virtual-display or --x-display :N)";
  out.push({ name: "screen", status: "pass", detail: `${describeCaps(caps)} · ${where}`, data });
  if (!data.xwininfo || !data.xprop) {
    out.push({
      name: "screen windows",
      status: "warn",
      detail: "cannot list windows, so --window is unavailable",
      hint: "install x11-utils (Debian/Ubuntu: sudo apt install x11-utils)",
    });
  }
  if (!data.xvfb) {
    out.push({
      name: "virtual display",
      status: "warn",
      detail: "Xvfb not found, so --virtual-display is unavailable",
      hint: "install xvfb (Debian/Ubuntu: sudo apt install xvfb); add picom or xcompmgr so covered windows record in full",
    });
  } else if (!data.compositor) {
    out.push({
      name: "virtual display",
      status: "pass",
      detail: "Xvfb available (no compositor: a covered window records black where it is covered)",
      hint: "install picom or xcompmgr for full window captures on a virtual display",
    });
  }
  return out;
}

/**
 * Local mode (--local) in doctor: what it would use and whether it can run.
 * Informational until the user has a local config file; even then a missing
 * piece is a warning, never a failure, because local mode is optional.
 */
async function doctorLocalChecks(): Promise<DoctorCheck[]> {
  let checks: LocalCheck[];
  try {
    const { mod, env } = await localMode();
    checks = await mod.localChecks(env);
  } catch (error) {
    return [{ name: "local mode", status: "info", detail: `unavailable: ${(error as Error).message}` }];
  }
  const configured = checks.some((chk) => chk.name === "local config" && (chk.data as { exists?: boolean } | undefined)?.exists);
  return checks.map((chk) => ({
    name: chk.name,
    status: chk.status === "pass" ? "pass" : chk.status === "warn" && configured ? "warn" : "info",
    detail: chk.detail,
    ...(chk.hint ? { hint: chk.hint } : {}),
    ...(chk.data ? { data: chk.data as Json } : {}),
  }));
}

async function cmdDoctor(ctx: Ctx, json: boolean, localOnly = false): Promise<void> {
  // --local: only what local mode uses. No API or sign-in check, so doctor
  // makes no request to Clipy.
  const checks: DoctorCheck[] = localOnly
    ? await doctorLocalChecks()
    : [
        await doctorApiCheck(ctx),
        await doctorAuthCheck(ctx),
        ...(await doctorBridgeChecks()),
        await doctorPlaywrightCheck(),
        doctorChromeCheck(),
        await doctorYtDlpCheck(),
        ...(await doctorFfmpegChecks()),
        ...doctorLinuxScreenChecks(),
        doctorInstallCheck(),
        ...(await doctorLocalChecks()),
      ];
  const failed = checks.filter((chk) => chk.status === "fail").length;

  if (json) {
    printJson({
      version: VERSION,
      ...(localOnly ? { local: true } : { apiUrl: ctx.apiUrl }),
      ok: failed === 0,
      checks: checks.map((chk) => ({
        name: chk.name,
        status: chk.status,
        detail: chk.detail,
        ...(chk.hint ? { hint: chk.hint } : {}),
        ...(chk.data ? { data: chk.data } : {}),
      })),
    });
    if (failed > 0) process.exitCode = 1;
    return;
  }

  process.stdout.write(
    localOnly
      ? `${c.bold("clipy doctor --local")} ${c.dim(`· v${VERSION} · no request to Clipy`)}\n\n`
      : `${c.bold("clipy doctor")} ${c.dim(`· v${VERSION} · ${ctx.apiUrl}`)}\n\n`,
  );
  let localHeader = false;
  for (const chk of checks) {
    if (!localHeader && chk.name.startsWith("local ")) {
      localHeader = true;
      process.stdout.write(`\n${c.bold("Local mode")} ${c.dim("(--local: no account, nothing uploaded; never a failure)")}\n`);
    }
    // Pad to the longest check name ("bridge handshake") so details align.
    process.stdout.write(`${doctorGlyph(chk.status)}  ${chk.name.padEnd(16)}  ${chk.detail}\n`);
    if (chk.hint) process.stdout.write(`      ${c.dim(`↳ ${chk.hint}`)}\n`);
  }
  process.stdout.write("\n");
  if (failed === 0) {
    process.stdout.write(`${c.green("✓")} no failures\n`);
  } else {
    process.stdout.write(
      `${c.red(`✗ ${failed} check${failed === 1 ? "" : "s"} failed`)} — see the hints above.\n`,
    );
    process.exitCode = 1;
  }
}

// ---------------------------------------------------------------------------
// Ingest write plumbing. `record`, session mode, and `proof` all stream media
// through the same raw-upload contract. Needs an API key with `ingest` scope.
// ---------------------------------------------------------------------------

/**
 * POST JSON to an ingest endpoint with the API key. Retries transient failures
 * (network error / 429 / 5xx) and THROWS on hard errors so the caller's
 * try/finally can run its abort + cleanup (die() would process.exit and skip
 * them). Auth/scope errors get a helpful message.
 */
async function ingestPostJson(ctx: Ctx, path: string, payload: unknown): Promise<Json> {
  const key = requireKey(ctx);
  for (let attempt = 1; attempt <= 4; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    let res: Response;
    try {
      res = await fetch(`${ctx.apiUrl}${path}`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${key}`,
          "Content-Type": "application/json",
          Accept: "application/json",
          "User-Agent": `clipy-cli/${VERSION}`,
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
    } catch (e) {
      if (attempt < 4) {
        await new Promise((r) => setTimeout(r, attempt * 1000));
        continue;
      }
      throw new Error(
        (e as Error).name === "AbortError" ? `request timed out (${path})` : (e as Error).message,
      );
    } finally {
      clearTimeout(timer);
    }
    if ((res.status === 429 || res.status >= 500) && attempt < 4) {
      await new Promise((r) => setTimeout(r, attempt * 1000));
      continue;
    }
    const text = await res.text();
    let body: Json = {};
    try {
      body = text ? (JSON.parse(text) as Json) : {};
    } catch {
      body = { raw: text };
    }
    if (!res.ok) {
      const msg = (typeof body.error === "string" && body.error) || `Clipy API error ${res.status}`;
      const code = typeof body.code === "string" ? body.code : undefined;
      if (res.status === 401) {
        throw ingestError(`${msg}. Run \`clipy login\` with an ingest-scoped key.`, res.status, code);
      }
      if (res.status === 403) {
        throw ingestError(
          `${msg}\nYour API key needs the "ingest" permission. Mint one at ` +
            `${ctx.apiUrl}/settings/api-keys (check "Record & upload").`,
          res.status,
          code,
        );
      }
      throw ingestError(msg, res.status, code);
    }
    return body;
  }
  throw new Error(`request failed after retries (${path})`);
}

// Error with the HTTP status attached so callers can branch on it (e.g. the
// best-effort read receipt treats owner-scope 404 as "not mine", not a failure).
function ingestError(message: string, status: number, code?: string): Error & { status: number; code?: string } {
  return Object.assign(new Error(message), { status, ...(code ? { code } : {}) });
}

/**
 * Whether a failed /complete may have committed unseen: no HTTP response at
 * all (network error, timeout), or a 502/504 from the gateway in front of the
 * app. Every answer the route itself gives (503 access_mode_pending, a 500
 * that marked the recording failed) is explicit and never a success.
 */
/** /complete answers that mean the recording exists or is being committed. */
const PENDING_COMPLETION_CODES = new Set(["access_mode_pending", "queue_pending", "claim_pending"]);

function completionWasAmbiguous(error: unknown): boolean {
  const { status, code } = error as { status?: number; code?: string };
  if (typeof status !== "number") return true;
  return !code && (status === 502 || status === 504);
}

/** Upload one chunk as multipart/form-data, retrying transient 429/5xx. */
async function ingestPostChunk(
  ctx: Ctx,
  recordingId: string,
  uploadToken: string,
  partNumber: number,
  bytes: Uint8Array,
  container: SupportedVideoContainer = "webm",
): Promise<void> {
  const key = requireKey(ctx);
  for (let attempt = 1; attempt <= 4; attempt++) {
    // Copy the window into a standalone ArrayBuffer: it satisfies BlobPart
    // under strict lib settings (a subarray's .buffer is ArrayBufferLike) and
    // makes the snapshot independent of the reused read buffer. Not
    // bytes.slice(): on a Node Buffer that is a view, so its .buffer is the
    // whole 4 MiB read buffer, and every part would carry stale bytes and
    // uninitialized memory past bytes.length.
    const part = new Uint8Array(bytes).buffer as ArrayBuffer;
    const form = new FormData();
    form.append("recordingId", recordingId);
    form.append("uploadToken", uploadToken);
    form.append("partNumber", String(partNumber));
    const mime = container === "mp4" ? "video/mp4" : "video/webm";
    form.append("file", new Blob([part], { type: mime }), `part-${partNumber}.${container}`);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 120_000);
    let res: Response;
    try {
      res = await fetch(`${ctx.apiUrl}/api/videos/raw-upload/chunk`, {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "User-Agent": `clipy-cli/${VERSION}` },
        body: form,
        signal: controller.signal,
      });
    } catch (e) {
      if (attempt === 4) throw e;
      await new Promise((r) => setTimeout(r, attempt * 1000));
      continue;
    } finally {
      clearTimeout(timer);
    }
    if (res.ok) return;
    // 429 (too far ahead) / 5xx are transient — back off and retry.
    if ((res.status === 429 || res.status >= 500) && attempt < 4) {
      await new Promise((r) => setTimeout(r, attempt * 1000));
      continue;
    }
    const text = await res.text().catch(() => "");
    // Throw (not die) so cmdRecord's finally can abort + clean up.
    throw new Error(`chunk ${partNumber} failed (HTTP ${res.status})${text ? `: ${text}` : ""}`);
  }
}

// Minimal structural type for the slice of Playwright we use — declared here so
// the CLI typechecks without Playwright installed (it's a lazy runtime import,
// never a build/runtime dependency of the read-only base CLI).
interface PwPage {
  mainFrame(): unknown;
  exposeBinding(name: string, cb: (source: { page: PwPage; frame: unknown }, ...args: unknown[]) => unknown): Promise<void>;
  addInitScript(script: { content: string }): Promise<void>;
  goto(url: string, opts?: { waitUntil?: string; timeout?: number }): Promise<unknown>;
  waitForTimeout(ms: number): Promise<void>;
  setViewportSize(size: { width: number; height: number }): Promise<void>;
  screenshot(opts?: { type?: string; quality?: number }): Promise<Buffer>;
  video(): { path(): Promise<string> } | null;
  close(): Promise<void>;
  on(event: string, handler: (arg: never) => void): unknown;
  mouse: { wheel(deltaX: number, deltaY: number): Promise<void> };
  url(): string;
  // Evaluate in the page — used by assertion marks. Kept generic + loose so the
  // CLI typechecks without Playwright's real types installed.
  evaluate<R, A = unknown>(fn: (arg: A) => R, arg?: A): Promise<R>;
}
interface PwContext {
  newPage(): Promise<PwPage>;
  // A persistent context (launchPersistentContext) opens with a default page; an
  // ephemeral one starts empty. Either way we take pages()[0] ?? newPage().
  pages(): PwPage[];
  // Both run before any page script — that's what lets a logged-in SPA's route
  // guard see cookies/localStorage on first paint (see the auth-capture note).
  addInitScript(script: { path?: string; content?: string }): Promise<void>;
  addCookies(cookies: PwCookie[]): Promise<void>;
  // Publishes window.<name>(...) in every page — used (only under --expose-cdp)
  // to let an in-page CDP driver emit marks/chapters with zero spawn latency.
  exposeBinding(name: string, cb: (source: unknown, ...args: unknown[]) => unknown): Promise<void>;
  close(): Promise<void>;
}
// Playwright's cookie shape — either url-scoped ({name,value,url}) or
// domain-scoped ({name,value,domain,path,…}); addCookies accepts both.
interface PwCookie {
  name: string;
  value: string;
  url?: string;
  domain?: string;
  path?: string;
  secure?: boolean;
  httpOnly?: boolean;
  sameSite?: "Strict" | "Lax" | "None";
}
interface PwBrowser {
  newContext(opts: Record<string, unknown>): Promise<PwContext>;
  close(): Promise<void>;
}
interface PwChromium {
  launch(opts: Record<string, unknown>): Promise<PwBrowser>;
  // Persistent context bound to a user-data-dir — its own context, no separate
  // browser object (context.close() tears down the browser).
  launchPersistentContext(userDataDir: string, opts: Record<string, unknown>): Promise<PwContext>;
}

// --- Playwright resolution (shared by record + the session daemon) ----------
// Playwright is a lazy runtime import, never a build/runtime dependency of the
// read-only base CLI. Resolving it has to work in three install shapes, so the
// resolver tries them in order and reports WHERE it found Playwright (or why
// not) — `clipy doctor` surfaces that, and record/daemon turn a miss into a
// mode-aware install hint.

type InstallMode = "npx" | "global" | "local" | "unknown";

type PlaywrightResolution =
  | { ok: true; chromium: PwChromium; source: string; path?: string }
  | { ok: false; source: null; error: string };

/** Pull `chromium` out of a dynamically-imported Playwright module. A bare
 *  `import('playwright')` (via the package `exports` map) exposes it as a named
 *  export, but importing the raw index.js by file URL (the cwd-local path
 *  below) hits CJS→ESM interop where it only lands on `.default`. Check both. */
function chromiumFrom(mod: unknown): PwChromium | undefined {
  const m = mod as { chromium?: PwChromium; default?: { chromium?: PwChromium } };
  return m.chromium ?? m.default?.chromium;
}

async function resolvePlaywright(): Promise<PlaywrightResolution> {
  // 1) Resolve relative to the CLI itself — a normal dependency, or a global
  //    Playwright sitting beside a global `@clipy/cli` in the same node_modules.
  for (const mod of ["playwright", "playwright-core"]) {
    try {
      const chromium = chromiumFrom(await import(mod));
      if (chromium) {
        // A bare import doesn't tell us WHERE it loaded from; ask the resolver
        // for the absolute entry path so doctor/playwright-path can report it.
        let path: string | undefined;
        try {
          path = createRequire(import.meta.url).resolve(mod);
        } catch {
          // resolved as a module but not to a concrete file path — leave unknown
        }
        return { ok: true, chromium, source: `import('${mod}')`, path };
      }
    } catch {
      // try the next strategy
    }
  }
  // 2) Resolve relative to the user's project (cwd). Under `npx @clipy/cli` the
  //    package lives in an isolated cache that a bare ESM import cannot resolve
  //    a global/project Playwright from, but a require rooted at cwd can.
  for (const mod of ["playwright", "playwright-core"]) {
    try {
      const requireFromCwd = createRequire(join(process.cwd(), "package.json"));
      const resolved = requireFromCwd.resolve(mod);
      const chromium = chromiumFrom(await import(pathToFileURL(resolved).href));
      if (chromium) return { ok: true, chromium, source: `${mod} at ${dirname(resolved)}`, path: resolved };
    } catch {
      // fall through to the miss
    }
  }
  return {
    ok: false,
    source: null,
    error: "Playwright is not installed where this CLI can load it (tried a bundled import and a cwd-local resolve)",
  };
}

/** Classify how this CLI was invoked so install hints match the user's setup.
 *  npx runs from an isolated `_npx` cache; a global bin lives outside cwd; a
 *  project-local install sits under cwd/node_modules. */
function detectInstallMode(): { mode: InstallMode; argv1: string } {
  const raw = process.argv[1] ? resolve(process.argv[1]) : "";
  // nvm/npm global bins are SYMLINKS (…/bin/clipy → …/lib/node_modules/@clipy/cli/dist/index.js).
  // Match against the REAL path or every global install misreports as
  // "unknown (running from source?)"; fall back to the raw path on a broken link.
  let argv1 = raw;
  try {
    if (raw) argv1 = realpathSync(raw);
  } catch {
    // dangling/permission-denied symlink — keep the raw path
  }
  const norm = argv1.replace(/\\/g, "/");
  const cwd = resolve(process.cwd()).replace(/\\/g, "/");
  let mode: InstallMode = "unknown";
  if (/\/_npx\//.test(norm)) mode = "npx";
  else if (norm.startsWith(`${cwd}/`) && /\/node_modules\//.test(norm)) mode = "local";
  else if (/\/node_modules\//.test(norm)) mode = "global";
  return { mode, argv1 };
}

/** From a resolved package entry file, the node_modules DIRECTORY that contains
 *  it — the substring up to and including the last "node_modules" segment — so
 *  `NODE_PATH=$(clipy playwright-path) node driver.js` can require playwright.
 *  Returns null when the entry isn't under a node_modules dir (linked/monorepo). */
function nodeModulesDirOf(entryPath: string): string | null {
  // \\→/ is a 1:1 char swap, so the index is valid against the original string.
  const idx = entryPath.replace(/\\/g, "/").lastIndexOf("/node_modules");
  if (idx < 0) return null;
  return entryPath.slice(0, idx + "/node_modules".length);
}

/** One-line install hint keyed to the install mode (the `doctor` ↳ line). For
 *  npx we LEAD with the cwd-local install — the only guaranteed-working fix,
 *  since the resolver's cwd-local strategy loads it and the npx cache can't see
 *  a global one. */
function playwrightInstallHint(mode: InstallMode): string {
  if (mode === "npx") {
    return "in your project dir: npm i playwright && npx playwright install chromium (then re-run) — or install globally: npm i -g @clipy/cli playwright && clipy …";
  }
  if (mode === "local") return "npm i -D playwright && npx playwright install chromium";
  return "npm install -g playwright && npx playwright install chromium";
}

/** The full, multi-line message record/daemon die() with when Playwright is
 *  missing — the npx branch is the important fix: `npm i -g playwright` cannot
 *  help a package running from the npx cache (ESM there can't see globals), so
 *  we lead with the cwd-local install, which the resolver DOES load. */
function playwrightMissingMessage(mode: InstallMode): string {
  const head = "clipy record needs Playwright (a headless browser), but it isn't installed where this CLI can load it.";
  if (mode === "npx") {
    return (
      `${head}\n` +
      `You're running via npx, whose isolated cache can't load a globally-installed Playwright. The reliable fix is a project-local install — run this in your project directory (the one you'll run clipy from):\n` +
      `  ${c.bold("npm i playwright && npx playwright install chromium")}\n` +
      `then re-run your command. Alternatively, install everything globally and run the global clipy (not npx):\n` +
      `  ${c.bold("npm i -g @clipy/cli playwright && npx playwright install chromium && clipy record …")}`
    );
  }
  if (mode === "local") {
    return (
      `${head}\n` +
      `  ${c.bold("npm i -D playwright && npx playwright install chromium")}\n` +
      `Then re-run your command.`
    );
  }
  return (
    `${head}\n` +
    `  ${c.bold("npm install -g playwright")}\n` +
    `  ${c.bold("npx playwright install chromium")}\n` +
    `Then re-run your command. (Playwright is kept out of the base CLI so the ` +
    `read-only commands stay a small, dependency-free install.)`
  );
}

async function loadChromium(): Promise<PwChromium> {
  const res = await resolvePlaywright();
  if (res.ok) return res.chromium;
  die(playwrightMissingMessage(detectInstallMode().mode));
}

/** `clipy playwright-path` — print the node_modules DIRECTORY holding the
 *  Playwright this CLI resolves, so a user's own driver script can find the same
 *  copy: `NODE_PATH=$(clipy playwright-path) node driver.js`. Exits non-zero
 *  (empty stdout) if Playwright is unresolvable, so the command substitution
 *  fails loudly rather than handing NODE_PATH a bogus value. */
async function cmdPlaywrightPath(json: boolean): Promise<void> {
  const res = await resolvePlaywright();
  if (!res.ok) {
    if (json) {
      printJson({ path: null, nodeModulesDir: null, source: null });
      process.exitCode = 1;
      return;
    }
    die(`${res.error}\n${playwrightInstallHint(detectInstallMode().mode)}`, 1);
  }
  const nodeModulesDir = res.path ? nodeModulesDirOf(res.path) : null;
  if (json) {
    printJson({ path: res.path ?? null, nodeModulesDir, source: res.source });
    if (!nodeModulesDir) process.exitCode = 1;
    return;
  }
  if (!nodeModulesDir) {
    die(
      `Playwright resolved${res.path ? ` at ${res.path}` : ""} but not from a node_modules directory — ` +
        `NODE_PATH can't point at it; install Playwright in your script's project instead`,
      1,
    );
  }
  process.stdout.write(`${nodeModulesDir}\n`);
}

// --- Narration + shared upload plumbing (used by record AND session mode) ---

interface NarrationNote {
  startMs: number;
  endMs?: number;
  text: string;
}

interface Narration {
  text?: string;
  notes?: NarrationNote[];
}

/** Named viewport presets for `--viewports` (agent demos across screen sizes). */
const VIEWPORT_ALIASES: Record<string, { width: number; height: number }> = {
  mobile: { width: 390, height: 844 },
  tablet: { width: 768, height: 1024 },
  desktop: { width: 1440, height: 900 },
};

interface ViewportSpec {
  width: number;
  height: number;
  label: string;
}

function parseViewports(spec: string): ViewportSpec[] {
  const out: ViewportSpec[] = [];
  for (const part of spec.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean)) {
    const alias = VIEWPORT_ALIASES[part];
    if (alias) {
      out.push({ ...alias, label: `${part} (${alias.width}×${alias.height})` });
      continue;
    }
    const m = part.match(/^(\d{2,4})x(\d{2,4})$/);
    if (!m) {
      die(
        `invalid viewport "${part}" — use WIDTHxHEIGHT (e.g. 390x844) or ${Object.keys(VIEWPORT_ALIASES).join("/")}`,
        2,
      );
    }
    out.push({ width: parseInt(m[1], 10), height: parseInt(m[2], 10), label: `${m[1]}×${m[2]}` });
  }
  if (out.length === 0) die("no viewports parsed from --viewports", 2);
  if (out.length > 8) die("--viewports supports at most 8 sizes per recording", 2);
  return out;
}

/** A `--note` value parsed but not yet anchored. Absolute notes carry startMs;
 *  pass-scoped notes ("pass2: …", "pass2@5: …") carry a 1-based pass index and
 *  an optional in-pass offset, resolved to a real timestamp only after capture,
 *  against the ACTUAL recorded pass start times (which drift with load time). */
interface ParsedNote {
  text: string;
  startMs?: number;
  pass?: number;
  passOffsetMs?: number;
}

/**
 * Parses a `--note` flag value. Strict grammar — three shapes:
 *   "12: text"    / "12.5s: text"   → absolute note at 12s
 *   "pass2: text"                   → note at the real start of viewport pass 2
 *   "pass2@5: text" / "pass2@5s: t" → 5s into pass 2's real start
 * A value with no recognized prefix is a bare note at 0s. A value that LOOKS
 * like a pass directive but is malformed (e.g. "pass2 text" with no colon, or
 * "pass0:") is REJECTED, not silently demoted to an absolute-0 note — a wrong
 * timestamp that pairs a note with the wrong pass is worse than a hard error.
 */
function parseNoteFlag(value: string): ParsedNote {
  const v = value.trim();
  const passMatch = v.match(/^pass\s*(\d+)\s*(?:@\s*(\d+(?:\.\d+)?)\s*s?)?\s*:\s*(.+)$/i);
  if (passMatch) {
    const pass = parseInt(passMatch[1], 10);
    if (pass < 1) {
      die(`invalid --note "${value}": pass number must be an integer ≥ 1 (e.g. "pass2: text")`, 2);
    }
    return {
      pass,
      passOffsetMs: passMatch[2] ? Math.round(parseFloat(passMatch[2]) * 1000) : 0,
      text: passMatch[3].trim(),
    };
  }
  // Attempted-but-malformed pass directive ("pass2 text", "pass2@: x", "pass0:").
  if (/^pass\s*\d/i.test(v)) {
    die(
      `invalid --note "${value}": pass-scoped notes are "passN: text" or "passN@<seconds>: text" ` +
        `(integer pass ≥ 1, optional @seconds), e.g. "pass2: mobile" or "pass2@5: after scroll"`,
      2,
    );
  }
  const m = v.match(/^(\d+(?:\.\d+)?)\s*s?\s*:\s*(.+)$/);
  if (m) return { startMs: Math.round(parseFloat(m[1]) * 1000), text: m[2].trim() };
  return { startMs: 0, text: v };
}

/** Highest pass index referenced by any pass-scoped note (0 = none). */
function maxPassRef(parsed: ParsedNote[]): number {
  return parsed.reduce((m, n) => (n.pass != null && n.pass > m ? n.pass : m), 0);
}

/** Anchor parsed notes to absolute ms using the recorded pass start offsets
 *  (index 0 = pass 1). Pass-scoped notes land at their pass's real start (+offset);
 *  absolute notes pass through. An out-of-range pass clamps to the last pass. */
function resolveNarrationNotes(parsed: ParsedNote[], passStartsMs: number[]): NarrationNote[] {
  return parsed.map((n) => {
    if (n.pass != null) {
      const base = passStartsMs[n.pass - 1] ?? passStartsMs[passStartsMs.length - 1] ?? 0;
      return { startMs: Math.max(0, Math.round(base + (n.passOffsetMs ?? 0))), text: n.text };
    }
    return { startMs: Math.max(0, Math.round(n.startMs ?? 0)), text: n.text };
  });
}

type SupportedVideoContainer = "webm" | "mp4";

/** WebM/Matroska starts with EBML; MP4 carries an ftyp box at offset 4.
 *  Refuse unknown/empty files before creating a server-side upload session. */
function validateVideoFile(videoPath: string): {
  sizeBytes: number;
  container: SupportedVideoContainer;
} {
  const stat = statSync(videoPath);
  if (!stat.isFile()) throw new Error(`recording media is not a file: ${videoPath}`);
  const size = stat.size;
  if (size === 0) throw new Error("recording produced an empty file");
  const fd = openSync(videoPath, "r");
  try {
    const head = Buffer.alloc(8);
    const bytesRead = readSync(fd, head, 0, 8, 0);
    if (
      bytesRead >= 4 &&
      head[0] === 0x1a &&
      head[1] === 0x45 &&
      head[2] === 0xdf &&
      head[3] === 0xa3
    ) {
      return { sizeBytes: size, container: "webm" };
    }
    if (bytesRead >= 8 && head.subarray(4, 8).toString("ascii") === "ftyp") {
      return { sizeBytes: size, container: "mp4" };
    }
    throw new Error("recording file is not valid WebM or MP4 (corrupt capture?)");
  } finally {
    closeSync(fd);
  }
}

// --- Recording kind (--type) -----------------------------------------------
// Declares what a recording IS, so the AI summary doesn't misread a demo as a
// bug report. Sent as `recordingKind` on raw-upload/complete. The literals +
// aliases mirror the server contract exactly (server also normalizes and
// ignores unknowns); the CLI validates locally so agents get instant feedback.

const RECORDING_KINDS = [
  "bug_report",
  "feature_request",
  "product_demo",
  "walkthrough_tutorial",
  "feedback_review",
  "discussion_talk",
  "other",
] as const;

const RECORDING_KIND_ALIASES: Record<string, string> = {
  bug: "bug_report",
  feature: "feature_request",
  demo: "product_demo",
  product: "product_demo",
  walkthrough: "walkthrough_tutorial",
  tutorial: "walkthrough_tutorial",
  guide: "walkthrough_tutorial",
  feedback: "feedback_review",
  review: "feedback_review",
  discussion: "discussion_talk",
  talk: "discussion_talk",
  meeting: "discussion_talk",
};

/** Normalize a --type value (case/space/hyphen-insensitive) to a canonical
 *  recordingKind literal, or null if unrecognized. */
function normalizeRecordingKind(input: string): string | null {
  const norm = input.trim().toLowerCase().replace(/[\s-]+/g, "_");
  if ((RECORDING_KINDS as readonly string[]).includes(norm)) return norm;
  return RECORDING_KIND_ALIASES[norm] ?? null;
}

/** Validate a --type value; die() with the accepted list on a miss. */
function requireRecordingKind(input: string): string {
  const kind = normalizeRecordingKind(input);
  if (!kind) {
    die(
      `--type "${input}" is not a recording kind. Accepted: ${RECORDING_KINDS.join(", ")} ` +
        `(aliases: bug, feature, demo/product, walkthrough/tutorial/guide, feedback/review, discussion/talk/meeting)`,
      2,
    );
  }
  return kind;
}

interface UploadedRecording {
  publicId: string;
  shareUrl: string;
  contextUrl: string;
  sizeBytes: number;
  container: SupportedVideoContainer;
}

/**
 * Streams validated WebM/MP4 media through Clipy's raw-upload pipeline
 * (initiate → chunks → finalize → complete). Shared by `clipy proof`,
 * `clipy record`, and session mode. Aborts the server-side upload session on
 * failure.
 */
async function uploadVideoToClipy(
  ctx: Ctx,
  opts: {
    videoPath: string;
    name?: string;
    description?: string;
    narration?: Narration;
    recordingKind?: string;
    /** What the recorder expected to happen (--expected). Optional. */
    expectedResult?: string;
    sourceVersion?: string;
    /** v2 browser-diagnostics sidecar from a browser Clipy drove (session). */
    browserDiagnostics?: Record<string, unknown> | null;
    /** Who can open the share link; omitted keeps the account default. */
    accessMode?: "public" | "restricted" | "private";
    /** True when `name` was chosen by a person, so auto-titling keeps it. */
    nameIsUserProvided?: boolean;
    log: (m: string) => void;
  },
): Promise<UploadedRecording> {
  const { sizeBytes, container } = validateVideoFile(opts.videoPath);
  opts.log(`${c.dim(`captured ${fmtBytes(sizeBytes)} — uploading…`)}`);
  const sourceVersion = opts.sourceVersion ?? `cli/${VERSION}`;

  const recordingId = randomUUID();
  let uploadToken = "";
  let publicId = "";
  try {
    // 1) initiate → uploadToken + the video row (createVideoRow so the share
    //    link exists immediately). Servers that predate "cli" store "web" and
    //    the sourceVersion prefix (`cli/`, `cli-proof/`) still identifies us.
    const init = await ingestPostJson(ctx, "/api/videos/raw-upload/initiate", {
      recordingId,
      createVideoRow: true,
      sourcePlatform: "cli",
      sourceVersion,
    });
    uploadToken = String(init.uploadToken ?? "");
    publicId = String(init.publicId ?? "");
    if (!uploadToken) throw new Error("initiate did not return an uploadToken");
    if (!publicId) throw new Error("initiate did not return a publicId");

    // 2) stream the media in sequential 4 MiB parts read straight off disk (a
    //    long capture never has to sit fully in memory). Sequential keeps
    //    nextPartNumber advancing so we never trip the out-of-order guard.
    const PART_SIZE = 4 * 1024 * 1024;
    const totalParts = Math.max(1, Math.ceil(sizeBytes / PART_SIZE));
    const fd = openSync(opts.videoPath, "r");
    try {
      const window = Buffer.allocUnsafe(PART_SIZE);
      let partNumber = 1;
      let offset = 0;
      while (offset < sizeBytes) {
        const bytesRead = readSync(fd, window, 0, PART_SIZE, offset);
        if (bytesRead <= 0) break;
        // new Blob([...]) snapshots the bytes synchronously, so reusing `window`
        // on the next iteration is safe (the chunk is fully sent before then).
        await ingestPostChunk(
          ctx,
          recordingId,
          uploadToken,
          partNumber,
          window.subarray(0, bytesRead),
          container,
        );
        if (process.stderr.isTTY) {
          process.stderr.write(`\r${c.dim(`uploading… part ${partNumber}/${totalParts}`)}`);
        }
        offset += bytesRead;
        partNumber++;
      }
    } finally {
      closeSync(fd);
    }
    if (process.stderr.isTTY) process.stderr.write("\r\x1b[2K");

    // 3) finalize (seal bytes) then 4) complete (promote the row + enqueue
    //    transcode/transcribe/summarize). Narration rides `complete` and
    //    becomes the transcript server-side when the capture has no speech.
    await ingestPostJson(ctx, "/api/videos/raw-upload/finalize", { recordingId, uploadToken });
    await ingestPostJson(ctx, "/api/videos/raw-upload/complete", {
      recordingId,
      uploadToken,
      name: opts.name,
      description: opts.description,
      sourcePlatform: "cli",
      sourceVersion,
      ...(opts.accessMode ? { accessMode: opts.accessMode } : {}),
      ...(opts.nameIsUserProvided && opts.name ? { nameIsUserProvided: true } : {}),
      ...(opts.recordingKind ? { recordingKind: opts.recordingKind } : {}),
      ...(opts.expectedResult ? { expectedResult: opts.expectedResult } : {}),
      ...(opts.narration && (opts.narration.text || opts.narration.notes?.length)
        ? { narration: opts.narration }
        : {}),
    });
    uploadToken = ""; // completed — nothing to abort below
    // Browser evidence rides the same sidecar route the extension uses. It is
    // a bonus on top of a finished upload: a failure here is reported, never
    // allowed to fail the recording.
    if (opts.browserDiagnostics) {
      try {
        await ingestPostJson(ctx, "/api/videos/raw-upload/cursor", {
          recordingId,
          videoPublicId: publicId,
          browserDiagnostics: opts.browserDiagnostics,
        });
        const count = Array.isArray(opts.browserDiagnostics.events) ? opts.browserDiagnostics.events.length : 0;
        opts.log(`${c.dim(`attached browser evidence (${count} event${count === 1 ? "" : "s"})`)}`);
      } catch (err) {
        opts.log(`browser evidence was not attached: ${(err as Error).message}`);
      }
    }
  } catch (e) {
    // Best-effort: release the half-uploaded streaming session so it doesn't
    // sit as an orphan (the server also janitors orphans after 8 days).
    // A /complete whose responses were all lost may still have committed;
    // the server then refuses the abort with 409 already_attached, which
    // proves the recording exists. Reporting failure would invite a duplicate.
    // An explicit answer from the route (503 access_mode_pending, queue_pending,
    // claim_pending) is not a success, but the recording exists: the error
    // names it so the caller never uploads the file again.
    // A coded pending answer already says the recording exists or is being
    // committed: name it directly, without depending on an abort that could
    // itself fail, and without aborting a commit still in flight.
    const pendingCode = (e as { code?: string }).code;
    if (publicId && pendingCode && PENDING_COMPLETION_CODES.has(pendingCode)) {
      throw Object.assign(e as Error, { publicId });
    }
    let attached = false;
    if (uploadToken) {
      await ingestPostJson(ctx, "/api/videos/raw-upload/abort", { recordingId, uploadToken }).catch(
        (abortError: unknown) => {
          attached = (abortError as { status?: number }).status === 409;
        },
      );
    }
    if (publicId && attached) {
      if (!completionWasAmbiguous(e)) throw Object.assign(e as Error, { publicId });
      // otherwise fall through to the success result
    } else {
      throw e;
    }
  }
  return {
    publicId,
    shareUrl: `${ctx.apiUrl}/video/${publicId}`,
    // The friendly content-negotiated form: markdown to agents, a rendered
    // page to browsers. Same document as /api/agent-context/<id>.
    contextUrl: `${ctx.apiUrl}/video/${publicId}.arec`,
    sizeBytes,
    container,
  };
}

// ---------------------------------------------------------------------------
// upload: put an existing video file into the library. The same pipeline as
// `proof --video`, but titled after the file and meant for ordinary videos
// (a screen recording made elsewhere, a demo, a bug repro from a teammate).
// ---------------------------------------------------------------------------

async function cmdUpload(
  ctx: Ctx,
  file: string,
  opts: {
    name?: string;
    description?: string;
    recordingKind?: string;
    /** What the recorder expected to happen (--expected). Optional. */
    expectedResult?: string;
    notes: ParsedNote[];
    accessMode?: string;
    wait: boolean;
    json: boolean;
  },
): Promise<void> {
  const fail: (
    code: string,
    message: string,
    remediation: string,
    exitCode?: number,
    partial?: Record<string, unknown> | null,
  ) => never = (code, message, remediation, exitCode = 1, partial = null) =>
    failure({ json: opts.json, die }, code, message, remediation, exitCode, partial);
  if (!ctx.apiKey) {
    fail("auth_required", "no API key", "Run `clipy login` to approve this device, or set CLIPY_API_KEY.");
  }
  const videoPath = resolve(file);
  if (!existsSync(videoPath)) {
    fail("source_unreadable", `no such file: ${videoPath}`, "Check the path; nothing was uploaded.");
  }
  let accessMode: "public" | "restricted" | "private" | undefined;
  if (opts.accessMode !== undefined) {
    if (!["public", "restricted", "private"].includes(opts.accessMode)) {
      fail("usage_error", "--access must be public, restricted or private", "Fix the arguments.", 2);
    }
    accessMode = opts.accessMode as "public" | "restricted" | "private";
  }
  const log = (message: string) => {
    if (!opts.json) process.stderr.write(`${message}\n`);
  };
  const title = opts.name ?? basename(videoPath, extname(videoPath));
  let uploaded: UploadedRecording;
  try {
    const notes = resolveNarrationNotes(opts.notes, [0]).sort((a, b) => a.startMs - b.startMs);
    uploaded = await uploadVideoToClipy(ctx, {
      videoPath,
      name: title,
      nameIsUserProvided: opts.name !== undefined,
      description: opts.description,
      recordingKind: opts.recordingKind,
      expectedResult: opts.expectedResult,
      narration: notes.length > 0 ? { notes } : undefined,
      accessMode,
      sourceVersion: `cli/${VERSION}`,
      log,
    });
  } catch (error) {
    const message = (error as Error).message;
    const status = (error as { status?: number }).status;
    if (status === undefined && /not valid WebM or MP4|empty file|not a file/i.test(message)) {
      fail("source_unreadable", message, "Upload a WebM, MP4 or MOV file; nothing was uploaded.");
    }
    const stranded = (error as { publicId?: string }).publicId;
    if (stranded) {
      const partial = { id: stranded, shareUrl: `${ctx.apiUrl}/video/${stranded}` };
      if ((error as { code?: string }).code === "access_mode_pending") {
        fail(
          "sharing_not_applied",
          `uploaded as ${stranded}, but the ${accessMode ?? "requested"} sharing could not be applied, so it may still be readable at the account's default access`,
          `Do not upload again. Set the sharing on the existing recording: clipy share ${stranded} ${accessMode ?? "private"}`,
          1,
          partial,
        );
      }
      fail(
        "upload_unconfirmed",
        `uploaded as ${stranded}, but the server did not confirm its completion: ${message}`,
        `Do not upload again; the recording exists. Check it with: clipy show ${stranded}`,
        1,
        partial,
      );
    }
    if (status === 401) fail("auth_required", message, "Run `clipy login` to set a new key, then retry.");
    if (status === 429 || (status === 403 && /pro|allowance|recordings or|minutes/i.test(message))) {
      fail("quota_exceeded", message, "Report the limit to the user and stop; retrying only burns it.");
    }
    if (status === 403) {
      fail("wrong_scope", message, 'The key needs "ingest": run `clipy login` again, or create one at /settings/api-keys.');
    }
    fail("unknown", message, "Re-run once; if it fails again, report this output as a bug.");
  }
  // The recording exists from here on. A failed wait is a warning on a
  // successful result, never a failure: a caller that saw a failure would
  // upload the same file again and create a duplicate.
  const warnings: Array<{ code: string; error: string; remediation: string }> = [];
  if (opts.wait) {
    const waitError = await waitForArtifactsSafely(ctx, uploaded.publicId);
    if (waitError) {
      warnings.push({
        code: "wait_incomplete",
        error: `uploaded, but waiting for processing failed: ${waitError}`,
        remediation: `Do not upload again. Check progress with: clipy wait ${uploaded.publicId} --for both`,
      });
    }
  }
  if (opts.json) {
    printJson({
      ok: true,
      id: uploaded.publicId,
      shareUrl: uploaded.shareUrl,
      contextUrl: uploaded.contextUrl,
      sizeBytes: uploaded.sizeBytes,
      container: uploaded.container,
      warnings,
    });
    return;
  }
  process.stdout.write(`${c.green("✓")} uploaded: ${c.bold(uploaded.shareUrl)}\n`);
  process.stdout.write(`${c.dim("agent context:")} ${uploaded.contextUrl}\n`);
  for (const warning of warnings) {
    process.stderr.write(`${c.yellow("warning:")} ${warning.error}\n  ${warning.remediation}\n`);
  }
}

interface ProofOpts {
  framePaths: string[];
  captions: string[];
  videoPath?: string;
  holdSeconds: number;
  width: number;
  height: number;
  name?: string;
  description?: string;
  recordingKind?: string;
  /** What the recorder expected to happen (--expected). Optional. */
  expectedResult?: string;
  notes: ParsedNote[];
  wait: boolean;
  json: boolean;
  verificationFor?: string;
  /** --local: build the AREC on this machine instead of uploading. */
  local?: { out?: string; force?: boolean };
  /** --check/--verdict/--observed: claims with the agent's verdict. */
  checks: string[];
  verdicts: string[];
  observed: string[];
  /** --before/--after/--label: before/after screenshot pairs. */
  beforePaths: string[];
  afterPaths: string[];
  labels: string[];
  /** --pr-markdown: print the GitHub-ready Markdown block on stdout. */
  prMarkdown: boolean;
  allowSizeMismatch: boolean;
  /** No --width/--height given: before/after sizes the video to the screenshots. */
  sizeFromPairs: boolean;
}

const PROOF_USAGE =
  "usage: clipy proof (--frame <image> ... | --video <webm|mp4> | --before <image> --after <image> ...) " +
  "[--caption <text> ...] [--check <claim> --verdict pass|fail [--observed <text>] ...] [--pr-markdown]";

/** Output size for a before/after proof: the largest screenshot, kept within
 *  the encoder's even 320 to 3840 bounds. The frames letterbox into it. */
function pairVideoSize(sizes: ImageSize[]): { width: number; height: number } {
  const maxWidth = Math.max(...sizes.map((size) => size.width));
  const maxHeight = Math.max(...sizes.map((size) => size.height));
  const scale = Math.min(1, 3840 / maxWidth, 3840 / maxHeight);
  const even = (value: number) => Math.min(3840, Math.max(320, Math.floor((value * scale) / 2) * 2));
  return { width: even(maxWidth), height: even(maxHeight) };
}

function proofCheckText(check: { claim: string; verdict: ProofVerdict; observed?: string }): string {
  return `${check.verdict.toUpperCase()}: ${check.claim}${check.observed ? `. Observed: ${check.observed}` : ""}`;
}

/**
 * Creates a shareable proof recording from screenshots supplied by any agent
 * tool, or uploads a WebM/MP4 that tool already recorded. This path deliberately
 * knows nothing about Playwright, OBU, Computer Use, or browser ownership.
 */
async function cmdProof(ctx: Ctx, opts: ProofOpts): Promise<void> {
  const hasPairs = opts.beforePaths.length > 0 || opts.afterPaths.length > 0;
  const hasVideo = Boolean(opts.videoPath);
  if ([opts.framePaths.length > 0, hasVideo, hasPairs].filter(Boolean).length !== 1) {
    die(PROOF_USAGE, 2);
  }
  if (hasPairs) {
    if (opts.beforePaths.length !== opts.afterPaths.length) {
      die(
        `--before count (${opts.beforePaths.length}) must match --after count (${opts.afterPaths.length}): give one --after for each --before, in the same order`,
        2,
      );
    }
    if (opts.labels.length > 0 && opts.labels.length !== opts.beforePaths.length) {
      die(`--label count (${opts.labels.length}) must match the number of before/after pairs (${opts.beforePaths.length})`, 2);
    }
    if (opts.captions.length > 0) die("--caption is not used with --before/--after; name each pair with --label", 2);
    if (opts.checks.length > 0) {
      die("--check goes with --frame or --video; a before/after proof compares screenshots, so name each pair with --label", 2);
    }
  } else if (opts.labels.length > 0) {
    die("--label names a before/after pair; use it with --before and --after", 2);
  }
  if (!hasPairs && opts.framePaths.length === 0 && opts.captions.length > 0) {
    die("--caption is only valid with --frame", 2);
  }
  if (opts.captions.length > 0 && opts.captions.length !== opts.framePaths.length) {
    die(
      `--caption count (${opts.captions.length}) must match --frame count (${opts.framePaths.length})`,
      2,
    );
  }

  // Claims with verdicts: one --verdict (and optionally one --observed) per --check.
  if (opts.checks.length === 0 && (opts.verdicts.length > 0 || opts.observed.length > 0)) {
    die('in proof, --verdict and --observed go with --check: --check "<claim>" --verdict pass|fail', 2);
  }
  if (opts.verdicts.length !== opts.checks.length) {
    die(
      `--verdict count (${opts.verdicts.length}) must match --check count (${opts.checks.length}): give pass or fail for each --check`,
      2,
    );
  }
  if (opts.observed.length > 0 && opts.observed.length !== opts.checks.length) {
    die(`--observed count (${opts.observed.length}) must match --check count (${opts.checks.length}), or leave --observed out`, 2);
  }
  if (opts.framePaths.length > 0 && opts.checks.length > 0 && opts.checks.length !== opts.framePaths.length) {
    die(
      `--check count (${opts.checks.length}) must match --frame count (${opts.framePaths.length}): each claim is shown by its own screenshot, in order`,
      2,
    );
  }
  const checks: ProofCheck[] = opts.checks.map((raw, index) => {
    const verdict = opts.verdicts[index].toLowerCase();
    if (verdict !== "pass" && verdict !== "fail") die(`--verdict must be pass or fail (got "${opts.verdicts[index]}")`, 2);
    let claim = raw.trim();
    let atSeconds = frameMomentSeconds(index, opts.holdSeconds);
    if (hasVideo) {
      // A video has no frames to pin a claim to, so the claim says when it shows.
      const timed = /^(\d+(?:\.\d+)?)\s*s?\s*:\s*(.+)$/.exec(claim);
      if (!timed) {
        die(`with --video each --check starts with the second that shows it, e.g. --check "12: Save is enabled" (got "${raw}")`, 2);
      }
      atSeconds = roundSeconds(parseFloat(timed[1]));
      claim = timed[2].trim();
    }
    if (!claim) die("--check needs the claim text", 2);
    const observed = opts.observed[index]?.trim() || undefined;
    return {
      claim,
      verdict: verdict as ProofVerdict,
      ...(observed ? { observed } : {}),
      atSeconds,
      ...(hasVideo ? {} : { frameIndex: index }),
    };
  });
  if (opts.prMarkdown && opts.local) {
    die("--pr-markdown links the uploaded recording; --local uploads nothing, so leave one of them out", 2);
  }

  // Before/after pairs become ordinary frames: before 1, after 1, before 2, ...
  // Each pair must be the same size, or the comparison is not like for like.
  const pairs: ProofPair[] = [];
  let renderFramePaths = opts.framePaths;
  let frameCaptions = opts.framePaths.map((_frame, index) => {
    const caption = opts.captions[index]?.trim() ?? "";
    const check = checks[index];
    if (!check) return caption;
    return `${proofCheckText(check)}${caption ? `. ${caption}` : ""}`;
  });
  let width = opts.width;
  let height = opts.height;
  if (hasPairs) {
    renderFramePaths = [];
    frameCaptions = [];
    const sizes: ImageSize[] = [];
    const mismatches: string[] = [];
    opts.beforePaths.forEach((beforePath, index) => {
      const afterPath = opts.afterPaths[index];
      const label = opts.labels[index]?.trim() || undefined;
      const name = label ? `pair ${index + 1} ("${label}")` : `pair ${index + 1}`;
      const sizeOf = (path: string, side: string): ImageSize => {
        const absolute = resolve(path);
        if (!existsSync(absolute) || !statSync(absolute).isFile()) {
          die(`${side} image for ${name} does not exist: ${absolute}`, 2);
        }
        const size = readImageSize(absolute);
        if (!size) die(`could not read the size of the ${side} image for ${name} (use PNG, JPEG or WebP): ${absolute}`, 2);
        return size;
      };
      const beforeSize = sizeOf(beforePath, "--before");
      const afterSize = sizeOf(afterPath, "--after");
      if (beforeSize.width !== afterSize.width || beforeSize.height !== afterSize.height) {
        mismatches.push(`${name}: before is ${formatSize(beforeSize)}, after is ${formatSize(afterSize)}`);
      }
      sizes.push(beforeSize, afterSize);
      renderFramePaths.push(beforePath, afterPath);
      const suffix = label ?? `pair ${index + 1}`;
      frameCaptions.push(`Before: ${suffix}`, `After: ${suffix}`);
      pairs.push({
        ...(label ? { label } : {}),
        beforeAtSeconds: frameMomentSeconds(index * 2, opts.holdSeconds),
        afterAtSeconds: frameMomentSeconds(index * 2 + 1, opts.holdSeconds),
        beforeSize,
        afterSize,
      });
    });
    if (mismatches.length > 0) {
      if (!opts.allowSizeMismatch) {
        die(
          `before and after screenshots must be the same size so reviewers compare like for like:\n  ${mismatches.join("\n  ")}\n` +
            "Capture both at the same viewport (same window size and device scale factor, and the same full-page or visible-area mode), " +
            "or pass --allow-size-mismatch to letterbox them anyway.",
          2,
        );
      }
      if (!opts.json) {
        for (const mismatch of mismatches) process.stderr.write(`${c.yellow("warning:")} size differs, ${mismatch}\n`);
      }
    }
    if (opts.sizeFromPairs) ({ width, height } = pairVideoSize(sizes));
  }
  const hasFrames = renderFramePaths.length > 0;
  const defaultTitle = hasPairs ? "Before and after" : "Agent verification proof";
  if (maxPassRef(opts.notes) > 0) {
    die('proof notes use absolute timestamps such as --note "3: saved state"; passN notes need record --viewports', 2);
  }
  if (opts.local && opts.verificationFor) {
    die("--for links a proof to a recording in your Clipy library; it does not apply with --local", 2);
  }
  if (!opts.local) requireKey(ctx);
  const verificationFor = opts.verificationFor
    ? normalizeId(opts.verificationFor, ctx)
    : null;
  if (verificationFor) {
    await apiJson(ctx, `/api/v1/recordings/${encodeURIComponent(verificationFor)}`);
  }

  // --local: config, provider, ffmpeg and --out first, before frames are rendered.
  // The frames and video are inputs: an --out that holds them is refused.
  const prepared = opts.local
    ? await prepareLocalOrExit({
        out: opts.local.out,
        force: opts.local.force,
        json: opts.json,
        inputs: [...renderFramePaths, ...(opts.videoPath ? [opts.videoPath] : [])],
        // Frames make a silent video; a supplied --video may have speech.
        speech: Boolean(opts.videoPath),
        speechFile: opts.videoPath,
      })
    : undefined;
  let localStarted = false;

  const tmpDir = join(tmpdir(), `clipy-proof-${randomUUID()}`);
  let generatedVideo = false;
  let videoPath = opts.videoPath ? resolve(opts.videoPath) : "";
  let durationSeconds: number | null = null;
  let failure: Error | null = null;
  const log = (message: string) => {
    if (!opts.json) process.stderr.write(`${message}\n`);
  };

  try {
    const narrationNotes: NarrationNote[] = resolveNarrationNotes(opts.notes, [0]);
    if (hasFrames) {
      mkdirSync(tmpDir, { recursive: true });
      videoPath = join(tmpDir, "proof.mp4");
      log(c.dim(`assembling ${renderFramePaths.length} proof frame${renderFramePaths.length === 1 ? "" : "s"}…`));
      const rendered = await renderProofFrames({
        framePaths: renderFramePaths,
        outputPath: videoPath,
        holdSeconds: opts.holdSeconds,
        width,
        height,
        notify: log,
      });
      generatedVideo = true;
      durationSeconds = rendered.durationSeconds;
      frameCaptions.forEach((caption, index) => {
        const text = caption.trim();
        if (!text) return;
        narrationNotes.push({
          startMs: Math.round(index * opts.holdSeconds * 1000),
          endMs: Math.round((index + 1) * opts.holdSeconds * 1000),
          text: `[proof frame ${index + 1}/${renderFramePaths.length}] ${text}`,
        });
      });
    } else if (!existsSync(videoPath)) {
      throw new Error(`proof video does not exist: ${videoPath}`);
    } else {
      for (const check of checks) {
        narrationNotes.push({ startMs: Math.round(check.atSeconds * 1000), text: proofCheckText(check) });
      }
    }

    narrationNotes.sort((a, b) => a.startMs - b.startMs);
    if (narrationNotes.length > 200) {
      throw new Error("proof supports at most 200 captions/notes");
    }

    if (opts.local) {
      // Every frame gets a key moment (its caption, or its number), taken in
      // the middle of its hold so the screenshot is that frame.
      const local: Array<NarrationNote & { frameAtMs?: number }> = narrationNotes.filter((n) => !/^\[proof frame \d+\/\d+\]/.test(n.text)).map((n) => ({ ...n }));
      const holdMs = Math.round(opts.holdSeconds * 1000);
      renderFramePaths.forEach((_frame, index) => {
        const caption = frameCaptions[index]?.trim();
        local.push({
          startMs: index * holdMs,
          endMs: (index + 1) * holdMs,
          frameAtMs: index * holdMs + Math.floor(holdMs / 2),
          text: `[proof frame ${index + 1}/${renderFramePaths.length}]${caption ? ` ${caption}` : ""}`,
        });
      });
      local.sort((a, b) => a.startMs - b.startMs);
      localStarted = true;
      const ok = await finishLocalTake(
        {
          videoPath,
          moveVideo: generatedVideo,
          prepared,
          title: opts.name ?? defaultTitle,
          description: opts.description,
          expectedResult: opts.expectedResult,
          recordingKind: opts.recordingKind,
          narration: local,
          origin: hasFrames ? { kind: "capture", sourceName: "proof frames" } : { kind: "import", fileName: basename(videoPath) },
          json: opts.json,
        },
        {
          source: hasPairs
            ? { kind: "proof-before-after", pairCount: pairs.length, frameCount: renderFramePaths.length, holdSeconds: opts.holdSeconds, durationSeconds }
            : hasFrames
              ? { kind: "proof-frames", frameCount: renderFramePaths.length, holdSeconds: opts.holdSeconds, durationSeconds }
              : { kind: "proof-video" },
        },
      );
      if (!ok) process.exitCode = 1;
      return;
    }

    const uploaded = await uploadVideoToClipy(ctx, {
      videoPath,
      name: opts.name ?? defaultTitle,
      description: opts.description,
      narration: narrationNotes.length > 0 ? { notes: narrationNotes } : undefined,
      recordingKind: opts.recordingKind,
      expectedResult: opts.expectedResult,
      sourceVersion: `cli-proof/${VERSION}`,
      log,
    });
    if (verificationFor) {
      try {
        await ingestPostJson(
          ctx,
          `/api/v1/recordings/${encodeURIComponent(verificationFor)}/agent-activity`,
          {
            kind: "verification",
            source: "cli",
            verificationPublicId: uploaded.publicId,
          },
        );
      } catch (error) {
        throw new Error(
          `Proof uploaded at ${uploaded.shareUrl}, but linking it to ${verificationFor} failed: ${(error as Error).message}`,
        );
      }
    }
    if (opts.wait) {
      await waitForArtifacts(ctx, uploaded.publicId);
    }

    const source = hasPairs
      ? {
          kind: "proof-before-after",
          pairCount: pairs.length,
          frameCount: renderFramePaths.length,
          holdSeconds: opts.holdSeconds,
          durationSeconds,
        }
      : hasFrames
        ? {
            kind: "proof-frames",
            frameCount: renderFramePaths.length,
            holdSeconds: opts.holdSeconds,
            durationSeconds,
          }
        : { kind: "proof-video", container: uploaded.container };
    const markdown =
      opts.prMarkdown || checks.length > 0 || pairs.length > 0
        ? renderProofMarkdown({
            title: opts.name ?? defaultTitle,
            shareUrl: uploaded.shareUrl,
            contextUrl: uploaded.contextUrl,
            checks,
            pairs,
            frames: hasPairs
              ? []
              : frameCaptions
                  .map((caption, index) => ({ caption, atSeconds: frameMomentSeconds(index, opts.holdSeconds) }))
                  .filter((frame) => frame.caption),
          })
        : undefined;
    const at = (seconds: number) => ({ atSeconds: seconds, url: watchLinkAt(uploaded.shareUrl, seconds) });
    if (opts.json) {
      printJson({
        id: uploaded.publicId,
        shareUrl: uploaded.shareUrl,
        contextUrl: uploaded.contextUrl,
        sizeBytes: uploaded.sizeBytes,
        source,
        ...(verificationFor ? { verifies: verificationFor } : {}),
        ...(checks.length > 0
          ? {
              summary: checkSummary(checks),
              checks: checks.map((check) => ({
                claim: check.claim,
                verdict: check.verdict,
                ...(check.observed ? { observed: check.observed } : {}),
                ...at(check.atSeconds),
              })),
            }
          : {}),
        ...(pairs.length > 0
          ? {
              pairs: pairs.map((pair) => ({
                ...(pair.label ? { label: pair.label } : {}),
                before: { ...at(pair.beforeAtSeconds), ...pair.beforeSize },
                after: { ...at(pair.afterAtSeconds), ...pair.afterSize },
              })),
            }
          : {}),
        ...(markdown ? { markdown } : {}),
      });
    } else if (opts.prMarkdown && markdown) {
      // stdout is only the Markdown, so it pipes into `gh pr comment --body-file -`.
      process.stderr.write(`${c.green("✓")} proof uploaded: ${c.bold(uploaded.shareUrl)}\n`);
      process.stdout.write(markdown);
    } else {
      process.stdout.write(`${c.green("✓")} proof uploaded — ${c.bold(uploaded.shareUrl)}\n`);
      process.stdout.write(`${c.dim("agent context:")} ${uploaded.contextUrl}\n`);
      if (checks.length > 0) {
        const { passed, failed } = checkSummary(checks);
        process.stdout.write(`${c.dim("checks:")} ${passed} passed, ${failed} failed ${c.dim("(add --pr-markdown for the PR table)")}\n`);
      } else if (pairs.length > 0) {
        process.stdout.write(`${c.dim("before/after pairs:")} ${pairs.length} ${c.dim("(add --pr-markdown for the PR table)")}\n`);
      }
    }
  } catch (error) {
    failure = error as Error;
  } finally {
    if (generatedVideo || existsSync(tmpDir)) {
      rmSync(tmpDir, { recursive: true, force: true });
    }
    if (prepared && !localStarted) await releaseLocalOut(prepared.dir);
  }
  if (failure) die(failure.message);
}

// ---------------------------------------------------------------------------
// meet join: a bot joins a meeting as a guest, posts a recording notice, records
// the call on a private X display and uploads it like proof --video.
// ---------------------------------------------------------------------------

interface MeetJoinOpts {
  url: string;
  platform?: string;
  owner?: string;
  title?: string;
  maxSec: number;
  lobbySec: number;
  aloneSec: number;
  profileDir?: string;
  chrome?: string;
  outDir?: string;
  upload: boolean;
  json: boolean;
}

function findChrome(explicit: string | undefined): string | null {
  if (explicit) return existsSync(explicit) ? resolve(explicit) : null;
  for (const name of ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"]) {
    if (meetingHasCommand(name)) return name;
  }
  return null;
}

async function cmdMeetJoin(ctx: Ctx, opts: MeetJoinOpts): Promise<void> {
  if (process.platform !== "linux") {
    die("clipy meet join runs on Linux for now: it needs a private X display (Xvfb) and its own PulseAudio server.", 2);
  }
  if (opts.platform && !isMeetingPlatform(opts.platform)) die("--platform must be meet, teams or jitsi", 2);
  const link = parseMeetingLink(opts.url, opts.platform && isMeetingPlatform(opts.platform) ? opts.platform : undefined);
  if (!link.ok) die(link.error, 2);
  if (opts.upload) requireKey(ctx);
  const chrome = findChrome(opts.chrome);
  if (!chrome) die("clipy meet join needs Google Chrome or Chromium (or pass --chrome <path>).");
  for (const tool of ["ffmpeg", "Xvfb"]) {
    if (!meetingHasCommand(tool)) die(`clipy meet join needs ${tool} (Debian/Ubuntu: sudo apt install ${tool === "Xvfb" ? "xvfb" : "ffmpeg"}).`);
  }
  const keepDir = Boolean(opts.outDir) || !opts.upload;
  const outDir = resolve(opts.outDir ?? join(tmpdir(), `clipy-meeting-${randomUUID()}`));
  const log = (message: string) => {
    if (!opts.json) process.stderr.write(`${c.dim(message)}\n`);
  };
  log(`joining ${PLATFORM_NAMES[link.platform]} as a guest…`);
  const result = await joinMeeting({
    url: link.url,
    platform: link.platform,
    owner: opts.owner,
    maxMs: opts.maxSec * 1000,
    lobbyMs: opts.lobbySec * 1000,
    aloneMs: opts.aloneSec * 1000,
    profileDir: opts.profileDir ? resolve(opts.profileDir) : undefined,
    chrome,
    width: 1280,
    height: 720,
    outDir,
    log,
  });
  const meeting = {
    platform: result.platform,
    botName: result.botName,
    endReason: result.endReason,
    endReasonText: END_REASON_TEXT[result.endReason],
    durationMs: result.durationMs,
    participants: result.participants,
    speakers: result.speakers,
    ...(result.partial ? { partial: true } : {}),
    ...(result.error ? { error: result.error } : {}),
  };
  if (!result.file && result.rawFile) {
    // The meeting was recorded but the MP4 could not be finished (a full disk,
    // say). The raw capture is the only copy: keep it and say where it is.
    if (opts.json) {
      printJson({ ok: false, recorded: true, finished: false, rawFile: result.rawFile, meeting });
      process.exit(1);
    }
    die(
      `The meeting was recorded, but the MP4 could not be finished${result.error ? ` (${result.error})` : ""}.\n` +
        `The full recording is kept at ${result.rawFile}. Convert it with: ffmpeg -i ${result.rawFile} -c copy meeting.mp4, then: clipy upload meeting.mp4`,
    );
  }
  if (!result.file) {
    if (!keepDir) rmSync(outDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    const screenshot = keepDir ? result.screenshot : null;
    if (opts.json) {
      printJson({ ok: false, recorded: false, meeting, ...(screenshot ? { screenshot } : {}) });
      process.exit(1);
    }
    die(
      `${END_REASON_TEXT[result.endReason]}${result.error ? ` (${result.error})` : ""} Nothing was recorded.` +
        (screenshot ? `\nWhat the bot saw: ${screenshot}` : ""),
    );
  }
  log(`${END_REASON_TEXT[result.endReason]} Recorded ${fmtDuration(result.durationMs / 1000)}.`);
  if (result.partial) log(`recording stopped early${result.error ? ` (${result.error})` : ""}; uploading what was captured.`);
  if (!opts.upload) {
    if (opts.json) {
      printJson({ file: result.file, speakersFile: result.sidecar, sizeBytes: result.sizeBytes, meeting });
    } else {
      process.stdout.write(`${c.green("✓")} meeting recorded: ${c.bold(result.file)}\n`);
      process.stdout.write(`${c.dim("speaker timeline:")} ${result.sidecar}\n`);
    }
    return;
  }
  let uploaded: UploadedRecording;
  try {
    uploaded = await uploadVideoToClipy(ctx, {
      videoPath: result.file,
      name: opts.title ?? `${PLATFORM_NAMES[result.platform]} meeting, ${new Date().toISOString().slice(0, 10)}`,
      nameIsUserProvided: Boolean(opts.title),
      recordingKind: "discussion_talk",
      sourceVersion: `cli-meet/${VERSION}`,
      log,
    });
  } catch (error) {
    const fail: (code: string, message: string, remediation: string, partial: Record<string, unknown>) => never = (
      code,
      message,
      remediation,
      partial,
    ) => failure({ json: opts.json, die }, code, message, remediation, 1, partial);
    const message = (error as Error).message;
    const status = (error as { status?: number }).status;
    const local = { file: result.file, speakersFile: result.sidecar, meeting };
    // A coded pending answer from /complete names a recording that exists or is
    // being committed (AGENTS.md: an upload that may have committed is never a
    // plain failure). Uploading the file again would create a duplicate.
    const stranded = (error as { publicId?: string }).publicId;
    if (stranded) {
      const partial = { id: stranded, shareUrl: `${ctx.apiUrl}/video/${stranded}`, ...local };
      if ((error as { code?: string }).code === "access_mode_pending") {
        fail(
          "sharing_not_applied",
          `uploaded as ${stranded}, but its sharing could not be applied, so it may still be readable at the account's default access`,
          `Do not upload again. Set the sharing on the existing recording: clipy share ${stranded} private`,
          partial,
        );
      }
      fail(
        "upload_unconfirmed",
        `uploaded as ${stranded}, but the server did not confirm its completion: ${message}`,
        `Do not upload again; the recording exists. Check it with: clipy show ${stranded}`,
        partial,
      );
    }
    const keep = `The meeting recording is kept at ${result.file}.`;
    if (status === 401) fail("auth_required", message, `Run \`clipy login\` to set a new key, then upload it with: clipy upload ${result.file}. ${keep}`, local);
    if (status === 429 || (status === 403 && /pro|allowance|recordings or|minutes/i.test(message))) {
      fail("quota_exceeded", message, `Report the limit to the user and stop; retrying only burns it. ${keep}`, local);
    }
    if (status === 403) {
      fail("wrong_scope", message, `The key needs "ingest": run \`clipy login\` again, then: clipy upload ${result.file}. ${keep}`, local);
    }
    fail("unknown", message, `Nothing reached your library. ${keep} Upload it once with: clipy upload ${result.file}`, local);
  }
  if (!keepDir) rmSync(outDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  if (opts.json) {
    printJson({
      id: uploaded.publicId,
      shareUrl: uploaded.shareUrl,
      contextUrl: uploaded.contextUrl,
      sizeBytes: uploaded.sizeBytes,
      meeting,
    });
  } else {
    process.stdout.write(`${c.green("✓")} meeting uploaded: ${c.bold(uploaded.shareUrl)}\n`);
    process.stdout.write(`${c.dim("agent context:")} ${uploaded.contextUrl}\n`);
  }
}

/**
 * Blank-frame heuristic. We can't decode pixels without a dependency, so JPEG
 * size per megapixel is our stddev/complexity proxy: a uniform "still
 * compiling" screen compresses to a tiny JPEG, real UI to a much larger one.
 * Calibrated at quality 30 on a 1280×720 viewport — solid colours, a bare
 * "Compiling…" line, and a lone spinner all land ~6.7–7.0 KB/MP; a real page
 * with a header, nav, text and a table is ~22 KB/MP. 12 KB/MP sits well clear
 * of both, biased to treat splash/compile screens as blank.
 */
function isBlankFrame(jpeg: Buffer, width: number, height: number): boolean {
  const px = Math.max(1, width * height);
  const bytesPerMegapixel = (jpeg.length / px) * 1_000_000;
  return bytesPerMegapixel < 12_000;
}

/**
 * Poll cheap JPEG screenshots until the frame has real content (not the blank
 * t=0 a still-compiling dev server shows) or a 10s cap, so the capture clock —
 * and every note anchored to it — starts on the first meaningful frame, not on
 * a blank one. Returns the ms spent waiting; logs when it waited meaningfully.
 */
async function waitForFirstPaint(
  page: PwPage,
  size: { width: number; height: number },
  log: (m: string) => void,
): Promise<number> {
  const CAP_MS = 10_000;
  const POLL_MS = 250;
  const start = Date.now();
  for (;;) {
    let blank = true;
    try {
      const buf = await page.screenshot({ type: "jpeg", quality: 30 });
      blank = isBlankFrame(buf, size.width, size.height);
    } catch {
      blank = true; // screenshot failed (page not ready yet) — keep waiting
    }
    if (!blank) break;
    if (Date.now() - start >= CAP_MS) {
      log(
        c.yellow(
          `no meaningful paint after ${Math.round(CAP_MS / 1000)}s — starting the clock anyway (a blank app shell is fine)`,
        ),
      );
      break;
    }
    await page.waitForTimeout(POLL_MS);
  }
  const waited = Date.now() - start;
  if (waited >= POLL_MS * 2) log(c.dim(`waited ${(waited / 1000).toFixed(1)}s for first meaningful paint`));
  return waited;
}

// --- Auth capture (--storage-state / --init-script / --cookie / --local-storage)
// Seed a logged-in session into the headless browser BEFORE it navigates.
// Recording an authenticated SPA otherwise loses a race: seeding localStorage
// AFTER visiting a guarded route lets the app's route guard redirect to a login
// page before storage exists. Playwright's storageState + init scripts + cookies
// all take effect before any page script, which structurally avoids that.
// The parent CLI validates these up front (fast, clear errors) and the raw specs
// ride RecordOpts/SessionState so the detached daemon — a separate process that
// re-reads state from disk — can re-parse and apply them itself.

interface AuthCapture {
  storageStatePath?: string;
  initScriptPath?: string;
  cookieSpecs: string[];
  localStorageSpecs: string[];
}

/** Parse one `--cookie` value into a Playwright cookie. Grammar:
 *  `name=value[; Domain=d; Path=p; Secure; HttpOnly; SameSite=Lax]`. The first
 *  `;`-segment is name=value (split on the first `=`); later segments are
 *  case-insensitive attributes. Without a Domain we url-scope the cookie to the
 *  target; with one we domain-scope it. Throws on a malformed spec so the parent
 *  can turn it into a die(2). */
function parseCookieSpec(spec: string, targetUrl: string): PwCookie {
  const segments = spec.split(";").map((s) => s.trim()).filter(Boolean);
  if (segments.length === 0) throw new Error(`--cookie "${spec}" is empty`);
  const eq = segments[0].indexOf("=");
  if (eq < 1) throw new Error(`--cookie "${spec}" must start with name=value`);
  const name = segments[0].slice(0, eq).trim();
  const value = segments[0].slice(eq + 1).trim();
  if (!name) throw new Error(`--cookie "${spec}" has an empty name`);
  let domain: string | undefined;
  let path: string | undefined;
  let secure = false;
  let httpOnly = false;
  let sameSite: "Strict" | "Lax" | "None" | undefined;
  for (const seg of segments.slice(1)) {
    const aEq = seg.indexOf("=");
    const attr = (aEq >= 0 ? seg.slice(0, aEq) : seg).trim().toLowerCase();
    const aVal = aEq >= 0 ? seg.slice(aEq + 1).trim() : "";
    switch (attr) {
      case "domain": domain = aVal; break;
      case "path": path = aVal; break;
      case "secure": secure = true; break;
      case "httponly": httpOnly = true; break;
      case "samesite": {
        const s = aVal.toLowerCase();
        sameSite = s === "strict" ? "Strict" : s === "none" ? "None" : "Lax";
        break;
      }
      default:
        throw new Error(
          `--cookie "${spec}": unknown attribute "${attr}" (accepted: Domain, Path, Secure, HttpOnly, SameSite)`,
        );
    }
  }
  if (domain) {
    return { name, value, domain, path: path || "/", secure, httpOnly, ...(sameSite ? { sameSite } : {}) };
  }
  return { name, value, url: targetUrl };
}

/** Parse one `--local-storage` value ("key=value"; value may be empty). */
function parseLocalStorageSpec(spec: string): [string, string] {
  const eq = spec.indexOf("=");
  if (eq < 1) throw new Error(`--local-storage "${spec}" must be key=value`);
  return [spec.slice(0, eq), spec.slice(eq + 1)];
}

/** The single init script that seeds localStorage. Each pair is origin-guarded
 *  so it never leaks into an unexpected origin the page might navigate to, and
 *  runs before page scripts so route guards see the storage on first paint. */
function localStorageInitScript(pairs: [string, string][], origin: string): string {
  return pairs
    .map(
      ([k, v]) =>
        `if (location.origin === ${JSON.stringify(origin)}) localStorage.setItem(${JSON.stringify(k)}, ${JSON.stringify(v)});`,
    )
    .join("\n");
}

/** Validate the auth-capture flags in the PARENT process — before launching a
 *  browser or daemonizing — so an agent gets an instant, precise usage error
 *  instead of a cryptic daemon-log failure. NEVER prints the storage-state
 *  contents: it holds live credentials; only a shape warning is emitted. */
function validateAuthCapture(auth: AuthCapture, targetUrl: string): void {
  if (auth.storageStatePath) {
    let raw: string;
    try {
      raw = readFileSync(auth.storageStatePath, "utf8");
    } catch {
      die(`--storage-state file not found or unreadable: ${auth.storageStatePath}`, 2);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      die(`--storage-state is not valid JSON: ${auth.storageStatePath}`, 2);
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      die(`--storage-state must be a Playwright storageState JSON object: ${auth.storageStatePath}`, 2);
    }
    if (!("cookies" in parsed) && !("origins" in parsed)) {
      process.stderr.write(
        `${c.yellow("warning:")} --storage-state has neither "cookies" nor "origins" — it may not be a Playwright storageState file\n`,
      );
    }
  }
  if (auth.initScriptPath) {
    try {
      statSync(auth.initScriptPath);
    } catch {
      die(`--init-script file not found: ${auth.initScriptPath}`, 2);
    }
  }
  // Parse the cookie / local-storage specs now purely to surface grammar errors
  // up front; the values are re-parsed where they're applied.
  for (const spec of auth.cookieSpecs) {
    try {
      parseCookieSpec(spec, targetUrl);
    } catch (e) {
      die((e as Error).message, 2);
    }
  }
  for (const spec of auth.localStorageSpecs) {
    try {
      parseLocalStorageSpec(spec);
    } catch (e) {
      die((e as Error).message, 2);
    }
  }
}

/** Apply cookies, seeded localStorage, and the user init script to a freshly
 *  created context, in that order, BEFORE newPage()/goto. --storage-state is
 *  applied by the caller at newContext() time (Playwright takes the file path
 *  directly), not here. Re-parses the raw specs the parent already validated. */
async function applyAuthCapture(context: PwContext, auth: AuthCapture, targetUrl: string): Promise<void> {
  const cookies = auth.cookieSpecs.map((s) => parseCookieSpec(s, targetUrl));
  if (cookies.length) await context.addCookies(cookies);
  const pairs = auth.localStorageSpecs.map(parseLocalStorageSpec);
  if (pairs.length) {
    await context.addInitScript({ content: localStorageInitScript(pairs, new URL(targetUrl).origin) });
  }
  if (auth.initScriptPath) await context.addInitScript({ path: auth.initScriptPath });
}

/** Validate a --user-data-dir before launch. It must exist, must be a user-data
 *  ROOT (not a Chrome PROFILE subdir — Chromium would silently mint a blank
 *  logged-out Default inside it), and, in direct-open mode (no --profile-directory),
 *  must not be a profile a live Chrome is holding open. With a profileName the
 *  named subdir must exist; the live-lock is handled by the copy path (a warn),
 *  not a refusal, since we never open the real root. die(2) on any miss. */
function validateUserDataDir(dir: string, profileName?: string): void {
  let st;
  try {
    st = statSync(dir);
  } catch {
    die(`--user-data-dir not found: ${dir} (create it, or use a copy of a logged-in profile)`, 2);
  }
  if (!st.isDirectory()) die(`--user-data-dir is not a directory: ${dir}`, 2);
  // Reject a Chrome PROFILE directory passed as the root. Chrome stores profiles
  // as subdirs (Default, Profile 1, …) of the user-data ROOT (which holds
  // 'Local State'); pointing --user-data-dir at a profile makes Chromium treat it
  // as a root and create a blank Default inside the real profile.
  const base = basename(dir);
  const looksLikeProfileName = /^(Default|Profile \d+)$/.test(base);
  const hasProfileFiles =
    existsSync(join(dir, "Preferences")) ||
    existsSync(join(dir, "Cookies")) ||
    existsSync(join(dir, "History"));
  if (looksLikeProfileName || (hasProfileFiles && !existsSync(join(dir, "Local State")))) {
    die(
      `--user-data-dir looks like a Chrome PROFILE directory, not a user-data root: ${dir}\n` +
        `Pass the PARENT directory (the one containing 'Local State') plus --profile-directory '${looksLikeProfileName ? base : "<name>"}'.`,
      2,
    );
  }
  if (profileName != null) {
    // Copy mode: the named profile subdir must exist inside the root.
    if (!existsSync(join(dir, profileName))) {
      const profiles = (() => {
        try {
          return readdirSync(dir, { withFileTypes: true })
            .filter((e) => e.isDirectory() && /^(Default|Profile \d+)$/.test(e.name))
            .map((e) => e.name);
        } catch {
          return [];
        }
      })();
      die(
        `--profile-directory '${profileName}' not found under ${dir}` +
          (profiles.length ? ` (available: ${profiles.join(", ")})` : "") +
          `\nFind the exact folder name at chrome://version → "Profile Path".`,
        2,
      );
    }
    return; // the copy path handles a running Chrome (a warn), never opens the root
  }
  // Direct-open mode: refuse a profile a live Chrome is holding open.
  for (const lock of ["SingletonLock", "SingletonSocket"]) {
    if (existsSync(join(dir, lock))) {
      die(
        `--user-data-dir looks like a live/locked Chrome profile (${lock} present): ${dir}\n` +
          `Never point Clipy at a running Chrome's profile — Chrome locks it while open. Close that Chrome, or use a COPY / a dedicated logged-in profile dir.`,
        2,
      );
    }
  }
  // A bare --user-data-dir at a REAL Chrome installation opens its Default profile
  // IN PLACE — the recording browser can write to it. Warn (don't refuse: a quit
  // Chrome is a legitimate, if lossy, way to record). Scratch/dedicated roots have
  // no Local State + Default/Preferences pair and stay silent.
  if (existsSync(join(dir, "Local State")) && existsSync(join(dir, "Default", "Preferences"))) {
    process.stderr.write(
      `${c.yellow("warning:")} this opens your real Chrome Default profile in place — the recording browser can write to it; ` +
        `prefer --profile-directory '<name>' (records an ephemeral copy, original untouched) or --source mac-screen\n`,
    );
  }
}

// --- --profile-directory: copy a named Chrome profile into a scratch root ----
// Playwright's launchPersistentContext ignores --profile-directory (verified: the
// switch is stripped and Default is always loaded), so selecting a named profile
// means making it the Default of the root we open. We COPY <root>/<name> into a
// temp scratch root's Default/ (+ the root's 'Local State') and launch against
// that. The user's real profile is never opened or written. LOUD by design — this
// whole track exists because silent profile substitution is the enemy.

const PROFILE_COPY_PREFIX = "clipy-profile-";
// Bulk cache dirs — identity lives in Cookies / Login Data / Local Storage /
// Preferences, so we skip these to keep the copy small.
const PROFILE_SKIP_TOP = new Set(["Cache", "Code Cache", "GPUCache"]);
const SW_CACHE_FRAGMENT = join("Service Worker", "CacheStorage");

/** Bytes we'll actually copy (identity, minus the skipped cache dirs). */
function profileCopyableSize(profileDir: string): number {
  let total = 0;
  const walk = (p: string, top: boolean): void => {
    let entries;
    try {
      entries = readdirSync(p, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (top && (e.name.startsWith("Singleton") || PROFILE_SKIP_TOP.has(e.name))) continue;
      const full = join(p, e.name);
      if (full.includes(SW_CACHE_FRAGMENT)) continue;
      try {
        if (e.isDirectory()) walk(full, false);
        else total += statSync(full).size;
      } catch {
        // unreadable — skip
      }
    }
  };
  walk(profileDir, true);
  return total;
}

/** Copy <userDataDir>/<profileName> into a fresh 0700 scratch root's Default/
 *  (plus the root's 'Local State'), skipping Singleton-locks and cache dirs.
 *  Prints the loud disclosure and a running-Chrome warning. Best-effort per
 *  top-level entry, so a locked file loses only that entry. Returns the scratch
 *  root to launch against. */
function copyProfileToScratchRoot(
  userDataDir: string,
  profileName: string,
  log: (m: string) => void,
): string {
  const srcProfile = join(userDataDir, profileName);
  if (existsSync(join(userDataDir, "SingletonLock")) || existsSync(join(userDataDir, "SingletonSocket"))) {
    log(
      c.yellow(
        "warning: Chrome appears to be running — in-use databases may copy inconsistently; quit Chrome for a guaranteed-clean copy",
      ),
    );
  }
  const size = profileCopyableSize(srcProfile);
  // LOUD, always — the user must know their profile is being copied (never silent).
  log(
    `${c.dim("→")} copying profile '${profileName}' (${fmtBytes(size)}) into a temporary recording root — ` +
      `your real profile is never modified; the copy carries your logged-in identity and is deleted after upload`,
  );
  // FALSE-IDENTITY GUARD (macOS): Chrome encrypts its cookies with a Keychain key
  // scoped to "Chrome Safe Storage", but the recorder runs Playwright's Chromium,
  // which reads "Chromium Safe Storage" — so a copied real-Chrome profile can open
  // LOOKING like the user (bookmarks, prefs, localStorage) while being silently
  // signed out. That's the exact class --profile-directory exists to prevent, so it
  // is a loud warning, never a docs footnote.
  if (process.platform === "darwin") {
    log(
      c.yellow(
        "warning: On macOS, cookie-based logins in a real Chrome profile may not decrypt under the recorder's Chromium " +
          "(Chrome and Chromium use different Keychain keys) — localStorage/Preferences sessions survive. " +
          "If the recording lands logged out, that's why: record your real browser with --source mac-screen, " +
          "or drive your own browser and attach evidence with --observed/--verdict.",
      ),
    );
  }
  const scratchRoot = join(tmpdir(), `${PROFILE_COPY_PREFIX}${randomUUID()}`);
  mkdirSync(scratchRoot, { recursive: true });
  try {
    chmodSync(scratchRoot, 0o700);
  } catch {
    // best-effort on platforms without POSIX modes
  }
  const destDefault = join(scratchRoot, "Default");
  mkdirSync(destDefault, { recursive: true });
  const skipped: string[] = [];
  for (const entry of readdirSync(srcProfile, { withFileTypes: true })) {
    const name = entry.name;
    if (name.startsWith("Singleton") || PROFILE_SKIP_TOP.has(name)) continue;
    try {
      cpSync(join(srcProfile, name), join(destDefault, name), {
        recursive: true,
        // Skip the bulk CacheStorage nested under Service Worker.
        filter: (s) => !s.includes(SW_CACHE_FRAGMENT),
      });
    } catch {
      skipped.push(name); // locked/unreadable — best-effort
    }
  }
  // 'Local State' lives at the root and carries the os_crypt key Linux uses to
  // decrypt Cookies/Login Data (harmless elsewhere — macOS keys off the Keychain).
  try {
    if (existsSync(join(userDataDir, "Local State"))) {
      cpSync(join(userDataDir, "Local State"), join(scratchRoot, "Local State"));
    }
  } catch {
    // best-effort
  }
  if (skipped.length) {
    log(
      c.yellow(
        `note: skipped ${skipped.length} locked/unreadable profile entr${skipped.length === 1 ? "y" : "ies"} (${skipped.join(", ")})`,
      ),
    );
  }
  return scratchRoot;
}

/** Remove stranded profile copies (a SIGKILL between copy and cleanup can leave
 *  one). Swept at the start of every record/session start. Best-effort. */
function sweepStaleProfileCopies(): void {
  const now = Date.now();
  let entries;
  try {
    entries = readdirSync(tmpdir(), { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (!e.isDirectory() || !e.name.startsWith(PROFILE_COPY_PREFIX)) continue;
    const full = join(tmpdir(), e.name);
    try {
      if (now - statSync(full).mtimeMs > 24 * 3600 * 1000) rmSync(full, { recursive: true, force: true });
    } catch {
      // best-effort
    }
  }
}

/** Launch a recording context. With userDataDir: a PERSISTENT context bound to
 *  that dir (launchPersistentContext — it IS the context, there's no separate
 *  browser; recordVideo/init-scripts/cookies still apply). Without: an ephemeral
 *  browser + newContext (storageState only applies here). Either way the caller
 *  gets {context, browser} — browser is null in persistent mode, and closing the
 *  context tears down that browser. */
async function launchRecordingContext(
  chromium: PwChromium,
  opts: {
    userDataDir?: string;
    viewport: { width: number; height: number };
    recordVideoDir: string;
    args: string[];
    storageStatePath?: string;
    /** The caller handles Ctrl-C, SIGTERM and SIGHUP itself (it stops early and
     *  keeps the take), so Playwright must not kill the browser on them. */
    callerHandlesSignals?: boolean;
  },
): Promise<{ context: PwContext; browser: PwBrowser | null }> {
  const recordVideo = { dir: opts.recordVideoDir, size: opts.viewport };
  const signals = opts.callerHandlesSignals ? { handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false } : {};
  if (opts.userDataDir) {
    const context = await chromium.launchPersistentContext(opts.userDataDir, {
      headless: true,
      viewport: opts.viewport,
      recordVideo,
      args: opts.args,
      ...signals,
    });
    return { context, browser: null };
  }
  const browser = await chromium.launch({ headless: true, args: opts.args, ...signals });
  const context = await browser.newContext({
    viewport: opts.viewport,
    recordVideo,
    ...(opts.storageStatePath ? { storageState: opts.storageStatePath } : {}),
  });
  return { context, browser };
}

interface RecordOpts {
  url: string;
  forSec: number;
  name?: string;
  description?: string;
  recordingKind?: string;
  /** What the recorder expected to happen (--expected). Optional. */
  expectedResult?: string;
  notes: ParsedNote[];
  viewports: ViewportSpec[] | null;
  width: number;
  height: number;
  wait: boolean;
  json: boolean;
  auth: AuthCapture;
  /** --user-data-dir: launch a persistent context bound to this profile dir
   *  (web only; exclusive with --storage-state). */
  userDataDir?: string;
  /** --profile-directory: a named profile subdir inside userDataDir; copied into
   *  a scratch root's Default before launch (only meaningful with userDataDir). */
  profileDirectory?: string;
  /** --local: build the AREC on this machine instead of uploading. */
  local?: { out?: string; force?: boolean };
}

async function cmdRecord(ctx: Ctx, opts: RecordOpts): Promise<void> {
  // Validate the target URL up front — a headless browser will happily hang on
  // a typo'd or non-http(s) URL otherwise.
  let target: URL;
  try {
    target = new URL(opts.url);
  } catch {
    die(`invalid --url: ${opts.url}`, 2);
  }
  if (target.protocol !== "http:" && target.protocol !== "https:") {
    die(`--url must be http(s), got ${target.protocol}`, 2);
  }
  validateAuthCapture(opts.auth, target.href); // usage errors (exit 2) before auth/browser
  if (opts.userDataDir) validateUserDataDir(opts.userDataDir, opts.profileDirectory);
  if (!opts.local) requireKey(ctx); // fail fast before we spin up a browser
  sweepStaleProfileCopies(); // clear any profile copy a prior SIGKILL stranded

  const chromium = await loadChromium();
  const tmpDir = join(tmpdir(), `clipy-record-${randomUUID()}`);

  const log = (m: string) => {
    if (!opts.json) process.stderr.write(`${m}\n`);
  };

  // Multi-viewport mode records every size sequentially into ONE video; the
  // frame is sized to the largest viewport and smaller passes letterbox
  // inside it. Each pass emits an auto note so the transcript chapters the
  // passes ("Viewport mobile (390×844)" …).
  const passes: ViewportSpec[] = opts.viewports ?? [
    { width: opts.width, height: opts.height, label: `${opts.width}×${opts.height}` },
  ];
  const frame = {
    width: Math.max(...passes.map((v) => v.width)),
    height: Math.max(...passes.map((v) => v.height)),
  };

  // A pass-scoped note ("pass3: …") that names a pass we won't record is almost
  // always a mistake — fail fast before spinning up the browser.
  const maxRef = maxPassRef(opts.notes);
  if (maxRef > passes.length) {
    die(
      `--note "pass${maxRef}: …" refers to pass ${maxRef}, but this recording has ${passes.length} pass${passes.length === 1 ? "" : "es"}` +
        `${opts.viewports ? "" : " (pass-scoped notes are for --viewports; use an absolute timestamp otherwise)"}`,
      2,
    );
  }

  // --local: config, provider, ffmpeg and --out are settled before the browser
  // records anything, so none of them can cost the take afterwards.
  const prepared = opts.local
    ? await prepareLocalOrExit({ out: opts.local.out, force: opts.local.force, json: opts.json })
    : undefined;
  mkdirSync(tmpDir, { recursive: true });

  // --profile-directory ⇒ copy the named profile into a scratch root's Default and
  // launch against THAT (Playwright can't select a named profile in-place). The
  // copy is disclosed loudly and cleaned up in the finally below. Always writes
  // the disclosure to stderr, even under --json (no silent profile substitution).
  let profileScratchRoot: string | undefined;
  const launchUserDataDir = (() => {
    if (opts.userDataDir && opts.profileDirectory) {
      profileScratchRoot = copyProfileToScratchRoot(
        opts.userDataDir,
        opts.profileDirectory,
        (m) => process.stderr.write(`${m}\n`),
      );
      return profileScratchRoot;
    }
    return opts.userDataDir;
  })();

  // --local: Ctrl-C, SIGTERM or SIGHUP end the capture early and the take is
  // still built (Playwright is told not to kill the browser on them).
  let stopEarly = () => {};
  let stoppedEarly = false;
  const stopRequested = new Promise<void>((resolveStop) => {
    stopEarly = () => {
      if (!stoppedEarly) log(c.dim("stopping early; building the take…"));
      stoppedEarly = true;
      resolveStop();
    };
  });
  const releaseSignals = opts.local ? onStopSignal(() => stopEarly()) : () => {};

  let uploaded: UploadedRecording | null = null;
  const autoNotes: NarrationNote[] = [];
  // The real start of each pass, measured from the capture clock (index 0 =
  // pass 1). Pass-scoped notes anchor to these actual times, not fixed guesses.
  const passStartsMs: number[] = [];
  let capturedLocally = false;
  try {
    // --- Capture -----------------------------------------------------------
    let videoPath: string;
    log(`${c.dim(opts.userDataDir ? "launching chromium (persistent profile)…" : "launching headless chromium…")}`);
    // Cloud sandboxes / CI containers run as root where Chromium's own sandbox
    // can't initialize; this is a user-driven capture of a URL they chose, so the
    // browser sandbox isn't a trust boundary here. --user-data-dir ⇒ a persistent
    // context (its own browser); else an ephemeral browser + context.
    const { context, browser } = await launchRecordingContext(chromium, {
      userDataDir: launchUserDataDir,
      viewport: frame,
      recordVideoDir: tmpDir,
      args: ["--no-sandbox", "--disable-dev-shm-usage"],
      storageStatePath: opts.auth.storageStatePath,
      callerHandlesSignals: Boolean(opts.local),
    });
    // A wait that a stop signal (--local only) cuts short.
    const hold = (page: PwPage, ms: number) => Promise.race([page.waitForTimeout(ms), stopRequested]);
    try {
      // Seed cookies/localStorage/init-script before the first navigation. These
      // compose with a persistent profile too; --storage-state does not (rejected
      // together at parse time).
      await applyAuthCapture(context, opts.auth, target.href);
      const page = context.pages()[0] ?? (await context.newPage());
      // captureStart is set AFTER the first meaningful paint (below), so notes
      // and pass marks aren't anchored to the blank t=0 a compiling app shows.
      let captureStart = 0;
      for (const [i, vp] of passes.entries()) {
        if (stoppedEarly) break;
        if (opts.viewports) {
          await page.setViewportSize({ width: vp.width, height: vp.height }).catch(() => {});
          log(`${c.dim(`viewport ${vp.label}…`)}`);
        }
        log(`${c.dim(`opening ${target.href}…`)}`);
        try {
          await page.goto(target.href, { waitUntil: "load", timeout: 30_000 });
        } catch {
          // A slow SPA may not fire 'load' — keep recording anyway; the agent
          // asked to capture whatever is on screen for --for seconds.
          log(c.yellow(`page load timed out; recording current state anyway`));
        }
        // Gate the capture clock on first meaningful paint (once, on pass 1).
        if (i === 0) {
          await waitForFirstPaint(page, frame, log);
          captureStart = Date.now();
        }
        const passStart = Date.now() - captureStart;
        passStartsMs[i] = passStart;
        if (opts.viewports) {
          autoNotes.push({
            startMs: passStart,
            // "pass N/M start" is a deterministic, machine-parseable tag so
            // downstream key-moment alignment knows exactly where each pass began.
            text: `[auto] Viewport pass ${i + 1}/${passes.length} start: ${vp.label}`,
          });
        }
        log(`${c.dim(`recording for ${opts.forSec}s…`)}`);
        if (opts.viewports) {
          // Slow scroll through the page so each size shows real layout, not
          // just the fold. Scroll in ~6 steps across the pass duration.
          const steps = 6;
          const stepMs = (opts.forSec * 1000) / steps;
          for (let s = 0; s < steps && !stoppedEarly; s++) {
            await hold(page, stepMs);
            await page.mouse.wheel(0, Math.round(vp.height * 0.7)).catch(() => {});
          }
        } else {
          await hold(page, opts.forSec * 1000);
        }
      }
      const video = page.video();
      // Close the page then context so Playwright finalizes + flushes the WebM.
      await page.close();
      await context.close();
      if (!video) throw new Error("browser did not produce a video (recordVideo unavailable)");
      videoPath = await video.path();
    } finally {
      // Persistent mode has no separate browser — closing the context (above, or
      // here on an early throw) tears down its Chromium.
      if (browser) await browser.close().catch(() => {});
      else await context.close().catch(() => {});
    }

    // --- Upload ------------------------------------------------------------
    const notes = [...autoNotes, ...resolveNarrationNotes(opts.notes, passStartsMs)].sort(
      (a, b) => a.startMs - b.startMs,
    );
    if (opts.local) {
      // --local: the same capture, built into an AREC here instead of uploaded.
      // A failure from here on keeps the video in the take folder.
      capturedLocally = true;
      releaseSignals();
      await finishLocalTake(
        {
          videoPath,
          moveVideo: true,
          prepared,
          title: opts.name ?? `Recording of ${target.href}`,
          description: opts.description,
          expectedResult: opts.expectedResult,
          recordingKind: opts.recordingKind,
          narration: localNarration(notes),
          origin: { kind: "capture", sourceName: target.href },
          json: opts.json,
        },
        { source: { kind: "web", url: target.href } },
      );
      return;
    }
    uploaded = await uploadVideoToClipy(ctx, {
      videoPath,
      name: opts.name,
      description: opts.description,
      recordingKind: opts.recordingKind,
      expectedResult: opts.expectedResult,
      narration: notes.length ? { notes } : undefined,
      log,
    });
  } finally {
    releaseSignals();
    // A --local take that never captured anything leaves no empty folder.
    if (prepared && !capturedLocally) await releaseLocalOut(prepared.dir);
    try {
      rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // best-effort temp cleanup
    }
    if (profileScratchRoot) {
      try {
        rmSync(profileScratchRoot, { recursive: true, force: true });
      } catch {
        // best-effort — the 24h sweep will catch a stranded copy
      }
    }
  }

  if (!uploaded) return; // --local printed its own result
  if (opts.wait && uploaded.publicId) {
    log(`${c.dim("waiting for transcript…")}`);
    await waitForArtifacts(ctx, uploaded.publicId).catch(() => {
      log(c.yellow("artifacts not ready yet — they'll finish in the background"));
    });
  }

  if (opts.json) {
    printJson({
      id: uploaded.publicId,
      shareUrl: uploaded.shareUrl,
      contextUrl: uploaded.contextUrl,
      sizeBytes: uploaded.sizeBytes,
    });
    return;
  }
  process.stdout.write(`${c.green("✓")} recorded — ${c.bold(uploaded.shareUrl)}\n`);
  process.stdout.write(`${c.dim("agent context:")} ${uploaded.contextUrl}\n`);
  process.stdout.write(
    `${c.dim("next:")} clipy context ${uploaded.publicId}  ·  clipy transcript ${uploaded.publicId}\n`,
  );
}

/** Poll until the transcript reaches a terminal state (or ~5 min elapse). */
/**
 * waitForArtifacts without the exits: returns null once the transcript is
 * terminal (or the five-minute deadline passes, as waitForArtifacts does) and
 * an error message instead of calling die(). For callers whose real work has
 * already succeeded and must not be reported as failed.
 */
async function waitForArtifactsSafely(ctx: Ctx, publicId: string): Promise<string | null> {
  const key = ctx.apiKey;
  if (!key) return "no API key";
  const url = `${ctx.apiUrl}/api/v1/recordings/${encodeURIComponent(publicId)}/transcript`;
  const deadline = Date.now() + 300_000;
  const terminal = new Set(["ready", "failed", "none"]);
  for (;;) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
      const res = await fetch(url, {
        headers: { Authorization: `Bearer ${key}`, Accept: "application/json", "User-Agent": `clipy-cli/${VERSION}` },
        signal: controller.signal,
      });
      if (!res.ok) return `HTTP ${res.status}`;
      const body = (await res.json()) as Json;
      if (terminal.has(String(body.status))) return null;
    } catch (e) {
      return (e as Error).name === "AbortError" ? "request timed out" : (e as Error).message;
    } finally {
      clearTimeout(timer);
    }
    if (Date.now() >= deadline) return null;
    await new Promise((r) => setTimeout(r, 3000));
  }
}

async function waitForArtifacts(ctx: Ctx, publicId: string): Promise<void> {
  const pid = encodeURIComponent(publicId);
  const deadline = Date.now() + 300_000;
  const terminal = new Set(["ready", "failed", "none"]);
  for (;;) {
    const t = await apiJson(ctx, `/api/v1/recordings/${pid}/transcript`);
    if (terminal.has(String(t.status))) return;
    if (Date.now() >= deadline) return;
    await new Promise((r) => setTimeout(r, 3000));
  }
}

// ---------------------------------------------------------------------------
// Session mode — "the agent works, Clipy is the camera crew."
//
//   clipy session start --url <app>     start recording in a detached daemon
//   clipy mark "reproduced the bug"     drop a timestamped note (live clock)
//   clipy session stop                  finalize + upload; marks become the
//                                       recording's narration → transcript
//   clipy session abort                 discard everything, upload nothing
//
// The daemon is this same binary re-invoked with a hidden __session-daemon
// command, detached from the parent so `session start` returns immediately
// while Chromium keeps recording. Control is file-based (portable everywhere
// Node runs): the daemon polls a control file for stop/abort, `clipy mark`
// appends JSON lines to a marks file, and all state lives in a session file
// keyed by the working directory (one active session per workspace).
//
// Safety rails (enforced here, not by prompts): a mandatory max duration
// (default 600s, hard cap 1800s) auto-stops AND UPLOADS the partial result;
// abort/error paths clean up both local temp files and the server-side
// upload session; a crashed daemon is detected via pid-liveness and cleared.
// ---------------------------------------------------------------------------

interface SessionResult {
  publicId: string;
  shareUrl: string;
  contextUrl: string;
  sizeBytes: number;
}

interface SessionState {
  version: 1;
  /** 'web' (default) = local Playwright daemon; 'mac' = the desktop app's
   *  agent bridge owns the recording and this file only routes the verbs;
   *  'chrome-for-clipy' = the daemon attaches to the persistent Chrome for
   *  Clipy instance and records one tab via the recorder-page capture engine
   *  (tab video + tab audio, no picker). Everything except the capture engine
   *  (control server, marks, upload) is the web daemon path. */
  kind?: "web" | "mac" | "chrome-for-clipy" | "chrome-extension" | "linux-screen";
  /** chrome-for-clipy / chrome-extension: the CDP port of Chrome for Clipy. */
  chromePort?: number;
  /** linux-screen: the X display recorded (":0", or the virtual one once the
   *  daemon has started it). */
  xDisplay?: string;
  /** linux-screen: start a private Xvfb display of this size and record it. */
  virtualDisplay?: { width: number; height: number };
  /** linux-screen: Xvfb's pid, so a stale session can be cleaned up. */
  virtualDisplayPid?: number;
  /** linux-screen: what to record, resolved by the parent from --window or
   *  --display (absent for a virtual display: the whole display). */
  screenTarget?: LinuxTarget;
  /** linux-screen: the resolved surface, reported like `clipy sources`. */
  screenSource?: ResolvedSource;
  /** chrome-extension: there is no daemon. The Clipy extension inside Chrome
   *  for Clipy owns the recording; this id routes stop/abort/status to it. */
  extensionRecordingId?: string;
  /** chrome-extension: what the extension build supports ("name", "narration"). */
  extensionFeatures?: string[];
  /** edition "local" (Clipy Local) or localTake (the official app on request):
   *  the take stays on this computer and stop returns its AREC path. */
  bridge?: { socketPath: string; token: string; pid: number; edition?: BridgeEdition; localTake?: boolean };
  pid: number;
  cwd: string;
  url: string;
  name?: string;
  description?: string;
  recordingKind?: string;
  /** What the recorder expected to happen (--expected). Optional. */
  expectedResult?: string;
  maxSec: number;
  width: number;
  height: number;
  /** Opt-in (via --expose-cdp): only then does the daemon launch a debugging
   *  port. The env kill switch CLIPY_DISABLE_CDP=1 overrides it in the daemon. */
  exposeCdp?: boolean;
  /** Browser evidence for web/chrome-for-clipy sessions (--diagnostics,
   *  default errors) and whether to keep headers/bodies (--network-detail). */
  diagnostics?: DiagnosticsLevel;
  networkDetail?: boolean;
  /** Auth-capture flags (web sessions). The daemon is a separate process that
   *  re-reads this file, so the RAW specs ride here and it re-parses + applies
   *  them to its context (storage-state as a file path, cookies + init scripts).
   *  --storage-state can point at a credentials file, hence this file's 0600. */
  storageStatePath?: string;
  initScriptPath?: string;
  cookieSpecs?: string[];
  localStorageSpecs?: string[];
  /** --user-data-dir: the daemon launches a persistent context bound to this
   *  profile dir instead of an ephemeral one (exclusive with storageStatePath).
   *  For --profile-directory this is the temp SCRATCH root (the parent copied the
   *  named profile into it); profileScratchRoot marks it for daemon cleanup. */
  userDataDir?: string;
  profileScratchRoot?: string;
  /** chrome-extension: the recorded tab's CDP target id. */
  extensionTargetId?: string;
  /** Mac sessions have no daemon to merge a tally, so `clipy mark --observed/
   *  --verdict` counts driver-attested marks here; `session stop` sends the
   *  [verification] summary as a final bridge mark before stopping. */
  attestedPassed?: number;
  attestedFailed?: number;
  state:
    | "starting"
    | "recording"
    | "stopping"
    | "uploading"
    | "done"
    | "failed"
    | "aborted";
  recordStartEpochMs?: number;
  /** CDP endpoints for the daemon's Chromium (web sessions, --expose-cdp only),
   *  so an agent can attach with its own Playwright and drive navigation/clicks/
   *  viewport WHILE clipy records. cdpUrl is the browser ws endpoint; cdpHttpUrl
   *  is the http base — both accepted by playwright.connectOverCDP(). */
  cdpUrl?: string;
  cdpHttpUrl?: string;
  /** Local control endpoint the web daemon serves (127.0.0.1, OS-assigned port,
   *  bearer-token auth). `clipy mark`/`chapter` POST to it so the daemon — which
   *  owns the live Playwright page — can evaluate assertions and stamp marks with
   *  its own clock. Token is a random UUID; the file's 0600 mode keeps it owner-
   *  only. Absent ⇒ pre-0.6 session or the server couldn't bind (marks fall back
   *  to the marks file). */
  controlPort?: number;
  controlToken?: string;
  error?: string;
  /** On upload failure the capture is preserved here instead of deleted. */
  keptVideoPath?: string;
  /** The finished capture, recorded once the upload starts, so a daemon that
   *  dies mid-upload does not take the only copy down with its work directory. */
  videoPath?: string;
  result?: SessionResult;
  /** --local: the daemon builds the AREC into this folder instead of uploading. */
  local?: { out: string };
  /** --local: what the local pipeline produced (the JSON `session stop` prints). */
  localResult?: ReturnType<typeof LocalResultJson>;
  marksPath: string;
  controlPath: string;
  logPath: string;
  tmpDir: string;
}

function sessionDir(): string {
  return join(dirname(configPath()), "sessions");
}

/** One session per workspace: the session file is keyed by cwd. */
function sessionFilePath(cwd: string): string {
  const digest = createHash("sha1").update(cwd).digest("hex").slice(0, 16);
  return join(sessionDir(), `session-${digest}.json`);
}

/** Which session file the mark/chapter/stop/abort/status verbs operate on.
 *  CLIPY_SESSION_FILE (exported by `session run` to its child) wins, so a driver
 *  invoked from a different cwd than the session still finds it; the cwd hash is
 *  the fallback for a plain interactive session. */
function sessionFileToUse(): string {
  const fromEnv = process.env.CLIPY_SESSION_FILE?.trim();
  return fromEnv || sessionFilePath(process.cwd());
}

function readSessionState(file: string): SessionState | null {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as SessionState;
  } catch {
    return null;
  }
}

function writeSessionState(file: string, state: SessionState): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  // 0600: the state file can hold a CDP endpoint that grants full control of
  // the recording browser — keep it owner-only. mode on writeFileSync is
  // umask-masked, so chmod explicitly to guarantee it.
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  try {
    chmodSync(tmp, 0o600);
  } catch {
    // best-effort on platforms without POSIX modes
  }
  renameSync(tmp, file);
}

/**
 * Move a file, copying when the destination is on another filesystem
 * (rename cannot cross devices, and /tmp is often a tmpfs). The source is
 * removed only once the copy is complete.
 */
function moveFile(from: string, to: string): void {
  // A kept capture is the user's screen: owner-only before it moves, so a
  // cross-device copy is never readable by others either.
  try {
    chmodSync(from, 0o600);
  } catch {
    // best-effort on platforms without POSIX modes
  }
  try {
    renameSync(from, to);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EXDEV") throw e;
    try {
      copyFileSync(from, to);
    } catch (copyErr) {
      // A partial copy would only take the space the caller needs next.
      rmSync(to, { force: true });
      throw copyErr;
    }
    rmSync(from, { force: true });
  }
  try {
    chmodSync(to, 0o600);
  } catch {
    // best-effort on platforms without POSIX modes
  }
}

function pidAlive(pid: number): boolean {
  // kill(0, 0) signals our own process group and "succeeds".
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function sessionIsActive(state: SessionState): boolean {
  return (
    ["starting", "recording", "stopping", "uploading"].includes(state.state) &&
    pidAlive(state.pid)
  );
}

/**
 * Clears a finished or stale session. Returns where a capture that was never
 * uploaded was kept, so the caller can tell the user.
 */
function cleanupSessionFiles(
  state: SessionState,
  file: string,
  opts: { daemonKilled?: boolean } = {},
): string | undefined {
  // A daemon killed outright cannot stop the ffmpeg recording its segments,
  // which would keep encoding the screen into a directory nobody reads. The
  // caller that just SIGKILLed it says so: the pid can outlive the signal
  // until it is reaped.
  const daemonGone = opts.daemonKilled || !pidAlive(state.pid);
  let keptPath = state.keptVideoPath;
  if (state.kind === "linux-screen" && state.tmpDir && daemonGone) {
    for (const pid of orphanedCaptureProcesses(state.tmpDir)) {
      try {
        process.kill(pid, "SIGTERM");
      } catch {
        // already gone
      }
    }
    // A daemon that died while uploading, or whose recovery move failed,
    // leaves the finished video in tmpDir as the only copy: move it out
    // before the directory goes, or keep it where it is.
    let kept = state.keptVideoPath;
    if (!kept && state.videoPath && (state.state === "uploading" || state.state === "failed")) {
      kept = state.videoPath;
    }
    if (kept && !existsSync(kept)) kept = undefined;
    if (kept && isInside(kept, state.tmpDir)) {
      const out = join(sessionDir(), `kept-${randomUUID()}${extname(kept) || ".mp4"}`);
      try {
        moveFile(kept, out);
        kept = out;
      } catch {
        // stays in tmpDir, which is then kept below
      }
    }
    keptPath = kept;
    if (kept && isInside(kept, state.tmpDir)) {
      // Only the segments it was joined from can go.
      try {
        for (const name of readdirSync(state.tmpDir)) {
          if (name.startsWith("segment-")) rmSync(join(state.tmpDir, name), { force: true });
        }
      } catch {
        // best-effort
      }
    } else {
      // Its segments are unreachable once the state file goes. A failure that
      // left no finished video discards them too, as the daemon itself does.
      try {
        rmSync(state.tmpDir, { recursive: true, force: true });
      } catch {
        // best-effort
      }
    }
  }
  // Nor can it stop the Xvfb it started. Only stop a pid that is still that
  // Xvfb, so a reused pid is never touched.
  if (state.virtualDisplayPid && daemonGone) {
    try {
      if (readFileSync(`/proc/${state.virtualDisplayPid}/comm`, "utf8").trim() === "Xvfb") {
        process.kill(state.virtualDisplayPid, "SIGTERM");
      }
    } catch {
      // already gone, or not Linux
    }
  }
  for (const p of [state.marksPath, state.controlPath, file]) {
    try {
      rmSync(p, { force: true });
    } catch {
      // best-effort
    }
  }
  return keptPath;
}

/** A stale session's capture that was never uploaded is the user's to keep. */
function reportKeptCapture(path: string | undefined): void {
  if (path) process.stderr.write(`${c.yellow("!")} a session capture that was never uploaded was kept at: ${path}\n`);
}

/** A mark or chapter that found the daemon dead: say so, and where its capture went. */
function dieSessionCleared(keptPath: string | undefined, json: boolean): never {
  const message = "the session daemon is no longer running (crashed?) — session cleared. Start a new one.";
  if (json) printJson({ state: "cleared", error: message, ...(keptPath ? { keptVideoPath: keptPath } : {}) });
  die(keptPath ? `${message}\nThe capture was kept at: ${keptPath}` : message);
}

function isInside(path: string, dir: string): boolean {
  const rel = relative(resolve(dir), resolve(path));
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

// --- Assertion-backed marks -------------------------------------------------
// A mark can carry an assertion the daemon evaluates against its LIVE Playwright
// page, so the note is evidence rather than an unverified claim. The parsed
// spec rides the HTTP /mark call; the daemon annotates the mark text with the
// outcome (✓ / ✗ + what it actually observed) so a false claim cannot read as
// fact in the transcript. `failMode: "abort"` discards the whole session on a
// failed assertion (no upload) — the CLI reports it loudly.

interface MarkAssert {
  selector?: string;
  expectText?: string;
  urlGlob?: string;
  failMode: "warn" | "abort";
}

// --- Driver-attested marks --------------------------------------------------
// Clipy is a RECORDER, not a driver: when the agent brings its own browser (the
// real Chrome it drives, or a --source mac-screen capture), Clipy can't evaluate
// anything — but it can hold the ledger. `--observed "<values>" --verdict pass|fail`
// attaches the agent's OWN observation to a mark. The honesty rule, rendered into
// every such mark: driver-attested means Clipy vouches the agent SAID it, not that
// Clipy verified it. The two provenances are labeled so they can never be pooled.

interface MarkAttest {
  observed: string;
  verdict: "pass" | "fail";
}

/** Annotation for a mark Clipy itself evaluated against its own live page. */
function verifiedMarkAnnotation(passed: boolean, expected: string, observed: string): string {
  return passed
    ? `[assert ✓ verified-by-clipy; ${observed}]`
    : `[ASSERT ✗ verified-by-clipy; expected ${expected}; observed ${observed}]`;
}

/** Annotation for a mark the DRIVER attested — Clipy records the claim and the
 *  agent's observed values, and never presents it as its own verification.
 *  TYPOGRAPHIC PROVENANCE: this leads with a HEDGE glyph (≈), never ✓/✗, because
 *  the eye reads shape before text — a skimmed column must yield "verified,
 *  verified, attested, attested" without reading the trailing label. Clipy-verified
 *  marks keep ✓/✗; those are the only marks Clipy itself stands behind. */
function attestedMarkAnnotation(verdict: "pass" | "fail", observed: string): string {
  return `[≈ ${verdict === "pass" ? "ASSERT" : "FAILED"} driver-attested; observed=${observed}]`;
}

/** The leading [verification] note. The two provenances are SEPARATE segments and
 *  are never pooled: clipy-verified (what Clipy checked against its own page) vs
 *  driver-attested (what the agent reported). With only clipy-verified marks the
 *  rendering stays byte-identical to the pre-0.8.3 single-segment form, so existing
 *  consumers don't churn. Returns [] when nothing was asserted. */
function verificationNote(t: {
  clipyPassed: number;
  clipyFailed: number;
  clipyUnverified: number;
  driverPassed: number;
  driverFailed: number;
}): NarrationNote[] {
  const clipyN = t.clipyPassed + t.clipyFailed + t.clipyUnverified;
  const driverN = t.driverPassed + t.driverFailed;
  if (clipyN === 0 && driverN === 0) return [];
  const clipyBody =
    `${t.clipyPassed} passed, ${t.clipyFailed} failed` +
    (t.clipyUnverified > 0 ? `, ${t.clipyUnverified} unverified` : "");
  if (driverN === 0) {
    return [{ startMs: 0, text: `[verification] ${clipyN} assertion(s): ${clipyBody}` }];
  }
  const segments: string[] = [];
  if (clipyN > 0) segments.push(`${clipyN} clipy-verified: ${clipyBody}`);
  segments.push(`${driverN} driver-attested: ${t.driverPassed} passed, ${t.driverFailed} failed`);
  return [{ startMs: 0, text: `[verification] ${segments.join(" · ")}` }];
}

/** Compile a URL glob to a RegExp: `**` → `.*`, a lone `*` → `[^/]*`, every
 *  other regex metachar escaped. A glob with NO `*` is treated as a bare
 *  substring match (the common "is this path in the URL" case). */
function urlGlobMatches(glob: string, url: string): boolean {
  if (!glob.includes("*")) return url.includes(glob);
  // Escape regex metachars, then restore the glob wildcards. \x00 is a private
  // placeholder so `**` isn't clobbered while we expand single `*`.
  const escaped = glob
    .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "\x00")
    .replace(/\*/g, "[^/]*")
    .replace(/\x00/g, ".*");
  try {
    return new RegExp(`^${escaped}$`).test(url);
  } catch {
    return url.includes(glob.replace(/\*/g, ""));
  }
}

/** POST to the web daemon's local control endpoint with the bearer token.
 *  Throws on connection failure / non-2xx (the caller decides whether to fall
 *  back to the marks file or die). */
async function postToControl(
  state: SessionState,
  path: string,
  body: unknown,
  timeoutMs: number,
): Promise<Json> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`http://127.0.0.1:${state.controlPort}${path}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.controlToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body ?? {}),
      signal: controller.signal,
    });
    const text = await res.text();
    let parsed: Json = {};
    try {
      parsed = text ? (JSON.parse(text) as Json) : {};
    } catch {
      parsed = { raw: text };
    }
    if (!res.ok) {
      throw new Error(
        typeof parsed.error === "string" ? parsed.error : `control endpoint error ${res.status}`,
      );
    }
    return parsed;
  } catch (e) {
    if ((e as Error).name === "AbortError") throw new Error(`control endpoint timed out after ${timeoutMs / 1000}s`);
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

interface AssertOutcome {
  passed: boolean;
  observed: string;
  expected: string;
}

/** Evaluate an assertion against the daemon's live page. Wraps the single
 *  page.evaluate in a 5s race so an unresponsive page throws (a caught error the
 *  caller turns into a 5xx) instead of hanging the daemon. A selector that
 *  simply doesn't match is a normal FAIL, not an error. */
async function evaluateAssertion(page: PwPage, assert: MarkAssert): Promise<AssertOutcome> {
  const expected: string[] = [];
  const observed: string[] = [];
  let passed = true;

  if (assert.urlGlob) {
    const url = page.url();
    expected.push(`url~"${assert.urlGlob}"`);
    observed.push(`url=${url}`);
    if (!urlGlobMatches(assert.urlGlob, url)) passed = false;
  }

  if (assert.selector) {
    const sel = assert.selector;
    // Runs in the browser; typed locally so the CLI needs no DOM lib to build.
    const lookup = page.evaluate((s: string) => {
      const doc = (globalThis as unknown as {
        document?: { querySelector(sel: string): { textContent: string | null } | null };
      }).document;
      const el = doc?.querySelector(s);
      if (!el) return { match: false as const };
      const raw = (el.textContent ?? "").trim().replace(/\s+/g, " ");
      return { match: true as const, text: raw.slice(0, 200) };
    }, sel);
    const result = await Promise.race([
      lookup,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("page did not respond within 5s")), 5000),
      ),
    ]);
    if (!result.match) {
      passed = false;
      expected.push(assert.expectText ? `${sel} containing "${assert.expectText}"` : `${sel} present`);
      observed.push(`${sel}=no match`);
    } else {
      observed.push(`${sel}=${result.text ? `"${result.text}"` : "(empty)"}`);
      if (assert.expectText != null && assert.expectText !== "") {
        expected.push(`"${assert.expectText}"`);
        if (!result.text.includes(assert.expectText)) passed = false;
      } else {
        expected.push(`${sel} present`);
      }
    }
  }

  return { passed, observed: observed.join("; "), expected: expected.join("; ") };
}

// --- Real-screen source naming ----------------------------------------------

/**
 * `--source screen` is the real screen on every OS: the Clipy desktop app on
 * macOS and Windows (through its agent bridge) and the CLI's own X11 recorder
 * on Linux. `mac-screen` stays the explicit spelling of the desktop app's
 * bridge; the name predates the Windows app.
 */
function normalizeScreenSource(raw: string, platform: NodeJS.Platform = process.platform): string {
  if (raw === "screen") {
    if (platform === "linux") return "linux-screen";
    return "mac-screen";
  }
  if (raw === "linux-screen" && platform !== "linux") die("--source linux-screen records an X11 display and only runs on Linux", 2);
  // CLIPY_BRIDGE_FILE points the bridge client at an explicit app (tests and
  // remote setups use it off macOS), so only refuse when nothing could answer.
  if (raw === "mac-screen" && platform === "linux" && !process.env.CLIPY_BRIDGE_FILE?.trim()) {
    die("--source mac-screen records through the Clipy Mac app; on Linux use --source screen", 2);
  }
  return raw;
}

/** Both real-screen transports: they take --window/--display, not auth flags. */
function isScreenSource(source: string): boolean {
  return source === "mac-screen" || source === "linux-screen";
}

// --- Linux screen flows (--source screen on Linux): the CLI records ---------

interface LinuxCapturePlan {
  /** The X display to record; absent until a virtual display is started. */
  xDisplay?: string;
  virtualDisplay?: { width: number; height: number };
  target?: LinuxTarget;
  /** For a window target: its own pixels by id ("window"), or, on an ffmpeg
   *  older than 5.1, the screen area it covers ("area"). */
  windowCapture?: "window" | "area";
  resolved: ResolvedSource;
  label: string;
}

/**
 * Turn the flags into what to record. Fails before anything starts when the
 * request cannot be met (no display, Wayland, missing tools, no match), so an
 * agent never gets a session that looks live but captures nothing.
 */
function planLinuxCapture(opts: {
  window?: string;
  display?: string;
  xDisplay?: string;
  virtualDisplay?: boolean;
  width: number;
  height: number;
}): LinuxCapturePlan {
  const caps = ffmpegCaps(realRunner);
  if (!caps.available) die("recording the screen on Linux needs ffmpeg (Debian/Ubuntu: `sudo apt install ffmpeg`)");
  if (!caps.x11grab) die("this ffmpeg was built without x11grab, so it cannot record an X display");
  if (!caps.encoder) die("this ffmpeg has neither libx264 nor libvpx, so it cannot encode a recording");

  if (opts.virtualDisplay) {
    if (opts.window || opts.display || opts.xDisplay) {
      die(
        "--virtual-display records a new, empty display as a whole; it has no windows to pick yet. " +
          "To record one window, start your own display, launch the app, then use --x-display :N --window <id>.",
        2,
      );
    }
    let size: { width: number; height: number };
    try {
      size = parseDisplaySize(`${opts.width}x${opts.height}`);
    } catch (e) {
      die((e as Error).message, 2);
    }
    return {
      virtualDisplay: size,
      resolved: { kind: "display", title: `virtual display ${size.width}×${size.height}` },
      label: `a new ${size.width}×${size.height} virtual display`,
    };
  }

  const xDisplay = opts.xDisplay?.trim() || process.env.DISPLAY;
  if (!xDisplay) {
    die(
      "no X display to record: run on a desktop session, name one with --x-display :N, " +
        "or pass --virtual-display to give the agent a screen of its own",
    );
  }
  if (!opts.xDisplay && isWaylandSession(process.env)) {
    die(
      "this is a Wayland session, which only lets an app read the screen through the desktop's own consent dialog. " +
        "Record a private screen with --virtual-display, name an X display with --x-display :N, or log in to an X11 session.",
    );
  }
  const sources = listLinuxSources(xDisplay);
  if (sources.displays.length === 0) die(`could not read X display ${xDisplay} (is it running, and is DISPLAY/XAUTHORITY right?)`);
  if (opts.window && sources.windowsUnavailable) die(sources.windowsUnavailable);
  if (!opts.window && !opts.display) {
    const display = defaultDisplay(sources);
    return {
      xDisplay,
      target: { kind: "display", display },
      resolved: describeDisplay(display),
      label: display.name,
    };
  }
  let picked: ReturnType<typeof resolveFromSources>;
  try {
    picked = resolveFromSources(sources, { window: opts.window, display: opts.display });
  } catch (e) {
    die((e as Error).message);
  }
  if (picked.source.type === "window") {
    const id = picked.source.id;
    const window = sources.windows.find((w) => w.id === id)!;
    if (!caps.windowId) {
      process.stderr.write(
        `${c.yellow("note:")} this ffmpeg cannot capture a window by id (needs FFmpeg 5.1+), so Clipy records the window's area of the screen and moves it with the window; windows on top of it will show.\n`,
      );
    }
    return {
      xDisplay,
      target: { kind: "window", window },
      windowCapture: caps.windowId ? "window" : "area",
      resolved: picked.resolved,
      label: picked.label,
    };
  }
  const id = picked.source.type === "display" ? picked.source.id : -1;
  const display = sources.displays.find((d) => d.id === id)!;
  return { xDisplay, target: { kind: "display", display }, resolved: picked.resolved, label: picked.label };
}

/**
 * Stops a session daemon that did not reach `recording` in time, and clears
 * what it started (ffmpeg, Xvfb, its segments), so nothing is recorded or
 * uploaded behind a start that was reported as failed.
 */
async function abandonStartingDaemon(file: string, pid: number): Promise<void> {
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    // already gone
  }
  const grace = Date.now() + 3000;
  while (pidAlive(pid) && Date.now() < grace) await new Promise((r) => setTimeout(r, 150));
  if (pidAlive(pid)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // already gone
    }
  }
  const s = readSessionState(file);
  if (s) cleanupSessionFiles(s, file, { daemonKilled: true });
}

async function cmdSessionStartLinux(
  ctx: Ctx,
  opts: {
    name?: string;
    description?: string;
    recordingKind?: string;
    /** What the recorder expected to happen (--expected). Optional. */
    expectedResult?: string;
    maxSec: number;
    width: number;
    height: number;
    json: boolean;
    window?: string;
    display?: string;
    xDisplay?: string;
    virtualDisplay?: boolean;
    local?: { out?: string; force?: boolean };
  },
): Promise<void> {
  const file = sessionFilePath(process.cwd());
  const existing = readSessionState(file);
  if (existing && sessionIsActive(existing)) {
    die(
      `a recording session is already active in this workspace (pid ${existing.pid}, started for ${existing.url}).\n` +
        `Finish it with \`clipy session stop\` or discard it with \`clipy session abort\`.`,
    );
  }
  if (existing) reportKeptCapture(cleanupSessionFiles(existing, file));
  const key = opts.local ? null : requireKey(ctx);
  const localOut = opts.local ? await localSessionOut(opts.local.out, opts.local.force, opts.json) : undefined;
  const plan = planLinuxCapture(opts);

  const maxSec = Math.min(Math.max(1, opts.maxSec), SESSION_HARD_CAP_SEC);
  const id = randomUUID();
  const dir = sessionDir();
  mkdirSync(dir, { recursive: true });
  const state: SessionState = {
    version: 1,
    kind: "linux-screen",
    xDisplay: plan.xDisplay,
    virtualDisplay: plan.virtualDisplay,
    screenTarget: plan.target,
    screenSource: plan.resolved,
    pid: 0,
    cwd: process.cwd(),
    url: `screen:${plan.label}`,
    name: opts.name,
    description: opts.description,
    recordingKind: opts.recordingKind,
    expectedResult: opts.expectedResult,
    maxSec,
    width: opts.width,
    height: opts.height,
    ...(localOut ? { local: { out: localOut } } : {}),
    state: "starting",
    marksPath: join(dir, `marks-${id}.jsonl`),
    controlPath: join(dir, `control-${id}.json`),
    logPath: join(dir, `daemon-${id}.log`),
    tmpDir: join(tmpdir(), `clipy-session-${id}`),
  };
  const logFd = openSync(state.logPath, "a");
  const child = spawn(process.execPath, [process.argv[1], "__session-daemon", file], {
    detached: true,
    stdio: ["ignore", logFd, logFd],
    env: { ...process.env, ...(key ? { CLIPY_API_KEY: key } : {}), CLIPY_API_URL: ctx.apiUrl },
  });
  closeSync(logFd);
  if (!child.pid) die("failed to spawn the session daemon");
  state.pid = child.pid;
  writeSessionState(file, state);
  child.unref();

  // Recording only counts once frames are landing (the recorder checks), so
  // the agent's next command is inside a live capture.
  const deadline = Date.now() + 30_000;
  for (;;) {
    const s = readSessionState(file);
    if (s?.state === "recording") break;
    if (s?.state === "failed" || Date.now() >= deadline || (s && !pidAlive(s.pid))) {
      // A daemon still starting would otherwise go on to record, and upload,
      // after this command has reported failure; a failed one leaves its work
      // directory and state behind.
      await abandonStartingDaemon(file, child.pid);
      if (s?.state === "failed") die(`session failed to start: ${s.error ?? "unknown error"} (log: ${state.logPath})`);
      die(`session daemon did not start in time (log: ${state.logPath})`);
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  const started = readSessionState(file);
  const xDisplay = started?.xDisplay ?? plan.xDisplay;
  if (opts.json) {
    printJson({
      state: "recording",
      captureMode: "linux-screen",
      xDisplay,
      virtualDisplay: Boolean(plan.virtualDisplay),
      maxSec,
      sessionFile: file,
      source: captureSourceResult(plan.resolved),
      ...(plan.windowCapture ? { windowCapture: plan.windowCapture } : {}),
      ...(localOut ? { local: true, out: localOut } : {}),
    });
    return;
  }
  process.stdout.write(`${c.green("✓")} recording ${plan.label} on ${xDisplay} (max ${maxSec}s)\n`);
  if (localOut) process.stdout.write(`${c.dim("local mode:")} nothing is uploaded; the AREC is written to ${localOut} at stop\n`);
  if (plan.virtualDisplay) {
    process.stdout.write(
      `${c.bold("virtual display:")} ${xDisplay}: only what you launch there is recorded, and it never touches the user's screen.\n` +
        `${c.dim("launch apps on it with:")} DISPLAY=${xDisplay} <command>   ${c.dim("(or use clipy session run, which sets DISPLAY)")}\n`,
    );
  } else if (plan.target?.kind === "window") {
    process.stdout.write(
      plan.windowCapture === "area"
        ? `${c.bold("recording window:")} "${plan.resolved.title}" (id ${plan.resolved.id}), as the screen area it covers, so keep it in front: anything on top of it is recorded.\n`
        : `${c.bold("recording window:")} "${plan.resolved.title}" (id ${plan.resolved.id}), its own pixels. Under a compositor it records in full even when covered; without one, keep it unobscured, because covered parts record black.\n`,
    );
  }
  process.stdout.write(
    `${c.dim("while it runs:")} clipy mark "what just happened"\n` +
      `${c.dim("when finished:")} clipy session stop   ${c.dim("· discard:")} clipy session abort\n`,
  );
}

/**
 * `clipy record --local`: the capture each flag combination uses today, with
 * the upload replaced by the local pipeline.
 *
 * - `--url <u>`: the headless browser capture (silent; notes become narration).
 * - `--source screen` on Linux: the CLI's X11 recorder, as without --local.
 * - no `--url` and no `--source`, or `--source screen` on macOS or Windows:
 *   the local capture package (ffmpeg), until Enter, Ctrl-C or `--max`.
 *
 * Never needs `clipy login`.
 */
async function cmdRecordLocalDispatch(
  ctx: Ctx,
  values: Record<string, unknown>,
  rest: string[],
  h: {
    json: boolean;
    expectedResult?: string;
    num: (v: unknown, dflt: number) => number;
    authFlagsPresent: boolean;
    audioFlagsPresent: boolean;
    authCapture: () => AuthCapture;
    userDataDir: () => string | undefined;
    profileDirectory: () => string | undefined;
    audioChoice: () => AudioChoice;
  },
): Promise<void> {
  const str = (k: string): string | undefined =>
    typeof values[k] === "string" ? (values[k] as string).trim() || undefined : undefined;
  const out = str("out");
  const url = str("url") || rest[0]?.trim() || undefined;
  const rawSource = str("source");
  const name = str("title") ?? str("name");
  const description = str("description");
  const recordingKind = values.type ? requireRecordingKind(String(values.type)) : undefined;
  const notes = ((values.note as string[] | undefined) ?? []).map(parseNoteFlag);
  const window = str("window");
  const display = str("display");
  if (window && display) die("--window and --display are mutually exclusive: pick one capture source", 2);

  if (url) {
    if (rawSource && rawSource !== "web") {
      die("--url records a web page in a headless browser; drop --source, or record the screen without --url", 2);
    }
    if (h.audioFlagsPresent) {
      die("--mic/--no-system-audio: a headless web capture records no audio; drop the audio flag", 2);
    }
    if (values["virtual-display"] || values["x-display"] || window || display) {
      die("--virtual-display, --x-display, --window and --display record the screen; drop --url to use them", 2);
    }
    await cmdRecord(ctx, {
      url,
      forSec: h.num(values.for ?? values.max, 15),
      name,
      description,
      recordingKind,
      expectedResult: h.expectedResult,
      notes,
      viewports: values.viewports ? parseViewports(String(values.viewports)) : null,
      width: h.num(values.width, 1280),
      height: h.num(values.height, 720),
      wait: false,
      json: h.json,
      auth: h.authCapture(),
      userDataDir: h.userDataDir(),
      profileDirectory: h.profileDirectory(),
      local: { out, force: Boolean(values.force) },
    });
    return;
  }

  if (rawSource === "web") die("usage: clipy record --local --url <http(s) url> [--for <sec>] [--out <dir>]", 2);
  if (isLocalMacSource(rawSource)) {
    if (!bridgeApplicable("local")) die(LOCAL_MAC_PLATFORM, 2);
    if (out || values.force) die(LOCAL_MAC_OUT, 2);
    if (h.authFlagsPresent) {
      die("auth state (--storage-state/--user-data-dir/--cookie/--local-storage/--init-script) applies to --url captures; --source mac-screen records the real, already signed-in screen", 2);
    }
    if (values.viewports) die("--viewports applies to --url captures", 2);
    if (values["x-display"] || values["virtual-display"]) die("--x-display/--virtual-display apply to --source screen on Linux", 2);
    const forSec = h.num(values.for ?? values.max, 15);
    // Clipy Local's watchdog stops a bridge take at 1800 s.
    if (forSec > 1740) die("--for is capped at 1740s for --source mac-screen (the app stops at 1800s)", 2);
    await cmdRecordMacLocal({
      audio: h.audioChoice(),
      forSec,
      name,
      description,
      recordingKind,
      expectedResult: h.expectedResult,
      window,
      display,
      notes,
      json: h.json,
    });
    return;
  }
  if (rawSource && rawSource !== "screen" && rawSource !== "linux-screen") {
    die("with --local, --source is web (with --url) or screen", 2);
  }
  if (rawSource === "linux-screen" && process.platform !== "linux") {
    die("--source linux-screen records an X11 display and only runs on Linux", 2);
  }
  if (h.authFlagsPresent) {
    die("auth state (--storage-state/--user-data-dir/--cookie/--local-storage/--init-script) applies to --url captures", 2);
  }
  if (values.viewports) die("--viewports applies to --url captures", 2);
  if (maxPassRef(notes) > 0) {
    die('pass-scoped --note values need --viewports; a screen recording is one take, so use "12: text"', 2);
  }

  if (process.platform === "linux" && rawSource) {
    // --source screen on Linux: today's recorder, built locally.
    if (h.audioFlagsPresent) {
      die("--mic/--no-system-audio: Linux screen recordings are silent for now (narrate with --note); drop the audio flag, or record without --source to use --mic", 2);
    }
    const forSec = h.num(values.for ?? values.max, 15);
    if (forSec > SESSION_HARD_CAP_SEC) die(`--for is capped at ${SESSION_HARD_CAP_SEC}s`, 2);
    await cmdRecordLinux(ctx, {
      forSec,
      name,
      description,
      recordingKind,
      expectedResult: h.expectedResult,
      window,
      display,
      xDisplay: str("x-display"),
      virtualDisplay: Boolean(values["virtual-display"]),
      width: h.num(values.width, 1280),
      height: h.num(values.height, 720),
      notes,
      json: h.json,
      local: { out, force: Boolean(values.force) },
    }).catch((e: Error) => die(e.message));
    return;
  }

  // The local capture package: any OS, until Enter, Ctrl-C or --max.
  if (values["x-display"]) die("--x-display applies to --source screen on Linux", 2);
  if (values["virtual-display"] && process.platform !== "linux") die("--virtual-display needs Linux with Xvfb", 2);
  const maxRaw = values.max ?? values.for;
  let maxSeconds: number | undefined;
  if (maxRaw !== undefined) {
    maxSeconds = Number(maxRaw);
    if (!Number.isFinite(maxSeconds) || maxSeconds <= 0) die("--max must be a number of seconds above 0", 2);
    if (maxSeconds > SESSION_HARD_CAP_SEC * 4) die(`--max is capped at ${SESSION_HARD_CAP_SEC * 4}s`, 2);
  }
  const { mod, env } = await localMode();
  process.exitCode = await mod.localCaptureRecord(
    {
      source: window ?? display,
      maxSeconds,
      mic: Boolean(values.mic),
      virtualDisplay: values["virtual-display"]
        ? { width: h.num(values.width, 1280), height: h.num(values.height, 720) }
        : undefined,
      out,
      force: Boolean(values.force),
      title: name,
      description,
      expectedResult: h.expectedResult,
      recordingKind,
      narration: notes.map((n) => ({ startMs: n.startMs ?? 0, text: n.text })),
      json: h.json,
    },
    env,
  );
}

/**
 * `clipy context import <file> --local`: transcribe on this machine (or with
 * the user's key) unless --transcript is given, pick moments, extract frames,
 * and write the full local AREC folder. Never calls Clipy.
 */
async function cmdContextImportLocal(
  target: string,
  opts: { transcriptPath?: string; out?: string; force?: boolean; title?: string; json: boolean },
): Promise<void> {
  const file = resolve(target);
  let transcript: LocalTakeRequest["transcript"] = null;
  if (opts.transcriptPath) {
    const { mod, env } = await localMode();
    try {
      const { readTranscriptFile } = await import("./local/transcriptFile.js");
      transcript = await readTranscriptFile(resolve(opts.transcriptPath));
    } catch (error) {
      mod.printLocalError(error, opts.json, env.io);
      process.exitCode = 1;
      return;
    }
  }
  await finishLocalTake(
    {
      videoPath: file,
      out: opts.out,
      force: opts.force,
      title: opts.title ?? basename(file),
      transcript,
      origin: { kind: "import", fileName: basename(file) },
      json: opts.json,
    },
    { source: { kind: "local-file", fileName: basename(file) } },
  );
}

/**
 * `clipy context import <x-post-url>`: reads a public X post from X's own
 * embed endpoint (no account, no login), downloads its video to a temp folder,
 * and runs the same local take as a file import: transcribed on this machine
 * unless --transcript is given, key moments picked, a frame of each saved.
 * The temp copy is deleted once the take's folder has its own.
 */
async function cmdContextImportX(
  target: string,
  opts: { transcriptPath?: string; out?: string; force?: boolean; title?: string; json: boolean },
): Promise<void> {
  const say = (line: string) => {
    if (!opts.json) process.stderr.write(`${line}\n`);
  };
  const fail = (e: unknown): void => {
    const envelope = errorEnvelope(e);
    if (opts.json) process.stdout.write(`${JSON.stringify(envelope, null, 2)}\n`);
    else process.stderr.write(`${c.red("error:")} ${envelope.error as string}\n  to fix: ${envelope.remediation as string}\n`);
    process.exitCode = 1;
  };

  let workDir: string | null = null;
  // The take's folder, once claimed; released again if we stop before the take.
  let claimed: string | null = null;
  let takeStarted = false;
  const onSignal = (signal: NodeJS.Signals) => {
    // Ctrl-C mid-download: no partial video left in the temp dir, no empty take folder.
    if (workDir) rmSync(workDir, { recursive: true, force: true });
    if (claimed) {
      try {
        rmdirSync(claimed);
      } catch {
        // not empty or already gone: leave it
      }
    }
    process.exit(signal === "SIGINT" ? 130 : 143);
  };
  try {
    let link = normalizeXInput(target);
    if (isXShortLink(new URL(link).hostname)) {
      say("Following the t.co link…");
      link = await resolveXShortLink(link);
    }
    const ref = parseXStatus(link);
    if (!ref) {
      throw new ImportError(
        "invalid_url",
        `could not watch "${target}": ${describeUnsupportedXUrl(link)}.`,
        `Pass a link to one X post with a video, e.g. clipy context import "https://x.com/<user>/status/<id>".`,
      );
    }

    say("Reading the post from X's public embed service…");
    const post = await fetchXPost(ref.postId);
    const choice = chooseVideo(post, ref);
    const owner = choice.fromQuoted && post.quoted ? post.quoted : post;
    const handle = post.screenName ? `@${post.screenName}` : "";
    // The title quotes the post the video belongs to, so it names that post's author.
    const ownerHandle = owner.screenName ? `@${owner.screenName}` : handle;
    const url = canonicalXUrl(post.postId, post.screenName || undefined);
    const variant = pickVariant(choice.video.variants);
    say(
      `Found ${choice.video.kind === "gif" ? "a GIF" : "a video"}${choice.of > 1 ? ` (${choice.index} of ${choice.of})` : ""}${
        choice.fromQuoted ? " in the quoted post" : ""
      }${handle ? ` from ${handle}` : ""}${choice.video.durationMs ? ` (${Math.round(choice.video.durationMs / 1000)}s)` : ""}.`,
    );

    let transcript: LocalTakeRequest["transcript"] = null;
    if (opts.transcriptPath) {
      const { readTranscriptFile } = await import("./local/transcriptFile.js");
      transcript = await readTranscriptFile(resolve(opts.transcriptPath));
    }

    // Settle the folder, ffmpeg and the speech engine BEFORE the download, so a
    // non-empty --out or a declined engine costs nothing. Exits on failure.
    const prepared = await prepareLocalOrExit({
      out: opts.out,
      force: opts.force,
      inputs: [],
      speech: !transcript && choice.video.kind !== "gif",
      json: opts.json,
    });
    claimed = prepared.dir;

    workDir = mkdtempSync(join(tmpdir(), "clipy-x-"));
    const videoPath = join(workDir, `x-${post.postId}.mp4`);
    say(`Downloading the video${variant.width && variant.height ? ` (${variant.width}x${variant.height})` : ""}; the copy stays on this machine…`);
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
    try {
      await downloadXVideo(variant, videoPath);
    } finally {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
    }

    const warnings: string[] = [];
    if (choice.of > 1) {
      warnings.push(
        `The post has ${choice.of} videos and this recording is video ${choice.index}. For another, pass the post link ending in /video/<n>.`,
      );
    }
    if (choice.video.kind === "gif") warnings.push("The post's media is a GIF: a short silent loop, so there is no speech to transcribe.");

    const firstLine = (owner.text || post.text).split("\n").find((l) => l.trim())?.trim() ?? "";
    const title =
      opts.title ??
      (`${ownerHandle ? `${ownerHandle} on X` : "X post"}${firstLine ? `: ${firstLine.length > 80 ? `${firstLine.slice(0, 79)}…` : firstLine}` : ""}`);
    const author = (p: { screenName: string; authorName: string }) =>
      p.screenName ? `@${p.screenName}${p.authorName ? ` (${p.authorName})` : ""}` : p.authorName || undefined;

    takeStarted = true;
    await finishLocalTake(
      {
        videoPath,
        out: opts.out,
        force: opts.force,
        prepared,
        title,
        transcript,
        captureWarnings: warnings,
        origin: {
          kind: "post",
          platform: "X",
          url,
          postId: post.postId,
          ...(author(post) ? { author: author(post) } : {}),
          ...(post.createdAt ? { postedAt: post.createdAt } : {}),
          ...(post.text ? { text: post.text } : {}),
          ...(choice.fromQuoted && post.quoted
            ? {
                quoted: {
                  url: canonicalXUrl(post.quoted.postId, post.quoted.screenName || undefined),
                  ...(author(post.quoted) ? { author: author(post.quoted) } : {}),
                  ...(post.quoted.text ? { text: post.quoted.text } : {}),
                },
              }
            : {}),
          ...(choice.of > 1 ? { videoLabel: `video ${choice.index} of ${choice.of}` } : {}),
        },
        json: opts.json,
      },
      {
        source: {
          kind: "x",
          url,
          postId: post.postId,
          ...(post.screenName ? { author: post.screenName } : {}),
          video: { index: choice.index, of: choice.of, fromQuoted: choice.fromQuoted, kind: choice.video.kind },
        },
      },
    );
  } catch (e) {
    if (claimed && !takeStarted) await releaseLocalOut(claimed);
    fail(e);
  } finally {
    if (workDir) rmSync(workDir, { recursive: true, force: true });
  }
}

/** One-shot `clipy record --source screen --for N` on Linux. */
async function cmdRecordLinux(
  ctx: Ctx,
  opts: {
    forSec: number;
    name?: string;
    description?: string;
    recordingKind?: string;
    /** What the recorder expected to happen (--expected). Optional. */
    expectedResult?: string;
    window?: string;
    display?: string;
    xDisplay?: string;
    virtualDisplay?: boolean;
    width: number;
    height: number;
    notes: ParsedNote[];
    json: boolean;
    /** --local: build the AREC on this machine instead of uploading. */
    local?: { out?: string; force?: boolean };
  },
): Promise<{
  publicId: string;
  shareUrl: string;
  contextUrl: string;
  sizeBytes: number;
  source: CaptureSourceResult;
  windowCapture?: "window" | "area";
} | null> {
  if (!opts.local) requireKey(ctx);
  if (maxPassRef(opts.notes) > 0) {
    die('pass-scoped --note values need --viewports; a screen recording is one take, so use "12: text"', 2);
  }
  const plan = planLinuxCapture(opts);
  // --local: config, provider, ffmpeg and --out are settled before recording.
  const prepared = opts.local
    ? await prepareLocalOrExit({ out: opts.local.out, force: opts.local.force, json: opts.json })
    : undefined;
  let localStarted = false;
  // --local: Ctrl-C, SIGTERM and SIGHUP end the take early and it is still
  // built, instead of killing the CLI and leaving ffmpeg and Xvfb running.
  let stopRequested = false;
  const releaseSignals = opts.local
    ? onStopSignal(() => {
        if (!stopRequested && !opts.json) process.stderr.write(`${c.dim("stopping early; building the take…")}\n`);
        stopRequested = true;
      })
    : () => {};
  let vd: Awaited<ReturnType<typeof startVirtualDisplay>> | null = null;
  const auto: NarrationNote[] = [];
  const workDir = join(tmpdir(), `clipy-record-${randomUUID()}`);
  // Set when an upload fails: the finished video is kept for the user to
  // retry, and only the intermediate segments are removed.
  let keptVideo: string | null = null;
  try {
    vd = plan.virtualDisplay ? await startVirtualDisplay(plan.virtualDisplay) : null;
    const xDisplay = vd?.display ?? plan.xDisplay!;
    if (vd) {
      process.stderr.write(
        `${c.bold("virtual display:")} ${xDisplay}: launch apps there with DISPLAY=${xDisplay}; it closes when the recording ends.\n`,
      );
    }
    const recorder = await startScreenRecorder({
      xDisplay,
      target: plan.target ?? { kind: "display", display: defaultDisplay(listLinuxSources(xDisplay)) },
      tmpDir: workDir,
      caps: ffmpegCaps(realRunner),
    });
    if (!opts.json) process.stderr.write(`${c.dim(`recording ${plan.label} for ${opts.forSec}s…`)}\n`);
    const until = recorder.startedAt + opts.forSec * 1000;
    while (Date.now() < until && !stopRequested) {
      await new Promise((r) => setTimeout(r, 400));
      let note: string | null = null;
      try {
        note = recorder.tick();
      } catch (e) {
        auto.push({ startMs: Date.now() - recorder.startedAt, text: `[auto] screen capture stopped: ${(e as Error).message}` });
        break;
      }
      if (note) auto.push({ startMs: Date.now() - recorder.startedAt, text: note });
      if (recorder.ended()) break;
    }
    let videoPath: string;
    try {
      videoPath = await recorder.finish();
    } catch (e) {
      if (!opts.local) throw e;
      // --local keeps what was recorded: the segments stay for the user.
      keptVideo = workDir;
      throw new Error(`${(e as Error).message}\nThe capture segments were kept at ${workDir}`);
    }
    const notes: NarrationNote[] = [
      ...opts.notes.map((n) => ({ startMs: n.startMs ?? 0, text: n.text })),
      ...auto,
    ].sort((a, b) => a.startMs - b.startMs);
    if (opts.local) {
      // A failure from here on keeps the video in the take folder.
      localStarted = true;
      releaseSignals();
      await finishLocalTake(
        {
          videoPath,
          moveVideo: true,
          prepared,
          title: opts.name ?? `Screen recording of ${plan.label}`,
          description: opts.description,
          expectedResult: opts.expectedResult,
          recordingKind: opts.recordingKind,
          narration: localNarration(notes),
          origin: { kind: "capture", sourceName: plan.label },
          json: opts.json,
        },
        { source: captureSourceResult(plan.resolved), ...(plan.windowCapture ? { windowCapture: plan.windowCapture } : {}) },
      );
      return null;
    }
    let uploaded: Awaited<ReturnType<typeof uploadVideoToClipy>>;
    try {
      uploaded = await uploadVideoToClipy(ctx, {
        videoPath,
        name: opts.name,
        description: opts.description,
        recordingKind: opts.recordingKind,
        expectedResult: opts.expectedResult,
        narration: notes.length ? { notes } : undefined,
        log: (m) => {
          if (!opts.json) process.stderr.write(`${m}\n`);
        },
      });
    } catch (e) {
      keptVideo = videoPath;
      throw new Error(`${(e as Error).message}\nThe recording was kept at: ${videoPath}`);
    }
    return {
      publicId: uploaded.publicId,
      shareUrl: uploaded.shareUrl,
      contextUrl: uploaded.contextUrl,
      sizeBytes: uploaded.sizeBytes,
      source: captureSourceResult(plan.resolved),
      windowCapture: plan.windowCapture,
    };
  } finally {
    releaseSignals();
    await vd?.stop();
    if (prepared && !localStarted && keptVideo !== workDir) await releaseLocalOut(prepared.dir);
    if (keptVideo === workDir) {
      // --local capture that could not be joined: everything stays.
    } else if (keptVideo) {
      for (const name of readdirSync(workDir)) {
        if (name.startsWith("segment-")) rmSync(join(workDir, name), { force: true });
      }
    } else {
      rmSync(workDir, { recursive: true, force: true });
    }
  }
}

/** `clipy sources` on Linux: the same shape the Mac app reports. */
function printLinuxSources(sources: LinuxSources, json: boolean): void {
  if (json) {
    printJson({
      xDisplay: sources.xDisplay,
      displays: sources.displays.map((d) => ({ ...d, source: describeDisplay(d) })),
      windows: sources.windows.map((w) => ({ ...w, source: describeWindow(w) })),
      ...(sources.windowsUnavailable ? { windowsUnavailable: sources.windowsUnavailable } : {}),
    });
    return;
  }
  process.stdout.write(`${c.bold(`displays on ${sources.xDisplay}`)}\n`);
  for (const d of sources.displays) process.stdout.write(`  ${d.id}  ${d.name}  ${d.width}×${d.height}\n`);
  process.stdout.write(`${c.bold("windows")}\n`);
  if (sources.windowsUnavailable) process.stdout.write(`  ${c.dim(sources.windowsUnavailable)}\n`);
  for (const w of sources.windows) process.stdout.write(`  ${w.id}  ${windowLabel(w)}  ${w.width}×${w.height}\n`);
  if (!sources.windowsUnavailable && sources.windows.length === 0) process.stdout.write(`  ${c.dim("(none)")}\n`);
}

// --- Mac bridge flows (--source mac-screen): the desktop app records -------

/** Resolves --window/--display to a bridge capture source (null = app default,
 *  i.e. the full primary display). die()s with the candidate list on no/ambiguous
 *  match so the agent can correct itself. */
async function resolveBridgeTarget(
  info: BridgeInfo,
  opts: { window?: string; display?: string },
): Promise<{ source: CaptureSource; label: string; resolved: ResolvedSource } | null> {
  if (!opts.window && !opts.display) return null;
  try {
    return await resolveCaptureSource(info, opts);
  } catch (e) {
    die((e as Error).message);
  }
}

/** The `source` object reported by `session start --json` / `record --json`:
 *  the identity descriptor plus the caller-facing guidance note. Kept a SIBLING
 *  of `audio` and shaped exactly like each entry's `source` in
 *  `clipy sources --json` (plus `note`), so a caller can compare its pick against
 *  what the camera reports field-for-field. */
type CaptureSourceResult = (ResolvedSource & { note: string }) | null;

const CAPTURE_SOURCE_NOTE =
  "compare this against the surface your driver is acting on; Clipy will never focus or foreground a window/tab for you";

/** Build the reported capture source. With no --window/--display the Mac app
 *  records its default, which IS a display capture — so the kind is "display"
 *  (never "mac-screen", which names the transport). We don't know WHICH display
 *  without resolving one, so id/title are omitted rather than guessed. */
function captureSourceResult(resolved: ResolvedSource | undefined): CaptureSourceResult {
  if (resolved) return { ...resolved, note: CAPTURE_SOURCE_NOTE };
  return { kind: "display", note: CAPTURE_SOURCE_NOTE };
}

/**
 * Audio for an agent-initiated screen recording. The DEFAULT IS MIC OFF: an
 * agent recording on your behalf is not the same consent as you clicking Record,
 * and nobody asked for the room — or whatever call you're on — to be captured.
 * Agent narration rides on marks, not speech, so the mic buys nothing by default.
 * System audio stays on (it captures the machine, not the room). Mirrors
 * agent_audio_options() in desktop/src-tauri/src/agent_bridge.rs.
 */
interface AudioChoice {
  includeSystemAudio: boolean;
  includeMic: boolean;
}

/** Human-readable resolved audio, e.g. "system on, mic off". */
function describeAudio(a: AudioChoice): string {
  return `system ${a.includeSystemAudio ? "on" : "off"}, mic ${a.includeMic ? "ON" : "off"}`;
}

/**
 * Read the audio config the APP echoed back from `start` (agent_bridge.rs echoes
 * the resolved options). Returns null when the app didn't echo — which is exactly
 * how we detect a desktop build that predates agent audio handling and silently
 * ignored our request. Capability detection beats a hardcoded version compare:
 * it reports what actually happened rather than what a version number implies.
 */
function echoedAudio(startResult: Record<string, unknown>): AudioChoice | null {
  const a = startResult.audio as { includeSystemAudio?: unknown; includeMic?: unknown } | undefined;
  if (!a || typeof a !== "object") return null;
  if (typeof a.includeSystemAudio !== "boolean" || typeof a.includeMic !== "boolean") return null;
  return { includeSystemAudio: a.includeSystemAudio, includeMic: a.includeMic };
}

/**
 * Bridge protocol version that introduced agent audio control — an honoured
 * `audio` object and a mic that defaults OFF. Mirrors PROTOCOL_VERSION in
 * desktop/src-tauri/src/agent_bridge.rs, whose own comment is the contract:
 * below this, the app silently ignores the field and records with ITS defaults.
 */
const AUDIO_PROTOCOL_VERSION = 2;

/**
 * From bridge protocol v3 the app says how it records a window: `window` (its
 * own pixels, the macOS default) or `area` (the fixed screen rectangle, which
 * records anything on top of it). An older app always records the area, so an
 * agent must not be told the window is isolated.
 */
const WINDOW_CAPTURE_PROTOCOL_VERSION = 3;

function warnWindowNotIsolated(emit: (m: string) => void, reason: string): void {
  emit(
    c.yellow(
      `warning: ${reason}, so it records the window's screen area: windows on top of it, and ` +
        `anything else that enters the rectangle, are recorded too. Update the Clipy app ` +
        `(https://clipy.online/download) to record a window by itself.`,
    ),
  );
}

/** Before `start`: an app too old to say how it records a window records the area. */
function warnWindowCaptureUnknown(
  protocolVersion: number,
  target: { resolved: ResolvedSource } | null,
  emit: (m: string) => void,
): boolean {
  if (target?.resolved.kind !== "window" || protocolVersion >= WINDOW_CAPTURE_PROTOCOL_VERSION) return false;
  warnWindowNotIsolated(emit, `this Clipy app speaks bridge protocol v${protocolVersion} (needs v${WINDOW_CAPTURE_PROTOCOL_VERSION})`);
  return true;
}

/** After `start`: what the app confirmed, and "area" when it confirmed nothing. */
function appliedWindowCapture(
  target: { resolved: ResolvedSource } | null,
  startResult: Record<string, unknown>,
  emit: (m: string) => void,
  warned: boolean,
): "window" | "area" | undefined {
  if (target?.resolved.kind !== "window") return undefined;
  const echoed = startResult.windowCapture;
  if (echoed === "window") return "window";
  if (!warned) {
    warnWindowNotIsolated(
      emit,
      echoed === "area" ? "the Clipy app is set to record a window with its screen area" : "the Clipy app did not confirm how it records the window",
    );
  }
  return "area";
}

/**
 * Warn BEFORE `start` when the running app can't honour the audio request.
 * The timing is the entire point. The echo check below can only report what
 * happened once the mic has already been live for the length of the recording,
 * and a privacy flag must not fail open for that long. The discovery file
 * carries protocolVersion, so we can say it while the camera is still off.
 *
 * Returns true when it fired, so the post-start check doesn't say it twice.
 */
function warnAudioUncontrollable(
  protocolVersion: number,
  requested: AudioChoice,
  emit: (m: string) => void,
): boolean {
  if (protocolVersion >= AUDIO_PROTOCOL_VERSION) return false;
  emit(
    c.yellow(
      `warning: this Clipy app speaks bridge protocol v${protocolVersion} and cannot apply audio settings ` +
        `(needs v${AUDIO_PROTOCOL_VERSION}) — it will record with the APP's own defaults, so your ` +
        `MICROPHONE MAY BE RECORDING. Update the Clipy app (https://clipy.online/download) to make ` +
        `"${describeAudio(requested)}" take effect.`,
    ),
  );
  return true;
}

/**
 * Report the audio that was actually applied, and warn loudly when the app did
 * not confirm it. The dangerous direction is the silent one: on a desktop build
 * that ignores the audio field, "mic off" is what we asked for and MIC ON is what
 * happens — so an unconfirmed request is a privacy warning, not a footnote.
 *
 * This is the second of two gates. `warnAudioUncontrollable` catches the known
 * case from the version alone before recording starts; this catches the app that
 * claims the protocol but doesn't echo, which is an anomaly rather than an old
 * build. Both fail closed toward "assume the mic is live".
 */
function reportAudio(
  requested: AudioChoice,
  applied: AudioChoice | null,
  emit: (m: string) => void,
  alreadyWarned = false,
): AudioChoice {
  // Same reasoning as warnAudioUncontrollable's emitter: the informational line
  // may be suppressed under --json, the privacy warning may not.
  const warn = (m: string) => process.stderr.write(`${m}\n`);
  if (!applied) {
    if (!alreadyWarned) {
      warn(
        c.yellow(
          `warning: this Clipy app did not confirm the audio settings, so it may be recording with its ` +
            `own defaults and your MICROPHONE MAY BE RECORDING. ` +
            `Update the Clipy app (https://clipy.online/download) to make "${describeAudio(requested)}" take effect.`,
        ),
      );
    }
    return requested;
  }
  emit(`${c.dim("audio:")} ${describeAudio(applied)}`);
  return applied;
}

/** One-shot real-screen recording through the running Clipy app. */
async function cmdRecordMac(opts: {
  audio: AudioChoice;
  forSec: number;
  name?: string;
  description?: string;
  recordingKind?: string;
  /** What the recorder expected to happen (--expected). Optional. */
  expectedResult?: string;
  notes: ParsedNote[];
  window?: string;
  display?: string;
  json: boolean;
}): Promise<{
  publicId: string;
  shareUrl: string;
  source: CaptureSourceResult;
  audio: AudioChoice;
  windowCapture?: "window" | "area";
}> {
  // A real-screen capture is one continuous take — there are no viewport passes
  // to anchor pass-scoped notes against.
  const macMaxRef = maxPassRef(opts.notes);
  if (macMaxRef > 1) {
    die(
      `--note "pass${macMaxRef}: …" needs --viewports (multiple passes). --source mac-screen is one continuous capture — use an absolute timestamp, e.g. --note "12: text".`,
      2,
    );
  }
  const info = readBridgeInfo();
  const log = (m: string) => {
    if (!opts.json) process.stderr.write(`${m}\n`);
  };
  const target = await resolveBridgeTarget(info, opts);
  log(
    `${c.dim(`asking the Clipy app (v${info.appVersion}) to record ${target?.label ?? "the screen"}…`)}`,
  );
  // Name the surface the camera resolved to, live, before the capture burns time.
  if (target) {
    log(
      `${c.bold(`recording ${target.resolved.kind}:`)} "${target.resolved.title}" (id ${target.resolved.id})\n` +
        `${c.dim("confirm that is the surface you are driving — Clipy never brings it to the front for you.")}`,
    );
  }
  // --type on the mac path: the current Clipy app doesn't forward recordingKind
  // from the bridge to its raw-upload/complete call (its AgentCompleteExtras has
  // no such field — desktop follow-up). We still send it (serde ignores unknown
  // start-args, so it's forward-compatible) but tell the user it isn't applied
  // yet, rather than silently dropping their intent.
  if (opts.recordingKind) {
    log(
      c.yellow(
        `note: --type is not applied to --source mac-screen recordings yet (needs a Clipy app update)`,
      ),
    );
  }
  if (opts.expectedResult) {
    log(
      c.yellow(
        `note: --expected is not applied to --source mac-screen recordings yet; run clipy update <id> --expected "<text>" afterwards`,
      ),
    );
  }
  // Before the camera turns on, not after — see warnAudioUncontrollable().
  // Deliberately NOT `log`: a "your mic may be live" warning must survive
  // --json, and stderr never corrupts the JSON on stdout.
  const audioUncontrollable = warnAudioUncontrollable(info.protocolVersion, opts.audio, (m) =>
    process.stderr.write(`${m}\n`),
  );
  const windowWarned = warnWindowCaptureUnknown(info.protocolVersion, target, (m) => process.stderr.write(`${m}\n`));
  const notes = resolveNarrationNotes(opts.notes, [0]);
  const startResult = await bridgeRequest(info, "start", {
    // Explicit, never implicit: an absent field would fall through to the app's
    // interactive defaults on older builds (mic ON) — see reportAudio().
    audio: { includeSystemAudio: opts.audio.includeSystemAudio, includeMic: opts.audio.includeMic },
    // The recording is stopped by us after forSec; maxSec is the safety net
    // in case this CLI process dies mid-wait.
    maxSec: Math.min(opts.forSec + 60, 1800),
    title: opts.name,
    description: opts.description,
    ...(opts.recordingKind ? { recordingKind: opts.recordingKind } : {}),
    notes: notes.map((n) => ({ startMs: n.startMs, text: n.text })),
    ...(target ? { source: target.source } : {}),
  });
  const appliedAudio = reportAudio(
    opts.audio,
    echoedAudio(startResult),
    log,
    audioUncontrollable,
  );
  const windowCapture = appliedWindowCapture(target, startResult, (m) => process.stderr.write(`${m}\n`), windowWarned);
  log(`${c.dim(`recording for ${opts.forSec}s…`)}`);
  await new Promise((r) => setTimeout(r, opts.forSec * 1000));
  log(`${c.dim("stopping + uploading…")}`);
  const result = await bridgeRequest(info, "stop");
  return {
    publicId: String(result.publicId ?? ""),
    shareUrl: String(result.shareUrl ?? ""),
    // The surface the camera actually filmed, for `record --json`.
    source: captureSourceResult(target?.resolved),
    // Sibling, NOT inside `source`: audio is a property of the capture, not of
    // the surface — folding it in would muddy `source` and break its shape
    // parity with `clipy sources --json` entries.
    audio: appliedAudio,
    ...(windowCapture ? { windowCapture } : {}),
  };
}

/** What a running app can capture, so --window/--display have ids. */
function printBridgeSources(sources: Awaited<ReturnType<typeof listSources>>, json: boolean, hint: string): void {
  if (json) {
    // Each entry carries the SAME `source` descriptor shape that
    // `session start --json` / `record --json` report for the resolved
    // capture, so a caller can compare "what I picked" against "what the
    // camera reports" with a direct object comparison — no transforming.
    printJson({
      displays: sources.displays.map((d) => ({ ...d, source: describeDisplay(d) })),
      windows: sources.windows.map((w) => ({ ...w, source: describeWindow(w) })),
    });
    return;
  }
  process.stdout.write(`${c.bold("DISPLAYS")}\n`);
  for (const d of sources.displays) {
    process.stdout.write(`  ${d.id}\t${d.name || "display"}\t${c.dim(`${d.width}×${d.height}`)}\n`);
  }
  process.stdout.write(`${c.bold("WINDOWS")}\n`);
  for (const w of sources.windows) {
    process.stdout.write(`  ${w.id}\t${windowLabel(w)}\t${c.dim(`${w.width}×${w.height}`)}\n`);
  }
  process.stdout.write(`${c.dim(hint)}\n`);
}

function appGoneMessage(state: SessionState): string {
  return state.bridge?.edition === "local"
    ? "Clipy Local is no longer running, so the session was cleared. Start a new one."
    : "the Clipy app is no longer running — session cleared. Start a new one.";
}

/** The app for a --local take: Clipy Local, or the official app when it can
 *  keep the take on this computer. Never an app that would upload. */
function readLocalBridgeOrDie(): BridgeInfo {
  try {
    return readBridgeInfo("local");
  } catch (e) {
    die((e as Error).message);
  }
}

/** Waits `seconds`, or less when Ctrl-C, SIGTERM or SIGHUP arrives (the take is still kept). */
function waitOrStopSignal(seconds: number): Promise<void> {
  return new Promise((resolveWait) => {
    let dispose = () => {};
    const timer = setTimeout(() => {
      dispose();
      resolveWait();
    }, seconds * 1000);
    dispose = onStopSignal(() => {
      clearTimeout(timer);
      dispose();
      resolveWait();
    });
  });
}

/** A local take's `stop` payload in the shape of the other --local results. */
function localBridgeResultJson(result: Record<string, unknown>, app: string, extra: Record<string, unknown> = {}) {
  const arec = String(result.arecPath ?? "");
  const dir = typeof result.directory === "string" && result.directory ? result.directory : dirname(arec);
  const status = typeof result.status === "string" ? result.status : "processing";
  return {
    ok: status !== "failed",
    local: true,
    app,
    arec,
    arecPath: arec,
    dir,
    out: dir,
    video: join(dir, "recording.mp4"),
    status,
    message: typeof result.message === "string" ? result.message : "",
    recordingId: typeof result.recordingId === "string" ? result.recordingId : null,
    sizeBytes: Number(result.sizeBytes ?? 0),
    autoStopped: Boolean(result.autoStopped),
    ...(result.timedOut ? { timedOut: true } : {}),
    ...extra,
  };
}

/** The end of a local take: the AREC path last on stdout, or one JSON object. */
function reportLocalBridgeResult(result: Record<string, unknown>, json: boolean, app: string, extra: Record<string, unknown> = {}): void {
  const out = localBridgeResultJson(result, app, extra);
  if (out.status === "failed") process.exitCode = 1;
  if (out.status !== "ready") {
    process.stderr.write(`Warning: ${app} reports ${out.status}${out.message ? `: ${out.message}` : ""}\n`);
  }
  if (json) {
    printJson(out);
    return;
  }
  process.stderr.write(
    `Done in ${app} (${out.status}). Nothing was uploaded. Give your AI agent the path below.\n` +
      `Want a share link anyone can watch, with no signup to watch? Run: clipy upload ${JSON.stringify(out.video)}\n`,
  );
  process.stdout.write(`${out.arec}\n`);
}

/**
 * Start a local take. The official app keeps a take on this computer only
 * when it says so: a start that does not echo `local: true` is aborted at
 * once rather than left to upload.
 */
async function startLocalTake(info: BridgeInfo, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const started = await bridgeRequest(info, "start", args).catch((e: Error) => die(e.message));
  if (started.local !== true) {
    const aborted = await bridgeRequest(info, "abort").then(
      () => true,
      () => false,
    );
    die(
      aborted
        ? "the Clipy app started an uploading recording instead of a local take, so it was discarded. Update Clipy from https://clipy.online/download and try again"
        : "the Clipy app started an uploading recording instead of a local take, and it could not be stopped from here: it may still be recording and uploading. Cancel it in the Clipy app now, then update Clipy from https://clipy.online/download",
    );
  }
  return started;
}

/** `clipy record --local --source mac-screen`: one take kept on this computer, through Clipy Local or the official app. */
async function cmdRecordMacLocal(opts: {
  audio: AudioChoice;
  forSec: number;
  name?: string;
  description?: string;
  recordingKind?: string;
  expectedResult?: string;
  notes: ParsedNote[];
  window?: string;
  display?: string;
  json: boolean;
}): Promise<void> {
  if (maxPassRef(opts.notes) > 0) {
    die('pass-scoped --note values need --viewports; a screen recording is one take, so use "12: text"', 2);
  }
  const info = readLocalBridgeOrDie();
  const app = localTakeAppName(info);
  const log = (m: string) => {
    if (!opts.json) process.stderr.write(`${m}\n`);
  };
  const target = await resolveBridgeTarget(info, opts);
  log(c.dim(`asking ${app} (v${info.appVersion || "?"}) to record ${target?.label ?? "the screen"} on this computer…`));
  if (target) {
    log(
      `${c.bold(`recording ${target.resolved.kind}:`)} "${target.resolved.title}" (id ${target.resolved.id})\n` +
        c.dim("confirm that is the surface you are driving; Clipy never brings it to the front for you."),
    );
  }
  if (opts.recordingKind || opts.expectedResult) {
    log(c.yellow("note: --type and --expected are not applied to local takes"));
  }
  const audioUncontrollable = warnAudioUncontrollable(info.protocolVersion, opts.audio, (m) => process.stderr.write(`${m}\n`));
  const windowWarned = warnWindowCaptureUnknown(info.protocolVersion, target, (m) => process.stderr.write(`${m}\n`));
  const startResult = await startLocalTake(info, {
    audio: { includeSystemAudio: opts.audio.includeSystemAudio, includeMic: opts.audio.includeMic },
    maxSec: Math.min(opts.forSec + 60, 1800),
    title: opts.name,
    description: opts.description,
    notes: resolveNarrationNotes(opts.notes, [0]).map((n) => ({ startMs: n.startMs, text: n.text })),
    ...(target ? { source: target.source } : {}),
  });
  const appliedAudio = reportAudio(opts.audio, echoedAudio(startResult), log, audioUncontrollable);
  const windowCapture = appliedWindowCapture(target, startResult, (m) => process.stderr.write(`${m}\n`), windowWarned);
  log(c.dim(`recording for ${opts.forSec}s (Ctrl-C stops early and keeps the take)…`));
  await waitOrStopSignal(opts.forSec);
  log(c.dim(`stopping; ${app} is building the AREC on this computer…`));
  const result = await bridgeRequest(info, "stop").catch((e: Error) => die(e.message));
  reportLocalBridgeResult(result, opts.json, app, {
    captureMode: "mac-screen",
    source: captureSourceResult(target?.resolved),
    audio: appliedAudio,
    ...(windowCapture ? { windowCapture } : {}),
  });
}

/** `clipy session start --local --source mac-screen`: Clipy Local or the official app keeps the take on this computer; stop returns its AREC. */
async function cmdSessionStartMacLocal(opts: Parameters<typeof cmdSessionStart>[1]): Promise<void> {
  const file = sessionFilePath(process.cwd());
  const existing = readSessionState(file);
  if (existing && sessionIsActive(existing)) {
    die("a recording session is already active here: finish it with `clipy session stop` or discard it with `clipy session abort`");
  }
  const info = readLocalBridgeOrDie();
  const app = localTakeAppName(info);
  const maxSec = Math.min(Math.max(1, opts.maxSec), SESSION_HARD_CAP_SEC);
  const target = await resolveBridgeTarget(info, opts);
  if ((opts.recordingKind || opts.expectedResult) && !opts.json) {
    process.stderr.write(`${c.yellow("note: --type and --expected are not applied to local takes")}\n`);
  }
  const audioUncontrollable = warnAudioUncontrollable(info.protocolVersion, opts.audio, (m) => process.stderr.write(`${m}\n`));
  const windowWarned = warnWindowCaptureUnknown(info.protocolVersion, target, (m) => process.stderr.write(`${m}\n`));
  const startResult = await startLocalTake(info, {
    audio: { includeSystemAudio: opts.audio.includeSystemAudio, includeMic: opts.audio.includeMic },
    maxSec,
    title: opts.name,
    description: opts.description,
    ...(target ? { source: target.source } : {}),
  });
  writeSessionState(file, macSessionState(info, maxSec));
  const appliedAudio = reportAudio(opts.audio, echoedAudio(startResult), (m) => process.stderr.write(`${m}\n`), audioUncontrollable);
  const windowCapture = appliedWindowCapture(target, startResult, (m) => process.stderr.write(`${m}\n`), windowWarned);
  if (opts.json) {
    printJson({
      state: "recording",
      local: true,
      app,
      captureMode: "mac-screen",
      maxSec,
      recordingId: typeof startResult.recordingId === "string" ? startResult.recordingId : null,
      arec: typeof startResult.arecPath === "string" ? startResult.arecPath : null,
      out: typeof startResult.directory === "string" ? startResult.directory : null,
      target: target?.label,
      source: captureSourceResult(target?.resolved),
      audio: appliedAudio,
      ...(windowCapture ? { windowCapture } : {}),
    });
    return;
  }
  process.stdout.write(`${c.green("✓")} ${app} is recording ${target ? target.label : "your screen"} (max ${maxSec}s); it stays on this computer, nothing is uploaded\n`);
  if (target) {
    process.stdout.write(
      `${c.bold(`recording ${target.resolved.kind}:`)} "${target.resolved.title}" (id ${target.resolved.id})\n` +
        `${c.dim("confirm that is the surface you are driving; Clipy never brings it to the front for you.")}\n`,
    );
  }
  process.stdout.write(
    `${c.dim("while it runs:")} clipy mark "what just happened"\n` +
      `${c.dim("when finished:")} clipy session stop   ${c.dim("· discard:")} clipy session abort\n`,
  );
}

function macSessionState(info: BridgeInfo, maxSec: number): SessionState {
  const dir = sessionDir();
  return {
    version: 1,
    kind: "mac",
    bridge: {
      socketPath: info.socketPath,
      token: info.token,
      pid: info.pid,
      ...(info.edition === "local" ? { edition: "local" as const } : {}),
      ...(info.localTake ? { localTake: true } : {}),
    },
    pid: info.pid,
    cwd: process.cwd(),
    url: "mac-screen",
    maxSec,
    width: 0,
    height: 0,
    state: "recording",
    recordStartEpochMs: Date.now(),
    marksPath: join(dir, "unused"),
    controlPath: join(dir, "unused"),
    logPath: join(dir, "unused"),
    tmpDir: join(dir, "unused"),
  };
}

function bridgeInfoFromSession(state: SessionState): BridgeInfo {
  if (!state.bridge) {
    die("session file is missing bridge info — abort it with `clipy session abort` and restart");
  }
  return {
    socketPath: state.bridge.socketPath,
    token: state.bridge.token,
    pid: state.bridge.pid,
    appVersion: "",
    protocolVersion: 1,
    edition: state.bridge.edition ?? "cloud",
    localTake: state.bridge.localTake === true,
  };
}

/** The ready-to-run Playwright snippet printed after `session start --expose-cdp`.
 *  Encodes the four gotchas that otherwise cost an agent a debugging round:
 *  use connectOverCDP; the recorded page is contexts()[0].pages()[0] (a fresh
 *  context/page is NOT the one being recorded); viewportSize() is null over CDP;
 *  and a resize needs a CDP Emulation.setDeviceMetricsOverride, not setViewportSize. */
function cdpDriverSnippet(cdpHttpUrl: string): string {
  return [
    `${c.dim("drive the recorded page with your own Playwright:")}`,
    c.dim(`  const { chromium } = require('playwright');`),
    c.dim(`  const browser = await chromium.connectOverCDP(${JSON.stringify(cdpHttpUrl)});`),
    c.dim(`  const page = browser.contexts()[0].pages()[0];   // the page being recorded (a NEW context/page is not captured)`),
    c.dim(`  await page.goto('https://…');                     // navigate / click / fill as usual`),
    c.dim(`  const cdp = await browser.newCDPSession(page);    // page.viewportSize() is null over CDP —`),
    c.dim(`  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 720, deviceScaleFactor: 1, mobile: false });`),
    c.dim(`  resolve playwright for your script: NODE_PATH=$(clipy playwright-path) node driver.js`),
  ].join("\n");
}

// Same limits the server enforces (lib/server/agentNarration.ts); an invalid
// narration would fail the whole upload, so trim instead.
const EXTENSION_MAX_NOTES = 200;
const EXTENSION_MAX_NOTE_CHARS = 1_000;
const EXTENSION_MAX_NOTE_START_MS = 24 * 60 * 60 * 1000;

/** The session's marks as narration notes, plus the [verification] tally of
 *  driver-attested marks stamped at the stop. */
function extensionSessionNotes(state: SessionState): NarrationNote[] {
  let lines: string[] = [];
  try {
    lines = readFileSync(state.marksPath, "utf8").split("\n").filter(Boolean);
  } catch {
    // no marks
  }
  const notes: NarrationNote[] = [];
  for (const line of lines) {
    try {
      const m = JSON.parse(line) as { tMs?: unknown; text?: unknown };
      if (typeof m.tMs === "number" && typeof m.text === "string" && m.text.trim()) {
        notes.push({
          startMs: Math.min(EXTENSION_MAX_NOTE_START_MS, Math.max(0, Math.round(m.tMs))),
          text: m.text.trim().slice(0, EXTENSION_MAX_NOTE_CHARS),
        });
      }
    } catch {
      // skip a torn line
    }
  }
  notes.sort((a, b) => a.startMs - b.startMs);
  const tally = verificationNote({
    clipyPassed: 0,
    clipyFailed: 0,
    clipyUnverified: 0,
    driverPassed: state.attestedPassed ?? 0,
    driverFailed: state.attestedFailed ?? 0,
  });
  const stopMs = state.recordStartEpochMs
    ? Math.min(EXTENSION_MAX_NOTE_START_MS, Math.max(0, Date.now() - state.recordStartEpochMs))
    : 0;
  const kept = notes.slice(0, EXTENSION_MAX_NOTES - tally.length);
  return [...kept, ...tally.map((t) => ({ startMs: stopMs, text: t.text }))];
}

/** The server keeps 200 notes and stop adds one verification summary, so a
 *  200th mark would be dropped. Refuse it instead of reporting success. */
function refuseExtensionMarkOverLimit(state: SessionState, text: string): void {
  if (text.length > EXTENSION_MAX_NOTE_CHARS) {
    die(
      `this mark is ${text.length} characters (including any --observed annotation); the limit is ${EXTENSION_MAX_NOTE_CHARS}. Shorten it or split it into several marks.`,
      2,
    );
  }
  let count = 0;
  try {
    count = readFileSync(state.marksPath, "utf8").split("\n").filter(Boolean).length;
  } catch {
    // no marks yet
  }
  if (count >= EXTENSION_MAX_NOTES - 1) {
    die(`mark limit reached: a recording keeps at most ${EXTENSION_MAX_NOTES - 1} marks. Stop this recording and start another to keep going.`);
  }
}

/** Sends the mark to the extension before the CLI records it locally. If the
 *  extension cannot be reached the local copy still goes out at stop; if the
 *  recording already ended on its own, the mark is refused rather than
 *  reported as recorded. */
async function forwardExtensionMark(state: SessionState, tMs: number, text: string, summary?: string): Promise<void> {
  if (!(state.extensionFeatures ?? []).includes("mark") || !state.extensionRecordingId) return;
  // Retried, then refused: a mark the extension never received would be lost
  // if the recording auto-stops before session stop sends the local copy.
  let sent: Awaited<ReturnType<typeof sendExtensionMark>> | null = null;
  let lastError = "";
  for (let attempt = 1; attempt <= 3 && !sent; attempt++) {
    sent = await sendExtensionMark({
      port: extensionSessionPort(state),
      env: process.env,
      recordingId: state.extensionRecordingId,
      startMs: tMs,
      text,
      summary,
    }).catch((error: unknown) => {
      lastError = error instanceof Error ? error.message : String(error);
      return null;
    });
    if (!sent && attempt < 3) await new Promise((r) => setTimeout(r, 500 * attempt));
  }
  if (!sent) {
    die(`could not reach the Clipy extension to record this mark (${lastError}); it was not recorded. Check \`clipy session status\` and try again.`);
  }
  if (sent.ended) {
    die("the recording already ended (it reached --max and uploaded); this mark was not recorded. Run `clipy session stop` to collect it.");
  }
  if (!sent.ok) die(`the extension refused the mark: ${sent.error ?? "unknown error"}`);
}

function extensionSessionPort(state: SessionState): number {
  return state.chromePort ?? DEFAULT_CDP_PORT;
}

function extensionSessionId(state: SessionState): string {
  if (!state.extensionRecordingId) {
    die("session file is missing the extension recording id. Abort it with `clipy session abort` and restart");
  }
  return state.extensionRecordingId;
}

/** `--source chrome-extension`: the Clipy extension inside Chrome for Clipy
 *  records and uploads the tab itself. No daemon; the session file only routes
 *  stop/abort/status to the extension, like the Mac bridge path. */
async function cmdSessionStartExtension(opts: {
  url: string;
  name?: string;
  tabAudio?: boolean;
  recordingKind?: string;
  /** What the recorder expected to happen (--expected). Optional. */
  expectedResult?: string;
  maxSec: number;
  json: boolean;
  userDataDir?: string;
}): Promise<void> {
  let target: URL;
  try {
    target = new URL(opts.url);
  } catch {
    die(`invalid --url: ${opts.url}`, 2);
  }
  if (target.protocol !== "http:" && target.protocol !== "https:") {
    die(`--url must be http(s), got ${target.protocol}`, 2);
  }
  if (opts.userDataDir) {
    die("--user-data-dir doesn't apply to --source chrome-extension; it records in the persistent Chrome for Clipy profile", 2);
  }
  if (opts.recordingKind && !opts.json) {
    process.stderr.write(`${c.yellow("note: --type is not applied to --source chrome-extension recordings yet")}\n`);
  }
  if (opts.expectedResult && !opts.json) {
    process.stderr.write(
      `${c.yellow("note: --expected is not applied to --source chrome-extension recordings yet; after stop, run clipy update <id> --expected \"<text>\"")}\n`,
    );
  }
  const file = sessionFilePath(process.cwd());
  const existing = readSessionState(file);
  if (existing && sessionIsActive(existing)) {
    die(
      `a recording session is already active in this workspace (started for ${existing.url}).\n` +
        `Finish it with \`clipy session stop\` or discard it with \`clipy session abort\`.`,
    );
  }
  if (existing) reportKeptCapture(cleanupSessionFiles(existing, file));

  const maxSec = Math.min(Math.max(1, opts.maxSec), SESSION_HARD_CAP_SEC);
  let started: Awaited<ReturnType<typeof startExtensionRecording>>;
  try {
    started = await startExtensionRecording({
      home: homedir(),
      env: process.env,
      platform: process.platform,
      port: DEFAULT_CDP_PORT,
      targetUrl: target.href,
      maxSec,
      name: opts.name,
      tabAudio: opts.tabAudio,
      log: (m) => {
        if (!opts.json) process.stderr.write(`${c.dim(m)}\n`);
      },
    });
  } catch (error) {
    die(`could not start the extension recording: ${error instanceof Error ? error.message : String(error)}`);
  }
  // Always on stderr, even with --json: a requested feature was dropped.
  for (const warning of started.warnings) process.stderr.write(`${c.yellow(`warning: ${warning}`)}\n`);
  // The extension is recording from here on: record the session before
  // anything else can fail, or nothing could stop or collect it.
  const dir = sessionDir();
  const session: SessionState = {
    version: 1,
    kind: "chrome-extension",
    chromePort: started.port,
    extensionRecordingId: started.recordingId,
    extensionFeatures: started.features,
    extensionTargetId: started.targetId,
    // Chrome for Clipy's pid: the session is alive only while that browser is.
    pid: started.chromePid,
    cwd: process.cwd(),
    url: started.pageUrl || target.href,
    maxSec,
    width: 0,
    height: 0,
    state: "recording",
    recordStartEpochMs: started.startedAtEpochMs,
    cdpHttpUrl: started.cdpHttpUrl,
    marksPath: join(dir, `marks-${randomUUID()}.jsonl`),
    controlPath: join(dir, "unused"),
    logPath: join(dir, "unused"),
    tmpDir: join(dir, "unused"),
  };
  try {
    writeSessionState(file, session);
    markExtensionRecording(homedir(), {
      recordingId: started.recordingId,
      untilEpochMs: started.startedAtEpochMs + maxSec * 1000,
    });
  } catch (error) {
    await abortExtensionRecording({
      port: started.port,
      env: process.env,
      recordingId: started.recordingId,
    }).catch(() => {});
    die(`could not save the session, so the recording was cancelled: ${error instanceof Error ? error.message : String(error)}`);
  }
  const cdpUrl = (await discoverCdpWsUrl(started.port).catch(() => null)) ?? undefined;
  if (cdpUrl) writeSessionState(file, { ...session, cdpUrl });
  if (opts.json) {
    printJson({
      state: "recording",
      captureMode: "chrome-extension",
      url: session.url,
      maxSec,
      sessionFile: file,
      extensionVersion: started.extensionVersion,
      cdpUrl: cdpUrl ?? null,
      cdpHttpUrl: started.cdpHttpUrl,
      // The recorded tab, exactly: other tabs can share its url.
      targetId: started.targetId,
      pageWsUrl: `ws://127.0.0.1:${started.port}/devtools/page/${started.targetId}`,
    });
    return;
  }
  process.stdout.write(
    `${c.green("✓")} the Clipy extension is recording ${c.bold(session.url)} in Chrome for Clipy (max ${maxSec}s)\n` +
      `${c.dim("drive that tab over CDP:")} target ${started.targetId}  ${c.dim(`(ws://127.0.0.1:${started.port}/devtools/page/${started.targetId})`)}\n` +
      `${c.dim("when finished:")} clipy session stop   ${c.dim("· discard:")} clipy session abort\n`,
  );
}

async function cmdSessionStart(
  ctx: Ctx,
  opts: {
    url: string;
    name?: string;
    description?: string;
    recordingKind?: string;
    /** What the recorder expected to happen (--expected). Optional. */
    expectedResult?: string;
    maxSec: number;
    width: number;
    height: number;
    json: boolean;
    source: "web" | "mac-screen" | "linux-screen" | "chrome-for-clipy" | "chrome-extension";
    window?: string;
    display?: string;
    /** linux-screen: the X display to record (default $DISPLAY). */
    xDisplay?: string;
    /** linux-screen: start a private display and record it. */
    virtualDisplay?: boolean;
    exposeCdp?: boolean;
    diagnostics: DiagnosticsLevel;
    networkDetail: boolean;
    auth: AuthCapture;
    userDataDir?: string;
    profileDirectory?: string;
    audio: AudioChoice;
    /** --source chrome-extension only: record the tab's sound too. */
    tabAudio?: boolean;
    /** --local: build the AREC on this machine at stop instead of uploading. */
    local?: { out?: string; force?: boolean };
  },
): Promise<void> {
  if (opts.local && opts.source === "chrome-extension") die(LOCAL_EXTENSION_REFUSAL, 2);
  if (opts.local && opts.source === "mac-screen") {
    await cmdSessionStartMacLocal(opts);
    return;
  }
  if (opts.source === "chrome-extension") {
    await cmdSessionStartExtension(opts);
    return;
  }
  if (opts.source === "linux-screen") {
    await cmdSessionStartLinux(ctx, opts);
    return;
  }
  if (opts.source === "mac-screen") {
    const file = sessionFilePath(process.cwd());
    const existing = readSessionState(file);
    if (existing && existing.kind !== "mac" && sessionIsActive(existing)) {
      die("a web recording session is already active here — finish or abort it first");
    }
    const info = readBridgeInfo();
    const maxSec = Math.min(Math.max(1, opts.maxSec), SESSION_HARD_CAP_SEC);
    const target = await resolveBridgeTarget(info, opts);
    // See cmdRecordMac: --type isn't applied on the mac path yet (desktop gap);
    // send it forward-compat but tell the user.
    if (opts.recordingKind && !opts.json) {
      process.stderr.write(
        `${c.yellow("note: --type is not applied to --source mac-screen recordings yet (needs a Clipy app update)")}\n`,
      );
    }
    if (opts.expectedResult && !opts.json) {
      process.stderr.write(
        `${c.yellow("note: --expected is not applied to --source mac-screen recordings yet; after stop, run clipy update <id> --expected \"<text>\"")}\n`,
      );
    }
    // Before the camera turns on, not after — see warnAudioUncontrollable().
    const audioUncontrollable = warnAudioUncontrollable(info.protocolVersion, opts.audio, (m) =>
      process.stderr.write(`${m}\n`),
    );
    const windowWarned = warnWindowCaptureUnknown(info.protocolVersion, target, (m) =>
      process.stderr.write(`${m}\n`),
    );
    const startResult = await bridgeRequest(info, "start", {
      // Explicit, never implicit — see reportAudio(): an absent field falls
      // through to the app's interactive defaults (mic ON) on older builds.
      audio: { includeSystemAudio: opts.audio.includeSystemAudio, includeMic: opts.audio.includeMic },
      maxSec,
      title: opts.name,
      description: opts.description,
      ...(opts.recordingKind ? { recordingKind: opts.recordingKind } : {}),
      ...(target ? { source: target.source } : {}),
    });
    writeSessionState(file, macSessionState(info, maxSec));
    const appliedAudio = reportAudio(
      opts.audio,
      echoedAudio(startResult),
      (m) => process.stderr.write(`${m}\n`),
      audioUncontrollable,
    );
    const windowCapture = appliedWindowCapture(
      target,
      startResult,
      (m) => process.stderr.write(`${m}\n`),
      windowWarned,
    );
    if (opts.json) {
      printJson({
        state: "recording",
        // The transport, kept as a top-level string so callers that parsed the
        // old `source: "mac-screen"` still find it — `source` is now the
        // structured object describing what the camera points at.
        captureMode: "mac-screen",
        maxSec,
        target: target?.label,
        source: captureSourceResult(target?.resolved),
        audio: appliedAudio,
        ...(windowCapture ? { windowCapture } : {}),
      });
      return;
    }
    process.stdout.write(
      `${c.green("✓")} the Clipy app is recording ${target ? target.label : "your screen"} (max ${maxSec}s)\n`,
    );
    // Say plainly what the camera is filming, BEFORE the usage hints. A driver
    // working a background tab of this window would otherwise discover the
    // mismatch only after the recording is spent.
    if (target) {
      process.stdout.write(
        `${c.bold(`recording ${target.resolved.kind}:`)} "${target.resolved.title}" (id ${target.resolved.id})\n` +
          `${c.dim("confirm that is the surface you are driving — Clipy never brings it to the front for you.")}\n`,
      );
    }
    process.stdout.write(
      `${c.dim("while it runs:")} clipy mark "what just happened"\n` +
        `${c.dim("when finished:")} clipy session stop   ${c.dim("· discard:")} clipy session abort\n`,
    );
    return;
  }
  let target: URL;
  try {
    target = new URL(opts.url);
  } catch {
    die(`invalid --url: ${opts.url}`, 2);
  }
  if (target.protocol !== "http:" && target.protocol !== "https:") {
    die(`--url must be http(s), got ${target.protocol}`, 2);
  }
  const isChromeForClipy = opts.source === "chrome-for-clipy";
  let chromePort = DEFAULT_CDP_PORT;
  if (isChromeForClipy && opts.userDataDir) {
    die("--user-data-dir doesn't apply to --source chrome-for-clipy; it records the persistent Chrome for Clipy profile", 2);
  }
  validateAuthCapture(opts.auth, target.href); // usage errors (exit 2) before auth/daemonizing
  if (opts.userDataDir) validateUserDataDir(opts.userDataDir, opts.profileDirectory);
  const key = opts.local ? null : requireKey(ctx);
  // Chrome for Clipy records the tab's audio; headless captures are silent.
  const localOut = opts.local ? await localSessionOut(opts.local.out, opts.local.force, opts.json, isChromeForClipy) : undefined;
  await loadChromium(); // fail fast with install instructions before daemonizing
  // Chrome for Clipy is started HERE, in the parent, so a missing Chrome or a
  // dead CDP port is a loud immediate error rather than a daemon-log mystery.
  if (isChromeForClipy) {
    const chromeUp = await startChromeForClipy(homedir(), process.env, process.platform, DEFAULT_CDP_PORT);
    if (!chromeUp.ok) die(`Chrome for Clipy failed to start: ${chromeUp.error}`);
    chromePort = chromeUp.state.port;
  }
  sweepStaleProfileCopies();

  const file = sessionFilePath(process.cwd());
  const existing = readSessionState(file);
  if (existing && sessionIsActive(existing)) {
    die(
      `a recording session is already active in this workspace (pid ${existing.pid}, started for ${existing.url}).\n` +
        `Finish it with \`clipy session stop\` or discard it with \`clipy session abort\`.`,
    );
  }
  if (existing) reportKeptCapture(cleanupSessionFiles(existing, file)); // stale (daemon died) — clear

  // --profile-directory ⇒ copy the named profile into a scratch root HERE, in the
  // parent, so the user sees the loud disclosure (the daemon's stdout goes to a
  // log). The daemon launches against the scratch root and removes it at stop/abort;
  // profileScratchRoot flags it. Disclosure always to stderr, even under --json.
  let profileScratchRoot: string | undefined;
  const launchUserDataDir =
    opts.userDataDir && opts.profileDirectory
      ? (profileScratchRoot = copyProfileToScratchRoot(
          opts.userDataDir,
          opts.profileDirectory,
          (m) => process.stderr.write(`${m}\n`),
        ))
      : opts.userDataDir;

  const maxSec = Math.min(Math.max(1, opts.maxSec), SESSION_HARD_CAP_SEC);
  const id = randomUUID();
  const dir = sessionDir();
  mkdirSync(dir, { recursive: true });
  const state: SessionState = {
    version: 1,
    ...(isChromeForClipy ? { kind: "chrome-for-clipy" as const, chromePort } : {}),
    pid: 0,
    cwd: process.cwd(),
    url: target.href,
    name: opts.name,
    description: opts.description,
    recordingKind: opts.recordingKind,
    expectedResult: opts.expectedResult,
    maxSec,
    width: opts.width,
    height: opts.height,
    exposeCdp: opts.exposeCdp,
    diagnostics: opts.diagnostics,
    networkDetail: opts.networkDetail,
    storageStatePath: opts.auth.storageStatePath,
    initScriptPath: opts.auth.initScriptPath,
    cookieSpecs: opts.auth.cookieSpecs.length ? opts.auth.cookieSpecs : undefined,
    localStorageSpecs: opts.auth.localStorageSpecs.length ? opts.auth.localStorageSpecs : undefined,
    userDataDir: launchUserDataDir,
    profileScratchRoot,
    ...(localOut ? { local: { out: localOut } } : {}),
    state: "starting",
    marksPath: join(dir, `marks-${id}.jsonl`),
    controlPath: join(dir, `control-${id}.json`),
    logPath: join(dir, `daemon-${id}.log`),
    tmpDir: join(tmpdir(), `clipy-session-${id}`),
  };

  const logFd = openSync(state.logPath, "a");
  const child = spawn(process.execPath, [process.argv[1], "__session-daemon", file], {
    detached: true,
    stdio: ["ignore", logFd, logFd],
    env: {
      ...process.env,
      ...(key ? { CLIPY_API_KEY: key } : {}),
      CLIPY_API_URL: ctx.apiUrl,
    },
  });
  closeSync(logFd);
  if (!child.pid) die("failed to spawn the session daemon");
  state.pid = child.pid;
  writeSessionState(file, state);
  child.unref();

  // Wait for the daemon to actually start recording (first Chromium launch on
  // a cold cache can take a while) so the agent's next command lands inside a
  // live recording, not a race. chrome-for-clipy needs more headroom: it fully
  // loads the target page BEFORE capture (marker selection needs a real page),
  // and a heavy page can spend 30s on `load` alone.
  const deadline = Date.now() + (isChromeForClipy ? 150_000 : 60_000);
  for (;;) {
    const s = readSessionState(file);
    if (s?.state === "recording") break;
    if (s?.state === "failed") {
      die(`session failed to start: ${s.error ?? "unknown error"} (log: ${state.logPath})`);
    }
    if (Date.now() >= deadline || (s && !pidAlive(s.pid))) {
      die(`session daemon did not start in time (log: ${state.logPath})`);
    }
    await new Promise((r) => setTimeout(r, 300));
  }

  const started = readSessionState(file);
  if (opts.json) {
    printJson({
      state: "recording",
      url: target.href,
      maxSec,
      sessionFile: file,
      cdpUrl: started?.cdpUrl ?? null,
      cdpHttpUrl: started?.cdpHttpUrl ?? null,
      ...(localOut ? { local: true, out: localOut } : {}),
    });
    return;
  }
  process.stdout.write(`${c.green("✓")} recording ${c.bold(target.href)} (max ${maxSec}s)\n`);
  if (localOut) process.stdout.write(`${c.dim("local mode:")} nothing is uploaded; the AREC is written to ${localOut} at stop\n`);
  if (started?.cdpHttpUrl) {
    process.stdout.write(
      `${c.yellow("⚠ CDP exposed:")} any local process can attach to and control this browser while the session runs.\n`,
    );
    process.stdout.write(`${cdpDriverSnippet(started.cdpHttpUrl)}\n`);
  } else if (opts.exposeCdp) {
    // Asked for it, but it isn't up — either env-disabled or discovery failed.
    process.stdout.write(
      `${c.dim(
        process.env.CLIPY_DISABLE_CDP === "1"
          ? "CDP not exposed (CLIPY_DISABLE_CDP=1 overrides --expose-cdp)"
          : "CDP requested but the endpoint could not be established — see the daemon log",
      )}\n`,
    );
  }
  process.stdout.write(
    `${c.dim("while it runs:")} clipy mark "what just happened"\n` +
      `${c.dim("when finished:")} clipy session stop   ${c.dim("· discard:")} clipy session abort\n`,
  );
}

function requireSession(): { file: string; state: SessionState } {
  const file = sessionFileToUse();
  const state = readSessionState(file);
  if (!state) {
    die(`no recording session in this workspace. Start one with \`clipy session start --url <app>\`.`);
  }
  return { file, state };
}

/** Print a /mark or /chapter control response (or a file-fallback shape). A
 *  failed assertion prints a red ✗; everything else a green ✓. The mark text is
 *  already annotated daemon-side, so it carries the ✓/✗ + observed inline. */
function printMarkResult(res: Json, json: boolean): void {
  if (json) {
    printJson(res);
    return;
  }
  const sec = (Number(res.tMs ?? 0) / 1000).toFixed(1);
  const assert = res.assert as { passed?: boolean; attested?: boolean } | undefined;
  // Same typographic rule as the transcript: an ATTESTED mark leads with the hedge
  // glyph, never ✓/✗ — the terminal skim must read like the transcript skim.
  const glyph = assert?.attested
    ? c.yellow("≈")
    : assert && assert.passed === false
      ? c.red("✗")
      : c.green("✓");
  process.stdout.write(`${glyph} mark @ ${sec}s — ${String(res.text ?? "")}\n`);
}

interface MarkOpts {
  atSec?: number;
  agoSec?: number;
  assert?: MarkAssert;
  attest?: MarkAttest;
}

async function cmdMark(text: string, json: boolean, opts: MarkOpts): Promise<void> {
  const { file, state } = requireSession();
  const hasAssert = !!opts.assert;
  const attest = opts.attest;
  const backdated = opts.atSec != null || opts.agoSec != null;

  if (state.kind === "chrome-extension") {
    // The extension owns the page, not Clipy's daemon, so Clipy cannot evaluate
    // an assertion. Plain and driver-attested marks are kept here and sent with
    // the stop, where they become the recording's transcript.
    if (hasAssert) {
      die("Clipy-evaluated assertions need a Clipy-owned page: use --observed/--verdict to attach evidence you collected yourself", 2);
    }
    if (state.state !== "recording" || !state.recordStartEpochMs) {
      die(`session is ${state.state}; marks can only be added while recording`);
    }
    const nowMs = Math.max(0, Date.now() - state.recordStartEpochMs);
    const requestedMs =
      opts.atSec != null
        ? Math.round(opts.atSec * 1000)
        : opts.agoSec != null
          ? nowMs - Math.round(opts.agoSec * 1000)
          : nowMs;
    // A mark can only point inside the recording so far; the server would
    // reject a timestamp past 24h and fail the whole upload.
    const tMs = Math.min(nowMs, EXTENSION_MAX_NOTE_START_MS, Math.max(0, requestedMs));
    const markText = attest ? `${text.trim()} ${attestedMarkAnnotation(attest.verdict, attest.observed)}` : text.trim();
    refuseExtensionMarkOverLimit(state, markText);
    const passed = (state.attestedPassed ?? 0) + (attest?.verdict === "pass" ? 1 : 0);
    const failed = (state.attestedFailed ?? 0) + (attest && attest.verdict !== "pass" ? 1 : 0);
    // Sent with each verdict so a recording that auto-stops at --max still
    // ends with the tally; an explicit stop sends its own and this is unused.
    const summary = attest
      ? verificationNote({ clipyPassed: 0, clipyFailed: 0, clipyUnverified: 0, driverPassed: passed, driverFailed: failed })[0]?.text
      : undefined;
    await forwardExtensionMark(state, tMs, markText, summary);
    appendFileSync(state.marksPath, `${JSON.stringify({ tMs, text: markText })}\n`, { mode: 0o600 });
    if (attest) {
      state.attestedPassed = passed;
      state.attestedFailed = failed;
      writeSessionState(file, state);
    }
    printMarkResult(
      {
        tMs,
        text: markText,
        ...(attest ? { assert: { passed: attest.verdict === "pass", observed: attest.observed, attested: true } } : {}),
      },
      json,
    );
    return;
  }
  if (state.kind === "linux-screen" && hasAssert) {
    die(
      "Clipy-evaluated assertions need a Clipy-owned page; use --observed/--verdict to attach evidence you collected yourself",
      2,
    );
  }
  if (state.kind === "mac") {
    // The Mac app records the real screen — there is no Clipy-owned page to probe,
    // so Clipy-EVALUATED assertions can't run here. Driver-attested marks CAN: the
    // agent brings its own observation and Clipy holds the ledger.
    if (hasAssert) {
      die(
        "Clipy-evaluated assertions need a Clipy-owned page — use --observed/--verdict to attach evidence you collected yourself",
        2,
      );
    }
    if (backdated) {
      die("--at/--ago need a web session — the Mac bridge stamps each mark on its own clock", 2);
    }
    // Driver-attested: annotate here (nothing to evaluate) and keep a CLI-side
    // tally in the session file — there's no daemon to compute one, so
    // `session stop` emits the [verification] summary as a final bridge mark.
    const macText = attest ? `${text.trim()} ${attestedMarkAnnotation(attest.verdict, attest.observed)}` : text;
    const result = await bridgeRequest(bridgeInfoFromSession(state), "mark", { text: macText }).catch(
      (e: Error) => {
        if (e instanceof BridgeUnavailableError) {
          cleanupSessionFiles(state, file);
          die(appGoneMessage(state));
        }
        die(e.message);
      },
    );
    if (attest) {
      if (attest.verdict === "pass") state.attestedPassed = (state.attestedPassed ?? 0) + 1;
      else state.attestedFailed = (state.attestedFailed ?? 0) + 1;
      writeSessionState(file, state);
    }
    if (json) {
      printJson({ ...result, text: macText, ...(attest ? { assert: { passed: attest.verdict === "pass", observed: attest.observed, attested: true } } : {}) });
      return;
    }
    const glyph = attest ? c.yellow("≈") : c.green("✓"); // attested ⇒ hedge, never ✓/✗
    process.stdout.write(
      `${glyph} mark @ ${Number(result.atSeconds ?? 0).toFixed(1)}s — ${macText}\n`,
    );
    return;
  }
  if (!pidAlive(state.pid)) dieSessionCleared(cleanupSessionFiles(state, file), json);
  if (state.state !== "recording" || !state.recordStartEpochMs) {
    die(`session is ${state.state} — marks can only be added while recording`);
  }

  // --at is an absolute recording-clock time; --ago is N seconds before now,
  // both computed against the SAME recordStartEpochMs the daemon saved. Absent ⇒
  // let the daemon stamp its live clock (undefined atMs).
  const atMs = backdated
    ? opts.atSec != null
      ? Math.max(0, Math.round(opts.atSec * 1000))
      : Math.max(0, Date.now() - state.recordStartEpochMs - Math.round((opts.agoSec ?? 0) * 1000))
    : undefined;

  // A client-generated id rides both the HTTP call and any file fallback so the
  // daemon can drop a file duplicate of an HTTP mark it already processed (the
  // client timed out, the daemon didn't).
  const markId = randomUUID();
  const cleanText = text.trim();
  const localTMs = atMs != null ? atMs : Math.max(0, Date.now() - state.recordStartEpochMs);

  if (state.controlPort && state.controlToken) {
    let res: Json;
    try {
      res = await postToControl(
        state,
        "/mark",
        {
          id: markId,
          text: cleanText,
          ...(atMs != null ? { atMs } : {}),
          ...(hasAssert ? { assert: opts.assert } : {}),
          ...(attest ? { attest } : {}),
        },
        CONTROL_TIMEOUT_MS,
      );
    } catch (e) {
      const reason = String((e as Error).message).slice(0, 120);
      // NEVER drop a mark. If the daemon didn't answer, record the narration to
      // the file regardless. A driver-attested mark needs no evaluation, so the
      // client annotates it here and it still counts in the driver segment.
      if (attest) {
        const annotated = `${cleanText} ${attestedMarkAnnotation(attest.verdict, attest.observed)}`;
        appendFileSync(
          state.marksPath,
          `${JSON.stringify({ id: markId, tMs: localTMs, text: annotated, attested: true, verdict: attest.verdict })}\n`,
          { mode: 0o600 },
        );
        printMarkResult(
          { tMs: localTMs, text: annotated, assert: { passed: attest.verdict === "pass", observed: attest.observed, attested: true } },
          json,
        );
        return;
      }
      // For an ASSERTED mark we couldn't verify the claim, so tag it honestly
      // ⚠ UNVERIFIED (never a silent pass) — the daemon counts {unverified:true}
      // file marks into the clipy segment's third bucket.
      if (hasAssert) {
        const annotated = `${cleanText} [ASSERT ⚠ clipy could not evaluate — ${reason}]`;
        appendFileSync(
          state.marksPath,
          `${JSON.stringify({ id: markId, tMs: localTMs, text: annotated, unverified: true })}\n`,
          { mode: 0o600 },
        );
        if (json) {
          printJson({ tMs: localTMs, text: annotated, assert: { unverified: true, reason } });
        } else {
          process.stderr.write(
            `${c.yellow("⚠")} mark recorded, assertion UNVERIFIED (${reason}) @ ${(localTMs / 1000).toFixed(1)}s — ${annotated}\n`,
          );
        }
        return;
      }
      appendFileSync(
        state.marksPath,
        `${JSON.stringify({ id: markId, tMs: localTMs, text: cleanText })}\n`,
        { mode: 0o600 },
      );
      printMarkResult({ tMs: localTMs, text: cleanText }, json);
      return;
    }
    if (res.aborted) {
      // A failed assertion with --fail-mode abort discarded the session. Show
      // the ✗ mark, then die loudly so the agent can't mistake this for success.
      printMarkResult(res, json);
      die("session ABORTED by a failed assertion (--fail-mode abort) — nothing was uploaded. Fix the condition, then start a new session.");
    }
    printMarkResult(res, json);
    return;
  }

  // No control endpoint (session started by a pre-0.6 CLI): Clipy can't evaluate
  // anything, but a driver-attested mark needs no evaluation — annotate + record it.
  if (attest) {
    const annotated = `${cleanText} ${attestedMarkAnnotation(attest.verdict, attest.observed)}`;
    appendFileSync(
      state.marksPath,
      `${JSON.stringify({ id: markId, tMs: localTMs, text: annotated, attested: true, verdict: attest.verdict })}\n`,
      { mode: 0o600 },
    );
    printMarkResult(
      { tMs: localTMs, text: annotated, assert: { passed: attest.verdict === "pass", observed: attest.observed, attested: true } },
      json,
    );
    return;
  }
  if (hasAssert) {
    die("this session has no control endpoint (started by an older clipy) — stop it and run `clipy session start` again to use assertion marks");
  }
  appendFileSync(
    state.marksPath,
    `${JSON.stringify({ id: markId, tMs: localTMs, text: cleanText })}\n`,
    { mode: 0o600 },
  );
  printMarkResult({ tMs: localTMs, text: cleanText }, json);
}

/** `clipy chapter "<label>"` — a chapter is a specially-formatted mark
 *  (=== CHAPTER: <label> ===) that splits one recording into BEFORE/AFTER
 *  sections (demo base branch → chapter "AFTER" → swap branch → demo the fix). */
async function cmdChapter(label: string, json: boolean): Promise<void> {
  const { file, state } = requireSession();
  const chapterText = `=== CHAPTER: ${label} ===`;
  if (state.kind === "chrome-extension") {
    if (state.state !== "recording" || !state.recordStartEpochMs) {
      die(`session is ${state.state}; chapters can only be added while recording`);
    }
    const tMs = Math.max(0, Date.now() - state.recordStartEpochMs);
    refuseExtensionMarkOverLimit(state, chapterText);
    await forwardExtensionMark(state, tMs, chapterText);
    appendFileSync(state.marksPath, `${JSON.stringify({ tMs, text: chapterText })}\n`, { mode: 0o600 });
    if (json) printJson({ tMs, label, text: chapterText });
    else process.stdout.write(`${c.green("✓")} chapter @ ${(tMs / 1000).toFixed(1)}s: ${label}\n`);
    return;
  }
  if (state.kind === "mac") {
    const result = await bridgeRequest(bridgeInfoFromSession(state), "mark", { text: chapterText }).catch(
      (e: Error) => {
        if (e instanceof BridgeUnavailableError) {
          cleanupSessionFiles(state, file);
          die(appGoneMessage(state));
        }
        die(e.message);
      },
    );
    if (json) {
      printJson({ tMs: Number(result.atSeconds ?? 0) * 1000, label, text: chapterText });
      return;
    }
    process.stdout.write(
      `${c.green("✓")} chapter @ ${Number(result.atSeconds ?? 0).toFixed(1)}s — ${label}\n`,
    );
    return;
  }
  if (!pidAlive(state.pid)) dieSessionCleared(cleanupSessionFiles(state, file), json);
  if (state.state !== "recording" || !state.recordStartEpochMs) {
    die(`session is ${state.state} — chapters can only be added while recording`);
  }
  // Client id for HTTP↔file dedup, same as marks (a timed-out chapter that the
  // daemon still processed shouldn't double up).
  const chapterId = randomUUID();
  if (state.controlPort && state.controlToken) {
    try {
      const res = await postToControl(state, "/chapter", { id: chapterId, label }, CONTROL_TIMEOUT_MS);
      if (json) {
        printJson({ tMs: Number(res.tMs ?? 0), label, text: chapterText });
      } else {
        process.stdout.write(
          `${c.green("✓")} chapter @ ${(Number(res.tMs ?? 0) / 1000).toFixed(1)}s — ${label}\n`,
        );
      }
      return;
    } catch {
      // Chapters aren't assertions — fall back to the marks file on failure.
    }
  }
  const tMs = Math.max(0, Date.now() - state.recordStartEpochMs);
  appendFileSync(state.marksPath, `${JSON.stringify({ id: chapterId, tMs, text: chapterText })}\n`, { mode: 0o600 });
  if (json) {
    printJson({ tMs, label, text: chapterText });
  } else {
    process.stdout.write(`${c.green("✓")} chapter @ ${(tMs / 1000).toFixed(1)}s — ${label}\n`);
  }
}

async function cmdSessionStop(json: boolean, local = false): Promise<void> {
  const { file, state } = requireSession();
  if (local) refuseLocalFlagOnUploadSession(state);
  if (state.kind === "chrome-extension") {
    if (!json) process.stderr.write(`${c.dim("stopping; the extension is uploading…")}\n`);
    const notes = extensionSessionNotes(state);
    if (notes.length && !(state.extensionFeatures ?? []).includes("narration")) {
      process.stderr.write(
        `${c.yellow(`warning: this Clipy extension build cannot receive marks; ${notes.length} mark(s) will not reach the recording. Update the extension.`)}\n`,
      );
    }
    let result: Awaited<ReturnType<typeof stopExtensionRecording>>;
    try {
      result = await stopExtensionRecording({
        port: extensionSessionPort(state),
        env: process.env,
        recordingId: extensionSessionId(state),
        timeoutMs: 600_000,
        notes,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (error instanceof ExtensionRecordingEndedError) {
        cleanupSessionFiles(state, file);
        markExtensionRecording(homedir(), null);
        die(`session stop failed: ${message}`);
      }
      die(`session stop could not finish (${message}). The session is kept: run \`clipy session stop\` again, or \`clipy session status\``);
    }
    cleanupSessionFiles(state, file);
    markExtensionRecording(homedir(), null);
    reportSessionResult(
      {
        publicId: result.publicId,
        shareUrl: result.shareUrl,
        contextUrl: `${new URL(result.shareUrl).origin}/api/agent-context/${result.publicId}`,
        sizeBytes: 0,
      },
      json,
    );
    return;
  }
  if (state.kind === "mac") {
    const localApp = isLocalTake(bridgeInfoFromSession(state));
    const app = localTakeAppName(bridgeInfoFromSession(state));
    if (!json) {
      process.stderr.write(
        `${c.dim(localApp ? `stopping; ${app} is building the AREC on this computer…` : "stopping + uploading…")}\n`,
      );
    }
    // No daemon on the mac path to merge a tally, so emit the [verification]
    // summary ourselves as a final bridge mark (stamped at stop) BEFORE stopping.
    const macTally = verificationNote({
      clipyPassed: 0,
      clipyFailed: 0,
      clipyUnverified: 0,
      driverPassed: state.attestedPassed ?? 0,
      driverFailed: state.attestedFailed ?? 0,
    });
    if (macTally.length) {
      await bridgeRequest(bridgeInfoFromSession(state), "mark", { text: macTally[0].text }).catch(
        () => {
          // best-effort: never block the stop on the summary mark
        },
      );
    }
    const result = await bridgeRequest(bridgeInfoFromSession(state), "stop").catch((e: Error) => {
      cleanupSessionFiles(state, file);
      die(e.message);
    });
    cleanupSessionFiles(state, file);
    if (localApp) {
      reportLocalBridgeResult(result, json, app);
      return;
    }
    const publicId = String(result.publicId ?? "");
    reportSessionResult(
      {
        publicId,
        shareUrl: String(result.shareUrl ?? ""),
        contextUrl: `https://clipy.online/api/agent-context/${publicId}`,
        sizeBytes: Number(result.sizeBytes ?? 0),
      },
      json,
    );
    return;
  }
  if (!pidAlive(state.pid)) {
    // Daemon already gone: it may have finished (auto-stop at max duration)
    // or crashed. Report whatever terminal state it left behind.
    if (state.state === "done" && (state.result || state.localResult)) {
      reportSessionOutcome(state, json);
      cleanupSessionFiles(state, file);
      return;
    }
    const keptPath = cleanupSessionFiles(state, file);
    const kept = keptPath ? `\nThe capture was kept at: ${keptPath}` : "";
    die(
      state.state === "failed"
        ? `session failed: ${state.error ?? "unknown"} (log: ${state.logPath})${kept}`
        : `the session daemon is no longer running (crashed?) — session cleared.${kept}`,
    );
  }
  writeFileSync(state.controlPath, JSON.stringify({ action: "stop" }));
  if (!json) process.stderr.write(`${c.dim(state.local ? "stopping; building the AREC on this machine…" : "stopping + uploading…")}\n`);
  // Stop = close browser + upload; give long recordings room to finish.
  const deadline = Date.now() + 600_000;
  for (;;) {
    const s = readSessionState(file);
    if (s?.state === "done" && (s.result || s.localResult)) {
      reportSessionOutcome(s, json);
      cleanupSessionFiles(s, file);
      return;
    }
    if (s?.state === "failed") {
      const keptPath = cleanupSessionFiles(s, file);
      const kept = keptPath ? `\nThe capture was kept at: ${keptPath}` : "";
      die(`${s.local ? "session failed" : "session upload failed"}: ${s.error ?? "unknown"}${kept}`);
    }
    if (s?.state === "aborted") {
      cleanupSessionFiles(s, file);
      die("session was aborted");
    }
    if (s && !pidAlive(s.pid)) {
      const keptPath = cleanupSessionFiles(s, file);
      const kept = keptPath ? `\nThe capture was kept at: ${keptPath}` : "";
      die(`the session daemon died mid-stop (log: ${state.logPath})${kept}`);
    }
    if (Date.now() >= deadline) {
      die(`timed out waiting for the session to finish (log: ${state.logPath})`);
    }
    await new Promise((r) => setTimeout(r, 500));
  }
}

/**
 * `session stop|status --local` on a session that was started without
 * --local: stopping it would upload, which --local promises never happens,
 * so refuse instead of quietly uploading.
 */
function refuseLocalFlagOnUploadSession(state: SessionState): void {
  if (state.local || state.bridge?.edition === "local" || state.bridge?.localTake) return;
  die("this session was started without --local and uploads on stop; use clipy session abort to discard it", 2);
}

/** A finished daemon session: the share link, or with --local the AREC path. */
function reportSessionOutcome(state: SessionState, json: boolean): void {
  if (state.localResult) {
    reportLocalSessionResult(state.localResult, json);
    return;
  }
  if (state.result) reportSessionResult(state.result, json);
}

function reportLocalSessionResult(result: ReturnType<typeof LocalResultJson>, json: boolean): void {
  for (const warning of result.warnings) process.stderr.write(`Warning: ${warning}\n`);
  if (json) {
    printJson(result);
    return;
  }
  process.stderr.write(
    `Done: ${result.frames} screenshot${result.frames === 1 ? "" : "s"}, ${result.transcript.segments} transcript segment${
      result.transcript.segments === 1 ? "" : "s"
    }. Nothing was uploaded. Give your AI agent the path below.\n` +
      `Want a share link anyone can watch, with no signup to watch? Run: clipy upload ${JSON.stringify(result.video)}\n`,
  );
  process.stdout.write(`${result.arec}\n`);
}

/**
 * The folder a --local session writes to, claimed when it starts (so two
 * sessions started in the same second never share one). The config file,
 * model provider and ffmpeg are checked here too, so a mistake in them is
 * reported now, not after the take at `session stop`.
 */
async function localSessionOut(out: string | undefined, force: boolean | undefined, json: boolean, speech = false): Promise<string> {
  return (await prepareLocalOrExit({ out, force, json, speech })).dir;
}

function reportSessionResult(result: SessionResult, json: boolean): void {
  if (json) {
    printJson({
      id: result.publicId,
      shareUrl: result.shareUrl,
      contextUrl: result.contextUrl,
      sizeBytes: result.sizeBytes,
    });
    return;
  }
  process.stdout.write(`${c.green("✓")} recorded — ${c.bold(result.shareUrl)}\n`);
  process.stdout.write(`${c.dim("agent context:")} ${result.contextUrl}\n`);
  process.stdout.write(
    `${c.dim("next:")} clipy context ${result.publicId}  ·  clipy wait ${result.publicId}\n`,
  );
}

async function cmdSessionAbort(json: boolean): Promise<void> {
  const { file, state } = requireSession();
  if (state.kind === "chrome-extension") {
    let failure: string | null = null;
    let uploaded: string | null = null;
    await abortExtensionRecording({
      port: extensionSessionPort(state),
      env: process.env,
      recordingId: extensionSessionId(state),
    }).catch((error: unknown) => {
      if (error instanceof ExtensionAlreadyUploadedError) uploaded = error.message;
      else failure = error instanceof Error ? error.message : String(error);
    });
    if (uploaded) {
      // Too late to discard: keep the session so `session stop` can collect it.
      if (json) printJson({ state: "uploaded", error: uploaded });
      else process.stderr.write(`${c.yellow("!")} the recording was ${uploaded}; it cannot be discarded here. Run \`clipy session stop\` to collect it, or delete it from the library.\n`);
      process.exitCode = 1;
      return;
    }
    const chrome = failure ? await chromeStatus(homedir(), process.platform) : null;
    if (failure && chrome && (chrome.running || chrome.error)) {
      // Chrome for Clipy is up (or its state cannot be verified), so the
      // recording may still be running: keep the session so a retry (or stop)
      // can still reach it.
      const reason = chrome.running ? failure : `${failure}; ${chrome.error}`;
      if (json) printJson({ state: "recording", error: reason });
      else process.stderr.write(`${c.yellow("!")} could not reach the extension to cancel (${reason}); the session is kept, retry \`clipy session abort\`\n`);
      process.exitCode = 1;
      return;
    }
    cleanupSessionFiles(state, file);
    markExtensionRecording(homedir(), null);
    if (failure) {
      if (json) printJson({ state: "cleared", error: failure });
      else process.stdout.write(`${c.green("✓")} Chrome for Clipy is not running, so nothing is recording; session cleared\n`);
      return;
    }
    if (json) printJson({ state: "aborted" });
    else process.stdout.write(`${c.green("✓")} session aborted — nothing was uploaded\n`);
    return;
  }
  if (state.kind === "mac") {
    await bridgeRequest(bridgeInfoFromSession(state), "abort").catch(() => {});
    cleanupSessionFiles(state, file);
    if (json) printJson({ state: "aborted" });
    else process.stdout.write(`${c.green("✓")} session aborted — nothing was uploaded\n`);
    return;
  }
  if (!pidAlive(state.pid)) {
    const keptPath = cleanupSessionFiles(state, file);
    if (!json) {
      process.stdout.write(`${c.green("✓")} stale session cleared (daemon was not running)\n`);
      reportKeptCapture(keptPath);
    } else printJson(keptPath ? { state: "cleared", keptVideoPath: keptPath } : { state: "cleared" });
    return;
  }
  writeFileSync(state.controlPath, JSON.stringify({ action: "abort" }));
  const deadline = Date.now() + 30_000;
  for (;;) {
    const s = readSessionState(file);
    if (!s || s.state === "aborted" || s.state === "failed" || !pidAlive(s.pid)) break;
    if (Date.now() >= deadline) break;
    await new Promise((r) => setTimeout(r, 300));
  }
  const final = readSessionState(file);
  const alive = final ? pidAlive(final.pid) : false;

  // The daemon is still alive AND mid-upload of a stop/max capture — the abort
  // arrived after it committed to finishing. Killing it would strand a partial
  // server-side upload, so let it finish; the user can collect it with
  // `session stop`. Leave the state file in place for that.
  if (final && alive && (final.state === "stopping" || final.state === "uploading")) {
    if (json) {
      printJson({ state: "finishing" });
    } else {
      process.stderr.write(
        `${c.yellow("!")} the recording is already being uploaded (abort came too late) — it will finish; run ${c.bold("clipy session stop")} to collect the link\n`,
      );
    }
    process.exitCode = 1;
    return;
  }

  // Still recording after the full wait ⇒ the abort didn't take (wedged Chromium
  // / hung page). Don't quietly delete the state file out from under a process
  // that may still be recording — escalate: SIGTERM, a short grace, then SIGKILL,
  // and only THEN clean up. This is what makes `session run`'s "guaranteed
  // cleanup" honest.
  const wedged = final ? alive && (final.state === "starting" || final.state === "recording") : false;
  if (wedged && final) {
    try {
      process.kill(final.pid, "SIGTERM");
    } catch {
      // already gone
    }
    const graceDeadline = Date.now() + 3000;
    while (pidAlive(final.pid) && Date.now() < graceDeadline) {
      await new Promise((r) => setTimeout(r, 150));
    }
    if (pidAlive(final.pid)) {
      try {
        process.kill(final.pid, "SIGKILL");
      } catch {
        // already gone
      }
    }
  }
  const keptPath = final ? cleanupSessionFiles(final, file, { daemonKilled: wedged }) : undefined;
  if (!json) reportKeptCapture(keptPath);
  const kept = keptPath ? { keptVideoPath: keptPath } : {};
  if (wedged) {
    // Exit non-zero (and truthfully) — the daemon had to be force-killed, so we
    // can't promise a clean discard. Use process.exitCode (not process.exit) so
    // a caller like `session run` can still override with the child's code.
    if (json) printJson({ state: "killed", pid: final?.pid ?? null, ...kept });
    else
      process.stderr.write(
        `${c.yellow("!")} the session daemon ignored abort for 30s and was force-killed (pid ${final?.pid}); nothing was uploaded\n`,
      );
    process.exitCode = 1;
    return;
  }
  if (json) printJson({ state: "aborted", ...kept });
  else process.stdout.write(`${c.green("✓")} session aborted — nothing was uploaded\n`);
}

async function cmdSessionStatus(json: boolean, local = false): Promise<void> {
  const file = sessionFileToUse();
  const state = readSessionState(file);
  if (!state) {
    if (json) printJson({ state: "none" });
    else process.stdout.write(`${c.dim("no session in this workspace")}\n`);
    return;
  }
  if (local) refuseLocalFlagOnUploadSession(state);
  if (state.kind === "chrome-extension") {
    const elapsedSec = state.recordStartEpochMs ? Math.round((Date.now() - state.recordStartEpochMs) / 1000) : null;
    let live: { state: string; result: { publicId?: string; shareUrl?: string; error?: string } | null };
    try {
      live = await extensionRecordingStatus({
        port: extensionSessionPort(state),
        env: process.env,
        recordingId: extensionSessionId(state),
      });
    } catch (error) {
      live = { state: "dead", result: { error: error instanceof Error ? error.message : String(error) } };
    }
    if (json) {
      printJson({
        state: live.state,
        url: state.url,
        elapsedSec,
        maxSec: state.maxSec,
        cdpUrl: state.cdpUrl ?? null,
        cdpHttpUrl: state.cdpHttpUrl ?? null,
        // The recorded tab, exactly, for an agent resuming without the start output.
        targetId: state.extensionTargetId ?? null,
        pageWsUrl: state.extensionTargetId
          ? `ws://127.0.0.1:${extensionSessionPort(state)}/devtools/page/${state.extensionTargetId}`
          : null,
        ...(live.result ? { result: live.result } : {}),
      });
      return;
    }
    process.stdout.write(
      `${c.bold(live.state)} — ${state.url}${elapsedSec != null ? ` — ${elapsedSec}s since start (max ${state.maxSec}s)` : ""}\n`,
    );
    if (live.result?.shareUrl) process.stdout.write(`${c.dim("recording:")} ${live.result.shareUrl}  ${c.dim("collect with: clipy session stop")}\n`);
    if (live.result?.error) process.stdout.write(`${c.dim("error:")} ${live.result.error}\n`);
    return;
  }
  if (state.kind === "mac" && state.state === "recording") {
    // The stored pid is the desktop APP's, which outlives the recording — ask
    // the bridge for the truth instead of inferring from process liveness.
    try {
      const status = await bridgeRequest(bridgeInfoFromSession(state), "status");
      const session = status.agentSession as
        | { elapsedSec?: number; maxSec?: number; marks?: number }
        | null
        | undefined;
      if (!session) {
        if (json) printJson({ state: "ended", url: state.url });
        else
          process.stdout.write(
            `${c.bold("ended")} — the app finished this recording (auto-stop or Stop in the app).\n` +
              `${c.dim("clear the session file with:")} clipy session abort\n`,
          );
        return;
      }
      if (json) {
        printJson({
          state: "recording",
          url: state.url,
          elapsedSec: session.elapsedSec ?? null,
          maxSec: session.maxSec ?? state.maxSec,
          marks: session.marks ?? null,
        });
        return;
      }
      process.stdout.write(
        `${c.bold("recording")} — ${state.url} — ${session.elapsedSec ?? "?"}s elapsed (max ${session.maxSec ?? state.maxSec}s, ${session.marks ?? 0} marks)\n`,
      );
      return;
    } catch {
      if (json) printJson({ state: "dead", url: state.url });
      else
        process.stdout.write(
          `${c.bold("dead")} — the Clipy app is not answering. ${c.dim("clear with:")} clipy session abort\n`,
        );
      return;
    }
  }
  const alive = pidAlive(state.pid);
  const elapsed =
    state.recordStartEpochMs && state.state === "recording"
      ? Math.round((Date.now() - state.recordStartEpochMs) / 1000)
      : null;
  if (json) {
    printJson({
      state: alive || ["done", "failed", "aborted"].includes(state.state) ? state.state : "dead",
      url: state.url,
      elapsedSec: elapsed,
      maxSec: state.maxSec,
      pid: state.pid,
      cdpUrl: state.cdpUrl ?? null,
      cdpHttpUrl: state.cdpHttpUrl ?? null,
    });
    return;
  }
  process.stdout.write(
    `${c.bold(state.state)}${alive ? "" : c.red(" (daemon dead)")} — ${state.url}` +
      `${elapsed != null ? ` — ${elapsed}s elapsed (max ${state.maxSec}s)` : ""}\n`,
  );
  if (state.cdpHttpUrl && state.state === "recording" && alive) {
    process.stdout.write(
      `${c.dim(`drive the recorded page: connectOverCDP(${state.cdpHttpUrl}) → browser.contexts()[0].pages()[0]  ·  resize via CDP Emulation.setDeviceMetricsOverride  ·  resolve playwright with NODE_PATH=$(clipy playwright-path)`)}\n`,
    );
  }
}

/**
 * `clipy session run [start-flags] -- <command …>` — the crash-safe wrapper.
 * Starts a session, runs the command with inherited stdio, and GUARANTEES
 * cleanup: exit 0 uploads (session stop), any non-zero exit / signal discards
 * (session abort) and propagates the child's code. This is the fleet answer to
 * a crashed driver recording dead air to its max ceiling.
 */
async function cmdSessionRun(
  ctx: Ctx,
  startOpts: Parameters<typeof cmdSessionStart>[1],
  childArgv: string[],
): Promise<void> {
  if (childArgv.length === 0) {
    die("usage: clipy session run [start flags] -- <command …>  (everything after -- is the command to run)", 2);
  }
  // Start the session and block until it's recording. Force human output — the
  // child inherits our stdio and the deliverable is the wrapped run, not JSON.
  await cmdSessionStart(ctx, { ...startOpts, json: false });

  const file = sessionFilePath(process.cwd());
  const started = readSessionState(file);
  const cdpHttpUrl = started?.cdpHttpUrl;
  const targetId = started?.extensionTargetId;
  // A Linux screen session: the driver's apps belong on the recorded display
  // (essential for a virtual one, which nothing else knows about).
  const xDisplay = started?.kind === "linux-screen" ? started.xDisplay : undefined;

  const [cmd, ...args] = childArgv;
  process.stderr.write(`${c.dim(`running: ${childArgv.join(" ")}`)}\n`);
  const child = spawn(cmd, args, {
    stdio: "inherit",
    env: {
      ...process.env,
      // Signals to the child that it's being recorded, and where to drive. The
      // session file is exported explicitly so `clipy mark`/`chapter` resolve it
      // even from a different cwd than this session's (the reporter's driver did).
      CLIPY_SESSION: "1",
      CLIPY_SESSION_FILE: file,
      ...(cdpHttpUrl ? { CLIPY_CDP_URL: cdpHttpUrl } : {}),
      ...(xDisplay ? { DISPLAY: xDisplay, CLIPY_X_DISPLAY: xDisplay } : {}),
      // chrome-extension: the exact recorded tab, since other tabs in the
      // persistent profile can share its url.
      ...(targetId && started?.chromePort
        ? { CLIPY_TARGET_ID: targetId, CLIPY_PAGE_WS_URL: `ws://127.0.0.1:${started.chromePort}/devtools/page/${targetId}` }
        : {}),
    },
  });

  // Forward Ctrl-C / termination to the child; its exit then drives the abort
  // path below (so we never double-abort or race the child).
  let forwarded = false;
  const forward = (sig: NodeJS.Signals) => {
    forwarded = true;
    try {
      child.kill(sig);
    } catch {
      // child already gone
    }
  };
  const onSigint = () => forward("SIGINT");
  const onSigterm = () => forward("SIGTERM");
  process.on("SIGINT", onSigint);
  process.on("SIGTERM", onSigterm);

  const outcome = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((res) => {
    child.on("error", (e) => {
      // Couldn't even spawn the command — don't leave the session recording.
      void cmdSessionAbort(false)
        .catch(() => {})
        .finally(() => die(`failed to run command "${cmd}": ${e.message}`));
    });
    child.on("exit", (code, signal) => res({ code, signal }));
  });

  process.off("SIGINT", onSigint);
  process.off("SIGTERM", onSigterm);

  if (outcome.code === 0 && !outcome.signal && !forwarded) {
    await cmdSessionStop(false); // clean exit → upload + print the share link
    return;
  }
  process.stderr.write(
    `${c.yellow(
      `command ${outcome.signal ? `terminated by ${outcome.signal}` : `exited ${outcome.code}`} — discarding the recording`,
    )}\n`,
  );
  await cmdSessionAbort(false);
  process.exit(outcome.code ?? 1); // propagate the child's failure
}

// --- The daemon itself (hidden __session-daemon command) --------------------

interface PwFrame {
  url(): string;
  parentFrame(): unknown;
}
interface PwConsoleMessage {
  type(): string;
  text(): string;
}

/** Reserve a free localhost TCP port for Chromium's CDP endpoint. Binding to
 *  :0 then closing hands us a concrete port to pass to --remote-debugging-port,
 *  which we can then poll — passing 0 directly leaves the chosen port only in
 *  Chromium's DevToolsActivePort file, which Playwright's temp profile hides. */
function pickFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => (port ? resolve(port) : reject(new Error("no port"))));
    });
  });
}

/** After Chromium is up with --remote-debugging-port, its HTTP endpoint exposes
 *  the browser-level ws URL at /json/version. Poll until it answers (or 10s). */
async function discoverCdpWsUrl(port: number): Promise<string | null> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (res.ok) {
        const body = (await res.json()) as { webSocketDebuggerUrl?: string };
        if (body.webSocketDebuggerUrl) return body.webSocketDebuggerUrl;
      }
    } catch {
      // endpoint not up yet
    }
    if (Date.now() >= deadline) return null;
    await new Promise((r) => setTimeout(r, 200));
  }
}

async function runSessionDaemon(file: string): Promise<void> {
  const state = readSessionState(file);
  if (!state) {
    process.stderr.write(`[clipy-session] session file missing: ${file}\n`);
    process.exit(1);
  }
  const ctx: Ctx = {
    apiUrl: process.env.CLIPY_API_URL || "https://clipy.online",
    apiKey: process.env.CLIPY_API_KEY || null,
  };
  const save = (patch: Partial<SessionState>) => {
    Object.assign(state, patch);
    writeSessionState(file, state);
  };
  const log = (m: string) => process.stderr.write(`[clipy-session] ${new Date().toISOString()} ${m}\n`);

  const autoMarks: NarrationNote[] = [];
  let recordStart = 0;
  let browserEvidence: CdpDiagnostics | null = null;
  const autoMark = (text: string) => {
    if (autoMarks.length >= 50 || recordStart === 0) return;
    autoMarks.push({ startMs: Math.max(0, Date.now() - recordStart), text });
  };

  // Marks that arrive over the control endpoint (`clipy mark`/`chapter`) or the
  // in-page __clipyMark/__clipyChapter bindings. Kept in memory (like autoMarks)
  // and merged at stop. A hard 200 cap here is the server limit; storeDaemonMark
  // refuses past it so `clipy mark` gets an error rather than a silent drop.
  // Each carries its client id + eval metadata so the merge can (a) dedup a file
  // copy the client wrote after its call timed out, and (b) when a TIMED-OUT
  // ASSERTION was later evaluated here, keep the client's honest ⚠ mark of record
  // and re-stamp this late evaluation as a separate "late check" at its own time
  // (never backdate a late verdict onto the earlier claim). P/F/K is computed at
  // merge from marks of record only, so a late check can't launder a ⚠ into F.
  interface DaemonMark {
    startMs: number;
    text: string;
    id?: string;
    /** ms-from-recordStart when the daemon actually evaluated (for late-check). */
    evalAtMs?: number;
    /** the original (unannotated) claim text, for the late-check message. */
    claim?: string;
    /** present iff this mark carried an assertion — counts toward P/F at merge,
     *  in the segment named by `kind` (clipy-verified vs driver-attested; the two
     *  are never pooled). */
    assertOutcome?: { kind: "clipy" | "driver"; passed: boolean; expected: string; observed: string };
  }
  const daemonMarks: DaemonMark[] = [];
  const storeDaemonMark = (m: DaemonMark): boolean => {
    if (daemonMarks.length >= 200) return false;
    daemonMarks.push(m);
    return true;
  };
  // A failed --fail-mode=abort assertion sets this; the main loop discards.
  let controlSignal: "abort" | null = null;

  // Owner-only: it holds the user's screen (or page) as it is recorded.
  mkdirSync(state.tmpDir, { recursive: true, mode: 0o700 });
  let browser: PwBrowser | null = null;
  // Persistent (--user-data-dir) contexts have no separate browser, so track the
  // context too for the finally cleanup (an exception before stop must not leak
  // the Chromium).
  let ctxToClose: PwContext | null = null;
  let controlServer: ReturnType<typeof createHttpServer> | null = null;
  let discardCapture: (() => Promise<void>) | null = null;
  // --source screen on Linux: the CLI's own X11 recorder, and the private
  // display it may have started. There is no page in this mode.
  let screenRecorder: ScreenRecorder | null = null;
  let virtualDisplay: VirtualDisplay | null = null;
  try {
    let page: PwPage | null = null;
    let cdpUrl: string | undefined;
    let cdpHttpUrl: string | undefined;
    // Mode-specific teardown, so the shared stop/abort paths below don't care
    // which capture engine is running. finishCapture returns the finished
    // capture's file path; discardCapture drops it.
    let finishCapture: () => Promise<string>;
    // Whether a CDP driver can attach (and so whether the in-page mark bindings
    // below get installed), plus the context to install them on.
    let wantCdp = false;
    let bindingContext: PwContext | null = null;

    if (state.kind === "linux-screen") {
      if (state.virtualDisplay) {
        virtualDisplay = await startVirtualDisplay(state.virtualDisplay);
        log(`virtual display ${virtualDisplay.display} started (Xvfb pid ${virtualDisplay.pid})`);
        save({ xDisplay: virtualDisplay.display, virtualDisplayPid: virtualDisplay.pid });
      }
      const xDisplay = state.xDisplay;
      if (!xDisplay) throw new Error("no X display to record");
      // A new virtual display has nothing on it yet, so its target is the
      // whole display; a real one was resolved by the parent.
      const target: LinuxTarget =
        state.screenTarget ?? { kind: "display", display: defaultDisplay(listLinuxSources(xDisplay)) };
      const recorder = await startScreenRecorder({
        xDisplay,
        target,
        tmpDir: state.tmpDir,
        caps: ffmpegCaps(realRunner),
        log,
      });
      screenRecorder = recorder;
      const vd = virtualDisplay;
      finishCapture = async () => {
        try {
          return await recorder.finish();
        } finally {
          await vd?.stop();
          virtualDisplay = null;
        }
      };
      discardCapture = async () => {
        await recorder.discard().catch(() => {});
        await vd?.stop();
        virtualDisplay = null;
      };
    } else if (state.kind === "chrome-for-clipy") {
      const chromium = await loadChromium();
      const port = state.chromePort ?? DEFAULT_CDP_PORT;
      log(`attaching to Chrome for Clipy on port ${port} for ${state.url}`);
      const cap = await startChromeForClipyCapture(
        chromium as unknown as Parameters<typeof startChromeForClipyCapture>[0],
        {
          home: homedir(),
          env: process.env,
          platform: process.platform,
          port,
          tmpDir: state.tmpDir,
          targetUrl: state.url,
          log,
          // Attached before the first load, so its console, requests and
          // environment are kept (they land at t=0).
          onTargetPage: async (target) => {
            browserEvidence = attachCdpDiagnostics(target as never, {
              level: state.diagnostics ?? "errors",
              networkDetail: !!state.networkDetail,
              recordStart: () => recordStart,
            });
            // Bounded: evidence must never hold up the recording.
            await Promise.race([browserEvidence.ready, new Promise((r) => setTimeout(r, 3_000))]);
          },
        },
      );
      // For a CDP-connected browser, close() disconnects and leaves Chrome for
      // Clipy running; it must never be killed by a session ending.
      browser = cap.browser as unknown as PwBrowser;
      page = cap.page as unknown as PwPage;
      // The instance's CDP endpoint is inherently open, so publish it always so
      // drivers attach to the same browser the session is recording.
      cdpUrl = (await discoverCdpWsUrl(port)) ?? undefined;
      cdpHttpUrl = `http://127.0.0.1:${port}`;
      wantCdp = true;
      bindingContext = cap.browser.contexts()[0] as unknown as PwContext;
      finishCapture = async () => {
        const videoPath = await cap.stop();
        if (browser) await browser.close().catch(() => {});
        browser = null;
        return videoPath;
      };
      discardCapture = async () => {
        await cap.discard().catch(() => {});
        if (browser) await browser.close().catch(() => {});
        browser = null;
      };
    } else {
      const chromium = await loadChromium();
      log(`launching chromium for ${state.url}`);
      // CDP is OPT-IN (--expose-cdp) and the env kill switch wins over the flag:
      // no debugging port is opened unless the user asked AND CLIPY_DISABLE_CDP
      // isn't set. When enabled, Playwright still controls the browser over its
      // own pipe; the extra --remote-debugging-port opens a parallel TCP endpoint
      // an agent can attach to.
      wantCdp = !!state.exposeCdp && process.env.CLIPY_DISABLE_CDP !== "1";
      if (state.exposeCdp && !wantCdp) log("CDP disabled by CLIPY_DISABLE_CDP=1 — not opening a debugging port");
      const cdpPort = wantCdp ? await pickFreePort().catch(() => 0) : 0;
      // --user-data-dir ⇒ a persistent context (its own browser); else an ephemeral
      // browser + context. The CDP debugging port (if any) rides the launch args.
      const { context, browser: launchedBrowser } = await launchRecordingContext(chromium, {
        userDataDir: state.userDataDir,
        viewport: { width: state.width, height: state.height },
        recordVideoDir: state.tmpDir,
        args: [
          "--no-sandbox",
          "--disable-dev-shm-usage",
          ...(cdpPort ? [`--remote-debugging-port=${cdpPort}`] : []),
        ],
        storageStatePath: state.storageStatePath,
      });
      browser = launchedBrowser;
      ctxToClose = context;
      bindingContext = context;
      // Seed cookies/localStorage/init-script before the first navigation — re-parse
      // the raw specs the parent CLI already validated. A bad spec here is caught by
      // the outer try/catch and fails the session cleanly. (--storage-state was
      // applied at launch; it and --user-data-dir are mutually exclusive.)
      await applyAuthCapture(
        context,
        {
          storageStatePath: state.storageStatePath,
          initScriptPath: state.initScriptPath,
          cookieSpecs: state.cookieSpecs ?? [],
          localStorageSpecs: state.localStorageSpecs ?? [],
        },
        state.url,
      );

      // Persistent contexts open with a default page; ephemeral ones start empty.
      page = context.pages()[0] ?? (await context.newPage());

      // Best-effort: publish the CDP URL so `session start`/`status` can hand it
      // to the agent. The recording works fine even if discovery fails.
      if (cdpPort) {
        cdpUrl = (await discoverCdpWsUrl(cdpPort)) ?? undefined;
        if (cdpUrl) {
          cdpHttpUrl = `http://127.0.0.1:${cdpPort}`;
          log(`CDP endpoint ready at ${cdpHttpUrl} (${cdpUrl})`);
        } else {
          log(`CDP endpoint not reachable on port ${cdpPort} — browser drive unavailable`);
        }
      }
      const recordedPage = page;
      finishCapture = async () => {
        const video = recordedPage.video();
        await recordedPage.close();
        await context.close();
        if (!video) throw new Error("browser did not produce a video (recordVideo unavailable)");
        const videoPath = await video.path();
        // Persistent mode: context.close() already tore down Chromium; there is
        // no separate browser to close.
        if (browser) await browser.close().catch(() => {});
        browser = null;
        return videoPath;
      };
      discardCapture = async () => {
        await recordedPage.close().catch(() => {});
        await context.close().catch(() => {});
      };
    }

    // Browser evidence (console, requests, sockets) in the same v2 sidecar the
    // extension uploads, read from the browser rather than injected into the
    // page. Default: errors and failed requests; --network-detail adds
    // headers and bodies.
    // A screen capture has no page to read evidence from.
    if (page) {
      browserEvidence ??= attachCdpDiagnostics(page as never, {
        level: state.diagnostics ?? "errors",
        networkDetail: !!state.networkDetail,
        recordStart: () => recordStart,
      });
      // The first navigation comes later; EventSource listening must be in
      // place before it. Bounded so evidence never holds up the recording.
      await Promise.race([browserEvidence.ready, new Promise((r) => setTimeout(r, 3_000))]);
    }

    // Auto-marks: instrumentation ground truth alongside the agent's intent
    // marks. Type-tagged with [auto] so the transcript distinguishes them.
    page?.on("framenavigated", ((frame: PwFrame) => {
      try {
        if (frame.parentFrame() === null) autoMark(`[auto] navigated to ${frame.url()}`);
      } catch {
        // never let instrumentation kill the recording
      }
    }) as never);
    page?.on("console", ((msg: PwConsoleMessage) => {
      try {
        if (msg.type() === "error") {
          autoMark(`[auto] console error: ${msg.text().slice(0, 200)}`);
        }
      } catch {
        // ignore
      }
    }) as never);

    // The ONE place a mark is recorded, shared by the HTTP control endpoint and
    // the in-page __clipyMark binding, so both evaluate assertions against the
    // live page identically. Records the (annotated) mark and returns the
    // CLI/driver-facing response.
    const applyMark = async (m: {
      text: string;
      atMs?: number;
      assert?: MarkAssert;
      attest?: MarkAttest;
      id?: string;
    }): Promise<Json> => {
      const text = m.text.trim();
      if (!text) throw new Error("mark text is required");
      const tMs =
        typeof m.atMs === "number" && Number.isFinite(m.atMs)
          ? Math.max(0, Math.round(m.atMs))
          : Math.max(0, Date.now() - recordStart);
      const evalAtMs = Math.max(0, Date.now() - recordStart);
      let annotated = text;
      let assertOut: { passed: boolean; observed: string; attested?: true; driftSec?: number } | undefined;
      let assertOutcome:
        | { kind: "clipy" | "driver"; passed: boolean; expected: string; observed: string }
        | undefined;
      let aborted = false;
      if (m.attest && typeof m.attest === "object") {
        // DRIVER-ATTESTED: the agent brought its own observation. Clipy evaluates
        // nothing here — it records the claim + the agent's observed values, labeled
        // so it can never be read as a Clipy verification.
        const passed = m.attest.verdict === "pass";
        annotated = `${text} ${attestedMarkAnnotation(m.attest.verdict, m.attest.observed)}`;
        assertOut = { passed, observed: m.attest.observed, attested: true };
        assertOutcome = { kind: "driver", passed, expected: "", observed: m.attest.observed };
      } else if (m.assert && typeof m.assert === "object") {
        if (!page) {
          throw new Error(
            "Clipy-evaluated assertions need a Clipy-owned page; use --observed/--verdict to attach evidence you collected yourself",
          );
        }
        // evaluateAssertion throws if the page is unresponsive — the HTTP path
        // turns that into a 5xx (the CLI then records a ⚠ UNVERIFIED file mark),
        // and the in-page path rejects to the driver.
        const ev = await evaluateAssertion(page, m.assert);
        annotated = `${text} ${verifiedMarkAnnotation(ev.passed, ev.expected, ev.observed)}`;
        assertOut = { passed: ev.passed, observed: ev.observed };
        assertOutcome = { kind: "clipy", passed: ev.passed, expected: ev.expected, observed: ev.observed };
        if (!ev.passed && m.assert.failMode === "abort") aborted = true;
        // Backdated assertion divergence: a --at/--ago mark is stamped in the past
        // but the assertion judged the LIVE page. If the verdict was observed more
        // than 2s from the backdated position, keep the mark where the agent put it
        // but say so in the text (and expose a signed drift), so the ✓/✗ isn't read
        // as describing the page at the backdated moment. Live-clock asserted marks
        // (no atMs) and backdated PLAIN marks get nothing.
        if (m.atMs != null) {
          const driftMs = evalAtMs - tMs; // + = observed AFTER the backdated stamp
          if (Math.abs(driftMs) > 2000) {
            const n = Math.round(Math.abs(driftMs) / 1000);
            const dir = driftMs >= 0 ? "after" : "before";
            annotated += ` (assertion observed ${n}s ${dir} this backdated mark — the verdict describes the page at observation time)`;
            assertOut.driftSec = Math.round(driftMs / 1000); // signed, for --json
          }
        }
      }
      // Store the provisional mark of record at the claim time. The merge decides
      // whether it stays the record (no client timeout) or becomes a late check
      // (the client already wrote a ⚠ mark of record for this id). P/F is counted
      // at merge from assertOutcome, so a late eval never lands in the tally.
      if (!storeDaemonMark({ startMs: tMs, text: annotated, id: m.id, evalAtMs, claim: text, assertOutcome })) {
        throw new Error("mark limit reached (200 marks per recording)");
      }
      if (aborted) controlSignal = "abort";
      return {
        tMs,
        text: annotated,
        ...(assertOut ? { assert: assertOut } : {}),
        ...(aborted ? { aborted: true } : {}),
      };
    };

    // In-page mark/chapter bindings — only under --expose-cdp, alongside the
    // debugging port a driver already uses. window.__clipyMark(text, opts?) with
    // opts {assertSelector, assertText, assertUrl, failMode} runs the SAME
    // daemon-side assertion + annotation as the CLI flags, at ZERO spawn cost.
    // NOTE: while CDP is exposed the page's own scripts can call these too —
    // within the existing --expose-cdp trust model (documented in the README).
    // The bindings are exposed under *Impl names and re-declared with explicit
    // arity below, so an agent probing window.__clipyMark.length sees 2 (not the
    // 0 an exposeBinding wrapper reports).
    if (wantCdp && bindingContext && page) {
      const bindings = page;
      await bindings
        .exposeBinding("__clipyMarkImpl", async (source, ...args) => {
          if (source.page !== page || source.frame !== page.mainFrame()) throw new Error("Only the recorded main frame can emit marks");
          if (recordStart === 0) return { skipped: true };
          const o = (args[1] ?? {}) as {
            assertSelector?: string;
            assertText?: string;
            assertUrl?: string;
            failMode?: string;
          };
          let assert: MarkAssert | undefined;
          if (o.assertSelector || o.assertText || o.assertUrl) {
            // Thrown here ⇒ the page's `await window.__clipyMark(...)` rejects, so
            // the driver sees the misuse (mirrors the CLI's die(2)).
            if (o.assertText != null && !o.assertSelector) {
              throw new Error("__clipyMark: assertText requires assertSelector");
            }
            assert = {
              selector: o.assertSelector,
              expectText: o.assertText,
              urlGlob: o.assertUrl,
              failMode: o.failMode === "abort" ? "abort" : "warn",
            };
          }
          return await applyMark({ text: String(args[0] ?? ""), assert });
        })
        .catch((e: Error) => log(`__clipyMark binding failed: ${e.message}`));
      await bindings
        .exposeBinding("__clipyChapterImpl", (source, ...args) => {
          if (source.page !== page || source.frame !== page.mainFrame()) throw new Error("Only the recorded main frame can emit chapters");
          if (recordStart === 0) return;
          const label = String(args[0] ?? "").trim();
          if (label) {
            storeDaemonMark({ startMs: Math.max(0, Date.now() - recordStart), text: `=== CHAPTER: ${label} ===` });
          }
        })
        .catch((e: Error) => log(`__clipyChapter binding failed: ${e.message}`));
      // Declared-arity wrappers so window.__clipyMark.length === 2 / __clipyChapter
      // === 1 (they resolve the *Impl bindings lazily, at call time).
      await bindings
        .addInitScript({
          content:
            "window.__clipyMark = (text, opts) => window.__clipyMarkImpl(text, opts);\n" +
            "window.__clipyChapter = (label) => window.__clipyChapterImpl(label);",
        })
        .catch((e: Error) => log(`in-page binding wrappers failed: ${e.message}`));
      if (state.kind === "chrome-for-clipy") {
        await bindings.evaluate(() => {
          const w = globalThis as unknown as {
            __clipyMark: (text: string, opts?: unknown) => unknown;
            __clipyMarkImpl: (text: string, opts?: unknown) => unknown;
            __clipyChapter: (label: string) => unknown;
            __clipyChapterImpl: (label: string) => unknown;
          };
          w.__clipyMark = (text, opts) => w.__clipyMarkImpl(text, opts);
          w.__clipyChapter = (label) => w.__clipyChapterImpl(label);
        });
      }
    }

    // Local control endpoint: `clipy mark`/`chapter` POST here so the daemon —
    // which owns the live page — evaluates assertions and stamps marks on its
    // own clock. 127.0.0.1 only, bearer-token auth (random UUID). If it can't
    // bind, the recording still runs and marks fall back to the marks file.
    const controlToken = randomUUID();
    let controlPort = 0;

    /** POST /mark → applyMark (shared with the in-page binding): stamp, optional
     *  assertion against the live page, store, and return the CLI-facing shape.
     *  The client id rides through so a timed-out-but-processed mark is deduped. */
    const handleMark = (body: Json): Promise<Json> =>
      applyMark({
        text: typeof body.text === "string" ? body.text : "",
        atMs: typeof body.atMs === "number" ? body.atMs : undefined,
        assert: body.assert as MarkAssert | undefined,
        attest: body.attest as MarkAttest | undefined,
        id: typeof body.id === "string" ? body.id : undefined,
      });

    /** POST /chapter → a === CHAPTER === mark at the live clock. Carries its
     *  client id so a timed-out-but-processed chapter dedups against the file. */
    const handleChapter = (body: Json): Json => {
      const label = typeof body.label === "string" ? body.label.trim() : "";
      if (!label) throw new Error("chapter label is required");
      const tMs = Math.max(0, Date.now() - recordStart);
      if (
        !storeDaemonMark({
          startMs: tMs,
          text: `=== CHAPTER: ${label} ===`,
          id: typeof body.id === "string" ? body.id : undefined,
        })
      ) {
        throw new Error("mark limit reached (200 marks per recording)");
      }
      return { tMs };
    };

    const BODY_CAP = 1_000_000;
    controlServer = createHttpServer((req, res) => {
      const respond = (status: number, obj: Json): void => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(obj));
      };
      if (req.headers.authorization !== `Bearer ${controlToken}`) {
        respond(401, { error: "unauthorized" });
        return;
      }
      if (req.method !== "POST") {
        respond(405, { error: "method not allowed" });
        return;
      }
      // Only JSON — a wrong content-type is almost always a confused client.
      if (!String(req.headers["content-type"] ?? "").toLowerCase().includes("application/json")) {
        respond(415, { error: "content-type must be application/json" });
        return;
      }
      // Reject an over-cap body: first by its declared Content-Length (before
      // reading a byte), then again if the stream itself exceeds the cap. Send an
      // explicit 413 and DRAIN the rest (req.resume) so a mid-upload client reads
      // the status instead of hitting the opaque socket error a bare destroy gave.
      const declared = Number(req.headers["content-length"] ?? "");
      if (Number.isFinite(declared) && declared > BODY_CAP) {
        respond(413, { error: "request body too large (1MB cap)" });
        req.resume();
        return;
      }
      let raw = "";
      let tooLarge = false;
      req.on("data", (chunk) => {
        if (tooLarge) return; // keep consuming (draining) but stop accumulating
        raw += chunk;
        if (raw.length > BODY_CAP) {
          tooLarge = true;
          respond(413, { error: "request body too large (1MB cap)" });
        }
      });
      req.on("end", () => {
        if (tooLarge) return;
        void (async () => {
          let body: Json;
          try {
            body = raw ? (JSON.parse(raw) as Json) : {};
          } catch {
            respond(400, { error: "invalid JSON body" });
            return;
          }
          try {
            if (req.url === "/mark") respond(200, await handleMark(body));
            else if (req.url === "/chapter") respond(200, handleChapter(body));
            else respond(404, { error: "not found" });
          } catch (e) {
            respond(500, { error: (e as Error).message });
          }
        })();
      });
    });
    // Tight timeouts (Node defaults are minutes) so a wedged local client can't
    // pin daemon sockets open. headersTimeout must be ≤ requestTimeout.
    controlServer.requestTimeout = 10_000;
    controlServer.headersTimeout = 10_000;
    try {
      await new Promise<void>((resolveBind, rejectBind) => {
        controlServer!.on("error", rejectBind);
        controlServer!.listen(0, "127.0.0.1", () => resolveBind());
      });
      const addr = controlServer.address();
      controlPort = typeof addr === "object" && addr ? addr.port : 0;
      log(`control endpoint listening on 127.0.0.1:${controlPort}`);
    } catch (e) {
      log(`control endpoint failed to bind (${(e as Error).message}) — marks will use the file fallback`);
      controlServer = null;
      controlPort = 0;
    }

    // A screen take's video starts when its ffmpeg did, a little before the
    // recorder reported frames; stamping marks from there keeps them in sync.
    recordStart = screenRecorder?.startedAt ?? Date.now();
    save({
      state: "recording",
      recordStartEpochMs: recordStart,
      cdpUrl,
      cdpHttpUrl,
      ...(controlPort ? { controlPort, controlToken } : {}),
    });
    // chrome-for-clipy already navigated the target before capture started (the
    // marker-title selection requires a loaded page); re-navigating here would
    // just reload it on camera.
    if (page && state.kind !== "chrome-for-clipy") {
      try {
        await page.goto(state.url, { waitUntil: "load", timeout: 30_000 });
      } catch {
        log("page load timed out; recording current state anyway");
      }
    }

    // Main loop: poll the control file; enforce the max-duration rail.
    let stopReason: "stop" | "abort" | "max" = "stop";
    for (;;) {
      if (page) await page.waitForTimeout(400);
      else await new Promise((r) => setTimeout(r, 400));
      if (screenRecorder) {
        // Resizes become segments, a closed window ends the take, and a
        // capture that keeps failing stops it: what was recorded uploads with
        // a note saying why, rather than the session running on with nothing
        // being captured.
        let note: string | null = null;
        try {
          note = screenRecorder.tick();
        } catch (e) {
          autoMark(`[auto] screen capture stopped: ${(e as Error).message}`);
          log(`screen capture failed: ${(e as Error).message}`);
          stopReason = "stop";
          break;
        }
        if (note) autoMark(note);
        if (screenRecorder.ended()) {
          log("recorded window is gone; stopping and uploading");
          stopReason = "stop";
          break;
        }
      }
      // A failed --fail-mode=abort assertion (set by the control handler) discards
      // the session just like a control-file abort.
      if (controlSignal === "abort") {
        stopReason = "abort";
        break;
      }
      let control: { action?: string } | null = null;
      try {
        control = JSON.parse(readFileSync(state.controlPath, "utf8")) as { action?: string };
      } catch {
        control = null;
      }
      if (control?.action === "abort") {
        stopReason = "abort";
        break;
      }
      if (control?.action === "stop") {
        stopReason = "stop";
        break;
      }
      if (Date.now() - recordStart >= state.maxSec * 1000) {
        stopReason = "max";
        break;
      }
    }

    if (stopReason === "abort") {
      log("abort requested — discarding capture");
      save({ state: "aborted" });
      await discardCapture();
      discardCapture = null;
      try {
        rmSync(state.tmpDir, { recursive: true, force: true });
      } catch {
        // best-effort
      }
      return;
    }

    if (stopReason === "max") {
      autoMark(`[auto] session auto-stopped at the ${state.maxSec}s max duration`);
      log(`max duration ${state.maxSec}s reached — auto-stopping and uploading`);
    }
    save({ state: "stopping" });
    // Last response bodies are read from the live page; let them land first.
    await Promise.race([browserEvidence?.settle(), new Promise((r) => setTimeout(r, 3_000))]).catch(() => {});
    // Snapshot before the page is torn down; uploaded after the recording.
    let diagnosticsSidecar: Record<string, unknown> | null = null;
    try {
      diagnosticsSidecar = (browserEvidence?.sidecar() ?? null) as Record<string, unknown> | null;
    } catch (e) {
      log(`browser diagnostics unavailable: ${(e as Error).message}`);
    }
    const videoPath = await finishCapture();
    discardCapture = null;

    // Merge marks. The FILE is the mark of record: `clipy mark` writes there when
    // its control call fails, and a timed-out ASSERTION is recorded ⚠-unverified.
    // That ⚠ is authoritative — if the daemon later evaluated the same mark, that
    // late verdict must NOT overwrite the ⚠ (it judged a LATER page state), so we
    // keep the ⚠ and re-stamp the late evaluation as a self-describing "late check"
    // at its own time. K counts the ⚠; the late check counts toward neither P/F/K.
    const fileMarks: NarrationNote[] = [];
    const unverifiedClaimById = new Map<string, number>(); // id → claim time (ms)
    const abandonedIds = new Set<string>(); // any id the client wrote to the file
    let assertUnverified = 0; // K (clipy-verified marks we couldn't evaluate)
    // Driver-attested marks the client wrote to the file (control endpoint down):
    // they're already annotated client-side (nothing to evaluate) and still count.
    let driverPassed = 0;
    let driverFailed = 0;
    try {
      for (const line of readFileSync(state.marksPath, "utf8").split("\n")) {
        if (!line.trim()) continue;
        const m = JSON.parse(line) as {
          tMs?: number;
          text?: string;
          id?: string;
          unverified?: boolean;
          attested?: boolean;
          verdict?: string;
        };
        if (typeof m.tMs !== "number" || typeof m.text !== "string" || !m.text.trim()) continue;
        const startMs = Math.max(0, Math.round(m.tMs));
        fileMarks.push({ startMs, text: m.text.trim() }); // the mark of record, verbatim
        if (m.attested) {
          if (m.verdict === "pass") driverPassed++;
          else driverFailed++;
        }
        if (m.id) {
          abandonedIds.add(m.id);
          if (m.unverified) {
            unverifiedClaimById.set(m.id, startMs);
            assertUnverified++;
          }
        }
      }
    } catch {
      // no marks file — fine
    }

    // Resolve the daemon marks against the file marks of record.
    const resolvedDaemon: NarrationNote[] = [];
    let assertPassed = 0;
    let assertFailed = 0;
    for (const dm of daemonMarks) {
      if (dm.id && unverifiedClaimById.has(dm.id)) {
        // The client already recorded a ⚠ mark of record for this assertion; this
        // daemon copy is a LATE evaluation. Emit it as a separate, honestly-timed
        // "late check" annotation (not counted in P/F/K).
        const claimMs = unverifiedClaimById.get(dm.id) as number;
        const evalAt = Math.max(0, dm.evalAtMs ?? dm.startMs);
        const afterSec = Math.max(0, Math.round((evalAt - claimMs) / 1000));
        const oc = dm.assertOutcome;
        const verdict = oc
          ? oc.passed
            ? `✓ ${oc.observed}`
            : `✗ expected ${oc.expected}; observed ${oc.observed}`
          : "(no result)";
        resolvedDaemon.push({
          startMs: evalAt,
          text: `[late check of "${dm.claim ?? ""}" — evaluated ${afterSec}s after the claim: ${verdict}]`,
        });
        continue;
      }
      if (dm.id && abandonedIds.has(dm.id)) {
        // A plain mark/chapter the client already wrote to the file — dedup, the
        // file copy is the mark of record. (Exactly once.)
        continue;
      }
      resolvedDaemon.push({ startMs: dm.startMs, text: dm.text });
      if (dm.assertOutcome) {
        const bump = dm.assertOutcome.passed ? 1 : 0;
        if (dm.assertOutcome.kind === "driver") {
          driverPassed += bump;
          driverFailed += 1 - bump;
        } else {
          assertPassed += bump;
          assertFailed += 1 - bump;
        }
      }
    }

    let notes = [...fileMarks, ...resolvedDaemon, ...autoMarks].sort((a, b) => a.startMs - b.startMs);
    // If any ORIGINAL assertion was attempted, prepend a 0ms verification summary so
    // it LEADS the transcript (a stable sort keeps it ahead of other 0ms marks). The
    // two provenances are reported as SEPARATE segments and never pooled. When only
    // clipy-verified marks exist the legacy single-segment rendering is byte-identical
    // (no churn for existing consumers). Late checks count toward neither.
    notes.unshift(...verificationNote({
      clipyPassed: assertPassed,
      clipyFailed: assertFailed,
      clipyUnverified: assertUnverified,
      driverPassed,
      driverFailed,
    }));
    notes.sort((a, b) => a.startMs - b.startMs);
    // Server limit: cap the merged set at 200 marks (the verification note sorts
    // to 0ms so it always survives the slice).
    if (notes.length > 200) {
      log(`mark limit: merged ${notes.length} marks — keeping the first 200 (dropped ${notes.length - 200})`);
      notes = notes.slice(0, 200);
    }

    if (state.local) {
      // --local: the pipeline moves the capture into the output folder first,
      // so a failure after that still leaves the video there.
      save({ state: "uploading", videoPath });
      const { mod, env } = await localMode();
      const result = await mod
        .runLocalTake(
          {
            videoPath,
            moveVideo: true,
            out: state.local.out,
            // Claimed (and checked) by `session start`.
            outClaimed: true,
            title: state.name ?? (state.kind === "linux-screen" ? `Screen recording (${state.url})` : `Recording of ${state.url}`),
            description: state.description,
            expectedResult: state.expectedResult,
            recordingKind: state.recordingKind,
            narration: localNarration(notes),
            origin: { kind: "capture", sourceName: state.url },
            json: true,
          },
          { ...env, io: { ...env.io, stderr: (m: string) => log(m.trim()), onInterrupt: () => () => {} } },
        )
        .catch((e: Error) => {
          // runLocalTake keeps the capture in the take folder and says where;
          // `session stop` reports that path, so the error carries only the reason.
          if (e instanceof mod.LocalTakeError && e.keptPath && existsSync(e.keptPath)) {
            save({ keptVideoPath: e.keptPath });
            throw new Error(e.reason);
          }
          if (existsSync(videoPath)) {
            const kept = join(sessionDir(), `kept-${randomUUID()}${extname(videoPath) || ".webm"}`);
            try {
              moveFile(videoPath, kept);
              save({ keptVideoPath: kept });
            } catch {
              save({ keptVideoPath: videoPath });
            }
          } else if (existsSync(join(state.local!.out, "recording.mp4"))) {
            save({ keptVideoPath: join(state.local!.out, "recording.mp4") });
          }
          throw e;
        });
      const localJson = mod.resultJson(result, state.kind === "linux-screen" && state.screenSource ? { source: captureSourceResult(state.screenSource) } : {});
      save({ state: "done", localResult: localJson });
      log(`done (local): ${localJson.arec}`);
      try {
        rmSync(state.tmpDir, { recursive: true, force: true });
      } catch {
        // best-effort
      }
      return;
    }
    save({ state: "uploading", videoPath });
    const uploaded = await uploadVideoToClipy(ctx, {
      videoPath,
      name: state.name,
      description: state.description,
      recordingKind: state.recordingKind,
      expectedResult: state.expectedResult,
      narration: notes.length ? { notes } : undefined,
      browserDiagnostics: diagnosticsSidecar,
      log: (m) => log(m.replace(/\x1b\[[0-9;]*m/g, "")),
    }).catch((e: Error) => {
      // Keep the capture — losing the bytes is worse than leaving a file.
      const kept = join(sessionDir(), `kept-${randomUUID()}${extname(videoPath) || ".webm"}`);
      try {
        moveFile(videoPath, kept);
        save({ keptVideoPath: kept });
        // The capture is safe outside it, so nothing in tmpDir is needed.
        rmSync(state.tmpDir, { recursive: true, force: true });
      } catch {
        // The move failed (a full disk, say): report the capture where it is.
        // Cleanup keeps a kept path that is still inside tmpDir.
        save({ keptVideoPath: videoPath });
      }
      throw e;
    });
    save({ state: "done", result: uploaded });
    log(`done — ${uploaded.shareUrl}`);
    try {
      rmSync(state.tmpDir, { recursive: true, force: true });
    } catch {
      // best-effort
    }
  } catch (e) {
    save({ state: "failed", error: (e as Error).message });
    log(`failed: ${(e as Error).message}`);
    process.exitCode = 1;
  } finally {
    if (controlServer) controlServer.close();
    if (discardCapture) await discardCapture().catch(() => {});
    // Persistent (--user-data-dir) contexts have no separate browser, so an
    // exception before the stop/abort path must close the context to avoid
    // leaking Chromium. Both closes are no-ops if the object is already closed.
    if (ctxToClose) await ctxToClose.close().catch(() => {});
    if (browser) await browser.close().catch(() => {});
    // A failure before the recorder took ownership of the display (or after
    // it) must not leave Xvfb running.
    if (virtualDisplay) await (virtualDisplay as VirtualDisplay).stop().catch(() => {});
    // Remove the copied-profile scratch root (a SIGKILL strands it → the 24h
    // sweep at the next record/session start catches that).
    if (state.profileScratchRoot) {
      try {
        rmSync(state.profileScratchRoot, { recursive: true, force: true });
      } catch {
        // best-effort
      }
    }
  }
}

// ---------------------------------------------------------------------------
// agents — install the bundled Clipy skill for a coding agent, so one command
// teaches Claude Code / Codex / Cursor how to read AND make recordings.
// ---------------------------------------------------------------------------

const AGENT_TARGETS = SETUP_TARGETS;
type AgentTarget = SetupTarget;

/** Real filesystem + subprocess access for the setup helpers. */
function realSetupEnv(): SetupEnv {
  return {
    home: homedir(),
    env: process.env,
    run: (command, args) =>
      new Promise((resolveRun) => {
        // Every agent CLI we shell out to (claude, codex, …) installs on Windows
        // as a `.cmd` shim, and Node refuses to spawn those without a shell —
        // it fails ENOENT, which we then report as "not on PATH" even though the
        // command is right there. Safe here because both the command and the
        // args are fixed constants (MCP_COMMAND/MCP_ARGS), never user input.
        const child = spawn(command, [...args], {
          stdio: ["ignore", "pipe", "pipe"],
          shell: process.platform === "win32",
        });
        let stdout = "";
        let stderr = "";
        child.stdout?.on("data", (d: Buffer) => (stdout += d.toString()));
        child.stderr?.on("data", (d: Buffer) => (stderr += d.toString()));
        child.on("error", (e: Error) => resolveRun({ code: -1, stdout, stderr, spawnError: e.message }));
        child.on("close", (code) => resolveRun({ code: code ?? 0, stdout, stderr }));
      }),
  };
}

function skillPathFor(target: AgentTarget): string {
  return setupSkillPathFor(target, realSetupEnv());
}

function writeSkillFile(path: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, CLIPY_SKILL_MD);
}

// ---------------------------------------------------------------------------
// setup — skill + MCP + login in one command, for an agent following the
// published setup instructions at clipy.online/agent-setup/prompt.md.
// ---------------------------------------------------------------------------

async function cmdSetup(
  ctx: Ctx,
  targetRaw: string | undefined,
  json: boolean,
  withBrowser: boolean,
  withPlugins = true,
): Promise<void> {
  const env = realSetupEnv();
  let target: SetupTarget | undefined;
  if (targetRaw) {
    if (!isSetupTarget(targetRaw)) {
      failSetup(
        json,
        "invalid_target",
        `unknown agent "${targetRaw}"`,
        `Choose one of: ${SETUP_TARGETS.join(", ")}.`,
        null,
        2,
      );
    }
    target = targetRaw;
  } else {
    target = detectSetupTarget(env.env);
  }
  if (!target) {
    failSetup(
      json,
      "target_detection_failed",
      "could not determine the current agent",
      `Run clipy setup <${SETUP_TARGETS.join("|")}>.`,
      null,
      2,
    );
  }

  if (!ctx.apiKey && json) {
    failSetup(
      true,
      "authentication_required",
      "setup cannot complete without a Clipy credential",
      "Run clipy setup without --json to approve browser sign-in, or set CLIPY_API_KEY before retrying.",
    );
  }
  if (!ctx.apiKey) {
    process.stdout.write(`${c.dim("No Clipy API key found — signing you in first…")}\n`);
    await loginWithBrowser(ctx, shouldUseManualLogin());
  }
  if (!ctx.apiKey) {
    failSetup(
      json,
      "authentication_failed",
      "setup did not obtain a Clipy credential",
      "Run clipy login, then retry setup.",
    );
  }

  const skillPath = setupSkillPathFor(target, env);
  let mcp: McpRegistration;
  try {
    mcp = await registerMcpServer(target, env);
  } catch (error) {
    failSetup(
      json,
      "mcp_registration_failed",
      `could not register the Clipy MCP server: ${(error as Error).message}`,
      "Fix the reported config or permission error, then retry setup.",
    );
  }
  if (mcp.method === "manual") {
    const instruction = mcp.command
      ? `Run: ${mcp.command}`
      : `Merge this into ${mcp.path ?? "the agent MCP config"}:\n${mcp.snippet ?? ""}`;
    failSetup(
      json,
      "mcp_registration_incomplete",
      mcp.reason ?? "the Clipy MCP server needs a manual registration step",
      instruction,
      {
        target,
        skill: { installed: false, path: skillPath },
        mcp,
        authenticated: true,
      },
    );
  }
  try {
    writeSkillFile(skillPath);
  } catch (error) {
    failSetup(
      json,
      "skill_install_failed",
      `the MCP server was registered, but the skill could not be installed: ${(error as Error).message}`,
      `Fix permissions for ${skillPath}, then retry setup.`,
      { target, skill: { installed: false, path: skillPath }, mcp, authenticated: true },
    );
  }

  // Opt-in browser automation: provision Chrome for Clipy, the agent-owned
  // automation browser (launcher installed once on macOS, then started; the
  // user signs into its profile at their leisure). A failure here never fails
  // core setup: the skill + MCP + login contract above is unchanged, and the
  // JSON carries the browser outcome for the caller to surface.
  interface SetupChromeResult {
    appInstalled: boolean;
    appPath?: string;
    running: boolean;
    error?: string;
  }
  let browser: { ok: boolean; chrome: SetupChromeResult } | null = null;
  if (withBrowser) {
    const chrome: SetupChromeResult = { appInstalled: false, running: false };
    try {
      if (process.platform === "darwin") {
        const appPath = chromeForClipyAppPath(env.home);
        // Keep an existing launcher; `clipy chrome install-app` explicitly
        // refreshes its flags, executable path, and icon.
        if (existsSync(appPath)) {
          chrome.appInstalled = true;
          chrome.appPath = appPath;
        } else {
          const installed = installChromeForClipyApp(env.home, env.env, process.platform, DEFAULT_CDP_PORT);
          if (installed.ok) {
            chrome.appInstalled = true;
            chrome.appPath = installed.path;
          } else {
            chrome.error = installed.error;
          }
        }
      }
      const up = await startChromeForClipy(env.home, env.env, process.platform, DEFAULT_CDP_PORT);
      chrome.running = up.ok;
      if (!up.ok) chrome.error = chrome.error ?? up.error;
    } catch (error) {
      chrome.error = error instanceof Error ? error.message : String(error);
    }
    browser = { ok: chrome.running, chrome };
  }

  // Claude Code also gets the Clipy plugins (/record, /watch) from the Clipy
  // marketplace. Like the browser, a failure here never fails core setup.
  let plugins: PluginSetup | null = null;
  if (target === "claude" && withPlugins) {
    plugins = await installClaudePlugins(env);
  }

  if (json) {
    printJson({
      ok: true,
      target,
      skill: { installed: true, path: skillPath },
      mcp,
      authenticated: true,
      restartRequired: true,
      ...(browser ? { browser } : {}),
      ...(plugins ? { plugins } : {}),
      docs: "https://clipy.online/agent-setup/prompt.md",
    });
    return;
  }

  const short = (p: string) => shortPath(p, env.home);
  const rows = [
    `✓ Skill   ${short(skillPath)}`,
    `✓ MCP     ${mcp.path ? short(mcp.path) : (mcp.command ?? target)}${mcp.alreadyPresent && !mcp.changed ? " (already registered)" : ""}`,
    `✓ Signed in`,
  ];
  if (browser) {
    rows.push(
      browser.chrome.running
        ? `✓ Chrome  ${CHROME_FOR_CLIPY_APP_NAME} ${browser.chrome.appInstalled ? "installed and " : ""}running; sign in once to persist logins`
        : `✗ Chrome  ${browser.chrome.error ?? `${CHROME_FOR_CLIPY_APP_NAME} did not start`}`,
    );
  }
  if (plugins) {
    const names = plugins.plugins
      .filter((p) => p.installed)
      .map((p) => CLIPY_PLUGIN_LABELS[p.name as keyof typeof CLIPY_PLUGIN_LABELS] ?? p.name);
    const listed = names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names.join("");
    rows.push(
      plugins.ok
        ? `✓ Plugins ${listed}`
        : `✗ Plugins ${plugins.marketplace.error ?? plugins.plugins.find((p) => p.error)?.error ?? "not installed"}`,
    );
    if (!plugins.ok && plugins.command) rows.push("  To install them by hand, run the command below.");
  }
  rows.push("", "→ Restart your agent to load the MCP server");
  process.stdout.write(`${renderSetupBox("Clipy setup complete", rows)}\n`);
  // Outside the box, which clips long rows: the whole command, ready to copy.
  if (plugins && !plugins.ok && plugins.command) {
    process.stdout.write(`\n${plugins.command.split(" && ").join(" && \\\n  ")}\n`);
  }
}

// ---------------------------------------------------------------------------
// chrome: the dedicated "Chrome for Clipy" automation browser.
// ---------------------------------------------------------------------------

async function cmdChrome(sub: string | undefined, json: boolean, portRaw: string | undefined, foreground = false): Promise<void> {
  const home = homedir();
  const port = portRaw ? Number(portRaw) : DEFAULT_CDP_PORT;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    die("usage: clipy chrome <setup|start|stop|status|install-app> [--port <n>] [--foreground] [--json]", 2);
  }

  switch (sub) {
    case "setup":
      await cmdChromeSetup(home, port, json);
      return;
    case "start": {
      const result = await startChromeForClipy(home, process.env, process.platform, port, { foreground });
      if (!result.ok) {
        if (json) printJson({ ok: false, error: result.error });
        else process.stderr.write(`error: ${result.error}\n`);
        process.exit(1);
      }
      const status = await chromeStatus(home, process.platform);
      if (json) {
        printJson({ ok: true, ...status, captureTitleMarker: TAB_CAPTURE_TITLE_MARKER });
        return;
      }
      process.stdout.write(
        `${CHROME_FOR_CLIPY_APP_NAME} running (pid ${status.pid})\n` +
          `  CDP:      ${status.cdpUrl}\n` +
          `  Profile:  ${status.profileDir}\n` +
          `  Capture:  retitle a tab to start with "${TAB_CAPTURE_TITLE_MARKER}" and getDisplayMedia auto-selects it (no picker)\n`,
      );
      return;
    }
    case "stop": {
      const result = await stopChromeForClipy(home);
      if (json) printJson({ ok: result.ok, stopped: result.stopped, ...(result.error ? { error: result.error } : {}) });
      else if (!result.ok) process.stderr.write(`error: ${result.error}\n`);
      else process.stdout.write(result.stopped ? "stopped\n" : "not running\n");
      if (!result.ok) process.exit(1);
      return;
    }
    case "status": {
      const status = await chromeStatus(home, process.platform);
      if (json) {
        printJson({ ok: true, ...status, captureTitleMarker: TAB_CAPTURE_TITLE_MARKER });
        return;
      }
      process.stdout.write(
        status.running
          ? `running (pid ${status.pid}), CDP ${status.cdpUrl} (${status.cdpReady ? (status.browser ?? "ready") : "not answering"})\n`
          : status.error ? `unknown: ${status.error}\n` : "not running\n",
      );
      process.stdout.write(`profile: ${status.profileDir}\n`);
      if (process.platform === "darwin") process.stdout.write(`app installed: ${status.appInstalled ? "yes" : "no"}\n`);
      return;
    }
    case "install-app": {
      // The launcher bundle is a macOS Finder/Spotlight identity. Elsewhere
      // there is nothing to install, and `clipy chrome start` is the launcher.
      if (process.platform !== "darwin") {
        const note = "the launcher app is macOS-only; nothing to install here. Use `clipy chrome start`";
        if (json) printJson({ ok: true, skipped: true, reason: note });
        else process.stdout.write(`${note}\n`);
        return;
      }
      const result = installChromeForClipyApp(home, process.env, process.platform, port);
      if (!result.ok) {
        if (json) printJson({ ok: false, error: result.error });
        else process.stderr.write(`error: ${result.error}\n`);
        process.exit(1);
      }
      if (json) printJson({ ok: true, path: result.path });
      else
        process.stdout.write(
          `Installed "${CHROME_FOR_CLIPY_APP_NAME}" at ${result.path}\n` +
            `Open it from Finder/Spotlight, or keep using clipy chrome start.\n`,
        );
      return;
    }
    default:
      die("usage: clipy chrome <setup|start|stop|status|install-app> [--port <n>] [--foreground] [--json]", 2);
  }
}

const CHROME_SETUP_TIMEOUT_MS = 15 * 60_000;

/** One-time setup for `--source chrome-extension`. Two steps need the person
 *  (Chrome does not allow scripting a Web Store install, and signing in is
 *  theirs), so this opens the right page for each and waits until the
 *  extension itself reports it is installed and signed in. Re-running it on a
 *  ready instance is a quick check. */
async function cmdChromeSetup(home: string, port: number, json: boolean): Promise<void> {
  const say = (m: string) => {
    if (!json) process.stdout.write(`${m}\n`);
  };
  // What the person must do. On stderr with --json, so an agent waiting on
  // setup can relay it while stdout stays one JSON object.
  const ask = (m: string) => {
    (json ? process.stderr : process.stdout).write(`${m}\n`);
  };
  const fail = (error: string): never => {
    if (json) printJson({ ok: false, error });
    else process.stderr.write(`error: ${error}\n`);
    process.exit(1);
  };
  // Always rewritten: the launcher bakes in the launch flags, and one from an
  // older CLI would start Chrome without --allowlisted-extension-id.
  if (process.platform === "darwin") {
    const app = installChromeForClipyApp(home, process.env, process.platform, port);
    if (app.ok) say(`updated the "${CHROME_FOR_CLIPY_APP_NAME}" launcher at ${app.path}`);
  }
  // The person installs the extension and signs in here, so the window comes forward.
  const started = await startChromeForClipy(home, process.env, process.platform, port, { foreground: true });
  if (!started.ok) fail(started.error);
  const openTab = (url: string) => openTabForPerson(port, url).catch(() => {});
  const deadline = Date.now() + CHROME_SETUP_TIMEOUT_MS;
  let askedInstall = false;
  let askedSignIn = false;
  for (;;) {
    const ready = await extensionReadiness(port, process.env);
    if (ready.installed && ready.error) fail(ready.error);
    if (ready.installed && ready.signedIn) {
      const status = await chromeStatus(home, process.platform);
      if (json) {
        printJson({ ok: true, extension: { version: ready.version, email: ready.email }, chrome: status });
      } else {
        say(`${c.green("✓")} Chrome for Clipy is ready: extension ${ready.version}, signed in${ready.email ? ` as ${ready.email}` : ""}`);
        say(`${c.dim("record a tab with:")} clipy session start --source chrome-extension --url <url>`);
      }
      return;
    }
    if (!ready.installed && !askedInstall) {
      askedInstall = true;
      await openTab(extensionStoreUrl(process.env));
      ask(`→ In the ${CHROME_FOR_CLIPY_APP_NAME} window, click "Add to Chrome" on the Clipy extension page. Waiting…`);
    } else if (ready.installed && !ready.signedIn && !askedSignIn) {
      askedSignIn = true;
      await openTab("https://clipy.online/?signin=1&signup_flow=extension");
      ask(`→ Sign in to Clipy in the ${CHROME_FOR_CLIPY_APP_NAME} window. Waiting…`);
    }
    if (Date.now() >= deadline) {
      fail(ready.installed ? "timed out waiting for sign-in" : "timed out waiting for the Clipy extension to be installed");
    }
    await new Promise((r) => setTimeout(r, 3000));
  }
}

function failSetup(
  json: boolean,
  code: string,
  error: string,
  remediation: string,
  partial: unknown = null,
  exitCode = 1,
): never {
  if (json) {
    printJson({ ok: false, code, error, remediation, partial });
    process.exit(exitCode);
  }
  die(`${error}\n${remediation}`, exitCode);
}

async function cmdAgents(
  ctx: Ctx,
  sub: string | undefined,
  targetRaw: string | undefined,
  json: boolean,
): Promise<void> {
  if (sub === "status" || sub === undefined) {
    const status = AGENT_TARGETS.map((t) => {
      const p = skillPathFor(t);
      let installed = false;
      try {
        installed = statSync(p).isFile();
      } catch {
        installed = false;
      }
      return { target: t, installed, path: p };
    });
    if (json) {
      printJson({ agents: status });
      return;
    }
    for (const s of status) {
      process.stdout.write(
        `${s.installed ? c.green("✓ installed") : c.dim("— not installed")}  ${s.target.padEnd(7)} ${c.dim(s.path)}\n`,
      );
    }
    process.stdout.write(`${c.dim("install with:")} clipy agents install <${AGENT_TARGETS.join("|")}>\n`);
    return;
  }

  const target = targetRaw as AgentTarget | undefined;
  if (!target || !AGENT_TARGETS.includes(target)) {
    die(`usage: clipy agents <status|install|uninstall> <${AGENT_TARGETS.join("|")}>`, 2);
  }
  const path = skillPathFor(target);
  if (sub === "install") {
    // First-run onboarding: with no API key configured, sign in first so the
    // installed skill can actually read + make recordings. Interactive
    // terminals only — without a TTY (CI) set CLIPY_API_KEY instead. SSH and
    // display-less Linux auto-route to the copy-code flow. An already-
    // configured key is left untouched. loginWithBrowser die()s (with the
    // paste fallback) if it fails.
    if (!ctx.apiKey && process.stdout.isTTY && !json) {
      process.stdout.write(`${c.dim("No Clipy API key found — signing you in first…")}\n`);
      await loginWithBrowser(ctx, shouldUseManualLogin());
    }
    writeSkillFile(path);
    if (json) {
      printJson({ installed: true, target, path });
      return;
    }
    process.stdout.write(`${c.green("✓")} Clipy skill installed for ${c.bold(target)} at ${c.dim(path)}\n`);
    process.stdout.write(
      `${c.dim("It teaches the agent to read Clipy links and create proof with clipy proof / record / session.")}\n`,
    );
    return;
  }
  if (sub === "uninstall") {
    try {
      rmSync(dirname(path), { recursive: true, force: true });
    } catch {
      // best-effort
    }
    if (json) {
      printJson({ uninstalled: true, target, path });
      return;
    }
    process.stdout.write(`${c.green("✓")} Clipy skill removed for ${target}\n`);
    return;
  }
  die(`usage: clipy agents <status|install|uninstall> <${AGENT_TARGETS.join("|")}>`, 2);
}

// ---------------------------------------------------------------------------
// guide — machine-readable capability manifest. `clipy guide --json` is the
// single document an agent can fetch to learn env vars, exit codes, and every
// command's shape without trial-and-error. Bump GUIDE_SCHEMA_VERSION when the
// contract changes.
// ---------------------------------------------------------------------------

const GUIDE_SCHEMA_VERSION = 25;

/** The stable machine-readable failure taxonomy carried in `--json` error
 *  envelopes. Codes are the contract; messages are not. Published through the
 *  guide so an agent discovers the full recovery table without the skill. */
const GUIDE_ERROR_CODES: ReadonlyArray<{
  code: string;
  meaning: string;
  retryable: boolean;
  remediation: string;
}> = [
  { code: "invalid_url", meaning: "the URL is not a video Clipy can resolve", retryable: false, remediation: "re-read the URL with the user; retrying the same string cannot help" },
  { code: "no_captions", meaning: "the source publishes no transcript: a YouTube video with captions in no language, or one of the ~16% of Loom videos with no transcript recorded", retryable: false, remediation: "there is nothing to transcribe from, so re-run with --transcript <.vtt|.srt|json>, or proceed without the video" },
  { code: "loom_unreachable", meaning: "loom.com or its transcript CDN could not be reached, or answered with something unusable", retryable: true, remediation: "usually transient, so re-run the SAME command once after a short pause; if it repeats, it is a network/proxy problem, not a bad link" },
  { code: "x_unreachable", meaning: "X's public embed service (cdn.syndication.twimg.com) or its video host (video.twimg.com) could not be reached, or answered with something unusable", retryable: true, remediation: "usually transient, so re-run the SAME command once after a short pause; if it repeats, it is a network/proxy problem, not a bad link" },
  { code: "invalid_args", meaning: "a flag that does not apply to this source was passed (for an X post: --sync, --language, --tag, --folder or --no-frames)", retryable: false, remediation: "re-run the same command without the flag the error names" },
  { code: "no_video", meaning: "the X post exists but has no video (photos or text only)", retryable: false, remediation: "ask the user for a post that has a video; re-running the same link cannot help" },
  { code: "source_private", meaning: "the video exists but is private or password-protected (for X: a protected, deleted or age-restricted post), so it cannot be read", retryable: false, remediation: "ask the owner for a public share link, or import an exported copy with --transcript; re-running the same URL cannot help" },
  { code: "ytdlp_missing", meaning: "yt-dlp could not be resolved or auto-installed", retryable: true, remediation: "let Clipy auto-install it into ~/.clipy/bin, or install it yourself (brew install yt-dlp / pipx install yt-dlp), then re-run; `clipy doctor --json` reports the path it tried" },
  { code: "youtube_sign_in_required", meaning: "YouTube asked this machine to sign in before sharing captions (common on cloud servers, VPNs and CI)", retryable: false, remediation: "do NOT loop. Tell the user to run the import on their own computer, or to re-run with CLIPY_YTDLP_COOKIES_FROM_BROWSER=chrome (or firefox, safari, edge, brave) so yt-dlp uses their browser's YouTube session locally" },
  { code: "ytdlp_download_403", meaning: "YouTube refused the media download (frames could not be extracted)", retryable: false, remediation: "the CLI already retried internally — do NOT loop. If the transcript synced, the import is usable: report frames as pending and re-run the same command later" },
  { code: "ffmpeg_missing", meaning: "ffmpeg/ffprobe is not installed or not on PATH", retryable: true, remediation: "brew install ffmpeg (macOS) / sudo apt install ffmpeg (Linux) / winget install Gyan.FFmpeg, then re-run the same command" },
  { code: "no_video_stream", meaning: "the file carries no decodable video track", retryable: false, remediation: "audio-only source — import transcript-only with --no-frames, or supply the real video file" },
  { code: "auth_required", meaning: "HTTP 401 — no API key, or the key is invalid/revoked", retryable: true, remediation: "run `clipy login` and WAIT for the user to approve the device in the browser it opens (`clipy login --no-browser` on headless hosts); retry only after login returns" },
  { code: "wrong_scope", meaning: "HTTP 403 — the key is valid but lacks a required permission", retryable: false, remediation: "the error names the missing scope: recording/upload needs 'ingest', update/share/organize need 'recordings:write', comments needs 'comments:read', comment needs 'comments:write', analytics needs 'analytics:read', delete needs 'recordings:delete' (clipy login --allow-delete). Mint a key carrying it at /settings/api-keys; re-running with the same key cannot help" },
  { code: "quota_exceeded", meaning: "HTTP 429 — the account hit a plan or rate limit", retryable: false, remediation: "report the quota to the user and STOP; a retry loop only burns the limit. Any local bundle already produced remains readable" },
  { code: "frames_upload_failed", meaning: "the transcript synced but the frames did not", retryable: true, remediation: "PARTIAL SUCCESS, not a failure — the document exists and is readable. Re-run the SAME import command later to complete it; never re-import from scratch" },
  { code: "server_unreachable", meaning: "the Clipy API could not be reached", retryable: true, remediation: "check `clipy doctor --json`'s api check; a local (non --sync) bundle is still complete and readable with `clipy context read`" },
  { code: "transcript_unreadable", meaning: "the --transcript file could not be parsed", retryable: false, remediation: "confirm it is a real .vtt/.srt/Clipy transcript JSON and not empty or an HTML error page; ask the user for the right file rather than guessing another path" },
  { code: "source_unreadable", meaning: "the local video file could not be opened or probed", retryable: false, remediation: "verify the path exists and is readable (unmounted volume, still downloading, wrong container) — not retryable until the file is" },
  { code: "invalid_option", meaning: "a flag value the import cannot use (--frame-at past the end of the video, not a time, or more than 12 times with --sync, --playlist on a link with no list=, --title on a playlist)", retryable: false, remediation: "fix the flag as the remediation says and run again; nothing was written" },
  { code: "content_conflict", meaning: "a different video already occupies that document", retryable: false, remediation: "do NOT overwrite — show the user both and let them choose; re-running unchanged conflicts again" },
  { code: "usage_error", meaning: "the command's arguments are wrong or missing (exit 2)", retryable: false, remediation: "fix the arguments; this manifest lists every command's usage and flags" },
  { code: "not_found", meaning: "HTTP 404: no recording or folder with that id or name in this account", retryable: false, remediation: "look the id up with `clipy list --json` (or the folder with `clipy folders --json`); ids from another account never resolve" },
  { code: "invalid_request", meaning: "the API refused the request as sent (HTTP 400, 409 or 422)", retryable: false, remediation: "read `error`, change the request accordingly; re-running unchanged fails the same way" },
  { code: "confirmation_required", meaning: "a permanent action (clipy delete) was run without --yes (exit 2)", retryable: false, remediation: "only if the user asked for that exact recording to be deleted, re-run with --yes" },
  { code: "upload_unconfirmed", meaning: "the upload became a recording, but the server never confirmed its completion (still being committed or queued)", retryable: false, remediation: "do NOT upload again (that creates a duplicate); check the recording in partial.id with `clipy show <id>`" },
  { code: "sharing_not_applied", meaning: "the upload became a recording, but the requested public/restricted/private sharing could not be applied", retryable: false, remediation: "do NOT upload again (that creates a duplicate); run the `clipy share <id> <mode>` in the remediation, using partial.id" },
  { code: "timeline_not_ready", meaning: "clipy recheck: the recording's interaction timeline is still being prepared", retryable: true, remediation: "wait a minute and re-run the same command" },
  { code: "no_interactions", meaning: "clipy recheck: the recording has no clicks or page navigations to replay (for example a plain web-recorder take)", retryable: false, remediation: "only Chrome extension, Chrome for Clipy, Mac and Windows app takes can be re-checked; re-running cannot help" },
  { code: "chrome_unavailable", meaning: "clipy recheck: Chrome for Clipy could not be started or driven", retryable: true, remediation: "run `clipy chrome status --json` and `clipy chrome start`, then re-run once" },
  { code: "start_url_unreachable", meaning: "clipy recheck: the --url page could not be opened (connection refused, unknown host)", retryable: false, remediation: "check that --url loads (is the server running, is it the right host?), then re-run" },
  { code: "recheck_upload_failed", meaning: "clipy recheck finished, but its step frames were not uploaded (a warning on an ok:true report, not a failure)", retryable: false, remediation: "the report and frames are saved locally (files.json); do not re-run the whole re-check just for the upload" },
  { code: "speech_engine_required", meaning: "a --local take needs on-device transcription and the speech engine is not installed, and there was no terminal to ask in (or the user said no). Nothing was recorded", retryable: false, remediation: "with the user's consent run `clipy speech install` (downloads sherpa-onnx-node from npm, about 35 MB) or re-run with --yes; or choose another transcription option with `clipy local setup --transcribe`" },
  { code: "unknown", meaning: "an unclassified failure", retryable: true, remediation: "re-run once; if it repeats, hand the user the whole envelope as a bug report rather than improvising a workaround" },
];

function cmdGuide(json: boolean): void {
  if (!json) {
    process.stdout.write(HELP);
    process.stdout.write(`\n${c.dim("machine-readable form:")} clipy guide --json\n`);
    return;
  }
  const cmdDoc = (name: string, usage: string, description: string, flags: string[] = []) => ({
    name,
    usage,
    description,
    flags,
  });
  printJson({
    schemaVersion: GUIDE_SCHEMA_VERSION,
    binary: "clipy",
    version: VERSION,
    description:
      "Clipy (clipy.online) command line: read recordings, turn screenshots or tool-native video into proof, and record web apps or the Mac screen.",
    outputConvention: {
      jsonFlag: "--json",
      stdout: "primary results (JSON when --json is set) — THE SOURCE OF TRUTH",
      stderr: "progress, warnings, and install disclosures; narration only, never part of the contract, never JSON. Do not parse it and do not infer success or failure from it.",
      errors:
        "exit non-zero with a message on stderr prefixed 'error:'. Under --json, `context import` and the library commands (upload, update, share, organize, folders, comments, comment, analytics, delete, diagnostics, interactions) print exactly ONE object on stdout either way: a failure is {ok:false, code, error, remediation, partial} — branch on `code` (stable, see errorCodes), never on `error` text; `remediation` is the next action, written to be run verbatim where possible; `partial` holds whatever survived (e.g. {bundlePath}) or null.",
      success:
        "{ok:true, …} always carries a `warnings` array — empty when nothing went wrong. A PARTIAL success (transcript synced, frames missing) is ok:true with entries in `warnings`, each {code, error, remediation}, and exits 0. Read the warnings; do not read them as failure.",
      neverInventSuccess:
        "If no readable result was printed, the work did not happen. Never report an import, recording, or frame capture as done because the command appeared to run.",
    },
    env: [
      { name: "CLIPY_API_KEY", description: "API key (clipy_sk_live_…) from clipy.online/settings/api-keys; record/upload/proof need 'ingest', update/share/organize need 'recordings:write', comments needs 'comments:read', comment needs 'comments:write', analytics needs 'analytics:read', delete needs 'recordings:delete'" },
      { name: "CLIPY_API_URL", description: "API base URL override (default https://clipy.online)" },
      { name: "CLIPY_DISABLE_CDP", description: "set to 1 to force session --expose-cdp off (a hard kill switch that wins over the flag)" },
      { name: "CLIPY_SESSION_FILE", description: "path to a session state file that mark/chapter/session stop|abort|status resolve FIRST (before the cwd hash). `session run` exports it to the child so a driver can mark from any cwd." },
      { name: "CLIPY_LOCAL_BRIDGE_FILE", description: "path to Clipy Local's agent-bridge.json (default ~/Library/Application Support/Clipy Local/agent-bridge.json). Only --local commands read it; they never read the official app's file." },
      { name: "NO_COLOR", description: "disable ANSI color" },
    ],
    exitCodes: [
      { code: 0, meaning: "success" },
      { code: 1, meaning: "error" },
      { code: 2, meaning: "usage error" },
      { code: 3, meaning: "artifact not ready yet (transcript/summary/wait)" },
      { code: 4, meaning: "clipy recheck --fail-on-divergence: the re-check finished but its verdict is not matches" },
    ],
    errorCodes: GUIDE_ERROR_CODES,
    partialSuccess: {
      rule: "A context import whose transcript synced but whose frames did not is a USABLE RESULT, not a failure. The document exists, is readable, and answers most questions.",
      recover:
        "Re-run the SAME `clipy context import` command on the SAME source. Imports are idempotent: the rerun resolves to the same document and fills in what is missing.",
      never:
        "Never re-import from scratch (new title, new --output, 'a fresh one') and never delete the partial document before retrying — that duplicates it and recovers nothing.",
      tellTheUser:
        "Say plainly: imported and readable, frames pending, and which timestamps are affected (the classifier already names them in the bundle's sufficiency report).",
    },
    commands: [
      cmdDoc("login", "clipy login [--no-browser] [--allow-delete] [--key <key>] [--paste]", "Approve this device in the browser (default). The approved key reads, organizes, comments and uploads; --allow-delete adds the permanent-delete permission. --no-browser (auto-detected on SSH and display-less Linux) prints the approval URL to open on any device and prompts for the code it shows. --key/--paste store a pasted key (also the automatic path when stdout is not a TTY)", ["--no-browser", "--key <key>", "--paste"]),
      cmdDoc("logout", "clipy logout", "Delete the stored key"),
      cmdDoc("whoami", "clipy whoami", "Check the active key"),
      cmdDoc("list", "clipy list [-n N] [--page P] [--status s,…] [--json]", "List recordings, newest first"),
      cmdDoc(
        "memory search",
        "clipy memory search <query> [--kind recording|context]… [--limit N] [--json]",
        "Hybrid semantic + keyword search across the user's own screen recordings and imported/watched context. Results include kind, publicId, title, timestamp/span, resolution, plain-text snippet, scores, and a deep link. Read semantic.status before trusting an empty result: unavailable/failed means keyword-only fallback. lexical/refined resolutions are exact moments; window is a span; document has no exact timestamp.",
        ["--kind recording|context", "--limit N", "--json"],
      ),
      cmdDoc("search", "clipy search <query> [--json]", "Full-text search titles + descriptions"),
      cmdDoc("show", "clipy show <id|url> [--json]", "One recording's metadata + share link"),
      cmdDoc("transcript", "clipy transcript <id> [--marks-only] [--srt|--vtt|--json] | clipy transcript <id> --replace <file.json|-> --revision <sha256>", "Print the transcript, or REPLACE it (ingest scope; first read --json and pass its revision; file holds {segments:[{start,end,text}]} or {plaintext}; regenerates the summary). Default text output is ONE ENTRY PER LINE, chronological and timestamp-prefixed, from the same segments --srt/--vtt use — an agent-narration transcript is a list of discrete marks, and concatenating them into one run-on paragraph made it unreadable. --marks-only drops [auto] instrumentation lines (navigations, console errors) so only the narration a human wrote remains; it applies to the default text output (--srt/--vtt/--json are unaffected). A transcript with no segments falls back to plaintext, and --json still carries the raw plaintext for scripts that want the old shape.", ["--marks-only", "--srt", "--vtt", "--json", "--replace <file>", "--revision <sha256>"]),
      cmdDoc("summary", "clipy summary <id> [--json]", "AI summary: TL;DR, key points, action items"),
      cmdDoc("moments", "clipy moments <id> [--json]", "Key moments: timestamps, captions, click coords"),
      cmdDoc("context", "clipy context <id>", "Full agent-context bundle as markdown"),
      cmdDoc(
        "context import",
        "clipy context import <youtube-url|youtube-playlist-url|loom-url|x-post-url|local-file> [--transcript <f>] [--output <dir>] [--language <code>] [--title <t>] [--tag <t>]… [--folder <name>] [--sync] [--no-frames] [--frame-at <t,…>] [--playlist] [--limit <n>] [--force] [--json]",
        "Compile ANY video into a local Clipy context bundle — a directory holding recording.arec (the canonical agent-facing Markdown document), a byte-identical recording.md compatibility copy, manifest.json (provenance, versions, sufficiency report) and transcript.json. YouTube URLs resolve on YOUR machine via a Clipy-managed yt-dlp (auto-installed into ~/.clipy/bin on first use, with a disclosure); creator captions are preferred over auto-captions and NO media is downloaded. Loom share links (loom.com/share/<32-hex-id>) use Loom's own published transcript over plain HTTPS — no yt-dlp is needed and none is installed, so `clipy doctor`'s yt-dlp check does not gate a Loom import; roughly one Loom in six has no transcript recorded and fails with `no_captions` rather than emitting an empty bundle, and Loom's transcript is machine-generated so it is recorded as auto_captions. X posts (x.com or twitter.com /<user>/status/<id>, t.co short links, and /video/<n> for one of several videos) are read from X's public embed service with no account or login, their video is downloaded to a temp folder and run through the same on-device pipeline as `context import <file> --local` (transcribed here unless --transcript is given, moments picked, a frame of each saved), and the result is the local folder shape {arec, dir, video, frames, source:{kind:'x', url, postId, author, video}}; --sync, --language, --tag, --folder and --no-frames are refused for X (code invalid_args, exit 2); for X, --out/--output names the take folder itself (empty, or --force); codes no_video (photos or text only), source_private (protected, deleted, age-restricted) and x_unreachable. Local files need --transcript <.vtt|.srt|Clipy transcript JSON> and are probed with ffprobe. A deterministic classifier scores how well the transcript stands alone and lists the timestamps where it is blind — v1 emits the transcript profile only, so those gaps are the honest statement of what the bundle cannot show. Reruns over the same source are idempotent. --sync additionally uploads the DERIVED bundle (never source media) to your private library. The bundle folder is named after the video's title (sanitized; a rerun finds an existing bundle for the same source by its manifest, including older clipy-context-<hash> folders); always read the path from bundlePath/contextPath rather than guessing it. --frame-at <times> cuts frames at the times you name (seconds or clock times, comma-separated or repeated), locally without --sync and merged with the server's picks with --sync (a synced document holds at most 12 frames: your times are kept first, the server's picks fill the rest, and more than 12 times with --sync fails with invalid_option); a time past the end fails with invalid_option before anything is written. A YouTube playlist URL (/playlist?list=…, or a watch link with &list= plus --playlist) imports every video in order into <output>/<playlist title>/NN - <video title>/ and writes index.md and index.json listing the videos with title, upload date, length, status and links; one video failing (no_captions, private) does not stop the rest, a failure that would hit every later video (sign-in wall, rate limit that does not clear, sync auth or quota) stops the run early, and re-running the same command skips finished videos (--force re-imports them). --limit <n> imports only the first n. With --sync, playlist videos are filed in a library folder named after the playlist unless --folder is given. Playlist --json: {ok, playlist, playlistDir, indexPath, indexJsonPath, total, imported, skipped, failed, notAttempted, unavailable, stoppedEarly?, rerunCommand?, entries[{position, id, title, url, status, bundlePath, contextPath, synced, publicId, error}]}; exit 0 when at least one video was imported or already done. --transcript, --title and --frame-at name one video and are refused on a playlist.",
        ["--transcript", "--output", "--language", "--title", "--tag", "--folder", "--sync", "--no-frames", "--frame-at", "--playlist", "--limit", "--force", "--json"],
      ),
      cmdDoc("context read", "clipy context read <bundle-path|recording.arec> [--wait [--timeout <sec>]]", "Print a local bundle's recording.arec to stdout: plain, unpaged, uncoloured, for an agent to read directly. --wait is for a take still being processed (for example a path the Mac app's talk key just pasted): while the document's Status line says Preparing or another unfinished stage, it re-reads the same file every half second until the status is Complete, Partial or Failed or --timeout seconds pass (default 300), then prints it; on timeout it prints the document as it stands with a note on stderr. A document with no Status line is printed at once. It opens with a self-describing header (source, duration, classification, sufficiency) before the [MM:SS] transcript sections, so the first screen tells you what the document is and where it is blind. For a SYNCED document read it over MCP instead: get_context_document for metadata+classification without the transcript, then read_context_document with startMs/endMs for just the span you need."),
      cmdDoc("upload", "clipy upload <file> [--title t] [--description d] [--type kind] [--expected text] [--access public|restricted|private] [--note '12: text']… [--wait] [--json]", "Upload an existing WebM/MP4/MOV file to the library through the same pipeline as recordings (needs 'ingest'; counts toward the recording allowance). JSON: {ok:true, id, shareUrl, contextUrl, sizeBytes, container, warnings}. With --wait, a failed wait is a `wait_incomplete` warning on a successful result: the recording exists, so never upload again. --expected states what should have happened; agents read it as the recording's Expected result", ["--title", "--description", "--type", "--expected", "--access", "--note", "--wait", "--json"]),
      cmdDoc("update", "clipy update <id> [--title t] [--description d | --clear-description] [--expected text | --clear-expected] [--json]", "Rename a recording, edit its description, or set what should have happened (--expected, shown to agents as Expected result) (recordings:write)", ["--title", "--description", "--clear-description", "--expected", "--clear-expected", "--json"]),
      cmdDoc("share", "clipy share <id> [public|restricted|private] [--json]", "Without a mode: print who can open the link. With one: change it (recordings:write). It never invites or emails anyone"),
      cmdDoc("organize", "clipy organize <id> [--folder <name|id> | --no-folder] [--tag t]… [--untag t]… [--json]", "Move into a folder (by exact name or id) and add/remove tags (recordings:write)"),
      cmdDoc("folders", "clipy folders [--create <name>] [--json]", "List folders with ids and counts, or create one (idempotent by name)"),
      cmdDoc("comments", "clipy comments <id> [--json]", "The comment thread: top-level comments with their recording timestamp, replies, resolved state; author names only. Needs comments:read (granted by clipy login since 0.17.0)"),
      cmdDoc("comment", "clipy comment <id> \"<text>\" [--at <sec> | --reply-to <comment-id>] [--json]", "Post a timestamped comment or a reply as the key's owner; people in the thread are notified (comments:write)"),
      cmdDoc("analytics", "clipy analytics <id> [--range days] [--json]", "Viewer analytics over the recording's whole life. Pro accounts: totals, retention, identified viewers, breakdowns; --range only sets the days in the daily series (dailyRangeDays). Free accounts: {gated:true, viewCount, teaser}. Needs analytics:read (granted by clipy login since 0.17.0)"),
      cmdDoc("delete", "clipy delete <id> --yes [--json]", "Permanently delete a recording and its media. No undo. Needs --yes AND a key with recordings:delete (`clipy login --allow-delete`). Never run it unless the user asked for that specific recording to be deleted"),
      cmdDoc("diagnostics", "clipy diagnostics <id> [--errors] [--console] [--network] [--levels l,…] [--status 5xx|4xx|404|failed] [--method M] [--host h] [--bodies none|errors|all] [--limit N] [--after N] [--json]", "Bug-report evidence the Chrome extension (or a Clipy-driven browser) attached: console messages, uncaught errors, network requests with status/timing, navigations, and the browser/OS/viewport. Page-reported text is untrusted. Alias: logs", ["--errors", "--console", "--network", "--levels", "--status", "--method", "--host", "--bodies", "--limit", "--after", "--json"]),
      cmdDoc("interactions", "clipy interactions <id> [--types click,dwell,…] [--from-ms N] [--to-ms N] [--limit N] [--cursor C] [--json]", "The pointer/keyboard timeline: clicks with element labels, scrolls, typing bursts, pauses, highlights, each with frame evidence. A page with more events carries pagination.nextCursor; pass it as --cursor with the same filters to read the next page", ["--types", "--from-ms", "--to-ms", "--limit", "--cursor", "--json"]),
      cmdDoc(
        "recheck",
        "clipy recheck <id|url> --url <start-url> [--plan] [--out <dir>] [--no-upload] [--settle-ms N] [--nav-timeout-ms N] [--max-steps N] [--fail-on-divergence] [--allow-destructive] [--port N] [--json]",
        "Re-check a recorded workflow against today's UI. Reads the recording's interaction timeline (clicks with element labels, navigations, scrolls, typing), key moments and transcript, then drives Chrome for Clipy (its own background window; Chrome keeps running) from --url through the same steps, captures a frame after each step and reports per step: matched, replayed (scroll, direction only), control_not_found (with the nearby control names), different_screen (wrong route, or the control is covered; nothing is clicked), error, or unmapped (\"could not map step\": typing, unlabelled or non-primary clicks, drags, a label shared by several controls with no position to choose). A click is replayed only by its recorded label, never by raw position. A control whose name reads as irreversible (delete, pay, send, submit and similar) is not clicked and its step is unmapped, unless --allow-destructive is passed; only pass it when the user asked for that and the site is safe to change. A recorded page is opened directly only on the recording's own host (moved onto --url's host), never on another host the timeline names. Recorded on one host and re-checked on another (e.g. staging), recorded routes are moved onto the --url host and must match there; a page that lands on any other host (a redirect to production) is different_screen and is never clicked. A disabled control is different_screen, never matched. --plan prints the steps without opening Chrome. By default the frames are uploaded like clipy proof --frame (ingest scope, ffmpeg) and the report carries the new recording's shareUrl and contextUrl; --no-upload keeps everything local. report.json and report.md are written to --out (default a private temp dir). Ctrl-C closes the re-check's window and exits 130. An unreachable --url fails with start_url_unreachable. An upload whose completion was not confirmed carries the recording plus an upload_unconfirmed warning: do not upload again. --json prints {ok:true, type:'clipy.recheck_report', original:{…, expectedResult}, summary:{verdict: matches|diverged|incomplete, firstDivergence, counts}, steps:[{status, reason, expected, observed}], recording, limitations, warnings, files}. original.expectedResult carries the recording's \"what should have happened\" when it has one; compare it with the last frame yourself. --fail-on-divergence exits 4 unless the verdict is matches. Needs Playwright (as session --source chrome-for-clipy does) and a Chrome for Clipy that is signed in where the workflow needs it.",
        ["--url <start-url>", "--plan", "--out <dir>", "--no-upload", "--settle-ms", "--nav-timeout-ms", "--max-steps", "--fail-on-divergence", "--allow-destructive", "--port", "--json"],
      ),
      cmdDoc("download", "clipy download <id> [-o path]", "Download the MP4"),
      cmdDoc("open", "clipy open <id>", "Open the share page in a browser"),
      cmdDoc("wait", "clipy wait <id> [--for transcript|summary|both] [--timeout sec]", "Block until artifacts are ready"),
      cmdDoc(
        "proof",
        "clipy proof (--frame <png|jpg|webp>… | --video <webm|mp4> | --before <img> --after <img> [--label t]…) [--check <claim> --verdict pass|fail [--observed t]]… [--pr-markdown] [--allow-size-mismatch] [--for <recording>] [--caption <text>…] [--hold sec] [--title t] [--type kind] [--expected text] [--note '3: text']… [--wait] [--json]",
        "Tool-neutral proof upload. --frame may be repeated to turn screenshots produced by any browser, computer-use, simulator, or test tool into one high-quality silent MP4; --caption must be omitted or repeated exactly once per frame and becomes timestamped agent narration. --hold controls each frame's duration (default 3s, 0.25–30; total cap 300s); --width/--height must be even integers from 320–3840 and default to 1280x720. Frame inputs are bounded to 50 MiB each and 250 MiB total. Screenshot stitching needs ffmpeg but does not need Playwright or a browser integration. --video uploads an already-recorded WebM or MP4 without re-encoding and needs no recording dependency. Exactly one source mode is required. --for <recording id|url> links the uploaded proof back to the recording it verifies (validated before upload; the link appears in the owner-only receipt on that recording's watch page and needs a key with both ingest and recordings:read). --json prints {id, shareUrl, contextUrl, sizeBytes, source, verifies?}; proof-video source reports only the detected container and never discloses the local path. Captions and notes are driver-attested narration, not Clipy-verified assertions. PR evidence: --check \"<claim>\" --verdict pass|fail [--observed \"<literal value>\"] may be repeated; with --frame there is exactly one --check per frame (in order), with --video each claim starts with the second that shows it (\"12: Save is enabled\"). --observed is optional but, when used, appears once per --check. Checks become narration (\"PASS: claim. Observed: value\") and JSON adds summary {total, passed, failed} and checks [{claim, verdict, observed?, atSeconds, url}], url being the watch link with ?t=<seconds> at that frame. --before <img> --after <img> [--label <text>] may be repeated instead of --frame: each pair is shown before then after, every pair must have the same pixel size (refused with both sizes otherwise; --allow-size-mismatch letterboxes them), and without --width/--height the video takes the screenshots' size. JSON adds pairs [{label?, before:{atSeconds, url, width, height}, after:{…}}] and source.kind proof-before-after. Whenever checks or pairs are given (or --pr-markdown), JSON adds markdown: a GitHub-ready block with a pass/fail claim table or a before/after table whose cells link each moment, plus the watch and .arec links. --pr-markdown without --json prints only that Markdown on stdout (status goes to stderr), ready for gh pr comment --body-file -. It is refused with --local. A failed check does not change the exit code.",
        ["--frame", "--caption", "--video", "--before", "--after", "--label", "--check", "--verdict", "--observed", "--pr-markdown", "--allow-size-mismatch", "--for", "--hold", "--width", "--height", "--title", "--description", "--type", "--expected", "--note", "--wait", "--json"],
      ),
      cmdDoc(
        "meet",
        "clipy meet join <meeting link> [--name who] [--title t] [--max sec] [--lobby-timeout sec] [--alone-timeout sec] [--platform meet|teams|jitsi] [--profile-dir d] [--out dir] [--no-upload] [--json]",
        "Linux only. Sends a bot into a Google Meet, Microsoft Teams or Jitsi call as a guest named 'Clipy Notetaker (<--name>)', with its microphone and camera off. Once admitted it posts a recording notice in the meeting chat and records nothing unless that notice lands (it then leaves with endReason consent_failed). It records the call's picture and sound on a private X display with its own PulseAudio server, until the meeting ends, everyone else leaves (--alone-timeout, default 120s), someone types '@clipy stop' in the chat, Ctrl-C, or --max (default 14400s). The MP4 is uploaded through the same pipeline as proof --video (ingest scope) and gets a transcript, summary and key moments. --no-upload keeps the MP4 and meeting.speakers.json in --out (default a temp dir). Google Meet often refuses guests that join from servers (endReason meet_refused): pass --profile-dir with a Chrome profile signed in to Google. Needs Xvfb, PulseAudio, ffmpeg and Google Chrome or Chromium. --json prints {id, shareUrl, contextUrl, sizeBytes, meeting:{platform, botName, endReason, endReasonText, durationMs, participants, speakers:[{name,startMs,endMs}]}}; with --no-upload {file, speakersFile, sizeBytes, meeting}; when nothing was recorded {ok:false, recorded:false, meeting} and exit 1.",
        ["join", "--name", "--title", "--max", "--lobby-timeout", "--alone-timeout", "--platform", "--profile-dir", "--chrome", "--out", "--no-upload", "--json"],
      ),
      cmdDoc("record", "clipy record --url <url> [--for sec] [--viewports list] [--title t] [--type kind] [--expected text] [--note '12: text']… [--storage-state f] [--cookie 'n=v']… [--local-storage 'k=v']… [--init-script f] [--wait] [--json]", "Headless one-shot capture of a web app; notes become the transcript. Notes are absolute ('12: text') or pass-scoped ('pass2: text' / 'pass2@5: text', anchored to a --viewports pass's real start; a malformed pass note is rejected). --type declares the recording kind (bug_report|feature_request|product_demo|walkthrough_tutorial|feedback_review|discussion_talk|other, plus aliases bug/feature/demo/walkthrough/feedback/discussion) so the AI summary reads it correctly. --expected states what should have happened (not yet applied on mac; use clipy update afterwards). Auth (web capture only, applied before the first navigation so a logged-in SPA's route guard sees it): --storage-state <playwright storageState JSON path>, --cookie 'name=value[; Domain=d; Path=p; Secure; HttpOnly; SameSite=Lax]' (repeatable), --local-storage 'key=value' (repeatable, target origin only), --init-script <js file run before every page load>, --user-data-dir <dir> (launch from a persistent Chromium user-data ROOT with its whole logged-in identity; web only, mutually exclusive with --storage-state; refused if <dir> is a profile subdir — pass the root — or, in direct mode, a live-locked root via SingletonLock/Socket), --profile-directory <name> (with --user-data-dir: pick a NAMED profile like 'Profile 12' from chrome://version; Playwright can't select a profile in place, so Clipy COPIES it into a temp recording root and launches the copy — loudly disclosed, the real profile is never opened or written, and the copy is deleted after upload; no need to quit Chrome, though it warns if Chrome is running since in-use DBs may copy inconsistently). Auth boundary: --storage-state only seeds what the file contains; for cross-origin auth produce it with `npx playwright open --save-storage=auth.json <login-host>`, or use --user-data-dir + --profile-directory to record your real profile, or --source mac-screen --window Chrome. With --source screen (or mac-screen on macOS): records the real screen, via the Clipy Mac app on macOS (--type not yet applied on mac) and with the CLI's own X11 recorder on Linux (silent; needs ffmpeg with x11grab). Auth flags are rejected, since the screen is already logged in; --window '<title|app|id>' records that window by itself (windows on top of it stay out, and it follows the window if it moves, only when --json reports windowCapture \"window\"; \"area\", from a Clipy Mac app older than bridge protocol v3 or on ffmpeg older than 5.1, records whatever is on top, and on Linux covered parts are black without a compositor) and --display <id> records one display (ids from clipy sources). Linux only: --x-display :N picks the X display (default $DISPLAY) and --virtual-display records a private X display sized by --width/--height. --json prints {id, shareUrl, contextUrl, sizeBytes}", ["--for", "--viewports", "--title", "--description", "--type", "--expected", "--note", "--storage-state", "--cookie", "--local-storage", "--init-script", "--user-data-dir", "--profile-directory", "--width", "--height", "--wait", "--source", "--window", "--display", "--x-display", "--virtual-display", "--json"]),
      cmdDoc("session", "clipy session <start|run|stop|abort|status> [--url <url>] [--max sec] [--type kind] [--expected text] [--source web|screen|chrome-for-clipy|chrome-extension] [--window w] [--display d] [--x-display :N] [--virtual-display] [--expose-cdp] [--diagnostics off|errors|all] [--network-detail] [--storage-state f] [--cookie 'n=v']… [--local-storage 'k=v']… [--init-script f] [--json]", "Background recording session; auto-stops + uploads at --max (default 600s, cap 1800s). --type sets the recording kind (see record). --expected states what should have happened, shown to agents as the recording's Expected result (web, chrome-for-clipy and Linux screen sessions; for the others run clipy update afterwards). Web and chrome-for-clipy sessions attach browser evidence read from the browser itself (console output, uncaught errors, failed requests including GraphQL errors, WebSocket activity, environment) as the recording's browser diagnostics: --diagnostics errors (default) keeps warnings/errors and failures, all keeps every message and request, off keeps none; --network-detail also keeps request/response headers and text bodies (cookie and authorization headers never leave the machine; the server redacts the rest by field name and value pattern). With --source screen (mac-screen on macOS), --window records that window by itself (windows on top of it stay out only when --json reports windowCapture \"window\"; \"area\", from a Clipy Mac app older than bridge protocol v3 or on ffmpeg older than 5.1, records whatever is on top, and on Linux covered parts are black without a compositor) and --display records one display; on Linux --x-display :N picks the X display and --virtual-display records a private X display whose name is returned as xDisplay (session run exports it to the command as DISPLAY). --source chrome-extension records ONE TAB through the Clipy extension inside Chrome for Clipy (needs a one-time clipy chrome setup): no daemon, the extension records and uploads; start returns cdpHttpUrl and the recorded tab's url (opened in the background, never focused), --name titles the recording, the tab's sound is left out unless --tab-audio (detected speech would replace the marks as the transcript), mark/chapter (plain or --observed/--verdict, not --assert-*) are kept by the CLI and sent at stop as the transcript, stop waits for the upload and returns the link. --source chrome-for-clipy records ONE TAB (tab video + tab audio, no picker or gesture) inside the persistent Chrome for Clipy instance: the instance is started automatically (sign in once via clipy chrome start and the profile stays signed in), the recorded tab opens at --url, its CDP endpoint is always published as cdpUrl/cdpHttpUrl so drivers attach to the very browser being recorded, and stopping the session leaves Chrome for Clipy running; auth-capture flags and --user-data-dir are rejected for this source. --expose-cdp (web sessions) opens a CDP endpoint (cdpUrl/cdpHttpUrl in the state file + session start/status output) so your own tools can drive the page while it records; OFF by default (any local process could attach), and CLIPY_DISABLE_CDP=1 forces it off. `session run [start flags] -- <command…>` starts a session, runs the command with inherited stdio (env CLIPY_SESSION=1, plus CLIPY_CDP_URL when --expose-cdp, plus CLIPY_TARGET_ID/CLIPY_PAGE_WS_URL for the recorded tab with --source chrome-extension), then GUARANTEES cleanup: exit 0 uploads, any non-zero exit or signal discards (session abort) and propagates the child's code. It is the crash-safe wrapper, so a dead driver never records dead air. Accepts the same auth flags as record (--storage-state/--user-data-dir/--profile-directory/--cookie/--local-storage/--init-script; web only, rejected on --source mac-screen). `session run` exports CLIPY_SESSION_FILE to the child so mark/chapter resolve the session from any cwd. --json is supported on start/stop/status (start returns cdpUrl/cdpHttpUrl)", ["run", "--url", "--max", "--type", "--expected", "--source", "--window", "--display", "--x-display", "--virtual-display", "--tab-audio", "--expose-cdp", "--diagnostics", "--network-detail", "--storage-state", "--user-data-dir", "--profile-directory", "--cookie", "--local-storage", "--init-script", "--json"]),
      cmdDoc("mark", "clipy mark \"<text>\" [--observed \"<values>\" --verdict pass|fail] [--assert-selector <css> [--assert-text <substr>]] [--assert-url <glob>] [--fail-mode warn|abort] [--at <sec>|--ago <sec>] [--json]", "Drop a live-timestamped note into the active session. A mark carries at most ONE evidence provenance, and the two are labeled + tallied separately so they can never be pooled. DRIVER-ATTESTED (--observed '<values>' --verdict pass|fail, both required together): you drove the browser and report what YOU observed — renders '<text> [≈ ASSERT driver-attested; observed=<values>]' (pass) / '<text> [≈ FAILED driver-attested; observed=<values>]' (fail) — a HEDGE glyph, never ✓/✗, so a skim distinguishes provenance by shape alone and works in EVERY session type including --source mac-screen. Honesty rule: driver-attested means Clipy vouches the agent SAID it, not that Clipy verified it — put real observed values there. Combining --observed/--verdict with --assert-* is a usage error. CLIPY-VERIFIED assertion marks (Clipy-owned page only) make the note evidence Clipy itself checked: --assert-selector checks a CSS selector matches (its trimmed textContent is recorded as 'observed'); --assert-text requires that element's text to contain a substring (needs --assert-selector); --assert-url matches the page URL against a glob (** = any, * = any non-slash, no * = substring). The daemon evaluates against its live page and annotates the mark: pass ⇒ '<text> [assert ✓ verified-by-clipy; <observed>]', fail ⇒ '<text> [ASSERT ✗ verified-by-clipy; expected …; observed …]' — a false claim cannot read as fact. --fail-mode warn (default) records the ✗; --fail-mode abort DISCARDS the whole session on a failed assertion (no upload) and the CLI exits non-zero. If any assertion was attempted, a leading 0ms [verification] note is prepended, reporting the provenances as SEPARATE segments: '[verification] N clipy-verified: P passed, F failed, K unverified · M driver-attested: P passed, F failed' (a segment is omitted when empty; with only clipy-verified marks the legacy 'N assertion(s): …' rendering is byte-identical). --at <sec> stamps at an absolute recording time; --ago <sec> stamps N seconds before now (mutually exclusive). Assertions/backdating need a web session (rejected on --source mac-screen). Up to 200 marks per recording.", ["--observed", "--verdict", "--assert-selector", "--assert-text", "--assert-url", "--fail-mode", "--at", "--ago", "--json"]),
      cmdDoc("chapter", "clipy chapter \"<label>\" [--json]", "Mark a BEFORE/AFTER section boundary in the active recording (stored as '=== CHAPTER: <label> ==='). The PR-review shape: demo the base branch, run `clipy chapter \"AFTER — fix applied\"`, swap branches + restart the dev server, demo the fix — one video carrying both states. Works on web + --source mac-screen sessions.", ["--json"]),
      cmdDoc("doctor", "clipy doctor [--json] [--local]", "One-shot health check: API reachability (GET /api/health, with latency), API key + whoami round-trip, Mac agent bridge (exists/parses/pid/appVersion>=" + MIN_BRIDGE_APP_VERSION + "), Playwright resolvability (and the resolved path/node_modules dir), context/proof prerequisites (yt-dlp presence/path/version, ffmpeg + ffprobe presence/version, and whether that ffmpeg has libwebp), and install mode (npx/global/local), each a pass/warn/fail with a fix hint; exits non-zero if any check fails. Read-only: it never installs anything, so a missing yt-dlp/ffmpeg reports WARN with the install command rather than silently downloading a binary. Run it first whenever an import, proof, or recording fails. With --local it checks only local mode (config, models, speech engine, capture) and makes no request to Clipy.", ["--json", "--local"]),
      cmdDoc("playwright-path", "clipy playwright-path [--json]", "Print the node_modules directory of the Playwright this CLI resolves, so your own --expose-cdp driver scripts can load the same copy: NODE_PATH=$(clipy playwright-path) node driver.js. Exits 1 (empty stdout) if Playwright is unresolvable. --json prints {path, nodeModulesDir, source}", ["--json"]),
      cmdDoc("sources", "clipy sources [--x-display :N] [--json]", "List displays + windows that --source screen can capture (the Clipy Mac app's on macOS; the X display's on Linux, where listing windows needs x11-utils) — ids feed --window/--display. --json gives each entry a `source` {kind,id,title} in the SAME shape session start/record report for the resolved capture, so a caller can compare what it picked against what the camera reports without transforming either."),
      cmdDoc(
        "setup",
        "clipy setup [claude|codex|cursor|windsurf|opencode] [--with-browser] [--no-plugins] [--json]",
        "Wire Clipy into one coding agent in a single command: sign in if needed, install the bundled skill, and register the MCP server in that agent's own config (`claude`/`codex` through their own `mcp add`; `cursor`/`windsurf`/`opencode` by merging their JSON config, never replacing other servers). Omit the agent to auto-detect from the environment — ambiguous or unknown exits 2 rather than guessing. Re-running is safe. Successful --json output is {ok:true, target, skill:{installed,path}, mcp:{method,path,changed,alreadyPresent}, authenticated:true, restartRequired:true}. Failures use {ok:false,code,error,remediation,partial}; partial.mcp.method 'manual' means the caller must run partial.mcp.command or paste partial.mcp.snippet before setup is complete. The MCP server is read at agent startup, so the calling session will not see the tools until it restarts. --with-browser additionally provisions Chrome for Clipy, the agent-owned automation browser (see chrome): on macOS it installs the launcher app once, then it starts the instance. Its outcome is reported under a `browser` key ({ok, chrome:{appInstalled, appPath?, running, error?}}) and a browser failure never fails core setup. For claude, setup also adds the Clipy plugin marketplace (clipy-recorder/clipy) and installs its plugins at user scope (/record: record the screen and hand the AREC to Claude; /watch: watch a video; clipy-record: a Record button above the prompt) through Claude Code's own `claude plugin` commands; --no-plugins skips this. Its outcome is reported under a `plugins` key ({ok, marketplace:{added,error?}, plugins:[{name,installed,alreadyInstalled,error?}], command?}), `command` being what to run by hand, and a plugin failure never fails core setup.",
        ["--with-browser", "--no-plugins", "--json"],
      ),
      cmdDoc("agents", "clipy agents <status|install|uninstall> <claude|codex|cursor|windsurf|opencode>", "Skill file only — does NOT register MCP. `clipy setup` is the one-command form; install triggers a browser login first when no key is configured (interactive terminals only)"),
      cmdDoc(
        "chrome",
        "clipy chrome <setup|start|stop|status|install-app> [--port <n>] [--foreground] [--json]",
        "setup (one time, for --source chrome-extension): starts Chrome for Clipy, opens the Clipy extension's Web Store page and then clipy.online in that window, and waits up to 15 minutes until the extension reports it is installed and signed in; returns {ok:true, extension:{version,email}, chrome} and is a quick check on a ready machine. The two steps it waits for are the user's: an agent relays them and never performs them. Chrome for Clipy also launches with --allowlisted-extension-id (CLIPY_EXTENSION_ID overrides the store id), and an instance found running without the current flags is relaunched. Launch and manage 'Chrome for Clipy', a dedicated persistent automation browser: its own profile (sign in once, identity persists across launches), CDP on --port (default 9333) for any driver, --auto-select-tab-capture-source-by-title so a page's getDisplayMedia captures the tab whose title starts with the 'clipy-rec' marker without any picker or gesture UI, and background-throttling disabled so hidden tabs keep rendering. start is idempotent (re-reports the running instance) and, on macOS, launches in the background without taking focus from the app the user is in (--foreground brings the window forward, e.g. to sign in; setup always does); status returns {running,pid,port,cdpUrl,cdpReady,profileDir,appInstalled,captureTitleMarker}; install-app writes a named 'Chrome for Clipy.app' launcher into ~/Applications (macOS only). Drivers attach over raw CDP; no extension is needed.",
        ["--port", "--foreground", "--json"],
      ),
      cmdDoc(
        "record --local",
        "clipy record --local [--max sec] [--mic] [--virtual-display] [--display <id>|--window <id>] [--url <u>] [--source screen] [--note '12: text']… [--title t] [--out dir] [--json]",
        "Local mode: no Clipy account and nothing uploaded. The capture is the same as without --local (with --url the headless browser capture, silent; with --source screen on Linux the X11 recorder, timed by --for or --max; with --source screen or mac-screen on macOS, the Mac app records through its agent bridge for --for or --max seconds (default 15, cap 1740; Ctrl-C stops early and keeps the take): Clipy Local, the open-source local edition, when it is running, otherwise the official Clipy app when it can keep a take on this computer (bridge protocol 4; an older official app is never used, since it would upload), and a clear message when neither can; --window and --display name a window or display that app can see; --out and --force do not apply because the app keeps each take in its own folder); with no --url and no --source, or --source screen on Windows, the CLI's local screen recorder (ffmpeg) runs until Enter, Ctrl-C, SIGTERM, SIGHUP or --max (with no --max and stdin not a terminal, also until stdin closes, with a warning), with the microphone only on --mic. The config file, model provider, ffmpeg and --out are checked before recording starts; a later failure keeps the capture and prints where. Then, on this machine: transcription (the configured engine; skipped when the capture has no audio track), key moments (rules for highlights, drawings, clicks and pointer rests, plus spoken references when a model provider is configured), one frame per moment, and an AREC 1.4 folder: recording.mp4, transcript.json, moments.json, frames/, recording.arec. Notes become narration in the transcript and a key moment each. Default folder ~/clipy/recordings/<YYYY-MM-DD-HHMMSS>/ (mode 0700), or --out; an --out that holds files is refused (exit 2) unless --force, which replaces the previous take's files there. The last stdout line is the absolute recording.arec path; --json prints {ok:true, local:true, arec, dir, video, durationMs, moments, frames, planner, transcript:{engine,segments}, warnings}; a failure prints {ok:false, local:true, error, keptVideo?}. A Mac app take prints {ok, local:true, app:\"Clipy Local\" or \"Clipy\", arec, arecPath, dir, out, video, status (ready, failed, or the stage still running when the 300 s processing wait ran out, with timedOut:true), message, recordingId, sizeBytes, autoStopped, captureMode:\"mac-screen\", source, audio}; status failed exits 1 and still prints the Partial AREC path. Data boundary: with no provider (or Ollama/LM Studio) and on-device transcription, nothing leaves the machine; with a model provider, the transcript text, click labels and a bounded sample of pointer and key events go to it; with a transcription key, the audio goes to that provider. A Mac take through the official Clipy app sends the transcript text, click labels, a bounded sample of pointer and key events and the capture size to Clipy to pick the key moments (Clipy Local sends nothing). The video and screenshots never leave the machine. Share later with `clipy upload <dir>/recording.mp4` (needs an account; watching needs no signup).",
        ["--local", "--max", "--for", "--mic", "--virtual-display", "--display", "--window", "--url", "--source", "--note", "--title", "--description", "--type", "--expected", "--width", "--height", "--out", "--force", "--json"],
      ),
      cmdDoc(
        "session start --local",
        "clipy session start [--url <u>] [--source web|screen|chrome-for-clipy] --local [--out dir] [--force] [--max sec] [--json]",
        "Same lifecycle as session start (mark, chapter, stop, abort, run), but `session stop` builds the AREC on this machine instead of uploading; marks become narration and key moments. Works for headless web, --source screen on Linux, chrome-for-clipy, and --source screen or mac-screen on macOS, which drives the Mac app through its agent bridge (Clipy Local when it is running, with no sign-in; otherwise the official Clipy app when it can keep a take on this computer, signed in): marks and chapters become narration in its transcript and a key moment each, start --json returns {state, local:true, app:\"Clipy Local\" or \"Clipy\", recordingId, arec, out, source, audio}, and stop waits up to 300 s for the app to finish processing and prints the Mac app result described under record --local (--out and --force do not apply). Refused for chrome-extension. Otherwise start checks the config, model provider and ffmpeg, and claims the output folder, so two sessions never share one. start --json adds {local:true, out}; stop prints the same result as record --local. `session stop --local` and `session status --local` exit 2 on a session started without --local (it would upload; discard it with session abort).",
        ["--local", "--out", "--force", "--url", "--source", "--max", "--json"],
      ),
      cmdDoc(
        "proof --local",
        "clipy proof (--frame <img>… [--caption t]… | --video <file>) --local [--out dir] [--force] [--json]",
        "Builds the proof video as usual and then the local AREC instead of uploading. Each frame (and its caption) becomes narration and a key moment framed mid-hold; --note values become narration. --for is refused (it links to a hosted recording).",
        ["--local", "--frame", "--caption", "--video", "--hold", "--note", "--title", "--out", "--force", "--json"],
      ),
      cmdDoc(
        "context import --local",
        "clipy context import <file|url> --local [--transcript <vtt|srt|json>] [--out dir] [--force] [--title t] [--json]",
        "A local video file: transcribes it on this machine (or with the configured key) unless --transcript is given, picks moments, extracts frames and writes the full local AREC folder; --language, --tag, --folder and --no-frames do not apply to a file and are refused. YouTube and Loom URLs with --local keep the usual transcript-only bundle in --out (fetched on this machine, nothing sent to Clipy); --sync is refused with --local.",
        ["--local", "--transcript", "--out", "--force", "--title", "--json"],
      ),
      cmdDoc(
        "local setup",
        "clipy local setup [--model-provider openrouter|openai|gemini|groq|ollama|lmstudio|custom|none] [--model-key -] [--model m] [--base-url u] [--transcribe local-english|local-multilingual|openai|groq|deepgram|assemblyai|elevenlabs|gemini|revai|none] [--transcribe-key -] [--json]",
        "Saves local mode's settings (config file mode 0600; keys are never printed). The model provider reads the transcript to pick spoken references; no provider means rules only. Transcription defaults to the on-device english-fast model. Keys: prefer the CLIPY_MODEL_API_KEY and CLIPY_TRANSCRIBE_API_KEY env vars; `--model-key -` or `--transcribe-key -` reads the key from stdin (one line). A literal key still works but can stay in shell history and the process list, and a note says so. Env vars override the file: CLIPY_MODEL_PROVIDER, CLIPY_MODEL_BASE_URL, CLIPY_MODEL_API_KEY, CLIPY_MODEL, CLIPY_TRANSCRIBE, CLIPY_TRANSCRIBE_API_KEY, CLIPY_TRANSCRIBE_MODEL, CLIPY_TRANSCRIBE_BASE_URL, CLIPY_LOCAL_CONFIG.",
        ["--model-provider", "--model-key", "--model", "--base-url", "--transcribe", "--transcribe-key", "--json"],
      ),
      cmdDoc("local status", "clipy local status [--json]", "Local mode at a glance: config file path, moment selection, transcription, which speech models are installed, whether the speech engine is installed, and whether screen capture is ready. Never fails.", ["--json"]),
      cmdDoc(
        "models",
        "clipy models list | clipy models download <english-fast|multilingual> [--json]",
        "On-device speech models for local transcription: english-fast (NVIDIA Parakeet TDT-CTC 110M, CC-BY-4.0, about 104 MB) and multilingual (OpenAI Whisper base, MIT, about 161 MB), both run with sherpa-onnx (Apache-2.0). list shows each model's licence (--json: license, attribution). Downloaded only on request, checksum-verified, into the platform cache folder; Ctrl-C or SIGTERM cancels a download and removes the partial files. They run with the speech engine (clipy speech install); after a download it is offered, and installed with --yes.",
        ["--json"],
      ),
      cmdDoc(
        "speech",
        "clipy speech status | clipy speech install [--json]",
        "The on-device speech engine (sherpa-onnx-node 2.0.1, about 35 MB from npm) that runs the speech models. It is not installed with the CLI. The first local take that needs on-device transcription asks before downloading it into a Clipy folder in the user cache; with no terminal (agents, CI, --json) that take stops before recording with code speech_engine_required. Accept up front with clipy speech install, --yes on the take, or CLIPY_INSTALL_SPEECH_ENGINE=1. CLIPY_SPEECH_ENGINE_DIR moves the folder.",
        ["--json"],
      ),
      cmdDoc("sources --local", "clipy sources --local [--source mac-screen] [--json]", "Screens and windows the local recorder (record --local) can capture, with ids for --display/--window. With --source mac-screen (or screen on macOS), the displays and windows Clipy Local can capture instead, in the same shape as clipy sources: the ids --window/--display take with --source mac-screen --local.", ["--local", "--source", "--json"]),
      cmdDoc("guide", "clipy guide --json", "This manifest"),
      cmdDoc("mcp", "clipy mcp", "Run the Clipy MCP server (wraps npx -y @clipy/mcp)"),
    ],
    notes: [
      "Read commands accept a bare public id or the full https://clipy.online/video/<id> URL.",
      "login opens a browser to approve this device (loopback redirect to 127.0.0.1); use --key/--paste or a piped key on headless boxes.",
      "proof/record/session/mark/transcript --replace are write commands; they need a key with the 'ingest' permission.",
      "Tool-neutral proof: use `clipy proof --frame ...` when the agent's existing tool can save screenshots, or `clipy proof --video ...` when it can export WebM/MP4. This never requires installing Playwright, OBU, Browser Use, or another browser driver. Frame mode needs ffmpeg only to encode the supplied images; video mode uploads without re-encoding. Captions/notes are driver-attested narration and must describe literal observed values rather than claim Clipy independently verified them. For a pull request, add --check/--verdict per claim (or --before/--after pairs for a UI change) with --pr-markdown and paste the printed Markdown into the PR description or a PR comment.",
      "Headless captures have no audio: --note flags and session marks become the transcript, labeled agent-narration.",
      "--note is absolute ('12: text') or pass-scoped ('pass2: text' / 'pass2@5: text'); pass-scoped notes anchor to the real start of a --viewports pass, so they don't drift when load time shifts the pass boundaries. A malformed pass note (e.g. 'pass2 text' with no colon) is a usage error, not silently demoted.",
      "--type declares what a recording IS (bug_report/feature_request/product_demo/walkthrough_tutorial/feedback_review/discussion_talk/other, plus short aliases) so the AI summary doesn't misread a demo as a bug report. Applied on web today; --source mac-screen support is pending a Clipy app update.",
      "REAL SCREEN ON LINUX: --source screen records the X display with ffmpeg (x11grab), no Clipy app needed. A --window is that window's own pixels: under a compositor (GNOME, KDE, picom, xcompmgr) a covered window still records in full and nothing on top of it appears; without one the covered part is black. On an ffmpeg older than 5.1 a window is recorded as the screen area it covers instead, so anything on top of it shows; --json reports which as windowCapture (\"window\" or \"area\"). A resize starts a new segment that is fitted into the first frame, a closed window ends and uploads the take, and every such event lands as an [auto] mark. --virtual-display gives the agent its own private X display (Xvfb), which never touches the user's screen, cursor or keyboard; use `clipy session run --source screen --virtual-display -- <cmd>` so the command gets DISPLAY. Wayland sessions refuse the real screen (it needs the desktop's consent dialog): use --virtual-display or --x-display. Linux screen recordings are silent. Windows: the Clipy Windows app records the real screen for agents with --source screen (or --source mac-screen; with --local, use --source mac-screen). A --window there is the screen area the window covers (windowCapture \"area\"), so keep it in front.",
      "AUDIO on --source mac-screen: agent screen recordings do NOT capture the microphone by default (system audio ON, mic OFF). An agent recording on your behalf is not the same consent as a human clicking Record — nobody asked for the room, or whatever call you are on, to be captured — and agent narration rides on marks, not speech. Opt in with --mic; opt out of system audio with --no-system-audio. Both are --source mac-screen only: headless web captures are silent, so passing them on the web path is a usage error (exit 2). The resolved config is printed (`audio: system on, mic off`) and returned as a sibling `audio` {includeSystemAudio, includeMic} in --json — sibling, not inside `source`, because audio is a property of the capture, not of the surface. IMPORTANT: the CLI reports the config the APP echoed back, and if the app does not echo one (a desktop build predating agent audio control) it WARNS that the app is using its own defaults and the microphone may be recording — update the Clipy app to make the setting take effect.",
      "CONFIRM THE CAMERA on --source mac-screen. `session start` and `record` print the surface they resolved, read LIVE from the app at start time — `recording window: \"<title>\" (id 157)` — and `session start --json` / `record --json` carry it as `source: {kind, id, title}`, the SAME shape each entry's `source` takes in `clipy sources --json`, so a caller can compare its pick against the camera with a direct object comparison. Check it and abort on mismatch: driver-attested marks prove what the DRIVER observed and say nothing about what the camera saw, so driving a background tab of the recorded window yields a truthful 'N passed' tally over footage of something else — worse than no evidence, because the tally vouches for the wrong footage. Clipy will NEVER activate or foreground a window/tab: it cannot know which tab/page/simulator you mean (on mac-screen it may not be recording a browser at all), so focusing the right surface is the caller's job, done before session start. The reported title is fixed at START time. The recording is that window's own pixels: it follows the window if it moves, and windows on top of it are not filmed.",
      "Clipy is a RECORDER, not a driver. When you drive the browser yourself (the usual agent case), the primary path is: record the real app (--source mac-screen --window '<app>', or your own driven browser) and attach evidence with driver-attested marks — `clipy mark \"<claim>\" --observed \"<values you read>\" --verdict pass|fail` — plus `clipy chapter` for before/after. Clipy holds the ledger; it does not drive. The owned-browser auth flags (--storage-state/--user-data-dir/--profile-directory/--cookie/--local-storage/--init-script) are the AGENTLESS/CI fallback for when nothing is driving and Clipy needs its own logged-in context. Provenance is never pooled: driver-attested marks render '[≈ ASSERT driver-attested; observed=…]' / '[≈ FAILED …]' (hedge glyph) and clipy-evaluated ones '[assert ✓ verified-by-clipy; …]' / '[ASSERT ✗ verified-by-clipy; …]' (✓/✗ are reserved for what Clipy itself checked), and the [verification] note counts them in separate segments. The honesty rule: driver-attested means Clipy vouches the agent SAID it, not that Clipy verified it.",
      "Assertion marks are the differentiator: assert what you claim. `clipy mark \"X\" --assert-selector '.status' --assert-text Active` records X only alongside the live-page truth — the daemon runs the check against its Playwright page and annotates the mark ✓/✗ with what it actually observed, so a false claim cannot pass as fact in the transcript. --fail-mode abort turns a failed assertion into a discarded session (nothing uploaded, non-zero exit). Assertions need a web session and the daemon's control endpoint (started by clipy 0.6+); they are rejected on --source mac-screen.",
      "A mark is NEVER dropped, and a late verdict never rewrites it. If the daemon can't be reached to evaluate an assertion (its event loop briefly starved during a dev-server recompile), `clipy mark` records the narration anyway tagged '[ASSERT ⚠ clipy could not evaluate — <reason>]', prints a loud ⚠, and exits 0 — an unverified claim is flagged, never promoted to a ✓. The tally's third bucket counts these: '[verification] N assertion(s): P passed, F failed, K unverified' (the ', K unverified' clause is omitted when K=0). That ⚠ is the MARK OF RECORD: if the daemon was only slow and evaluates the same claim later, that verdict judged a LATER page state, so it does NOT overwrite the ⚠ — it's recorded as a separate '[late check of \"…\" — evaluated Ns after the claim: …]' note at its own time and counts toward none of P/F/K. Plain non-asserted marks the daemon later processes are just deduped (exactly once).",
      "clipy chapter \"<label>\" splits one recording into BEFORE/AFTER sections for PR-review-style demos: record the base branch, `clipy chapter \"AFTER — fix applied\"`, swap branches + restart, record the fix. One video carries both states.",
      "clipy session run [start flags] -- <command…> is the crash-safe wrapper: it starts a session, runs your driver command with inherited stdio (env CLIPY_SESSION=1, plus CLIPY_CDP_URL when --expose-cdp), and guarantees cleanup — exit 0 uploads, any non-zero exit or signal discards and propagates the code. Use it so a crashing driver never records dead air to the max ceiling.",
      "clipy mark --at <sec> stamps at an absolute recording time; --ago <sec> stamps N seconds before now — a `clipy mark` spawn lands ~100-300ms late, so backdate to align a mark with the state it describes. Backdating an ASSERTED mark: it lands at the backdated time but the assertion judges the LIVE page, so if the verdict was observed >2s from the backdated position the text gains '(assertion observed Ns after this backdated mark — the verdict describes the page at observation time)' and --json carries a signed assert.driftSec; live-clock asserted marks and backdated plain marks are unaffected. When driving over --expose-cdp, call window.__clipyMark(text, opts?) / window.__clipyChapter(label) IN-PAGE (page.evaluate) to emit marks/chapters with zero spawn latency, evaluated daemon-side with the page in hand. __clipyMark's opts {assertSelector, assertText, assertUrl, failMode} run the SAME assertions as the CLI flags (assertText requires assertSelector or the call rejects; failMode 'abort' discards the session); it returns the annotated {tMs, text, assert}. While CDP is exposed the page's own scripts can call these too (within the existing --expose-cdp trust model).",
      "session --expose-cdp (web, opt-in) publishes a CDP endpoint (cdpHttpUrl) in `session start`/`session status` output and the 0600 session state file; connect with playwright.connectOverCDP() to drive the recorded page. Off by default (any local process could attach); CLIPY_DISABLE_CDP=1 forces it off.",
      "Driving an --expose-cdp session: connect with playwright.connectOverCDP(cdpHttpUrl); the recorded page is browser.contexts()[0].pages()[0] (a fresh context/page you open is NOT captured); page.viewportSize() is null over a CDP attach; resize with a CDP session's Emulation.setDeviceMetricsOverride, not setViewportSize. Your own driver script resolves Playwright from its own cwd — run it as NODE_PATH=$(clipy playwright-path) node driver.js if require('playwright') can't find it.",
      "Auth for headless web capture (record + session start): --storage-state <playwright storageState JSON> is passed straight to Playwright's newContext; --cookie / --local-storage / --init-script are applied to the context BEFORE the first navigation, so a logged-in SPA's route guard sees the state on first paint (seeding it after navigating loses that race). --cookie without a Domain is url-scoped to the target; with a Domain it is domain-scoped. --local-storage pairs are origin-guarded to the target. All four are web-only and are rejected on --source mac-screen, which records the real, already-signed-in screen. The storage-state file may hold live credentials; the CLI never prints its contents and the session state file that carries these specs is chmod 0600.",
      "Recording a real Chrome profile: --user-data-dir is the user-data ROOT (the dir with 'Local State'), NOT a profile subdir — pointing it at a 'Default'/'Profile N' dir is refused (Chromium would mint a blank logged-out Default inside your real profile), with a hint to pass the parent + --profile-directory. --profile-directory '<name>' selects a named profile: Playwright's launchPersistentContext IGNORES an in-place --profile-directory switch (verified: it's stripped and Default always loads), so Clipy COPIES <root>/<name> into a temp 0700 scratch root's Default/ (+ the root's 'Local State'; skipping Singleton-locks and Cache/Code Cache/GPUCache/Service Worker CacheStorage), launches the copy, and deletes it after upload. The copy is disclosed loudly on stderr (never silent — that's the whole point), the real profile is never opened or written, a running Chrome only draws a warning (in-use DBs may copy inconsistently), and a stranded copy from a SIGKILL is swept after 24h at the next record/session start.",
      "clipy record gates its capture clock on the first non-blank frame (up to a 10s cap, then starts anyway) so notes aren't anchored to a still-compiling t=0.",
      "Run `clipy doctor` first when record/session or --source mac-screen fails — it names the exact missing piece (key, bridge socket/handshake/version, Playwright, install mode).",
      "Public recordings have a canonical unauthenticated AREC document at https://clipy.online/video/<id>.arec; .md remains a byte-identical compatibility alias.",
      "READING AN IMPORT WITHOUT DROWNING IN IT. Imported videos are often an hour or more, so read in widening passes rather than pulling the whole document. (1) Metadata + classification first — `clipy context read` opens with the self-describing header (source, duration, video type, whether the words stand alone, and the timestamps the classifier flagged as blind); over MCP `get_context_document` returns exactly that WITHOUT the transcript, the cheapest possible orientation. (2) Then the targeted span — the document is sectioned in [MM:SS] blocks and MCP `read_context_document` takes startMs/endMs, returning only overlapping sections (and reporting how many it withheld), so a two-hour video costs two minutes of context. (3) Frames LAST, and only at the timestamps the classifier said the transcript cannot carry. Whole-document reads are for short videos (~under 10 minutes) or when you genuinely need every word.",
      "FAILURE RECOVERY. Under --json every command's error is a stable-code envelope {ok:false, error:{code,message,hint}} — see errorCodes for the full table with per-code remediation. The three an agent actually hits: auth_required (401) ⇒ run `clipy login` and WAIT for the user to approve in the browser it opens, saying out loud that you are waiting (a silently blocking agent looks hung); quota_exceeded (429) ⇒ report the limit to the user and STOP, never retry-loop; ytdlp_download_403 ⇒ the CLI already retried internally, so treat the import as done-but-incomplete, tell the user frames are pending, and move on with the transcript. When you cannot tell which state you are in, run `clipy doctor --json` — it reports yt-dlp, ffmpeg, auth, and API reachability in one call.",
      "PARTIAL SUCCESS IS SUCCESS. A context import whose transcript synced while frames failed produces a real, readable document. Complete it by re-running the SAME import command on the SAME source (imports are idempotent and resolve to the same document); never re-import from scratch and never delete the partial first — see partialSuccess.",
    ],
  });
}

/** transcript --replace: PUT agent-authored transcript content. */
async function cmdTranscriptReplace(
  ctx: Ctx,
  id: string,
  file: string,
  revision: string,
): Promise<void> {
  if (!/^[a-f0-9]{64}$/.test(revision)) {
    die("--revision must be the 64-character revision returned by `clipy transcript <id> --json`", 2);
  }
  const pid = encodeURIComponent(normalizeId(id, ctx));
  let raw: string;
  if (file === "-") {
    raw = readFileSync(0, "utf8");
  } else {
    raw = readFileSync(resolve(file), "utf8");
  }
  let payload: Json;
  try {
    payload = JSON.parse(raw) as Json;
  } catch {
    die("replace file must be JSON: {segments:[{start,end,text}...]} or {plaintext:\"...\"}", 2);
  }
  const key = requireKey(ctx);
  const res = await fetch(`${ctx.apiUrl}/api/v1/recordings/${pid}/transcript`, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
      "User-Agent": `clipy-cli/${VERSION}`,
    },
    body: JSON.stringify({ ...payload, expectedRevision: revision }),
  });
  const text = await res.text();
  let body: Json = {};
  try {
    body = text ? (JSON.parse(text) as Json) : {};
  } catch {
    body = { raw: text };
  }
  if (!res.ok) {
    const msg = (typeof body.error === "string" && body.error) || `Clipy API error ${res.status}`;
    if (res.status === 403) {
      die(`${msg}\nYour API key needs the "ingest" permission (clipy.online/settings/api-keys).`);
    }
    die(msg);
  }
  printJson(body);
}

// ---------------------------------------------------------------------------
// Entry
// ---------------------------------------------------------------------------

/** Parse a --at/--ago seconds value (fractional allowed, must be ≥ 0). */
function parseSeconds(v: string, flag: string): number {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) die(`${flag} must be a non-negative number of seconds`, 2);
  return n;
}

async function main(): Promise<void> {
  // Split on the first `--` ourselves so `session run … -- <cmd> [--child-flags]`
  // never feeds the child's own flags to parseArgs (strict:false would otherwise
  // fold them into `values`). Everything after `--` is the child command verbatim;
  // for every other command childArgv is simply unused.
  const rawArgv = process.argv.slice(2);
  const ddIndex = rawArgv.indexOf("--");
  const childArgv = ddIndex >= 0 ? rawArgv.slice(ddIndex + 1) : [];
  const parseArgv = ddIndex >= 0 ? rawArgv.slice(0, ddIndex) : rawArgv;

  const { values, positionals } = parseArgs({
    args: parseArgv,
    allowPositionals: true,
    strict: false,
    options: {
      json: { type: "boolean", default: false },
      key: { type: "string" },
      paste: { type: "boolean", default: false },
      "no-browser": { type: "boolean", default: false },
      "with-browser": { type: "boolean", default: false },
      "no-plugins": { type: "boolean", default: false },
      port: { type: "string" },
      foreground: { type: "boolean", default: false },
      "api-url": { type: "string" },
      status: { type: "string" },
      page: { type: "string" },
      n: { type: "string", short: "n" },
      limit: { type: "string" },
      output: { type: "string", short: "o" },
      srt: { type: "boolean", default: false },
      "marks-only": { type: "boolean", default: false },
      mic: { type: "boolean", default: false },
      "no-system-audio": { type: "boolean", default: false },
      "tab-audio": { type: "boolean", default: false },
      diagnostics: { type: "string" },
      "network-detail": { type: "boolean", default: false },
      vtt: { type: "boolean", default: false },
      for: { type: "string" },
      timeout: { type: "string" },
      url: { type: "string" },
      // recheck
      out: { type: "string" },
      plan: { type: "boolean", default: false },
      "no-upload": { type: "boolean", default: false },
      "settle-ms": { type: "string" },
      "nav-timeout-ms": { type: "string" },
      "max-steps": { type: "string" },
      "fail-on-divergence": { type: "boolean", default: false },
      "allow-destructive": { type: "boolean", default: false },
      name: { type: "string" },
      title: { type: "string" },
      description: { type: "string" },
      note: { type: "string", multiple: true },
      frame: { type: "string", multiple: true },
      caption: { type: "string", multiple: true },
      video: { type: "string" },
      hold: { type: "string" },
      // proof PR evidence: claims with verdicts, and before/after pairs.
      // --verdict, --observed and --after are repeatable for proof; the
      // single-value commands (mark, diagnostics) read the last one.
      check: { type: "string", multiple: true },
      before: { type: "string", multiple: true },
      label: { type: "string", multiple: true },
      "pr-markdown": { type: "boolean", default: false },
      "allow-size-mismatch": { type: "boolean", default: false },
      viewports: { type: "string" },
      max: { type: "string" },
      replace: { type: "string" },
      revision: { type: "string" },
      transcript: { type: "string" },
      language: { type: "string" },
      folder: { type: "string" },
      tag: { type: "string", multiple: true },
      kind: { type: "string", multiple: true },
      sync: { type: "boolean", default: false },
      // Opt out of Phase 2: sync and take the server's verdict, but never
      // download media or write frames.
      "no-frames": { type: "boolean", default: false },
      // context import: frames at times the user picks, and whole playlists.
      "frame-at": { type: "string", multiple: true },
      playlist: { type: "boolean", default: false },
      source: { type: "string" },
      window: { type: "string" },
      display: { type: "string" },
      "x-display": { type: "string" },
      "virtual-display": { type: "boolean", default: false },
      // meet join
      platform: { type: "string" },
      "lobby-timeout": { type: "string" },
      "alone-timeout": { type: "string" },
      "profile-dir": { type: "string" },
      chrome: { type: "string" },
      type: { type: "string" },
      "assert-selector": { type: "string" },
      "assert-text": { type: "string" },
      "assert-url": { type: "string" },
      "fail-mode": { type: "string" },
      observed: { type: "string", multiple: true },
      verdict: { type: "string", multiple: true },
      at: { type: "string" },
      ago: { type: "string" },
      "expose-cdp": { type: "boolean", default: false },
      "storage-state": { type: "string" },
      "user-data-dir": { type: "string" },
      "profile-directory": { type: "string" },
      "init-script": { type: "string" },
      cookie: { type: "string", multiple: true },
      "local-storage": { type: "string", multiple: true },
      width: { type: "string" },
      height: { type: "string" },
      wait: { type: "boolean", default: false },
      // Library management + bug evidence (library.ts).
      yes: { type: "boolean", default: false },
      "allow-delete": { type: "boolean", default: false },
      "clear-description": { type: "boolean", default: false },
      // What the recorder expected to happen (issue #741). Optional; shown to
      // agents as "Expected result" in the recording's AREC.
      expected: { type: "string" },
      "clear-expected": { type: "boolean", default: false },
      access: { type: "string" },
      create: { type: "string" },
      untag: { type: "string", multiple: true },
      "no-folder": { type: "boolean", default: false },
      "reply-to": { type: "string" },
      range: { type: "string" },
      console: { type: "boolean", default: false },
      network: { type: "boolean", default: false },
      errors: { type: "boolean", default: false },
      levels: { type: "string" },
      method: { type: "string" },
      host: { type: "string" },
      bodies: { type: "string" },
      after: { type: "string", multiple: true },
      types: { type: "string" },
      "from-ms": { type: "string" },
      "to-ms": { type: "string" },
      cursor: { type: "string" },
      version: { type: "boolean", short: "v", default: false },
      help: { type: "boolean", short: "h", default: false },
      // Local mode: build the AREC on this machine, upload nothing.
      local: { type: "boolean", default: false },
      force: { type: "boolean", default: false },
      "model-provider": { type: "string" },
      "model-key": { type: "string" },
      model: { type: "string" },
      "base-url": { type: "string" },
      transcribe: { type: "string" },
      "transcribe-key": { type: "string" },
    },
  });
  const expectedResult = (values.expected as string | undefined)?.trim() || undefined;

  if (values.version) {
    process.stdout.write(`${VERSION}\n`);
    return;
  }

  const cfg = readConfig();
  const ctx: Ctx = {
    apiUrl: (
      (values["api-url"] as string | undefined) ||
      process.env.CLIPY_API_URL ||
      cfg.apiUrl ||
      "https://clipy.online"
    ).replace(/\/+$/, ""),
    apiKey: (values.key as string | undefined) || process.env.CLIPY_API_KEY || cfg.apiKey || null,
  };

  const [command, ...rest] = positionals;
  localAssumeYes = values.yes === true;

  if (!command || values.help || command === "help") {
    process.stdout.write(HELP);
    if (!command && !values.help) process.exitCode = 2;
    return;
  }

  // --local promises that nothing is uploaded, so a command that cannot keep
  // that promise refuses the flag instead of quietly ignoring it.
  if (values.local) {
    const localCapable =
      ["record", "session", "proof", "sources", "local", "models", "speech", "mark", "chapter", "guide", "doctor"].includes(command) ||
      (command === "context" && rest[0] === "import");
    if (!localCapable) {
      die(`--local does not apply to \`clipy ${command}${command === "context" && rest[0] ? ` ${rest[0]}` : ""}\`. It works with record, session, proof, context import and sources.`, 2);
    }
  }

  const json = Boolean(values.json);
  const stringList = (v: unknown): string[] =>
    (Array.isArray(v) ? v : v == null ? [] : [v]).map((item) => String(item).trim());
  const num = (v: unknown, dflt: number): number => {
    const n = parseInt(String(v ?? ""), 10);
    return Number.isFinite(n) && n > 0 ? n : dflt;
  };

  // Auth-capture flags seed a logged-in session into headless web capture; they
  // don't apply to --source mac-screen (which records the real, already-signed-in
  // screen). Resolve the file paths to absolute so the detached daemon — spawned
  // without an explicit cwd — reads the same files the parent validated.
  const authFlagsPresent = Boolean(
    values["storage-state"] ||
      values["user-data-dir"] ||
      values["profile-directory"] ||
      values["init-script"] ||
      (values.cookie as string[] | undefined)?.length ||
      (values["local-storage"] as string[] | undefined)?.length,
  );
  const authCapture = (): AuthCapture => ({
    storageStatePath: values["storage-state"] ? resolve(String(values["storage-state"])) : undefined,
    initScriptPath: values["init-script"] ? resolve(String(values["init-script"])) : undefined,
    cookieSpecs: (values.cookie as string[] | undefined) ?? [],
    localStorageSpecs: (values["local-storage"] as string[] | undefined) ?? [],
  });
  // --user-data-dir launches a persistent profile context (web only). Resolved to
  // absolute so the detached daemon (no explicit cwd) opens the same dir. It's
  // mutually exclusive with --storage-state — die(2) when both are set.
  const userDataDir = (): string | undefined => {
    if (!values["user-data-dir"]) return undefined;
    if (values["storage-state"]) {
      die("--user-data-dir and --storage-state are mutually exclusive — a persistent profile already carries its own storage; pick one", 2);
    }
    return resolve(String(values["user-data-dir"]));
  };
  // --profile-directory names a profile subdir inside --user-data-dir; only
  // meaningful WITH it (Clipy copies that subdir into a scratch root's Default).
  const profileDirectory = (): string | undefined => {
    const pd = (values["profile-directory"] as string | undefined)?.trim();
    if (!pd) return undefined;
    if (!values["user-data-dir"]) {
      die("--profile-directory names a profile inside --user-data-dir — pass --user-data-dir <chrome user-data root> too", 2);
    }
    return pd;
  };
  // Audio applies only to real-screen capture. Headless Playwright captures are
  // SILENT, so accepting these there would imply audio we cannot record.
  const audioFlagsPresent = Boolean(values.mic || values["no-system-audio"]);
  const audioChoice = (): AudioChoice => ({
    includeSystemAudio: !values["no-system-audio"],
    includeMic: Boolean(values.mic),
  });
  // Browser evidence for sessions Clipy drives. `errors` (the default) keeps
  // console warnings/errors, uncaught errors and failed requests; `all` keeps
  // every console message and request; `off` records none.
  const diagnosticsLevel = (): DiagnosticsLevel => {
    const raw = values.diagnostics as string | undefined;
    if (raw === undefined) return "errors";
    if (raw === "off" || raw === "errors" || raw === "all") return raw;
    die(`--diagnostics must be off, errors or all (got "${raw}")`, 2);
  };
  const webAudioGuard =
    "--mic/--no-system-audio apply to --source mac-screen only — headless web captures record no audio at all, so there is nothing to turn on or off";
  const linuxAudioGuard =
    "--mic/--no-system-audio: Linux screen recordings are silent for now (narrate with clipy mark); drop the audio flag";
  const macAuthGuard = "auth state (--storage-state/--user-data-dir/--cookie/--local-storage/--init-script) applies to headless web capture — --source mac-screen records the real, already-logged-in screen";

  // Usage errors for the library commands honour --json like their API
  // errors do: one {ok:false, code:"usage_error", …} object on stdout.
  const usageFail: (message: string, exitCode?: number) => never = (message) =>
    failure({ json, die }, "usage_error", message, "Fix the arguments; `clipy guide --json` lists every command's flags.", 2);

  switch (command) {
    case "login":
      await cmdLogin(ctx, {
        key: values.key as string | undefined,
        paste: Boolean(values.paste),
        noBrowser: Boolean(values["no-browser"]),
        allowDelete: Boolean(values["allow-delete"]),
      });
      return;
    case "logout":
      cmdLogout();
      return;
    case "whoami":
      await cmdWhoami(ctx);
      return;
    case "list":
      await cmdList(ctx, {
        n: num(values.n ?? values.limit, 20),
        page: num(values.page, 1),
        status: values.status as string | undefined,
        json,
      });
      return;
    case "search": {
      const q = rest.join(" ").trim();
      if (!q) die("usage: clipy search <query>", 2);
      await cmdList(ctx, { q, n: num(values.n ?? values.limit, 20), page: num(values.page, 1), status: values.status as string | undefined, json });
      return;
    }
    case "memory": {
      if (rest[0] !== "search") die("usage: clipy memory search <query> [--kind recording|context] [--limit N] [--json]", 2);
      const query = rest.slice(1).join(" ").trim();
      if (!query) die("usage: clipy memory search <query> [--kind recording|context] [--limit N] [--json]", 2);
      await cmdMemorySearch(ctx, {
        query,
        kinds: (values.kind as string[] | undefined) ?? [],
        limit: num(values.limit ?? values.n, 20),
        json,
      });
      return;
    }
    case "show":
      if (!rest[0]) die("usage: clipy show <id|url>", 2);
      await cmdShow(ctx, rest[0], json);
      return;
    case "transcript": {
      if (!rest[0]) die("usage: clipy transcript <id|url> [--srt|--vtt|--json] | --replace <file.json|-> --revision <sha256>", 2);
      if (values.replace) {
        if (!values.revision) {
          die("--revision is required with --replace; read the current transcript with --json first", 2);
        }
        await cmdTranscriptReplace(
          ctx,
          rest[0],
          String(values.replace),
          String(values.revision),
        );
        return;
      }
      const fmt = json ? "json" : values.srt ? "srt" : values.vtt ? "vtt" : "text";
      await cmdTranscript(ctx, rest[0], fmt, Boolean(values["marks-only"]));
      return;
    }
    case "summary":
      if (!rest[0]) die("usage: clipy summary <id|url> [--json]", 2);
      await cmdSummary(ctx, rest[0], json);
      return;
    case "moments":
    case "key-moments":
      if (!rest[0]) die("usage: clipy moments <id|url> [--json]", 2);
      await cmdMoments(ctx, rest[0], json);
      return;
    case "context": {
      // `import` and `read` are reserved literals — they shadow any recording id
      // by that name, which is why they can never be confused for one.
      if (rest[0] === "import") {
        if (!rest[1]) die("usage: clipy context import <youtube-url|loom-url|x-post-url|local-file> [--transcript <f>] [--output <dir>] [--sync] [--local [--out <dir>]]", 2);
        if (values.local && values.sync) {
          die("--sync uploads to your Clipy library; it does not go with --local", 2);
        }
        const localOut = ((values.out as string | undefined) ?? (values.output as string | undefined))?.trim() || undefined;
        if (isXUrl(rest[1]) && !existsSync(resolve(rest[1]))) {
          // An X post always becomes a local take (its video is downloaded and
          // transcribed here), so it behaves the same with or without --local.
          // Under --json a refusal is still exactly one JSON object on stdout.
          const refuse = (message: string, remediation: string): never => {
            if (json) {
              process.stdout.write(`${JSON.stringify(errorEnvelope(new ImportError("invalid_args", message, remediation)), null, 2)}\n`);
              process.exit(2);
            }
            die(message, 2);
          };
          if (values.sync) {
            refuse("--sync does not work with X posts yet: an X post is watched on this machine only. Drop --sync.", "Re-run without --sync.");
          }
          const ignored = [
            values.language !== undefined ? "--language" : null,
            values.tag !== undefined ? "--tag" : null,
            values.folder !== undefined ? "--folder" : null,
            values["no-frames"] ? "--no-frames" : null,
            values["frame-at"] !== undefined ? "--frame-at" : null,
            values.playlist ? "--playlist" : null,
            values.limit !== undefined ? "--limit" : null,
          ].filter((flag): flag is string => flag !== null);
          if (ignored.length > 0) {
            refuse(
              `${ignored.join(", ")} ${ignored.length === 1 ? "does" : "do"} not apply to an X post: its video is transcribed on this machine following clipy local setup, and every key moment gets a frame. Drop ${ignored.length === 1 ? "it" : "them"}.`,
              `Re-run without ${ignored.join(", ")}.`,
            );
          }
          await cmdContextImportX(rest[1], {
            transcriptPath: values.transcript as string | undefined,
            out: localOut,
            force: Boolean(values.force),
            title: (values.title as string | undefined)?.trim() || undefined,
            json,
          });
          return;
        }
        if (values.local && existsSync(resolve(rest[1])) && statSync(resolve(rest[1])).isFile()) {
          // These shape a URL import or a library sync; a local file's take has
          // no use for them, so say so instead of dropping them silently.
          const ignored = [
            values.language !== undefined ? "--language" : null,
            values.tag !== undefined ? "--tag" : null,
            values.folder !== undefined ? "--folder" : null,
            values["no-frames"] ? "--no-frames" : null,
            values["frame-at"] !== undefined ? "--frame-at" : null,
            values.playlist ? "--playlist" : null,
            values.limit !== undefined ? "--limit" : null,
          ].filter((flag): flag is string => flag !== null);
          if (ignored.length > 0) {
            die(
              `${ignored.join(", ")} ${ignored.length === 1 ? "does" : "do"} not apply to context import <file> --local: transcription follows clipy local setup, and every key moment gets a frame. Drop ${ignored.length === 1 ? "it" : "them"}.`,
              2,
            );
          }
          await cmdContextImportLocal(rest[1], {
            transcriptPath: values.transcript as string | undefined,
            out: localOut,
            force: Boolean(values.force),
            title: (values.title as string | undefined)?.trim() || undefined,
            json,
          });
          return;
        }
        // A YouTube or Loom URL with --local: the import already builds its
        // bundle on this machine and never calls Clipy without --sync.
        try {
          const frameAtMs = parseFrameAt(values["frame-at"] as string[] | undefined);
          if (frameAtMs.length > 0 && values["no-frames"]) {
            throw new ImportError(
              "invalid_option",
              "--frame-at asks for frames and --no-frames refuses them; pick one.",
              "Drop --no-frames to cut the frames you asked for, or drop --frame-at.",
            );
          }
          let limit: number | undefined;
          if (values.limit !== undefined) {
            limit = Number(values.limit);
            if (!Number.isInteger(limit) || limit < 1) {
              throw new ImportError(
                "invalid_option",
                `--limit "${String(values.limit)}" is not a positive whole number.`,
                "Pass how many playlist videos to import, e.g. --limit 10",
              );
            }
          }
          await cmdContextImport(rest[1], {
            apiUrl: ctx.apiUrl,
            apiKey: ctx.apiKey,
            cliVersion: VERSION,
            transcriptPath: values.transcript as string | undefined,
            // --local takes --out like every local command; --output still works.
            outputDir: values.local ? localOut : (values.output as string | undefined),
            language: values.language as string | undefined,
            title: values.title as string | undefined,
            tags: (values.tag as string[] | undefined) ?? [],
            folder: values.folder as string | undefined,
            sync: Boolean(values.sync),
            frames: !values["no-frames"],
            frameAtMs,
            playlist: Boolean(values.playlist),
            ...(limit !== undefined ? { limit } : {}),
            force: Boolean(values.force),
            json,
          });
        } catch (e) {
          // With --json, a failure is still exactly one JSON object on stdout —
          // an agent must never have to parse prose off stderr to learn what
          // went wrong.
          const envelope = errorEnvelope(e);
          if (json) {
            process.stdout.write(`${JSON.stringify(envelope, null, 2)}\n`);
            process.exit(1);
          }
          process.stderr.write(
            `${c.red("error:")} ${envelope.error as string}\n  to fix: ${envelope.remediation as string}\n`,
          );
          process.exit(1);
        }
        return;
      }
      if (rest[0] === "read") {
        if (!rest[1]) die("usage: clipy context read <bundle-path|recording.arec> [--wait [--timeout <sec>]]", 2);
        try {
          await cmdContextRead(rest[1], { wait: Boolean(values.wait), timeoutSec: num(values.timeout, 300) });
        } catch (e) {
          die((e as Error).message);
        }
        return;
      }
      if (!rest[0]) die("usage: clipy context <id|url> | clipy context import <url|file> | clipy context read <bundle-path>", 2);
      await cmdContext(ctx, rest[0]);
      return;
    }
    case "upload": {
      const file = rest[0] ?? (values.video as string | undefined);
      if (!file) usageFail('usage: clipy upload <file.mp4|webm|mov> [--title "<t>"] [--type kind] [--expected "<text>"] [--access public|restricted|private] [--wait] [--json]', 2);
      // Validated here, not by requireRecordingKind/parseNoteFlag, whose die()
      // would print prose and break the one-object --json contract.
      let uploadKind: string | undefined;
      if (values.type) {
        uploadKind = normalizeRecordingKind(String(values.type)) ?? undefined;
        if (!uploadKind) {
          usageFail(`--type "${String(values.type)}" is not a recording kind. Accepted: ${RECORDING_KINDS.join(", ")}`);
        }
      }
      const uploadNotes = (values.note as string[] | undefined) ?? [];
      const passNote = uploadNotes.find((note) => /^\s*pass\s*\d/i.test(note));
      if (passNote !== undefined) {
        usageFail(`--note "${passNote}": an uploaded file has no passes; use absolute times such as "12: text"`);
      }
      await cmdUpload(ctx, file, {
        name: ((values.title as string | undefined) ?? (values.name as string | undefined))?.trim() || undefined,
        description: (values.description as string | undefined)?.trim() || undefined,
        recordingKind: uploadKind,
        expectedResult,
        notes: uploadNotes.map(parseNoteFlag),
        accessMode: values.access as string | undefined,
        wait: Boolean(values.wait),
        json,
      });
      return;
    }
    case "update":
      if (!rest[0]) usageFail('usage: clipy update <id|url> [--title "<title>"] [--description "<text>" | --clear-description] [--expected "<text>" | --clear-expected]', 2);
      await cmdUpdate(libraryDeps(ctx, json), rest[0], {
        title: (values.title as string | undefined) ?? (values.name as string | undefined),
        description: values.description as string | undefined,
        clearDescription: Boolean(values["clear-description"]),
        expected: values.expected as string | undefined,
        clearExpected: Boolean(values["clear-expected"]),
      });
      return;
    case "share":
      if (!rest[0]) usageFail("usage: clipy share <id|url> [public|restricted|private]", 2);
      await cmdShare(libraryDeps(ctx, json), rest[0], rest[1] ?? (values.access as string | undefined));
      return;
    case "organize":
      if (!rest[0]) usageFail("usage: clipy organize <id|url> [--folder <name|id> | --no-folder] [--tag <t>]… [--untag <t>]…", 2);
      await cmdOrganize(libraryDeps(ctx, json), rest[0], {
        folder: values.folder as string | undefined,
        noFolder: Boolean(values["no-folder"]),
        addTags: (values.tag as string[] | undefined) ?? [],
        removeTags: (values.untag as string[] | undefined) ?? [],
      });
      return;
    case "folders":
      await cmdFolders(libraryDeps(ctx, json), { create: values.create as string | undefined });
      return;
    case "delete":
      if (!rest[0]) usageFail("usage: clipy delete <id|url> --yes", 2);
      await cmdDelete(libraryDeps(ctx, json), rest[0], { yes: Boolean(values.yes) });
      return;
    case "comments":
      if (!rest[0]) usageFail("usage: clipy comments <id|url> [--json]", 2);
      await cmdComments(libraryDeps(ctx, json), rest[0]);
      return;
    case "comment": {
      if (!rest[0]) usageFail('usage: clipy comment <id|url> "<text>" [--at <seconds> | --reply-to <comment-id>]', 2);
      const at = values.at as string | undefined;
      await cmdComment(libraryDeps(ctx, json), rest[0], rest.slice(1).join(" "), {
        atSeconds:
          at === undefined
            ? undefined
            : Number.isFinite(Number(at)) && Number(at) >= 0
              ? Number(at)
              : usageFail("--at must be a non-negative number of seconds"),
        replyTo: values["reply-to"] as string | undefined,
      });
      return;
    }
    case "analytics": {
      if (!rest[0]) usageFail("usage: clipy analytics <id|url> [--range <days>] [--json]", 2);
      const range = values.range === undefined ? undefined : Number(values.range);
      if (range !== undefined && (!Number.isInteger(range) || range < 1 || range > 365)) {
        usageFail("--range must be a whole number of days from 1 to 365", 2);
      }
      await cmdAnalytics(libraryDeps(ctx, json), rest[0], { range });
      return;
    }
    case "diagnostics":
    case "logs": {
      if (!rest[0]) usageFail("usage: clipy diagnostics <id|url> [--errors] [--console] [--network] [--levels warn,error] [--status 5xx|4xx|failed|404] [--method M] [--host h] [--json]", 2);
      const optInt = (v: unknown, flag: string): number | undefined => {
        if (v === undefined) return undefined;
        const n = Number(v);
        if (!Number.isInteger(n) || n < 0) usageFail(`${flag} must be a whole number`, 2);
        return n;
      };
      await cmdDiagnostics(libraryDeps(ctx, json), rest[0], {
        console: Boolean(values.console),
        network: Boolean(values.network),
        errors: Boolean(values.errors),
        levels: values.levels as string | undefined,
        status: values.status as string | undefined,
        method: values.method as string | undefined,
        host: values.host as string | undefined,
        bodies: values.bodies as string | undefined,
        limit: optInt(values.limit, "--limit"),
        after: optInt(lastValue(values.after), "--after"),
      });
      return;
    }
    case "interactions": {
      if (!rest[0]) usageFail("usage: clipy interactions <id|url> [--types click,dwell,…] [--from-ms N] [--to-ms N] [--limit N] [--cursor C] [--json]", 2);
      const optMs = (v: unknown, flag: string): number | undefined => {
        if (v === undefined) return undefined;
        const n = Number(v);
        if (!Number.isInteger(n) || n < 0) usageFail(`${flag} must be a whole number of milliseconds`, 2);
        return n;
      };
      await cmdInteractions(libraryDeps(ctx, json), rest[0], {
        types: values.types as string | undefined,
        fromMs: optMs(values["from-ms"], "--from-ms"),
        toMs: optMs(values["to-ms"], "--to-ms"),
        limit: optMs(values.limit, "--limit"),
        cursor: (values.cursor as string | undefined) || undefined,
      });
      return;
    }
    case "recheck": {
      const numFlag = (v: unknown, fallback: number): number => (v === undefined ? fallback : Number(v));
      await cmdRecheck(recheckDeps(ctx, json), rest[0], {
        startUrl: (values.url as string | undefined)?.trim() || undefined,
        outDir: (values.out as string | undefined)?.trim() || undefined,
        planOnly: Boolean(values.plan),
        upload: !values["no-upload"],
        settleMs: numFlag(values["settle-ms"], 800),
        navigationTimeoutMs: numFlag(values["nav-timeout-ms"], 5_000),
        maxSteps: numFlag(values["max-steps"], RECHECK_MAX_STEPS),
        failOnDivergence: Boolean(values["fail-on-divergence"]),
        allowDestructive: Boolean(values["allow-destructive"]),
        port: values.port === undefined ? undefined : Number(values.port),
      });
      return;
    }
    case "download":
      if (!rest[0]) die("usage: clipy download <id|url> [-o <path>]", 2);
      await cmdDownload(ctx, rest[0], values.output as string | undefined);
      return;
    case "open":
      if (!rest[0]) die("usage: clipy open <id|url>", 2);
      await cmdOpen(ctx, rest[0]);
      return;
    case "wait": {
      if (!rest[0]) die("usage: clipy wait <id|url> [--for transcript|summary|both] [--timeout <sec>]", 2);
      const needRaw = String(values.for ?? "transcript");
      if (!["transcript", "summary", "both"].includes(needRaw)) {
        die("--for must be transcript, summary, or both", 2);
      }
      await cmdWait(ctx, rest[0], needRaw as "transcript" | "summary" | "both", num(values.timeout, 300), json);
      return;
    }
    case "mcp":
      cmdMcp();
      return;
    case "doctor":
      await cmdDoctor(ctx, json, Boolean(values.local));
      return;
    case "local": {
      const sub = rest[0] ?? "status";
      const { mod, env } = await localMode();
      if (sub === "setup") {
        const str = (k: string) => (typeof values[k] === "string" ? (values[k] as string) : undefined);
        // `--model-key -` / `--transcribe-key -` read the key from stdin, so it
        // never sits in argv, shell history or an agent's command log.
        let keys: Awaited<ReturnType<typeof mod.resolveKeyFlags>>;
        try {
          keys = await mod.resolveKeyFlags({ modelKey: str("model-key"), transcribeKey: str("transcribe-key") }, () => mod.readStdinLine());
        } catch (error) {
          mod.printLocalError(error, json, env.io);
          process.exitCode = error instanceof mod.UsageError ? 2 : 1;
          return;
        }
        process.exitCode = mod.cmdLocalSetup(
          {
            modelProvider: str("model-provider"),
            modelKey: keys.modelKey,
            model: str("model"),
            baseUrl: str("base-url"),
            transcribe: str("transcribe"),
            transcribeKey: keys.transcribeKey,
          },
          json,
          env,
        );
        if (keys.literal.length > 0 && process.exitCode === 0) process.stderr.write(`${mod.LITERAL_KEY_NOTE}\n`);
        return;
      }
      if (sub === "status") {
        process.exitCode = await mod.cmdLocalStatus(json, env);
        return;
      }
      die("usage: clipy local setup [--model-provider <p> --model-key - --model <m> --base-url <u>] [--transcribe <engine> --transcribe-key -] | clipy local status", 2);
      return;
    }
    case "models": {
      const { mod, env } = await localMode();
      process.exitCode = await mod.cmdModels(rest, json, env);
      return;
    }
    case "speech": {
      const { mod, env } = await localMode();
      process.exitCode = await mod.cmdSpeech(rest, json, env);
      return;
    }
    case "playwright-path":
      await cmdPlaywrightPath(json);
      return;
    case "setup":
      await cmdSetup(ctx, rest[0], json, values["with-browser"] === true, values["no-plugins"] !== true);
      return;
    case "chrome":
      await cmdChrome(rest[0], json, values.port as string | undefined, values.foreground === true);
      return;
    case "agents":
      await cmdAgents(ctx, rest[0], rest[1], json);
      return;
    case "guide":
      cmdGuide(json);
      return;
    case "sources": {
      // Clipy Local's own ids: the ones --window/--display resolve against for
      // --source mac-screen --local (not the CLI recorder's ffmpeg ids).
      if (values.local && isLocalMacSource(values.source)) {
        if (!bridgeApplicable("local")) die(LOCAL_MAC_PLATFORM, 2);
        const sources = await listSources(readLocalBridgeOrDie()).catch((e: Error) => die(e.message));
        printBridgeSources(sources, json, 'record one with: clipy record --local --source mac-screen --window "<title or id>"');
        return;
      }
      if (values.local) {
        const { mod, env } = await localMode();
        process.exitCode = await mod.localSources(json, env);
        return;
      }
      // An explicit CLIPY_BRIDGE_FILE means "ask that Clipy app", on any OS.
      if (process.platform === "linux" && !process.env.CLIPY_BRIDGE_FILE?.trim()) {
        const xDisplay = (values["x-display"] as string | undefined)?.trim() || process.env.DISPLAY;
        if (!xDisplay) {
          die("no X display: run on a desktop session or name one with --x-display :N (a --virtual-display session prints its own)");
        }
        printLinuxSources(listLinuxSources(xDisplay), json);
        return;
      }
      // Enumerate what the desktop app can capture, so --window/--display have ids.
      try {
        const sources = await listSources(readBridgeInfo());
        printBridgeSources(sources, json, 'record one with: clipy record --source mac-screen --window "<title or id>"');
      } catch (e) {
        die((e as Error).message);
      }
      return;
    }
    case "meet": {
      const sub = rest[0];
      if (sub !== "join" || !rest[1]) {
        die("usage: clipy meet join <meeting link> [--name <who>] [--title <t>] [--max sec] [--lobby-timeout sec] [--no-upload] [--json]", 2);
      }
      await cmdMeetJoin(ctx, {
        url: rest[1],
        platform: (values.platform as string | undefined)?.trim() || undefined,
        owner: (values.name as string | undefined)?.trim() || undefined,
        title: (values.title as string | undefined)?.trim() || undefined,
        maxSec: num(values.max, MEETING_MAX_MS / 1000),
        lobbySec: num(values["lobby-timeout"], MEETING_LOBBY_MS / 1000),
        aloneSec: num(values["alone-timeout"], MEETING_ALONE_MS / 1000),
        profileDir: (values["profile-dir"] as string | undefined)?.trim() || undefined,
        chrome: (values.chrome as string | undefined)?.trim() || undefined,
        outDir: (values.out as string | undefined)?.trim() || undefined,
        upload: !values["no-upload"],
        json,
      });
      return;
    }
    case "proof": {
      const framePaths = stringList(values.frame);
      const captions = stringList(values.caption);
      const beforePaths = stringList(values.before);
      const afterPaths = stringList(values.after);
      const videoPath =
        (values.video as string | undefined)?.trim() ||
        (framePaths.length === 0 && beforePaths.length === 0 && afterPaths.length === 0 ? rest[0]?.trim() : undefined);
      const holdRaw = Number(values.hold ?? 3);
      await cmdProof(ctx, {
        framePaths,
        captions,
        videoPath: videoPath || undefined,
        holdSeconds: holdRaw,
        width: num(values.width, 1280),
        height: num(values.height, 720),
        name:
          ((values.title as string | undefined) ?? (values.name as string | undefined))?.trim() ||
          undefined,
        description: (values.description as string | undefined)?.trim() || undefined,
        recordingKind: values.type ? requireRecordingKind(String(values.type)) : undefined,
        expectedResult,
        notes: ((values.note as string[] | undefined) ?? []).map(parseNoteFlag),
        wait: Boolean(values.wait),
        json,
        verificationFor: (values.for as string | undefined)?.trim() || undefined,
        ...(values.local ? { local: { out: (values.out as string | undefined)?.trim() || undefined, force: Boolean(values.force) } } : {}),
        checks: stringList(values.check),
        verdicts: stringList(values.verdict),
        observed: stringList(values.observed),
        beforePaths,
        afterPaths,
        labels: stringList(values.label),
        prMarkdown: Boolean(values["pr-markdown"]),
        allowSizeMismatch: Boolean(values["allow-size-mismatch"]),
        sizeFromPairs: values.width == null && values.height == null,
      });
      return;
    }
    case "record": {
      if (values.local) {
        await cmdRecordLocalDispatch(ctx, values, rest, {
          json,
          expectedResult,
          num,
          authFlagsPresent,
          audioFlagsPresent,
          authCapture,
          userDataDir,
          profileDirectory,
          audioChoice,
        });
        return;
      }
      const source = normalizeScreenSource(String(values.source ?? "web"));
      if (source !== "web" && !isScreenSource(source)) {
        die("--source must be web (headless browser) or screen (the real screen: the Clipy desktop app on macOS and Windows, the CLI's own recorder on Linux)", 2);
      }
      if ((values.window || values.display) && !isScreenSource(source)) {
        die("--window/--display record the real screen: add --source screen", 2);
      }
      if (values.window && values.display) {
        die("--window and --display are mutually exclusive — pick one capture source", 2);
      }
      if ((values["x-display"] || values["virtual-display"]) && source !== "linux-screen") {
        die("--x-display/--virtual-display apply to --source screen on Linux", 2);
      }
      if (isScreenSource(source) && authFlagsPresent) die(macAuthGuard, 2);
      if (source === "linux-screen" && audioFlagsPresent) die(linuxAudioGuard, 2);
      if (source === "web" && audioFlagsPresent) die(webAudioGuard, 2);
      const recordingKind = values.type ? requireRecordingKind(String(values.type)) : undefined;
      if (source === "linux-screen") {
        const forSec = num(values.for, 15);
        if (forSec > SESSION_HARD_CAP_SEC) die(`--for is capped at ${SESSION_HARD_CAP_SEC}s`, 2);
        const result = await cmdRecordLinux(ctx, {
          forSec,
          name:
            ((values.title as string | undefined) ?? (values.name as string | undefined))?.trim() ||
            undefined,
          description: (values.description as string | undefined)?.trim() || undefined,
          recordingKind,
          expectedResult,
          window: (values.window as string | undefined)?.trim() || undefined,
          display: (values.display as string | undefined)?.trim() || undefined,
          xDisplay: (values["x-display"] as string | undefined)?.trim() || undefined,
          virtualDisplay: Boolean(values["virtual-display"]),
          width: num(values.width, 1280),
          height: num(values.height, 720),
          notes: ((values.note as string[] | undefined) ?? []).map(parseNoteFlag),
          json,
        }).catch((e: Error) => die(e.message));
        if (!result) return; // only --local returns no upload, and it never reaches here
        if (values.wait && result.publicId) await waitForArtifacts(ctx, result.publicId).catch(() => {});
        if (json) {
          printJson({
            id: result.publicId,
            shareUrl: result.shareUrl,
            contextUrl: result.contextUrl,
            sizeBytes: result.sizeBytes,
            source: result.source,
            ...(result.windowCapture ? { windowCapture: result.windowCapture } : {}),
          });
        } else {
          process.stdout.write(`${c.green("✓")} recorded: ${c.bold(result.shareUrl)}\n`);
          process.stdout.write(`${c.dim("next:")} clipy context ${result.publicId}  ·  clipy wait ${result.publicId}\n`);
        }
        return;
      }
      if (source === "mac-screen") {
        const noteFlags = (values.note as string[] | undefined) ?? [];
        const forSec = num(values.for, 15);
        // The app-side safety watchdog caps a bridge recording at 1800s; a
        // longer --for would auto-stop at the cap while we kept waiting.
        if (forSec > 1740) {
          die("--for is capped at 1740s for --source mac-screen (the app auto-stops at 1800s)", 2);
        }
        try {
          const result = await cmdRecordMac({
            audio: audioChoice(),
            forSec,
            name:
              ((values.title as string | undefined) ?? (values.name as string | undefined))?.trim() ||
              undefined,
            description: (values.description as string | undefined)?.trim() || undefined,
            recordingKind,
            expectedResult,
            window: (values.window as string | undefined)?.trim() || undefined,
            display: (values.display as string | undefined)?.trim() || undefined,
            notes: noteFlags.map(parseNoteFlag),
            json,
          });
          if (values.wait && result.publicId) {
            await waitForArtifacts(ctx, result.publicId).catch(() => {});
          }
          if (json) {
            printJson({
              id: result.publicId,
              shareUrl: result.shareUrl,
              source: result.source,
              ...(result.windowCapture ? { windowCapture: result.windowCapture } : {}),
            });
          } else {
            process.stdout.write(`${c.green("✓")} recorded — ${c.bold(result.shareUrl)}\n`);
            process.stdout.write(
              `${c.dim("next:")} clipy context ${result.publicId}  ·  clipy wait ${result.publicId}\n`,
            );
          }
        } catch (e) {
          die((e as Error).message);
        }
        return;
      }
      const url = (values.url as string | undefined)?.trim() || rest[0];
      if (!url) {
        die("usage: clipy record --url <http(s) url> [--for <sec>] [--name <title>] [--viewports <list>] [--source web|mac-screen] [--wait]", 2);
      }
      const noteFlags = (values.note as string[] | undefined) ?? [];
      await cmdRecord(ctx, {
        url,
        forSec: num(values.for, 15),
        name:
          ((values.title as string | undefined) ?? (values.name as string | undefined))?.trim() ||
          undefined,
        description: (values.description as string | undefined)?.trim() || undefined,
        recordingKind,
        expectedResult,
        notes: noteFlags.map(parseNoteFlag),
        viewports: values.viewports ? parseViewports(String(values.viewports)) : null,
        width: num(values.width, 1280),
        height: num(values.height, 720),
        wait: Boolean(values.wait),
        json,
        auth: authCapture(),
        userDataDir: userDataDir(),
        profileDirectory: profileDirectory(),
      });
      return;
    }
    case "session": {
      const sub = rest[0];
      // Shared by `start` and `run`: validate the capture flags and build the
      // cmdSessionStart opts. `positionalUrl` is rest[1] for `start` (session
      // start <url>) — `run` has no positional url, only --url.
      const buildStartOpts = (positionalUrl: string | undefined): Parameters<typeof cmdSessionStart>[1] => {
        const localMac = Boolean(values.local) && isLocalMacSource(values.source);
        if (localMac && !bridgeApplicable("local")) die(LOCAL_MAC_PLATFORM, 2);
        if (localMac && (values.out || values.force)) die(LOCAL_MAC_OUT, 2);
        if (values.local && values.source === "screen" && process.platform === "win32") {
          die("clipy session --local --source screen does not drive the Windows app; use --source mac-screen to record through the Clipy Windows app, or clipy record --local (Enter or Ctrl-C to stop)", 2);
        }
        if (values.local && values.source === "chrome-extension") die(LOCAL_EXTENSION_REFUSAL, 2);
        const source = localMac ? "mac-screen" : normalizeScreenSource(String(values.source ?? "web"));
        if (source !== "web" && !isScreenSource(source) && source !== "chrome-for-clipy" && source !== "chrome-extension") {
          die(
            "--source must be web (headless browser), screen (the real screen: the Clipy desktop app on macOS and Windows, the CLI's own recorder on Linux), chrome-for-clipy (the persistent automation browser), or chrome-extension (the Clipy extension inside Chrome for Clipy)",
            2,
          );
        }
        if ((values.window || values.display) && !isScreenSource(source)) {
          die("--window/--display record the real screen: add --source screen", 2);
        }
        if (values.window && values.display) {
          die("--window and --display are mutually exclusive — pick one capture source", 2);
        }
        if ((values["x-display"] || values["virtual-display"]) && source !== "linux-screen") {
          die("--x-display/--virtual-display apply to --source screen on Linux", 2);
        }
        if (isScreenSource(source) && authFlagsPresent) die(macAuthGuard, 2);
        if (source === "linux-screen" && audioFlagsPresent) die(linuxAudioGuard, 2);
        if ((source === "chrome-for-clipy" || source === "chrome-extension") && authFlagsPresent) {
          die(
            `auth-capture flags don't apply to --source ${source}; sign into the Chrome for Clipy profile once (clipy chrome setup) and it stays signed in`,
            2,
          );
        }
        if (!isScreenSource(source) && audioFlagsPresent) die(webAudioGuard, 2);
        if (values["tab-audio"] && source !== "chrome-extension") {
          die("--tab-audio applies to --source chrome-extension only", 2);
        }
        const url = (values.url as string | undefined)?.trim() || positionalUrl;
        if (!url && !isScreenSource(source)) {
          die("usage: clipy session start --url <http(s) url> [--max <sec>] [--source web|screen|chrome-for-clipy|chrome-extension]", 2);
        }
        return {
          url: url || source,
          xDisplay: (values["x-display"] as string | undefined)?.trim() || undefined,
          virtualDisplay: Boolean(values["virtual-display"]),
          window: (values.window as string | undefined)?.trim() || undefined,
          display: (values.display as string | undefined)?.trim() || undefined,
          name:
            ((values.title as string | undefined) ?? (values.name as string | undefined))?.trim() ||
            undefined,
          description: (values.description as string | undefined)?.trim() || undefined,
          recordingKind: values.type ? requireRecordingKind(String(values.type)) : undefined,
          expectedResult,
          maxSec: num(values.max, SESSION_DEFAULT_MAX_SEC),
          width: num(values.width, 1280),
          height: num(values.height, 720),
          json,
          source: source as "web" | "mac-screen" | "linux-screen" | "chrome-for-clipy" | "chrome-extension",
          exposeCdp: Boolean(values["expose-cdp"]),
          diagnostics: diagnosticsLevel(),
          networkDetail: Boolean(values["network-detail"]),
          auth: authCapture(),
          userDataDir: userDataDir(),
          profileDirectory: profileDirectory(),
          audio: audioChoice(),
          tabAudio: Boolean(values["tab-audio"]),
          ...(values.local ? { local: { out: (values.out as string | undefined)?.trim() || undefined, force: Boolean(values.force) } } : {}),
        };
      };
      if (sub === "start") {
        await cmdSessionStart(ctx, buildStartOpts(rest[1]));
        return;
      }
      if (sub === "run") {
        // Everything after `--` is the command; start flags come before it.
        await cmdSessionRun(ctx, buildStartOpts(undefined), childArgv);
        return;
      }
      if (sub === "stop") {
        await cmdSessionStop(json, Boolean(values.local));
        return;
      }
      if (sub === "abort") {
        await cmdSessionAbort(json);
        return;
      }
      if (sub === "status" || sub === undefined) {
        await cmdSessionStatus(json, Boolean(values.local));
        return;
      }
      die("usage: clipy session <start|run|stop|abort|status>", 2);
      return;
    }
    case "mark": {
      const text = rest.join(" ").trim();
      if (!text) {
        die('usage: clipy mark "<what just happened>" [--observed "<values>" --verdict pass|fail] [--assert-selector <css> [--assert-text <substr>]] [--assert-url <glob>] [--fail-mode warn|abort] [--at <sec>|--ago <sec>]', 2);
      }
      const selector = (values["assert-selector"] as string | undefined)?.trim() || undefined;
      const expectText = values["assert-text"] as string | undefined; // exact, not trimmed
      const urlGlob = (values["assert-url"] as string | undefined)?.trim() || undefined;
      if (expectText != null && !selector) {
        die("--assert-text needs --assert-selector (the substring is checked against that element's text)", 2);
      }
      const failModeRaw = (values["fail-mode"] as string | undefined)?.trim().toLowerCase();
      if (failModeRaw && failModeRaw !== "warn" && failModeRaw !== "abort") {
        die("--fail-mode must be warn or abort", 2);
      }
      const hasAssert = Boolean(selector || (expectText != null && expectText !== "") || urlGlob);
      // Driver-attested provenance: --observed + --verdict travel together, and a
      // mark carries exactly ONE provenance (Clipy verified it, or the agent did).
      const observed = lastValue(values.observed);
      const verdictRaw = lastValue(values.verdict)?.trim().toLowerCase();
      if ((observed == null) !== (verdictRaw == null)) {
        die("--observed and --verdict go together — pass both (the observed values you collected, and your pass/fail verdict)", 2);
      }
      if (verdictRaw != null && verdictRaw !== "pass" && verdictRaw !== "fail") {
        die("--verdict must be pass or fail", 2);
      }
      const attest =
        observed != null && verdictRaw != null
          ? { observed, verdict: verdictRaw as "pass" | "fail" }
          : undefined;
      if (attest && hasAssert) {
        die("--observed/--verdict (driver-attested) and --assert-* (Clipy-verified) are different provenances — use one per mark", 2);
      }
      if (failModeRaw && !hasAssert) {
        die("--fail-mode only applies with an assertion (--assert-selector / --assert-text / --assert-url)", 2);
      }
      if (values.at != null && values.ago != null) die("--at and --ago are mutually exclusive", 2);
      const atSec = values.at != null ? parseSeconds(String(values.at), "--at") : undefined;
      const agoSec = values.ago != null ? parseSeconds(String(values.ago), "--ago") : undefined;
      await cmdMark(text, json, {
        atSec,
        agoSec,
        assert: hasAssert
          ? { selector, expectText, urlGlob, failMode: (failModeRaw as "warn" | "abort") || "warn" }
          : undefined,
        attest,
      });
      return;
    }
    case "chapter": {
      const label = rest.join(" ").trim();
      if (!label) {
        die('usage: clipy chapter "<label>"   e.g. clipy chapter "AFTER — fix applied"', 2);
      }
      await cmdChapter(label, json);
      return;
    }
    case "__session-daemon": {
      if (!rest[0]) die("internal: __session-daemon needs a session file", 2);
      await runSessionDaemon(rest[0]);
      return;
    }
    default:
      die(`unknown command: ${command}\n\n${HELP}`, 2);
  }
}

main().catch((e: Error) => die(e.message));
