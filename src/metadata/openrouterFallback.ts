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

interface CatalogIndex {
  readonly ids: string[];
  readonly fullIds: Map<string, number>;
  readonly bareIds: Map<string, number | undefined>;
}

// An extension host may assemble many connections from one global snapshot.
// Index positions, not entries, so refreshed capabilities are always read live.
const catalogIndexes = new WeakMap<OpenRouterCatalogEntry[], CatalogIndex>();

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
  if (!Array.isArray(entries) || !entries.length || entries.length > OPENROUTER_MAX_ENTRIES) return models;
  const index = indexCatalog(entries);
  if (!index) return models;
  return models.map(model => {
    const modelId = model.id.toLowerCase();
    const position = index.fullIds.get(modelId) ?? index.bareIds.get(modelId);
    return position === undefined ? model : enrichModelFromOpenRouter(model, entries[position]);
  });
}

function indexCatalog(entries: OpenRouterCatalogEntry[]): CatalogIndex | undefined {
  const cached = catalogIndexes.get(entries);
  let reusable = cached?.ids.length === entries.length * 2;
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (!entry || !isNonEmptyString(entry.id) || !isNonEmptyString(entry.fullId)
      || !validOptionalPositive(entry.contextWindow) || !validOptionalPositive(entry.maxOutputTokens)
      || !validOptionalBoolean(entry.vision) || !validOptionalBoolean(entry.toolCalling)
      || !validOptionalBoolean(entry.reasoning)) return undefined;
    if (reusable && cached && (cached.ids[2 * i] !== entry.id || cached.ids[2 * i + 1] !== entry.fullId)) reusable = false;
  }
  if (reusable) return cached;

  const ids: string[] = [];
  const fullIds = new Map<string, number>();
  const bareIds = new Map<string, number | undefined>();
  for (const [position, entry] of entries.entries()) {
    ids.push(entry.id, entry.fullId);
    const fullId = entry.fullId.toLowerCase();
    const bareId = entry.id.toLowerCase();
    if (!fullIds.has(fullId)) fullIds.set(fullId, position);
    // Even repeated identical full IDs make a bare ID ambiguous, as before.
    bareIds.set(bareId, bareIds.has(bareId) ? undefined : position);
  }
  const index = { ids, fullIds, bareIds };
  catalogIndexes.set(entries, index);
  return index;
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
  entry: OpenRouterCatalogEntry,
): RoutedModel {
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
