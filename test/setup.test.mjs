import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildMcpConfigInfo,
  detectAnyPython,
  listOrcaBots,
  registerMcpToOrcaBot,
  installLocalAsr,
} from "../src/runtime/setup.js";
import { listPythonCandidates } from "../src/runtime/asr.js";

test("detectAnyPython and listPythonCandidates share identical resolution order and filter WindowsApps", () => {
  const candidates = listPythonCandidates();
  assert.equal(Array.isArray(candidates), true);
  assert.equal(candidates.some((p) => /WindowsApps[\\/]python/i.test(p)), false);
  assert.equal(detectAnyPython(), candidates[0] || "");
});

test("buildMcpConfigInfo builds exact node command and JSON snippet", () => {
  const info = buildMcpConfigInfo("C:\\plugins\\video-reader");
  assert.equal(info.serverPath, "C:/plugins/video-reader/src/mcp/server.js");
  assert.equal(info.command, "node C:/plugins/video-reader/src/mcp/server.js");
  assert.ok(info.orcaCliCommand.includes("--name video-reader"));
  const parsed = JSON.parse(info.mcpJson);
  assert.equal(parsed.mcpServers["video-reader"].command, "node");
  assert.equal(parsed.mcpServers["video-reader"].args[0], info.serverPath);

  const spaced = buildMcpConfigInfo("/Users/me/My Plugins/video-reader");
  assert.equal(spaced.command, 'node "/Users/me/My Plugins/video-reader/src/mcp/server.js"');
});

test("listOrcaBots and registerMcpToOrcaBot invoke orca CLI safely without shell", async () => {
  const bots = await listOrcaBots(async () => ({
    stdout: JSON.stringify({
      ok: true,
      result: { bots: [{ id: "b1", name: "梅丽", agent: "antigravity" }] },
    }),
  }));
  assert.equal(bots.length, 1);
  assert.equal(bots[0].name, "梅丽");

  let captured = null;
  const res = await registerMcpToOrcaBot("梅丽", "/opt/vr", {
    execImpl: async (cmd, args) => {
      captured = { cmd, args };
      return { stdout: JSON.stringify({ ok: true }) };
    },
  });
  assert.equal(res.ok, true);
  assert.equal(captured.cmd, "orca");
  assert.deepEqual(captured.args, [
    "bot",
    "tools",
    "add",
    "node /opt/vr/src/mcp/server.js",
    "--name",
    "video-reader",
    "--bot",
    "梅丽",
    "--json",
  ]);

  const badName = await registerMcpToOrcaBot("梅丽", "/opt/vr", { toolName: "../bad" });
  assert.equal(badName.ok, false);
});

test("installLocalAsr skips download when model files already exist and python deps pass", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vu-setup-asr-"));
  try {
    const modelDir = path.join(tmpDir, "models", "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17");
    fs.mkdirSync(modelDir, { recursive: true });
    // Create fake files above minBytes threshold? Use sparse/truncate so it's instant!
    fs.writeFileSync(path.join(modelDir, "tokens.txt"), "a".repeat(12_000));
    const fd = fs.openSync(path.join(modelDir, "model.int8.onnx"), "w");
    fs.ftruncateSync(fd, 55_000_000);
    fs.closeSync(fd);

    const fakePy = path.join(tmpDir, "fake-python.exe");
    fs.writeFileSync(fakePy, "");

    let fetchCalled = false;
    const res = await installLocalAsr({
      dataRoot: tmpDir,
      pythonPath: fakePy,
      execImpl: async () => ({ stdout: "" }),
      fetchImpl: async () => {
        fetchCalled = true;
        throw new Error("should not fetch");
      },
    });
    assert.equal(res.ok, true);
    assert.equal(fetchCalled, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
