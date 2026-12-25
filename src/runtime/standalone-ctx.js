import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
const execFileAsync = promisify(execFile);
import { fileURLToPath } from "node:url";
import { createCache } from "../core/cache.js";
import { createEngine, normalizeInput } from "../core/engine.js";
import { scanInjection } from "../core/guard.js";
import { createAsrService, listAsrModels } from "./asr.js";
import { defaultBiliSessionPath, loadSavedBiliSession } from "./bili-auth.js";
import {
  buildReadStrategy,
  cleanTranscriptMarkdown,
  dedupeTextlib,
  loadDigest,
  loadUserSettings,
  resolveAsrKeySlot,
  resolveReaderKeySlot,
  saveDigest,
  saveUserSettings,
  toPublicSettings,
} from "./cleaner.js";
import { findBinaryInPath, invalidateProbeCache, probeCached } from "./probe.js";
import { detectYtDlp, extractHttpUrl, fetchViaYtDlp, isBiliOrDouyinSource } from "./ytdlp.js";
import { detectReaderClis, listReaderModels, runQuarantinedReader } from "./reader.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..");

export function loadDotEnv(envPath = path.join(REPO_ROOT, ".env")) {
  const loaded = {};
  if (!fs.existsSync(envPath)) return loaded;
  const raw = fs.readFileSync(envPath, "utf8");
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    loaded[key] = val;
    if (process.env[key] === undefined) {
      process.env[key] = val;
    }
  }
  return loaded;
}

export function detectFfmpeg(explicitPath = "") {
  return probeCached(`ffmpeg:${explicitPath}:${process.env.FFMPEG_PATH || ""}`, () => {
    const extraPaths = [
      explicitPath,
      process.env.FFMPEG_PATH || "",
      "/opt/homebrew/bin/ffmpeg",
      "/usr/local/bin/ffmpeg",
      "/usr/bin/ffmpeg",
    ];

    if (process.platform === "win32") {
      const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
      const programData = process.env.ProgramData || "C:\\ProgramData";
      extraPaths.push(
        path.join(localAppData, "Microsoft", "WinGet", "Links", "ffmpeg.exe"),
        path.join(os.homedir(), "scoop", "shims", "ffmpeg.exe"),
        path.join(programData, "chocolatey", "bin", "ffmpeg.exe"),
        "C:\\ffmpeg\\bin\\ffmpeg.exe"
      );
    }

    const direct = findBinaryInPath("ffmpeg", { extraPaths: extraPaths.filter(Boolean) });
    if (direct) return direct;

    // Fallback: scan WinGet Packages only if not already in Links/PATH
    if (process.platform === "win32") {
      const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
      const wingetPkgs = path.join(localAppData, "Microsoft", "WinGet", "Packages");
      try {
        if (fs.existsSync(wingetPkgs)) {
          for (const pkg of fs.readdirSync(wingetPkgs)) {
            if (!/ffmpeg/i.test(pkg)) continue;
            const pkgDir = path.join(wingetPkgs, pkg);
            try {
              for (const sub of fs.readdirSync(pkgDir)) {
                const bin = path.join(pkgDir, sub, "bin", "ffmpeg.exe");
                if (fs.existsSync(bin)) return bin;
              }
            } catch {
              // ignore
            }
          }
        }
      } catch {
        // ignore
      }
    }
    return "";
  });
}

export function isLocalSource(source) {
  try {
    return normalizeInput(source).kind === "local";
  } catch {
    return false;
  }
}

export function createStandaloneRuntime(overrides = {}) {
  loadDotEnv(overrides.envPath);

  const defaultDataDir = path.join(os.homedir(), ".video-understand-mcp");
  const dataRoot = overrides.dataDir || process.env.VIDEO_UNDERSTAND_DATA_DIR || defaultDataDir;

  const textlibRoot =
    overrides.textlibRoot ||
    process.env.TEXTLIB_ROOT ||
    path.join(dataRoot, "textlib");

  const ffmpegBin = detectFfmpeg(overrides.ffmpegPath || "");
  const ytDlpBin = detectYtDlp(overrides.ytDlpPath || "");
  const bridgeUrl =
    overrides.bridgeUrl !== undefined
      ? String(overrides.bridgeUrl || "").trim()
      : String(process.env.VIDEO_BRIDGE_URL || process.env.AURABOT_BRIDGE_URL || "").trim();

  const sessionPath = overrides.biliSessionPath || defaultBiliSessionPath(dataRoot);
  const resolveBiliCookie = () => {
    if (overrides.biliCookie !== undefined) return String(overrides.biliCookie || "").trim();
    if (process.env.BILI_COOKIE && process.env.BILI_COOKIE.trim()) return process.env.BILI_COOKIE.trim();
    return loadSavedBiliSession(sessionPath)?.cookie || "";
  };

  const config = {
    enabled: true,
    maxDurationSec: 7200,
    maxSizeMB: 1024,
    preferSubtitle: true,
    preferAsr: true,
    autoVisual: false,
    get douyinMatchBilibili() {
      return loadUserSettings(dataRoot).douyinMatchBilibili !== false;
    },
    get fetchComments() {
      return loadUserSettings(dataRoot).fetchComments === true;
    },
    get fetchDanmaku() {
      return loadUserSettings(dataRoot).fetchDanmaku === true;
    },
    parallelSearch: false,
    archiveEnabled: true,
    textlibEnabled: true,
    textlibRoot,
    textlibMaxFiles: 500,
    textlibMaxMB: 200,
    textlibTtlDays: 90,
    textlibTrashDays: 7,
    textlibHandoffEnabled: false,
    maxAsrSeconds: Number(process.env.MAX_ASR_SECONDS || 3600),
    asrChunkSeconds: Number(process.env.ASR_CHUNK_SECONDS || 120),
    get biliCookie() {
      return resolveBiliCookie();
    },
    cacheEnabled: true,
    cacheTtlHours: 168,
    cacheMaxEntries: 200,
    ...(overrides.config || {}),
  };

  const logStderr = (level) => (...args) => {
    const msg = args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ");
    process.stderr.write(`[video-understand-mcp:${level}] ${msg}\n`);
  };

  const ffmpegService = ffmpegBin
    ? {
        bin: ffmpegBin,
        path: () => ffmpegBin,
        run: (args, opts = {}) =>
          execFileAsync(ffmpegBin, args, {
            encoding: "buffer",
            maxBuffer: 64 * 1024 * 1024,
            timeout: opts.timeoutMs || 120_000,
            windowsHide: true,
          }),
      }
    : null;
  const asrService = createAsrService({
    dataRoot,
    getSettings: () => loadUserSettings(dataRoot),
    pythonPath: overrides.asrPythonPath || "",
    modelDir: overrides.asrModelDir || "",
  });
  const services = new Map();
  if (ffmpegService) {
    services.set("ffmpeg", ffmpegService);
  }
  services.set("asr", asrService);

  const ctx = {
    config,
    dataDir: (...parts) => {
      const p = path.join(dataRoot, ...parts);
      fs.mkdirSync(p, { recursive: true });
      return p;
    },
    logger: {
      debug: () => {},
      info: logStderr("info"),
      warn: logStderr("warn"),
      error: logStderr("error"),
    },
    root: { config: {} },
    ffmpeg: ffmpegService,
    get: (name) => services.get(name) || null,
    services,
  };

  const cache = createCache({ dir: ctx.dataDir("cache"), log: ctx.logger.warn });
  const engine = createEngine({ ctx, log: ctx.logger.info, cache });

  function findArchiveForUrl(sourceUrl, title = "") {
    try {
      if (sourceUrl) {
        const direct = engine.textlib.show(sourceUrl);
        if (direct) {
          return {
            id: direct.entry.id,
            title: direct.entry.title,
            path: direct.path,
            relative: direct.entry.path,
            wordCount: direct.entry.word_count || 0,
          };
        }
      }
      const queries = [sourceUrl, title].filter(Boolean);
      for (const q of queries) {
        const hits = engine.textlib.find(q, { limit: 3 });
        if (hits && hits.length > 0) {
          const found = engine.textlib.show(hits[0].id);
          if (found) {
            return {
              id: found.entry.id,
              title: found.entry.title,
              path: found.path,
              relative: found.entry.path,
              wordCount: found.entry.word_count || 0,
            };
          }
        }
      }
    } catch {
      // ignore
    }
    return null;
  }

  async function distill(ref, opts = {}) {
    const found = engine.textlib.show(String(ref || "").trim());
    if (!found || !found.path || !fs.existsSync(found.path)) {
      throw new Error(`未找到存档：${ref}`);
    }
    const settings = loadUserSettings(dataRoot);
    // Feed MCP-isolated cleaned transcript (comments & danmaku excluded by default) to the tool-less reader
    const cleaned = cleanTranscriptMarkdown(found.text, found.entry.source_type, { include: ["description"] });
    const out = await runQuarantinedReader({
      settings,
      id: found.entry.id,
      title: found.entry.title || found.entry.id,
      content: cleaned,
      fetchImpl: opts.fetchImpl,
      clis: opts.clis,
      spawnImpl: opts.spawnImpl,
    });
    const saved = saveDigest(textlibRoot, found.entry.id, out.digest);
    return {
      ok: true,
      id: found.entry.id,
      path: saved.path,
      chars: saved.chars,
      provider: out.provider,
      model: out.model,
      digest: out.digest,
    };
  }

  function safeEmitProgress(onProgress, payload) {
    if (typeof onProgress !== "function") return;
    try {
      onProgress(payload);
    } catch {
      // ignore progress observer failures
    }
  }

  async function maybeAutoDistill(archive, chars, settings, injectionHint, opts = {}) {
    if (!archive?.id) return null;
    const existing = loadDigest(textlibRoot, archive.id);
    if (existing) return existing;
    if (!settings?.readerMode || settings.readerMode === "off") return null;
    const threshold = Number(settings.workerThresholdChars) || 5000;
    const mode = settings.readMode || "auto";
    const shouldRun = Boolean(injectionHint?.flagged) || mode === "worker" || (mode === "auto" && chars > threshold);
    if (!shouldRun) return null;
    safeEmitProgress(opts.onProgress, { stage: "distill", percent: 92, detail: "正在用内置阅读脑自动提纯…" });
    try {
      await distill(archive.id);
      return loadDigest(textlibRoot, archive.id);
    } catch (e) {
      ctx.logger.warn(`quarantined reader auto-distill skipped: ${e?.message || e}`);
      return null;
    }
  }

  async function understand(source, opts = {}) {
    const target = String(source || "").trim();
    if (!target) throw new Error("缺少 source（支持 B 站 / 抖音 / YouTube / X / TikTok 等视频链接或 BV 号）");
    if (isLocalSource(target) && opts.allowLocal !== true) {
      throw new Error("为安全起见，MCP 工具默认仅支持网络链接、BV 号或分享口令，不读取任意本地文件路径");
    }

    // Global platform generic adapter via yt-dlp (YouTube, X/Twitter, TikTok, Vimeo, etc.)
    if (!isBiliOrDouyinSource(target) && extractHttpUrl(target)) {
      const r = await fetchViaYtDlp(target, {
        ytDlpPath: ytDlpBin,
        ffmpegBin,
        ffmpegService,
        asrService,
        forceAsr: opts.forceAsr === true,
        asrChunkSeconds: config.asrChunkSeconds,
        maxAsrSeconds: config.maxAsrSeconds,
        onProgress: opts.onProgress,
        log: ctx.logger.warn,
      });
      const ingestResult = {
        meta: {
          title: r.meta.title,
          author: r.meta.author,
          platform: r.meta.platform,
          sourceUrl: r.meta.sourceUrl,
          durationSec: r.meta.durationSec,
          desc: r.meta.desc || "",
          language: r.language || "auto",
          limitations: r.limitations || [],
          tags: [r.meta.platform, r.route, r.meta.author].filter(Boolean),
          kind: "video",
        },
        route: { chosen: r.route },
        transcript: {
          source: r.route === "subtitle" ? "subtitle" : r.route === "asr" ? "asr" : "webpage",
          text: r.text,
          language: r.language || "auto",
        },
      };
      const ingestInp = {
        kind: r.meta.platform,
        url: r.meta.sourceUrl,
        site: r.meta.platform,
      };
      const ingested = engine.textlib.ingest(ingestResult, ingestInp, `url:${r.meta.sourceUrl}`);
      const shown = ingested?.id ? engine.textlib.show(ingested.id) : null;
      const archive = shown
        ? {
            id: shown.entry.id,
            title: shown.entry.title || r.meta.title,
            path: shown.path,
            relative: shown.entry.path,
            wordCount: shown.entry.word_count || r.text.length,
          }
        : findArchiveForUrl(r.meta.sourceUrl, r.meta.title);
      const settings = loadUserSettings(dataRoot);
      const injectionHint = scanInjection(r.text);
      safeEmitProgress(opts.onProgress, { stage: "archive", percent: 90, detail: "已入库，检查自动提纯…" });
      const digestInfo = await maybeAutoDistill(archive, r.text.length, settings, injectionHint, opts);
      safeEmitProgress(opts.onProgress, { stage: "done", percent: 100, detail: "完成" });
      return {
        ok: true,
        via: "yt-dlp",
        meta: r.meta,
        route: r.route,
        transcriptSource: r.transcriptSource,
        chars: r.text.length,
        archive,
        injectionHint,
        readStrategy: buildReadStrategy(r.text.length, settings, digestInfo, injectionHint),
      };
    }

    try {
      safeEmitProgress(opts.onProgress, { stage: "metadata", percent: 10, detail: "正在解析视频信息与平台字幕…" });
      const r = await engine.understand(target, {
        needsVisual: opts.needsVisual === true,
        saveFrames: opts.saveFrames === true,
        forceAsr: opts.forceAsr === true,
        skipBiliMatch: opts.skipBiliMatch === true,
        onProgress: opts.onProgress,
      });
      const text = r?.transcript?.text ? String(r.transcript.text) : "";
      const archive = findArchiveForUrl(r?.meta?.sourceUrl || target, r?.meta?.title || "");
      const settings = loadUserSettings(dataRoot);
      const injectionHint = scanInjection(text);
      safeEmitProgress(opts.onProgress, { stage: "archive", percent: 90, detail: "已入库，检查自动提纯…" });
      const digestInfo = await maybeAutoDistill(archive, text.length, settings, injectionHint, opts);
      safeEmitProgress(opts.onProgress, { stage: "done", percent: 100, detail: "完成" });
      return {
        ok: true,
        via: "standalone",
        meta: r?.meta || null,
        route: r?.route?.chosen || "none",
        transcriptSource: r?.transcript?.source || null,
        chars: text.length,
        archive,
        injectionHint,
        readStrategy: buildReadStrategy(text.length, settings, digestInfo, injectionHint),
      };
    } catch (standaloneErr) {
      // Optional local bridge fallback when BILI_COOKIE is not configured in standalone .env
      if (bridgeUrl && !config.biliCookie && opts.disableBridgeFallback !== true) {
        try {
          const res = await fetch(`${bridgeUrl.replace(/\/+$/, "")}/understand`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              source: target,
              needsVisual: opts.needsVisual === true,
              forceAsr: opts.forceAsr === true,
              skipBiliMatch: opts.skipBiliMatch === true,
            }),
            signal: AbortSignal.timeout(120_000),
          });
          const data = await res.json();
          if (data?.ok) {
            const archive = findArchiveForUrl(data?.meta?.sourceUrl || target, data?.meta?.title || "");
            const settings = loadUserSettings(dataRoot);
            const digestInfo = archive?.id ? loadDigest(textlibRoot, archive.id) : null;
            const shown = archive?.id ? engine.textlib.show(archive.id) : null;
            const injectionHint = shown ? scanInjection(shown.text) : { flagged: false, lines: [], hiddenPayload: false };
            return {
              ok: true,
              via: "local-bridge-fallback",
              meta: data.meta || null,
              route: data.route || "none",
              transcriptSource: data.transcriptSource || null,
              chars: data.chars || 0,
              archive,
              injectionHint,
              readStrategy: buildReadStrategy(Number(data.chars || 0), settings, digestInfo, injectionHint),
            };
          }
        } catch {
          // fall through to standalone error with clear hint
        }
      }
      const hint = !config.biliCookie
        ? "（提示：B 站 AI 字幕需登录态，请在插件「设置」中扫码登录 B 站或在 .env 配置 BILI_COOKIE）"
        : "";
      throw new Error(`${standaloneErr?.message || "视频理解失败"}${hint}`);
    }
  }

  function status() {
    const saved = loadSavedBiliSession(sessionPath);
    const settings = loadUserSettings(dataRoot);
    return {
      standalone: true,
      hasBiliCookie: Boolean(config.biliCookie),
      biliAccount: saved ? { mid: saved.mid, uname: saved.uname, updatedAt: saved.updatedAt } : null,
      ffmpeg: ffmpegBin || null,
      ytDlp: ytDlpBin || null,
      asr: asrService.status(),
      readerClis: detectReaderClis(),
      textlibRoot,
      dataRoot,
      bridgeFallbackUrl: bridgeUrl || null,
      settings: toPublicSettings(settings),
      engine: engine.status(),
    };
  }

  return {
    ctx,
    engine,
    asr: asrService,
    textlib: engine.textlib,
    dataRoot,
    textlibRoot,
    sessionPath,
    invalidateProbes: () => {
      invalidateProbeCache();
      asrService.invalidate?.();
    },
    getSettings: () => toPublicSettings(loadUserSettings(dataRoot)),
    updateSettings: (patch) => toPublicSettings(saveUserSettings(dataRoot, patch)),
    getDigest: (id) => loadDigest(textlibRoot, id),
    saveDigest: (id, content) => saveDigest(textlibRoot, id, content),
    distill,
    listReaderModels: (opts = {}) => {
      const st = loadUserSettings(dataRoot);
      const patch = opts.settingsPatch || {};
      const nextBase = patch.readerApiBase !== undefined ? patch.readerApiBase : st.readerApiBase;
      const slotKey = st.readerApiKeys?.[resolveReaderKeySlot(nextBase)] || "";
      const merged = {
        ...st,
        ...patch,
        readerApiKey: patch.readerApiKey || slotKey || (nextBase === st.readerApiBase ? st.readerApiKey : ""),
      };
      return listReaderModels({ mode: opts.mode, settings: merged });
    },
    listAsrModels: (opts = {}) => {
      const st = loadUserSettings(dataRoot);
      const nextProvider = opts.asrProvider || st.asrProvider || "";
      const nextBase = opts.asrApiBase !== undefined ? opts.asrApiBase : st.asrApiBase || "";
      const slotKey = st.asrApiKeys?.[resolveAsrKeySlot(nextBase, nextProvider)] || "";
      return listAsrModels({
        provider: nextProvider,
        apiBase: nextBase,
        apiKey: opts.asrApiKey || slotKey || (nextBase === st.asrApiBase ? st.asrApiKey : "") || "",
      });
    },
    cleanMarkdown: (raw, sourceType, opts) => cleanTranscriptMarkdown(raw, sourceType, opts),
    dedupe: () => dedupeTextlib(engine.textlib),
    understand,
    status,
  };
}
