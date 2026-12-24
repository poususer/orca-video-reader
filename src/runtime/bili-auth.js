import dns from "node:dns";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

try {
  dns.setDefaultResultOrder("ipv4first");
} catch {
  // ignore on runtimes without setDefaultResultOrder
}

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

async function fetchBiliJson(url, headers = {}, retries = 2) {
  let lastErr;
  for (let i = 0; i < retries; i++) {
    try {
      const res = await fetch(url, {
        headers: { "User-Agent": UA, ...headers },
        signal: AbortSignal.timeout(8000),
      });
      const data = await res.json();
      return { res, data };
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr;
}

export function defaultBiliSessionPath(dataRoot = "") {
  const base = dataRoot || process.env.VIDEO_UNDERSTAND_DATA_DIR || path.join(os.homedir(), ".video-understand-mcp");
  return path.join(base, "bili-session.json");
}

export function loadSavedBiliSession(sessionPath = defaultBiliSessionPath()) {
  try {
    if (!fs.existsSync(sessionPath)) return null;
    const raw = JSON.parse(fs.readFileSync(sessionPath, "utf8"));
    if (!raw || typeof raw.cookie !== "string" || !raw.cookie.trim()) return null;
    return {
      cookie: raw.cookie.trim(),
      mid: raw.mid || null,
      uname: raw.uname || "",
      updatedAt: raw.updatedAt || null,
    };
  } catch {
    return null;
  }
}

export function saveBiliSession(session, sessionPath = defaultBiliSessionPath()) {
  fs.mkdirSync(path.dirname(sessionPath), { recursive: true });
  const payload = {
    cookie: String(session.cookie || "").trim(),
    mid: session.mid || null,
    uname: String(session.uname || ""),
    updatedAt: new Date().toISOString(),
  };
  fs.writeFileSync(sessionPath, JSON.stringify(payload, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
  return { mid: payload.mid, uname: payload.uname, updatedAt: payload.updatedAt };
}

export function clearBiliSession(sessionPath = defaultBiliSessionPath()) {
  try {
    if (fs.existsSync(sessionPath)) fs.unlinkSync(sessionPath);
    return true;
  } catch {
    return false;
  }
}

export async function fetchBiliAccountInfo(cookie) {
  if (!cookie) return { loggedIn: false, mid: null, uname: "" };
  try {
    const res = await fetch("https://api.bilibili.com/x/web-interface/nav", {
      headers: {
        "User-Agent": UA,
        Referer: "https://www.bilibili.com/",
        Cookie: cookie,
      },
      signal: AbortSignal.timeout(8000),
    });
    const j = await res.json();
    const d = j?.data || {};
    return {
      loggedIn: Boolean(d.isLogin),
      mid: d.mid || null,
      uname: String(d.uname || ""),
    };
  } catch {
    return { loggedIn: false, mid: null, uname: "" };
  }
}

export async function createBiliQrLogin() {
  const { data: j } = await fetchBiliJson("https://passport.bilibili.com/x/passport-login/web/qrcode/generate", {
    Referer: "https://passport.bilibili.com/",
  });
  if (j?.code !== 0 || !j?.data?.url || !j?.data?.qrcode_key) {
    throw new Error(j?.message || "获取 B 站登录二维码失败");
  }
  return {
    url: String(j.data.url),
    qrcodeKey: String(j.data.qrcode_key),
  };
}

function extractCookieHeader(res, fallbackUrl = "") {
  const setCookies =
    typeof res.headers.getSetCookie === "function"
      ? res.headers.getSetCookie()
      : [res.headers.get("set-cookie")].filter(Boolean);
  const pairs = new Map();
  for (const raw of setCookies) {
    const first = String(raw || "").split(";")[0].trim();
    const eq = first.indexOf("=");
    if (eq > 0) pairs.set(first.slice(0, eq).trim(), first.slice(eq + 1).trim());
  }
  // Fallback: Bilibili poll response also puts SESSDATA/bili_jct/DedeUserID in data.url query params
  if (!pairs.has("SESSDATA") && fallbackUrl) {
    try {
      const u = new URL(fallbackUrl);
      for (const k of ["DedeUserID", "DedeUserID__ckMd5", "SESSDATA", "bili_jct", "sid"]) {
        const v = u.searchParams.get(k);
        if (v) pairs.set(k, v);
      }
    } catch {
      // ignore
    }
  }
  return [...pairs.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
}

export async function pollBiliQrLogin(qrcodeKey, sessionPath = defaultBiliSessionPath()) {
  const url = `https://passport.bilibili.com/x/passport-login/web/qrcode/poll?qrcode_key=${encodeURIComponent(qrcodeKey)}`;
  const { res, data: j } = await fetchBiliJson(url, { Referer: "https://passport.bilibili.com/" });
  const d = j?.data || {};
  const code = Number(d.code);

  // 86101: 未扫码, 86090: 已扫码未确认, 86038: 已过期, 0: 登录成功
  if (code === 86101) return { status: "waiting", message: "等待手机 B 站扫码…" };
  if (code === 86090) return { status: "scanned", message: "已扫码，请在手机 B 站点击确认登录…" };
  if (code === 86038) return { status: "expired", message: "二维码已过期，请重新生成" };
  if (code !== 0) return { status: "error", message: d.message || `登录状态异常 (${code})` };

  const cookie = extractCookieHeader(res, d.url || "");
  if (!cookie || !cookie.includes("SESSDATA=")) {
    return { status: "error", message: "登录成功但未拿到有效会话凭证，请重试" };
  }
  const info = await fetchBiliAccountInfo(cookie);
  const saved = saveBiliSession({ cookie, mid: info.mid, uname: info.uname }, sessionPath);
  return {
    status: "confirmed",
    message: saved.uname ? `已登录 B 站：${saved.uname}` : "B 站扫码登录成功",
    mid: saved.mid,
    uname: saved.uname,
    updatedAt: saved.updatedAt,
  };
}
