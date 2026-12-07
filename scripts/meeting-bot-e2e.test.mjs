#!/usr/bin/env node
// End to end: `clipy meet join` against a local fake meeting page shaped like
// Jitsi Meet (pre-join name field, lobby, chat, participant tiles with a
// speaking indicator) that plays a tone once the bot's notice is in the chat.
// Runs the real Xvfb, PulseAudio, Chrome and ffmpeg; needs no meeting service.
// Skips (exit 0, says why) where those are not installed.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";

const cli = resolve("dist/index.js");
const onPath = (cmd) => (process.env.PATH ?? "").split(delimiter).some((dir) => dir && existsSync(join(dir, cmd)));
const chrome = ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"].find(onPath);
const missing = ["Xvfb", "pulseaudio", "pactl", "ffmpeg", "ffprobe"].filter((cmd) => !onPath(cmd));
if (process.platform !== "linux" || !chrome || missing.length) {
  process.stdout.write(
    `SKIP meeting-bot e2e: needs Linux with Xvfb, PulseAudio, ffmpeg and Chrome (missing: ${[...missing, ...(chrome ? [] : ["chrome"])].join(", ") || process.platform})\n`,
  );
  process.exit(0);
}

const PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>Fake meeting</title>
<style>
  body { font: 16px sans-serif; margin: 0; background: #223; color: #fff; }
  .tile { display: inline-block; width: 300px; height: 200px; margin: 20px; background: #446; border: 6px solid transparent; }
  .tile.activeSpeaker { border-color: #4f4; }
  #chat { position: fixed; right: 0; top: 0; width: 320px; height: 100%; background: #fff; color: #000; }
  textarea { width: 300px; height: 60px; }
  button { font-size: 18px; margin: 8px; }
</style></head><body>
<div id="prejoin" class="premeeting-screen">
  <h1>Join a meeting</h1>
  <input id="premeeting-name-input" placeholder="Enter your name">
  <button aria-label="Join meeting" id="join">Join meeting</button>
</div>
<div id="lobby" hidden>Asking to join meeting... waiting for the moderator</div>
<div id="conf" hidden>
  <button aria-label="Leave the meeting" id="leave">Leave</button>
  <button aria-label="Open chat" id="chatToggle">Chat</button>
  <div>
    <div id="participant_alice" class="tile"><span class="displayname">Alice</span></div>
    <div id="participant_bob" class="tile"><span class="displayname">Bob</span></div>
  </div>
  <div id="chat" hidden><div id="messages"></div><textarea id="chat-input-messagebox"></textarea></div>
</div>
<div id="ended" hidden>The meeting has ended</div>
<script>
const scenario = new URLSearchParams(location.search).get("scenario") || "end";
const log = (entry) => fetch("/log", { method: "POST", body: JSON.stringify(entry) }).catch(() => {});
let me = "";
let started = false;
function addMessage(from, text) {
  const list = document.getElementById("messages");
  if (!list) return;
  const div = document.createElement("div");
  div.className = "chatmessage";
  div.innerHTML = '<span class="display-name"></span>: <span class="usermessage"></span>';
  div.querySelector(".display-name").textContent = from;
  div.querySelector(".usermessage").textContent = text;
  list.appendChild(div);
}
function endMeeting(text) {
  document.getElementById("conf").remove();
  const ended = document.getElementById("ended");
  ended.textContent = text;
  ended.hidden = false;
  log({ type: "ended", text });
}
function startTalking() {
  if (started) return;
  started = true;
  log({ type: "talking" });
  const ctx = new AudioContext();
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.frequency.value = 440;
  gain.gain.value = 0.3;
  osc.connect(gain).connect(ctx.destination);
  osc.start();
  const alice = document.getElementById("participant_alice");
  const bob = document.getElementById("participant_bob");
  let turn = 0;
  const swap = () => {
    if (!document.contains(alice)) return;
    alice.classList.toggle("activeSpeaker", turn % 2 === 0);
    bob.classList.toggle("activeSpeaker", turn % 2 === 1);
    osc.frequency.value = turn % 2 === 0 ? 440 : 660;
    turn++;
  };
  swap();
  setInterval(swap, 2000);
  if (scenario === "end") setTimeout(() => endMeeting("The meeting has ended"), 9000);
  if (scenario === "stop") setTimeout(() => addMessage("Alice", "@clipy stop"), 7000);
}
if (scenario === "noprejoin") {
  // The join screen never comes up: the bot keeps polling for it.
  document.getElementById("prejoin").hidden = true;
  log({ type: "loaded" });
}
if (scenario === "nochat") {
  document.getElementById("chatToggle").remove();
  document.getElementById("chat").remove();
}
addMessage("Bob", "earlier message, before the bot arrived");
document.getElementById("join").addEventListener("click", () => {
  me = document.getElementById("premeeting-name-input").value;
  log({ type: "join", name: me });
  document.getElementById("prejoin").remove();
  document.getElementById("lobby").hidden = false;
  setTimeout(() => {
    document.getElementById("lobby").remove();
    document.getElementById("conf").hidden = false;
    log({ type: "admitted" });
  }, 1500);
});
document.getElementById("leave").addEventListener("click", () => endMeeting("You have left the meeting"));
document.getElementById("chatToggle")?.addEventListener("click", () => { document.getElementById("chat").hidden = false; });
document.getElementById("chat-input-messagebox")?.addEventListener("keydown", (e) => {
  if (e.key !== "Enter") return;
  e.preventDefault();
  const box = e.target;
  const text = box.value.trim();
  if (!text) return;
  if (scenario === "swallow") {
    // The composer empties but the message never reaches the chat.
    box.value = "";
    log({ type: "swallowed", text });
    return;
  }
  addMessage(me, text);
  box.value = "";
  log({ type: "chat", from: me, text, talking: started });
  if (/recording this meeting/.test(text)) setTimeout(startTalking, 500);
});
</script></body></html>`;

const events = [];
const page = createServer((req, res) => {
  if (req.method === "POST" && req.url === "/log") {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      try {
        events.push({ at: Date.now(), ...JSON.parse(body) });
      } catch {}
      res.end("ok");
    });
    return;
  }
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end(PAGE);
});
await new Promise((r) => page.listen(0, "127.0.0.1", r));
const pageUrl = `http://127.0.0.1:${page.address().port}/room`;

// The raw-upload pipeline, as the server speaks it.
const uploads = { initiate: [], chunks: 0, bytes: 0, finalize: 0, complete: [] };
const api = createServer(async (req, res) => {
  const body = await new Promise((r) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => r(Buffer.concat(chunks)));
  });
  const json = () => JSON.parse(body.toString("utf8") || "{}");
  const send = (status, value) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(value));
  };
  if (req.url === "/api/videos/raw-upload/initiate") {
    uploads.initiate.push(json());
    return send(200, { uploadToken: "meet-token", publicId: "meet1" });
  }
  if (req.url === "/api/videos/raw-upload/chunk") {
    uploads.chunks += 1;
    uploads.bytes += body.length;
    return send(200, { ok: true });
  }
  if (req.url === "/api/videos/raw-upload/finalize") {
    uploads.finalize += 1;
    return send(200, { ok: true });
  }
  if (req.url === "/api/videos/raw-upload/complete") {
    uploads.complete.push(json());
    return send(200, { ok: true, publicId: "meet1" });
  }
  send(404, { error: `unexpected ${req.url}` });
});
await new Promise((r) => api.listen(0, "127.0.0.1", r));
const apiUrl = `http://127.0.0.1:${api.address().port}`;

const work = mkdtempSync(join(tmpdir(), "clipy-meet-e2e-"));
const home = join(work, "home");

function runCli(args, timeoutMs = 120_000) {
  return startCli(args, timeoutMs).done;
}

/** Starts the CLI; `child` lets a test send it signals, `done` settles when it exits. */
function startCli(args, timeoutMs = 120_000) {
  const child = spawn(process.execPath, [cli, ...args], {
    env: { ...process.env, NO_COLOR: "1", HOME: home, XDG_CONFIG_HOME: join(home, ".config"), CLIPY_API_KEY: "" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const done = new Promise((resolveRun) => {
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    // SIGTERM first: the CLI leaves the call and stops its Xvfb, PulseAudio and
    // Chrome. SIGKILL would orphan them.
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 30_000).unref();
    }, timeoutMs);
    child.on("exit", (code) => {
      clearTimeout(timer);
      resolveRun({ code, stdout, stderr });
    });
  });
  return { child, done };
}

/** Waits until the fake meeting page has loaded in the bot's browser. */
async function waitForPageLoad() {
  for (let i = 0; i < 120 && !events.some((e) => e.type === "loaded"); i++) await new Promise((r) => setTimeout(r, 250));
  assert.ok(events.some((e) => e.type === "loaded"), "the meeting page loaded");
}

/** Processes still running out of a bot's work folder (its Chrome profile and PulseAudio home). */
function leftovers(dir) {
  const r = spawnSync("pgrep", ["-af", dir], { encoding: "utf8" });
  return (r.stdout ?? "").split("\n").filter((line) => line.trim() && !line.includes("pgrep"));
}

function probe(file) {
  return JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_streams", "-show_format", "-of", "json", file]).toString());
}

function meanVolume(file) {
  const r = spawnSyncText("ffmpeg", ["-hide_banner", "-nostats", "-i", file, "-map", "0:a", "-af", "volumedetect", "-f", "null", "-"]);
  const m = /mean_volume:\s*(-?[\d.]+) dB/.exec(r);
  const max = /max_volume:\s*(-?[\d.]+) dB/.exec(r);
  return { mean: m ? Number(m[1]) : null, max: max ? Number(max[1]) : null };
}

function spawnSyncText(cmd, args) {
  const r = spawnSync(cmd, args, { encoding: "utf8" });
  return `${r.stdout ?? ""}${r.stderr ?? ""}`;
}

let failures = 0;
async function scenario(name, fn) {
  try {
    await fn();
    process.stdout.write(`ok - ${name}\n`);
  } catch (error) {
    failures += 1;
    process.stdout.write(`not ok - ${name}\n${error.stack}\n`);
  }
}

try {
  await scenario("records a meeting until it ends (--no-upload)", async () => {
    events.length = 0;
    const out = join(work, "ended");
    const r = await runCli(["meet", "join", `${pageUrl}?scenario=end`, "--platform", "jitsi", "--name", "Test Owner", "--no-upload", "--out", out, "--alone-timeout", "60", "--json"]);
    assert.equal(r.code, 0, `exit ${r.code}\n${r.stderr}\n${r.stdout}`);
    const result = JSON.parse(r.stdout);
    assert.equal(result.meeting.endReason, "meeting_ended");
    assert.equal(result.meeting.platform, "jitsi");
    assert.equal(result.meeting.botName, "Clipy Notetaker (Test Owner)");
    assert.ok(existsSync(result.file), "the MP4 is kept");
    assert.ok(existsSync(result.speakersFile), "the speaker timeline is kept");
    assert.ok(result.meeting.durationMs > 6000, `duration ${result.meeting.durationMs}`);

    const joined = events.find((e) => e.type === "join");
    assert.equal(joined?.name, "Clipy Notetaker (Test Owner)");
    const consent = events.find((e) => e.type === "chat");
    assert.match(consent?.text ?? "", /^Hi, I'm Clipy Notetaker, recording this meeting for Test Owner\./);
    assert.equal(consent.talking, false, "the notice came before anything was played");

    const info = probe(result.file);
    const video = info.streams.find((s) => s.codec_type === "video");
    const audio = info.streams.find((s) => s.codec_type === "audio");
    assert.equal(video?.codec_name, "h264");
    assert.equal(audio?.codec_name, "aac");
    assert.equal(info.format.format_name.includes("mp4"), true, info.format.format_name);
    const vol = meanVolume(result.file);
    assert.ok(vol.max !== null && vol.max > -30, `audio is not silent: ${JSON.stringify(vol)}`);

    const names = new Set(result.meeting.speakers.map((s) => s.name));
    assert.ok(names.has("Alice") && names.has("Bob"), `speakers ${JSON.stringify(result.meeting.speakers)}`);
    for (const s of result.meeting.speakers) assert.ok(s.endMs > s.startMs && s.startMs >= 0);
    assert.deepEqual(JSON.parse(readFileSync(result.speakersFile, "utf8")).speakers, result.meeting.speakers);
    assert.deepEqual(result.meeting.participants.sort(), ["Alice", "Bob"]);
    process.stdout.write(`  ${result.sizeBytes} bytes, ${result.meeting.durationMs} ms, max volume ${vol.max} dB, ${result.meeting.speakers.length} speaker segments\n`);
  });

  await scenario("\"@clipy stop\" ends it and the recording is uploaded", async () => {
    events.length = 0;
    const r = await runCli([
      "meet", "join", `${pageUrl}?scenario=stop`, "--platform", "jitsi", "--title", "Fake standup",
      "--api-url", apiUrl, "--key", "clipy_test", "--json",
    ]);
    assert.equal(r.code, 0, `exit ${r.code}\n${r.stderr}\n${r.stdout}`);
    const result = JSON.parse(r.stdout);
    assert.equal(result.id, "meet1");
    assert.equal(result.shareUrl, `${apiUrl}/video/meet1`);
    assert.equal(result.contextUrl, `${apiUrl}/video/meet1.arec`);
    assert.equal(result.meeting.endReason, "stop_requested");
    assert.ok(result.sizeBytes > 10_000);
    assert.equal(uploads.initiate.length, 1);
    assert.equal(uploads.initiate[0].sourcePlatform, "cli");
    assert.match(uploads.initiate[0].sourceVersion, /^cli-meet\//);
    assert.ok(uploads.bytes >= result.sizeBytes, `uploaded ${uploads.bytes} multipart bytes for ${result.sizeBytes}`);
    assert.ok(uploads.chunks >= 1);
    assert.equal(uploads.finalize, 1);
    assert.equal(uploads.complete[0].name, "Fake standup");
    assert.equal(uploads.complete[0].nameIsUserProvided, true);
    assert.equal(uploads.complete[0].recordingKind, "discussion_talk");
    const bye = events.filter((e) => e.type === "chat").map((e) => e.text);
    assert.ok(bye.some((t) => /leaving now/.test(t)), `bot said goodbye: ${JSON.stringify(bye)}`);
    assert.ok(bye[0].includes("for the person who invited me"), "no --name: generic consent line");
  });

  await scenario("no chat for guests: leaves and records nothing", async () => {
    const out = join(work, "nochat");
    const r = await runCli(["meet", "join", `${pageUrl}?scenario=nochat`, "--platform", "jitsi", "--no-upload", "--out", out, "--json"], 180_000);
    assert.equal(r.code, 1, `exit ${r.code}\n${r.stderr}`);
    const result = JSON.parse(r.stdout);
    assert.equal(result.recorded, false);
    assert.equal(result.meeting.endReason, "consent_failed");
    assert.ok(!existsSync(join(out, "meeting.mp4")), "nothing recorded");
  });

  await scenario("notice never shows in the chat: leaves and records nothing", async () => {
    const out = join(work, "swallow");
    const r = await runCli(["meet", "join", `${pageUrl}?scenario=swallow`, "--platform", "jitsi", "--no-upload", "--out", out, "--json"], 180_000);
    assert.equal(r.code, 1, `exit ${r.code}\n${r.stderr}`);
    const result = JSON.parse(r.stdout);
    assert.equal(result.recorded, false);
    assert.equal(result.meeting.endReason, "consent_failed");
    assert.ok(!existsSync(join(out, "meeting.mp4")), "nothing recorded");
    assert.ok(events.some((e) => e.type === "swallowed"), "the bot did try to post the notice");
  });

  await scenario("the recorder dies mid-meeting: ends with a partial recording", async () => {
    const out = join(work, "recorder-dies");
    const started = Date.now();
    const run = runCli(["meet", "join", `${pageUrl}?scenario=long`, "--platform", "jitsi", "--no-upload", "--out", out, "--max", "120", "--json"], 180_000);
    // Wait for ffmpeg to write this meeting's raw capture, let it run, then kill it.
    const raw = join(out, ".work", "meeting.mkv");
    for (let i = 0; i < 120 && !existsSync(raw); i++) await new Promise((r) => setTimeout(r, 500));
    assert.ok(existsSync(raw), "recording started");
    await new Promise((r) => setTimeout(r, 4000));
    const killedAt = Date.now();
    spawnSync("pkill", ["-KILL", "-f", raw]);
    const r = await run;
    assert.equal(r.code, 0, `exit ${r.code}\n${r.stderr}\n${r.stdout}`);
    const result = JSON.parse(r.stdout);
    assert.equal(result.meeting.endReason, "recorder_failed");
    assert.equal(result.meeting.partial, true);
    assert.ok(existsSync(result.file), "what was captured is kept");
    assert.ok(result.meeting.durationMs > 2000 && result.meeting.durationMs <= killedAt - started, `duration ${result.meeting.durationMs}`);
    assert.equal(JSON.parse(readFileSync(result.speakersFile, "utf8")).partial, true);
    for (const s of result.meeting.speakers) assert.ok(s.endMs <= result.meeting.durationMs, "speakers stop where capture stopped");
  });

  await scenario("Ctrl-C while waiting for the join screen: leaves at once, never asks to join", async () => {
    events.length = 0;
    const out = join(work, "cancel-prejoin");
    const { child, done } = startCli(["meet", "join", `${pageUrl}?scenario=noprejoin`, "--platform", "jitsi", "--no-upload", "--out", out, "--json"], 180_000);
    await waitForPageLoad();
    await new Promise((r) => setTimeout(r, 1500));
    const sentAt = Date.now();
    child.kill("SIGINT");
    const r = await done;
    assert.ok(Date.now() - sentAt < 20_000, `took ${Date.now() - sentAt} ms to leave`);
    assert.equal(r.code, 1, `exit ${r.code}\n${r.stderr}\n${r.stdout}`);
    const result = JSON.parse(r.stdout);
    assert.equal(result.recorded, false);
    assert.equal(result.meeting.endReason, "left");
    assert.equal(events.some((e) => e.type === "join"), false, "no join request was sent");
    assert.deepEqual(leftovers(out), [], "nothing left running");
  });

  await scenario("a second Ctrl-C quits at once and stops the bot's processes", async () => {
    events.length = 0;
    const out = join(work, "force-quit");
    // No --json: the progress lines on stderr are what this checks.
    const { child, done } = startCli(["meet", "join", `${pageUrl}?scenario=noprejoin`, "--platform", "jitsi", "--no-upload", "--out", out], 180_000);
    await waitForPageLoad();
    child.kill("SIGINT");
    await new Promise((r) => setTimeout(r, 100));
    child.kill("SIGINT");
    const r = await done;
    assert.equal(r.code, 130, `exit ${r.code}\n${r.stderr}\n${r.stdout}`);
    assert.match(r.stderr, /press Ctrl-C again/);
    assert.match(r.stderr, /quitting now/);
    await new Promise((r2) => setTimeout(r2, 1500));
    assert.deepEqual(leftovers(out), [], "Chrome and PulseAudio were stopped");
  });

  await scenario("refuses a link that is not a meeting", async () => {
    const r = await runCli(["meet", "join", "https://example.com/x", "--no-upload"]);
    assert.equal(r.code, 2);
    assert.match(r.stderr, /--platform jitsi/);
  });
} finally {
  page.close();
  api.close();
  rmSync(work, { recursive: true, force: true });
}

if (failures) {
  process.stdout.write(`meeting-bot e2e: ${failures} failed\n`);
  process.exit(1);
}
process.stdout.write("meeting-bot e2e: all passed\n");
