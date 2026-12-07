#!/usr/bin/env node
/**
 * YouTube's "Sign in to confirm you're not a bot" wall gets its own stable
 * code and a remediation that works, instead of "report this as a bug".
 * CLIPY_YTDLP_COOKIES_FROM_BROWSER is opt-in, names a known browser only, and
 * can never inject another yt-dlp flag.
 */
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const m = await import(join(here, "..", "dist", "context", "ytdlp.js"));

// --- cookieArgs -------------------------------------------------------------
assert.deepEqual(m.cookieArgs({}), [], "unset adds nothing");
assert.deepEqual(m.cookieArgs({ CLIPY_YTDLP_COOKIES_FROM_BROWSER: "" }), []);
assert.deepEqual(m.cookieArgs({ CLIPY_YTDLP_COOKIES_FROM_BROWSER: "chrome" }), ["--cookies-from-browser", "chrome"]);
assert.deepEqual(m.cookieArgs({ CLIPY_YTDLP_COOKIES_FROM_BROWSER: "Firefox" }), ["--cookies-from-browser", "Firefox"]);
assert.deepEqual(m.cookieArgs({ CLIPY_YTDLP_COOKIES_FROM_BROWSER: "chrome:Profile 1" }), [], "whitespace is refused");
assert.deepEqual(m.cookieArgs({ CLIPY_YTDLP_COOKIES_FROM_BROWSER: "chrome:Default" }), ["--cookies-from-browser", "chrome:Default"]);
assert.deepEqual(m.cookieArgs({ CLIPY_YTDLP_COOKIES_FROM_BROWSER: "netscape" }), [], "unknown browser is ignored");
assert.deepEqual(m.cookieArgs({ CLIPY_YTDLP_COOKIES_FROM_BROWSER: "--exec=rm" }), [], "a flag can never get through");

// --- the wall is recognised ---------------------------------------------------
assert.ok(m.isSignInWall("ERROR: [youtube] abc: Sign in to confirm you’re not a bot. Use --cookies-from-browser"));
assert.ok(m.isSignInWall("ERROR: [youtube] abc: Sign in to confirm you're not a bot."));
assert.ok(!m.isSignInWall("ERROR: [youtube] abc: Video unavailable"));

// --- fetchVideoMeta turns the wall into youtube_sign_in_required --------------
const dir = mkdtempSync(join(tmpdir(), "clipy-signin-"));
const log = join(dir, "argv.log");
const stub = join(dir, "yt-dlp");
writeFileSync(
  stub,
  `#!/usr/bin/env node
require("node:fs").appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + "\\n");
process.stderr.write("ERROR: [youtube] jNQXAC9IVRw: Sign in to confirm you\\u2019re not a bot. Use --cookies-from-browser or --cookies for the authentication.\\n");
process.exit(1);
`,
);
chmodSync(stub, 0o755);

delete process.env.CLIPY_YTDLP_COOKIES_FROM_BROWSER;
await assert.rejects(
  () => m.fetchVideoMeta(stub, "https://www.youtube.com/watch?v=jNQXAC9IVRw"),
  (e) => {
    assert.equal(e.name, "ImportError");
    assert.equal(e.code, "youtube_sign_in_required");
    assert.match(e.remediation, /CLIPY_YTDLP_COOKIES_FROM_BROWSER=chrome/);
    assert.doesNotMatch(e.remediation, /report this output as a bug/);
    return true;
  },
);
let argv = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l));
assert.ok(!argv[0].includes("--cookies-from-browser"), "no cookies unless asked");
assert.deepEqual(argv[0].slice(0, 2), ["--ignore-config", "--no-playlist"], "--ignore-config stays first");

process.env.CLIPY_YTDLP_COOKIES_FROM_BROWSER = "chrome";
await assert.rejects(
  () => m.fetchVideoMeta(stub, "https://www.youtube.com/watch?v=jNQXAC9IVRw"),
  (e) => {
    assert.equal(e.code, "youtube_sign_in_required");
    assert.match(e.remediation, /still refused/, "with cookies set, the advice changes");
    return true;
  },
);
argv = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l));
const withCookies = argv[1];
const i = withCookies.indexOf("--cookies-from-browser");
assert.ok(i > 0 && withCookies[i + 1] === "chrome", "the opt-in reaches yt-dlp as two argv entries");
assert.ok(existsSync(log));

console.log("context-youtube-signin: ok");
