import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import type { ResponsesMetadata, ResponsesRequest } from '../relay/types';
import type { CanonicalChatRequestSnapshot } from './canonicalRequest';

const MAX_BASELINES = 256;
const BASELINE_TTL_MS = 30 * 60_000;
const SERVICE_TIERS = new Set(['auto', 'default', 'flex', 'scale', 'priority', 'fast', 'ultrafast']);
const DIAGNOSTIC_TYPES = new Set(['cache_hit', 'cache_miss', 'comparison_response_not_found', 'unavailable']);
const MISS_REASONS = new Set([
  'model_changed', 'prompt_cache_key_changed', 'service_tier_changed', 'tools_changed', 'text_format_changed',
  'reasoning_effort_changed', 'verbosity_changed', 'context_compacted', 'input_changed',
]);

export function safeCacheDiagnostic(value: unknown): string {
  return typeof value === 'string' && (DIAGNOSTIC_TYPES.has(value) || MISS_REASONS.has(value)) ? value : 'unknown';
}

function cacheDiagnosticFields(raw: unknown) {
  const data = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : undefined;
  const type = typeof data?.type === 'string' && DIAGNOSTIC_TYPES.has(data.type) ? data.type : 'unknown';
  const reason = type === 'cache_miss' && typeof data?.reason === 'string' && MISS_REASONS.has(data.reason)
    ? data.reason : 'unknown';
  return { data, type, reason };
}

export function responsesCacheDiagnostic(metadata: ResponsesMetadata): string | undefined {
  const { type, reason } = cacheDiagnosticFields(metadata.prompt_cache_diagnostics);
  if (type === 'unknown') return undefined;
  return reason === 'unknown' ? type : reason;
}

/** Only the opaque reference crosses the host-history boundary. */
export class ResponsesCacheBaselines {
  private readonly entries = new Map<string, { identity: string; id: string; timer: NodeJS.Timeout }>();

  lookup(messages: CanonicalChatRequestSnapshot, identity: string): string | undefined {
    const last = messages.messages.findLast(message => message.role === 'assistant');
    const part = last?.content.findLast(candidate => candidate.kind === 'thinking' && candidate.protocolReplay !== undefined);
    const replay = part?.kind === 'thinking' ? part.protocolReplay : undefined;
    if (replay?.apiType !== 'responses' || replay.identity !== identity || typeof replay.cacheBaseline !== 'string') return undefined;
    const entry = this.entries.get(replay.cacheBaseline);
    return entry?.identity === identity ? entry.id : undefined;
  }

  prepare(identity: string, id: string | undefined) {
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,256}$/u.test(id)) return undefined;
    const reference = randomUUID();
    // Defer registration until tool, replay and usage publication have all succeeded.
    const commit = () => {
      if (this.entries.size >= MAX_BASELINES) {
        const oldest = this.entries.keys().next().value!;
        clearTimeout(this.entries.get(oldest)!.timer);
        this.entries.delete(oldest);
      }
      const timer = setTimeout(() => this.entries.delete(reference), BASELINE_TTL_MS);
      timer.unref();
      this.entries.set(reference, { identity, id, timer });
    };
    return { reference, commit };
  }
}

/** Never include response IDs, upstream model strings, or free-form diagnostics. */
export function formatResponsesMetadata(request: ResponsesRequest, metadata: ResponsesMetadata): string {
  const modelMatch = typeof metadata.model === 'string' && metadata.model ? metadata.model === request.model : 'unknown';
  const serviceTier = metadata.service_tier && SERVICE_TIERS.has(metadata.service_tier) ? metadata.service_tier : 'unknown';
  const { data, type, reason } = cacheDiagnosticFields(metadata.prompt_cache_diagnostics);
  const comparisonRequested = Boolean(request.prompt_cache_options?.comparison_response_id);
  const summary = `modelMatch=${modelMatch} serviceTier=${serviceTier} comparisonRequested=${comparisonRequested} cacheDiagnostics=${type}`;
  if (!data || type !== 'cache_miss') return summary;
  const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 'n/a';
  return `${summary} reason=${reason} comparisonReusableTokens=${count(data.comparison_reusable_tokens)}`
    + ` cacheMissedTokens=${count(data.cache_missed_tokens)}`;
}

/** A single debug-enabled extension host can compare signatures across requests. */
export class ResponsesCacheDiagnostics {
  private readonly key = randomBytes(32);
  private readonly scope = this.sign('scope', '');
  private readonly recentLengths = new Set<number>();

  private sign(field: string, bytes: string | Buffer): string {
    return createHmac('sha256', this.key).update(field).update('\0').update(bytes).digest('hex').slice(0, 32);
  }

  summarize(request: ResponsesRequest) {
    const { model, input, instructions, tools, prompt_cache_options, ...options } = request;
    const items = typeof input === 'string' ? [input] : input;
    let start = 0;
    for (const item of items) {
      if (typeof item === 'string' || !('role' in item) || item.role !== 'developer') break;
      start++;
    }

    const historyItems = items.length - start;
    const checkpoints = new Set([...this.recentLengths, historyItems]);
    for (let count = 1; count < historyItems; count *= 2) checkpoints.add(count);
    const historyPrefixes: Record<number, string> = {};
    // Newlines delimit serialized JSON items unambiguously. Only keyed digests
    // leave this method. Hash.copy lets all checkpoints share one pass.
    const history = createHash('sha256').update(typeof input === 'string' ? 'string\n' : 'array\n');
    if (checkpoints.has(0)) historyPrefixes[0] = this.sign('history', history.copy().digest());
    for (let index = start; index < items.length; index++) {
      history.update(JSON.stringify(items[index])).update('\n');
      const count = index - start + 1;
      if (checkpoints.has(count)) historyPrefixes[count] = this.sign('history', history.copy().digest());
    }

    // Include recent request boundaries even when multiple conversations
    // interleave. Retain only lengths, never past messages or tool definitions.
    this.recentLengths.delete(historyItems);
    this.recentLengths.add(historyItems);
    if (this.recentLengths.size > 16) this.recentLengths.delete(this.recentLengths.values().next().value!);

    return {
      scope: this.scope,
      developer: start ? this.sign('developer', JSON.stringify(items.slice(0, start))) : null,
      instructions: instructions === undefined ? null : this.sign('instructions', JSON.stringify(instructions)),
      tools: tools === undefined ? null : this.sign('tools', JSON.stringify(tools)),
      options: this.sign('options', JSON.stringify([model, options, prompt_cache_options?.ttl])),
      historyItems,
      historyPrefixes,
    };
  }
}
