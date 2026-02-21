# gamefeedback-mcp

An [MCP server](https://modelcontextprotocol.io/) that watches you play and tells you what it sees.

Point it at a gameplay screen recording, and it sends the video to **Google Gemini** for analysis. You get back a structured **context pack** — a text description with timeline, UX/QA observations, and extracted keyframe images — ready to feed into Claude or any AI coding assistant for game-dev feedback.

```
  Screen recording (.mp4/.mov)
         |
         v
  +-----------------+
  |  gamefeedback-   |    1. Compresses video (ffmpeg)
  |      mcp         |    2. Uploads to Gemini for analysis
  |                   |    3. Extracts keyframe images
  +-----------------+
         |
         v
  Context pack (text + images)
  returned to your AI client
```

---

## Requirements

- **Node.js 18+**
- **ffmpeg** — video compression and keyframe extraction
  - macOS: `brew install ffmpeg`
  - Ubuntu/Debian: `sudo apt install ffmpeg`
  - Windows: [ffmpeg.org/download](https://ffmpeg.org/download.html)
- **Gemini API key** — free tier available at [aistudio.google.com](https://aistudio.google.com/)

---

## Quick start

### Option A: Run directly from GitHub (no clone needed)

Add this to your MCP client config:

```json
{
  "mcpServers": {
    "gamefeedback-mcp": {
      "command": "npx",
      "args": ["-y", "github:alexmeckes/gamefeedback-mcp"],
      "env": {
        "GEMINI_API_KEY": "YOUR_KEY"
      }
    }
  }
}
```

### Option B: Clone and run locally

```bash
git clone https://github.com/alexmeckes/gamefeedback-mcp.git
cd gamefeedback-mcp
npm install
```

Then add to your MCP client config:

```json
{
  "mcpServers": {
    "gamefeedback-mcp": {
      "command": "node",
      "args": ["/absolute/path/to/gamefeedback-mcp/src/index.js"],
      "env": {
        "GEMINI_API_KEY": "YOUR_KEY"
      }
    }
  }
}
```

### Where to put the config

| Client | Config file location |
|---|---|
| Claude Desktop (macOS) | `~/Library/Application Support/Claude/claude_desktop_config.json` |
| Claude Desktop (Windows) | `%APPDATA%\Claude\claude_desktop_config.json` |
| Claude Code | `~/.claude.json` or project `.mcp.json` |

---

## Tools

### `analyze_gameplay_video`

The main tool. Sends a gameplay recording to Gemini for analysis, extracts keyframes, and returns everything as a context pack.

**Usage:** Just give it a video path. Everything else has sensible defaults.

```
"Analyze the gameplay video at ~/recordings/playtest.mp4"
```

```
"Analyze ~/recordings/playtest.mp4 and focus on the combat feel"
```

<details>
<summary><strong>All parameters</strong></summary>

| Parameter | Type | Default | Description |
|---|---|---|---|
| `video_path` | string | *required* | Path to a local gameplay video file (mp4/mov/webm/mkv). |
| `prompt` | string | `""` | Extra instructions appended to the analysis prompt (e.g. "focus on combat mechanics"). |
| `gemini_input` | `"video"` \| `"keyframes"` | `"video"` | `"video"` uploads the full recording (recommended). `"keyframes"` sends still frames only. |
| `max_keyframes` | number | `8` | Max keyframes to extract (1-32). |
| `keyframe_strategy` | `"scene"` \| `"interval"` \| `"uniform"` | `"scene"` | `"scene"` detects cuts/transitions. `"uniform"` spreads frames evenly. `"interval"` samples at a fixed rate. |
| `interval_sec` | number | `2` | Seconds between frames (for `"interval"` strategy). |
| `scene_threshold` | number | `0.35` | Scene change sensitivity 0.01-1 (for `"scene"` strategy). |
| `keyframe_width` | number | `512` | Width of extracted keyframe images in px. |
| `include_images` | boolean | `true` | Return keyframe images in the MCP response. |
| `extract_keyframes` | boolean | `true` | Extract keyframe images locally (requires ffmpeg). |
| `keyframes_from_gemini` | boolean | `true` | Use Gemini-suggested timestamps for keyframe extraction (when `gemini_input="video"`). |
| `compress_video` | boolean | `true` | Re-encode video before uploading (smaller, faster). |
| `compress_width` | number | `1280` | Compressed video width in px (320-3840). |
| `compress_fps` | number | `30` | Compressed video framerate (1-120). |
| `compress_crf` | number | `28` | H.264 quality: 0 = lossless, 51 = worst. |
| `skip_gemini` | boolean | `false` | Skip Gemini entirely — only extract keyframes. |
| `cleanup_uploaded_file` | boolean | `false` | Delete the video from Gemini's servers after analysis. |
| `upload_processing_timeout_ms` | number | `120000` | Max wait for Gemini to process an uploaded video (ms). |
| `inline_max_bytes` | number | `~15 MiB` | Videos under this size are sent inline; larger ones use the Files API. |
| `output_dir` | string | `runs/<timestamp>` | Where to save results and keyframes. |

</details>

### `extract_keyframes`

Extracts keyframes from a video without calling Gemini. Useful for quick visual inspection.

| Parameter | Type | Default | Description |
|---|---|---|---|
| `video_path` | string | *required* | Path to a local video file. |
| `max_keyframes` | number | `8` | Max frames to extract (1-32). |
| `keyframe_strategy` | `"scene"` \| `"interval"` \| `"uniform"` | `"scene"` | Frame selection method. |
| `interval_sec` | number | `2` | Seconds between frames (interval mode). |
| `scene_threshold` | number | `0.35` | Scene change sensitivity (scene mode). |
| `keyframe_width` | number | `512` | Frame width in px. |
| `include_images` | boolean | `true` | Return images in MCP response. |
| `output_dir` | string | auto | Output directory. |

### `record_screen`

Records the screen to an mp4. **macOS only** (uses ffmpeg + avfoundation). Your OS will prompt for Screen Recording permission the first time.

| Parameter | Type | Default | Description |
|---|---|---|---|
| `duration_sec` | number | *required* | How long to record (1-3600 seconds). |
| `framerate` | number | `30` | Capture framerate. |
| `input` | string | `"Capture screen 0"` | avfoundation device string. |
| `output_path` | string | auto | Output .mp4 path. |

> Tip: run `ffmpeg -f avfoundation -list_devices true -i ""` to find your device string.

---

## Configuration

Set these as environment variables in your MCP client config's `env` block.

| Variable | Default | Description |
|---|---|---|
| `GEMINI_API_KEY` | *required* | Your Google Gemini API key. |
| `GEMINI_MODEL` | `gemini-2.5-flash` | Which Gemini model to use. |
| `GEMINI_BASE_URL` | `https://generativelanguage.googleapis.com/v1beta` | API base URL (for proxies or alternative endpoints). |
| `ANALYSIS_PROMPT` | *(built-in)* | Fully replaces the default analysis prompt. The `prompt` tool parameter still appends on top. |

### Customizing the analysis prompt

**Per-call tweaks** — use the `prompt` tool parameter:
> "Analyze ~/gameplay.mp4, focus on the combat feel and ignore menu screens"

**Global replacement** — set `ANALYSIS_PROMPT` in your env to completely replace the built-in prompt. The `prompt` tool parameter still appends extra instructions on top of your custom base prompt.

### Compression settings

Videos are compressed before upload by default (faster upload, lower token usage). Override per-call:

| Setting | Default | Tool parameter |
|---|---|---|
| Width | 1280 px | `compress_width` |
| Framerate | 30 fps | `compress_fps` |
| Quality (CRF) | 28 | `compress_crf` |

Set `compress_video=false` to upload the original file unmodified.

---

## Example output

```markdown
# Gameplay Context Pack

Video: /Users/me/recordings/dungeon_crawler.mp4
Duration: 55.40s
Gemini input: video
Keyframes: 8 (gemini_timestamps)

## Keyframes
- [0] 0.000s  .../keyframes/frame_001.jpg
- [1] 7.000s  .../keyframes/frame_002.jpg
- [2] 9.000s  .../keyframes/frame_003.jpg
...

## Gemini Description
This video showcases a dungeon crawler game in early development. The gameplay
loop involves drafting a team of four characters, preparing for an expedition,
and sending them into a dungeon to explore, fight enemies, and collect loot.

- 0:00 — Title screen, player starts new run
- 0:07 — Character draft phase, selecting team of 4
- 0:09 — Expedition preparation screen
- 0:19 — Dungeon entry, auto-exploration begins
- 0:28 — First combat encounter
- 0:32 — Player uses "SHOUT" ability
- 0:46 — Player retreats from dungeon
- 0:54 — Results screen with loot summary

**Potential UX issues:**
- No visible health bars during combat (hard to gauge danger)
- "SHOUT" button lacks feedback — unclear if it worked
- Retreat confirmation is instant with no "are you sure?" prompt
```

Keyframe images are also returned as image content blocks that your AI client can display and reason about.

---

## Development

```bash
git clone https://github.com/alexmeckes/gamefeedback-mcp.git
cd gamefeedback-mcp
npm install
npm start                                          # start the MCP server
GEMINI_API_KEY="..." node scripts/test_gemini.js   # test Gemini connectivity
```

## License

MIT
