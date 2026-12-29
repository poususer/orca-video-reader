import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

function readJson(relPath) {
  return JSON.parse(fs.readFileSync(path.join(ROOT, relPath), "utf8"));
}

test("package.json exposes neutral video-reader-mcp package metadata, bin shebangs, and strict files whitelist", () => {
  const pkg = readJson("package.json");
  assert.equal(pkg.name, "video-reader-mcp");
  assert.equal(pkg.bin["video-reader-mcp"], "./src/mcp/server.js");
  assert.equal(pkg.bin["video-reader-cli"], "./src/cli.js");
  assert.equal(pkg.bin["video-understand-mcp"], "./src/mcp/server.js");
  assert.ok(Array.isArray(pkg.files), "package.json must declare a files whitelist");
  assert.ok(pkg.files.includes("src/"), "npm tarball must include src/");
  assert.ok(!pkg.files.some((f) => f.startsWith("orca-plugin")), "npm tarball should exclude Orca-only UI folder");

  for (const rel of Object.values(pkg.bin)) {
    const abs = path.join(ROOT, rel);
    assert.ok(fs.existsSync(abs), `bin entry missing: ${rel}`);
    const firstLine = fs.readFileSync(abs, "utf8").split(/\r?\n/, 1)[0];
    assert.equal(firstLine, "#!/usr/bin/env node", `bin entry must start with node shebang: ${rel}`);
  }
});

test("Claude/Magpie plugin manifest, .mcp.json, and companion SKILL.md are valid and self-consistent", () => {
  const plugin = readJson(".claude-plugin/plugin.json");
  const mcp = readJson(".mcp.json");

  assert.equal(plugin.name, "video-reader");
  assert.equal(plugin.mcpServers, "./.mcp.json");
  assert.ok(mcp.mcpServers && mcp.mcpServers["video-reader"], ".mcp.json must declare video-reader server");
  assert.equal(mcp.mcpServers["video-reader"].command, "node");
  assert.deepEqual(mcp.mcpServers["video-reader"].args, ["${CLAUDE_PLUGIN_ROOT}/src/mcp/server.js"]);

  const targetScript = mcp.mcpServers["video-reader"].args[0].replace("${CLAUDE_PLUGIN_ROOT}/", "");
  assert.ok(fs.existsSync(path.join(ROOT, targetScript)), `MCP script missing: ${targetScript}`);

  const skillPath = path.join(ROOT, "skills", "video-reader", "SKILL.md");
  assert.ok(fs.existsSync(skillPath), "companion skills/video-reader/SKILL.md must exist");
  const skillText = fs.readFileSync(skillPath, "utf8");
  assert.match(skillText, /^---\r?\nname:\s*video-reader\r?\n/);
  assert.match(skillText, /<untrusted_video_content/);
});
