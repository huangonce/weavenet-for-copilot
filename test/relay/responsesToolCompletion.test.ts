import { describe, expect, it, vi } from 'vitest';
import { processResponsesFullResponse, processResponsesStream } from '../../src/relay/openaiResponses';
import { ResponsesReplayCollector } from '../../src/relay/responsesReplay';
import { MAX_PROTOCOL_REPLAY_BYTES } from '../../src/relay/replayState';
import type { ResponsesOutputItemFunctionCall, ResponsesStreamEvent, StreamCallbacks } from '../../src/relay/types';
import { processResponsesSseLine } from '../support/sse';

const item: ResponsesOutputItemFunctionCall = {
  type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'search', arguments: '{"q":"docs","limit":1}',
};
const added: ResponsesStreamEvent = { type: 'response.output_item.added', output_index: 0,
  item: { ...item, arguments: '', status: 'in_progress' } };
const argumentsDone = (value = item.arguments): ResponsesStreamEvent => ({
  type: 'response.function_call_arguments.done', output_index: 0, item_id: item.id, arguments: value,
});
const itemDone = (changes: Partial<ResponsesOutputItemFunctionCall> = {}): ResponsesStreamEvent => ({
  type: 'response.output_item.done', output_index: 0, item: { ...item, status: 'completed', ...changes },
});
const completed: ResponsesStreamEvent = { type: 'response.completed', response: { status: 'completed', output: [item] } };

function fixture(events: readonly unknown[]) {
  const callbacks = { onContent: vi.fn(), onReasoning: vi.fn(), onToolCall: vi.fn(),
    onResponsesOutputItems: vi.fn(), onResponsesMetadata: vi.fn() } satisfies StreamCallbacks;
  const response = new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''),
    { headers: { 'content-type': 'text/event-stream' } });
  return { callbacks, result: () => processResponsesStream(response, callbacks, 1_000) };
}

describe('Responses function-call completion', () => {
  const textDone = { type: 'response.output_text.done', output_index: 1, content_index: 0, item_id: 'msg', text: 'answer' };
  const textDelta = { type: 'response.output_text.delta', output_index: 1, content_index: 0, item_id: 'msg', delta: 'part' };
  it.each([
    { label: 'a changed item ID', events: [textDelta, { ...textDelta, item_id: 'other' }] },
    { label: 'a changed ID after a sparse snapshot', events: [textDelta,
      { type: 'response.output_item.done', output_index: 1, item: { type: 'message', role: 'assistant' } },
      { ...textDone, item_id: 'other', text: 'partial' }] },
    { label: 'a changed ID after a late reasoning ID', events: [
      { type: 'response.reasoning_text.delta', output_index: 1, delta: 'start' },
      { type: 'response.reasoning_text.delta', output_index: 1, item_id: 'rs_1', delta: 'continued' },
      { type: 'response.reasoning_text.delta', output_index: 1, item_id: 'rs_2', delta: 'other' },
    ] },
    { label: 'different completed text', events: [textDone, { ...textDone, text: 'other' }] },
    { label: 'a delta after completion', events: [textDone, textDelta] },
    { label: 'a refusal replacing text', events: [textDelta, { ...textDelta, type: 'response.refusal.delta' }] },
    { label: 'a malformed delta', events: [{ ...textDelta, delta: 5 }] },
  ])('rejects $label before releasing a pending tool or replay', async ({ events }) => {
    const { callbacks, result } = fixture([itemDone(), ...events, { type: 'response.completed' }]);
    await expect(result()).rejects.toMatchObject({ name: 'RelayStreamError' });
    expect(callbacks.onResponsesOutputItems).not.toHaveBeenCalled();
    expect(callbacks.onToolCall).not.toHaveBeenCalled();
  });

  it('rejects a changed completed part even when publication was deferred behind a pending tool', async () => {
    const { callbacks, result } = fixture([added, argumentsDone(), textDone, { type: 'response.completed', response: {
      output: [item, { type: 'message', id: 'msg', content: [{ type: 'output_text', text: 'unrelated' }] }],
    } }]);
    await expect(result()).rejects.toMatchObject({ name: 'RelayStreamError' });
    expect(callbacks.onToolCall).not.toHaveBeenCalled();
    expect(callbacks.onResponsesOutputItems).not.toHaveBeenCalled();
  });

  it('uses the first explicit message ID and accepts matching completion and terminal suffixes', async () => {
    const { callbacks, result } = fixture([
      { ...textDelta, item_id: undefined, delta: 'ans' }, textDone,
      { type: 'response.content_part.done', item_id: 'msg', content_index: 0, part: { type: 'output_text', text: 'answer' } },
      { type: 'response.output_item.done', output_index: 1, item: {
        type: 'message', id: 'msg', content: [{ type: 'output_text', text: 'answer.' }],
      } },
      { type: 'response.completed' },
    ]);
    await expect(result()).resolves.toMatchObject({ terminal: true });
    expect(callbacks.onContent).toHaveBeenCalledExactlyOnceWith('answer.');
  });

  it('does not treat an overflowing number and null as equivalent tool arguments', async () => {
    const { callbacks, result } = fixture([
      itemDone({ arguments: '{"q":1e999}' }), itemDone({ arguments: '{"q":null}' }), { type: 'response.completed' },
    ]);
    await expect(result()).rejects.toMatchObject({ name: 'RelayStreamError' });
    expect(callbacks.onToolCall).not.toHaveBeenCalled();
  });

  it('withholds both tool calls and replay on a single overflowing argument', async () => {
    const { callbacks, result } = fixture([itemDone({ arguments: '{"nested":{"q":1e999}}' }), { type: 'response.completed' }]);
    await expect(result()).rejects.toThrow('invalid function call arguments');
    expect(callbacks.onToolCall).not.toHaveBeenCalled();
    expect(callbacks.onResponsesOutputItems).not.toHaveBeenCalled();
  });

  it('retains ordered multi-part text without reserializing all earlier parts at each completion', () => {
    const collector = new ResponsesReplayCollector();
    const serialized = vi.spyOn(JSON, 'stringify');
    try {
      for (let i = 0; i < 128; i++) {
        collector.consume({ ...textDelta, content_index: i, delta: 'partial' });
        collector.consume({ ...textDone, content_index: i, text: `partial ${i}` });
      }
      const wholeMessages = serialized.mock.calls.filter(([object]) => object?.type === 'message');
      expect(wholeMessages.length).toBeLessThanOrEqual(3);
    } finally {
      serialized.mockRestore();
    }
    const [message] = collector.finish();
    expect(message).toMatchObject({ id: 'msg', type: 'message', content: Array.from({ length: 128 }, (_, i) =>
      ({ type: 'output_text', text: `partial ${i}` })) });
  });

  it('bounds completed parts with repeated escaped characters before the terminal event', () => {
    const collector = new ResponsesReplayCollector();
    const text = '\n'.repeat(128 * 1024);
    expect(() => {
      for (let i = 0; i < 16; i++) collector.consume({ ...textDone, content_index: i, text });
    }).toThrow('bounded response limit');
  });

  it.each(['response.reasoning_text.delta', 'response.reasoning_summary_text.delta', 'response.function_call_arguments.delta'])(
    'charges escaped JSON bytes while accumulating %s', type => {
      const collector = new ResponsesReplayCollector();
      const delta = '\\'.repeat(128 * 1024);
      expect(() => {
        for (let i = 0; i < 16; i++) collector.consume({ type, output_index: 0, delta });
      }).toThrow('bounded response limit');
    });

  it('charges sparse reasoning placeholders even when each delta is empty', () => {
    const collector = new ResponsesReplayCollector();
    expect(() => {
      for (let i = 0; i < 300; i++) {
        collector.consume({ type: 'response.reasoning_summary_text.delta', output_index: i, summary_index: 511, delta: '' });
      }
    }).toThrow('bounded response limit');
  });

  it('counts a surrogate pair split across reasoning deltas as a single code point at the byte limit', () => {
    const collector = new ResponsesReplayCollector();
    const event = { type: 'response.reasoning_text.delta', output_index: 0 };
    collector.consume({ ...event, delta: '\ud83d' });
    collector.consume({ ...event, delta: '\ude00' });
    const bytes = Buffer.byteLength(JSON.stringify(collector.itemAt(0)));
    collector.consume({ ...event, delta: 'x'.repeat(MAX_PROTOCOL_REPLAY_BYTES - bytes) });
    expect(() => collector.consume({ ...event, delta: 'x' })).toThrow('bounded response limit');
  });

  it.each([
    { label: 'arguments.done changes tool name', events: [added, { ...argumentsDone(), name: 'write' }, completed] },
    { label: 'early arguments.done disagrees with item', events: [{ ...argumentsDone(), name: 'write' }, itemDone(), completed] },
    { label: 'message replaces a tool', events: [itemDone(),
      { type: 'response.output_text.done', output_index: 0, item_id: item.id, text: 'answer' }, completed] },
    { label: 'terminal changes response ID', events: [{ type: 'response.created', response: { id: 'resp_a' } },
      itemDone(), { type: 'response.completed', response: { id: 'resp_b' } }] },
    { label: 'middle frame changes response ID', events: [{ ...added, response_id: 'resp_a' },
      { ...argumentsDone(), response_id: 'resp_b' }, { ...completed, response_id: 'resp_a' }] },
    { label: 'IDs disagree within a frame', events: [itemDone(),
      { type: 'response.completed', response_id: 'resp_a', response: { id: 'resp_b' } }] },
    { label: 'bare error', events: [itemDone(), { error: { message: 'failed' } }, completed] },
    { label: 'terminal error', events: [itemDone(), { ...completed, error: { message: 'failed' } }] },
    { label: 'early nested error', events: [itemDone(),
      { type: 'response.in_progress', response: { error: { message: 'failed' } } }, completed] },
    { label: 'failed response disguised as progress', events: [itemDone(),
      { type: 'response.in_progress', response: { status: 'failed' } }, completed] },
    { label: 'cancelled before completion', events: [itemDone(), { type: 'response.cancelled' }, completed] },
  ])('withholds both replay and tools on $label', async ({ events }) => {
    const { callbacks, result } = fixture(events);
    await expect(result()).rejects.toMatchObject({ name: 'RelayStreamError' });
    expect(callbacks.onToolCall).not.toHaveBeenCalled();
    expect(callbacks.onResponsesOutputItems).not.toHaveBeenCalled();
    expect(callbacks.onResponsesMetadata).not.toHaveBeenCalled();
  });

  it.each(['error', 'response.failed', 'response.cancelled'])('honors a failure in the SSE event field alone: %s', async type => {
    const { callbacks } = fixture([]);
    const response = new Response([
      `data: ${JSON.stringify(itemDone())}\n\n`,
      `event: ${type}\ndata: ${type === 'error' ? '' : '{}'}\n\n`,
      `data: ${JSON.stringify(completed)}\n\n`,
    ].join(''));
    await expect(processResponsesStream(response, callbacks, 1_000)).rejects.toMatchObject({ name: 'RelayStreamError' });
    expect(callbacks.onResponsesOutputItems).not.toHaveBeenCalled();
    expect(callbacks.onToolCall).not.toHaveBeenCalled();
  });

  it.each([null, [], 'unexpected', { output: {} }, { output: null }, { output: [item, {}] }, { output: [item, null] }]
    .map(response => ({ response })))(
    'rejects malformed response envelopes before publishing tools in SSE and JSON: $response', async ({ response }) => {
      const { callbacks, result } = fixture([itemDone(), { type: 'response.completed', response }]);
      await expect(result()).rejects.toThrow('invalid response envelope');
      await expect(processResponsesFullResponse(new Response(JSON.stringify(response)), callbacks))
        .rejects.toThrow('invalid response envelope');
      expect(callbacks.onResponsesOutputItems).not.toHaveBeenCalled();
      expect(callbacks.onToolCall).not.toHaveBeenCalled();
    });

  it('accepts consistent IDs across sparse frames and matching argument names', async () => {
    const { callbacks, result } = fixture([
      { type: 'response.created', response: { id: 'resp_a', error: null } },
      { ...added, event_id: 'event_1', response_id: 'resp_a' },
      { ...argumentsDone(), event_id: 'event_2', name: item.name },
      { type: 'response.completed', response_id: 'resp_a', response: { id: 'resp_a', output: [] }, error: null },
    ]);
    await expect(result()).resolves.toMatchObject({ parts: 1, terminal: true });
    expect(callbacks.onToolCall).toHaveBeenCalledOnce();
    expect(callbacks.onResponsesOutputItems).toHaveBeenCalledExactlyOnceWith([{ ...item, status: 'completed' }]);
  });

  it('publishes exactly once when the line parser is given repeated terminal events', () => {
    const { callbacks } = fixture([]);
    const state = { parts: 0, started: false };
    const line = `data: ${JSON.stringify(completed)}`;
    expect(processResponsesSseLine(line, new Map(), callbacks, state)).toBe(true);
    expect(processResponsesSseLine(line, new Map(), callbacks, state)).toBe(true);
    expect(callbacks.onResponsesOutputItems).toHaveBeenCalledOnce();
    expect(callbacks.onToolCall).toHaveBeenCalledOnce();
  });

  it('reports a protocol error for a function missing its name', async () => {
    const { callbacks } = fixture([]);
    const response = new Response(JSON.stringify({ output: [{ ...item, name: undefined }] }));
    await expect(processResponsesFullResponse(response, callbacks)).rejects.toThrow('incomplete function call');
    expect(callbacks.onToolCall).not.toHaveBeenCalled();
    expect(callbacks.onResponsesOutputItems).not.toHaveBeenCalled();
  });

  it('correlates parallel item-id-only argument events and replays exactly the ordered tool batch', async () => {
    const second = { ...item, id: 'fc_2', call_id: 'call_2', arguments: '{"q":"parallel"}' };
    const { callbacks, result } = fixture([
      { type: 'response.function_call_arguments.delta', output_index: 1, item_id: second.id, delta: '{"q":' },
      added,
      { type: 'response.output_item.added', output_index: 1, item: { ...second, arguments: '', status: 'in_progress' } },
      { type: 'response.function_call_arguments.delta', item_id: second.id, delta: '"parallel"}' },
      { type: 'response.function_call_arguments.done', item_id: second.id, arguments: '' },
      { type: 'response.function_call_arguments.done', item_id: item.id, arguments: item.arguments },
      { type: 'response.completed' },
    ]);
    await expect(result()).resolves.toMatchObject({ parts: 2, termination: 'completed' });
    const expected = [item, second].map(call => ({ ...call, status: 'completed' }));
    expect(callbacks.onResponsesOutputItems).toHaveBeenCalledExactlyOnceWith(expected);
    expect(callbacks.onToolCall.mock.calls.map(([call]) => call)).toEqual(expected.map(call => ({
      type: 'function', id: call.call_id, function: { name: call.name, arguments: call.arguments },
    })));
  });

  it.each([
    { arguments: '{' }, { arguments: '[]' }, { arguments: 'null' }, { name: ' ' }, { call_id: '' },
    { call_id: item.call_id }, { id: item.id },
  ])('checks the whole JSON and SSE tool batch before either callback: %j', async invalid => {
    const payload = { status: 'completed' as const, output: [item, { ...item, id: 'fc_2', call_id: 'call_2', ...invalid }] };
    const { callbacks, result } = fixture([{ type: 'response.completed', response: payload }]);
    await expect(result()).rejects.toThrow();
    await expect(processResponsesFullResponse(new Response(JSON.stringify(payload)), callbacks)).rejects.toThrow();
    expect(callbacks.onResponsesOutputItems).not.toHaveBeenCalled();
    expect(callbacks.onToolCall).not.toHaveBeenCalled();
  });

  it('bounds argument chunks that arrive before item.added', async () => {
    const delta = 'x'.repeat(128 * 1024);
    const { callbacks, result } = fixture(Array.from({ length: 32 }, () => ({
      type: 'response.function_call_arguments.delta', output_index: 0, item_id: 'fc_early', delta,
    })));
    await expect(result()).rejects.toThrow('bounded response limit');
    expect(callbacks.onResponsesOutputItems).not.toHaveBeenCalled();
    expect(callbacks.onToolCall).not.toHaveBeenCalled();
  });

  it('rejects a late argument delta after a finalized call before either callback', async () => {
    const { callbacks, result } = fixture([added, argumentsDone(), {
      type: 'response.function_call_arguments.delta', output_index: 0, item_id: item.id, delta: ' ',
    }, completed]);
    await expect(result()).rejects.toThrow('late function arguments');
    expect(callbacks.onResponsesOutputItems).not.toHaveBeenCalled();
    expect(callbacks.onToolCall).not.toHaveBeenCalled();
  });

  it('rejects a nonempty terminal snapshot which drops a previously complete tool', async () => {
    const { callbacks, result } = fixture([itemDone(), { ...itemDone({ id: 'fc_2', call_id: 'call_2' }), output_index: 1 }, completed]);
    await expect(result()).rejects.toThrow('omitted a function call');
    expect(callbacks.onResponsesOutputItems).not.toHaveBeenCalled();
    expect(callbacks.onToolCall).not.toHaveBeenCalled();
  });

  it.each([undefined, 'completed'] as const)('rejects SSE completion with incomplete_details and status %s', async status => {
    const { callbacks, result } = fixture([itemDone(), { type: 'response.completed', response: {
      status, incomplete_details: { reason: 'max_output_tokens' }, output: [item],
    } }]);
    await expect(result()).rejects.toThrow('completion conflicts with incomplete_details');
    expect(callbacks.onToolCall).not.toHaveBeenCalled();
    expect(callbacks.onResponsesOutputItems).not.toHaveBeenCalled();
  });

  it('rejects explicitly completed JSON with incomplete_details before releasing tools', async () => {
    const { callbacks } = fixture([]);
    const response = new Response(JSON.stringify({ status: 'completed', incomplete_details: { reason: 'private-text' }, output: [item] }));
    await expect(processResponsesFullResponse(response, callbacks)).rejects.toThrow('completion conflicts with incomplete_details');
    expect(callbacks.onToolCall).not.toHaveBeenCalled();
    expect(callbacks.onResponsesOutputItems).not.toHaveBeenCalled();
  });

  it.each([undefined, null])('keeps missing status compatible with incomplete_details=%s', async details => {
    const payload = { incomplete_details: details, output: [item] };
    const { callbacks, result } = fixture([{ type: 'response.completed', response: payload }]);
    await expect(result()).resolves.toMatchObject({ terminal: true, termination: 'completed' });
    await expect(processResponsesFullResponse(new Response(JSON.stringify(payload)), callbacks)).resolves.toBe('completed');
    expect(callbacks.onToolCall).toHaveBeenCalledTimes(2);
  });

  it.each(['queued', 'unexpected', 'in_progress', 'cancelled', 'failed', null])(
    'rejects JSON status %j before publishing a tool or replay state', async status => {
      const { callbacks } = fixture([]);
      const response = new Response(JSON.stringify({ status, output: [item] }));
      await expect(processResponsesFullResponse(response, callbacks)).rejects.toThrow();
      expect(callbacks.onToolCall).not.toHaveBeenCalled();
      expect(callbacks.onResponsesOutputItems).not.toHaveBeenCalled();
    });

  it.each(['incomplete', 'in_progress', 'failed', 'cancelled'] as const)(
    'rejects a response.completed event carrying status %s', async status => {
      const { callbacks, result } = fixture([itemDone(), { type: 'response.completed', response: { status, output: [item] } }]);
      await expect(result()).rejects.toThrow('status disagree');
      expect(callbacks.onToolCall).not.toHaveBeenCalled();
      expect(callbacks.onResponsesOutputItems).not.toHaveBeenCalled();
    });

  it('rejects response.completed with an embedded response error', async () => {
    const { callbacks, result } = fixture([itemDone(), { type: 'response.completed', response: {
      status: 'completed', error: { message: 'failed' },
    } }]);
    await expect(result()).rejects.toThrow();
    expect(callbacks.onToolCall).not.toHaveBeenCalled();
    expect(callbacks.onResponsesOutputItems).not.toHaveBeenCalled();
  });

  it.each(['incomplete', 'in_progress', 'queued', 'unexpected'])(
    'rejects the entire JSON and SSE batch when a later function has status %s', async status => {
      const output = [item, { ...item, id: 'fc_2', call_id: 'call_2', status }];
      const { callbacks, result } = fixture([{ type: 'response.completed', response: { status: 'completed', output } }]);
      const json = new Response(JSON.stringify({ status: 'completed', output }));
      await expect(processResponsesFullResponse(json, callbacks)).rejects.toThrow('incomplete function call');
      await expect(result()).rejects.toThrow('incomplete function call');
      expect(callbacks.onToolCall).not.toHaveBeenCalled();
      expect(callbacks.onResponsesOutputItems).not.toHaveBeenCalled();
    });

  it('retains the incomplete item verdict even when a terminal snapshot omits status', async () => {
    const { callbacks, result } = fixture([added, itemDone({ status: 'incomplete' }), completed]);
    await expect(result()).rejects.toThrow('incomplete function call');
    expect(callbacks.onToolCall).not.toHaveBeenCalled();
    expect(callbacks.onResponsesOutputItems).not.toHaveBeenCalled();
  });

  it('marks arguments-only tool completion as completed for the next turn', async () => {
    const { callbacks, result } = fixture([added, argumentsDone(), { type: 'response.completed', response: {} }]);
    await expect(result()).resolves.toMatchObject({ terminal: true, parts: 1 });
    expect(callbacks.onResponsesOutputItems).toHaveBeenCalledExactlyOnceWith([{ ...item, status: 'completed' }]);
  });

  it('rejects arguments.done on an explicitly incomplete initial item', async () => {
    const { callbacks, result } = fixture([{ ...added, item: { ...item, status: 'incomplete' } }, argumentsDone(), completed]);
    await expect(result()).rejects.toThrow('incomplete function call');
    expect(callbacks.onToolCall).not.toHaveBeenCalled();
    expect(callbacks.onResponsesOutputItems).not.toHaveBeenCalled();
  });

  it.each(['', '{}', '{"q":"complete-looking"}'])('does not publish added-only tools with arguments %j', async args => {
    const { callbacks, result } = fixture([itemDone(),
      { type: 'response.output_item.added', output_index: 1, item: { ...item, arguments: args, id: 'fc_2', call_id: 'call_2' } },
      { type: 'response.completed', response: { status: 'completed', output: [] } },
    ]);
    await expect(result()).rejects.toThrow('incomplete function call');
    expect(callbacks.onToolCall).not.toHaveBeenCalled();
    expect(callbacks.onResponsesOutputItems).not.toHaveBeenCalled();
  });

  it('does not publish a delta-only call if an apparently complete argument never receives a done event', async () => {
    const { callbacks, result } = fixture([added,
      { type: 'response.function_call_arguments.delta', output_index: 0, item_id: item.id, delta: '{}' },
      { type: 'response.completed', response: { status: 'completed' } },
    ]);
    await expect(result()).rejects.toThrow('incomplete function call');
    expect(callbacks.onToolCall).not.toHaveBeenCalled();
    expect(callbacks.onResponsesOutputItems).not.toHaveBeenCalled();
  });

  it('emits one callback for the standard argument-done/item-done/terminal sequence', async () => {
    const { callbacks, result } = fixture([added, argumentsDone(), itemDone(), completed]);
    await expect(result()).resolves.toMatchObject({ terminal: true, parts: 1 });
    expect(callbacks.onToolCall).toHaveBeenCalledExactlyOnceWith({ id: 'call_1', type: 'function',
      function: { name: 'search', arguments: item.arguments } });
    expect(callbacks.onResponsesOutputItems).toHaveBeenCalledExactlyOnceWith([item]);
  });

  it('keeps replay updates while accepting repeated equivalent completed events', async () => {
    const reformatted = '{ "limit": 1, "q": "docs" }';
    const { callbacks, result } = fixture([added, argumentsDone(), argumentsDone(reformatted),
      itemDone({ arguments: reformatted }), itemDone(),
      { type: 'response.completed', response: { status: 'completed' } }]);
    await expect(result()).resolves.toMatchObject({ terminal: true, parts: 1 });
    expect(callbacks.onToolCall).toHaveBeenCalledOnce();
    expect(callbacks.onResponsesOutputItems).toHaveBeenCalledExactlyOnceWith([{ ...item, status: 'completed' }]);
  });

  it.each([
    { id: 'different-item' }, { call_id: 'different-call' }, { name: 'different-tool' },
    { arguments: '{"q":"different","limit":1}' },
  ])('rejects conflicting completion fields before any callback: %j', async change => {
    const { callbacks, result } = fixture([added, argumentsDone(), itemDone(change), completed]);
    await expect(result()).rejects.toThrow(/inconsistent function call/);
    expect(callbacks.onToolCall).not.toHaveBeenCalled();
    expect(callbacks.onResponsesOutputItems).not.toHaveBeenCalled();
  });

  it('rejects a terminal snapshot that changes finalized arguments', async () => {
    const { callbacks, result } = fixture([added, argumentsDone(), itemDone(), {
      type: 'response.completed', response: { status: 'completed', output: [{ ...item, arguments: '{"q":"changed"}' }] },
    }]);
    await expect(result()).rejects.toThrow('inconsistent function call arguments');
    expect(callbacks.onToolCall).not.toHaveBeenCalled();
  });

  it('allows an authoritative item snapshot to finish partial deltas when no arguments-done arrived', async () => {
    const { callbacks, result } = fixture([added, { type: 'response.function_call_arguments.delta',
      output_index: 0, item_id: item.id, delta: '{"q":' }, itemDone(), completed]);
    await expect(result()).resolves.toMatchObject({ terminal: true, parts: 1 });
    expect(callbacks.onToolCall).toHaveBeenCalledOnce();
  });

  it.each([
    [added, argumentsDone(), { type: 'response.completed', response: { status: 'completed' } }],
    [itemDone(), completed],
    [completed],
  ] as ResponsesStreamEvent[][])('retains a complete call when intermediate events are omitted', async (...events) => {
    const { callbacks, result } = fixture(events);
    await expect(result()).resolves.toMatchObject({ terminal: true, parts: 1 });
    expect(callbacks.onToolCall).toHaveBeenCalledOnce();
  });

  it.each([undefined, 'incomplete'])('does not parse or emit truncated tools before incomplete, item status=%s', async status => {
    const partial = '{"q":';
    const { callbacks, result } = fixture([added,
      { type: 'response.output_text.delta', output_index: 1, delta: 'partial answer' },
      { type: 'response.function_call_arguments.delta', output_index: 0, delta: partial },
      argumentsDone(partial), itemDone({ arguments: partial, status }),
      { type: 'response.incomplete', response: { status: 'incomplete' } },
    ]);
    callbacks.onToolCall.mockImplementation(call => { JSON.parse(call.function.arguments); });
    await expect(result()).resolves.toMatchObject({ terminal: true, termination: 'incomplete', parts: 1 });
    expect(callbacks.onContent).toHaveBeenCalledExactlyOnceWith('partial answer');
    expect(callbacks.onToolCall).not.toHaveBeenCalled();
  });

  it('does not release a completed item when the stream fails before its terminal event', async () => {
    const { callbacks, result } = fixture([added, argumentsDone(), itemDone(),
      { type: 'response.failed', response: { status: 'failed', error: { message: 'failed' } } }]);
    await expect(result()).rejects.toThrow();
    expect(callbacks.onToolCall).not.toHaveBeenCalled();
  });

  it('preserves partial text without parsing truncated tools in a full incomplete envelope', async () => {
    const onToolCall = vi.fn((call: { function: { arguments: string } }) => { JSON.parse(call.function.arguments); });
    const onContent = vi.fn();
    const response = new Response(JSON.stringify({ status: 'incomplete', output: [
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'partial answer' }] },
      { ...item, arguments: '{"q":', status: 'incomplete' },
    ] }));
    await expect(processResponsesFullResponse(response, { onContent, onToolCall, onReasoning: () => undefined }))
      .resolves.toBe('incomplete');
    expect(onContent).toHaveBeenCalledExactlyOnceWith('partial answer');
    expect(onToolCall).not.toHaveBeenCalled();
  });
});
