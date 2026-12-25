import { buildConfirmText } from './prompts.ts';
import type { Logger } from './log.ts';

export type ConfirmResult = 'confirmed' | 'cancelled' | 'timeout';

interface Pending {
  threadId: string;
  senderId?: string;
  resolve: (r: ConfirmResult) => void;
  timer: ReturnType<typeof setTimeout>;
}

const YES_RE = /^(确认|确定|是|是的|好|好的|可以|执行|同意|ok|okay|yes|y)$/i;
const NO_RE = /^(取消|不|不用|不用了|否|算了|不要|no|n|cancel)$/i;

/**
 * 危险操作确认：
 * - request() 发确认消息，等待同 thread 的「确认」/「取消」回复；
 * - 超时视为取消；
 * - 状态只在内存里（重启即失效）。
 */
export class ConfirmManager {
  private pending = new Map<string, Pending>();
  private send: (threadId: string, text: string) => Promise<unknown>;
  private timeoutSeconds: number;
  private log?: Logger;

  constructor(opts: {
    send: (threadId: string, text: string) => Promise<unknown>;
    timeoutSeconds: number;
    logger?: Logger;
  }) {
    this.send = opts.send;
    this.timeoutSeconds = Number.isFinite(opts.timeoutSeconds) && opts.timeoutSeconds > 0 ? opts.timeoutSeconds : 180;
    this.log = opts.logger;
  }

  hasPending(threadId: string): boolean {
    return this.pending.has(threadId);
  }

  /** 若该 thread 正在等待确认且 text 是「确认/取消」，消费它并返回 true。 */
  handleReply(threadId: string, text: string, senderId?: string): boolean {
    const p = this.pending.get(threadId);
    if (!p) return false;
    // 确认只认发起人（群聊里别人回「确认」不算数）
    if (p.senderId && senderId && p.senderId !== senderId) return false;
    const t = String(text ?? '')
      .trim()
      .replace(/[\s。.!！?？~～]+$/g, '')
      .replace(/\s+/g, ' ');
    if (YES_RE.test(t)) {
      this.finish(threadId, 'confirmed');
      return true;
    }
    if (NO_RE.test(t)) {
      this.finish(threadId, 'cancelled');
      return true;
    }
    return false;
  }

  private finish(threadId: string, result: ConfirmResult): void {
    const p = this.pending.get(threadId);
    if (!p) return;
    clearTimeout(p.timer);
    this.pending.delete(threadId);
    p.resolve(result);
  }

  async request(threadId: string, toolName: string, args: unknown, reason: string, senderId?: string): Promise<ConfirmResult> {
    // 同一 thread 已有等待中的确认：旧的那个视为取消
    if (this.pending.has(threadId)) {
      this.finish(threadId, 'cancelled');
    }

    const text = buildConfirmText(toolName, args, reason, this.timeoutSeconds);

    return await new Promise<ConfirmResult>((resolve) => {
      const timer = setTimeout(() => {
        const cur = this.pending.get(threadId);
        if (cur && cur.timer === timer) {
          this.pending.delete(threadId);
          void Promise.resolve(this.send(threadId, '⏱ 确认超时，已取消该操作。')).catch((e) => {
            this.log?.warn('发送确认超时提示失败', { err: String(e), threadId });
          });
          resolve('timeout');
        }
      }, this.timeoutSeconds * 1000);

      this.pending.set(threadId, { threadId, senderId, resolve, timer });

      Promise.resolve(this.send(threadId, text)).catch((e) => {
        this.log?.warn('发送确认消息失败', { err: String(e), threadId });
        this.finish(threadId, 'cancelled');
      });
    });
  }

  /** 进程退出时：所有等待中的确认按取消处理。 */
  cancelAll(): void {
    for (const threadId of [...this.pending.keys()]) this.finish(threadId, 'cancelled');
  }
}
