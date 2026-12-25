import type { Logger } from './log.ts';

export interface ThreadQueueOptions<T> {
  batchWindowMs?: number;
  concurrency?: number;
  handler: (threadId: string, batch: T[]) => Promise<void>;
  logger?: Logger;
}

interface ThreadState<T> {
  buffer: T[];
  timer: ReturnType<typeof setTimeout> | null;
  batches: T[][];
  running: boolean;
}

/**
 * 每 thread 串行队列：
 * - 同一 thread 在 batchWindowMs 内到达的消息合并成一批（一个 turn）；
 * - 同一 thread 同时只有一个批次在执行，后续批次排队；
 * - 全局并发不超过 concurrency。
 */
export class ThreadQueue<T> {
  private states = new Map<string, ThreadState<T>>();
  private active = 0;
  private waiters: Array<() => void> = [];
  private idleWaiters: Array<() => void> = [];
  private batchWindowMs: number;
  private concurrency: number;
  private handler: (threadId: string, batch: T[]) => Promise<void>;
  private logger?: Logger;

  constructor(opts: ThreadQueueOptions<T>) {
    const w = Number(opts.batchWindowMs ?? 1500);
    this.batchWindowMs = Number.isFinite(w) && w >= 0 ? w : 1500;
    const c = Number(opts.concurrency ?? 2);
    this.concurrency = Number.isFinite(c) && c >= 1 ? Math.floor(c) : 2;
    this.handler = opts.handler;
    this.logger = opts.logger;
  }

  enqueue(threadId: string, item: T): void {
    let st = this.states.get(threadId);
    if (!st) {
      st = { buffer: [], timer: null, batches: [], running: false };
      this.states.set(threadId, st);
    }
    st.buffer.push(item);
    if (!st.timer) {
      st.timer = setTimeout(() => {
        const s = this.states.get(threadId);
        if (!s) return;
        s.timer = null;
        this.flush(threadId);
      }, this.batchWindowMs);
    }
  }

  private flush(threadId: string): void {
    const st = this.states.get(threadId);
    if (!st) return;
    if (st.buffer.length) {
      st.batches.push(st.buffer);
      st.buffer = [];
    }
    this.kick(threadId);
  }

  private kick(threadId: string): void {
    const st = this.states.get(threadId);
    if (!st || st.running) return;
    if (st.batches.length === 0) {
      this.checkIdle();
      return;
    }
    st.running = true;
    void (async () => {
      try {
        while (st.batches.length) {
          await this.acquire();
          const batch = st.batches.shift() as T[];
          try {
            await this.handler(threadId, batch);
          } catch (e) {
            this.logger?.error('queue handler error', { threadId, err: String(e) });
          } finally {
            this.release();
          }
        }
      } finally {
        st.running = false;
        if (st.batches.length) this.kick(threadId);
        else {
          // 空闲的 thread 状态从 Map 里删掉，避免长期运行时 states 无限增长
          if (!st.timer && st.buffer.length === 0) this.states.delete(threadId);
          this.checkIdle();
        }
      }
    })().catch((e) => this.logger?.error('queue worker error', { threadId, err: String(e) }));
  }

  private acquire(): Promise<void> {
    if (this.active < this.concurrency) {
      this.active++;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.waiters.push(() => {
        this.active++;
        resolve();
      });
    });
  }

  private release(): void {
    this.active--;
    const next = this.waiters.shift();
    if (next) next();
  }

  private isIdle(): boolean {
    for (const st of this.states.values()) {
      if (st.timer || st.buffer.length || st.batches.length || st.running) return false;
    }
    return this.active === 0;
  }

  private checkIdle(): void {
    if (!this.isIdle()) return;
    const w = this.idleWaiters.splice(0);
    for (const r of w) r();
  }

  /** 等待队列完全空闲（测试用）。 */
  idle(): Promise<void> {
    if (this.isIdle()) return Promise.resolve();
    return new Promise<void>((resolve) => this.idleWaiters.push(resolve));
  }

  /** 退出时调用：清掉所有待触发的定时器，丢弃排队中的批次（不再处理）。 */
  close(): void {
    for (const st of this.states.values()) {
      if (st.timer) clearTimeout(st.timer);
      st.timer = null;
      st.buffer = [];
      st.batches = [];
    }
    this.states.clear();
  }
}
