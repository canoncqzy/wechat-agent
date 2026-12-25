import fs from 'node:fs';
import path from 'node:path';
import dns from 'node:dns';
import type { Tool, ToolContext } from './types.ts';
import { isPrivateIp, safeFilename, safeThreadDir, uniquePath } from '../util.ts';

export function outboxDir(ctx: Pick<ToolContext, 'cfg' | 'threadId'>): string {
  return path.join(ctx.cfg.outboxDir, safeThreadDir(ctx.threadId));
}

const MIME_EXT: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/png': '.png',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/bmp': '.bmp',
  'image/svg+xml': '.svg',
  'application/pdf': '.pdf',
  'text/plain': '.txt',
  'text/html': '.html',
  'application/json': '.json',
  'application/zip': '.zip',
  'audio/mpeg': '.mp3',
  'video/mp4': '.mp4',
};

/** 校验 URL：仅 http/https，禁止 localhost / 内网 / 回环 / 保留地址。 */
export async function validateUrl(urlStr: string): Promise<URL> {
  let u: URL;
  try {
    u = new URL(urlStr);
  } catch {
    throw new Error('URL 格式不正确');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('只允许 http/https 链接');
  const host = u.hostname.toLowerCase();
  if (!host) throw new Error('URL 缺少主机名');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error('禁止访问本机或内网地址');
  }
  let addrs: Array<{ address: string; family: number }>;
  try {
    addrs = await dns.promises.lookup(host, { all: true });
  } catch {
    throw new Error(`域名解析失败：${host}`);
  }
  if (!addrs.length) throw new Error(`域名解析失败：${host}`);
  for (const a of addrs) {
    if (isPrivateIp(a.address)) throw new Error('禁止访问本机或内网地址');
  }
  return u;
}

async function fetchFollowingRedirects(u: URL, maxRedirects = 5, timeoutMs = 60000): Promise<Response> {
  let current = u;
  for (let i = 0; i <= maxRedirects; i++) {
    const res = await fetch(current, {
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
      headers: { 'user-agent': 'wechat-agent/1.0' },
    });
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const loc = res.headers.get('location');
      try {
        await res.body?.cancel();
      } catch {
        /* ignore */
      }
      if (!loc) throw new Error(`重定向缺少 Location（HTTP ${res.status}）`);
      const next = new URL(loc, current);
      await validateUrl(next.toString());
      current = next;
      continue;
    }
    return res;
  }
  throw new Error('重定向次数过多');
}

export const downloadFileTool: Tool = {
  name: 'download_file',
  description:
    '下载 http/https 链接的图片或文件，保存到本会话 outbox 目录，返回本地绝对路径、类型和大小。禁止内网地址，单文件上限见配置（约 25MB）。下载后可用 send_image / send_file 发出去。',
  parameters: {
    type: 'object',
    properties: {
      url: { type: 'string', description: '要下载的 http/https 链接' },
      name: { type: 'string', description: '可选：保存的文件名（如 cat.jpg）；不传则按链接和类型自动命名' },
    },
    required: ['url'],
    additionalProperties: false,
  },
  channels: 'both',
  async execute(ctx, args) {
    const rawUrl = String(args.url ?? '').trim();
    if (!rawUrl) return '下载失败：url 不能为空';
    try {
      const u = await validateUrl(rawUrl);
      const res = await fetchFollowingRedirects(u);
      if (!res.ok) {
        try {
          await res.body?.cancel();
        } catch {
          /* ignore */
        }
        return `下载失败：HTTP ${res.status}`;
      }
      const cl = Number(res.headers.get('content-length') ?? '');
      if (Number.isFinite(cl) && cl > ctx.cfg.downloadMaxBytes) {
        try {
          await res.body?.cancel();
        } catch {
          /* ignore */
        }
        return `下载失败：文件过大（${cl} 字节，上限 ${ctx.cfg.downloadMaxBytes}）`;
      }
      const contentType = (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase() || 'application/octet-stream';

      let filename = '';
      if (args.name) filename = safeFilename(String(args.name));
      if (!filename) {
        try {
          const base = decodeURIComponent(u.pathname.split('/').pop() ?? '');
          if (base) filename = safeFilename(base);
        } catch {
          /* ignore */
        }
      }
      if (!filename) filename = `download-${Date.now()}`;
      if (!/\.[a-z0-9]{1,8}$/i.test(filename)) {
        const ext = MIME_EXT[contentType] ?? '';
        if (ext) filename += ext;
      }

      const dir = outboxDir(ctx);
      fs.mkdirSync(dir, { recursive: true });
      const dest = uniquePath(dir, filename);
      const fd = fs.openSync(dest, 'wx');
      let total = 0;
      try {
        const reader = res.body?.getReader();
        if (reader) {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value) continue;
            total += value.byteLength;
            if (total > ctx.cfg.downloadMaxBytes) throw new Error(`文件超过上限 ${ctx.cfg.downloadMaxBytes} 字节`);
            fs.writeSync(fd, value);
          }
        } else {
          const buf = Buffer.from(await res.arrayBuffer());
          total = buf.byteLength;
          if (total > ctx.cfg.downloadMaxBytes) throw new Error(`文件超过上限 ${ctx.cfg.downloadMaxBytes} 字节`);
          fs.writeSync(fd, buf);
        }
      } catch (e) {
        try {
          fs.closeSync(fd);
        } catch {
          /* ignore */
        }
        try {
          fs.unlinkSync(dest);
        } catch {
          /* ignore */
        }
        return `下载失败：${(e as Error).message}`;
      }
      fs.closeSync(fd);
      return `已下载：${dest}\n类型：${contentType}\n大小：${total} 字节\n文件名：${path.basename(dest)}`;
    } catch (e) {
      return `下载失败：${(e as Error).message}`;
    }
  },
};

export const saveTextFileTool: Tool = {
  name: 'save_text_file',
  description: '把一段文本内容保存为文件，放到本会话 outbox 目录（不覆盖已有文件，重名自动加序号）。返回本地绝对路径。之后可用 send_file 发出去。',
  parameters: {
    type: 'object',
    properties: {
      name: { type: 'string', description: '文件名，例如 report.md、note.txt' },
      content: { type: 'string', description: '文件文本内容' },
    },
    required: ['name', 'content'],
    additionalProperties: false,
  },
  channels: 'both',
  async execute(ctx, args) {
    const name = safeFilename(String(args.name ?? '') || 'text.txt');
    const content = String(args.content ?? '');
    if (content.length > 2_000_000) return '保存失败：内容过大（最多 2,000,000 字符）';
    if (Buffer.byteLength(content, 'utf8') > 5 * 1024 * 1024) return '保存失败：内容过大（UTF-8 编码后最多 5MB）';
    try {
      const dir = outboxDir(ctx);
      fs.mkdirSync(dir, { recursive: true });
      // uniquePath 之后用 'wx' 独占创建，避免并发下两个请求写到同一个路径互相覆盖
      let dest = '';
      for (let attempt = 0; attempt < 5; attempt++) {
        dest = uniquePath(dir, name);
        try {
          fs.writeFileSync(dest, content, { encoding: 'utf8', flag: 'wx' });
          break;
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code === 'EEXIST' && attempt < 4) continue;
          throw e;
        }
      }
      return `已保存：${dest}（${content.length} 字符）`;
    } catch (e) {
      return `保存失败：${(e as Error).message}`;
    }
  },
};
