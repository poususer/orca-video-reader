import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { listPythonCandidates } from "./asr.js";

const execFileAsync = promisify(execFile);

export const SENSEVOICE_MODEL_NAME = "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17";
const MODEL_FILES = [
  { name: "tokens.txt", minBytes: 10_000 },
  { name: "model.int8.onnx", minBytes: 50_000_000 },
];
const MODEL_BASES = [
  `https://huggingface.co/csukuangfj/${SENSEVOICE_MODEL_NAME}/resolve/main`,
  `https://hf-mirror.com/csukuangfj/${SENSEVOICE_MODEL_NAME}/resolve/main`,
];

export function detectOrcaCli(explicitPath = "") {
  const candidates = [
    explicitPath,
    process.env.ORCA_CLI || "",
    path.join(os.homedir(), "AppData", "Local", "Programs", "orca", "resources", "bin", "orca.exe"),
    "/Applications/Orca.app/Contents/Resources/bin/orca",
    "/usr/local/bin/orca",
    "/opt/homebrew/bin/orca",
  ].filter(Boolean);

  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }

  try {
    const cmd = process.platform === "win32" ? "where" : "which";
    const out = execFileSync(cmd, ["orca"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 });
    const lines = out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    const preferred =
      (process.platform === "win32" ? lines.find((l) => /\.exe$/i.test(l) && fs.existsSync(l)) : null) ||
      lines.find((l) => fs.existsSync(l));
    if (preferred) return preferred;
  } catch {
    // ignore
  }
  return "orca";
}

export function buildMcpConfigInfo(pluginRoot) {
  const serverPath = path.join(pluginRoot, "src", "mcp", "server.js").replace(/\\/g, "/");
  const quotedPath = /\s/.test(serverPath) ? `"${serverPath}"` : serverPath;
  const command = `node ${quotedPath}`;
  const orcaCliCommand = `orca bot tools add '${command}' --name video-reader --bot <YourBotName>`;
  const claudeCliCommand = `claude mcp add video-reader -- node ${quotedPath}`;
  const codexCliCommand = `codex mcp add video-reader -- node ${quotedPath}`;
  const mcpJson = JSON.stringify(
    {
      mcpServers: {
        "video-reader": {
          command: "node",
          args: [serverPath],
        },
      },
    },
    null,
    2
  );
  return { serverPath, command, orcaCliCommand, claudeCliCommand, codexCliCommand, mcpJson };
}

export async function listOrcaBots(execImpl = execFileAsync) {
  try {
    const orcaBin = execImpl === execFileAsync ? detectOrcaCli() : "orca";
    const { stdout } = await execImpl(orcaBin, ["bot", "list", "--json"], {
      encoding: "utf8",
      timeout: 8000,
      windowsHide: true,
    });
    const parsed = JSON.parse(String(stdout || "{}").trim());
    const bots = Array.isArray(parsed?.result?.bots) ? parsed.result.bots : [];
    const list = bots
      .filter((b) => b && b.name)
      .map((b) => ({
        id: String(b.id || b.name),
        name: String(b.name),
        agent: String(b.agent || ""),
        connected: false,
      }));
    await Promise.all(
      list.map(async (bot) => {
        try {
          const { stdout: tOut } = await execImpl(orcaBin, ["bot", "tools", "--bot", bot.name, "--json"], {
            encoding: "utf8",
            timeout: 5000,
            windowsHide: true,
          });
          const tParsed = JSON.parse(String(tOut || "{}").trim());
          const allTools = [
            ...(Array.isArray(tParsed?.result?.own) ? tParsed.result.own : []),
            ...(Array.isArray(tParsed?.result?.inherited) ? tParsed.result.inherited : []),
          ];
          bot.connected = allTools.some((t) => {
            const name = String(t?.name || "").toLowerCase();
            const detail = String(t?.detail || "").toLowerCase();
            return (
              name.includes("video-reader") ||
              name.includes("video-understand") ||
              detail.includes("video-understand-mcp") ||
              detail.includes("orca-video-reader")
            );
          });
        } catch {
          // ignore individual bot tool lookup errors
        }
      })
    );
    return list;
  } catch {
    return [];
  }
}

export async function registerMcpToAllBots(botNames, pluginRoot, opts = {}) {
  const names = (Array.isArray(botNames) ? botNames : []).map((n) => String(n || "").trim()).filter(Boolean);
  if (!names.length) return { ok: false, message: "没有可接入的 Bot" };
  let okCount = 0;
  const failed = [];
  for (const name of names) {
    const res = await registerMcpToOrcaBot(name, pluginRoot, opts);
    if (res.ok) okCount += 1;
    else failed.push(`${name}: ${res.message}`);
  }
  if (failed.length === 0) {
    return { ok: true, message: `已将 video-reader MCP 接入全部 ${okCount} 个 Bot` };
  }
  return {
    ok: okCount > 0,
    message: `成功接入 ${okCount}/${names.length} 个 Bot；失败：${failed.join("；")}`,
  };
}

export async function registerMcpToOrcaBot(botName, pluginRoot, opts = {}) {
  const targetBot = String(botName || "").trim();
  if (!targetBot) {
    return { ok: false, message: "请选择目标 Orca Bot" };
  }
  const toolName = String(opts.toolName || "video-reader").trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/.test(toolName)) {
    return { ok: false, message: "无效的 MCP 工具名称" };
  }
  const { command } = buildMcpConfigInfo(pluginRoot);
  const execImpl = opts.execImpl || execFileAsync;
  const orcaBin = opts.execImpl ? "orca" : detectOrcaCli();
  try {
    const { stdout } = await execImpl(
      orcaBin,
      ["bot", "tools", "add", command, "--name", toolName, "--bot", targetBot, "--json"],
      { encoding: "utf8", timeout: 15_000, windowsHide: true }
    );
    const parsed = JSON.parse(String(stdout || "{}").trim() || "{}");
    if (parsed?.ok === false) {
      return { ok: false, message: String(parsed?.error?.message || "注册失败") };
    }
    return { ok: true, message: `已将 ${toolName} MCP 工具接入到 ${targetBot}` };
  } catch (e) {
    return { ok: false, message: e?.stderr?.trim() || e?.message || "调用 orca bot tools add 失败" };
  }
}

export function detectAnyPython(explicitPython = "") {
  const candidates = listPythonCandidates(explicitPython);
  return candidates[0] || "";
}

async function downloadFileWithMirrors(filename, destPath, minBytes, fetchImpl = fetch) {
  if (fs.existsSync(destPath) && fs.statSync(destPath).size >= minBytes) {
    return { skipped: true, bytes: fs.statSync(destPath).size };
  }
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const partPath = `${destPath}.part`;
  let lastErr = null;

  for (const base of MODEL_BASES) {
    const url = `${base}/${filename}`;
    try {
      if (fs.existsSync(partPath)) fs.unlinkSync(partPath);
      const res = await fetchImpl(url, {
        redirect: "follow",
        signal: AbortSignal.timeout(600_000),
      });
      if (!res.ok || !res.body) {
        throw new Error(`HTTP ${res.status} from ${base}`);
      }
      const ws = fs.createWriteStream(partPath);
      await pipeline(Readable.fromWeb(res.body), ws);
      const size = fs.statSync(partPath).size;
      const expectedLen = Number(res.headers?.get?.("content-length") || 0);
      if (expectedLen > 0 && size !== expectedLen) {
        throw new Error(`Downloaded ${filename} truncated (${size}/${expectedLen} bytes)`);
      }
      if (size < minBytes) {
        throw new Error(`Downloaded ${filename} too small (${size} bytes)`);
      }
      fs.renameSync(partPath, destPath);
      return { skipped: false, bytes: size, url };
    } catch (e) {
      lastErr = e;
      try {
        if (fs.existsSync(partPath)) fs.unlinkSync(partPath);
      } catch {
        // ignore
      }
    }
  }
  throw new Error(`下载 ${filename} 失败：${lastErr?.message || "所有镜像均不可达"}`);
}

export async function installLocalAsr({ dataRoot, pythonPath = "", fetchImpl = fetch, execImpl = execFileAsync } = {}) {
  const py = detectAnyPython(pythonPath);
  if (!py) {
    return {
      ok: false,
      message: "未检测到 Python 3（请先安装 Python 3.11+，再点击一键安装本机离线模型）",
    };
  }

  // Step 1: Check or install Python dependencies
  let depsReady = false;
  try {
    await execImpl(py, ["-c", "import sherpa_onnx, soundfile, numpy"], {
      timeout: 15_000,
      windowsHide: true,
    });
    depsReady = true;
  } catch {
    depsReady = false;
  }

  if (!depsReady) {
    try {
      await execImpl(
        py,
        ["-m", "pip", "install", "--quiet", "sherpa-onnx", "soundfile", "numpy"],
        { timeout: 300_000, windowsHide: true }
      );
    } catch (e) {
      return {
        ok: false,
        message: `安装 Python 依赖（sherpa-onnx / soundfile / numpy）失败：${e?.stderr?.trim() || e?.message || e}`,
      };
    }
  }

  // Step 2: Download SenseVoice int8 model files (~239MB total)
  const root = dataRoot || path.join(os.homedir(), ".video-understand-mcp");
  const modelDir = path.join(root, "models", SENSEVOICE_MODEL_NAME);
  try {
    for (const f of MODEL_FILES) {
      await downloadFileWithMirrors(f.name, path.join(modelDir, f.name), f.minBytes, fetchImpl);
    }
  } catch (e) {
    return { ok: false, message: e?.message || "下载离线模型失败" };
  }

  return {
    ok: true,
    pythonBin: py,
    modelDir,
    message: `本机离线语音模型已就绪（${modelDir}）`,
  };
}
