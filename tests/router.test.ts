import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeMessage, route } from '../src/router.ts';
import { loadConfig } from '../src/config.ts';

const cfg = loadConfig(
  {
    OWNER_WXID: 'owner1',
    OWN_WXID: 'self1',
    ALLOWED_GROUPS: 'room1@chatroom',
    BOT_NAME: 'canon',
  },
  '/tmp/wxagent-test',
);

test('normalize: 群消息去掉开头 @canon', () => {
  const m = normalizeMessage(
    { id: 'm1', threadId: 'room1@chatroom', senderId: 'u1', direction: 'incoming', type: 1, body: '@canon 你好', mentions: { self: true } },
    cfg,
  );
  assert.equal(m.isGroup, true);
  assert.equal(m.text, '你好');
  assert.equal(m.type, 'text');
  assert.equal(m.mentionsSelf, true);
});

test('normalize: 图片/文件/其它类型', () => {
  const img = normalizeMessage({ id: 'm2', threadId: 'owner1', senderId: 'owner1', direction: 'incoming', type: 3 }, cfg);
  assert.equal(img.type, 'image');
  assert.equal(img.text, '');
  const file = normalizeMessage(
    { id: 'm3', threadId: 'owner1', senderId: 'owner1', direction: 'incoming', type: 49, appMessageType: 6 },
    cfg,
  );
  assert.equal(file.type, 'file');
  const other = normalizeMessage({ id: 'm4', threadId: 'owner1', senderId: 'owner1', direction: 'incoming', type: 34 }, cfg);
  assert.equal(other.type, 'other');
});

test('route: 私聊只允许 owner', () => {
  const owner = normalizeMessage({ id: 'm5', threadId: 'owner1', senderId: 'owner1', direction: 'incoming', type: 1, body: 'hi' }, cfg);
  assert.deepEqual(route(owner, cfg), { action: 'enqueue' });
  const stranger = normalizeMessage({ id: 'm6', threadId: 'stranger', senderId: 'stranger', direction: 'incoming', type: 1, body: 'hi' }, cfg);
  assert.equal(route(stranger, cfg).action, 'ignore');
  const outgoing = normalizeMessage({ id: 'm7', threadId: 'owner1', senderId: 'owner1', direction: 'outgoing', type: 1, body: 'hi' }, cfg);
  assert.equal(route(outgoing, cfg).action, 'ignore');
  const self = normalizeMessage({ id: 'm8', threadId: 'owner1', senderId: 'self1', direction: 'incoming', type: 1, body: 'hi' }, cfg);
  assert.equal(route(self, cfg).action, 'ignore');
});

test('route: 群聊要白名单 + @', () => {
  const plain = normalizeMessage({ id: 'g1', threadId: 'room1@chatroom', senderId: 'u1', direction: 'incoming', type: 1, body: '大家好' }, cfg);
  assert.equal(route(plain, cfg).action, 'ignore');
  const at = normalizeMessage(
    { id: 'g2', threadId: 'room1@chatroom', senderId: 'u1', direction: 'incoming', type: 1, body: '@canon 你好', mentions: { self: true } },
    cfg,
  );
  assert.deepEqual(route(at, cfg), { action: 'enqueue' });
  const otherRoom = normalizeMessage(
    { id: 'g3', threadId: 'room2@chatroom', senderId: 'u1', direction: 'incoming', type: 1, body: '@canon 你好', mentions: { self: true } },
    cfg,
  );
  assert.equal(route(otherRoom, cfg).action, 'ignore');
  const noSelfMention = normalizeMessage(
    { id: 'g4', threadId: 'room1@chatroom', senderId: 'u1', direction: 'incoming', type: 1, body: '随便说说' },
    cfg,
  );
  assert.equal(route(noSelfMention, cfg).action, 'ignore');
});

test('route: 命令解析', () => {
  const m = normalizeMessage(
    { id: 'm9', threadId: 'owner1', senderId: 'owner1', direction: 'incoming', type: 1, body: '/compact 重点关注搜索' },
    cfg,
  );
  const d = route(m, cfg);
  assert.equal(d.action, 'command');
  if (d.action === 'command') {
    assert.equal(d.command, 'compact');
    assert.equal(d.arg, '重点关注搜索');
  }
  const n = normalizeMessage({ id: 'm10', threadId: 'owner1', senderId: 'owner1', direction: 'incoming', type: 1, body: '/new' }, cfg);
  assert.deepEqual(route(n, cfg), { action: 'command', command: 'new', arg: '' });
});

test('route: 不支持的类型', () => {
  const m = normalizeMessage({ id: 'm11', threadId: 'owner1', senderId: 'owner1', direction: 'incoming', type: 34, body: null }, cfg);
  assert.equal(route(m, cfg).action, 'unsupported');
});

test('normalize: 引用回复（type 49 / appMessageType 57）按文本处理', () => {
  const m = normalizeMessage(
    {
      id: 'm12',
      threadId: 'room1@chatroom',
      senderId: 'u1',
      direction: 'incoming',
      type: 49,
      appMessageType: 57,
      body: '重庆铁山坪的，明天我要去跑山 @canon',
      mentions: { self: true },
      quote: { senderName: 'canon', embeddedText: '明天多云', type: 1 },
    },
    cfg,
  );
  assert.equal(m.type, 'text');
  assert.deepEqual(route(m, cfg), { action: 'enqueue' });
  assert.equal((m.quote as any)?.senderName, 'canon');
});

test('route: 群聊里引用机器人的消息视为 @（不必再 @）', () => {
  const quoted = normalizeMessage(
    {
      id: 'g5',
      threadId: 'room1@chatroom',
      senderId: 'u1',
      direction: 'incoming',
      type: 49,
      appMessageType: 57,
      body: '明天我要去跑山',
      mentions: { self: false },
      quote: { senderId: 'self1', senderName: 'canon', embeddedText: '明天多云', type: 1 },
    },
    cfg,
  );
  assert.equal(quoted.mentionsSelf, true);
  assert.deepEqual(route(quoted, cfg), { action: 'enqueue' });

  const other = normalizeMessage(
    {
      id: 'g6',
      threadId: 'room1@chatroom',
      senderId: 'u1',
      direction: 'incoming',
      type: 49,
      appMessageType: 57,
      body: '我也说说',
      mentions: { self: false },
      quote: { senderId: 'u2', senderName: '小红', embeddedText: '大家好', type: 1 },
    },
    cfg,
  );
  assert.equal(other.mentionsSelf, false);
  assert.equal(route(other, cfg).action, 'ignore');
});

test('route: 群聊里只 @ 一下并引用别人消息（正文为空）也要回复', () => {
  const m = normalizeMessage(
    {
      id: 'g7',
      threadId: 'room1@chatroom',
      senderId: 'u1',
      direction: 'incoming',
      type: 49,
      appMessageType: 57,
      body: '@canon ',
      mentions: { self: true },
      quote: { senderId: 'u2', senderName: 'Xu.', embeddedImage: true, embeddedText: null, type: 3, serverId: 'srv16' },
    },
    cfg,
  );
  assert.equal(m.text, '（@了你一下）');
  assert.equal(m.mentionsSelf, true);
  assert.deepEqual(route(m, cfg), { action: 'enqueue' });

  // 只 @ 一下、既没有正文也没有引用：也给占位正文 → enqueue（模型可以结合群背景回应）
  const bare = normalizeMessage(
    { id: 'g8', threadId: 'room1@chatroom', senderId: 'u1', direction: 'incoming', type: 1, body: '@canon ', mentions: { self: true } },
    cfg,
  );
  assert.equal(bare.text, '（@了你一下）');
  assert.deepEqual(route(bare, cfg), { action: 'enqueue' });

  // 私聊里的空文本（没有引用、也没 @）仍然是空文本 → ignore
  const empty = normalizeMessage(
    { id: 'e1', threadId: 'owner1', senderId: 'owner1', direction: 'incoming', type: 1, body: '   ' },
    cfg,
  );
  assert.equal(route(empty, cfg).action, 'ignore');
});
