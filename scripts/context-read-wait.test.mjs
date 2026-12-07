#!/usr/bin/env node
/**
 * `clipy context read <recording.arec> --wait` is what an agent runs on a path
 * the Mac app's talk key pasted the moment a take stopped. The document says
 * Preparing at that point and is rewritten in place, so --wait must hold until
 * the status is final, print the final document, and never hang past
 * --timeout.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const cli = join(here, "..", "dist", "index.js");
const dir = mkdtempSync(join(tmpdir(), "clipy-read-wait-"));
const env = { ...process.env, HOME: join(dir, "home"), CLIPY_API_KEY: "" };

const doc = (status, body = "") =>
  `<!-- arec\nspec_version: 1.4\nprofile: recording\n-->\n\n# Take\n\n## Metadata\n\n- Status: ${status}\n- Recording id: abc\n\n${body}`;

function run(args) {
  return new Promise((done) => {
    const child = spawn(process.execPath, [cli, ...args], { env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (b) => (stdout += b));
    child.stderr.on("data", (b) => (stderr += b));
    child.on("close", (code) => done({ code, stdout, stderr }));
  });
}

// 1. Preparing, then rewritten as Complete: --wait prints the final document.
{
  const arec = join(dir, "one.arec");
  writeFileSync(arec, doc("Preparing: video saved; transcript and frames are being added automatically."));
  const started = Date.now();
  const pending = run(["context", "read", arec, "--wait", "--timeout", "20"]);
  setTimeout(() => writeFileSync(arec, doc("Moment selection pending")), 400);
  setTimeout(() => writeFileSync(arec, doc("Complete", "## Transcript\n\nmake this button blue\n")), 1200);
  const result = await pending;
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /- Status: Complete/);
  assert.match(result.stdout, /make this button blue/);
  assert.ok(Date.now() - started >= 1000, "returned before the document was final");
}

// 2. Partial and Failed are final too.
for (const status of ["Partial: Clipy moment selection unavailable.", "Failed: capture stopped"]) {
  const arec = join(dir, "final.arec");
  writeFileSync(arec, doc(status));
  const result = await run(["context", "read", arec, "--wait", "--timeout", "5"]);
  assert.equal(result.code, 0, result.stderr);
  assert.ok(result.stdout.includes(`- Status: ${status}`));
}

// 3. Still preparing at the timeout: prints it as it is, with a note.
{
  const arec = join(dir, "slow.arec");
  writeFileSync(arec, doc("Preparing: still going"));
  const result = await run(["context", "read", arec, "--wait", "--timeout", "1"]);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /- Status: Preparing/);
  assert.match(result.stderr, /still being prepared/);
}

// 4. Without --wait nothing changes: printed at once, whatever the status.
{
  const arec = join(dir, "plain.arec");
  writeFileSync(arec, doc("Preparing: still going"));
  const result = spawnSync(process.execPath, [cli, "context", "read", arec], { env, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /- Status: Preparing/);
}

console.log("context read --wait: ok");
