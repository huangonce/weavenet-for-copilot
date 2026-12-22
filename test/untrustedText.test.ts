import { afterEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import { getConfig } from '../src/config/config';
import { formatLogError } from '../src/copilot/requestDiagnostics';
import { createRelayRequestError, createRelayStreamError } from '../src/relay/errors';
import { toChatInformation, toRoutedModel } from '../src/relay/models';

afterEach(() => vi.restoreAllMocks());
function settings(values: Record<string, unknown> = {}) {
  vi.spyOn(vscode.workspace, 'getConfiguration').mockReturnValue({ get: (key: string) => values[key], inspect: () => undefined } as never);
  return getConfig();
}

describe('settings with the wrong type', () => {
  const names = ['anthropicVersion', 'openaiPromptCacheKey', 'claudePromptCaching', 'claudePromptCachingTTL', 'temperature', 'topP',
    'requestTimeoutSeconds', 'streamIdleTimeoutSeconds', 'debug', 'modelNamePrefix', 'maxInputTokens', 'maxOutputTokens',
    'imageInputModels', 'disabledImageInputModels', 'visionProxyEnabled', 'visionProxyModel', 'visionProxyPrompt', 'metadataRefreshHours'];
  it.each([{ a: 1 }, NaN, [1, null]])('falls back to the defaults for %j', value => {
    const defaults = settings();
    expect(settings(Object.fromEntries(names.map(name => [name, value])))).toEqual(defaults);
  });

  it('keeps valid entries and does not read a string as a list or a switch', () => {
    const config = settings({ imageInputModels: ['^a$', 5], disabledImageInputModels: 'abc', debug: 'false', requestTimeoutSeconds: '9' });
    expect(config.imageInputModels).toEqual([/^a$/]);
    expect(config).toMatchObject({ disabledImageInputModels: [], debug: false, requestTimeoutMs: 120_000 });
  });
});

describe('relay text in the model picker and log', () => {
  it('drops non-text and unsafe characters from catalog labels', () => {
    const config = settings();
    const info = (model: object) => toChatInformation(toRoutedModel({ id: 'model', ...model } as never, 'responses'), config, true);
    const invalid = info({ name: { a: 1 }, owned_by: { b: 1 } });
    expect(invalid.name).toBe('[WN] model');
    expect(invalid.detail).not.toContain('object');
    expect(info({ name: 'A\n\u202eB' }).name).toBe('[WN] A B');
    expect(info({ name: '👩‍💻 模型' }).name).toBe('[WN] 👩‍💻 模型');
    expect(info({ name: 'x'.repeat(5_000) }).name.length).toBeLessThanOrEqual(205);
  });

  it('keeps upstream error codes on one log line', () => {
    const detail = { error: { message: 'x', code: 'a\n[2026] forged', type: 'b\r\nc', request_id: 'id\n1' } };
    for (const error of [createRelayRequestError(401, '', 'application/json', JSON.stringify(detail)), createRelayStreamError('OpenAI', detail)]) {
      const line = formatLogError(error);
      expect(line).toContain('upstreamCode=a[2026]_forged');
      expect(line).not.toMatch(/[\r\n]/);
    }
  });
});
