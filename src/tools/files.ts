import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Tool } from './types.ts';
import { isSensitivePath, isSystemPath, resolveUserPath, truncate } from '../util.ts';

export const readFileTool: Tool = {
  name: 'read_file',
  description: '读取 WSL 里的文本文件（按行分页，带行号）。path 用绝对路径（支持 ~）。offset 是起始行号（从 1 开始，默认 1），limit 是最多行数（默认 200，最多 2000）。',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: `文件绝对路径，例如 ${path.join(os.homedir(), 'note.txt')}` },
      offset: { type: 'integer', description: '起始行号（1 起，默认 1）' },
      limit: { type: 'integer', description: '最多读取行数（默认 200）' },
    },
    required: ['path'],
    additionalProperties: false,
  },
  channels: 'private',
  needsConfirm(args) {
    const p = resolveUserPath(String(args.path ?? ''));
    if (isSensitivePath(p) || isSensitivePath(String(args.path ?? ''))) return `读取敏感路径：${p}`;
    return null;
  },
  async execute(ctx, args) {
    const p = resolveUserPath(String(args.path ?? ''));
    try {
      const stat = await fs.promises.stat(p);
      if (!stat.isFile()) return `读取失败：不是文件：${p}`;
      if (stat.size > 5 * 1024 * 1024) {
        return `读取失败：文件太大（${stat.size} 字节），请用 run_command 的 head/sed 查看部分内容：${p}`;
      }
      const buf = await fs.promises.readFile(p);
      if (buf.includes(0)) return `读取失败：看起来是二进制文件（${stat.size} 字节），无法按文本读取：${p}`;
      const lines = buf.toString('utf8').split(/\r?\n/);
      const total = lines.length;
      const offset = Math.max(1, Math.floor(Number(args.offset) || 1));
      const limit = Math.min(Math.max(1, Math.floor(Number(args.limit) || 200)), 2000);
      const slice = lines.slice(offset - 1, offset - 1 + limit);
      if (slice.length === 0) return `${p}（共 ${total} 行）\n读取失败：offset=${offset} 超出总行数。`;
      const numbered = slice.map((l, i) => `${offset + i}: ${l}`).join('\n');
      const header = `${p}（共 ${total} 行，显示第 ${offset}-${Math.min(total, offset - 1 + slice.length)} 行）\n`;
      return truncate(header + numbered, ctx.cfg.toolResultMaxChars);
    } catch (e) {
      return `读取失败：${(e as Error).message}`;
    }
  },
};

export const writeFileTool: Tool = {
  name: 'write_file',
  description: '把文本写入 WSL 里的文件（不存在则创建，目录不存在自动建；已存在会覆盖——覆盖前系统会请用户确认）。path 用绝对路径。',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: '文件绝对路径' },
      content: { type: 'string', description: '要写入的文本内容' },
    },
    required: ['path', 'content'],
    additionalProperties: false,
  },
  channels: 'private',
  needsConfirm(args) {
    const p = resolveUserPath(String(args.path ?? ''));
    if (isSensitivePath(p) || isSensitivePath(String(args.path ?? ''))) return `写入敏感路径：${p}`;
    if (isSystemPath(p)) return `写入系统目录：${p}`;
    if (fs.existsSync(p)) return `覆盖已有文件：${p}`;
    return null;
  },
  async execute(ctx, args) {
    const p = resolveUserPath(String(args.path ?? ''));
    const content = String(args.content ?? '');
    try {
      await fs.promises.mkdir(path.dirname(p), { recursive: true });
      await fs.promises.writeFile(p, content, 'utf8');
      return `已写入：${p}（${content.length} 字符）`;
    } catch (e) {
      return `写入失败：${(e as Error).message}`;
    }
  },
};

export const listDirTool: Tool = {
  name: 'list_dir',
  description: `列出目录内容（名称、类型、大小）。path 用绝对路径，默认 ${os.homedir()}。`,
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: `目录绝对路径，默认 ${os.homedir()}` },
    },
    additionalProperties: false,
  },
  channels: 'private',
  async execute(ctx, args) {
    const p = resolveUserPath(String(args.path ?? '~'));
    try {
      const entries = await fs.promises.readdir(p, { withFileTypes: true });
      entries.sort((a, b) => {
        if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
      const lines = entries.slice(0, 300).map((e) => {
        let extra = '';
        if (e.isFile()) {
          try {
            extra = `  ${fs.statSync(path.join(p, e.name)).size} 字节`;
          } catch {
            /* ignore */
          }
        }
        return `${e.isDirectory() ? 'd' : '-'} ${e.name}${extra}`;
      });
      const more = entries.length > 300 ? `\n...（共 ${entries.length} 项，只显示前 300 项）` : '';
      return truncate(`目录：${p}\n${lines.join('\n')}${more}`, ctx.cfg.toolResultMaxChars);
    } catch (e) {
      return `列目录失败：${(e as Error).message}`;
    }
  },
};
