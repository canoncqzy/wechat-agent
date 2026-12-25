/**
 * 联合搜索：复用 dsh-union-search（MIT，https://github.com/drscrewdriver/dsh-union-search）
 * 导出的免费引擎函数（AnySearch / 360 / Exa / Firecrawl / Keenable / Bing / DDG）。
 *
 * 设计参考 dsh-union-search：
 *  - 多引擎按顺序回退：任何引擎失败就换下一个；
 *  - 失败分类：auth/quota 会话级冷却，bot-wall 短冷却（60s），transient 同引擎重试一次，
 *    invalid-response 只回退不冷却；
 *  - 5 分钟结果缓存（LRU 50 条），防止免费引擎限流、省额度；
 *  - 结果文本包进 <untrusted-web-content> 边界，正文里同名标签会被剥离。
 */
import {
  searchAnysearch,
  searchBing,
  searchDdgHtml,
  searchExaMCP,
  searchFirecrawl,
  searchKeenableMCP,
  searchSo360,
} from 'dsh-union-search';
import { truncate } from './util.ts';

export interface SearchSource {
  title?: string;
  url?: string;
  snippet?: string;
  publishedAt?: string;
}

export interface EngineRunResult {
  sources?: SearchSource[];
}

export interface SearchEngine {
  id: string;
  run(query: string, count: number, apiKey: string, signal: AbortSignal): Promise<EngineRunResult>;
}

/** 引擎按「本机实测可用性」排序：AnySearch（可匿名）→ 360 → Exa → Firecrawl → Keenable → Bing → DDG。 */
export const SEARCH_ENGINES: SearchEngine[] = [
  { id: 'anysearch', run: (q, n, key, signal) => searchAnysearch(q, n, signal, key) as Promise<EngineRunResult> },
  { id: 'so360', run: (q, n, _key, signal) => searchSo360(q, n, { lang: 'zh' }, signal) as Promise<EngineRunResult> },
  { id: 'exa', run: (q, n, _key, signal) => searchExaMCP(q, n, signal) as Promise<EngineRunResult> },
  {
    id: 'firecrawl',
    run: (q, n, _key, signal) => searchFirecrawl(q, n, '', undefined, signal) as Promise<EngineRunResult>,
  },
  {
    id: 'keenable',
    run: (q, n, _key, signal) => searchKeenableMCP(q, n, undefined, signal) as Promise<EngineRunResult>,
  },
  { id: 'bing', run: (q, n, _key, signal) => searchBing(q, n, { lang: 'zh' }, signal) as Promise<EngineRunResult> },
  { id: 'ddg', run: (q, n, _key, signal) => searchDdgHtml(q, n, { lang: 'zh' }, signal) as Promise<EngineRunResult> },
];

export const DEFAULT_SEARCH_ENGINE_ORDER = SEARCH_ENGINES.map((e) => e.id);

export type SearchFailureClass = 'auth' | 'quota' | 'bot-wall' | 'transient' | 'invalid-response' | 'unknown';

/** 按错误文案粗分类（与 dsh-union-search 的 failure-classes 语义一致）。 */
export function classifySearchError(message: string): SearchFailureClass {
  const m = String(message ?? '');
  if (/captcha|anti-?bot|bot[- ]?wall|robot|challenge|人机验证|验证码/i.test(m)) return 'bot-wall';
  if (/401|403|unauthori[sz]ed|forbidden|authentication|invalid[ _-]?api[ _-]?key|api key.*(invalid|missing|required)|requires? .*key|not configured/i.test(m))
    return 'auth';
  if (/quota|credit|balance|额度|too many requests|rate[ _-]?limit|\b429\b|\b402\b|payment required|insufficient/i.test(m))
    return 'quota';
  if (/timeout|timed out|abort|ECONN|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|socket|network|fetch failed|HTTP 5\d\d|status 5\d\d/i.test(m))
    return 'transient';
  if (/parse|invalid json|unexpected|low-relevance|degraded|no results|empty|0 results|returned no/i.test(m))
    return 'invalid-response';
  return 'unknown';
}

const SESSION_COOLDOWN_MS = 30 * 60_000;
const BOT_WALL_COOLDOWN_MS = 60_000;
const CACHE_TTL_MS = 5 * 60_000;
const CACHE_MAX = 50;
const DEFAULT_TIMEOUT_MS = 20_000;

const cooldowns = new Map<string, number>();
const cache = new Map<string, { at: number; engine: string; sources: SearchSource[] }>();

/** 测试用：清空冷却与缓存。 */
export function resetSearchState(): void {
  cooldowns.clear();
  cache.clear();
}

/** 按配置的 id 顺序解析引擎（忽略不认识的 id、去重）。 */
export function resolveEngines(order: string[], all: SearchEngine[] = SEARCH_ENGINES): SearchEngine[] {
  const map = new Map(all.map((e) => [e.id, e]));
  const out: SearchEngine[] = [];
  const seen = new Set<string>();
  for (const raw of order) {
    const id = String(raw ?? '').trim().toLowerCase();
    if (!id || seen.has(id)) continue;
    const e = map.get(id);
    if (e) {
      out.push(e);
      seen.add(id);
    }
  }
  return out;
}

export interface UnionSearchOptions {
  engines?: SearchEngine[];
  preferred?: string;
  apiKey?: string;
  timeoutMs?: number;
  cacheTtlMs?: number;
  logger?: { warn(msg: string, data?: unknown): void };
  now?: () => number;
}

export interface UnionSearchResult {
  ok: boolean;
  engine?: string;
  sources?: SearchSource[];
  cached?: boolean;
  errors: Array<{ engine: string; class: SearchFailureClass | 'cooldown'; message: string }>;
}

export async function unionSearch(
  query: string,
  count: number,
  opts: UnionSearchOptions = {},
): Promise<UnionSearchResult> {
  const now = opts.now ?? Date.now;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const cacheTtlMs = opts.cacheTtlMs ?? CACHE_TTL_MS;
  const apiKey = opts.apiKey ?? '';
  let engines = opts.engines ?? SEARCH_ENGINES;
  if (opts.preferred) {
    const pref = opts.preferred.toLowerCase();
    engines = [...engines.filter((e) => e.id === pref), ...engines.filter((e) => e.id !== pref)];
  }
  const cacheKey = `${query}\u0000${count}`;
  if (cacheTtlMs > 0) {
    const hit = cache.get(cacheKey);
    if (hit && now() - hit.at < cacheTtlMs) {
      cache.delete(cacheKey);
      cache.set(cacheKey, hit);
      return { ok: true, engine: hit.engine, sources: hit.sources, cached: true, errors: [] };
    }
  }
  const errors: UnionSearchResult['errors'] = [];
  for (const engine of engines) {
    const until = cooldowns.get(engine.id) ?? 0;
    if (until > now()) {
      errors.push({ engine: engine.id, class: 'cooldown', message: '冷却中，跳过' });
      continue;
    }
    let tried = 0;
    for (;;) {
      tried++;
      try {
        const res = await engine.run(query, count, apiKey, AbortSignal.timeout(timeoutMs));
        const sources = Array.isArray(res?.sources)
          ? res.sources.filter((s) => s && typeof s.url === 'string' && s.url.trim())
          : [];
        if (sources.length === 0) throw new Error('engine returned 0 results');
        cooldowns.delete(engine.id);
        const top = sources.slice(0, count);
        if (cacheTtlMs > 0) {
          cache.set(cacheKey, { at: now(), engine: engine.id, sources: top });
          if (cache.size > CACHE_MAX) {
            const oldest = cache.keys().next().value;
            if (oldest !== undefined) cache.delete(oldest);
          }
        }
        return { ok: true, engine: engine.id, sources: top, errors };
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        const cls = classifySearchError(message);
        if (cls === 'transient' && tried === 1) continue; // 同引擎重试一次
        if (cls === 'auth' || cls === 'quota') cooldowns.set(engine.id, now() + SESSION_COOLDOWN_MS);
        else if (cls === 'bot-wall') cooldowns.set(engine.id, now() + BOT_WALL_COOLDOWN_MS);
        errors.push({ engine: engine.id, class: cls, message: message.slice(0, 200) });
        opts.logger?.warn('search engine failed', {
          engine: engine.id,
          class: cls,
          message: message.slice(0, 200),
        });
        break;
      }
    }
  }
  return { ok: false, errors };
}

const UNTRUSTED_OPEN = '<untrusted-web-content>';
const UNTRUSTED_CLOSE = '</untrusted-web-content>';

/** 去掉正文里自带的同名边界标签，防止提前闭合「不可信内容」边界。 */
export function stripUntrustedTags(text: string): string {
  return String(text ?? '').replace(/<\/?untrusted-web-content>/gi, '');
}

export function formatSearchResult(query: string, res: UnionSearchResult, maxChars: number): string {
  if (!res.ok || !res.sources || res.sources.length === 0) {
    const detail = res.errors
      .filter((e) => e.class !== 'cooldown')
      .slice(0, 4)
      .map((e) => `${e.engine}: ${e.message}`)
      .join('；');
    return `搜索失败：没有引擎可用（${detail || '无可用引擎'}）`;
  }
  const lines = res.sources.map((r, i) => {
    const title = stripUntrustedTags(String(r.title ?? '').trim());
    const url = stripUntrustedTags(String(r.url ?? '').trim());
    const snip = stripUntrustedTags(String(r.snippet ?? '').replace(/\s+/g, ' ').trim()).slice(0, 500);
    const date = r.publishedAt ? `\n   发布时间：${stripUntrustedTags(String(r.publishedAt))}` : '';
    return `${i + 1}. ${title}\n   ${url}\n   ${snip}${date}`;
  });
  const head = `搜索「${stripUntrustedTags(query)}」· 引擎 ${res.engine ?? '?'}${res.cached ? '（缓存）' : ''}`;
  const inner = `${head}\n${lines.join('\n')}`;
  const wrapper = UNTRUSTED_OPEN.length + UNTRUSTED_CLOSE.length + 2;
  const limit = Math.max(maxChars, wrapper + 10);
  const room = limit - wrapper - 45; // 给 truncate 的「...[已截断…]」提示留余量
  const body = room >= 50 ? truncate(inner, room) : inner.slice(0, Math.max(0, limit - wrapper));
  const out = `${UNTRUSTED_OPEN}\n${body}\n${UNTRUSTED_CLOSE}`;
  return out.length <= limit ? out : `${UNTRUSTED_OPEN}\n${inner.slice(0, Math.max(0, limit - wrapper))}\n${UNTRUSTED_CLOSE}`;
}
