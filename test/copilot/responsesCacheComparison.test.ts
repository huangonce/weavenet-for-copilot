import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import { provideResponsesResponse } from '../../src/copilot/openaiResponse';
import { cacheStats } from '../../src/copilot/cacheStats';
import { ResponsesCacheBaselines, ResponsesCacheDiagnostics, formatResponsesMetadata } from '../../src/copilot/responsesCacheDiagnostics';
import { snapshotChatRequest } from '../../src/copilot/canonicalRequest';
import { createProtocolContext, jsonResponse, requestBody } from '../support/protocol';
import { LanguageModelThinkingPart } from '../support/vscode.mock';
import type { ResponsesRequest } from '../../src/relay/types';

const firstMessage = vscode.LanguageModelChatMessage.User('same question');
const identity = 'a'.repeat(64);
const output = [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'answer' }] }];

function context(previous?: vscode.LanguageModelResponsePart[]) {
  const request = createProtocolContext('responses', {}, [firstMessage], { toolMode: vscode.LanguageModelChatToolMode.Auto });
  request.config.debug = true;
  request.config.models = [{ id: 'model', openai: { promptCacheDiagnostics: true } }];
  if (previous) {
    request.messages = snapshotChatRequest([firstMessage,
      { role: vscode.LanguageModelChatMessageRole.Assistant, content: previous, name: undefined },
      vscode.LanguageModelChatMessage.User('continue')] as never);
  }
  return request;
}

function answer(id: string, sse = false) {
  const body = { id, model: 'private-upstream-model', status: 'completed', service_tier: 'priority', output,
    prompt_cache_diagnostics: { type: 'cache_miss', reason: 'model_changed', comparison_reusable_tokens: 5629, cache_missed_tokens: 5120 },
    usage: { input_tokens: 6000, output_tokens: 3, input_tokens_details: { cached_tokens: 128 } } };
  return sse ? new Response(`data: ${JSON.stringify({ type: 'response.completed', response: body })}\n\n`,
    { headers: { 'content-type': 'text/event-stream' } }) : jsonResponse(body);
}

beforeEach(() => {
  vi.spyOn(vscode.workspace, 'getConfiguration').mockReturnValue({ get: () => undefined } as never);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('Responses prompt cache comparison', () => {
  it.each([false, true])('uses the preceding turn of the same history and separates usage from diagnostics, SSE=%s', async sse => {
    const record = vi.spyOn(cacheStats, 'record');
    const fetch = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(answer('resp_private_A', sse))
      .mockResolvedValueOnce(answer('resp_private_B', sse))
      .mockResolvedValueOnce(answer('resp_private_C', sse))
      .mockResolvedValueOnce(answer('resp_private_D', sse));
    const first = context();
    const other = context();
    await Promise.all([provideResponsesResponse(first), provideResponsesResponse(other)]);
    expect(requestBody(fetch)).not.toHaveProperty('prompt_cache_options');
    expect(requestBody(fetch, 1)).not.toHaveProperty('prompt_cache_options');
    const next = context(first.parts);
    next.config.models[0].openai!.promptCacheTTL = '12h';
    await provideResponsesResponse(next);
    await provideResponsesResponse(context(other.parts));
    expect(requestBody(fetch, 2)).toMatchObject({ store: false,
      prompt_cache_options: { comparison_response_id: 'resp_private_A', ttl: '12h' } });
    expect(requestBody(fetch, 2)).not.toHaveProperty('previous_response_id');
    expect(requestBody(fetch, 3).prompt_cache_options).toEqual({ comparison_response_id: 'resp_private_B' });
    expect(JSON.stringify(first.parts)).not.toContain('resp_private');
    expect(JSON.stringify(requestBody(fetch, 2).input)).not.toContain('cacheBaseline');
    const log = next.debug.mock.calls.map(([, line]) => String(line)).join('\n');
    expect(log).toContain('modelMatch=false serviceTier=priority comparisonRequested=true cacheDiagnostics=cache_miss');
    expect(log).toContain('reason=model_changed comparisonReusableTokens=5629 cacheMissedTokens=5120');
    expect(log).not.toMatch(/resp_private|private-upstream-model/);
    const usage = next.parts.filter((part): part is vscode.LanguageModelDataPart =>
      part instanceof vscode.LanguageModelDataPart && part.mimeType === 'usage');
    expect(usage).toHaveLength(1);
    expect(JSON.parse(Buffer.from(usage[0].data).toString())).toMatchObject({ prompt_tokens_details: { cached_tokens: 128 } });
    expect(record).toHaveBeenCalledTimes(4);
    for (const call of record.mock.calls) {
      expect(call[4]).toEqual({ inputTotal: 6000, cacheRead: 128, diagnostic: 'model_changed' });
    }
    expect(JSON.stringify(record.mock.calls)).not.toMatch(/resp_private|private-upstream-model/);
  });

  it.each([
    { detail: { type: 'cache_hit', reason: 'private-data' }, code: 'cache_hit' },
    { detail: { type: 'cache_miss', reason: 'private-data' }, code: 'cache_miss' },
    { detail: { type: 'cache_miss', reason: 'input_changed' }, code: 'input_changed' },
    { detail: { type: 'private-data', reason: 'tools_changed' }, code: undefined },
    { detail: ['private-data'], code: undefined },
  ])('collects only allowed upstream categories without requesting comparisons: $code', async ({ detail, code }) => {
    const record = vi.spyOn(cacheStats, 'record');
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse({
      id: 'resp_private', status: 'completed', output, prompt_cache_diagnostics: detail,
    }));
    const first = context();
    first.config.debug = false;
    await provideResponsesResponse(first);
    expect(record).toHaveBeenCalledOnce();
    const usage = record.mock.calls[0][4];
    if (code) expect(usage.diagnostic).toBe(code);
    else expect(usage).not.toHaveProperty('diagnostic');
    expect(usage.cacheRead).toBeUndefined();
    expect(JSON.stringify(record.mock.calls)).not.toMatch(/private-data|resp_private/);
    expect(requestBody(fetch)).not.toHaveProperty('prompt_cache_options');
    expect(first.parts.some(part => part instanceof vscode.LanguageModelDataPart && part.mimeType === 'usage')).toBe(false);
  });

  it.each(['identity', 'expired', 'debug-off', 'no-replay', 'caching-off', 'remote-only', 'missing-latest'])(
    'avoids a stale or unauthorized comparison: %s', async condition => {
      vi.useFakeTimers();
      const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => answer('resp_private'));
      const first = context();
      await provideResponsesResponse(first);
      const next = context(first.parts);
      if (condition === 'identity') next.protocolIdentity = 'b'.repeat(64);
      if (condition === 'expired') vi.advanceTimersByTime(30 * 60_000);
      if (condition === 'debug-off') next.config.debug = false;
      if (condition === 'no-replay') next.options = { ...next.options, includeEncryptedThinking: false };
      if (condition === 'caching-off') next.config.openaiPromptCaching = false;
      if (condition === 'remote-only') {
        next.config.models = [];
        next.routedModel.openai = { promptCacheDiagnostics: true, promptCacheTTL: '12h' };
      }
      if (condition === 'missing-latest') {
        next.messages = snapshotChatRequest([firstMessage,
          { role: vscode.LanguageModelChatMessageRole.Assistant, content: first.parts, name: undefined },
          vscode.LanguageModelChatMessage.User('more'), vscode.LanguageModelChatMessage.Assistant('later answer'),
          vscode.LanguageModelChatMessage.User('continue')] as never);
      }
      await provideResponsesResponse(next);
      expect(requestBody(fetch, 1)).not.toHaveProperty('prompt_cache_options');
      expect(fetch).toHaveBeenCalledTimes(2);
    });

  it('commits only after successful publication of all request output', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => answer('resp_private'));
    const first = context();
    vi.spyOn(first.progress, 'report').mockImplementation(part => {
      if (part instanceof vscode.LanguageModelDataPart) throw new Error('host rejected usage');
      first.parts.push(part);
    });
    await expect(provideResponsesResponse(first)).rejects.toThrow('host rejected usage');
    await provideResponsesResponse(context(first.parts));
    expect(requestBody(fetch, 1)).not.toHaveProperty('prompt_cache_options');
  });

  it('supports TTL with debug off and omits cache reference metadata', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(answer('resp_private'));
    const first = context();
    first.config.debug = false;
    first.config.models[0].openai!.promptCacheTTL = '30m';
    await provideResponsesResponse(first);
    expect(requestBody(fetch).prompt_cache_options).toEqual({ ttl: '30m' });
    expect(JSON.stringify(first.parts)).not.toContain('cacheBaseline');
    expect(JSON.stringify(first.debug.mock.calls)).not.toContain('cache diagnostics');
  });

  it('keeps a bounded baseline table and checks both the carrier and entry identity', () => {
    vi.useFakeTimers();
    const baselines = new ResponsesCacheBaselines();
    const first = baselines.prepare(identity, 'resp_a')!;
    const history = (id: string) => snapshotChatRequest([{ role: vscode.LanguageModelChatMessageRole.Assistant, name: undefined,
      content: [new LanguageModelThinkingPart('', 'local', { weavenetProtocolReplay: {
        version: 1, identity: id, apiType: 'responses', responses: [], displayText: '', cacheBaseline: first.reference } })] }]);
    first.commit();
    expect(baselines.lookup(history(identity), identity)).toBe('resp_a');
    const other = 'b'.repeat(64);
    expect(baselines.lookup(history(other), other)).toBeUndefined();
    for (let i = 0; i < 256; i++) baselines.prepare(identity, `resp_${i}`)!.commit();
    expect(baselines.lookup(history(identity), identity)).toBeUndefined();
    expect(baselines.prepare(identity, 'private\ntext')).toBeUndefined();
  });

  it('filters unknown diagnostic values and omits comparison IDs from prefix signatures', () => {
    const request: ResponsesRequest = { model: 'original', input: [], stream: true };
    const local = new ResponsesCacheDiagnostics();
    const plain = local.summarize(request);
    const compared = local.summarize({ ...request, prompt_cache_options: { comparison_response_id: 'resp_private' } });
    expect(compared.options).toBe(plain.options);
    expect(local.summarize({ ...request, prompt_cache_options: { ttl: '12h' } }).options).not.toBe(plain.options);
    const summary = formatResponsesMetadata(request, { model: 'original', service_tier: 'private-tier',
      prompt_cache_diagnostics: { type: 'cache_miss', reason: 'private-reason', cache_missed_tokens: -2,
        comparison_reusable_tokens: 'private-count' } });
    expect(summary).toContain('modelMatch=true serviceTier=unknown');
    expect(summary).toContain('reason=unknown comparisonReusableTokens=n/a cacheMissedTokens=n/a');
    expect(summary).not.toContain('private');
    for (const type of ['cache_hit', 'comparison_response_not_found', 'unavailable']) {
      expect(formatResponsesMetadata(request, { prompt_cache_diagnostics: { type } })).toContain(`cacheDiagnostics=${type}`);
    }
    expect(formatResponsesMetadata(request, { prompt_cache_diagnostics: { type: 'private-value' } })).toContain('cacheDiagnostics=unknown');
  });
});
