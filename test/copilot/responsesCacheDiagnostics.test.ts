import { describe, expect, it } from 'vitest';
import { ResponsesCacheDiagnostics } from '../../src/copilot/responsesCacheDiagnostics';
import type { ResponsesInputItem, ResponsesRequest } from '../../src/relay/types';

const developer = (content: string): ResponsesInputItem => ({ type: 'message', role: 'developer', content });
const user = (content: string): ResponsesInputItem => ({ role: 'user', content });
const history = Array.from({ length: 31 }, (_, i) => user(`private-history-${i}`));
const firstTool = { type: 'function', name: 'private-search', parameters: { type: 'object', properties: {} } } as const;
const secondTool = { type: 'function', name: 'private-edit' } as const;

function request(input: ResponsesInputItem[], overrides: Partial<ResponsesRequest> = {}): ResponsesRequest {
  return { model: 'example', stream: true, input, ...overrides };
}

describe('Responses cache diagnostics', () => {
  it('identifies changed instructions and tool schemas independently of history', () => {
    const diagnostics = new ResponsesCacheDiagnostics();
    const overrides = { instructions: 'private-later-instruction', tools: [firstTool, secondTool] };
    const initial = request([developer('private-first'), developer('private-second'), ...history], overrides);
    const baseline = diagnostics.summarize(initial);
    const changedDeveloper = diagnostics.summarize(request([developer('private-first'), developer('updated'), ...history], overrides));
    expect(changedDeveloper.developer).not.toEqual(baseline.developer);
    expect(changedDeveloper.historyItems).toBe(history.length);
    expect(changedDeveloper.historyPrefixes[history.length]).toEqual(baseline.historyPrefixes[history.length]);
    expect(changedDeveloper.tools).toEqual(baseline.tools);
    expect(changedDeveloper.instructions).toEqual(baseline.instructions);

    expect(diagnostics.summarize({ ...initial, instructions: 'updated' }).instructions).not.toEqual(baseline.instructions);
    expect(diagnostics.summarize({ ...initial, tools: [secondTool, firstTool] }).tools).not.toEqual(baseline.tools);
    expect(diagnostics.summarize({ ...initial, tools: [{ ...firstTool, parameters: { type: 'string' } }, secondTool] }).tools)
      .not.toEqual(baseline.tools);
    expect(diagnostics.summarize(request(history))).toMatchObject({ developer: null, instructions: null, tools: null });
  });

  it('retains comparable checkpoints across interleaved requests and detects edits to prior items', () => {
    const diagnostics = new ResponsesCacheDiagnostics();
    const initial = diagnostics.summarize(request(history));
    diagnostics.summarize(request([user('different conversation')], { tools: [firstTool] }));
    const append = diagnostics.summarize(request([...history, user('new message')]));
    const prefix = initial.historyPrefixes[history.length];
    expect(prefix).toEqual(expect.any(String));
    expect(append.historyPrefixes[history.length]).toBe(prefix);
    const edited = [...history, user('new message')];
    edited[12] = user('changed history');
    const changed = diagnostics.summarize(request(edited));
    expect(changed.historyPrefixes[history.length]).toEqual(expect.any(String));
    expect(changed.historyPrefixes[history.length]).not.toBe(prefix);
  });

  it('logs only scoped signatures for supplied content and rotates them with a new diagnostics instance', () => {
    const initial = request([developer('private-instructions'), user('private-history'), {
      type: 'reasoning', summary: [], encrypted_content: 'private-reasoning',
    }], { instructions: 'private-top-level', tools: [firstTool], prompt_cache_key: 'private-cache-key' });
    const first = new ResponsesCacheDiagnostics().summarize(initial);
    const second = new ResponsesCacheDiagnostics().summarize(initial);
    for (const summary of [first, second]) expect(JSON.stringify(summary)).not.toContain('private-');
    expect(first.scope).not.toBe(second.scope);
    expect(first.developer).not.toBe(second.developer);
    expect(first.tools).not.toBe(second.tools);
    expect(first.historyPrefixes[2]).not.toBe(second.historyPrefixes[2]);
  });
});
