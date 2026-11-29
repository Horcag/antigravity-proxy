import { Readable } from 'node:stream';
import Fastify from 'fastify';
import { afterEach, expect, it, vi } from 'vitest';
import { installDashboardHooks } from '@/dashboard/request-journal';
import { ProxyService } from '@/modules/proxy-gateway/server/proxy.service';
import { observeAccountOutcome, observeAttemptStart } from '@/observability/request-context';
import { closeRequestHistory, configureRequestHistory, getRequestHistory } from '@/observability/request-history';

afterEach(() => {
  closeRequestHistory();
  vi.restoreAllMocks();
});

it.each([37, 0, undefined])('carries cached count %s from Gemini SSE to chat usage and the journal', async cached => {
  configureRequestHistory(':memory:');
  const server = Fastify();
  installDashboardHooks(server);
  const service = new ProxyService({} as never, {} as never);
  server.post('/v1/chat/completions', (_request, reply) => {
    reply.hijack();
    reply.raw.writeHead(200, { 'content-type': 'text/event-stream' });
    const frames = [
      { usageMetadata: { cachedContentTokenCount: cached } },
      { candidates: [{ content: { parts: [{ text: 'hello' }] }, finishReason: 'STOP' }] },
      { usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 1 } },
    ];
    const source = Readable.from(frames.map(response => Buffer.from('data: ' + JSON.stringify({ response }) + '\n\n')));
    service['createOpenAIProtocolStream'](source, 'example', 'chat-completions', { variant: 'chat', includeUsage: true })
      .subscribe({ next: chunk => reply.raw.write(chunk), complete: () => reply.raw.end(), error: err => reply.raw.destroy(err) });
  });
  try {
    const origin = await server.listen({ host: '127.0.0.1', port: 0 });
    const response = await fetch(origin + '/v1/chat/completions', { method: 'POST' });
    expect(response.status).toBe(200);
    const chunks = (await response.text()).split('\n').filter(line => line.startsWith('data: {')).map(line => JSON.parse(line.slice(6)));
    const usage = chunks.find(chunk => chunk.usage)?.usage;
    expect(usage?.prompt_tokens).toBe(100);
    expect(usage.prompt_tokens_details).toEqual(cached === undefined ? undefined : { cached_tokens: cached });
    expect(getRequestHistory().items[0].cache_tokens).toBe(cached ?? null);
  } finally { await server.close(); }
});

it.each([true, false])('times only the first nonempty chat text on the outgoing stream (text=%s)', async hasText => {
  configureRequestHistory(':memory:');
  const server = Fastify();
  installDashboardHooks(server);
  let now = 1000;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  server.post('/v1/chat/completions', (_request, reply) => {
    observeAttemptStart('example', 'model');
    observeAccountOutcome('example', 'model', 'success', 7);
    reply.hijack();
    reply.raw.writeHead(200, { 'content-type': 'text/event-stream' });
    reply.raw.write('data: {"choices":[{"delta":{"role":"assistant","content":""}}]}\n\n');
    reply.raw.write('data: {"choices":[{"delta":{"reasoning_content":"thinking"}}]}\n\n');
    if (hasText) {
      reply.raw.write('data: {"choices":[{"delta":{"content":"hi"}}]}\n');
      now += 81;
      reply.raw.write('\n');
      now += 99;
      reply.raw.write('data: {"choices":[{"delta":{"content":"!"}}]}\n\n');
    }
    reply.raw.end('data: [DONE]\n\n');
  });
  try {
    await server.inject({ method: 'POST', url: '/v1/chat/completions' });
    expect(getRequestHistory().items[0]).toMatchObject({ ttft_ms: hasText ? 81 : null, attempts: [{ ttft_ms: 7 }] });
  } finally { await server.close(); }
});
