# game-feedbackmcp

MCP server that:

- Takes a gameplay screen recording (local video file path, e.g. `.mp4`)
- Extracts keyframes locally (requires `ffmpeg`)
- Sends the whole video to Gemini for video understanding (uploads via the Gemini Files API for larger recordings)
- Returns a single "context pack" (text description + keyframe images) to your AI client

## Requirements

- Node.js 18+ (you have Node already)
- `ffmpeg` installed (used for keyframe extraction and optional recording; optional if you only want Gemini text)
  - macOS: `brew install ffmpeg`
- A Gemini API key in `GEMINI_API_KEY`

## Install (No Clone)

If your MCP client can run `npx`, you can run this server straight from GitHub:

```json
{
  "mcpServers": {
    "game-feedbackmcp": {
      "command": "npx",
      "args": ["-y", "--package", "github:alexmeckes/game-feedbackmcp", "game-feedbackmcp"],
      "env": {
        "GEMINI_API_KEY": "YOUR_KEY"
      }
    }
  }
}
```

## Run (Clone)

```bash
npm install
GEMINI_API_KEY="..." npm start
```

## Quick Gemini Test

```bash
GEMINI_API_KEY="..." node scripts/test_gemini.js
```

## MCP Client Config (Clone Example)

Most MCP clients let you register a server as a command. Example shape:

```json
{
  "mcpServers": {
    "game-feedbackmcp": {
      "command": "node",
      "args": ["<ABS_PATH>/game-feedbackmcp/src/index.js"],
      "env": {
        "GEMINI_API_KEY": "YOUR_KEY",
        "GEMINI_MODEL": "gemini-2.5-flash"
      }
    }
  }
}
```

## Tools

- `analyze_gameplay_video`
  - Input: `video_path` (+ options)
  - Output: text report + keyframe images (base64) + saved frame paths under `runs/`

- `extract_keyframes`
  - Input: `video_path` (+ options)
  - Output: extracted frame list (+ optional images)

- `record_screen` (macOS + ffmpeg only)
  - Input: `duration_sec` (+ options)
  - Output: recorded video path

## Notes

- `analyze_gameplay_video` uses `gemini_input="video"` by default. You can switch to `gemini_input="keyframes"` to avoid uploading the raw recording.
- If you don’t have `ffmpeg` installed, you can run `analyze_gameplay_video` with `extract_keyframes=false` to get Gemini text only.
- Keyframe strategies:
- `scene` (default): detects scene changes
- `uniform`: spreads N frames across the whole video duration (good fallback if scene detection yields nothing)
- `interval`: samples at a fixed rate from the start of the video
