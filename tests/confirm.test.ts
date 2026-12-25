import test from 'node:test';
import assert from 'node:assert/strict';
import { ConfirmManager } from '../src/confirm.ts';
import { ThreadQueue } from '../src/queue.ts';

test('confirm: 确认/取消/超时', async () => {
  const sent: string[] = [];
  const cm = new ConfirmManager({ send: async (_t, text) => { sent.push(text); }, timeoutSeconds: 5 });
  const p = cm.request('thread1', 'run_command', { command: 'rm -rf /' }, '危险');
  assert.equal(cm.hasPending('thread1'), true);
  assert.equal(cm.handleReply('thread1', '确认'), true);
  assert.equal(await p, 'confirmed');
  assert.ok(sent[0].includes('run_command'));
  assert.equal(cm.hasPending('thread1'), false);

  const p2 = cm.request('thread2', 'write_file', { path: '/x' }, '覆盖');
  assert.equal(cm.handleReply('thread2', '取消'), true);
  assert.equal(await p2, 'cancelled');

  const cm2 = new ConfirmManager({ send: async () => {}, timeoutSeconds: 0.05 });
  const p3 = cm2.request('t3', 'x', {}, 'r');
  assert.equal(await p3, 'timeout');
});

test('queue: 同 thread 窗口内合并、串行处理', async () => {
  const seen: Array<{ thread: string; batch: string[] }> = [];
  let running = 0;
  let maxRunning = 0;
  const q = new ThreadQueue<string>({
    batchWindowMs: 30,
    concurrency: 2,
    handler: async (thread, batch) => {
      running++;
      maxRunning = Math.max(maxRunning, running);
      await new Promise((r) => setTimeout(r, 30));
      seen.push({ thread, batch });
      running--;
    },
  });
  q.enqueue('a', '1');
  q.enqueue('a', '2');
  q.enqueue('b', '3');
  await q.idle();
  assert.equal(maxRunning <= 2, true);
  const a = seen.find((s) => s.thread === 'a');
  assert.deepEqual(a?.batch, ['1', '2']);
  assert.equal(seen.length, 2);
});
