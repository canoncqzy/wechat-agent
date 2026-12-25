import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/config.ts';
import { openStore } from '../src/store.ts';
import { ConfirmManager } from '../src/confirm.ts';
import { silentLogger } from '../src/log.ts';
import { chunkText, runAgentTurn } from '../src/loop.ts';
import type { NormalizedMessage } from '../src/router.ts';

function mkCfg(tmp: string) {
  return loadConfig(
    {
      OWNER_WXID: 'owner1',
      OWN_WXID: 'self1',
      ALLOWED_GROUPS: 'room1@chatroom',
      BOT_NAME: 'canon',
      DATA_DIR: path.join(tmp, 'data'),
      MEDIA_DIR: path.join(tmp, 'media'),
      OUTBOX_DIR: path.join(tmp, 'outbox'),
    },
    tmp,
  );
}

function mkMsg(over: Partial<NormalizedMessage>): NormalizedMessage {
  return {
    wxMessageId: 'wx1',
    threadId: 'direct:owner1',
    isGroup: false,
    direction: 'incoming',
    senderId: 'owner1',
    type: 'text',
    text: '你好',
    mentionsSelf: false,
    attachments: [],
    ...over,
  };
}

test('chunkText: 长文本切成 ≤1500 的段', () => {
  const text = ('一二三四五六七八九十\n').repeat(600); // 7200 字
  const chunks = chunkText(text, 1500);
  assert.ok(chunks.length >= 4);
  for (const c of chunks) assert.ok(c.length <= 1500);
  assert.ok(chunks.join('').replace(/\n/g, '').includes('一二三'));
});

test('runAgentTurn: 私聊工具循环 save_text_file → 最终回复', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wxagent-loop-'));
  const cfg = mkCfg(tmp);
  const store = openStore(':memory:');
  const sent: string[] = [];
  const wx: any = {
    sendText: async (_t: string, text: string) => { sent.push(text); },
    listMessages: async () => [],
    contactName: async (id: string) => id,
  };
  const calls: any[] = [];
  const llm: any = {
    chat: async (p: any) => {
      calls.push(p);
      if (calls.length === 1) {
        return { content: '', toolCalls: [{ id: 'call1', name: 'save_text_file', arguments: JSON.stringify({ name: 'note.txt', content: 'hello' }) }], finishReason: 'tool_calls' };
      }
      return { content: '已经保存好了', toolCalls: [], finishReason: 'stop' };
    },
  };
  const confirm = new ConfirmManager({ send: async () => {}, timeoutSeconds: 1 });
  const session = store.createSession('direct:owner1');
  store.addMessage({ sessionId: session.id, threadId: 'direct:owner1', role: 'user', content: JSON.stringify({ text: '你好' }) });

  await runAgentTurn({ cfg, store, wx, llm, confirm, log: silentLogger }, { threadId: 'direct:owner1', isGroup: false, senderId: 'owner1' }, [mkMsg({})]);

  assert.deepEqual(sent, ['已经保存好了']);
  assert.equal(fs.readFileSync(path.join(cfg.outboxDir, 'direct:owner1', 'note.txt'), 'utf8'), 'hello');
  assert.equal(calls.length, 2);
  assert.ok(calls[0].tools.some((t: any) => t.function.name === 'run_command'));
  assert.ok(calls[0].tools.some((t: any) => t.function.name === 'download_file'));
  assert.ok(calls[0].tools.some((t: any) => t.function.name === 'read_file'));
  // 第二次调用里应带 assistant(tool_calls) 与 tool 结果
  const msgs = calls[1].messages;
  const asst = msgs.find((m: any) => m.role === 'assistant' && m.tool_calls);
  assert.ok(asst);
  const toolMsg = msgs.find((m: any) => m.role === 'tool');
  assert.equal(toolMsg.tool_call_id, 'call1');
  assert.ok(String(toolMsg.content).includes('已保存'));

  const rows = store.getMessages(session.id, 0);
  assert.deepEqual(rows.map((r) => r.role), ['user', 'assistant', 'tool', 'assistant']);
  assert.equal(JSON.parse(rows[3].content).text, '已经保存好了');
});

test('runAgentTurn: 群聊工具集只含群工具，且带群背景', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wxagent-loop-'));
  const cfg = mkCfg(tmp);
  const store = openStore(':memory:');
  const sent: string[] = [];
  const wx: any = {
    sendText: async (_t: string, text: string) => { sent.push(text); },
    listMessages: async () => [
      { id: 'g0', threadId: 'room1@chatroom', senderId: 'u2', type: 1, body: '早安', createdAt: '2026-12-25T02:00:00.000Z' },
      { id: 'g1', threadId: 'room1@chatroom', senderId: 'u2', type: 1, body: '@canon 今天天气', createdAt: '2026-12-25T02:01:00.000Z' },
    ],
    contactName: async () => '小红',
  };
  const calls: any[] = [];
  const llm: any = {
    chat: async (p: any) => {
      calls.push(p);
      return { content: '好的', toolCalls: [], finishReason: 'stop' };
    },
  };
  const confirm = new ConfirmManager({ send: async () => {}, timeoutSeconds: 1 });
  const session = store.createSession('group:room1@chatroom');
  store.addMessage({ sessionId: session.id, threadId: 'group:room1@chatroom', role: 'user', content: JSON.stringify({ text: '今天天气', senderName: '小红' }) });

  await runAgentTurn(
    { cfg, store, wx, llm, confirm, log: silentLogger },
    { threadId: 'group:room1@chatroom', isGroup: true, senderId: 'u2' },
    [mkMsg({ wxMessageId: 'g1', threadId: 'group:room1@chatroom', isGroup: true, senderId: 'u2', text: '今天天气', mentionsSelf: true })],
  );

  assert.deepEqual(sent, ['好的']);
  const names = calls[0].tools.map((t: any) => t.function.name).sort();
  assert.deepEqual(names, ['download_file', 'save_text_file', 'send_file', 'send_image', 'web_search']);
  const bg = calls[0].messages.find((m: any) => m.role === 'system' && String(m.content).includes('【最近的群聊背景'));
  assert.ok(bg);
  assert.ok(String(bg.content).includes('小红: 早安'));
  assert.ok(!String(bg.content).includes('今天天气')); // 已排除当前消息
});

test('runAgentTurn: 危险命令走确认门，用户取消则不执行', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wxagent-loop-'));
  const cfg = mkCfg(tmp);
  const store = openStore(':memory:');
  const sent: string[] = [];
  const wx: any = {
    sendText: async (_t: string, text: string) => { sent.push(text); },
    listMessages: async () => [],
    contactName: async (id: string) => id,
  };
  const target = path.join(tmp, 'never-created.txt');
  const calls: any[] = [];
  const llm: any = {
    chat: async (p: any) => {
      calls.push(p);
      if (calls.length === 1) {
        return { content: '', toolCalls: [{ id: 'call1', name: 'run_command', arguments: JSON.stringify({ command: `touch ${target}` }) }], finishReason: 'tool_calls' };
      }
      return { content: '好的，已取消', toolCalls: [], finishReason: 'stop' };
    },
  };
  let cm!: ConfirmManager;
  cm = new ConfirmManager({
    send: async (_t: string, text: string) => {
      sent.push(text);
      cm.handleReply('direct:owner1', '取消');
    },
    timeoutSeconds: 1,
  });
  const session = store.createSession('direct:owner1');
  store.addMessage({ sessionId: session.id, threadId: 'direct:owner1', role: 'user', content: JSON.stringify({ text: '你好' }) });

  await runAgentTurn({ cfg, store, wx, llm, confirm: cm, log: silentLogger }, { threadId: 'direct:owner1', isGroup: false, senderId: 'owner1' }, [mkMsg({})]);

  assert.equal(fs.existsSync(target), false);
  const rows = store.getMessages(session.id, 0);
  const toolRow = rows.find((r) => r.role === 'tool');
  assert.ok(toolRow);
  assert.ok(toolRow.content.includes('用户已取消该操作'));
  assert.ok(sent[0].includes('run_command'));
  assert.equal(sent[sent.length - 1], '好的，已取消');
});
