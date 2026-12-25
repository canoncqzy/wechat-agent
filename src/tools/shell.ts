import path from 'node:path';
import { spawn } from 'node:child_process';
import type { Tool } from './types.ts';
import { expandHome, isSensitivePath, resolveUserPath, truncate } from '../util.ts';
import os from 'node:os';

const READONLY_PROGRAMS = new Set([
  'ls',
  'pwd',
  'echo',
  'date',
  'whoami',
  'id',
  'uname',
  'df',
  'du',
  'wc',
  'head',
  'tail',
  'grep',
  'file',
  'stat',
  'which',
  'cat',
]);

/** 只读白名单：单一简单命令、无 shell 元字符、程序在名单内、路径参数不敏感、不带递归选项。 */
export function isReadonlyCommand(command: string, cwd: string): boolean {
  const cmd = command.trim();
  if (!cmd) return false;
  if (/[\n\r]/.test(cmd)) return false;
  // 元字符之外，glob（* ? [ ]）、花括号展开（{a,b}）、反斜杠转义也会让「看起来是普通参数」变成别的路径
  if (/[;|&><`$()*?[\]{}\\]/.test(cmd)) return false;
  const parts = cmd.split(/\s+/);
  const prog = parts[0];
  if (prog.includes('/') || prog.includes('\\')) return false; // 不允许带路径的程序名（如 /tmp/x/ls）
  if (!READONLY_PROGRAMS.has(prog)) return false;
  if (prog === 'date' && parts.some((p) => p === '-s' || p.startsWith('--set'))) return false;
  for (const a of parts.slice(1)) {
    if (a.startsWith('-')) {
      // 递归/全量枚举选项可能把敏感目录里的文件名或内容带出来 → 需要确认
      if (prog !== 'date' && /^-[A-Za-z]*[rR][A-Za-z]*$/.test(a)) return false;
      if (/^--(recursive|dereference-recursive)\b/.test(a)) return false;
      if (prog === 'du' && (a === '--all' || /^-[A-Za-z]*a[A-Za-z]*$/.test(a))) return false;
      // --opt=value 形式：value 也可能是路径（--file=…、--files0-from=…），要按路径检查
      const eq = a.indexOf('=');
      if (eq > 0) {
        const val = a.slice(eq + 1).replace(/^['"]|['"]$/g, '');
        if (val && isSensitivePath(path.resolve(cwd, expandHome(val)))) return false;
      }
      continue;
    }
    const unquoted = a.replace(/^['"]|['"]$/g, '');
    const p = path.resolve(cwd, expandHome(unquoted));
    if (isSensitivePath(p)) return false;
  }
  return true;
}

function resolveCwd(cwdArg: unknown): string {
  const home = process.env.HOME || os.homedir();
  if (!cwdArg) return home;
  return resolveUserPath(String(cwdArg));
}

export const runCommandTool: Tool = {
  name: 'run_command',
  description:
    `在 WSL 的 bash 里执行命令（默认 cwd 是 ${os.homedir()}）。默认需要用户确认；只读白名单命令（ls、cat、head、tail、grep、wc、pwd、echo、date、whoami、id、uname、df、du、file、stat、which 等，且是单一简单命令、不带管道/重定向）直接执行。可传 timeout_seconds（默认 30，最大 300）。`,
  parameters: {
    type: 'object',
    properties: {
      command: { type: 'string', description: '要执行的 bash 命令' },
      cwd: { type: 'string', description: `工作目录（绝对路径），默认 ${os.homedir()}` },
      timeout_seconds: { type: 'integer', description: '超时秒数（默认 30，最大 300）' },
    },
    required: ['command'],
    additionalProperties: false,
  },
  channels: 'private',
  needsConfirm(args) {
    const command = String(args.command ?? '');
    const cwd = resolveCwd(args.cwd);
    if (isReadonlyCommand(command, cwd)) return null;
    return '命令不在只读白名单内（可能修改文件/系统、执行脚本或使用管道重定向）';
  },
  async execute(ctx, args) {
    const command = String(args.command ?? '').trim();
    if (!command) return '命令为空';
    const cwd = resolveCwd(args.cwd);
    const timeoutSec = Math.min(Math.max(Math.floor(Number(args.timeout_seconds) || ctx.cfg.commandTimeoutSeconds), 1), 300);

    const child = spawn('bash', ['-lc', command], {
      cwd,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let out = '';
    let err = '';
    let timedOut = false;
    const cap = 60000;
    // setEncoding 用 StringDecoder 处理多字节 UTF-8 跨 chunk 边界，避免中文输出乱码
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (d: string) => {
      if (out.length < cap) out = (out + d).slice(0, cap);
    });
    child.stderr?.on('data', (d: string) => {
      if (err.length < cap) err = (err + d).slice(0, cap);
    });

    let settle: ((c: number | null) => void) | null = null;
    const codePromise = new Promise<number | null>((resolve) => {
      let done = false;
      settle = (c: number | null) => {
        if (done) return;
        done = true;
        resolve(c);
      };
      child.on('error', (e) => {
        err += `spawn 失败：${e.message}\n`;
        settle?.(null);
      });
      child.on('close', (c) => settle?.(c));
    });

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        if (child.pid) process.kill(-child.pid, 'SIGKILL');
      } catch {
        try {
          child.kill('SIGKILL');
        } catch {
          /* ignore */
        }
      }
      // 若孙进程继承了 stdout/stderr 管道，close 事件可能永远不触发：超时后主动销毁管道并兜底结束等待
      child.stdout?.destroy();
      child.stderr?.destroy();
      setTimeout(() => settle?.(null), 500);
    }, timeoutSec * 1000);

    const code = await codePromise;
    clearTimeout(timer);

    let text = `命令：${command}\n退出码：${code ?? '未知'}${timedOut ? '（超时被杀）' : ''}\n`;
    if (out.trim()) text += `stdout:\n${out.trim()}\n`;
    if (err.trim()) text += `stderr:\n${err.trim()}\n`;
    if (!out.trim() && !err.trim()) text += '（无输出）\n';
    return truncate(text, ctx.cfg.toolResultMaxChars);
  },
};
