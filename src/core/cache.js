import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteJson } from "./fs-util.js";

export function cacheKey(parts) {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 32);
}

export function createCache({ dir, log = () => {} }) {
  mkdirSync(dir, { recursive: true });
  const stats = { hits: 0, misses: 0 };
  let cachedCount = null;
  let cachedDirMtime = -1;
  const fileOf = (key) => join(dir, `${key}.json`);

  function invalidateCount() {
    cachedCount = null;
    cachedDirMtime = -1;
  }

  function get(key, ttlSec = 0) {
    const file = fileOf(key);
    if (!existsSync(file)) {
      stats.misses++;
      return null;
    }
    try {
      const rec = JSON.parse(readFileSync(file, "utf8"));
      if (!rec || typeof rec !== "object" || !rec.result) throw new Error("记录损坏");
      if (ttlSec > 0 && Date.now() - rec.savedAt > ttlSec * 1e3) {
        try {
          unlinkSync(file);
        } catch {
          // ignore
        }
        invalidateCount();
        stats.misses++;
        return null;
      }
      stats.hits++;
      return { ...rec.result, cachedAt: new Date(rec.savedAt).toISOString() };
    } catch (e) {
      try {
        unlinkSync(file);
      } catch {
        // ignore
      }
      invalidateCount();
      log(`[video-understand] 缓存记录损坏已清除: ${e.message}`);
      stats.misses++;
      return null;
    }
  }

  function put(key, result) {
    try {
      atomicWriteJson(fileOf(key), { savedAt: Date.now(), result });
      invalidateCount();
    } catch (e) {
      log(`[video-understand] 缓存写入失败: ${e.message}`);
    }
  }

  function count() {
    try {
      const st = statSync(dir);
      if (cachedCount !== null && st.mtimeMs === cachedDirMtime) {
        return cachedCount;
      }
      let n = 0;
      for (const name of readdirSync(dir)) {
        if (name.endsWith(".json")) n++;
      }
      cachedCount = n;
      cachedDirMtime = st.mtimeMs;
      return n;
    } catch {
      return 0;
    }
  }

  function trim(maxEntries = 0) {
    if (!(maxEntries > 0)) return;
    let files;
    try {
      files = readdirSync(dir)
        .filter((n) => n.endsWith(".json"))
        .map((n) => ({ n, m: statSync(join(dir, n)).mtimeMs }));
    } catch {
      return;
    }
    if (files.length <= maxEntries) return;
    files.sort((a, b) => a.m - b.m);
    for (const f of files.slice(0, files.length - maxEntries)) {
      try {
        unlinkSync(join(dir, f.n));
      } catch {
        // ignore
      }
    }
    invalidateCount();
  }

  function clear() {
    try {
      for (const n of readdirSync(dir)) {
        if (n.endsWith(".json")) {
          try {
            unlinkSync(join(dir, n));
          } catch {
            // ignore
          }
        }
      }
    } catch {
      // ignore
    }
    invalidateCount();
    stats.hits = 0;
    stats.misses = 0;
  }

  return { get, put, trim, clear, count, stats };
}
