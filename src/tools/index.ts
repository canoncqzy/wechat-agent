import type { Tool } from './types.ts';
import { webSearchTool } from './search.ts';
import { downloadFileTool, saveTextFileTool } from './outbox.ts';
import { readFileTool, writeFileTool, listDirTool } from './files.ts';
import { runCommandTool } from './shell.ts';
import { sendImageTool, sendFileTool } from './media.ts';
import { memoryReadTool, memoryUpdateTool } from './memory.ts';

/** 群聊允许的工具名白名单（必须与 channels:'both' 的工具完全一致，启动时断言）。 */
const GROUP_TOOL_NAMES = ['web_search', 'download_file', 'save_text_file', 'send_image', 'send_file'];

export const ALL_TOOLS: readonly Tool[] = Object.freeze([
  webSearchTool,
  downloadFileTool,
  saveTextFileTool,
  readFileTool,
  writeFileTool,
  listDirTool,
  runCommandTool,
  sendImageTool,
  sendFileTool,
  memoryReadTool,
  memoryUpdateTool,
]);

// 启动期自检：工具名不能重复；群聊可见工具集必须恰好等于预期白名单（避免新工具误标 both 后静默开放给群聊）
{
  const names = new Set<string>();
  for (const t of ALL_TOOLS) {
    if (names.has(t.name)) throw new Error(`工具名重复：${t.name}`);
    names.add(t.name);
  }
  const groupNames = ALL_TOOLS.filter((t) => t.channels === 'both').map((t) => t.name).sort();
  const expected = [...GROUP_TOOL_NAMES].sort();
  if (groupNames.join(',') !== expected.join(',')) {
    throw new Error(`群聊工具集与预期白名单不一致：${groupNames.join(',')}（预期 ${expected.join(',')}）`);
  }
}

/** 群聊：只有 both 类工具（web_search / download_file / save_text_file / send_image / send_file）。 */
export function getToolsForChannel(isGroup: boolean): Tool[] {
  return ALL_TOOLS.filter((t) => (isGroup ? t.channels === 'both' : true));
}

export function openAiTools(isGroup: boolean): Array<{
  type: 'function';
  function: { name: string; description: string; parameters: Record<string, unknown> };
}> {
  return getToolsForChannel(isGroup).map((t) => ({
    type: 'function',
    function: { name: t.name, description: t.description, parameters: t.parameters },
  }));
}

export function findTool(name: string, isGroup: boolean): Tool | undefined {
  return getToolsForChannel(isGroup).find((t) => t.name === name);
}
