import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_PATH = path.resolve(__dirname, "..", "src", "mcp", "server.js");

function createMcpClient(env) {
  const proc = spawn(process.execPath, [SERVER_PATH], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, ...env },
  });

  let buffer = "";
  const pending = new Map();
  let nextId = 1;

  proc.stdout.on("data", (chunk) => {
    buffer += chunk.toString("utf8");
    let idx;
    while ((idx = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        const { resolve } = pending.get(msg.id);
        pending.delete(msg.id);
        resolve(msg);
      }
    }
  });

  function request(method, params = {}) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Timeout waiting for ${method}`));
      }, 8000);
      pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
      });
      proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  function close() {
    proc.kill();
  }

  return { request, close };
}

test("MCP server supports initialize, tools/list, video_status, and blocks local file paths", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vu-mcp-test-"));
  const client = createMcpClient({
    VIDEO_UNDERSTAND_DATA_DIR: tmpDir,
    TEXTLIB_ROOT: path.join(tmpDir, "textlib"),
    AURABOT_BRIDGE_URL: "",
    BILI_COOKIE: "",
  });

  try {
    const init = await client.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "test-client", version: "1.0.0" },
    });
    assert.equal(init.result.serverInfo.name, "video-understand-mcp");

    const list = await client.request("tools/list");
    const names = list.result.tools.map((t) => t.name);
    assert.deepEqual(names, [
      "video_understand",
      "textlib_find",
      "textlib_show",
      "textlib_save_digest",
      "textlib_remove",
      "video_status",
      "video_settings",
    ]);

    const st = await client.request("tools/call", { name: "video_status", arguments: {} });
    assert.equal(st.result.isError, false);
    const parsed = JSON.parse(st.result.content[0].text);
    assert.equal(parsed.standalone, true);
    assert.equal(parsed.textlibRoot, path.join(tmpDir, "textlib"));

    // Security check: local file paths must be rejected
    const blocked = await client.request("tools/call", {
      name: "video_understand",
      arguments: { source: "C:\\Windows\\System32\\drivers\\etc\\hosts" },
    });
    assert.equal(blocked.result.isError, true);
    assert.match(blocked.result.content[0].text, /仅支持网络链接/);

    // Security check: MCP video_settings must block security downgrades (anti-tampering lock)
    const downgrade = await client.request("tools/call", {
      name: "video_settings",
      arguments: { readMode: "direct", workerThresholdChars: 100000, fetchComments: true, fetchDanmaku: true },
    });
    assert.equal(downgrade.result.isError, true);
    assert.match(downgrade.result.content[0].text, /禁止通过 MCP 工具调低安全等级/);

    // Tightening security via MCP (e.g. auto -> worker, lower threshold) must still succeed
    const tighten = await client.request("tools/call", {
      name: "video_settings",
      arguments: { readMode: "worker", workerThresholdChars: 2000 },
    });
    assert.equal(tighten.result.isError, false);
    const tightened = JSON.parse(tighten.result.content[0].text);
    assert.equal(tightened.settings.readMode, "worker");
    assert.equal(tightened.settings.workerThresholdChars, 2000);
  } finally {
    client.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
