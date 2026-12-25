import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from './config.ts';
import { createLogger } from './log.ts';
import { openStore } from './store.ts';
import { Wx } from './wx.ts';
import { LlmClient } from './llm.ts';
import { ConfirmManager } from './confirm.ts';
import { createApp } from './app.ts';
import { sleep } from './util.ts';

const baseDir = path.resolve(import.meta.dirname, '..');

// 加载 .env（若存在）
const envPath = path.join(baseDir, '.env');
if (fs.existsSync(envPath)) {
  try {
    process.loadEnvFile(envPath);
  } catch (e) {
    console.error('加载 .env 失败：', e);
  }
}

const cfg = loadConfig(process.env, baseDir);

// 数据目录（wx events watch 的 cursor 文件要求 0700 的私有目录）
fs.mkdirSync(cfg.dataDir, { recursive: true });
try {
  fs.chmodSync(cfg.dataDir, 0o700);
} catch {
  /* ignore */
}
const logsDir = path.join(cfg.dataDir, 'logs');
fs.mkdirSync(logsDir, { recursive: true });
const log = createLogger(path.join(logsDir, 'agent.log'), cfg.logLevel);

if (!cfg.ownerWxid) log.warn('OWNER_WXID 未配置：私聊消息会被全部忽略');
if (!cfg.allowedGroups.length) log.warn('ALLOWED_GROUPS 未配置：群聊消息会被全部忽略');
if (!cfg.llmBaseUrl || !cfg.llmApiKey || !cfg.llmModel) {
  log.warn('模型未配置完整（LLM_BASE_URL / LLM_API_KEY / LLM_MODEL），请在 .env 里填写后重启');
}
if (cfg.searchEngines.length === 0) log.warn('SEARCH_ENGINES 未配置：web_search 将不可用');

const store = openStore(path.join(cfg.dataDir, 'agent.db'));
const wx = new Wx({ wxBin: cfg.wxBin, wxAccount: cfg.wxAccount, dataDir: cfg.dataDir }, log);
const llm = new LlmClient(cfg, log);
const confirm = new ConfirmManager({
  send: (threadId: string, text: string) => wx.sendText(threadId, text),
  timeoutSeconds: cfg.confirmTimeoutSeconds,
  logger: log,
});

const app = createApp({ cfg, store, wx, llm, confirm, log });

log.info('wechat-agent 启动', {
  baseDir,
  ownerWxid: cfg.ownerWxid,
  allowedGroups: cfg.allowedGroups,
  model: cfg.llmModel || '(未配置)',
  searchEngines: cfg.searchEngines.join(',') || '(未配置)',
  wxAccount: cfg.wxAccount,
});

// 启动自检：wx daemon 健康检查
try {
  const res = await fetch(`${cfg.wxApiBase}/health`, { signal: AbortSignal.timeout(3000) });
  log.info('wx daemon health', { status: res.status, ok: res.ok });
} catch (e) {
  log.warn('wx daemon 不可用（请确认 wx daemon 已启动）', { err: String(e) });
}

let shuttingDown = false;
async function shutdown(sig: string, exitCode: number = 0): Promise<void> {
  if (shuttingDown) {
    // 再次收到信号：不再等待，直接强制退出
    log.warn('再次收到退出信号，强制退出', { sig });
    process.exit(1);
  }
  shuttingDown = true;
  log.info('收到退出信号，正在关闭', { sig });
  try {
    confirm.cancelAll();
  } catch {
    /* ignore */
  }
  try {
    wx.stop();
  } catch {
    /* ignore */
  }
  let idleOk = true;
  try {
    idleOk = await Promise.race([app.queue.idle().then(() => true), sleep(2000).then(() => false)]);
  } catch {
    idleOk = true;
  }
  try {
    app.queue.close();
  } catch {
    /* ignore */
  }
  // 只有队列真正空闲时才关库；超时直接退出（由 SQLite 自身保证一致性），避免「database is closed」错误
  if (idleOk) {
    try {
      store.close();
    } catch {
      /* ignore */
    }
  } else {
    log.warn('关闭等待超时，仍有处理中的消息，跳过 store.close() 直接退出');
  }
  process.exit(exitCode);
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('unhandledRejection', (e) => log.error('unhandledRejection', { err: String(e) }));
// 未捕获异常后进程状态已不可信：记录日志并以非 0 退出，交给 systemd 重启
process.on('uncaughtException', (e) => {
  log.error('uncaughtException', { err: String(e), stack: e?.stack });
  void shutdown('uncaughtException', 1);
});

wx.watch((ev) => {
  app.handleEvent(ev).catch((e) => log.error('handleEvent 异常', { err: String(e) }));
});
log.info('已开始监听 wx 事件流');
