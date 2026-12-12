import { afterEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import type { RoutedModel } from '../../src/relay/types';
import { getConfig } from '../../src/config/config';
import { toChatInformation } from '../../src/relay/models';
import {
  _resetMetadataCacheForTests,
  getCachedData,
  initMetadataCache,
  onMetadataChanged,
  scheduleRefresh,
} from '../../src/metadata/metadataCache';
import { enrichModelsWithOpenRouter, OPENROUTER_CACHE_KEY, OPENROUTER_MAX_ENTRIES, parseOpenRouterResponse, scheduleOpenRouterRefresh } from '../../src/metadata/openrouterFallback';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  _resetMetadataCacheForTests();
});

function contextWith(initial: Record<string, unknown> = {}) {
  const values = new Map(Object.entries(initial));
  return {
    subscriptions: [],
    globalState: {
      get: <T>(key: string) => values.get(key) as T | undefined,
      update: async (key: string, value: unknown) => { values.set(key, value); },
    },
    values,
  };
}

function routedModel(id: string, overrides: Partial<RoutedModel> = {}): RoutedModel {
  return { id, upstreamId: id, pickerId: id, apiType: 'chat-completions', catalogSource: 'discovery', ...overrides };
}

describe('metadata safety', () => {
  it('ignores corrupt cache envelopes', () => {
    const context = contextWith({
      missingTimestamp: { data: ['bad'] },
      invalidTimestamp: { data: ['bad'], fetchedAt: Number.NaN },
      futureTimestamp: { data: ['bad'], fetchedAt: Date.now() + 60 * 60_000 },
    });
    initMetadataCache(context as unknown as vscode.ExtensionContext);
    expect(getCachedData('missingTimestamp')).toBeUndefined();
    expect(getCachedData('invalidTimestamp')).toBeUndefined();
    expect(getCachedData('futureTimestamp')).toBeUndefined();
  });

  it('keeps an old snapshot when a refresh body exceeds its limit', async () => {
    const old = { data: ['old'], fetchedAt: 0 };
    const context = contextWith({ catalog: old });
    initMetadataCache(context as unknown as vscode.ExtensionContext);
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('oversized'));
    await scheduleRefresh({
      key: 'catalog',
      url: 'https://example.test/catalog',
      ttlMs: 0,
      maxBodyBytes: 4,
      parse: JSON.parse,
    }, { force: true });
    expect(context.values.get('catalog')).toBe(old);
  });

  it('decodes split UTF-8 metadata at the exact byte limit', async () => {
    const context = contextWith();
    initMetadataCache(context as unknown as vscode.ExtensionContext);
    const bytes = new TextEncoder().encode('["汉😀"]');
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(new ReadableStream({
      start(controller) {
        for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
        controller.close();
      },
    })));

    await scheduleRefresh({ key: 'catalog', url: 'https://example.test/catalog', ttlMs: 0,
      maxBodyBytes: bytes.byteLength, parse: JSON.parse });

    expect(getCachedData('catalog')).toEqual(['汉😀']);
  });

  it('keeps the previous metadata when the response body stalls past the total timeout', async () => {
    vi.useFakeTimers();
    const old = { data: ['old'], fetchedAt: 0 };
    const context = contextWith({ catalog: old });
    initMetadataCache(context as unknown as vscode.ExtensionContext);
    const cancel = vi.fn();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode('["partial')); }, cancel,
    })));
    const parse = vi.fn(JSON.parse);
    const pending = scheduleRefresh({ key: 'catalog', url: 'https://example.test/catalog', ttlMs: 0, parse }, { force: true });

    await vi.advanceTimersByTimeAsync(30_000);
    await pending;

    expect(context.values.get('catalog')).toBe(old);
    expect(cancel).toHaveBeenCalledOnce();
    expect(parse).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0][1]?.signal?.aborted).toBe(true);
  });

  it('prefers root context length and rejects oversized catalogs', () => {
    const parsed = parseOpenRouterResponse({
      data: [{ id: 'vendor/model', context_length: 200_000, top_provider: { context_length: 100_000 } }],
    });
    expect(parsed[0]).toMatchObject({ contextWindow: 200_000 });
    expect(() => parseOpenRouterResponse({
      data: Array.from({ length: OPENROUTER_MAX_ENTRIES + 1 }, (_, index) => ({ id: `vendor/model-${index}` })),
    })).toThrow('exceeds');
  });

  it('parses OpenRouter capabilities and per-million reference pricing', () => {
    expect(parseOpenRouterResponse({
      data: [{
        id: 'vendor/vision-model',
        context_length: 400_000,
        top_provider: { max_completion_tokens: 8_000 },
        architecture: { input_modalities: ['text', 'image'] },
        supported_parameters: ['tools', 'reasoning_effort'],
        pricing: { prompt: '0.000002', completion: '0.00001', input_cache_read: '0.000001' },
      }],
    })).toEqual([expect.objectContaining({
      id: 'vision-model',
      fullId: 'vendor/vision-model',
      contextWindow: 400_000,
      maxOutputTokens: 8_000,
      vision: true,
      toolCalling: true,
      reasoning: true,
      referencePricing: { currencyCode: 'USD', inputPer1M: 2, outputPer1M: 10, cacheHitPer1M: 1 },
    })]);
  });

  it.each([undefined, null, {}, { data: null }, { data: {} }, { error: { message: 'unavailable' } }])('rejects malformed OpenRouter catalog envelopes %#', payload => {
    expect(() => parseOpenRouterResponse(payload as never)).toThrow('must contain a data array');
  });

  it('retains the last catalog on a malformed successful response but accepts a genuinely empty directory', async () => {
    const old = { data: parseOpenRouterResponse({ data: [{ id: 'vendor/model', context_length: 100_000 }] }), fetchedAt: 0 };
    const context = contextWith({ [OPENROUTER_CACHE_KEY]: old });
    initMetadataCache(context as unknown as vscode.ExtensionContext);
    const changed = vi.fn();
    const subscription = onMetadataChanged(changed);
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('{"error":{"message":"temporarily unavailable"}}', { status: 200 }))
      .mockResolvedValueOnce(new Response('{"data":[]}', { status: 200 }));
    try {
      await scheduleOpenRouterRefresh(0, true);
      expect(context.values.get(OPENROUTER_CACHE_KEY)).toBe(old);
      expect(changed).not.toHaveBeenCalled();
      await scheduleOpenRouterRefresh(0, true);
      expect(getCachedData(OPENROUTER_CACHE_KEY)).toEqual([]);
      expect(context.values.get(OPENROUTER_CACHE_KEY)).not.toBe(old);
      expect(changed).toHaveBeenCalledOnce();
    } finally {
      subscription.dispose();
    }
  });

  it('keeps stale data and its ETag after an all-invalid catalog, then revalidates it with 304', async () => {
    const old = { data: parseOpenRouterResponse({ data: [{ id: 'vendor/model', supported_parameters: ['tools'] }] }),
      fetchedAt: 0, etag: '"good"' };
    const context = contextWith({ [OPENROUTER_CACHE_KEY]: old });
    initMetadataCache(context as unknown as vscode.ExtensionContext);
    const changed = vi.fn();
    const subscription = onMetadataChanged(changed);
    const fetch = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('{"data":[null,{},{"id":0},{"id":"  "},{"id":"vendor/"}]}', { headers: { etag: '"bad"' } }))
      .mockResolvedValueOnce(new Response(null, { status: 304 }));
    try {
      await scheduleOpenRouterRefresh(60_000);
      expect(context.values.get(OPENROUTER_CACHE_KEY)).toBe(old);
      expect(enrichModelsWithOpenRouter([routedModel('model')])[0].toolCalling).toBe(true);
      await scheduleOpenRouterRefresh(60_000);
      expect(new Headers(fetch.mock.calls[1][1]?.headers).get('If-None-Match')).toBe('"good"');
      expect(getCachedData(OPENROUTER_CACHE_KEY, 60_000)).toEqual(old.data);
      expect(scheduleOpenRouterRefresh(60_000)).toBeUndefined();
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(changed).not.toHaveBeenCalled();
    } finally {
      subscription.dispose();
    }
  });

  it.each([undefined, null, '', '   ', 'invalid', '-0.01', 'Infinity', 'NaN', '1e308', 0, false, {}, [], ['0']]
    .map(value => ({ value })))('keeps invalid or overflowing prices unknown %#', ({ value }) => {
    const [model] = parseOpenRouterResponse({ data: [{ id: 'vendor/model', supported_parameters: ['tools'],
      pricing: { prompt: value, completion: value, input_cache_read: value, input_cache_write: value } as never,
    }] });
    expect(model.referencePricing).toBeUndefined();
    expect(model.toolCalling).toBe(true);
  });

  it('preserves free pricing and independently retains valid rate fields', () => {
    const models = parseOpenRouterResponse({ data: [
      { id: 'vendor/free', pricing: { prompt: '0', completion: ' 0 ', input_cache_read: '2e-6', input_cache_write: '0.000001' } },
      { id: 'vendor/partial', pricing: { prompt: null, completion: '0.000004' } as never },
    ] });
    expect(models[0].referencePricing).toEqual({ currencyCode: 'USD', inputPer1M: 0, outputPer1M: 0,
      cacheHitPer1M: 2, cacheCreationPer1M: 1 });
    expect(models[1].referencePricing).toMatchObject({ currencyCode: 'USD', inputPer1M: undefined, outputPer1M: 4 });
  });

  it('scales decimal and scientific-notation rates without binary multiplication artifacts', () => {
    const [entry] = parseOpenRouterResponse({ data: [{ id: 'vendor/model', pricing: {
      prompt: '0.0000004', completion: '2.345678901234567e-6',
      input_cache_read: '4E-7', input_cache_write: '3e-330',
    } }] });
    expect(entry.referencePricing).toEqual({
      currencyCode: 'USD', inputPer1M: 0.4, outputPer1M: 2.345678901234567,
      cacheHitPer1M: 0.4, cacheCreationPer1M: Number.MIN_VALUE,
    });
  });

  it('shows clean numeric prices from an old cached catalog in both picker price formats', () => {
    const data = [{ id: 'model', fullId: 'vendor/model', referencePricing: {
      currencyCode: 'USD', inputPer1M: 4, outputPer1M: 24,
      cacheHitPer1M: 0.39999999999999997, cacheCreationPer1M: 1.23456789e-12,
    } }];
    initMetadataCache(contextWith({ 'weavenet.metadata.openrouter.v4': { data, fetchedAt: Date.now() } }) as unknown as vscode.ExtensionContext);
    const [model] = enrichModelsWithOpenRouter([routedModel('vendor/model')]);
    vi.spyOn(vscode.workspace, 'getConfiguration').mockReturnValue({ get: () => undefined } as never);
    const picker = toChatInformation(model, getConfig(), true);
    expect(picker).toMatchObject({
      inputCost: 4, outputCost: 24, cacheCost: 0.4, cacheWriteCost: 1.23456789e-12,
      pricing: { tokenPrices: { inputPrice: 4, outputPrice: 24, cachePrice: 0.4, cacheWritePrice: 1.23456789e-12 } },
    });
  });

  it('maps prompt-price thresholds to the effective default and maximum input budgets', () => {
    const data = parseOpenRouterResponse({ data: [{ id: 'vendor/model', context_length: 1_050_000,
      top_provider: { max_completion_tokens: 128_000 }, pricing: {
        prompt: '0.000008', completion: '0.00004', input_cache_read: '0.0000004',
        overrides: [
          { min_prompt_tokens: 700_000, prompt: '0.00002', completion: '0.00008' },
          { min_prompt_tokens: 272_000, prompt: '0.000016', completion: '0.00006', input_cache_read: '0.0000008', input_cache_write: '0.00002' },
          { completion: '999' }, { min_prompt_tokens: -1, prompt: '999' },
        ],
      } }] });
    initMetadataCache(contextWith({ [OPENROUTER_CACHE_KEY]: { data, fetchedAt: Date.now() } }) as unknown as vscode.ExtensionContext);
    vi.spyOn(vscode.workspace, 'getConfiguration').mockReturnValue({ get: () => undefined } as never);
    const [model] = enrichModelsWithOpenRouter([routedModel('vendor/model')]);
    const pickerAt = (maxInputTokens: number) => toChatInformation(model, { ...getConfig(), maxInputTokens }, true);
    expect(pickerAt(271_999)).not.toHaveProperty('longContextInputCost');
    expect(pickerAt(272_000)).toMatchObject({
      inputCost: 8, outputCost: 40, cacheCost: 0.4, longContextInputCost: 16, longContextOutputCost: 60,
      longContextCacheCost: 0.8, longContextCacheWriteCost: 20,
      pricing: { tokenPrices: { inputPrice: 8, longContext: { inputPrice: 16, outputPrice: 60, cachePrice: 0.8, cacheWritePrice: 20 } } },
    });
    expect(pickerAt(1_050_000)).toMatchObject({
      maxInputTokens: 872_000, longContextInputCost: 20, longContextOutputCost: 80,
      configurationSchema: { properties: { contextSize: { enumDescriptions: [
        '128000 input tokens, 128000 reserved for output',
        '384000 input tokens, 128000 reserved for output. Reference rates in USD per million tokens (input 16, output 60, cache read 0.8, cache write 20).',
        '872000 input tokens, 128000 reserved for output',
      ] } } },
    });
  });

  it('includes middle-tier prices at the input threshold, preserving free and unquoted fields', () => {
    vi.spyOn(vscode.workspace, 'getConfiguration').mockReturnValue({ get: () => undefined } as never);
    const descriptionsAt = (minPromptTokens: number) => {
      const model = routedModel('vendor/model', {
        contextWindow: 1_000_000, maxOutputTokens: 128_000,
        referencePricing: { currencyCode: 'USD', inputPer1M: 3, outputPer1M: 7, tiers: [{ minPromptTokens, inputPer1M: 0 }] },
      });
      return toChatInformation(model, getConfig(), true).configurationSchema;
    };
    const middle = '384000 input tokens, 128000 reserved for output';
    expect(descriptionsAt(384_000)).toMatchObject({ properties: { contextSize: {
      enumDescriptions: expect.arrayContaining([
        `${middle}. Reference rates in USD per million tokens (input 0, output 7, cache read unavailable, cache write unavailable).`,
      ]),
    } } });
    expect(descriptionsAt(384_001)).toMatchObject({ properties: { contextSize: {
      enumDescriptions: expect.arrayContaining([middle]),
    } } });
  });

  it('fetches tier-aware metadata with no old validators while keeping the old base pricing available offline', async () => {
    const old = { data: [{ id: 'model', fullId: 'vendor/model', referencePricing: { currencyCode: 'USD', inputPer1M: 2 } }],
      fetchedAt: Date.now(), etag: 'v4-etag' };
    initMetadataCache(contextWith({ 'weavenet.metadata.openrouter.v4': old }) as unknown as vscode.ExtensionContext);
    const read = () => enrichModelsWithOpenRouter([routedModel('model')])[0].referencePricing;
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: [{ id: 'vendor/model', pricing: {
        prompt: '0.000002', overrides: [{ min_prompt_tokens: 272_000, prompt: '0.000004' }],
      } }] })));
    await scheduleOpenRouterRefresh(3_600_000);
    expect(read()).toEqual({ currencyCode: 'USD', inputPer1M: 2 });
    await scheduleOpenRouterRefresh(3_600_000);
    expect(new Headers(fetchMock.mock.calls[1][1]?.headers).has('if-none-match')).toBe(false);
    expect(read()?.tiers).toMatchObject([{ minPromptTokens: 272_000, inputPer1M: 4 }]);
  });

  it('enriches only unambiguous models and never overwrites relay metadata', async () => {
    const context = contextWith();
    initMetadataCache(context as unknown as vscode.ExtensionContext);
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      data: [
        { id: 'vendor/unique', context_length: 200_000, architecture: { input_modalities: ['image'] } },
        { id: 'vendor-a/ambiguous', context_length: 100_000 },
        { id: 'vendor-b/ambiguous', context_length: 200_000 },
      ],
    }), { headers: { etag: 'catalog-v1' } }));
    await scheduleRefresh({
      key: OPENROUTER_CACHE_KEY,
      url: 'https://example.test/openrouter',
      ttlMs: 0,
      parse: (body) => parseOpenRouterResponse(JSON.parse(body)),
    }, { force: true });

    const [enriched, preserved, ambiguous] = enrichModelsWithOpenRouter([
      { id: 'unique',
pickerId: 'unique',
upstreamId: 'unique',
catalogSource: 'discovery',
metadataSources: {},
apiType: 'chat-completions' as const },
      { id: 'vendor/unique',
pickerId: 'vendor/unique',
upstreamId: 'vendor/unique',
catalogSource: 'discovery',
maxInputTokens: 8_192,
metadataSources: { maxInputTokens: 'api' },
apiType: 'chat-completions' as const },
      { id: 'ambiguous',
pickerId: 'ambiguous',
upstreamId: 'ambiguous',
catalogSource: 'discovery',
metadataSources: {},
apiType: 'chat-completions' as const },
    ]);
    expect(enriched).toMatchObject({ contextWindow: 200_000, imageInput: true, metadataSources: { contextWindow: 'openrouter' } });
    expect(preserved).toMatchObject({ maxInputTokens: 8_192, metadataSources: { maxInputTokens: 'api' } });
    expect(ambiguous.maxInputTokens).toBeUndefined();
  });

  it('matches case-insensitively, prefers full IDs and keeps the first duplicate full ID', () => {
    const data = parseOpenRouterResponse({ data: [
      { id: 'vendor-a/Shared', context_length: 100 },
      { id: 'VENDOR-A/SHARED', context_length: 200 },
      { id: 'vendor-b/shared', context_length: 300 },
      { id: 'vendor/Unique', context_length: 400 },
      { id: 'Same', context_length: 500 },
      { id: 'other/same', context_length: 600 },
      { id: 'vendor/Duplicate', context_length: 700 },
      { id: 'vendor/Duplicate', context_length: 800 },
    ] });
    initMetadataCache(contextWith({ [OPENROUTER_CACHE_KEY]: { data, fetchedAt: Date.now() } }) as unknown as vscode.ExtensionContext);
    const models = ['VeNdOr-A/sHaReD', 'SHARED', 'uNiQuE', 'same', 'vendor/Duplicate', 'duplicate', 'missing/unique'].map(id => routedModel(id));
    const result = enrichModelsWithOpenRouter(models);

    expect(result.map(model => model.contextWindow)).toEqual([100, undefined, 400, 500, 700, undefined, undefined]);
    for (const index of [1, 5, 6]) expect(result[index]).toBe(models[index]);
    expect(models.every(model => model.contextWindow === undefined)).toBe(true);
  });

  it('preserves declared values, false capabilities and their metadata sources', () => {
    const data = parseOpenRouterResponse({ data: [{
      id: 'vendor/model', context_length: 200_000, top_provider: { max_completion_tokens: 16_384 },
      architecture: { input_modalities: ['image'] }, supported_parameters: ['tools', 'reasoning'],
      pricing: { prompt: '0.000002', completion: '0.000004' },
    }] });
    initMetadataCache(contextWith({ [OPENROUTER_CACHE_KEY]: { data, fetchedAt: Date.now() } }) as unknown as vscode.ExtensionContext);
    const declared = routedModel('model', {
      catalogSource: 'configured', contextWindow: 64_000, maxOutputTokens: 8_192,
      imageInput: false, toolCalling: false, thinking: false,
      referencePricing: { currencyCode: 'USD', inputPer1M: 1 },
      metadataSources: { contextWindow: 'api', imageInput: 'api', toolCalling: 'api', referencePricing: 'api' },
    });
    const partial = routedModel('model', { imageInput: false, metadataSources: { imageInput: 'api' } });
    const result = enrichModelsWithOpenRouter([declared, partial]);

    expect(result[0]).toBe(declared);
    expect(result[1]).toMatchObject({ imageInput: false, toolCalling: true, thinking: true, contextWindow: 200_000,
      metadataSources: { imageInput: 'api', toolCalling: 'openrouter', contextWindow: 'openrouter' } });
  });

  it.each([
    undefined, {}, [{ id: 'model', fullId: '' }], [{ id: 'model', fullId: 'vendor/model', contextWindow: 0 }],
    [{ id: 'model', fullId: 'vendor/model', vision: 'true' }],
    Array.from({ length: OPENROUTER_MAX_ENTRIES + 1 }, () => ({ id: 'model', fullId: 'vendor/model' })),
  ].map(data => ({ data })))('ignores an invalid cached catalog without changing the model list %#', ({ data }) => {
    initMetadataCache(contextWith({ [OPENROUTER_CACHE_KEY]: { data, fetchedAt: Date.now() } }) as unknown as vscode.ExtensionContext);
    const models = [routedModel('model')];
    expect(enrichModelsWithOpenRouter(models)).toBe(models);
  });

  it('rebuilds matching for every batch after cached entries change', () => {
    const data = parseOpenRouterResponse({ data: [{ id: 'vendor/model', context_length: 100 }] });
    const context = contextWith({ [OPENROUTER_CACHE_KEY]: { data, fetchedAt: Date.now() } });
    initMetadataCache(context as unknown as vscode.ExtensionContext);
    const model = routedModel('model');
    expect(enrichModelsWithOpenRouter([model])[0].contextWindow).toBe(100);

    data.push(...parseOpenRouterResponse({ data: [{ id: 'other/model', context_length: 200 }] }));
    expect(enrichModelsWithOpenRouter([model])[0]).toBe(model);
    context.values.set(OPENROUTER_CACHE_KEY, { data: parseOpenRouterResponse({ data: [
      { id: 'new/model', context_length: 300 },
    ] }), fetchedAt: Date.now() });
    expect(enrichModelsWithOpenRouter([model])[0].contextWindow).toBe(300);
  });

  it('reuses a catalog index across connections and tracks replacements, edits, reordering and corruption', () => {
    const data = [
      { id: 'one', fullId: 'vendor/one', contextWindow: 100, vision: true },
      { id: 'two', fullId: 'vendor/two', contextWindow: 200, vision: false },
    ];
    initMetadataCache(contextWith({ [OPENROUTER_CACHE_KEY]: { data, fetchedAt: Date.now() } }) as unknown as vscode.ExtensionContext);
    const models = ['one', 'vendor/one', 'two', 'other/one'].map(id => routedModel(id));
    const windows = () => enrichModelsWithOpenRouter(models).map(model => model.contextWindow);
    expect(windows()).toEqual([100, 100, 200, undefined]);
    data[0] = { ...data[0], contextWindow: 300, vision: false };
    expect(enrichModelsWithOpenRouter([routedModel('one')])[0]).toMatchObject({ contextWindow: 300, imageInput: false });
    data.reverse();
    expect(windows()).toEqual([300, 300, 200, undefined]);
    data[0].id = 'one';
    data[0].fullId = 'other/one';
    expect(windows()).toEqual([undefined, 300, undefined, 200]);
    data[1].contextWindow = 0;
    expect(enrichModelsWithOpenRouter(models)).toBe(models);
    data[1].contextWindow = 400;
    expect(windows()).toEqual([undefined, 400, undefined, 200]);
    data.length++;
    expect(enrichModelsWithOpenRouter(models)).toBe(models);
  });

  it('uses validators for TTL refreshes but bypasses them for forced refreshes', async () => {
    const context = contextWith({
      catalog: { data: ['old'], etag: 'etag-1', lastModified: 'yesterday', fetchedAt: 0 },
    });
    initMetadataCache(context as unknown as vscode.ExtensionContext);
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(null, { status: 304 }))
      .mockResolvedValueOnce(new Response(JSON.stringify(['fresh'])));
    const spec = { key: 'catalog', url: 'https://example.test/catalog', ttlMs: 0, parse: JSON.parse };

    await scheduleRefresh(spec);
    expect(new Headers(fetchMock.mock.calls[0][1]?.headers).get('if-none-match')).toBe('etag-1');
    await scheduleRefresh(spec, { force: true });
    expect(new Headers(fetchMock.mock.calls[1][1]?.headers).get('if-none-match')).toBeNull();
    expect(getCachedData('catalog')).toEqual(['fresh']);
  });

  it('does not schedule refreshes before initialization or for fresh cache entries', () => {
    const spec = { key: 'catalog', url: 'https://example.test/catalog', ttlMs: 60_000, parse: JSON.parse };
    expect(scheduleRefresh(spec)).toBeUndefined();

    const fetchedAt = Date.now();
    const context = contextWith({ catalog: { data: ['fresh'], fetchedAt } });
    initMetadataCache(context as unknown as vscode.ExtensionContext);
    expect(scheduleRefresh(spec)).toBeUndefined();
    expect(context.values.get('catalog')).toEqual({ data: ['fresh'], fetchedAt });
  });

  it('keeps cached values and records useful diagnostics for HTTP and parse failures', async () => {
    const old = { data: ['old'], fetchedAt: 0 };
    const context = contextWith({ catalog: old });
    const log = vi.fn();
    initMetadataCache(context as unknown as vscode.ExtensionContext, log);
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('unavailable', { status: 503 }))
      .mockResolvedValueOnce(new Response('not json'));
    const spec = { key: 'catalog', url: 'https://example.test/catalog', ttlMs: 0, parse: JSON.parse, label: 'Catalog' };

    await scheduleRefresh(spec, { force: true });
    await scheduleRefresh(spec, { force: true });

    expect(context.values.get('catalog')).toBe(old);
    expect(log).toHaveBeenCalledWith('[Catalog] HTTP 503');
    expect(log).toHaveBeenCalledWith(expect.stringContaining('[Catalog] parse failed:'));
  });

  it('shares concurrent refresh work for one catalog key', async () => {
    const context = contextWith();
    initMetadataCache(context as unknown as vscode.ExtensionContext);
    let complete: ((response: Response) => void) | undefined;
    vi.spyOn(globalThis, 'fetch').mockReturnValue(new Promise<Response>((resolve) => { complete = resolve; }));
    const spec = { key: 'catalog', url: 'https://example.test/catalog', ttlMs: 0, parse: JSON.parse };

    const first = scheduleRefresh(spec, { force: true });
    const second = scheduleRefresh(spec, { force: true });
    expect(second).toBe(first);
    complete?.(new Response(JSON.stringify(['fresh'])));
    await first;
    expect(getCachedData('catalog')).toEqual(['fresh']);
  });
});
