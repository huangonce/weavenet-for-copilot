import { normalizeClaudeRequestCapabilities } from '../config/config';
import type { ApiType, ConfiguredModel, ExtensionConfig } from '../config/config';
import { normalizeOpenAIRequestCapabilities } from './openaiCapabilities';
import { tokenLimit } from './tokenLimits';
import { t } from '../l10n';
import type { HostModelInformation, HostTokenPrices } from '../copilot/hostApi';
import type {
  ClaudeEffort,
  ModelMetadataSources,
  ReferencePricing,
  ReasoningEffort,
  RelayModel,
  RoutedModel,
} from './types';

type PickerTokenRates = HostTokenPrices;

/** The model information the host picker reads; see hostApi.ts for the non-stable fields. */
export type PickerModelInformation = HostModelInformation;

export function toChatInformation(
  model: RoutedModel,
  config: ExtensionConfig,
  hasApiKey: boolean,
  source?: { readonly name: string; readonly host?: string },
): PickerModelInformation {
  const protocolLabel = model.apiType === 'messages' ? t('Claude native') : t('OpenAI compatible');
  const budget = modelTokenBudget(model, config);
  return {
    id: model.pickerId || model.id,
    name: `${config.modelNamePrefix} ${displayText(model.name) || displayText(model.upstreamId)}`,
    family: model.apiType === 'messages' ? 'claude' : 'weavenet',
    version: model.upstreamId,
    detail: hasApiKey ? detailFor(model, protocolLabel, source) : t('API key required'),
    tooltip: hasApiKey ? buildTooltip(model, protocolLabel) : t('Set an API key for this connection in WeaveNet.'),
    ...budget,
    isBYOK: true,
    isUserSelectable: true,
    capabilities: {
      toolCalling: supportsToolCallingForModel(model, config),
      imageInput: supportsImageInputForRoutedModel(model, config) || supportsVisionProxy(config),
    },
    ...toModelCostInfo(model, budget.maxInputTokens),
    ...toConfigurationSchema(model, budget),
  };
}

/** Catalog text is untrusted: no control or bidirectional override characters, and a bounded length. */
function displayText(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value.replace(/[\p{Cc}\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]+/gu, ' ').trim().slice(0, 200).toWellFormed();
}

const DEFAULT_INPUT_TOKENS = 128_000;
const MAX_CONTEXT_TOKENS = 1_000_000;
const MIDDLE_CONTEXT_TOKENS = 512_000;

/** Never advertise input + output above a documented shared context window. */
export function modelTokenBudget(model: RoutedModel, config: ExtensionConfig): { maxInputTokens: number; maxOutputTokens: number } {
  // Old OpenRouter-enriched snapshots stored the total window as maxInputTokens.
  const legacyWindow = model.metadataSources?.maxInputTokens === 'openrouter' ? model.maxInputTokens : undefined;
  const declaredWindow = numberFrom(2, model.contextWindow, model.context_length, model.context_window, legacyWindow);
  const total = Math.min(declaredWindow ?? MAX_CONTEXT_TOKENS, MAX_CONTEXT_TOKENS);
  const defaultOutput = tokenLimit(config.maxOutputTokens) ?? 16_384;
  const inputCap = tokenLimit(config.maxInputTokens);
  const maxOutputTokens = Math.min(tokenLimit(model.maxOutputTokens) ?? defaultOutput, total - 1);
  const remaining = total - maxOutputTokens;
  const modelInput = tokenLimit(model.maxInputTokens) ?? (declaredWindow === undefined ? inputCap ?? DEFAULT_INPUT_TOKENS : remaining);
  const maxInputTokens = Math.min(modelInput, inputCap ?? Infinity, remaining);
  return { maxInputTokens, maxOutputTokens };
}

const LEGACY_REASONING_EFFORTS: readonly ReasoningEffort[] = ['low', 'medium', 'high', 'xhigh', 'max'];

const contextFormat = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 2 });
const contextLabels = new Map<number, string>();

/** A catalog shares a handful of window sizes, while Intl formatting dominates building its picker entries. */
function contextLabel(tokens: number): string {
  let label = contextLabels.get(tokens);
  if (label === undefined) {
    label = contextFormat.format(tokens);
    if (contextLabels.size >= 256) contextLabels.clear();
    contextLabels.set(tokens, label);
  }
  return label;
}

function toConfigurationSchema(model: RoutedModel, budget: ReturnType<typeof modelTokenBudget>): { configurationSchema?: object } {
  const properties: Record<string, object> = {};
  if (budget.maxInputTokens > DEFAULT_INPUT_TOKENS) {
    // Copilot consumes input budgets. Label each tier with the total window,
    // including the same output reserve as the host's static Max context row.
    const middleInput = MIDDLE_CONTEXT_TOKENS - budget.maxOutputTokens;
    const inputLimits = [DEFAULT_INPUT_TOKENS];
    if (middleInput > DEFAULT_INPUT_TOKENS && middleInput < budget.maxInputTokens) inputLimits.push(middleInput);
    inputLimits.push(budget.maxInputTokens);
    properties.contextSize = {
      type: 'number',
      title: t('Context size'),
      group: 'tokens',
      enum: inputLimits,
      enumItemLabels: inputLimits.map(input => contextLabel(input + budget.maxOutputTokens)),
      enumDescriptions: inputLimits.map(input => {
        const description = t('{0} input tokens, {1} reserved for output', input, budget.maxOutputTokens);
        // VS Code's price panel uses standard rates for every choice except the last.
        if (input === DEFAULT_INPUT_TOKENS || input === budget.maxInputTokens || !model.referencePricing?.tiers?.length) return description;
        const rates = pickerRates(model.referencePricing, input);
        if (!ratesDiffer(rates, pickerRates(model.referencePricing, DEFAULT_INPUT_TOKENS))) return description;
        const missing = t('unavailable');
        return t('{0}. Reference rates in USD per million tokens (input {1}, output {2}, cache read {3}, cache write {4}).',
          description, rates.inputPrice ?? missing, rates.outputPrice ?? missing, rates.cachePrice ?? missing, rates.cacheWritePrice ?? missing);
      }),
      default: DEFAULT_INPUT_TOKENS,
    };
  }
  if (model.thinking && (model.apiType !== 'messages' || model.claude?.thinkingMode)) {
    const efforts = model.apiType === 'messages' && model.claude?.thinkingMode === 'adaptive'
      ? model.claude.reasoningEfforts ?? ['low', 'medium', 'high', 'max']
      : model.apiType !== 'messages' && model.openai?.reasoningEfforts?.length
        ? model.openai.reasoningEfforts : LEGACY_REASONING_EFFORTS;
    const descriptions = efforts.map(reasoningEffortText);
    properties.reasoningEffort = {
      type: 'string',
      title: t('Reasoning effort'),
      enum: efforts,
      enumItemLabels: descriptions.map(option => option.label),
      enumDescriptions: descriptions.map(option => option.description),
      default: (model.apiType === 'messages' ? model.claude?.defaultReasoningEffort : model.openai?.defaultReasoningEffort)
        ?? (efforts.includes('high') ? 'high' : efforts[0]),
      group: 'navigation',
    };
  }
  return Object.keys(properties).length > 0 ? { configurationSchema: { properties } } : {};
}

function reasoningEffortText(value: ReasoningEffort): { label: string; description: string } {
  switch (value) {
    case 'none': return { label: 'None', description: t('Disable model reasoning when supported') };
    case 'minimal': return { label: 'Minimal', description: t('Minimal reasoning for the lowest latency') };
    case 'low': return { label: 'Low', description: t('Faster responses with less reasoning') };
    case 'medium': return { label: 'Medium', description: t('Balanced reasoning and speed') };
    case 'high': return { label: 'High', description: t('Greater reasoning depth but slower') };
    case 'xhigh': return { label: 'Extra High', description: t('Extra reasoning depth for complex tasks') };
    case 'max': return { label: 'Max', description: t('Maximum reasoning budget') };
  }
}

function detailFor(model: RoutedModel, protocolLabel: string, source?: { readonly name: string; readonly host?: string }): string {
  const ownedBy = displayText(model.owned_by);
  const owner = ownedBy ? t('owned by {0}', ownedBy) : t('from your relay');
  const parts = [protocolLabel, owner];
  if (source) parts.push(`${source.name}${source.host ? ` (${source.host})` : ''}`);
  if (model.referencePricing) parts.push(t('public reference pricing'));
  return parts.reduce((detail, part) => t('{0}, {1}', detail, part));
}

function buildTooltip(model: RoutedModel, protocolLabel: string): string {
  const modelRoute = t('{0} via {1}', displayText(model.id), protocolLabel);
  if (!model.referencePricing) return modelRoute;
  return `${modelRoute}\n${t('Prices are public estimates from OpenRouter. Your relay may charge different rates.')}`;
}

function pickerRates(pricing: ReferencePricing, inputBudget: number): PickerTokenRates {
  let selected: NonNullable<ReferencePricing['tiers']>[number] | undefined;
  if (Array.isArray(pricing.tiers)) {
    for (const tier of pricing.tiers as readonly (NonNullable<ReferencePricing['tiers']>[number] | undefined)[]) {
      const threshold = tokenLimit(tier?.minPromptTokens);
      if (threshold && threshold <= inputBudget && (!selected || threshold > selected.minPromptTokens)) selected = tier;
    }
  }
  return {
    inputPrice: pickerPrice(selected?.inputPer1M) ?? pickerPrice(pricing.inputPer1M),
    outputPrice: pickerPrice(selected?.outputPer1M) ?? pickerPrice(pricing.outputPer1M),
    cachePrice: pickerPrice(selected?.cacheHitPer1M) ?? pickerPrice(pricing.cacheHitPer1M),
    cacheWritePrice: pickerPrice(selected?.cacheCreationPer1M) ?? pickerPrice(pricing.cacheCreationPer1M),
  };
}

function ratesDiffer(a: PickerTokenRates, b: PickerTokenRates): boolean {
  return a.inputPrice !== b.inputPrice || a.outputPrice !== b.outputPrice
    || a.cachePrice !== b.cachePrice || a.cacheWritePrice !== b.cacheWritePrice;
}

function toModelCostInfo(model: RoutedModel, maxInputTokens: number): Partial<PickerModelInformation> {
  const pricing = model.referencePricing;
  if (!pricing) return {};
  const standard = pickerRates(pricing, Math.min(maxInputTokens, DEFAULT_INPUT_TOKENS));
  const extended = pricing.tiers?.length && maxInputTokens > DEFAULT_INPUT_TOKENS ? pickerRates(pricing, maxInputTokens) : standard;
  const differentRates = ratesDiffer(standard, extended);
  return {
    // VS Code expects numeric costs per million tokens. Strings such as "$5.00"
    // are accepted by the extension host but render as "Unknown" in the picker.
    inputCost: standard.inputPrice,
    outputCost: standard.outputPrice,
    cacheCost: standard.cachePrice,
    cacheWriteCost: standard.cacheWritePrice,
    ...(differentRates ? {
      longContextInputCost: extended.inputPrice,
      longContextOutputCost: extended.outputPrice,
      longContextCacheCost: extended.cachePrice,
      longContextCacheWriteCost: extended.cacheWritePrice,
    } : {}),
    pricing: {
      multiplier: 1,
      tokenPrices: {
        ...standard,
        ...(differentRates ? { longContext: extended } : {}),
        contextMax: tokenLimit(model.contextWindow, 2) ?? tokenLimit(model.maxInputTokens),
      },
    },
    priceCategory: priceCategory(standard.outputPrice),
  };
}

function pickerPrice(value: number | undefined): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined;
  // Older cached rates used binary multiplication. Shorten a rate only when
  // the old conversion of that shorter price reproduces the cached number.
  const rounded = Number(value.toPrecision(15));
  if (rounded === value || !Number.isFinite(rounded)) return value;
  const [coefficient, exponent] = rounded.toExponential().split('e');
  const oldPerToken = Number(`${coefficient}e${Number(exponent) - 6}`);
  return oldPerToken * 1_000_000 === value ? rounded : value;
}

function priceCategory(value: number | undefined): 'low' | 'medium' | 'high' | 'very_high' | undefined {
  if (value === undefined) return undefined;
  if (value <= 2) return 'low';
  if (value <= 10) return 'medium';
  if (value <= 30) return 'high';
  return 'very_high';
}

export function supportsImageInputForModel(modelId: string, config: ExtensionConfig): boolean {
  if (config.disabledImageInputModels.some((regex) => regex.test(modelId))) return false;
  return config.imageInputModels.some((regex) => regex.test(modelId)) || config.supportsImageInput;
}

export function supportsImageInputForRoutedModel(model: RoutedModel, config: ExtensionConfig): boolean {
  if (model.imageInput === undefined) return supportsImageInputForModel(model.id, config);
  return model.imageInput && !config.disabledImageInputModels.some(regex => regex.test(model.id));
}

export function supportsVisionProxy(config: Pick<ExtensionConfig, 'visionProxyEnabled' | 'visionProxyModel'>): boolean {
  return config.visionProxyEnabled && /^[^/\s]+\/[^\s]+$/.test(config.visionProxyModel);
}

export function supportsToolCallingForModel(model: RoutedModel, config: ExtensionConfig): boolean {
  return config.supportsToolCalling && model.toolCalling === true;
}

export function toRoutedModel(
  model: RelayModel,
  apiType: ApiType,
): RoutedModel {
  const record = model as unknown as Record<string, unknown>;
  const capabilities = objectFrom(model.capabilities);
  const openai = normalizeOpenAIRequestCapabilities(
    capabilities.openai ?? record.openai ?? record.openai_request_capabilities,
  );
  const contextWindow = numberFrom(2, model.context_length, model.context_window, record.contextWindow);
  const maxInputTokens = numberFrom(1, record.max_input_tokens, record.maxInputTokens);
  const maxOutputTokens = numberFrom(1, model.max_completion_tokens, model.max_output_tokens, record.max_tokens);
  const imageInput = booleanFrom(
    capabilities.vision,
    typeof capabilities.image_input === 'object' ? objectFrom(capabilities.image_input).supported : capabilities.image_input,
    capabilities.imageInput,
    capabilities.multimodal,
    capabilities.multi_modal,
    record.vision,
    record.image_input,
  );
  const toolCalling = booleanFrom(
    capabilities.tool_calling,
    capabilities.tools,
    capabilities.function_calling,
    record.tool_calling,
  );
  const nativeThinking = objectFrom(capabilities.thinking);
  const declaredClaude = normalizeClaudeRequestCapabilities(capabilities.claude ?? record.claude);
  let claude = declaredClaude;
  if (apiType === 'messages' && nativeThinking.supported !== false && nativeThinking.types) {
    const types = objectFrom(nativeThinking.types);
    const manual = objectFrom(types.enabled).supported === true;
    const adaptive = objectFrom(types.adaptive).supported === true;
    if (manual || adaptive) {
      const effort = objectFrom(capabilities.effort);
      const levels = (['low', 'medium', 'high', 'xhigh', 'max'] as ClaudeEffort[])
        .filter(level => objectFrom(effort[level]).supported === true);
      claude = { ...declaredClaude, sampling: declaredClaude?.sampling ?? manual,
        forcedToolChoice: declaredClaude?.forcedToolChoice ?? manual,
        thinkingMode: declaredClaude?.thinkingMode ?? (adaptive ? 'adaptive' : 'manual'),
        reasoningEfforts: declaredClaude?.reasoningEfforts ?? (levels.length ? levels : undefined) };
    }
  }
  const claudeThinking = apiType === 'messages' ? booleanFrom(nativeThinking.supported, claude?.thinkingMode ? true : undefined) : undefined;
  const thinking = booleanFrom(claudeThinking, capabilities.reasoning, capabilities.thinking, nativeThinking.supported, record.reasoning);
  const metadataSources: ModelMetadataSources = {
    contextWindow: contextWindow === undefined ? undefined : 'api',
    maxInputTokens: maxInputTokens === undefined ? undefined : 'api',
    maxOutputTokens: maxOutputTokens === undefined ? undefined : 'api',
    imageInput: imageInput === undefined ? undefined : 'api',
    toolCalling: toolCalling === undefined ? undefined : 'api',
    thinking: thinking === undefined ? undefined : 'api',
  };

  return {
    id: model.id,
    object: model.object,
    owned_by: model.owned_by,
    created: model.created,
    display_name: model.display_name,
    max_input_tokens: model.max_input_tokens,
    max_tokens: model.max_tokens,
    context_length: model.context_length,
    context_window: model.context_window,
    max_completion_tokens: model.max_completion_tokens,
    max_output_tokens: model.max_output_tokens,
    capabilities: model.capabilities,
    name: model.name ?? (typeof record.display_name === 'string' ? record.display_name : undefined),
    pickerId: model.id,
    upstreamId: model.id,
    apiType,
    catalogSource: 'discovery',
    contextWindow,
    maxInputTokens,
    maxOutputTokens,
    imageInput,
    toolCalling,
    thinking,
    openai,
    claude,
    metadataSources,
  };
}

/** Fixed declarations inherit the connection API unless explicitly overridden. */
export function fromConfiguredModel(model: ConfiguredModel, defaultApiType: ApiType = 'chat-completions'): RoutedModel {
  const apiType = model.apiType ?? defaultApiType;
  return {
    id: model.id,
    pickerId: model.id,
    upstreamId: model.id,
    name: model.name,
    apiType,
    catalogSource: 'configured',
    contextWindow: tokenLimit(model.contextWindow, 2),
    maxInputTokens: tokenLimit(model.maxInputTokens),
    maxOutputTokens: tokenLimit(model.maxOutputTokens),
    toolCalling: model.toolCalling,
    imageInput: model.imageInput,
    thinking: model.thinking ?? (apiType === 'messages' && model.claude?.thinkingMode ? true : undefined),
    openai: model.openai,
    claude: model.claude,
    metadataSources: {},
  };
}

/** Adds a protocol suffix only when two routes expose the same upstream id. */
export function assignUniquePickerIds(models: RoutedModel[]): RoutedModel[] {
  const counts = new Map<string, number>();
  for (const model of models) counts.set(model.upstreamId, (counts.get(model.upstreamId) ?? 0) + 1);
  const used = new Set<string>();
  return models.map((model) => {
    const base = (counts.get(model.upstreamId) ?? 0) > 1
      ? `${model.upstreamId}::${model.apiType}`
      : model.upstreamId;
    let pickerId = base;
    let suffix = 2;
    while (used.has(pickerId)) pickerId = `${base}::${suffix++}`;
    used.add(pickerId);
    return { ...model, pickerId };
  });
}

export function filterModels(
  models: readonly RoutedModel[],
  config: ExtensionConfig,
  apiType?: ApiType,
): RoutedModel[] {
  return models.filter(model => model.id && (!apiType || model.apiType === apiType)
    && (!config.includeModels.length || config.includeModels.some(regex => regex.test(model.id)))
    && !config.excludeModels.some(regex => regex.test(model.id)))
    .sort((a, b) => a.id.localeCompare(b.id) || a.apiType.localeCompare(b.apiType));
}

function objectFrom(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : {};
}

function numberFrom(minimum: number, ...values: unknown[]): number | undefined {
  for (const value of values) {
    const count = tokenLimit(value, minimum);
    if (count !== undefined) return count;
  }
  return undefined;
}

function booleanFrom(...values: unknown[]): boolean | undefined {
  for (const value of values) {
    if (typeof value === 'boolean') {
      return value;
    }
  }
  return undefined;
}
