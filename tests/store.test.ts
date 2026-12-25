import test from 'node:test';
import assert from 'node:assert/strict';
import { openStore } from '../src/store.ts';

test('store: 会话/消息/摘要/去重/记忆', () => {
  const s = openStore(':memory:');
  const a = s.createSession('direct:owner1');
  assert.equal(s.getActiveSession('direct:owner1')?.id, a.id);

  const seq1 = s.addMessage({ sessionId: a.id, threadId: 'direct:owner1', role: 'user', content: '{"text":"hi"}', wxMessageId: 'wx1', senderId: 'owner1' });
  const seq2 = s.addMessage({ sessionId: a.id, threadId: 'direct:owner1', role: 'assistant', content: '{"text":"hello"}' });
  assert.ok(seq2 > seq1);
  assert.equal(s.getMessages(a.id).length, 2);
  assert.equal(s.getMessages(a.id, seq1).length, 1);
  assert.equal(s.lastSeq(a.id), seq2);
  assert.equal(s.countMessages(a.id), 2);

  s.updateSummary(a.id, '摘要', seq1);
  const got = s.getSession(a.id);
  assert.equal(got?.summary, '摘要');
  assert.equal(got?.summary_upto_seq, seq1);
  assert.equal(s.getMessages(a.id, got!.summary_upto_seq).length, 1);

  assert.equal(s.isProcessed('wx1'), false);
  s.markProcessed('wx1', 'direct:owner1');
  assert.equal(s.isProcessed('wx1'), true);
  s.markProcessed('wx1', 'direct:owner1'); // 幂等
  assert.equal(s.isProcessed('wx1'), true);

  assert.equal(s.getMemory('owner1'), '');
  s.setMemory('owner1', '喜欢猫');
  assert.equal(s.getMemory('owner1'), '喜欢猫');
  s.setMemory('owner1', '喜欢狗');
  assert.equal(s.getMemory('owner1'), '喜欢狗');

  // /new：旧会话关闭，新会话开启
  const b = s.createSession('direct:owner1');
  assert.notEqual(b.id, a.id);
  assert.equal(s.getActiveSession('direct:owner1')?.id, b.id);
  assert.ok(s.getSession(a.id)?.closed_at);
  s.close();
});
