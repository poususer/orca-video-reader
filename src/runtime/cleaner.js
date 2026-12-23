import fs from "node:fs";
import path from "node:path";

export const DEFAULT_SETTINGS = {
  readMode: "auto", // "auto" | "direct" | "worker"
  workerThresholdChars: 5000,
  douyinMatchBilibili: true,
  fetchComments: false,
  fetchDanmaku: false,
};

export function settingsFilePath(dataRoot) {
  return path.join(dataRoot, "settings.json");
}

export function loadUserSettings(dataRoot) {
  try {
    const p = settingsFilePath(dataRoot);
    if (!fs.existsSync(p)) return { ...DEFAULT_SETTINGS };
    const raw = JSON.parse(fs.readFileSync(p, "utf8"));
    const readMode = ["auto", "direct", "worker"].includes(raw?.readMode) ? raw.readMode : DEFAULT_SETTINGS.readMode;
    const n = Number(raw?.workerThresholdChars);
    const workerThresholdChars = Number.isFinite(n) && n >= 500 && n <= 100000 ? Math.round(n) : DEFAULT_SETTINGS.workerThresholdChars;
    const douyinMatchBilibili = typeof raw?.douyinMatchBilibili === "boolean" ? raw.douyinMatchBilibili : DEFAULT_SETTINGS.douyinMatchBilibili;
    const fetchComments = typeof raw?.fetchComments === "boolean" ? raw.fetchComments : DEFAULT_SETTINGS.fetchComments;
    const fetchDanmaku = typeof raw?.fetchDanmaku === "boolean" ? raw.fetchDanmaku : DEFAULT_SETTINGS.fetchDanmaku;
    return { readMode, workerThresholdChars, douyinMatchBilibili, fetchComments, fetchDanmaku };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function saveUserSettings(dataRoot, patch = {}) {
  const current = loadUserSettings(dataRoot);
  const next = { ...current };
  if (patch.readMode && ["auto", "direct", "worker"].includes(patch.readMode)) {
    next.readMode = patch.readMode;
  }
  if (patch.workerThresholdChars !== undefined) {
    const n = Number(patch.workerThresholdChars);
    if (Number.isFinite(n) && n >= 500 && n <= 100000) {
      next.workerThresholdChars = Math.round(n);
    }
  }
  if (typeof patch.douyinMatchBilibili === "boolean") {
    next.douyinMatchBilibili = patch.douyinMatchBilibili;
  }
  if (typeof patch.fetchComments === "boolean") {
    next.fetchComments = patch.fetchComments;
  }
  if (typeof patch.fetchDanmaku === "boolean") {
    next.fetchDanmaku = patch.fetchDanmaku;
  }
  const p = settingsFilePath(dataRoot);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(next, null, 2) + "\n", "utf8");
  return next;
}

export function digestFilePath(textlibRoot, id) {
  const safe = String(id || "").replace(/[^A-Za-z0-9._-]/g, "-");
  return path.join(textlibRoot, "digests", `${safe}.digest.md`);
}

export function loadDigest(textlibRoot, id) {
  if (!textlibRoot || !id) return null;
  const p = digestFilePath(textlibRoot, id);
  if (!fs.existsSync(p)) return null;
  return {
    path: p,
    content: fs.readFileSync(p, "utf8"),
  };
}

export function saveDigest(textlibRoot, id, content) {
  if (!textlibRoot || !id) throw new Error("缺少 textlibRoot 或 id");
  const text = String(content || "").trim();
  if (!text) throw new Error("提纯内容不能为空");
  const p = digestFilePath(textlibRoot, id);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text + "\n", "utf8");
  return { id, path: p, chars: text.length };
}

function parseTimestampSec(ts) {
  const parts = String(ts || "").split(":").map((n) => Number(n));
  if (parts.some((n) => !Number.isFinite(n))) return null;
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return null;
}

/**
 * 零成本确定性清洗：
 * 1) 剥离旧存档里用前 4 行口水充数的伪「一句话 / 关键结论」段落；
 * 2) 将 B 站碎成一字一行的 [mm:ss] 字幕合并为每 ~30 秒一段的可读自然段；
 * 3) 剥离抖音网页抓取混入的侧边栏推荐视频与 UI 按钮噪音。
 */
export function cleanTranscriptMarkdown(rawMarkdown, sourceType = "") {
  let body = String(rawMarkdown || "");
  // Strip YAML frontmatter if present
  body = body.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n*/, "");
  // Strip top-level "# Title" line (title is already rendered in the detail header)
  body = body.replace(/^#\s+[^\r\n]+\r?\n+/, "");

  // Split by "## " sections and drop redundant template boilerplate sections
  const dropSections = new Set(["一句话", "关键结论", "原文链接", "来源与局限"]);
  const rawSections = body.split(/(?=^##\s+)/m);
  const keptSections = [];
  for (const sec of rawSections) {
    const trimmed = sec.trim();
    if (!trimmed) continue;
    const hm = trimmed.match(/^##\s+([^\r\n]+)\r?\n?([\s\S]*)$/);
    if (!hm) {
      keptSections.push(trimmed);
      continue;
    }
    const heading = hm[1].trim();
    const content = hm[2].trim();
    if (dropSections.has(heading)) continue;
    if (heading === "画面描述" && (!content || content === "（无画面描述）")) continue;
    if (heading === "正文 / 字幕") {
      // Drop the redundant "## 正文 / 字幕" label itself so the reader sees clean body directly
      if (content) keptSections.push(content);
    } else {
      keptSections.push(`## ${heading}\n\n${content}`);
    }
  }

  const lines = keptSections.join("\n\n").split(/\r?\n/);

  // Detect Douyin webpage noise and strip sidebar recommendations + UI labels + duplicate comments
  const isDouyinWeb =
    sourceType === "douyin" ||
    lines.some((l) => l.trim() === "开启读屏标签" || l.trim() === "页面文字：开启读屏标签");

  if (isDouyinWeb) {
    const noiseExact = new Set([
      "开启读屏标签",
      "页面文字：开启读屏标签",
      "读屏标签已关闭",
      "精选",
      "推荐",
      "AI抖音",
      "关注",
      "朋友",
      "我的",
      "直播",
      "放映厅",
      "短剧",
      "小游戏",
      "搜索",
      "更多",
      "壁纸",
      "通知",
      "消息",
      "投稿",
      "登录",
      "00:00 / 00:00",
      "下一章",
      "因浏览器限制，当前为静音",
      "打开声音",
      "倍速",
      "智能",
      "清屏",
      "连播",
      "个人观点，仅供参考",
      "作者声明：个人观点，仅供参考",
      "内容由AI生成",
      "展开",
      "举报",
      "分享",
      "回复",
      "点击加载更多",
      "请先登录后发表评论",
      "大家都在搜：",
      "...",
    ]);
    const cleanedLines = [];
    let inSidebarRecommend = false;
    let seenHotComments = false;
    let skipDuplicateComments = false;
    for (const line of lines) {
      const t = line.trim();
      if (t === "热评：") {
        seenHotComments = true;
        cleanedLines.push("### 精选热评");
        continue;
      }
      if (t === "推荐视频") {
        inSidebarRecommend = true;
        continue;
      }
      if (t === "全部评论") {
        inSidebarRecommend = false;
        // Douyin webpage repeats the exact same top comments under "全部评论"
        if (seenHotComments) {
          skipDuplicateComments = true;
        }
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
        cleanedLines.push("### 章节要点");
        continue;
      }
      cleanedLines.push(line);
    }
    return cleanedLines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  }

  // Merge fragmented timestamped subtitle lines ("[00:02] 大家好") into readable ~30s paragraphs
  const out = [];
  let paraStartTs = null;
  let paraStartSec = null;
  let paraChunks = [];

  const flushPara = () => {
    if (!paraChunks.length) return;
    const joined = paraChunks.join(" ").replace(/\s+/g, " ").trim();
    if (joined) {
      out.push(paraStartTs ? `[${paraStartTs}] ${joined}` : joined);
    }
    paraStartTs = null;
    paraStartSec = null;
    paraChunks = [];
  };

  for (const line of lines) {
    const m = line.match(/^\[(\d{2}:\d{2}(?::\d{2})?)\]\s*(.+)$/);
    if (!m) {
      flushPara();
      out.push(line);
      continue;
    }
    const ts = m[1];
    const sec = parseTimestampSec(ts);
    const text = m[2].trim();
    if (!text) continue;

    if (paraStartTs === null) {
      paraStartTs = ts;
      paraStartSec = sec;
      paraChunks.push(text);
    } else {
      const elapsed = sec !== null && paraStartSec !== null ? sec - paraStartSec : 0;
      const currentLen = paraChunks.reduce((acc, s) => acc + s.length, 0);
      if (elapsed >= 35 || currentLen >= 220) {
        flushPara();
        paraStartTs = ts;
        paraStartSec = sec;
      }
      paraChunks.push(text);
    }
  }
  flushPara();

  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

export function buildReadStrategy(chars, settings, digestInfo) {
  if (digestInfo) {
    return {
      recommendedReadMode: "use_digest",
      hasDigest: true,
      digestPath: digestInfo.path,
      guidance: `已存在复用提纯版（${digestInfo.path}），请直接读取提纯版；仅需核对精确原话时再按行号局部读取原文。`,
    };
  }
  const threshold = Number(settings?.workerThresholdChars) || DEFAULT_SETTINGS.workerThresholdChars;
  const mode = settings?.readMode || DEFAULT_SETTINGS.readMode;
  const shouldDelegate = mode === "worker" || (mode === "auto" && chars > threshold);
  if (shouldDelegate) {
    return {
      recommendedReadMode: "delegate_worker_digest",
      hasDigest: false,
      digestPath: null,
      guidance: `正文约 ${chars} 字（已超过设定阈值 ${threshold} 字），建议先派低成本/免费 Worker 通读并提纯 ≤400 字要点与时间戳索引，调用 textlib_save_digest 落盘复用，主对话再按需局部精读。`,
    };
  }
  return {
    recommendedReadMode: "direct",
    hasDigest: false,
    digestPath: null,
    guidance: `正文约 ${chars} 字（未超阈值 ${threshold} 字），可直接读取清洗后正文（textlib_show view="cleaned"）。`,
  };
}

function canonicalVideoKey(item) {
  const url = String(item?.source_url || item?.canonical_url || "").trim();
  const bv = url.match(/BV[0-9A-Za-z]{10}/);
  if (bv) return `bili:${bv[0]}`;
  const dy = url.match(/douyin\.com\/video\/(\d+)/);
  if (dy) return `douyin:${dy[1]}`;
  if (url) {
    try {
      const u = new URL(url);
      return `url:${u.origin}${u.pathname.replace(/\/+$/, "")}`;
    } catch {
      return `url:${url}`;
    }
  }
  return "";
}

function normalizedTitleKey(title) {
  const t = String(title || "")
    .replace(/^https?:\/\/\S+$/i, "")
    .replace(/【[^】]*】/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, "")
    .toLowerCase();
  return t.length >= 6 ? `title:${t.slice(0, 32)}` : "";
}

function qualityScore(item) {
  const route = String(item?.route || "").toLowerCase();
  const routeScore = route === "subtitle" ? 3000000 : route === "asr" ? 2000000 : 1000000;
  const words = Math.min(Number(item?.word_count || 0), 500000);
  return routeScore + words;
}

/**
 * 安全去重：先按视频规范化 URL/BV 号去重，再按同标准化标题去重。
 * 每组保留质量最高（subtitle > asr > webpage，同级保留字数最多/最新）的一条，
 * 其余重复项通过 textlib.remove 安全移入回收站。
 */
export function dedupeTextlib(textlib) {
  const all = textlib.list({ limit: 5000 }) || [];
  if (all.length <= 1) return { ok: true, removedCount: 0, keptCount: all.length, removedIds: [] };

  const removedIds = new Set();

  const dedupeByKey = (entries, keyFn) => {
    const groups = new Map();
    for (const item of entries) {
      if (removedIds.has(item.id)) continue;
      const k = keyFn(item);
      if (!k) continue;
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(item);
    }
    for (const list of groups.values()) {
      if (list.length <= 1) continue;
      list.sort((a, b) => {
        const diff = qualityScore(b) - qualityScore(a);
        if (diff !== 0) return diff;
        return String(b.ingested_at || "").localeCompare(String(a.ingested_at || ""));
      });
      for (const dup of list.slice(1)) {
        const res = textlib.remove(dup.id, { reason: "dedupe_auto" });
        if (res?.ok) removedIds.add(dup.id);
      }
    }
  };

  dedupeByKey(all, canonicalVideoKey);
  dedupeByKey(all, (item) => normalizedTitleKey(item.title));

  return {
    ok: true,
    removedCount: removedIds.size,
    keptCount: all.length - removedIds.size,
    removedIds: [...removedIds],
  };
}
