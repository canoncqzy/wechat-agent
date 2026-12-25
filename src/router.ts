import type { Config } from './config.ts';

export interface Attachment {
  kind: 'image' | 'file';
  path: string;
  name?: string;
  mime?: string;
  size?: number;
}

export interface NormalizedMessage {
  wxMessageId: string;
  threadId: string;
  isGroup: boolean;
  direction: string;
  senderId: string;
  senderName?: string;
  type: 'text' | 'image' | 'file' | 'other';
  text: string;
  mentionsSelf: boolean;
  quote?: unknown;
  attachments: Attachment[];
  createdAt?: string;
}

export type RouteDecision =
  | { action: 'ignore'; reason: string }
  | { action: 'unsupported'; reason: string }
  | { action: 'command'; command: 'new' | 'compact' | 'status'; arg: string }
  | { action: 'enqueue' };

const MENTION_PREFIX = /^\s*@[^\s\u2005]+(?:\s+|$)/u;

/** 文本开头是否恰好是 @<botName>（后面必须是空白或结尾；@canon2 不算）。 */
function startsWithBotMention(text: string, botName: string): boolean {
  const t = text.trimStart();
  const prefix = `@${botName}`;
  if (!t.startsWith(prefix)) return false;
  const rest = t.slice(prefix.length);
  return rest.length === 0 || /^\s/.test(rest);
}

/** 把 wx `messages get` 返回的原始消息归一化成内部结构。 */
export function normalizeMessage(raw: Record<string, any>, cfg: Config): NormalizedMessage {
  const threadId = String(raw?.threadId ?? '');
  const isGroup = threadId.endsWith('@chatroom');
  const senderId = String(raw?.senderId ?? '');

  let type: NormalizedMessage['type'] = 'other';
  const rawType = Number(raw?.type);
  if (rawType === 1) type = 'text';
  else if (rawType === 3) type = 'image';
  else if (rawType === 49) {
    const appType = Number(raw?.appMessageType);
    if (appType === 6) type = 'file';
    // 57 = 引用回复：正文在 body，被引用的消息在 quote 里，按文本处理
    else if (appType === 57) type = 'text';
  }

  let text = typeof raw?.body === 'string' ? raw.body : '';
  const quoteObj = raw?.quote && typeof raw.quote === 'object' ? (raw.quote as Record<string, any>) : null;
  // 群聊里「引用机器人的消息」也算是在跟机器人说话，不必再 @ 一次
  const quotesSelf =
    isGroup &&
    quoteObj !== null &&
    ((cfg.ownWxid !== '' && String(quoteObj.senderId ?? '') === cfg.ownWxid) ||
      (cfg.botName !== '' && String(quoteObj.senderName ?? '') === cfg.botName));
  const mentionsSelf =
    raw?.mentions?.self === true || (isGroup && (startsWithBotMention(text, cfg.botName) || quotesSelf));
  if (isGroup && mentionsSelf) {
    // 正文可能以多个 @ 开头（@别人 @机器人 …），逐个去掉开头的 @ 提及
    for (let i = 0; i < 5 && MENTION_PREFIX.test(text); i++) text = text.replace(MENTION_PREFIX, '').trimStart();
    // 只 @ 一下没说别的（常见：先写了一句没 @，再补一个 @）：给个占位正文，让模型结合群背景来回应
    if (text.trim() === '') text = '（@了你一下）';
  }

  return {
    wxMessageId: String(raw?.id ?? ''),
    threadId,
    isGroup,
    direction: String(raw?.direction ?? ''),
    senderId,
    type,
    text,
    mentionsSelf,
    quote: raw?.quote ?? undefined,
    attachments: [],
    createdAt: raw?.createdAt ? String(raw.createdAt) : undefined,
  };
}

/** 路由：ignore / unsupported / command / enqueue。 */
export function route(msg: NormalizedMessage, cfg: Config): RouteDecision {
  if (msg.direction !== 'incoming') return { action: 'ignore', reason: 'outgoing' };
  if (!msg.wxMessageId) return { action: 'ignore', reason: 'no-id' };
  if (msg.senderId === cfg.ownWxid) return { action: 'ignore', reason: 'self' };

  if (!msg.isGroup) {
    if (msg.senderId !== cfg.ownerWxid) return { action: 'ignore', reason: 'not-owner' };
  } else {
    if (!cfg.allowedGroups.includes(msg.threadId)) return { action: 'ignore', reason: 'group-not-allowed' };
    if (!msg.mentionsSelf) return { action: 'ignore', reason: 'not-mentioned' };
  }

  if (msg.type === 'other') return { action: 'unsupported', reason: 'unsupported-type' };

  const t = msg.text.trim();
  // 引用回复常常只打一个 @ 就发出（问题在被引用的消息里）：有 quote 时不算空文本
  const hasQuote = msg.quote !== null && typeof msg.quote === 'object' && Object.keys(msg.quote as object).length > 0;
  if (!t && msg.type === 'text' && !hasQuote) return { action: 'ignore', reason: 'empty' };
  const m = t.match(/^\/(new|compact|status)(?:\s+([\s\S]*))?$/);
  if (m) {
    return {
      action: 'command',
      command: m[1] as 'new' | 'compact' | 'status',
      arg: (m[2] ?? '').trim(),
    };
  }

  return { action: 'enqueue' };
}
