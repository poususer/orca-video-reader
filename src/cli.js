#!/usr/bin/env node
import fs from "node:fs";
import { createStandaloneRuntime } from "./runtime/standalone-ctx.js";

const [, , cmd, ...rest] = process.argv;

async function main() {
  if (!cmd || cmd === "-h" || cmd === "--help") {
    console.log(
      [
        "video-understand CLI",
        "",
        "Usage:",
        "  node src/cli.js status",
        "  node src/cli.js understand <url|BV号|分享口令> [--force-asr] [--skip-bili-match]",
        "  node src/cli.js find <query> [--limit 8]",
        "  node src/cli.js show <id|url> [--start 1] [--end 120]",
        "  node src/cli.js mcp",
      ].join("\n")
    );
    return;
  }

  if (cmd === "mcp") {
    await import("./mcp/server.js");
    return;
  }

  const runtime = createStandaloneRuntime();

  if (cmd === "status") {
    console.log(JSON.stringify(runtime.status(), null, 2));
    return;
  }

  if (cmd === "understand") {
    const forceAsr = rest.includes("--force-asr");
    const skipBiliMatch = rest.includes("--skip-bili-match");
    const target = rest.filter((a) => !a.startsWith("--")).join(" ").trim();
    const out = await runtime.understand(target, { forceAsr, skipBiliMatch });
    console.log(JSON.stringify(out, null, 2));
    return;
  }

  if (cmd === "find") {
    const limitIdx = rest.indexOf("--limit");
    const limit = limitIdx >= 0 ? Number(rest[limitIdx + 1]) || 8 : 8;
    const query = rest
      .filter((a, i) => a !== "--limit" && i !== limitIdx + 1)
      .join(" ")
      .trim();
    const hits = runtime.textlib.find(query, { limit }) || [];
    console.log(JSON.stringify({ count: hits.length, hits }, null, 2));
    return;
  }

  if (cmd === "show") {
    const startIdx = rest.indexOf("--start");
    const endIdx = rest.indexOf("--end");
    const start = startIdx >= 0 ? Math.max(1, Number(rest[startIdx + 1]) || 1) : 1;
    const end = endIdx >= 0 ? Number(rest[endIdx + 1]) || start + 119 : start + 119;
    const ref = rest
      .filter((a, i) => !["--start", "--end"].includes(a) && i !== startIdx + 1 && i !== endIdx + 1)
      .join(" ")
      .trim();
    const item = runtime.textlib.get(ref);
    if (!item || !item.path || !fs.existsSync(item.path)) {
      console.error(`Not found: ${ref}`);
      process.exit(1);
    }
    const lines = fs.readFileSync(item.path, "utf8").split(/\r?\n/);
    const slice = lines
      .slice(start - 1, Math.min(lines.length, end))
      .map((l, i) => `${start + i}: ${l}`)
      .join("\n");
    console.log(slice);
    return;
  }

  console.error(`Unknown command: ${cmd}`);
  process.exit(1);
}

main().catch((e) => {
  console.error(e?.message || e);
  process.exit(1);
});
