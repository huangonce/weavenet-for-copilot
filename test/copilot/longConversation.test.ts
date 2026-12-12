import { afterEach, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import { cacheStats } from '../../src/copilot/cacheStats';
import { replayIdentity } from '../../src/copilot/catalogIdentity';
import { provideOpenAIResponse, provideResponsesResponse } from '../../src/copilot/openaiResponse';
import { createProtocolContext, jsonResponse, requestBody } from '../support/protocol';

afterEach(() => vi.restoreAllMocks());

it('isolates tool state and usage when a long conversation switches routes and resumes', async () => {
  vi.spyOn(vscode.workspace, 'getConfiguration').mockReturnValue({ get: () => undefined } as never);
  const { User, Assistant } = vscode.LanguageModelChatMessage;
  const history: vscode.LanguageModelChatRequestMessage[] = Array.from({ length: 260 }, (_, i) =>
    [User(`Question ${i}`), Assistant(`Answer ${i}`)]).flat();
  history.push(User('Look up the latest values'));
  const route = (apiType: 'responses' | 'chat-completions', id: string) => {
    const current = createProtocolContext(apiType, { id, toolCalling: true, openai: { encryptedReasoning: true } },
      history, { toolMode: vscode.LanguageModelChatToolMode.Auto, tools: [{ name: 'lookup', description: 'Test lookup' }] });
    current.protocolIdentity = replayIdentity(current.config, current.routedModel, current.apiKey, 'test-pepper');
    return current;
  };
  const calls = [1, 2].map(i => [
    { type: 'reasoning', id: `rs_${i}`, encrypted_content: `opaque_${i}`, summary: [] },
    { type: 'function_call', call_id: `call_${i}`, name: 'lookup', arguments: JSON.stringify({ i }) },
  ]);
  const usage = { input_tokens: 4000, output_tokens: 20, input_tokens_details: { cached_tokens: 3072 } };
  const fetch = vi.spyOn(globalThis, 'fetch');
  for (const output of calls) {
    fetch.mockResolvedValueOnce(jsonResponse({ status: 'completed', output, usage }));
    const current = route('responses', 'primary');
    await provideResponsesResponse(current);
    const call = current.parts.find(part => part instanceof vscode.LanguageModelToolCallPart);
    expect(call?.callId).toBe(output[1].call_id);
    history.push({ role: vscode.LanguageModelChatMessageRole.Assistant, content: current.parts, name: undefined },
      User([new vscode.LanguageModelToolResultPart(call!.callId, [new vscode.LanguageModelTextPart(`result ${call!.callId}`)])]));
  }
  await expect(provideResponsesResponse(route('responses', 'alternate'))).rejects.toThrow(/different model/);
  expect(fetch).toHaveBeenCalledTimes(2);

  fetch.mockResolvedValueOnce(jsonResponse({ choices: [{ message: { content: 'Visible answer' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 4200, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 0 } } }));
  const chat = route('chat-completions', 'primary');
  await provideOpenAIResponse(chat);
  expect(JSON.stringify(requestBody(fetch, 2))).not.toMatch(/opaque_|weavenet-replay/);
  history.push({ role: vscode.LanguageModelChatMessageRole.Assistant, content: chat.parts, name: undefined }, User('Continue'));
  fetch.mockResolvedValueOnce(jsonResponse({ status: 'completed', usage,
    output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Done' }] }] }));
  await provideResponsesResponse(route('responses', 'primary'));
  expect(requestBody(fetch, 3).input.slice(521, 527)).toEqual(calls.flatMap(([reasoning, call]) =>
    [reasoning, call, { type: 'function_call_output', call_id: call.call_id, output: `result ${call.call_id}` }]));
  expect(cacheStats.rows()).toMatchObject([
    { protocol: 'Responses', requests: 3, input: 12000, read: 9216, hits: 3 },
    { protocol: 'OpenAI', requests: 1, input: 4200, read: 0, hits: 0 },
  ]);
});
