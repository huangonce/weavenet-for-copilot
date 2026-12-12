import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import { provideResponsesResponse } from '../../src/copilot/openaiResponse';
import { createProtocolContext, jsonResponse } from '../support/protocol';

beforeEach(() => {
  vi.spyOn(vscode.workspace, 'getConfiguration').mockReturnValue({ get: (key: string) => key === 'debug' ? true : undefined } as never);
});
afterEach(() => vi.restoreAllMocks());

describe.each(['JSON', 'SSE'])('Responses incomplete (%s)', format => {
  it('uses incomplete_details when status is absent and preserves text and usage without publishing tools', async () => {
    const body = {
      incomplete_details: { reason: 'max_output_tokens' }, usage: { input_tokens: 40, output_tokens: 16 },
      output: [
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'partial' }] },
        { type: 'function_call', call_id: 'unfinished', name: 'search', arguments: '{}' },
      ],
    };
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(format === 'JSON' ? jsonResponse(body) :
      new Response(`data: ${JSON.stringify({ type: 'response.incomplete', response: body })}\n\n`, { headers: { 'content-type': 'text/event-stream' } }));
    const current = createProtocolContext('responses', {}, [vscode.LanguageModelChatMessage.User('fixture')],
      { toolMode: vscode.LanguageModelChatToolMode.Auto });
    await expect(provideResponsesResponse(current)).rejects.toThrow('max_output_tokens');
    expect(current.parts.filter(part => part instanceof vscode.LanguageModelTextPart).map(part => part.value)).toEqual(['partial']);
    expect(current.parts.some(part => part instanceof vscode.LanguageModelToolCallPart)).toBe(false);
    const usage = current.parts.find((part): part is vscode.LanguageModelDataPart =>
      part instanceof vscode.LanguageModelDataPart && part.mimeType === 'usage');
    expect(JSON.parse(Buffer.from(usage!.data).toString('utf8'))).toEqual({ prompt_tokens: 40, completion_tokens: 16, total_tokens: 56 });
  });

  it.each([
    ['max_output_tokens', ''],
    ['max_messages', 'visible part'],
    ['content_filter', ''],
    ['steered', 'visible part'],
    ['reasoning_deadline_exceeded', ''],
    ['private-extra-detail', 'visible part'],
  ])('reports only an allowed reason and retains usage for %s', async (reason, text) => {
    const body = { status: 'incomplete', incomplete_details: { reason },
      usage: { input_tokens: 31, output_tokens: 16, input_tokens_details: { cached_tokens: 12 } },
      output: text ? [
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] },
        { type: 'function_call', call_id: 'unfinished', name: 'search', arguments: '{"q":' },
      ] : [],
    };
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(format === 'JSON' ? jsonResponse(body) :
      new Response(`data: ${JSON.stringify({ type: 'response.incomplete', response: body })}\n\n`, { headers: { 'content-type': 'text/event-stream' } }));
    const current = createProtocolContext('responses', {}, [vscode.LanguageModelChatMessage.User('fixture')],
      { toolMode: vscode.LanguageModelChatToolMode.Auto });
    const safe = reason !== 'private-extra-detail';
    const expectedMessage = 'Responses response was truncated (incomplete).' + (safe ? ` Reason: ${reason}.` : '');
    await expect(provideResponsesResponse(current)).rejects.toMatchObject({ message: expectedMessage });
    expect(fetch).toHaveBeenCalledOnce();
    expect(current.parts.filter(part => part instanceof vscode.LanguageModelTextPart).map(part => part.value).join('')).toBe(text);
    expect(current.parts.some(part => part instanceof vscode.LanguageModelToolCallPart)).toBe(false);
    const usage = current.parts.filter((part): part is vscode.LanguageModelDataPart =>
      part instanceof vscode.LanguageModelDataPart && part.mimeType === 'usage');
    expect(usage).toHaveLength(1);
    expect(JSON.parse(Buffer.from(usage[0].data).toString('utf8'))).toEqual({
      prompt_tokens: 31, completion_tokens: 16, total_tokens: 47, prompt_tokens_details: { cached_tokens: 12 },
    });
    const log = current.debug.mock.calls.map(([, message]) => String(message)).join('\n');
    expect(log).toContain('terminal=incomplete');
    expect(log).not.toContain('private-extra-detail');
    if (safe) expect(log).toContain(`finishReason=${reason}`);
  });
});
