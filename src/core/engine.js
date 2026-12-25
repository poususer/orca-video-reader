import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { inflateRawSync } from "node:zlib";
import { cacheKey } from "./cache.js";
import { assertPublicUrl, fetchGuarded } from "./net.js";
import { createTextLib } from "./textlib.js";
import { ASR_OVERLAP_SECONDS, dedupeAsrOverlap } from "../runtime/asr.js";

export const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

const DOUYIN_MOBILE_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";
const DOUYIN_REFERER = "https://www.douyin.com/";
const MEDIA_DOWNLOAD_MAX_BYTES = 512 * 1024 * 1024;
export const BILI_MATCH_THRESHOLD = 0.68;

const URL_TRACKING_PARAMS = new Set([
  "spm_id_from", "vd_source", "share_source", "share_medium", "share_plat",
  "share_tag", "unique_k", "share_session_id", "from_source", "utm_source", "utm_medium",
]);
const CONTENT_FILTER_RE =
  /content[_-]?filter|content[_-]?policy|sensitive\s+content|moderation(?![_-]?id)|content[_-]?policy\s+violation|policy\s+violation|审核|敏感|违规|内容风险/;
const BAD_REQUEST_RE =
  /(param(eter)?|field|argument)s?\s+(is\s+)?(missing|invalid)|_id\s+missing\b|invalid\s+request|bad\s+request|bad_request/i;
const SHORT_LINK_HOSTS = new Set(["b23.tv", "bili2233.cn"]);

const WEB_SITES = {
  抖音: {
    home: "https://www.douyin.com/",
    shortHosts: ["v.douyin.com", "www.iesdouyin.com", "iesdouyin.com"],
  },
  小红书: {
    home: "https://www.xiaohongshu.com/explore",
    shortHosts: ["xhslink.com", "www.xhslink.com"],
  },
};
const ORIGIN_TO_SITE = new Map();
const SHORT_HOST_TO_SITE = new Map();
for (const [site, def] of Object.entries(WEB_SITES)) {
  ORIGIN_TO_SITE.set(new URL(def.home).origin, site);
  for (const h of def.shortHosts) SHORT_HOST_TO_SITE.set(h, site);
}

export function classifyError(e) {
  const msg = String(e?.message || e || "");
  if (e && e.__classified) return e;
  const low = msg.toLowerCase();
  let kind = "unknown";
  let retryable = false;
  if (e && (e.name === "TimeoutError" || e.name === "AbortError")) {
    kind = "timeout";
    retryable = true;
  } else if (CONTENT_FILTER_RE.test(low)) {
    kind = "content-filter";
  } else if (BAD_REQUEST_RE.test(msg)) {
    kind = "bad-request";
  } else if (e?.status) {
    const s = e.status;
    if (s === 401 || s === 403) kind = "auth";
    else if (s === 404) kind = "notfound";
    else if (s === 429) {
      kind = "rate-limit";
      retryable = true;
    } else if (s >= 500) {
      kind = "server";
      retryable = true;
    } else {
      kind = "bad-request";
    }
  } else if (/fetch failed|network|ECONN|ENOTFOUND|EAI_AGAIN|socket/i.test(msg)) {
    kind = "network";
    retryable = true;
  }
  try {
    e.kind = kind;
    e.retryable = retryable;
    e.__classified = true;
  } catch {
    // ignore non-extensible error
  }
  return e;
}

function bareHost(hostname) {
  return String(hostname || "").toLowerCase().replace(/\.$/, "");
}

export function isBiliShortUrl(s) {
  try {
    const u = new URL(s);
    return (u.protocol === "http:" || u.protocol === "https:") && SHORT_LINK_HOSTS.has(bareHost(u.hostname));
  } catch {
    return false;
  }
}

function isBiliHost(hostname) {
  const host = bareHost(hostname);
  return host === "bilibili.com" || host.endsWith(".bilibili.com");
}

export function findVideoId(s) {
  const bv = s.match(/\b(BV[0-9A-Za-z]{10})\b/)?.[1];
  if (bv) return { bvid: bv };
  const av = s.match(/\bav(\d+)\b/i)?.[1];
  if (av) return { aid: Number(av) };
  return null;
}

function urlPartP(s) {
  try {
    return Number(new URL(s).searchParams.get("p")) || 1;
  } catch {
    return 1;
  }
}

function clipText(s, max) {
  const str = String(s || "");
  return str.length > max ? `${str.slice(0, max).trimEnd()}…` : str;
}

function shortHash(s) {
  return createHash("sha256").update(String(s || "")).digest("hex").slice(0, 16);
}

function normalizeHttpUrl(s) {
  let u;
  try {
    u = new URL(s);
  } catch {
    throw new Error(`无效的 URL: ${s.slice(0, 80)}`);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new Error(`不支持的 URL 协议: ${u.protocol}`);
  }
  const host = bareHost(u.hostname);
  if (SHORT_LINK_HOSTS.has(host)) return { kind: "bilibili-short", url: s, raw: s };
  if (isBiliHost(host)) {
    const vid = findVideoId(s);
    if (vid?.bvid) return { kind: "bilibili", bvid: vid.bvid, p: urlPartP(s), raw: s };
    if (vid?.aid) return { kind: "bilibili", aid: vid.aid, p: urlPartP(s), raw: s };
    return { kind: "bilibili-short", url: s, raw: s };
  }
  const webSite = ORIGIN_TO_SITE.get(u.origin);
  if (webSite) return { kind: "webpage", site: webSite, url: s, short: false, raw: s };
  const shortSite = SHORT_HOST_TO_SITE.get(host);
  if (shortSite) return { kind: "webpage", site: shortSite, url: s, short: true, raw: s };
  return { kind: "url", url: s, raw: s };
}

function normalizePathInput(p) {
  return { kind: "local", path: isAbsolute(p) ? p : join(process.cwd(), p), raw: p };
}

export function normalizeInput(raw) {
  if (raw && typeof raw === "object") {
    const p = raw.path || raw.file || raw.localPath;
    if (p) return normalizePathInput(String(p));
    const u = raw.url || raw.src;
    if (u) return normalizeHttpUrl(String(u).trim());
    throw new Error("input 对象需要 path 或 url 之一");
  }
  const s = String(raw || "").trim();
  if (!s) throw new Error("input 不能为空");
  if (/^(?:b23\.tv|bili2233\.cn)\//i.test(s)) return normalizeHttpUrl("https://" + s);
  if (/^https?:\/\//i.test(s)) return normalizeHttpUrl(s);
  if (/^(?:www\.|m\.)?bilibili\.com\//i.test(s)) return normalizeHttpUrl("https://" + s);
  const bare = s.match(/^((?:[a-z0-9-]+\.)+[a-z]{2,})(?::\d+)?\//i)?.[1];
  if (bare) {
    const h = bareHost(bare);
    if (SHORT_HOST_TO_SITE.has(h)) return normalizeHttpUrl("https://" + s);
    for (const origin of ORIGIN_TO_SITE.keys()) {
      if (bareHost(new URL(origin).hostname) === h) return normalizeHttpUrl("https://" + s);
    }
  }
  const vid = findVideoId(s);
  if (vid?.bvid) return { kind: "bilibili", bvid: vid.bvid, p: urlPartP(s), raw: s };
  if (vid?.aid) return { kind: "bilibili", aid: vid.aid, p: urlPartP(s), raw: s };
  if (/^[a-zA-Z]:[\\/]/.test(s) || s.startsWith("\\\\") || isAbsolute(s) || existsSync(s)) {
    return normalizePathInput(s);
  }
  const embedded =
    s.match(/https?:\/\/[^\s，,；;。、"'）)]+/i)?.[0] ||
    s.match(/(?:v\.douyin\.com|www\.douyin\.com|www\.iesdouyin\.com|b23\.tv|xhslink\.com)\/[^\s，,；;。、"'）)]+/i)?.[0];
  if (embedded) {
    try {
      const n = normalizeHttpUrl(/^https?:\/\//i.test(embedded) ? embedded : "https://" + embedded);
      return { ...n, raw: s, query: s };
    } catch {
      // fall through
    }
  }
  if (s.length >= 2 && s.length <= 300) return { kind: "query", text: s, raw: s };
  throw new Error(`无法识别的输入: ${s.slice(0, 80)}`);
}

export function webDetailUrl(site, rawUrl) {
  const def = WEB_SITES[site];
  if (!def) return null;
  const origin = new URL(def.home).origin;
  let u;
  try {
    u = new URL(rawUrl);
  } catch {
    return null;
  }
  if (site === "抖音") {
    const m =
      String(u.pathname).match(/\/(?:video|note|slides|share\/video|share\/note)\/(\d+)/) ||
      String(u.search).match(/(?:modal_id|aweme_id|itemId)=(\d+)/);
    if (!m) return null;
    const isNote = /\/note\/|\/share\/note\/|\/slides\//.test(u.pathname) || /note|slides/i.test(u.search);
    return `${origin}/${isNote ? "note" : "video"}/${m[1]}`;
  }
  if (site === "小红书") {
    const m =
      String(u.pathname).match(/\/(?:explore|discovery\/item)\/([a-z0-9]+)/i) ||
      String(u.search).match(/(?:xhs|note_id)=([a-z0-9]+)/i);
    return m ? `${origin}/explore/${m[1]}` : null;
  }
  return null;
}

export function parseDouyinShareHtml(html) {
  const m = String(html || "").match(/window\._ROUTER_DATA\s*=\s*(\{[\s\S]*?\})\s*<\/script>/);
  if (!m) return null;
  let data;
  try {
    data = JSON.parse(m[1]);
  } catch {
    return null;
  }
  const loader = data?.loaderData;
  if (!loader || typeof loader !== "object") return null;
  for (const [key, page] of Object.entries(loader)) {
    const list = page?.videoInfoRes?.item_list;
    if (Array.isArray(list) && list.length && list[0]) {
      return { kind: /^note/i.test(key) ? "note" : "video", item: list[0] };
    }
  }
  return null;
}

function douyinIdFromCanonical(canonical) {
  const m = String(canonical || "").match(/douyin\.com\/(video|note)\/(\d+)/);
  return m ? { id: m[2], kind: m[1] === "note" ? "note" : "video" } : null;
}

export function normalizeDouyinItem(raw, kind) {
  const desc = String(raw?.desc || "").trim();
  const author = String(raw?.author?.nickname || raw?.author?.unique_id || "").trim();
  const playUrls = [];
  if (Array.isArray(raw?.video?.play_addr?.url_list)) {
    for (const u of raw.video.play_addr.url_list) {
      if (typeof u !== "string" || !/^https?:\/\//i.test(u)) continue;
      const clean = u.replace(/\/playwm\//, "/play/");
      if (!playUrls.includes(clean)) playUrls.push(clean);
      if (clean !== u && !playUrls.includes(u)) playUrls.push(u);
    }
  }
  const imageUrls = [];
  const imgs = Array.isArray(raw?.images)
    ? raw.images
    : Array.isArray(raw?.image_infos?.images)
      ? raw.image_infos.images
      : Array.isArray(raw?.image_infos)
        ? raw.image_infos
        : [];
  for (const img of imgs) {
    const u = (img?.url_list || img?.download_url_list)?.[0];
    if (typeof u === "string" && /^https?:\/\//i.test(u) && !imageUrls.includes(u)) imageUrls.push(u);
  }
  const durMs = Number(raw?.video?.duration);
  const durationSec = Number.isFinite(durMs) && durMs > 0 ? Math.round(durMs / 100) / 10 : null;
  const id = String(raw?.aweme_id || raw?.group_id_str || "").trim();
  const title = desc.split(/\n/)[0].trim().slice(0, 140) || (kind === "note" ? "抖音图文" : "抖音视频");
  return {
    id,
    kind,
    title,
    desc,
    author,
    durationSec,
    playUrls,
    imageUrls,
    sourceUrl: id ? `https://www.douyin.com/${kind}/${id}` : "",
  };
}

export async function fetchDouyinShare(canonicalUrl, options = {}) {
  const parsed = douyinIdFromCanonical(canonicalUrl);
  if (!parsed) return null;
  const shareUrl = `https://www.iesdouyin.com/share/${parsed.kind}/${parsed.id}/`;
  const res = await fetchGuarded(shareUrl, {
    fetchImpl: options.fetchImpl,
    timeoutMs: options.timeoutMs ?? 15e3,
    signal: options.signal,
    headers: { "User-Agent": DOUYIN_MOBILE_UA, Accept: "text/html,application/xhtml+xml" },
  });
  if (!res.ok) {
    try {
      await res.body?.cancel();
    } catch {
      // ignore
    }
    return null;
  }
  const parsedHtml = parseDouyinShareHtml(await res.text());
  if (!parsedHtml) return null;
  const rawItem = normalizeDouyinItem(parsedHtml.item, parsedHtml.kind);
  const kind =
    parsed.kind === "note" || parsedHtml.kind === "note"
      ? "note"
      : rawItem.imageUrls.length > 0 && rawItem.playUrls.length === 0
        ? "note"
        : "video";
  const item = rawItem.kind === kind ? rawItem : { ...rawItem, kind };
  if (!item.id) item.id = parsed.id;
  if (!item.sourceUrl) item.sourceUrl = `https://www.douyin.com/${kind}/${parsed.id}`;
  return item;
}

function stripHtml(s) {
  return String(s ?? "")
    .replace(/<[^>]*>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function normalizeMatchText(s) {
  return stripHtml(s)
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/[#＃][^\s#＃]+/g, " ")
    .replace(/[^\p{L}\p{N}]+/gu, "");
}

function bigrams(s) {
  const out = new Map();
  for (let i = 0; i < s.length - 1; i++) {
    const g = s.slice(i, i + 2);
    out.set(g, (out.get(g) || 0) + 1);
  }
  return out;
}

export function textSimilarity(a, b) {
  const x = normalizeMatchText(a);
  const y = normalizeMatchText(b);
  if (!x || !y) return 0;
  if (x === y) return 1;
  const shorter = x.length <= y.length ? x : y;
  const longer = x.length <= y.length ? y : x;
  if (shorter.length < 2) return 0;
  if (longer.includes(shorter)) return Math.max(0.7, shorter.length / longer.length);
  const bx = bigrams(x);
  const by = bigrams(y);
  let inter = 0;
  let total = 0;
  for (const [g, n] of bx) {
    total += n;
    inter += Math.min(n, by.get(g) || 0);
  }
  for (const [, n] of by) total += n;
  return total ? (2 * inter) / total : 0;
}

export function parseDurationText(v) {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  const s = String(v ?? "").trim();
  if (!s) return null;
  if (/^\d+$/.test(s)) return Number(s);
  const parts = s.split(":").map(Number);
  if (parts.some((n) => !Number.isFinite(n))) return null;
  return parts.reduce((acc, n) => acc * 60 + n, 0);
}

export function scoreBiliCandidate(douyin, cand) {
  const titleSim = textSimilarity(douyin.title || "", stripHtml(cand?.title));
  const descSim = douyin.desc ? textSimilarity(douyin.desc, cand?.description || "") : 0;
  let score = Math.max(titleSim, titleSim * 0.75 + descSim * 0.25);
  const dDur = Number(douyin.durationSec) || 0;
  const cDur = parseDurationText(cand?.duration) || 0;
  if (dDur > 0 && cDur > 0) {
    const diff = Math.abs(dDur - cDur);
    if (diff <= 3) score += 0.08;
    else if (diff <= Math.max(8, dDur * 0.08)) score += 0.03;
    else if (diff > Math.max(30, dDur * 0.4)) score -= 0.15;
  }
  const da = normalizeMatchText(douyin.author);
  const ca = normalizeMatchText(cand?.author);
  if (da && ca && (da.includes(ca) || ca.includes(da))) score += 0.12;
  return {
    score: Math.min(1, Math.round(score * 1e3) / 1e3),
    titleSim: Math.round(titleSim * 1e3) / 1e3,
  };
}

export async function findBilibiliMatch(item, options = {}) {
  const keyword = String(item.title || item.desc || "").replace(/\s+/g, " ").trim().slice(0, 48);
  if (!keyword) return null;
  const cookies = [];
  if (options.cookie?.trim()) cookies.push(options.cookie.trim());
  try {
    const spi = await biliJson("/x/frontend/finger/spi", {}, "", { fetchImpl: options.fetchImpl });
    const parts = [];
    if (spi?.b_3) parts.push(`buvid3=${spi.b_3}`);
    if (spi?.b_4) parts.push(`buvid4=${spi.b_4}`);
    if (parts.length) cookies.push(parts.join("; "));
  } catch {
    // ignore
  }
  let data = null;
  for (const ck of cookies.length ? cookies : [""]) {
    try {
      data = await biliJson("/x/web-interface/search/type", { search_type: "video", keyword, page: 1 }, ck, {
        fetchImpl: options.fetchImpl,
      });
      if (data) break;
    } catch {
      // try next cookie
    }
  }
  if (!data) return null;
  let best = null;
  for (const cand of Array.isArray(data?.result) ? data.result : []) {
    if (!cand?.bvid) continue;
    const s = scoreBiliCandidate(item, cand);
    if (!best || s.score > best.score) best = { ...s, cand };
  }
  if (!best || best.score < BILI_MATCH_THRESHOLD || best.titleSim < 0.5) return null;
  return {
    bvid: String(best.cand.bvid),
    title: stripHtml(best.cand.title),
    author: String(best.cand.author || ""),
    score: best.score,
    titleSim: best.titleSim,
    keyword,
  };
}

export function resultCacheKey(identity, cfg = {}, options = {}) {
  return cacheKey([
    identity,
    {
      al: cfg.asrLanguage || "",
      olv: options.language || "",
      psub: options.forceAsr === true ? false : options.preferSubtitle ?? cfg.preferSubtitle,
      pasr: options.forceAsr === true ? true : options.preferAsr ?? cfg.preferAsr,
      fasr: options.forceAsr === true,
      sbm: options.skipBiliMatch === true,
      mas: cfg.maxAsrSeconds || 3600,
      acs: cfg.asrChunkSeconds || 120,
      dmb: options.skipBiliMatch === true ? false : cfg.douyinMatchBilibili !== false,
      fcm: options.fetchComments ?? cfg.fetchComments === true,
      fdm: options.fetchDanmaku ?? cfg.fetchDanmaku === true,
    },
  ]);
}

function textOf(value) {
  if (!value) return "";
  if (typeof value === "string") return value;
  try {
    return Buffer.from(value).toString("utf8");
  } catch {
    return String(value);
  }
}

function biliRequestHeaders(cookie = "") {
  const headers = { Referer: "https://www.bilibili.com/", "User-Agent": UA };
  if (cookie.trim()) headers.Cookie = cookie.trim();
  return headers;
}

function assertLocalMedia(src) {
  if (/^[a-z][a-z0-9+.-]*:/i.test(src) && !/^[a-zA-Z]:[\\/]/.test(src)) {
    throw Object.assign(new Error("FFmpeg 只读取已通过安全校验下载的本地媒体文件"), { kind: "unsafe-url" });
  }
}

export function parseProbe(stderr) {
  const m = stderr.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
  const durationSec = m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : null;
  return { durationSec, hasAudio: /Stream.*Audio:/i.test(stderr) };
}

export async function probeMedia(run, src, { timeoutMs = 3e4 } = {}) {
  assertLocalMedia(src);
  let stderr = "";
  try {
    const r = await run(["-hide_banner", "-i", src, "-t", "0", "-f", "null", "-"], { timeoutMs });
    stderr = textOf(r?.stderr);
  } catch (e) {
    stderr = textOf(e?.stderr) || String(e?.message || "");
  }
  return parseProbe(stderr);
}

export async function extractAudioWav(run, src, { timeoutMs = 3e5, maxBytes = 30 * 1024 * 1024, startSec = 0, maxSeconds = 900 } = {}) {
  assertLocalMedia(src);
  const offset = Math.max(0, Number(startSec) || 0);
  const args = [
    "-hide_banner", "-loglevel", "error", "-nostdin",
    ...(offset > 0 ? ["-ss", String(offset)] : []),
    "-i", src,
    "-t", String(Math.max(1, Number(maxSeconds) || 900)),
    "-vn", "-ac", "1", "-ar", "16000", "-f", "wav", "pipe:1",
  ];
  let r;
  try {
    r = await run(args, { timeoutMs });
  } catch (e) {
    const err = new Error(`抽音轨失败（无音轨或解码失败）: ${textOf(e?.stderr).slice(-200) || e?.message || ""}`);
    err.kind = "no-audio";
    throw classifyError(err);
  }
  const buf = Buffer.from(r?.stdout || []);
  if (buf.length < 44 || buf.length > maxBytes) {
    const err = new Error("抽音轨失败（无音轨或音频超出上限）");
    err.kind = "no-audio";
    throw classifyError(err);
  }
  return buf;
}

async function readResponseCapped(res, maxBytes) {
  const tooBig = () => {
    const err = new Error(`媒体超过下载上限 ${Math.max(1, Math.round(maxBytes / 1024 / 1024))}MB`);
    err.code = "TOO_BIG";
    return classifyError(err);
  };
  const declared = Number(res.headers.get("content-length") || 0);
  if (declared && declared > maxBytes) {
    try {
      await res.body?.cancel();
    } catch {
      // ignore
    }
    throw tooBig();
  }
  const chunks = [];
  let total = 0;
  if (res.body) {
    const reader = res.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const buf = Buffer.from(value);
        total += buf.length;
        if (total > maxBytes) {
          try {
            await reader.cancel();
          } catch {
            // ignore
          }
          throw tooBig();
        }
        chunks.push(buf);
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // ignore
      }
    }
  } else {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > maxBytes) throw tooBig();
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

export async function downloadGuardedMedia(url, dest, options = {}) {
  const maxBytes = Math.min(options.maxBytes ?? MEDIA_DOWNLOAD_MAX_BYTES, MEDIA_DOWNLOAD_MAX_BYTES);
  const res = await fetchGuarded(url, {
    timeoutMs: options.timeoutMs ?? 12e4,
    headers: options.headers,
    fetchImpl: options.fetchImpl,
  });
  if (!res.ok) {
    try {
      await res.body?.cancel();
    } catch {
      // ignore
    }
    const err = new Error(`下载媒体失败: HTTP ${res.status}`);
    err.status = res.status;
    throw classifyError(err);
  }
  const buf = await readResponseCapped(res, maxBytes);
  mkdirSync(dirname(dest), { recursive: true });
  const tmp = `${dest}.${process.pid}.${Date.now()}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, buf);
    renameSync(tmp, dest);
  } catch (e) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // ignore
    }
    throw e;
  }
  return { path: dest, bytes: buf.length, contentType: res.headers.get("content-type") || null };
}

async function biliJson(apiPath, params, cookie = "", options = {}) {
  const url = new URL("https://api.bilibili.com" + apiPath);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  const res = await fetchImpl(url, { headers: biliRequestHeaders(cookie), signal: AbortSignal.timeout(15e3) });
  if (!res.ok) {
    const err = new Error(`B站接口 HTTP ${res.status}`);
    err.status = res.status;
    throw classifyError(err);
  }
  const data = await res.json();
  if (data?.code !== 0) throw new Error(`B站接口错误 ${data?.code}: ${data?.message || ""}`);
  return data.data;
}

export async function resolveBiliShort(url, options = {}) {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 1e4;
  const maxHops = options.maxHops ?? 5;
  let current = String(url || "").trim();
  if (/^(?:b23\.tv|bili2233\.cn)\//i.test(current)) current = "https://" + current;
  for (let hop = 0; hop <= maxHops; hop++) {
    let parsed;
    try {
      parsed = new URL(current);
    } catch {
      throw new Error("短链地址无效");
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("短链只支持 http/https");
    const host = bareHost(parsed.hostname);
    if (hop === 0 && !SHORT_LINK_HOSTS.has(host) && !isBiliHost(host)) throw new Error("不是 B 站短链");
    await assertPublicUrl(current);
    let res;
    try {
      res = await fetchImpl(current, {
        redirect: "manual",
        headers: { "User-Agent": UA },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      throw new Error(`短链解析失败: ${e?.message || e}`);
    }
    const loc = res.headers.get("location");
    if (loc) {
      try {
        await res.body?.cancel();
      } catch {
        // ignore
      }
      const next = new URL(loc, current).href;
      const nextHost = bareHost(new URL(next).hostname);
      if (!SHORT_LINK_HOSTS.has(nextHost) && !isBiliHost(nextHost)) throw new Error("短链跳转到了非 B 站地址");
      if (isBiliHost(nextHost) && findVideoId(next)) return next;
      current = next;
      continue;
    }
    const finalUrl = res.url && res.url !== current ? res.url : current;
    const finalHost = bareHost(new URL(finalUrl).hostname);
    if (isBiliHost(finalHost) && findVideoId(finalUrl)) return finalUrl;
    if (hop > 0 && isBiliHost(finalHost)) return finalUrl;
    throw new Error("短链未能解析");
  }
  throw new Error("短链重定向次数太多");
}

export async function biliView({ bvid, aid }, cookie = "", options = {}) {
  const data = await biliJson("/x/web-interface/view", { bvid, aid }, cookie, options);
  return {
    bvid: String(data?.bvid || bvid || ""),
    aid: Number(data?.aid) || aid || 0,
    cid: Number(data?.cid) || 0,
    title: String(data?.title || ""),
    desc: String(data?.desc || ""),
    duration: Number(data?.duration) || 0,
    author: String(data?.owner?.name || ""),
    pages: Array.isArray(data?.pages)
      ? data.pages.map((p) => ({
          cid: Number(p?.cid) || 0,
          page: Number(p?.page) || 0,
          part: String(p?.part || ""),
          duration: Number(p?.duration) || 0,
        }))
      : [],
  };
}

const BILI_WBI_MIXIN_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35,
  27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13,
  37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4,
  22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52,
];
let biliWbiCache = null;

export function signBiliWbi(params, mixinKey) {
  const values = { ...params, wts: Math.floor(Date.now() / 1e3) };
  const encoded = Object.keys(values)
    .sort()
    .filter((k) => values[k] !== undefined && values[k] !== null && values[k] !== "")
    .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(String(values[k]).replace(/[!'()*]/g, ""))}`)
    .join("&");
  const wRid = createHash("md5").update(encoded + mixinKey).digest("hex");
  return `${encoded}&w_rid=${wRid}`;
}

export async function getBiliWbiKey(cookie = "", options = {}) {
  if (!options.fetchImpl && biliWbiCache && biliWbiCache.expires > Date.now()) {
    return biliWbiCache.value;
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  const res = await fetchImpl("https://api.bilibili.com/x/web-interface/nav", {
    headers: biliRequestHeaders(cookie),
    signal: AbortSignal.timeout(15e3),
  });
  if (!res.ok) throw new Error(`B站 WBI nav HTTP ${res.status}`);
  const body = await res.json();
  if (body?.code !== 0 && body?.code !== -101) throw new Error(`B站 WBI nav 错误 ${body?.code}`);
  const imgUrl = body?.data?.wbi_img?.img_url;
  const subUrl = body?.data?.wbi_img?.sub_url;
  if (!imgUrl || !subUrl) throw new Error("B站未返回 WBI 签名密钥");
  const stem = (u) => new URL(u).pathname.split("/").pop().split(".")[0];
  const raw = stem(imgUrl) + stem(subUrl);
  const value = BILI_WBI_MIXIN_TAB.map((i) => raw[i] || "").join("").slice(0, 32);
  if (value.length < 32) throw new Error("B站 WBI 密钥长度异常");
  if (!options.fetchImpl) biliWbiCache = { value, expires: Date.now() + 6 * 36e5 };
  return value;
}

export async function biliWbiJson(apiPath, params, cookie = "", options = {}) {
  const key = await getBiliWbiKey(cookie, options);
  const qs = signBiliWbi(params, key);
  const fetchImpl = options.fetchImpl ?? fetch;
  const res = await fetchImpl(`https://api.bilibili.com${apiPath}?${qs}`, {
    headers: biliRequestHeaders(cookie),
    signal: AbortSignal.timeout(15e3),
  });
  if (!res.ok) {
    const err = new Error(`B站接口 HTTP ${res.status}`);
    err.status = res.status;
    throw classifyError(err);
  }
  const data = await res.json();
  if (data?.code !== 0) throw new Error(`B站接口错误 ${data?.code}: ${data?.message || ""}`);
  return data.data;
}

function formatSecStamp(sec) {
  const t = Math.max(0, Math.floor(Number(sec) || 0));
  return `${String(Math.floor(t / 60)).padStart(2, "0")}:${String(t % 60).padStart(2, "0")}`;
}

function formatSubtitle(body) {
  if (!Array.isArray(body)) return "";
  return body
    .map((x) => `[${formatSecStamp(x?.from)}] ${String(x?.content || "").trim()}`)
    .filter((line) => line.length > 7)
    .join("\n")
    .slice(0, 12e4);
}

export function subtitleLastSec(body) {
  if (!Array.isArray(body) || !body.length) return null;
  let maxSec = 0;
  for (const x of body) {
    const t = Math.max(Number(x?.to) || 0, Number(x?.from) || 0);
    if (Number.isFinite(t) && t > maxSec) maxSec = t;
  }
  return maxSec > 0 ? Math.round(maxSec) : null;
}

const SUBTITLE_EN_STOP = new Set([
  "the", "and", "for", "with", "how", "you", "your", "this", "that", "from", "into",
  "are", "was", "were", "can", "will", "not", "all", "one", "two", "new", "top",
  "best", "pro", "max", "vs", "ep", "vol", "part", "2023", "2024", "2025", "2026", "2027",
]);
const SUBTITLE_ZH_NOISE_RE =
  /(?:如何|怎么|怎样|为什么|到底|竟然|居然|原来|真的|使用|用|做出|作出|打造|实现|教你|带你|一文|一步|一个|一款|一种|什么|这个|那个|这些|那些|视频|教程|分享|合集|实战|全流程|保姆级|完整版|最全|顶级|超强|深度|解析|测评|评测|盘点|总结|技巧|方法|攻略|指南|的|了|吗|呢|吧|啊|呀|和|与|及|把|被|在|是|让|给|最|超|太|很|超好用)/g;

export function extractTitleTokens(title) {
  const clean = stripHtml(title).replace(/https?:\/\/\S+/g, " ").replace(/[#＃][^\s#＃]+/g, " ").trim();
  const enSet = new Set();
  for (const m of clean.toLowerCase().matchAll(/[a-z0-9][a-z0-9._+-]{1,19}/g)) {
    const tok = m[0].replace(/^[._+-]+|[._+-]+$/g, "");
    if (tok.length >= 2 && !SUBTITLE_EN_STOP.has(tok) && !/^\d+$/.test(tok)) enSet.add(tok);
  }
  const zhSet = new Set();
  for (const m of clean.replace(SUBTITLE_ZH_NOISE_RE, " ").matchAll(/[\p{Script=Han}]{2,}/gu)) {
    const seg = m[0];
    if (seg.length <= 4) {
      zhSet.add(seg);
    } else {
      for (let i = 0; i <= seg.length - 2; i += 2) {
        const piece = seg.slice(i, i + 2);
        if (piece.length === 2) zhSet.add(piece);
      }
    }
  }
  return { en: [...enSet], zh: [...zhSet] };
}

export function validateSubtitleRelevance(sub, meta = {}) {
  const text = String(sub?.text || "").trim();
  if (!text) return { ok: false, reason: "字幕为空" };
  const durationSec = Number(meta?.durationSec) || 0;
  const lastSec = Number(sub?.lastSec) || 0;
  const coverage = durationSec >= 120 && lastSec > 0 ? lastSec / durationSec : null;
  const toks = extractTitleTokens(meta?.title || "");
  const allTokens = [...toks.en, ...toks.zh];
  if (durationSec < 120 || allTokens.length < 2) return { ok: true, coverage, hitRatio: null };

  const lowText = text.toLowerCase();
  const enHits = toks.en.filter((t) =>
    new RegExp(`(?<![a-z0-9])${t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![a-z0-9])`, "i").test(lowText)
  ).length;
  const zhHits = toks.zh.filter((t) => lowText.includes(t)).length;
  const totalHits = enHits + zhHits;
  const hitRatio = totalHits / allTokens.length;

  if (totalHits === 0 && coverage !== null && coverage < 0.85) {
    return {
      ok: false,
      coverage,
      hitRatio,
      reason: `字幕与标题关键词 0 命中且时长覆盖仅 ${Math.round(coverage * 100)}%（${lastSec}s / ${Math.round(durationSec)}s）`,
    };
  }
  if (toks.en.length > 0 && enHits === 0 && hitRatio < 0.4 && coverage !== null && coverage < 0.7) {
    return {
      ok: false,
      coverage,
      hitRatio,
      reason: `标题核心专有词（${toks.en.join("/")}）0 命中且时长覆盖仅 ${Math.round(coverage * 100)}%（${lastSec}s / ${Math.round(durationSec)}s）`,
    };
  }
  if (durationSec >= 300 && coverage !== null && coverage < 0.25 && hitRatio < 0.5) {
    return {
      ok: false,
      coverage,
      hitRatio,
      reason: `字幕时长严重残缺（${lastSec}s / ${Math.round(durationSec)}s）且与标题相关度低`,
    };
  }
  return { ok: true, coverage, hitRatio };
}

export async function biliSubtitle({ bvid, cid }, cookie = "", options = {}) {
  let data = null;
  let api = "wbi";
  try {
    data = await biliWbiJson("/x/player/wbi/v2", { bvid, cid }, cookie, options);
  } catch {
    api = "v2";
    data = await biliJson("/x/player/v2", { bvid, cid }, cookie, options);
  }
  if (data?.cid && cid && String(data.cid) !== String(cid)) {
    return { text: "", language: null, lastSec: null, api, rejectedReason: `B站接口(${api})返回 cid=${data.cid} 与目标 cid=${cid} 不一致` };
  }
  if (data?.bvid && bvid && String(data.bvid).toLowerCase() !== String(bvid).toLowerCase()) {
    return { text: "", language: null, lastSec: null, api, rejectedReason: `B站接口(${api})返回 bvid=${data.bvid} 与目标 bvid=${bvid} 不一致` };
  }
  const list = data?.subtitle?.subtitles || [];
  if (!Array.isArray(list) || !list.length) return { text: "", language: null, lastSec: null, api };
  const picked = list.find((s) => /zh/i.test(String(s?.lan || ""))) || list[0];
  let url = String(picked?.subtitle_url || "");
  if (!url) return { text: "", language: null, lastSec: null, api };
  if (url.startsWith("//")) url = "https:" + url;
  const res = await fetchGuarded(url, { headers: biliRequestHeaders(), timeoutMs: 15e3, fetchImpl: options.fetchImpl });
  if (!res.ok) return { text: "", language: null, lastSec: null, api };
  const json = await res.json();
  return { text: formatSubtitle(json?.body), language: String(picked?.lan || "") || null, lastSec: subtitleLastSec(json?.body), api };
}

function biliCdnRank(urlStr) {
  try {
    const host = new URL(urlStr).hostname.toLowerCase();
    if (host.includes("mcdn.") || host.includes("pcdn.") || host.endsWith(".szbdyd.com") || host.endsWith(".mountaintoys.cn")) {
      return 3;
    }
    if (host.endsWith(".bilivideo.com") || host === "bilivideo.com") return 0;
    if (host.endsWith(".bilivideo.cn") || host === "bilivideo.cn") return 1;
    if (host.endsWith(".akamaized.net")) return 2;
    return 3;
  } catch {
    return 4;
  }
}

/**
 * Collects and orders candidate Bilibili DASH stream URLs so official UPOS CDNs
 * (`upos-*.bilivideo.com`) are tried before flaky PCDN edge hosts (`*.mountaintoys.cn`, `*.mcdn.bilivideo.cn`).
 */
export function orderedBiliStreamUrls(track) {
  const raw = [
    track?.baseUrl || track?.base_url || "",
    ...(Array.isArray(track?.backupUrls) ? track.backupUrls : []),
    ...(Array.isArray(track?.backupUrl) ? track.backupUrl : []),
    ...(Array.isArray(track?.backup_url) ? track.backup_url : []),
  ];
  const seen = new Set();
  const unique = [];
  for (const u of raw) {
    if (typeof u !== "string" || !/^https?:\/\//i.test(u) || seen.has(u)) continue;
    seen.add(u);
    unique.push(u);
  }
  return unique
    .map((url, idx) => ({ url, idx, rank: biliCdnRank(url) }))
    .sort((a, b) => a.rank - b.rank || a.idx - b.idx)
    .map((x) => x.url);
}

export async function biliPlayurl({ bvid, cid }, cookie = "", options = {}) {
  const data = await biliJson("/x/player/playurl", { bvid, cid, qn: 32, fnval: 16, fourk: 0 }, cookie, options);
  const backupsOf = (x) =>
    (Array.isArray(x?.backupUrl) ? x.backupUrl : Array.isArray(x?.backup_url) ? x.backup_url : []).filter(
      (u) => typeof u === "string" && /^https?:\/\//i.test(u)
    );
  const video = (data?.dash?.video || []).map((v) => ({
    baseUrl: v?.baseUrl || v?.base_url || "",
    backupUrls: backupsOf(v),
    codecs: v?.codecs || "",
    width: Number(v?.width) || 0,
    height: Number(v?.height) || 0,
    bandwidth: Number(v?.bandwidth) || 0,
  }));
  const audio = (data?.dash?.audio || []).map((a) => ({
    baseUrl: a?.baseUrl || a?.base_url || "",
    backupUrls: backupsOf(a),
    bandwidth: Number(a?.bandwidth) || 0,
  }));
  return { video, audio };
}

const DANMAKU_FILLER_RE =
  /^(?:哈哈+|呵+|嘿+|6+|233+|awsl|yyds|nb|牛逼?|太强了?|好棒啊?|好厉害|来了|前排|第一|打卡|催更|学到了|感谢分享|谢谢up|感谢up|谢谢大佬|收藏了|三连了?|已三连|支持|打卡学习|mark|码住|好耶|确实|真实|哈哈哈哈.*|讲得很好.*|赞+|.*(?:半夜|凌晨)?\d+点.*\d+人.*|\d+人正在看.*)$/i;

export async function biliComments(aid, cookie = "", options = {}) {
  if (!aid) return [];
  const data = await biliJson("/x/v2/reply", { type: 1, oid: aid, sort: 2, ps: 12, pn: 1 }, cookie, options);
  const out = [];
  const seen = new Set();
  for (const r of Array.isArray(data?.replies) ? data.replies : []) {
    const msg = String(r?.content?.message || "").replace(/\[[^\]]{1,12}\]/g, "").replace(/\s+/g, " ").trim();
    if (msg.length < 5) continue;
    const key = msg.slice(0, 60).toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ like: Number(r?.like) || 0, uname: String(r?.member?.uname || "").trim(), message: clipText(msg, 1000) });
    if (out.length >= 8) break;
  }
  return out;
}

export async function biliDanmaku(cid, cookie = "", options = {}) {
  if (!cid) return [];
  const fetchImpl = options.fetchImpl ?? fetch;
  const res = await fetchImpl(`https://api.bilibili.com/x/v1/dm/list.so?oid=${encodeURIComponent(String(cid))}`, {
    headers: biliRequestHeaders(cookie),
    signal: AbortSignal.timeout(15e3),
  });
  if (!res.ok) return [];
  const buf = Buffer.from(await res.arrayBuffer());
  let xml = buf.toString("utf8");
  if (!xml.includes("<d ")) {
    try {
      xml = inflateRawSync(buf).toString("utf8");
    } catch {
      return [];
    }
  }
  const seen = new Set();
  const list = [];
  for (const m of xml.matchAll(/<d p="([^"]+)">([^<]+)<\/d>/g)) {
    const tSec = Math.round(Number(String(m[1]).split(",")[0]) || 0);
    const text = stripHtml(m[2]).replace(/\s+/g, " ").trim();
    if (text.length < 6 || DANMAKU_FILLER_RE.test(text)) continue;
    const key = text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
    if (!key || seen.has(key)) continue;
    seen.add(key);
    list.push({ tSec, stamp: formatSecStamp(tSec), text: text.slice(0, 120) });
  }
  list.sort((a, b) => a.tSec - b.tSec);
  return list.slice(0, 25);
}

export function createEngine({ ctx, cache, fetchImpl }) {
  const s = () => ctx.config || {};
  const textlib = createTextLib({ ctx, config: () => s(), log: (m) => ctx.logger?.warn?.(m) });
  let lastError = null;
  const mediaDir = () => ctx.dataDir("media");
  const tempMediaPath = (key8, tag) => join(mediaDir(), `${key8}-${tag}-${randomBytes(6).toString("hex")}.bin`);
  const ffmpegOf = () => ctx.ffmpeg || (typeof ctx.get === "function" ? ctx.get("ffmpeg") : null);
  const cookie = () => String(s().biliCookie || "");

  function makeRunner() {
    const svc = ffmpegOf();
    if (svc && typeof svc.run === "function") {
      return { run: (args, opts) => svc.run(args, opts), available: true };
    }
    return {
      available: false,
      run: async () => {
        throw Object.assign(new Error("未找到 FFmpeg 服务"), { kind: "no-ffmpeg" });
      },
    };
  }

  async function cacheIdentity(inp) {
    if (inp.kind === "bilibili-short") return `short:${inp.url}`;
    if (inp.kind === "bilibili") return `bili:${inp.bvid || "av" + inp.aid}:p${inp.p || 1}`;
    if (inp.kind === "query") return `query:${shortHash(inp.text || inp.raw || "")}`;
    if (inp.kind === "local") {
      let extra = "";
      try {
        const st = statSync(inp.path);
        extra = `:${st.mtimeMs}:${st.size}`;
      } catch {
        // ignore
      }
      return `local:${inp.path}${extra}`;
    }
    if (inp.kind === "webpage") {
      const canonical = inp.short ? null : webDetailUrl(String(inp.site || ""), String(inp.url || ""));
      return `web:${inp.site}:${canonical || inp.url}`;
    }
    try {
      const u = new URL(inp.url);
      for (const k of [...u.searchParams.keys()]) {
        if (URL_TRACKING_PARAMS.has(k)) u.searchParams.delete(k);
      }
      u.hash = "";
      return `url:${u.origin}${u.pathname}${u.search}`;
    } catch {
      return `url:${inp.url}`;
    }
  }

  function limitsCheck(meta, inp) {
    const c = s();
    if (meta.durationSec && c.maxDurationSec > 0 && meta.durationSec > c.maxDurationSec) {
      const e = new Error(`视频时长 ${Math.round(meta.durationSec)}s 超过上限 ${c.maxDurationSec}s`);
      e.code = "TOO_LONG";
      throw classifyError(e);
    }
    let size = Number(meta.sizeBytes) > 0 ? Number(meta.sizeBytes) : null;
    if (inp.kind === "local") {
      try {
        size = statSync(inp.path).size;
      } catch (e) {
        if (e.code === "ENOENT") throw e;
      }
    }
    if (size != null) meta.sizeBytes = size;
    if (size != null && c.maxSizeMB > 0 && size > c.maxSizeMB * 1024 * 1024) {
      const e = new Error(`文件 ${(size / 1024 / 1024).toFixed(1)}MB 超过上限 ${c.maxSizeMB}MB`);
      e.code = "TOO_BIG";
      throw classifyError(e);
    }
  }

  async function runAsr(inp, meta, options, tried, chosen, tempPath) {
    const c = s();
    const emitProgress = (stage, percent, detail = "") => {
      try {
        options.onProgress?.({ stage, percent, detail });
      } catch {
        // ignore progress callback errors
      }
    };
    const ff = makeRunner();
    if (!ff.available) {
      tried.push({ route: "asr", ok: false, note: "未找到 FFmpeg 服务" });
      return null;
    }
    const asr = typeof ctx.get === "function" ? ctx.get("asr") : null;
    if (!asr || typeof asr.recognize !== "function") {
      tried.push({ route: "asr", ok: false, note: "未启用语音识别（ASR）服务" });
      return null;
    }
    const t0 = Date.now();
    const maxSeconds = Math.max(30, Math.min(7200, Number(c.maxAsrSeconds) || 3600));
    const chunkSeconds = Math.max(30, Math.min(300, Number(c.asrChunkSeconds) || 120));
    let audioSrc = "";
    try {
      if (inp.kind === "bilibili") {
        emitProgress("download", 32, "正在下载 B 站音轨…");
        const info = meta.__info;
        const play = await biliPlayurl({ bvid: info.bvid, cid: meta.__cid || info.cid }, cookie(), { fetchImpl });
        const sortedAudio = [...play.audio].sort((a, b) => (a.bandwidth || 0) - (b.bandwidth || 0));
        const seenUrls = new Set();
        const candidates = [];
        for (const track of sortedAudio) {
          for (const u of orderedBiliStreamUrls(track)) {
            if (seenUrls.has(u)) continue;
            seenUrls.add(u);
            candidates.push(u);
            if (candidates.length >= 6) break;
          }
          if (candidates.length >= 6) break;
        }
        if (!candidates.length) throw classifyError(Object.assign(new Error("playurl 没有可用音轨"), { kind: "no-audio" }));
        let dl = null;
        let lastDlErr = null;
        const reqHeaders = biliRequestHeaders(cookie());
        for (const audioUrl of candidates) {
          try {
            dl = await downloadGuardedMedia(audioUrl, tempPath("audio"), {
              headers: reqHeaders,
              maxBytes: Math.min(MEDIA_DOWNLOAD_MAX_BYTES, 200 * 1024 * 1024),
              timeoutMs: 18e4,
              fetchImpl,
            });
            break;
          } catch (e) {
            lastDlErr = e;
          }
        }
        if (!dl) throw lastDlErr || classifyError(Object.assign(new Error("B 站音频流下载失败"), { kind: "network" }));
        audioSrc = dl.path;
      } else {
        const src = inp.kind === "local" ? inp.path : meta.__localPath;
        if (!src) throw classifyError(Object.assign(new Error("远程视频尚未下载，无法转写"), { kind: "no-stream" }));
        if ((inp.kind === "local" || inp.kind === "url") && meta.hasAudio === false) {
          throw classifyError(Object.assign(new Error("该文件没有音轨"), { kind: "no-audio" }));
        }
        audioSrc = src;
      }
    } catch (e) {
      tried.push({ route: "asr", ok: false, note: e.message, ms: Date.now() - t0 });
      return null;
    }

    let totalDur = Number(meta.durationSec) || 0;
    if (!(totalDur > 0)) {
      try {
        const p = await probeMedia(ff.run, audioSrc);
        if (p.durationSec > 0) {
          totalDur = p.durationSec;
          meta.durationSec = p.durationSec;
        }
      } catch {
        // ignore
      }
    }

    const sampleTitle = `${String(meta.title || "")} ${String(meta.desc || "").slice(0, 240)}`;
    const inferredLang =
      options.language ||
      c.asrLanguage ||
      (/[\u3040-\u30ff]/.test(sampleTitle)
        ? "ja"
        : /[\uac00-\ud7af]/.test(sampleTitle)
          ? "ko"
          : /[\u4e00-\u9fff]/.test(sampleTitle) &&
              (inp.kind === "bilibili" || meta.platform === "bilibili" || meta.platform === "抖音" || meta.platform === "douyin")
            ? "zh"
            : "auto");

    const recognizeChunk = async (wavBuf) => {
      let lastErr = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        options.signal?.throwIfAborted?.();
        try {
          const r = await asr.recognize({ read: async () => wavBuf }, { language: inferredLang });
          const t = String(r?.text || "").trim();
          if (t) return { text: t, err: null };
          lastErr = new Error("语音识别返回为空");
        } catch (e) {
          lastErr = e;
        }
      }
      return { text: "", err: lastErr };
    };

    const targetSec = totalDur > 0 ? Math.min(totalDur, maxSeconds) : maxSeconds;
    if (totalDur > 0 && targetSec <= chunkSeconds) {
      emitProgress("asr", 52, `正在语音转写（约 ${Math.round(targetSec)} 秒）…`);
      let wav;
      try {
        wav = await extractAudioWav(ff.run, audioSrc, { startSec: 0, maxSeconds: Math.ceil(targetSec) });
      } catch (e) {
        tried.push({ route: "asr", ok: false, note: e.message, ms: Date.now() - t0 });
        return null;
      }
      const res = await recognizeChunk(wav);
      const ok = Boolean(res.text);
      tried.push({
        route: "asr",
        ok,
        note: ok ? undefined : res.err ? classifyError(res.err).message : "语音识别没有返回文字",
        ms: Date.now() - t0,
      });
      if (!ok) return null;
      chosen.add("asr");
      emitProgress("asr", 86, "语音转写完成");
      return { text: res.text.slice(0, 12e4), source: "asr", language: inferredLang === "auto" ? null : inferredLang };
    }

    const segTexts = [];
    let okCount = 0;
    let failCount = 0;
    let totalSegs = 0;
    let lastChunkErr = null;
    let prevRawText = "";
    const estTotalSegs = Math.max(1, Math.ceil(targetSec / chunkSeconds));
    for (let start = 0; start < targetSec; start += chunkSeconds) {
      options.signal?.throwIfAborted?.();
      const remain = Math.ceil(targetSec - start);
      if (remain < 1) break;
      const stepLen = Math.min(chunkSeconds, remain);
      const isLast = start + chunkSeconds >= targetSec;
      const segLen = isLast ? remain : Math.min(chunkSeconds + ASR_OVERLAP_SECONDS, remain);
      const segIdx = totalSegs + 1;
      const pct = Math.min(85, Math.round(45 + ((segIdx - 1) / estTotalSegs) * 40));
      emitProgress(
        "asr",
        pct,
        `正在语音转写：第 ${segIdx} / ${estTotalSegs} 段（${formatSecStamp(start)}–${formatSecStamp(start + stepLen)}）…`
      );
      let wav;
      try {
        wav = await extractAudioWav(ff.run, audioSrc, { startSec: start, maxSeconds: segLen });
      } catch (e) {
        if (totalDur <= 0 && totalSegs > 0) break;
        if (totalSegs === 0) {
          tried.push({ route: "asr", ok: false, note: e.message, ms: Date.now() - t0 });
          return null;
        }
        failCount++;
        lastChunkErr = e;
        continue;
      }
      if (wav.length <= 1024 && totalSegs > 0) break;
      totalSegs++;
      const res = await recognizeChunk(wav);
      if (res.text) {
        okCount++;
        const stitched = prevRawText ? dedupeAsrOverlap(prevRawText, res.text) : res.text;
        prevRawText = res.text;
        segTexts.push(`[${formatSecStamp(start)}] ${stitched}`);
      } else {
        failCount++;
        lastChunkErr = res.err;
        prevRawText = "";
        segTexts.push(`[${formatSecStamp(start)}] （本段语音识别失败）`);
      }
    }

    const text = okCount > 0 ? segTexts.join("\n").slice(0, 12e4) : "";
    const noteParts = [];
    if (totalSegs > 0) noteParts.push(`${okCount}/${totalSegs} 段成功`);
    if (failCount > 0) noteParts.push(`${failCount} 段失败${lastChunkErr ? `: ${classifyError(lastChunkErr).message.slice(0, 60)}` : ""}`);
    if (totalDur > maxSeconds) noteParts.push(`已达单次上限 ${maxSeconds}s`);
    const ok = Boolean(text);
    tried.push({ route: "asr", ok, note: noteParts.join("；") || "语音识别没有返回文字", ms: Date.now() - t0 });
    if (!ok) return null;
    chosen.add("asr");
    emitProgress("asr", 86, `语音转写完成（${okCount}/${totalSegs} 段）`);
    return { text, source: "asr", language: inferredLang === "auto" ? null : inferredLang };
  }

  async function resolveWebShort(inp) {
    const site = String(inp.site || "");
    let finalUrl = String(inp.url || "");
    try {
      const r = await fetchGuarded(finalUrl, { fetchImpl, timeoutMs: 15e3, headers: { "User-Agent": UA } });
      try {
        await r.body?.cancel();
      } catch {
        // ignore
      }
      if (r.url) finalUrl = r.url;
    } catch {
      // ignore
    }
    let detail = webDetailUrl(site, finalUrl) || webDetailUrl(site, String(inp.url || ""));
    if (!detail) {
      try {
        const r2 = await fetchGuarded(String(inp.url), { fetchImpl, timeoutMs: 12e3, headers: { "User-Agent": UA } });
        const html = await r2.text();
        const typed = html.match(/\/(video|note|slides)\/(\d+)/);
        const modal = typed ? null : html.match(/(?:modal_id|aweme_id)[="':]+(\d+)/);
        const origin = new URL(WEB_SITES[site].home).origin;
        if (typed) detail = webDetailUrl(site, `${origin}/${typed[1] === "video" ? "video" : "note"}/${typed[2]}`);
        else if (modal) detail = webDetailUrl(site, `${origin}/video/${modal[1]}`);
      } catch {
        // ignore
      }
    }
    if (!detail) throw new Error(`无法把${site}短链解析为详情页，请发送完整链接`);
    return detail;
  }

  async function tryMatchBilibili(candidate, tried, t0) {
    if (s().douyinMatchBilibili === false || candidate.kind === "note") return null;
    try {
      const match = await findBilibiliMatch(candidate, { fetchImpl, cookie: cookie() });
      if (match) {
        tried.push({
          route: "douyin:match-bilibili",
          ok: true,
          note: `命中 B站 ${match.bvid}（标题相似度 ${match.titleSim}，综合 ${match.score}）`,
          ms: Date.now() - t0,
        });
        return match;
      }
      tried.push({ route: "douyin:match-bilibili", ok: false, note: "未在 B 站找到匹配视频", ms: Date.now() - t0 });
    } catch (e) {
      tried.push({ route: "douyin:match-bilibili", ok: false, note: classifyError(e).message, ms: Date.now() - t0 });
    }
    return null;
  }

  async function runDouyin(inp, meta, options, tried, chosen, tempPath) {
    const c = s();
    const t0 = Date.now();
    const site = "抖音";
    let canonical = String(inp.url || "");
    try {
      canonical = inp.short ? await resolveWebShort(inp) : webDetailUrl(site, canonical) || canonical;
    } catch (e) {
      tried.push({ route: "douyin:short", ok: false, note: classifyError(e).message, ms: Date.now() - t0 });
      return null;
    }
    meta.platform = site;
    meta.sourceUrl = canonical;

    let item = null;
    const ts = Date.now();
    try {
      item = await fetchDouyinShare(canonical, { fetchImpl, signal: options.signal });
      if (!item) throw new Error("分享页没有返回作品数据（可能已删除或需要登录）");
      tried.push({ route: "douyin:share", ok: true, note: `${item.kind === "note" ? "图文" : "视频"} ${item.id}`, ms: Date.now() - ts });
    } catch (e) {
      tried.push({ route: "douyin:share", ok: false, note: classifyError(e).message, ms: Date.now() - ts });
      return null;
    }

    meta.title = item.title || meta.title;
    meta.author = item.author || meta.author;
    if (item.durationSec) meta.durationSec = item.durationSec;

    if (item.kind === "video" && options.skipBiliMatch !== true) {
      const match = await tryMatchBilibili(item, tried, Date.now());
      if (match) {
        try {
          const bili = await understand(`https://www.bilibili.com/video/${match.bvid}`, options);
          bili.meta = { ...bili.meta, matchedFrom: "douyin", douyinUrl: canonical };
          bili.route = { ...bili.route, tried: [...tried, ...(bili.route?.tried || [])] };
          return { result: bili };
        } catch (e) {
          tried.push({
            route: "douyin:bilibili-fallback",
            ok: false,
            note: `B站同款路线失败，回落抖音原视频：${classifyError(e).message}`,
            ms: Date.now() - t0,
          });
        }
      }
    }

    if (item.kind === "note") {
      const parts = [];
      if (item.title) parts.push(`标题：${item.title}`);
      if (item.author) parts.push(`作者：${item.author}`);
      if (item.desc) parts.push(`正文：${item.desc}`);
      const text = parts.join("\n").slice(0, 2e4);
      if (!text) return null;
      chosen.add("douyin");
      return { transcript: { text, source: "douyin", language: null, segments: [] }, visual: { description: null, frames: [] } };
    }

    const maxBytes = c.maxSizeMB > 0 ? Math.min(c.maxSizeMB * 1024 * 1024, MEDIA_DOWNLOAD_MAX_BYTES) : MEDIA_DOWNLOAD_MAX_BYTES;
    let dl = null;
    let dlErr = null;
    const td = Date.now();
    for (const u of item.playUrls) {
      try {
        dl = await downloadGuardedMedia(u, tempPath("source"), {
          headers: { "User-Agent": UA, Referer: DOUYIN_REFERER },
          maxBytes,
          timeoutMs: 18e4,
          fetchImpl,
        });
        break;
      } catch (e) {
        dlErr = e;
      }
    }
    if (!dl) {
      tried.push({
        route: "douyin:download",
        ok: false,
        note: dlErr ? classifyError(dlErr).message : "没有可用播放地址",
        ms: Date.now() - td,
      });
      return null;
    }

    meta.__localPath = dl.path;
    meta.sizeBytes = dl.bytes;
    meta.mime = dl.contentType;
    const ff = makeRunner();
    if (ff.available) {
      try {
        const p = await probeMedia(ff.run, dl.path);
        if (p.durationSec) meta.durationSec = p.durationSec;
        meta.hasAudio = p.hasAudio;
      } catch {
        // ignore
      }
    }
    tried.push({ route: "douyin:download", ok: true, note: `${(dl.bytes / 1024 / 1024).toFixed(1)}MB`, ms: Date.now() - td });
    limitsCheck(meta, inp);

    let asrText = "";
    if (options.forceAsr === true || c.preferAsr !== false) {
      const r = await runAsr(inp, meta, options, tried, chosen, tempPath);
      if (r) asrText = r.text;
    }
    const transcriptText = [item.desc, asrText].filter(Boolean).join("\n\n").slice(0, 12e4);
    if (!transcriptText) return null;
    chosen.add("douyin");
    return {
      transcript: { text: transcriptText, source: "douyin", language: options.language || c.asrLanguage || null, segments: [] },
      visual: { description: null, frames: [] },
    };
  }

  async function understand(input, options = {}) {
    const c = s();
    if (c.enabled === false) throw new Error("视频理解已关闭");
    const chosen = new Set();
    const tried = [];
    const tempFiles = [];
    try {
      const parsed = normalizeInput(input);
      const originalRaw = parsed.raw;
      let inp = parsed;
      if (inp.kind === "bilibili-short") {
        const realUrl = await resolveBiliShort(inp.url || "", { fetchImpl });
        const resolved = normalizeInput(realUrl);
        if (resolved.kind !== "bilibili") {
          const e = new Error("短链未指向可识别的 B 站视频");
          e.code = "NO_RESULT";
          throw classifyError(e);
        }
        inp = { ...resolved, raw: originalRaw };
      }

      const identity = await cacheIdentity(inp);
      const key8 = resultCacheKey(identity, c, options);
      if (c.cacheEnabled !== false) {
        const hit = cache.get(key8, (Number(c.cacheTtlHours) || 0) * 3600);
        if (hit) {
          limitsCheck(hit.meta || {}, inp);
          textlib.touch(key8);
          return hit;
        }
      }

      const tempPath = (tag) => {
        const p = tempMediaPath(key8, tag);
        tempFiles.push(p);
        return p;
      };
      const finish = (result2) => {
        if (result2) {
          const archived = textlib.ingest(result2, inp, key8);
          if (archived) result2.textlib = archived;
        }
        return result2;
      };

      const meta = {
        durationSec: null,
        sizeBytes: null,
        mime: null,
        platform: null,
        title: null,
        sourceUrl: null,
        width: null,
        height: null,
      };
      const ff = makeRunner();

      if (inp.kind === "bilibili") {
        meta.platform = "bilibili";
        const info = await biliView({ bvid: inp.bvid, aid: inp.aid }, cookie(), { fetchImpl });
        const pageIndex = Math.max(0, Math.min(info.pages.length - 1, (Number(inp.p) || 1) - 1));
        const page = info.pages[pageIndex];
        meta.__info = info;
        meta.__cid = page?.cid || info.cid;
        meta.title = page?.part && info.pages.length > 1 ? `${info.title} - ${page.part}` : info.title || null;
        meta.author = info.author || null;
        meta.desc = info.desc ? clipText(String(info.desc).trim(), 4000) : null;
        meta.durationSec = Number(page?.duration || info.duration) || null;
        meta.sourceUrl = info.bvid ? `https://www.bilibili.com/video/${info.bvid}` : null;
      } else if (inp.kind === "local") {
        meta.platform = "local";
        if (!existsSync(inp.path)) {
          throw classifyError(Object.assign(new Error(`文件不存在: ${inp.path}`), { code: "ENOENT" }));
        }
        meta.mime = inp.path.toLowerCase().endsWith(".mp4") ? "video/mp4" : null;
        if (ff.available) {
          const p = await probeMedia(ff.run, inp.path);
          meta.durationSec = p.durationSec;
          meta.hasAudio = p.hasAudio;
        }
      } else if (inp.kind === "url") {
        meta.platform = "url";
        meta.sourceUrl = inp.url;
        if (ff.available) {
          const maxBytes = c.maxSizeMB > 0 ? Math.min(c.maxSizeMB * 1024 * 1024, MEDIA_DOWNLOAD_MAX_BYTES) : MEDIA_DOWNLOAD_MAX_BYTES;
          const dl = await downloadGuardedMedia(inp.url, tempPath("source"), {
            headers: { "User-Agent": UA },
            maxBytes,
            timeoutMs: 12e4,
            fetchImpl,
          });
          meta.__localPath = dl.path;
          meta.sizeBytes = dl.bytes;
          meta.mime = dl.contentType;
          const p = await probeMedia(ff.run, dl.path);
          meta.durationSec = p.durationSec;
          meta.hasAudio = p.hasAudio;
        }
      }
      limitsCheck(meta, inp);

      if (inp.kind === "webpage") {
        let handled = null;
        if (inp.site === "抖音") {
          handled = await runDouyin(inp, meta, options, tried, chosen, tempPath);
          if (handled?.result) {
            if (c.cacheEnabled !== false) {
              cache.put(key8, handled.result);
              cache.trim(Number(c.cacheMaxEntries) || 200);
            }
            return finish(handled.result);
          }
        }
        if (!handled) {
          const failed = tried.filter((t) => !t.ok);
          const brief = failed.map((t) => `${t.route}${t.note ? ` — ${String(t.note).slice(0, 80)}` : ""}`).join("；");
          const e = new Error(`网页内容路线没拿到结果${brief ? `（失败路由：${brief}）` : ""}`);
          e.code = "NO_RESULT";
          e.tried = tried;
          throw classifyError(e);
        }
        const result = {
          input: { kind: inp.kind, raw: inp.raw },
          ...handled,
          meta: {
            title: meta.title ?? null,
            author: meta.author ?? null,
            durationSec: meta.durationSec ?? null,
            platform: meta.platform || inp.site || "webpage",
            sourceUrl: meta.sourceUrl || inp.url,
          },
          route: { chosen: [...chosen].join("+") || "none", tried },
          events: [],
          cost: { estimatedTokens: null, actualTokens: null, note: "" },
        };
        if (c.cacheEnabled !== false) {
          cache.put(key8, result);
          cache.trim(Number(c.cacheMaxEntries) || 200);
        }
        return finish(result);
      }

      let transcript = { text: "", source: null, language: null, segments: [] };
      if (inp.kind === "bilibili" && options.forceAsr !== true && c.preferSubtitle !== false) {
        const t0 = Date.now();
        try {
          const sub = await biliSubtitle({ bvid: meta.__info.bvid, cid: meta.__cid || meta.__info.cid }, cookie(), { fetchImpl });
          if (sub.rejectedReason) {
            tried.push({ route: "subtitle", ok: false, note: sub.rejectedReason, ms: Date.now() - t0 });
          } else if (sub.text) {
            const check = validateSubtitleRelevance(sub, meta);
            if (check.ok) {
              transcript = { text: sub.text, source: "subtitle", language: sub.language, segments: [] };
              tried.push({ route: "subtitle", ok: true, note: sub.api ? `api=${sub.api}` : undefined, ms: Date.now() - t0 });
              chosen.add("subtitle");
            } else {
              tried.push({
                route: "subtitle",
                ok: false,
                note: `字幕校验未通过（疑似串台，已自动降级 ASR）：${check.reason}`,
                ms: Date.now() - t0,
              });
            }
          } else {
            tried.push({ route: "subtitle", ok: false, note: "没有可用字幕", ms: Date.now() - t0 });
          }
        } catch (e) {
          tried.push({ route: "subtitle", ok: false, note: classifyError(e).message, ms: Date.now() - t0 });
        }
      }

      if (!transcript.text && (options.forceAsr === true || c.preferAsr !== false)) {
        const r = await runAsr(inp, meta, options, tried, chosen, tempPath);
        if (r) transcript = { text: r.text, source: "asr", language: r.language, segments: [] };
      }

      if (!transcript.text) {
        const last = tried.filter((t) => !t.ok).pop();
        const e = new Error(`所有路线都没拿到结果${last ? `（最后失败: ${last.route} — ${last.note || ""}）` : ""}`);
        e.code = "NO_RESULT";
        e.tried = tried;
        throw classifyError(e);
      }

      let comments = [];
      let danmaku = [];
      if (inp.kind === "bilibili" && meta.__info) {
        if (options.fetchComments ?? c.fetchComments === true) {
          try {
            comments = await biliComments(meta.__info.aid, cookie(), { fetchImpl });
          } catch (e) {
            tried.push({ route: "comments", ok: false, note: classifyError(e).message });
          }
        }
        if (options.fetchDanmaku ?? c.fetchDanmaku === true) {
          try {
            danmaku = await biliDanmaku(meta.__cid || meta.__info.cid, cookie(), { fetchImpl });
          } catch (e) {
            tried.push({ route: "danmaku", ok: false, note: classifyError(e).message });
          }
        }
      }

      const result = {
        input: { kind: inp.kind === "bilibili-short" ? "bilibili" : inp.kind, raw: inp.raw },
        meta: {
          durationSec: meta.durationSec,
          sizeBytes: meta.sizeBytes ?? null,
          mime: meta.mime ?? null,
          platform: meta.platform,
          title: meta.title ?? null,
          author: meta.author ?? null,
          desc: meta.desc ?? null,
          sourceUrl: meta.sourceUrl ?? null,
          ...(comments.length ? { comments } : {}),
          ...(danmaku.length ? { danmaku } : {}),
        },
        transcript,
        visual: { description: null, frames: [] },
        events: [],
        route: {
          chosen: [...chosen].join("+") || "none",
          tried,
          fallbackReason: tried.some((t) => !t.ok)
            ? tried.filter((t) => !t.ok).map((t) => `${t.route}: ${t.note || "失败"}`).join("; ")
            : null,
        },
        cost: { estimatedTokens: null, actualTokens: null, note: "" },
      };
      if (c.cacheEnabled !== false) {
        cache.put(key8, result);
        cache.trim(Number(c.cacheMaxEntries) || 200);
      }
      return finish(result);
    } catch (e) {
      lastError = { at: new Date().toISOString(), message: classifyError(e).message };
      throw e;
    } finally {
      for (const file of tempFiles) {
        try {
          rmSync(file, { force: true });
        } catch {
          // ignore
        }
      }
    }
  }

  function status() {
    const c = s();
    const svc = ffmpegOf();
    const asr = typeof ctx.get === "function" ? ctx.get("asr") : null;
    return {
      enabled: c.enabled !== false,
      ffmpeg: svc && typeof svc.path === "function" ? svc.path() || null : svc ? "service" : null,
      cache: { entries: cache.count(), ...cache.stats },
      textlib: textlib.stats(),
      channels: {
        asr: { ready: Boolean(asr?.recognize) },
        douyin: { ready: true, matchBilibili: c.douyinMatchBilibili !== false },
      },
      lastError,
    };
  }

  return { understand, status, textlib };
}
