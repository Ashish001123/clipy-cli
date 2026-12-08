#!/usr/bin/env node
/**
 * Playlist import, title-named bundle folders, and --frame-at.
 *
 * yt-dlp is stubbed on PATH (HOME points at a scratch dir so the managed copy
 * cannot win the lookup). The stub answers the flat playlist listing, the
 * per-video metadata read and the caption download, and logs every call.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const cli = join(here, "..", "dist", "index.js");

const dir = mkdtempSync(join(tmpdir(), "clipy-playlist-"));
const home = join(dir, "home");
const binDir = join(dir, "bin");
mkdirSync(home);
mkdirSync(binDir);
const argvLog = join(dir, "yt-dlp-argv.log");

const PLAYLIST_ID = "PLtestPlaylist123";
const VIDEOS = {
  aaaaaaaaaaa: { title: "Install Hermes: step 1/3", duration: 61, upload_date: "20260102" },
  bbbbbbbbbbb: { title: "Configure the agent", duration: 125, upload_date: "20260109" },
  // No captions at all: must fail on its own without stopping the run.
  ccccccccccc: { title: "Q&A (no captions)", duration: 30, upload_date: "20260116", noCaptions: true },
};
const PLAYLIST = {
  id: PLAYLIST_ID,
  title: "Hermes Agent Masterclass",
  channel: "Tonbi AI Garage",
  entries: [
    { id: "aaaaaaaaaaa", title: VIDEOS.aaaaaaaaaaa.title, duration: 61 },
    { id: "xxxxxxxxxxx", title: "[Private video]", duration: null },
    { id: "bbbbbbbbbbb", title: VIDEOS.bbbbbbbbbbb.title, duration: 125 },
    { id: "ccccccccccc", title: VIDEOS.ccccccccccc.title, duration: 30 },
  ],
};

writeFileSync(
  join(binDir, "yt-dlp"),
  `#!/usr/bin/env node
import { appendFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(argvLog)}, JSON.stringify(args) + "\\n");
const videos = ${JSON.stringify(VIDEOS)};
const url = args[args.length - 1];
if (args.includes("--flat-playlist")) {
  if (!url.includes("list=${PLAYLIST_ID}")) { process.stderr.write("ERROR: not our playlist\\n"); process.exit(1); }
  process.stdout.write(JSON.stringify(${JSON.stringify(PLAYLIST)}));
  process.exit(0);
}
const id = new URL(url).searchParams.get("v");
const v = videos[id];
if (!v) { process.stderr.write("ERROR: unknown video " + id + "\\n"); process.exit(1); }
if (process.env.STUB_SIGNIN === id) {
  process.stderr.write("ERROR: Sign in to confirm you're not a bot\\n");
  process.exit(1);
}
if (args.includes("-J")) {
  process.stdout.write(JSON.stringify({
    id, title: v.title, duration: v.duration, upload_date: v.upload_date,
    description: "Links: https://github.com/example/" + id,
    subtitles: v.noCaptions ? {} : { en: [{}] }, automatic_captions: {},
  }));
  process.exit(0);
}
if (args.includes("--write-subs") || args.includes("--write-auto-subs")) {
  const out = args[args.indexOf("-o") + 1];
  const fmt = args[args.indexOf("--sub-format") + 1];
  if (fmt !== "vtt") process.exit(0);
  writeFileSync(out.replace("%(ext)s", "en.vtt"),
    "WEBVTT\\n\\n00:00:00.000 --> 00:00:03.000\\nThis is " + v.title + ".\\n\\n00:00:03.000 --> 00:00:06.000\\nSecond line.\\n");
  process.exit(0);
}
process.stderr.write("stub yt-dlp: unexpected call\\n");
process.exit(1);
`,
);
chmodSync(join(binDir, "yt-dlp"), 0o755);
writeFileSync(join(binDir, "package.json"), '{"type":"module"}\n');

const uploads = [];
// When set, the mock server asks for a frame of the video with this title.
let visualFor = null;
let visualTimes = [1000];
let lastFramesPayload = null;
const server = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    if (req.url === "/api/v1/context-documents") {
      const payload = JSON.parse(body);
      uploads.push(payload);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: `ctx_${uploads.length}`,
          publicId: `pub${uploads.length}`,
          created: true,
          folderName: payload.folderName ?? null,
          classification:
            visualFor && payload.manifest.title === visualFor
              ? { videoType: "tutorial", videoTypeConfidence: 0.9, needsVisual: true, frameTimestampsMs: visualTimes }
              : null,
        }),
      );
      return;
    }
    if (/\/frames$/.test(req.url)) {
      const payload = JSON.parse(body);
      lastFramesPayload = payload;
      if (payload.frames.length > 12) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "frames exceeds 12 entries" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ added: payload.frames.length, total: payload.frames.length }));
      return;
    }
    res.writeHead(404).end("{}");
  });
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const port = server.address().port;

function runCli(args, extraEnv = {}) {
  return new Promise((done) => {
    const child = spawn(process.execPath, [cli, "context", "import", ...args], {
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        PATH: `${binDir}:${process.env.PATH}`,
        CLIPY_API_KEY: "test-key",
        CLIPY_API_URL: `http://127.0.0.1:${port}`,
        CLIPY_PLAYLIST_DELAY_MS: "0",
        CLIPY_PLAYLIST_RATE_LIMIT_WAIT_MS: "0",
        ...extraEnv,
      },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (status) => done({ status, stdout, stderr }));
  });
}

const calls = () => readFileSync(argvLog, "utf8").trim().split("\n").map((l) => JSON.parse(l));

try {
  // -------------------------------------------------------------------------
  // 1. A single video lands in a folder named after its title; a rerun and a
  //    --title override both resolve to the same folder.
  // -------------------------------------------------------------------------
  {
    const out = join(dir, "single");
    const first = await runCli(["https://youtu.be/bbbbbbbbbbb", "--output", out, "--json"]);
    assert.equal(first.status, 0, first.stderr);
    const env = JSON.parse(first.stdout);
    assert.equal(env.bundlePath, join(out, "Configure the agent"));
    assert.ok(existsSync(join(env.bundlePath, "recording.arec")));

    const again = await runCli(["https://youtu.be/bbbbbbbbbbb", "--output", out, "--title", "Renamed", "--json"]);
    assert.equal(again.status, 0, again.stderr);
    assert.equal(JSON.parse(again.stdout).bundlePath, env.bundlePath, "a rerun must reuse the bundle, whatever the title");
    assert.deepEqual(readdirSync(out), ["Configure the agent"]);
  }

  // -------------------------------------------------------------------------
  // 2. A bundle written by an older CLI (clipy-context-<hash>) is reused, not
  //    duplicated under the new name.
  // -------------------------------------------------------------------------
  {
    const out = join(dir, "legacy");
    const first = await runCli(["https://youtu.be/aaaaaaaaaaa", "--output", out, "--json"]);
    const titled = JSON.parse(first.stdout).bundlePath;
    const legacy = join(out, "clipy-context-legacy");
    spawnSync("mv", [titled, legacy]);
    const again = await runCli(["https://youtu.be/aaaaaaaaaaa", "--output", out, "--json"]);
    assert.equal(again.status, 0, again.stderr);
    assert.equal(JSON.parse(again.stdout).bundlePath, legacy, "an existing bundle for the same video is found by its manifest");
  }

  // -------------------------------------------------------------------------
  // 3. A hostile title cannot escape the output directory.
  // -------------------------------------------------------------------------
  {
    const { folderNameFromTitle } = await import("../dist/context/bundleName.js");
    assert.equal(folderNameFromTitle("../../etc/passwd"), "etc passwd");
    assert.equal(folderNameFromTitle("..."), "");
    assert.equal(folderNameFromTitle("CON"), "CON video");
    assert.equal(folderNameFromTitle('a:b*c?"d<e>f|g'), "a b c d e f g");
    assert.equal(folderNameFromTitle("Ends with dots..."), "Ends with dots");
    assert.ok(folderNameFromTitle("word ".repeat(40)).length <= 80);
  }

  // -------------------------------------------------------------------------
  // 4. A playlist: one bundle per video in order, an index, the failing video
  //    recorded without stopping the rest, and synced into a library folder
  //    named after the playlist.
  // -------------------------------------------------------------------------
  const out = join(dir, "course");
  const playlistUrl = `https://www.youtube.com/playlist?list=${PLAYLIST_ID}`;
  {
    uploads.length = 0;
    const run = await runCli([playlistUrl, "--output", out, "--sync", "--json"]);
    assert.equal(run.status, 0, run.stderr);
    const env = JSON.parse(run.stdout);
    assert.equal(env.ok, true);
    assert.equal(env.playlistDir, join(out, "Hermes Agent Masterclass"));
    assert.equal(env.total, 3);
    assert.equal(env.imported, 2);
    assert.equal(env.failed, 1);
    assert.equal(env.unavailable, 1);
    assert.ok(env.rerunCommand.includes("--sync"));

    const names = readdirSync(env.playlistDir).sort();
    assert.deepEqual(names, ["01 - Install Hermes step 1 3", "03 - Configure the agent", "index.json", "index.md"]);

    const index = JSON.parse(readFileSync(env.indexJsonPath, "utf8"));
    assert.deepEqual(index.entries.map((e) => [e.position, e.status]), [[1, "imported"], [3, "imported"], [4, "failed"]]);
    assert.equal(index.entries[0].uploadDate, "2026-01-02");
    assert.equal(index.entries[2].error.code, "no_captions");

    const md = readFileSync(env.indexPath, "utf8");
    assert.ok(md.startsWith("# Hermes Agent Masterclass"));
    assert.ok(md.includes("[recording.arec](01%20-%20Install%20Hermes%20step%201%203/recording.arec)"), "index links are percent-encoded");
    assert.ok(md.includes("## Not imported"));
    assert.ok(md.indexOf("Install Hermes") < md.indexOf("Configure the agent"), "the index keeps playlist order");

    assert.equal(uploads.length, 2);
    assert.ok(uploads.every((u) => u.folderName === "Hermes Agent Masterclass"));

    // The raw playlist URL never reaches yt-dlp; the canonical one does.
    const listing = calls().find((c) => c.includes("--flat-playlist"));
    assert.equal(listing.at(-1), playlistUrl);
  }

  // -------------------------------------------------------------------------
  // 5. Re-running resumes: finished videos are skipped, the failed one retried.
  // -------------------------------------------------------------------------
  {
    uploads.length = 0;
    const before = calls().length;
    const run = await runCli([playlistUrl, "--output", out, "--sync", "--json"]);
    assert.equal(run.status, 0, run.stderr);
    const env = JSON.parse(run.stdout);
    assert.equal(env.skipped, 2);
    assert.equal(env.failed, 1);
    assert.equal(uploads.length, 0, "skipped videos are not re-uploaded");
    const metaReads = calls().slice(before).filter((c) => c.includes("-J") && !c.includes("--flat-playlist"));
    assert.equal(metaReads.length, 1, "only the failed video is tried again");
  }

  // -------------------------------------------------------------------------
  // 5b. A run that stops early (sign-in wall on the first video, with --force)
  //     keeps the later videos an earlier run finished.
  // -------------------------------------------------------------------------
  {
    const run = await runCli([playlistUrl, "--output", out, "--sync", "--force", "--json"], { STUB_SIGNIN: "aaaaaaaaaaa" });
    assert.equal(run.status, 0, run.stderr);
    const env = JSON.parse(run.stdout);
    assert.equal(env.stoppedEarly.code, "youtube_sign_in_required");
    const second = env.entries.find((e) => e.id === "bbbbbbbbbbb");
    assert.equal(second.status, "skipped", "a finished video the run never reached stays finished");
    assert.equal(second.bundle, "03 - Configure the agent");
    assert.ok(second.publicId);
  }

  // -------------------------------------------------------------------------
  // 5c. A video whose frames failed is retried on the next run, and its
  //     warning stays in the index until then.
  // -------------------------------------------------------------------------
  {
    const out2 = join(dir, "course-frames");
    visualFor = "Configure the agent";
    const first = await runCli([playlistUrl, "--output", out2, "--sync", "--json"]);
    assert.equal(first.status, 0, first.stderr);
    const env1 = JSON.parse(first.stdout);
    const entry1 = env1.entries.find((e) => e.id === "bbbbbbbbbbb");
    assert.equal(entry1.status, "imported");
    assert.ok(entry1.warnings?.length, "the frame failure is recorded on the entry");
    assert.equal(env1.incomplete, 1);

    const before = calls().length;
    const second = await runCli([playlistUrl, "--output", out2, "--sync", "--json"]);
    const env2 = JSON.parse(second.stdout);
    const retried = calls().slice(before).filter((c) => c.at(-1) === "https://www.youtube.com/watch?v=bbbbbbbbbbb" && c.includes("-J"));
    assert.equal(retried.length, 1, "an import with missing frames is retried");
    assert.equal(env2.entries.find((e) => e.id === "aaaaaaaaaaa").status, "skipped");
    visualFor = null;
  }

  // -------------------------------------------------------------------------
  // 6. A watch link inside a playlist imports one video unless --playlist.
  // -------------------------------------------------------------------------
  {
    const watch = `https://www.youtube.com/watch?v=aaaaaaaaaaa&list=${PLAYLIST_ID}`;
    const one = await runCli([watch, "--output", join(dir, "one"), "--json"]);
    assert.equal(one.status, 0, one.stderr);
    assert.ok(one.stderr.includes("add --playlist"));
    assert.equal(JSON.parse(one.stdout).title, VIDEOS.aaaaaaaaaaa.title);

    const all = await runCli([watch, "--playlist", "--limit", "1", "--output", join(dir, "limited"), "--json"]);
    assert.equal(all.status, 0, all.stderr);
    const env = JSON.parse(all.stdout);
    assert.equal(env.imported, 1);
    assert.equal(env.notAttempted, 2, "videos past --limit stay in the index, not attempted");
  }

  // -------------------------------------------------------------------------
  // 7. Flags that name one video are refused on a playlist, in the envelope.
  // -------------------------------------------------------------------------
  {
    const run = await runCli([playlistUrl, "--title", "x", "--json"]);
    assert.equal(run.status, 1);
    assert.equal(JSON.parse(run.stdout).code, "invalid_option");
    const bad = await runCli(["https://youtu.be/aaaaaaaaaaa", "--playlist", "--json"]);
    assert.equal(JSON.parse(bad.stdout).code, "invalid_option");
  }

  // -------------------------------------------------------------------------
  // 8. --frame-at on a local file, no sync: exactly the frames asked for.
  // -------------------------------------------------------------------------
  {
    const video = join(dir, "clip.mp4");
    const made = spawnSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc=duration=5:size=320x240:rate=10", "-pix_fmt", "yuv420p", video]);
    assert.equal(made.status, 0, String(made.stderr));
    const vtt = join(dir, "clip.vtt");
    writeFileSync(vtt, "WEBVTT\n\n00:00:00.000 --> 00:00:04.000\nA test clip.\n");

    const run = await runCli([video, "--transcript", vtt, "--frame-at", "1,0:03", "--output", join(dir, "frames"), "--json"]);
    assert.equal(run.status, 0, run.stderr);
    const env = JSON.parse(run.stdout);
    assert.equal(env.frames, 2);
    assert.equal(env.profile, "visual");
    const manifest = JSON.parse(readFileSync(join(env.bundlePath, "manifest.json"), "utf8"));
    assert.deepEqual(manifest.frames.map((f) => f.timestampMs), [1000, 3000]);
    assert.equal(readdirSync(join(env.bundlePath, "frames")).length, 2);
    assert.ok(readFileSync(env.contextPath, "utf8").includes("## Frames"));

    const synced = await runCli([video, "--transcript", vtt, "--frame-at", "2", "--sync", "--output", join(dir, "frames-sync"), "--json"]);
    assert.equal(synced.status, 0, synced.stderr);
    const senv = JSON.parse(synced.stdout);
    assert.equal(senv.frames, 1);
    assert.equal(senv.framesAdded, 1, "frames picked with --frame-at are uploaded to the synced document");

    const past = await runCli([video, "--transcript", vtt, "--frame-at", "9:00", "--output", join(dir, "frames2"), "--json"]);
    assert.equal(past.status, 1);
    assert.equal(JSON.parse(past.stdout).code, "invalid_option");
    assert.ok(!existsSync(join(dir, "frames2")), "a bad --frame-at writes nothing");

    const garbage = await runCli([video, "--transcript", vtt, "--frame-at", "soon", "--json"]);
    assert.equal(JSON.parse(garbage.stdout).code, "invalid_option");
  }

  // -------------------------------------------------------------------------
  // 8a. Synced frames stay within the server's 12-per-document limit: the
  //     user's --frame-at times are kept and the server's picks fill the rest.
  // -------------------------------------------------------------------------
  {
    const video = join(dir, "long.mp4");
    const made = spawnSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc=duration=20:size=160x120:rate=5", "-pix_fmt", "yuv420p", video]);
    assert.equal(made.status, 0, String(made.stderr));
    const vtt = join(dir, "long.vtt");
    writeFileSync(vtt, "WEBVTT\n\n00:00:00.000 --> 00:00:19.000\nA longer test clip.\n");
    visualFor = "Long clip";
    visualTimes = Array.from({ length: 12 }, (_, i) => i * 1000);
    const run = await runCli([video, "--transcript", vtt, "--title", "Long clip", "--frame-at", "15", "--sync", "--output", join(dir, "limit"), "--json"]);
    assert.equal(run.status, 0, run.stderr);
    const env = JSON.parse(run.stdout);
    assert.equal(lastFramesPayload.frames.length, 12, "the upload stays within the document limit");
    assert.ok(lastFramesPayload.frames.some((f) => f.timestampMs === 15000), "the user's --frame-at frame is kept");
    assert.equal(env.framesAdded, 12);
    const manifest = JSON.parse(readFileSync(join(env.bundlePath, "manifest.json"), "utf8"));
    assert.notEqual(manifest.completeness?.status, "incomplete", "server picks given up for the user's frame are not missing");

    const tooMany = Array.from({ length: 13 }, (_, i) => String(i + 1)).join(",");
    const refused = await runCli([video, "--transcript", vtt, "--frame-at", tooMany, "--sync", "--output", join(dir, "limit2"), "--json"]);
    assert.equal(refused.status, 1);
    assert.equal(JSON.parse(refused.stdout).code, "invalid_option");
    assert.ok(!existsSync(join(dir, "limit2")), "a refused --frame-at writes nothing");
    const local = await runCli([video, "--transcript", vtt, "--frame-at", tooMany, "--output", join(dir, "limit3"), "--json"]);
    assert.equal(local.status, 0, local.stderr);
    assert.equal(JSON.parse(local.stdout).frames, 13, "without --sync every frame is cut locally");
    visualFor = null;
    visualTimes = [1000];
  }

  // -------------------------------------------------------------------------
  // 8b. A local-only --frame-at import whose media download fails: the retry
  //     command keeps the run local and never adds --sync.
  // -------------------------------------------------------------------------
  {
    const run = await runCli(["https://youtu.be/bbbbbbbbbbb", "--frame-at", "0:02", "--output", join(dir, "local-retry"), "--json"]);
    assert.equal(run.status, 0, run.stderr);
    const env = JSON.parse(run.stdout);
    const retry = env.warnings?.[0]?.remediation ?? "";
    assert.ok(retry.includes("--frame-at 0:02"), retry);
    assert.ok(!retry.includes("--sync"), "a local-only run is never told to upload");
  }

  // -------------------------------------------------------------------------
  // 8c. Index links survive URL delimiters in titles ("C# tutorial").
  // -------------------------------------------------------------------------
  {
    const { indexLink } = await import(join(here, "..", "dist", "context", "playlist.js"));
    assert.equal(indexLink("01 - C# tutorial/recording.arec"), "01%20-%20C%23%20tutorial/recording.arec");
    assert.equal(indexLink("02 - 100% done? (part 1)/recording.arec"), "02%20-%20100%25%20done%3F%20%28part%201%29/recording.arec");
    assert.equal(indexLink("01 - Example) title/recording.arec"), "01%20-%20Example%29%20title/recording.arec");
    // An emoji across the length cap is dropped whole, never split, so the
    // index link can always be encoded.
    const { folderNameFromTitle } = await import(join(here, "..", "dist", "context", "bundleName.js"));
    const capped = folderNameFromTitle("x".repeat(79) + "\u{1F389} tail");
    assert.equal(capped, "x".repeat(79));
    assert.doesNotThrow(() => indexLink(`${capped}/recording.arec`));
    const kept = folderNameFromTitle("x".repeat(78) + "\u{1F389} tail");
    assert.equal(kept, "x".repeat(78) + "\u{1F389}");
    assert.equal(folderNameFromTitle("broken \uD83C title"), "broken title", "lone surrogates are dropped");
  }

  // -------------------------------------------------------------------------
  // 8d. Printed commands quote title-derived paths so a shell expands nothing.
  // -------------------------------------------------------------------------
  {
    const { shellArg } = await import(join(here, "..", "dist", "context", "shellArg.js"));
    const hostile = ["$(printf TITLE_SUBSTITUTED)", "`id`", "it's ${HOME} & more!", "a\"b", "", "plain-name_1.0"];
    for (const value of hostile) {
      const echoed = spawnSync("bash", ["-c", `printf %s ${shellArg(value)}`], { encoding: "utf8" });
      assert.equal(echoed.stdout, value, `bash changed ${JSON.stringify(value)} to ${JSON.stringify(echoed.stdout)}`);
    }
    assert.equal(shellArg("plain-name_1.0"), "plain-name_1.0", "safe values print bare");
    assert.equal(shellArg("https://youtu.be/x?list=PL1&t=3"), "'https://youtu.be/x?list=PL1&t=3'");
  }

  // -------------------------------------------------------------------------
  // 9. --frame-at parsing.
  // -------------------------------------------------------------------------
  {
    const { parseClockMs, parseFrameAt } = await import("../dist/context/frameAt.js");
    assert.equal(parseClockMs("90"), 90_000);
    assert.equal(parseClockMs("90s"), 90_000);
    assert.equal(parseClockMs("1:30"), 90_000);
    assert.equal(parseClockMs("1:02:03"), 3_723_000);
    assert.equal(parseClockMs("0:01.5"), 1_500);
    assert.equal(parseClockMs("1:75"), null);
    assert.deepEqual(parseFrameAt(["1:00, 2:00", "5"]), [60_000, 120_000, 5_000]);
  }

  console.log("context-playlist: ok");
} finally {
  server.close();
}
