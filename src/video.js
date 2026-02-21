import fs from "node:fs/promises";
import path from "node:path";
import { ensureDir, run, which } from "./utils.js";

export async function getVideoDurationSec(videoPath) {
  const ffprobe = await which("ffprobe");
  if (!ffprobe) {
    throw new Error("ffprobe not found. Install ffmpeg (it includes ffprobe).");
  }

  const args = [
    "-v",
    "error",
    "-show_entries",
    "format=duration",
    "-of",
    "default=noprint_wrappers=1:nokey=1",
    videoPath,
  ];
  const res = await run(ffprobe, args);
  if (res.code !== 0) {
    throw new Error(`ffprobe failed (${res.code}). stderr:\n${res.stderr}`);
  }
  const dur = Number.parseFloat(res.stdout.trim());
  return Number.isFinite(dur) ? dur : null;
}

function parseShowInfoPtsTimes(stderr) {
  // showinfo lines look like: "... pts_time:12.345 ..."
  const pts = [];
  const re = /pts_time:([0-9.]+)/g;
  let m;
  while ((m = re.exec(stderr)) !== null) {
    const v = Number.parseFloat(m[1]);
    if (Number.isFinite(v)) pts.push(v);
  }
  return pts;
}

export async function extractKeyframes({
  videoPath,
  outDir,
  maxKeyframes = 8,
  strategy = "scene", // "scene" | "interval" | "uniform"
  intervalSec = 2,
  sceneThreshold = 0.35,
  width = 512,
  quality = 4, // 2..31 (lower is better). For jpg, 2-5 is reasonable.
}) {
  const ffmpeg = await which("ffmpeg");
  if (!ffmpeg) {
    throw new Error("ffmpeg not found. Install it (macOS: `brew install ffmpeg`).");
  }

  await ensureDir(outDir);

  // Extract as JPEG to keep payload sizes down.
  const pattern = path.join(outDir, "frame_%03d.jpg");
  const common = ["-hide_banner", "-y", "-i", videoPath, "-frames:v", String(maxKeyframes)];

  let args;
  if (strategy === "scene") {
    // select -> scale -> showinfo (showinfo only runs on selected frames)
    const vf = `select='gt(scene,${sceneThreshold})',scale=${width}:-2,showinfo`;
    args = [...common, "-vf", vf, "-vsync", "vfr", "-q:v", String(quality), "-strict", "unofficial", pattern];
  } else if (strategy === "interval") {
    const fpsExpr = intervalSec > 0 ? `1/${intervalSec}` : "1";
    const vf = `fps=${fpsExpr},scale=${width}:-2`;
    args = [...common, "-vf", vf, "-q:v", String(quality), "-strict", "unofficial", pattern];
  } else if (strategy === "uniform") {
    const durationSec = await getVideoDurationSec(videoPath);
    if (durationSec == null || durationSec <= 0) {
      throw new Error("Could not determine video duration for uniform sampling.");
    }

    // Pick N timestamps evenly across the whole video.
    const frames = [];
    for (let i = 0; i < maxKeyframes; i++) {
      const ts = (durationSec * (i + 0.5)) / maxKeyframes;
      const file = path.join(outDir, `frame_${String(i + 1).padStart(3, "0")}.jpg`);
      const vf = `scale=${width}:-2`;
      const one = [
        "-hide_banner",
        "-y",
        "-ss",
        ts.toFixed(3),
        "-i",
        videoPath,
        "-frames:v",
        "1",
        "-vf",
        vf,
        "-q:v",
        String(quality),
        "-strict",
        "unofficial",
        file,
      ];

      const r = await run(ffmpeg, one);
      if (r.code !== 0) {
        throw new Error(`ffmpeg uniform frame extract failed (${r.code}) @ ${ts.toFixed(3)}s. stderr:\n${r.stderr}`);
      }
      frames.push({ index: i, path: file, timestampSec: ts });
    }

    return frames;
  } else {
    throw new Error(`Unknown keyframe strategy: ${strategy}`);
  }

  const res = await run(ffmpeg, args);
  if (res.code !== 0) {
    throw new Error(`ffmpeg keyframe extraction failed (${res.code}). stderr:\n${res.stderr}`);
  }

  const files = (await fs.readdir(outDir))
    .filter((f) => f.startsWith("frame_") && f.endsWith(".jpg"))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));

  const ptsTimes = strategy === "scene" ? parseShowInfoPtsTimes(res.stderr) : [];

  const frames = [];
  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    const abs = path.join(outDir, file);
    const timestampSec = strategy === "scene" ? ptsTimes[i] ?? null : i * intervalSec;
    frames.push({ index: i, path: abs, timestampSec });
  }

  // Scene detect can yield 0 frames on some content. Fallback to interval sampling.
  if (strategy === "scene" && frames.length === 0) {
    return extractKeyframes({
      videoPath,
      outDir,
      maxKeyframes,
      strategy: "uniform",
      intervalSec,
      sceneThreshold,
      width,
      quality,
    });
  }

  return frames;
}

export async function compressVideo(videoPath, outputPath, opts = {}) {
  const ffmpeg = await which("ffmpeg");
  if (!ffmpeg) {
    // No ffmpeg — fall back to sending the original file.
    return videoPath;
  }

  const width = opts.width ?? 1280;
  const fps = opts.fps ?? 30;
  const crf = opts.crf ?? 28;
  const preset = opts.preset ?? "fast";

  await ensureDir(path.dirname(outputPath));

  const args = [
    "-hide_banner",
    "-y",
    "-i",
    videoPath,
    "-vf",
    `scale=${width}:-2`,
    "-r",
    String(fps),
    "-c:v",
    "libx264",
    "-crf",
    String(crf),
    "-preset",
    preset,
    "-an",
    "-strict",
    "unofficial",
    outputPath,
  ];

  const res = await run(ffmpeg, args);
  if (res.code !== 0) {
    // Compression failed — fall back to the original file.
    return videoPath;
  }

  return outputPath;
}

export async function extractFramesAtTimestamps({
  videoPath,
  outDir,
  timestampsSec,
  width = 512,
  quality = 4,
}) {
  const ffmpeg = await which("ffmpeg");
  if (!ffmpeg) {
    throw new Error("ffmpeg not found. Install it (macOS: `brew install ffmpeg`).");
  }

  await ensureDir(outDir);

  const tsList = Array.isArray(timestampsSec) ? timestampsSec : [];
  const frames = [];
  const errors = [];

  for (let i = 0; i < tsList.length; i++) {
    const tsRaw = tsList[i];
    const ts = typeof tsRaw === "number" ? tsRaw : Number.parseFloat(String(tsRaw));
    if (!Number.isFinite(ts) || ts < 0) continue;

    const file = path.join(outDir, `frame_${String(frames.length + 1).padStart(3, "0")}.jpg`);
    const vf = `scale=${width}:-2`;
    const one = [
      "-hide_banner",
      "-y",
      "-ss",
      ts.toFixed(3),
      "-i",
      videoPath,
      "-frames:v",
      "1",
      "-vf",
      vf,
      "-q:v",
      String(quality),
      "-strict",
      "unofficial",
      file,
    ];

    const r = await run(ffmpeg, one);
    if (r.code !== 0) {
      errors.push(`@ ${ts.toFixed(3)}s: ${r.stderr.trim()}`);
      continue;
    }

    frames.push({ index: frames.length, path: file, timestampSec: ts });
  }

  if (frames.length === 0 && errors.length > 0) {
    throw new Error(`ffmpeg timestamp frame extraction failed. Example error:\n${errors[0]}`);
  }

  return frames;
}
