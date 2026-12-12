import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import { provideResponsesResponse } from '../../src/copilot/openaiResponse';
import { snapshotChatRequest } from '../../src/copilot/canonicalRequest';
import { createProtocolContext, jsonResponse, requestBody } from '../support/protocol';
import { LanguageModelThinkingPart } from '../support/vscode.mock';

const question = vscode.LanguageModelChatMessage.User('fixture');
const tool = { name: 'search', description: 'Search', inputSchema: { type: 'object', properties: { q: { type: 'string' } } } };
const call = { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: tool.name, arguments: '{"q":"original"}' };
const added = { type: 'response.output_item.added', output_index: 0, item: { ...call, arguments: '', status: 'in_progress' } };
const args = { type: 'response.function_call_arguments.done', output_index: 0, item_id: call.id, arguments: call.arguments };
const done = { type: 'response.output_item.done', output_index: 0, item: { ...call, status: 'completed' } };
const terminal = { type: 'response.completed', response: { status: 'completed' } };
const answer = { type: 'message', id: 'msg', role: 'assistant', content: [{ type: 'output_text', text: 'answer' }] };

function context() {
  return createProtocolContext('responses', { toolCalling: true }, [question],
    { tools: [tool], toolMode: vscode.LanguageModelChatToolMode.Auto });
}

function stream(events: unknown[]) {
  return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
}

beforeEach(() => {
  vi.spyOn(vscode.workspace, 'getConfiguration').mockReturnValue({ get: () => undefined } as never);
});
afterEach(() => vi.restoreAllMocks());

async function verifyRoundTrip(response: Response) {
  const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(response)
    .mockResolvedValueOnce(jsonResponse({ status: 'completed', output: [answer] }));
  const first = context();
  await provideResponsesResponse(first);
  const calls = first.parts.filter(part => part instanceof vscode.LanguageModelToolCallPart);
  expect(calls).toEqual([new vscode.LanguageModelToolCallPart(call.call_id, call.name, { q: 'original' })]);
  const next = context();
  next.messages = snapshotChatRequest([question,
    { role: vscode.LanguageModelChatMessageRole.Assistant, content: first.parts, name: undefined },
    { role: vscode.LanguageModelChatMessageRole.User, content: [
      new vscode.LanguageModelToolResultPart(call.call_id, [new vscode.LanguageModelTextPart('result')]),
    ], name: undefined },
  ] as never);
  await provideResponsesResponse(next);
  expect(requestBody(fetch, 1).input).toEqual(expect.arrayContaining([
    expect.objectContaining(call), { type: 'function_call_output', call_id: call.call_id, output: 'result' },
  ]));
  return first.parts;
}

describe('Responses replay integrity', () => {
  it.each([
    { label: 'duplicate placeholder', events: [added, args, added, terminal] },
    { label: 'placeholder after item completion', events: [added, done, added, terminal] },
    { label: 'arguments before placeholder', events: [args, added, terminal] },
    { label: 'empty arguments.done', events: [added, args, { ...args, arguments: '' }, terminal] },
    { label: 'empty item.done', events: [added, args, { ...done, item: { ...call, arguments: '' } }, terminal] },
    { label: 'empty final snapshot', events: [added, args, { ...terminal, response: { output: [{ ...call, arguments: ' ' }] } }] },
    { label: 'delta before placeholder', events: [
      { type: 'response.function_call_arguments.delta', output_index: 0, item_id: call.id, delta: call.arguments },
      added, { ...args, arguments: '' }, terminal,
    ] },
  ])('preserves complete arguments across $label on the host and on replay', async ({ events }) => {
    await verifyRoundTrip(stream(events));
  });

  it.each(['json', 'sse'])('accepts an Agent Host reasoning item with no encrypted payload (%s)', async format => {
    const reasoning = { type: 'reasoning', id: 'rs_1', status: 'completed', encrypted_content: null, content: null,
      summary: [{ type: 'summary_text', text: 'visible' }] };
    const response = { status: 'completed', output: [reasoning, answer, call] };
    const parts = await verifyRoundTrip(format === 'json' ? jsonResponse(response) : stream([{ ...terminal, response }]));
    const carrier = parts.find(part => part instanceof LanguageModelThinkingPart && part.metadata?.weavenetProtocolReplay);
    expect(carrier).toBeDefined();
    expect(JSON.stringify((carrier as LanguageModelThinkingPart).metadata?.weavenetProtocolReplay)).not.toContain('encrypted_content');
  });

  it.each(['json', 'sse'])('requires explicit empty objects for no-argument tools without previous arguments (%s)', async format => {
    const fetch = vi.spyOn(globalThis, 'fetch');
    for (const argsValue of ['', '  ', '{}']) {
      const response = { status: 'completed', output: [{ ...call, arguments: argsValue }] };
      fetch.mockResolvedValueOnce(format === 'json' ? jsonResponse(response) : stream([{ ...terminal, response }]));
      const current = context();
      const pending = provideResponsesResponse(current);
      if (argsValue === '{}') {
        await pending;
        expect(current.parts.filter(part => part instanceof vscode.LanguageModelToolCallPart))
          .toEqual([new vscode.LanguageModelToolCallPart(call.call_id, call.name, {})]);
      } else {
        await expect(pending).rejects.toThrow();
        expect(current.parts.some(part => part instanceof vscode.LanguageModelToolCallPart)).toBe(false);
      }
    }
  });

  it.each([
    { label: 'tool replaced by message', events: [added, args, { ...done, item: answer }, terminal] },
    { label: 'tool moved to a second index', events: [added, args, { ...done, output_index: 1 }, terminal] },
    { label: 'argument identity reused at another index', events: [added, { ...args, output_index: 1 }, terminal] },
    { label: 'blank terminal arguments without an earlier value', events: [added, { ...terminal, response: { output: [{ ...call, arguments: '' }] } }] },
    { label: 'empty arguments after complete parallel tool', events: [done, {
      ...done, output_index: 1, item: { ...call, id: 'fc_2', call_id: 'call_2', arguments: '' },
    }, terminal] },
  ])('withholds the entire batch on $label', async ({ events }) => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(stream(events));
    const current = context();
    await expect(provideResponsesResponse(current)).rejects.toThrow();
    expect(current.parts.some(part => part instanceof vscode.LanguageModelToolCallPart)).toBe(false);
    expect(current.parts.some(part => part instanceof LanguageModelThinkingPart && part.metadata)).toBe(false);
  });
});
