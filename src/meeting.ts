/**
 * `clipy meet join`: a bot that joins a meeting as a guest on a private X
 * display, posts a recording notice in the meeting chat, records the call's
 * picture and sound, and hands back an MP4 plus a speaker timeline. The caller
 * uploads the file through the normal raw-upload pipeline.
 */

import { existsSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CdpConnection } from "./cdpClient.js";
import { startVirtualDisplay, type VirtualDisplay } from "./linuxScreen.js";
import {
  ADAPTERS,
  CallPage,
  leaveCall,
  leaveSignals,
  runSession,
  signalExitCode,
  type EndReason,
  type MeetingPlatform,
} from "./meetingBot.js";
import {
  consentLine,
  launchChrome,
  meetingDisplayName,
  speakerSegments,
  startPulse,
  startRecorder,
  type ChromeProcess,
  type MeetingRecorder,
  type PulseServer,
  type SpeakerSample,
  type SpeakerSegment,
} from "./meetingCapture.js";

export interface JoinMeetingOptions {
  url: string;
  platform: MeetingPlatform;
  /** Whose meeting this is, shown in the bot's name and consent line. */
  owner?: string;
  maxMs: number;
  lobbyMs: number;
  aloneMs: number;
  /** A Chrome profile already signed in to Google (Meet refuses many guests from servers). */
  profileDir?: string;
  chrome: string;
  width: number;
  height: number;
  /** Where the MP4 and its sidecar are written. */
  outDir: string;
  log: (message: string) => void;
}

export interface JoinMeetingResult {
  platform: MeetingPlatform;
  endReason: EndReason;
  /** The bot's name in the meeting. */
  botName: string;
  /** Null when nothing was recorded (the bot never got in, or could not post its notice). */
  file: string | null;
  sidecar: string | null;
  sizeBytes: number;
  durationMs: number;
  speakers: SpeakerSegment[];
  participants: string[];
  /** What the bot saw when it gave up without recording (lobby, refusal, error page). */
  screenshot: string | null;
  /** Set when the bot crashed: what went wrong. */
  error?: string;
  /**
   * The raw capture (Matroska), kept when the meeting was recorded but the MP4
   * could not be finished. It holds the whole meeting and plays in most players.
   */
  rawFile?: string;
  /**
   * True when recording stopped on its own before the bot left (the encoder
   * died): the file and speaker timeline cover only what was captured.
   */
  partial?: boolean;
}

const PHASE_TEXT: Record<string, string> = {
  joining: "opening the meeting link…",
  lobby: "waiting in the lobby for the host to let the bot in…",
  in_meeting: "in the meeting; posting the recording notice in the chat…",
  recording: "recording. Type \"@clipy stop\" in the meeting chat, or press Ctrl-C, to stop.",
};

export async function joinMeeting(opts: JoinMeetingOptions): Promise<JoinMeetingResult> {
  mkdirSync(opts.outDir, { recursive: true });
  const work = join(opts.outDir, ".work");
  mkdirSync(work, { recursive: true });
  const botName = meetingDisplayName(opts.owner);
  const participants = new Set<string>();
  const samples: SpeakerSample[] = [];
  let display: VirtualDisplay | null = null;
  let pulse: PulseServer | null = null;
  let chrome: ChromeProcess | null = null;
  let conn: CdpConnection | null = null;
  let page: CallPage | null = null;
  let recorder: MeetingRecorder | null = null;
  let speakerTimer: ReturnType<typeof setInterval> | null = null;
  let finished: { path: string; durationMs: number; partial: boolean } | null = null;
  let recordingEndedAt = 0;
  let endReason: EndReason = "crashed";
  let error: string | undefined;
  let screenshot: string | null = null;
  let rawFile: string | undefined;
  const output = join(opts.outDir, "meeting.mp4");
  let cleaningUp = false;

  // Ctrl-C or SIGTERM: the first leaves the call and cleans up (the pre-join
  // screen, the lobby and the recording all check it). A second one quits at
  // once, stopping the bot's own browser, audio server, recorder and display
  // on the way out, since they run in their own process groups and would
  // otherwise outlive the CLI.
  const stopSignals = leaveSignals({
    leave() {
      opts.log(cleaningUp ? "finishing up… (press Ctrl-C again to quit at once)" : "leaving the meeting… (press Ctrl-C again to quit at once)");
    },
    force(signal) {
      const active = recorder as MeetingRecorder | null;
      const kept = finished ? `; the recording is at ${(finished as { path: string }).path}` : active ? `; the raw recording so far is at ${active.rawPath}` : "";
      opts.log(`quitting now without leaving the call cleanly${kept}`);
      const kill = (pid: number | undefined, sig: NodeJS.Signals, group: boolean) => {
        if (!pid) return;
        try {
          process.kill(group ? -pid : pid, sig);
        } catch {
          // already gone
        }
      };
      // ffmpeg gets SIGTERM so it closes the raw capture it is writing.
      kill(active?.pid, "SIGTERM", true);
      kill(chrome?.child.pid, "SIGKILL", true);
      kill(pulse?.pid, "SIGKILL", true);
      kill(display?.compositorPid, "SIGTERM", false);
      kill(display?.pid, "SIGTERM", true);
      process.exit(signalExitCode(signal));
    },
  });
  const onSignal = (signal: NodeJS.Signals) => stopSignals.handle(signal);
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  const stopRecording = async () => {
    if (speakerTimer) clearInterval(speakerTimer);
    speakerTimer = null;
    if (recorder && !finished) {
      const active: MeetingRecorder = recorder;
      finished = await active.finish(output);
      // The recording's own end: when ffmpeg died, not when the bot noticed.
      recordingEndedAt = active.startedAt + finished.durationMs;
    }
  };

  try {
    display = await startVirtualDisplay({ width: opts.width, height: opts.height }, undefined, undefined, { detached: true });
    pulse = await startPulse(work);
    chrome = await launchChrome({
      chrome: opts.chrome,
      dir: work,
      display: display.display,
      width: opts.width,
      height: opts.height,
      profileDir: opts.profileDir,
      env: pulse.env,
    });
    conn = await CdpConnection.connect(chrome.port);
    page = await CallPage.attach(conn, opts.platform, botName);
    const activePage = page;
    const activeDisplay = display;
    const activePulse = pulse;
    endReason = await runSession({
      config: {
        url: opts.url,
        platform: opts.platform,
        name: botName,
        consent: consentLine(opts.owner),
        maxMs: opts.maxMs,
        lobbyMs: opts.lobbyMs,
        aloneMs: opts.aloneMs,
        signedIn: Boolean(opts.profileDir),
      },
      page: activePage,
      adapter: ADAPTERS[opts.platform],
      emit(type, data = {}) {
        if (type === "phase" && typeof data.phase === "string" && PHASE_TEXT[data.phase]) opts.log(PHASE_TEXT[data.phase]);
        if (type === "signed_in") opts.log(`joining as the signed-in account ${String(data.as)}`);
        if (type === "participants" && Array.isArray(data.names)) {
          for (const name of data.names) if (typeof name === "string" && name.trim()) participants.add(name.trim());
        }
        if (type === "chat" && data.stop) opts.log("someone asked the bot to stop.");
      },
      leaveRequested: stopSignals.requested,
      async startCapture() {
        // Read the speaker from the moment recording starts: ffmpeg takes a
        // second or two to come up, and that stretch is on the recording.
        speakerTimer = setInterval(() => {
          activePage
            .speaker()
            .then((name) => {
              if (!samples.length || samples[samples.length - 1].name !== name) samples.push({ at: Date.now(), name });
            })
            .catch(() => {});
        }, 500);
        try {
          recorder = await startRecorder({
            xDisplay: activeDisplay.display,
            width: opts.width,
            height: opts.height,
            dir: work,
            env: activePulse.env,
          });
        } catch (e) {
          clearInterval(speakerTimer);
          speakerTimer = null;
          throw e;
        }
        return { stop: stopRecording, failed: () => (recorder as MeetingRecorder | null)?.failure() ?? null };
      },
    });
  } catch (e) {
    endReason = "crashed";
    error = (e as Error).message;
  } finally {
    // The signal handlers stay on through cleanup: a first Ctrl-C here lets it
    // finish, a second quits at once instead of being swallowed.
    cleaningUp = true;
    try {
      await stopRecording();
    } catch (e) {
      error ??= (e as Error).message;
    }
    // Everything below is cleanup and recovery. Each step is best effort, so a
    // full disk or a dead browser in one cannot skip leaving the call, stopping
    // Chrome, PulseAudio and Xvfb, or keeping the raw recording.
    if (page && !finished) {
      try {
        const shot = await page.screenshot();
        if (shot) {
          const path = join(opts.outDir, "last-screen.png");
          writeFileSync(path, shot);
          screenshot = path;
        }
      } catch {
        // A diagnostic picture is never worth more than the cleanup after it.
      }
    }
    if (page && endReason !== "meeting_ended" && endReason !== "removed") {
      await leaveCall(page, ADAPTERS[opts.platform]).catch(() => {});
      await new Promise((r) => setTimeout(r, 1000));
    }
    try {
      conn?.close();
    } catch {
      // The connection is going away with Chrome anyway.
    }
    await chrome?.stop().catch(() => {});
    await pulse?.stop().catch(() => {});
    await display?.stop().catch(() => {});
    // A recording that ran but could not be finished keeps its raw capture:
    // it is the only copy of the meeting, so it moves out of the work folder.
    const raw = (recorder as MeetingRecorder | null)?.rawPath;
    let rawExists = false;
    try {
      rawExists = Boolean(!finished && raw && existsSync(raw) && statSync(raw).size > 0);
    } catch {
      rawExists = Boolean(!finished && raw);
    }
    if (rawExists && raw) {
      try {
        rawFile = join(opts.outDir, "meeting.mkv");
        renameSync(raw, rawFile);
      } catch (e) {
        rawFile = raw;
        error ??= `could not move the raw recording: ${(e as Error).message}`;
      }
    }
    try {
      if (!rawFile || rawFile !== raw) rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      // A leftover browser profile is not worth failing a finished recording over.
    }
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }

  const done = finished as { path: string; durationMs: number; partial: boolean } | null;
  if (done?.partial) error ??= (recorder as MeetingRecorder | null)?.failure() ?? "recording stopped on its own";
  const startedAt = (recorder as MeetingRecorder | null)?.startedAt ?? 0;
  const speakers = done ? speakerSegments(samples, startedAt, recordingEndedAt || startedAt + done.durationMs) : [];
  let sidecar: string | null = null;
  if (done) {
    const sidecarPath = join(opts.outDir, "meeting.speakers.json");
    try {
      const timeline = {
        version: 1,
        platform: opts.platform,
        botName,
        endReason,
        recordingStartedAt: new Date(startedAt).toISOString(),
        durationMs: done.durationMs,
        ...(done.partial ? { partial: true } : {}),
        participants: [...participants],
        speakers,
      };
      writeFileSync(sidecarPath, `${JSON.stringify(timeline, null, 2)}\n`);
      sidecar = sidecarPath;
    } catch (e) {
      // The speakers are still in the result; a full disk must not lose the recording.
      error ??= `could not write the speaker timeline: ${(e as Error).message}`;
    }
  }
  return {
    platform: opts.platform,
    endReason,
    botName,
    file: done?.path ?? null,
    sidecar,
    sizeBytes: done ? statSync(done.path).size : 0,
    durationMs: done?.durationMs ?? 0,
    speakers,
    participants: [...participants],
    screenshot,
    ...(error ? { error } : {}),
    ...(rawFile ? { rawFile } : {}),
    ...(done?.partial ? { partial: true } : {}),
  };
}
