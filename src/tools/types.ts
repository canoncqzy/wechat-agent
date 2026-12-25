import type { Config } from '../config.ts';
import type { Wx } from '../wx.ts';
import type { Store } from '../store.ts';
import type { Logger } from '../log.ts';
import type { ConfirmManager } from '../confirm.ts';

export interface ToolContext {
  cfg: Config;
  threadId: string;
  isGroup: boolean;
  senderId: string;
  wx: Wx;
  store: Store;
  logger: Logger;
  confirm: ConfirmManager;
}

export interface Tool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  /** both = 群聊+私聊；private = 仅私聊 */
  channels: 'both' | 'private';
  /** 返回需要确认的原因；null 表示无需确认。 */
  needsConfirm?: (args: Record<string, any>, ctx: ToolContext) => string | null;
  execute: (ctx: ToolContext, args: Record<string, any>) => Promise<string>;
}
