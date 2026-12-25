import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { findBinariesInPath, probeCached } from "./probe.js";

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LOCAL_ASR_SCRIPT = path.join(__dirname, "local_asr.py");
const DEFAULT_MODEL_SUBDIR = "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17";

export const ASR_PROVIDERS = ["openai", "dashscope", "deepgram", "volcengine"];

// SenseVoice emits audio-event / emotion marker emojis (🎼, 😔, 😊, 👏, etc.) and optional <|tag|> tokens.
const SENSEVOICE_EVENT_RE =
  /(?:<\|[^|>]{1,24}\|>|[\u{1F3BC}\u{1F3B5}\u{1F3B6}\u{1F60A}\u{1F614}\u{1F621}\u{1F630}\u{1F922}\u{1F62E}\u{1F44F}\u{1F602}\u{1F622}\u{1F927}\u{1F637}\u{1F642}\u{1F61E}\u{1F620}\u{1F628}\u{1F632}\u{1F971}\u{1F604}\u{1F603}\u{1F606}\u{1F610}\u{1F615}\u{1F61F}\u{1F62D}\u{1F631}\u{1F4A4}\u{1F50A}\u{1F507}])/gu;

export function cleanAsrTranscriptText(text) {
  return String(text || "")
    .replace(SENSEVOICE_EVENT_RE, " ")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\s+([，。！？；：、,.!?;:])/g, "$1")
    .replace(/([，。！？；：、])\s+/g, "$1")
    .trim();
}

/**
 * Infers an ASR language hint to prevent multi-lingual models like SenseVoice
 * from misclassifying embedded English tech terms inside Chinese videos as Japanese katakana.
 */
export function inferAsrLanguage({ platform = "", title = "", desc = "" } = {}) {
  const sample = `${String(title || "")} ${String(desc || "").slice(0, 240)}`;
  if (/[\u3040-\u30ff]/.test(sample)) return "ja";
  if (/[\uac00-\ud7af]/.test(sample)) return "ko";
  const hasCjk = /[\u4e00-\u9fff]/.test(sample);
  const p = String(platform || "").trim().toLowerCase();
  if (
    hasCjk &&
    (p === "bilibili" ||
      p === "b站" ||
      p === "douyin" ||
      p === "抖音" ||
      p === "xiaohongshu" ||
      p === "小红书" ||
      p === "weibo" ||
      p === "微博")
  ) {
    return "zh";
  }
  return "auto";
}

export const ASR_OVERLAP_SECONDS = 5;

/**
 * Plans overlapped ASR chunks and stops once a chunk already reaches `targetSec`,
 * preventing pure-overlap tail chunks when remainder <= overlapSeconds (e.g. 125s -> [0, 125]).
 */
export function planAsrSegments(targetSec, chunkSeconds = 120, overlapSeconds = ASR_OVERLAP_SECONDS) {
  const total = Math.ceil(Number(targetSec) || 0);
  const step = Math.max(1, Math.floor(Number(chunkSeconds) || 120));
  const overlap = Math.max(0, Math.floor(Number(overlapSeconds) || 0));
  if (total < 1) return [];
  const segments = [];
  for (let start = 0; start < total; start += step) {
    const remain = total - start;
    const segLen = Math.min(step + overlap, remain);
    const end = start + segLen;
    segments.push({ start, segLen, end });
    if (end >= total) break;
  }
  return segments;
}

const OVERLAP_STRIP_RE = /[\s\p{P}\p{S}]/u;

function normalizeForOverlap(str) {
  const chars = [];
  const rawIndex = [];
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (OVERLAP_STRIP_RE.test(ch)) continue;
    chars.push(ch.toLowerCase());
    rawIndex.push(i);
  }
  return { norm: chars.join(""), rawIndex };
}

/**
 * Trims duplicated prefix from `nextText` caused by overlapped ASR chunking.
 * Handles punctuation/case drift and up to ~18% boundary ASR typos safely.
 */
export function dedupeAsrOverlap(prevText, nextText, { maxWindow = 90 } = {}) {
  const prev = String(prevText || "").trim();
  const next = String(nextText || "").trim();
  if (!prev || !next) return next;

  const pTail = normalizeForOverlap(prev.slice(-maxWindow * 2));
  const nHead = normalizeForOverlap(next.slice(0, maxWindow * 2));
  const a = pTail.norm.slice(-maxWindow);
  const b = nHead.norm.slice(0, maxWindow);
  if (a.length < 4 || b.length < 4) return next;

  const maxLen = Math.min(a.length, b.length);
  let cutNormLen = 0;

  // 1) Exact suffix-prefix match (longest >= 4 normalized chars)
  for (let len = maxLen; len >= 4; len--) {
    if (a.endsWith(b.slice(0, len))) {
      cutNormLen = len;
      break;
    }
  }

  // 2) Fuzzy suffix-prefix match allowing minor boundary ASR drift (e.g. 1-2 homophone chars)
  if (!cutNormLen && maxLen >= 6) {
    for (let len = maxLen; len >= 6; len--) {
      const aSlice = a.slice(a.length - len);
      const bSlice = b.slice(0, len);
      let same = 0;
      for (let i = 0; i < len; i++) {
        if (aSlice[i] === bSlice[i]) same++;
      }
      if (same / len >= 0.82 && aSlice[0] === bSlice[0] && aSlice[len - 1] === bSlice[len - 1]) {
        cutNormLen = len;
        break;
      }
    }
  }

  // 3) Anchor fallback: prev's final 4-char tail appears near start of next (handles 1-3 stray leading chars)
  if (!cutNormLen && a.length >= 6) {
    const anchor = a.slice(-6);
    const pos = b.indexOf(anchor);
    if (pos > 0 && pos <= 18) {
      cutNormLen = pos + anchor.length;
    }
  }

  if (!cutNormLen) return next;
  const rawPos = nHead.rawIndex[cutNormLen - 1];
  if (rawPos === undefined) return next;
  const trimmed = next.slice(rawPos + 1).replace(/^[\s，。！？；：、,.!?;:]+/, "").trim();
  return trimmed;
}

export function pluginVenvPythonPath(dataRoot = "") {
  const root = dataRoot || path.join(os.homedir(), ".video-understand-mcp");
  return process.platform === "win32"
    ? path.join(root, "venv", "Scripts", "python.exe")
    : path.join(root, "venv", "bin", "python");
}

export function listPythonCandidates(explicitPython = "", dataRoot = "") {
  const cacheKey = `python:${explicitPython}:${dataRoot}:${process.env.ASR_PYTHON_PATH || ""}`;
  return probeCached(cacheKey, () => {
    const defaultVenvPy = pluginVenvPythonPath(path.join(os.homedir(), ".video-understand-mcp"));
    const customVenvPy = dataRoot ? pluginVenvPythonPath(dataRoot) : "";
    const staticCandidates = [
      explicitPython,
      process.env.ASR_PYTHON_PATH || "",
      customVenvPy,
      defaultVenvPy,
      "/opt/homebrew/bin/python3",
      "/usr/local/bin/python3",
      "/usr/bin/python3",
      path.join(os.homedir(), "AppData", "Local", "Programs", "Python", "Python313", "python.exe"),
      path.join(os.homedir(), "AppData", "Local", "Programs", "Python", "Python312", "python.exe"),
      path.join(os.homedir(), "AppData", "Local", "Programs", "Python", "Python311", "python.exe"),
      path.join(os.homedir(), "AppData", "Roaming", "uv", "venv", "Scripts", "python.exe"),
    ].filter(Boolean);

    const notWindowsApps = (p) => !/WindowsApps[\\/]python/i.test(p);
    const isWin = process.platform === "win32";
    const bins = isWin ? ["python", "python3"] : ["python3", "python"];
    const seen = new Set();
    const out = [];
    const pushAll = (arr) => {
      for (const p of arr) {
        const key = isWin ? p.toLowerCase() : p;
        if (!seen.has(key)) {
          seen.add(key);
          out.push(p);
        }
      }
    };
    pushAll(findBinariesInPath(bins[0], { extraPaths: staticCandidates, allowShellShim: false, filter: notWindowsApps }));
    pushAll(findBinariesInPath(bins[1], { allowShellShim: false, filter: notWindowsApps }));
    return out;
  });
}

function hasSherpaSitePackages(pyPath) {
  try {
    const dir = path.dirname(pyPath);
    const base = path.dirname(dir);
    if (process.platform === "win32") {
      if (fs.existsSync(path.join(base, "Lib", "site-packages", "sherpa_onnx"))) return true;
      if (fs.existsSync(path.join(dir, "Lib", "site-packages", "sherpa_onnx"))) return true;
      return false;
    }
    const libDir = path.join(base, "lib");
    if (fs.existsSync(libDir)) {
      for (const ent of fs.readdirSync(libDir)) {
        if (ent.startsWith("python") && fs.existsSync(path.join(libDir, ent, "site-packages", "sherpa_onnx"))) {
          return true;
        }
      }
    }
  } catch {
    // ignore
  }
  return false;
}

export function detectPythonWithSherpa(explicitPython = "", dataRoot = "") {
  const cacheKey = `sherpa:${explicitPython}:${dataRoot}:${process.env.ASR_PYTHON_PATH || ""}`;
  return probeCached(cacheKey, () => {
    const candidates = listPythonCandidates(explicitPython, dataRoot);
    // Fast-path: check site-packages/sherpa_onnx directly (0 subprocesses!)
    for (const py of candidates) {
      if (hasSherpaSitePackages(py)) return py;
    }
    // Fallback: only spawn subprocess if explicitPython was passed or site-packages layout is non-standard (e.g. conda/editable)
    if (explicitPython && candidates.includes(explicitPython)) {
      try {
        execFileSync(explicitPython, ["-c", "import sherpa_onnx"], {
          stdio: "ignore",
          timeout: 8000,
          windowsHide: true,
        });
        return explicitPython;
      } catch {
        // ignore
      }
    }
    return "";
  });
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

export function inferAsrProvider(cfg = {}) {
  const explicit = String(cfg.asrProvider || process.env.ASR_PROVIDER || "").trim().toLowerCase();
  if (ASR_PROVIDERS.includes(explicit)) return explicit;
  const base = String(cfg.asrApiBase || process.env.ASR_API_BASE || "").toLowerCase();
  if (base.includes("dashscope.aliyuncs.com")) return "dashscope";
  if (base.includes("api.deepgram.com")) return "deepgram";
  if (base.includes("openspeech.bytedance.com")) return "volcengine";
  return "openai";
}

/**
 * 1) OpenAI-compatible multipart /audio/transcriptions
 *    Supports SiliconFlow, Groq, OpenAI, Fireworks, and custom gateways.
 */
async function recognizeViaOpenAiCompat(wavBuf, cfg, fetchImpl = fetch, language = "auto") {
  const apiBase = String(cfg.asrApiBase || process.env.ASR_API_BASE || "https://api.siliconflow.cn/v1").replace(/\/+$/, "");
  const apiKey = String(cfg.asrApiKey || process.env.ASR_API_KEY || "").trim();
  const model = String(cfg.asrModel || process.env.ASR_MODEL || "FunAudioLLM/SenseVoiceSmall").trim();
  if (!apiKey) throw new Error("未配置云端 ASR API Key");

  const form = new FormData();
  form.append("file", new Blob([wavBuf], { type: "audio/wav" }), "audio.wav");
  form.append("model", model);
  if (language && language !== "auto") {
    form.append("language", language);
  }

  const res = await fetchImpl(`${apiBase}/audio/transcriptions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}` },
    body: form,
    signal: AbortSignal.timeout(120_000),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    const err = new Error(`OpenAI兼容 ASR HTTP ${res.status}: ${errText.slice(0, 160)}`);
    err.status = res.status;
    throw err;
  }
  const ct = String(res.headers.get("content-type") || "");
  if (ct.includes("application/json")) {
    const json = await res.json();
    return { text: cleanAsrTranscriptText(json?.text || ""), engine: `cloud:openai:${model}` };
  }
  return { text: cleanAsrTranscriptText(await res.text()), engine: `cloud:openai:${model}` };
}

/**
 * 2) Aliyun Bailian DashScope (Qwen3-ASR-Flash) synchronous audio transcription
 *    No OSS upload or async polling required.
 */
async function recognizeViaDashScope(wavBuf, cfg, fetchImpl = fetch) {
  const apiBase = String(cfg.asrApiBase || process.env.ASR_API_BASE || "https://dashscope.aliyuncs.com/compatible-mode/v1").replace(/\/+$/, "");
  const apiKey = String(cfg.asrApiKey || process.env.ASR_API_KEY || "").trim();
  const model = String(cfg.asrModel || process.env.ASR_MODEL || "qwen3-asr-flash").trim();
  if (!apiKey) throw new Error("未配置阿里云百炼 DashScope API Key");

  const b64 = wavBuf.toString("base64");
  const res = await fetchImpl(`${apiBase}/chat/completions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model,
      messages: [
        {
          role: "user",
          content: [
            {
              type: "input_audio",
              input_audio: {
                data: `data:audio/wav;base64,${b64}`,
                format: "wav",
              },
            },
          ],
        },
      ],
      stream: false,
      extra_body: { asr_options: { enable_itn: true } },
    }),
    signal: AbortSignal.timeout(120_000),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    const err = new Error(`阿里云百炼 ASR HTTP ${res.status}: ${errText.slice(0, 160)}`);
    err.status = res.status;
    throw err;
  }
  const json = await res.json();
  const content = json?.choices?.[0]?.message?.content;
  const text = typeof content === "string"
    ? content.trim()
    : Array.isArray(content)
      ? content.map((p) => p?.text || "").join("").trim()
      : "";
  return { text, engine: `cloud:dashscope:${model}` };
}

/**
 * 3) Deepgram synchronous pre-recorded audio API (Nova-3 / Nova-2)
 */
async function recognizeViaDeepgram(wavBuf, cfg, fetchImpl = fetch) {
  const apiBase = String(cfg.asrApiBase || process.env.ASR_API_BASE || "https://api.deepgram.com/v1").replace(/\/+$/, "");
  const apiKey = String(cfg.asrApiKey || process.env.ASR_API_KEY || "").trim();
  const model = String(cfg.asrModel || process.env.ASR_MODEL || "nova-3").trim();
  if (!apiKey) throw new Error("未配置 Deepgram API Key");

  const url = `${apiBase}/listen?model=${encodeURIComponent(model)}&language=multi&smart_format=true&punctuate=true`;
  const res = await fetchImpl(url, {
    method: "POST",
    headers: {
      Authorization: `Token ${apiKey}`,
      "Content-Type": "audio/wav",
    },
    body: wavBuf,
    signal: AbortSignal.timeout(120_000),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    const err = new Error(`Deepgram ASR HTTP ${res.status}: ${errText.slice(0, 160)}`);
    err.status = res.status;
    throw err;
  }
  const json = await res.json();
  const text = String(json?.results?.channels?.[0]?.alternatives?.[0]?.transcript || "").trim();
  return { text, engine: `cloud:deepgram:${model}` };
}

/**
 * 4) Volcengine (Doubao BigModel Flash ASR) synchronous base64 API
 *    API key format: "AppID:AccessToken"
 */
async function recognizeViaVolcengine(wavBuf, cfg, fetchImpl = fetch) {
  const apiBase = String(cfg.asrApiBase || process.env.ASR_API_BASE || "https://openspeech.bytedance.com/api/v3/auc/bigmodel/recognize/flash").replace(/\/+$/, "");
  const rawKey = String(cfg.asrApiKey || process.env.ASR_API_KEY || "").trim();
  const resourceId = String(cfg.asrModel || process.env.ASR_MODEL || "volc.bigasr.auc_turbo").trim();
  const sep = rawKey.indexOf(":");
  if (sep <= 0 || sep === rawKey.length - 1) {
    throw new Error("火山引擎 API Key 格式应为 AppID:AccessToken");
  }
  const appId = rawKey.slice(0, sep).trim();
  const accessToken = rawKey.slice(sep + 1).trim();
  const reqId = `vr-${Date.now()}-${randomBytes(4).toString("hex")}`;

  const res = await fetchImpl(apiBase, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Api-App-Key": appId,
      "X-Api-Access-Key": accessToken,
      "X-Api-Resource-Id": resourceId,
      "X-Api-Request-Id": reqId,
      "X-Api-Sequence": "-1",
    },
    body: JSON.stringify({
      user: { uid: appId },
      audio: { data: wavBuf.toString("base64") },
      request: { model_name: "bigmodel", enable_itn: true, enable_punc: true },
    }),
    signal: AbortSignal.timeout(120_000),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    const err = new Error(`火山引擎 ASR HTTP ${res.status}: ${errText.slice(0, 160)}`);
    err.status = res.status;
    throw err;
  }
  const json = await res.json();
  const text = String(json?.result?.text || "").trim();
  return { text, engine: `cloud:volcengine:${resourceId}` };
}

export async function recognizeViaCloud(wavBuf, cfg, fetchImpl = fetch, language = "auto") {
  const provider = inferAsrProvider(cfg);
  if (provider === "dashscope") return recognizeViaDashScope(wavBuf, cfg, fetchImpl);
  if (provider === "deepgram") return recognizeViaDeepgram(wavBuf, cfg, fetchImpl);
  if (provider === "volcengine") return recognizeViaVolcengine(wavBuf, cfg, fetchImpl);
  return recognizeViaOpenAiCompat(wavBuf, cfg, fetchImpl, language);
}

async function recognizeViaLocal(wavBuf, pythonBin, modelDir, language = "auto") {
  if (!pythonBin || !modelDir) {
    throw new Error("本机离线 ASR 未就绪（缺少 sherpa-onnx 或 SenseVoice 模型）");
  }
  const langArg = ["zh", "en", "ja", "ko", "yue", "auto"].includes(String(language || "").toLowerCase())
    ? String(language).toLowerCase()
    : "auto";
  const tmpWav = path.join(os.tmpdir(), `vr-asr-${process.pid}-${Date.now()}-${randomBytes(4).toString("hex")}.wav`);
  try {
    fs.writeFileSync(tmpWav, wavBuf);
    const { stdout } = await execFileAsync(pythonBin, [LOCAL_ASR_SCRIPT, modelDir, tmpWav, langArg], {
      timeout: 300_000,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
      env: { ...process.env, PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8" },
    });
    const parsed = JSON.parse(String(stdout || "{}").trim());
    return { text: cleanAsrTranscriptText(parsed?.text || ""), engine: "local:sense-voice-int8" };
  } finally {
    try {
      fs.unlinkSync(tmpWav);
    } catch {
      // ignore
    }
  }
}

export function createAsrService({ dataRoot, getSettings, pythonPath = "", modelDir = "", fetchImpl = fetch }) {
  let cachedPython = null;
  let cachedModelDir = null;

  function resolveLocal() {
    if (cachedPython === null) cachedPython = detectPythonWithSherpa(pythonPath, dataRoot);
    if (cachedModelDir === null) cachedModelDir = detectSenseVoiceModelDir(dataRoot, modelDir);
    return { pythonBin: cachedPython, modelDir: cachedModelDir, ready: Boolean(cachedPython && cachedModelDir) };
  }

  function status() {
    const st = getSettings ? getSettings() : {};
    const local = resolveLocal();
    const apiKey = String(st.asrApiKey || process.env.ASR_API_KEY || "").trim();
    const apiBase = String(st.asrApiBase || process.env.ASR_API_BASE || "https://api.siliconflow.cn/v1").trim();
    const model = String(st.asrModel || process.env.ASR_MODEL || "FunAudioLLM/SenseVoiceSmall").trim();
    const provider = inferAsrProvider(st);
    const mode = st.asrMode || "auto";
    return {
      mode,
      provider,
      cloudReady: Boolean(apiKey),
      cloudApiBase: apiBase,
      cloudModel: model,
      localReady: local.ready,
      localModelDir: local.modelDir || null,
      ready: Boolean(apiKey) || local.ready,
    };
  }

  async function recognize(input, opts = {}) {
    const wavBuf = Buffer.isBuffer(input)
      ? input
      : typeof input?.read === "function"
        ? await input.read()
        : null;
    if (!wavBuf || wavBuf.length < 44) {
      throw new Error("无效的 WAV 音频数据");
    }

    const language = typeof opts === "object" && opts && typeof opts.language === "string" && opts.language.trim()
      ? opts.language.trim()
      : "auto";
    const st = getSettings ? getSettings() : {};
    const mode = st.asrMode || "auto";
    const apiKey = String(st.asrApiKey || process.env.ASR_API_KEY || "").trim();
    const local = resolveLocal();

    if (mode === "cloud") {
      return recognizeViaCloud(wavBuf, st, fetchImpl, language);
    }
    if (mode === "local") {
      return recognizeViaLocal(wavBuf, local.pythonBin, local.modelDir, language);
    }
    if (apiKey) {
      try {
        return await recognizeViaCloud(wavBuf, st, fetchImpl, language);
      } catch (cloudErr) {
        if (local.ready) {
          return recognizeViaLocal(wavBuf, local.pythonBin, local.modelDir, language);
        }
        throw cloudErr;
      }
    }
    if (local.ready) {
      return recognizeViaLocal(wavBuf, local.pythonBin, local.modelDir, language);
    }
    throw new Error("未配置云端 ASR Key，且本机离线 SenseVoice 模型未就绪");
  }

  function invalidate() {
    cachedPython = null;
    cachedModelDir = null;
  }

  return { recognize, status, invalidate };
}

function presetAsrModelsFor(provider, apiBase = "") {
  const base = String(apiBase || "").toLowerCase();
  if (provider === "dashscope" || base.includes("dashscope.aliyuncs.com")) {
    return ["qwen3-asr-flash", "paraformer-v2", "paraformer-realtime-v2"];
  }
  if (provider === "volcengine" || base.includes("openspeech.bytedance.com")) {
    return ["volc.bigasr.auc_turbo", "volc.bigasr.auc"];
  }
  if (provider === "deepgram" || base.includes("api.deepgram.com")) {
    return ["nova-3", "nova-2", "whisper-large"];
  }
  if (base.includes("siliconflow.cn")) {
    return ["FunAudioLLM/SenseVoiceSmall", "TeleAI/TeleSpeechASR"];
  }
  if (base.includes("groq.com")) {
    return ["whisper-large-v3-turbo", "whisper-large-v3", "distil-whisper-large-v3-en"];
  }
  if (base.includes("api.openai.com")) {
    return ["gpt-4o-mini-transcribe", "gpt-4o-transcribe", "whisper-1"];
  }
  if (base.includes("fireworks.ai")) {
    return ["whisper-v3-turbo", "whisper-v3"];
  }
  return ["FunAudioLLM/SenseVoiceSmall", "whisper-1", "whisper-large-v3-turbo"];
}

function isLikelyAsrModelId(id) {
  const s = String(id || "").toLowerCase();
  if (!s) return false;
  if (/cosyvoice|tts|embed|rerank|image|kolors|flux|video|wan\d/i.test(s)) return false;
  return /asr|whisper|sensevoice|transcrib|paraformer|speech|stt|audio/i.test(s);
}

/**
 * List available ASR models for the chosen provider / endpoint.
 * OpenAI-compatible & DashScope endpoints query GET <apiBase>/models and filter for ASR models
 * (falling back to all returned IDs for custom proxies, or preset lists on failure).
 */
export async function listAsrModels({ provider = "", apiBase = "", apiKey = "", fetchImpl = fetch } = {}) {
  const resolvedProvider = inferAsrProvider({ asrProvider: provider, asrApiBase: apiBase });
  const base = String(apiBase || process.env.ASR_API_BASE || "").trim().replace(/\/+$/, "");
  const key = String(apiKey || process.env.ASR_API_KEY || "").trim();
  const presets = presetAsrModelsFor(resolvedProvider, base);

  if (resolvedProvider === "deepgram" || resolvedProvider === "volcengine" || !base) {
    return { source: "preset", models: presets };
  }

  try {
    const headers = {};
    if (key) headers.Authorization = `Bearer ${key}`;
    const res = await fetchImpl(`${base}/models`, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(8000),
    });
    if (res.ok) {
      const json = await res.json();
      const raw = Array.isArray(json?.data) ? json.data : Array.isArray(json?.models) ? json.models : [];
      const allIds = raw
        .map((m) => (typeof m === "string" ? m : String(m?.id || m?.name || "").trim()))
        .filter(Boolean);
      const asrOnly = allIds.filter(isLikelyAsrModelId);
      if (asrOnly.length > 0) {
        return { source: "remote", models: Array.from(new Set([...presets, ...asrOnly])).slice(0, 60) };
      }
      if (allIds.length > 0) {
        return { source: "remote", models: Array.from(new Set([...presets, ...allIds])).slice(0, 60) };
      }
    }
  } catch {
    // fall through to curated preset list
  }
  return { source: "preset", models: presets };
}
