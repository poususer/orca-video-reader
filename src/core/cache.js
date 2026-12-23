import { createHash } from "node:crypto";
import { join } from "node:path";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  unlinkSync,
  writeFileSync
} from "node:fs";
function cacheKey(parts) {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 32);
}
function createCache({ dir, log = (_message) => {
} }) {
  mkdirSync(dir, { recursive: true });
  const stats = { hits: 0, misses: 0 };
  const fileOf = (key) => join(dir, key + ".json");
  function get(key, ttlSec = 0) {
    const file = fileOf(key);
    if (!existsSync(file)) {
      stats.misses++;
      return null;
    }
    try {
      const rec = JSON.parse(readFileSync(file, "utf8"));
      if (!rec || typeof rec !== "object" || !rec.result) throw new Error("\u8BB0\u5F55\u635F\u574F");
      if (ttlSec > 0 && Date.now() - rec.savedAt > ttlSec * 1e3) {
        unlinkSync(file);
        stats.misses++;
        return null;
      }
      stats.hits++;
      return { ...rec.result, cachedAt: new Date(rec.savedAt).toISOString() };
    } catch (e) {
      try {
        unlinkSync(file);
      } catch {
      }
      log(`[video-understand] \u7F13\u5B58\u8BB0\u5F55\u635F\u574F\u5DF2\u6E05\u9664: ${e.message}`);
      stats.misses++;
      return null;
    }
  }
  function put(key, result) {
    try {
      writeFileSync(fileOf(key), JSON.stringify({ savedAt: Date.now(), result }), "utf8");
    } catch (e) {
      log(`[video-understand] \u7F13\u5B58\u5199\u5165\u5931\u8D25: ${e.message}`);
    }
  }
  function count() {
    try {
      return readdirSync(dir).filter((n) => n.endsWith(".json")).length;
    } catch {
      return 0;
    }
  }
  function trim(maxEntries = 0) {
    if (!(maxEntries > 0)) return;
    let files;
    try {
      files = readdirSync(dir).filter((n) => n.endsWith(".json")).map((n) => {
        const st = statSync(join(dir, n));
        return { n, m: st.mtimeMs };
      });
    } catch {
      return;
    }
    if (files.length <= maxEntries) return;
    files.sort((a, b) => a.m - b.m);
    for (const f of files.slice(0, files.length - maxEntries)) {
      try {
        unlinkSync(join(dir, f.n));
      } catch {
      }
    }
  }
  function clear() {
    try {
      for (const n of readdirSync(dir)) {
        if (n.endsWith(".json")) {
          try {
            unlinkSync(join(dir, n));
          } catch {
          }
        }
      }
    } catch {
    }
    stats.hits = 0;
    stats.misses = 0;
  }
  return { get, put, trim, clear, count, stats };
}
export {
  cacheKey,
  createCache
};
