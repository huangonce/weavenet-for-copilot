import { createHash, createHmac } from 'node:crypto';
import { getConfig } from '../config/config';
import type { ApiType, ConnectionProfile, ExtensionConfig } from '../config/config';
import { canonicalRelayHeaders } from '../relay/headers';
import { normalizeRelayBaseUrl } from '../relay/url';
import { stableJsonValue } from '../json';
import type { RoutedModel } from '../relay/types';

type ConnectionRoute = Pick<ExtensionConfig, 'profileId' | 'baseUrl' | 'requestHeaders'>;
declare const cacheRouteBrand: unique symbol;
export type CacheRouteId = string & { readonly [cacheRouteBrand]: true };

function canonicalConnection(config: ConnectionRoute) {
  return {
    profileId: config.profileId,
    baseUrl: normalizeRelayBaseUrl(config.baseUrl) ?? config.baseUrl.trim(),
    requestHeaders: canonicalRelayHeaders(config.requestHeaders),
  };
}

export function credentialRevision(apiKey: string, pepper: string): string {
  return createHmac('sha256', pepper).update('runtime-credential\0').update(apiKey).digest('hex');
}

/** Routing changes invalidate vision work independently of display and discovery rules. */
export function connectionRoutingIdentity(config: ConnectionRoute, credential: string | undefined): string {
  return createHash('sha256').update(JSON.stringify([canonicalConnection(config), credential])).digest('hex');
}

/** The process-local salt prevents correlating statistics across host restarts. */
export function cacheRouteId(
  config: ConnectionRoute, upstreamId: string, apiType: ApiType, apiKey: string, sessionSalt: Buffer,
): CacheRouteId {
  return createHmac('sha256', sessionSalt).update('cache-route\0')
    .update(JSON.stringify([canonicalConnection(config), apiKey, upstreamId, apiType])).digest('hex') as CacheRouteId;
}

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

/** Version 1.0.0 attached the complete credential-bound catalog identity to each conversation. */
export function legacyReplayIdentity(config: ExtensionConfig, model: RoutedModel, apiKey: string, pepper: string): string {
  const artifactIdentity = catalogArtifactRevision(config, apiKey, pepper);
  return createHash('sha256').update(JSON.stringify({ artifactIdentity, model: model.upstreamId, apiType: model.apiType })).digest('hex');
}

/** Preserve the 1.0.1+ wire identity independently of discovery and picker settings. */
export function replayIdentity(config: ExtensionConfig, model: RoutedModel, apiKey: string, pepper: string): string {
  const format = model.apiType === 'messages'
    ? [config.anthropicVersion, model.claude?.thinkingMode]
    : [model.openai?.replayReasoningContent === true, model.openai?.imageCompatibility === 'legacy-relay',
      model.apiType === 'responses' && model.openai?.encryptedReasoning === true,
      model.apiType === 'responses' && model.openai?.assistantPhase !== false];
  const { profileId, baseUrl, requestHeaders } = canonicalConnection(config);
  const route = [profileId, baseUrl, requestHeaders, model.upstreamId, model.apiType, format];
  return createHmac('sha256', pepper).update('replay-v2\0').update(JSON.stringify([apiKey, route])).digest('hex');
}

function canonicalCatalogIdentity(config: ExtensionConfig): string {
  return JSON.stringify(stableJsonValue({
    ...canonicalConnection(config),
    apiType: config.apiType,
    modelMetadataEnabled: config.modelMetadataEnabled,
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
