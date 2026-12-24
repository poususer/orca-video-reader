# Video Reader (Orca Plugin + MCP Server)

> Turn YouTube, X (Twitter), TikTok, Bilibili, Douyin & 1,000+ video sites into a searchable, prompt-injection-hardened local note library for AI agents.
>
> 把 YouTube、X、TikTok、B 站、抖音等全球 1,000+ 平台视频变成可检索、防提示词注入的本地笔记库（原生 Orca 插件 + 标准 MCP Server）。

---

## Highlights / 核心特性

- **Global + China Tailored Extraction / 全球通用 + 国内深度特调**
  - **1,000+ Global Sites via `yt-dlp`**: YouTube, X/Twitter, TikTok, Vimeo, Twitch, podcasts, and more. Fetches official/auto captions first (0 video download, 0 ASR cost), falling back to chunked audio ASR when captions are unavailable.
  - **Bilibili & Douyin Native Engine**: Built-in Bilibili QR login (local-only credentials), WBI AI subtitles, top comments & hot danmaku; Douyin keyless share-page extraction + optional Bilibili mirror subtitle matching.
- **Dual-Mode ASR / 云端 + 本机离线双模语音转写**
  - **Local Offline (Free)**: Runs `sherpa-onnx` SenseVoice int8 locally on CPU — zero API fees, audio never leaves your machine.
  - **Cloud API Presets**: Native support for OpenAI, Groq, Deepgram Nova-3, Aliyun DashScope (`qwen3-asr-flash`), SiliconFlow, Fireworks, Volcengine Doubao, and custom OpenAI-compatible endpoints.
- **5-Layer Indirect Prompt-Injection Defense / 5 层防提示词注入架构**
  - **O(n) Deterministic Sanitizer**: Strips zero-width/bidi controls, Unicode Tag smuggling (`U+E0000`), hidden HTML comments/`<script>`, and neutralizes single-line, multiline, and nested Markdown image exfiltration (`![...](url)`).
  - **Random-Nonce Untrusted Envelope**: Every MCP transcript/digest output is wrapped in `<untrusted_video_content nonce="...">` with closing-tag escaping and MCP `initialize.instructions`.
  - **Zero False-Positive Alerts**: Dual-signal heuristic flags suspicious lines without mutating or deleting normal AI-security / coding tutorials.
  - **Read-Only Delegation Strategy**: Long or flagged transcripts automatically guide agents to delegate digestion to a read-only, tool-less worker; comments & danmaku are excluded from default MCP `cleaned` views unless explicitly requested.
  - **SSRF Guard**: Blocks localhost, private IPs, and non-HTTP(S) schemes before calling `yt-dlp`.
- **Bilingual UI (EN / 中文) / 中英双语界面**
  - Auto-follows system locale (`zh` → 简体中文, others → English) with a manual toggle in Settings.

---

## Quick Start / 快速上手

### 1. Install as an Orca Plugin / 作为 Orca 插件安装
```bash
# Install from this repository
orca plugin install https://github.com/poususer/orca-video-reader

# Or load locally for development
orca plugin dev load .
```

### 2. Optional Dependencies / 可选依赖
- **Global sites (YouTube / X / TikTok)** & **Audio ASR**:
  - macOS: `brew install yt-dlp ffmpeg`
  - Windows / Linux: `pip install yt-dlp` and install `ffmpeg` on `PATH`
- **Local Offline ASR** (optional): `pip install sherpa-onnx soundfile numpy` and place `sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17` under `~/.video-understand-mcp/models/`.

### 3. Use as a Standalone MCP Server / 作为独立 MCP Server 使用
Works with Orca, Claude Code, Codex CLI, Cursor, and any MCP client:
```bash
node ./src/mcp/server.js
```
Exposed tools: `video_understand`, `textlib_find`, `textlib_show`, `textlib_save_digest`, `textlib_remove`, `video_settings`, `video_status`.

---

## Development & Verification / 开发与测试
```bash
npm test                  # Node unit tests (guard, ytdlp, asr, cleaner, mcp)
orca plugin test .        # Orca panel & worker tests
orca plugin check .       # Manifest & component static check
orca plugin release-entry . --json
```

---

## License / 开源协议
Licensed under **MITNC-1.0** — see [LICENSE](./LICENSE).
