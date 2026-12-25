import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isReadonlyCommand } from '../src/tools/shell.ts';
import { checkSendPath, sendImageTool } from '../src/tools/media.ts';
import { saveTextFileTool, validateUrl } from '../src/tools/outbox.ts';
import { isSensitivePath, isPrivateIp } from '../src/util.ts';
import { loadConfig } from '../src/config.ts';

test('isReadonlyCommand: 白名单与元字符', () => {
  assert.equal(isReadonlyCommand('ls -la', '/home/lll'), true);
  assert.equal(isReadonlyCommand('pwd', '/home/lll'), true);
  assert.equal(isReadonlyCommand('ls | grep x', '/home/lll'), false);
  assert.equal(isReadonlyCommand('echo hi > out.txt', '/home/lll'), false);
  assert.equal(isReadonlyCommand('ls; rm -rf /', '/home/lll'), false);
  assert.equal(isReadonlyCommand('cat /home/lll/.ssh/id_rsa', '/home/lll'), false);
  assert.equal(isReadonlyCommand('cat ~/.ssh/id_rsa', '/home/lll'), false);
  assert.equal(isReadonlyCommand('date -s 2020-01-01', '/home/lll'), false);
  assert.equal(isReadonlyCommand('python -c "print(1)"', '/home/lll'), false);
  assert.equal(isReadonlyCommand('rm -rf /tmp/x', '/home/lll'), false);
  assert.equal(isReadonlyCommand('ls\npwd', '/home/lll'), false);
});

test('isSensitivePath / isPrivateIp', () => {
  assert.equal(isSensitivePath('/home/lll/.ssh/id_rsa'), true);
  assert.equal(isSensitivePath('/home/lll/wechat-agent/.env'), true);
  assert.equal(isSensitivePath('/home/lll/notes.txt'), false);
  assert.equal(isPrivateIp('127.0.0.1'), true);
  assert.equal(isPrivateIp('10.0.0.5'), true);
  assert.equal(isPrivateIp('192.168.1.1'), true);
  assert.equal(isPrivateIp('172.16.0.1'), true);
  assert.equal(isPrivateIp('169.254.169.254'), true);
  assert.equal(isPrivateIp('::1'), true);
  assert.equal(isPrivateIp('8.8.8.8'), false);
  assert.equal(isPrivateIp('not-an-ip'), true);
});

test('validateUrl: 拒绝非 http(s) 与本机/内网', async () => {
  await assert.rejects(() => validateUrl('ftp://example.com/a'));
  await assert.rejects(() => validateUrl('http://localhost:6174/health'));
  await assert.rejects(() => validateUrl('http://127.0.0.1/'));
  await assert.rejects(() => validateUrl('http://169.254.169.254/latest'));
  await assert.rejects(() => validateUrl('not a url'));
});

test('checkSendPath: 群聊只能发本群 outbox/附件，私聊不限', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wxagent-tools-'));
  const cfg = loadConfig({ OUTBOX_DIR: path.join(tmp, 'outbox'), MEDIA_DIR: path.join(tmp, 'media') }, tmp);
  const room = 'room1@chatroom';
  const outDir = path.join(cfg.outboxDir, room);
  fs.mkdirSync(outDir, { recursive: true });
  const inOutbox = path.join(outDir, 'ok.txt');
  fs.writeFileSync(inOutbox, 'ok');
  const outside = path.join(tmp, 'secret.txt');
  fs.writeFileSync(outside, 'secret');

  const groupCtx: any = { cfg, threadId: room, isGroup: true };
  const r1 = await checkSendPath(groupCtx, inOutbox);
  assert.equal(r1.ok, true);
  const r2 = await checkSendPath(groupCtx, outside);
  assert.equal(r2.ok, false);
  const r3 = await checkSendPath(groupCtx, path.join(outDir, '..', '..', 'secret.txt'));
  assert.equal(r3.ok, false);

  // 符号链接逃逸
  const link = path.join(outDir, 'link.txt');
  try {
    fs.symlinkSync(outside, link);
    const r4 = await checkSendPath(groupCtx, link);
    assert.equal(r4.ok, false);
  } catch {
    /* 平台不支持 symlink 时跳过 */
  }

  const privateCtx: any = { cfg, threadId: 'owner1', isGroup: false };
  const r5 = await checkSendPath(privateCtx, outside);
  assert.equal(r5.ok, true);
});

test('saveTextFileTool: 写入 outbox 且不覆盖重名', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wxagent-tools-'));
  const cfg = loadConfig({ OUTBOX_DIR: path.join(tmp, 'outbox'), MEDIA_DIR: path.join(tmp, 'media') }, tmp);
  const ctx: any = { cfg, threadId: 'direct:owner1' };
  const r1 = await saveTextFileTool.execute(ctx, { name: 'note.txt', content: 'hello' });
  assert.ok(r1.startsWith('已保存：'));
  const p1 = path.join(cfg.outboxDir, 'direct:owner1', 'note.txt');
  assert.equal(fs.readFileSync(p1, 'utf8'), 'hello');
  const r2 = await saveTextFileTool.execute(ctx, { name: 'note.txt', content: 'second' });
  assert.ok(r2.includes('note-2.txt'));
  assert.equal(fs.readFileSync(p1, 'utf8'), 'hello');
});

test('sendImageTool: 群聊越界路径被拒绝', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wxagent-tools-'));
  const cfg = loadConfig({ OUTBOX_DIR: path.join(tmp, 'outbox'), MEDIA_DIR: path.join(tmp, 'media') }, tmp);
  const outside = path.join(tmp, 'a.png');
  fs.writeFileSync(outside, 'x');
  const ctx: any = { cfg, threadId: 'room1@chatroom', isGroup: true, wx: { sendImage: async () => { throw new Error('should not be called'); } } };
  const r = await sendImageTool.execute(ctx, { path: outside });
  assert.ok(r.startsWith('发送失败：'));
  assert.ok(r.includes('群聊里只能发送本群 outbox'));
});
