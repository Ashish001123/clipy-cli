/**
 * Where a context bundle lives on disk.
 *
 * Bundles used to be named `clipy-context-<hash>`, which is stable but tells a
 * person nothing: a folder of twenty imports reads as twenty hashes. They are
 * now named after the video ("How to Use Your Claude Sub in Hermes Agent"),
 * with three rules that keep that safe and keep reruns idempotent:
 *
 * 1. A rerun finds the bundle it wrote before by the SOURCE recorded in its
 *    manifest, not by its name. A title that changed upstream, a --title
 *    override, or an older `clipy-context-<hash>` folder all resolve to the
 *    same folder instead of a second copy.
 * 2. Titles are untrusted text from YouTube or Loom. Every character a
 *    filesystem treats specially is removed, so a title can never name a path
 *    outside the output directory, a hidden file, or a reserved Windows device.
 * 3. A name that is already taken by something else (a different video with
 *    the same title, or a folder that is not a bundle) gets a short hash
 *    suffix, never an overwrite.
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { slugHash, type ContextSource } from "../context-core/index.js";

/** Long enough for a real title, short enough for Windows' 260-char paths. */
const MAX_NAME_LENGTH = 80;

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;

export function legacyBundleName(fingerprint: string): string {
  return `clipy-context-${slugHash(fingerprint)}`;
}

/**
 * A title made safe to use as one folder name on macOS, Linux and Windows.
 * Spaces are kept on purpose (people read these folders). Returns "" when
 * nothing usable is left, and the caller falls back to the hash name.
 */
export function folderNameFromTitle(raw: string): string {
  let name = raw
    // Lone surrogates (from a malformed upstream title) are not valid Unicode
    // and make encodeURIComponent throw; drop them before anything else.
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "")
    .normalize("NFC")
    // Path separators, Windows-reserved punctuation and every control character.
    .replace(/[\u0000-\u001f\u007f/\\:*?"<>|]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    // A leading dot hides the folder; trailing dots and spaces are illegal on Windows.
    .replace(/^[.\s]+/, "")
    .replace(/[.\s]+$/, "");
  if (name.length > MAX_NAME_LENGTH) {
    // Cap in UTF-16 units (keeps the name under 255 bytes on every file
    // system), but never split a surrogate pair such as an emoji.
    let end = MAX_NAME_LENGTH;
    if (/[\uD800-\uDBFF]/.test(name[end - 1] ?? "")) end -= 1;
    const cut = name.slice(0, end);
    const lastSpace = cut.lastIndexOf(" ");
    name = (lastSpace > MAX_NAME_LENGTH / 2 ? cut.slice(0, lastSpace) : cut).replace(/[.\s]+$/, "");
  }
  if (name === "." || name === "..") return "";
  if (WINDOWS_RESERVED.test(name)) name = `${name} video`;
  return name;
}

/** The identity of a source, independent of its title or the compiler version. */
export function sourceKey(source: Pick<ContextSource, "kind" | "providerId" | "contentHash">): string | null {
  const id = source.providerId ?? source.contentHash;
  return id ? `${source.kind}:${id}` : null;
}

function readSourceKey(dir: string): string | null {
  try {
    const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as { source?: ContextSource };
    return manifest.source ? sourceKey(manifest.source) : null;
  } catch {
    return null;
  }
}

function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** A bundle already written for this source directly inside `dir`, if any. */
export function findExistingBundle(dir: string, source: ContextSource, fingerprint: string): string | null {
  const legacy = join(dir, legacyBundleName(fingerprint));
  if (isDir(legacy)) return legacy;
  const key = sourceKey(source);
  if (!key || !existsSync(dir)) return null;
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return null;
  }
  for (const entry of entries) {
    if (entry.startsWith(".")) continue;
    const candidate = join(dir, entry);
    if (isDir(candidate) && readSourceKey(candidate) === key) return candidate;
  }
  return null;
}

/**
 * The folder this import writes to: the existing bundle for the same source
 * when there is one, otherwise a fresh readable name that nothing else owns.
 * `preferredName` (already sanitized by the caller, e.g. "03 - Title" in a
 * playlist) wins over the title when given.
 */
export function chooseBundleDir(
  dir: string,
  opts: { title: string; source: ContextSource; fingerprint: string; preferredName?: string },
): string {
  const existing = findExistingBundle(dir, opts.source, opts.fingerprint);
  if (existing) return existing;

  const legacy = legacyBundleName(opts.fingerprint);
  const base = opts.preferredName || folderNameFromTitle(opts.title);
  if (!base) return join(dir, legacy);

  const suffix = slugHash(opts.fingerprint).slice(0, 8);
  for (const name of [base, `${base} (${suffix})`]) {
    if (!existsSync(join(dir, name))) return join(dir, name);
  }
  return join(dir, legacy);
}
