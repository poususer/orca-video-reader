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

test("Magpie/Claude plugin manifest declares inline MCP server without root .mcp.json collision", () => {
  assert.equal(
    fs.existsSync(path.join(ROOT, ".mcp.json")),
    false,
    "root .mcp.json must not exist (it collides with Claude Code project-scoped MCP loading)"
  );

  const plugin = readJson(".claude-plugin/plugin.json");
  assert.equal(plugin.name, "video-reader");
  const serverCfg = plugin.mcpServers && plugin.mcpServers["video-reader"];
  assert.ok(serverCfg, "plugin.json must inline mcpServers.video-reader");
  assert.equal(serverCfg.command, "node");
  assert.deepEqual(serverCfg.args, ["${CLAUDE_PLUGIN_ROOT}/src/mcp/server.js"]);

  const targetScript = serverCfg.args[0].replace("${CLAUDE_PLUGIN_ROOT}/", "");
  assert.ok(fs.existsSync(path.join(ROOT, targetScript)), `MCP script missing: ${targetScript}`);
});

test("companion SKILL.md matches actual MCP server tool schemas", () => {
  const skillPath = path.join(ROOT, "skills", "video-reader", "SKILL.md");
  assert.ok(fs.existsSync(skillPath), "companion skills/video-reader/SKILL.md must exist");
  const skillText = fs.readFileSync(skillPath, "utf8");
  const serverSource = fs.readFileSync(path.join(ROOT, "src", "mcp", "server.js"), "utf8");

  assert.match(skillText, /^---\r?\nname:\s*video-reader\r?\n/);
  assert.match(skillText, /<untrusted_video_content/);

  // Verify documented parameter names match src/mcp/server.js schemas
  assert.match(skillText, /archive\.id/);
  assert.match(skillText, /textlib_show\(\{\s*ref,\s*view:\s*"cleaned",\s*startLine,\s*endLine\s*\}\)/);
  assert.match(skillText, /textlib_save_digest\(\{\s*ref,\s*digest\s*\}\)/);
  assert.doesNotMatch(skillText, /\bitemId\b|\boffset\b/);

  for (const key of ["ref", "startLine", "endLine", "digest"]) {
    assert.ok(serverSource.includes(key), `expected server.js to define schema field: ${key}`);
  }
});

test("manifest and lockfile versions stay synchronized and worker status.get exposes pluginVersion", async () => {
  const pkg = readJson("package.json");
  const orcaManifest = readJson("orca-plugin.json");
  const claudeManifest = readJson(".claude-plugin/plugin.json");
  const lock = readJson("package-lock.json");

  assert.equal(orcaManifest.version, pkg.version, "orca-plugin.json version must match package.json");
  assert.equal(claudeManifest.version, pkg.version, ".claude-plugin/plugin.json version must match package.json");
  assert.equal(lock.version, pkg.version, "package-lock.json version must match package.json");

  const { pathToFileURL } = await import("node:url");
  const os = await import("node:os");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vr-dist-test-"));
  const prevData = process.env.VIDEO_UNDERSTAND_DATA_DIR;
  const prevLib = process.env.TEXTLIB_ROOT;
  process.env.VIDEO_UNDERSTAND_DATA_DIR = path.join(tmpDir, "data");
  process.env.TEXTLIB_ROOT = path.join(tmpDir, "textlib");
  try {
    const workerMod = await import(pathToFileURL(path.join(ROOT, "orca-plugin", "src", "worker.ts")).href);
    const handlers = new Map();
    workerMod.default({
      panels: {
        handle(name, fn) {
          handlers.set(name, fn);
        },
        post() {},
      },
    });
    const status = await handlers.get("status.get")();
    assert.equal(status.pluginVersion, orcaManifest.version);
  } finally {
    if (prevData === undefined) delete process.env.VIDEO_UNDERSTAND_DATA_DIR;
    else process.env.VIDEO_UNDERSTAND_DATA_DIR = prevData;
    if (prevLib === undefined) delete process.env.TEXTLIB_ROOT;
    else process.env.TEXTLIB_ROOT = prevLib;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
