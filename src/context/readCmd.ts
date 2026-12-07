/**
 * `clipy context read <bundle-path>` — prints a local bundle's recording.arec.
 * Output is for agents: plain, unpaged, uncoloured.
 *
 * Reading is lenient (AREC specification section 7.1): a bundle written by an
 * older or newer CLI is printed as it is. A missing or unfamiliar manifest is a
 * note on stderr, never a refusal; the only failure is having no document at all.
 *
 * `--wait` is for a take that is still being processed (the Mac app's talk key
 * pastes the path the moment the recording stops). While the document's
 * `- Status:` line says it is still being prepared, it re-reads the same file
 * until the status is final (Complete, Partial or Failed) or the timeout
 * passes, then prints it. A document with no status line is printed at once.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import {
  AREC_CANONICAL_FILENAME,
  AREC_LEGACY_FILENAME,
} from "../context-core/index.js";

function note(message: string): void {
  process.stderr.write(`note: ${message}\n`);
}

/** The `- Status:` line of an AREC, or null when it has none. */
export function arecStatus(doc: string): string | null {
  const match = /^- Status: (.*)$/m.exec(doc);
  return match ? match[1].trim() : null;
}

/** Whether an AREC is final: no status line, or Complete, Partial or Failed. */
export function arecSettled(doc: string): boolean {
  const status = arecStatus(doc);
  return status === null || /^(Complete|Partial|Failed)\b/i.test(status);
}

export interface ContextReadOptions {
  /** Wait for a document that is still being prepared. */
  wait?: boolean;
  /** How long --wait waits, in seconds. */
  timeoutSec?: number;
  /** How often --wait re-reads the file, in milliseconds. */
  pollMs?: number;
}

export async function cmdContextRead(target: string, options: ContextReadOptions = {}): Promise<void> {
  const doc = resolveDocument(target);
  if (options.wait) {
    const deadline = Date.now() + Math.max(0, options.timeoutSec ?? 300) * 1000;
    const pollMs = options.pollMs ?? 500;
    let text = readFileSync(doc, "utf8");
    while (!arecSettled(text) && Date.now() < deadline) {
      await new Promise((done) => setTimeout(done, pollMs));
      text = readFileSync(doc, "utf8");
    }
    if (!arecSettled(text)) {
      note(`${doc} is still being prepared (${arecStatus(text) ?? "no status"}); printing it as it is now. Read it again later for the rest.`);
    }
    process.stdout.write(text);
    return;
  }
  process.stdout.write(readFileSync(doc, "utf8"));
}

/** Finds the document to print, with notes about its bundle on stderr. */
function resolveDocument(target: string): string {
  const resolved = resolve(target);

  // An .arec or .md file given directly is printed as it is. Any other file in
  // a bundle (manifest.json, transcript.json) stands for its bundle folder.
  if (existsSync(resolved) && statSync(resolved).isFile() && /\.(arec|md)$/i.test(basename(resolved))) {
    return resolved;
  }

  const dir = existsSync(resolved) && statSync(resolved).isFile() ? resolve(resolved, "..") : resolved;
  const arec = join(dir, AREC_CANONICAL_FILENAME);
  const legacy = join(dir, AREC_LEGACY_FILENAME);
  const doc = existsSync(arec) ? arec : existsSync(legacy) ? legacy : null;
  if (!doc) {
    throw new Error(`${dir} has no ${AREC_CANONICAL_FILENAME} or ${AREC_LEGACY_FILENAME} to read.`);
  }

  const manifestPath = join(dir, "manifest.json");
  if (!existsSync(manifestPath)) {
    note(`${dir} has no manifest.json; printing the document without its provenance.`);
  } else {
    try {
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { bundleVersion?: unknown };
      if (manifest.bundleVersion !== 1) {
        note(
          `bundle version ${String(manifest.bundleVersion)} is not one this CLI knows (it writes 1); printing the document anyway. \`npm i -g @clipy/cli\` updates the CLI.`,
        );
      }
    } catch {
      note(`${manifestPath} is not valid JSON; printing the document anyway.`);
    }
  }
  return doc;
}
