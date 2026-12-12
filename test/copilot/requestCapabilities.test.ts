import * as vscode from 'vscode';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveClaudeRequestCapabilities, resolveDeveloperRole, resolveOpenAIRequestCapabilities } from '../../src/copilot/requestCapabilities';
import { createProtocolContext } from '../support/protocol';
import type { ApiType, ConfiguredModel } from '../../src/config/config';

function context(apiType: ApiType, model: Partial<ConfiguredModel>) {
  return createProtocolContext(apiType, model, [vscode.LanguageModelChatMessage.User('question')], {
    toolMode: vscode.LanguageModelChatToolMode.Auto,
    modelOptions: { temperature: 1.4, top_p: 0.5, max_tokens: 8_000, reasoningEffort: 'low' },
  });
}

beforeEach(() => {
  vi.spyOn(vscode.workspace, 'getConfiguration').mockReturnValue({ get: () => undefined } as never);
});
afterEach(() => vi.restoreAllMocks());

describe.each(['chat-completions', 'responses'] as const)('%s capabilities', apiType => {
  it('honors explicit developer roles and uses the endpoint default when absent', () => {
    const { routedModel } = context(apiType, {});
    expect(resolveDeveloperRole(routedModel)).toBe(apiType === 'responses');
    for (const developerRole of [false, true]) {
      expect(resolveDeveloperRole({ ...routedModel, openai: { developerRole } })).toBe(developerRole);
    }
  });

  it('resolves the requested effort before the sampling gate and caps the endpoint output limit', () => {
    const current = context(apiType, { thinking: true, maxOutputTokens: 3_000,
      openai: { tokenLimitField: 'max_completion_tokens', reasoningEfforts: ['low', 'medium'],
        samplingEfforts: ['low'], reasoningSummary: true } });
    const result = resolveOpenAIRequestCapabilities(current, true);
    expect(result.sampling).toEqual({ temperature: 1.4 });
    expect(result.reasoningEffort).toBe('low');
    expect(result.reasoningSummary).toBe(true);
    expect(result.tokenLimit).toEqual(apiType === 'responses' ? { max_output_tokens: 3_000 } : { max_completion_tokens: 3_000 });
  });

  it('retains explicit sampling vetoes and the image-specific limit omission', () => {
    const current = context(apiType, { thinking: true, openai: {
      sampling: false, samplingEfforts: ['low'], imageCompatibility: 'legacy-relay',
    } });
    expect(resolveOpenAIRequestCapabilities(current, true)).toMatchObject({
      useImageHints: false, sampling: {}, reasoningSummary: false,
    });
    expect(resolveOpenAIRequestCapabilities(current, true).tokenLimit).toEqual({});
    expect(resolveOpenAIRequestCapabilities(current, false).tokenLimit)
      .toEqual(apiType === 'responses' ? { max_output_tokens: 8_000 } : { max_tokens: 8_000 });
  });
});

describe('Claude Messages capabilities', () => {
  it('lets explicit vetoes override legacy manual defaults', () => {
    const current = context('messages', { thinking: true, claude: { thinkingMode: 'manual', sampling: false, forcedToolChoice: false } });
    const result = resolveClaudeRequestCapabilities(current, true, true);
    expect(result.forcedAllowed).toBe(false);
    expect(result.thinking).toBeUndefined();
    expect(result.sampling.temperature).toBeUndefined();
  });

  it('uses implicit thinking without a manual budget and keeps adaptive effort gated by replay support', () => {
    const implicit = context('messages', { thinking: true });
    expect(resolveClaudeRequestCapabilities(implicit, false, true).thinking).toBeUndefined();
    const adaptive = context('messages', { thinking: true, claude: { thinkingMode: 'adaptive', forcedToolChoice: true } });
    expect(resolveClaudeRequestCapabilities(adaptive, true, false).thinking).toBeUndefined();
    expect(resolveClaudeRequestCapabilities(adaptive, true, true).thinking)
      .toEqual({ thinking: { type: 'adaptive' }, output_config: { effort: 'low' } });
  });
});
