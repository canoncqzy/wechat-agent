import type { Tool } from './types.ts';

const MAX_MEMORY_CHARS = 4000;

export const memoryReadTool: Tool = {
  name: 'memory_read',
  description: '读取用户的长期记忆（markdown 文本）。长期记忆包含用户的称呼、偏好、长期事实等，在私聊 system prompt 里也会自动注入。',
  parameters: { type: 'object', properties: {}, additionalProperties: false },
  channels: 'private',
  async execute(ctx) {
    const m = ctx.store.getMemory(ctx.cfg.ownerWxid);
    return m && m.trim() ? m : '（暂无长期记忆）';
  },
};

export const memoryUpdateTool: Tool = {
  name: 'memory_update',
  description:
    '整体覆盖写入用户的长期记忆（markdown 文本）。先 memory_read 读取原文，在原文基础上修改后再写入；只记录长期偏好、称呼、长期事实，不要记一次性内容。最多 4000 字符。',
  parameters: {
    type: 'object',
    properties: {
      content: { type: 'string', description: '新的长期记忆全文（markdown）' },
    },
    required: ['content'],
    additionalProperties: false,
  },
  channels: 'private',
  async execute(ctx, args) {
    if (typeof args.content !== 'string') return '写入失败：content 必须是字符串（缺少参数不会清空记忆）';
    const c = args.content;
    if (!c.trim()) return '写入失败：长期记忆内容为空（不会清空已有记忆）';
    if (c.length > MAX_MEMORY_CHARS) return `写入失败：长期记忆过长（最多 ${MAX_MEMORY_CHARS} 字符）`;
    ctx.store.setMemory(ctx.cfg.ownerWxid, c);
    return `已更新长期记忆（${c.length} 字符）`;
  },
};
