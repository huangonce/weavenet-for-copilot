import { createHash, createHmac } from 'node:crypto';
import { getConfig } from '../config/config';
import type { ConnectionProfile, ExtensionConfig } from '../config/config';
import { canonicalRelayHeaders } from '../relay/headers';
import { normalizeRelayBaseUrl } from '../relay/url';
import { stableJsonValue } from '../json';
import type { RoutedModel } from '../relay/types';

/**
 * Process-local equality token for catalog-affecting connection settings.
 * Bindings may retain it, but persisted artifacts must use the peppered
 * credential-bound identity below so low-entropy header values cannot be
 * guessed offline.
 */
export function catalogRevision(profile: ConnectionProfile): string {
  return hashCatalogIdentity(getConfig(profile));
}

/**
 * Credential-bound catalog identity used for persisted snapshots and probe
 * verdicts. An installation-local SecretStorage pepper keys the HMAC, so the
 * persisted digest exposes neither the API key nor an offline verifier for a
 * weak key.
 */
export function catalogArtifactRevision(
  config: ExtensionConfig,
  apiKey: string,
  pepper: string,
): string {
  return createHmac('sha256', pepper)
    .update('credential\0')
    .update(apiKey)
    .update('\0catalog\0')
    .update(canonicalCatalogIdentity(config))
    .digest('hex');
}

export function hashCatalogIdentity(config: ExtensionConfig): string {
  return createHash('sha256')
    .update(canonicalCatalogIdentity(config))
    .digest('hex');
}

/** Picker labels, discovery filters and cache diagnostics do not change wire history. */
export function replayIdentity(config: ExtensionConfig, model: RoutedModel, apiKey: string, pepper: string): string {
  const format = model.apiType === 'messages'
    ? [config.anthropicVersion, model.claude?.thinkingMode]
    : [model.openai?.replayReasoningContent === true, model.openai?.imageCompatibility === 'legacy-relay',
      model.apiType === 'responses' && model.openai?.encryptedReasoning === true,
      model.apiType === 'responses' && model.openai?.assistantPhase !== false];
  const route = [config.profileId, normalizeRelayBaseUrl(config.baseUrl), canonicalRelayHeaders(config.requestHeaders),
    model.upstreamId, model.apiType, format];
  return createHmac('sha256', pepper).update('replay-v2\0').update(JSON.stringify([apiKey, route])).digest('hex');
}

function canonicalCatalogIdentity(config: ExtensionConfig): string {
  return JSON.stringify(stableJsonValue({
    profileId: config.profileId,
    baseUrl: normalizeRelayBaseUrl(config.baseUrl) ?? config.baseUrl.trim(),
    apiType: config.apiType,
    modelMetadataEnabled: config.modelMetadataEnabled,
    requestHeaders: canonicalRelayHeaders(config.requestHeaders),
    includeModels: normalizedPatterns(config.includeModels),
    excludeModels: normalizedPatterns(config.excludeModels),
    // Declaration order is significant: later duplicate model declarations
    // participate in deterministic merge/veto behavior.
    models: config.models,
  }));
}

function normalizedPatterns(patterns: readonly RegExp[]): string[] {
  return [...new Set(patterns.map((pattern) => pattern.source))].sort();
}
