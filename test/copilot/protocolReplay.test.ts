import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import { LanguageModelThinkingPart } from '../support/vscode.mock';
import { createProtocolContext, jsonResponse as json, requestBody as request } from '../support/protocol';
import type { ApiType, ConfiguredModel } from '../../src/config/config';
import { snapshotChatRequest, snapshotChatResponseOptions } from '../../src/copilot/canonicalRequest';
import { convertClaudeMessages, convertMessages, convertResponsesInput } from '../../src/copilot/convert';
import { provideClaudeResponse } from '../../src/copilot/claudeResponse';
import { provideOpenAIResponse, provideResponsesResponse } from '../../src/copilot/openaiResponse';
import { ResponsesReplayCollector } from '../../src/relay/responsesReplay';
import { PROTOCOL_REPLAY_METADATA_KEY } from '../../src/relay/replayState';
import type { ProtocolReplayState } from '../../src/relay/replayState';

const A = 'a'.repeat(64);
const B = 'b'.repeat(64);
const ping = { name: 'ping', description: 'Test tool', inputSchema: { type: 'object', properties: { q: { type: 'string' } } } };
function user(...content: unknown[]) { return { role: vscode.LanguageModelChatMessageRole.User, content, name: undefined }; }
function assistant(...content: unknown[]) { return { role: vscode.LanguageModelChatMessageRole.Assistant, content, name: undefined }; }
function text(value: string) { return new vscode.LanguageModelTextPart(value); }
function toolResult(id = 'call_1') { return new vscode.LanguageModelToolResultPart(id, [text('tool result')]); }
function sse(events: unknown[]) { return new Response(events.map(event => `data: ${typeof event === 'string' ? event : JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } }); }
function context(apiType: ApiType, model: Partial<ConfiguredModel> = {}, identity = A) {
  return { ...createProtocolContext(apiType, { toolCalling: true, thinking: true, ...model },
    [user(text('first question'))] as never, { tools: [ping], toolMode: vscode.LanguageModelChatToolMode.Auto }),
    protocolIdentity: identity, apiKey: 'synthetic-key',
  };
}
function state(parts: readonly vscode.LanguageModelResponsePart[]): ProtocolReplayState {
  const values = parts as unknown as Array<{ metadata?: Record<string, unknown> }>;
  const part = values.find(part => part.metadata?.[PROTOCOL_REPLAY_METADATA_KEY]);
  if (!part) throw new Error('Expected complete replay state');
  return part.metadata![PROTOCOL_REPLAY_METADATA_KEY] as ProtocolReplayState;
}

beforeEach(() => {
  vi.spyOn(vscode.workspace, 'getConfiguration').mockReturnValue({ get: (key: string) => key === 'claudePromptCaching' ? 'disabled' : undefined } as never);
});
afterEach(() => vi.restoreAllMocks());

describe('explicit opaque replay opt-out', () => {
  it.each(['chat-completions', 'responses', 'messages'] as const)('omits hidden %s state while keeping text and tools', async apiType => {
    const payload = apiType === 'chat-completions' ? { choices: [{ message: { content: 'answer', reasoning_content: 'private thought',
      tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'ping', arguments: '{"q":"docs"}' } }] }, finish_reason: 'tool_calls' }] }
      : apiType === 'responses' ? { status: 'completed', output: [
        { type: 'reasoning', id: 'rs_1', encrypted_content: 'private-native-state', summary: [] },
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'answer' }] },
        { type: 'function_call', call_id: 'call_1', name: 'ping', arguments: '{"q":"docs"}' },
      ] } : { stop_reason: 'tool_use', content: [
        { type: 'thinking', thinking: 'private thought', signature: 'private-signature' },
        { type: 'text', text: 'answer' }, { type: 'tool_use', id: 'call_1', name: 'ping', input: { q: 'docs' } },
      ] };
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(json(payload));
    const current = context(apiType, { openai: { replayReasoningContent: true, encryptedReasoning: true } });
    current.options = snapshotChatResponseOptions({ toolMode: vscode.LanguageModelChatToolMode.Auto,
      tools: [ping], includeEncryptedThinking: false } as never);
    const provide = apiType === 'messages' ? provideClaudeResponse : apiType === 'responses' ? provideResponsesResponse : provideOpenAIResponse;
    await provide(current);
    expect(current.parts.filter(part => part instanceof vscode.LanguageModelTextPart).map(part => part.value).join('')).toBe('answer');
    expect(current.parts.some(part => part instanceof vscode.LanguageModelToolCallPart)).toBe(true);
    expect(current.parts.some(part => !!(part as unknown as { metadata?: unknown }).metadata)).toBe(false);
    if (apiType === 'responses') expect(request(fetch, 0).include).toBeUndefined();
  });
});

describe('Claude signed thinking round trips', () => {
  const blocks = [
    { type: 'thinking', thinking: ' Exact\nthought ', signature: 'SIG-A==\n' },
    { type: 'redacted_thinking', data: 'REDACTED_OPAQUE_A' },
    { type: 'text', text: 'Checking.' },
    { type: 'tool_use', id: 'call_1', name: 'ping', input: { q: 'docs' } },
  ];
  it('keeps host tool input independent of its signed replay snapshot', async () => {
    const input = { values: [null, 1e308, '1e999'] };
    const tool = { ...blocks[3], input };
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(json({ content: [tool], stop_reason: 'tool_use' }));
    const current = context('messages');
    await provideClaudeResponse(current);
    const part = current.parts.find(part => part instanceof vscode.LanguageModelToolCallPart);
    expect(part?.input).toEqual(input);
    (part!.input as typeof input).values[1] = 0;
    expect(state(current.parts).claude).toEqual([tool]);
  });

  it('preserves signed and redacted blocks exactly through full response, host history and the second request', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(json({ content: blocks, stop_reason: 'tool_use' }))
      .mockResolvedValueOnce(json({ content: [{ type: 'text', text: 'Done.' }], stop_reason: 'end_turn' }));
    const first = context('messages');
    await provideClaudeResponse(first);
    expect(state(first.parts).claude).toEqual(blocks);
    const metadataIndex = first.parts.findIndex(part => !!(part as unknown as { metadata?: Record<string, unknown> }).metadata?.[PROTOCOL_REPLAY_METADATA_KEY]);
    const toolIndex = first.parts.findIndex(part => part instanceof vscode.LanguageModelToolCallPart);
    expect(metadataIndex).toBeLessThan(toolIndex);
    const second = context('messages');
    second.messages = snapshotChatRequest([user(text('first question')), assistant(...first.parts), user(toolResult())] as never);
    await provideClaudeResponse(second);
    expect(request(fetch, 1).messages[1]).toEqual({ role: 'assistant', content: blocks });
    expect(request(fetch, 1).messages[2].content[0]).toMatchObject({ type: 'tool_result', tool_use_id: 'call_1' });
    expect(JSON.stringify(first.debug.mock.calls)).not.toContain('SIG-A');
    expect(JSON.stringify(first.debug.mock.calls)).not.toContain('REDACTED_OPAQUE');
  });

  it('joins signature_delta fragments and preserves the original content block order', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(sse([
      { type: 'message_start' },
      { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: ' Exact\nthought ' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'SIG-' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'A==\n' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'content_block_start', index: 1, content_block: blocks[1] },
      { type: 'content_block_stop', index: 1 },
      { type: 'content_block_start', index: 2, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 2, delta: { type: 'text_delta', text: 'Checking.' } },
      { type: 'content_block_stop', index: 2 },
      { type: 'content_block_start', index: 3, content_block: { type: 'tool_use', id: 'call_1', name: 'ping', input: {} } },
      { type: 'content_block_delta', index: 3, delta: { type: 'input_json_delta', partial_json: '{"q":"docs"}' } },
      { type: 'content_block_stop', index: 3 },
      { type: 'message_delta', delta: { stop_reason: 'tool_use' } },
      { type: 'message_stop' },
    ]));
    const current = context('messages');
    await provideClaudeResponse(current);
    expect(state(current.parts).claude).toEqual(blocks);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('does not publish a tool or state if the signed thinking block is incomplete', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(sse([
      { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'partial' } },
      { type: 'content_block_start', index: 1, content_block: blocks[3] },
      { type: 'content_block_stop', index: 1 },
    ]));
    const current = context('messages');
    await expect(provideClaudeResponse(current)).rejects.toThrow();
    expect(current.parts.some(part => part instanceof vscode.LanguageModelToolCallPart)).toBe(false);
    expect(current.parts.some(part => !!(part as unknown as { metadata?: unknown }).metadata)).toBe(false);
  });

  it('does not execute completed-looking tools when the model ends at max_tokens', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(json({ content: blocks, stop_reason: 'max_tokens' }));
    const current = context('messages');
    await expect(provideClaudeResponse(current)).rejects.toThrow('truncated (max_tokens)');
    expect(current.parts.filter(part => part instanceof vscode.LanguageModelTextPart).map(part => part.value).join('')).toBe('Checking.');
    expect(current.parts.some(part => part instanceof vscode.LanguageModelToolCallPart)).toBe(false);
    expect(current.parts.some(part => !!(part as unknown as { metadata?: unknown }).metadata)).toBe(false);
  });

  it.each(['message_stop', '[DONE]'])('never publishes tools or replay metadata when %s lacks a stop reason', async terminal => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(sse([
      { type: 'content_block_start', index: 0, content_block: blocks[2] },
      { type: 'content_block_stop', index: 0 },
      { type: 'content_block_start', index: 1, content_block: blocks[3] },
      { type: 'content_block_stop', index: 1 },
      terminal === '[DONE]' ? '[DONE]' : { type: terminal },
    ]));
    const current = context('messages');
    await expect(provideClaudeResponse(current)).rejects.toThrow();
    expect(current.parts.filter(part => part instanceof vscode.LanguageModelTextPart).map(part => part.value).join('')).toBe('Checking.');
    expect(current.parts.some(part => part instanceof vscode.LanguageModelToolCallPart)).toBe(false);
    expect(current.parts.some(part => !!(part as unknown as { metadata?: unknown }).metadata)).toBe(false);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it.each(['max_tokens', 'model_context_window_exceeded', 'pause_turn'])('preserves text while discarding fine-grained partial JSON on %s', async stop_reason => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(sse([
      { type: 'content_block_start', index: 0, content_block: blocks[2] },
      { type: 'content_block_stop', index: 0 },
      { type: 'content_block_start', index: 1, content_block: { type: 'thinking', thinking: 'unfinished thought' } },
      { type: 'content_block_stop', index: 1 },
      { type: 'content_block_start', index: 2, content_block: { ...blocks[3], input: {} } },
      { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"q":"unfinished' } },
      { type: 'content_block_stop', index: 2 },
      { type: 'message_delta', delta: { stop_reason } },
      { type: 'message_stop' },
    ]));
    const current = context('messages');
    await expect(provideClaudeResponse(current)).rejects.toThrow(stop_reason === 'pause_turn' ? 'continuation is unsupported' : `truncated (${stop_reason})`);
    expect(current.parts.filter(part => part instanceof vscode.LanguageModelTextPart).map(part => part.value).join('')).toBe('Checking.');
    expect(current.parts.some(part => part instanceof vscode.LanguageModelToolCallPart)).toBe(false);
    expect(current.parts.some(part => !!(part as unknown as { metadata?: unknown }).metadata)).toBe(false);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('preserves an empty thinking block with its signature through DONE compatibility', async () => {
    const emptyThinking = { type: 'thinking', thinking: '', signature: 'OPAQUE_EMPTY_THOUGHT' };
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(sse([
      { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: emptyThinking.signature } },
      { type: 'content_block_stop', index: 0 },
      { type: 'content_block_start', index: 1, content_block: blocks[3] },
      { type: 'content_block_stop', index: 1 },
      { type: 'message_delta', delta: { stop_reason: 'tool_use' } },
      '[DONE]',
    ])).mockResolvedValueOnce(json({ content: [{ type: 'text', text: 'Done.' }], stop_reason: 'end_turn' }));
    const first = context('messages');
    await provideClaudeResponse(first);
    expect(state(first.parts).claude).toEqual([emptyThinking, blocks[3]]);
    expect(first.parts.filter(part => part instanceof vscode.LanguageModelToolCallPart)).toHaveLength(1);
    const next = context('messages');
    next.messages = snapshotChatRequest([user(text('first question')), assistant(...first.parts), user(toolResult())] as never);
    await provideClaudeResponse(next);
    expect(request(fetch, 1).messages[1].content).toEqual([emptyThinking, blocks[3]]);
  });

  it('rejects signed tool history from a different model or credential identity', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(json({ content: blocks, stop_reason: 'tool_use' }));
    const first = context('messages');
    await provideClaudeResponse(first);
    const second = context('messages', {}, B);
    second.messages = snapshotChatRequest([assistant(...first.parts), user(toolResult())] as never);
    await expect(provideClaudeResponse(second)).rejects.toThrow(/different|matching signed state/);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('rejects changes to visible history instead of silently replaying stale content', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(json({ content: blocks, stop_reason: 'tool_use' }));
    const first = context('messages');
    await provideClaudeResponse(first);
    const altered = first.parts.map(part => part instanceof vscode.LanguageModelTextPart ? text('edited') : part);
    const snapshot = snapshotChatRequest([assistant(...altered), user(toolResult())] as never);
    expect(() => convertClaudeMessages(snapshot, { supportsImageInput: false, protocolIdentity: A })).toThrow('no longer matches');
  });

  it('sends adaptive + output_config.effort without budget_tokens', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(json({ content: [{ type: 'text', text: 'answer' }] }));
    const current = context('messages', { claude: { thinkingMode: 'adaptive', reasoningEfforts: ['low', 'high'] } });
    current.options = snapshotChatResponseOptions({ toolMode: vscode.LanguageModelChatToolMode.Auto, modelOptions: { reasoningEffort: 'low' } });
    await provideClaudeResponse(current);
    expect(request(fetch, 0)).toMatchObject({ thinking: { type: 'adaptive' }, output_config: { effort: 'low' } });
    expect(request(fetch, 0).thinking).not.toHaveProperty('budget_tokens');
  });
});

describe('DeepSeek Chat reasoning history', () => {
  it('replays every assistant turn, including a plain-text turn before tools were present', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(json({ choices: [{ message: { content: 'answer one', reasoning_content: 'THOUGHT_ONE' }, finish_reason: 'stop' }] }))
      .mockResolvedValueOnce(json({ choices: [{ message: { content: '', reasoning_content: 'THOUGHT_TWO', tool_calls: [{
        id: 'call_1', type: 'function', function: { name: 'ping', arguments: '{"q":"docs"}' },
      }] }, finish_reason: 'tool_calls' }] }))
      .mockResolvedValueOnce(json({ choices: [{ message: { content: 'done', reasoning_content: 'THOUGHT_THREE' }, finish_reason: 'stop' }] }));
    const first = context('chat-completions', { openai: { replayReasoningContent: true } });
    first.options = snapshotChatResponseOptions({ toolMode: vscode.LanguageModelChatToolMode.Auto });
    await provideOpenAIResponse(first);
    const history = [user(text('one')), assistant(...first.parts), user(text('two'))];
    const second = context('chat-completions', { openai: { replayReasoningContent: true } });
    second.messages = snapshotChatRequest(history as never);
    await provideOpenAIResponse(second);
    expect(request(fetch, 1).messages[1]).toMatchObject({ role: 'assistant', content: 'answer one', reasoning_content: 'THOUGHT_ONE' });
    const third = context('chat-completions', { openai: { replayReasoningContent: true } });
    third.messages = snapshotChatRequest([...history, assistant(...second.parts), user(toolResult())] as never);
    await provideOpenAIResponse(third);
    expect(request(fetch, 2).messages.filter((message: { role: string }) => message.role === 'assistant').map((message: { reasoning_content: string }) => message.reasoning_content))
      .toEqual(['THOUGHT_ONE', 'THOUGHT_TWO']);
  });
  it('keeps reasoning_content out of normal Chat requests without the explicit capability', () => {
    const messages = snapshotChatRequest([assistant(new LanguageModelThinkingPart('old thought'), text('answer'))] as never);
    expect(convertMessages(messages, false)[0]).not.toHaveProperty('reasoning_content');
    expect(convertMessages(messages, false, false, true)[0].reasoning_content).toBe('old thought');
  });
});

describe('Chat tool call settlement', () => {
  const batch = { choices: [{ delta: { tool_calls: [{ index: 0, id: 'one', type: 'function',
    function: { name: 'ping', arguments: '{}' } }] }, finish_reason: 'tool_calls' }] };

  it.each([batch, { error: { message: 'fixture failure' } }, { choices: [{ finish_reason: 'length' }] }])(
    'rejects late or repeated frames before tool publication (%j)', async frame => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(sse([batch, frame, '[DONE]']));
      const current = context('chat-completions');
      await expect(provideOpenAIResponse(current)).rejects.toThrow();
      expect(current.parts.some(part => part instanceof vscode.LanguageModelToolCallPart)).toBe(false);
    });

  it('accepts late usage and duplicate empty finish markers without replaying the tool', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(sse([batch, { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
      { choices: [], usage: { prompt_tokens: 80, completion_tokens: 5 } }, '[DONE]']));
    const current = context('chat-completions');
    await provideOpenAIResponse(current);
    expect(current.parts.filter(part => part instanceof vscode.LanguageModelToolCallPart)).toHaveLength(1);
    expect(current.parts.some(part => part instanceof vscode.LanguageModelDataPart && part.mimeType === 'usage')).toBe(true);
  });
});

describe('Responses phase and message boundaries', () => {
  it.each(['json', 'stream'])('rejects duplicate Chat tool IDs before the first host callback (%s)', async mode => {
    const call = { id: 'duplicate', type: 'function', function: { name: 'ping', arguments: '{}' } };
    const response = mode === 'json' ? json({ choices: [{ message: { tool_calls: [call, call] }, finish_reason: 'tool_calls' }] })
      : sse([{ choices: [{ delta: { tool_calls: [{ ...call, index: 0 }, { ...call, index: 1 }] }, finish_reason: 'tool_calls' }] }, '[DONE]']);
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(response);
    const current = context('chat-completions');
    await expect(provideOpenAIResponse(current)).rejects.toThrow();
    expect(current.parts.some(part => part instanceof vscode.LanguageModelToolCallPart)).toBe(false);
  });

  it.each(['item.done', 'terminal-only'])('preserves commentary preceding a streamed final answer (%s)', async mode => {
    const first = { type: 'message', id: 'm1', role: 'assistant', phase: 'commentary', content: [{ type: 'output_text', text: 'First. ' }] };
    const last = { type: 'message', id: 'm2', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: 'Second.' }] };
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(sse([
      ...(mode === 'item.done' ? [{ type: 'response.output_item.done', output_index: 0, item: first }] : []),
      { type: 'response.output_text.delta', output_index: 1, content_index: 0, item_id: 'm2', delta: 'Second.' },
      { type: 'response.completed', response: { status: 'completed', output: [first, last] } },
    ]));
    const current = context('responses');
    await provideResponsesResponse(current);
    expect(current.parts.filter(part => part instanceof vscode.LanguageModelTextPart).map(part => part.value).join('')).toBe('First. Second.');
    expect(state(current.parts).responses).toEqual([first, last]);
  });

  it.each([false, true])('delivers the terminal reasoning summary once (with preceding delta=%s)', async withDelta => {
    const item = { type: 'reasoning', id: 'rs', summary: [{ type: 'summary_text', text: 'Visible summary' }] };
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(sse([
      ...(withDelta ? [{ type: 'response.reasoning_summary_text.delta', output_index: 0, summary_index: 0, delta: 'Visible ' }] : []),
      { type: 'response.completed', response: { status: 'completed', output: [item] } },
    ]));
    const current = context('responses');
    await provideResponsesResponse(current);
    expect(current.parts.filter(part => part instanceof LanguageModelThinkingPart).map(part => part.value).flat().join('')).toBe('Visible summary');
    expect(state(current.parts).responses).toEqual([item]);
  });

  const output = [
    { id: 'm1', type: 'message', role: 'assistant', phase: 'commentary', status: 'completed', content: [{ type: 'output_text', text: 'first' }] },
    { id: 'm2', type: 'message', role: 'assistant', phase: 'commentary', status: 'completed', content: [{ type: 'output_text', text: ' second' }] },
    { id: 'fc1', type: 'function_call', call_id: 'call_1', name: 'ping', arguments: '{"q":"docs"}', status: 'completed' },
  ];
  it('preserves a pure-text commentary message and two separate messages in the second request', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(json({ status: 'completed', output }))
      .mockResolvedValueOnce(json({ status: 'completed', output: [{ type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: 'done' }] }] }));
    const first = context('responses');
    await provideResponsesResponse(first);
    const second = context('responses');
    second.messages = snapshotChatRequest([user(text('question')), assistant(...first.parts), user(toolResult())] as never);
    await provideResponsesResponse(second);
    expect(request(fetch, 1).input.slice(1, 4)).toEqual(output);
  });
  it('uses the phase from added when done/terminal omit it, and never invents a phase', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(sse([
      { type: 'response.output_item.added', output_index: 0, item: { id: 'm', type: 'message', role: 'assistant', phase: 'commentary', content: [] } },
      { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'answer' },
      { type: 'response.output_item.done', output_index: 0, item: { id: 'm', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'answer' }] } },
      { type: 'response.completed', response: { status: 'completed' } },
    ]));
    const current = context('responses');
    await provideResponsesResponse(current);
    expect(state(current.parts).responses?.[0]).toMatchObject({ phase: 'commentary' });
    const snapshot = snapshotChatRequest([assistant(text('no phase'))] as never);
    expect(convertResponsesInput(snapshot, false, false, true).input[0]).not.toHaveProperty('phase');
  });

  it('publishes text from a terminal snapshot once and retains it for replay', async () => {
    const answer = { id: 'm', type: 'message', role: 'assistant', phase: 'final_answer',
      content: [{ type: 'output_text', text: 'answer' }] };
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(sse([
      { type: 'response.completed', response: { status: 'completed', output: [answer] } },
    ]));
    const current = context('responses');
    await provideResponsesResponse(current);
    expect(current.parts.filter(part => part instanceof vscode.LanguageModelTextPart)).toEqual([text('answer')]);
    expect(state(current.parts)).toMatchObject({ displayText: 'answer', responses: [answer] });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('publishes a completed message when the terminal event omits the output', async () => {
    const answer = { id: 'm', type: 'message', role: 'assistant', phase: 'final_answer',
      content: [{ type: 'output_text', text: 'answer' }] };
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(sse([
      { type: 'response.output_item.done', output_index: 0, item: answer },
      { type: 'response.completed', response: { status: 'completed', output: [] } },
    ]));
    const current = context('responses');
    await provideResponsesResponse(current);
    expect(current.parts.filter(part => part instanceof vscode.LanguageModelTextPart)).toEqual([text('answer')]);
    expect(state(current.parts)).toMatchObject({ displayText: 'answer', responses: [answer] });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it.each([
    { type: 'response.output_text.done', text: 'answer' },
    { type: 'response.content_part.done', part: { type: 'output_text', text: 'answer' } },
  ])('recovers text from $type when the response snapshots contain empty text', async (doneEvent) => {
    const reasoning = { type: 'reasoning', id: 'rs', summary: [] };
    const message = { id: 'm', type: 'message', role: 'assistant', phase: 'final_answer',
      content: [{ type: 'output_text', text: '' }] };
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(sse([
      { type: 'response.output_item.added', output_index: 0, item: reasoning },
      { type: 'response.output_item.done', output_index: 0, item: reasoning },
      { type: 'response.output_item.added', output_index: 1, item: message },
      { ...doneEvent, output_index: 1, item_id: 'm', content_index: 0 },
      { type: 'response.output_item.done', output_index: 1, item: message },
      { type: 'response.completed', response: { output: [reasoning, message] } },
    ]));
    const current = context('responses');
    await provideResponsesResponse(current);
    expect(current.parts.filter(part => part instanceof vscode.LanguageModelTextPart)).toEqual([text('answer')]);
    expect(state(current.parts)).toMatchObject({ displayText: 'answer', responses: [
      reasoning, { ...message, content: [{ type: 'output_text', text: 'answer' }] },
    ] });
  });

  it('uses the final nonempty text exactly once after deltas and finalized part events', async () => {
    const message = { id: 'm', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'answer' }] };
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(sse([
      { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'an' },
      { type: 'response.output_text.done', output_index: 0, content_index: 0, text: 'ans' },
      { type: 'response.completed', response: { output: [message] } },
    ]));
    const current = context('responses');
    await provideResponsesResponse(current);
    expect(current.parts.filter(part => part instanceof vscode.LanguageModelTextPart).map(part => part.value).join('')).toBe('answer');
    expect(state(current.parts).responses).toEqual([message]);
  });

  it.each([true, false])('logs only ordered event types and raw completed output counts with debug=%s', async (debug) => {
    const privateType = 'sk-example-private-value';
    const reasoning = { type: 'reasoning', id: 'rs_1', encrypted_content: 'private-reasoning-state' };
    const frames = [
      'event: response.created\r\ndata: {"type":"response.created"}\r\n\r\n',
      `data: ${JSON.stringify({ type: 'response.output_item.added', output_index: 0, item: reasoning })}\n\n`,
      `data: ${JSON.stringify({ type: 'response.output_item.added', output_index: 1, item: { ...reasoning, id: 'rs_2' } })}\n\n`,
      `event: ${privateType}\ndata: ${JSON.stringify({ type: privateType, delta: 'private-response-text' })}\n\n`,
      `data: ${JSON.stringify({ type: 'response.completed', response: { output: [
        reasoning, { ...reasoning, id: 'rs_2' }, { type: 'function_call_output', output: 'private-tool-output' },
        { type: privateType },
      ] } })}\n\n`,
    ];
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(frames.join(''), {
      headers: { 'content-type': 'text/event-stream' },
    }));
    const current = context('responses');
    current.config.debug = debug;

    await expect(provideResponsesResponse(current)).rejects.toThrow('without any text, reasoning, or tool calls');
    const log = current.debug.mock.calls.map(([, message]) => String(message)).find(message => message.includes('request failed:')) ?? '';
    const trace = / sseTrace=(\{.*\}) error=RelayStreamError/u.exec(log)?.[1];
    if (!debug) {
      expect(trace).toBeUndefined();
      return;
    }
    expect(JSON.parse(trace ?? 'null')).toEqual({
      events: [
        { type: 'response.created', sseEvent: 'response.created', count: 1 },
        { type: 'response.output_item.added', count: 2 },
        { type: 'unknown', sseEvent: 'unknown', count: 1 },
        { type: 'response.completed', count: 1 },
      ],
      completedOutput: { reasoning: 2, function_call_output: 1, unknown: 1 },
    });
    expect(log).not.toMatch(/private-value|private-reasoning-state|private-response-text|private-tool-output/u);
  });

  it('retains reasoning delta through empty done and terminal reasoning items', () => {
    const collector = new ResponsesReplayCollector();
    collector.consume({ type: 'response.output_item.added', output_index: 0, item: { type: 'reasoning', id: 'rs', summary: [] } });
    collector.consume({ type: 'response.reasoning_text.delta', output_index: 0, content_index: 0, delta: 'FULL_REASONING' });
    collector.consume({ type: 'response.output_item.done', output_index: 0, item: { type: 'reasoning', id: 'rs', summary: [] } });
    collector.consume({ type: 'response.output_item.done', output_index: 1, item: { type: 'function_call', call_id: 'call_1', name: 'ping', arguments: '{}' } });
    const items = collector.finish([{ type: 'reasoning', id: 'rs', summary: [] }, { type: 'function_call', call_id: 'call_1', name: 'ping', arguments: '{}' }]);
    const replay: ProtocolReplayState = { version: 1, apiType: 'responses', identity: A, displayText: '', responses: items };
    const snapshot = snapshotChatRequest([assistant(new LanguageModelThinkingPart('', undefined, { [PROTOCOL_REPLAY_METADATA_KEY]: replay }), new vscode.LanguageModelToolCallPart('call_1', 'ping', {}))] as never);
    expect(convertResponsesInput(snapshot, false, true, true, false, A).input[0]).toMatchObject({ type: 'reasoning', content: [{ type: 'reasoning_text', text: 'FULL_REASONING' }] });
  });
  it('keeps reasoning text without forwarding an unrequested opaque payload', () => {
    const item = { type: 'reasoning' as const, id: 'rs', summary: [], encrypted_content: 'opaque',
      content: [{ type: 'reasoning_text' as const, text: 'reason' }] };
    const replay: ProtocolReplayState = { version: 1, identity: A, apiType: 'responses', displayText: '', responses: [item] };
    const snapshot = snapshotChatRequest([assistant(new LanguageModelThinkingPart('', undefined,
      { [PROTOCOL_REPLAY_METADATA_KEY]: replay }))] as never);
    const plain = convertResponsesInput(snapshot, false, true, true, false, A);
    expect(plain.input).toEqual([{ type: 'reasoning', id: 'rs', summary: [], content: item.content }]);
    expect(convertResponsesInput(snapshot, false, true, true, true, A).input).toEqual([item]);
    expect(convertResponsesInput(snapshot, false, false, true, false, A).input).toEqual([]);
  });

  it('does not replay encrypted state through either a bound or old unbound carrier after identity changes', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(json({ status: 'completed', output: [
      { type: 'reasoning', id: 'rs_A', encrypted_content: 'OPAQUE_A', summary: [] },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'answer' }] },
    ] }));
    const first = context('responses', { openai: { encryptedReasoning: true } });
    await provideResponsesResponse(first);
    const legacy = new LanguageModelThinkingPart('', 'rs_A', { weavenetResponsesReasoning: { encryptedContent: 'OPAQUE_A', summary: [] } });
    const snapshot = snapshotChatRequest([assistant(...first.parts, legacy)] as never);
    expect(JSON.stringify(convertResponsesInput(snapshot, false, false, true, true, B))).not.toContain('OPAQUE_A');
    const oldToolHistory = snapshotChatRequest([assistant(legacy, new vscode.LanguageModelToolCallPart('call_1', 'ping', {}))] as never);
    expect(() => convertResponsesInput(oldToolHistory, false, false, true, true, B)).toThrow('Unbound encrypted');
  });
  it('does not publish tools or encrypted reasoning from an incomplete response', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(json({ status: 'incomplete', output: [
      { type: 'reasoning', id: 'rs', encrypted_content: 'PARTIAL_OPAQUE', summary: [] }, ...output,
    ] }));
    const current = context('responses', { openai: { encryptedReasoning: true } });
    await expect(provideResponsesResponse(current)).rejects.toThrow('truncated (incomplete)');
    expect(current.parts.filter(part => part instanceof vscode.LanguageModelTextPart).map(part => part.value).join('')).toBe('first second');
    expect(current.parts.some(part => part instanceof vscode.LanguageModelToolCallPart)).toBe(false);
    expect(current.parts.some(part => !!(part as unknown as { metadata?: unknown }).metadata)).toBe(false);
  });
});

describe('Chat truncated completion failures', () => {
  it.each(['length', 'content_filter'])('retains partial text but rejects JSON %s before publishing tools', async finish_reason => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(json({ choices: [{ message: {
      content: 'partial answer', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'ping', arguments: '{}' } }],
    }, finish_reason }] }));
    const current = context('chat-completions', { openai: { replayReasoningContent: true } });
    await expect(provideOpenAIResponse(current)).rejects.toThrow(`truncated (${finish_reason})`);
    expect(current.parts.filter(part => part instanceof vscode.LanguageModelTextPart).map(part => part.value).join('')).toBe('partial answer');
    expect(current.parts.some(part => part instanceof vscode.LanguageModelToolCallPart)).toBe(false);
    expect(current.parts.some(part => !!(part as unknown as { metadata?: unknown }).metadata)).toBe(false);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it.each(['length', 'content_filter'])('rejects streaming %s even when reasoning replay is disabled', async finish_reason => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(sse([
      { choices: [{ delta: { content: 'partial answer' } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'ping', arguments: '{"q":"partial' } }] } }] },
      { choices: [{ delta: {}, finish_reason }] }, '[DONE]',
    ]));
    const current = context('chat-completions');
    await expect(provideOpenAIResponse(current)).rejects.toThrow(`truncated (${finish_reason})`);
    expect(current.parts.filter(part => part instanceof vscode.LanguageModelTextPart).map(part => part.value).join('')).toBe('partial answer');
    expect(current.parts.some(part => part instanceof vscode.LanguageModelToolCallPart)).toBe(false);
    expect(fetch).toHaveBeenCalledOnce();
  });
});

it('reads final usage after a Chat truncation marker before surfacing failure', async () => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(sse([
    { choices: [{ delta: { content: 'partial answer' } }] },
    { choices: [{ delta: {}, finish_reason: 'length' }] },
    { choices: [], usage: { prompt_tokens: 120, completion_tokens: 7 } }, '[DONE]',
  ]));
  const current = context('chat-completions');
  await expect(provideOpenAIResponse(current)).rejects.toThrow('truncated (length)');
  const usage = current.parts.find(part => part instanceof vscode.LanguageModelDataPart && part.mimeType === 'usage');
  expect(usage).toBeDefined();
  expect(JSON.parse(Buffer.from((usage as vscode.LanguageModelDataPart).data).toString('utf8')))
    .toEqual({ prompt_tokens: 120, completion_tokens: 7, total_tokens: 127 });
});

describe('protocol state coherence and cancellation', () => {
  it.each(['messages', 'chat-completions', 'responses'] as const)('rejects hidden payload text that does not match visible text for %s', (apiType) => {
    const replay: ProtocolReplayState = { version: 1, identity: A, apiType, displayText: 'VISIBLE',
      ...(apiType === 'messages' ? { claude: [{ type: 'text' as const, text: 'HIDDEN' }] } : {}),
      ...(apiType === 'chat-completions' ? { chat: { role: 'assistant' as const, content: 'HIDDEN', reasoning_content: 'reason' } } : {}),
      ...(apiType === 'responses' ? { responses: [{ type: 'message' as const, role: 'assistant' as const, content: [{ type: 'output_text' as const, text: 'HIDDEN' }] }] } : {}),
    };
    const snapshot = snapshotChatRequest([assistant(text('VISIBLE'), new LanguageModelThinkingPart('', undefined, { [PROTOCOL_REPLAY_METADATA_KEY]: replay }))] as never);
    const convert = () => apiType === 'messages' ? convertClaudeMessages(snapshot, { supportsImageInput: false, protocolIdentity: A })
      : apiType === 'chat-completions' ? convertMessages(snapshot, false, false, true, A) : convertResponsesInput(snapshot, false, false, true, false, A);
    expect(convert).toThrow('no longer matches');
  });

  it('rejects conflicting completed text before publishing any pending tool', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(sse([
      { type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'm', role: 'assistant', phase: 'commentary', content: [] } },
      { type: 'response.output_text.delta', output_index: 0, delta: 'VISIBLE' },
      { type: 'response.output_item.done', output_index: 0, item: { type: 'message', id: 'm', role: 'assistant', content: [{ type: 'output_text', text: 'HIDDEN' }] } },
      { type: 'response.output_item.done', output_index: 1, item: { type: 'function_call', call_id: 'call_1', name: 'ping', arguments: '{}' } },
      { type: 'response.completed', response: { status: 'completed' } },
    ]));
    const current = context('responses');
    await expect(provideResponsesResponse(current)).rejects.toThrow();
    expect(current.parts.some(part => part instanceof vscode.LanguageModelToolCallPart)).toBe(false);
    expect(current.parts.some(part => !!(part as unknown as { metadata?: unknown }).metadata)).toBe(false);
  });

  it('rejects duplicate tool IDs before publishing a batch', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(json({ status: 'completed', output: [
      { type: 'function_call', call_id: 'dup', name: 'ping', arguments: '{}' },
      { type: 'function_call', call_id: 'dup', name: 'ping', arguments: '{}' },
    ] }));
    const current = context('responses');
    await expect(provideResponsesResponse(current)).rejects.toThrow();
    expect(current.parts.some(part => part instanceof vscode.LanguageModelToolCallPart)).toBe(false);
  });

  it.each([true, false])('rejects a tool batch with an oversized second ID even when replay=%s', async includeEncryptedThinking => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(json({ status: 'completed', output: [
      { type: 'function_call', call_id: 'first', name: 'ping', arguments: '{}' },
      { type: 'function_call', call_id: '界'.repeat(171), name: 'ping', arguments: '{}' },
    ] }));
    const current = context('responses');
    current.options = { ...current.options, includeEncryptedThinking };
    await expect(provideResponsesResponse(current)).rejects.toThrow('512 UTF-8 bytes');
    expect(current.parts).toEqual([]);
  });

  it('enforces the metadata state bound before tools are released', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(json({ choices: [{ message: {
      content: 'x'.repeat(4 * 1024 * 1024 + 1), reasoning_content: 'reason',
      tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'ping', arguments: '{}' } }],
    }, finish_reason: 'tool_calls' }] }));
    const current = context('chat-completions', { openai: { replayReasoningContent: true } });
    await expect(provideOpenAIResponse(current)).rejects.toThrow();
    expect(current.parts.some(part => part instanceof vscode.LanguageModelToolCallPart)).toBe(false);
    expect(current.parts.some(part => !!(part as unknown as { metadata?: unknown }).metadata)).toBe(false);
  });

  it('does not store state or publish pending tools after cancellation', async () => {
    const source = new vscode.CancellationTokenSource();
    const current = context('responses');
    current.token = source.token;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      source.cancel();
      return json({ status: 'completed', output: [{ type: 'function_call', call_id: 'call_1', name: 'ping', arguments: '{}' }] });
    });
    await expect(provideResponsesResponse(current)).rejects.toBeInstanceOf(vscode.CancellationError);
    expect(current.parts.some(part => part instanceof vscode.LanguageModelToolCallPart)).toBe(false);
    expect(current.parts.some(part => !!(part as unknown as { metadata?: unknown }).metadata)).toBe(false);
  });
});
