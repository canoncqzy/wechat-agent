// 搜索冒烟：用真实引擎跑一次 web_search 工具，打印耗时与结果前几行。
// 用法：node scripts/search-smoke.ts [query] [count]
import { loadConfig } from '../src/config.ts';
import { webSearchTool } from '../src/tools/search.ts';

const baseDir = new URL('..', import.meta.url).pathname;
try {
  process.loadEnvFile(`${baseDir}.env`);
} catch {
  // 没有 .env 时用默认配置
}
const cfg = loadConfig(process.env, baseDir);
const query = process.argv[2] ?? 'DeepSeek 最新模型';
const count = Number(process.argv[3] ?? 3);
const t0 = Date.now();
const out = await webSearchTool.execute(
  { cfg, logger: { warn: (m: string, d?: unknown) => console.error('[warn]', m, JSON.stringify(d)) } } as never,
  { query, count },
);
console.log(`耗时 ${Date.now() - t0}ms，长度 ${out.length}`);
console.log(out.slice(0, 1500));
