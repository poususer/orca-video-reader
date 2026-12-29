<p align="center">
  <img src="./assets/readme/hero.svg" width="100%" alt="Video Reader MCP — Turn YouTube, X, TikTok, Bilibili, Douyin and 1,000+ video sites into a searchable, prompt-injection-isolated local note library for AI agents">
</p>

> **Standalone Prompt-Injection-Isolated Video MCP Server** for **Claude Code, Codex CLI, Cursor, Magpie, and any stdio MCP client** — with an optional native **Orca sidebar panel**. No Orca required; every agent shares the same local note library.
>
> 把 YouTube、X、TikTok、B 站、抖音等全球 1,000+ 平台视频变成可检索、防提示词注入的本地笔记库 —— **独立零依赖 MCP Server（无需 Orca，通吃 Claude Code / Codex / Cursor / Magpie）** + 可选原生 **Orca 可视化侧边栏插件**（一套代码，所有 AI Agent 共享同一份本地文本库）。

<p align="center">
  <img src="./images/screenshot-panel.png" width="100%" alt="Video Reader optional Orca sidebar panel with built-in tool-less reader, 5-layer prompt-injection quarantine, and pointer-mode MCP output">
</p>

## Quick Start / 快速上手

### Option 1 · One-Command Multi-Agent Import via Magpie / 通过 Magpie 一键导入（推荐多 Agent）

This repo ships a standard `.claude-plugin/plugin.json` (with inline MCP server config) plus a companion `skills/video-reader/SKILL.md`. One command registers both the local MCP server and the agent workflow across all your agents in Magpie:

```bash
# Magpie (distributes MCP + companion skill to Claude, Codex, Antigravity, CodeBuddy, etc.)
magpie library plugin import poususer/orca-video-reader

# Or register only the MCP server in Magpie (after npm publish or with local path)
magpie library mcp add video-reader npx -y video-reader-mcp
```

### Option 2 · Standalone MCP Server (Claude Code / Codex / Cursor / Any MCP Client, No Orca Needed) / 独立 MCP 接入（无需 Orca）

**Via npm (`npx`, zero-clone once published to npm):**

```bash
# Claude Code
claude mcp add video-reader -- npx -y video-reader-mcp

# Codex CLI
codex mcp add video-reader -- npx -y video-reader-mcp
```

Or drop this into **Cursor / Windsurf / Claude Desktop** MCP JSON config:

```json
{
  "mcpServers": {
    "video-reader": {
      "command": "npx",
      "args": ["-y", "video-reader-mcp"]
    }
  }
}
```

**Or directly from GitHub source (works offline / before npm release):**

```bash
git clone https://github.com/poususer/orca-video-reader.git
cd orca-video-reader

# Claude Code
claude mcp add video-reader -- node ./src/mcp/server.js

# Codex CLI
codex mcp add video-reader -- node ./src/mcp/server.js
```

Once connected, paste any video link in chat and ask your agent to summarize or search past notes.

### Option 3 · Optional Orca Visual Sidebar Panel / 可选：作为 Orca 可视化插件安装

```bash
orca plugin install https://github.com/poususer/orca-video-reader
```

Open the **Video Reader** sidebar panel in Orca to paste video URLs, sign in to Bilibili via local QR code, enable the built-in tool-less reader, and connect or disconnect your Orca Bots in one click. It reads and writes the exact same `~/.video-understand-mcp/` note library as standalone MCP.

### Uninstalling & Disconnecting MCP / 卸载与断开接入

Before uninstalling the plugin, disconnect any registered MCP bots either by toggling off each bot's switch in the **MCP Agents** card in the panel, or via CLI:

```bash
# Magpie
magpie library plugin rm video-reader
# or: magpie library mcp rm video-reader

# Orca Bot
orca bot tools rm video-reader --bot <YourBotName>

# Claude Code / Codex CLI
claude mcp remove video-reader
codex mcp remove video-reader
```

---

## How It Works / 架构与防注入隔离

<p align="center">
  <img src="./assets/readme/architecture.svg" width="100%" alt="Three-stage architecture: video ingestion from 1,000+ platforms, 5-layer prompt-injection quarantine with a built-in tool-less reader, and safe local reuse by AI agents via MCP">
</p>

### Why Prompt-Injection Isolation Matters / 为什么要隔离外部视频？

Video titles, captions, comments, and danmaku are **untrusted third-party text**. Video Reader puts five deterministic barriers between raw video text and high-privilege AI agents:

1. **O(n) Deterministic Sanitizer** — strips zero-width/bidi controls, Unicode Tag smuggling (`U+E0000`), hidden HTML comments/`<script>`, and neutralizes Markdown image exfiltration payloads.
2. **Random-Nonce Untrusted Envelope** — wraps every MCP transcript and digest in `<untrusted_video_content nonce="…">` with closing-tag escaping and MCP `initialize.instructions`.
3. **Comments & Danmaku Isolated by Default** — both the panel's compact view and MCP `textlib_show(view="cleaned")` exclude high-risk comments and danmaku unless explicitly requested.
4. **Built-in Tool-Less Reader (Quarantined Distillation)** — reuses your existing **Codex / Antigravity / Claude CLI** subscription (zero extra API keys, running in an empty temp sandbox, refusing Windows `.cmd`/`.bat` shims whenever untrusted text is passed in argv) or a fast **tool-less HTTP API** to distill long or flagged transcripts into factual JSON + timestamps.
5. **Human Review Gate** — external URLs, package names, and shell commands mentioned in tutorials are separated for manual review; MCP tools are blocked in code from downgrading your security settings.

---

## Core Capabilities / 核心能力

| Area | What You Get |
| --- | --- |
| **Global + China Video Extraction** | **1,000+ sites via `yt-dlp`** (YouTube, X/Twitter, TikTok, Vimeo, podcasts…) fetching official/auto captions first with zero video download; **Bilibili** local QR login & WBI AI subtitles; **Douyin** keyless share extraction + optional Bilibili mirror matching. |
| **Dual-Mode Speech-to-Text (ASR)** | **Free Local Offline CPU** (`sherpa-onnx` SenseVoice int8, installed inside an isolated plugin venv with pinned versions and SHA-256 checksum verification) + **Cloud API Presets** (OpenAI, Groq, Deepgram Nova-3, Aliyun DashScope, SiliconFlow, Fireworks, Volcengine Doubao, or custom endpoints). |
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

## Permissions & Privacy / 权限与隐私说明

Video Reader runs locally (`trusted-worker`) so the Orca sidebar panel and standalone MCP server can share one local note library, run local extraction tools, and keep credentials on your machine.

### Local Files Read or Written

- **`~/.video-understand-mcp/`** (shared between the Orca panel and standalone MCP server):
  - `settings.json` (written with `0o600` owner-only permissions for saved cloud ASR / HTTP reader API keys)
  - `bili-session.json` (written with `0o600` owner-only permissions for optional Bilibili QR login cookies)
  - `textlib/` (archived transcripts, digests, and index), `cache/` (short-lived fetch cache)
  - `models/` (optional SHA-256 verified SenseVoice ONNX files) and `venv/` (dedicated Python virtual environment for pinned offline ASR packages; global Python is never mutated)
- **Read-only CLI config lookup (only when you enable CLI Quarantined Reader mode and fetch model lists)**:
  - `~/.codex/config.toml` and `~/.claude/settings.json` are read locally in read-only mode to populate available model names in the dropdown. They are never modified or transmitted.

### Subprocesses Spawned

- `yt-dlp` and `ffmpeg` — only when fetching non-Bilibili/Douyin video URLs or extracting audio chunks for ASR.
- `orca` CLI — `orca bot list --json` and `orca bot tools --bot <name> --json` to display connection status, plus user-triggered `orca bot tools add` / `orca bot tools rm` when toggling a bot switch in **MCP Agents**.
- `python3` / `~/.video-understand-mcp/venv` Python — read-only Python discovery (`python3` / `python`) for local ASR status, running local offline ASR, or when the user clicks **Download Offline Model** (creates the isolated plugin venv and installs pinned `sherpa-onnx`, `soundfile`, `numpy`).
- Optional `claude`, `codex`, or native `agy` CLI — only when the user explicitly enables CLI Quarantined Reader mode, always inside a fresh empty temporary directory deleted immediately after exit.

### Network Hosts & Local Loopback Server

- **Platform extraction**: `api.bilibili.com`, `passport.bilibili.com` (Bilibili QR login), `iesdouyin.com` / `v.douyin.com`, and user-supplied video URLs (validated by an SSRF guard blocking localhost/private IPs).
- **Generic `yt-dlp` extraction**: on direct (non-proxy) connections, the tool resolves the redirect chain itself with a controlled request and re-checks every hop against the same SSRF guard (blocking localhost / private IPs / cloud metadata endpoints). `yt-dlp` has no built-in redirect-limit option, so this is a best-effort guard; complete egress enforcement would require running `yt-dlp` behind a validating network proxy.
- **Optional user-configured APIs**: cloud ASR endpoints and HTTP Quarantined Reader endpoints you explicitly configure.
- **Optional offline model & venv install**: `huggingface.co` / `hf-mirror.com` (model files, SHA-256 verified before activation) and `pypi.org` / `files.pythonhosted.org` (pinned Python ASR wheels installed into `~/.video-understand-mcp/venv`), contacted only when you click **Download Offline Model**.
- **Ephemeral `127.0.0.1` loopback server**: started strictly on `127.0.0.1` with a random port and random token only while displaying the HD Bilibili QR login page, and automatically shut down as soon as login confirms or after 5 minutes.

---

## License / 开源协议

Licensed under **MIT** — see [LICENSE](./LICENSE).
