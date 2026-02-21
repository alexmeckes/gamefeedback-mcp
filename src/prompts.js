export const DEFAULT_VIDEO_PROMPT = [
  "You are analyzing a gameplay screen recording video.",
  "",
  "Return a compact, high-signal output suitable to feed into another AI for game-dev feedback.",
  "Include:",
  "- Summary (1-3 paragraphs)",
  "- Timeline bullets with timestamps",
  "- Key moments (timestamp + why it matters)",
  "- Potential UX/QA issues (timestamp + evidence)",
  "- Questions / unknowns",
].join("\n");

export const DEFAULT_KEYFRAMES_PROMPT = [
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
].join("\n");
