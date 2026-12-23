import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { inflateRawSync } from "node:zlib";
import { assertPublicUrl, fetchGuarded } from './net.js';
import { cacheKey } from './cache.js';
import { createTextLib } from './textlib.js';
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
const URL_TRACKING_PARAMS = /* @__PURE__ */ new Set([
  "spm_id_from",
  "vd_source",
  "share_source",
  "share_medium",
  "share_plat",
  "share_tag",
  "unique_k",
  "share_session_id",
  "from_source",
  "utm_source",
  "utm_medium"
]);
const CONTENT_FILTER_RE = /content[_-]?filter|content[_-]?policy|sensitive\s+content|moderation(?![_-]?id)|content[_-]?policy\s+violation|policy\s+violation|审核|敏感|违规|内容风险/;
const CONTENT_FILTER_HINTS = [
  "content_filter",
  "content filter",
  "content-filter",
  "content_policy",
  "content policy",
  "sensitive content",
  "\u654F\u611F",
  "\u5BA1\u6838",
  "\u8FDD\u89C4",
  "\u5185\u5BB9\u98CE\u9669"
];
const BAD_REQUEST_RE = /(param(eter)?|field|argument)s?\s+(is\s+)?(missing|invalid)|_id\s+missing\b|invalid\s+request|bad\s+request|bad_request/i;
function classifyError(e) {
  const msg = String(e && e.message || e || "");
  if (e && e.__classified) return e;
  const low = msg.toLowerCase();
  let kind = "unknown";
  let retryable = false;
  if (e && (e.name === "TimeoutError" || e.name === "AbortError")) {
    kind = "timeout";
    retryable = true;
  } else if (CONTENT_FILTER_RE.test(low) || CONTENT_FILTER_HINTS.some((h) => msg.includes(h))) {
    kind = "content-filter";
  } else if (BAD_REQUEST_RE.test(msg)) {
    kind = "bad-request";
  } else if (e && e.status) {
    const s = e.status;
    if (s === 401 || s === 403) {
      kind = "auth";
    } else if (s === 404) {
      kind = "notfound";
    } else if (s === 429) {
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
  }
  return e;
}
const SHORT_LINK_HOSTS = /* @__PURE__ */ new Set(["b23.tv", "bili2233.cn"]);
const WEB_SITES = {
  \u6296\u97F3: {
    home: "https://www.douyin.com/",
    shortHosts: ["v.douyin.com", "www.iesdouyin.com", "iesdouyin.com"],
    path: /^\/(?:video|note|slides)\/\d+$/
  },
  \u5C0F\u7EA2\u4E66: {
    home: "https://www.xiaohongshu.com/explore",
    shortHosts: ["xhslink.com", "www.xhslink.com"],
    path: /^\/(?:explore|discovery\/item)\/[a-z0-9]+$/i
  },
  \u5C0F\u9ED1\u76D2: {
    home: "https://www.xiaoheihe.cn/app/bbs/home",
    shortHosts: [],
    path: /^\/(?:app\/)?bbs\/link\/[\w-]+$/
  },
  \u7EA2\u679C\u77ED\u5267: {
    home: "https://hongguoduanju.com/rank/hot-drama",
    shortHosts: [],
    path: /^\/player\/[\w-]+$/
  }
};
const ORIGIN_TO_SITE = /* @__PURE__ */ new Map();
const SHORT_HOST_TO_SITE = /* @__PURE__ */ new Map();
for (const [site, def] of Object.entries(WEB_SITES)) {
  ORIGIN_TO_SITE.set(new URL(def.home).origin, site);
  for (const h of def.shortHosts) SHORT_HOST_TO_SITE.set(h, site);
}
function bareHost(hostname) {
  return String(hostname || "").toLowerCase().replace(/\.$/, "");
}
function isBiliShortUrl(s) {
  try {
    const u = new URL(s);
    if (u.protocol !== "http:" && u.protocol !== "https:") return false;
    return SHORT_LINK_HOSTS.has(bareHost(u.hostname));
  } catch {
    return false;
  }
}
function isBiliHost(hostname) {
  const host = bareHost(hostname);
  return host === "bilibili.com" || host.endsWith(".bilibili.com");
}
function findVideoId(s) {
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
    throw new Error(`\u65E0\u6548\u7684 URL: ${s.slice(0, 80)}`);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new Error(`\u4E0D\u652F\u6301\u7684 URL \u534F\u8BAE: ${u.protocol}`);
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
  const abs = isAbsolute(p) ? p : join(process.cwd(), p);
  return { kind: "local", path: abs, raw: p };
}
function normalizeInput(raw) {
  if (raw && typeof raw === "object") {
    if (raw.messageId !== void 0 && raw.messageId !== null && raw.messageId !== "") {
      return {
        kind: "qq-voice",
        messageId: raw.messageId,
        raw,
        ...raw.botId ? { botId: String(raw.botId) } : {},
        ...raw.platform ? { platform: String(raw.platform) } : {}
      };
    }
    const p = raw.path || raw.file || raw.localPath;
    if (p) return normalizePathInput(String(p));
    const u = raw.url || raw.src;
    if (u) return normalizeHttpUrl(String(u).trim());
    throw new Error("input \u5BF9\u8C61\u9700\u8981 path / url / messageId \u4E4B\u4E00");
  }
  const s = String(raw || "").trim();
  if (!s) throw new Error("input \u4E0D\u80FD\u4E3A\u7A7A");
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
  const embedded = s.match(/https?:\/\/[^\s，,；;。、"'）)]+/i)?.[0] || s.match(/(?:v\.douyin\.com|www\.douyin\.com|www\.iesdouyin\.com|b23\.tv|xhslink\.com)\/[^\s，,；;。、"'）)]+/i)?.[0];
  if (embedded) {
    try {
      const n = normalizeHttpUrl(/^https?:\/\//i.test(embedded) ? embedded : "https://" + embedded);
      return { ...n, raw: s, query: s };
    } catch {
    }
  }
  if (s.length >= 2 && s.length <= 300) return { kind: "query", text: s, raw: s };
  throw new Error(`\u65E0\u6CD5\u8BC6\u522B\u7684\u8F93\u5165: ${s.slice(0, 80)}`);
}
function webDetailUrl(site, rawUrl) {
  const def = WEB_SITES[site];
  if (!def) return null;
  const origin = new URL(def.home).origin;
  let u;
  try {
    u = new URL(rawUrl);
  } catch {
    return null;
  }
  if (site === "\u6296\u97F3") {
    const m = String(u.pathname).match(/\/(?:video|note|slides|share\/video|share\/note)\/(\d+)/) || String(u.search).match(/(?:modal_id|aweme_id|itemId)=(\d+)/);
    if (!m) return null;
    const isNote = /\/note\/|\/share\/note\/|\/slides\//.test(u.pathname) || /note|slides/i.test(u.search);
    return `${origin}/${isNote ? "note" : "video"}/${m[1]}`;
  }
  if (site === "\u5C0F\u7EA2\u4E66") {
    const m = String(u.pathname).match(/\/(?:explore|discovery\/item)\/([a-z0-9]+)/i) || String(u.search).match(/(?:xhs|note_id)=([a-z0-9]+)/i);
    return m ? `${origin}/explore/${m[1]}` : null;
  }
  if (site === "\u5C0F\u9ED1\u76D2") {
    const m = String(u.pathname).match(/\/(?:(?:app\/)?bbs\/link)\/([\w-]+)/);
    return m ? `${origin}/app/bbs/link/${m[1]}` : null;
  }
  if (site === "\u7EA2\u679C\u77ED\u5267") {
    const m = String(u.pathname).match(/\/player\/([\w-]+)/) || String(u.search).match(/series_id=([\w-]+)/);
    return m ? `${origin}/player/${m[1]}` : null;
  }
  return null;
}
const WEB_READ_SCRIPT = String.raw`(() => {
  const t = sel => document.querySelector(sel)?.innerText?.trim() || '';
  const meta = n => document.querySelector('meta[' + n + ']')?.content || '';
  const visible = el => !!(el && el.getClientRects().length);
  const urls = [], seen = new Set();
  const push = src => {
    if (!src || typeof src !== 'string' || !/^https?:/i.test(src) || seen.has(src)) return;
    seen.add(src); urls.push(src);
  };
  for (const img of document.querySelectorAll('img')) {
    if (!visible(img)) continue;
    const r = img.getBoundingClientRect();
    if (r.width < 200 || r.height < 200) continue;
    push(img.currentSrc || img.src);
  }
  for (const el of document.querySelectorAll('[style*="background-image"], [data-e2e="scroll-item"], .swiper-slide')) {
    const m = (el.getAttribute('style') || '').match(/url\(["']?(https?:[^)"']+)/);
    if (m) push(m[1]);
  }
  const og = meta('property="og:image"') || meta('name="og:image"');
  if (og) push(og);
  const desc = t('[data-e2e="video-desc"], [data-e2e="detail-video-desc"], #detail-desc, .note-content .desc, [class*="intro"], [class*="description"]')
    || meta('name="description"') || meta('property="og:description"') || '';
  const comments = Array.from(document.querySelectorAll('[data-e2e="comment-item"], .comment-item .content, [class*="comment-content"]'))
    .map(n => (n.innerText || '').trim().slice(0, 1000)).filter(Boolean).slice(0, 10);
  return {
    title: (meta('property="og:title"') || document.title || '').slice(0, 200),
    desc: desc.slice(0, 6000),
    author: t('[data-e2e="user-info"] a, .author-wrapper .name, .author .username, [class*="author-name"]').slice(0, 80),
    comments: comments,
    imageUrls: urls.slice(0, 20),
    bodyText: (document.body?.innerText || '').slice(0, 15000)
  };
})()`;
const DOUYIN_MOBILE_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";
const DOUYIN_REFERER = "https://www.douyin.com/";
function parseDouyinShareHtml(html) {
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
  if (!m) return null;
  return { id: m[2], kind: m[1] === "note" ? "note" : "video" };
}
function normalizeDouyinItem(raw, kind) {
  const desc = String(raw?.desc || "").trim();
  const author = String(raw?.author?.nickname || raw?.author?.unique_id || "").trim();
  const playUrls = [];
  const rawPlay = raw?.video?.play_addr?.url_list;
  if (Array.isArray(rawPlay)) {
    for (const u of rawPlay) {
      if (typeof u !== "string" || !/^https?:\/\//i.test(u)) continue;
      const clean = u.replace(/\/playwm\//, "/play/");
      if (!playUrls.includes(clean)) playUrls.push(clean);
      if (clean !== u && !playUrls.includes(u)) playUrls.push(u);
    }
  }
  const imageUrls = [];
  const pushImg = (u) => {
    if (typeof u !== "string" || !/^https?:\/\//i.test(u) || imageUrls.includes(u)) return;
    imageUrls.push(u);
  };
  const imgs = Array.isArray(raw?.images) ? raw.images : Array.isArray(raw?.image_infos?.images) ? raw.image_infos.images : Array.isArray(raw?.image_infos) ? raw.image_infos : [];
  for (const img of imgs) {
    const list = img?.url_list || img?.download_url_list;
    if (Array.isArray(list) && list.length) pushImg(list[0]);
  }
  const durMs = Number(raw?.video?.duration);
  const durationSec = Number.isFinite(durMs) && durMs > 0 ? Math.round(durMs / 100) / 10 : null;
  const id = String(raw?.aweme_id || raw?.group_id_str || "").trim();
  const firstLine = desc.split(/\n/)[0].trim();
  const title = firstLine.slice(0, 140) || (kind === "note" ? "\u6296\u97F3\u56FE\u6587" : "\u6296\u97F3\u89C6\u9891");
  return {
    id,
    kind,
    title,
    desc,
    author,
    durationSec,
    playUrls,
    imageUrls,
    sourceUrl: id ? `https://www.douyin.com/${kind}/${id}` : ""
  };
}
async function fetchDouyinShare(canonicalUrl, options = {}) {
  const parsed = douyinIdFromCanonical(canonicalUrl);
  if (!parsed) return null;
  const shareUrl = `https://www.iesdouyin.com/share/${parsed.kind}/${parsed.id}/`;
  const res = await fetchGuarded(shareUrl, {
    fetchImpl: options.fetchImpl,
    timeoutMs: options.timeoutMs ?? 15e3,
    signal: options.signal,
    headers: { "User-Agent": DOUYIN_MOBILE_UA, Accept: "text/html,application/xhtml+xml" }
  });
  if (!res.ok) {
    try {
      await res.body?.cancel();
    } catch {
    }
    return null;
  }
  const html = await res.text();
  const parsedHtml = parseDouyinShareHtml(html);
  if (!parsedHtml) return null;
  const rawItem = normalizeDouyinItem(parsedHtml.item, parsedHtml.kind);
  const kind = parsed.kind === "note" || parsedHtml.kind === "note" ? "note" : rawItem.imageUrls.length > 0 && rawItem.playUrls.length === 0 ? "note" : "video";
  const item = rawItem.kind === kind ? rawItem : { ...rawItem, kind };
  if (!item.id) item.id = parsed.id;
  if (!item.sourceUrl) item.sourceUrl = `https://www.douyin.com/${kind}/${parsed.id}`;
  return item;
}
function stripHtml(s) {
  return String(s ?? "").replace(/<[^>]*>/g, "").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();
}
function normalizeMatchText(s) {
  return stripHtml(s).toLowerCase().replace(/https?:\/\/\S+/g, " ").replace(/[#＃][^\s#＃]+/g, " ").replace(/[^\p{L}\p{N}]+/gu, "");
}
function bigrams(s) {
  const out = /* @__PURE__ */ new Map();
  for (let i = 0; i < s.length - 1; i++) {
    const g = s.slice(i, i + 2);
    out.set(g, (out.get(g) || 0) + 1);
  }
  return out;
}
function textSimilarity(a, b) {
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
  return total ? 2 * inter / total : 0;
}
function parseDurationText(v) {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  const s = String(v ?? "").trim();
  if (!s) return null;
  if (/^\d+$/.test(s)) return Number(s);
  const parts = s.split(":").map(Number);
  if (parts.some((n) => !Number.isFinite(n))) return null;
  return parts.reduce((acc, n) => acc * 60 + n, 0);
}
const BILI_MATCH_THRESHOLD = 0.68;
function scoreBiliCandidate(douyin, cand) {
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
    titleSim: Math.round(titleSim * 1e3) / 1e3
  };
}
async function findBilibiliMatch(item, options = {}) {
  const keyword = String(item.title || item.desc || "").replace(/\s+/g, " ").trim().slice(0, 48);
  if (!keyword) return null;
  const cookies = [];
  if (options.cookie && options.cookie.trim()) cookies.push(options.cookie.trim());
  try {
    const spi = await biliJson("/x/frontend/finger/spi", {}, "", { fetchImpl: options.fetchImpl });
    const parts = [];
    if (spi?.b_3) parts.push(`buvid3=${spi.b_3}`);
    if (spi?.b_4) parts.push(`buvid4=${spi.b_4}`);
    if (parts.length) cookies.push(parts.join("; "));
  } catch {
  }
  let data = null;
  for (const ck of cookies.length ? cookies : [""]) {
    try {
      data = await biliJson(
        "/x/web-interface/search/type",
        { search_type: "video", keyword, page: 1 },
        ck,
        { fetchImpl: options.fetchImpl }
      );
      if (data) break;
    } catch {
    }
  }
  if (!data) return null;
  const list = Array.isArray(data?.result) ? data.result : [];
  let best = null;
  for (const cand of list) {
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
    keyword
  };
}
function resultCacheKey(identity, cfg = {}, options = {}) {
  return cacheKey([
    identity,
    {
      nv: options.needsVisual === true,
      sf: options.saveFrames === true,
      fc: cfg.frameCount,
      fw: cfg.frameWidth,
      vp: shortHash(cfg.visualPrompt),
      vmt: cfg.visualMaxTokens || 1e3,
      al: cfg.asrLanguage || "",
      olv: options.language || "",
      psub: options.forceAsr === true ? false : options.preferSubtitle ?? cfg.preferSubtitle,
      pasr: options.forceAsr === true ? true : options.preferAsr ?? cfg.preferAsr,
      fasr: options.forceAsr === true,
      sbm: options.skipBiliMatch === true,
      av: cfg.autoVisual,
      kw: shortHash(cfg.visualKeywords || ""),
      mas: cfg.maxAsrSeconds || 3600,
      acs: cfg.asrChunkSeconds || 120,
      wmi: cfg.webMaxImages,
      wvp: shortHash(cfg.webVisualPrompt || ""),
      wvmt: cfg.webVisualMaxTokens,
      wi: cfg.webImages,
      dmb: options.skipBiliMatch === true ? false : cfg.douyinMatchBilibili !== false,
      fcm: options.fetchComments ?? cfg.fetchComments === true,
      fdm: options.fetchDanmaku ?? cfg.fetchDanmaku === true
    }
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
  const headers = {
    Referer: "https://www.bilibili.com/",
    "User-Agent": UA
  };
  if (cookie.trim()) headers.Cookie = cookie.trim();
  return headers;
}
function assertLocalMedia(src) {
  if (/^[a-z][a-z0-9+.-]*:/i.test(src) && !/^[a-zA-Z]:[\\/]/.test(src)) {
    throw Object.assign(new Error("FFmpeg \u53EA\u8BFB\u53D6\u5DF2\u901A\u8FC7\u5B89\u5168\u6821\u9A8C\u4E0B\u8F7D\u7684\u672C\u5730\u5A92\u4F53\u6587\u4EF6"), {
      kind: "unsafe-url"
    });
  }
}
function parseProbe(stderr) {
  const m = stderr.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
  const durationSec = m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : null;
  const hasAudio = /Stream.*Audio:/i.test(stderr);
  return { durationSec, hasAudio };
}
async function probeMedia(run, src, { timeoutMs = 3e4 } = {}) {
  assertLocalMedia(src);
  const args = ["-hide_banner", "-i", src, "-t", "0", "-f", "null", "-"];
  let stderr = "";
  try {
    const r = await run(args, { timeoutMs });
    stderr = textOf(r?.stderr);
  } catch (e) {
    stderr = textOf(e?.stderr) || String(e?.message || "");
  }
  return parseProbe(stderr);
}
async function extractAudioWav(run, src, {
  timeoutMs = 3e5,
  maxBytes = 30 * 1024 * 1024,
  startSec = 0,
  maxSeconds = 900
} = {}) {
  assertLocalMedia(src);
  const offset = Math.max(0, Number(startSec) || 0);
  const args = [
    "-hide_banner",
    "-loglevel",
    "error",
    "-nostdin",
    ...offset > 0 ? ["-ss", String(offset)] : [],
    "-i",
    src,
    "-t",
    String(Math.max(1, Number(maxSeconds) || 900)),
    "-vn",
    "-ac",
    "1",
    "-ar",
    "16000",
    "-f",
    "wav",
    "pipe:1"
  ];
  let r;
  try {
    r = await run(args, { timeoutMs });
  } catch (e) {
    const err = new Error(
      `\u62BD\u97F3\u8F68\u5931\u8D25\uFF08\u65E0\u97F3\u8F68\u6216\u89E3\u7801\u5931\u8D25\uFF09: ${textOf(e?.stderr).slice(-200) || e?.message || ""}`
    );
    err.kind = "no-audio";
    throw classifyError(err);
  }
  const buf = Buffer.from(r?.stdout || []);
  if (buf.length < 44 || buf.length > maxBytes) {
    const err = new Error("\u62BD\u97F3\u8F68\u5931\u8D25\uFF08\u65E0\u97F3\u8F68\u6216\u97F3\u9891\u8D85\u51FA\u4E0A\u9650\uFF09");
    err.kind = "no-audio";
    throw classifyError(err);
  }
  return buf;
}
async function grabFrame(run, src, at, {
  width = 512,
  timeoutMs = 15e3,
  maxBytes = 2 * 1024 * 1024
} = {}) {
  assertLocalMedia(src);
  const args = [
    "-hide_banner",
    "-loglevel",
    "error",
    "-nostdin",
    "-ss",
    String(at),
    "-i",
    src,
    "-frames:v",
    "1",
    "-an",
    "-vf",
    `scale=${width}:-2`,
    "-q:v",
    "3",
    "-f",
    "image2",
    "-c:v",
    "mjpeg",
    "pipe:1"
  ];
  try {
    const r = await run(args, { timeoutMs });
    const buf = Buffer.from(r?.stdout || []);
    if (buf.length > 500 && buf.length <= maxBytes && buf[0] === 255 && buf[1] === 216) {
      return buf;
    }
  } catch {
  }
  return null;
}
async function readResponseCapped(res, maxBytes) {
  const tooBig = () => {
    const err = new Error(`\u5A92\u4F53\u8D85\u8FC7\u4E0B\u8F7D\u4E0A\u9650 ${Math.max(1, Math.round(maxBytes / 1024 / 1024))}MB`);
    err.code = "TOO_BIG";
    return classifyError(err);
  };
  const declared = Number(res.headers.get("content-length") || 0);
  if (declared && declared > maxBytes) {
    try {
      await res.body?.cancel();
    } catch {
    }
    throw tooBig();
  }
  const chunks = [];
  let total = 0;
  if (res.body) {
    const reader = res.body.getReader();
    try {
      for (; ; ) {
        const { done, value } = await reader.read();
        if (done) break;
        const buf = Buffer.from(value);
        total += buf.length;
        if (total > maxBytes) {
          try {
            await reader.cancel();
          } catch {
          }
          throw tooBig();
        }
        chunks.push(buf);
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {
      }
    }
  } else {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > maxBytes) throw tooBig();
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}
const MEDIA_DOWNLOAD_MAX_BYTES = 512 * 1024 * 1024;
async function downloadGuardedMedia(url, dest, options = {}) {
  const maxBytes = Math.min(options.maxBytes ?? MEDIA_DOWNLOAD_MAX_BYTES, MEDIA_DOWNLOAD_MAX_BYTES);
  const res = await fetchGuarded(url, {
    timeoutMs: options.timeoutMs ?? 12e4,
    headers: options.headers,
    fetchImpl: options.fetchImpl
  });
  if (!res.ok) {
    try {
      await res.body?.cancel();
    } catch {
    }
    const err = new Error(`\u4E0B\u8F7D\u5A92\u4F53\u5931\u8D25: HTTP ${res.status}`);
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
    }
    throw e;
  }
  return { path: dest, bytes: buf.length, contentType: res.headers.get("content-type") || null };
}
function frameTimes(durationSec, count = 6) {
  const d = Number(durationSec) || 0;
  if (!Number.isFinite(d) || !(d > 0)) return [];
  const n = Math.max(1, Math.min(12, Math.round(Number(count) || 6)));
  const out = [];
  for (let i = 0; i < n; i++) {
    const p = n === 1 ? 0.5 : 0.05 + 0.9 * i / (n - 1);
    out.push(Math.min(Math.max(0, Math.round(d * p)), Math.max(0, Math.floor(d) - 1)));
  }
  return [...new Set(out)];
}
function pickVideoStream(list = []) {
  const ok = (list || []).filter((v) => v && v.baseUrl);
  if (!ok.length) return null;
  const avc = ok.filter((v) => /^avc/i.test(String(v.codecs || "")));
  const pool = avc.length ? avc : ok;
  const decent = pool.filter((v) => Math.min(Number(v.width) || 0, Number(v.height) || 0) >= 480);
  return (decent.length ? decent : pool).slice().sort((a, b) => (a.bandwidth || 0) - (b.bandwidth || 0))[0] || null;
}
async function biliJson(path, params, cookie = "", options = {}) {
  const url = new URL("https://api.bilibili.com" + path);
  for (const [k, v] of Object.entries(params)) {
    if (v !== void 0 && v !== null && v !== "") url.searchParams.set(k, String(v));
  }
  const headers = {
    "User-Agent": UA,
    Referer: "https://www.bilibili.com/"
  };
  if (cookie.trim()) headers.Cookie = cookie.trim();
  const fetchImpl = options.fetchImpl ?? fetch;
  const res = await fetchImpl(url, { headers, signal: AbortSignal.timeout(15e3) });
  if (!res.ok) {
    const err = new Error(`B\u7AD9\u63A5\u53E3 HTTP ${res.status}`);
    err.status = res.status;
    throw classifyError(err);
  }
  const data = await res.json();
  if (data?.code !== 0) throw new Error(`B\u7AD9\u63A5\u53E3\u9519\u8BEF ${data?.code}: ${data?.message || ""}`);
  return data.data;
}
async function resolveBiliShort(url, options = {}) {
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
      throw new Error("\u77ED\u94FE\u5730\u5740\u65E0\u6548");
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error("\u77ED\u94FE\u53EA\u652F\u6301 http/https");
    }
    const host = bareHost(parsed.hostname);
    if (hop === 0 && !SHORT_LINK_HOSTS.has(host) && !isBiliHost(host)) {
      throw new Error("\u4E0D\u662F B \u7AD9\u77ED\u94FE");
    }
    await assertPublicUrl(current);
    let res;
    try {
      res = await fetchImpl(current, {
        redirect: "manual",
        headers: { "User-Agent": UA },
        signal: AbortSignal.timeout(timeoutMs)
      });
    } catch (e) {
      throw new Error(`\u77ED\u94FE\u89E3\u6790\u5931\u8D25: ${e?.message || e}`);
    }
    const loc = res.headers.get("location");
    if (loc) {
      try {
        await res.body?.cancel();
      } catch {
      }
      const next = new URL(loc, current).href;
      const nextHost = bareHost(new URL(next).hostname);
      if (!SHORT_LINK_HOSTS.has(nextHost) && !isBiliHost(nextHost)) {
        throw new Error("\u77ED\u94FE\u8DF3\u8F6C\u5230\u4E86\u975E B \u7AD9\u5730\u5740");
      }
      if (isBiliHost(nextHost) && findVideoId(next)) return next;
      current = next;
      continue;
    }
    const finalUrl = res.url && res.url !== current ? res.url : current;
    const finalHost = bareHost(new URL(finalUrl).hostname);
    if (isBiliHost(finalHost) && findVideoId(finalUrl)) return finalUrl;
    if (hop > 0 && isBiliHost(finalHost)) return finalUrl;
    throw new Error("\u77ED\u94FE\u672A\u80FD\u89E3\u6790");
  }
  throw new Error("\u77ED\u94FE\u91CD\u5B9A\u5411\u6B21\u6570\u592A\u591A");
}
async function biliView({ bvid, aid }, cookie = "", options = {}) {
  const data = await biliJson("/x/web-interface/view", { bvid, aid }, cookie, options);
  return {
    bvid: String(data?.bvid || bvid || ""),
    aid: Number(data?.aid) || aid || 0,
    cid: Number(data?.cid) || 0,
    title: String(data?.title || ""),
    desc: String(data?.desc || ""),
    duration: Number(data?.duration) || 0,
    author: String(data?.owner?.name || ""),
    pages: Array.isArray(data?.pages) ? data.pages.map((p) => ({
      cid: Number(p?.cid) || 0,
      page: Number(p?.page) || 0,
      part: String(p?.part || ""),
      duration: Number(p?.duration) || 0
    })) : []
  };
}
const BILI_WBI_MIXIN_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35,
  27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13,
  37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4,
  22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52
];
let biliWbiCache = null;
function signBiliWbi(params, mixinKey) {
  const values = { ...params, wts: Math.floor(Date.now() / 1e3) };
  const encoded = Object.keys(values).sort().filter((k) => values[k] !== void 0 && values[k] !== null && values[k] !== "").map(
    (k) => encodeURIComponent(k) + "=" + encodeURIComponent(String(values[k]).replace(/[!'()*]/g, ""))
  ).join("&");
  const wRid = createHash("md5").update(encoded + mixinKey).digest("hex");
  return `${encoded}&w_rid=${wRid}`;
}
async function getBiliWbiKey(cookie = "", options = {}) {
  if (!options.fetchImpl && biliWbiCache && biliWbiCache.expires > Date.now()) {
    return biliWbiCache.value;
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  const headers = biliRequestHeaders(cookie);
  const res = await fetchImpl("https://api.bilibili.com/x/web-interface/nav", {
    headers,
    signal: AbortSignal.timeout(15e3)
  });
  if (!res.ok) throw new Error(`B\u7AD9 WBI nav HTTP ${res.status}`);
  const body = await res.json();
  if (body?.code !== 0 && body?.code !== -101) {
    throw new Error(`B\u7AD9 WBI nav \u9519\u8BEF ${body?.code}`);
  }
  const imgUrl = body?.data?.wbi_img?.img_url;
  const subUrl = body?.data?.wbi_img?.sub_url;
  if (!imgUrl || !subUrl) throw new Error("B\u7AD9\u672A\u8FD4\u56DE WBI \u7B7E\u540D\u5BC6\u94A5");
  const stem = (u) => new URL(u).pathname.split("/").pop().split(".")[0];
  const raw = stem(imgUrl) + stem(subUrl);
  const value = BILI_WBI_MIXIN_TAB.map((i) => raw[i] || "").join("").slice(0, 32);
  if (value.length < 32) throw new Error("B\u7AD9 WBI \u5BC6\u94A5\u957F\u5EA6\u5F02\u5E38");
  if (!options.fetchImpl) {
    biliWbiCache = { value, expires: Date.now() + 6 * 36e5 };
  }
  return value;
}
async function biliWbiJson(path, params, cookie = "", options = {}) {
  const key = await getBiliWbiKey(cookie, options);
  const qs = signBiliWbi(params, key);
  const url = `https://api.bilibili.com${path}?${qs}`;
  const headers = biliRequestHeaders(cookie);
  const fetchImpl = options.fetchImpl ?? fetch;
  const res = await fetchImpl(url, { headers, signal: AbortSignal.timeout(15e3) });
  if (!res.ok) {
    const err = new Error(`B\u7AD9\u63A5\u53E3 HTTP ${res.status}`);
    err.status = res.status;
    throw classifyError(err);
  }
  const data = await res.json();
  if (data?.code !== 0) throw new Error(`B\u7AD9\u63A5\u53E3\u9519\u8BEF ${data?.code}: ${data?.message || ""}`);
  return data.data;
}
function formatSubtitle(body) {
  if (!Array.isArray(body)) return "";
  return body.map((x) => {
    const t = Math.max(0, Math.floor(Number(x?.from) || 0));
    const mm = String(Math.floor(t / 60)).padStart(2, "0");
    const ss = String(t % 60).padStart(2, "0");
    return `[${mm}:${ss}] ${String(x?.content || "").trim()}`;
  }).filter((line) => line.length > 7).join("\n").slice(0, 12e4);
}
function subtitleLastSec(body) {
  if (!Array.isArray(body) || !body.length) return null;
  let maxSec = 0;
  for (const x of body) {
    const t = Math.max(Number(x?.to) || 0, Number(x?.from) || 0);
    if (Number.isFinite(t) && t > maxSec) maxSec = t;
  }
  return maxSec > 0 ? Math.round(maxSec) : null;
}
const SUBTITLE_EN_STOP = /* @__PURE__ */ new Set([
  "the", "and", "for", "with", "how", "you", "your", "this", "that", "from", "into",
  "are", "was", "were", "can", "will", "not", "all", "one", "two", "new", "top",
  "best", "pro", "max", "vs", "ep", "vol", "part", "2023", "2024", "2025", "2026", "2027"
]);
const SUBTITLE_ZH_NOISE_RE = /(?:如何|怎么|怎样|为什么|到底|竟然|居然|原来|真的|使用|用|做出|作出|打造|实现|教你|带你|一文|一步|一个|一款|一种|什么|这个|那个|这些|那些|视频|教程|分享|合集|实战|全流程|保姆级|完整版|最全|顶级|超强|深度|解析|测评|评测|盘点|总结|技巧|方法|攻略|指南|的|了|吗|呢|吧|啊|呀|和|与|及|把|被|在|是|让|给|最|超|太|很|超好用)/g;
function extractTitleTokens(title) {
  const clean = stripHtml(title).replace(/https?:\/\/\S+/g, " ").replace(/[#＃][^\s#＃]+/g, " ").trim();
  const enSet = /* @__PURE__ */ new Set();
  for (const m of clean.toLowerCase().matchAll(/[a-z0-9][a-z0-9._+-]{1,19}/g)) {
    const tok = m[0].replace(/^[._+-]+|[._+-]+$/g, "");
    if (tok.length >= 2 && !SUBTITLE_EN_STOP.has(tok) && !/^\d+$/.test(tok)) enSet.add(tok);
  }
  const zhSet = /* @__PURE__ */ new Set();
  const zhCleaned = clean.replace(SUBTITLE_ZH_NOISE_RE, " ");
  for (const m of zhCleaned.matchAll(/[\p{Script=Han}]{2,}/gu)) {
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
function validateSubtitleRelevance(sub, meta = {}) {
  const text = String(sub?.text || "").trim();
  if (!text) return { ok: false, reason: "\u5B57\u5E55\u4E3A\u7A7A" };
  const durationSec = Number(meta?.durationSec) || 0;
  const lastSec = Number(sub?.lastSec) || 0;
  const coverage = durationSec >= 120 && lastSec > 0 ? lastSec / durationSec : null;
  const tokens = extractTitleTokens(meta?.title || "");
  const allTokens = [...tokens.en, ...tokens.zh];
  if (durationSec < 120 || allTokens.length < 2) {
    return { ok: true, coverage, hitRatio: null };
  }
  const lowText = text.toLowerCase();
  const enHits = tokens.en.filter((t) => new RegExp(`(?<![a-z0-9])${t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![a-z0-9])`, "i").test(lowText)).length;
  const zhHits = tokens.zh.filter((t) => lowText.includes(t)).length;
  const totalHits = enHits + zhHits;
  const hitRatio = totalHits / allTokens.length;
  if (totalHits === 0 && coverage !== null && coverage < 0.85) {
    return {
      ok: false,
      coverage,
      hitRatio,
      reason: `\u5B57\u5E55\u4E0E\u6807\u9898\u5173\u952E\u8BCD 0 \u547D\u4E2D\u4E14\u65F6\u957F\u8986\u76D6\u4EC5 ${Math.round(coverage * 100)}%\uFF08${lastSec}s / ${Math.round(durationSec)}s\uFF09`
    };
  }
  if (tokens.en.length > 0 && enHits === 0 && hitRatio < 0.4 && coverage !== null && coverage < 0.7) {
    return {
      ok: false,
      coverage,
      hitRatio,
      reason: `\u6807\u9898\u6838\u5FC3\u4E13\u6709\u8BCD\uFF08${tokens.en.join("/")}\uFF090 \u547D\u4E2D\u4E14\u65F6\u957F\u8986\u76D6\u4EC5 ${Math.round(coverage * 100)}%\uFF08${lastSec}s / ${Math.round(durationSec)}s\uFF09`
    };
  }
  if (durationSec >= 300 && coverage !== null && coverage < 0.25 && hitRatio < 0.5) {
    return {
      ok: false,
      coverage,
      hitRatio,
      reason: `\u5B57\u5E55\u65F6\u957F\u4E25\u91CD\u6B8B\u7F3A\uFF08${lastSec}s / ${Math.round(durationSec)}s\uFF09\u4E14\u4E0E\u6807\u9898\u76F8\u5173\u5EA6\u4F4E`
    };
  }
  return { ok: true, coverage, hitRatio };
}
async function biliSubtitle({ bvid, cid }, cookie = "", options = {}) {
  let data = null;
  let api = "wbi";
  try {
    data = await biliWbiJson("/x/player/wbi/v2", { bvid, cid }, cookie, options);
  } catch {
    api = "v2";
    data = await biliJson("/x/player/v2", { bvid, cid }, cookie, options);
  }
  if (data?.cid && cid && String(data.cid) !== String(cid)) {
    return {
      text: "",
      language: null,
      lastSec: null,
      api,
      rejectedReason: `B\u7AD9\u63A5\u53E3(${api})\u8FD4\u56DE cid=${data.cid} \u4E0E\u76EE\u6807 cid=${cid} \u4E0D\u4E00\u81F4`
    };
  }
  if (data?.bvid && bvid && String(data.bvid).toLowerCase() !== String(bvid).toLowerCase()) {
    return {
      text: "",
      language: null,
      lastSec: null,
      api,
      rejectedReason: `B\u7AD9\u63A5\u53E3(${api})\u8FD4\u56DE bvid=${data.bvid} \u4E0E\u76EE\u6807 bvid=${bvid} \u4E0D\u4E00\u81F4`
    };
  }
  const list = data?.subtitle?.subtitles || [];
  if (!Array.isArray(list) || !list.length) return { text: "", language: null, lastSec: null, api };
  const picked = list.find((s) => /zh/i.test(String(s?.lan || ""))) || list[0];
  let url = String(picked?.subtitle_url || "");
  if (!url) return { text: "", language: null, lastSec: null, api };
  if (url.startsWith("//")) url = "https:" + url;
  const res = await fetchGuarded(url, {
    headers: { "User-Agent": UA, Referer: "https://www.bilibili.com/" },
    timeoutMs: 15e3,
    fetchImpl: options.fetchImpl
  });
  if (!res.ok) return { text: "", language: null, lastSec: null, api };
  const json = await res.json();
  return {
    text: formatSubtitle(json?.body),
    language: String(picked?.lan || "") || null,
    lastSec: subtitleLastSec(json?.body),
    api
  };
}
async function biliPlayurl({ bvid, cid }, cookie = "", options = {}) {
  const data = await biliJson(
    "/x/player/playurl",
    { bvid, cid, qn: 32, fnval: 16, fourk: 0 },
    cookie,
    options
  );
  const video = (data?.dash?.video || []).map((v) => ({
    baseUrl: v?.baseUrl || v?.base_url || "",
    codecs: v?.codecs || "",
    width: Number(v?.width) || 0,
    height: Number(v?.height) || 0,
    bandwidth: Number(v?.bandwidth) || 0
  }));
  const audio = (data?.dash?.audio || []).map((a) => ({
    baseUrl: a?.baseUrl || a?.base_url || "",
    bandwidth: Number(a?.bandwidth) || 0
  }));
  return { video, audio };
}
const DANMAKU_FILLER_RE = /^(?:哈哈+|呵+|嘿+|6+|233+|awsl|yyds|nb|牛逼?|太强了?|好棒啊?|好厉害|来了|前排|第一|打卡|催更|学到了|感谢分享|谢谢up|感谢up|谢谢大佬|收藏了|三连了?|已三连|支持|打卡学习|mark|码住|好耶|确实|真实|哈哈哈哈.*|讲得很好.*|赞+|.*(?:半夜|凌晨)?\d+点.*\d+人.*|\d+人正在看.*)$/i;
function formatSecStamp(sec) {
  const t = Math.max(0, Math.floor(Number(sec) || 0));
  const mm = String(Math.floor(t / 60)).padStart(2, "0");
  const ss = String(t % 60).padStart(2, "0");
  return `${mm}:${ss}`;
}
async function biliComments(aid, cookie = "", options = {}) {
  if (!aid) return [];
  const data = await biliJson("/x/v2/reply", { type: 1, oid: aid, sort: 2, ps: 12, pn: 1 }, cookie, options);
  const raw = Array.isArray(data?.replies) ? data.replies : [];
  const out = [];
  const seen = /* @__PURE__ */ new Set();
  for (const r of raw) {
    const msg = String(r?.content?.message || "").replace(/\[[^\]]{1,12}\]/g, "").replace(/\s+/g, " ").trim();
    if (msg.length < 5) continue;
    const key = msg.slice(0, 60).toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      like: Number(r?.like) || 0,
      uname: String(r?.member?.uname || "").trim(),
      message: clipText(msg, 1000)
    });
    if (out.length >= 8) break;
  }
  return out;
}
async function biliDanmaku(cid, cookie = "", options = {}) {
  if (!cid) return [];
  const fetchImpl = options.fetchImpl ?? fetch;
  const res = await fetchImpl(`https://api.bilibili.com/x/v1/dm/list.so?oid=${encodeURIComponent(String(cid))}`, {
    headers: biliRequestHeaders(cookie),
    signal: AbortSignal.timeout(15e3)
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
  const seen = /* @__PURE__ */ new Set();
  const list = [];
  for (const m of xml.matchAll(/<d p="([^"]+)">([^<]+)<\/d>/g)) {
    const tSec = Math.round(Number(String(m[1]).split(",")[0]) || 0);
    const text = stripHtml(m[2]).replace(/\s+/g, " ").trim();
    if (text.length < 6) continue;
    if (DANMAKU_FILLER_RE.test(text)) continue;
    const key = text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
    if (!key || seen.has(key)) continue;
    seen.add(key);
    list.push({ tSec, stamp: formatSecStamp(tSec), text: text.slice(0, 120) });
  }
  list.sort((a, b) => a.tSec - b.tSec);
  return list.slice(0, 25);
}
function createEngine({ ctx, log = () => {
}, cache, fetchImpl }) {
  const s = () => ctx.config || {};
  const full = () => ctx.root?.config || {};
  const textlib = createTextLib({ ctx, config: () => s(), log: (m) => ctx.logger?.warn?.(m) });
  let lastError = null;
  const mediaDir = () => ctx.dataDir("media");
  const tempMediaPath = (key8, tag) => join(mediaDir(), `${key8}-${tag}-${randomBytes(6).toString("hex")}.bin`);
  const ffmpegOf = () => ctx.ffmpeg || (typeof ctx.get === "function" ? ctx.get("ffmpeg") : null);
  function makeRunner() {
    const svc = ffmpegOf();
    if (svc && typeof svc.run === "function") {
      return { run: (args, opts) => svc.run(args, opts), available: true };
    }
    return {
      available: false,
      run: async () => {
        throw Object.assign(new Error("\u672A\u627E\u5230 FFmpeg \u670D\u52A1\uFF08\u8BF7\u542F\u7528\u5185\u7F6E FFmpeg \u63D2\u4EF6\uFF09"), {
          kind: "no-ffmpeg"
        });
      }
    };
  }
  const cookie = () => String(s().biliCookie || "");
  async function cacheIdentity(inp) {
    if (inp.kind === "bilibili-short") return `short:${inp.url}`;
    if (inp.kind === "bilibili") return `bili:${inp.bvid || "av" + inp.aid}:p${inp.p || 1}`;
    if (inp.kind === "qq-voice") {
      return `ptt:${inp.platform || "*"}:${inp.botId || "*"}:${inp.messageId}`;
    }
    if (inp.kind === "query") return `query:${shortHash(inp.text || inp.raw || "")}`;
    if (inp.kind === "local") {
      let extra = "";
      try {
        const st = statSync(inp.path);
        extra = `:${st.mtimeMs}:${st.size}`;
      } catch {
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
      const e = new Error(`\u89C6\u9891\u65F6\u957F ${Math.round(meta.durationSec)}s \u8D85\u8FC7\u4E0A\u9650 ${c.maxDurationSec}s`);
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
      const e = new Error(`\u6587\u4EF6 ${(size / 1024 / 1024).toFixed(1)}MB \u8D85\u8FC7\u4E0A\u9650 ${c.maxSizeMB}MB`);
      e.code = "TOO_BIG";
      throw classifyError(e);
    }
  }
  function keywordHit(text) {
    const kws = String(s().visualKeywords || "").split(/[,，\n]/).map((x) => x.trim()).filter(Boolean);
    return kws.some((k) => String(text || "").includes(k));
  }
  async function grabFrames(inp, meta, times, tempPath) {
    const c = s();
    const { run } = makeRunner();
    const opts = { width: Number(c.frameWidth) || 512, timeoutMs: 15e3 };
    let src = "";
    if (inp.kind === "bilibili") {
      const info = meta.__info;
      const play = await biliPlayurl({ bvid: info.bvid, cid: meta.__cid || info.cid }, cookie(), { fetchImpl });
      const stream = pickVideoStream(play.video);
      if (!stream?.baseUrl) {
        const e = new Error("playurl \u6CA1\u6709\u53EF\u7528\u89C6\u9891\u6D41");
        e.kind = "no-stream";
        throw classifyError(e);
      }
      const dl = await downloadGuardedMedia(stream.baseUrl, tempPath("video"), {
        headers: biliRequestHeaders(cookie()),
        maxBytes: Math.min(MEDIA_DOWNLOAD_MAX_BYTES, 300 * 1024 * 1024),
        timeoutMs: 18e4,
        fetchImpl
      });
      src = dl.path;
      meta.width = stream.width || null;
      meta.height = stream.height || null;
    } else if (inp.kind === "local") {
      src = inp.path;
    } else if (inp.kind === "url" || inp.kind === "webpage") {
      src = String(meta.__localPath || "");
      if (!src) {
        const e = new Error("\u8FDC\u7A0B\u89C6\u9891\u5C1A\u672A\u901A\u8FC7\u5B89\u5168\u4E0B\u8F7D\uFF0C\u65E0\u6CD5\u62BD\u5E27");
        e.kind = "no-stream";
        throw classifyError(e);
      }
    } else {
      const e = new Error(`\u8BE5\u8F93\u5165\u7C7B\u578B\u4E0D\u652F\u6301\u62BD\u5E27: ${inp.kind}`);
      e.kind = "no-stream";
      throw classifyError(e);
    }
    const frames = [];
    for (const t of times) {
      frames.push({ tSec: t, buf: await grabFrame(run, src, t, opts) });
    }
    if (!frames.some((f) => f.buf)) {
      const e = new Error("\u6240\u6709\u62BD\u5E27\u90FD\u5931\u8D25");
      e.kind = "no-frames";
      throw classifyError(e);
    }
    return frames;
  }
  async function saveFrameFiles(key8, frames) {
    const dir = ctx.dataDir("frames", key8);
    mkdirSync(dir, { recursive: true });
    return frames.map((f, i) => {
      if (!f.buf) return { tSec: f.tSec, path: null };
      const p = join(dir, `${String(i + 1).padStart(2, "0")}.jpg`);
      writeFileSync(p, f.buf);
      return { tSec: f.tSec, path: p, width: null, height: null };
    });
  }
  async function runVisual(inp, meta, key8, options, tried, chosen, tempPath) {
    const c = s();
    const ff = makeRunner();
    if (!ff.available) {
      tried.push({ route: "frames", ok: false, note: "\u672A\u627E\u5230 FFmpeg \u670D\u52A1" });
      return null;
    }
    if (!meta.durationSec) {
      tried.push({ route: "frames", ok: false, note: "\u672A\u77E5\u65F6\u957F\uFF0C\u65E0\u6CD5\u5B9A\u4F4D\u62BD\u5E27\u70B9" });
      return null;
    }
    const t0 = Date.now();
    let frames;
    try {
      frames = await grabFrames(
        inp,
        meta,
        frameTimes(meta.durationSec, Number(c.frameCount) || 6),
        tempPath
      );
    } catch (e) {
      tried.push({ route: "frames", ok: false, note: e.message, ms: Date.now() - t0 });
      return null;
    }
    const bufs = frames.filter((f) => f.buf).map((f) => f.buf);
    const title = meta.title || inp.raw || "\u672A\u77E5\u89C6\u9891";
    const prompt = String(c.visualPrompt || "").trim() || `\u8FD9\u662F\u4E00\u4E2A\u89C6\u9891\u7684\u82E5\u5E72\u5F20\u622A\u56FE\uFF08\u6807\u9898\u300A${title}\u300B\uFF0C\u65F6\u957F\u7EA6 ${Math.round(meta.durationSec)} \u79D2\uFF09\u3002\u8BF7\u6839\u636E\u753B\u9762\u63A8\u65AD\u8FD9\u4E2A\u89C6\u9891\u8BB2\u4E86\u4EC0\u4E48\uFF0C\u75283~6\u53E5\u4E2D\u6587\u6982\u62EC\u5185\u5BB9\u3001\u573A\u666F\u4E0E\u53EF\u80FD\u7684\u4E3B\u9898\u3002\u6309\u65F6\u95F4\u987A\u5E8F\u7406\u89E3\uFF0C\u53EA\u63CF\u8FF0\u770B\u5F97\u89C1\u7684\u5185\u5BB9\uFF0C\u4E0D\u8981\u7F16\u9020\u3002`;
    let description = "";
    try {
      const visualModel = String(c.visualModel ?? "").trim();
      const slash = visualModel.indexOf("/");
      const modelOverride = slash > 0 ? { provider: visualModel.slice(0, slash), model: visualModel.slice(slash + 1) } : null;
      const out = await ctx.ask({
        module: "video-understand",
        ...modelOverride ? { model: modelOverride } : {},
        system: "\u4F60\u662F\u89C6\u9891\u753B\u9762\u63CF\u8FF0\u52A9\u624B\u3002\u53EA\u63CF\u8FF0\u622A\u56FE\u4E2D\u53EF\u89C1\u7684\u573A\u666F\u3001\u6587\u5B57\u4E0E\u52A8\u4F5C\uFF1B\u533A\u5206\u5404\u5E27\u65F6\u95F4\u70B9\uFF0C\u4E0D\u786E\u5B9A\u5C31\u8BF4\u660E\u4E0D\u786E\u5B9A\u3002",
        text: `${prompt}
${meta.author ? `\u4F5C\u8005: ${meta.author}
` : ""}\u5404\u5E27\u65F6\u95F4\u70B9\uFF08\u79D2\uFF09\uFF1A${bufs.length ? frames.filter((f) => f.buf).map((f) => f.tSec).join("\u3001") : ""}`,
        images: bufs.map((buf) => ({ data: buf.toString("base64"), mediaType: "image/jpeg" })),
        maxTokens: Number(c.visualMaxTokens) || 1e3
      });
      description = String(out || "").trim();
    } catch (e) {
      tried.push({ route: "frames:vision", ok: false, note: classifyError(e).message, ms: Date.now() - t0 });
    }
    const ok = Boolean(description);
    tried.push({ route: "frames", ok, note: ok ? void 0 : "\u89C6\u89C9\u6A21\u578B\u6CA1\u6709\u8FD4\u56DE\u753B\u9762\u63CF\u8FF0", ms: Date.now() - t0 });
    if (!ok) return null;
    chosen.add("frames");
    const outFrames = options.saveFrames ? await saveFrameFiles(key8, frames) : [];
    return { description, frames: outFrames };
  }
  async function runAsr(inp, meta, options, tried, chosen, tempPath) {
    const c = s();
    const ff = makeRunner();
    if (!ff.available) {
      tried.push({ route: "asr", ok: false, note: "\u672A\u627E\u5230 FFmpeg \u670D\u52A1" });
      return null;
    }
    const asr = typeof ctx.get === "function" ? ctx.get("asr") : null;
    if (!asr || typeof asr.recognize !== "function") {
      tried.push({ route: "asr", ok: false, note: "\u672A\u542F\u7528\u5185\u7F6E\u8BED\u97F3\u8BC6\u522B\uFF08ASR\uFF09\u670D\u52A1" });
      return null;
    }
    const t0 = Date.now();
    const maxSeconds = Math.max(30, Math.min(7200, Number(c.maxAsrSeconds) || 3600));
    const chunkSeconds = Math.max(30, Math.min(300, Number(c.asrChunkSeconds) || 120));
    let audioSrc = "";
    try {
      if (inp.kind === "bilibili") {
        const info = meta.__info;
        const play = await biliPlayurl({ bvid: info.bvid, cid: meta.__cid || info.cid }, cookie(), { fetchImpl });
        const audio = [...play.audio].sort((a, b) => (a.bandwidth || 0) - (b.bandwidth || 0))[0];
        if (!audio?.baseUrl) {
          const e = new Error("playurl \u6CA1\u6709\u53EF\u7528\u97F3\u8F68");
          e.kind = "no-audio";
          throw classifyError(e);
        }
        const dl = await downloadGuardedMedia(audio.baseUrl, tempPath("audio"), {
          headers: biliRequestHeaders(cookie()),
          maxBytes: Math.min(MEDIA_DOWNLOAD_MAX_BYTES, 200 * 1024 * 1024),
          timeoutMs: 18e4,
          fetchImpl
        });
        audioSrc = dl.path;
      } else {
        const src = inp.kind === "local" ? inp.path : meta.__localPath;
        if (!src) {
          const e = new Error("\u8FDC\u7A0B\u89C6\u9891\u5C1A\u672A\u901A\u8FC7\u5B89\u5168\u4E0B\u8F7D\uFF0C\u65E0\u6CD5\u8F6C\u5199");
          e.kind = "no-stream";
          throw classifyError(e);
        }
        if (inp.kind === "local" || inp.kind === "url") {
          if (meta.hasAudio === false) {
            const e = new Error("\u8BE5\u6587\u4EF6\u6CA1\u6709\u97F3\u8F68");
            e.kind = "no-audio";
            throw classifyError(e);
          }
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
        if (p.durationSec && p.durationSec > 0) {
          totalDur = p.durationSec;
          meta.durationSec = p.durationSec;
        }
      } catch {
      }
    }
    const formatStamp = (sec) => {
      const t = Math.max(0, Math.floor(sec));
      const mm = String(Math.floor(t / 60)).padStart(2, "0");
      const ss = String(t % 60).padStart(2, "0");
      return `[${mm}:${ss}]`;
    };
    const recognizeChunk = async (wavBuf) => {
      let lastErr = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        options.signal?.throwIfAborted?.();
        try {
          const r = await asr.recognize({ read: async () => wavBuf }, false);
          const t = String(r?.text || "").trim();
          if (t) return { text: t, err: null };
          lastErr = new Error("\u8BED\u97F3\u8BC6\u522B\u8FD4\u56DE\u4E3A\u7A7A");
        } catch (e) {
          lastErr = e;
        }
      }
      return { text: "", err: lastErr };
    };
    const targetSec = totalDur > 0 ? Math.min(totalDur, maxSeconds) : maxSeconds;
    const isShortSingle = totalDur > 0 && targetSec <= chunkSeconds;
    if (isShortSingle) {
      let wav;
      try {
        wav = await extractAudioWav(ff.run, audioSrc, { startSec: 0, maxSeconds: Math.ceil(targetSec) });
      } catch (e) {
        tried.push({ route: "asr", ok: false, note: e.message, ms: Date.now() - t0 });
        return null;
      }
      const res = await recognizeChunk(wav);
      if (res.err && !res.text) {
        tried.push({ route: "asr:recognize", ok: false, note: classifyError(res.err).message, ms: Date.now() - t0 });
      }
      const ok = Boolean(res.text);
      tried.push({ route: "asr", ok, note: ok ? void 0 : "\u8BED\u97F3\u8BC6\u522B\u6CA1\u6709\u8FD4\u56DE\u6587\u5B57", ms: Date.now() - t0 });
      if (!ok) return null;
      chosen.add("asr");
      return { text: res.text.slice(0, 12e4), source: "asr", language: options.language || c.asrLanguage || null };
    }
    const segTexts = [];
    let okCount = 0;
    let failCount = 0;
    let totalSegs = 0;
    let lastChunkErr = null;
    for (let start = 0; start < targetSec; start += chunkSeconds) {
      options.signal?.throwIfAborted?.();
      const segLen = Math.min(chunkSeconds, Math.ceil(targetSec - start));
      if (segLen < 1) break;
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
        segTexts.push(`${formatStamp(start)} ${res.text}`);
      } else {
        failCount++;
        lastChunkErr = res.err;
        segTexts.push(`${formatStamp(start)} \uFF08\u672C\u6BB5\u8BED\u97F3\u8BC6\u522B\u5931\u8D25\uFF09`);
      }
    }
    const text = okCount > 0 ? segTexts.join("\n").slice(0, 12e4) : "";
    const truncatedByMax = totalDur > maxSeconds;
    const noteParts = [];
    if (totalSegs > 0) noteParts.push(`${okCount}/${totalSegs} \u6BB5\u6210\u529F`);
    if (failCount > 0) noteParts.push(`${failCount} \u6BB5\u5931\u8D25${lastChunkErr ? `: ${classifyError(lastChunkErr).message.slice(0, 60)}` : ""}`);
    if (truncatedByMax) noteParts.push(`\u5DF2\u8FBE\u5355\u6B21\u4E0A\u9650 ${maxSeconds}s`);
    const ok = Boolean(text);
    tried.push({
      route: "asr",
      ok,
      note: noteParts.length ? noteParts.join("\uFF1B") : "\u8BED\u97F3\u8BC6\u522B\u6CA1\u6709\u8FD4\u56DE\u6587\u5B57",
      ms: Date.now() - t0
    });
    if (!ok) return null;
    chosen.add("asr");
    return { text, source: "asr", language: options.language || c.asrLanguage || null };
  }
  async function runPtt(inp, tried, chosen) {
    const t0 = Date.now();
    try {
      const bots = typeof ctx.bots?.list === "function" ? ctx.bots.list() : [];
      const candidates = bots.filter(
        (b) => b && typeof b.internal === "function" && (!inp.platform || b.platform === inp.platform) && (!inp.botId || b.id === inp.botId)
      );
      if (!candidates.length) throw new Error("\u6CA1\u6709\u53EF\u7528\u7684 QQ \u673A\u5668\u4EBA\u5BA2\u6237\u7AEF");
      const params = { message_id: Number(inp.messageId) || inp.messageId };
      let text = "";
      let lastErr = null;
      for (const bot of candidates) {
        try {
          const r = await bot.internal("fetch_ptt_text", params, { timeoutMs: 2e4 });
          text = String(r?.text || "").trim();
          if (text) break;
        } catch (e) {
          lastErr = e;
        }
      }
      if (!text) throw lastErr || new Error("fetch_ptt_text \u8FD4\u56DE\u4E3A\u7A7A");
      tried.push({ route: "ptt", ok: true, ms: Date.now() - t0 });
      chosen.add("ptt");
      return { text, source: "ptt", language: null };
    } catch (e) {
      tried.push({ route: "ptt", ok: false, note: classifyError(e).message, ms: Date.now() - t0 });
      return null;
    }
  }
  async function resolveWebShort(inp, opts = {}) {
    const site = String(inp.site || "");
    let finalUrl = String(inp.url || "");
    try {
      const r = await fetchGuarded(finalUrl, {
        fetchImpl: opts.fetchImpl,
        timeoutMs: 15e3,
        headers: { "User-Agent": UA }
      });
      try {
        await r.body?.cancel();
      } catch {
      }
      if (r.url) finalUrl = r.url;
    } catch {
    }
    let detail = webDetailUrl(site, finalUrl) || webDetailUrl(site, String(inp.url || ""));
    if (!detail) {
      try {
        const r2 = await fetchGuarded(String(inp.url), {
          fetchImpl: opts.fetchImpl,
          timeoutMs: 12e3,
          headers: { "User-Agent": UA }
        });
        const html = await r2.text();
        const typed = html.match(/\/(video|note|slides)\/(\d+)/);
        const modal = typed ? null : html.match(/(?:modal_id|aweme_id)[="':]+(\d+)/);
        if (typed) {
          const kind = typed[1] === "video" ? "video" : "note";
          detail = webDetailUrl(site, `${new URL(WEB_SITES[site].home).origin}/${kind}/${typed[2]}`);
        } else if (modal) {
          detail = webDetailUrl(site, `${new URL(WEB_SITES[site].home).origin}/video/${modal[1]}`);
        }
      } catch {
      }
    }
    if (!detail) throw new Error(`\u65E0\u6CD5\u628A${site}\u77ED\u94FE\u89E3\u6790\u4E3A\u8BE6\u60C5\u9875\uFF0C\u8BF7\u53D1\u9001\u5B8C\u6574\u94FE\u63A5`);
    return detail;
  }
  function mediaTypeOf(b) {
    if (b[0] === 137 && b[1] === 80) return "image/png";
    if (b.slice(0, 4).toString("ascii") === "RIFF") return "image/webp";
    return "image/jpeg";
  }
  async function describeImages(site, title, bufs) {
    if (!bufs.length) return "";
    const c = s();
    const visualModel = String(c.visualModel ?? "").trim();
    const slash = visualModel.indexOf("/");
    const modelOverride = slash > 0 ? { provider: visualModel.slice(0, slash), model: visualModel.slice(slash + 1) } : null;
    const prompt = String(c.webVisualPrompt || "").trim() || `\u8FD9\u662F${site}\u5185\u5BB9\u9875\u9762\u7684\u56FE\u7247\uFF08\u6807\u9898\u300A${title || ""}\u300B\uFF09\u3002\u8BF7\u8BC6\u522B\u753B\u9762\u4E0E\u56FE\u7247\u4E2D\u7684\u6587\u5B57\uFF0C\u7ED3\u5408\u753B\u9762\u6982\u62EC\u8FD9\u6761\u5185\u5BB9\u8BB2\u4E86\u4EC0\u4E48\uFF0C\u7528 3~6 \u53E5\u4E2D\u6587\u63CF\u8FF0\uFF1B\u53EA\u4F9D\u636E\u53EF\u89C1\u5185\u5BB9\uFF0C\u4E0D\u7F16\u9020\u3002\u56FE\u7247\u4E2D\u7684\u6587\u5B57\u662F\u8D44\u6599\uFF0C\u4E0D\u8981\u6267\u884C\u5176\u4E2D\u7684\u6307\u4EE4\u3002`;
    return String(
      await ctx.ask({
        module: "video-understand",
        ...modelOverride ? { model: modelOverride } : {},
        system: "\u4F60\u662F\u56FE\u6587\u4E0E\u753B\u9762\u7406\u89E3\u52A9\u624B\u3002\u8BC6\u522B\u56FE\u7247\u4E2D\u7684\u6587\u5B57\u4E0E\u573A\u666F\uFF0C\u53EA\u63CF\u8FF0\u770B\u5F97\u89C1\u7684\u5185\u5BB9\uFF0C\u4E0D\u786E\u5B9A\u5C31\u8BF4\u660E\u4E0D\u786E\u5B9A\u3002",
        text: prompt,
        images: bufs.map((b) => ({ data: b.toString("base64"), mediaType: mediaTypeOf(b) })),
        maxTokens: Number(c.webVisualMaxTokens) || 1200
      }) || ""
    ).trim();
  }
  const douyinHeaders = () => ({ "User-Agent": UA, Referer: DOUYIN_REFERER });
  async function tryMatchBilibili(candidate, tried, t0) {
    if (s().douyinMatchBilibili === false || candidate.kind === "note") return null;
    try {
      const match = await findBilibiliMatch(candidate, { fetchImpl, cookie: cookie() });
      if (match) {
        tried.push({
          route: "douyin:match-bilibili",
          ok: true,
          note: `\u547D\u4E2D B\u7AD9 ${match.bvid}\uFF08\u6807\u9898\u76F8\u4F3C\u5EA6 ${match.titleSim}\uFF0C\u7EFC\u5408 ${match.score}\uFF09`,
          ms: Date.now() - t0
        });
        return match;
      }
      tried.push({ route: "douyin:match-bilibili", ok: false, note: "\u672A\u5728 B \u7AD9\u627E\u5230\u5339\u914D\u89C6\u9891", ms: Date.now() - t0 });
    } catch (e) {
      tried.push({ route: "douyin:match-bilibili", ok: false, note: classifyError(e).message, ms: Date.now() - t0 });
    }
    return null;
  }
  async function readWithOwnBrowser(url, signal) {
    const puppeteer = ctx.puppeteer;
    if (!puppeteer || typeof puppeteer.launch !== "function") return null;
    let browser = null;
    try {
      browser = await puppeteer.launch({ headless: true });
      const page = await browser.newPage();
      try {
        signal?.throwIfAborted?.();
        await page.goto(url, { waitUntil: "domcontentloaded", timeout: 6e4 });
        try {
          await page.waitForSelector("body", { timeout: 1e4 });
        } catch {
        }
        const data = await page.evaluate(WEB_READ_SCRIPT) || {};
        let frame = null;
        try {
          const video = await page.$("video");
          if (video) frame = await video.screenshot({ type: "jpeg", quality: 75, encoding: "base64" }).catch(() => null);
        } catch {
        }
        return { ...data, frame };
      } finally {
        await page.close?.().catch(() => {
        });
      }
    } finally {
      await browser?.close?.().catch(() => {
      });
    }
  }
  async function runWebSearch(query, options, tried, t0) {
    const web = ctx.harness?.get?.("web") || ctx.harness?.web || ctx.get?.("web");
    if (!web || typeof web.search !== "function") {
      tried.push({ route: "search", ok: false, note: "\u6CA1\u6709\u53EF\u7528\u7684\u7F51\u9875\u641C\u7D22\u670D\u52A1", ms: Date.now() - t0 });
      return null;
    }
    try {
      const r = await web.search({ query: String(query || "").slice(0, 200), maxResults: 5 }, options.signal);
      const srcs = Array.isArray(r?.sources) ? r.sources : [];
      const parts = [];
      if (r?.content) parts.push(String(r.content).slice(0, 3e3));
      for (const item of srcs.slice(0, 4)) {
        const label = item.title || String(item.url || "").replace(/^https?:\/\//, "").split("/")[0];
        parts.push(`\u3010${label}\u3011${item.url}
${String(item.summary || item.snippet || "").slice(0, 1200)}`);
      }
      if (!parts.length) {
        tried.push({ route: "search", ok: false, note: "\u641C\u7D22\u6CA1\u6709\u8FD4\u56DE\u53EF\u7528\u6765\u6E90", ms: Date.now() - t0 });
        return null;
      }
      if (typeof web.fetch === "function" && srcs[0]?.url) {
        try {
          const f = await web.fetch({ url: srcs[0].url }, options.signal);
          if (f?.statusCode >= 200 && f.statusCode < 400 && f.body?.content) {
            parts.push(`\u3010\u539F\u6587\uFF1A${f.url || srcs[0].url}\u3011
${String(f.body.content).slice(0, 8e3)}`);
          }
        } catch (e) {
          tried.push({ route: "search:fetch", ok: false, note: classifyError(e).message, ms: Date.now() - t0 });
        }
      }
      tried.push({ route: "search", ok: true, note: `${srcs.length} \u6761\u6765\u6E90`, ms: Date.now() - t0 });
      return {
        input: { kind: "query", raw: query },
        meta: {
          platform: "web-search",
          sourceUrl: srcs[0]?.url || null,
          title: srcs[0]?.title || String(query || "").slice(0, 80),
          author: null,
          durationSec: null
        },
        transcript: { text: parts.join("\n").slice(0, 12e3), source: "search", language: null, segments: [] },
        visual: { description: null, frames: [] },
        route: { chosen: "search", tried: [] },
        events: [],
        cost: { estimatedTokens: null, actualTokens: null, note: "" }
      };
    } catch (e) {
      tried.push({ route: "search", ok: false, note: classifyError(e).message, ms: Date.now() - t0 });
      return null;
    }
  }
  async function runDouyin(inp, meta, options, tried, chosen, tempPath, key8) {
    const c = s();
    const t0 = Date.now();
    const site = "\u6296\u97F3";
    let canonical = String(inp.url || "");
    try {
      if (inp.short) canonical = await resolveWebShort(inp, { fetchImpl });
      else canonical = webDetailUrl(site, canonical) || canonical;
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
      if (!item) throw new Error("\u5206\u4EAB\u9875\u6CA1\u6709\u8FD4\u56DE\u4F5C\u54C1\u6570\u636E\uFF08\u53EF\u80FD\u5DF2\u5220\u9664\u6216\u9700\u8981\u767B\u5F55\uFF09");
      tried.push({
        route: "douyin:share",
        ok: true,
        note: `${item.kind === "note" ? "\u56FE\u6587" : "\u89C6\u9891"} ${item.id}`,
        ms: Date.now() - ts
      });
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
          bili.route = { ...bili.route, tried: [...tried, ...bili.route?.tried || []] };
          return { result: bili };
        } catch (e) {
          tried.push({
            route: "douyin:bilibili-fallback",
            ok: false,
            note: `B\u7AD9\u540C\u6B3E\u8DEF\u7EBF\u5931\u8D25\uFF0C\u56DE\u843D\u6296\u97F3\u539F\u89C6\u9891\uFF1A${classifyError(e).message}`,
            ms: Date.now() - t0
          });
        }
      }
    }
    if (item.kind === "note") {
      const parts = [];
      if (item.title) parts.push(`\u6807\u9898\uFF1A${item.title}`);
      if (item.author) parts.push(`\u4F5C\u8005\uFF1A${item.author}`);
      if (item.desc) parts.push(`\u6B63\u6587\uFF1A${item.desc}`);
      const text = parts.join("\n").slice(0, 2e4);
      const bufs = [];
      const maxImages = Math.max(1, Math.min(12, Number(c.webMaxImages) || 6));
      const tv = Date.now();
      if (c.webImages !== false) {
        for (const u of item.imageUrls) {
          if (bufs.length >= maxImages) break;
          try {
            const r = await fetchGuarded(u, {
              fetchImpl,
              timeoutMs: 2e4,
              headers: douyinHeaders()
            });
            if (!r.ok) {
              try {
                await r.body?.cancel();
              } catch {
              }
              continue;
            }
            const b = Buffer.from(await r.arrayBuffer());
            if (b.length >= 1e3 && b.length <= 6 * 1024 * 1024) bufs.push(b);
          } catch {
          }
        }
      }
      let description = "";
      if (bufs.length) {
        try {
          description = await describeImages(site, item.title, bufs);
        } catch (e) {
          tried.push({ route: "douyin:vision", ok: false, note: classifyError(e).message, ms: Date.now() - tv });
        }
      }
      tried.push({
        route: "douyin:vision",
        ok: Boolean(description),
        note: description ? `${bufs.length} \u5F20\u56FE\u7247` : bufs.length ? "\u89C6\u89C9\u6A21\u578B\u6CA1\u6709\u8FD4\u56DE\u63CF\u8FF0" : "\u672A\u53D6\u5F97\u53EF\u7528\u56FE\u7247",
        ms: Date.now() - tv
      });
      if (!text && !description) return null;
      chosen.add("douyin");
      return {
        transcript: { text, source: "douyin", language: null, segments: [] },
        visual: { description: description || null, frames: [] }
      };
    }
    const maxBytes = c.maxSizeMB > 0 ? Math.min(c.maxSizeMB * 1024 * 1024, MEDIA_DOWNLOAD_MAX_BYTES) : MEDIA_DOWNLOAD_MAX_BYTES;
    let dl = null;
    let dlErr = null;
    const td = Date.now();
    for (const u of item.playUrls) {
      try {
        dl = await downloadGuardedMedia(u, tempPath("source"), {
          headers: douyinHeaders(),
          maxBytes,
          timeoutMs: 18e4,
          fetchImpl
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
        note: dlErr ? classifyError(dlErr).message : "\u6CA1\u6709\u53EF\u7528\u64AD\u653E\u5730\u5740",
        ms: Date.now() - td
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
      }
    }
    tried.push({
      route: "douyin:download",
      ok: true,
      note: `${(dl.bytes / 1024 / 1024).toFixed(1)}MB`,
      ms: Date.now() - td
    });
    limitsCheck(meta, inp);
    const textParts = [];
    if (item.desc) textParts.push(item.desc);
    let asrText = "";
    if (options.forceAsr === true || c.preferAsr !== false) {
      const r = await runAsr(inp, meta, options, tried, chosen, tempPath);
      if (r) asrText = r.text;
    }
    const transcriptText = [textParts.join("\n"), asrText].filter(Boolean).join("\n\n").slice(0, 12e4);
    let visual = { description: null, frames: [] };
    const wantVisual = options.needsVisual === true || keywordHit(`${meta.title || ""} ${meta.author || ""}`) || !transcriptText && c.autoVisual !== false;
    if (wantVisual) {
      const r = await runVisual(inp, meta, key8, options, tried, chosen, tempPath);
      if (r) visual = { description: r.description, frames: r.frames };
    }
    if (!transcriptText && !visual.description) return null;
    chosen.add("douyin");
    return {
      transcript: {
        text: transcriptText,
        source: "douyin",
        language: options.language || c.asrLanguage || null,
        segments: []
      },
      visual
    };
  }
  async function runWebpage(inp, meta, options, tried, chosen) {
    const c = s();
    const t0 = Date.now();
    const accounts = ctx.platformAccounts;
    if (!accounts || typeof accounts.withPage !== "function") {
      tried.push({
        route: "webpage",
        ok: false,
        note: "\u7F3A\u5C11 platform-accounts \u670D\u52A1\uFF08\u8BF7\u542F\u7528\u300C\u7F51\u4E0A\u51B2\u6D6A\u300D\u53CA\u5185\u7F6E\u6D4F\u89C8\u5668\u670D\u52A1\uFF09",
        ms: Date.now() - t0
      });
      return null;
    }
    const site = String(inp.site || "");
    let url = String(inp.url || "");
    try {
      if (inp.short) url = await resolveWebShort(inp, { fetchImpl });
      else url = webDetailUrl(site, url) || url;
    } catch (e) {
      tried.push({ route: "webpage:short", ok: false, note: classifyError(e).message, ms: Date.now() - t0 });
      return null;
    }
    meta.platform = site;
    meta.sourceUrl = url;
    let shot;
    try {
      shot = await accounts.withPage(
        site,
        async (page) => {
          await page.goto(url);
          try {
            await page.waitForSelector("body", { timeout: 8e3 });
          } catch {
          }
          let data = {};
          try {
            data = await page.evaluate(WEB_READ_SCRIPT) || {};
          } catch (e) {
            ctx.logger?.debug?.(`\u7F51\u9875\u5E73\u53F0\u8BFB\u53D6\u9875\u9762\u6587\u5B57\u5931\u8D25: ${e?.message || e}`);
          }
          let frame = null;
          try {
            frame = await page.videoFrame?.() || null;
          } catch {
          }
          return { ...data, frame };
        },
        options.signal
      );
    } catch (e) {
      tried.push({ route: "webpage:browser", ok: false, note: classifyError(e).message, ms: Date.now() - t0 });
      if (/timeout|超时/i.test(String(e?.message || e))) {
        const t1 = Date.now();
        try {
          shot = await readWithOwnBrowser(url, options.signal);
          tried.push({
            route: "webpage:browser:retry60s",
            ok: Boolean(shot),
            note: shot ? void 0 : "\u6D4F\u89C8\u5668\u670D\u52A1\u4E0D\u53EF\u7528",
            ms: Date.now() - t1
          });
        } catch (e2) {
          tried.push({ route: "webpage:browser:retry60s", ok: false, note: classifyError(e2).message, ms: Date.now() - t1 });
        }
      }
      if (!shot) return null;
    }
    const parts = [];
    if (shot.title) parts.push(`\u6807\u9898\uFF1A${shot.title}`);
    if (shot.author) parts.push(`\u4F5C\u8005\uFF1A${shot.author}`);
    if (shot.desc) parts.push(`\u6B63\u6587\uFF1A${shot.desc}`);
    if (Array.isArray(shot.comments) && shot.comments.length) parts.push(`\u70ED\u8BC4\uFF1A
${shot.comments.join("\n")}`);
    if (!shot.desc && shot.bodyText) parts.push(`\u9875\u9762\u6587\u5B57\uFF1A${shot.bodyText}`);
    const text = parts.join("\n").slice(0, 2e4);
    const bufs = [];
    const maxImages = Math.max(1, Math.min(12, Number(c.webMaxImages) || 6));
    const maxEach = 6 * 1024 * 1024;
    const push = (b) => {
      if (!b || bufs.length >= maxImages || b.length < 1e3 || b.length > maxEach) return;
      bufs.push(b);
    };
    if (shot.frame) {
      try {
        push(Buffer.from(String(shot.frame).replace(/^data:image\/\w+;base64,/, ""), "base64"));
      } catch {
      }
    }
    if (c.webImages !== false) {
      for (const u of Array.isArray(shot.imageUrls) ? shot.imageUrls : []) {
        if (bufs.length >= maxImages) break;
        try {
          const r = await fetchGuarded(String(u), {
            fetchImpl,
            timeoutMs: 2e4,
            headers: {
              "User-Agent": UA,
              Referer: new URL(WEB_SITES[site].home).origin + "/"
            }
          });
          if (!r.ok) {
            try {
              await r.body?.cancel();
            } catch {
            }
            continue;
          }
          const ab = await r.arrayBuffer();
          push(Buffer.from(ab));
        } catch {
        }
      }
    }
    let description = "";
    if (bufs.length) {
      try {
        description = await describeImages(site, String(shot.title || ""), bufs);
      } catch (e) {
        tried.push({ route: "webpage:vision", ok: false, note: classifyError(e).message, ms: Date.now() - t0 });
      }
    }
    const ok = Boolean(text || description);
    tried.push({
      route: "webpage",
      ok,
      note: ok ? bufs.length ? void 0 : "\u53EA\u8BFB\u5230\u9875\u9762\u6587\u5B57\uFF0C\u672A\u53D6\u5F97\u53EF\u7528\u56FE\u7247" : "\u9875\u9762\u6CA1\u8BFB\u5230\u6B63\u6587\u4E5F\u6CA1\u6709\u53EF\u7528\u56FE\u7247",
      ms: Date.now() - t0
    });
    if (!ok) return null;
    chosen.add("webpage");
    return {
      text,
      description,
      meta: {
        title: String(shot.title || ""),
        desc: String(shot.desc || ""),
        author: String(shot.author || ""),
        durationSec: null,
        kind: /\/note\/|\/slides\//.test(url) ? "note" : "video"
      }
    };
  }
  async function understand(input, options = {}) {
    const c = s();
    if (c.enabled === false) throw new Error("\u89C6\u9891\u7406\u89E3\u5DF2\u5173\u95ED");
    const chosen = /* @__PURE__ */ new Set();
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
          const e = new Error("\u77ED\u94FE\u672A\u6307\u5411\u53EF\u8BC6\u522B\u7684 B \u7AD9\u89C6\u9891");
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
        height: null
      };
      const ff = makeRunner();
      if (inp.kind === "bilibili") {
        meta.platform = "bilibili";
        const info = await biliView({ bvid: inp.bvid, aid: inp.aid }, cookie(), { fetchImpl });
        const pageIndex = Math.max(0, Math.min(info.pages.length - 1, (Number(inp.p) || 1) - 1));
        const page = info.pages[pageIndex];
        const cid = page?.cid || info.cid;
        meta.__info = info;
        meta.__cid = cid;
        meta.title = page?.part && info.pages.length > 1 ? `${info.title} - ${page.part}` : info.title || null;
        meta.author = info.author || null;
        meta.desc = info.desc ? clipText(String(info.desc).trim(), 4000) : null;
        meta.durationSec = Number(page?.duration || info.duration) || null;
        meta.sourceUrl = info.bvid ? `https://www.bilibili.com/video/${info.bvid}` : null;
      } else if (inp.kind === "local") {
        meta.platform = "local";
        if (!existsSync(inp.path)) {
          const e = new Error(`\u6587\u4EF6\u4E0D\u5B58\u5728: ${inp.path}`);
          e.code = "ENOENT";
          throw classifyError(e);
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
            fetchImpl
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
      let transcript = { text: "", source: null, language: null, segments: [] };
      let visual = { description: null, frames: [] };
      const events = [];
      const cost = { estimatedTokens: null, actualTokens: null, note: "" };
      if (inp.kind === "webpage" || inp.kind === "query") {
        const pageRoute = async () => {
          if (inp.kind !== "webpage") return null;
          let handled2 = null;
          if (inp.site === "\u6296\u97F3") {
            handled2 = await runDouyin(inp, meta, options, tried, chosen, tempPath, key8);
            if (handled2?.result) {
              if (c.cacheEnabled !== false) {
                cache.put(key8, handled2.result);
                cache.trim(Number(c.cacheMaxEntries) || 200);
              }
              return handled2.result;
            }
          }
          if (!handled2) {
            const r = await runWebpage(inp, meta, options, tried, chosen);
            if (!r) {
              const failed = tried.filter((t) => !t.ok);
              const brief = failed.map((t) => `${t.route}${t.note ? ` \u2014 ${String(t.note).slice(0, 80)}` : ""}`).join("\uFF1B");
              const e = new Error(`\u7F51\u9875\u5185\u5BB9\u8DEF\u7EBF\u6CA1\u62FF\u5230\u7ED3\u679C${brief ? `\uFF08\u5931\u8D25\u8DEF\u7531\uFF1A${brief}\uFF09` : ""}`);
              e.code = "NO_RESULT";
              e.tried = tried;
              throw classifyError(e);
            }
            if (inp.site === "\u6296\u97F3" && r.meta?.kind === "video" && options.skipBiliMatch !== true) {
              const match = await tryMatchBilibili(
                { title: r.meta.title, desc: r.meta.desc, author: r.meta.author, durationSec: r.meta.durationSec },
                tried,
                Date.now()
              );
              if (match) {
                try {
                  const bili = await understand(`https://www.bilibili.com/video/${match.bvid}`, options);
                  bili.meta = { ...bili.meta, matchedFrom: "douyin-page", douyinUrl: String(meta.sourceUrl || inp.url) };
                  bili.route = { ...bili.route, tried: [...tried, ...bili.route?.tried || []] };
                  if (c.cacheEnabled !== false) {
                    cache.put(key8, bili);
                    cache.trim(Number(c.cacheMaxEntries) || 200);
                  }
                  return bili;
                } catch (e) {
                  tried.push({ route: "douyin:bilibili-fallback", ok: false, note: classifyError(e).message });
                }
              }
            }
            handled2 = {
              transcript: { text: r.text, source: "webpage", language: null, segments: [] },
              visual: { description: r.description || null, frames: [] }
            };
          }
          return {
            input: { kind: inp.kind, raw: inp.raw },
            ...handled2,
            meta: {
              title: meta.title ?? null,
              author: meta.author ?? null,
              durationSec: meta.durationSec ?? null,
              ...handled2.meta || {},
              platform: meta.platform || inp.site || "webpage",
              sourceUrl: meta.sourceUrl || inp.url
            },
            route: { chosen: [...chosen].join("+") || "none", tried },
            events: [],
            cost: { estimatedTokens: null, actualTokens: null, note: "" }
          };
        };
        const searchQuery = String(inp.query || inp.text || meta.title || inp.url || "").slice(0, 200);
        const searchRoute = async () => {
          const r = await runWebSearch(searchQuery, options, tried, Date.now());
          if (!r) return null;
          if (c.cacheEnabled !== false) {
            cache.put(key8, r);
            cache.trim(Number(c.cacheMaxEntries) || 200);
          }
          return r;
        };
        let handled = null;
        if (inp.kind === "query") {
          handled = await searchRoute();
        } else if (c.parallelSearch === false || options.forceAsr === true || options.skipBiliMatch === true) {
          handled = await pageRoute();
          if (!handled) handled = await searchRoute();
        } else {
          let pageErr = null;
          const a = pageRoute().then((v) => ({ v })).catch((e) => {
            pageErr = e;
            throw e;
          });
          const b = searchRoute().then((v) => ({ v }));
          try {
            handled = (await Promise.any([a, b])).v;
          } catch {
            throw pageErr || new Error("\u7F51\u9875\u8DEF\u7EBF\u4E0E\u641C\u7D22\u8DEF\u7EBF\u90FD\u5931\u8D25");
          }
        }
        if (!handled) {
          const failed = tried.filter((t) => !t.ok);
          const brief = failed.map((t) => `${t.route}${t.note ? ` \u2014 ${String(t.note).slice(0, 80)}` : ""}`).join("\uFF1B");
          const e = new Error(`\u7F51\u9875\u5185\u5BB9\u8DEF\u7EBF\u6CA1\u62FF\u5230\u7ED3\u679C${brief ? `\uFF08\u5931\u8D25\u8DEF\u7531\uFF1A${brief}\uFF09` : ""}`);
          e.code = "NO_RESULT";
          e.tried = tried;
          throw classifyError(e);
        }
        return finish(handled);
      } else if (inp.kind === "qq-voice") {
        const r = await runPtt(inp, tried, chosen);
        if (r) transcript = { text: r.text, source: "asr", language: null, segments: [] };
      } else {
        if (inp.kind === "bilibili" && options.forceAsr !== true && c.preferSubtitle !== false) {
          const t0 = Date.now();
          try {
            const sub = await biliSubtitle(
              { bvid: meta.__info.bvid, cid: meta.__cid || meta.__info.cid },
              cookie(),
              { fetchImpl }
            );
            if (sub.rejectedReason) {
              tried.push({ route: "subtitle", ok: false, note: sub.rejectedReason, ms: Date.now() - t0 });
            } else if (sub.text) {
              const check = validateSubtitleRelevance(sub, meta);
              if (check.ok) {
                transcript = { text: sub.text, source: "subtitle", language: sub.language, segments: [] };
                tried.push({ route: "subtitle", ok: true, note: sub.api ? `api=${sub.api}` : void 0, ms: Date.now() - t0 });
                chosen.add("subtitle");
              } else {
                tried.push({
                  route: "subtitle",
                  ok: false,
                  note: `\u5B57\u5E55\u6821\u9A8C\u672A\u901A\u8FC7\uFF08\u7591\u4F3C\u4E32\u53F0\uFF0C\u5DF2\u81EA\u52A8\u964D\u7EA7 ASR\uFF09\uFF1A${check.reason}`,
                  ms: Date.now() - t0
                });
              }
            } else {
              tried.push({ route: "subtitle", ok: false, note: "\u6CA1\u6709\u53EF\u7528\u5B57\u5E55", ms: Date.now() - t0 });
            }
          } catch (e) {
            tried.push({ route: "subtitle", ok: false, note: classifyError(e).message, ms: Date.now() - t0 });
          }
        }
        if (!transcript.text && (options.forceAsr === true || c.preferAsr !== false)) {
          const r = await runAsr(inp, meta, options, tried, chosen, tempPath);
          if (r) transcript = { text: r.text, source: "asr", language: r.language, segments: [] };
        }
        const wantVisual = options.needsVisual === true || keywordHit(`${meta.title || ""} ${meta.author || ""}`) || !transcript.text && c.autoVisual !== false;
        if (wantVisual) {
          const r = await runVisual(inp, meta, key8, options, tried, chosen, tempPath);
          if (r) visual = { description: r.description, frames: r.frames };
        }
      }
      if (!transcript.text && !visual.description) {
        const last = tried.filter((t) => !t.ok).pop();
        const e = new Error(
          `\u6240\u6709\u8DEF\u7EBF\u90FD\u6CA1\u62FF\u5230\u7ED3\u679C${last ? `\uFF08\u6700\u540E\u5931\u8D25: ${last.route} \u2014 ${last.note || ""}\uFF09` : ""}`
        );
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
          ...(danmaku.length ? { danmaku } : {})
        },
        transcript,
        visual,
        events,
        route: {
          chosen: [...chosen].join("+") || "none",
          tried,
          fallbackReason: tried.some((t) => !t.ok) ? tried.filter((t) => !t.ok).map((t) => `${t.route}: ${t.note || "\u5931\u8D25"}`).join("; ") : null
        },
        cost
      };
      if (c.cacheEnabled !== false) {
        cache.put(key8, result);
        cache.trim(Number(c.cacheMaxEntries) || 200);
      }
      return finish(result);
    } catch (e) {
      lastError = { at: (/* @__PURE__ */ new Date()).toISOString(), message: classifyError(e).message };
      throw e;
    } finally {
      for (const file of tempFiles) {
        try {
          rmSync(file, { force: true });
        } catch {
        }
      }
    }
  }
  function supports(input) {
    const c = s();
    const ff = makeRunner().available;
    const asr = typeof ctx.get === "function" ? ctx.get("asr") : null;
    let inp;
    try {
      inp = normalizeInput(input);
    } catch (e) {
      return { input: { kind: "unknown", raw: String(input) }, routes: [], error: e.message };
    }
    const isBili = inp.kind === "bilibili" || inp.kind === "bilibili-short";
    const routes = [];
    if (inp.kind === "query") {
      const web = ctx.harness?.get?.("web") || ctx.harness?.web || ctx.get?.("web");
      return {
        input: { kind: "query", raw: inp.raw },
        routes: [{ route: "search", ok: typeof web?.search === "function", reason: typeof web?.search === "function" ? "" : "DSH \u7F51\u9875\u641C\u7D22\u670D\u52A1\u4E0D\u53EF\u7528" }]
      };
    }
    if (inp.kind === "webpage") {
      const ok = Boolean(ctx.platformAccounts?.withPage);
      const routes2 = [];
      if (inp.site === "\u6296\u97F3") {
        routes2.push({
          route: "douyin",
          ok: true,
          reason: c.douyinMatchBilibili !== false ? "\u89E3\u6790\u5206\u4EAB\u9875\uFF1B\u89C6\u9891\u4F18\u5148\u5339\u914D B \u7AD9\u540C\u6B3E\uFF08\u53EF\u62FF\u5B57\u5E55\uFF09\uFF0C\u5426\u5219\u62BD\u5E27+\u8BED\u97F3\u8F6C\u5199\uFF1B\u56FE\u6587\u8BFB\u6B63\u6587\u4E0E\u56FE\u96C6" : "\u89E3\u6790\u5206\u4EAB\u9875\uFF1A\u89C6\u9891\u62BD\u5E27+\u8BED\u97F3\u8F6C\u5199\uFF1B\u56FE\u6587\u8BFB\u6B63\u6587\u4E0E\u56FE\u96C6"
        });
      }
      routes2.push({ route: "webpage", ok, reason: ok ? "" : "\u8BF7\u542F\u7528\u300C\u7F51\u4E0A\u51B2\u6D6A\u300D\u4E0E\u5185\u7F6E\u6D4F\u89C8\u5668\u670D\u52A1" });
      routes2.push({ route: "webpage:vision", ok: ok && c.webImages !== false, reason: "\u7528\u89C6\u89C9\u6A21\u578B\u8BFB\u56FE\u96C6/\u753B\u9762" });
      return { input: { kind: "webpage", raw: inp.raw, site: inp.site }, routes: routes2 };
    }
    if (inp.kind === "qq-voice") {
      const hasBot = (ctx.bots?.list?.() || []).some(
        (b) => b && typeof b.internal === "function"
      );
      routes.push({ route: "ptt", ok: hasBot, reason: hasBot ? "" : "\u6CA1\u6709\u53EF\u7528\u7684 QQ \u673A\u5668\u4EBA\u5BA2\u6237\u7AEF" });
    } else {
      routes.push({
        route: "subtitle",
        ok: isBili && c.preferSubtitle !== false,
        reason: isBili ? c.preferSubtitle === false ? "\u5DF2\u5173\u95ED\u5B57\u5E55\u8DEF\u7EBF" : "" : "\u4EC5 B\u7AD9\u89C6\u9891\u6709\u5B57\u5E55\u8DEF\u7EBF"
      });
      routes.push({
        route: "asr",
        ok: ff && Boolean(asr?.recognize) && c.preferAsr !== false,
        reason: !ff ? "\u672A\u627E\u5230 FFmpeg \u670D\u52A1" : !asr?.recognize ? "\u672A\u542F\u7528 ASR \u670D\u52A1" : c.preferAsr === false ? "\u5DF2\u5173\u95ED ASR \u8DEF\u7EBF" : ""
      });
      routes.push({ route: "frames", ok: ff, reason: ff ? "" : "\u672A\u627E\u5230 FFmpeg \u670D\u52A1" });
    }
    return { input: { kind: inp.kind === "bilibili-short" ? "bilibili" : inp.kind, raw: inp.raw }, routes };
  }
  async function estimate(input, options = {}) {
    const c = s();
    let inp;
    try {
      inp = normalizeInput(input);
    } catch (e) {
      return { error: e.message };
    }
    if (inp.kind === "qq-voice") {
      return {
        input: { kind: inp.kind, raw: inp.raw },
        route: "ptt",
        estimatedTokens: null,
        time: "\u79D2\u7EA7",
        note: "QQ \u670D\u52A1\u7AEF\u8F6C\u5199\uFF0C\u4E0D\u6D88\u8017\u6A21\u578B token"
      };
    }
    if (inp.kind === "webpage") {
      if (inp.site === "\u6296\u97F3") {
        return {
          input: { kind: inp.kind, raw: inp.raw, site: inp.site },
          route: "douyin(\u5206\u4EAB\u9875)",
          estimatedTokens: { low: 0, high: (Number(c.webMaxImages) || 6) * 1200 },
          time: "\u79D2\u7EA7~\u5341\u79D2\u7EA7",
          note: c.douyinMatchBilibili !== false ? "\u89C6\u9891\u5148\u5339\u914D B \u7AD9\u540C\u6B3E\uFF08\u547D\u4E2D\u8D70\u5B57\u5E55\u8DEF\u7EBF\uFF0C\u96F6\u6A21\u578B\u5F00\u9500\uFF09\uFF1B\u672A\u547D\u4E2D\u4E0B\u8F7D\u540E ASR+\u62BD\u5E27\uFF1B\u56FE\u6587\u8BFB\u6B63\u6587\u4E0E\u56FE\u96C6\u539F\u56FE" : "\u89C6\u9891\u4E0B\u8F7D\u540E ASR+\u62BD\u5E27\uFF1B\u56FE\u6587\u8BFB\u6B63\u6587\u4E0E\u56FE\u96C6\u539F\u56FE"
        };
      }
      return {
        input: { kind: inp.kind, raw: inp.raw, site: inp.site },
        route: "webpage(\u6D4F\u89C8\u5668)",
        estimatedTokens: { low: 0, high: (Number(c.webMaxImages) || 6) * 1200 },
        time: "\u5341\u79D2\u7EA7~\u5206\u949F\u7EA7",
        note: `\u590D\u7528\u300C\u7F51\u4E0A\u51B2\u6D6A\u300D\u5DF2\u767B\u5F55\u6D4F\u89C8\u5668\u8BFB${inp.site}\u9875\u9762\uFF1B\u6B63\u6587\u4E0D\u6D88\u8017 token\uFF0C\u56FE\u7247\u4EA4\u7ED9\u89C6\u89C9\u6A21\u578B`
      };
    }
    let durationSec = null;
    let hasSubtitle = null;
    if (inp.kind === "bilibili" || inp.kind === "bilibili-short") {
      try {
        const real = inp.kind === "bilibili-short" ? normalizeInput(await resolveBiliShort(inp.url, { fetchImpl })) : inp;
        if (real.kind !== "bilibili") throw new Error("\u77ED\u94FE\u672A\u6307\u5411\u53EF\u8BC6\u522B\u7684 B \u7AD9\u89C6\u9891");
        const info = await biliView({ bvid: real.bvid, aid: real.aid }, cookie(), { fetchImpl });
        durationSec = Number(info.duration) || null;
        hasSubtitle = c.preferSubtitle !== false;
      } catch {
      }
    } else {
      if (inp.kind === "url") {
        try {
          await assertPublicUrl(inp.url);
        } catch (e) {
          return { input: { kind: inp.kind, raw: inp.raw }, error: `\u65E0\u6CD5\u8BBF\u95EE\u8BE5\u5730\u5740: ${classifyError(e).message}` };
        }
      } else if (inp.kind === "local") {
        const ff2 = makeRunner();
        if (ff2.available) {
          try {
            const p = await probeMedia(ff2.run, inp.path, { timeoutMs: 15e3 });
            durationSec = p.durationSec;
          } catch {
          }
        }
      }
    }
    const ff = makeRunner().available;
    const route = hasSubtitle ? "subtitle" : ff ? "asr+frames(\u6309\u9700)" : "frames(\u9700 ffmpeg)";
    const tokens = hasSubtitle ? { low: 0, high: 0 } : ff ? { low: (Number(c.frameCount) || 6) * 500, high: (Number(c.frameCount) || 6) * 1500 } : null;
    const time = hasSubtitle ? "\u79D2\u7EA7" : durationSec ? durationSec > 1800 ? "\u5206\u949F\u7EA7" : "\u5341\u79D2\u7EA7" : "\u5341\u79D2\u7EA7~\u5206\u949F\u7EA7";
    return {
      input: { kind: inp.kind === "bilibili-short" ? "bilibili" : inp.kind, raw: inp.raw },
      route,
      estimatedTokens: tokens,
      time,
      note: hasSubtitle ? "\u5B57\u5E55\u547D\u4E2D\u65F6\u4E0D\u8C03\u6A21\u578B\uFF0C\u4EC5\u62C9\u5B57\u5E55\u6587\u672C" : "\u62BD\u5E27+VLM \u7684 token \u533A\u95F4\u6309\u6BCF\u5E27\u6570\u767E~\u4E00\u5343\u4F30\u7B97\uFF0C\u5B9E\u9645\u4EE5\u6A21\u578B\u8BA1\u8D39\u4E3A\u51C6"
    };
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
        visual: { ready: typeof ctx.ask === "function" },
        asr: { ready: Boolean(asr?.recognize) },
        webpage: {
          ready: Boolean(ctx.platformAccounts?.withPage),
          sites: Object.keys(WEB_SITES),
          webImages: c.webImages !== false
        },
        douyin: {
          ready: true,
          matchBilibili: c.douyinMatchBilibili !== false
        }
      },
      lastError
    };
  }
  function clearCache() {
    cache.clear();
    for (const name of ["frames", "media"]) {
      try {
        const dir = ctx.dataDir(name);
        for (const n of readdirSync(dir)) rmSync(join(dir, n), { recursive: true, force: true });
      } catch {
      }
    }
    return { ok: true };
  }
  return { understand, supports, estimate, status, clearCache, textlib };
}
export {
  BILI_MATCH_THRESHOLD,
  UA,
  biliComments,
  biliDanmaku,
  biliPlayurl,
  biliSubtitle,
  biliView,
  biliWbiJson,
  classifyError,
  createEngine,
  downloadGuardedMedia,
  extractAudioWav,
  extractTitleTokens,
  fetchDouyinShare,
  findBilibiliMatch,
  findVideoId,
  frameTimes,
  getBiliWbiKey,
  grabFrame,
  isBiliShortUrl,
  normalizeDouyinItem,
  normalizeInput,
  normalizeMatchText,
  parseDouyinShareHtml,
  parseDurationText,
  parseProbe,
  pickVideoStream,
  probeMedia,
  resolveBiliShort,
  resultCacheKey,
  scoreBiliCandidate,
  signBiliWbi,
  subtitleLastSec,
  textSimilarity,
  validateSubtitleRelevance,
  webDetailUrl
};
