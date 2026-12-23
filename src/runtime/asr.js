import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LOCAL_ASR_SCRIPT = path.join(__dirname, "local_asr.py");
const DEFAULT_MODEL_SUBDIR = "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17";

export function detectPythonWithSherpa(explicitPython = "") {
  const candidates = [
    explicitPython,
    process.env.ASR_PYTHON_PATH || "",
    path.join(os.homedir(), "AppData", "Local", "Programs", "Python", "Python313", "python.exe"),
    path.join(os.homedir(), "AppData", "Roaming", "uv", "venv", "Scripts", "python.exe"),
    "python",
  ].filter(Boolean);

  for (const py of candidates) {
    if (py !== "python" && !fs.existsSync(py)) continue;
    try {
      execFileSync(py, ["-c", "import sherpa_onnx"], {
        stdio: "ignore",
        timeout: 8000,
        windowsHide: true,
      });
      return py;
    } catch {
      // try next
    }
  }
  return "";
}

export function detectSenseVoiceModelDir(dataRoot, explicitDir = "") {
  const candidates = [
    explicitDir,
    process.env.ASR_LOCAL_MODEL_DIR || "",
    path.join(dataRoot, "models", "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2025-09-09"),
    path.join(dataRoot, "models", DEFAULT_MODEL_SUBDIR),
    path.join(os.homedir(), ".video-understand-mcp", "models", "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2025-09-09"),
    path.join(os.homedir(), ".video-understand-mcp", "models", DEFAULT_MODEL_SUBDIR),
  ].filter(Boolean);

  for (const dir of candidates) {
    const hasModel = fs.existsSync(path.join(dir, "model.int8.onnx")) || fs.existsSync(path.join(dir, "model.onnx"));
    const hasTokens = fs.existsSync(path.join(dir, "tokens.txt"));
    if (hasModel && hasTokens) return dir;
  }
  return "";
}

async function recognizeViaCloud(wavBuf, cfg) {
  const apiBase = String(cfg.asrApiBase || process.env.ASR_API_BASE || "https://api.siliconflow.cn/v1").replace(/\/+$/, "");
  const apiKey = String(cfg.asrApiKey || process.env.ASR_API_KEY || "").trim();
  const model = String(cfg.asrModel || process.env.ASR_MODEL || "FunAudioLLM/SenseVoiceSmall").trim();
  if (!apiKey) {
    throw new Error("未配置云端 ASR API Key");
  }

  const form = new FormData();
  form.append("file", new Blob([wavBuf], { type: "audio/wav" }), "audio.wav");
  form.append("model", model);

  const res = await fetch(`${apiBase}/audio/transcriptions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
    },
    body: form,
    signal: AbortSignal.timeout(120_000),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    const err = new Error(`云端 ASR HTTP ${res.status}: ${errText.slice(0, 160)}`);
    err.status = res.status;
    throw err;
  }
  const ct = String(res.headers.get("content-type") || "");
  if (ct.includes("application/json")) {
    const json = await res.json();
    return { text: String(json?.text || "").trim(), engine: `cloud:${model}` };
  }
  return { text: String(await res.text()).trim(), engine: `cloud:${model}` };
}

async function recognizeViaLocal(wavBuf, pythonBin, modelDir) {
  if (!pythonBin || !modelDir) {
    throw new Error("本机离线 ASR 未就绪（缺少 sherpa-onnx 或 SenseVoice 模型）");
  }
  const tmpWav = path.join(os.tmpdir(), `vr-asr-${process.pid}-${Date.now()}-${randomBytes(4).toString("hex")}.wav`);
  try {
    fs.writeFileSync(tmpWav, wavBuf);
    const { stdout } = await execFileAsync(pythonBin, [LOCAL_ASR_SCRIPT, modelDir, tmpWav, "auto"], {
      timeout: 300_000,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
    });
    const parsed = JSON.parse(String(stdout || "{}").trim());
    return { text: String(parsed?.text || "").trim(), engine: "local:sense-voice-int8" };
  } finally {
    try {
      fs.unlinkSync(tmpWav);
    } catch {
      // ignore
    }
  }
}

export function createAsrService({ dataRoot, getSettings, pythonPath = "", modelDir = "" }) {
  let cachedPython = null;
  let cachedModelDir = null;

  function resolveLocal() {
    if (cachedPython === null) cachedPython = detectPythonWithSherpa(pythonPath);
    if (cachedModelDir === null) cachedModelDir = detectSenseVoiceModelDir(dataRoot, modelDir);
    return { pythonBin: cachedPython, modelDir: cachedModelDir, ready: Boolean(cachedPython && cachedModelDir) };
  }

  function status() {
    const st = getSettings ? getSettings() : {};
    const local = resolveLocal();
    const apiKey = String(st.asrApiKey || process.env.ASR_API_KEY || "").trim();
    const apiBase = String(st.asrApiBase || process.env.ASR_API_BASE || "https://api.siliconflow.cn/v1").trim();
    const model = String(st.asrModel || process.env.ASR_MODEL || "FunAudioLLM/SenseVoiceSmall").trim();
    const mode = st.asrMode || "auto";
    return {
      mode,
      cloudReady: Boolean(apiKey),
      cloudApiBase: apiBase,
      cloudModel: model,
      localReady: local.ready,
      localModelDir: local.modelDir || null,
      ready: Boolean(apiKey) || local.ready,
    };
  }

  async function recognize(input) {
    const wavBuf = Buffer.isBuffer(input)
      ? input
      : typeof input?.read === "function"
        ? await input.read()
        : null;
    if (!wavBuf || wavBuf.length < 44) {
      throw new Error("无效的 WAV 音频数据");
    }

    const st = getSettings ? getSettings() : {};
    const mode = st.asrMode || "auto";
    const apiKey = String(st.asrApiKey || process.env.ASR_API_KEY || "").trim();
    const local = resolveLocal();

    if (mode === "cloud") {
      return recognizeViaCloud(wavBuf, st);
    }
    if (mode === "local") {
      return recognizeViaLocal(wavBuf, local.pythonBin, local.modelDir);
    }
    // auto: prefer cloud if API key configured, else fallback to local SenseVoice
    if (apiKey) {
      try {
        return await recognizeViaCloud(wavBuf, st);
      } catch (cloudErr) {
        if (local.ready) {
          return recognizeViaLocal(wavBuf, local.pythonBin, local.modelDir);
        }
        throw cloudErr;
      }
    }
    if (local.ready) {
      return recognizeViaLocal(wavBuf, local.pythonBin, local.modelDir);
    }
    throw new Error("未配置云端 ASR Key，且本机离线 SenseVoice 模型未就绪");
  }

  return { recognize, status };
}
