import os from 'node:os';
import path from 'node:path';

export interface Config {
  baseDir: string;
  wxApiBase: string;
  wxAccount: string;
  wxTokenFile: string;
  wxBin: string;
  ownerWxid: string;
  allowedGroups: string[];
  botName: string;
  ownWxid: string;
  llmBaseUrl: string;
  llmApiKey: string;
  llmModel: string;
  llmVision: string;
  llmTimeoutSeconds: number;
  searchEngines: string[];
  searchApiKey: string;
  dataDir: string;
  mediaDir: string;
  outboxDir: string;
  downloadMaxBytes: number;
  contextTokenBudget: number;
  recentTurns: number;
  groupBackgroundCount: number;
  toolResultMaxChars: number;
  maxToolRounds: number;
  confirmTimeoutSeconds: number;
  commandTimeoutSeconds: number;
  batchWindowMs: number;
  logLevel: string;
}

type Env = Record<string, string | undefined>;

function str(env: Env, key: string, dflt = ''): string {
  const v = env[key];
  return v === undefined || v === '' ? dflt : v;
}

function int(env: Env, key: string, dflt: number): number {
  const v = env[key];
  if (v === undefined || v === '') return dflt;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) return dflt;
  return Math.floor(n);
}

function resolveDir(baseDir: string, p: string): string {
  return path.isAbsolute(p) ? p : path.resolve(baseDir, p);
}

export function loadConfig(env: Env = process.env, baseDir: string = process.cwd()): Config {
  const dataDir = resolveDir(baseDir, str(env, 'DATA_DIR', 'data'));
  const home = os.homedir();
  const cfg: Config = {
    baseDir,
    wxApiBase: str(env, 'WX_API_BASE', 'http://127.0.0.1:6174'),
    wxAccount: str(env, 'WX_ACCOUNT', 'bot'),
    wxTokenFile: str(env, 'WX_TOKEN_FILE', path.join(home, '.config/agent-wechat/bot-agent.token')),
    wxBin: str(env, 'WX_BIN', path.join(home, '.local/bin/wx')),
    ownerWxid: str(env, 'OWNER_WXID', ''),
    allowedGroups: str(env, 'ALLOWED_GROUPS', '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    botName: str(env, 'BOT_NAME', 'canon'),
    ownWxid: str(env, 'OWN_WXID', ''),
    llmBaseUrl: str(env, 'LLM_BASE_URL', ''),
    llmApiKey: str(env, 'LLM_API_KEY', ''),
    llmModel: str(env, 'LLM_MODEL', ''),
    llmVision: str(env, 'LLM_VISION', 'auto').toLowerCase(),
    llmTimeoutSeconds: Math.max(1, int(env, 'LLM_TIMEOUT_SECONDS', 120)),
    searchEngines: str(env, 'SEARCH_ENGINES', 'anysearch,so360,exa,firecrawl,keenable,bing,ddg')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
    searchApiKey: str(env, 'SEARCH_API_KEY', ''),
    dataDir,
    mediaDir: resolveDir(baseDir, str(env, 'MEDIA_DIR', path.join(dataDir, 'media'))),
    outboxDir: resolveDir(baseDir, str(env, 'OUTBOX_DIR', path.join(dataDir, 'outbox'))),
    downloadMaxBytes: Math.max(1, int(env, 'DOWNLOAD_MAX_BYTES', 26214383)),
    contextTokenBudget: Math.max(2000, int(env, 'CONTEXT_TOKEN_BUDGET', 32000)),
    recentTurns: Math.max(1, int(env, 'RECENT_TURNS', 12)),
    groupBackgroundCount: int(env, 'GROUP_BACKGROUND_COUNT', 20),
    toolResultMaxChars: Math.max(100, int(env, 'TOOL_RESULT_MAX_CHARS', 4000)),
    maxToolRounds: Math.max(1, int(env, 'MAX_TOOL_ROUNDS', 8)),
    confirmTimeoutSeconds: Math.max(1, int(env, 'CONFIRM_TIMEOUT_SECONDS', 180)),
    commandTimeoutSeconds: Math.max(1, int(env, 'COMMAND_TIMEOUT_SECONDS', 30)),
    batchWindowMs: int(env, 'BATCH_WINDOW_MS', 1500),
    logLevel: str(env, 'LOG_LEVEL', 'info').toLowerCase(),
  };
  return cfg;
}

/** LLM_VISION: true/false 明确指定；auto 时按模型名猜测。 */
export function isVisionEnabled(cfg: Pick<Config, 'llmVision' | 'llmModel'>): boolean {
  const v = (cfg.llmVision || 'auto').toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(v)) return true;
  if (['0', 'false', 'no', 'off'].includes(v)) return false;
  // deepseek-v4-1-flash：DSH 的 provider 配置声明 input: text+image，实测 image_url 可用
  return /vision|(^|[^a-z])vl([^a-z]|$)|omni|gpt-4o|gpt-4\.1|gpt-5|claude|gemini|glm-4v|qvq|qwen.*vl|doubao.*vision|deepseek-v4-1-flash/i.test(
    cfg.llmModel || '',
  );
}
