import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
const execFileAsync = promisify(execFile);
const SENSITIVE_KEY = /cookie|token|secret|password|authorization|signature|ms[-_ ]?token|session/i;
const TRACKING_PARAM = /^(utm_|spm_|share_|from_|vd_source$|unique_k$|msToken$|token$|signature$|sign$)/i;
const DEFAULT_HANDOFF_SESSION = "bot:\u6885\u4E3D";
function sha(value) {
  return createHash("sha256").update(String(value ?? "")).digest("hex");
}
function compact(value) {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}
function tokens(value) {
  const s = String(value ?? "").toLowerCase();
  const words = s.match(/[a-z0-9_]{2,}/g) || [];
  const cjk = s.match(/[\u4e00-\u9fff]+/g) || [];
  const bigrams = [];
  for (const seg of cjk) {
    for (let i = 0; i < seg.length - 1; i++) bigrams.push(seg.slice(i, i + 2));
  }
  return [.../* @__PURE__ */ new Set([...words, ...bigrams])];
}
function overlap(a, b) {
  if (!a.length || !b.length) return 0;
  const setB = new Set(b);
  let inter = 0;
  for (const x of a) if (setB.has(x)) inter++;
  return 2 * inter / (a.length + b.length);
}
function normalizeUrl(value) {
  try {
    const u = new URL(String(value ?? "").trim());
    for (const key of [...u.searchParams.keys()]) {
      if (TRACKING_PARAM.test(key)) u.searchParams.delete(key);
    }
    u.hash = "";
    return u.toString().replace(/\/$/, "");
  } catch {
    return compact(value).replace(/[?#].*$/, "");
  }
}
function sanitize(value, depth = 0) {
  if (value == null) return value;
  if (typeof value !== "object") return value;
  if (depth > 8) return "[depth-limit]";
  if (Array.isArray(value)) return value.slice(0, 200).map((v) => sanitize(v, depth + 1));
  const out = {};
  for (const [key, val] of Object.entries(value)) {
    out[key] = SENSITIVE_KEY.test(key) ? "[redacted]" : sanitize(val, depth + 1);
  }
  return out;
}
function yamlScalar(value) {
  if (value == null) return '""';
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return JSON.stringify(String(value));
}
function yamlArray(values) {
  if (!values.length) return "[]";
  return "[" + values.map((v) => JSON.stringify(String(v))).join(", ") + "]";
}
function parseFrontMatter(text) {
  const normalized = String(text || "").replace(/\r\n/g, "\n");
  const start = normalized.startsWith("---\n") ? 4 : -1;
  const end = start >= 0 ? normalized.indexOf("\n---\n", start) : -1;
  if (start < 0 || end < 0) return { meta: {}, body: normalized };
  const head = normalized.slice(start, end);
  const body = normalized.slice(end + 5).replace(/^\n/, "");
  const meta = {};
  let currentArray = null;
  for (const line of head.split("\n")) {
    const arr = line.match(/^\s*-\s+(.*)$/);
    if (arr && currentArray) {
      if (!Array.isArray(meta[currentArray])) meta[currentArray] = [];
      meta[currentArray].push(parseScalar(arr[1]));
      continue;
    }
    const kv = line.match(/^([A-Za-z_][A-Za-z0-9_]*):\s*(.*)$/);
    if (!kv) continue;
    const key = kv[1];
    const raw = kv[2].trim();
    currentArray = null;
    if (!raw) {
      meta[key] = [];
      currentArray = key;
    } else {
      meta[key] = parseScalar(raw);
    }
  }
  return { meta, body };
}
function parseScalar(raw) {
  const s = String(raw).trim();
  if (s.startsWith('"') && s.endsWith('"')) {
    try {
      return JSON.parse(s);
    } catch {
      return s.slice(1, -1);
    }
  }
  if (s === "true") return true;
  if (s === "false") return false;
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
  return s;
}
function dateParts(iso) {
  const d = new Date(iso);
  const y = String(d.getFullYear());
  const m = String(d.getMonth() + 1).padStart(2, "0");
  return { y, m };
}
function asciiSlug(value) {
  const parts = String(value || "").toLowerCase().match(/[a-z0-9]+/g);
  return parts && parts.length ? parts.slice(0, 3).join("-") : "";
}
function sourceTypeOf(inp, meta) {
  const p = String(meta?.platform || inp?.site || "");
  const kind = String(inp?.kind || "");
  if (/抖音|douyin/i.test(p) || /douyin/i.test(kind)) return "douyin";
  if (/b站|bilibili/i.test(p) || kind.startsWith("bilibili")) return "bilibili";
  if (/小红书|xiaohongshu|xhs/i.test(p)) return "xiaohongshu";
  if (kind === "qq-voice" || /语音|ptt/i.test(p)) return "ptt";
  if (kind === "query") return "query";
  if (kind === "local") return "local";
  return "webpage";
}
function contentKindOf(result, meta) {
  const src = String(result?.transcript?.source || "");
  if (src === "subtitle") return "subtitle";
  if (src === "asr") return "asr";
  if (src === "douyin") return "douyin_text";
  if (src === "webpage") return String(meta?.kind || "") === "video" ? "page_summary" : "page_article";
  if (String(result?.visual?.description || "")) return "visual";
  return "search_result";
}
function confidenceOf(kind) {
  if (kind === "subtitle") return "high";
  if (kind === "asr" || kind === "page_article" || kind === "douyin_text") return "medium";
  if (kind === "visual" || kind === "page_summary") return "medium";
  return "low";
}
function limitationOf(kind) {
  if (kind === "page_summary") return ["\u5206\u4EAB\u9875\u672A\u62FF\u5230\u5B8C\u6574\u5B57\u5E55\uFF0C\u6B63\u6587\u53EF\u80FD\u6765\u81EA\u9875\u9762\u6458\u8981\u6216\u7F51\u9875\u641C\u7D22"];
  if (kind === "asr") return ["\u8BED\u97F3\u8F6C\u5199\u7531\u6A21\u578B\u751F\u6210\uFF0C\u53EF\u80FD\u5B58\u5728\u8BEF\u5B57\u6216\u6F0F\u53E5"];
  if (kind === "subtitle") return ["\u5B57\u5E55\u6765\u81EA\u5E73\u53F0\uFF0C\u53EF\u80FD\u4E0E\u753B\u9762\u4E0D\u5B8C\u5168\u4E00\u81F4"];
  if (kind === "visual") return ["\u4EC5\u62FF\u5230\u753B\u9762\u63CF\u8FF0\uFF0C\u6CA1\u6709\u8BED\u97F3\u6216\u5B57\u5E55"];
  if (kind === "search_result") return ["\u6B63\u6587\u6765\u81EA\u7F51\u9875\u641C\u7D22\uFF0C\u53EF\u80FD\u4E0E\u539F\u59CB\u53D1\u5E03\u9875\u6709\u504F\u5DEE"];
  return [];
}
function keyPointsOf(result) {
  const provided = result?.meta?.key_points || result?.keyPoints || result?.meta?.keyPoints;
  if (Array.isArray(provided) && provided.length) {
    return provided.slice(0, 6).map((v) => compact(v).slice(0, 200));
  }
  return [];
}
function tagsOf(result, inp, meta, sourceType, contentKind) {
  const raw = String(inp?.raw || inp?.text || "");
  const hashtags = [...raw.matchAll(/#([^\s#]{1,24})/g)].map((m) => m[1]);
  const provided = result?.meta?.tags || result?.tags || [];
  const extra = Array.isArray(provided) ? provided : [];
  return [...new Set(
    [sourceType, contentKind, meta.author, ...hashtags, ...extra].map((v) => compact(v)).filter(Boolean).slice(0, 12)
  )];
}
function relative(file, root) {
  return String(file).replace(/\\/g, "/").replace(root.replace(/\\/g, "/"), "").replace(/^\//, "");
}
function createTextLib(options) {
  const readConfig = () => {
    if (typeof options.config === "function") return options.config() || {};
    return options.config || {};
  };
  const log = options.log || (() => {
  });
  function dataRootOf(start) {
    let cur = resolve(start);
    for (let i = 0; i < 10; i++) {
      if (basename(cur).toLowerCase() === "data") return cur;
      const parent = dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
    return dirname(cur);
  }
  const configuredRoot = options.root || readConfig().textlibRoot;
  const root = resolve(
    configuredRoot || (options.ctx?.dataDir ? join(dataRootOf(options.ctx.dataDir()), "textlib") : resolve(process.cwd(), "textlib"))
  );
  const dirs = {
    root,
    items: join(root, "items"),
    raw: join(root, "raw"),
    index: join(root, "index"),
    exports: join(root, "exports"),
    state: join(root, "state"),
    history: join(root, "state", "history"),
    trash: join(root, "state", "trash")
  };
  const files = {
    index: join(dirs.index, "index.json"),
    bySource: join(dirs.index, "by-source.json"),
    byTag: join(dirs.index, "by-tag.json"),
    catalog: join(dirs.index, "index.md"),
    identities: join(dirs.state, "identities.json"),
    events: join(dirs.state, "events.jsonl")
  };
  function ensure() {
    for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true });
  }
  ensure();
  function limits() {
    const c = readConfig();
    return {
      enabled: c.textlibEnabled !== false && c.archiveEnabled !== false,
      maxFiles: Number(c.textlibMaxFiles) || 500,
      maxMB: Number(c.textlibMaxMB) || 200,
      ttlDays: Number(c.textlibTtlDays) || 90,
      trashDays: Number(c.textlibTrashDays) || 7
    };
  }
  function readJson(file, fallback) {
    try {
      return JSON.parse(readFileSync(file, "utf8"));
    } catch {
      return fallback;
    }
  }
  function writeJson(file, value) {
    mkdirSync(join(file, ".."), { recursive: true });
    const tmp = file + ".tmp";
    writeFileSync(tmp, JSON.stringify(value, null, 2), "utf8");
    renameSync(tmp, file);
  }
  function appendEvent(event) {
    try {
      ensure();
      writeFileSync(files.events, JSON.stringify({ at: (/* @__PURE__ */ new Date()).toISOString(), ...event }) + "\n", { flag: "a", encoding: "utf8" });
    } catch (e) {
      log(`[textlib] \u4E8B\u4EF6\u65E5\u5FD7\u5199\u5165\u5931\u8D25: ${e.message}`);
    }
  }
  function loadIndex() {
    const data = readJson(files.index, { items: [] });
    return Array.isArray(data.items) ? data.items : [];
  }
  function loadIdentities() {
    const data = readJson(files.identities, {});
    return data && typeof data === "object" && !Array.isArray(data) ? data : {};
  }
  function catalogMarkdown(items) {
    const sorted = [...items].sort((a, b) => String(b.ingested_at || "").localeCompare(String(a.ingested_at || "")));
    const lines = [
      "# \u672C\u5730\u6587\u672C\u5E93\u76EE\u5F55",
      "",
      `\u5171 ${sorted.length} \u6761\u3002\u5148\u6309\u6807\u9898/\u6458\u8981/\u6807\u7B7E\u5224\u65AD\u662F\u5426\u76F8\u5173\uFF0C\u518D\u6253\u5F00\u8DEF\u5F84\u8BFB\u5168\u6587\u3002`,
      ""
    ];
    for (const it of sorted) {
      const tags = Array.isArray(it.tags) && it.tags.length ? it.tags.join(" / ") : "-";
      lines.push(
        `- [${it.id}] ${it.title || "\u672A\u547D\u540D"} \u2014 ${compact(it.summary).slice(0, 100)} \u2014 [${tags}] \u2014 \`${it.path || ""}\``
      );
    }
    return lines.join("\n") + "\n";
  }
  function saveIndex(items) {
    ensure();
    writeJson(files.index, { version: 1, updatedAt: (/* @__PURE__ */ new Date()).toISOString(), items });
    const bySource = {};
    const byTag = {};
    for (const it of items) {
      const s = String(it.source_type || "unknown");
      (bySource[s] ||= []).push(it.id);
      for (const tag of Array.isArray(it.tags) ? it.tags : []) {
        ;
        (byTag[String(tag)] ||= []).push(it.id);
      }
    }
    writeJson(files.bySource, bySource);
    writeJson(files.byTag, byTag);
    writeFileSync(files.catalog, catalogMarkdown(items), "utf8");
    writeJson(files.identities, loadIdentities());
  }
  function renderMarkdown(meta) {
    const bodyHeading = meta.content_kind === "subtitle" || meta.content_kind === "asr" ? "## 字幕" : "## 正文";
    const lines = [
      "---",
      `id: ${yamlScalar(meta.id)}`,
      `title: ${yamlScalar(meta.title)}`,
      `slug: ${yamlScalar(meta.slug)}`,
      `source_type: ${yamlScalar(meta.source_type)}`,
      `source_url: ${yamlScalar(meta.source_url)}`,
      `canonical_url: ${yamlScalar(meta.canonical_url)}`,
      `platform: ${yamlScalar(meta.platform)}`,
      `author: ${yamlScalar(meta.author)}`,
      `created_at: ${yamlScalar(meta.created_at)}`,
      `ingested_at: ${yamlScalar(meta.ingested_at)}`,
      `last_accessed_at: ${yamlScalar(meta.last_accessed_at)}`,
      `route: ${yamlScalar(meta.route)}`,
      `content_kind: ${yamlScalar(meta.content_kind)}`,
      `confidence: ${yamlScalar(meta.confidence)}`,
      `language: ${yamlScalar(meta.language)}`,
      `word_count: ${yamlScalar(meta.word_count)}`,
      `content_hash: ${yamlScalar(meta.content_hash)}`,
      `identity_hash: ${yamlScalar(meta.identity_hash)}`,
      `revision: ${yamlScalar(meta.revision)}`,
      `pinned: ${yamlScalar(Boolean(meta.pinned))}`,
      `sensitivity: ${yamlScalar(meta.sensitivity || "normal")}`,
      `tags: ${yamlArray(meta.tags || [])}`,
      `entities: ${yamlArray(meta.entities || [])}`,
      `summary: ${yamlScalar(meta.summary)}`,
      ...(meta.key_points?.length ? ["key_points:", ...meta.key_points.map((v) => `  - ${yamlScalar(v)}`)] : ["key_points: []"]),
      ...(meta.limitations?.length ? ["limitations:", ...meta.limitations.map((v) => `  - ${yamlScalar(v)}`)] : ["limitations: []"]),
      `duplicate_of: ${yamlScalar(meta.duplicate_of || "")}`,
      `related_ids: ${yamlArray(meta.related_ids || [])}`,
      "---",
      "",
      `# ${meta.title || "\u672A\u547D\u540D\u5185\u5BB9"}`,
      ""
    ];
    const desc = String(meta.desc || "").trim();
    if (desc && compact(desc) !== compact(meta.title) && !String(meta.text || "").includes(desc.slice(0, 40))) {
      lines.push("## 视频简介", desc, "");
    }
    lines.push(bodyHeading, meta.text || "\uFF08\u672A\u62FF\u5230\u6B63\u6587\u6216\u5B57\u5E55\uFF09", "");
    if (Array.isArray(meta.comments) && meta.comments.length) {
      lines.push(
        "## 高赞评论",
        ...meta.comments.map((c) => `- [赞${Number(c.like) || 0}] ${c.uname ? `${c.uname}：` : ""}${c.message}`),
        ""
      );
    }
    if (Array.isArray(meta.danmaku) && meta.danmaku.length) {
      lines.push(
        "## 热门弹幕",
        ...meta.danmaku.map((d) => `- [${d.stamp || "00:00"}] ${d.text}`),
        ""
      );
    }
    if (meta.visual && meta.visual.trim() && meta.visual.trim() !== "（无画面描述）") {
      lines.push("## 画面描述", meta.visual.trim(), "");
    }
    return lines.join("\n");
  }
  function extractBetterTitle(rawTitle, text) {
    const cleaned = compact(rawTitle);
    if (cleaned && !/^https?:\/\//i.test(cleaned)) return cleaned.slice(0, 140);
    const body = String(text || "");
    // Douyin webpage text pattern: "内容由AI生成\n展开\n<real title>"
    const m1 = body.match(/内容由AI生成[\r\n]+(?:展开[\r\n]+)?([^\r\n]{4,160})/);
    if (m1 && m1[1] && !/^https?:\/\//i.test(m1[1].trim())) {
      return compact(m1[1].replace(/#\S+/g, "")).slice(0, 100);
    }
    // Douyin chapter summary fallback: "章节要点\n<first sentence>"
    const m2 = body.match(/章节要点[\r\n]+([^\r\n]{6,140})/);
    if (m2 && m2[1]) {
      return compact(m2[1]).slice(0, 100);
    }
    return cleaned.slice(0, 140) || "\u672A\u547D\u540D\u5185\u5BB9";
  }
  function extractBetterAuthor(rawAuthor, text) {
    const cleaned = compact(rawAuthor);
    if (cleaned) return cleaned.slice(0, 60);
    const body = String(text || "");
    const m = body.match(/发布时间：[^\r\n]+[\r\n]+([^\r\n]{1,40})[\r\n]+(?:粉丝|获赞|关注)/);
    if (m && m[1]) return compact(m[1]).slice(0, 60);
    return "";
  }
  function stripDouyinWebNoise(rawText, sourceType) {
    const lines = String(rawText || "").split(/\r?\n/);
    const isDouyinWeb =
      sourceType === "douyin" ||
      lines.some((l) => l.trim() === "开启读屏标签" || l.trim() === "页面文字：开启读屏标签");
    if (!isDouyinWeb) return String(rawText || "");
    const noiseExact = new Set([
      "开启读屏标签", "页面文字：开启读屏标签", "读屏标签已关闭",
      "精选", "推荐", "AI抖音", "关注", "朋友", "我的", "直播", "放映厅", "短剧", "小游戏",
      "搜索", "更多", "壁纸", "通知", "消息", "投稿", "登录", "00:00 / 00:00", "下一章",
      "因浏览器限制，当前为静音", "打开声音", "倍速", "智能", "清屏", "连播",
      "个人观点，仅供参考", "作者声明：个人观点，仅供参考", "内容由AI生成",
      "展开", "举报", "分享", "回复", "点击加载更多", "请先登录后发表评论", "大家都在搜：", "..."
    ]);
    const out = [];
    let inSidebarRecommend = false;
    let seenHotComments = false;
    let skipDuplicateComments = false;
    for (const line of lines) {
      const t = line.trim();
      if (t === "热评：") {
        seenHotComments = true;
        out.push("### 精选热评");
        continue;
      }
      if (t === "推荐视频") {
        inSidebarRecommend = true;
        continue;
      }
      if (t === "全部评论") {
        inSidebarRecommend = false;
        if (seenHotComments) skipDuplicateComments = true;
        continue;
      }
      if (t.startsWith("## ")) {
        inSidebarRecommend = false;
        skipDuplicateComments = false;
      }
      if (inSidebarRecommend || skipDuplicateComments) continue;
      if (noiseExact.has(t)) continue;
      if (/^展开\d+条回复$/.test(t)) continue;
      if (/^\d+$/.test(t)) continue;
      if (t === "章节要点") {
        out.push("### 章节要点");
        continue;
      }
      out.push(line);
    }
    return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  }
  function derive(result, inp, identityHash) {
    const r = result || {};
    const m = r.meta || {};
    const rawText = String(r.transcript?.text || "");
    const visual = String(r.visual?.description || "");
    const rawTitle = m.title || (typeof inp?.raw === "string" ? inp.raw : inp?.text || "") || identityHash.slice(0, 8);
    const sourceType = sourceTypeOf(inp, m);
    const contentKind = contentKindOf(r, m);
    const sourceUrl = String(m.canonical_url || m.sourceUrl || inp?.url || "");
    const title = extractBetterTitle(rawTitle, rawText);
    const author = extractBetterAuthor(m.author, rawText);
    const desc = String(m.desc || "").trim();
    const comments = Array.isArray(m.comments) ? m.comments : [];
    const danmaku = Array.isArray(m.danmaku) ? m.danmaku : [];
    const text = stripDouyinWebNoise(rawText, sourceType);
    const summarySource = compact(m.summary || r.summary || desc || text.replace(/\[\d{2}:\d{2}(?::\d{2})?\]\s*/g, "").slice(0, 180) || visual.slice(0, 180));
    const summary = summarySource.slice(0, 180) || "\uFF08\u65E0\u6B63\u6587\u6458\u8981\uFF09";
    return {
      title,
      source_type: sourceType,
      source_url: sourceUrl,
      canonical_url: String(m.canonical_url || normalizeUrl(sourceUrl)),
      platform: String(m.platform || inp?.site || sourceType),
      author,
      desc,
      comments,
      danmaku,
      created_at: String(m.created_at || m.publishedAt || (/* @__PURE__ */ new Date()).toISOString()),
      ingested_at: (/* @__PURE__ */ new Date()).toISOString(),
      last_accessed_at: (/* @__PURE__ */ new Date()).toISOString(),
      route: String(r.route?.chosen || m.route || ""),
      content_kind: contentKind,
      confidence: confidenceOf(contentKind),
      language: String(m.language || "zh"),
      word_count: text.length + visual.length,
      sensitivity: String(m.sensitivity || readConfig().textlibSensitivity || "normal"),
      tags: tagsOf(r, inp, m, sourceType, contentKind),
      entities: [...new Set([author, ...Array.isArray(m.entities) ? m.entities : []].filter(Boolean).map((v) => compact(v)))],
      summary,
      key_points: keyPointsOf(r),
      limitations: Array.isArray(m.limitations) && m.limitations.length ? m.limitations.map((v) => compact(v)) : limitationOf(contentKind),
      text,
      visual
    };
  }
  function identityFor(result, inp, cacheKey) {
    const m = result?.meta || {};
    const url = normalizeUrl(m.canonical_url || m.sourceUrl || inp?.url || "");
    if (url && inp?.kind !== "query") return `url:${sha(url).slice(0, 24)}`;
    const text = String(inp?.text || inp?.query || (typeof inp?.raw === "string" ? inp.raw : "") || "");
    if (text) return `query:${sha(compact(text)).slice(0, 24)}`;
    return `key:${sha(cacheKey || compact(inp?.raw)).slice(0, 24)}`;
  }
  function duplicateOf(items, meta, ownId) {
    const a = tokens(`${meta.title} ${meta.summary}`);
    let bestId = "";
    let best = 0;
    for (const it of items) {
      if (it.id === ownId) continue;
      const score = overlap(a, tokens(`${it.title || ""} ${compact(it.summary || "")}`));
      if (score > best) {
        best = score;
        bestId = it.id;
      }
    }
    return best >= 0.82 ? bestId : "";
  }
  function itemEntry(meta, itemPath, rawPath2) {
    return {
      id: meta.id,
      title: meta.title,
      source_type: meta.source_type,
      source_url: meta.source_url,
      canonical_url: meta.canonical_url,
      platform: meta.platform,
      author: meta.author,
      created_at: meta.created_at,
      ingested_at: meta.ingested_at,
      last_accessed_at: meta.last_accessed_at,
      route: meta.route,
      content_kind: meta.content_kind,
      confidence: meta.confidence,
      language: meta.language,
      word_count: meta.word_count,
      content_hash: meta.content_hash,
      identity_hash: meta.identity_hash,
      revision: meta.revision,
      pinned: Boolean(meta.pinned),
      sensitivity: meta.sensitivity || "normal",
      tags: meta.tags || [],
      entities: meta.entities || [],
      summary: meta.summary,
      key_points: meta.key_points || [],
      limitations: meta.limitations || [],
      duplicate_of: meta.duplicate_of || "",
      related_ids: meta.related_ids || [],
      path: relative(itemPath, root),
      raw_path: relative(rawPath2, root),
      search_text: compact(`${meta.title} ${meta.summary} ${(meta.key_points || []).join(" ")} ${meta.text} ${meta.visual}`).slice(0, 12e3)
    };
  }
  function fingerprint(meta) {
    return sha(JSON.stringify({
      title: compact(meta.title),
      text: compact(meta.text).slice(0, 2e4),
      visual: compact(meta.visual).slice(0, 5e3),
      summary: compact(meta.summary),
      points: (meta.key_points || []).map((v) => compact(v))
    }));
  }
  function moveToHistory(itemPath, rawPath2, id, revision) {
    const stamp = (/* @__PURE__ */ new Date()).toISOString().replace(/[:.]/g, "-");
    if (existsSync(itemPath)) {
      copyFileSync(itemPath, join(dirs.history, `${id}-r${revision}-${stamp}.md`));
    }
    if (existsSync(rawPath2)) {
      copyFileSync(rawPath2, join(dirs.history, `${id}-r${revision}-${stamp}.json`));
    }
  }
  function ingest(result, inp, cacheKey = "") {
    try {
      if (!limits().enabled) return null;
      const identityHash = identityFor(result, inp, cacheKey);
      const meta = derive(result, inp, identityHash);
      const contentHash = fingerprint(meta);
      const identities = loadIdentities();
      const items = loadIndex();
      const existing = identities[identityHash];
      if (existing && existing.contentHash === contentHash) {
        touch(cacheKey || identityHash);
        return { id: existing.id, path: existing.path, dedup: true, revision: existing.revision };
      }
      const when = dateParts(meta.ingested_at);
      const id = existing?.id || `tl-${meta.ingested_at.slice(0, 10).replace(/-/g, "")}-${identityHash.slice(-8)}`;
      const slug = existing?.slug || [meta.source_type, asciiSlug(meta.title)].filter(Boolean).join("-") || meta.source_type;
      const revision = existing ? Number(existing.revision || 1) + 1 : 1;
      meta.id = id;
      meta.slug = slug;
      meta.revision = revision;
      meta.identity_hash = identityHash;
      meta.content_hash = contentHash;
      const itemPath = join(dirs.items, when.y, when.m, `${id}-${slug}.md`);
      const rawPath2 = join(dirs.raw, when.y, when.m, `${id}-${slug}.json`);
      if (existing) {
        moveToHistory(existing.path ? join(root, existing.path) : itemPath, existing.rawPath ? join(root, existing.rawPath) : rawPath2, id, Number(existing.revision || 1));
      }
      meta.duplicate_of = duplicateOf(items, meta, id);
      meta.related_ids = meta.duplicate_of ? [meta.duplicate_of] : [];
      mkdirSync(join(itemPath, ".."), { recursive: true });
      mkdirSync(join(rawPath2, ".."), { recursive: true });
      writeFileSync(itemPath, renderMarkdown(meta, meta.text), "utf8");
      writeFileSync(rawPath2, JSON.stringify({
        savedAt: meta.ingested_at,
        identityHash,
        contentHash,
        cacheKey,
        result: sanitize(result),
        input: sanitize(inp)
      }, null, 2), "utf8");
      identities[identityHash] = {
        id,
        slug,
        revision,
        contentHash,
        path: relative(itemPath, root),
        rawPath: relative(rawPath2, root),
        cacheKeys: [...new Set([...existing?.cacheKeys || [], cacheKey].filter(Boolean))],
        updatedAt: meta.ingested_at
      };
      writeJson(files.identities, identities);
      const entry = itemEntry(meta, itemPath, rawPath2);
      const next = items.filter((it) => it.id !== id);
      next.push(entry);
      saveIndex(next);
      appendEvent({ event: "ingest", id, revision, dedup: false, identityHash, contentHash });
      gc();
      return { id, path: entry.path, dedup: false, revision, duplicate_of: meta.duplicate_of };
    } catch (e) {
      log(`[textlib] \u5199\u5165\u5931\u8D25: ${e.message}`);
      return null;
    }
  }
  function touch(ref) {
    try {
      const identities = loadIdentities();
      let rec = null;
      if (identities[ref]) rec = identities[ref];
      else {
        for (const value of Object.values(identities)) {
          const v = value;
          if ((v.cacheKeys || []).includes(ref)) {
            rec = v;
            break;
          }
        }
      }
      if (!rec) return false;
      const items = loadIndex();
      const now = (/* @__PURE__ */ new Date()).toISOString();
      let changed = false;
      for (const it of items) {
        if (it.id === rec.id) {
          it.last_accessed_at = now;
          changed = true;
        }
      }
      if (changed) saveIndex(items);
      return changed;
    } catch (e) {
      log(`[textlib] touch \u5931\u8D25: ${e.message}`);
      return false;
    }
  }
  function resolveEntry(ref) {
    const items = loadIndex();
    const q = String(ref || "").trim();
    if (!q) return null;
    return items.find((it) => it.id === q) || items.find((it) => normalizeUrl(it.source_url) === normalizeUrl(q) && normalizeUrl(q)) || items.find((it) => it.path && (it.path.endsWith(q) || basename(it.path) === q)) || null;
  }
  function find(query, opts = {}) {
    const qTokens = tokens(query);
    const q = compact(query).toLowerCase();
    const scored = [];
    for (const it of loadIndex()) {
      let score = 0;
      const why = [];
      if (q && (String(it.id).toLowerCase() === q || normalizeUrl(it.source_url) === normalizeUrl(q))) {
        score += 100;
        why.push("\u7CBE\u786E\u5339\u914D");
      }
      for (const tag of Array.isArray(it.tags) ? it.tags : []) {
        if (q && String(tag).toLowerCase().includes(q)) {
          score += 20;
          why.push(`\u6807\u7B7E:${tag}`);
          break;
        }
      }
      for (const ent of Array.isArray(it.entities) ? it.entities : []) {
        if (q && String(ent).toLowerCase().includes(q)) {
          score += 15;
          why.push(`\u5B9E\u4F53:${ent}`);
          break;
        }
      }
      const titleRatio = overlap(qTokens, tokens(it.title));
      const summaryRatio = overlap(qTokens, tokens(`${it.summary || ""} ${(it.key_points || []).join(" ")}`));
      const bodyRatio = overlap(qTokens, tokens(it.search_text));
      if (titleRatio) {
        score += 30 * titleRatio;
        why.push(`\u6807\u9898:${titleRatio.toFixed(2)}`);
      }
      if (summaryRatio) {
        score += 25 * summaryRatio;
        why.push(`\u6458\u8981:${summaryRatio.toFixed(2)}`);
      }
      if (bodyRatio) {
        score += 10 * bodyRatio;
        why.push(`\u6B63\u6587:${bodyRatio.toFixed(2)}`);
      }
      if (it.duplicate_of) score *= 0.5;
      if (score > 0) {
        scored.push({
          id: it.id,
          title: it.title,
          score: Number(score.toFixed(2)),
          why,
          path: it.path,
          summary: it.summary,
          source_type: it.source_type,
          source_url: it.source_url,
          ingested_at: it.ingested_at
        });
      }
    }
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, Number(opts.limit) || 10);
  }
  function show(ref) {
    const entry = resolveEntry(ref);
    if (!entry) return null;
    const path = join(root, entry.path);
    const text = readFileSync(path, "utf8");
    const parsed = parseFrontMatter(text);
    return { entry, meta: parsed.meta, body: parsed.body, text, path };
  }
  function exportItem(ref, opts = {}) {
    const found = show(ref);
    if (!found) return null;
    if (found.entry.sensitivity === "private" && opts.allowPrivate !== true) {
      throw new Error("\u8BE5\u6761\u76EE\u6807\u8BB0 sensitivity=private\uFF0C\u5BFC\u51FA\u9700\u663E\u5F0F --allow-private");
    }
    const name = `${found.entry.id}-handoff.md`.replace(/[^A-Za-z0-9._-]/g, "-");
    const out = join(dirs.exports, name);
    const header = [
      "> \u672C\u5730\u6587\u672C\u5E93\u4EA4\u63A5\u5305",
      `> id: ${found.entry.id}`,
      "> \u8BF7\u4F18\u5148\u4F9D\u636E\u4EE5\u4E0B\u5185\u5BB9\u56DE\u7B54\uFF1B\u5982\u4FE1\u606F\u4E0D\u8DB3\uFF0C\u8BF7\u770B\u300C\u6765\u6E90\u4E0E\u5C40\u9650\u300D\u5E76\u8BF4\u660E\u7F3A\u53E3\u3002",
      ""
    ].join("\n");
    writeFileSync(out, header + found.text, "utf8");
    const items = loadIndex();
    for (const it of items) if (it.id === found.entry.id) it.last_exported_at = (/* @__PURE__ */ new Date()).toISOString();
    saveIndex(items);
    appendEvent({ event: "export", id: found.entry.id, path: relative(out, root) });
    return { id: found.entry.id, path: out, relative: relative(out, root) };
  }
  function recentHandoff(id, to, minutes) {
    try {
      const lines = readFileSync(files.events, "utf8").split("\n").filter(Boolean);
      const cutoff = Date.now() - Math.max(0, minutes) * 6e4;
      for (let i = lines.length - 1; i >= 0; i--) {
        let event;
        try {
          event = JSON.parse(lines[i]);
        } catch {
          continue;
        }
        if (event?.event === "handoff" && event.id === id && event.to === to && Date.parse(event.at) >= cutoff)
          return event;
      }
    } catch {
    }
    return null;
  }
  async function resolveHandoffTarget(cli, target) {
    const raw = String(target || "").trim();
    if (!/^bot:/i.test(raw)) return raw;
    const botName = raw.slice(4).trim();
    if (!botName) return raw;
    const res = await execFileAsync(cli, ["bot", "chats", "--bot", botName, "--json"], {
      timeout: 15e3,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true
    });
    const parsed = JSON.parse(String(res.stdout || "{}").trim());
    const chats = parsed?.result?.chats || [];
    const home = chats.find((ch) => ch && ch.home === true && !ch.closed) || chats.find((ch) => ch && !ch.closed);
    if (!home?.id) throw new Error(`\u672A\u627E\u5230 ${raw} \u7684\u6D3B\u8DC3 Home Chat`);
    return `orca_session_id:${home.id}`;
  }
  async function handoff(ref, opts = {}) {
    const c = readConfig();
    const target = String(opts.to || c.textlibMeiliSession || DEFAULT_HANDOFF_SESSION).trim();
    if (!target) throw new Error("\u7F3A\u5C11 handoff \u76EE\u6807 session id");
    const found = show(ref);
    if (!found) return { ok: false, message: "\u6CA1\u627E\u5230\u8FD9\u6761\u5B58\u6863" };
    const dedupeMinutes = Number(opts.dedupeMinutes ?? c.textlibHandoffDedupeMinutes ?? 10);
    const duplicate = recentHandoff(found.entry.id, target, dedupeMinutes);
    if (duplicate && !opts.force) {
      return {
        ok: false,
        dedup: true,
        message: `\u8FD9\u6761\u5B58\u6863\u5728 ${dedupeMinutes} \u5206\u949F\u5185\u5DF2\u7ECF\u4EA4\u7ED9\u8FC7 ${target}\uFF0C\u672A\u91CD\u590D\u53D1\u9001\uFF1B\u786E\u9700\u91CD\u53D1\u8BF7 force=true`,
        to: target,
        id: found.entry.id,
        requestId: duplicate.requestId || null
      };
    }
    const out = exportItem(ref, { allowPrivate: opts.allowPrivate === true });
    if (!out) return { ok: false, message: "\u6CA1\u627E\u5230\u8FD9\u6761\u5B58\u6863" };
    const note = String(opts.note || "").trim();
    const e = found.entry || {};
    const lims = Array.isArray(e.limitations) && e.limitations.length ? e.limitations.join("\uFF1B") : "";
    const body = [
      "\u8BF7\u5E2E\u6211\u770B\u4E00\u4E0B\u8FD9\u4EFD\u672C\u5730\u6587\u672C\u5E93\u4EA4\u63A5\u5305\uFF08\u6765\u81EA\u5927\u80A5\u9C7C\uFF09\uFF1A",
      note ? `\u9644\u8A00\uFF1A${note}` : "",
      `- ID\uFF1A${e.id || out.id}`,
      `- \u6807\u9898\uFF1A${e.title || "\u672A\u547D\u540D"}`,
      e.author ? `- \u4F5C\u8005\uFF1A${e.author}${e.platform ? ` (${e.platform})` : ""}` : e.platform ? `- \u5E73\u53F0\uFF1A${e.platform}` : "",
      e.source_url ? `- \u539F\u6587\u94FE\u63A5\uFF1A${e.source_url}` : "",
      `- \u8DEF\u7EBF / \u53EF\u4FE1\u5EA6 / \u5B57\u6570\uFF1A${e.route || "-"} / ${e.confidence || "-"} / ${Number(e.word_count) || 0} \u5B57`,
      lims ? `- \u5C40\u9650\uFF1A${lims}` : "",
      `- \u5B8C\u6574\u6587\u4EF6\u8DEF\u5F84\uFF1A${out.path}`,
      "",
      "\uFF08\u4E3A\u8282\u7701\u4E0A\u4E0B\u6587\u672A\u5185\u8054\u6B63\u6587\uFF0C\u8BF7\u6309\u9700\u76F4\u63A5\u8BFB\u53D6\u4E0A\u8FF0\u672C\u5730\u6587\u4EF6\u3002\uFF09"
    ].filter(Boolean).join("\n");
    const isLarge = false;
    const cli = String(opts.cliPath || c.textlibOrcaCli || "orca");
    const retryRequest = opts.retryRequest || (duplicate && opts.force ? duplicate.requestId : null);
    let resolvedTarget = target;
    let requestId = null;
    let raw = "";
    if (!opts.dryRun) {
      resolvedTarget = await resolveHandoffTarget(cli, target);
      const args = ["agent", "send", resolvedTarget, body, "--json"];
      if (retryRequest) args.push("--retry-request", String(retryRequest));
      const result = await execFileAsync(cli, args, {
        timeout: 3e4,
        maxBuffer: 16 * 1024 * 1024,
        windowsHide: true
      });
      raw = String(result.stdout || "");
      let parsed = {};
      try {
        parsed = JSON.parse(raw.trim().split("\n").pop() || "{}");
      } catch {
      }
      if (parsed.ok === false) throw new Error(String(parsed.error?.message || "orca \u53D1\u9001\u5931\u8D25"));
      requestId = parsed.result?.requestId || parsed.requestId || parsed.id || null;
      appendEvent({
        event: "handoff",
        id: out.id,
        to: target,
        resolvedTarget,
        requestId,
        path: out.relative,
        truncated: isLarge,
        via: opts.via || "api"
      });
    } else {
      requestId = "dry-run";
    }
    return {
      ok: true,
      dedup: false,
      id: out.id,
      path: out.path,
      relative: out.relative,
      to: target,
      resolvedTarget,
      requestId,
      truncated: isLarge,
      retried: Boolean(retryRequest),
      raw
    };
  }
  function exportLatest(limit = 10, opts = {}) {
    const items = [...loadIndex()].filter((it) => it.sensitivity !== "private" || opts.allowPrivate === true).sort((a, b) => String(b.ingested_at || "").localeCompare(String(a.ingested_at || ""))).slice(0, Number(limit) || 10);
    const out = join(dirs.exports, "LATEST.md");
    writeFileSync(out, catalogMarkdown(items), "utf8");
    return out;
  }
  function list(opts = {}) {
    let items = loadIndex();
    if (opts.source) items = items.filter((it) => it.source_type === opts.source);
    if (opts.tag) items = items.filter((it) => (it.tags || []).includes(opts.tag));
    items.sort((a, b) => String(b.ingested_at || "").localeCompare(String(a.ingested_at || "")));
    return items.slice(0, Number(opts.limit) || 50);
  }
  function pin(ref, on = true) {
    const items = loadIndex();
    let changed = false;
    for (const it of items) {
      if (it.id === ref || normalizeUrl(it.source_url) === normalizeUrl(ref)) {
        it.pinned = Boolean(on);
        changed = true;
      }
    }
    if (changed) {
      saveIndex(items);
      appendEvent({ event: "pin", id: ref, pinned: Boolean(on) });
    }
    return changed;
  }
  function gc(opts = {}) {
    const cfg = limits();
    const items = loadIndex();
    const now = Date.now();
    const sorted = [...items].sort((a, b) => String(a.ingested_at || "").localeCompare(String(b.ingested_at || "")));
    const doomed = /* @__PURE__ */ new Set();
    for (const it of sorted) {
      if (it.pinned) continue;
      const t = Date.parse(it.ingested_at || "");
      if (Number.isFinite(t) && now - t > cfg.ttlDays * 864e5) doomed.add(it.id);
    }
    if (sorted.length > cfg.maxFiles) {
      for (const it of sorted.slice(0, sorted.length - cfg.maxFiles)) doomed.add(it.id);
    }
    let bytes = 0;
    for (const it of sorted) {
      if (doomed.has(it.id)) continue;
      for (const rel of [it.path, it.raw_path]) {
        try {
          bytes += statSync(join(root, rel)).size;
        } catch {
        }
      }
    }
    const maxBytes = cfg.maxMB * 1024 * 1024;
    if (bytes > maxBytes) {
      for (const it of sorted) {
        if (doomed.has(it.id) || it.pinned) continue;
        for (const rel of [it.path, it.raw_path]) {
          try {
            bytes -= statSync(join(root, rel)).size;
          } catch {
          }
        }
        doomed.add(it.id);
        if (bytes <= maxBytes) break;
      }
    }
    const candidates = items.filter((it) => doomed.has(it.id));
    if (opts.dryRun) return { candidates: candidates.map((it) => it.id), kept: items.length - candidates.length };
    for (const it of candidates) {
      const stamp = (/* @__PURE__ */ new Date()).toISOString().replace(/[:.]/g, "-");
      for (const rel of [it.path, it.raw_path]) {
        if (!rel) continue;
        const src = join(root, rel);
        if (!existsSync(src)) continue;
        const dst = join(dirs.trash, `${stamp}-${basename(rel)}`);
        try {
          renameSync(src, dst);
        } catch (e) {
          log(`[textlib] GC \u79FB\u52A8\u5931\u8D25 ${rel}: ${e.message}`);
        }
      }
    }
    if (candidates.length) {
      const ids = new Set(candidates.map((it) => it.id));
      const remaining = items.filter((it) => !ids.has(it.id));
      const identities = loadIdentities();
      for (const key of Object.keys(identities)) {
        if (ids.has(identities[key]?.id)) delete identities[key];
      }
      writeJson(files.identities, identities);
      saveIndex(remaining);
      appendEvent({ event: "gc", moved: candidates.map((it) => it.id) });
    }
    return { moved: candidates.map((it) => it.id), kept: items.length - candidates.length };
  }
  function purgeTrash(opts = {}) {
    const days = Number(opts.days) || limits().trashDays;
    const cutoff = Date.now() - days * 864e5;
    let removed = 0;
    for (const name of readdirSync(dirs.trash)) {
      const p = join(dirs.trash, name);
      try {
        if (statSync(p).mtimeMs < cutoff) {
          rmSync(p, { recursive: true, force: true });
          removed++;
        }
      } catch {
      }
    }
    appendEvent({ event: "purge-trash", removed, days });
    return { removed, days };
  }
  function remove(ref, opts = {}) {
    const entry = resolveEntry(ref);
    if (!entry) return { ok: false, message: "\u6CA1\u627E\u5230\u8FD9\u6761\u5B58\u6863" };
    ensure();
    const stamp = (/* @__PURE__ */ new Date()).toISOString().replace(/[:.]/g, "-");
    const moved = [];
    for (const rel of [entry.path, entry.raw_path]) {
      if (!rel) continue;
      const src = join(root, rel);
      if (!existsSync(src)) continue;
      const dst = join(dirs.trash, `${stamp}-${basename(rel)}`);
      renameSync(src, dst);
      moved.push(relative(dst, root));
    }
    const items = loadIndex().filter((it) => it.id !== entry.id);
    const identities = loadIdentities();
    for (const key of Object.keys(identities)) {
      if (identities[key]?.id === entry.id) delete identities[key];
    }
    writeJson(files.identities, identities);
    saveIndex(items);
    appendEvent({ event: "remove", id: entry.id, reason: String(opts.reason || ""), moved });
    return { ok: true, id: entry.id, title: entry.title, moved };
  }
  function reindex() {
    const items = [];
    const walk = (dir) => {
      for (const name of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, name.name);
        if (name.isDirectory()) walk(p);
        else if (name.name.endsWith(".md")) {
          const text = readFileSync(p, "utf8");
          const { meta, body } = parseFrontMatter(text);
          if (!meta.id) continue;
          const rawFile = String(p).replace(/\\/g, "/").replace("/items/", "/raw/").replace(/\.md$/, ".json");
          const raw = readJson(rawFile, {});
          items.push(itemEntry({
            ...meta,
            text: body,
            visual: ""
          }, p, rawFile));
          const identities = loadIdentities();
          if (!identities[meta.identity_hash || ""]) {
            identities[meta.identity_hash || `reindex:${meta.id}`] = {
              id: meta.id,
              slug: meta.slug || meta.source_type || "item",
              revision: Number(meta.revision) || 1,
              contentHash: meta.content_hash || "",
              path: relative(p, root),
              rawPath: relative(rawFile, root),
              cacheKeys: raw.cacheKey ? [raw.cacheKey] : [],
              updatedAt: meta.ingested_at || (/* @__PURE__ */ new Date()).toISOString()
            };
            writeJson(files.identities, identities);
          }
        }
      }
    };
    walk(dirs.items);
    saveIndex(items);
    appendEvent({ event: "reindex", count: items.length });
    return { count: items.length };
  }
  function stats() {
    const items = loadIndex();
    let bytes = 0;
    for (const it of items) {
      for (const rel of [it.path, it.raw_path]) {
        try {
          bytes += statSync(join(root, rel)).size;
        } catch {
        }
      }
    }
    const bySource = {};
    for (const it of items) bySource[it.source_type || "unknown"] = (bySource[it.source_type || "unknown"] || 0) + 1;
    return {
      root,
      items: items.length,
      bytes,
      mb: Number((bytes / 1024 / 1024).toFixed(2)),
      bySource,
      trash: (() => {
        try {
          return readdirSync(dirs.trash).length;
        } catch {
          return 0;
        }
      })()
    };
  }
  function importText(input) {
    const text = String(input?.text || "");
    const title = String(input?.title || compact(text).slice(0, 80) || "\u672A\u547D\u540D\u6587\u672C");
    const contentKind = String(input?.contentKind || "page_article");
    const result = {
      transcript: { text, source: contentKind === "visual" ? "webpage" : "webpage", language: null, segments: [] },
      visual: { description: String(input?.visual || ""), frames: [] },
      meta: {
        title,
        sourceUrl: input?.sourceUrl || "",
        canonical_url: normalizeUrl(input?.sourceUrl || ""),
        platform: input?.platform || input?.sourceType || "manual",
        author: input?.author || "",
        language: input?.language || "zh",
        sensitivity: input?.sensitivity || "normal",
        key_points: input?.keyPoints || [],
        limitations: input?.limitations || []
      },
      route: { chosen: input?.route || "manual-import", tried: [] },
      events: [],
      cost: { estimatedTokens: null, actualTokens: null, note: "" }
    };
    const sourceType = String(input?.sourceType || "webpage");
    const inp = {
      kind: sourceType === "query" ? "query" : "webpage",
      raw: title,
      text: title,
      query: title,
      url: input?.sourceUrl || "",
      site: input?.platform || sourceType
    };
    return ingest(result, inp, `manual:${sha(text).slice(0, 16)}`);
  }
  return {
    root,
    dirs,
    ingest,
    touch,
    find,
    show,
    exportItem,
    handoff,
    exportLatest,
    list,
    pin,
    gc,
    purgeTrash,
    remove,
    reindex,
    stats,
    importText
  };
}
var stdin_default = createTextLib;
export {
  createTextLib,
  stdin_default as default
};
