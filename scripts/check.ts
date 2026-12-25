#!/usr/bin/env node
/**
 * 上线前自检：node scripts/check.ts
 * 依次检查：.env 必填项 → wx daemon → 微信账号登录态 → 模型接口 → 搜索接口。
 * 任何一项失败退出码为 1。
 */
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { loadConfig } from '../src/config.ts';
import { LlmClient } from '../src/llm.ts';
import { webSearchTool } from '../src/tools/search.ts';

const baseDir = path.resolve(import.meta.dirname, '..');
const envFile = path.join(baseDir, '.env');
try {
  process.loadEnvFile(envFile);
} catch {
  console.log(`⚠ 未找到 ${envFile}（可复制 .env.example 后填写）`);
}

const cfg = loadConfig(process.env, baseDir);
const results: Array<{ name: string; ok: boolean; detail: string }> = [];
const record = (name: string, ok: boolean, detail: string) => {
  results.push({ name, ok, detail });
  console.log(`${ok ? '✔' : '✘'} ${name}：${detail}`);
};

// 1. .env 配置
const missing: string[] = [];
if (!cfg.llmBaseUrl) missing.push('LLM_BASE_URL');
if (!cfg.llmApiKey) missing.push('LLM_API_KEY');
if (!cfg.llmModel) missing.push('LLM_MODEL');
if (!cfg.ownerWxid) missing.push('OWNER_WXID');
if (cfg.allowedGroups.length === 0) missing.push('ALLOWED_GROUPS');
record(
  '.env 配置',
  missing.length === 0,
  missing.length ? `缺少 ${missing.join(', ')}` : `模型 ${cfg.llmModel}；群 ${cfg.allowedGroups.join(',')}`,
);

// 2. wx daemon health
try {
  const res = await fetch(`${cfg.wxApiBase}/health`, { signal: AbortSignal.timeout(5000) });
  const body = await res.text();
  record('wx daemon', res.ok, `${cfg.wxApiBase} → HTTP ${res.status} ${body.slice(0, 100)}`);
} catch (e) {
  record(
    'wx daemon',
    false,
    `连不上 ${cfg.wxApiBase}：${(e as Error).message}（看 systemctl --user status agent-wechat-native.service）`,
  );
}

// 3. 微信账号登录态
try {
  const r = spawnSync(cfg.wxBin, ['--json', 'accounts', 'list'], { encoding: 'utf8', timeout: 20000 });
  if (r.error) throw new Error(`执行 ${cfg.wxBin} 失败：${r.error.message}`);
  if (r.status !== 0) throw new Error(`${cfg.wxBin} 退出码 ${r.status}：${(r.stderr || '').slice(0, 200)}`);
  const data = JSON.parse(r.stdout || '{}');
  const items: any[] = data.items ?? [];
  const acc = items.find((a) => a.id === cfg.wxAccount) ?? (items.length === 1 ? items[0] : undefined);
  if (!acc) {
    record(
      '微信账号',
      false,
      `没找到账号 ${cfg.wxAccount}（现有：${items.map((a) => a.alias ?? a.id).join(', ') || '无'}）`,
    );
  } else {
    record(
      '微信账号',
      acc.authenticated === true && acc.connection === 'online',
      `${acc.alias ?? acc.id} authenticated=${acc.authenticated} connection=${acc.connection}`,
    );
  }
} catch (e) {
  record('微信账号', false, `读取账号状态失败：${(e as Error).message}`);
}

// 4. 模型接口
if (cfg.llmBaseUrl && cfg.llmApiKey && cfg.llmModel) {
  try {
    const llm = new LlmClient(cfg);
    const r = await llm.chat({
      messages: [
        { role: 'system', content: '你是连通性自检助手。' },
        { role: 'user', content: '只回复：OK' },
      ],
      maxTokens: 20,
      timeoutMs: 60000,
    });
    record(
      '模型接口',
      r.content.trim().length > 0,
      `回复「${r.content.trim().slice(0, 80)}」，finish=${r.finishReason}`,
    );
  } catch (e) {
    record('模型接口', false, (e as Error).message.slice(0, 300));
  }
} else {
  record('模型接口', false, '未配置，跳过');
}

// 5. 搜索接口（联合搜索：免 key 引擎也会尝试）
try {
  const out = await webSearchTool.execute({ cfg } as any, { query: 'DeepSeek', count: 3 });
  const ok = !out.startsWith('搜索失败');
  record('搜索接口', ok, out.replace(/\s+/g, ' ').slice(0, 220));
} catch (e) {
  record('搜索接口', false, (e as Error).message);
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} 项通过。`);
if (failed.length === 0) console.log('全部通过。可以执行：systemctl --user enable --now wechat-agent.service');
process.exit(failed.length === 0 ? 0 : 1);
