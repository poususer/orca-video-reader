// 从 AuraBot 内核 net/index.js 抽取的公网地址与逐跳重定向守卫（市场模块内自包含，使用 Node 内置 fetch）。
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

function isPrivateIpv4(ip) {
  const o = String(ip || '').split('.').map(Number);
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
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113) ||
    a >= 224
  );
}
const v4FromGroups = (hi, lo) => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
function v6Groups(ip) {
  const groups = [];
  let i = 0;
  while (i < ip.length) {
    if (ip[i] === ':') { i++; continue; }
    let end = i;
    let hex = '';
    while (end < ip.length && /[0-9a-f]/i.test(ip[end])) { hex += ip[end]; end++; }
    if (ip[end] === '.') {
      const tail = ip.slice(i).match(/(\d{1,3}(?:\.\d{1,3}){3})$/);
      if (!tail) return null;
      const v4 = tail[1].split('.').map(Number);
      if (v4.length !== 4 || v4.some((x) => !Number.isInteger(x) || x < 0 || x > 255)) return null;
      groups.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      break;
    }
    groups.push(parseInt(hex || '0', 16));
    i = end;
  }
  return groups;
}
function isPrivateIpv6(groups) {
  if (!groups || groups.length !== 8) return true;
  const [a, b, c] = groups;
  if (a === 0 && b === 0 && c === 0 && groups.slice(3).every((x) => x === 0)) return true; // ::
  if (a === 0 && b === 0 && c === 0 && groups[3] !== 0 && groups.slice(4).every((x) => x === 0)) return true; // ::1
  if ((a & 0xffc0) === 0xfe80) return true; // link-local
  if ((a & 0xfe00) === 0xfc00) return true; // unique local
  if (a === 0x2001 && b === 0xdb8) return true; // documentation
  if (a === 0 && groups.slice(1).every((x) => x === 0)) return true;
  if (a === 0 && b === 0xffff) { // IPv4-mapped
    return isPrivateIpv4(v4FromGroups(groups[6], groups[7]));
  }
  return false;
}
export function isPrivateIp(ip) {
  if (!ip) return true;
  let s = String(ip).trim().toLowerCase().split('%')[0];
  if (!s) return true;
  if (isIP(s) === 4) return isPrivateIpv4(s);
  if (s.includes('.')) {
    const m = s.match(/(\d{1,3}(?:\.\d{1,3}){3})$/);
    if (!m) return true;
    const v4 = m[1].split('.').map(Number);
    if (v4.length !== 4 || v4.some((x) => !Number.isInteger(x) || x < 0 || x > 255)) return true;
    s = s.slice(0, m.index) + ((v4[0] << 8) | v4[1]).toString(16) + ':' + ((v4[2] << 8) | v4[3]).toString(16);
  }
  if (isIP(s) === 4) return isPrivateIpv4(s);
  return isPrivateIpv6(v6Groups(s));
}
export function ssrfBlocked(ips, mode = 'strict') {
  const list = (Array.isArray(ips) ? ips : []).filter((x) => typeof x === 'string' && x);
  if (!list.length) return true;
  return mode === 'loose' ? list.every(isPrivateIp) : list.some(isPrivateIp);
}
export async function assertPublicUrl(url) {
  const u = new URL(url);
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('只允许 http / https');
  const host = u.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.localhost')) throw new Error('不允许访问本机地址');
  const ips = isIP(host) ? [host] : (await lookup(host, { all: true, verbatim: true })).map((x) => x.address);
  if (ssrfBlocked(ips)) throw new Error('不允许访问内网地址');
}
export async function fetchGuarded(url, o = {}) {
  const fetchImpl = o.fetchImpl ?? fetch;
  let current = String(url);
  for (let hop = 0; hop <= 5; hop++) {
    await assertPublicUrl(current);
    const timeout = AbortSignal.timeout(o.timeoutMs ?? 20000);
    const signal = o.signal ? AbortSignal.any([o.signal, timeout]) : timeout;
    const request = { signal, redirect: 'manual', headers: o.headers };
    let r;
    try {
      r = await fetchImpl(current, request);
    } catch (error) {
      const cause = error?.cause;
      if (cause?.code) throw new Error(`${error.message} (${cause.code})`, { cause });
      throw error;
    }
    if ([301, 302, 303, 307, 308].includes(r.status)) {
      const loc = r.headers.get('location');
      if (loc) {
        await r.body?.cancel();
        current = new URL(loc, current).href;
        continue;
      }
    }
    return r;
  }
  throw new Error('重定向次数太多');
}
