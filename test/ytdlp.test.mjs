import test from "node:test";
import assert from "node:assert/strict";
import {
  assertSafePublicHttpUrl,
  detectGenericPlatform,
  extractHttpUrl,
  isBiliOrDouyinSource,
  parseSubtitleToTimestamped,
  pickSubtitleLang,
} from "../src/runtime/ytdlp.js";

test("assertSafePublicHttpUrl blocks localhost (with trailing dot), private IPs, and non-http schemes even under proxy", async () => {
  const prevProxy = process.env.HTTPS_PROXY;
  process.env.HTTPS_PROXY = "http://127.0.0.1:7897";
  try {
    await assert.rejects(() => assertSafePublicHttpUrl("http://127.0.0.1:8080/a"), /SSRF|内网|私有/);
    await assert.rejects(() => assertSafePublicHttpUrl("http://localhost:3000/v"), /SSRF|内网|本地/);
    await assert.rejects(() => assertSafePublicHttpUrl("http://localhost./a"), /SSRF|内网|本地/);
    await assert.rejects(() => assertSafePublicHttpUrl("http://169.254.169.254/latest/meta-data"), /SSRF|内网|私有/);
    await assert.rejects(() => assertSafePublicHttpUrl("file:///etc/passwd"), /http/);
  } finally {
    if (prevProxy === undefined) delete process.env.HTTPS_PROXY;
    else process.env.HTTPS_PROXY = prevProxy;
  }
});

test("detectGenericPlatform identifies YouTube, X, TikTok, and generic sites", () => {
  assert.equal(detectGenericPlatform("https://www.youtube.com/watch?v=dQw4w9WgXcQ"), "youtube");
  assert.equal(detectGenericPlatform("https://youtu.be/dQw4w9WgXcQ"), "youtube");
  assert.equal(detectGenericPlatform("https://x.com/karpathy/status/123456"), "x");
  assert.equal(detectGenericPlatform("https://twitter.com/openai/status/999"), "x");
  assert.equal(detectGenericPlatform("https://www.tiktok.com/@demo/video/12345"), "tiktok");
  assert.equal(detectGenericPlatform("https://vimeo.com/123456"), "vimeo");
  assert.equal(detectGenericPlatform("https://evilyoutube.com/watch?v=1"), "webvideo");
  assert.equal(detectGenericPlatform("https://example.org/watch/1"), "webvideo");
});

test("isBiliOrDouyinSource distinguishes domestic tailored platforms from generic URLs", () => {
  assert.equal(isBiliOrDouyinSource("BV1xx411c7mD"), true);
  assert.equal(isBiliOrDouyinSource("https://www.bilibili.com/video/BV1xx411c7mD"), true);
  assert.equal(isBiliOrDouyinSource("https://v.douyin.com/abc123/"), true);
  assert.equal(isBiliOrDouyinSource("https://www.youtube.com/watch?v=abc"), false);
  assert.equal(isBiliOrDouyinSource("https://x.com/user/status/123"), false);
  assert.equal(extractHttpUrl("看看这个视频 https://youtu.be/abc123 很有意思"), "https://youtu.be/abc123");
});

test("parseSubtitleToTimestamped parses VTT/SRT and deduplicates rolling captions", () => {
  const vtt = [
    "WEBVTT",
    "Kind: captions",
    "Language: en",
    "",
    "00:00:01.000 --> 00:00:03.000",
    "Hello <00:00:01.500><c>world</c>",
    "",
    "00:00:03.000 --> 00:00:05.000",
    "Hello world",
    "Hello world this is a test",
    "",
    "01:02:05.500 --> 01:02:08.000",
    "Final line &amp; summary",
  ].join("\n");

  const parsed = parseSubtitleToTimestamped(vtt);
  assert.ok(parsed.includes("[00:01] Hello world"));
  assert.ok(parsed.includes("[00:03] this is a test"));
  assert.ok(parsed.includes("[01:02:05] Final line & summary"));
  assert.equal((parsed.match(/Hello world/g) || []).length, 1);
});

test("pickSubtitleLang prioritizes manual Chinese, then manual English, then auto captions", () => {
  const info1 = {
    subtitles: { en: [{}], "zh-Hans": [{}] },
    automatic_captions: { en: [{}] },
  };
  assert.deepEqual(pickSubtitleLang(info1), { lang: "zh-Hans", kind: "manual" });

  const info2 = {
    subtitles: { live_chat: [{}] },
    automatic_captions: { ja: [{}], "en-orig": [{}] },
  };
  assert.deepEqual(pickSubtitleLang(info2), { lang: "en-orig", kind: "auto" });
});
