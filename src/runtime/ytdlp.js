import dns from "node:dns/promises";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { assertPublicUrl, isPrivateIp } from "../core/net.js";
import { ASR_OVERLAP_SECONDS, dedupeAsrOverlap, inferAsrLanguage, planAsrSegments } from "./asr.js";
import { findBinaryInPath, probeCached } from "./probe.js";

const execFileAsync = promisify(execFile);

export function detectYtDlp(explicitPath = "") {
  return probeCached(`ytdlp:${explicitPath}:${process.env.YTDLP_PATH || ""}`, () => {
    const extraPaths = [
      explicitPath,
      process.env.YTDLP_PATH || "",
      "/opt/homebrew/bin/yt-dlp",
      "/usr/local/bin/yt-dlp",
      "/usr/bin/yt-dlp",
      path.join(os.homedir(), ".local", "bin", "yt-dlp"),
      path.join(os.homedir(), "AppData", "Local", "Programs", "Python", "Python313", "Scripts", "yt-dlp.exe"),
      path.join(os.homedir(), "AppData", "Local", "Programs", "Python", "Python312", "Scripts", "yt-dlp.exe"),
      path.join(os.homedir(), "AppData", "Local", "Programs", "Python", "Python311", "Scripts", "yt-dlp.exe"),
    ].filter(Boolean);
    return findBinaryInPath("yt-dlp", { extraPaths });
  });
}

export function extractHttpUrl(source) {
  const s = String(source || "").trim();
  const m = s.match(/https?:\/\/[^\s，,；;。、"'）)]+/i);
  return m ? m[0] : "";
}

export function isBiliOrDouyinSource(source) {
  const s = String(source || "").trim();
  if (!s) return false;
  if (/^BV[0-9A-Za-z]{10}\b/i.test(s) || /^av\d+\b/i.test(s)) return true;
  if (/(?:bilibili\.com|b23\.tv|bili2233\.cn|douyin\.com|iesdouyin\.com)/i.test(s)) return true;
  return false;
}

export function detectGenericPlatform(url) {
  try {
    const host = new URL(url).hostname.toLowerCase().replace(/^www\./, "");
    if (host === "youtu.be" || host === "youtube.com" || host.endsWith(".youtube.com")) return "youtube";
    if (host === "x.com" || host === "twitter.com" || host.endsWith(".twitter.com") || host.endsWith(".x.com")) return "x";
    if (host === "tiktok.com" || host.endsWith(".tiktok.com")) return "tiktok";
    if (host === "vimeo.com" || host.endsWith(".vimeo.com")) return "vimeo";
    if (host === "twitch.tv" || host.endsWith(".twitch.tv")) return "twitch";
    if (host === "xiaohongshu.com" || host.endsWith(".xiaohongshu.com") || host === "xhslink.com") return "xiaohongshu";
    if (host === "weibo.com" || host === "weibo.cn" || host.endsWith(".weibo.com")) return "weibo";
    if (host === "instagram.com" || host.endsWith(".instagram.com")) return "instagram";
    return "webvideo";
  } catch {
    return "webvideo";
  }
}

function formatStamp(sec) {
  const total = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n) => String(n).padStart(2, "0");
  return h > 0 ? `${pad(h)}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

function parseTimecodeToSec(tc) {
  const cleaned = String(tc || "").trim().replace(",", ".");
  const parts = cleaned.split(":").map((p) => Number(p));
  if (parts.some((n) => !Number.isFinite(n))) return 0;
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return parts[0] || 0;
}

/**
 * 解析 WebVTT / SRT 字幕为带 [mm:ss] 时间戳的干净文本，并自动消除 YouTube 滚动自动字幕的重复行。
 */
export function parseSubtitleToTimestamped(rawSub) {
  const text = String(rawSub || "").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const blocks = text.split(/\n{2,}/);
  const out = [];
  let prevLine = "";

  for (const block of blocks) {
    const lines = block
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    if (!lines.length) continue;
    if (/^(?:WEBVTT|NOTE|STYLE|REGION|Kind:|Language:)/i.test(lines[0])) continue;

    let timeIdx = lines.findIndex((l) => l.includes("-->"));
    if (timeIdx < 0) continue;

    const startTc = lines[timeIdx].split("-->")[0].trim();
    const sec = parseTimecodeToSec(startTc);
    const stamp = formatStamp(sec);

    const contentLines = lines
      .slice(timeIdx + 1)
      .map((l) =>
        l
          .replace(/<\d{2}:\d{2}:\d{2}\.\d{3}>/g, "")
          .replace(/<\/?[^>]+>/g, "")
          .replace(/&nbsp;/gi, " ")
          .replace(/&amp;/gi, "&")
          .replace(/&lt;/gi, "<")
          .replace(/&gt;/gi, ">")
          .replace(/&#39;/g, "'")
          .replace(/&quot;/g, '"')
          .replace(/\s+/g, " ")
          .trim()
      )
      .filter(Boolean);

    if (!contentLines.length) continue;

    for (const cl of contentLines) {
      if (cl === prevLine) continue;
      // YouTube rolling auto-captions often repeat the previous line as prefix of the next cue
      if (prevLine && cl.startsWith(prevLine) && cl.length > prevLine.length) {
        const delta = cl.slice(prevLine.length).trim();
        if (delta) {
          out.push(`[${stamp}] ${delta}`);
          prevLine = cl;
        }
        continue;
      }
      out.push(`[${stamp}] ${cl}`);
      prevLine = cl;
    }
  }

  return out.join("\n").trim();
}

const LANG_PRIORITY = ["zh-Hans", "zh-CN", "zh-Hant", "zh-TW", "zh", "en", "en-US", "en-GB", "en-orig"];

export function pickSubtitleLang(info) {
  const sources = [
    { kind: "manual", map: info?.subtitles },
    { kind: "auto", map: info?.automatic_captions },
  ];
  for (const { kind, map } of sources) {
    if (!map || typeof map !== "object") continue;
    const keys = Object.keys(map).filter((k) => k !== "live_chat" && Array.isArray(map[k]) && map[k].length > 0);
    if (!keys.length) continue;
    for (const pref of LANG_PRIORITY) {
      const hit = keys.find((k) => k.toLowerCase() === pref.toLowerCase());
      if (hit) return { lang: hit, kind };
    }
    const zhPrefix = keys.find((k) => /^zh[-_]/i.test(k));
    if (zhPrefix) return { lang: zhPrefix, kind };
    const enPrefix = keys.find((k) => /^en[-_]/i.test(k));
    if (enPrefix) return { lang: enPrefix, kind };
    return { lang: keys[0], kind };
  }
  return null;
}

function isClashFakeIp(ip) {
  const s = String(ip || "").replace(/^::ffff:/i, "");
  const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(s);
  if (!m) return false;
  const a = Number(m[1]);
  const b = Number(m[2]);
  return a === 198 && (b === 18 || b === 19);
}

export async function assertSafePublicHttpUrl(rawUrl) {
  let u;
  try {
    u = new URL(rawUrl);
  } catch {
    throw new Error("无效的视频链接：URL 格式错误");
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new Error("无效的视频链接：仅支持 http/https 网络地址");
  }
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (
    !host ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host === "metadata.google.internal"
  ) {
    throw new Error(`为防止内网 SSRF，已拒绝访问本地或内网地址：${host || u.hostname}`);
  }
  if (net.isIP(host) && isPrivateIp(host)) {
    throw new Error(`为防止内网 SSRF，已拒绝访问私有 IP 地址：${host}`);
  }
  const hasProxy = Boolean(process.env.HTTPS_PROXY || process.env.HTTP_PROXY || process.env.https_proxy || process.env.http_proxy);
  if (!hasProxy) {
    await assertPublicUrl(u.toString());
  } else if (!net.isIP(host)) {
    // Under proxy (e.g. Clash Fake-IP 198.18.0.0/15), still resolve DNS to block private/loopback rebinding like localtest.me -> 127.0.0.1
    try {
      const records = await dns.lookup(host, { all: true, verbatim: true });
      for (const rec of records || []) {
        const ip = rec?.address || "";
        if (ip && isPrivateIp(ip) && !isClashFakeIp(ip)) {
          throw new Error(`为防止内网 SSRF，域名 ${host} 解析到了私有/环回地址：${ip}`);
        }
      }
    } catch (e) {
      if (/SSRF/.test(e?.message || "")) throw e;
      // If local DNS cannot resolve an external host that only the proxy can reach, allow proxy to handle it
    }
  }
  return u.toString();
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/**
 * 拉起 yt-dlp 前，用受控 HTTP 请求预解析重定向链并逐跳校验内网/环回/云元数据地址。
 * 阻断「公网链接 -> 私网 / 169.254.169.254 / localhost」的盲 SSRF 跳转。
 * 平台若拒绝通用客户端请求（超时/4xx/连接失败），按「尽力而为」回退到最后一个已校验 URL，不阻断正常抓取。
 */
export async function resolveSafeRedirectChain(rawUrl, opts = {}) {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const maxHops = Number.isInteger(opts.maxHops) && opts.maxHops > 0 ? opts.maxHops : 5;
  const timeoutMs = Number(opts.timeoutMs) || 15000;
  let current = String(rawUrl);

  for (let hop = 0; hop <= maxHops; hop++) {
    await assertSafePublicHttpUrl(current);
    const signal = AbortSignal.timeout(timeoutMs);
    let resp;
    try {
      resp = await fetchImpl(current, {
        method: "GET",
        redirect: "manual",
        signal,
        headers: {
          "user-agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
          ...(opts.headers || {}),
        },
      });
    } catch {
      await resp?.body?.cancel?.();
      return current;
    }
    if (REDIRECT_STATUSES.has(resp.status)) {
      const location = resp.headers.get("location");
      if (location) {
        await resp.body?.cancel?.();
        current = new URL(location, current).href;
        continue;
      }
    }
    await resp.body?.cancel?.();
    return current;
  }
  throw new Error("外链重定向次数过多，已拒绝继续跟随");
}

export async function fetchViaYtDlp(rawSource, opts = {}) {
  const url = extractHttpUrl(rawSource);
  if (!url || !/^https?:\/\//i.test(url)) {
    throw new Error("无效的视频链接：仅支持 http/https 网络地址");
  }
  await assertSafePublicHttpUrl(url);
  // 直连环境（无代理）下，在拉起独立进程前预解析重定向链，逐跳拦截内网/环回/云元数据地址。
  // 有代理时，直连预解析既不反映 yt-dlp 的代理出口路径，也可能因直连被墙而拖慢抓取，故跳过。
  const hasProxy = Boolean(
    process.env.HTTPS_PROXY || process.env.HTTP_PROXY || process.env.https_proxy || process.env.http_proxy
  );
  if (!hasProxy) {
    await resolveSafeRedirectChain(url, { fetchImpl: opts.fetchImpl, timeoutMs: opts.redirectTimeoutMs ?? 15000 });
  }
  const ytDlpBin = detectYtDlp(opts.ytDlpPath || "");
  if (!ytDlpBin) {
    throw new Error("未检测到 yt-dlp（请安装 yt-dlp 或设置 YTDLP_PATH 以支持 YouTube/X/TikTok 等全球平台）");
  }

  const execOpts = {
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    timeout: opts.timeoutMs || 180_000,
    windowsHide: true,
    env: { ...process.env },
  };

  const emitProgress = (stage, percent, detail = "") => {
    try {
      opts.onProgress?.({ stage, percent, detail });
    } catch {
      // ignore
    }
  };

  // Step 1: Fetch metadata JSON
  emitProgress("metadata", 12, "正在获取视频信息…");
  const { stdout: jsonOut } = await execFileAsync(
    ytDlpBin,
    ["--dump-single-json", "--no-playlist", "--skip-download", "--no-warnings", "--", url],
    execOpts
  );
  const info = JSON.parse(String(jsonOut || "{}").trim());
  const rawWebpageUrl = String(info.webpage_url || "").trim();
  let canonicalUrl = url;
  if (/^https?:\/\//i.test(rawWebpageUrl)) {
    // 若 yt-dlp 最终落点在 http(s) 内网地址上，说明其跟随了预解析阶段未见到的跳转，直接拒绝。
    canonicalUrl = await assertSafePublicHttpUrl(rawWebpageUrl);
  }
  const platform = detectGenericPlatform(canonicalUrl);
  const title = String(info.title || info.fulltitle || url).trim().slice(0, 140);
  const author = String(info.uploader || info.channel || info.creator || "").trim().slice(0, 80);
  const durationSec = Number(info.duration) || 0;
  const desc = String(info.description || "").trim().slice(0, 4000);

  const meta = {
    title,
    author,
    platform,
    sourceUrl: canonicalUrl,
    durationSec,
    desc,
  };

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vu-ytdlp-"));
  try {
    const subPick = !opts.forceAsr ? pickSubtitleLang(info) : null;

    // Step 2: Try platform subtitles first (0 video download, 0 ASR cost)
    if (subPick && /^[A-Za-z0-9][A-Za-z0-9._-]{0,23}$/.test(subPick.lang)) {
      emitProgress("subtitle", 30, `正在拉取平台字幕（${subPick.lang}）…`);
      const subArgs = [
        "--no-playlist",
        "--skip-download",
        "--no-warnings",
        subPick.kind === "manual" ? "--write-subs" : "--write-auto-subs",
        "--sub-langs",
        subPick.lang,
        "--sub-format",
        "vtt/srt/best",
        "-o",
        path.join(tmpDir, "sub.%(ext)s"),
        "--",
        canonicalUrl,
      ];
      try {
        await execFileAsync(ytDlpBin, subArgs, execOpts);
        const subFile = fs
          .readdirSync(tmpDir)
          .find((f) => /\.(vtt|srt)$/i.test(f));
        if (subFile) {
          const rawSub = fs.readFileSync(path.join(tmpDir, subFile), "utf8");
          const parsed = parseSubtitleToTimestamped(rawSub);
          if (parsed && parsed.length >= 20) {
            return {
              meta,
              route: "subtitle",
              transcriptSource: `yt-dlp:${subPick.kind}:${subPick.lang}`,
              text: parsed,
              language: subPick.lang,
              limitations: subPick.kind === "auto" ? ["字幕由平台自动生成，可能存在少量识别误差"] : [],
            };
          }
        }
      } catch (e) {
        opts.log?.(`[yt-dlp] subtitle fetch failed, falling back to audio ASR: ${e?.message || e}`);
      }
    }

    // Step 3: Extract audio track and run dual-mode ASR (16kHz mono WAV chunks via ffmpeg)
    if (opts.asrService && typeof opts.asrService.recognize === "function" && opts.ffmpegService) {
      emitProgress("download", 38, "正在提取音轨…");
      const audioArgs = [
        "--no-playlist",
        "--no-warnings",
        "-x",
        "--audio-format",
        "wav",
        "--audio-quality",
        "0",
        "-o",
        path.join(tmpDir, "audio.%(ext)s"),
      ];
      if (opts.ffmpegBin) {
        audioArgs.push("--ffmpeg-location", path.dirname(opts.ffmpegBin));
      }
      audioArgs.push("--", canonicalUrl);
      await execFileAsync(ytDlpBin, audioArgs, { ...execOpts, timeout: 240_000 });

      const audioFile = fs
        .readdirSync(tmpDir)
        .find((f) => /\.(wav|mp3|m4a|opus|webm|ogg)$/i.test(f));
      if (audioFile) {
        const audioPath = path.join(tmpDir, audioFile);
        const chunkSec = Math.max(30, Number(opts.asrChunkSeconds) || 120);
        const maxSec = Math.max(chunkSec, Number(opts.maxAsrSeconds) || 3600);
        const targetSec = durationSec > 0 ? Math.min(durationSec, maxSec) : maxSec;
        const segments = planAsrSegments(targetSec, chunkSec, ASR_OVERLAP_SECONDS);
        const estSegs = Math.max(1, segments.length);
        const chunkDir = path.join(tmpDir, "chunks");
        fs.mkdirSync(chunkDir, { recursive: true });
        const parts = [];
        let lastEngine = "auto";
        let prevRawText = "";
        let segIdx = 0;
        const langHint = inferAsrLanguage({ platform: meta.platform, title, desc });
        for (const { start, segLen, end } of segments) {
          const outWav = path.join(chunkDir, `chunk_${String(segIdx).padStart(3, "0")}.wav`);
          const pct = Math.min(85, Math.round(48 + (segIdx / estSegs) * 37));
          emitProgress("asr", pct, `正在语音转写：第 ${segIdx + 1} / ${estSegs} 段（${formatStamp(start)}–${formatStamp(end)}）…`);
          try {
            await opts.ffmpegService.run(
              [
                "-y",
                "-ss",
                String(start),
                "-i",
                audioPath,
                "-t",
                String(segLen),
                "-vn",
                "-ac",
                "1",
                "-ar",
                "16000",
                "-c:a",
                "pcm_s16le",
                outWav,
              ],
              { timeoutMs: 120_000 }
            );
          } catch {
            if (durationSec <= 0 && segIdx > 0) break;
            throw new Error(`FFmpeg 切分第 ${segIdx + 1} 段音频失败`);
          }
          if (!fs.existsSync(outWav)) break;
          const buf = fs.readFileSync(outWav);
          if (buf.length <= 1024 && segIdx > 0) break;
          segIdx++;
          const res = await opts.asrService.recognize(buf, { filename: path.basename(outWav), language: langHint });
          if (res?.engine) lastEngine = res.engine;
          const t = String(res?.text || "").trim();
          if (t) {
            const stitched = prevRawText ? dedupeAsrOverlap(prevRawText, t) : t;
            prevRawText = t;
            if (stitched) parts.push(`[${formatStamp(start)}] ${stitched}`);
          } else {
            prevRawText = "";
          }
        }
        emitProgress("asr", 86, `语音转写完成（${segIdx} 段）`);
        const asrText = parts.join("\n").trim();
        if (asrText) {
          return {
            meta,
            route: "asr",
            transcriptSource: `yt-dlp:asr:${lastEngine}`,
            text: asrText,
            language: langHint === "auto" ? null : langHint,
            limitations: ["正文由音频语音识别（ASR）生成，专有名词可能存在少量同音误差"],
          };
        }
      }
    }

    // Step 4: Metadata + description fallback
    if (desc) {
      return {
        meta,
        route: "webpage",
        transcriptSource: "yt-dlp:metadata",
        text: desc,
        language: "auto",
        limitations: ["该视频未提供可用字幕且未完成 ASR 转写，当前仅保存元数据与简介"],
      };
    }

    throw new Error("未能从该视频提取到字幕或音频转写文本");
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}
