import type { OpenAIRequestCapabilities, ReasoningEffort } from './types';

const REASONING_EFFORTS: readonly ReasoningEffort[] = [
  'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max',
];
const TOKEN_LIMIT_FIELDS = new Set(['max_tokens', 'max_completion_tokens', 'omit']);

/** Normalizes only documented request capabilities; unknown values are ignored. */
export function normalizeOpenAIRequestCapabilities(value: unknown): OpenAIRequestCapabilities | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const tokenLimitField = typeof record.tokenLimitField === 'string' && TOKEN_LIMIT_FIELDS.has(record.tokenLimitField)
    ? record.tokenLimitField as OpenAIRequestCapabilities['tokenLimitField']
    : undefined;
  const reasoningEfforts = Array.isArray(record.reasoningEfforts)
    ? [...new Set(record.reasoningEfforts.filter(isReasoningEffort))]
    : undefined;
  const defaultReasoningEffort = isReasoningEffort(record.defaultReasoningEffort)
    && (!reasoningEfforts?.length || reasoningEfforts.includes(record.defaultReasoningEffort))
    ? record.defaultReasoningEffort
    : undefined;
  const result: OpenAIRequestCapabilities = {
    tokenLimitField,
    promptCacheKey: optionalBoolean(record.promptCacheKey),
    promptCacheDiagnostics: optionalBoolean(record.promptCacheDiagnostics),
    promptCacheTTL: record.promptCacheTTL === '30m' || record.promptCacheTTL === '12h' ? record.promptCacheTTL : undefined,
    tokenCounting: optionalBoolean(record.tokenCounting),
    store: optionalBoolean(record.store),
    strictTools: optionalBoolean(record.strictTools),
    parallelToolCalls: optionalBoolean(record.parallelToolCalls),
    replayReasoningContent: optionalBoolean(record.replayReasoningContent),
    assistantPhase: optionalBoolean(record.assistantPhase),
    encryptedReasoning: optionalBoolean(record.encryptedReasoning),
    reasoningSummary: optionalBoolean(record.reasoningSummary),
    sampling: optionalBoolean(record.sampling),
    samplingEfforts: Array.isArray(record.samplingEfforts) ? record.samplingEfforts.filter(isReasoningEffort) : undefined,
    imageCompatibility: record.imageCompatibility === 'legacy-relay' || record.imageCompatibility === 'standard' ? record.imageCompatibility : undefined,
    developerRole: optionalBoolean(record.developerRole),
    clientRequestId: optionalBoolean(record.clientRequestId),
    reasoningEfforts: reasoningEfforts?.length ? reasoningEfforts : undefined,
    defaultReasoningEffort,
  };
  return Object.values(result).some((entry) => entry !== undefined) ? result : undefined;
}

export function isReasoningEffort(value: unknown): value is ReasoningEffort {
  return typeof value === 'string' && (REASONING_EFFORTS as readonly string[]).includes(value);
}

function optionalBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}
