import { vi } from 'vitest';
import type { MockInstance } from 'vitest';
import type * as vscode from 'vscode';
import { getConfig } from '../../src/config/config';
import type { ApiType, ConfiguredModel } from '../../src/config/config';
import { snapshotChatRequest, snapshotChatResponseOptions } from '../../src/copilot/canonicalRequest';
import { fromConfiguredModel, toChatInformation } from '../../src/relay/models';
import { cacheRouteId } from '../../src/copilot/catalogIdentity';

export const protocolTestProfile = Object.freeze({
  id: '11111111-1111-4111-8111-111111111111', name: 'Test', baseUrl: 'https://relay.example.test/v1',
});

export function createProtocolContext(
  apiType: ApiType, model: Partial<ConfiguredModel>,
  messages: readonly vscode.LanguageModelChatRequestMessage[], options: vscode.ProvideLanguageModelChatResponseOptions,
) {
  const config = getConfig({ ...protocolTestProfile, apiType });
  const routedModel = fromConfiguredModel({ id: 'model', apiType, ...model });
  const parts: vscode.LanguageModelResponsePart[] = [];
  return { config, routedModel, model: toChatInformation(routedModel, config, true),
    messages: snapshotChatRequest(messages), options: snapshotChatResponseOptions(options),
    progress: { report(part: vscode.LanguageModelResponsePart) { parts.push(part); } }, parts,
    token: { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) } as vscode.CancellationToken,
    apiKey: 'synthetic', protocolIdentity: 'a'.repeat(64), debug: vi.fn(),
    cacheRouteId: cacheRouteId(config, routedModel.upstreamId, apiType, 'synthetic', Buffer.alloc(32)),
  };
}

export function jsonResponse(value: unknown): Response {
  return new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });
}

export function requestBody(fetch: MockInstance<typeof globalThis.fetch>, index = 0): ReturnType<typeof JSON.parse> {
  return JSON.parse(String(fetch.mock.calls[index][1]?.body));
}
