import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import { provideClaudeResponse } from '../../src/copilot/claudeResponse';
import { createProtocolContext, jsonResponse } from '../support/protocol';

const usage = { input_tokens: 3, cache_read_input_tokens: 1, cache_creation_input_tokens: 0, output_tokens: 5 };
const partial = { type: 'text', text: 'private partial response' };
const pendingTool = { type: 'tool_use', id: 'call_1', name: 'ping', input: { value: 'private tool input' } };

function refusalStream(content: readonly object[]): Response {
  const events = [
    { type: 'message_start', message: { role: 'assistant', content: [] } },
    ...content.flatMap((content_block, index) => [
      { type: 'content_block_start', index, content_block },
      { type: 'content_block_stop', index },
    ]),
    { type: 'message_delta', delta: { stop_reason: 'refusal' }, usage },
    { type: 'message_stop' },
  ];
  return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''),
    { headers: { 'content-type': 'text/event-stream' } });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(vscode.workspace, 'getConfiguration').mockReturnValue({ get: () => undefined } as never);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe.each(['JSON', 'SSE'])('Claude %s refusal', transport => {
  it.each([
    { name: 'empty content', content: [] },
    { name: 'pending text', content: [partial] },
    { name: 'pending tool and unsigned thinking', content: [partial, { type: 'thinking', thinking: 'private thought' }, pendingTool] },
  ])('blocks $name, discards pending output, and reports usage exactly once', async ({ content }) => {
    const response = transport === 'JSON' ? jsonResponse({ stop_reason: 'refusal', content, usage }) : refusalStream(content);
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(response);
    const current = createProtocolContext('messages', { toolCalling: true }, [vscode.LanguageModelChatMessage.User('question')],
      { tools: [{ name: 'ping', description: 'test tool' }], toolMode: vscode.LanguageModelChatToolMode.Auto });
    current.config.debug = true;

    await expect(provideClaudeResponse(current)).rejects.toMatchObject({
      code: 'Blocked', message: 'Claude declined this request. Please revise your message.',
    });
    vi.runAllTimers();
    expect(fetch).toHaveBeenCalledOnce();
    expect(current.parts).toHaveLength(1);
    const [part] = current.parts;
    expect(part).toMatchObject({ mimeType: 'usage' });
    expect(JSON.parse(Buffer.from((part as vscode.LanguageModelDataPart).data).toString())).toMatchObject({
      prompt_tokens: 4, completion_tokens: 5, total_tokens: 9,
    });
    const logs = current.debug.mock.calls.map(([, message]) => String(message)).join('\n');
    expect(logs).toContain('Claude request failed:');
    expect(logs).toContain('refusals:1');
    expect(logs).not.toMatch(/private|Claude request completed:|empty-response/);
  });
});
