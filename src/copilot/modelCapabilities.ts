import type { ExtensionConfig } from '../config/config';
import type { RoutedModel } from '../relay/types';

/** Only a connection owner's explicit model declaration can opt into
 * forwarding response IDs or requesting a different retention period. */
export function resolveCacheCapabilities(config: ExtensionConfig, model: RoutedModel) {
  const enabled = config.openaiPromptCaching;
  const keySupport = model.openai?.promptCacheKey;
  const sendKey = enabled && (keySupport ?? Boolean(config.openaiPromptCacheKey));
  let compare = false;
  let ttl: '30m' | '12h' | undefined;
  if (enabled && model.apiType === 'responses') {
    for (const entry of config.models) {
      if (entry.id !== model.upstreamId || (entry.apiType ?? config.apiType) !== model.apiType) continue;
      compare = entry.openai?.promptCacheDiagnostics ?? compare;
      ttl = entry.openai?.promptCacheTTL ?? ttl;
    }
  }
  return { sendKey, compare: config.debug && compare, ttl };
}
