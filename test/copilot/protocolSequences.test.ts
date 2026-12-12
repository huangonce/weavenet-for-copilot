import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import { provideClaudeResponse } from '../../src/copilot/claudeResponse';
import { provideOpenAIResponse, provideResponsesResponse } from '../../src/copilot/openaiResponse';
import { createProtocolContext } from '../support/protocol';

const protocols = [
  {
    apiType: 'chat-completions', provide: provideOpenAIResponse,
    start: (index: number) => ({ choices: [{ delta: { tool_calls: [
      { index, id: `call_${index}`, type: 'function', function: { name: 'lookup', arguments: '' } },
    ] } }] }),
    delta: (index: number, fragment: string) => ({ choices: [{ delta: {
      tool_calls: [{ index, function: { arguments: fragment } }],
    } }] }),
    ready: [{ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }],
    end: '[DONE]',
  },
  {
    apiType: 'responses', provide: provideResponsesResponse,
    start: (index: number) => ({ type: 'response.output_item.added', output_index: index, item: {
      id: `fc_${index}`, type: 'function_call', call_id: `call_${index}`, name: 'lookup', arguments: '', status: 'in_progress',
    } }),
    delta: (index: number, fragment: string) => ({
      type: 'response.function_call_arguments.delta', output_index: index, item_id: `fc_${index}`, delta: fragment,
    }),
    ready: [1, 0].map(index => ({
      type: 'response.function_call_arguments.done', output_index: index, item_id: `fc_${index}`, arguments: '',
    })),
    end: { type: 'response.completed', response: { status: 'completed' } },
  },
  {
    apiType: 'messages', provide: provideClaudeResponse,
    start: (index: number) => ({ type: 'content_block_start', index,
      content_block: { type: 'tool_use', id: `call_${index}`, name: 'lookup', input: {} } }),
    delta: (index: number, fragment: string) => ({ type: 'content_block_delta', index,
      delta: { type: 'input_json_delta', partial_json: fragment } }),
    ready: [{ type: 'content_block_stop', index: 1 }, { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'tool_use' } }],
    end: { type: 'message_stop' },
  },
] as const;

beforeEach(() => {
  vi.spyOn(vscode.workspace, 'getConfiguration').mockReturnValue({ get: () => undefined } as never);
});

afterEach(() => { vi.restoreAllMocks(); });

function stream(events: readonly unknown[], cancel?: () => void) {
  const data = events.map(event => `data: ${typeof event === 'string' ? event : JSON.stringify(event)}\n\n`).join('');
  const body = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new TextEncoder().encode(data)); },
    // With no read-ahead, cancellation happens when the parser asks for the next chunk.
    pull(controller) {
      controller.close();
      cancel?.();
    },
  }, { highWaterMark: 0 });
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
}

describe.each(protocols)('$apiType tool sequences', ({ apiType, provide, start, delta, ready, end }) => {
  const pending = [start(0), start(1), delta(0, '{"q":'), delta(1, '{"q":')];
  const interleaved = [...pending, delta(1, '"two"}'), delta(0, '"one"}')];
  const failure = { type: 'error', error: { message: 'late relay failure' } };

  describe.each([false, true])('replay=%s', replay => {
    function context() {
      const current = createProtocolContext(apiType, { toolCalling: true, openai: { replayReasoningContent: true } },
        [vscode.LanguageModelChatMessage.User('fixture')], {
          tools: [{ name: 'lookup', description: 'Lookup', inputSchema: { type: 'object', properties: { q: { type: 'string' } } } }],
          toolMode: vscode.LanguageModelChatToolMode.Auto,
        });
      current.options = { ...current.options, includeEncryptedThinking: replay };
      return current;
    }

    it('publishes each call in index order once despite repeated completion', async () => {
      const current = context();
      const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(stream([...interleaved, ...ready, ...ready, end, end]));
      await provide(current);
      expect(fetch).toHaveBeenCalledOnce();
      expect(current.parts.filter(part => part instanceof vscode.LanguageModelToolCallPart)).toEqual([
        new vscode.LanguageModelToolCallPart('call_0', 'lookup', { q: 'one' }),
        new vscode.LanguageModelToolCallPart('call_1', 'lookup', { q: 'two' }),
      ]);
    });

    it.each([
      { name: 'early EOF', events: interleaved },
      { name: 'missing second argument suffix', events: [...pending, delta(0, '"one"}'), ...ready, end] },
      { name: 'late error', events: [...interleaved, ...ready, failure, end] },
    ])('withholds both calls and replay metadata on $name', async ({ events }) => {
      const current = context();
      const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(stream(events));
      await expect(provide(current)).rejects.toThrow();
      expect(fetch).toHaveBeenCalledOnce();
      expect(current.parts).toEqual([]);
    });

    it('withholds the batch when cancelled between argument completion and the terminal frame', async () => {
      const current = context();
      const source = new vscode.CancellationTokenSource();
      current.token = source.token;
      try {
        const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(stream([...interleaved, ...ready], () => source.cancel()));
        await expect(provide(current)).rejects.toBeInstanceOf(vscode.CancellationError);
        expect(fetch).toHaveBeenCalledOnce();
        expect(current.parts).toEqual([]);
      } finally {
        source.dispose();
      }
    });
  });
});
