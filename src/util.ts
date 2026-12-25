import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** 粗略 token 估算：CJK 字符 ≈ 1 token，其它字符 4 个 ≈ 1 token。仅用于触发压缩判断。 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp >= 0x2e80) cjk++;
    else other++;
  }
  return cjk + Math.ceil(other / 4);
}

export function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  let cut = Math.max(0, Math.floor(max));
  // 不要把 UTF-16 代理对切成两半（否则会出现乱码 �）
  if (cut > 0) {
    const code = text.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
  }
  return `${text.slice(0, cut)}\n...[已截断，原长 ${text.length} 字符；可再次调用并分页读取]`;
}

export function sha1(s: string): string {
  return crypto.createHash('sha1').update(s).digest('hex');
}

export function nowIso(): string {
  return new Date().toISOString();
}

const SENSITIVE_RE = [
  /(^|\/)\.ssh(\/|$)/,
  /(^|\/)\.gnupg(\/|$)/,
  /(^|\/)\.aws(\/|$)/,
  /(^|\/)\.env(\.|$|\/)/i,
  /credential/i,
  /secret/i,
  /token/i,
  /\.pem$/i,
  /\.key$/i,
  /\.p12$/i,
  /\.pfx$/i,
  /(^|\/)id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/i,
  /^\/etc\/shadow$/,
  /^\/etc\/gshadow$/,
  /^\/etc\/passwd$/,
  /(^|\/)\.bash_history$/,
  /(^|\/)\.zsh_history$/,
  /(^|\/)\.netrc$/,
  /(^|\/)\.git-credentials$/,
  /(^|\/)\.docker\/config\.json$/,
];

/** 敏感路径（读/写前需要确认）。只做字符串判断，不解析符号链接。 */
export function isSensitivePath(p: string): boolean {
  // 先做路径归约（/etc/../etc/shadow、a/./.ssh/id_rsa 等要能识别出来）
  const norm = path.posix.normalize(String(p).replace(/\\/g, '/')).toLowerCase();
  return SENSITIVE_RE.some((re) => re.test(norm));
}

const SYSTEM_PREFIXES = ['/etc', '/usr', '/boot', '/dev', '/bin', '/sbin', '/lib', '/lib64', '/proc', '/sys', '/var', '/opt'];

export function isSystemPath(p: string): boolean {
  // 相对路径也要按当前工作目录解析成绝对路径再比前缀，否则 `etc/passwd` 这类写法会绕过
  const norm = path.posix.normalize(path.resolve(String(p).replace(/\\/g, '/')));
  return SYSTEM_PREFIXES.some((pre) => norm === pre || norm.startsWith(`${pre}/`));
}

export function safeFilename(name: string): string {
  const base = path.basename(String(name || '').replace(/\\/g, '/'));
  const cleaned = base
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[^\w.\-\u4e00-\u9fff]+/g, '_')
    .replace(/^\.+/, '')
    .slice(0, 100);
  return cleaned || 'file';
}

/** 在 dir 下找一个不冲突的文件路径：重名则加 -2、-3… 序号。 */
export function uniquePath(dir: string, filename: string): string {
  const safe = safeFilename(filename);
  const ext = path.extname(safe);
  const stem = ext ? safe.slice(0, -ext.length) : safe;
  let candidate = path.join(dir, safe);
  let i = 2;
  while (fs.existsSync(candidate) && i < 10000) {
    candidate = path.join(dir, `${stem}-${i}${ext}`);
    i++;
  }
  return candidate;
}

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let n = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const v = Number(part);
    if (v > 255) return null;
    n = n * 256 + v;
  }
  return n >>> 0;
}

function isPrivateIpv4Int(n: number): boolean {
  const a = (n >>> 24) & 255;
  const b = (n >>> 16) & 255;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a >= 224) return true;
  return false;
}

/** 把 IPv6（含 :: 缩写、内嵌 IPv4 尾巴）展开成 8 个 16 位组；非法返回 null。 */
function parseIpv6(input: string): number[] | null {
  let s = input;
  const v4m = s.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (v4m) {
    const v = ipv4ToInt(v4m[1]);
    if (v === null) return null;
    s = `${s.slice(0, s.length - v4m[1].length)}${((v >>> 16) & 0xffff).toString(16)}:${(v & 0xffff).toString(16)}`;
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const toGroups = (part: string): number[] | null => {
    if (!part) return [];
    const out: number[] = [];
    for (const g of part.split(':')) {
      if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
      out.push(parseInt(g, 16));
    }
    return out;
  };
  const left = toGroups(halves[0]);
  if (!left) return null;
  if (halves.length === 1) return left.length === 8 ? left : null;
  const right = toGroups(halves[1]);
  if (!right) return null;
  if (left.length + right.length >= 8) return null;
  return [...left, ...new Array(8 - left.length - right.length).fill(0), ...right];
}

/** 判断 IP 是否属于私网/回环/链路本地/保留段（SSRF 防护）。格式非法时按危险处理。 */
export function isPrivateIp(ip: string): boolean {
  let addr = String(ip || '').trim().toLowerCase();
  if (addr.startsWith('[') && addr.endsWith(']')) addr = addr.slice(1, -1);
  const pct = addr.indexOf('%');
  if (pct >= 0) addr = addr.slice(0, pct); // 去掉 IPv6 zone id（fe80::1%eth0）
  if (!addr.includes(':')) {
    const n = ipv4ToInt(addr);
    return n === null ? true : isPrivateIpv4Int(n);
  }
  const g = parseIpv6(addr);
  if (!g) return true;
  // IPv4 映射/兼容地址 ::ffff:a.b.c.d、::a.b.c.d 与 NAT64 64:ff9b::a.b.c.d：取低 32 位再判断
  const zeroPrefix = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0;
  if (zeroPrefix && (g[5] === 0xffff || g[5] === 0)) {
    return isPrivateIpv4Int((g[6] * 65536 + g[7]) >>> 0);
  }
  if (g[0] === 0x64 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
    return isPrivateIpv4Int((g[6] * 65536 + g[7]) >>> 0);
  }
  if ((g[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 唯一本地
  if ((g[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 链路本地
  if ((g[0] & 0xff00) === 0xff00) return true; // ff00::/8 组播
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true; // 文档保留
  if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true; // 100::/64 丢弃段
  if (g[0] === 0x2002) return true; // 6to4（内嵌 IPv4，可能指向内网）
  if (g[0] === 0x2001 && g[1] === 0) return true; // Teredo
  return false;
}

export function parseJsonSafe<T = unknown>(text: string): T | undefined {
  try {
    return JSON.parse(text) as T;
  } catch {
    return undefined;
  }
}

/** 简单去抖/延迟。 */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 把 ~ 展开成 home。 */
export function expandHome(p: string, home: string = process.env.HOME || os.homedir()): string {
  if (p === '~') return home;
  if (p.startsWith('~/')) return path.join(home, p.slice(2));
  return p;
}

export function resolveUserPath(p: string, home: string = process.env.HOME || os.homedir()): string {
  return path.resolve(expandHome(p, home));
}

/** 把 threadId 规整为可安全用作目录名的片段（正常 wxid / xxx@chatroom 原样返回）。 */
export function safeThreadDir(threadId: string): string {
  const s = String(threadId ?? '')
    .replace(/[^A-Za-z0-9._@:-]/g, '_')
    .replace(/^\.+/, '_');
  return s || '_';
}
