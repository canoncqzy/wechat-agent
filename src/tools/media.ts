import fs from 'node:fs';
import path from 'node:path';
import type { Tool, ToolContext } from './types.ts';
import { resolveUserPath, safeThreadDir } from '../util.ts';

async function realOrNull(p: string): Promise<string | null> {
  try {
    return await fs.promises.realpath(p);
  } catch {
    return null;
  }
}

/**
 * 校验要发送的路径：
 * - 私聊：不限；
 * - 群聊：realpath 必须位于本群 outbox 或本群入站媒体目录内（防 ../ 与符号链接逃逸）。
 */
export async function checkSendPath(ctx: ToolContext, rawPath: string): Promise<{ ok: true; real: string } | { ok: false; error: string }> {
  const p = resolveUserPath(rawPath);
  const real = await realOrNull(p);
  if (!real) return { ok: false, error: `文件不存在：${p}` };
  try {
    const st = await fs.promises.stat(real);
    if (!st.isFile()) return { ok: false, error: `不是文件：${p}` };
  } catch {
    return { ok: false, error: `无法读取文件：${p}` };
  }
  if (!ctx.isGroup) return { ok: true, real };

  if (!ctx.threadId) return { ok: false, error: '会话标识为空，无法校验群聊发送路径' };
  const dir = safeThreadDir(ctx.threadId);
  const dirs = [path.join(ctx.cfg.outboxDir, dir), path.join(ctx.cfg.mediaDir, dir)];
  for (const d of dirs) {
    const rd = await realOrNull(d);
    if (rd && (real === rd || real.startsWith(rd + path.sep))) return { ok: true, real };
  }
  return {
    ok: false,
    error:
      '群聊里只能发送本群 outbox 里的文件（download_file / save_text_file 生成）或本群收到的附件；其他路径不允许发送。',
  };
}

export const sendImageTool: Tool = {
  name: 'send_image',
  description:
    '把一张图片发到当前微信会话（可带 caption 说明文字）。path 用绝对路径。群聊里只能发本群 outbox（download_file / save_text_file 生成）或本群收到的附件；私聊不限。',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: '图片文件的绝对路径' },
      caption: { type: 'string', description: '可选：随图片发送的一句话说明' },
    },
    required: ['path'],
    additionalProperties: false,
  },
  channels: 'both',
  async execute(ctx, args) {
    const raw = String(args.path ?? '').trim();
    if (!raw) return '发送失败：path 不能为空';
    const chk = await checkSendPath(ctx, raw);
    if (!chk.ok) return `发送失败：${chk.error}`;
    try {
      const caption = args.caption ? String(args.caption) : undefined;
      await ctx.wx.sendImage(ctx.threadId, chk.real, caption, `agent-img-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
      return `已发送图片：${path.basename(chk.real)}`;
    } catch (e) {
      return `发送失败：${(e as Error).message}`;
    }
  },
};

export const sendFileTool: Tool = {
  name: 'send_file',
  description:
    '把文件发到当前微信会话（可带 caption 说明文字）。path 用绝对路径。群聊里只能发本群 outbox 或本群收到的附件；私聊不限。',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: '文件的绝对路径' },
      caption: { type: 'string', description: '可选：随文件发送的一句话说明' },
    },
    required: ['path'],
    additionalProperties: false,
  },
  channels: 'both',
  async execute(ctx, args) {
    const raw = String(args.path ?? '').trim();
    if (!raw) return '发送失败：path 不能为空';
    const chk = await checkSendPath(ctx, raw);
    if (!chk.ok) return `发送失败：${chk.error}`;
    try {
      const caption = args.caption ? String(args.caption) : undefined;
      await ctx.wx.sendFile(ctx.threadId, chk.real, caption, `agent-file-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
      return `已发送文件：${path.basename(chk.real)}`;
    } catch (e) {
      return `发送失败：${(e as Error).message}`;
    }
  },
};
