import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { loadConfig } from '../src/config.ts';
import { LlmClient, LlmFatalError } from '../src/llm.ts';

test('LlmClient: 请求 OpenAI 兼容接口并解析 tool_calls', async () => {
  let captured: any = {};
  const server = http.createServer((req, res) => {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => {
      captured = { url: req.url, auth: req.headers.authorization, body: JSON.parse(b) };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                content: '',
                tool_calls: [
                  { id: 'call_1', type: 'function', function: { name: 'web_search', arguments: '{"query":"天气"}' } },
                ],
              },
              finish_reason: 'tool_calls',
            },
          ],
          usage: { total_tokens: 10 },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as any).port;

  const cfg = loadConfig(
    { LLM_BASE_URL: `http://127.0.0.1:${port}/v1`, LLM_API_KEY: 'test-key', LLM_MODEL: 'mock-model' },
    '/tmp',
  );
  const llm = new LlmClient(cfg);
  const res = await llm.chat({
    messages: [{ role: 'user', content: '你好' }],
    tools: [{ type: 'function', function: { name: 'web_search', description: 'x', parameters: { type: 'object', properties: {} } } }],
  });
  server.close();

  assert.equal(captured.url, '/v1/chat/completions');
  assert.equal(captured.auth, 'Bearer test-key');
  assert.equal(captured.body.model, 'mock-model');
  assert.equal(captured.body.tool_choice, 'auto');
  assert.equal(captured.body.tools.length, 1);
  assert.equal(res.toolCalls.length, 1);
  assert.equal(res.toolCalls[0].name, 'web_search');
  assert.equal(res.toolCalls[0].arguments, '{"query":"天气"}');
  assert.equal(res.finishReason, 'tool_calls');
});

test('LlmClient: 401 抛 LlmFatalError', async () => {
  const server = http.createServer((_req, res) => {
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end('{"error":"bad key"}');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as any).port;
  const cfg = loadConfig(
    { LLM_BASE_URL: `http://127.0.0.1:${port}`, LLM_API_KEY: 'k', LLM_MODEL: 'm' },
    '/tmp',
  );
  const llm = new LlmClient(cfg);
  await assert.rejects(
    () => llm.chat({ messages: [{ role: 'user', content: 'hi' }] }),
    (e: unknown) => e instanceof LlmFatalError && String((e as Error).message).includes('鉴权失败'),
  );
  server.close();
});
