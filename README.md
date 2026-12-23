# Video Reader (`video-understand-mcp`)

面向 Orca、Codex CLI 与 Claude Code 的独立视频阅读器、本地语义文本库与 MCP Server（支持 B 站 WBI 字幕 / 抖音解析 / 分段 ASR / 零成本清洗 / 可复用提纯要点）。

从 DSH / Aurabot 中彻底解耦，可同时接入 **Orca Bot**、**Codex CLI**、**Claude Code** 或任意支持标准 MCP (stdio) 的客户端；与本地语义文本库共享存档，采用**指针返回 + 按行局部读取**模式避免长字幕撑爆对话上下文。

## 快速开始

### 1. 环境要求
- Node.js >= 20（零 `npm install` 依赖）
- 可选：复制 `.env.example` 为 `.env`，填入 `BILI_COOKIE` 即可 100% 脱离 DSH 独立抓取 B 站 AI 字幕。

### 2. 接入 Orca Bot
```bash
orca bot tools add "node C:/agent_project/video-understand-mcp/src/mcp/server.js" --name video-understand
```

### 3. MCP 暴露工具
- `video_understand`：抓取视频字幕/语音并归档至本地文本库，返回精简元数据、字数与存档文件路径（指针模式）。
- `textlib_find`：按关键词、标题或链接检索本地已归档视频。
- `textlib_show`：按行区间（`startLine`/`endLine`）局部精读存档正文。
- `textlib_remove`：将误抓或污染条目移入回收站并刷新索引。
- `video_status`：检查 Cookie、FFmpeg、文本库与缓存状态。

### 4. CLI 与测试
```bash
npm run check
npm test
node src/cli.js status
node src/cli.js understand https://www.bilibili.com/video/BV1W51izBEwF/
```

## License

MIT + NO CLAUDE License (`MITNC-1.0`), see [LICENSE](./LICENSE).
