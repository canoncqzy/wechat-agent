import test from 'node:test';
import assert from 'node:assert/strict';
import { openStore } from '../src/store.ts';
import { assembleMessages, maybeCompact } from '../src/context.ts';
import { loadConfig } from '../src/config.ts';

const cfg = loadConfig({ CONTEXT_TOKEN_BUDGET: '1000', RECENT_TURNS: '2' }, '/tmp/wxagent-test');

function seed(store: ReturnType<typeof openStore>, turns: number) {
  const session = store.createSession('direct:owner1');
  for (let i = 0; i < turns; i++) {
    store.addMessage({ sessionId: session.id, threadId: 'direct:owner1', role: 'user', content: JSON.stringify({ text: `问题${i}` }) });
    store.addMessage({ sessionId: session.id, threadId: 'direct:owner1', role: 'assistant', content: JSON.stringify({ text: `回答${i}` }) });
  }
  return session;
}

test('maybeCompact: 把旧轮次压成摘要，保留最近 N 轮原文', async () => {
  const store = openStore(':memory:');
  const session = seed(store, 6);
  let calls = 0;
  const llm = {
    chat: async (_p: any) => {
      calls++;
      return { content: '## 目标\n测试摘要' };
    },
  };
  const r = await maybeCompact({ store, session, cfg, llm: llm as any, force: true });
  assert.equal(r.compacted, true);
  assert.ok(calls >= 1);
  assert.equal(r.summarizedRows, 8); // 6 轮保留 2 轮 → 旧 4 轮 = 8 条
  assert.equal(store.getSession(session.id)?.summary, '## 目标\n测试摘要');
  const rows = store.getMessages(session.id, store.getSession(session.id)!.summary_upto_seq);
  assert.equal(rows.filter((x) => x.role === 'user').length, 2);
});

test('maybeCompact: 不超阈值且非强制时不动', async () => {
  const store = openStore(':memory:');
  const session = seed(store, 2);
  let calls = 0;
  const llm = { chat: async () => { calls++; return { content: 'x' }; } };
  const r = await maybeCompact({ store, session, cfg, llm: llm as any });
  assert.equal(r.compacted, false);
  assert.equal(calls, 0);
});

test('maybeCompact: 摘要失败保留历史并返回 error', async () => {
  const store = openStore(':memory:');
  const session = seed(store, 6);
  const llm = { chat: async () => { throw new Error('boom'); } };
  const r = await maybeCompact({ store, session, cfg, llm: llm as any, force: true });
  assert.equal(r.compacted, false);
  assert.ok(r.error && r.error.includes('boom'));
  assert.equal(store.getMessages(session.id, 0).length, 12);
  assert.equal(store.getSession(session.id)?.summary, '');
});

test('assembleMessages: system 提示含记忆与摘要；群背景插在最后一条 user 前', () => {
  const store = openStore(':memory:');
  const session = store.createSession('group:room1@chatroom');
  store.addMessage({ sessionId: session.id, threadId: 'group:room1@chatroom', role: 'user', content: JSON.stringify({ text: '你好', senderName: '小明' }) });
  const rows = store.getMessages(session.id, 0);
  const msgs = assembleMessages({
    cfg,
    isGroup: true,
    session,
    rows,
    memory: '记忆内容',
    background: '【群背景】\n[10:00] 小红: 早上好',
    vision: false,
  });
  assert.equal(msgs[0].role, 'system');
  assert.ok(String(msgs[0].content).includes('群聊背景'));
  const bgIdx = msgs.findIndex((m) => m.role === 'system' && String(m.content).includes('【群背景】'));
  const lastUserIdx = msgs.map((m) => m.role).lastIndexOf('user');
  assert.ok(bgIdx > 0 && bgIdx < lastUserIdx);
  // 群聊不注入长期记忆
  assert.ok(!String(msgs[0].content).includes('记忆内容'));

  const p = assembleMessages({ cfg, isGroup: false, session, rows, memory: '记忆内容', vision: false });
  assert.ok(String(p[0].content).includes('记忆内容'));
});

test('assembleMessages: 引用回复的 quote 渲染为可读文本', () => {
  const store = openStore(':memory:');
  const session = store.createSession('group:room1@chatroom');
  store.addMessage({
    sessionId: session.id,
    threadId: 'group:room1@chatroom',
    role: 'user',
    content: JSON.stringify({
      text: '明天我要去跑山',
      senderName: '主人',
      quote: { senderName: 'canon', embeddedText: '明天多云 6~11℃', type: 1 },
    }),
  });
  const rows = store.getMessages(session.id, 0);
  const msgs = assembleMessages({ cfg, isGroup: true, session, rows, memory: '', vision: false });
  const last = msgs[msgs.length - 1];
  const text = typeof last.content === 'string' ? last.content : JSON.stringify(last.content);
  assert.ok(text.includes('引用 canon 的消息'));
  assert.ok(text.includes('明天多云 6~11℃'));
});
