#!/usr/bin/env node
// Unit tests for the meeting bot's pure parts: link parsing, names and wording,
// the stop command, process arguments and the speaker timeline.
import assert from "node:assert/strict";
import {
  chromeArgs,
  consentLine,
  END_REASON_TEXT,
  endedAfterRecording,
  meetingDisplayName,
  MEETING_SINK,
  parseMeetingLink,
  pulseEnv,
  pulseServerArgs,
  recordArgs,
  remuxArgs,
  speakerSegments,
} from "../dist/meetingCapture.js";
import { ADAPTERS, isStopCommand, leaveSignals, runSession, sendChat, signalExitCode, teamsSafeName } from "../dist/meetingBot.js";

let passed = 0;
function test(name, fn) {
  fn();
  passed += 1;
  process.stdout.write(`ok - ${name}\n`);
}
async function asyncTest(name, fn) {
  await fn();
  passed += 1;
  process.stdout.write(`ok - ${name}\n`);
}

test("platform detection from the link", () => {
  assert.deepEqual(parseMeetingLink("https://meet.google.com/abc-defg-hij"), {
    ok: true,
    platform: "meet",
    url: "https://meet.google.com/abc-defg-hij",
  });
  assert.equal(parseMeetingLink("https://teams.microsoft.com/l/meetup-join/19%3ameeting_x/0?context=%7b%7d").platform, "teams");
  assert.equal(parseMeetingLink("https://teams.live.com/meet/9876543210?p=abc").platform, "teams");
  assert.equal(parseMeetingLink("https://meet.jit.si/ClipyStandup").platform, "jitsi");
  assert.equal(parseMeetingLink("https://8x8.vc/team/room").ok, false, "8x8 rooms take one path segment");
  assert.equal(parseMeetingLink("https://meet.google.com/landing").ok, false);
  const zoom = parseMeetingLink("https://us02web.zoom.us/j/123");
  assert.equal(zoom.ok, false);
  assert.match(zoom.error, /Zoom/);
  assert.equal(parseMeetingLink("http://meet.jit.si/Room").ok, false, "plain http needs --platform");
  assert.equal(parseMeetingLink("not a url").ok, false);
  assert.equal(parseMeetingLink("https://user:pw@meet.jit.si/Room").ok, false);
  assert.equal(parseMeetingLink("https://example.com/room").ok, false);
});

test("--platform overrides detection and allows http", () => {
  assert.deepEqual(parseMeetingLink("http://127.0.0.1:8080/room?scenario=end", "jitsi"), {
    ok: true,
    platform: "jitsi",
    url: "http://127.0.0.1:8080/room?scenario=end",
  });
  assert.equal(parseMeetingLink("https://jitsi.example.org/a/b", "jitsi").ok, true);
  assert.equal(parseMeetingLink("ftp://example.com/x", "jitsi").ok, false);
});

test("bot name and consent line", () => {
  assert.equal(meetingDisplayName("Shubh"), "Clipy Notetaker (Shubh)");
  assert.equal(meetingDisplayName(""), "Clipy Notetaker (notes)");
  assert.equal(meetingDisplayName(undefined), "Clipy Notetaker (notes)");
  assert.equal(meetingDisplayName("  A   very\nlong name ".repeat(5)).length <= "Clipy Notetaker ()".length + 40, true);
  assert.equal(
    consentLine("Shubh"),
    'Hi, I\'m Clipy Notetaker, recording this meeting for Shubh. Type "@clipy stop" and I\'ll leave.',
  );
  assert.match(consentLine(undefined), /for the person who invited me\./);
  assert.ok(!consentLine("x").includes("\u2014"), "no em dash in the consent line");
});

test("stop command", () => {
  assert.equal(isStopCommand("@clipy stop"), true);
  assert.equal(isStopCommand("hey @Clipy, leave please"), true);
  assert.equal(isStopCommand("@clipy: stop"), true);
  assert.equal(isStopCommand("@clipy is great"), false);
  assert.equal(isStopCommand("email me at a@clipy stop"), false, "an address is not a mention");
  assert.equal(isStopCommand("stop"), false);
});

test("Teams-safe guest name", () => {
  assert.equal(teamsSafeName("Clipy Notetaker (Shubh)"), "Clipy Notetaker Shubh");
  assert.equal(teamsSafeName("(((("), "Notes");
});

test("end reasons: wording and whether a recording exists", () => {
  for (const [reason, text] of Object.entries(END_REASON_TEXT)) {
    assert.ok(text.length > 0, reason);
    assert.ok(!text.includes("\u2014"), `no em dash in ${reason}`);
  }
  assert.equal(endedAfterRecording("meeting_ended"), true);
  assert.equal(endedAfterRecording("stop_requested"), true);
  assert.equal(endedAfterRecording("alone"), true);
  assert.equal(endedAfterRecording("consent_failed"), false);
  assert.equal(endedAfterRecording("lobby_timeout"), false);
  assert.equal(endedAfterRecording("meet_refused"), false);
  assert.match(END_REASON_TEXT.meet_refused, /--profile-dir/);
});

test("PulseAudio: a private server with one null sink", () => {
  const args = pulseServerArgs("/tmp/bot");
  assert.ok(args.includes("-n"), "no default config: nothing but the bot's own modules");
  assert.ok(args.includes("--daemonize=no"));
  assert.ok(args.includes("--exit-idle-time=-1"));
  assert.ok(args.some((a) => a === "module-native-protocol-unix auth-anonymous=1 socket=/tmp/bot/pulse.sock"));
  assert.ok(args.some((a) => a.startsWith(`module-null-sink sink_name=${MEETING_SINK} `)));
  const env = pulseEnv("/tmp/bot");
  assert.equal(env.PULSE_SERVER, "unix:/tmp/bot/pulse.sock");
  assert.equal(env.PULSE_SINK, MEETING_SINK);
});

test("Chrome: muted fake devices, no sandbox flag unless root", () => {
  const base = { profileDir: "/p", width: 1280, height: 720, silenceWav: "/m/s.wav", blackY4m: "/m/b.y4m" };
  const args = chromeArgs({ ...base, noSandbox: false });
  assert.ok(args.includes("--user-data-dir=/p"));
  assert.ok(args.includes("--remote-debugging-port=0"));
  assert.ok(args.includes("--window-size=1280,720"));
  assert.ok(args.includes("--use-file-for-fake-audio-capture=/m/s.wav"));
  assert.ok(args.includes("--use-file-for-fake-video-capture=/m/b.y4m"));
  assert.ok(args.includes("--autoplay-policy=no-user-gesture-required"));
  assert.ok(args.includes("--kiosk"), "no browser UI on the recording");
  assert.ok(!args.includes("--no-sandbox"));
  assert.equal(args.at(-1), "about:blank");
  assert.ok(chromeArgs({ ...base, noSandbox: true }).includes("--no-sandbox"));
});

test("ffmpeg: display plus the sink's monitor into H.264 + AAC", () => {
  const args = recordArgs({ xDisplay: ":93", width: 1280, height: 720, output: "/w/meeting.mkv" });
  const at = (flag, from = 0) => args.indexOf(flag, from);
  assert.equal(args[at("-f") + 1], "x11grab");
  assert.equal(args[at("-video_size") + 1], "1280x720");
  assert.equal(args[at("-i") + 1], ":93+0,0");
  const pulse = args.indexOf("pulse");
  assert.ok(pulse > 0 && args[pulse - 1] === "-f");
  assert.equal(args[at("-i", pulse) + 1], `${MEETING_SINK}.monitor`);
  assert.equal(args[at("-c:v") + 1], "libx264");
  assert.equal(args[at("-c:a") + 1], "aac");
  assert.equal(args[at("-map") + 1], "0:v");
  assert.equal(args[at("-map", at("-map") + 1) + 1], "1:a");
  assert.equal(args.at(-2), "matroska");
  assert.equal(args.at(-1), "/w/meeting.mkv");
  assert.equal(args[at("-framerate") + 1], "15");
  assert.deepEqual(remuxArgs("/w/a.mkv", "/w/a.mp4"), [
    "-hide_banner", "-loglevel", "error", "-y", "-i", "/w/a.mkv", "-c", "copy", "-movflags", "+faststart", "-f", "mp4", "/w/a.mp4",
  ]);
});

test("speaker timeline: segments on the recording's clock", () => {
  const t0 = 1_000_000;
  const samples = [
    { at: t0 - 5_000, name: "Alice" }, // before recording: counts from 0
    { at: t0 + 3_000, name: null },
    { at: t0 + 3_500, name: "Alice" }, // short pause: merged
    { at: t0 + 6_000, name: "Bob" },
    { at: t0 + 6_100, name: "Alice" }, // a 100 ms blip of Bob: dropped
    { at: t0 + 9_000, name: null },
    { at: t0 + 15_000, name: "Bob" }, // long gap: a new segment
  ];
  assert.deepEqual(speakerSegments(samples, t0, t0 + 20_000), [
    { name: "Alice", startMs: 0, endMs: 9_000 },
    { name: "Bob", startMs: 15_000, endMs: 20_000 },
  ]);
});

test("speaker timeline: alternating speakers, trimming, empty input", () => {
  const t0 = 50;
  const samples = [
    { at: t0 + 0, name: " Alice  " },
    { at: t0 + 2_000, name: "Bob" },
    { at: t0 + 4_000, name: "Alice" },
  ];
  assert.deepEqual(speakerSegments(samples, t0, t0 + 5_000), [
    { name: "Alice", startMs: 0, endMs: 2_000 },
    { name: "Bob", startMs: 2_000, endMs: 4_000 },
    { name: "Alice", startMs: 4_000, endMs: 5_000 },
  ]);
  assert.deepEqual(speakerSegments([], t0, t0 + 5_000), []);
  assert.deepEqual(speakerSegments([{ at: t0 + 6_000, name: "Late" }], t0, t0 + 5_000), [], "after the recording ended");
  assert.deepEqual(
    speakerSegments([{ at: t0, name: "A" }, { at: t0 + 100, name: null }], t0, t0 + 5_000),
    [],
    "shorter than the minimum",
  );
});

/** A fake call page: `posts` decides whether a sent line shows up in the chat list. */
function fakePage({ composer = true, posts = true, chatReadable = true } = {}) {
  const lines = [{ key: "0|Bob|hello", from: "Bob", text: "hello" }];
  let typed = "";
  return {
    exists: async () => composer,
    click: async () => false,
    op: async (a) => {
      if (a.op === "chat") return chatReadable ? [...lines] : null;
      if (a.op === "click") return false;
      return null;
    },
    type: async (_spec, text) => { if (!composer) return false; typed = text; return true; },
    enter: async () => {
      if (posts && typed) lines.push({ key: `${lines.length}|me|${typed}`, from: "me", text: typed });
      typed = "";
    },
  };
}

const NOTICE = "Hi, I'm Clipy Notetaker, recording this meeting for Shubh. Type \"@clipy stop\" and I'll leave.";
await asyncTest("sendChat confirms the line in the chat list", async () => {
  assert.equal(await sendChat(fakePage(), ADAPTERS.jitsi, NOTICE, 600), true);
});
await asyncTest("sendChat fails closed when the line never appears", async () => {
  assert.equal(await sendChat(fakePage({ posts: false }), ADAPTERS.jitsi, NOTICE, 600), false, "composer cleared, no message");
  assert.equal(await sendChat(fakePage({ composer: false }), ADAPTERS.jitsi, NOTICE, 600), false, "no composer");
  assert.equal(await sendChat(fakePage({ chatReadable: false }), ADAPTERS.jitsi, NOTICE, 600), false, "chat list unreadable");
});

/** A fake meeting for runSession: already in the call, with Bob in it and a chat list. */
function fakeMeeting({ history = [] } = {}) {
  const lines = history.map((text, i) => ({ key: `h${i}|Bob|${text}`, from: "Bob", text }));
  let typed = "";
  const page = {
    goto: async () => {},
    probe: async () => ({ inMeeting: true, others: 1, names: ["Bob"] }),
    exists: async () => true,
    click: async () => false,
    op: async (a) => (a.op === "chat" ? [...lines] : null),
    type: async (_spec, text) => { typed = text; return true; },
    enter: async () => {
      if (typed) lines.push({ key: `${lines.length}|Clipy Notetaker (Shubh)|${typed}`, from: "Clipy Notetaker (Shubh)", text: typed });
      typed = "";
    },
  };
  const adapter = { ...ADAPTERS.jitsi, url: (link) => link, prejoin: async () => {}, settle: async () => {} };
  const say = (from, text) => lines.push({ key: `${lines.length}|${from}|${text}`, from, text });
  return { page, adapter, say };
}

function sessionConfig(maxMs) {
  return { url: "https://meet.jit.si/x", platform: "jitsi", name: "Clipy Notetaker (Shubh)", consent: NOTICE, maxMs, lobbyMs: 5_000, aloneMs: 60_000, signedIn: false };
}

await asyncTest("runSession: \"@clipy stop\" sent while capture starts is honoured", async () => {
  const { page, adapter, say } = fakeMeeting({ history: ["@clipy stop"] });
  let stopped = false;
  const reason = await runSession({
    config: sessionConfig(20_000),
    emit: () => {},
    page,
    adapter,
    leaveRequested: () => false,
    pause: () => new Promise((r) => setTimeout(r, 5)),
    async startCapture() {
      say("Bob", "@clipy stop");
      return { stop: async () => { stopped = true; } };
    },
  });
  assert.equal(reason, "stop_requested");
  assert.ok(stopped, "capture was stopped");
});

await asyncTest("runSession: a stop command already in the chat before the notice is history", async () => {
  const { page, adapter } = fakeMeeting({ history: ["@clipy stop"] });
  const reason = await runSession({
    config: sessionConfig(300),
    emit: () => {},
    page,
    adapter,
    leaveRequested: () => false,
    pause: () => new Promise((r) => setTimeout(r, 5)),
    startCapture: async () => ({ stop: async () => {} }),
  });
  assert.equal(reason, "max_length");
});

await asyncTest("runSession: a recorder that dies mid-meeting ends the session", async () => {
  const { page, adapter } = fakeMeeting();
  let polls = 0;
  const events = [];
  const reason = await runSession({
    config: sessionConfig(20_000),
    emit: (type, data) => events.push({ type, ...data }),
    page,
    adapter,
    leaveRequested: () => false,
    pause: () => new Promise((r) => setTimeout(r, 5)),
    startCapture: async () => ({ stop: async () => {}, failed: () => (++polls > 2 ? "ffmpeg stopped recording (signal SIGKILL)" : null) }),
  });
  assert.equal(reason, "recorder_failed");
  assert.ok(events.some((e) => e.type === "recorder_failed"));
  assert.ok(endedAfterRecording("recorder_failed"));
  assert.ok(END_REASON_TEXT.recorder_failed.length > 0);
});

await asyncTest("runSession: a stop sent between a timed-out notice and its retry is honoured", async () => {
  const { page, adapter, say } = fakeMeeting();
  const origEnter = page.enter;
  let enters = 0;
  page.enter = async () => {
    enters += 1;
    if (enters === 1) {
      // The first notice never shows up in time; someone opts out meanwhile.
      say("Bob", "@clipy stop");
      return;
    }
    return origEnter();
  };
  let stopped = false;
  const reason = await runSession({
    config: sessionConfig(20_000),
    emit: () => {},
    page,
    adapter,
    leaveRequested: () => false,
    pause: () => new Promise((r) => setTimeout(r, 5)),
    startCapture: async () => ({ stop: async () => { stopped = true; } }),
  });
  assert.equal(reason, "stop_requested");
  assert.ok(stopped, "capture was stopped");
});

await asyncTest("runSession: a cancel before capture starts never records", async () => {
  const { page, adapter } = fakeMeeting();
  let started = false;
  const reason = await runSession({
    config: sessionConfig(20_000),
    emit: () => {},
    page,
    adapter,
    leaveRequested: () => true,
    pause: () => new Promise((r) => setTimeout(r, 5)),
    startCapture: async () => { started = true; return { stop: async () => {} }; },
  });
  assert.equal(reason, "left");
  assert.equal(started, false, "capture never started");
});

await asyncTest("runSession: a cancel while the notice is confirmed never records", async () => {
  const { page, adapter } = fakeMeeting();
  let cancelled = false;
  const origType = page.type;
  page.type = async (spec, text) => { cancelled = true; return origType(spec, text); };
  let started = false;
  const reason = await runSession({
    config: sessionConfig(20_000),
    emit: () => {},
    page,
    adapter,
    leaveRequested: () => cancelled,
    pause: () => new Promise((r) => setTimeout(r, 5)),
    startCapture: async () => { started = true; return { stop: async () => {} }; },
  });
  assert.equal(reason, "left");
  assert.equal(started, false, "capture never started");
});

await asyncTest("runSession: \"@clipy stop\" stops capture before the farewell, even when it is swallowed", async () => {
  const { page, adapter, say } = fakeMeeting();
  const order = [];
  let recording = false;
  const origType = page.type;
  page.type = async (spec, text) => {
    if (/leaving now/i.test(text)) {
      order.push(recording ? "farewell-while-recording" : "farewell-after-stop");
      return false;
    }
    return origType(spec, text);
  };
  const reason = await runSession({
    config: sessionConfig(20_000),
    emit: () => {},
    page,
    adapter,
    leaveRequested: () => false,
    pause: () => new Promise((r) => setTimeout(r, 5)),
    async startCapture() {
      recording = true;
      say("Bob", "@clipy stop");
      return { stop: async () => { recording = false; order.push("stopped"); } };
    },
  });
  assert.equal(reason, "stop_requested");
  assert.deepEqual(order, ["stopped", "farewell-after-stop"]);
});

/**
 * A fake pre-join screen. `nameField` says whether the name box is showing;
 * every type, click and Enter is recorded so a test can prove no join request
 * went out.
 */
function fakePrejoinPage({ nameField = false, onType = () => {} } = {}) {
  const actions = [];
  const isJoin = (spec) =>
    /join meeting/i.test(spec?.css ?? "") || /join now|ask to join/i.test(spec?.text ?? "");
  const page = {
    actions,
    polls: 0,
    joinRequested: () => actions.some((a) => a.kind === "enter" || (a.kind === "click" && isJoin(a.spec))),
    probe: async () => {
      page.polls += 1;
      return { inMeeting: false, lobby: false, denied: false, removed: false, ended: false, blocked: false, others: null, names: [] };
    },
    exists: async (spec) => {
      if (/name/i.test(spec?.css ?? "")) return nameField;
      return isJoin(spec);
    },
    op: async () => null,
    click: async (spec) => { actions.push({ kind: "click", spec }); return true; },
    type: async (spec, text) => { actions.push({ kind: "type", spec, text }); onType(); return true; },
    enter: async () => { actions.push({ kind: "enter" }); },
  };
  return page;
}

for (const platform of ["jitsi", "meet", "teams"]) {
  await asyncTest(`${platform} prejoin: a cancel while waiting for the join screen stops before Join`, async () => {
    const page = fakePrejoinPage();
    const started = Date.now();
    const result = await ADAPTERS[platform].prejoin(page, "Clipy Notetaker (Shubh)", Date.now() + 90_000, () => {}, () => page.polls >= 2);
    assert.equal(result, "left");
    assert.ok(Date.now() - started < 5_000, "returned promptly, not after the 90 s wait");
    assert.equal(page.actions.some((a) => a.kind === "type"), false, "the name was never typed");
    assert.equal(page.joinRequested(), false, "no join request");
  });

  await asyncTest(`${platform} prejoin: a cancel after the name is typed still stops before Join`, async () => {
    let cancelled = false;
    const page = fakePrejoinPage({ nameField: true, onType: () => { cancelled = true; } });
    const result = await ADAPTERS[platform].prejoin(page, "Clipy Notetaker (Shubh)", Date.now() + 90_000, () => {}, () => cancelled);
    assert.equal(result, "left");
    assert.equal(page.joinRequested(), false, "no join request");
  });
}

await asyncTest("runSession: a cancel during prejoin polling ends the session promptly with no join or capture", async () => {
  const page = fakePrejoinPage();
  page.goto = async () => {};
  let started = false;
  const t0 = Date.now();
  const reason = await runSession({
    config: sessionConfig(20_000),
    emit: () => {},
    page,
    adapter: ADAPTERS.jitsi,
    leaveRequested: () => page.polls >= 2,
    pause: () => new Promise((r) => setTimeout(r, 5)),
    startCapture: async () => { started = true; return { stop: async () => {} }; },
  });
  assert.equal(reason, "left");
  assert.ok(Date.now() - t0 < 5_000, "cancellation reached cleanup promptly");
  assert.equal(page.joinRequested(), false, "no join request");
  assert.equal(started, false, "capture never started");
});

test("leave signals: the first asks to leave, later ones force a quit", () => {
  const calls = [];
  const signals = leaveSignals({
    leave: (sig) => calls.push(["leave", sig]),
    force: (sig) => calls.push(["force", sig]),
  });
  assert.equal(signals.requested(), false);
  signals.handle("SIGINT");
  assert.equal(signals.requested(), true);
  assert.deepEqual(calls, [["leave", "SIGINT"]]);
  signals.handle("SIGINT");
  assert.deepEqual(calls, [["leave", "SIGINT"], ["force", "SIGINT"]], "the second Ctrl-C is not swallowed");
  signals.handle("SIGTERM");
  assert.deepEqual(calls.at(-1), ["force", "SIGTERM"]);
  assert.equal(signalExitCode("SIGINT"), 130);
  assert.equal(signalExitCode("SIGTERM"), 143);
  assert.equal(signalExitCode("SIGHUP"), 129);
});

process.stdout.write(`meeting-bot unit tests: ${passed} passed\n`);
