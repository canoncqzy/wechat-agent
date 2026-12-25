import fs from 'node:fs';
import path from 'node:path';

export interface Logger {
  info(msg: string, data?: unknown): void;
  warn(msg: string, data?: unknown): void;
  error(msg: string, data?: unknown): void;
}

const LEVELS: Record<string, number> = { debug: 10, info: 20, warn: 30, error: 40 };
const SECRET_KEY_RE = /(api[_-]?key|token|secret|password|passwd|authorization|cookie|credential|private[_-]?key)/i;
const SECRET_TEXT_RE = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]+|\b(sk-[A-Za-z0-9_-]{12,})|((?:api[_-]?key|token|secret|password|authorization)\s*[=:]\s*)[^\s,;'"]+/gi;

function redactText(text: string): string {
  return text
    .replace(SECRET_TEXT_RE, (_m, bearer, sk, kv) => (bearer ? `${bearer}[redacted]` : sk ? '[redacted]' : `${kv}[redacted]`))
    .slice(0, 4000);
}

function redact(value: unknown, depth = 0): unknown {
  if (depth > 4) return '[depth]';
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => redact(v, depth + 1));
  if (value instanceof Error) {
    const out: Record<string, unknown> = { name: value.name, message: redactText(value.message) };
    if (value.stack) out.stack = redactText(value.stack);
    return out;
  }
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Map) return redact(Object.fromEntries([...value.entries()].slice(0, 50)), depth + 1);
  if (value instanceof Set) return redact([...value.values()].slice(0, 50), depth + 1);
  if (Buffer.isBuffer(value)) return `[Buffer ${value.length} bytes]`;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (SECRET_KEY_RE.test(k)) out[k] = '[redacted]';
    else out[k] = redact(v, depth + 1);
  }
  return out;
}

export function createLogger(filePath: string | null, level: string = 'info'): Logger {
  const min = LEVELS[level] ?? LEVELS.info;
  let fileOk = false;
  let failCount = 0;
  if (filePath) {
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fileOk = true;
    } catch {
      fileOk = false;
    }
  }
  function write(lvl: 'info' | 'warn' | 'error', msg: string, data?: unknown): void {
    if (LEVELS[lvl] < min) return;
    const rec: Record<string, unknown> = { ts: new Date().toISOString(), level: lvl, msg: redactText(String(msg)) };
    if (data !== undefined) rec.data = redact(data);
    let line: string;
    try {
      line = JSON.stringify(rec);
    } catch {
      line = JSON.stringify({ ts: rec.ts, level: lvl, msg: rec.msg, data: '[无法序列化]' });
    }
    if (lvl === 'error') console.error(line);
    else if (lvl === 'warn') console.warn(line);
    else console.log(line);
    if (filePath && fileOk) {
      try {
        fs.appendFileSync(filePath, `${line}\n`);
        failCount = 0;
      } catch {
        // 日志写失败不影响主流程，但连续失败后关掉文件写入并提示一次
        failCount += 1;
        if (failCount >= 3) {
          fileOk = false;
          console.error(JSON.stringify({ ts: new Date().toISOString(), level: 'error', msg: '日志文件写入连续失败，后续只输出到控制台', path: filePath }));
        }
      }
    }
  }
  return {
    info: (msg, data) => write('info', msg, data),
    warn: (msg, data) => write('warn', msg, data),
    error: (msg, data) => write('error', msg, data),
  };
}

export const silentLogger: Logger = { info() {}, warn() {}, error() {} };
