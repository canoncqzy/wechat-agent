import fs from 'node:fs';
import path from 'node:path';
import type { Config } from './config.ts';
import type { SessionRow, Store, MessageRow } from './store.ts';
import type { ChatMessage } from './llm.ts';
import { estimateTokens, truncate } from './util.ts';
import { buildSystemPrompt, buildSummaryPrompt } from './prompts.ts';
import type { Attachment } from './router.ts';

export interface UserStored {
  text: string;
  senderId?: string;
  senderName?: string;
  attachments?: Attachment[];
  quote?: unknown;
  wxMessageId?: string;
}

export interface AssistantStored {
  text: string;
  toolCalls?: Array<{ id: string; name: string; arguments: string }>;
}

export interface ToolStored {
  toolCallId: string;
  name: string;
  content: string;
}

export function parseStoredContent(row: MessageRow): Record<string, any> {
  try {
    const v = JSON.parse(row.content);
    // 库里可能有脏数据（null、数组、原始值）：统一归一化成普通对象，避免调用点解引用时崩
    if (v && typeof v === 'object' && !Array.isArray(v)) return v as Record<string, any>;
    return { text: v == null ? '' : String(v) };
  } catch {
    return { text: row.content };
  }
}

function attachmentNote(a: Attachment): string {
  const bits: string[] = [];
  if (a.mime) bits.push(a.mime);
  if (a.size !== undefined) bits.push(`${a.size} 字节`);
  const meta = bits.length ? `（${bits.join('，')}）` : '';
  const name = a.name ? `${a.name} ` : '';
  return `[附件 ${a.kind}] ${name}${a.path}${meta}`;
}

/** 把引用回复里的 quote 对象渲染成一行可读文字（被引用的正文 / 图片 / 兜底 JSON）。 */
function formatQuote(q: unknown): string {
  if (!q || typeof q !== 'object') return '';
  const o = q as Record<string, unknown>;
  const who = (typeof o.senderName === 'string' && o.senderName) || (typeof o.senderId === 'string' && o.senderId) || '对方';
  const embedded = typeof o.embeddedText === 'string' ? o.embeddedText.trim() : '';
  if (embedded) return `\n（引用 ${who} 的消息：「${embedded.slice(0, 500)}」）`;
  if (o.embeddedImage === true) return `\n（引用 ${who} 的一张图片）`;
  try {
    return `\n（引用了一条消息：${JSON.stringify(q).slice(0, 300)}）`;
  } catch {
    return '';
  }
}

/** 附件只允许来自本机 media/outbox 目录（数据库里的路径被篡改时不能读任意文件）。 */
function allowedAttachmentPath(cfg: Config, p: string): string | null {
  try {
    const real = fs.realpathSync(p);
    for (const root of [cfg.mediaDir, cfg.outboxDir]) {
      let rr: string;
      try {
        rr = fs.realpathSync(root);
      } catch {
        continue;
      }
      if (real === rr || real.startsWith(rr + path.sep)) return real;
    }
  } catch {
    /* ignore */
  }
  return null;
}

function filePreview(a: Attachment, cfg: Config): string {
  try {
    const safePath = allowedAttachmentPath(cfg, a.path);
    if (!safePath) return '（附件路径不在允许的目录内，已忽略）';
    const mime = (a.mime ?? '').toLowerCase();
    const looksText = mime.startsWith('text/') || mime === 'application/json' || /\.(txt|md|json|csv|ts|js|log|yml|yaml|xml|html?)$/i.test(a.name ?? safePath);
    if (!looksText) return '';
    const st = fs.statSync(safePath);
    if (st.size > 512 * 1024) return '（文件较大，未预览）';
    const buf = fs.readFileSync(safePath);
    if (buf.includes(0)) return '';
    const text = buf.toString('utf8').slice(0, 2000);
    return `\n文件内容预览（前 2000 字符）：\n${text}`;
  } catch {
    return '';
  }
}

function readDataUrl(p: string, mime: string | undefined, cfg: Config): string | null {
  try {
    const safePath = allowedAttachmentPath(cfg, p);
    if (!safePath) return null;
    const st = fs.statSync(safePath);
    if (!st.isFile() || st.size > 4 * 1024 * 1024) return null;
    const b64 = fs.readFileSync(safePath).toString('base64');
    const m = mime || guessMime(safePath);
    return `data:${m};base64,${b64}`;
  } catch {
    return null;
  }
}

function guessMime(p: string): string {
  const l = p.toLowerCase();
  if (l.endsWith('.png')) return 'image/png';
  if (l.endsWith('.gif')) return 'image/gif';
  if (l.endsWith('.webp')) return 'image/webp';
  if (l.endsWith('.bmp')) return 'image/bmp';
  return 'image/jpeg';
}

/** 把存库的行转成 OpenAI 风格消息；图片只嵌入最近 2 张（需 vision 开启）。 */
export function rowsToChatMessages(opts: {
  rows: MessageRow[];
  cfg: Config;
  isGroup: boolean;
  vision: boolean;
}): ChatMessage[] {
  const { rows, cfg, isGroup, vision } = opts;

  // 收集所有图片附件（按出现顺序），只嵌入最后 2 张
  const imageRefs: Array<{ rowIdx: number; attIdx: number; path: string; mime?: string }> = [];
  rows.forEach((row, rowIdx) => {
    if (row.role !== 'user') return;
    const c = parseStoredContent(row) as UserStored;
    (c.attachments ?? []).forEach((a, attIdx) => {
      if (a.kind === 'image') imageRefs.push({ rowIdx, attIdx, path: a.path, mime: a.mime });
    });
  });
  const embedded = new Set<string>();
  for (const ref of imageRefs.slice(-2)) embedded.add(`${ref.rowIdx}:${ref.attIdx}`);

  const messages: ChatMessage[] = [];

  // 统计每个 user 行之前已经出现的 user 行数，用于判断哪些 tool 行属于"较早"的轮次
  const userRowIdx: number[] = [];
  rows.forEach((r, i) => {
    if (r.role === 'user') userRowIdx.push(i);
  });
  const lastTwoUserStart = userRowIdx.length >= 2 ? userRowIdx[userRowIdx.length - 2] : 0;

  rows.forEach((row, rowIdx) => {
    const c = parseStoredContent(row);
    if (row.role === 'user') {
      const u = c as UserStored;
      let text = u.text ?? '';
      if (isGroup) {
        const who = u.senderName || u.senderId || '群友';
        text = `[${who}] ${text}`;
      }
      if (u.quote) {
        text += formatQuote(u.quote);
      }
      const parts: Array<Record<string, unknown>> = [];
      let plain = text;
      const atts = u.attachments ?? [];
      if (atts.length) {
        const notes: string[] = [];
        for (let i = 0; i < atts.length; i++) {
          const a = atts[i];
          if (a.kind === 'image') {
            const key = `${rowIdx}:${i}`;
            const dataUrl = vision && embedded.has(key) ? readDataUrl(a.path, a.mime, cfg) : null;
            if (dataUrl) parts.push({ type: 'image_url', image_url: { url: dataUrl } });
            else notes.push(`${attachmentNote(a)}${vision ? '' : '（当前模型未开启视觉，无法查看图片内容）'}`);
          } else {
            notes.push(`${attachmentNote(a)}${filePreview(a, cfg)}`);
          }
        }
        if (notes.length) plain = `${plain}\n${notes.join('\n')}`.trim();
      }

      if (parts.length) {
        if (!plain.trim()) plain = '（用户发来一张图片）';
        messages.push({
          role: 'user',
          content: [{ type: 'text', text: plain }, ...parts],
        });
      } else {
        messages.push({ role: 'user', content: plain });
      }
      return;
    }

    if (row.role === 'assistant') {
      const a = c as AssistantStored;
      const msg: ChatMessage = { role: 'assistant', content: a.text ?? '' };
      if (Array.isArray(a.toolCalls) && a.toolCalls.length) {
        msg.tool_calls = a.toolCalls.map((tc) => ({
          id: tc.id,
          type: 'function' as const,
          function: { name: tc.name, arguments: tc.arguments },
        }));
      }
      messages.push(msg);
      return;
    }

    if (row.role === 'tool') {
      const t = c as ToolStored;
      let content = String(t.content ?? '');
      // 更早的 tool 结果只保留一行摘要
      if (rowIdx < lastTwoUserStart) {
        const firstLine = content.split('\n')[0]?.slice(0, 120) ?? '';
        content = `[历史工具结果已省略] ${t.name}: ${firstLine}`;
      }
      messages.push({ role: 'tool', tool_call_id: t.toolCallId, content });
    }
  });

  return messages;
}

/** 组装发给模型的完整消息列表。 */
export function assembleMessages(opts: {
  cfg: Config;
  isGroup: boolean;
  session: SessionRow;
  rows: MessageRow[];
  memory: string;
  background?: string;
  vision?: boolean;
  now?: Date;
}): ChatMessage[] {
  const { cfg, isGroup, session, rows, memory, background } = opts;
  const system = buildSystemPrompt({
    cfg,
    isGroup,
    memory,
    summary: session.summary ?? '',
    now: opts.now,
  });
  const messages: ChatMessage[] = [{ role: 'system', content: system }];
  const converted = rowsToChatMessages({ rows, cfg, isGroup, vision: opts.vision ?? false });
  messages.push(...converted);

  if (isGroup && background && background.trim()) {
    // 插到最后一条 user 消息之前（当前用户消息之前）
    let idx = -1;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === 'user') {
        idx = i;
        break;
      }
    }
    const bg: ChatMessage = { role: 'system', content: background };
    if (idx >= 0) messages.splice(idx, 0, bg);
    else messages.push(bg);
  }

  return messages;
}

/** 估算整组消息的 token（图片按固定值估，不算 base64 长度）。 */
export function estimateContextTokens(messages: ChatMessage[]): number {
  let total = 0;
  for (const m of messages) {
    if (typeof m.content === 'string') total += estimateTokens(m.content);
    else if (Array.isArray(m.content)) {
      for (const part of m.content) {
        if (part?.type === 'text') total += estimateTokens(String(part.text ?? ''));
        else if (part?.type === 'image_url') total += 800;
        else total += 20;
      }
    } else total += 10;
    if (m.tool_calls) total += estimateTokens(JSON.stringify(m.tool_calls));
    total += 4;
  }
  return total;
}

/** 行集合的粗略 token 估算（用于压缩触发判断）。 */
export function estimateRowsTokens(rows: MessageRow[]): number {
  let n = 0;
  for (const r of rows) n += estimateTokens(r.content) + 4;
  return n;
}

function transcriptRows(rows: MessageRow[]): string {
  const out: string[] = [];
  for (const r of rows) {
    const c = parseStoredContent(r);
    if (r.role === 'user') {
      const name = c.senderName ? `[${c.senderName}] ` : '';
      let line = `[用户] ${name}${String(c.text ?? '')}`;
      const atts: Attachment[] = c.attachments ?? [];
      if (atts.length) line += `\n  ${atts.map((a) => attachmentNote(a)).join('\n  ')}`;
      out.push(line);
    } else if (r.role === 'assistant') {
      if (Array.isArray(c.toolCalls) && c.toolCalls.length) {
        out.push(`[助手] 调用工具：${c.toolCalls.map((t: any) => t.name).join(', ')}${c.text ? `（说明：${c.text}）` : ''}`);
      } else {
        out.push(`[助手] ${String(c.text ?? '')}`);
      }
    } else if (r.role === 'tool') {
      const content = String(c.content ?? '');
      out.push(`[工具结果 ${c.name}] ${content.slice(0, 300)}${content.length > 300 ? '…' : ''}`);
    }
  }
  return out.join('\n');
}

export interface CompactLlm {
  chat(p: { messages: ChatMessage[]; timeoutMs?: number }): Promise<{ content: string }>;
}

export interface CompactResult {
  compacted: boolean;
  beforeTokens: number;
  afterTokens: number;
  summarizedRows: number;
  error?: string;
}

/** 正在压缩中的 session.id：防止同一会话被并发压缩（/compact 与自动压缩、或两批消息同时触发）。 */
const compactingSessions = new Set<number>();

/**
 * 滚动摘要：把旧摘要 + 最旧的一批消息交给模型产出新 checkpoint。
 * 保留最近 recentTurns 轮（按 user 消息计）原文不动。
 */
export async function maybeCompact(opts: {
  store: Store;
  session: SessionRow;
  cfg: Config;
  llm: CompactLlm;
  log?: { info?: (...a: any[]) => void; warn?: (...a: any[]) => void };
  guidance?: string;
  force?: boolean;
}): Promise<CompactResult> {
  const { store, session, cfg, llm } = opts;
  const threshold = Math.floor(cfg.contextTokenBudget * 0.75);

  const tokensNow = (): number => {
    const rows = store.getMessages(session.id, session.summary_upto_seq);
    return estimateTokens(session.summary ?? '') + estimateRowsTokens(rows) + 300;
  };

  const beforeTokens = tokensNow();
  if (compactingSessions.has(session.id)) {
    return { compacted: false, beforeTokens, afterTokens: beforeTokens, summarizedRows: 0, error: '该会话正在压缩中，请稍后再试' };
  }
  compactingSessions.add(session.id);
  try {
  let force = opts.force === true;
  let compacted = false;
  let summarizedRows = 0;
  let error: string | undefined;

  if (!force && beforeTokens <= threshold) {
    return { compacted: false, beforeTokens, afterTokens: beforeTokens, summarizedRows: 0 };
  }

  for (let iter = 0; iter < 8; iter++) {
    const tokens = tokensNow();
    if (!force && tokens <= threshold) break;

    const rows = store.getMessages(session.id, session.summary_upto_seq);
    const userIdx: number[] = [];
    rows.forEach((r, i) => {
      if (r.role === 'user') userIdx.push(i);
    });
    if (userIdx.length <= cfg.recentTurns) break; // 没有可压缩的旧轮次

    const splitIdx = userIdx[userIdx.length - cfg.recentTurns];
    const head = rows.slice(0, splitIdx);
    if (head.length === 0) break;

    const transcript = transcriptRows(head);
    const prompt = buildSummaryPrompt(opts.guidance);
    const userContent = `已有摘要：\n${session.summary?.trim() ? session.summary : '（无）'}\n\n需要合并的旧对话：\n${transcript}`;

    let content = '';
    try {
      const res = await llm.chat({
        messages: [
          { role: 'system', content: prompt },
          { role: 'user', content: truncate(userContent, 60000) },
        ],
        timeoutMs: Math.min(cfg.llmTimeoutSeconds * 1000, 120000),
      });
      content = (res.content ?? '').trim();
    } catch (e) {
      error = String(e);
      opts.log?.warn?.('压缩失败', { err: error });
      break;
    }

    if (!content) {
      error = '摘要为空';
      break;
    }

    const upto = head[head.length - 1].seq;
    store.updateSummary(session.id, content, upto);
    session.summary = content;
    session.summary_upto_seq = upto;
    compacted = true;
    summarizedRows += head.length;
    force = false; // 强制压缩只保证做一轮；之后仍超阈值才继续
  }

  const afterTokens = tokensNow();
  return { compacted, beforeTokens, afterTokens, summarizedRows, error };
  } finally {
    compactingSessions.delete(session.id);
  }
}
