/**
 * The meeting bot's machinery on Linux: a private PulseAudio server whose only
 * sink catches the call's audio, headed Chrome on a private X display, and
 * ffmpeg recording that display plus the sink into one file.
 *
 * The PulseAudio server is private to the bot (it never touches the desktop's
 * audio), and the capture is a recording rather than a speech-to-text stream.
 *
 * Pure argument builders and parsers come first so they can be tested without
 * a display, a browser or an audio server.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import type { MeetingPlatform, EndReason } from "./meetingBot.js";

export const MEETING_MAX_MS = 4 * 60 * 60_000;
export const MEETING_LOBBY_MS = 10 * 60_000;
export const MEETING_ALONE_MS = 2 * 60_000;
export const MEETING_SINK = "clipy_meet";
export const MEETING_FPS = 15;

// ---------------------------------------------------------------------------
// Links, names and wording (pure)
// ---------------------------------------------------------------------------

export type MeetingLink = { ok: true; platform: MeetingPlatform; url: string } | { ok: false; error: string };

export const PLATFORM_NAMES: Record<MeetingPlatform, string> = {
  meet: "Google Meet",
  teams: "Microsoft Teams",
  jitsi: "Jitsi Meet",
};

const NOT_A_MEETING =
  "That doesn't look like a Google Meet, Microsoft Teams or Jitsi meeting link. For a self-hosted Jitsi server, add --platform jitsi.";
export const ZOOM_NOT_SUPPORTED = "Zoom meetings aren't supported yet. The bot can join Google Meet, Microsoft Teams and Jitsi links.";
const MEET_CODE = /^\/(?:meet\/)?[a-z]{3}-[a-z]{4}-[a-z]{3}\/?$/i;
const JITSI_HOSTS = /(^|\.)jit\.si$|^8x8\.vc$|^meet\.systemli\.org$|(^|\.)jitsi\./i;

export function isMeetingPlatform(value: string): value is MeetingPlatform {
  return value === "meet" || value === "teams" || value === "jitsi";
}

/**
 * Which platform a link is for. `platform` overrides detection, for a
 * self-hosted Jitsi or a local test page; only then is plain http allowed.
 */
export function parseMeetingLink(raw: string, platform?: MeetingPlatform): MeetingLink {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return { ok: false, error: NOT_A_MEETING };
  }
  if (url.username || url.password) return { ok: false, error: NOT_A_MEETING };
  if (platform) {
    if (url.protocol !== "https:" && url.protocol !== "http:") return { ok: false, error: NOT_A_MEETING };
    return { ok: true, platform, url: url.toString() };
  }
  if (url.protocol !== "https:") return { ok: false, error: NOT_A_MEETING };
  const host = url.hostname.toLowerCase();
  if (/(^|\.)zoom\.(us|com)$|(^|\.)zoomgov\.com$/.test(host)) return { ok: false, error: ZOOM_NOT_SUPPORTED };
  if (host === "meet.google.com") {
    return MEET_CODE.test(url.pathname) || url.pathname.startsWith("/lookup/")
      ? { ok: true, platform: "meet", url: url.toString() }
      : { ok: false, error: NOT_A_MEETING };
  }
  if (host === "teams.microsoft.com" || host === "teams.live.com" || host === "teams.cloud.microsoft") {
    return /^\/(l\/meetup-join|meet|v2|_#\/l\/meetup-join)/i.test(url.pathname) || /meetup-join/i.test(url.hash)
      ? { ok: true, platform: "teams", url: url.toString() }
      : { ok: false, error: NOT_A_MEETING };
  }
  if (JITSI_HOSTS.test(host) && /^\/[^/]+\/?$/.test(url.pathname)) return { ok: true, platform: "jitsi", url: url.toString() };
  return { ok: false, error: NOT_A_MEETING };
}

/** The name the bot shows in the meeting. */
export function meetingDisplayName(owner: string | undefined): string {
  const who = (owner ?? "").replace(/\s+/g, " ").trim().slice(0, 40);
  return `Clipy Notetaker (${who || "notes"})`;
}

/** Posted in the meeting chat the moment the bot is let in, before anything is recorded. */
export function consentLine(owner: string | undefined): string {
  const who = (owner ?? "").replace(/\s+/g, " ").trim().slice(0, 60);
  return `Hi, I'm Clipy Notetaker, recording this meeting for ${who || "the person who invited me"}. Type "@clipy stop" and I'll leave.`;
}

export const END_REASON_TEXT: Record<EndReason, string> = {
  left: "The bot left the meeting.",
  stop_requested: 'Someone in the meeting typed "@clipy stop", so the bot left.',
  meeting_ended: "The meeting ended.",
  removed: "Someone removed the bot from the meeting.",
  denied: "The host turned down the bot's request to join.",
  lobby_timeout: "Nobody let the bot in, so it stopped waiting.",
  guests_blocked: "This meeting doesn't let guests join, so the bot couldn't get in.",
  meet_refused:
    "Google Meet didn't let the bot in as a guest. The host can allow guests in Host controls, or run the bot with --profile-dir pointing at a Chrome profile signed in to Google.",
  not_found: "This meeting link isn't active. Check the link; the meeting may have ended.",
  join_failed: "The bot couldn't get through the meeting's join screen.",
  consent_failed:
    "The bot couldn't post its recording notice in the meeting chat (chat may be off for guests), so it left without recording anything.",
  alone: "Everyone else left, so the bot left too.",
  max_length: "The meeting reached the bot's length limit, so it left.",
  recorder_failed:
    "Recording stopped on its own partway through, so the bot left. The recording keeps everything captured up to that point.",
  crashed: "The meeting bot stopped unexpectedly.",
};

/** End reasons that come after a recording started. */
export function endedAfterRecording(reason: EndReason): boolean {
  return ["left", "stop_requested", "meeting_ended", "removed", "alone", "max_length", "recorder_failed", "crashed"].includes(reason);
}

// ---------------------------------------------------------------------------
// Speaker timeline (pure)
// ---------------------------------------------------------------------------

export interface SpeakerSample {
  /** Epoch ms when the page showed this speaker (null: nobody). */
  at: number;
  name: string | null;
}

export interface SpeakerSegment {
  name: string;
  /** Milliseconds from the start of the recording. */
  startMs: number;
  endMs: number;
}

/**
 * Turns "who the page showed speaking, when it changed" into segments on the
 * recording's clock. A speaker's segments closer than `joinGapMs` are merged
 * (indicators flicker between words), and segments shorter than `minMs` are
 * dropped. Samples before the recording started count from its start.
 */
export function speakerSegments(
  samples: readonly SpeakerSample[],
  recordingStartedAt: number,
  recordingEndedAt: number,
  opts: { joinGapMs?: number; minMs?: number } = {},
): SpeakerSegment[] {
  const joinGapMs = opts.joinGapMs ?? 1_500;
  const minMs = opts.minMs ?? 300;
  const total = Math.max(0, recordingEndedAt - recordingStartedAt);
  const sorted = [...samples].sort((a, b) => a.at - b.at);
  const raw: SpeakerSegment[] = [];
  for (let i = 0; i < sorted.length; i++) {
    const sample = sorted[i];
    const name = sample.name?.replace(/\s+/g, " ").trim();
    if (!name) continue;
    const start = Math.max(0, sample.at - recordingStartedAt);
    const nextAt = i + 1 < sorted.length ? sorted[i + 1].at : recordingEndedAt;
    const end = Math.min(total, Math.max(0, nextAt - recordingStartedAt));
    if (end <= start) continue;
    raw.push({ name, startMs: Math.round(start), endMs: Math.round(end) });
  }
  const merged: SpeakerSegment[] = [];
  for (const segment of raw) {
    const last = merged.at(-1);
    const before = merged.at(-2);
    if (last && last.name === segment.name && segment.startMs - last.endMs <= joinGapMs) {
      last.endMs = Math.max(last.endMs, segment.endMs);
    } else if (
      last && before && before.name === segment.name &&
      last.endMs - last.startMs < minMs && segment.startMs - before.endMs <= joinGapMs
    ) {
      // A blip of someone else between two runs of the same speaker.
      merged.pop();
      before.endMs = Math.max(before.endMs, segment.endMs);
    } else {
      merged.push({ ...segment });
    }
  }
  return merged.filter((s) => s.endMs - s.startMs >= minMs);
}

// ---------------------------------------------------------------------------
// Process arguments (pure)
// ---------------------------------------------------------------------------

/** A PulseAudio server private to the bot: its own socket, one null sink, no desktop audio. */
export function pulseServerArgs(dir: string): string[] {
  return [
    "-n",
    "--daemonize=no",
    "--exit-idle-time=-1",
    "--use-pid-file=no",
    "--log-target=stderr",
    "-L",
    `module-native-protocol-unix auth-anonymous=1 socket=${join(dir, "pulse.sock")}`,
    "-L",
    `module-null-sink sink_name=${MEETING_SINK} rate=48000 channels=2 sink_properties=device.description=${MEETING_SINK}`,
  ];
}

/** Environment for every process that talks to the bot's PulseAudio. */
export function pulseEnv(dir: string): Record<string, string> {
  return {
    PULSE_SERVER: `unix:${join(dir, "pulse.sock")}`,
    PULSE_SINK: MEETING_SINK,
    PULSE_RUNTIME_PATH: join(dir, "pulse-runtime"),
  };
}

export function chromeArgs(opts: {
  profileDir: string;
  width: number;
  height: number;
  silenceWav: string;
  blackY4m: string;
  /** Chrome refuses to run as root without it. */
  noSandbox: boolean;
}): string[] {
  return [
    `--user-data-dir=${opts.profileDir}`,
    "--remote-debugging-port=0",
    "--no-first-run",
    "--no-default-browser-check",
    "--window-position=0,0",
    `--window-size=${opts.width},${opts.height}`,
    // Full screen with no tabs, address bar or info bars: the recording shows
    // the meeting and nothing of the browser.
    "--kiosk",
    "--disable-blink-features=AutomationControlled",
    // The bot's microphone and camera are silence and black: it never speaks
    // or shows a picture, even if a platform turns them on.
    "--use-fake-ui-for-media-stream",
    "--use-fake-device-for-media-stream",
    `--use-file-for-fake-audio-capture=${opts.silenceWav}`,
    `--use-file-for-fake-video-capture=${opts.blackY4m}`,
    "--autoplay-policy=no-user-gesture-required",
    "--lang=en-US",
    "--disable-features=Translate",
    "--disable-session-crashed-bubble",
    "--hide-crash-restore-bubble",
    "--password-store=basic",
    ...(opts.noSandbox ? ["--no-sandbox"] : []),
    "about:blank",
  ];
}

/**
 * Record the display and the bot's sink into Matroska while the meeting runs
 * (a crash keeps everything written so far); `remuxArgs` makes the MP4.
 */
export function recordArgs(opts: {
  xDisplay: string;
  width: number;
  height: number;
  output: string;
  fps?: number;
}): string[] {
  const fps = opts.fps ?? MEETING_FPS;
  return [
    "-hide_banner", "-loglevel", "error", "-nostats", "-y",
    "-thread_queue_size", "1024",
    "-f", "x11grab", "-draw_mouse", "0", "-framerate", String(fps),
    "-video_size", `${opts.width}x${opts.height}`, "-i", `${opts.xDisplay}+0,0`,
    "-thread_queue_size", "1024",
    "-f", "pulse", "-i", `${MEETING_SINK}.monitor`,
    "-map", "0:v", "-map", "1:a",
    "-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p",
    "-c:v", "libx264", "-preset", "veryfast", "-tune", "stillimage", "-crf", "26", "-g", String(fps * 2),
    "-af", "aresample=async=1000",
    "-c:a", "aac", "-b:a", "96k", "-ar", "48000", "-ac", "2",
    "-flush_packets", "1", "-cluster_time_limit", "1000",
    "-f", "matroska", opts.output,
  ];
}

export function remuxArgs(input: string, output: string): string[] {
  return ["-hide_banner", "-loglevel", "error", "-y", "-i", input, "-c", "copy", "-movflags", "+faststart", "-f", "mp4", output];
}

// ---------------------------------------------------------------------------
// Processes. Each runs in its own process group (detached) so a Ctrl-C in the
// terminal reaches only the CLI, which then leaves the call and stops them in
// order instead of losing the browser mid-meeting.
// ---------------------------------------------------------------------------

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function exited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

/**
 * Stops a child. With `group`, the signal goes to its whole process group (it
 * was spawned detached): Chrome's helper processes otherwise outlive it and
 * keep writing to its profile.
 */
export async function terminate(child: ChildProcess | null | undefined, graceMs = 3000, group = false): Promise<void> {
  if (!child) return;
  const signal = (sig: NodeJS.Signals) => {
    try {
      if (group && child.pid) process.kill(-child.pid, sig);
      else child.kill(sig);
    } catch {
      // already gone
    }
  };
  if (!exited(child)) {
    const done = new Promise<void>((r) => child.once("exit", () => r()));
    signal("SIGTERM");
    const timer = setTimeout(() => signal("SIGKILL"), graceMs);
    await done;
    clearTimeout(timer);
  }
  if (group) {
    signal("SIGKILL");
    await sleep(300);
  }
}

function run(cmd: string, args: string[], env: NodeJS.ProcessEnv): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { env, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr?.on("data", (d: Buffer) => (stderr += d.toString()));
    child.on("error", (e) => resolve({ code: null, stderr: e.message }));
    child.on("exit", (code) => resolve({ code, stderr }));
  });
}

export function hasCommand(cmd: string): boolean {
  const path = process.env.PATH ?? "";
  return path.split(":").some((dir) => dir && existsSync(join(dir, cmd)));
}

export interface PulseServer {
  env: Record<string, string>;
  /** The server's pid, which also names its process group (it runs detached). */
  pid?: number;
  stop(): Promise<void>;
}

/** Starts the bot's private PulseAudio server and waits until it answers. */
export async function startPulse(dir: string): Promise<PulseServer> {
  if (!hasCommand("pulseaudio") || !hasCommand("pactl")) {
    throw new Error("the meeting bot needs PulseAudio (Debian/Ubuntu: `sudo apt install pulseaudio pulseaudio-utils`)");
  }
  const env = pulseEnv(dir);
  mkdirSync(env.PULSE_RUNTIME_PATH, { recursive: true });
  const child = spawn("pulseaudio", pulseServerArgs(dir), {
    env: { ...process.env, ...env, HOME: dir },
    stdio: ["ignore", "ignore", "pipe"],
    detached: true,
  });
  let log = "";
  child.stderr?.on("data", (d: Buffer) => (log = (log + d.toString()).slice(-4000)));
  for (let i = 0; i < 50; i++) {
    if (exited(child)) break;
    const info = await run("pactl", ["info"], { ...process.env, ...env });
    if (info.code === 0) {
      return { env, pid: child.pid, stop: () => terminate(child, 3000, true) };
    }
    await sleep(200);
  }
  await terminate(child);
  throw new Error(`PulseAudio did not start: ${log.trim().split("\n").slice(-3).join(" ") || "no output"}`);
}

export interface ChromeProcess {
  child: ChildProcess;
  port: number;
  stop(): Promise<void>;
}

/** Launches headed Chrome on `display`, its audio going to the bot's sink. */
export async function launchChrome(opts: {
  chrome: string;
  dir: string;
  display: string;
  width: number;
  height: number;
  profileDir?: string;
  env: Record<string, string>;
}): Promise<ChromeProcess> {
  const media = join(opts.dir, "media");
  mkdirSync(media, { recursive: true });
  const silenceWav = join(media, "silence.wav");
  const blackY4m = join(media, "black.y4m");
  for (const args of [
    ["-loglevel", "error", "-y", "-f", "lavfi", "-t", "5", "-i", "anullsrc=r=48000:cl=mono", silenceWav],
    ["-loglevel", "error", "-y", "-f", "lavfi", "-i", "color=c=black:s=320x180:r=5", "-frames:v", "5", "-pix_fmt", "yuv420p", blackY4m],
  ]) {
    const made = await run("ffmpeg", args, process.env);
    if (made.code !== 0) throw new Error(`ffmpeg could not prepare the bot's silent microphone: ${made.stderr.trim()}`);
  }
  const profileDir = opts.profileDir ?? join(opts.dir, "profile");
  mkdirSync(profileDir, { recursive: true });
  rmSync(join(profileDir, "DevToolsActivePort"), { force: true });
  const noSandbox = typeof process.getuid === "function" && process.getuid() === 0;
  const child = spawn(opts.chrome, chromeArgs({ profileDir, width: opts.width, height: opts.height, silenceWav, blackY4m, noSandbox }), {
    env: { ...process.env, ...opts.env, DISPLAY: opts.display },
    stdio: "ignore",
    detached: true,
  });
  const portFile = join(profileDir, "DevToolsActivePort");
  for (let i = 0; i < 150 && !existsSync(portFile); i++) {
    if (exited(child)) break;
    await sleep(200);
  }
  if (!existsSync(portFile)) {
    await terminate(child);
    throw new Error(`Chrome did not start (${opts.chrome})`);
  }
  const port = Number(readFileSync(portFile, "utf8").split("\n")[0]);
  return { child, port, stop: () => terminate(child, 5000, true) };
}

export interface MeetingRecorder {
  startedAt: number;
  /** ffmpeg's pid, which also names its process group (it runs detached). */
  pid?: number;
  /** The raw capture ffmpeg writes while recording; removed only after a successful finish. */
  rawPath: string;
  /** Why ffmpeg stopped on its own after it started (not asked to by finish), or null while it runs. */
  failure(): string | null;
  /**
   * Stops and returns the MP4 path and the recording's length in ms. `partial`
   * is true when ffmpeg had already stopped on its own, so the file ends where
   * capture stopped, not where the meeting did.
   */
  finish(output: string): Promise<{ path: string; durationMs: number; partial: boolean }>;
}

/** Starts ffmpeg on the display and the bot's sink. */
export async function startRecorder(opts: {
  xDisplay: string;
  width: number;
  height: number;
  dir: string;
  env: Record<string, string>;
}): Promise<MeetingRecorder> {
  const mkv = join(opts.dir, "meeting.mkv");
  const child = spawn("ffmpeg", recordArgs({ xDisplay: opts.xDisplay, width: opts.width, height: opts.height, output: mkv }), {
    env: { ...process.env, ...opts.env, DISPLAY: opts.xDisplay },
    stdio: ["pipe", "ignore", "pipe"],
    detached: true,
  });
  let stderr = "";
  child.stderr?.on("data", (d: Buffer) => (stderr = (stderr + d.toString()).slice(-4000)));
  const startedAt = Date.now();
  let stopping = false;
  let diedAt: number | null = null;
  let diedWith: string | null = null;
  child.once("exit", (code, signal) => {
    if (stopping) return;
    diedAt = Date.now();
    const tail = stderr.trim().split("\n").slice(-2).join(" ");
    diedWith = `ffmpeg stopped recording (${signal ? `signal ${signal}` : `exit ${code}`})${tail ? `: ${tail}` : ""}`;
  });
  await sleep(1500);
  if (exited(child)) throw new Error(`ffmpeg could not record the meeting: ${stderr.trim() || `exit ${child.exitCode}`}`);
  return {
    startedAt,
    pid: child.pid,
    rawPath: mkv,
    failure: () => diedWith,
    async finish(output: string) {
      stopping = true;
      const partial = diedAt !== null;
      const endedAt = diedAt ?? Date.now();
      if (!exited(child)) {
        const done = new Promise<void>((r) => child.once("exit", () => r()));
        try {
          child.stdin?.write("q");
          child.stdin?.end();
        } catch {
          // already closing
        }
        const timer = setTimeout(() => child.kill("SIGINT"), 8000);
        const hard = setTimeout(() => child.kill("SIGKILL"), 15000);
        await done;
        clearTimeout(timer);
        clearTimeout(hard);
      }
      if (!existsSync(mkv) || statSync(mkv).size === 0) {
        throw new Error(`the meeting recording is empty${stderr.trim() ? `: ${stderr.trim()}` : ""}`);
      }
      const remux = await run("ffmpeg", remuxArgs(mkv, output), process.env);
      if (remux.code !== 0) throw new Error(`ffmpeg could not finish the meeting recording: ${remux.stderr.trim()}`);
      rmSync(mkv, { force: true });
      return { path: output, durationMs: endedAt - startedAt, partial };
    },
  };
}
