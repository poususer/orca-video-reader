import test from "node:test";
import assert from "node:assert/strict";
import { cleanAsrTranscriptText, dedupeAsrOverlap, inferAsrLanguage, inferAsrProvider, listAsrModels, planAsrSegments, recognizeViaCloud } from "../src/runtime/asr.js";

const FAKE_WAV = Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(60, 1)]);

test("inferAsrProvider detects provider from explicit field or API base URL", () => {
  assert.equal(inferAsrProvider({ asrApiBase: "https://api.siliconflow.cn/v1" }), "openai");
  assert.equal(inferAsrProvider({ asrApiBase: "https://dashscope.aliyuncs.com/compatible-mode/v1" }), "dashscope");
  assert.equal(inferAsrProvider({ asrApiBase: "https://api.deepgram.com/v1" }), "deepgram");
  assert.equal(inferAsrProvider({ asrApiBase: "https://openspeech.bytedance.com/api/v3/auc/bigmodel/recognize/flash" }), "volcengine");
  assert.equal(inferAsrProvider({ asrProvider: "deepgram", asrApiBase: "https://custom.proxy/v1" }), "deepgram");
});

test("recognizeViaCloud handles OpenAI-compatible (SiliconFlow/Groq/OpenAI) multipart endpoint", async () => {
  let seen = null;
  const mockFetch = async (url, init) => {
    seen = { url, method: init.method, auth: init.headers.Authorization, isForm: init.body instanceof FormData };
    return new Response(JSON.stringify({ text: "OpenAI兼容转写结果" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  const out = await recognizeViaCloud(
    FAKE_WAV,
    { asrProvider: "openai", asrApiBase: "https://api.groq.com/openai/v1", asrModel: "whisper-large-v3-turbo", asrApiKey: "gsk_test" },
    mockFetch
  );
  assert.equal(out.text, "OpenAI兼容转写结果");
  assert.equal(out.engine, "cloud:openai:whisper-large-v3-turbo");
  assert.equal(seen.url, "https://api.groq.com/openai/v1/audio/transcriptions");
  assert.equal(seen.auth, "Bearer gsk_test");
  assert.equal(seen.isForm, true);
});

test("recognizeViaCloud handles Aliyun DashScope Qwen3-ASR-Flash sync endpoint", async () => {
  let seen = null;
  const mockFetch = async (url, init) => {
    seen = { url, auth: init.headers.Authorization, body: JSON.parse(init.body) };
    return new Response(JSON.stringify({ choices: [{ message: { content: "百炼同步转写结果" } }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  const out = await recognizeViaCloud(
    FAKE_WAV,
    { asrApiBase: "https://dashscope.aliyuncs.com/compatible-mode/v1", asrModel: "qwen3-asr-flash", asrApiKey: "sk-bailian" },
    mockFetch
  );
  assert.equal(out.text, "百炼同步转写结果");
  assert.equal(out.engine, "cloud:dashscope:qwen3-asr-flash");
  assert.equal(seen.url, "https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions");
  assert.equal(seen.body.messages[0].content[0].type, "input_audio");
  assert.ok(seen.body.messages[0].content[0].input_audio.data.startsWith("data:audio/wav;base64,"));
});

test("recognizeViaCloud handles Deepgram Nova-3 binary WAV endpoint", async () => {
  let seen = null;
  const mockFetch = async (url, init) => {
    seen = { url, auth: init.headers.Authorization, ct: init.headers["Content-Type"], len: init.body.length };
    return new Response(
      JSON.stringify({ results: { channels: [{ alternatives: [{ transcript: "Deepgram transcript" }] }] } }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  };
  const out = await recognizeViaCloud(
    FAKE_WAV,
    { asrApiBase: "https://api.deepgram.com/v1", asrModel: "nova-3", asrApiKey: "dg-key" },
    mockFetch
  );
  assert.equal(out.text, "Deepgram transcript");
  assert.equal(seen.auth, "Token dg-key");
  assert.equal(seen.ct, "audio/wav");
  assert.ok(seen.url.includes("/listen?model=nova-3"));
  assert.equal(seen.len, FAKE_WAV.length);
});

test("recognizeViaCloud handles Volcengine Doubao Flash ASR headers and rejects malformed key", async () => {
  await assert.rejects(
    () =>
      recognizeViaCloud(
        FAKE_WAV,
        { asrProvider: "volcengine", asrApiKey: "missing-colon" },
        async () => new Response("{}")
      ),
    /AppID:AccessToken/
  );

  let seen = null;
  const mockFetch = async (url, init) => {
    seen = { url, headers: init.headers, body: JSON.parse(init.body) };
    return new Response(JSON.stringify({ result: { text: "火山豆包转写结果" } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  const out = await recognizeViaCloud(
    FAKE_WAV,
    {
      asrApiBase: "https://openspeech.bytedance.com/api/v3/auc/bigmodel/recognize/flash",
      asrModel: "volc.bigasr.auc_turbo",
      asrApiKey: "app123:tok456",
    },
    mockFetch
  );
  assert.equal(out.text, "火山豆包转写结果");
  assert.equal(seen.headers["X-Api-App-Key"], "app123");
  assert.equal(seen.headers["X-Api-Access-Key"], "tok456");
  assert.equal(seen.headers["X-Api-Resource-Id"], "volc.bigasr.auc_turbo");
  assert.ok(seen.body.audio.data.length > 10);
});

test("listAsrModels filters remote ASR models and falls back to presets cleanly", async () => {
  const remoteRes = await listAsrModels({
    provider: "openai",
    apiBase: "https://api.siliconflow.cn/v1",
    apiKey: "sk-test",
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          data: [
            { id: "Qwen/Qwen2.5-7B-Instruct" },
            { id: "FunAudioLLM/SenseVoiceSmall" },
            { id: "Qwen/Qwen3-ASR-1.7B" },
            { id: "FunAudioLLM/CosyVoice2-0.5B" },
            { id: "BAAI/bge-m3" },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      ),
  });
  assert.equal(remoteRes.source, "remote");
  assert.ok(remoteRes.models.includes("FunAudioLLM/SenseVoiceSmall"));
  assert.ok(remoteRes.models.includes("Qwen/Qwen3-ASR-1.7B"));
  assert.ok(!remoteRes.models.includes("FunAudioLLM/CosyVoice2-0.5B"));
  assert.ok(!remoteRes.models.includes("BAAI/bge-m3"));

  const dgRes = await listAsrModels({ provider: "deepgram", apiBase: "https://api.deepgram.com/v1" });
  assert.equal(dgRes.source, "preset");
  assert.ok(dgRes.models.includes("nova-3"));
});

test("cleanAsrTranscriptText strips SenseVoice event emojis and tags without harming normal text", () => {
  const cleaned = cleanAsrTranscriptText("🎼阿里白嫖教程来了😔支持PING、ECHO和PX过期。😊<|zh|><|Speech|>直接看分！");
  assert.equal(cleaned, "阿里白嫖教程来了 支持PING、ECHO和PX过期。直接看分！");
});

test("inferAsrLanguage picks zh for Chinese platforms and respects desc-only Japanese/Korean", () => {
  assert.equal(inferAsrLanguage({ platform: "bilibili", title: "不同的 harness 上的 deepseek 差多少" }), "zh");
  assert.equal(inferAsrLanguage({ platform: "douyin", title: "SQLite 实战调优" }), "zh");
  assert.equal(inferAsrLanguage({ platform: "抖音", title: "SQLite 实战调优" }), "zh");
  assert.equal(inferAsrLanguage({ platform: "xiaohongshu", title: "前端组件设计复盘" }), "zh");
  assert.equal(inferAsrLanguage({ platform: "weibo", title: "大模型评测报告" }), "zh");
  assert.equal(inferAsrLanguage({ platform: "bilibili", title: "日本語テスト動画" }), "ja");
  assert.equal(inferAsrLanguage({ platform: "youtube", title: "Vlog 12", desc: "東京でラーメンを食べた" }), "ja");
  assert.equal(inferAsrLanguage({ platform: "youtube", title: "Vlog 12", desc: "서울 여행 브이로그" }), "ko");
  assert.equal(inferAsrLanguage({ platform: "youtube", title: "Me at the zoo" }), "auto");
});

test("planAsrSegments avoids redundant pure-overlap tail chunk when remainder <= overlap", () => {
  assert.deepEqual(planAsrSegments(125, 120, 5), [{ start: 0, segLen: 125, end: 125 }]);
  assert.deepEqual(planAsrSegments(126, 120, 5), [
    { start: 0, segLen: 125, end: 125 },
    { start: 120, segLen: 6, end: 126 },
  ]);
  assert.deepEqual(planAsrSegments(245, 120, 5), [
    { start: 0, segLen: 125, end: 125 },
    { start: 120, segLen: 125, end: 245 },
  ]);
  assert.deepEqual(planAsrSegments(246, 120, 5), [
    { start: 0, segLen: 125, end: 125 },
    { start: 120, segLen: 125, end: 245 },
    { start: 240, segLen: 6, end: 246 },
  ]);
});

test("dedupeAsrOverlap removes exact, fuzzy, and full-tail overlapped boundary phrases without cutting unrelated text", () => {
  // Exact overlap with punctuation drift
  assert.equal(
    dedupeAsrOverlap("第一段前面说完了，然后我们看一下任务二，迷你Redis服务器。", "然后我们看一下任务二迷你Redis服务器，在6379端口启动。"),
    "在6379端口启动。"
  );
  // Fuzzy overlap (1-char ASR typo inside 12-char overlap)
  assert.equal(
    dedupeAsrOverlap("六家合计花费二十七块七毛二，两题综合总榜排名如下。", "两题综合总办排名如下，第一名是坤口。"),
    "第一名是坤口。"
  );
  // Full tail containment returns empty string instead of duplicating
  assert.equal(
    dedupeAsrOverlap("前面总结完了，最后五秒大家记得三连支持一下。", "最后五秒大家记得三连支持一下。"),
    ""
  );
  // Unrelated chunks stay completely untouched
  assert.equal(
    dedupeAsrOverlap("这一段讲前端交互设计。", "下一段开始聊数据库索引调优。"),
    "下一段开始聊数据库索引调优。"
  );
});
