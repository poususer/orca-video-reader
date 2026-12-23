import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  buildReadStrategy,
  cleanTranscriptMarkdown,
  dedupeTextlib,
  loadDigest,
  loadUserSettings,
  saveDigest,
  saveUserSettings,
} from "../src/runtime/cleaner.js";

test("cleanTranscriptMarkdown strips fake summary and merges fragmented Bilibili timestamps", () => {
  const raw = [
    "---",
    'title: "测试视频"',
    "---",
    "",
    "# 测试视频",
    "",
    "## 一句话",
    "[00:00] Hello [00:01] 大家好",
    "",
    "## 关键结论",
    "- [00:00] Hello",
    "- [00:01] 大家好",
    "",
    "## 正文 / 字幕",
    "[00:00] Hello",
    "[00:01] 大家好",
    "[00:03] 今天讲核心架构",
    "[00:45] 第二段开始讲实践",
    "[00:48] 效果非常好",
  ].join("\n");

  const cleaned = cleanTranscriptMarkdown(raw, "bilibili");
  assert.equal(cleaned.includes("## 一句话"), false);
  assert.equal(cleaned.includes("## 关键结论"), false);
  assert.match(cleaned, /\[00:00\] Hello 大家好 今天讲核心架构/);
  assert.match(cleaned, /\[00:45\] 第二段开始讲实践 效果非常好/);
});

test("cleanTranscriptMarkdown strips Douyin UI noise and sidebar recommendations", () => {
  const raw = [
    "# 抖音测试",
    "",
    "## 一句话",
    "热评：你去做个智能问数就知道了",
    "",
    "## 关键结论",
    "- 你去做个智能问数就知道了",
    "",
    "## 正文 / 字幕",
    "开启读屏标签",
    "精选",
    "章节要点",
    "Agent平台已经成为商品。",
    "推荐视频",
    "04:40",
    "无关推荐视频A",
    "全部评论",
    "热评内容",
    "分享",
    "回复",
  ].join("\n");

  const cleaned = cleanTranscriptMarkdown(raw, "douyin");
  assert.equal(cleaned.includes("## 一句话"), false);
  assert.equal(cleaned.includes("## 关键结论"), false);
  assert.equal(cleaned.includes("开启读屏标签"), false);
  assert.equal(cleaned.includes("无关推荐视频A"), false);
  assert.equal(cleaned.includes("Agent平台已经成为商品。"), true);
  assert.equal(cleaned.includes("热评内容"), true);
});

test("settings persistence, digest reuse, and read strategy follow custom threshold", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vu-cleaner-test-"));
  try {
    assert.deepEqual(loadUserSettings(tmpDir), {
      readMode: "auto",
      workerThresholdChars: 5000,
      douyinMatchBilibili: true,
      fetchComments: false,
      fetchDanmaku: false,
    });
    const updated = saveUserSettings(tmpDir, {
      readMode: "auto",
      workerThresholdChars: 3000,
      douyinMatchBilibili: false,
      fetchComments: true,
      fetchDanmaku: true,
    });
    assert.equal(updated.workerThresholdChars, 3000);
    assert.equal(updated.douyinMatchBilibili, false);
    assert.equal(updated.fetchComments, true);
    assert.equal(updated.fetchDanmaku, true);

    const s1 = buildReadStrategy(2500, updated, null);
    assert.equal(s1.recommendedReadMode, "direct");

    const s2 = buildReadStrategy(3500, updated, null);
    assert.equal(s2.recommendedReadMode, "delegate_worker_digest");

    const saved = saveDigest(tmpDir, "tl-test-1", "# 提纯版\n- 要点 1");
    const loaded = loadDigest(tmpDir, "tl-test-1");
    assert.equal(loaded.path, saved.path);
    const s3 = buildReadStrategy(9000, updated, loaded);
    assert.equal(s3.recommendedReadMode, "use_digest");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("dedupeTextlib keeps highest quality subtitle over webpage duplicate", () => {
  const removed = [];
  const mockItems = [
    {
      id: "tl-old-douyin",
      title: "如何使用 AI 做出顶级的 UI 设计",
      source_url: "https://www.douyin.com/video/7686768044248452390",
      route: "webpage",
      word_count: 2400,
      ingested_at: "2026-12-22T10:00:00Z",
    },
    {
      id: "tl-best-bili",
      title: "如何使用 AI 做出顶级的 UI 设计",
      source_url: "https://www.bilibili.com/video/BV1nbe16SESV",
      route: "subtitle",
      word_count: 17033,
      ingested_at: "2026-12-22T12:00:00Z",
    },
    {
      id: "tl-dup-bili",
      title: "如何使用 AI 做出顶级的 UI 设计",
      source_url: "https://www.bilibili.com/video/BV1nbe16SESV?spm_id_from=333",
      route: "subtitle",
      word_count: 12000,
      ingested_at: "2026-12-22T11:00:00Z",
    },
  ];
  const mockTextlib = {
    list: () => mockItems,
    remove: (id) => {
      removed.push(id);
      return { ok: true, id };
    },
  };
  const res = dedupeTextlib(mockTextlib);
  assert.equal(res.removedCount, 2);
  assert.equal(res.keptCount, 1);
  assert.deepEqual(new Set(removed), new Set(["tl-old-douyin", "tl-dup-bili"]));
});
