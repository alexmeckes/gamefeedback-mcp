import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function pickCandidateText(apiResponse) {
  // generativelanguage.googleapis.com responses typically look like:
  // { candidates: [ { content: { parts: [ { text: "..." } ] } } ] }
  const cand = apiResponse?.candidates?.[0];
  const parts = cand?.content?.parts;
  if (Array.isArray(parts)) {
    const t = parts.map((p) => p?.text).filter(Boolean).join("\n");
    if (t) return t;
  }
  return null;
}

function modelIdFrom(model) {
  return String(model || "").replace(/^models\//, "");
}

function guessMimeType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".mp4") return "video/mp4";
  if (ext === ".mov") return "video/quicktime";
  if (ext === ".webm") return "video/webm";
  if (ext === ".mkv") return "video/x-matroska";
  return "video/mp4";
}

async function geminiGenerateContent({ apiKey, model, baseUrl, parts, generationConfig }) {
  if (!apiKey) throw new Error("Missing GEMINI_API_KEY (or pass apiKey explicitly).");
  const modelId = modelIdFrom(model);
  if (!modelId) throw new Error("Missing Gemini model (set GEMINI_MODEL or pass model explicitly).");

  const url = `${baseUrl}/models/${encodeURIComponent(modelId)}:generateContent`;
  const body = {
    contents: [{ role: "user", parts }],
    generationConfig: generationConfig ?? { temperature: 0.2, maxOutputTokens: 2048 },
  };

  const resp = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-goog-api-key": apiKey,
    },
    body: JSON.stringify(body),
  });

  const text = await resp.text();
  if (!resp.ok) throw new Error(`Gemini API error (${resp.status}):\n${text}`);

  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`Gemini returned non-JSON response:\n${text}`);
  }

  const outText = pickCandidateText(json);
  return { raw: json, text: outText ?? "" };
}

async function startResumableUpload({ apiKey, mimeType, numBytes, displayName }) {
  const url = "https://generativelanguage.googleapis.com/upload/v1beta/files";
  const resp = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-goog-api-key": apiKey,
      "x-goog-upload-protocol": "resumable",
      "x-goog-upload-command": "start",
      "x-goog-upload-header-content-length": String(numBytes),
      "x-goog-upload-header-content-type": mimeType,
    },
    body: JSON.stringify({
      file: {
        displayName,
      },
    }),
  });

  const errText = await resp.text();
  if (!resp.ok) throw new Error(`Gemini upload start failed (${resp.status}):\n${errText}`);

  const uploadUrl = resp.headers.get("x-goog-upload-url");
  if (!uploadUrl) {
    throw new Error(
      `Gemini upload start succeeded but x-goog-upload-url header was missing. Response body:\n${errText}`
    );
  }
  return uploadUrl;
}

async function finalizeResumableUpload({ uploadUrl, filePath, mimeType, numBytes }) {
  // Stream to avoid reading the entire video into memory.
  const stream = fs.createReadStream(filePath);
  const resp = await fetch(uploadUrl, {
    method: "POST",
    headers: {
      "x-goog-upload-command": "upload, finalize",
      "x-goog-upload-offset": "0",
      "content-length": String(numBytes),
      "content-type": mimeType,
    },
    // Required by Node's fetch implementation when the request body is a stream.
    duplex: "half",
    body: stream,
  });

  const text = await resp.text();
  if (!resp.ok) throw new Error(`Gemini upload finalize failed (${resp.status}):\n${text}`);

  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`Gemini upload finalize returned non-JSON response:\n${text}`);
  }

  // Some responses are { file: { ... } }, others may be the file object directly.
  return json?.file ?? json;
}

function fileNameToGetUrl(name) {
  const n = String(name || "");
  if (!n) throw new Error("Missing uploaded file name.");
  if (n.startsWith("files/")) return `https://generativelanguage.googleapis.com/v1beta/${n}`;
  return `https://generativelanguage.googleapis.com/v1beta/files/${n}`;
}

async function getGeminiFile({ apiKey, name }) {
  const url = fileNameToGetUrl(name);
  const resp = await fetch(url, { headers: { "x-goog-api-key": apiKey } });
  const text = await resp.text();
  if (!resp.ok) throw new Error(`Gemini get file failed (${resp.status}):\n${text}`);
  try {
    const json = JSON.parse(text);
    return json?.file ?? json;
  } catch {
    throw new Error(`Gemini get file returned non-JSON response:\n${text}`);
  }
}

function fileState(file) {
  // State might be "ACTIVE" or { state: "ACTIVE" } or { state: { name: "ACTIVE" } } depending on wrapper.
  const s = file?.state;
  if (typeof s === "string") return s;
  if (s && typeof s === "object" && typeof s.name === "string") return s.name;
  return null;
}

async function waitForFileActive({ apiKey, name, timeoutMs = 120000 }) {
  const started = Date.now();
  let delayMs = 750;

  // eslint-disable-next-line no-constant-condition
  while (true) {
    const f = await getGeminiFile({ apiKey, name });
    const st = fileState(f);
    if (st === "ACTIVE") return f;
    if (st === "FAILED") throw new Error(`Gemini file processing failed for ${name}.`);

    if (Date.now() - started > timeoutMs) {
      throw new Error(`Timed out waiting for Gemini file to become ACTIVE (${name}). Last state: ${st ?? "unknown"}`);
    }

    await sleep(delayMs);
    delayMs = Math.min(Math.floor(delayMs * 1.5), 5000);
  }
}

export async function geminiUploadFile({
  apiKey,
  filePath,
  mimeType,
  displayName = null,
  waitForActive = true,
  processingTimeoutMs = 120000,
}) {
  if (!apiKey) throw new Error("Missing GEMINI_API_KEY (or pass apiKey explicitly).");
  if (!filePath) throw new Error("Missing filePath.");

  const st = await fsp.stat(filePath);
  const numBytes = st.size;
  const mt = mimeType || guessMimeType(filePath);
  const dn = displayName || path.basename(filePath);

  const uploadUrl = await startResumableUpload({ apiKey, mimeType: mt, numBytes, displayName: dn });
  const file = await finalizeResumableUpload({ uploadUrl, filePath, mimeType: mt, numBytes });

  if (!waitForActive) return file;
  const name = file?.name ?? file?.file?.name;
  if (!name) return file;
  return await waitForFileActive({ apiKey, name, timeoutMs: processingTimeoutMs });
}

export async function geminiDeleteFile({ apiKey, name }) {
  if (!apiKey) throw new Error("Missing GEMINI_API_KEY (or pass apiKey explicitly).");
  const url = fileNameToGetUrl(name);
  const resp = await fetch(url, { method: "DELETE", headers: { "x-goog-api-key": apiKey } });
  if (!resp.ok) {
    const text = await resp.text();
    throw new Error(`Gemini delete file failed (${resp.status}):\n${text}`);
  }
}

export async function geminiDescribeKeyframes({
  apiKey,
  model,
  baseUrl = "https://generativelanguage.googleapis.com/v1beta",
  frames,
  extraPrompt = "",
}) {
  const parts = [];
  const intro = [
    "You are analyzing gameplay keyframes extracted from a screen recording.",
    "Each image is labeled with its timestamp in seconds (approx).",
    "",
    "Return a compact, high-signal output suitable to feed into another AI for game-dev feedback.",
    "Include:",
    "- Summary (1-3 paragraphs)",
    "- Timeline bullets with timestamps",
    "- Key moments (timestamp + why it matters)",
    "- Potential UX/QA issues (timestamp + evidence from frames)",
    "- Questions / unknowns",
    "",
    extraPrompt ? `Extra instructions:\n${extraPrompt}` : "",
  ]
    .filter(Boolean)
    .join("\n");

  parts.push({ text: intro });

  for (const f of frames) {
    const buf = await fsp.readFile(f.path);
    const b64 = buf.toString("base64");
    const ts = f.timestampSec == null ? "unknown" : f.timestampSec.toFixed(3);
    parts.push({ text: `\nFrame ${f.index} @ ${ts}s` });
    parts.push({
      inline_data: {
        mime_type: "image/jpeg",
        data: b64,
      },
    });
  }

  return await geminiGenerateContent({ apiKey, model, baseUrl, parts });
}

export async function geminiDescribeVideo({
  apiKey,
  model,
  baseUrl = "https://generativelanguage.googleapis.com/v1beta",
  videoPath,
  videoMimeType = null,
  extraPrompt = "",
  maxKeyframesHint = 8,
  inlineMaxBytes = 15 * 1024 * 1024, // base64 expansion -> ~20MB request budget
  uploadProcessingTimeoutMs = 120000,
  cleanupUploadedFile = false,
}) {
  if (!videoPath) throw new Error("Missing videoPath.");

  const mt = videoMimeType || guessMimeType(videoPath);
  const st = await fsp.stat(videoPath);
  const numBytes = st.size;

  const prompt = [
    "You are analyzing a gameplay screen recording video.",
    "",
    "Return a compact, high-signal output suitable to feed into another AI for game-dev feedback.",
    "Include:",
    "- Summary (1-3 paragraphs)",
    "- Timeline bullets with timestamps",
    "- Key moments (timestamp + why it matters)",
    "- Potential UX/QA issues (timestamp + evidence)",
    "- Questions / unknowns",
    "",
    `At the end, output exactly one line in this format:`,
    `KEYFRAME_TIMESTAMPS_SEC: <comma-separated list of up to ${maxKeyframesHint} timestamps in seconds>`,
    "Only include numbers on that line (no words besides the prefix).",
    "",
    extraPrompt ? `Extra instructions:\n${extraPrompt}` : "",
  ]
    .filter(Boolean)
    .join("\n");

  let uploaded = null;
  let parts;

  if (numBytes <= inlineMaxBytes) {
    // Inline data for small videos only.
    const buf = await fsp.readFile(videoPath);
    parts = [
      {
        inline_data: {
          mime_type: mt,
          data: buf.toString("base64"),
        },
      },
      { text: prompt },
    ];
  } else {
    uploaded = await geminiUploadFile({
      apiKey,
      filePath: videoPath,
      mimeType: mt,
      displayName: path.basename(videoPath),
      waitForActive: true,
      processingTimeoutMs: uploadProcessingTimeoutMs,
    });

    const fileUri = uploaded?.uri;
    if (!fileUri) {
      throw new Error("Gemini upload succeeded but the returned file had no uri field.");
    }

    parts = [
      {
        file_data: {
          mime_type: mt,
          file_uri: fileUri,
        },
      },
      { text: prompt },
    ];
  }

  try {
    const r = await geminiGenerateContent({ apiKey, model, baseUrl, parts });
    return { ...r, uploadedFile: uploaded };
  } finally {
    if (cleanupUploadedFile && uploaded?.name) {
      // Best-effort cleanup.
      try {
        await geminiDeleteFile({ apiKey, name: uploaded.name });
      } catch {
        // ignore
      }
    }
  }
}
