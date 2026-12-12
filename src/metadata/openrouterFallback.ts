import type {
  ModelMetadataSource,
  ModelMetadataSources,
  ReferencePricing,
  ReferenceTokenRates,
  RoutedModel,
} from '../relay/types.js';
import { getCachedData, scheduleRefresh } from './metadataCache.js';
import { tokenLimit } from '../relay/tokenLimits';

/**
 * Runtime metadata layer backed by OpenRouter's public model catalog.
 * Matching is intentionally exact and conservative: relay metadata wins, and
 * OpenRouter only fills fields that the relay did not provide.
 */

export const OPENROUTER_CACHE_KEY = 'weavenet.metadata.openrouter.v5';
const LEGACY_OPENROUTER_CACHE_KEY = 'weavenet.metadata.openrouter.v4';
export const OPENROUTER_API_URL = 'https://openrouter.ai/api/v1/models';
export const OPENROUTER_MAX_BODY_BYTES = 10 * 1024 * 1024;
export const OPENROUTER_MAX_ENTRIES = 10_000;

interface OpenRouterRates {
  readonly prompt?: string;
  readonly completion?: string;
  readonly input_cache_read?: string;
  readonly input_cache_write?: string;
}

interface OpenRouterModel {
  readonly id?: string;
  readonly name?: string;
  readonly context_length?: number;
  readonly architecture?: {
    readonly input_modalities?: readonly string[];
    readonly output_modalities?: readonly string[];
  };
  readonly supported_parameters?: readonly string[];
  readonly top_provider?: {
    readonly context_length?: number;
    readonly max_completion_tokens?: number;
  };
  readonly pricing?: OpenRouterRates & {
    readonly overrides?: readonly ((OpenRouterRates & { readonly min_prompt_tokens?: number }) | null | undefined)[];
  };
}

interface OpenRouterResponse {
  readonly data?: readonly (OpenRouterModel | null | undefined)[];
}

interface OpenRouterCatalogEntry {
  readonly id: string;
  readonly fullId: string;
  readonly contextWindow?: number;
  readonly maxOutputTokens?: number;
  readonly vision?: boolean;
  readonly toolCalling?: boolean;
  readonly reasoning?: boolean;
  readonly referencePricing?: ReferencePricing;
}

/**
 * Schedules a fire-and-forget background refresh of the OpenRouter catalog.
 *
 * Safe to call on every `listModels()`; the cache layer enforces TTL and
 * coalesces concurrent calls. Pass `force = true` to bypass TTL/ETag for a
 * user-initiated full refresh; returns the inflight Promise when a fetch is
 * actually performed.
 */
export function scheduleOpenRouterRefresh(ttlMs: number, force = false): Promise<void> | undefined {
  return scheduleRefresh<OpenRouterCatalogEntry[]>(
    {
      key: OPENROUTER_CACHE_KEY,
      url: OPENROUTER_API_URL,
      ttlMs,
      label: 'openrouter',
      maxBodyBytes: OPENROUTER_MAX_BODY_BYTES,
      parse: (body) => parseOpenRouterResponse(JSON.parse(body) as OpenRouterResponse),
    },
    { force },
  );
}

/**
 * Normalizes the OpenRouter API response into our compact entry shape.
 *
 * Each OpenRouter model id looks like `vendor/model-name`; the compact entry
 * keeps both the full id and the bare id. Bare-id enrichment is used only
 * when exactly one catalog candidate exists, avoiding cross-vendor matches.
 */
export function parseOpenRouterResponse(payload: OpenRouterResponse): OpenRouterCatalogEntry[] {
  if (!Array.isArray(payload?.data)) throw new Error('OpenRouter catalog must contain a data array.');
  const models: readonly (OpenRouterModel | null | undefined)[] = payload.data;
  if (models.length > OPENROUTER_MAX_ENTRIES) {
    throw new Error(`OpenRouter catalog exceeds ${OPENROUTER_MAX_ENTRIES} entries`);
  }
  const entries: OpenRouterCatalogEntry[] = [];

  for (const m of models) {
    if (!m?.id || typeof m.id !== 'string') continue;
    const entry = toEntry(m);
    if (entry) entries.push(entry);
  }

  if (models.length && !entries.length) throw new Error('OpenRouter catalog contains no valid model IDs.');
  return entries;
}

function stripVendor(fullId: string): string {
  const slash = fullId.lastIndexOf('/');
  return slash >= 0 ? fullId.slice(slash + 1) : fullId;
}

function toEntry(model: OpenRouterModel): OpenRouterCatalogEntry | undefined {
  const fullId = model.id?.trim();
  const id = fullId ? stripVendor(fullId) : '';
  if (!id) return undefined;
  const params = new Set(Array.isArray(model.supported_parameters) ? model.supported_parameters.filter(isString) : []);
  const inputModalities = new Set(Array.isArray(model.architecture?.input_modalities)
    ? model.architecture.input_modalities.filter(isString)
    : []);
  const contextWindow =
    tokenLimit(model.context_length, 2) ?? tokenLimit(model.top_provider?.context_length, 2);
  const maxOutputTokens = tokenLimit(model.top_provider?.max_completion_tokens);
  return {
    id,
    fullId: fullId!,
    contextWindow,
    maxOutputTokens,
    vision: inputModalities.has('image') ? true : undefined,
    toolCalling: params.has('tools') || params.has('tool_choice') ? true : undefined,
    reasoning:
      params.has('reasoning') || params.has('reasoning_effort') || params.has('include_reasoning')
        ? true
        : undefined,
    referencePricing: toReferencePricing(model.pricing),
  };
}

function perMillion(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined;
  const decimal = /^([+-]?(?:\d+(?:\.\d*)?|\.\d+))(?:e([+-]?\d+))?$/i.exec(value.trim());
  if (!decimal) return undefined;
  const [, coefficient, exponent = '0'] = decimal;
  // Shift the decimal exponent before converting to a binary float. For example,
  // the per-token rate 0.0000004 becomes exactly the number represented by "0.4".
  const scaled = Number(`${coefficient}e${Number(exponent) + 6}`);
  if (scaled === 0) return /[1-9]/.test(coefficient) ? undefined : 0;
  return Number.isFinite(scaled) && scaled > 0 ? scaled : undefined;
}

function referenceRates(pricing: OpenRouterRates): ReferenceTokenRates | undefined {
  const inputPer1M = perMillion(pricing.prompt);
  const outputPer1M = perMillion(pricing.completion);
  const cacheHitPer1M = perMillion(pricing.input_cache_read);
  const cacheCreationPer1M = perMillion(pricing.input_cache_write);
  if (inputPer1M === undefined && outputPer1M === undefined && cacheHitPer1M === undefined && cacheCreationPer1M === undefined) {
    return undefined;
  }
  return { inputPer1M, outputPer1M, cacheHitPer1M, cacheCreationPer1M };
}

function toReferencePricing(pricing: OpenRouterModel['pricing']): ReferencePricing | undefined {
  const base = pricing && referenceRates(pricing);
  if (!base) return undefined;
  // Untrusted JSON: check the shape at runtime, then use the declared element type.
  const overrides: NonNullable<NonNullable<OpenRouterModel['pricing']>['overrides']> =
    Array.isArray(pricing.overrides) ? pricing.overrides : [];
  const tiers = overrides.flatMap(override => {
    const minPromptTokens = tokenLimit(override?.min_prompt_tokens);
    const rates = override && minPromptTokens && referenceRates(override);
    return rates ? [{ minPromptTokens, ...rates }] : [];
  });
  return { currencyCode: 'USD', ...base, ...(tiers.length ? { tiers } : {}) };
}

/**
 * Batch-enriches a model list with cached OpenRouter data.
 *
 * Returns the original list untouched if the cache has never been populated.
 */
export function enrichModelsWithOpenRouter(models: RoutedModel[]): RoutedModel[] {
  if (models.length === 0) return models;
  // v4 omitted prompt-price thresholds. Serve its base rates offline while
  // the new key triggers a full fetch without the previous ETag.
  const entries = getCachedData<OpenRouterCatalogEntry[]>(OPENROUTER_CACHE_KEY)
    ?? getCachedData<OpenRouterCatalogEntry[]>(LEGACY_OPENROUTER_CACHE_KEY);
  if (!isValidCatalog(entries) || entries.length === 0) return models;
  const fullIds = new Map<string, OpenRouterCatalogEntry>();
  const bareIds = new Map<string, OpenRouterCatalogEntry | undefined>();
  for (const entry of entries) {
    const fullId = entry.fullId.toLowerCase();
    const bareId = entry.id.toLowerCase();
    if (!fullIds.has(fullId)) fullIds.set(fullId, entry);
    // Even repeated identical full IDs make a bare ID ambiguous, as before.
    bareIds.set(bareId, bareIds.has(bareId) ? undefined : entry);
  }
  return models.map((model) => {
    const modelId = model.id.toLowerCase();
    return enrichModelFromOpenRouter(model, fullIds.get(modelId) ?? bareIds.get(modelId));
  });
}

function isValidCatalog(value: unknown): value is OpenRouterCatalogEntry[] {
  return Array.isArray(value) && value.length <= OPENROUTER_MAX_ENTRIES && value.every((entry) =>
    Boolean(entry)
    && typeof entry === 'object'
    && isNonEmptyString((entry as OpenRouterCatalogEntry).id)
    && isNonEmptyString((entry as OpenRouterCatalogEntry).fullId)
    && validOptionalPositive((entry as OpenRouterCatalogEntry).contextWindow)
    && validOptionalPositive((entry as OpenRouterCatalogEntry).maxOutputTokens)
    && validOptionalBoolean((entry as OpenRouterCatalogEntry).vision)
    && validOptionalBoolean((entry as OpenRouterCatalogEntry).toolCalling)
    && validOptionalBoolean((entry as OpenRouterCatalogEntry).reasoning));
}

function positiveFinite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

function validOptionalPositive(value: unknown): boolean {
  return value === undefined || positiveFinite(value) !== undefined;
}

function validOptionalBoolean(value: unknown): boolean {
  return value === undefined || typeof value === 'boolean';
}

function isString(value: unknown): value is string {
  return typeof value === 'string';
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function enrichModelFromOpenRouter(
  model: RoutedModel,
  entry: OpenRouterCatalogEntry | undefined,
): RoutedModel {
  if (!entry) return model;

  const contextWindow = model.contextWindow ?? entry.contextWindow;
  const maxOutputTokens = model.maxOutputTokens ?? entry.maxOutputTokens;
  const imageInput = model.imageInput ?? entry.vision;
  const toolCalling = model.toolCalling ?? entry.toolCalling;
  const thinking = model.thinking ?? entry.reasoning;
  const referencePricing = model.referencePricing ?? entry.referencePricing;
  const tier: ModelMetadataSource = 'openrouter';

  const filledFromOpenRouter = model.contextWindow === undefined && entry.contextWindow !== undefined
    || model.maxOutputTokens === undefined && entry.maxOutputTokens !== undefined
    || model.imageInput === undefined && entry.vision !== undefined
    || model.toolCalling === undefined && entry.toolCalling !== undefined
    || model.thinking === undefined && entry.reasoning !== undefined
    || model.referencePricing === undefined && entry.referencePricing !== undefined;
  if (!filledFromOpenRouter) return model;

  const sources: ModelMetadataSources = {
    ...model.metadataSources,
    contextWindow: sourceForMissing(model.metadataSources?.contextWindow, tier, model.contextWindow, entry.contextWindow),
    maxOutputTokens: sourceForMissing(model.metadataSources?.maxOutputTokens, tier, model.maxOutputTokens, entry.maxOutputTokens),
    imageInput: sourceForMissing(model.metadataSources?.imageInput, tier, model.imageInput, entry.vision),
    toolCalling: sourceForMissing(model.metadataSources?.toolCalling, tier, model.toolCalling, entry.toolCalling),
    thinking: sourceForMissing(model.metadataSources?.thinking, tier, model.thinking, entry.reasoning),
    referencePricing: sourceForMissing(model.metadataSources?.referencePricing, tier, model.referencePricing, entry.referencePricing),
  };

  return {
    ...model,
    contextWindow,
    maxOutputTokens,
    imageInput,
    toolCalling,
    thinking,
    referencePricing,
    metadataSources: sources,
  };
}

function sourceForMissing<T>(
  currentSource: ModelMetadataSource | undefined,
  fallbackSource: ModelMetadataSource,
  currentValue: T | undefined,
  fallbackValue: T | undefined,
): ModelMetadataSource | undefined {
  return currentValue === undefined && fallbackValue !== undefined ? fallbackSource : currentSource;
}
