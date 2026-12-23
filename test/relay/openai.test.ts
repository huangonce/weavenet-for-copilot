import { afterEach, describe, expect, it, vi } from 'vitest';
import { processOpenAIFullResponse, processOpenAIStream, streamOpenAIChatCompletion } from '../../src/relay/openai';
import type { ChatRequest, StreamCallbacks, ToolCall } from '../../src/relay/types';
import { processOpenAISseLine } from '../support/sse';

afterEach(() => vi.restoreAllMocks());

function callbacks() {
  return {
    onContent: vi.fn(),
    onReasoning: vi.fn(),
    onToolCall: vi.fn(),
    onRefusal: vi.fn(),
    onOpenAIFinishReason: vi.fn(),
    onProcessingStarted: vi.fn(),
    onOpenAIUsage: vi.fn(),
  } satisfies StreamCallbacks;
}

function toolBudgetHarness() {
  const cb = callbacks();
  const state: Parameters<typeof processOpenAISseLine>[3] = { responseParts: 0, started: false, sawFinishReason: false };
  const pending = new Map<number, ToolCall>();
  return {
    cb, state, pending,
    delta: (value: unknown) => processOpenAISseLine(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [value] } }] })}`, pending, cb, state),
    finish: () => processOpenAISseLine('data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}', pending, cb, state),
    expectExactBytes: () => {
      const actual = [...pending.values()].reduce((sum, call) => sum + Buffer.byteLength(call.id, 'utf8')
        + Buffer.byteLength(call.function.name, 'utf8') + Buffer.byteLength(call.function.arguments, 'utf8'), 0);
      expect(state.pendingToolBytes).toBe(actual);
      for (const [index, call] of pending) {
        expect(state.pendingTools?.get(index)?.argumentEnd).toBe(call.function.arguments.charCodeAt(call.function.arguments.length - 1));
      }
    },
  };
}

function completedStreamResponse(headers?: HeadersInit): Response {
  const responseHeaders = new Headers(headers);
  responseHeaders.set('content-type', 'text/event-stream');
  return new Response([
    'data: {"choices":[{"delta":{"content":"ok"}}]}',
    '',
    'data: [DONE]',
    '',
  ].join('\n') + '\n', { headers: responseHeaders });
}

describe('OpenAI response parsing', () => {
  it('accepts data without a space and reports reasoning, usage, and terminal finish', () => {
    const cb = callbacks();
    const state = { responseParts: 0, started: false, sawFinishReason: false };
    const tools = new Map<number, ToolCall>();
    processOpenAISseLine(
      'data:{"choices":[{"delta":{"reasoning_content":"think","content":"answer"},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":2}}',
      tools,
      cb,
      state,
    );
    expect(processOpenAISseLine('data:[DONE]', tools, cb, state)).toBe(true);
    expect(cb.onReasoning).toHaveBeenCalledWith('think');
    expect(cb.onContent).toHaveBeenCalledWith('answer');
    expect(cb.onOpenAIUsage).toHaveBeenCalledOnce();
    expect(cb.onProcessingStarted).toHaveBeenCalledWith('OpenAI');
    expect(cb.onOpenAIFinishReason).toHaveBeenCalledWith('stop');
  });

  it.each(['{"limit":[1e999]}', JSON.stringify('{"limit":[-1e999]}')])('rejects a numeric overflow before releasing the batch %#', args => {
    const { cb, pending, state, delta } = toolBudgetHarness();
    delta({ index: 0, id: 'good', function: { name: 'search', arguments: '{}' } });
    const call = `{"index":1,"id":"bad","function":{"name":"search","arguments":${args}}}`;
    const line = `data: {"choices":[{"delta":{"tool_calls":[${call}]},"finish_reason":"tool_calls"}]}`;
    expect(() => processOpenAISseLine(line, pending, cb, state)).toThrow('invalid tool call arguments');
    expect(cb.onToolCall).not.toHaveBeenCalled();
  });

  it('assembles incremental tool arguments', () => {
    const cb = callbacks();
    const state = { responseParts: 0, started: false, sawFinishReason: false };
    const tools = new Map<number, ToolCall>();
    processOpenAISseLine(
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"search","arguments":"{\\"q\\":"}}]}}]}',
      tools,
      cb,
      state,
    );
    processOpenAISseLine(
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"docs\\"}"}}]},"finish_reason":"tool_calls"}]}',
      tools,
      cb,
      state,
    );
    expect(cb.onToolCall).toHaveBeenCalledWith(expect.objectContaining({
      id: 'call_1',
      function: { name: 'search', arguments: '{"q":"docs"}' },
    }));
  });

  it.each([
    { label: 'explicit tool ID', choiceIndex: 0, callId: 'other' },
    { label: 'choice index', choiceIndex: 1, callId: undefined },
    { label: 'invalid choice index', choiceIndex: -1, callId: undefined },
  ])('withholds the whole batch on a conflicting $label', async ({ choiceIndex, callId }) => {
    const cb = callbacks();
    const chunks = [
      { choices: [{ index: 0, delta: { tool_calls: [
        { index: 0, id: 'call_0', function: { name: 'read', arguments: '{"q":' } },
        { index: 1, id: 'call_1', function: { name: 'lookup', arguments: '{}' } },
      ] } }] },
      { choices: [{ index: choiceIndex, delta: { tool_calls: [
        { index: 0, id: callId, function: { arguments: '"second"}' } },
      ] }, finish_reason: 'tool_calls' }] },
    ];
    const stream = chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n';
    await expect(processOpenAIStream(new Response(stream), cb, 1000)).rejects.toThrow(/index|identity/);
    expect(cb.onToolCall).not.toHaveBeenCalled();
  });

  it('accepts a late tool ID, repeated identical IDs and a relay without IDs', () => {
    const harness = toolBudgetHarness();
    harness.delta({ index: 0, function: { name: 'read', arguments: '{"q":' } });
    harness.delta({ index: 0, id: 'real', function: { arguments: '"yes"' } });
    harness.delta({ index: 0, id: 'real', function: { arguments: '}' } });
    harness.delta({ index: 1, function: { name: 'lookup', arguments: '{}' } });
    harness.expectExactBytes();
    harness.finish();
    expect(harness.cb.onToolCall.mock.calls.map(([call]) => call.id)).toEqual(['real', 'call_1']);
    expect(harness.state.pendingTools?.size).toBe(0);
  });

  it('locks a late ID even when it matches the original placeholder', () => {
    const harness = toolBudgetHarness();
    harness.delta({ index: 0, function: { name: 'lookup', arguments: '{"q":' } });
    harness.delta({ index: 0, id: 'call_0' });
    expect(() => harness.delta({ index: 0, id: 'changed', function: { arguments: '1}' } })).toThrow('tool call identity');
    expect(harness.pending.get(0)?.function.arguments).toBe('{"q":');
    harness.expectExactBytes();
    expect(harness.cb.onToolCall).not.toHaveBeenCalled();
  });

  it.each([false, true])('checks collisions after placeholder resolution, late ID supplied=%s', async resolved => {
    const cb = callbacks();
    const calls = [
      { index: 0, function: { name: 'read', arguments: '{}' } },
      { index: 1, id: 'call_0', function: { name: 'search', arguments: '{}' } },
    ];
    const frames = [{ choices: [{ delta: { tool_calls: calls } }] },
      { choices: [{ delta: { tool_calls: resolved ? [{ index: 0, id: 'real' }] : [] } }] }];
    const body = frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('') + 'data: [DONE]\n\n';
    const result = processOpenAIStream(new Response(body), cb, 1_000);
    if (resolved) {
      await expect(result).resolves.toMatchObject({ toolCalls: 2, responseParts: 2 });
      expect(cb.onToolCall.mock.calls.map(([call]) => call.id)).toEqual(['real', 'call_0']);
    } else {
      await expect(result).rejects.toThrow('duplicate tool call IDs');
      expect(cb.onToolCall).not.toHaveBeenCalled();
    }
  });

  it.each(['event: error\ndata: {}', 'data: {"error":""}'])('rejects a late relay error before delivering tools: %s', async error => {
    const cb = callbacks();
    const call = { index: 0, id: 'call', function: { name: 'lookup', arguments: '{}' } };
    const frame = { choices: [{ delta: { tool_calls: [call] }, finish_reason: 'tool_calls' }] };
    const response = new Response(`data: ${JSON.stringify(frame)}\n\n${error}\n\ndata: [DONE]\n\n`);
    await expect(processOpenAIStream(response, cb, 1_000)).rejects.toMatchObject({ name: 'RelayStreamError' });
    expect(cb.onToolCall).not.toHaveBeenCalled();
  });

  it.each([{ type: 'custom' }, { function: { name: ['read'] } }, { function: 'invalid' }])(
    'rejects malformed tool metadata before committing a pending fragment: %j', change => {
      const harness = toolBudgetHarness();
      harness.delta({ index: 0, function: { name: 'search', arguments: '{}' } });
      expect(() => harness.delta({ index: 0, id: 'other', ...change })).toThrow('tool call');
      expect(harness.pending.get(0)).toMatchObject({ id: 'call_0', function: { name: 'search', arguments: '{}' } });
      harness.expectExactBytes();
      expect(harness.cb.onToolCall).not.toHaveBeenCalled();
    });

  it('uses the latest complete tool name and serializes object arguments', () => {
    const cb = callbacks();
    const state = { responseParts: 0, started: false, sawFinishReason: false };
    const tools = new Map<number, ToolCall>();
    processOpenAISseLine(
      'data: {"choices":[{"delta":{"tool_calls":[{"index":1,"id":"call_2","function":{"name":"search","arguments":{"q":"docs"}}},{"index":0,"id":"call_1","function":{"name":"read","arguments":"{\\"path\\":"}}]}}]}',
      tools,
      cb,
      state,
    );
    processOpenAISseLine(
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"read","arguments":"\\"README.md\\"}"}},{"index":1,"function":{"name":"search"}}]},"finish_reason":"tool_calls"}]}',
      tools,
      cb,
      state,
    );
    expect(cb.onToolCall.mock.calls.map(([call]) => call)).toEqual([
      expect.objectContaining({ id: 'call_1', function: { name: 'read', arguments: '{"path":"README.md"}' } }),
      expect.objectContaining({ id: 'call_2', function: { name: 'search', arguments: '{"q":"docs"}' } }),
    ]);
  });

  it.each([
    ['{"a":', '{"a":1}', '}'],
    ['{"a":', '{"a":', '{"a":1}', '}}'],
    ['{"items":[', '{"x":1}', ',', '{"x":1}', ']}'],
  ])('appends nested and repeated object fragments without guessing snapshots: %j', (...fragments) => {
    const harness = toolBudgetHarness();
    fragments.forEach((fragment, index) => {
      harness.delta({ index: 0, ...(index === 0 ? { id: 'call_nested' } : {}),
        function: { ...(index === 0 ? { name: 'nested' } : {}), arguments: fragment } });
      harness.expectExactBytes();
    });
    harness.finish();
    expect(harness.cb.onToolCall).toHaveBeenCalledOnce();
    const call = harness.cb.onToolCall.mock.calls[0][0];
    expect(call.function.arguments).toBe(fragments.join(''));
    expect(JSON.parse(call.function.arguments)).toEqual(JSON.parse(fragments.join('')));
  });

  it('does not discard identical fragments before tool arguments form complete JSON', () => {
    const cb = callbacks();
    const state = { responseParts: 0, started: false, sawFinishReason: false };
    const tools = new Map<number, ToolCall>();
    processOpenAISseLine(
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"echo","arguments":"{\\"value\\":\\"a"}}]}}]}',
      tools,
      cb,
      state,
    );
    processOpenAISseLine(
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"a"}}]}}]}',
      tools,
      cb,
      state,
    );
    processOpenAISseLine(
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"a\\"}"}}]},"finish_reason":"tool_calls"}]}',
      tools,
      cb,
      state,
    );
    expect(cb.onToolCall).toHaveBeenCalledWith(expect.objectContaining({
      function: { name: 'echo', arguments: '{"value":"aaa"}' },
    }));
  });

  it('keeps incremental tool byte accounting equal to the complete UTF-8 payload after every update', () => {
    const harness = toolBudgetHarness();
    const events = [
      { index: 7, function: { name: 'read_', arguments: '{"path":"\ud83d' } },
      { index: 3, function: { name: 'alpha', arguments: '{"n":"a longer value"}' } },
      { index: 7, id: 'call_😀', function: { name: 'file', arguments: '' } },
      { index: 7, function: { name: 'read_file', arguments: '\ude00' } },
      { index: 7, function: { arguments: '"}' } },
      { index: 7, function: { arguments: '{"path":"😀"}' } },
      { index: 7, function: { arguments: '{"path":' } },
      { index: 3, id: 's', function: { name: 'alpha_long', arguments: { n: 1 } } },
      { index: 3, function: { name: 'al', arguments: '' } },
      { index: 7, function: { arguments: {} } },
      { index: 7, function: { arguments: '\udc00' } },
      { index: 7, function: { arguments: { path: 'done' } } },
      { index: 11, id: 'snapshot', function: { name: 'echo', arguments: '{"emoji":"\ud83d' } },
      { index: 11, function: { arguments: '\ude00"}' } },
    ];
    for (const event of events) {
      harness.delta(event);
      harness.expectExactBytes();
    }
    expect(harness.pending.get(3)).toMatchObject({ id: 's', function: { name: 'alpha_long', arguments: '{"n":1}' } });
    expect(harness.pending.get(7)?.function.arguments).toBe('{"path":"done"}');
    expect(harness.pending.get(11)?.function.arguments).toBe('{"emoji":"😀"}');
    expect(harness.cb.onToolCall).not.toHaveBeenCalled();
  });

  it('clears byte and argument-tail state and rejects tool index reuse after the finish reason', () => {
    const harness = toolBudgetHarness();
    harness.delta({ index: 0, id: 'old', function: { name: 'echo', arguments: '{"x":"😀"}' } });
    harness.finish();
    expect(harness.pending.size).toBe(0);
    expect(harness.state.pendingToolBytes).toBe(0);
    expect(harness.state.pendingTools?.size).toBe(0);

    expect(() => harness.delta({ index: 0, id: 'new', function: { name: 'echo', arguments: '{}' } }))
      .toThrow('after the choice finished');
    expect(harness.cb.onToolCall.mock.calls.map(([call]) => call.id)).toEqual(['old']);
    expect(harness.pending.size).toBe(0);
    expect(harness.state.pendingToolBytes).toBe(0);
    expect(harness.state.pendingTools?.size).toBe(0);
  });

  it('accepts exactly 4 MiB across split surrogate deltas and rejects the next byte without changing pending state', () => {
    const harness = toolBudgetHarness();
    const limit = 4 * 1024 * 1024;
    harness.delta({ index: 0, id: 'i', function: { name: 'f', arguments: '{"x":"' } });
    // Two ASCII identity bytes + eight JSON framing bytes + four emoji bytes.
    let remaining = limit - 14;
    while (remaining > 0) {
      const size = Math.min(remaining, 512 * 1024);
      harness.delta({ index: 0, function: { arguments: 'a'.repeat(size) } });
      remaining -= size;
    }
    harness.delta({ index: 0, function: { arguments: '\ud83d' } });
    expect(harness.state.pendingToolBytes).toBe(limit - 3);
    harness.delta({ index: 0, function: { arguments: '' } });
    expect(harness.state.pendingToolBytes).toBe(limit - 3);
    harness.delta({ index: 0, function: { arguments: '\ude00' } });
    expect(harness.state.pendingToolBytes).toBe(limit - 2);
    harness.delta({ index: 0, function: { arguments: '"}' } });
    harness.expectExactBytes();
    expect(harness.state.pendingToolBytes).toBe(limit);

    const accepted = harness.pending.get(0);
    expect(() => harness.delta({ index: 0, function: { arguments: ' ' } })).toThrow('local 4194304-byte buffer limit');
    expect(() => harness.delta({ index: 0, id: 'changed', function: { arguments: ' ' } })).toThrow('tool call identity');
    expect(harness.pending.get(0)).toBe(accepted);
    harness.expectExactBytes();
    expect(harness.cb.onToolCall).not.toHaveBeenCalled();
    harness.finish();
    expect(harness.cb.onToolCall).toHaveBeenCalledOnce();
    expect(harness.state.pendingToolBytes).toBe(0);
    expect(harness.state.pendingTools?.size).toBe(0);
  });

  it('keeps UTF-8 accounting bounded across a long append-only argument sequence', () => {
    const harness = toolBudgetHarness();
    harness.delta({ index: 0, id: 'call', function: { name: 'echo', arguments: '{"value":"' } });
    for (let index = 0; index < 256; index++) harness.delta({ index: 0, function: { arguments: '字😀' } });
    harness.delta({ index: 0, function: { arguments: '"}' } });
    harness.expectExactBytes();
    harness.finish();
    expect(harness.cb.onToolCall).toHaveBeenCalledOnce();
    expect(harness.cb.onToolCall).toHaveBeenCalledWith(expect.objectContaining({
      function: { name: 'echo', arguments: JSON.stringify({ value: '字😀'.repeat(256) }) },
    }));
  });

  it('assembles a 1 MiB argument in 128-character fragments without changing any bytes', () => {
    const harness = toolBudgetHarness();
    const value = JSON.stringify({ content: 'x'.repeat(1024 * 1024) });
    harness.delta({ index: 0, id: 'call', function: { name: 'write_file' } });
    for (let offset = 0; offset < value.length; offset += 128) {
      harness.delta({ index: 0, function: { arguments: value.slice(offset, offset + 128) } });
    }
    harness.expectExactBytes();
    harness.finish();
    expect(harness.cb.onToolCall).toHaveBeenCalledExactlyOnceWith({
      id: 'call', type: 'function', function: { name: 'write_file', arguments: value },
    });
  });

  it('does not silently accept repeated non-additive complete JSON snapshots', () => {
    const harness = toolBudgetHarness();
    harness.delta({ index: 0, id: 'call', function: { name: 'echo', arguments: '{"value":1}' } });
    harness.delta({ index: 0, function: { arguments: '{"value":1}' } });
    harness.expectExactBytes();
    expect(() => harness.finish()).toThrow('invalid tool call arguments');
    expect(harness.cb.onToolCall).not.toHaveBeenCalled();
  });

  it('combines truly fragmented tool names without duplicating full snapshots', () => {
    const cb = callbacks();
    const state = { responseParts: 0, started: false, sawFinishReason: false };
    const tools = new Map<number, ToolCall>();
    processOpenAISseLine('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"get_"}}]}}]}', tools, cb, state);
    processOpenAISseLine('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"weather"}}]},"finish_reason":"tool_calls"}]}', tools, cb, state);
    expect(cb.onToolCall).toHaveBeenCalledWith(expect.objectContaining({
      function: { name: 'get_weather', arguments: '' },
    }));
  });

  it('parses a complete non-stream response', async () => {
    const cb = callbacks();
    await processOpenAIFullResponse(new Response(JSON.stringify({
      choices: [{ message: { content: 'complete', reasoning_content: 'reason' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 2, completion_tokens: 3 },
    })), cb);
    expect(cb.onContent).toHaveBeenCalledWith('complete');
    expect(cb.onReasoning).toHaveBeenCalledWith('reason');
  });

  it.each([null, { type: 'custom' }, { function: null }, { function: { name: 'lookup', arguments: 12 } }])(
    'rejects the whole non-stream batch for malformed tool data: %j', async invalid => {
      const cb = callbacks();
      const call = { id: 'one', type: 'function', function: { name: 'lookup', arguments: '{}' } };
      const second = invalid === null ? null : { ...call, id: 'two', ...invalid };
      const body = { choices: [{ message: { tool_calls: [call, second] }, finish_reason: 'tool_calls' }] };
      await expect(processOpenAIFullResponse(new Response(JSON.stringify(body)), cb)).rejects.toMatchObject({ name: 'RelayStreamError' });
      expect(cb.onToolCall).not.toHaveBeenCalled();
    });

  it('reports refusal before rejecting a content-filtered response', async () => {
    const cb = callbacks();
    await expect(processOpenAIFullResponse(new Response(JSON.stringify({
      choices: [{ message: { refusal: 'cannot comply' }, finish_reason: 'content_filter' }],
    })), cb)).rejects.toThrow('blocked by content filtering');
    expect(cb.onRefusal).toHaveBeenCalledWith('cannot comply');
    expect(cb.onOpenAIFinishReason).toHaveBeenCalledWith('content_filter');
  });

  it('records a streamed length finish reason for the request-level validator', () => {
    const cb = callbacks();
    const state = { responseParts: 0, started: false, sawFinishReason: false };
    processOpenAISseLine(
      'data: {"choices":[{"delta":{"refusal":"blocked"},"finish_reason":"length"}]}',
      new Map(), cb, state,
    );
    expect(cb.onRefusal).toHaveBeenCalledWith('blocked');
    expect(cb.onOpenAIFinishReason).toHaveBeenCalledWith('length');
  });

  it('rejects token-limit truncation after preserving partial streamed output', async () => {
    const cb = callbacks();
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response([
      'data: {"choices":[{"delta":{"content":"partial"},"finish_reason":"length"}]}',
      '',
      'data: [DONE]',
      '',
    ].join('\n') + '\n', { headers: { 'content-type': 'text/event-stream' } }));

    await expect(streamOpenAIChatCompletion({
      baseUrl: 'https://relay.example.test/v1', headers: {}, requestTimeoutMs: 100, streamIdleTimeoutMs: 100,
    }, { model: 'gpt-test', messages: [], stream: true }, cb)).rejects.toThrow('output token limit');
    expect(cb.onContent).toHaveBeenCalledWith('partial');
  });

  it.each(['\n', '\r\n', '\r'])('parses folded SSE data using %j line endings', async (newline) => {
    const cb = callbacks();
    const response = new Response([
      'event: message',
      'id: evt_1',
      'data: {"choices":[',
      'data: {"delta":{"content":"joined"},"finish_reason":"stop"}]}',
      '',
      'data: [DONE]',
      '',
    ].join(newline) + newline, { headers: { 'content-type': 'text/event-stream' } });

    await expect(processOpenAIStream(response, cb, 1_000)).resolves.toMatchObject({
      terminal: true,
      finishReason: 'stop',
    });
    expect(cb.onContent).toHaveBeenCalledWith('joined');
  });

  it('does not publish a pending tool call when the stream ends before a terminal signal', async () => {
    const cb = callbacks();
    const response = new Response(
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"search","arguments":"{\\"q\\":"}}]}}]}\n\n',
      { headers: { 'content-type': 'text/event-stream' } },
    );

    await expect(processOpenAIStream(response, cb, 1_000)).resolves.toMatchObject({
      terminal: false,
      toolCalls: 0,
    });
    expect(cb.onToolCall).not.toHaveBeenCalled();
  });

  it('validates every completed tool call before publishing any of them', async () => {
    const cb = callbacks();
    const toolChunk = JSON.stringify({
      choices: [{
        delta: {
          tool_calls: [
            { index: 0, id: 'call_1', function: { name: 'valid', arguments: '{}' } },
            { index: 1, id: 'call_2', function: { name: 'broken', arguments: '{' } },
          ],
        },
      }],
    });
    const response = new Response([
      `data: ${toolChunk}`,
      '',
      'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}',
      '',
    ].join('\n') + '\n', { headers: { 'content-type': 'text/event-stream' } });

    await expect(processOpenAIStream(response, cb, 1_000)).rejects.toThrow('invalid tool call arguments');
    expect(cb.onToolCall).not.toHaveBeenCalled();
  });

  it('treats a terminal-only stream as completed upstream processing', async () => {
    const response = new Response('data:[DONE]\r\n\r\n', {
      headers: { 'content-type': 'text/event-stream' },
    });
    await expect(processOpenAIStream(response, callbacks(), 1_000)).resolves.toMatchObject({
      terminal: true,
      started: false,
      responseParts: 0,
    });
  });

  it('preserves Unicode split across stream chunks and cancels after the terminal event', async () => {
    const encoded = new TextEncoder().encode('data: {"choices":[{"delta":{"content":"你好"}}]}\n\ndata: [DONE]\n\n');
    const split = encoded.findIndex((value, index) => index > 10 && value >= 0x80);
    const cancel = vi.fn().mockResolvedValue(undefined);
    let readIndex = 0;
    const chunks = [encoded.slice(0, split + 1), encoded.slice(split + 1)];
    const reader = {
      read: vi.fn(async () => readIndex < chunks.length
        ? { value: chunks[readIndex++], done: false }
        : { value: undefined, done: true }),
      cancel,
      releaseLock: vi.fn(),
    } as unknown as ReadableStreamDefaultReader<Uint8Array>;
    const response = { body: { getReader: () => reader } } as unknown as Response;
    const cb = callbacks();

    await expect(processOpenAIStream(response, cb, 1_000)).resolves.toMatchObject({ terminal: true });
    expect(cb.onContent).toHaveBeenCalledWith('你好');
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('rejects malformed complete JSON', async () => {
    await expect(processOpenAIFullResponse(new Response('{'), callbacks())).rejects.toThrow('malformed JSON');
  });

  it('rejects oversized complete JSON and unbounded SSE events', async () => {
    await expect(processOpenAIFullResponse(new Response('{"choices":[]}'), callbacks(), 1_000, undefined, 4))
      .rejects.toThrow('exceeds 4 bytes');

    const cancel = vi.fn().mockResolvedValue(undefined);
    const reader = {
      read: vi.fn().mockResolvedValueOnce({ value: new TextEncoder().encode('data: 123456'), done: false }),
      cancel,
      releaseLock: vi.fn(),
    } as unknown as ReadableStreamDefaultReader<Uint8Array>;
    const response = { body: { getReader: () => reader } } as unknown as Response;
    await expect(processOpenAIStream(response, callbacks(), 1_000, undefined, 8)).rejects.toThrow('exceeds 8 bytes');
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('bounds tool buffers accumulated across small events before any finish signal', async () => {
    const cb = callbacks();
    const cancel = vi.fn();
    let fragments = 0;
    const response = new Response(new ReadableStream<Uint8Array>({
      pull(controller) {
        // Each event stays below 1 MiB; the aggregate of both pending calls
        // must be rejected before an untrusted relay supplies a finish event.
        const index = fragments++ % 2;
        const event = { choices: [{ delta: { tool_calls: [{
          index, id: `call_${index}`, function: { name: 'write_file', arguments: '汉'.repeat(170_000) },
        }] } }] };
        controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`));
      },
      cancel,
    }));

    await expect(processOpenAIStream(response, cb, 1_000)).rejects.toThrow('local 4194304-byte buffer limit');

    expect(cb.onToolCall).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledOnce();
    expect(response.body?.locked).toBe(false);
  });

  it.each([-1, 0.5, Number.MAX_SAFE_INTEGER + 1])('rejects an invalid tool index: %s', async (index) => {
    const cb = callbacks();
    const event = { choices: [{ delta: { tool_calls: [{ index, id: 'call', function: { name: 'test', arguments: '{}' } }] } }] };
    const response = new Response(`data: ${JSON.stringify(event)}\n\n`);
    await expect(processOpenAIStream(response, cb, 1_000)).rejects.toThrow('invalid tool call index');
    expect(cb.onToolCall).not.toHaveBeenCalled();
  });

  it('accepts sparse tool indices above the local call-count limit', async () => {
    const cb = callbacks();
    const calls = [4096, 512].map(index => ({ index, id: `call_${index}`, function: { name: 'test', arguments: '{}' } }));
    const event = { choices: [{ delta: { tool_calls: calls }, finish_reason: 'tool_calls' }] };
    await processOpenAIStream(new Response(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`), cb, 1_000);
    expect(cb.onToolCall.mock.calls.map(([call]) => call.id)).toEqual(['call_512', 'call_4096']);
  });

  it('bounds the number of pending calls while allowing updates at the limit', () => {
    const cb = callbacks();
    const state = { responseParts: 0, started: false, sawFinishReason: false };
    const pending = new Map<number, ToolCall>();
    const line = (index: number) => `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [
      { index, id: `call_${index}`, function: { name: 'test' } },
    ] } }] })}`;
    for (let index = 0; index < 512; index++) processOpenAISseLine(line(index * 2), pending, cb, state);
    expect(() => processOpenAISseLine(line(1022), pending, cb, state)).not.toThrow();
    expect(pending.size).toBe(512);
    expect(() => processOpenAISseLine(line(1024), pending, cb, state)).toThrow('local 512-call buffer limit');
    expect(cb.onToolCall).not.toHaveBeenCalled();
  });

  it.each(['', ': heartbeat\n\n', 'data: {"choices":[{"delta":{"content":"unfinished"}}]}'])('does not retry a successful but empty or unframed stream: %j', async (body) => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(body, {
      headers: { 'content-type': 'text/event-stream' },
    }));
    const cb = callbacks();
    await expect(streamOpenAIChatCompletion({
      baseUrl: 'https://relay.example.test/v1', headers: {}, requestTimeoutMs: 100, streamIdleTimeoutMs: 100,
    }, { model: 'gpt-test', messages: [], stream: true }, cb)).rejects.toThrow('terminal event');
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(cb.onContent).not.toHaveBeenCalled();
    expect(cb.onToolCall).not.toHaveBeenCalled();
  });

  it('falls back once to a non-streaming request when the relay rejects streaming', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('streaming is not supported', { status: 422 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ choices: [{ message: { content: 'fallback' } }] }), {
        headers: { 'content-type': 'application/json' },
      }));
    const cb = callbacks();

    await streamOpenAIChatCompletion({
      baseUrl: 'https://relay.example.test/v1', headers: {}, requestTimeoutMs: 100, streamIdleTimeoutMs: 100,
    }, { model: 'gpt-test', messages: [], stream: true }, cb);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body))).toMatchObject({ stream: false });
    expect(new Headers(fetchMock.mock.calls[0][1]?.headers).get('accept')).toBe('text/event-stream');
    expect(new Headers(fetchMock.mock.calls[1][1]?.headers).get('accept')).toBe('application/json');
    expect(cb.onContent).toHaveBeenCalledWith('fallback');
  });

  it.each([
    { error: { code: 'unsupported_parameter', param: 'stream' } },
    { error: { type: 'invalid_request_error', code: 'unsupported_parameter', message: 'Unsupported parameter: stream' } },
    { error: { code: 'streaming_not_supported' } },
    { error: { message: "Unsupported parameter: 'stream' is not supported with this model." } },
    { error: 'This model does not support streaming.' },
    { message: 'This model does not support streaming responses.' },
    { detail: 'SSE disabled' },
    { message: 'stream must be false' },
  ])('allows one explicit stream compatibility fallback: %j', async body => {
    const fetch = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify(body), { status: 400, headers: { 'content-type': 'application/json' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ choices: [{ message: { content: 'answer' } }] })));
    const request = { model: 'fixture', messages: [], stream: true, stream_options: { include_usage: true as const } };
    await streamOpenAIChatCompletion({
      baseUrl: 'https://relay.example.test/v1', headers: {}, requestTimeoutMs: 100, streamIdleTimeoutMs: 100,
    }, request, callbacks());
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(fetch.mock.calls[1][1]?.body))).toEqual({ model: 'fixture', messages: [], stream: false });
  });

  it.each([
    { body: JSON.stringify({ error: { code: 'invalid_api_key', message: 'Streaming disabled: invalid API key.' } }) },
    { body: JSON.stringify({ error: { code: 'model_not_found', message: 'Streaming is not supported for unknown model' } }) },
    { body: JSON.stringify({ error: { type: 'authentication_error', message: 'Streaming is disabled' } }) },
    { body: JSON.stringify({ code: 'insufficient_quota', error: { message: 'Streaming disabled' } }) },
    { body: JSON.stringify({ error: { message: 'Unknown model', param: 'model' }, request: { stream: true } }) },
    { body: JSON.stringify({ error: { message: 'Invalid API key for streaming requests' } }) },
    { body: JSON.stringify({ error: { code: 'unsupported_parameter', param: 'stream_options', message: 'streaming is unsupported' } }) },
    { body: JSON.stringify({ error: { code: 'invalid_value', param: 'stream', message: 'Invalid value for stream, expected a boolean' } }) },
    { body: JSON.stringify({ error: { message: 'Invalid tool argument' }, help: 'Streaming is disabled' }) },
    { body: 'Unknown parameter: stream.options' },
    { body: 'Unsupported parameter: stream options' },
    { body: 'Unsupported streaming options for this request' },
    { body: 'Invalid tool schema in stream' },
    { body: 'Model does not support streaming options' },
    { body: 'streaming is not supported', status: 429 },
    { body: 'streaming is not supported', status: 500 },
    { body: 'streaming is not supported', contentType: 'text/html' },
    { body: '{"error":{"message":"Streaming is unsupported', contentType: 'application/json' },
    { body: 'Invalid request', statusText: 'Streaming' },
  ])('preserves one POST and the original error for %j', async ({ body, status = 400, statusText, contentType }) => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(body, {
      status, statusText, headers: { 'content-type': contentType ?? 'text/plain' },
    }));
    await expect(streamOpenAIChatCompletion({
      baseUrl: 'https://relay.example.test/v1', headers: {}, requestTimeoutMs: 100, streamIdleTimeoutMs: 100,
    }, { model: 'fixture', messages: [], stream: true }, callbacks())).rejects.toMatchObject({ status });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('does not repeat the explicit streaming fallback when the second request also fails', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response('streaming is not supported', { status: 422 }));
    await expect(streamOpenAIChatCompletion({
      baseUrl: 'https://relay.example.test/v1', headers: {}, requestTimeoutMs: 100, streamIdleTimeoutMs: 100,
    }, { model: 'gpt-test', messages: [], stream: true }, callbacks())).rejects.toThrow('422');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).stream)).toEqual([true, false]);
  });

  it('reports safe successful-response diagnostics metadata', async () => {
    const cb = { ...callbacks(), onResponse: vi.fn() };
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(completedStreamResponse({
      'x-request-id': 'req-safe',
      'openai-processing-ms': '42',
      'x-ratelimit-remaining-tokens': '900',
    }));

    await streamOpenAIChatCompletion({
      baseUrl: 'https://relay.example.test/v1', headers: {}, requestTimeoutMs: 100, streamIdleTimeoutMs: 100,
    }, { model: 'gpt-test', messages: [], stream: true }, cb);

    expect(cb.onResponse).toHaveBeenCalledWith('OpenAI', 200, 'text/event-stream', expect.objectContaining({
      requestId: 'req-safe', processingMs: 42, rateLimitRemainingTokens: '900',
      clientRequestId: expect.any(String),
    }));
  });

  it('omits processingMs when the upstream omits openai-processing-ms', async () => {
    const cb = { ...callbacks(), onResponse: vi.fn() };
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(completedStreamResponse());

    await streamOpenAIChatCompletion({
      baseUrl: 'https://relay.example.test/v1', headers: {}, requestTimeoutMs: 100, streamIdleTimeoutMs: 100,
    }, { model: 'gpt-test', messages: [], stream: true }, cb);

    const metadata = cb.onResponse.mock.calls[0]?.[3] as Record<string, unknown> | undefined;
    expect(metadata?.processingMs).toBeUndefined();
  });

  it('sends a client request ID only when explicitly enabled', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockImplementation(async () => completedStreamResponse());
    const options = {
      baseUrl: 'https://relay.example.test/v1', headers: {}, requestTimeoutMs: 100, streamIdleTimeoutMs: 100,
    };
    await streamOpenAIChatCompletion(options, { model: 'gpt-test', messages: [], stream: true }, callbacks());
    expect(new Headers(fetchMock.mock.calls[0][1]?.headers).has('x-client-request-id')).toBe(false);

    await streamOpenAIChatCompletion(
      { ...options, sendClientRequestId: true },
      { model: 'gpt-test', messages: [], stream: true },
      callbacks(),
    );
    expect(new Headers(fetchMock.mock.calls[1][1]?.headers).get('x-client-request-id')).toMatch(/^[0-9a-f-]{36}$/u);
  });

  it('reports safe request metadata before fetch rejects during upload', async () => {
    const networkError = new TypeError('fetch failed', {
      cause: Object.assign(new Error('socket closed at https://secret.example.test'), { code: 'ECONNRESET' }),
    });
    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(networkError);
    const cb = { ...callbacks(), onRequest: vi.fn(), onRequestSettled: vi.fn() };
    const request: ChatRequest = { model: 'gpt-test', messages: [], stream: true };

    await expect(streamOpenAIChatCompletion({
      baseUrl: 'https://relay.example.test/v1', headers: {}, requestTimeoutMs: 100, streamIdleTimeoutMs: 100,
      sendClientRequestId: true,
    }, request, cb)).rejects.toBe(networkError);

    const requestMetadata = cb.onRequest.mock.calls[0]?.[1];
    expect(requestMetadata).toEqual({
      clientRequestId: expect.any(String),
      bodyBytes: Buffer.byteLength(JSON.stringify(request)),
      clientRequestIdSent: true,
      attempt: 1,
      stream: true,
    });
    expect(cb.onRequestSettled).toHaveBeenCalledWith('OpenAI', {
      clientRequestId: requestMetadata?.clientRequestId,
      responseReceived: false,
      signalAborted: false,
      abortSource: 'none',
      tokenCancellationRequested: false,
    });
  });

  it('uses the same local request ID in diagnostics and the optional header', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(completedStreamResponse());
    const cb = { ...callbacks(), onRequest: vi.fn() };

    await streamOpenAIChatCompletion({
      baseUrl: 'https://relay.example.test/v1', headers: {}, requestTimeoutMs: 100, streamIdleTimeoutMs: 100,
      sendClientRequestId: true,
    }, { model: 'gpt-test', messages: [], stream: true }, cb);

    expect(new Headers(fetchMock.mock.calls[0][1]?.headers).get('x-client-request-id'))
      .toBe(cb.onRequest.mock.calls[0]?.[1].clientRequestId);
  });

  it('retains a local request ID when the optional header is disabled', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(completedStreamResponse());
    const cb = { ...callbacks(), onRequest: vi.fn() };

    await streamOpenAIChatCompletion({
      baseUrl: 'https://relay.example.test/v1', headers: {}, requestTimeoutMs: 100, streamIdleTimeoutMs: 100,
    }, { model: 'gpt-test', messages: [], stream: true }, cb);

    expect(cb.onRequest).toHaveBeenCalledWith('OpenAI', expect.objectContaining({
      clientRequestId: expect.any(String), clientRequestIdSent: false,
    }));
  });

  it('does not hang when an oversized error body reports unsupported streaming', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(`streaming is not supported ${'x'.repeat(70 * 1024)}`, { status: 422 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ choices: [{ message: { content: 'fallback' } }] }), {
        headers: { 'content-type': 'application/json' },
      }));
    const cb = callbacks();

    await streamOpenAIChatCompletion({
      baseUrl: 'https://relay.example.test/v1', headers: {}, requestTimeoutMs: 100, streamIdleTimeoutMs: 100,
    }, { model: 'gpt-test', messages: [], stream: true }, cb);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(cb.onContent).toHaveBeenCalledWith('fallback');
  });

  it('rejects a partial stream that has output but no finish reason or terminal event', async () => {
    const response = new Response('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n', {
      headers: { 'content-type': 'text/event-stream' },
    });
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(response);
    await expect(streamOpenAIChatCompletion({
      baseUrl: 'https://relay.example.test/v1', headers: {}, requestTimeoutMs: 100, streamIdleTimeoutMs: 100,
    }, { model: 'gpt-test', messages: [], stream: true }, callbacks())).rejects.toThrow('before its terminal event');
  });

  it('rejects a terminal-only stream instead of silently completing', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('data: [DONE]\n\n', {
      headers: { 'content-type': 'text/event-stream' },
    }));
    await expect(streamOpenAIChatCompletion({
      baseUrl: 'https://relay.example.test/v1', headers: {}, requestTimeoutMs: 100, streamIdleTimeoutMs: 100,
    }, { model: 'gpt-test', messages: [], stream: true }, callbacks()))
      .rejects.toThrow('without any text, reasoning, or tool calls');
    expect(fetchMock).toHaveBeenCalledOnce();
  });
});
