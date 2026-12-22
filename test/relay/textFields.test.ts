import { describe, expect, it, vi } from 'vitest';
import { processClaudeFullResponse, processClaudeStream } from '../../src/relay/claude';
import { processOpenAIFullResponse, processOpenAIStream } from '../../src/relay/openai';
import { processResponsesFullResponse, processResponsesStream } from '../../src/relay/openaiResponses';
import type { StreamCallbacks } from '../../src/relay/types';

function fixture() {
  return { onContent: vi.fn(), onReasoning: vi.fn(), onRefusal: vi.fn(), onToolCall: vi.fn() } satisfies StreamCallbacks;
}
const sse = (events: unknown[]) => new Response(events.map(event =>
  `data: ${typeof event === 'string' ? event : JSON.stringify(event)}\n\n`).join(''));
const json = (value: unknown) => new Response(JSON.stringify(value));

// A non-string has no usable length, so it would escape the output buffer limit
// and reach Chat as "[object Object]".
describe.each([{ private: 'value' }, 42, true])('rejects %j where the protocol requires text', value => {
  const cases: [string, (cb: StreamCallbacks) => Promise<unknown>][] = [
    ...['content', 'refusal', 'reasoning', 'reasoning_content'].flatMap((field): typeof cases => [
      [`Chat stream ${field}`, cb => processOpenAIStream(sse([
        { choices: [{ delta: { [field]: value }, finish_reason: 'stop' }] }, '[DONE]']), cb, 1_000)],
      [`Chat JSON ${field}`, cb => processOpenAIFullResponse(json({
        choices: [{ message: { [field]: value }, finish_reason: 'stop' }] }), cb)],
    ]),
    ...['text', 'thinking'].flatMap((type): typeof cases => [
      [`Claude stream ${type}`, cb => processClaudeStream(sse([
        { type: 'content_block_start', index: 0, content_block: { type, [type]: value, signature: 'sig' } }]), cb, 1_000)],
      [`Claude JSON ${type}`, cb => processClaudeFullResponse(json({
        content: [{ type, [type]: value, signature: 'sig' }], stop_reason: 'end_turn' }), cb)],
    ]),
    ...[
      { type: 'message', content: [{ type: 'output_text', text: value }] },
      { type: 'message', content: [{ type: 'refusal', refusal: value }] },
      { type: 'reasoning', summary: [{ type: 'summary_text', text: value }] },
      { type: 'reasoning', content: [{ type: 'reasoning_text', text: value }] },
    ].flatMap((item, index): typeof cases => [
      [`Responses stream item ${index}`, cb => processResponsesStream(sse([
        { type: 'response.completed', response: { status: 'completed', output: [item] } }]), cb, 1_000)],
      [`Responses JSON item ${index}`, cb => processResponsesFullResponse(json({ status: 'completed', output: [item] }), cb)],
    ]),
  ];
  it.each(cases)('%s', async (_label, run) => {
    const cb = fixture();
    await expect(run(cb)).rejects.toMatchObject({ name: 'RelayStreamError' });
    for (const callback of Object.values(cb)) expect(callback).not.toHaveBeenCalled();
  });
});

it('joins text parts in Chat deltas and full messages', async () => {
  const parts = [{ type: 'text', text: 'one ' }, { type: 'text', text: 'two' }];
  for (const run of [
    (cb: StreamCallbacks) => processOpenAIStream(sse([{ choices: [{ delta: { content: parts }, finish_reason: 'stop' }] }, '[DONE]']), cb, 1_000),
    (cb: StreamCallbacks) => processOpenAIFullResponse(json({ choices: [{ message: { content: parts }, finish_reason: 'stop' }] }), cb),
  ]) {
    const cb = fixture();
    await run(cb);
    expect(cb.onContent).toHaveBeenCalledExactlyOnceWith('one two');
  }
});