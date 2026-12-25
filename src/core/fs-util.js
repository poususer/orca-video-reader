import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

let tmpSeq = 0;

/**
 * Atomic file write using a unique sibling temp file + rename.
 * Prevents concurrent writers from clobbering a shared ".tmp" path and ensures
 * sensitive files (mode 0o600) are created with restricted permissions before moving into place.
 */
export function atomicWriteFile(filePath, content, opts = {}) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const encoding = opts.encoding ?? "utf8";
  const mode = opts.mode;
  const tmp = `${filePath}.${process.pid}.${++tmpSeq}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    const writeOpts = mode !== undefined ? { encoding, mode } : encoding;
    fs.writeFileSync(tmp, content, writeOpts);
    if (mode !== undefined) {
      try {
        fs.chmodSync(tmp, mode);
      } catch {
        // ignore on filesystems without POSIX chmod semantics
      }
    }
    try {
      fs.renameSync(tmp, filePath);
    } catch (renameErr) {
      // On Windows, AV or concurrent reader can briefly lock the target during rename; fallback cleanly.
      if (process.platform === "win32" && (renameErr?.code === "EPERM" || renameErr?.code === "EACCES" || renameErr?.code === "EBUSY")) {
        fs.writeFileSync(filePath, content, writeOpts);
        try {
          fs.unlinkSync(tmp);
        } catch {
          // ignore
        }
      } else {
        throw renameErr;
      }
    }
    if (mode !== undefined) {
      try {
        fs.chmodSync(filePath, mode);
      } catch {
        // ignore
      }
    }
  } catch (err) {
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    } catch {
      // ignore
    }
    throw err;
  }
}

export function atomicWriteJson(filePath, value, { pretty = false, trailingNewline = false, mode } = {}) {
  const serialized = pretty ? JSON.stringify(value, null, 2) : JSON.stringify(value);
  atomicWriteFile(filePath, trailingNewline ? `${serialized}\n` : serialized, { encoding: "utf8", mode });
}

/**
 * Cross-process-safe stat-validated in-memory cache (keyed by file path + mtimeMs/size/ctimeMs).
 * Eliminates redundant readFileSync + JSON.parse storms while immediately observing external edits.
 */
export function createStatCache({ maxEntries = 64, statTtlMs = 0 } = {}) {
  const map = new Map();

  function get(filePath, loader) {
    const hit = map.get(filePath);
    if (hit && statTtlMs > 0 && Date.now() - hit.checkedAt < statTtlMs) {
      return { exists: true, value: hit.value, fromCache: true };
    }
    let st;
    try {
      st = fs.statSync(filePath);
    } catch {
      map.delete(filePath);
      return { exists: false, value: null };
    }
    const stamp = `${st.mtimeMs}:${st.size}:${st.ctimeMs}:${st.mode}`;
    const now = Date.now();
    if (hit && hit.stamp === stamp) {
      hit.checkedAt = now;
      return { exists: true, value: hit.value, fromCache: true };
    }
    const value = loader(filePath, st);
    if (map.size >= maxEntries && !map.has(filePath)) {
      const oldestKey = map.keys().next().value;
      if (oldestKey !== undefined) map.delete(oldestKey);
    }
    map.set(filePath, { stamp, value, checkedAt: now });
    return { exists: true, value, fromCache: false };
  }

  function prime(filePath, value) {
    try {
      const st = fs.statSync(filePath);
      map.set(filePath, { stamp: `${st.mtimeMs}:${st.size}:${st.ctimeMs}:${st.mode}`, value, checkedAt: Date.now() });
    } catch {
      map.delete(filePath);
    }
  }

  function invalidate(filePath) {
    if (filePath) map.delete(filePath);
    else map.clear();
  }

  return { get, prime, invalidate };
}
