<p align="center">
  <img src="./assets/readme/hero.svg" width="100%" alt="Video Reader — Turn YouTube, X, TikTok, Bilibili, Douyin and 1,000+ video sites into a searchable, prompt-injection-isolated local note library for AI agents">
</p>

> 把 YouTube、X、TikTok、B 站、抖音等全球 1,000+ 平台视频变成可检索、防提示词注入的本地笔记库 —— 原生 **Orca 插件** + 独立 **MCP Server**（一套本地代码，所有 AI Agent 共享同一份文本库）。

<p align="center">
  <img src="./images/screenshot-panel.png" width="100%" alt="Video Reader Orca sidebar panel with built-in tool-less reader, 5-layer prompt-injection quarantine, and pointer-mode MCP output">
</p>

## Quick Start / 快速上手

### Option 1 · Install in Orca / 作为 Orca 插件安装

```bash
orca plugin install https://github.com/poususer/orca-video-reader
```

Open the **Video Reader** sidebar panel in Orca to paste video URLs, sign in to Bilibili via local QR code, enable the built-in tool-less reader, and connect your Orca Bots in one click.

### Option 2 · Standalone MCP Server (No Orca Needed) / 独立 MCP 接入

Works with **Claude Code**, **Codex CLI**, **Cursor**, or any stdio MCP client — each agent spawns `src/mcp/server.js` on demand and shares the same local note library:

```bash
git clone https://github.com/poususer/orca-video-reader.git
cd orca-video-reader

# Claude Code
claude mcp add video-reader -- node ./src/mcp/server.js

# Codex CLI
codex mcp add video-reader -- node ./src/mcp/server.js
```

Once connected, paste any video link in chat and ask your agent to summarize or search past notes.

---

## How It Works / 架构与防注入隔离

<p align="center">
  <img src="./assets/readme/architecture.svg" width="100%" alt="Three-stage architecture: video ingestion from 1,000+ platforms, 5-layer prompt-injection quarantine with a built-in tool-less reader, and safe local reuse by AI agents via MCP">
</p>

### Why Prompt-Injection Isolation Matters / 为什么要隔离外部视频？

Video titles, captions, comments, and danmaku are **untrusted third-party text**. Video Reader puts five deterministic barriers between raw video text and high-privilege AI agents:

1. **O(n) Deterministic Sanitizer** — strips zero-width/bidi controls, Unicode Tag smuggling (`U+E0000`), hidden HTML comments/`<script>`, and neutralizes Markdown image exfiltration (`![...](url)`).
2. **Random-Nonce Untrusted Envelope** — wraps every MCP transcript and digest in `<untrusted_video_content nonce="…">` with closing-tag escaping and MCP `initialize.instructions`.
3. **Comments & Danmaku Isolated by Default** — both the panel's compact view and MCP `textlib_show(view="cleaned")` exclude high-risk comments and danmaku unless explicitly requested.
4. **Built-in Tool-Less Reader (Quarantined Distillation)** — reuses your existing **Codex / Antigravity / Claude CLI** subscription (zero extra API keys, running in an empty sandbox) or a fast **tool-less HTTP API** to distill long or flagged transcripts into factual JSON + timestamps.
5. **Human Review Gate** — external URLs, package names, and shell commands mentioned in tutorials are separated for manual review; MCP tools are blocked in code from downgrading your security settings.

---

## Core Capabilities / 核心能力

| Area | What You Get |
| --- | --- |
| **Global + China Video Extraction** | **1,000+ sites via `yt-dlp`** (YouTube, X/Twitter, TikTok, Vimeo, podcasts…) fetching official/auto captions first with zero video download; **Bilibili** local QR login & WBI AI subtitles; **Douyin** keyless share extraction + optional Bilibili mirror matching. |
| **Dual-Mode Speech-to-Text (ASR)** | **Free Local Offline CPU** (`sherpa-onnx` SenseVoice int8, on-demand download) + **Cloud API Presets** (OpenAI, Groq, Deepgram Nova-3, Aliyun DashScope, SiliconFlow, Fireworks, Volcengine Doubao, or custom endpoints). |
| **Searchable Local Note Library** | Dynamic platform filter chips (automatically adapting to the platforms you actually save), full-text search, deduplication, and reusable AI digests under `~/.video-understand-mcp/textlib`. |
| **MCP Tools** | `video_understand`, `textlib_find`, `textlib_show`, `textlib_save_digest`, `textlib_remove`, `video_settings`, `video_status`. |
| **Bilingual UI (EN / 中文)** | Auto-follows system locale (`zh` → 简体中文, others → English) with a manual switcher in Settings. |

---

## Optional Dependencies / 可选依赖

Platform captions for Bilibili work out of the box. Install `yt-dlp` and `ffmpeg` to unlock YouTube/X/TikTok and audio transcription:

```bash
# macOS
brew install yt-dlp ffmpeg

# Windows
winget install --id Gyan.FFmpeg -e --source winget
pip install yt-dlp
```

---

## License / 开源协议

Licensed under **MIT** — see [LICENSE](./LICENSE).
