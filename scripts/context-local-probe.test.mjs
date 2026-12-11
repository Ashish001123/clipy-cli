#!/usr/bin/env node
/**
 * Verifies local-file probing in `clipy context import`:
 *   1. `probeVideo` resolves Clipy's managed `~/.clipy/bin/ffprobe` when
 *      `ffprobe` is not on PATH.
 *   2. Audio-only files are rejected with `no_video_stream` unless
 *      `--no-frames` is passed, and succeed transcript-only with `--no-frames`.
 *   3. `--no-frames` succeeds without `ffprobe` on non-Linux hosts where
 *      `resolveFf` does not auto-download.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const cli = join(here, "..", "dist", "index.js");
const NODE_DIR = dirname(process.execPath);

const root = mkdtempSync(join(tmpdir(), "clipy-local-probe-test-"));

function runCli(args, envExtra = {}) {
  return new Promise((resolveRun) => {
    const child = spawn(process.execPath, [cli, ...args], {
      env: { ...process.env, NO_COLOR: "1", ...envExtra },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (status) => resolveRun({ status, stdout, stderr }));
  });
}

try {
  const vtt = join(root, "notes.vtt");
  writeFileSync(
    vtt,
    "WEBVTT\n\n00:00:00.000 --> 00:00:01.500\nFirst audio segment.\n\n00:00:01.500 --> 00:00:03.000\nSecond audio segment.\n",
  );

  // 1. Managed ~/.clipy/bin/ffprobe is used even when PATH has no ffprobe.
  if (process.platform !== "win32") {
    const managedHome = join(root, "managed-home");
    const clipyBin = join(managedHome, ".clipy", "bin");
    mkdirSync(clipyBin, { recursive: true });
    const ffprobeStub = join(clipyBin, "ffprobe");
    writeFileSync(
      ffprobeStub,
      `#!/usr/bin/env node
process.stdout.write(JSON.stringify({
  streams: [{ codec_type: "video", width: 640, height: 360, duration: "4.0" }],
  format: { duration: "4.0" }
}));
`,
    );
    chmodSync(ffprobeStub, 0o755);

    const dummyVideo = join(root, "managed.mp4");
    writeFileSync(dummyVideo, "placeholder video bytes");
    const managedOut = join(root, "managed-out");
    const managedRes = await runCli(
      ["context", "import", dummyVideo, "--transcript", vtt, "--output", managedOut, "--json"],
      { HOME: managedHome, PATH: NODE_DIR },
    );
    assert.equal(managedRes.status, 0, `managed ffprobe failed: ${managedRes.stderr}`);
    const managedJson = JSON.parse(managedRes.stdout);
    const managedManifest = JSON.parse(readFileSync(join(managedJson.bundlePath, "manifest.json"), "utf8"));
    assert.equal(managedManifest.durationMs, 4000);
  }

  // 2 & 3. Audio-only file: rejected without --no-frames, accepted with --no-frames.
  const audioPath = join(root, "voice.wav");
  const mkAudio = spawnSync("ffmpeg", [
    "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=2", audioPath,
  ]);
  assert.equal(mkAudio.status, 0, `ffmpeg failed to build audio fixture: ${mkAudio.stderr}`);

  const rejectOut = join(root, "reject-out");
  const rejected = await runCli([
    "context", "import", audioPath, "--transcript", vtt, "--output", rejectOut, "--json",
  ]);
  assert.equal(rejected.status, 1, "audio-only import without --no-frames must fail");
  const rejectedJson = JSON.parse(rejected.stdout);
  assert.equal(rejectedJson.ok, false);
  assert.equal(rejectedJson.code, "no_video_stream");
  assert.match(rejectedJson.remediation, /--no-frames/);

  const audioOut = join(root, "audio-out");
  const accepted = await runCli([
    "context", "import", audioPath, "--transcript", vtt, "--no-frames", "--output", audioOut, "--json",
  ]);
  assert.equal(accepted.status, 0, `audio-only import with --no-frames failed: ${accepted.stderr}`);
  const audioJson = JSON.parse(accepted.stdout);
  assert.equal(audioJson.ok, true);
  assert.equal(audioJson.profile, "transcript");
  assert.ok(existsSync(join(audioJson.bundlePath, "recording.arec")));
  const audioManifest = JSON.parse(readFileSync(join(audioJson.bundlePath, "manifest.json"), "utf8"));
  assert.ok(audioManifest.durationMs >= 1900 && audioManifest.durationMs <= 2100, `unexpected durationMs: ${audioManifest.durationMs}`);

  // 4. Without ffprobe at all (non-Linux): fails normally, succeeds with --no-frames.
  if (process.platform !== "linux") {
    const emptyHome = join(root, "empty-home");
    mkdirSync(emptyHome, { recursive: true });
    const noProbeFail = await runCli(
      ["context", "import", audioPath, "--transcript", vtt, "--output", join(root, "noprobe-fail"), "--json"],
      { HOME: emptyHome, USERPROFILE: emptyHome, PATH: NODE_DIR },
    );
    assert.equal(noProbeFail.status, 1);
    assert.equal(JSON.parse(noProbeFail.stdout).code, "ffmpeg_missing");

    const noProbeOk = await runCli(
      ["context", "import", audioPath, "--transcript", vtt, "--no-frames", "--output", join(root, "noprobe-ok"), "--json"],
      { HOME: emptyHome, USERPROFILE: emptyHome, PATH: NODE_DIR },
    );
    assert.equal(noProbeOk.status, 0, `expected --no-frames to work without ffprobe: ${noProbeOk.stderr}`);
    const noProbeManifest = JSON.parse(readFileSync(join(JSON.parse(noProbeOk.stdout).bundlePath, "manifest.json"), "utf8"));
    assert.equal(noProbeManifest.durationMs, 3000, "falls back to transcript endMs when ffprobe is absent");
  }

  process.stdout.write("✓ context local probe: managed ffprobe, audio-only --no-frames, and missing-ffprobe fallback\n");
} finally {
  rmSync(root, { recursive: true, force: true });
}
