import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import { getConfig } from '../../src/config/config';
import { assembleModelCatalog, loadAllModels } from '../../src/copilot/modelRegistry';
import { ModelSnapshotStore } from '../../src/copilot/modelSnapshotStore';
import { getConfiguredReasoningEffort } from '../../src/copilot/helpers';
import { InMemoryMemento } from '../support/memento';
import { RelayClient } from '../../src/relay/client';
import { toRoutedModel } from '../../src/relay/models';
import * as metadata from '../../src/metadata/openrouterFallback';
import { RelayResponseParseError } from '../../src/relay/errors';

const PROFILE = { id: '11111111-1111-4111-8111-111111111111', name: 'Work', baseUrl: 'https://relay.example.test/v1' };

beforeEach(() => {
  vi.spyOn(vscode.workspace, 'getConfiguration').mockReturnValue({ get: () => undefined } as never);
  vi.spyOn(metadata, 'scheduleOpenRouterRefresh').mockReturnValue(undefined);
});
afterEach(() => vi.restoreAllMocks());

describe('explicit connection API routing', () => {
  it('keeps malformed and conflicting IDs out of the picker without losing valid Unicode routes', async () => {
    const config = { ...getConfig({ ...PROFILE, apiType: 'responses',
      models: [{ id: 'broken\ud800' }, { id: '模型😀', apiType: 'messages' }, { id: '模型😀' }],
      excludeModels: ['^blocked$'] }), modelMetadataEnabled: false };
    vi.spyOn(RelayClient.prototype, 'listModels').mockResolvedValue({ data: [
      { id: 'relay\udc00' }, { id: '模型😀', capabilities: { vision: true } },
    ] });
    const { models, directory } = await loadAllModels(config, 'key', () => {});
    expect(models.map(model => model.pickerId)).toEqual(['模型😀::messages', '模型😀::responses']);
    const stale = { ...toRoutedModel({ id: 'allowed' }, 'responses'), upstreamId: 'blocked' };
    expect(assembleModelCatalog(config, [stale, ...directory])).toEqual(models);
  });

  it('preserves duplicate metadata and per-protocol ordering without fixed declarations', () => {
    const config = { ...getConfig(PROFILE), modelMetadataEnabled: false };
    const directory = [
      toRoutedModel({ id: 'z', context_length: 8192, capabilities: { vision: true } }, 'responses'),
      toRoutedModel({ id: 'a' }, 'messages'),
      toRoutedModel({ id: 'z', capabilities: { tool_calling: true } }, 'messages'),
      toRoutedModel({ id: 'z', name: 'New label', capabilities: { vision: false } }, 'responses'),
    ];
    const result = assembleModelCatalog(config, directory);
    expect(result.map(model => model.pickerId)).toEqual(['a', 'z::messages', 'z::responses']);
    expect(result[1]).toMatchObject({ toolCalling: true });
    expect(result[2]).toMatchObject({ contextWindow: 8192, name: 'New label', imageInput: false });
    expect(directory[0].imageInput).toBe(true);
  });

  it.each(['chat-completions', 'responses', 'messages'] as const)('only reads /models when refreshing %s connections', async (apiType) => {
    const config = getConfig({ ...PROFILE, apiType });
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      data: [{ id: 'claude-test' }, { id: 'company-model' }],
    }), { headers: { 'content-type': 'application/json' } }));
    const result = await loadAllModels(config, 'key', () => {});
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch.mock.calls[0][0]).toBe('https://relay.example.test/v1/models');
    expect(fetch.mock.calls[0][1]?.method).toBeUndefined();
    expect(result.models).toHaveLength(2);
    expect(result.models.every((model) => model.apiType === apiType)).toBe(true);
    expect(new Headers(fetch.mock.calls[0][1]?.headers).get(apiType === 'messages' ? 'x-api-key' : 'authorization'))
      .toBe(apiType === 'messages' ? 'key' : 'Bearer key');
  });

  it('honors mixed model overrides regardless of names and connection defaults', async () => {
    vi.spyOn(RelayClient.prototype, 'listModels').mockResolvedValue({ data: [
      { id: 'claude-chat', capabilities: { tool_calling: true } },
      { id: 'anthropic/native' }, { id: 'company-responses' },
    ] });
    const config = getConfig({ ...PROFILE, apiType: 'chat-completions', models: [
      { id: 'anthropic/native', apiType: 'messages' },
      { id: 'company-responses', apiType: 'responses' },
    ] });
    const { models } = await loadAllModels(config, 'key', () => {});
    expect(models).toHaveLength(3);
    expect(models.find((model) => model.id === 'claude-chat')).toMatchObject({ toolCalling: true,
apiType: 'chat-completions' as const });
    expect(models.find((model) => model.id === 'anthropic/native')).toMatchObject({ apiType: 'messages' as const });
    expect(models.find((model) => model.id === 'company-responses')).toMatchObject({ apiType: 'responses' as const });
  });

  it('allows a Chat model to override a Responses connection', async () => {
    vi.spyOn(RelayClient.prototype, 'listModels').mockResolvedValue({ data: [{ id: 'chat-only' }] });
    const config = getConfig({ ...PROFILE, apiType: 'responses', models: [{ id: 'chat-only', apiType: 'chat-completions' }] });
    const { models } = await loadAllModels(config, 'key', () => {});
    expect(models).toHaveLength(1);
    expect(models[0].apiType).toBe('chat-completions');
  });

  it('preserves explicitly declared API variants for a repeated ID', async () => {
    vi.spyOn(RelayClient.prototype, 'listModels').mockResolvedValue({ data: [{ id: 'same' }] });
    const config = getConfig({ ...PROFILE, models: [
      { id: 'same', apiType: 'responses' }, { id: 'same', apiType: 'chat-completions' },
    ] });
    const { models } = await loadAllModels(config, 'key', () => {});
    expect(models).toHaveLength(2);
    expect(models.map(model => model.apiType)).toEqual(['chat-completions', 'responses']);
  });

  it('keeps discovered fields and lets explicit false override advertised capabilities', async () => {
    vi.spyOn(RelayClient.prototype, 'listModels').mockResolvedValue({ data: [{
      id: 'model', name: 'Upstream', context_length: 100_000,
      capabilities: { tool_calling: true, vision: true, openai: { tokenLimitField: 'max_completion_tokens' } },
    }] });
    const config = getConfig({ ...PROFILE, models: [{ id: 'model', imageInput: false, openai: { promptCacheKey: false } }] });
    const { models } = await loadAllModels(config, 'key', () => {});
    expect(models).toHaveLength(1);
    expect(models[0]).toMatchObject({ name: 'Upstream', toolCalling: true, imageInput: false, contextWindow: 100_000,
      openai: { tokenLimitField: 'max_completion_tokens', promptCacheKey: false }, metadataSources: { toolCalling: 'api' } });
    expect(models[0].metadataSources?.imageInput).toBeUndefined();
  });

  it('preserves a relay window when a model alias also matches a larger public window', () => {
    vi.spyOn(metadata, 'enrichModelsWithOpenRouter').mockImplementation(models => models.map(model => ({
      ...model, contextWindow: model.contextWindow ?? 1_050_000,
    })));
    const config = getConfig({ ...PROFILE, models: [{ id: 'astra', name: 'Work Astra' }] });
    const directory = [toRoutedModel({ id: 'astra', context_length: 256_000 }, 'responses')];
    expect(assembleModelCatalog(config, directory)).toMatchObject([{ name: 'Work Astra', contextWindow: 256_000 }]);
  });

  it('retains the directory snapshot and fixed models when discovery fails', async () => {
    vi.spyOn(RelayClient.prototype, 'listModels').mockResolvedValueOnce({ data: [{ id: 'available' }] }).mockRejectedValueOnce(new Error('offline'));
    const config = getConfig({ ...PROFILE, models: [{ id: 'fixed', apiType: 'responses', toolCalling: true }] });
    const first = await loadAllModels(config, 'key', () => {});
    const second = await loadAllModels(config, 'key', () => {}, first.directory);
    expect(second.directory).toEqual(first.directory);
    expect(second.models).toEqual(first.models);
    expect(second.directoryError).toBeInstanceOf(Error);
    expect(second.models.map((model) => model.id)).toEqual(['available', 'fixed']);
  });

  it('preserves the original directory failure when no models can be recovered', async () => {
    const failure = new RelayResponseParseError(200, 'html', '/models', 'req_directory');
    vi.spyOn(RelayClient.prototype, 'listModels').mockRejectedValue(failure);
    const debug = vi.fn();

    await expect(loadAllModels(getConfig(PROFILE), 'key', debug)).rejects.toBe(failure);

    expect(debug).toHaveBeenCalledWith(expect.anything(), expect.stringContaining('RelayResponseParseError(status=200, responseKind=html, endpoint=/models, requestId=req_directory)'));
  });

  it('uses fixed models without a directory, including after a directory failure', async () => {
    const failure = new Error('offline');
    const list = vi.spyOn(RelayClient.prototype, 'listModels').mockRejectedValue(failure);
    const config = { ...getConfig({ ...PROFILE, apiType: 'messages', models: [{ id: 'private', toolCalling: true }] }), modelMetadataEnabled: false };
    const result = await loadAllModels(config, undefined, () => {});
    expect(result.directory).toEqual([]);
    expect(result.models).toEqual(assembleModelCatalog(config, []));
    expect(list).not.toHaveBeenCalled();
    expect(result.models[0].apiType).toBe('messages');
    const retained = await loadAllModels(config, 'key', () => {});
    expect(retained.directory).toEqual(result.directory);
    expect(retained.models).toEqual(result.models);
    expect(retained.directoryError).toBe(failure);
  });

  it.each(['chat-completions', 'responses', 'messages'] as const)('keeps complete %s catalogs equivalent before and after directory projection', async (apiType) => {
    const discovered = [
      { id: 'shared::messages', name: 'Literal suffix', context_length: 64_000, capabilities: { vision: true } },
      { id: 'shared', name: 'Upstream', object: 'model', owned_by: 'relay', created: 123,
        context_length: 128_000, max_input_tokens: 96_000, max_output_tokens: 8_192,
        capabilities: { tool_calling: true, vision: true, reasoning: true,
          openai: { tokenLimitField: 'max_completion_tokens', promptCacheKey: true, reasoningEfforts: ['low', 'high'], defaultReasoningEffort: 'high' },
          claude: { thinkingMode: 'adaptive', reasoningEfforts: ['low', 'high'], defaultReasoningEffort: 'high' } } },
      { id: 'only-responses', max_input_tokens: 32_000, capabilities: { tools: true } },
      { id: 'hidden' },
      { id: 'only-responses', name: 'Later directory entry', max_output_tokens: 2_048 },
    ];
    const list = vi.spyOn(RelayClient.prototype, 'listModels').mockResolvedValue({ data: discovered });
    const config = { ...getConfig({ ...PROFILE, apiType,
      includeModels: ['^(shared(?:::messages)?|only-responses|fixed|hidden)$'], excludeModels: ['^hidden$'], models: [
        { id: 'shared', apiType: 'messages', name: 'Native override', toolCalling: false, claude: { reasoningEfforts: ['low'] } },
        { id: 'shared', apiType: 'responses', name: 'Responses override', imageInput: false, openai: { promptCacheKey: false } },
        { id: 'shared', apiType: 'chat-completions', contextWindow: 64_000, thinking: false },
        { id: 'shared', apiType: 'responses', maxOutputTokens: 4_096 },
        { id: 'only-responses', apiType: 'responses' },
        { id: 'fixed', toolCalling: true },
      ] }), modelMetadataEnabled: false };
    const rawDirectory = discovered.map(model => toRoutedModel(model, apiType));
    const expectedDirectory = [
      rawDirectory[0],
      ...(['messages', 'responses', 'chat-completions'] as const).map(type => toRoutedModel(discovered[1], type)),
      toRoutedModel({ ...discovered[2], ...discovered[4] }, 'responses'), rawDirectory[3],
    ];
    const expectedModels = assembleModelCatalog(config, rawDirectory);
    // Only the API projection iterates declarations; configured overrides use map.
    const projectionPasses = vi.spyOn(config.models, Symbol.iterator);
    const online = await loadAllModels(config, 'key', () => {});
    expect(online.directory).toEqual(expectedDirectory);
    expect(online.models).toEqual(expectedModels);
    expect(projectionPasses).toHaveBeenCalledOnce();
    projectionPasses.mockRestore();
    expect(online.models.map(model => [model.upstreamId, model.apiType, model.pickerId])).toEqual([
      ['fixed', apiType, 'fixed'], ['only-responses', 'responses', 'only-responses'],
      ['shared', 'chat-completions', 'shared::chat-completions'], ['shared', 'messages', 'shared::messages'],
      ['shared', 'responses', 'shared::responses'], ['shared::messages', apiType, 'shared::messages::2'],
    ]);
    expect(online.models[2]).toMatchObject({ contextWindow: 64_000, thinking: false });
    expect(online.models[3]).toMatchObject({ name: 'Native override', toolCalling: false, claude: { reasoningEfforts: ['low'] } });
    expect(online.models[4]).toMatchObject({ name: 'Responses override', imageInput: false, maxOutputTokens: 4_096, openai: { promptCacheKey: false } });

    const state = new InMemoryMemento();
    const revision = 'c'.repeat(64);
    await new ModelSnapshotStore(state).update(PROFILE.id, revision, online.directory);
    for (const [key, value] of state.values) state.values.set(key, JSON.parse(JSON.stringify(value)));
    const restored = new ModelSnapshotStore(state).get(PROFILE.id, revision)!;
    expect(restored.directory).toEqual(online.directory);
    const beforeAssembly = JSON.stringify(restored.directory);
    for (let pass = 0; pass < 3; pass++) {
      expect(assembleModelCatalog(config, restored.directory)).toEqual(expectedModels);
    }
    const offline = await loadAllModels(config, undefined, () => {}, restored.directory);
    expect(offline.directory).toEqual(online.directory);
    expect(offline.models).toEqual(expectedModels);
    expect(JSON.stringify(restored.directory)).toBe(beforeAssembly);
    expect(list).toHaveBeenCalledOnce();

    const failure = new Error('offline');
    list.mockRejectedValueOnce(failure);
    const retained = await loadAllModels(config, 'key', () => {}, restored.directory);
    expect(retained.directory).toEqual(restored.directory);
    expect(retained.models).toEqual(expectedModels);
    expect(retained.directoryError).toBe(failure);
    expect(JSON.stringify(restored.directory)).toBe(beforeAssembly);
  });

  it('assembles the same API variants and overrides after a serialized offline restart', async () => {
    vi.spyOn(RelayClient.prototype, 'listModels').mockResolvedValue({ data: [
      { id: 'shared', name: 'Upstream', context_length: 100_000, capabilities: { vision: true, tool_calling: true } },
      { id: 'hidden' },
    ] });
    const config = { ...getConfig({ ...PROFILE, apiType: 'messages', includeModels: ['^(shared|fixed)$'], models: [
      { id: 'shared', apiType: 'responses', imageInput: false },
      { id: 'shared', toolCalling: false },
      { id: 'fixed', toolCalling: true },
    ] }), modelMetadataEnabled: false };
    const online = await loadAllModels(config, 'key', () => {});
    const state = new InMemoryMemento();
    const revision = 'a'.repeat(64);
    await new ModelSnapshotStore(state).update(PROFILE.id, revision, online.directory);
    for (const [key, value] of state.values) state.values.set(key, JSON.parse(JSON.stringify(value)));
    const restored = new ModelSnapshotStore(state).get(PROFILE.id, revision)!;
    const offline = assembleModelCatalog(config, restored.directory);
    expect(offline).toEqual(online.models);
    expect(offline.map(model => [model.upstreamId, model.apiType, model.pickerId])).toEqual([
      ['fixed', 'messages', 'fixed'], ['shared', 'messages', 'shared::messages'], ['shared', 'responses', 'shared::responses'],
    ]);
    expect(offline[1]).toMatchObject({ name: 'Upstream', toolCalling: false, imageInput: true, contextWindow: 100_000 });
    expect(offline[2]).toMatchObject({ toolCalling: true, imageInput: false });
    expect(restored.directory.map(model => model.id)).toEqual(['shared', 'shared', 'hidden']);
    expect(restored).not.toHaveProperty('models');
    expect(restored).not.toHaveProperty('snapshots');
  });

  it('recovers missing API variants and their capabilities from a verified v2 directory', async () => {
    const config = { ...getConfig({ ...PROFILE, models: [
      { id: 'shared', apiType: 'responses', imageInput: false },
      { id: 'shared', apiType: 'chat-completions' },
    ] }), modelMetadataEnabled: false };
    const state = new InMemoryMemento();
    const revision = 'b'.repeat(64);
    const cached = [{ id: 'shared', upstreamId: 'shared', pickerId: 'shared', protocol: 'openai', route: 'openai',
      openaiApi: 'chat', toolCalling: true, imageInput: true, maxInputTokens: 64_000 }];
    state.values.set(`weavenet-copilot.modelSnapshots.v2.${PROFILE.id}.${revision}`, {
      schemaVersion: 2, profileId: PROFILE.id, catalogRevision: revision, savedAt: Date.now(), models: cached,
      snapshots: { openai: cached, chatgpt: [], claude: [] },
    });
    const restored = new ModelSnapshotStore(state).get(PROFILE.id, revision)!;
    const offline = assembleModelCatalog(config, restored.directory);
    vi.spyOn(RelayClient.prototype, 'listModels').mockResolvedValue({ data: [
      { id: 'shared', max_input_tokens: 64_000, capabilities: { tool_calling: true, vision: true } },
    ] });
    const online = await loadAllModels(config, 'key', () => {});
    const capabilities = (models: typeof online.models) => models.map(model => ({
      pickerId: model.pickerId, apiType: model.apiType, toolCalling: model.toolCalling,
      imageInput: model.imageInput, maxInputTokens: model.maxInputTokens,
    }));
    expect(capabilities(offline)).toEqual(capabilities(online.models));
    expect(capabilities(offline)).toEqual([
      { pickerId: 'shared::chat-completions', apiType: 'chat-completions', toolCalling: true, imageInput: true, maxInputTokens: 64_000 },
      { pickerId: 'shared::responses', apiType: 'responses', toolCalling: true, imageInput: false, maxInputTokens: 64_000 },
    ]);
  });

  it.each(['chat-completions', 'responses', 'messages'] as const)('removes inherited defaults excluded by a %s effort override', (apiType) => {
    const config = { ...getConfig({ ...PROFILE, apiType, models: [{ id: 'effort',
      ...(apiType === 'messages' ? { claude: { reasoningEfforts: ['low' as const] } }
        : { openai: { reasoningEfforts: ['low' as const] } }),
    }] }), modelMetadataEnabled: false };
    const directory = [toRoutedModel({ id: 'effort', capabilities: { reasoning: true,
      claude: { thinkingMode: 'adaptive', reasoningEfforts: ['low', 'high'], defaultReasoningEffort: 'high' },
      openai: { reasoningEfforts: ['low', 'high'], defaultReasoningEffort: 'high' },
    } }, apiType)];
    const [model] = assembleModelCatalog(config, directory);
    const capabilities = apiType === 'messages' ? model.claude : model.openai;
    expect(capabilities?.reasoningEfforts).toEqual(['low']);
    expect(capabilities?.defaultReasoningEffort).toBeUndefined();
    expect(getConfiguredReasoningEffort(model, {} as never)).toBe(apiType === 'messages' ? 'low' : undefined);
    expect(getConfiguredReasoningEffort(model, { modelOptions: { reasoningEffort: 'high' } } as never)).toBe(apiType === 'messages' ? 'low' : undefined);
    expect(getConfiguredReasoningEffort(model, { modelOptions: { reasoningEffort: 'low' } } as never)).toBe('low');
  });

  it('does not refresh or use public metadata when disabled', async () => {
    vi.spyOn(metadata, 'enrichModelsWithOpenRouter').mockImplementation((models) => models.map((model) => ({ ...model, imageInput: true })));
    vi.spyOn(RelayClient.prototype, 'listModels').mockResolvedValue({ data: [{ id: 'unknown' }] });
    const config = { ...getConfig(PROFILE), modelMetadataEnabled: false };
    const result = await loadAllModels(config, 'key', () => {});
    expect(metadata.scheduleOpenRouterRefresh).not.toHaveBeenCalled();
    expect(metadata.enrichModelsWithOpenRouter).not.toHaveBeenCalled();
    expect(result.models[0].imageInput).toBeUndefined();
  });
});
