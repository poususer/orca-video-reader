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
  maskApiKey,
  saveDigest,
  saveUserSettings,
  toPublicSettings,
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
      uiLanguage: "auto",
      readMode: "auto",
      workerThresholdChars: 5000,
      douyinMatchBilibili: true,
      fetchComments: false,
      fetchDanmaku: false,
      asrMode: "auto",
      asrProvider: "openai",
      asrApiBase: "https://api.siliconflow.cn/v1",
      asrApiKey: "",
      asrApiKeys: {},
      asrModel: "FunAudioLLM/SenseVoiceSmall",
      readerMode: "off",
      readerModel: "",
      readerApiBase: "",
      readerApiKey: "",
      readerApiKeys: {},
      readerReuseAsrKey: true,
      autoDistill: false,
      readerCustomPrompt: "",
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

    // Per-platform API key slots preserve previous keys when switching providers, and toPublicSettings only exposes masked previews
    saveUserSettings(tmpDir, {
      asrProvider: "openai",
      asrApiBase: "https://api.siliconflow.cn/v1",
      asrApiKey: "sk-sf-secret-1111abcd",
    });
    saveUserSettings(tmpDir, {
      asrProvider: "dashscope",
      asrApiBase: "https://dashscope.aliyuncs.com/compatible-mode/v1",
      asrApiKey: "sk-ds-secret-2222wxyz",
    });
    const backToSf = saveUserSettings(tmpDir, {
      asrProvider: "openai",
      asrApiBase: "https://api.siliconflow.cn/v1",
    });
    assert.equal(backToSf.asrApiKey, "sk-sf-secret-1111abcd");
    assert.equal(backToSf.asrApiKeys.dashscope, "sk-ds-secret-2222wxyz");

    const pub = toPublicSettings(backToSf);
    assert.equal(pub.asrApiKeyMasked, maskApiKey("sk-sf-secret-1111abcd"));
    assert.equal(pub.asrApiKeyMasked, "sk-sf••••••abcd");
    assert.equal(pub.asrApiKeysMasked.dashscope, "sk-ds••••••wxyz");
    assert.equal("asrApiKey" in pub, false);
    assert.equal("asrApiKeys" in pub, false);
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

test("textlib.ingest strips Douyin web noise and extracts title/author at write time", async () => {
  const { createTextLib } = await import("../src/core/textlib.js");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vu-ingest-test-"));
  try {
    const tl = createTextLib({
      ctx: { dataDir: () => tmpDir, logger: { warn: () => {} } },
      config: () => ({ textlibRoot: tmpDir, textlibEnabled: true }),
      log: () => {},
    });
    const rawDouyin = [
      "热评：",
      "路人甲",
      "说得太对了",
      "页面文字：开启读屏标签",
      "精选",
      "章节要点",
      "核心结论是不要重复造轮子。",
      "内容由AI生成",
      "展开",
      "别再搭 Agent 平台了 #Agent #AI",
      "发布时间：2026-12-23 12:00",
      "琢磨先生",
      "粉丝 2474",
      "推荐视频",
      "熊出没第一集",
      "全部评论",
      "路人甲",
      "说得太对了",
    ].join("\n");
    const saved = tl.ingest(
      {
        meta: { title: "https://www.douyin.com/video/123456", sourceUrl: "https://www.douyin.com/video/123456" },
        route: { chosen: "webpage" },
        transcript: { text: rawDouyin, source: "webpage" },
      },
      { kind: "douyin", url: "https://www.douyin.com/video/123456" },
      "cache-1"
    );
    const shown = tl.show(saved.id);
    assert.equal(shown.entry.title, "别再搭 Agent 平台了");
    assert.equal(shown.entry.author, "琢磨先生");
    assert.equal(shown.text.includes("熊出没第一集"), false);
    assert.equal(shown.text.includes("开启读屏标签"), false);
    assert.equal(shown.text.includes("核心结论是不要重复造轮子。"), true);
    assert.equal(shown.body.includes("## 一句话"), false);
    assert.equal(shown.body.includes("## 关键结论"), false);
    // "说得太对了" should appear only once in body (duplicate under 全部评论 stripped)
    assert.equal((shown.body.match(/说得太对了/g) || []).length, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
