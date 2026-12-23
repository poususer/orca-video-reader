#!/usr/bin/env node
import fs from "node:fs";
import readline from "node:readline";
import { createStandaloneRuntime } from "../runtime/standalone-ctx.js";

const SERVER_INFO = {
  name: "video-understand-mcp",
  version: "0.1.0",
};

const TOOLS = [
  {
    name: "video_understand",
    description:
      "理解 B 站 BV/链接、抖音链接或分享口令的视频内容，自动拉取字幕/语音转写并存入本地语义文本库。为节省调用方上下文，只返回精简元数据、字数与本地存档路径（指针模式），不直接内联长字幕正文。",
    inputSchema: {
      type: "object",
      properties: {
        source: {
          type: "string",
          description: "视频链接、B 站 BV 号或抖音分享口令",
        },
        forceAsr: {
          type: "boolean",
          description: "跳过平台字幕与旧缓存，强制走分段语音转写",
        },
        skipBiliMatch: {
          type: "boolean",
          description: "抖音视频跳过 B 站同款匹配，直接解析抖音原视频",
        },
      },
      required: ["source"],
    },
  },
  {
    name: "textlib_find",
    description: "在本地语义文本库中按关键词、标题或 URL 检索已归档的视频字幕与网页快照。",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "检索关键词、视频标题或链接",
        },
        limit: {
          type: "number",
          description: "最多返回条数（默认 8，最大 20）",
        },
      },
      required: ["query"],
    },
  },
  {
    name: "textlib_show",
    description:
      "按存档 ID、文件名或 URL 读取本地文本库条目的指定行区间（支持稀疏注意力局部精读，默认读取前 120 行）。",
    inputSchema: {
      type: "object",
      properties: {
        ref: {
          type: "string",
          description: "存档 ID（如 tl-20261223-...）、文件名或原文 URL",
        },
        startLine: {
          type: "number",
          description: "起始行号（1-indexed，默认 1）",
        },
        endLine: {
          type: "number",
          description: "结束行号（inclusive，默认 startLine + 119）",
        },
      },
      required: ["ref"],
    },
  },
  {
    name: "textlib_remove",
    description: "将本地文本库中的错误或无用存档移入回收站并刷新索引。",
    inputSchema: {
      type: "object",
      properties: {
        ref: {
          type: "string",
          description: "存档 ID、文件名或原文 URL",
        },
        reason: {
          type: "string",
          description: "清理原因（可选）",
        },
      },
      required: ["ref"],
    },
  },
  {
    name: "video_status",
    description: "查看 video-understand-mcp 运行状态（是否配置 B 站 Cookie、FFmpeg 路径、文本库目录与条目数）。",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
];

const runtime = createStandaloneRuntime();

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

function sendResult(id, result) {
  send({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message) {
  send({ jsonrpc: "2.0", id, error: { code, message } });
}

function textResult(obj, isError = false) {
  const text = typeof obj === "string" ? obj : JSON.stringify(obj, null, 2);
  return {
    content: [{ type: "text", text }],
    isError,
  };
}

async function handleToolCall(name, args = {}) {
  try {
    if (name === "video_status") {
      return textResult(runtime.status());
    }
    if (name === "video_understand") {
      const out = await runtime.understand(args.source, {
        forceAsr: args.forceAsr === true,
        skipBiliMatch: args.skipBiliMatch === true,
      });
      return textResult(out);
    }
    if (name === "textlib_find") {
      const q = String(args.query || "").trim();
      if (!q) return textResult("缺少 query 参数", true);
      const limit = Math.min(Math.max(Number(args.limit) || 8, 1), 20);
      const hits = runtime.textlib.find(q, { limit }) || [];
      return textResult({
        count: hits.length,
        hits: hits.map((h) => ({
          id: h.id,
          title: h.title,
          sourceType: h.source_type || h.sourceType || null,
          sourceUrl: h.source_url || h.sourceUrl || null,
          path: h.path || h.relative || null,
          ingestedAt: h.ingested_at || null,
        })),
      });
    }
    if (name === "textlib_show") {
      const ref = String(args.ref || "").trim();
      if (!ref) return textResult("缺少 ref 参数", true);
      const found = runtime.textlib.show(ref);
      if (!found || !found.path || !fs.existsSync(found.path)) {
        return textResult(`未找到存档：${ref}`, true);
      }
      const lines = String(found.text || "").split(/\r?\n/);
      const start = Math.max(1, Number(args.startLine) || 1);
      const end = Math.min(lines.length, Number(args.endLine) || start + 119);
      const slice = lines
        .slice(start - 1, end)
        .map((l, idx) => `${start + idx}: ${l}`)
        .join("\n");
      return textResult(
        `# ${found.entry.title} (${found.entry.id})\nPath: ${found.path}\nLines: ${start}-${end} / ${lines.length}\n\n${slice}`
      );
    }
    if (name === "textlib_remove") {
      const ref = String(args.ref || "").trim();
      if (!ref) return textResult("缺少 ref 参数", true);
      const out = runtime.textlib.remove(ref, { reason: args.reason ? String(args.reason) : "mcp_remove" });
      return textResult(out, !out?.ok);
    }
    return textResult(`未知工具：${name}`, true);
  } catch (e) {
    return textResult(e?.message || String(e), true);
  }
}

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

rl.on("line", async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try {
    req = JSON.parse(trimmed);
  } catch {
    return;
  }
  const { id, method, params } = req;
  if (method === "notifications/initialized" || method === "notifications/cancelled") {
    return;
  }
  if (method === "initialize") {
    return sendResult(id, {
      protocolVersion: params?.protocolVersion || "2024-11-05",
      capabilities: { tools: {} },
      serverInfo: SERVER_INFO,
    });
  }
  if (method === "ping") {
    return sendResult(id, {});
  }
  if (method === "tools/list") {
    return sendResult(id, { tools: TOOLS });
  }
  if (method === "tools/call") {
    const result = await handleToolCall(params?.name, params?.arguments || {});
    return sendResult(id, result);
  }
  if (id !== undefined) {
    sendError(id, -32601, `Method not found: ${method}`);
  }
});
