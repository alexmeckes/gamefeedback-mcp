import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

import { expandTilde, ensureDir, isoRunId, pathExists, run, which } from "./utils.js";
import { compressVideo, extractFramesAtTimestamps, extractKeyframes, getVideoDurationSec } from "./video.js";
import { geminiDescribeKeyframes, geminiDescribeVideo } from "./gemini.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function badArgs(msg) {
  const err = new Error(msg);
  err.name = "BadArguments";
  return err;
}

async function loadImageB64(p) {
  const buf = await fs.readFile(p);
  return buf.toString("base64");
}

function asNumber(v, { min = null, max = null } = {}) {
  const n = typeof v === "number" ? v : Number.parseFloat(String(v));
  if (!Number.isFinite(n)) return null;
  if (min != null && n < min) return null;
  if (max != null && n > max) return null;
  return n;
}

function normalizeAnalyzeArgs(args) {
  if (!args || typeof args !== "object") throw badArgs("Missing arguments object.");
  const video_path = expandTilde(args.video_path);
  if (!video_path || typeof video_path !== "string") throw badArgs("video_path is required.");

  const gemini_input = args.gemini_input ?? "video"; // "video" | "keyframes"
  const max_keyframes = asNumber(args.max_keyframes ?? 8, { min: 1, max: 32 }) ?? 8;
  const keyframe_strategy = args.keyframe_strategy ?? "scene";
  const interval_sec = asNumber(args.interval_sec ?? 2, { min: 0.1, max: 60 }) ?? 2;
  const scene_threshold = asNumber(args.scene_threshold ?? 0.35, { min: 0.01, max: 1 }) ?? 0.35;
  const keyframe_width = asNumber(args.keyframe_width ?? 512, { min: 160, max: 1920 }) ?? 512;
  const include_images = args.include_images ?? true;
  const extract_keyframes = args.extract_keyframes ?? true;
  const keyframes_from_gemini = args.keyframes_from_gemini ?? true;
  const prompt = typeof args.prompt === "string" ? args.prompt : "";
  const output_dir = expandTilde(args.output_dir);
  const skip_gemini = args.skip_gemini ?? false;
  const compress_video = args.compress_video ?? true;
  const compress_width = asNumber(args.compress_width ?? 1280, { min: 320, max: 3840 }) ?? 1280;
  const compress_fps = asNumber(args.compress_fps ?? 30, { min: 1, max: 120 }) ?? 30;
  const compress_crf = asNumber(args.compress_crf ?? 28, { min: 0, max: 51 }) ?? 28;
  const cleanup_uploaded_file = args.cleanup_uploaded_file ?? false;
  const upload_processing_timeout_ms =
    asNumber(args.upload_processing_timeout_ms ?? 120000, { min: 1000, max: 600000 }) ?? 120000;
  const inline_max_bytes = asNumber(args.inline_max_bytes ?? 15 * 1024 * 1024, { min: 1024 * 1024, max: 200 * 1024 * 1024 });

  return {
    video_path,
    gemini_input,
    max_keyframes,
    keyframe_strategy,
    interval_sec,
    scene_threshold,
    keyframe_width,
    include_images: Boolean(include_images),
    extract_keyframes: Boolean(extract_keyframes),
    keyframes_from_gemini: Boolean(keyframes_from_gemini),
    prompt,
    output_dir,
    skip_gemini: Boolean(skip_gemini),
    compress_video: Boolean(compress_video),
    compress_width,
    compress_fps,
    compress_crf,
    cleanup_uploaded_file: Boolean(cleanup_uploaded_file),
    upload_processing_timeout_ms,
    inline_max_bytes: inline_max_bytes == null ? null : Math.floor(inline_max_bytes),
  };
}

function parseKeyframeTimestampsSecFromGemini(text, { maxCount = 8 } = {}) {
  if (!text) return [];
  const m = String(text).match(/KEYFRAME_TIMESTAMPS_SEC\s*:\s*([^\r\n]+)/i);
  if (!m) return [];

  const nums = [];
  const line = m[1];
  const re = /-?\d+(?:\.\d+)?/g;
  let mm;
  while ((mm = re.exec(line)) !== null) {
    const v = Number.parseFloat(mm[0]);
    if (Number.isFinite(v) && v >= 0) nums.push(v);
  }

  const uniq = Array.from(new Set(nums.map((n) => Number(n.toFixed(3))))).sort((a, b) => a - b);
  return uniq.slice(0, Math.max(1, maxCount));
}

async function toolExtractKeyframes(args) {
  const a = normalizeAnalyzeArgs(args);
  if (!(await pathExists(a.video_path))) throw new Error(`Video not found: ${a.video_path}`);

  const runId = isoRunId();
  const outDir = a.output_dir
    ? path.resolve(a.output_dir)
    : path.resolve(__dirname, "..", "runs", runId, "keyframes");
  await ensureDir(outDir);

  const frames = await extractKeyframes({
    videoPath: a.video_path,
    outDir,
    maxKeyframes: a.max_keyframes,
    strategy: a.keyframe_strategy,
    intervalSec: a.interval_sec,
    sceneThreshold: a.scene_threshold,
    width: a.keyframe_width,
  });

  const lines = [];
  lines.push(`# Keyframes`);
  lines.push(`Video: ${a.video_path}`);
  lines.push(`Output dir: ${outDir}`);
  lines.push(`Count: ${frames.length}`);
  lines.push("");
  for (const f of frames) {
    const ts = f.timestampSec == null ? "unknown" : `${f.timestampSec.toFixed(3)}s`;
    lines.push(`- [${f.index}] ${ts} ${f.path}`);
  }

  const content = [{ type: "text", text: lines.join("\n") }];
  if (a.include_images) {
    for (const f of frames) {
      const b64 = await loadImageB64(f.path);
      content.push({ type: "image", mimeType: "image/jpeg", data: b64 });
    }
  }

  return { content };
}

async function toolAnalyzeGameplayVideo(args) {
  const a = normalizeAnalyzeArgs(args);
  if (!(await pathExists(a.video_path))) throw new Error(`Video not found: ${a.video_path}`);

  const runId = isoRunId();
  const runDir = a.output_dir ? path.resolve(a.output_dir) : path.resolve(__dirname, "..", "runs", runId);
  const framesDir = path.join(runDir, "keyframes");

  await ensureDir(runDir);

  // Compress video before uploading to Gemini.
  let geminiVideoPath = a.video_path;
  if (!a.skip_gemini && a.compress_video) {
    const compressedPath = path.join(runDir, "compressed.mp4");
    geminiVideoPath = await compressVideo(a.video_path, compressedPath, {
      width: a.compress_width,
      fps: a.compress_fps,
      crf: a.compress_crf,
    });
  }

  const apiKey = process.env.GEMINI_API_KEY ?? "";
  const model = process.env.GEMINI_MODEL ?? "gemini-2.5-flash";
  const basePrompt = process.env.ANALYSIS_PROMPT || null;

  let durationSec = null;
  try {
    durationSec = await getVideoDurationSec(a.video_path);
  } catch {
    // ffprobe missing is common; duration is nice-to-have.
    durationSec = null;
  }

  let geminiText = "";
  let geminiRawPath = null;
  let keyframeTsFromGemini = [];
  if (!a.skip_gemini) {
    if (a.gemini_input === "video") {
      const r = await geminiDescribeVideo({
        apiKey,
        model,
        basePrompt,
        videoPath: geminiVideoPath,
        extraPrompt: a.prompt,
        maxKeyframesHint: a.max_keyframes,
        inlineMaxBytes: a.inline_max_bytes ?? undefined,
        uploadProcessingTimeoutMs: a.upload_processing_timeout_ms,
        cleanupUploadedFile: a.cleanup_uploaded_file,
      });
      geminiText = r.text || "";
      keyframeTsFromGemini = parseKeyframeTimestampsSecFromGemini(geminiText, { maxCount: a.max_keyframes });

      geminiRawPath = path.join(runDir, "gemini_raw.json");
      await fs.writeFile(geminiRawPath, JSON.stringify(r.raw, null, 2), "utf8");

      if (r.uploadedFile) {
        await fs.writeFile(path.join(runDir, "gemini_uploaded_file.json"), JSON.stringify(r.uploadedFile, null, 2), "utf8");
      }
    } else if (a.gemini_input === "keyframes") {
      // Keyframes are both the analysis inputs and (optionally) returned outputs.
      if (!a.extract_keyframes) {
        throw new Error("gemini_input='keyframes' requires extract_keyframes=true.");
      }
    } else {
      throw new Error(`Unknown gemini_input: ${a.gemini_input}`);
    }
  }

  let frames = [];
  let framesMethod = "none";
  const shouldExtractFrames = a.extract_keyframes || (!a.skip_gemini && a.gemini_input === "keyframes");
  if (shouldExtractFrames) {
    const ffmpegPath = await which("ffmpeg");
    if (!ffmpegPath) throw new Error("ffmpeg not found. Install it (macOS: `brew install ffmpeg`).");

    await ensureDir(framesDir);

    if (!a.skip_gemini && a.gemini_input === "keyframes") {
      frames = await extractKeyframes({
        videoPath: a.video_path,
        outDir: framesDir,
        maxKeyframes: a.max_keyframes,
        strategy: a.keyframe_strategy,
        intervalSec: a.interval_sec,
        sceneThreshold: a.scene_threshold,
        width: a.keyframe_width,
      });
      framesMethod = a.keyframe_strategy;

      const r = await geminiDescribeKeyframes({
        apiKey,
        model,
        basePrompt,
        frames,
        extraPrompt: a.prompt,
      });
      geminiText = r.text || "";
      geminiRawPath = path.join(runDir, "gemini_raw.json");
      await fs.writeFile(geminiRawPath, JSON.stringify(r.raw, null, 2), "utf8");
    } else if (!a.skip_gemini && a.gemini_input === "video" && a.keyframes_from_gemini && keyframeTsFromGemini.length > 0) {
      frames = await extractFramesAtTimestamps({
        videoPath: a.video_path,
        outDir: framesDir,
        timestampsSec: keyframeTsFromGemini,
        width: a.keyframe_width,
      });
      framesMethod = "gemini_timestamps";
    } else {
      frames = await extractKeyframes({
        videoPath: a.video_path,
        outDir: framesDir,
        maxKeyframes: a.max_keyframes,
        strategy: a.keyframe_strategy,
        intervalSec: a.interval_sec,
        sceneThreshold: a.scene_threshold,
        width: a.keyframe_width,
      });
      framesMethod = a.keyframe_strategy;
    }
  }

  const reportLines = [];
  reportLines.push(`# Gameplay Context Pack`);
  reportLines.push("");
  reportLines.push(`Video: ${a.video_path}`);
  if (durationSec != null) reportLines.push(`Duration: ${durationSec.toFixed(2)}s`);
  reportLines.push(`Run dir: ${runDir}`);
  reportLines.push(`Gemini input: ${a.gemini_input}`);
  reportLines.push(`Keyframes: ${frames.length} (${framesMethod})`);
  if (keyframeTsFromGemini.length > 0) reportLines.push(`Gemini keyframe timestamps: ${keyframeTsFromGemini.join(", ")}`);
  if (geminiRawPath) reportLines.push(`Gemini raw: ${geminiRawPath}`);
  reportLines.push("");
  if (frames.length > 0) {
    reportLines.push(`## Keyframes`);
    for (const f of frames) {
      const ts = f.timestampSec == null ? "unknown" : `${f.timestampSec.toFixed(3)}s`;
      reportLines.push(`- [${f.index}] ${ts} ${f.path}`);
    }
    reportLines.push("");
  }
  reportLines.push(`## Gemini Description`);
  reportLines.push(geminiText ? geminiText : "(Gemini skipped or returned empty text.)");

  const reportPath = path.join(runDir, "context_pack.md");
  await fs.writeFile(reportPath, reportLines.join("\n"), "utf8");

  const content = [{ type: "text", text: reportLines.join("\n") }];
  if (a.include_images) {
    for (const f of frames) {
      const b64 = await loadImageB64(f.path);
      content.push({ type: "image", mimeType: "image/jpeg", data: b64 });
    }
  }
  return { content };
}

async function toolRecordScreen(args) {
  // macOS only: uses ffmpeg avfoundation screen capture.
  if (process.platform !== "darwin") {
    throw new Error("record_screen is only implemented for macOS (darwin) right now.");
  }

  if (!args || typeof args !== "object") throw badArgs("Missing arguments object.");
  const duration = asNumber(args.duration_sec ?? 10, { min: 1, max: 3600 });
  if (!duration) throw badArgs("duration_sec must be a number between 1 and 3600.");

  const framerate = asNumber(args.framerate ?? 30, { min: 1, max: 120 }) ?? 30;
  const input = typeof args.input === "string" && args.input.trim() ? args.input.trim() : "Capture screen 0";

  const outPathRaw = expandTilde(args.output_path);
  const runId = isoRunId();
  const outPath = outPathRaw
    ? path.resolve(outPathRaw)
    : path.resolve(__dirname, "..", "runs", runId, "recording.mp4");

  await ensureDir(path.dirname(outPath));

  const ffmpeg = await which("ffmpeg");
  if (!ffmpeg) throw new Error("ffmpeg not found. Install it (macOS: `brew install ffmpeg`).");

  // Note: macOS will prompt for Screen Recording permission the first time.
  const ffArgs = [
    "-hide_banner",
    "-y",
    "-f",
    "avfoundation",
    "-framerate",
    String(framerate),
    "-i",
    input,
    "-t",
    String(duration),
    "-pix_fmt",
    "yuv420p",
    "-an",
    outPath,
  ];

  const { code, stderr } = await run(ffmpeg, ffArgs);
  if (code !== 0) {
    throw new Error(
      `ffmpeg screen recording failed (${code}).\n` +
        `Tip: run \`ffmpeg -f avfoundation -list_devices true -i \"\"\` to find the right input.\n` +
        `stderr:\n${stderr}`
    );
  }

  const content = [{ type: "text", text: `Recorded: ${outPath}` }];
  return { content };
}

const server = new Server(
  { name: "gamefeedback-mcp", version: "0.1.0" },
  { capabilities: { tools: {} } }
);

server.setRequestHandler(ListToolsRequestSchema, async () => {
  return {
    tools: [
      {
        name: "analyze_gameplay_video",
        description:
          "Analyzes a gameplay recording with Gemini (full video upload by default), extracts keyframes, and returns a bundled context pack (text + optional keyframe images).",
        inputSchema: {
          type: "object",
          properties: {
            video_path: { type: "string", description: "Path to a local gameplay video file (mp4/mov/etc)." },
            gemini_input: {
              type: "string",
              enum: ["video", "keyframes"],
              description:
                "What to send to Gemini. 'video' uploads the whole recording (recommended). 'keyframes' sends extracted still frames only. Default 'video'.",
            },
            max_keyframes: { type: "number", description: "Max number of keyframes to extract (1-32). Default 8." },
            keyframe_strategy: {
              type: "string",
              enum: ["scene", "interval", "uniform"],
              description: "Keyframe selection strategy. Default 'scene'. 'uniform' spreads frames across the whole video.",
            },
            interval_sec: { type: "number", description: "For interval strategy: seconds between frames. Default 2." },
            scene_threshold: {
              type: "number",
              description: "For scene strategy: sensitivity (0.01-1). Default 0.35.",
            },
            keyframe_width: { type: "number", description: "Keyframe width in pixels. Default 512." },
            include_images: { type: "boolean", description: "Include extracted keyframes as MCP image outputs. Default true." },
            extract_keyframes: {
              type: "boolean",
              description:
                "If true, extracts keyframes locally (requires ffmpeg) and optionally returns them as images. Default true.",
            },
            keyframes_from_gemini: {
              type: "boolean",
              description:
                "If gemini_input='video', try to parse Gemini-provided keyframe timestamps and extract frames at those times. Default true.",
            },
            prompt: { type: "string", description: "Extra instructions appended to the Gemini prompt." },
            output_dir: { type: "string", description: "Optional output directory. Default: runs/<timestamp>." },
            skip_gemini: { type: "boolean", description: "If true, only extracts keyframes and returns them without Gemini." },
            compress_video: {
              type: "boolean",
              description:
                "If true, compresses the video before sending to Gemini (much faster upload, lower token usage). Default true.",
            },
            compress_width: {
              type: "number",
              description: "Compressed video width in pixels (320-3840). Default 1280.",
            },
            compress_fps: {
              type: "number",
              description: "Compressed video framerate (1-120). Default 30.",
            },
            compress_crf: {
              type: "number",
              description: "H.264 CRF quality (0=lossless, 51=worst). Default 28.",
            },
            cleanup_uploaded_file: {
              type: "boolean",
              description:
                "If gemini_input='video' and the recording is uploaded via the Files API, delete it after analysis (best-effort). Default false.",
            },
            upload_processing_timeout_ms: {
              type: "number",
              description:
                "How long to wait for Gemini to finish processing the uploaded video (in ms). Default 120000.",
            },
            inline_max_bytes: {
              type: "number",
              description:
                "For small videos only: inline base64 payload threshold in bytes. Over this uses Files API upload. Default ~15MiB.",
            },
          },
          required: ["video_path"],
        },
      },
      {
        name: "extract_keyframes",
        description: "Extracts keyframes from a gameplay recording and returns a frame list (+ optional images).",
        inputSchema: {
          type: "object",
          properties: {
            video_path: { type: "string", description: "Path to a local gameplay video file (mp4/mov/etc)." },
            max_keyframes: { type: "number", description: "Max number of keyframes to extract (1-32). Default 8." },
            keyframe_strategy: {
              type: "string",
              enum: ["scene", "interval", "uniform"],
              description: "Default 'scene'. 'uniform' spreads frames across the whole video.",
            },
            interval_sec: { type: "number", description: "For interval strategy: seconds between frames. Default 2." },
            scene_threshold: { type: "number", description: "For scene strategy: sensitivity (0.01-1). Default 0.35." },
            keyframe_width: { type: "number", description: "Keyframe width in pixels. Default 512." },
            include_images: { type: "boolean", description: "Include extracted keyframes as MCP image outputs. Default true." },
            output_dir: { type: "string", description: "Optional output directory. Default: runs/<timestamp>/keyframes." },
          },
          required: ["video_path"],
        },
      },
      {
        name: "record_screen",
        description:
          "Records the screen to a local mp4 using ffmpeg (macOS only). You may need to grant Screen Recording permission.",
        inputSchema: {
          type: "object",
          properties: {
            duration_sec: { type: "number", description: "Recording duration in seconds. Default 10." },
            framerate: { type: "number", description: "Capture framerate. Default 30." },
            input: {
              type: "string",
              description:
                "ffmpeg avfoundation input device string (e.g. 'Capture screen 0'). Run: ffmpeg -f avfoundation -list_devices true -i \"\"",
            },
            output_path: { type: "string", description: "Output .mp4 path. Default: runs/<timestamp>/recording.mp4" },
          },
          required: ["duration_sec"],
        },
      },
    ],
  };
});

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const name = request.params.name;
  const args = request.params.arguments ?? {};

  try {
    if (name === "analyze_gameplay_video") return await toolAnalyzeGameplayVideo(args);
    if (name === "extract_keyframes") return await toolExtractKeyframes(args);
    if (name === "record_screen") return await toolRecordScreen(args);
    throw new Error(`Unknown tool: ${name}`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { content: [{ type: "text", text: `Error: ${msg}` }], isError: true };
  }
});

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((e) => {
  // eslint-disable-next-line no-console
  console.error(e);
  process.exit(1);
});
