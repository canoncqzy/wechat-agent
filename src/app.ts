import fs from 'node:fs';
import path from 'node:path';
import type { Config } from './config.ts';
import { isVisionEnabled } from './config.ts';
import type { Logger } from './log.ts';
import type { Store } from './store.ts';
import type { Wx, WxEvent } from './wx.ts';
import type { LlmClient } from './llm.ts';
import type { ConfirmManager } from './confirm.ts';
import { ThreadQueue } from './queue.ts';
import { normalizeMessage, route, type NormalizedMessage, type RouteDecision } from './router.ts';
import { runAgentTurn, sendReplyText, type LoopDeps } from './loop.ts';
import { maybeCompact, estimateRowsTokens, type UserStored } from './context.ts';
import { estimateTokens, safeThreadDir } from './util.ts';
import { getToolsForChannel } from './tools/index.ts';
import { formatNow } from './prompts.ts';

export interface AppDeps {
  cfg: Config;
  store: Store;
  wx: Wx;
  llm: LlmClient;
  confirm: ConfirmManager;
  log: Logger;
}

const MIME_EXT: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/png': '.png',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/bmp': '.bmp',
  'application/pdf': '.pdf',
  'text/plain': '.txt',
  'application/json': '.json',
  'application/zip': '.zip',
};

export interface App {
  queue: ThreadQueue<NormalizedMessage>;
  handleEvent(ev: WxEvent): Promise<void>;
  handleBatch(threadId: string, batch: NormalizedMessage[]): Promise<void>;
  handleCommand(msg: NormalizedMessage, command: string, arg: string): Promise<void>;
  hydrate(msg: NormalizedMessage): Promise<void>;
}

export function createApp(deps: AppDeps): App {
  const { cfg, store, wx, llm, confirm, log } = deps;

  const loopDeps: LoopDeps = { cfg, store, wx, llm, confirm, log };

  /** 引用回复里引用的是图片时，把被引用的图片也下载下来（按 quote.serverId 在最近消息里找原消息）。 */
  async function hydrateQuotedImage(msg: NormalizedMessage): Promise<void> {
    const q = msg.quote;
    if (!q || typeof q !== 'object') return;
    const quote = q as Record<string, any>;
    if (Number(quote.type) !== 3 && quote.embeddedImage !== true) return;
    const serverId = quote.serverId === undefined || quote.serverId === null ? '' : String(quote.serverId);
    if (!serverId) return;
    try {
      const items = await wx.listMessages(msg.threadId, 50);
      const hit = items.find((it: any) => String(it?.serverId ?? '') === serverId);
      const quotedId = hit?.id ? String(hit.id) : '';
      if (!quotedId) {
        log.warn('引用图片找不到原消息', { serverId, threadId: msg.threadId });
        return;
      }
      const dir = path.join(cfg.mediaDir, safeThreadDir(msg.threadId));
      fs.mkdirSync(dir, { recursive: true });
      const filePath = path.join(dir, quotedId.replace(/[^A-Za-z0-9._-]/g, '_') + '.jpg');
      let exists = false;
      try {
        exists = fs.statSync(filePath).size > 0;
      } catch {
        exists = false;
      }
      if (!exists) await wx.downloadMedia(msg.threadId, quotedId, filePath);
      const st = fs.statSync(filePath);
      msg.attachments.push({
        kind: 'image',
        path: filePath,
        name: 'quoted-image.jpg',
        mime: 'image/jpeg',
        size: st.size,
      });
    } catch (e) {
      log.warn('下载引用图片失败', { err: String(e), serverId, wxMessageId: msg.wxMessageId });
    }
  }

  /** 入站媒体落盘 + 群聊发送者昵称。 */
  async function hydrate(msg: NormalizedMessage): Promise<void> {
    if (msg.isGroup && !msg.senderName) {
      try {
        msg.senderName = await wx.contactName(msg.senderId);
      } catch {
        /* ignore */
      }
    }
    await hydrateQuotedImage(msg);
    if (msg.type !== 'image' && msg.type !== 'file') return;

    // threadId 来自事件流，必须规整成安全的目录名，避免 ../ 逃出 mediaDir
    const dir = path.join(cfg.mediaDir, safeThreadDir(msg.threadId));
    try {
      fs.mkdirSync(dir, { recursive: true });
      let info: any = null;
      try {
        info = await wx.mediaInfo(msg.threadId, msg.wxMessageId);
      } catch (e) {
        log.warn('mediaInfo 失败', { err: String(e), wxMessageId: msg.wxMessageId });
      }
      const mime = info?.contentType ? String(info.contentType).split(';')[0].trim().toLowerCase() : '';
      const origName = info?.filename ? String(info.filename) : undefined;
      let ext = origName && path.extname(origName) ? path.extname(origName).toLowerCase() : '';
      if (!ext && mime && MIME_EXT[mime]) ext = MIME_EXT[mime];
      if (!ext) ext = msg.type === 'image' ? '.jpg' : '';

      const safeId = msg.wxMessageId.replace(/[^A-Za-z0-9._-]/g, '_');
      const filePath = path.join(dir, safeId + ext);
      let exists = false;
      try {
        exists = fs.statSync(filePath).size > 0;
      } catch {
        exists = false;
      }
      if (!exists) {
        await wx.downloadMedia(msg.threadId, msg.wxMessageId, filePath);
      }
      const st = fs.statSync(filePath);
      msg.attachments.push({
        kind: msg.type === 'image' ? 'image' : 'file',
        path: filePath,
        name: origName ?? path.basename(filePath),
        mime: mime || undefined,
        size: st.size,
      });
    } catch (e) {
      log.warn('下载入站媒体失败', { err: String(e), wxMessageId: msg.wxMessageId });
      const label = msg.type === 'image' ? '图片' : '文件';
      msg.text = `${msg.text ?? ''}\n（用户发来一个${label}，但下载失败：${String((e as Error)?.message ?? e).slice(0, 200)}）`.trim();
    }
  }

  async function handleBatch(threadId: string, batch: NormalizedMessage[]): Promise<void> {
    const isGroup = batch[0]?.isGroup ?? false;

    for (const m of batch) await hydrate(m);

    let session = store.getActiveSession(threadId);
    if (!session) session = store.createSession(threadId);

    // 同一批里可能有多个发送者：按发送者切成连续的几段，每段单独一轮（不能把 senderId 取成「最后一条」）
    const runs: NormalizedMessage[][] = [];
    for (const m of batch) {
      const last = runs[runs.length - 1];
      if (last && last[0].senderId === m.senderId) last.push(m);
      else runs.push([m]);
    }

    for (const run of runs) {
      for (const m of run) {
        const content: UserStored = {
          text: m.text,
          senderId: m.senderId,
          senderName: m.senderName,
          attachments: m.attachments,
          quote: m.quote,
          wxMessageId: m.wxMessageId,
        };
        store.addMessage({
          sessionId: session.id,
          threadId,
          role: 'user',
          content: JSON.stringify(content),
          wxMessageId: m.wxMessageId,
          senderId: m.senderId,
          createdAt: m.createdAt,
        });
      }
      try {
        await runAgentTurn(loopDeps, { threadId, isGroup, senderId: run[0]?.senderId ?? '' }, run);
      } catch (e) {
        // 兜底：一轮处理抛异常时不能让用户永远等不到回应，也不能让队列卡死
        log.error('handleBatch 处理失败', { threadId, err: String(e) });
        await sendReplyText(
          loopDeps,
          threadId,
          '⚠️ 处理这条消息时出错了，请稍后再试。',
          `agent-${run[0]?.wxMessageId ?? Date.now()}-err`,
        ).catch(() => false);
      }
    }
  }

  const queue = new ThreadQueue<NormalizedMessage>({
    batchWindowMs: cfg.batchWindowMs,
    concurrency: 2,
    logger: log,
    handler: (threadId, batch) => handleBatch(threadId, batch),
  });

  async function handleCommand(msg: NormalizedMessage, command: string, arg: string): Promise<void> {
    const threadId = msg.threadId;
    const idem = `agent-${msg.wxMessageId}`;

    if (command === 'new') {
      store.createSession(threadId);
      await sendReplyText(loopDeps, threadId, '🆕 已开启新会话（之前的对话不再带入上下文；长期记忆保留）。', idem);
      return;
    }

    const session = store.getActiveSession(threadId);
    if (!session) {
      await sendReplyText(loopDeps, threadId, '当前还没有会话记录，直接发消息就会开始新会话。', idem);
      return;
    }

    if (command === 'compact') {
      let r;
      try {
        r = await maybeCompact({ store, session, cfg, llm, log, guidance: arg, force: true });
      } catch (e) {
        await sendReplyText(loopDeps, threadId, `⚠️ 压缩失败（原历史保留）：${(e as Error).message}`.slice(0, 500), idem);
        return;
      }
      let text: string;
      if (r.error) text = `⚠️ 压缩失败（原历史保留）：${r.error}`.slice(0, 500);
      else if (r.compacted) text = `✅ 已压缩上下文：约 ${r.beforeTokens} → ${r.afterTokens} tokens（合并了 ${r.summarizedRows} 条旧消息）。`;
      else text = `当前没有可压缩的旧内容（最近 ${cfg.recentTurns} 轮原文会保留）。`;
      await sendReplyText(loopDeps, threadId, text, idem);
      return;
    }

    if (command === 'status') {
      const rows = store.getMessages(session.id, session.summary_upto_seq);
      const tokens = estimateTokens(session.summary ?? '') + estimateRowsTokens(rows);
      const total = store.countMessages(session.id);
      const toolNames = getToolsForChannel(msg.isGroup).map((t) => t.name).join('、');
      const created = formatNow(new Date(session.created_at));
      const lines = [
        '📊 会话状态',
        `渠道：${msg.isGroup ? '群聊' : '私聊'}`,
        `Session：#${session.id}（创建于 ${created}）`,
        `消息数：${total}`,
        `上下文估算：约 ${tokens} tokens（预算 ${cfg.contextTokenBudget}）`,
        `摘要长度：${(session.summary ?? '').length} 字符`,
        `模型：${cfg.llmModel || '（未配置）'}`,
        `视觉：${isVisionEnabled(cfg) ? '开启' : '关闭'}`,
        `可用工具：${toolNames}`,
      ];
      await sendReplyText(loopDeps, threadId, lines.join('\n'), idem);
      return;
    }
  }

  async function handleEvent(ev: WxEvent): Promise<void> {
    if (ev?.kind !== 'message.committed') return;
    const data = (ev.data ?? {}) as Record<string, any>;
    if (data.direction !== 'incoming') return;

    const messageId = String(data.messageId ?? '');
    const threadId = String(data.threadId ?? '');
    if (!messageId || !threadId) return;

    // 先原子占位再读消息：并发重放时只有一个处理者能拿到 true（不能「先查后写」）
    if (!store.markProcessed(messageId, threadId)) return;

    let raw: any;
    try {
      raw = await wx.getMessage(threadId, messageId);
    } catch (e) {
      log.warn('读取消息失败', { err: String(e), threadId, messageId });
      store.unmarkProcessed(messageId); // 读取失败不占用，事件重放时还能重试
      return;
    }

    let msg: NormalizedMessage;
    let decision: RouteDecision;
    try {
      msg = normalizeMessage(raw, cfg);
      decision = route(msg, cfg);
    } catch (e) {
      log.warn('消息解析失败', { err: String(e), threadId, messageId });
      store.unmarkProcessed(messageId);
      return;
    }

    if (decision.action === 'ignore') return;

    if (decision.action === 'unsupported') {
      await sendReplyText(loopDeps, threadId, '目前只支持文字、图片和文件消息，视频/语音等暂不支持～', `agent-${messageId}`);
      return;
    }

    if (decision.action === 'command') {
      log.info('收到命令', { threadId, command: decision.command });
      await handleCommand(msg, decision.command, decision.arg);
      return;
    }

    // 等待确认中的 thread：先看是不是「确认/取消」
    if (confirm.hasPending(threadId) && confirm.handleReply(threadId, msg.text, msg.senderId)) {
      log.info('收到确认回复', { threadId, reply: msg.text.trim().slice(0, 20) });
      return;
    }

    log.info('收到消息', { threadId, isGroup: msg.isGroup, type: msg.type, senderId: msg.senderId });
    queue.enqueue(threadId, msg);
  }

  return { queue, handleEvent, handleBatch, handleCommand, hydrate };
}
