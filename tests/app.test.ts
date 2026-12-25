import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/config.ts';
import { openStore } from '../src/store.ts';
import { ConfirmManager } from '../src/confirm.ts';
import { silentLogger } from '../src/log.ts';
import { createApp } from '../src/app.ts';
import { normalizeMessage } from '../src/router.ts';

function setup() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wxagent-app-'));
  const cfg = loadConfig(
    {
      OWNER_WXID: 'owner1',
      OWN_WXID: 'self1',
      ALLOWED_GROUPS: 'room1@chatroom',
      BOT_NAME: 'canon',
      DATA_DIR: path.join(tmp, 'data'),
      MEDIA_DIR: path.join(tmp, 'media'),
      OUTBOX_DIR: path.join(tmp, 'outbox'),
      BATCH_WINDOW_MS: '20',
    },
    tmp,
  );
  const store = openStore(':memory:');
  const sent: string[] = [];
  const raws: Record<string, any> = {
    wx1: { id: 'wx1', threadId: 'owner1', senderId: 'owner1', direction: 'incoming', type: 1, body: '你好', mentions: { self: false } },
    cmd1: { id: 'cmd1', threadId: 'owner1', senderId: 'owner1', direction: 'incoming', type: 1, body: '/new' },
    g1: { id: 'g1', threadId: 'room1@chatroom', senderId: 'u1', direction: 'incoming', type: 1, body: '@canon 在吗', mentions: { self: true } },
    g2: { id: 'g2', threadId: 'room1@chatroom', senderId: 'u1', direction: 'incoming', type: 1, body: '随便聊聊', mentions: { self: false } },
    s1: { id: 's1', threadId: 'stranger', senderId: 'stranger', direction: 'incoming', type: 1, body: '你好' },
    u1: { id: 'u1', threadId: 'owner1', senderId: 'owner1', direction: 'incoming', type: 34, body: null },
  };
  const wx: any = {
    getMessage: async (_t: string, id: string) => raws[id],
    sendText: async (_t: string, text: string) => { sent.push(text); },
    listMessages: async () => [{ id: 'img16', serverId: 'srv16', type: 3 }],
    downloadMedia: async (_t: string, _id: string, out: string) => {
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
      return { byteLength: 4 };
    },
    contactName: async (id: string) => id,
  };
  const llm: any = { chat: async () => ({ content: '你好呀', toolCalls: [], finishReason: 'stop' }) };
  const confirm = new ConfirmManager({ send: async () => {}, timeoutSeconds: 1 });
  const app = createApp({ cfg, store, wx, llm, confirm, log: silentLogger });
  return { app, store, sent, cfg, wx };
}

const ev = (id: string, threadId: string) => ({
  kind: 'message.committed',
  data: { direction: 'incoming', messageId: id, threadId },
});

test('app: 私聊消息 → LLM 回复；重复事件不重复回复', async () => {
  const { app, sent, store } = setup();
  await app.handleEvent(ev('wx1', 'owner1'));
  await app.queue.idle();
  assert.deepEqual(sent, ['你好呀']);
  assert.equal(store.isProcessed('wx1'), true);
  await app.handleEvent(ev('wx1', 'owner1'));
  await app.queue.idle();
  assert.equal(sent.length, 1);
});

test('app: /new 命令开新会话', async () => {
  const { app, sent, store } = setup();
  await app.handleEvent(ev('wx1', 'owner1'));
  await app.queue.idle();
  const before = store.getActiveSession('owner1')?.id;
  await app.handleEvent(ev('cmd1', 'owner1'));
  await app.queue.idle();
  const after = store.getActiveSession('owner1')?.id;
  assert.ok(before && after && before !== after);
  assert.ok(sent.some((s) => s.includes('已开启新会话')));
});

test('app: 群聊要 @，陌生人私聊和未 @ 群消息被忽略，其它类型回提示', async () => {
  const { app, sent } = setup();
  await app.handleEvent(ev('g2', 'room1@chatroom'));
  await app.queue.idle();
  assert.equal(sent.length, 0);
  await app.handleEvent(ev('s1', 'stranger'));
  await app.queue.idle();
  assert.equal(sent.length, 0);
  await app.handleEvent(ev('g1', 'room1@chatroom'));
  await app.queue.idle();
  assert.deepEqual(sent, ['你好呀']);
  await app.handleEvent(ev('u1', 'owner1'));
  await app.queue.idle();
  assert.ok(sent[sent.length - 1].includes('只支持文字、图片和文件'));
});

test('app: 群聊里只 @ 并引用一张图片 → 回复，且引用的图片被下载为附件', async () => {
  const { app, sent, cfg } = setup();
  const raw = {
    id: 'q1',
    threadId: 'room1@chatroom',
    senderId: 'u1',
    direction: 'incoming',
    type: 49,
    appMessageType: 57,
    body: '@canon ',
    mentions: { self: true },
    quote: { senderId: 'u2', senderName: 'Xu.', embeddedImage: true, embeddedText: null, type: 3, serverId: 'srv16' },
  };
  const msg = normalizeMessage(raw, cfg);
  await app.hydrate(msg);
  assert.equal(msg.attachments.length, 1);
  assert.equal(msg.attachments[0].kind, 'image');
  assert.ok(fs.existsSync(msg.attachments[0].path));
  assert.ok(msg.attachments[0].path.startsWith(path.join(cfg.mediaDir, 'room1@chatroom')));
});
