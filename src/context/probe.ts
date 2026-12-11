/** ffprobe wrapper for local-file imports. */

import { resolveFf, runFf } from "./ffmpeg.js";

export interface ProbeResult {
  durationMs: number;
  width?: number;
  height?: number;
  hasVideo: boolean;
}

export interface ProbeOptions {
  requireVideo?: boolean;
  notify?: (msg: string) => void;
}

export async function probeVideo(path: string, opts: ProbeOptions = {}): Promise<ProbeResult> {
  const notify = opts.notify ?? (() => {});
  const requireVideo = opts.requireVideo ?? true;
  const bin = await resolveFf("ffprobe", notify);
  const res = await runFf(
    bin,
    ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", path],
    60_000,
  );
  if (res.code !== 0) {
    throw new Error(`ffprobe could not read ${path}: ${res.stderr.trim().split("\n").pop() ?? `exit ${res.code}`}`);
  }

  let parsed: { streams?: unknown; format?: unknown };
  try {
    parsed = JSON.parse(res.stdout) as typeof parsed;
  } catch {
    throw new Error(`ffprobe returned unparseable output for ${path}`);
  }

  const streams = Array.isArray(parsed.streams) ? (parsed.streams as Record<string, unknown>[]) : [];
  const video = streams.find((s) => s.codec_type === "video");
  if (!video && requireVideo) {
    throw new Error(`${path} has no video stream — Clipy context imports need a video file.`);
  }
  const audio = streams.find((s) => s.codec_type === "audio");
  if (!video && !audio) {
    throw new Error(`${path} has no audio or video stream — Clipy context imports need a media file.`);
  }

  const format = (parsed.format ?? {}) as Record<string, unknown>;
  const primary = video ?? audio!;
  const seconds = Number(format.duration ?? primary.duration);
  const width = video ? Number(video.width) : NaN;
  const height = video ? Number(video.height) : NaN;

  return {
    durationMs: Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 1000) : 0,
    ...(Number.isFinite(width) && width > 0 ? { width } : {}),
    ...(Number.isFinite(height) && height > 0 ? { height } : {}),
    hasVideo: Boolean(video),
  };
}
