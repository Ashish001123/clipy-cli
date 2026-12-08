/**
 * `--frame-at` values: times in the video the user wants a frame of.
 *
 * Accepts what a person copies off a player: `90`, `90s`, `1:30`, `1:02:03`,
 * with optional fractional seconds, comma-separated or repeated.
 */
import { ImportError } from "./errors.js";

const CLOCK = /^(?:(\d+):)?(?:(\d+):)?(\d+(?:\.\d+)?)s?$/;

export function parseClockMs(raw: string): number | null {
  const value = raw.trim().toLowerCase();
  const match = CLOCK.exec(value);
  if (!match) return null;
  // With one colon the first group is minutes; with two it is hours.
  const [, a, b, s] = match;
  const hours = a !== undefined && b !== undefined ? Number(a) : 0;
  const minutes = a !== undefined && b !== undefined ? Number(b) : a !== undefined ? Number(a) : 0;
  const seconds = Number(s);
  if ((a !== undefined || b !== undefined) && seconds >= 60) return null;
  if (a !== undefined && b !== undefined && minutes >= 60) return null;
  const ms = Math.round(((hours * 60 + minutes) * 60 + seconds) * 1000);
  return Number.isFinite(ms) ? ms : null;
}

export function parseFrameAt(values: string[] | undefined): number[] {
  const out: number[] = [];
  for (const value of values ?? []) {
    for (const part of value.split(",")) {
      if (!part.trim()) continue;
      const ms = parseClockMs(part);
      if (ms === null) {
        throw new ImportError(
          "invalid_option",
          `--frame-at "${part.trim()}" is not a time in the video.`,
          `Use seconds or a clock time, comma-separated or repeated: --frame-at 90,4:05,1:02:03`,
        );
      }
      out.push(ms);
    }
  }
  return out;
}
