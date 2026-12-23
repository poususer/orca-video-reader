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
      "按存档 ID、文件名或 URL 读取本地文本库条目。默认返回零成本清洗后的可读正文（view='cleaned'）；若已有提纯版可选 view='digest' 直接读取复用，或 view='raw' 查看原始存档，并支持按 startLine/endLine 局部精读。",
    inputSchema: {
      type: "object",
      properties: {
        ref: {
          type: "string",
          description: "存档 ID（如 tl-20261223-...）、文件名或原文 URL",
        },
        view: {
          type: "string",
          enum: ["cleaned", "digest", "raw"],
          description: "查看视图：cleaned（默认，零成本清洗去噪并合并分段）、digest（已保存的 AI 提纯重点）、raw（原始存档）",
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
    name: "textlib_save_digest",
    description:
      "为指定视频存档保存一份 AI 提纯后的重点总结与时间戳索引（单独存为可复用的 digest 文件，不修改只读原文），供后续所有会话与 Bot 直接复用省 Token。",
    inputSchema: {
      type: "object",
      properties: {
        ref: {
          type: "string",
          description: "存档 ID、文件名或原文 URL",
        },
        digest: {
          type: "string",
          description: "提纯后的 Markdown 内容（建议包含：一句话总结、核心要点与对应时间戳/行号索引）",
        },
      },
      required: ["ref", "digest"],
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
  {
    name: "video_settings",
    description:
      "读取或修改视频理解插件与 MCP 的共享偏好设置（用户可直接用自然语言让 Bot 调整分流字数阈值、是否派 Worker 提纯、抖音是否优先匹配 B 站字幕、是否抓取弹幕/评论区，无需手工操作界面）。不传任何参数时仅返回当前设置。",
    inputSchema: {
      type: "object",
      properties: {
        readMode: {
          type: "string",
          enum: ["auto", "direct", "worker"],
          description: "长文读取策略：auto（按字数阈值分流）、direct（始终直读）、worker（始终建议派 Worker 提纯）",
        },
        workerThresholdChars: {
          type: "number",
          description: "自动分流字数阈值（默认 5000，范围 500–100000）",
        },
        douyinMatchBilibili: {
          type: "boolean",
          description: "抖音视频是否优先匹配 B 站同款获取完整字幕",
        },
        fetchComments: {
          type: "boolean",
          description: "是否顺带抓取高赞评论区",
        },
        fetchDanmaku: {
          type: "boolean",
          description: "是否顺带抓取 B 站热门弹幕",
        },
      },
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
    if (name === "video_settings") {
      const hasPatch = Object.keys(args || {}).length > 0;
      const settings = hasPatch ? runtime.updateSettings(args) : runtime.getSettings();
      return textResult({ ok: true, updated: hasPatch, settings });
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
      const view = ["cleaned", "digest", "raw"].includes(args.view) ? args.view : "cleaned";
      let contentText = "";
      let activePath = found.path;
      if (view === "digest") {
        const d = runtime.getDigest(found.entry.id);
        if (!d) {
          return textResult(`该存档尚无已保存的提纯版（${found.entry.id}），可先用 view="cleaned" 阅读或派 Worker 提纯后调用 textlib_save_digest 保存复用。`, true);
        }
        contentText = d.content;
        activePath = d.path;
      } else if (view === "cleaned") {
        contentText = runtime.cleanMarkdown(found.text, found.entry.source_type);
      } else {
        contentText = String(found.text || "");
      }
      const lines = contentText.split(/\r?\n/);
      const start = Math.max(1, Number(args.startLine) || 1);
      const end = Math.min(lines.length, Number(args.endLine) || start + 119);
      const slice = lines
        .slice(start - 1, end)
        .map((l, idx) => `${start + idx}: ${l}`)
        .join("\n");
      return textResult(
        `# ${found.entry.title} (${found.entry.id}) [${view}]\nPath: ${activePath}\nLines: ${start}-${end} / ${lines.length}\n\n${slice}`
      );
    }
    if (name === "textlib_save_digest") {
      const ref = String(args.ref || "").trim();
      const digest = String(args.digest || "").trim();
      if (!ref || !digest) return textResult("缺少 ref 或 digest 参数", true);
      const found = runtime.textlib.show(ref);
      if (!found) return textResult(`未找到存档：${ref}`, true);
      const saved = runtime.saveDigest(found.entry.id, digest);
      return textResult({ ok: true, ...saved });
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
