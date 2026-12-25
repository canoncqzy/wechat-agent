import type { Config } from './config.ts';
import type { Logger } from './log.ts';
import { sleep } from './util.ts';

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | Array<Record<string, unknown>> | null;
  tool_calls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }>;
  tool_call_id?: string;
  name?: string;
}

export interface ToolCall {
  id: string;
  name: string;
  arguments: string;
}

export interface ChatParams {
  messages: ChatMessage[];
  tools?: unknown[];
  timeoutMs?: number;
  temperature?: number;
  maxTokens?: number;
}

export interface ChatResult {
  content: string;
  toolCalls: ToolCall[];
  finishReason: string;
  usage?: Record<string, unknown>;
}

export class LlmFatalError extends Error {}

/** OpenAI 兼容的 chat/completions 客户端。 */
export class LlmClient {
  private cfg: Config;
  private log?: Logger;

  constructor(cfg: Config, log?: Logger) {
    this.cfg = cfg;
    this.log = log;
  }

  endpoint(): string {
    const base = (this.cfg.llmBaseUrl || '').trim().replace(/\/+$/, '');
    if (!base) throw new LlmFatalError('未配置 LLM_BASE_URL');
    if (/\/chat\/completions$/.test(base)) return base;
    return `${base}/chat/completions`;
  }

  async chat(p: ChatParams): Promise<ChatResult> {
    if (!this.cfg.llmApiKey) throw new LlmFatalError('未配置 LLM_API_KEY');
    if (!this.cfg.llmModel) throw new LlmFatalError('未配置 LLM_MODEL');
    const url = this.endpoint();
    const body: Record<string, unknown> = { model: this.cfg.llmModel, messages: p.messages };
    if (p.tools && p.tools.length) {
      body.tools = p.tools;
      body.tool_choice = 'auto';
    }
    if (p.temperature !== undefined) body.temperature = p.temperature;
    if (p.maxTokens !== undefined) body.max_tokens = p.maxTokens;

    const timeoutMs = p.timeoutMs ?? this.cfg.llmTimeoutSeconds * 1000;
    let lastErr: unknown;

    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${this.cfg.llmApiKey}`,
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(timeoutMs),
        });

        if (res.status === 401 || res.status === 403) {
          const t = await res.text().catch(() => '');
          this.log?.error('llm auth error', { status: res.status, body: t.slice(0, 500) });
          // 上游响应体可能含请求回显/账号信息，只写日志，不发到微信会话
          throw new LlmFatalError(`模型接口鉴权失败（HTTP ${res.status}），请检查 .env 里的 LLM_API_KEY / LLM_BASE_URL / LLM_MODEL。`);
        }
        if (res.status === 429 || res.status >= 500) {
          const t = await res.text().catch(() => '');
          this.log?.warn('llm retryable error', { status: res.status, body: t.slice(0, 500) });
          const err = new Error(`模型接口暂时不可用（HTTP ${res.status}）`);
          if (attempt === 0) {
            this.log?.warn('llm retryable status', { status: res.status, attempt });
            await sleep(1500);
            lastErr = err;
            continue;
          }
          throw err;
        }
        if (!res.ok) {
          const t = await res.text().catch(() => '');
          this.log?.error('llm http error', { status: res.status, body: t.slice(0, 500) });
          throw new LlmFatalError(`模型接口返回错误（HTTP ${res.status}），详情见服务端日志`);
        }

        const data = (await res.json()) as any;
        const choice = data?.choices?.[0];
        const msg = choice?.message ?? {};
        let content = '';
        if (typeof msg.content === 'string') content = msg.content;
        else if (Array.isArray(msg.content)) {
          content = msg.content.map((c: any) => (typeof c === 'string' ? c : String(c?.text ?? ''))).join('');
        }
        const toolCalls: ToolCall[] = Array.isArray(msg.tool_calls)
          ? msg.tool_calls.map((tc: any) => ({
              id: String(tc?.id ?? ''),
              name: String(tc?.function?.name ?? ''),
              arguments:
                typeof tc?.function?.arguments === 'string'
                  ? tc.function.arguments
                  : JSON.stringify(tc?.function?.arguments ?? {}),
            }))
          : [];

        return {
          content,
          toolCalls,
          finishReason: String(choice?.finish_reason ?? ''),
          usage: data?.usage,
        };
      } catch (e) {
        if (e instanceof LlmFatalError) throw e;
        lastErr = e;
        if (attempt === 0) {
          this.log?.warn('llm call failed, retry', { err: String(e) });
          await sleep(1000);
          continue;
        }
        throw e;
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  }
}
