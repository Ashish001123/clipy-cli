// PR evidence for `clipy proof`: claim checks with verdicts, before/after
// screenshot pairs, and the GitHub-ready Markdown that links each row to its
// moment in the uploaded proof. Pure helpers only (plus a header read for
// image sizes), so the upload path stays the one in index.ts.

import { closeSync, openSync, readSync } from "node:fs";

export type ProofVerdict = "pass" | "fail";

export interface ProofCheck {
  claim: string;
  verdict: ProofVerdict;
  observed?: string;
  /** Second the check is shown in the proof (deep-link target). */
  atSeconds: number;
  /** Frame mode: the 0-based frame this check belongs to. */
  frameIndex?: number;
}

export interface ImageSize {
  width: number;
  height: number;
}

export interface ProofPair {
  label?: string;
  beforeAtSeconds: number;
  afterAtSeconds: number;
  beforeSize: ImageSize;
  afterSize: ImageSize;
}

export interface ProofFrameRow {
  caption: string;
  atSeconds: number;
}

/** Reads the pixel size of a PNG, JPEG or WebP from its header. */
export function readImageSize(path: string): ImageSize | null {
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(1024 * 1024);
    const length = readSync(fd, buf, 0, buf.length, 0);
    return imageSizeFromBytes(buf.subarray(0, length));
  } finally {
    closeSync(fd);
  }
}

export function imageSizeFromBytes(b: Buffer): ImageSize | null {
  // PNG: signature, then IHDR with width/height as big-endian u32.
  if (b.length >= 24 && b.readUInt32BE(0) === 0x89504e47 && b.toString("latin1", 12, 16) === "IHDR") {
    return positive(b.readUInt32BE(16), b.readUInt32BE(20));
  }
  // JPEG: walk the segments to the first start-of-frame marker.
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8) {
    let offset = 2;
    while (offset + 9 < b.length) {
      if (b[offset] !== 0xff) return null;
      const marker = b[offset + 1];
      if (marker === 0xff) {
        offset += 1;
        continue;
      }
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        offset += 2;
        continue;
      }
      const segmentLength = b.readUInt16BE(offset + 2);
      const isStartOfFrame =
        marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
      if (isStartOfFrame) {
        return positive(b.readUInt16BE(offset + 7), b.readUInt16BE(offset + 5));
      }
      if (segmentLength < 2) return null;
      offset += 2 + segmentLength;
    }
    return null;
  }
  // WebP: RIFF container with a VP8, VP8L or VP8X first chunk.
  if (b.length >= 30 && b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP") {
    const chunk = b.toString("latin1", 12, 16);
    if (chunk === "VP8 ") {
      return positive(b.readUInt16LE(26) & 0x3fff, b.readUInt16LE(28) & 0x3fff);
    }
    if (chunk === "VP8L" && b[20] === 0x2f) {
      const b1 = b[21];
      const b2 = b[22];
      const b3 = b[23];
      const b4 = b[24];
      return positive(1 + (((b2 & 0x3f) << 8) | b1), 1 + (((b4 & 0x0f) << 10) | (b3 << 2) | ((b2 & 0xc0) >> 6)));
    }
    if (chunk === "VP8X") {
      return positive(1 + b.readUIntLE(24, 3), 1 + b.readUIntLE(27, 3));
    }
  }
  return null;
}

function positive(width: number, height: number): ImageSize | null {
  return width > 0 && height > 0 ? { width, height } : null;
}

export function formatSize(size: ImageSize): string {
  return `${size.width}x${size.height}`;
}

/** Second a frame is linked at: the middle of its hold, so the player lands on it. */
export function frameMomentSeconds(index: number, holdSeconds: number): number {
  return roundSeconds(index * holdSeconds + holdSeconds / 2);
}

export function roundSeconds(seconds: number): number {
  return Math.round(seconds * 100) / 100;
}

/** `m:ss`, with decimals kept only when the moment is not on a whole second. */
export function formatClock(seconds: number): string {
  const minutes = Math.floor(Math.max(0, seconds) / 60);
  const rest = Math.max(0, seconds) - minutes * 60;
  const [whole, fraction] = rest.toFixed(2).replace(/\.?0+$/, "").split(".");
  return `${minutes}:${(whole || "0").padStart(2, "0")}${fraction ? `.${fraction}` : ""}`;
}

/** The watch URL with `?t=<seconds>`, the deep link the watch page seeks to. */
export function watchLinkAt(shareUrl: string, seconds: number): string {
  try {
    const url = new URL(shareUrl);
    url.searchParams.set("t", String(roundSeconds(seconds)));
    return url.toString();
  } catch {
    return `${shareUrl}${shareUrl.includes("?") ? "&" : "?"}t=${roundSeconds(seconds)}`;
  }
}

/** One Markdown table cell: no pipes or line breaks that would end the row. */
export function markdownCell(text: string): string {
  return text
    .replace(/\r?\n+/g, " ")
    .replace(/\\/g, "\\\\")
    .replace(/\|/g, "\\|")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .trim();
}

function momentLink(shareUrl: string, seconds: number, prefix = ""): string {
  return `[${prefix}${formatClock(seconds)}](${watchLinkAt(shareUrl, seconds)})`;
}

function verdictCell(verdict: ProofVerdict): string {
  return verdict === "pass" ? "**PASS**" : "**FAIL**";
}

export interface ProofMarkdownInput {
  title: string;
  shareUrl: string;
  contextUrl: string;
  checks?: ProofCheck[];
  pairs?: ProofPair[];
  /** Frame mode without checks: one row per captioned frame. */
  frames?: ProofFrameRow[];
}

export function checkSummary(checks: ProofCheck[]): { total: number; passed: number; failed: number } {
  const passed = checks.filter((check) => check.verdict === "pass").length;
  return { total: checks.length, passed, failed: checks.length - passed };
}

/**
 * GitHub-flavoured Markdown for a pull request description or comment.
 * GitHub cannot show local screenshots, so every row links the uploaded proof
 * at the moment that shows it.
 */
export function renderProofMarkdown(input: ProofMarkdownInput): string {
  const lines: string[] = [];
  const title = markdownCell(input.title) || "Proof";
  const checks = input.checks ?? [];
  const pairs = input.pairs ?? [];
  const frames = input.frames ?? [];

  if (checks.length > 0) {
    const { total, passed, failed } = checkSummary(checks);
    lines.push(`### Verification: ${title}`, "");
    lines.push(
      failed === 0
        ? `**All ${total} check${total === 1 ? "" : "s"} passed.**`
        : `**${passed} of ${total} checks passed, ${failed} failed.**`,
      "",
    );
    const withObserved = checks.some((check) => check.observed);
    lines.push(
      withObserved ? "| # | Claim | Result | Observed | Evidence |" : "| # | Claim | Result | Evidence |",
      withObserved ? "|---|---|---|---|---|" : "|---|---|---|---|",
    );
    checks.forEach((check, index) => {
      const cells = [String(index + 1), markdownCell(check.claim), verdictCell(check.verdict)];
      if (withObserved) cells.push(check.observed ? markdownCell(check.observed) : "");
      cells.push(momentLink(input.shareUrl, check.atSeconds));
      lines.push(`| ${cells.join(" | ")} |`);
    });
    lines.push("");
  } else if (pairs.length > 0) {
    lines.push(`### Before and after: ${title}`, "");
    lines.push("| View | Before | After | Size |", "|---|---|---|---|");
    pairs.forEach((pair, index) => {
      const label = pair.label ? markdownCell(pair.label) : `Pair ${index + 1}`;
      const sameSize =
        pair.beforeSize.width === pair.afterSize.width && pair.beforeSize.height === pair.afterSize.height;
      const size = sameSize
        ? formatSize(pair.beforeSize)
        : `${formatSize(pair.beforeSize)} before, ${formatSize(pair.afterSize)} after`;
      lines.push(
        `| ${label} | ${momentLink(input.shareUrl, pair.beforeAtSeconds, "Before at ")} | ${momentLink(
          input.shareUrl,
          pair.afterAtSeconds,
          "After at ",
        )} | ${size} |`,
      );
    });
    lines.push("");
  } else {
    lines.push(`### Proof: ${title}`, "");
    if (frames.length > 0) {
      lines.push("| # | Shows | Moment |", "|---|---|---|");
      frames.forEach((frame, index) => {
        lines.push(
          `| ${index + 1} | ${markdownCell(frame.caption) || `Frame ${index + 1}`} | ${momentLink(
            input.shareUrl,
            frame.atSeconds,
          )} |`,
        );
      });
      lines.push("");
    }
  }

  lines.push(`Watch the proof: ${input.shareUrl}`);
  lines.push(`Agent context (AREC): ${input.contextUrl}`);
  if (checks.length > 0) {
    lines.push(
      "",
      "<sub>Verdicts and observed values are reported by the agent that ran the checks. Each evidence link opens the recording at that moment.</sub>",
    );
  } else if (pairs.length > 0) {
    lines.push("", "<sub>Each link opens the recording at that screenshot.</sub>");
  }
  return `${lines.join("\n")}\n`;
}
