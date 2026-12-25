import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import type { Logger } from './log.ts';

export interface WxOptions {
  wxBin: string;
  wxAccount: string;
  dataDir: string;
}

export interface WxEvent {
  accountId?: string;
  createdAt?: string;
  cursor?: string;
  kind?: string;
  data?: Record<string, unknown>;
}

type EventHandler = (ev: WxEvent) => void | Promise<void>;

export class Wx {
  private cfg: WxOptions;
  private log: Logger;
  private nameCache = new Map<string, string>();
  private watcher: ChildProcess | null = null;
  private stopping = false;

  constructor(cfg: WxOptions, log: Logger) {
    this.cfg = cfg;
    this.log = log;
  }

  /** 调 wx CLI（--json）并解析 stdout JSON。 */
  private runJson(args: string[], timeoutMs: number = 30000): Promise<any> {
    return new Promise((resolve, reject) => {
      const child = spawn(this.cfg.wxBin, ['--json', '--account', this.cfg.wxAccount, ...args], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      let err = '';
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          child.kill('SIGKILL');
        } catch {
          /* ignore */
        }
        reject(new Error(`wx ${args.slice(0, 3).join(' ')} 超时（${timeoutMs}ms）`));
      }, timeoutMs);
      child.stdout?.on('data', (d: Buffer) => {
        out += d.toString();
      });
      child.stderr?.on('data', (d: Buffer) => {
        err += d.toString();
      });
      child.on('error', (e) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(e);
      });
      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (code !== 0) {
          reject(new Error(`wx ${args.slice(0, 2).join(' ')} 失败（code ${code}）：${(out || err).slice(0, 400)}`));
          return;
        }
        try {
          resolve(JSON.parse(out));
        } catch {
          reject(new Error(`wx 输出不是 JSON：${out.slice(0, 200)}`));
        }
      });
    });
  }

  async getMessage(threadId: string, messageId: string): Promise<any> {
    return this.runJson(['messages', 'get', threadId, messageId], 30000);
  }

  async listMessages(threadId: string, limit: number = 20): Promise<any[]> {
    const r = await this.runJson(['messages', 'list', threadId, '--limit', String(limit)], 30000);
    return Array.isArray(r?.items) ? r.items : [];
  }

  async mediaInfo(threadId: string, messageId: string): Promise<any> {
    return this.runJson(['messages', 'media', threadId, messageId, '--cached-only'], 60000);
  }

  async downloadMedia(threadId: string, messageId: string, outPath: string): Promise<any> {
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    return this.runJson(['messages', 'media', threadId, messageId, '--output', outPath, '--quality', 'best'], 180000);
  }

  async sendText(threadId: string, text: string, idempotencyKey?: string): Promise<any> {
    // 用 --text=<值> 的写法：以「-」开头的文本不会被 CLI 当成选项
    const args = ['messages', 'send', threadId, `--text=${text}`, '--wait', '60'];
    if (idempotencyKey) args.push('--idempotency-key', idempotencyKey);
    return this.runJson(args, 90000);
  }

  async sendImage(threadId: string, imagePath: string, caption?: string, idempotencyKey?: string): Promise<any> {
    const args = ['messages', 'send', threadId, '--image', imagePath, '--wait', '300'];
    if (caption) args.push(`--text=${caption}`);
    if (idempotencyKey) args.push('--idempotency-key', idempotencyKey);
    return this.runJson(args, 330000);
  }

  async sendFile(threadId: string, filePath: string, caption?: string, idempotencyKey?: string): Promise<any> {
    const args = ['messages', 'send', threadId, '--file', filePath, '--wait', '300'];
    if (caption) args.push(`--text=${caption}`);
    if (idempotencyKey) args.push('--idempotency-key', idempotencyKey);
    return this.runJson(args, 330000);
  }

  /** 联系人显示名（带内存缓存，失败返回原 id）。 */
  async contactName(wxid: string): Promise<string> {
    if (!wxid) return wxid;
    const cached = this.nameCache.get(wxid);
    if (cached) return cached;
    try {
      const r = await this.runJson(['contacts', 'get', wxid], 20000);
      const name = r?.displayName || r?.remark || r?.nickname || wxid;
      // 只在成功拿到名字时缓存：失败时返回原 id 但不要把失败结果缓存住
      this.nameCache.set(wxid, name);
      return name;
    } catch {
      return wxid;
    }
  }

  /** 启动事件流子进程；退出后指数退避重启（1s → 30s）。 */
  watch(onEvent: EventHandler): void {
    this.stopping = false;
    const cursorFile = path.join(this.cfg.dataDir, 'events.cursor');
    fs.mkdirSync(this.cfg.dataDir, { recursive: true, mode: 0o700 });
    let backoff = 1000;

    const start = (): void => {
      if (this.stopping) return;
      const child = spawn(
        this.cfg.wxBin,
        ['--json', '--account', this.cfg.wxAccount, 'events', 'watch', '--cursor-file', cursorFile],
        { stdio: ['ignore', 'pipe', 'pipe'] },
      );
      this.watcher = child;
      this.log.info('wx events watch started', { pid: child.pid });
      const rl = createInterface({ input: child.stdout! });
      rl.on('line', (line) => {
        const t = line.trim();
        if (!t) return;
        let ev: WxEvent;
        try {
          ev = JSON.parse(t) as WxEvent;
        } catch {
          this.log.warn('wx watch: 非 JSON 行', { line: t.slice(0, 200) });
          return;
        }
        backoff = 1000;
        try {
          const r = onEvent(ev);
          if (r && typeof (r as Promise<void>).catch === 'function') {
            (r as Promise<void>).catch((e) => this.log.error('事件处理异常', { err: String(e), kind: ev.kind }));
          }
        } catch (e) {
          this.log.error('事件处理异常', { err: String(e), kind: ev.kind });
        }
      });
      child.stderr?.on('data', (d: Buffer) => {
        this.log.warn('wx watch stderr', { text: d.toString().slice(0, 300) });
      });
      child.on('error', (e) => {
        this.log.error('wx watch 启动失败', { err: String(e) });
      });
      child.on('close', (code, signal) => {
        if (this.stopping) return;
        this.log.warn('wx watch 退出，稍后重启', { code, signal, backoffMs: backoff });
        setTimeout(start, backoff);
        backoff = Math.min(backoff * 2, 30000);
      });
    };
    start();
  }

  stop(): void {
    this.stopping = true;
    try {
      this.watcher?.kill('SIGTERM');
    } catch {
      /* ignore */
    }
  }
}
