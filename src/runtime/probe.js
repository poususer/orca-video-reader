import fs from "node:fs";
import path from "node:path";

const DEFAULT_TTL_MS = 60_000;
const probeCache = new Map();
let pathIndexCache = { envPath: "", expiresAt: 0, byName: new Map() };

function isFileSafe(p) {
  if (!p) return false;
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/**
 * Indexes every directory in process.env.PATH once (cached 60s) into a Map<filename, fullPaths[]>.
 * Looking up 8 different binaries (ffmpeg, yt-dlp, python, codex, agy, claude, orca...) then costs O(1)
 * instead of 1,200+ redundant statSync syscalls or 8 `where`/`which` subprocess spawns.
 */
function getPathIndex() {
  const envPath = process.env.PATH || process.env.Path || "";
  const now = Date.now();
  if (pathIndexCache.envPath === envPath && now < pathIndexCache.expiresAt) {
    return pathIndexCache.byName;
  }
  const isWin = process.platform === "win32";
  const byName = new Map();
  const seenDirs = new Set();
  for (const rawDir of envPath.split(path.delimiter)) {
    const dir = rawDir.trim().replace(/^"|"$/g, "");
    if (!dir) continue;
    const dirKey = isWin ? dir.toLowerCase() : dir;
    if (seenDirs.has(dirKey)) continue;
    seenDirs.add(dirKey);
    let entries;
    try {
      entries = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (let i = 0; i < entries.length; i++) {
      const name = entries[i];
      const key = isWin ? name.toLowerCase() : name;
      let list = byName.get(key);
      if (!list) {
        list = [];
        byName.set(key, list);
      }
      list.push(path.join(dir, name));
    }
  }
  pathIndexCache = { envPath, expiresAt: now + DEFAULT_TTL_MS, byName };
  return byName;
}

/**
 * Pure-JS PATH lookup (zero `where` / `which` subprocess spawns).
 * On Windows, prefers native `.exe` over `.cmd`/`.bat`, avoids `.ps1` shims,
 * and strictly rejects `.cmd`/`.bat` when `allowShellShim` is false.
 */
export function findBinariesInPath(name, { extraPaths = [], allowShellShim = true, filter = null } = {}) {
  const isWin = process.platform === "win32";
  const seen = new Set();
  const out = [];

  const pushIfValid = (p, verifyFile = true) => {
    const norm = String(p || "").trim();
    if (!norm) return;
    const key = isWin ? norm.toLowerCase() : norm;
    if (seen.has(key)) return;
    if (filter && !filter(norm)) return;
    if (!verifyFile || isFileSafe(norm)) {
      seen.add(key);
      out.push(norm);
    }
  };

  for (const p of extraPaths) pushIfValid(p, true);

  const byName = getPathIndex();
  const hasExt = Boolean(path.extname(name));
  const exts = isWin
    ? hasExt
      ? [""]
      : allowShellShim
        ? [".exe", ".cmd", ".bat", ".com"]
        : [".exe", ".com"]
    : [""];

  for (const ext of exts) {
    const key = isWin ? (name + ext).toLowerCase() : name + ext;
    const hits = byName.get(key);
    if (!hits) continue;
    for (let i = 0; i < hits.length; i++) {
      pushIfValid(hits[i], true);
    }
  }

  if (isWin && out.length > 0) {
    const rank = (p) => {
      if (/\.exe$/i.test(p)) return 0;
      if (/\.com$/i.test(p)) return 1;
      if (/\.(cmd|bat)$/i.test(p)) return allowShellShim ? 2 : 99;
      if (/\.ps1$/i.test(p)) return 99;
      return 3;
    };
    const filtered = out.filter((p) => rank(p) < 99);
    filtered.sort((a, b) => rank(a) - rank(b));
    return filtered;
  }
  return out;
}

export function findBinaryInPath(name, opts = {}) {
  const hits = findBinariesInPath(name, opts);
  return hits[0] || "";
}

export function probeCached(key, compute, ttlMs = DEFAULT_TTL_MS) {
  const now = Date.now();
  const hit = probeCache.get(key);
  if (hit && now < hit.expiresAt) return hit.value;
  const value = compute();
  probeCache.set(key, { value, expiresAt: now + ttlMs });
  return value;
}

export function invalidateProbeCache(prefix = "") {
  if (!prefix) {
    probeCache.clear();
    pathIndexCache.expiresAt = 0;
    return;
  }
  for (const k of probeCache.keys()) {
    if (k === prefix || k.startsWith(`${prefix}:`)) {
      probeCache.delete(k);
    }
  }
}
