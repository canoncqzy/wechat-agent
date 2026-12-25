import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isSensitivePath, isPrivateIp, safeThreadDir } from '../src/util.ts';
import { isReadonlyCommand } from '../src/tools/shell.ts';
import { Store } from '../src/store.ts';
import { ConfirmManager } from '../src/confirm.ts';
import { normalizeMessage, route } from '../src/router.ts';
import { loadConfig, isVisionEnabled } from '../src/config.ts';
import { writeFileTool } from '../src/tools/files.ts';
import { assembleMessages } from '../src/context.ts';

const cfg = loadConfig(
  { OWNER_WXID: 'owner1', OWN_WXID: 'self1', ALLOWED_GROUPS: 'room1@chatroom', BOT_NAME: 'canon' },
  '/tmp/wxagent-fixes',
);

test('fix: isSensitivePath 先归约 .. 和反斜杠', () => {
  assert.equal(isSensitivePath('/etc/../etc/shadow'), true);
  assert.equal(isSensitivePath('/home/lll/.ssh/../.ssh/id_rsa'), true);
  assert.equal(isSensitivePath('C:\\Users\\lll\\.ssh\\id_rsa'), true);
  assert.equal(isSensitivePath('/home/lll/projects/readme.md'), false);
});

test('fix: isPrivateIp 覆盖 IPv4 映射 / NAT64 / ULA / 文档地址', () => {
  const priv = ['::1', '::', '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:192.168.1.1', '64:ff9b::7f00:1', 'fc00::1', 'fd12::1', 'fe80::1', 'ff02::1', '2001:db8::1'];
  for (const ip of priv) assert.equal(isPrivateIp(ip), true, ip);
  const pub = ['2606:4700:4700::1111', '8.8.8.8', '1.1.1.1'];
  for (const ip of pub) assert.equal(isPrivateIp(ip), false, ip);
  assert.equal(isPrivateIp('not-an-ip'), true);
});

test('fix: isReadonlyCommand 拒绝 glob、花括号、路径程序名与递归选项', () => {
  assert.equal(isReadonlyCommand('ls *', '/home/lll'), false);
  assert.equal(isReadonlyCommand('ls {a,b}', '/home/lll'), false);
  assert.equal(isReadonlyCommand('/tmp/x/ls /', '/home/lll'), false);
  assert.equal(isReadonlyCommand('ls -R /home/lll', '/home/lll'), false);
  assert.equal(isReadonlyCommand('grep -r foo /home/lll', '/home/lll'), false);
  assert.equal(isReadonlyCommand('du -a /home/lll', '/home/lll'), false);
  assert.equal(isReadonlyCommand('cat --file=/home/lll/.ssh/id_rsa', '/home/lll'), false);
  assert.equal(isReadonlyCommand('ls -la /home/lll', '/home/lll'), true);
  assert.equal(isReadonlyCommand('echo hello', '/home/lll'), true);
});

test('fix: safeThreadDir 防止目录穿越且保留正常 threadId', () => {
  assert.equal(safeThreadDir('direct:owner1'), 'direct:owner1');
  assert.equal(safeThreadDir('52180869368@chatroom'), '52180869368@chatroom');
  for (const bad of ['../../etc', 'a/b', '..', '', 'x\\y']) {
    const s = safeThreadDir(bad);
    assert.ok(!s.includes('/') && !s.includes('\\') && s !== '..' && s !== '.' && s.length > 0, `${bad} -> ${s}`);
  }
});

test('fix: markProcessed 原子占位 + unmarkProcessed 释放', () => {
  const st = new Store(':memory:');
  assert.equal(st.markProcessed('m1', 't1'), true);
  assert.equal(st.markProcessed('m1', 't1'), false);
  assert.equal(st.isProcessed('m1'), true);
  st.unmarkProcessed('m1');
  assert.equal(st.isProcessed('m1'), false);
  assert.equal(st.markProcessed('m1', 't1'), true);
  st.close();
});

test('fix: 确认只接受发起人的回复，且容忍句末标点', async () => {
  const cm = new ConfirmManager({ send: async () => {}, timeoutSeconds: 5 });
  const p = cm.request('t1', 'run_command', { command: 'rm -rf /tmp/x' }, '危险', 'u1');
  assert.equal(cm.handleReply('t1', '确认', 'u2'), false);
  assert.equal(cm.hasPending('t1'), true);
  assert.equal(cm.handleReply('t1', '确认！', 'u1'), true);
  assert.equal(await p, 'confirmed');
});

test('fix: 群聊 @ 需要完整昵称边界，空文本与未知方向忽略', () => {
  const notMention = normalizeMessage(
    { id: 'r1', threadId: 'room1@chatroom', senderId: 'u1', direction: 'incoming', type: 1, body: '@canon2 你好' },
    cfg,
  );
  assert.equal(notMention.mentionsSelf, false);
  assert.equal(route(notMention, cfg).action, 'ignore');

  const mentionedByText = normalizeMessage(
    { id: 'r2', threadId: 'room1@chatroom', senderId: 'u1', direction: 'incoming', type: 1, body: '@canon 你好' },
    cfg,
  );
  assert.equal(mentionedByText.mentionsSelf, true);
  assert.equal(mentionedByText.text, '你好');
  assert.equal(route(mentionedByText, cfg).action, 'enqueue');

  const empty = normalizeMessage({ id: 'r3', threadId: 'owner1', senderId: 'owner1', direction: 'incoming', type: 1, body: '   ' }, cfg);
  assert.equal(route(empty, cfg).action, 'ignore');

  const noDir = normalizeMessage({ id: 'r4', threadId: 'owner1', senderId: 'owner1', type: 1, body: 'hi' }, cfg);
  assert.equal(route(noDir, cfg).action, 'ignore');
});

test('fix: write_file 写敏感路径需要确认', () => {
  const reason = writeFileTool.needsConfirm?.({ path: '/home/lll/.ssh/authorized_keys', content: 'x' }, {} as any);
  assert.ok(reason && String(reason).includes('敏感'));
  const ok = writeFileTool.needsConfirm?.({ path: '/tmp/wxagent-fixes-not-exist/a.txt', content: 'x' }, {} as any);
  assert.equal(ok, null);
});

test('fix: 附件路径不在 media/outbox 目录内时不会读入上下文', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'wxagent-fixctx-'));
  const cfg2 = loadConfig({ OWNER_WXID: 'owner1', OWN_WXID: 'self1', ALLOWED_GROUPS: 'room1@chatroom', BOT_NAME: 'canon' }, base);
  fs.mkdirSync(cfg2.mediaDir, { recursive: true });
  const secret = path.join(base, 'secret.txt');
  fs.writeFileSync(secret, 'TOP-SECRET-CONTENT');
  const rows = [
    {
      seq: 1,
      session_id: 1,
      thread_id: 'direct:owner1',
      role: 'user',
      wx_message_id: 'm1',
      sender_id: 'owner1',
      content: JSON.stringify({
        text: '看这个',
        attachments: [{ kind: 'file', path: secret, name: 'secret.txt', mime: 'text/plain' }],
      }),
      created_at: new Date().toISOString(),
    },
  ];
  const msgs = assembleMessages({
    cfg: cfg2,
    isGroup: false,
    session: { id: 1, thread_id: 'direct:owner1', created_at: '', closed_at: null, summary: '', summary_upto_seq: 0 },
    rows: rows as any,
    memory: '',
    vision: false,
  });
  assert.equal(JSON.stringify(msgs).includes('TOP-SECRET-CONTENT'), false);
  fs.rmSync(base, { recursive: true, force: true });
});

test('fix: LLM_VISION=auto 时 deepseek-v4-1-flash 判定为支持视觉', () => {
  assert.equal(isVisionEnabled({ llmVision: 'auto', llmModel: 'deepseek-v4-1-flash-261214' }), true);
  assert.equal(isVisionEnabled({ llmVision: 'auto', llmModel: 'deepseek-v3' }), false);
  assert.equal(isVisionEnabled({ llmVision: 'false', llmModel: 'deepseek-v4-1-flash-261214' }), false);
});
