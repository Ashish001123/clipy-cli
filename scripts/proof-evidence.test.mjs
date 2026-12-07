#!/usr/bin/env node
// clipy proof PR evidence: --check/--verdict claim tables, --before/--after
// pairs, and the --pr-markdown block, against a mock raw-upload server.
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";
import {
  formatClock,
  imageSizeFromBytes,
  markdownCell,
  renderProofMarkdown,
  watchLinkAt,
} from "../dist/proofEvidence.js";

// ---- pure helpers -----------------------------------------------------------

function png(width, height) {
  const b = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write("IHDR", 12, "latin1");
  b.writeUInt32BE(width, 16);
  b.writeUInt32BE(height, 20);
  b[24] = 8;
  b[25] = 6;
  return b;
}

function jpeg(width, height) {
  // SOI, an APP0 segment to skip, then SOF0 with height before width.
  const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x10, ...Buffer.from("JFIF\0"), 1, 1, 0, 0, 1, 0, 1, 0, 0]);
  const sof = Buffer.alloc(19);
  sof[0] = 0xff;
  sof[1] = 0xc0;
  sof.writeUInt16BE(17, 2);
  sof[4] = 8;
  sof.writeUInt16BE(height, 5);
  sof.writeUInt16BE(width, 7);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof]);
}

function webpVp8x(width, height) {
  const b = Buffer.alloc(30);
  b.write("RIFF", 0, "latin1");
  b.writeUInt32LE(22, 4);
  b.write("WEBP", 8, "latin1");
  b.write("VP8X", 12, "latin1");
  b.writeUInt32LE(10, 16);
  b.writeUIntLE(width - 1, 24, 3);
  b.writeUIntLE(height - 1, 27, 3);
  return b;
}

function webpVp8l(width, height) {
  const b = Buffer.alloc(30);
  b.write("RIFF", 0, "latin1");
  b.write("WEBP", 8, "latin1");
  b.write("VP8L", 12, "latin1");
  b[20] = 0x2f;
  const bits = (width - 1) | ((height - 1) << 14);
  b.writeUInt32LE(bits >>> 0, 21);
  return b;
}

assert.deepEqual(imageSizeFromBytes(png(1440, 900)), { width: 1440, height: 900 });
assert.deepEqual(imageSizeFromBytes(jpeg(1280, 720)), { width: 1280, height: 720 });
assert.deepEqual(imageSizeFromBytes(webpVp8x(2880, 1800)), { width: 2880, height: 1800 });
assert.deepEqual(imageSizeFromBytes(webpVp8l(390, 844)), { width: 390, height: 844 });
assert.equal(imageSizeFromBytes(Buffer.from([0x89, 0x50, 0x4e, 0x47, 1])), null);
assert.equal(imageSizeFromBytes(Buffer.from("not an image at all, just text")), null);

assert.equal(formatClock(0), "0:00");
assert.equal(formatClock(1.5), "0:01.5");
assert.equal(formatClock(75.25), "1:15.25");
assert.equal(formatClock(120), "2:00");
assert.equal(markdownCell("a | b\nc"), "a \\| b c");
assert.equal(markdownCell("<img src=x>"), "&lt;img src=x&gt;");
assert.equal(watchLinkAt("https://clipy.online/video/abc", 4.5), "https://clipy.online/video/abc?t=4.5");

const sample = renderProofMarkdown({
  title: "Settings | fix",
  shareUrl: "https://clipy.online/video/abc",
  contextUrl: "https://clipy.online/video/abc.arec",
  checks: [
    { claim: "Save is enabled", verdict: "pass", atSeconds: 1.5 },
    { claim: "Toast says Saved", verdict: "fail", observed: "toast missing", atSeconds: 4.5 },
  ],
});
assert.match(sample, /^### Verification: Settings \\\| fix\n/);
assert.match(sample, /\*\*1 of 2 checks passed, 1 failed\.\*\*/);
assert.match(sample, /\| # \| Claim \| Result \| Observed \| Evidence \|/);
assert.match(sample, /\| 1 \| Save is enabled \| \*\*PASS\*\* \|  \| \[0:01\.5\]\(https:\/\/clipy\.online\/video\/abc\?t=1\.5\) \|/);
assert.match(sample, /\| 2 \| Toast says Saved \| \*\*FAIL\*\* \| toast missing \| \[0:04\.5\]/);
assert.match(sample, /Watch the proof: https:\/\/clipy\.online\/video\/abc\n/);
assert.match(sample, /Agent context \(AREC\): https:\/\/clipy\.online\/video\/abc\.arec\n/);
assert.doesNotMatch(sample, /\u2014/, "no em dashes in generated copy");

// ---- CLI against a mock raw-upload server -----------------------------------

const work = mkdtempSync(join(tmpdir(), "clipy-proof-evidence-test-"));
const binDir = join(work, "bin");
mkdirSync(binDir);
const ffmpegArgsPath = join(work, "ffmpeg-args.json");
const fakeFfmpeg = join(binDir, "ffmpeg");
writeFileSync(
  fakeFfmpeg,
  `#!/usr/bin/env node
const fs = require("node:fs");
const out = process.argv[process.argv.length - 1];
fs.writeFileSync(${JSON.stringify(ffmpegArgsPath)}, JSON.stringify(process.argv.slice(2)));
const mp4 = Buffer.alloc(4096);
mp4.writeUInt32BE(24, 0);
mp4.write("ftyp", 4, "ascii");
fs.writeFileSync(out, mp4);
`,
);
chmodSync(fakeFfmpeg, 0o755);

const file = (name, bytes) => {
  const path = join(work, name);
  writeFileSync(path, bytes);
  return path;
};
const shot1 = file("01-target.png", png(1280, 720));
const shot2 = file("02-result.png", png(1280, 720));
const headerBefore = file("header-before.png", png(1440, 900));
const headerAfter = file("header-after.png", png(1440, 900));
const footerBefore = file("footer-before.jpg", jpeg(1440, 900));
const footerAfter = file("footer-after.webp", webpVp8x(1440, 900));
const tallAfter = file("header-after-tall.png", png(1440, 1000));
const stub = file("stub.png", Buffer.from([0x89, 0x50, 0x4e, 0x47, 1]));
const mp4 = Buffer.alloc(4096);
mp4.writeUInt32BE(24, 0);
mp4.write("ftyp", 4, "ascii");
const recorded = file("tool-recording.mp4", mp4);

const completes = [];
let uploads = 0;
const server = createServer(async (req, res) => {
  const body = await new Promise((resolveBody) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolveBody(Buffer.concat(chunks)));
  });
  const send = (status, value) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(value));
  };
  if (req.url === "/api/videos/raw-upload/initiate") {
    uploads += 1;
    send(200, { uploadToken: `token-${uploads}`, publicId: `proof${uploads}` });
    return;
  }
  if (req.url === "/api/videos/raw-upload/complete") {
    completes.push(JSON.parse(body.toString("utf8")));
    send(200, { ok: true });
    return;
  }
  if (
    req.url === "/api/videos/raw-upload/chunk" ||
    req.url === "/api/videos/raw-upload/finalize" ||
    req.url === "/api/videos/raw-upload/abort"
  ) {
    send(200, { ok: true });
    return;
  }
  send(404, { error: "not found" });
});
await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
const address = server.address();
const apiUrl = `http://127.0.0.1:${address.port}`;
const cli = resolve("dist/index.js");

function run(args) {
  return new Promise((resolveRun) => {
    const child = spawn(process.execPath, [cli, ...args, "--api-url", apiUrl, "--key", "clipy_test"], {
      env: { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ""}`, NO_COLOR: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("close", (code) => resolveRun({ code, stdout, stderr }));
  });
}
const ffmpegArgs = () => JSON.parse(readFileSync(ffmpegArgsPath, "utf8"));
const ffmpegInputs = () => {
  const args = ffmpegArgs();
  return args.flatMap((arg, index) => (arg === "-i" ? [args[index + 1]] : []));
};

try {
  // 1. Claims with verdicts, one screenshot each.
  const checks = await run([
    "proof",
    "--frame", shot1,
    "--check", "Settings page loads with Save disabled",
    "--verdict", "pass",
    "--observed", "button[Save] disabled=true",
    "--frame", shot2,
    "--check", "Toast reads Saved after clicking Save",
    "--verdict", "fail",
    "--observed", "no toast within 5 s | console: TypeError",
    "--hold", "2",
    "--title", "Settings fix",
    "--json",
  ]);
  assert.equal(checks.code, 0, checks.stderr);
  const checkResult = JSON.parse(checks.stdout);
  assert.equal(checkResult.id, "proof1");
  assert.equal(checkResult.source.kind, "proof-frames");
  assert.deepEqual(checkResult.summary, { total: 2, passed: 1, failed: 1 });
  assert.deepEqual(checkResult.checks[0], {
    claim: "Settings page loads with Save disabled",
    verdict: "pass",
    observed: "button[Save] disabled=true",
    atSeconds: 1,
    url: `${apiUrl}/video/proof1?t=1`,
  });
  assert.equal(checkResult.checks[1].atSeconds, 3);
  assert.equal(checkResult.checks[1].verdict, "fail");
  assert.match(checkResult.markdown, /^### Verification: Settings fix\n/);
  assert.match(checkResult.markdown, /\*\*1 of 2 checks passed, 1 failed\.\*\*/);
  assert.match(
    checkResult.markdown,
    new RegExp(`\\| 2 \\| Toast reads Saved after clicking Save \\| \\*\\*FAIL\\*\\* \\| no toast within 5 s \\\\\\| console: TypeError \\| \\[0:03\\]\\(${apiUrl.replace(/[.]/g, "\\.")}/video/proof1\\?t=3\\) \\|`),
  );
  assert.match(checkResult.markdown, new RegExp(`Agent context \\(AREC\\): ${apiUrl}/video/proof1\\.arec`));
  assert.deepEqual(
    completes[0].narration.notes.map(({ startMs, text }) => ({ startMs, text })),
    [
      { startMs: 0, text: "[proof frame 1/2] PASS: Settings page loads with Save disabled. Observed: button[Save] disabled=true" },
      { startMs: 2000, text: "[proof frame 2/2] FAIL: Toast reads Saved after clicking Save. Observed: no toast within 5 s | console: TypeError" },
    ],
  );
  assert.equal(completes[0].name, "Settings fix");

  // 2. --pr-markdown alone: stdout is only the Markdown, for gh pr comment --body-file -.
  const prOnly = await run([
    "proof",
    "--frame", shot1, "--check", "Save is enabled", "--verdict", "PASS",
    "--pr-markdown",
  ]);
  assert.equal(prOnly.code, 0, prOnly.stderr);
  assert.match(prOnly.stdout, /^### Verification: Agent verification proof\n\n\*\*All 1 check passed\.\*\*/);
  assert.match(prOnly.stdout, /\| # \| Claim \| Result \| Evidence \|/);
  assert.doesNotMatch(prOnly.stdout, /proof uploaded/);
  assert.match(prOnly.stderr, /proof uploaded: .*\/video\/proof2/);

  // 3. Video mode: each claim names the second that shows it.
  const video = await run([
    "proof", "--video", recorded,
    "--check", "4.5: Export downloads report.csv", "--verdict", "pass",
    "--check", "12s: Row count reads 42", "--verdict", "pass",
    "--json",
  ]);
  assert.equal(video.code, 0, video.stderr);
  const videoResult = JSON.parse(video.stdout);
  assert.deepEqual(
    videoResult.checks.map(({ claim, atSeconds }) => [claim, atSeconds]),
    [
      ["Export downloads report.csv", 4.5],
      ["Row count reads 42", 12],
    ],
  );
  assert.deepEqual(
    completes[2].narration.notes.map(({ startMs, text }) => [startMs, text]),
    [
      [4500, "PASS: Export downloads report.csv"],
      [12000, "PASS: Row count reads 42"],
    ],
  );
  assert.match(videoResult.markdown, /\[0:04\.5\]\(.*\?t=4\.5\)/);

  // 4. Before/after pairs: frames interleave, the video takes the screenshot size.
  const beforeAfter = await run([
    "proof",
    "--before", headerBefore, "--after", headerAfter, "--label", "Header",
    "--before", footerBefore, "--after", footerAfter, "--label", "Footer | mobile nav",
    "--json",
  ]);
  assert.equal(beforeAfter.code, 0, beforeAfter.stderr);
  const pairResult = JSON.parse(beforeAfter.stdout);
  assert.equal(pairResult.source.kind, "proof-before-after");
  assert.equal(pairResult.source.pairCount, 2);
  assert.equal(pairResult.source.frameCount, 4);
  assert.deepEqual(ffmpegInputs(), [headerBefore, headerAfter, footerBefore, footerAfter]);
  assert.match(ffmpegArgs()[ffmpegArgs().indexOf("-filter_complex") + 1], /scale=1440:900:/);
  assert.deepEqual(pairResult.pairs[0], {
    label: "Header",
    before: { atSeconds: 1.5, url: `${apiUrl}/video/proof4?t=1.5`, width: 1440, height: 900 },
    after: { atSeconds: 4.5, url: `${apiUrl}/video/proof4?t=4.5`, width: 1440, height: 900 },
  });
  assert.equal(pairResult.pairs[1].before.atSeconds, 7.5);
  assert.match(pairResult.markdown, /^### Before and after: Before and after\n/);
  assert.match(pairResult.markdown, /\| View \| Before \| After \| Size \|/);
  assert.match(
    pairResult.markdown,
    /\| Header \| \[Before at 0:01\.5\]\(.*\/video\/proof4\?t=1\.5\) \| \[After at 0:04\.5\]\(.*\/video\/proof4\?t=4\.5\) \| 1440x900 \|/,
  );
  assert.match(pairResult.markdown, /\| Footer \\\| mobile nav \| \[Before at 0:07\.5\]/);
  assert.equal(completes[3].name, "Before and after");
  assert.deepEqual(
    completes[3].narration.notes.map(({ text }) => text),
    [
      "[proof frame 1/4] Before: Header",
      "[proof frame 2/4] After: Header",
      "[proof frame 3/4] Before: Footer | mobile nav",
      "[proof frame 4/4] After: Footer | mobile nav",
    ],
  );

  // An explicit --width/--height still wins over the screenshot size.
  const sized = await run([
    "proof", "--before", headerBefore, "--after", headerAfter, "--width", "1280", "--height", "720", "--json",
  ]);
  assert.equal(sized.code, 0, sized.stderr);
  assert.match(ffmpegArgs()[ffmpegArgs().indexOf("-filter_complex") + 1], /scale=1280:720:/);
  assert.match(JSON.parse(sized.stdout).markdown, /\| Pair 1 \|/);
  const uploadsBeforeInvalid = uploads;

  // 5. Sizes that differ are refused with the reason, unless allowed.
  const mismatch = await run([
    "proof", "--before", headerBefore, "--after", tallAfter, "--label", "Header", "--json",
  ]);
  assert.equal(mismatch.code, 2);
  assert.match(mismatch.stderr, /pair 1 \("Header"\): before is 1440x900, after is 1440x1000/);
  assert.match(mismatch.stderr, /same viewport/);
  assert.match(mismatch.stderr, /--allow-size-mismatch/);

  // 6. Invalid input fails before any upload.
  const invalid = [
    [["proof", "--frame", shot1, "--before", headerBefore, "--after", headerAfter], /usage: clipy proof/],
    [["proof", "--before", headerBefore], /--before count \(1\) must match --after count \(0\)/],
    [["proof", "--before", headerBefore, "--after", headerAfter, "--label", "a", "--label", "b"], /--label count \(2\)/],
    [["proof", "--before", headerBefore, "--after", headerAfter, "--caption", "x"], /name each pair with --label/],
    [["proof", "--before", headerBefore, "--after", headerAfter, "--check", "x", "--verdict", "pass"], /--check goes with --frame or --video/],
    [["proof", "--before", stub, "--after", headerAfter], /could not read the size of the --before image for pair 1/],
    [["proof", "--before", join(work, "missing.png"), "--after", headerAfter], /does not exist/],
    [["proof", "--frame", shot1, "--label", "x"], /--label names a before\/after pair/],
    [["proof", "--frame", shot1, "--check", "Save is enabled"], /--verdict count \(0\) must match --check count \(1\)/],
    [["proof", "--frame", shot1, "--check", "Save is enabled", "--verdict", "maybe"], /--verdict must be pass or fail/],
    [["proof", "--frame", shot1, "--frame", shot2, "--check", "one", "--verdict", "pass"], /--check count \(1\) must match --frame count \(2\)/],
    [["proof", "--frame", shot1, "--verdict", "pass"], /go with --check/],
    [["proof", "--frame", shot1, "--check", "a", "--verdict", "pass", "--observed", "x", "--observed", "y"], /--observed count \(2\)/],
    [["proof", "--video", recorded, "--check", "Export works", "--verdict", "pass"], /starts with the second that shows it/],
    [["proof", "--frame", shot1, "--pr-markdown", "--local"], /--local uploads nothing/],
  ];
  for (const [args, message] of invalid) {
    const result = await run([...args, "--json"]);
    assert.equal(result.code, 2, `${args.join(" ")}\n${result.stderr}`);
    assert.match(result.stderr, message, args.join(" "));
  }
  assert.equal(uploads, uploadsBeforeInvalid, "invalid invocations must fail before creating an upload");

  const allowed = await run([
    "proof", "--before", headerBefore, "--after", tallAfter, "--allow-size-mismatch", "--pr-markdown",
  ]);
  assert.equal(allowed.code, 0, allowed.stderr);
  assert.match(allowed.stderr, /size differs, pair 1: before is 1440x900, after is 1440x1000/);
  assert.match(allowed.stdout, /\| 1440x900 before, 1440x1000 after \|/);
  assert.match(ffmpegArgs()[ffmpegArgs().indexOf("-filter_complex") + 1], /scale=1440:1000:/);

  // 7. Plain captioned frames still get a moment table with --pr-markdown.
  const captioned = await run([
    "proof", "--frame", shot1, "--caption", "Target: Settings", "--frame", shot2, "--caption", "Result: Saved",
    "--pr-markdown",
  ]);
  assert.equal(captioned.code, 0, captioned.stderr);
  assert.match(captioned.stdout, /^### Proof: Agent verification proof\n/);
  assert.match(captioned.stdout, /\| 2 \| Result: Saved \| \[0:04\.5\]/);

  // 8. Without --pr-markdown or checks, --json keeps its original shape.
  const plain = await run(["proof", "--frame", shot1, "--json"]);
  assert.equal(plain.code, 0, plain.stderr);
  assert.deepEqual(Object.keys(JSON.parse(plain.stdout)).sort(), ["contextUrl", "id", "shareUrl", "sizeBytes", "source"]);

  process.stdout.write("proof checks/before-after/markdown: ok\n");
} finally {
  await new Promise((resolveClose) => server.close(resolveClose));
  rmSync(work, { recursive: true, force: true });
}
