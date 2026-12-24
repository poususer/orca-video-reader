import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  PINNED_ASR_PACKAGES,
  buildMcpConfigInfo,
  detectAnyPython,
  installLocalAsr,
  listOrcaBots,
  registerMcpToOrcaBot,
  unregisterMcpFromOrcaBot,
} from "../src/runtime/setup.js";
import { listPythonCandidates, pluginVenvPythonPath } from "../src/runtime/asr.js";

test("detectAnyPython and listPythonCandidates share identical resolution order and filter WindowsApps", () => {
  const candidates = listPythonCandidates();
  assert.equal(Array.isArray(candidates), true);
  assert.equal(candidates.some((p) => /WindowsApps[\\/]python/i.test(p)), false);
  assert.equal(detectAnyPython(), candidates[0] || "");
});

test("buildMcpConfigInfo builds exact node command, remove command, and JSON snippet", () => {
  const info = buildMcpConfigInfo("C:\\plugins\\video-reader");
  assert.equal(info.serverPath, "C:/plugins/video-reader/src/mcp/server.js");
  assert.equal(info.command, "node C:/plugins/video-reader/src/mcp/server.js");
  assert.ok(info.orcaCliCommand.includes("--name video-reader"));
  assert.ok(info.orcaCliRemoveCommand.includes("orca bot tools rm video-reader"));
  const parsed = JSON.parse(info.mcpJson);
  assert.equal(parsed.mcpServers["video-reader"].command, "node");
  assert.equal(parsed.mcpServers["video-reader"].args[0], info.serverPath);

  const spaced = buildMcpConfigInfo("/Users/me/My Plugins/video-reader");
  assert.equal(spaced.command, 'node "/Users/me/My Plugins/video-reader/src/mcp/server.js"');
});

test("listOrcaBots, registerMcpToOrcaBot, and unregisterMcpFromOrcaBot invoke orca CLI safely without shell", async () => {
  const bots = await listOrcaBots(async (_cmd, args) => {
    if (args[1] === "list") {
      return {
        stdout: JSON.stringify({
          ok: true,
          result: { bots: [{ id: "b1", name: "梅丽", agent: "antigravity" }] },
        }),
      };
    }
    return {
      stdout: JSON.stringify({
        ok: true,
        result: { own: [{ name: "video-reader", detail: "node .../src/mcp/server.js" }], inherited: [] },
      }),
    };
  });
  assert.equal(bots.length, 1);
  assert.equal(bots[0].name, "梅丽");
  assert.equal(bots[0].connected, true);
  assert.equal(bots[0].toolName, "video-reader");
  assert.equal(bots[0].removable, true);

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

  let rmCaptured = null;
  const rmRes = await unregisterMcpFromOrcaBot("梅丽", {
    toolName: "video-reader",
    execImpl: async (cmd, args) => {
      rmCaptured = { cmd, args };
      return { stdout: JSON.stringify({ ok: true }) };
    },
  });
  assert.equal(rmRes.ok, true);
  assert.equal(rmCaptured.cmd, "orca");
  assert.deepEqual(rmCaptured.args, ["bot", "tools", "rm", "video-reader", "--bot", "梅丽", "--json"]);

  const badName = await registerMcpToOrcaBot("梅丽", "/opt/vr", { toolName: "../bad" });
  assert.equal(badName.ok, false);
  const badRm = await unregisterMcpFromOrcaBot("梅丽", { toolName: "../bad" });
  assert.equal(badRm.ok, false);
});

test("installLocalAsr verifies SHA-256 checksums, skips valid files, and installs pinned packages into a dedicated venv", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vu-setup-asr-"));
  try {
    const sampleBuf = Buffer.from("verified-onnx-model-payload-0123456789");
    const sampleSha = crypto.createHash("sha256").update(sampleBuf).digest("hex");
    const testModelFiles = [{ name: "tokens.txt", minBytes: 10, sha256: sampleSha }];

    const fakePy = path.join(tmpDir, "fake-python.exe");
    fs.writeFileSync(fakePy, "");
    const venvPy = pluginVenvPythonPath(tmpDir);

    // 1. Even if global python could import deps, installer must create dedicated venv and install pinned packages;
    //    and tampered model payload must fail SHA-256 verification without moving .part into place.
    const execCalls = [];
    const badRes = await installLocalAsr({
      dataRoot: tmpDir,
      pythonPath: fakePy,
      modelFiles: testModelFiles,
      execImpl: async (cmd, args) => {
        execCalls.push({ cmd, args });
        if (args[1] === "venv") {
          fs.mkdirSync(path.dirname(venvPy), { recursive: true });
          fs.writeFileSync(venvPy, "");
        }
        return { stdout: "" };
      },
      fetchImpl: async () => ({
        ok: true,
        headers: new Headers(),
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(Buffer.from("tampered-wrong-bytes-9999999999"));
            controller.close();
          },
        }),
      }),
    });
    assert.equal(badRes.ok, false);
    assert.match(badRes.message, /Checksum mismatch/);
    // Verify venv was created and pip installed pinned packages into venvPy (never global fakePy)
    assert.ok(execCalls.some((c) => c.cmd === fakePy && c.args[0] === "-m" && c.args[1] === "venv"));
    const pipCall = execCalls.find((c) => c.args[0] === "-m" && c.args[1] === "pip");
    assert.ok(pipCall);
    assert.equal(pipCall.cmd, venvPy);
    for (const pinned of PINNED_ASR_PACKAGES) {
      assert.ok(pipCall.args.includes(pinned));
    }

    // 2. Valid payload passes SHA-256 verification and reuses already-verified pinned venv
    const okRes = await installLocalAsr({
      dataRoot: tmpDir,
      pythonPath: fakePy,
      modelFiles: testModelFiles,
      execImpl: async () => ({ stdout: "" }),
      fetchImpl: async () => ({
        ok: true,
        headers: new Headers({ "content-length": String(sampleBuf.length) }),
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(sampleBuf);
            controller.close();
          },
        }),
      }),
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.pythonBin, venvPy);

    // 3. Re-running with matching SHA-256 skips network fetch completely
    let fetchCalled = false;
    const skipRes = await installLocalAsr({
      dataRoot: tmpDir,
      pythonPath: fakePy,
      modelFiles: testModelFiles,
      execImpl: async () => ({ stdout: "" }),
      fetchImpl: async () => {
        fetchCalled = true;
        throw new Error("should not fetch");
      },
    });
    assert.equal(skipRes.ok, true);
    assert.equal(fetchCalled, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
