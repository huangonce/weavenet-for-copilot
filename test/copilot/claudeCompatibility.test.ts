import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import { snapshotChatRequest } from '../../src/copilot/canonicalRequest';
import { provideClaudeResponse } from '../../src/copilot/claudeResponse';
import { toChatInformation, toRoutedModel } from '../../src/relay/models';
import { createProtocolContext, jsonResponse, requestBody } from '../support/protocol';

const user = vscode.LanguageModelChatMessage.User('question');
const answer = { content: [{ type: 'text', text: 'answer' }], stop_reason: 'end_turn' };

function context() {
  return createProtocolContext('messages', { toolCalling: true }, [user], {
    toolMode: vscode.LanguageModelChatToolMode.Auto,
    tools: [{ name: 'ping', description: 'test tool' }],
  });
}

beforeEach(() => {
  vi.spyOn(vscode.workspace, 'getConfiguration').mockReturnValue({ get: () => undefined } as never);
});
afterEach(() => vi.restoreAllMocks());

describe('Claude Messages thinking and tool continuations', () => {
  it.each([
    { partial: '', input: {}, expected: {} },
    { partial: '  ', input: { q: 'initial' }, expected: { q: 'initial' } },
    { partial: '{"q":"streamed"}', input: {}, expected: { q: 'streamed' } },
  ])('keeps tool arguments in sync with signed replay for $partial', async ({ partial, input, expected }) => {
    const signed = { type: 'thinking', thinking: '', signature: 'signature-only' };
    const tool = { type: 'tool_use', id: 'call_1', name: 'ping', input };
    const events = [
      { type: 'content_block_start', index: 0, content_block: signed },
      { type: 'content_block_stop', index: 0 },
      { type: 'content_block_start', index: 1, content_block: tool },
      { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: partial } },
      { type: 'content_block_stop', index: 1 },
      { type: 'message_delta', delta: { stop_reason: 'tool_use' } },
      { type: 'message_stop' },
    ];
    const response = new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''),
      { headers: { 'content-type': 'text/event-stream' } });
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(response).mockResolvedValueOnce(jsonResponse(answer));
    const first = context();
    first.routedModel = toRoutedModel({ id: 'implicit-thinking', capabilities: { tool_calling: true,
      thinking: { supported: true, types: { enabled: { supported: false }, adaptive: { supported: false } } } } }, 'messages');
    await provideClaudeResponse(first);
    expect(first.parts.filter(part => part instanceof vscode.LanguageModelToolCallPart)).toEqual([
      new vscode.LanguageModelToolCallPart('call_1', 'ping', expected),
    ]);
    const next = context();
    next.routedModel = first.routedModel;
    next.messages = snapshotChatRequest([user, { role: vscode.LanguageModelChatMessageRole.Assistant, name: undefined, content: first.parts },
      { role: vscode.LanguageModelChatMessageRole.User, name: undefined,
        content: [new vscode.LanguageModelToolResultPart('call_1', [new vscode.LanguageModelTextPart('ok')])] }]);
    await provideClaudeResponse(next);
    expect(requestBody(fetch, 0).thinking).toBeUndefined();
    expect(requestBody(fetch, 1).thinking).toBeUndefined();
    expect(requestBody(fetch, 1).messages[1].content).toEqual([signed, { ...tool, input: expected }]);
  });

  it.each([
    { label: 'generic reasoning', capabilities: { reasoning: true }, expected: undefined },
    { label: 'implicit thinking', capabilities: { thinking: { supported: true } }, expected: undefined },
    { label: 'manual', capabilities: { claude: { thinkingMode: 'manual' } }, expected: { type: 'enabled', budget_tokens: 8192 } },
    { label: 'adaptive', capabilities: { thinking: { types: { adaptive: { supported: true } } } }, expected: { type: 'adaptive' } },
  ])('constructs the request and picker using $label capabilities', async ({ capabilities, expected }) => {
    const current = context();
    current.routedModel = toRoutedModel({ id: 'fixture', capabilities }, 'messages');
    const info = toChatInformation(current.routedModel, current.config, true);
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(answer));
    await provideClaudeResponse(current);
    expect(requestBody(fetch).thinking).toEqual(expected);
    if (expected) expect(info.configurationSchema).toHaveProperty('properties.reasoningEffort');
    else {
      expect(requestBody(fetch)).not.toHaveProperty('output_config');
      expect(info.configurationSchema).toBeUndefined();
    }
  });
});
