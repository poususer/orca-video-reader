// 公网地址与逐跳重定向守卫（市场模块内自包含，使用 Node 内置 fetch）。
// 严格遵循 RFC 4291 / RFC 6890 展开完整 IPv6（含 :: 压缩与 IPv4 映射），彻底杜绝扩展形式 SSRF 绕过。
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

function isPrivateIpv4(ip) {
  const o = String(ip || "").split(".").map(Number);
  if (o.length !== 4 || o.some((x) => !Number.isInteger(x) || x < 0 || x > 255)) return true;
  const [a, b, c] = o;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) ||
    (a === 192 && b === 88 && c === 99) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113) ||
    a >= 224
  );
}

const v4FromGroups = (hi, lo) => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;

/** Parse any valid IPv6 string (compressed `::`, full 8-group, or embedded IPv4 tail) into 8 16-bit integers. */
function parseIpv6Groups(raw) {
  let s = String(raw || "").trim().toLowerCase().split("%")[0];
  if (!s) return null;

  // Convert trailing embedded IPv4 (e.g. ::ffff:127.0.0.1 or 0:0:0:0:0:ffff:127.0.0.1) into two hex groups
  if (s.includes(".")) {
    const lastColon = s.lastIndexOf(":");
    if (lastColon === -1) return null;
    const v4Str = s.slice(lastColon + 1);
    const v4 = v4Str.split(".").map(Number);
    if (v4.length !== 4 || v4.some((x) => !Number.isInteger(x) || x < 0 || x > 255)) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    s = `${s.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = s.split("::");
  if (halves.length > 2) return null;

  const parsePart = (part) => {
    if (!part) return [];
    const segs = part.split(":");
    const nums = [];
    for (const seg of segs) {
      if (!/^[0-9a-f]{1,4}$/.test(seg)) return null;
      nums.push(parseInt(seg, 16));
    }
    return nums;
  };

  if (halves.length === 1) {
    const groups = parsePart(halves[0]);
    return groups && groups.length === 8 ? groups : null;
  }

  const left = parsePart(halves[0]);
  const right = parsePart(halves[1]);
  if (!left || !right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array(missing).fill(0), ...right];
}

function isPrivateIpv6(groups) {
  if (!groups || groups.length !== 8) return true;
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups;
  const prefix5Zero = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0;

  if (prefix5Zero && g5 === 0) {
    // :: (unspecified) and ::1 (loopback)
    if (g6 === 0 && (g7 === 0 || g7 === 1)) return true;
    // IPv4-compatible ::a.b.c.d (deprecated)
    return isPrivateIpv4(v4FromGroups(g6, g7));
  }
  // IPv4-mapped ::ffff:a.b.c.d (RFC 4291)
  if (prefix5Zero && g5 === 0xffff) {
    return isPrivateIpv4(v4FromGroups(g6, g7));
  }
  // IPv4-translated ::ffff:0:a.b.c.d
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) {
    return isPrivateIpv4(v4FromGroups(g6, g7));
  }
  // NAT64 well-known prefix 64:ff9b::/96 & local-use 64:ff9b:1::/48
  if (g0 === 0x0064 && g1 === 0xff9b && ((g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) || g2 === 1)) {
    return g2 === 1 ? true : isPrivateIpv4(v4FromGroups(g6, g7));
  }
  if ((g0 & 0xffc0) === 0xfe80) return true; // link-local fe80::/10
  if ((g0 & 0xffc0) === 0xfec0) return true; // deprecated site-local fec0::/10
  if ((g0 & 0xfe00) === 0xfc00) return true; // unique local fc00::/7
  if ((g0 & 0xff00) === 0xff00) return true; // multicast ff00::/8
  if (g0 === 0x2001 && g1 === 0x0db8) return true; // documentation 2001:db8::/32
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true; // discard-only 100::/64
  return false;
}

export function isPrivateIp(ip) {
  if (!ip) return true;
  const s = String(ip).trim().toLowerCase().split("%")[0];
  if (!s) return true;
  if (isIP(s) === 4) return isPrivateIpv4(s);
  const groups = parseIpv6Groups(s);
  return isPrivateIpv6(groups);
}

export function ssrfBlocked(ips, mode = "strict") {
  const list = (Array.isArray(ips) ? ips : []).filter((x) => typeof x === "string" && x);
  if (!list.length) return true;
  return mode === "loose" ? list.every(isPrivateIp) : list.some(isPrivateIp);
}

export async function assertPublicUrl(url) {
  const u = new URL(url);
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("只允许 http / https");
  const host = u.hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "").toLowerCase();
  if (!host || host === "localhost" || host.endsWith(".localhost")) throw new Error("不允许访问本机地址");
  const ips = isIP(host) ? [host] : (await lookup(host, { all: true, verbatim: true })).map((x) => x.address);
  if (ssrfBlocked(ips)) throw new Error("不允许访问内网地址");
}

export async function fetchGuarded(url, o = {}) {
  const fetchImpl = o.fetchImpl ?? fetch;
  let current = String(url);
  for (let hop = 0; hop <= 5; hop++) {
    await assertPublicUrl(current);
    const timeout = AbortSignal.timeout(o.timeoutMs ?? 20000);
    const signal = o.signal ? AbortSignal.any([o.signal, timeout]) : timeout;
    const request = { signal, redirect: "manual", headers: o.headers };
    let r;
    try {
      r = await fetchImpl(current, request);
    } catch (error) {
      const cause = error?.cause;
      if (cause?.code) throw new Error(`${error.message} (${cause.code})`, { cause });
      throw error;
    }
    if ([301, 302, 303, 307, 308].includes(r.status)) {
      const loc = r.headers.get("location");
      if (loc) {
        await r.body?.cancel();
        current = new URL(loc, current).href;
        continue;
      }
    }
    return r;
  }
  throw new Error("重定向次数太多");
}
