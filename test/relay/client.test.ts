import { afterEach, describe, expect, it, vi } from 'vitest';
import { RelayClient } from '../../src/relay/client';

afterEach(() => vi.restoreAllMocks());

function client(requestHeaders: Record<string, string> = {}): RelayClient {
  return new RelayClient({
    baseUrl: 'https://relay.example.test/v1',
    apiKey: 'secret-key',
    requestHeaders,
    requestTimeoutMs: 100,
    streamIdleTimeoutMs: 100,
  });
}

describe('RelayClient', () => {
  it('counts Responses inputs once with protected bearer authentication and the complete supplied payload', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{"object":"response.input_tokens","input_tokens":42}'));
    const request = { model: 'model', input: [{ role: 'user' as const, content: [{ type: 'input_text' as const, text: 'hello' }] }],
      instructions: 'system', tools: [{ type: 'function' as const, name: 'lookup', strict: false }] };
    await expect(client({ Authorization: 'Bearer ignored', 'X-Tenant': 'work' }).countResponsesInputTokens(request)).resolves.toBe(42);
    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://relay.example.test/v1/responses/input_tokens');
    expect(init?.method).toBe('POST');
    expect(init?.redirect).toBe('error');
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer secret-key');
    expect(new Headers(init?.headers).get('x-tenant')).toBe('work');
    expect(JSON.parse(String(init?.body))).toEqual(request);
  });

  it.each(['null', '{}', '{"input_tokens":-1}', '{"input_tokens":1.5}', '{"input_tokens":"5"}', 'not json'])(
    'rejects invalid token-count responses without retrying: %s', async (body) => {
      const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(body));
      await expect(client().countResponsesInputTokens({ model: 'model', input: 'hello' })).rejects.toThrow('invalid input token count');
      expect(fetchMock).toHaveBeenCalledOnce();
    });

  it('does not retry failed token-count diagnostics', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('unavailable', { status: 503 }));
    await expect(client().countResponsesInputTokens({ model: 'model', input: 'hello' })).rejects.toThrow('503');
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('uses the base path, preserves allowed headers, and protects authentication headers', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ data: [] }), {
      headers: { 'content-type': 'application/json' },
    }));

    await client({
      'X-Tenant': 'team-a',
      Authorization: 'Bearer attacker',
      Cookie: 'session=attacker',
      'X-API-Key': 'attacker',
    }).listModels();

    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://relay.example.test/v1/models');
    const headers = new Headers(init?.headers);
    expect(headers.get('x-tenant')).toBe('team-a');
    expect(headers.get('authorization')).toBe('Bearer secret-key');
    expect(headers.get('cookie')).toBeNull();
    expect(headers.get('x-api-key')).toBeNull();
  });

  it('returns structured model endpoint diagnostics', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ data: [{ id: 'gpt-test' }] }), {
      headers: { 'content-type': 'application/json; charset=utf-8', 'x-request-id': 'req_models' },
    }));

    await expect(client().testModels()).resolves.toEqual({
      models: { data: [{ id: 'gpt-test' }] },
      diagnostic: { endpoint: '/models', status: 200, responseType: 'application/json; charset=utf-8', requestId: 'req_models' },
    });
  });

  it('tests Claude messages with x-api-key authentication and a bounded probe payload', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      id: 'msg_test', content: [{ type: 'text', text: 'OK' }],
    }), {
      headers: { 'content-type': 'application/json', 'x-request-id': 'req_claude' },
    }));

    await expect(client({ Authorization: 'Bearer attacker' }).testClaudeMessages('claude-test')).resolves.toEqual({
      endpoint: '/messages', status: 200, responseType: 'application/json', requestId: 'req_claude', stream: false,
      termination: 'message_stop',
    });

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://relay.example.test/v1/messages');
    expect(init?.method).toBe('POST');
    const headers = new Headers(init?.headers);
    expect(headers.get('x-api-key')).toBe('secret-key');
    expect(headers.get('authorization')).toBeNull();
    expect(headers.get('anthropic-version')).toBe('2023-06-01');
    expect(JSON.parse(String(init?.body))).toMatchObject({ model: 'claude-test', max_tokens: 1, stream: false });
  });

  it('rejects a failed Claude probe without treating it as a healthy endpoint', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ error: { message: 'bad key' } }), {
      status: 401,
      headers: { 'content-type': 'application/json', 'x-request-id': 'req_denied' },
    }));

    await expect(client().testClaudeMessages('claude-test')).rejects.toThrow('401');
  });

  it('strictly probes OpenAI streaming once without non-stream fallback', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      { headers: { 'content-type': 'text/event-stream', 'x-request-id': 'req_openai' } },
    ));
    await expect(client().testOpenAIChatCompletion('gpt-test', true)).resolves.toMatchObject({
      endpoint: '/chat/completions', stream: true, termination: '[DONE]', requestId: 'req_openai',
    });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toMatchObject({ model: 'gpt-test', max_tokens: 1, stream: true });
  });

  it.each(['content_filter', 'tool_calls', 'unknown'])('rejects a bounded Chat stream ending with %s', async finish_reason => {
    const frame = { choices: [{ delta: { content: 'O' }, finish_reason }] };
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(`data: ${JSON.stringify(frame)}\n\ndata: [DONE]\n\n`,
      { headers: { 'content-type': 'text/event-stream' } }));
    await expect(client().testOpenAIChatCompletion('tiny', true)).rejects.toThrow();
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('rejects an empty Chat probe containing only a transport sentinel', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } }));
    await expect(client().testOpenAIChatCompletion('tiny', true)).rejects.toThrow('without any text');
  });

  it.each([true, false])('accepts a bounded Chat length stop with a trailing sentinel=%s', async done => {
    const frame = { choices: [{ delta: {}, finish_reason: 'length' }] };
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(`data: ${JSON.stringify(frame)}\n\n${done ? 'data: [DONE]\n\n' : ''}`,
      { headers: { 'content-type': 'text/event-stream' } }));
    await expect(client().testOpenAIChatCompletion('tiny', true)).resolves.toMatchObject({ termination: done ? '[DONE]' : 'finish_reason' });
    expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toMatchObject({ max_tokens: 1, stream: true });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('strictly probes Claude streaming through message_stop', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response([
      'data: {"type":"message_start","message":{"id":"msg_1"}}',
      '',
      'data: {"type":"message_stop"}',
      '',
      '',
    ].join('\n'), { headers: { 'content-type': 'text/event-stream' } }));
    await expect(client().testClaudeMessages('claude-test', true)).resolves.toMatchObject({
      endpoint: '/messages', stream: true, termination: 'message_stop',
    });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('rejects a Claude terminal event without its terminating blank line', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('data: {"type":"message_stop"}\n', {
      headers: { 'content-type': 'text/event-stream' },
    }));
    await expect(client().testClaudeMessages('claude-test', true)).rejects.toThrow('terminal event');
  });

  it('rejects successful HTML and non-terminal streams as invalid protocol responses', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('<html>ok</html>', { headers: { 'content-type': 'text/html' } }))
      .mockResolvedValueOnce(new Response('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n', {
        headers: { 'content-type': 'text/event-stream' },
      }));
    await expect(client().testClaudeMessages('claude-test')).rejects.toThrow();
    await expect(client().testOpenAIChatCompletion('gpt-test', true)).rejects.toThrow('terminal event');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each(['O', ''])('accepts a one-token Chat probe stopped by length with content %j', async content => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      choices: [{ message: { role: 'assistant', content }, finish_reason: 'length' }],
    }), { headers: { 'content-type': 'application/json' } }));
    await expect(client().testOpenAIChatCompletion('tiny')).resolves.toMatchObject({ termination: 'finish_reason' });
    expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toMatchObject({ max_tokens: 1 });
  });

  it.each([{}, null, [], { status: 'completed' }, { output: [] }, { status: 'queued', output: [] },
    { status: 'completed', output: [{}] }])('rejects non-Responses or nonterminal JSON from the probe: %j', async payload => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify(payload), { headers: { 'content-type': 'application/json' } }));
    await expect(client().testOpenAIResponses('tiny')).rejects.toThrow();
  });

  it('accepts an explicitly incomplete Responses envelope with no output from a bounded probe', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ status: 'incomplete', output: [] }),
      { headers: { 'content-type': 'application/json' } }));
    await expect(client().testOpenAIResponses('tiny')).resolves.toMatchObject({ termination: 'incomplete' });
  });

  it('probes OpenAI Responses with a single bounded POST and reports completion', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      id: 'resp_1',
      output: [{ type: 'message', content: [{ type: 'output_text', text: 'OK' }] }],
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
    }), {
      headers: { 'content-type': 'application/json', 'x-request-id': 'req_resp' },
    }));

    await expect(client().testOpenAIResponses('gpt-test')).resolves.toMatchObject({
      endpoint: '/responses', status: 200, responseType: 'application/json', requestId: 'req_resp',
      stream: false, termination: 'completed',
    });

    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://relay.example.test/v1/responses');
    expect(init?.method).toBe('POST');
    const body = JSON.parse(String(init?.body));
    expect(body.model).toBe('gpt-test');
    expect(body.max_output_tokens).toBe(16);
    expect(body.stream).toBe(false);
    expect(body.store).toBe(false);
    expect(body.input).toEqual([{ role: 'user', content: 'OK' }]);
  });

  it('probes OpenAI Responses streaming through the completed event', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(
      'data: {"type":"response.created","response":{"id":"resp_1"}}\n\n' +
      'data: {"type":"response.completed","response":{"id":"resp_1"}}\n\n',
      { headers: { 'content-type': 'text/event-stream', 'x-request-id': 'req_resp_stream' } },
    ));

    await expect(client().testOpenAIResponses('gpt-test', true)).resolves.toMatchObject({
      endpoint: '/responses', stream: true, termination: 'completed', requestId: 'req_resp_stream',
    });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toMatchObject({ model: 'gpt-test', stream: true, max_output_tokens: 16 });
  });

  it('reports an incomplete Responses probe termination from truncation', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      id: 'resp_1',
      status: 'incomplete',
      output: [{ type: 'message', content: [{ type: 'output_text', text: 'truncated' }] }],
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
    }), {
      headers: { 'content-type': 'application/json', 'x-request-id': 'req_resp_trunc' },
    }));

    await expect(client().testOpenAIResponses('gpt-test')).resolves.toMatchObject({
      endpoint: '/responses', stream: false, termination: 'incomplete', requestId: 'req_resp_trunc',
    });

    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(
      'data: {"type":"response.created","response":{"id":"resp_1"}}\n\n' +
      'data: {"type":"response.incomplete","response":{"id":"resp_1"}}\n\n',
      { headers: { 'content-type': 'text/event-stream', 'x-request-id': 'req_resp_trunc_stream' } },
    ));

    await expect(client().testOpenAIResponses('gpt-test', true)).resolves.toMatchObject({
      endpoint: '/responses', stream: true, termination: 'incomplete', requestId: 'req_resp_trunc_stream',
    });
  });

  it('rejects an unsuccessful Responses probe without falling back', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      error: { message: 'model does not support responses' },
    }), {
      status: 404,
      headers: { 'content-type': 'application/json', 'x-request-id': 'req_missing' },
    }));

    await expect(client().testOpenAIResponses('gpt-test')).rejects.toThrow('404');
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(String(fetchMock.mock.calls[0][0])).toContain('/responses');
  });

  it('sanitizes and bounds successful response metadata', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ data: [] }), {
      headers: { 'content-type': `application/json${'x'.repeat(300)}`, 'x-request-id': `req${'y'.repeat(200)}` },
    }));
    const result = await client().testModels();
    expect(result.diagnostic.responseType.length).toBeLessThanOrEqual(200);
    expect(result.diagnostic.requestId?.length).toBeLessThanOrEqual(100);
  });

  it('rejects invalid model response catalogs before they reach the provider', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ data: {} }), {
      headers: { 'content-type': 'application/json' },
    }));

    await expect(client().listModels()).rejects.toThrow('invalid or excessive data array');
  });

  it('rejects null catalogs and entries without a usable model ID', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('null', { headers: { 'content-type': 'application/json' } }))
      .mockResolvedValueOnce(new Response('null', { headers: { 'content-type': 'application/json' } }));
    await expect(client().listModels()).rejects.toThrow('invalid or excessive data array');

    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: [{ id: '   ' }] }), { headers: { 'content-type': 'application/json' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: [{ id: '   ' }] }), { headers: { 'content-type': 'application/json' } }));
    await expect(client().listModels()).rejects.toThrow('invalid or excessive data array');
  });

  it('rejects catalogs that omit the required data array', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('{}', { headers: { 'content-type': 'application/json' } }))
      .mockResolvedValueOnce(new Response('{}', { headers: { 'content-type': 'application/json' } }));

    await expect(client().listModels()).rejects.toThrow('invalid or excessive data array');
  });
});

describe('documented request headers and token fields', () => {
  it('includes the Anthropic API version for native model discovery as well as messages', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ data: [] })));
    const native = new RelayClient({ baseUrl: 'https://api.anthropic.com/v1', apiKey: 'key', requestHeaders: {},
      authScheme: 'x-api-key', anthropicVersion: '2023-06-01', requestTimeoutMs: 100, streamIdleTimeoutMs: 100 });
    await native.listModels();
    const headers = new Headers(fetch.mock.calls[0][1]?.headers);
    expect(headers.get('x-api-key')).toBe('key');
    expect(headers.get('anthropic-version')).toBe('2023-06-01');
    expect(headers.get('authorization')).toBeNull();
  });
  it('tests a modern Chat model with its declared max_completion_tokens field', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      choices: [{ message: { content: 'OK' }, finish_reason: 'stop' }],
    })));
    await client().testOpenAIChatCompletion('o-series', false, undefined, 'max_completion_tokens');
    const body = JSON.parse(String(fetch.mock.calls[0][1]?.body));
    expect(body.max_completion_tokens).toBe(1);
    expect(body).not.toHaveProperty('max_tokens');
  });
});
