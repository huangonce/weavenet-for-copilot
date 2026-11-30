import * as vscode from 'vscode';
import { t } from '../l10n';
import { isClaudeEffort } from '../relay/claudeCapabilities';
import { isReasoningEffort } from '../relay/openaiCapabilities';
import type { ClaudeEffort, ClaudeThinking, ReasoningEffort, RoutedModel } from '../relay/types';

export type ModelOptions = vscode.ProvideLanguageModelChatResponseOptions;

/** The host types modelOptions values as any; validate them as unknown instead. */
function hostModelOption(options: ModelOptions, name: string): unknown {
  const value: unknown = options.modelOptions?.[name];
  return value;
}

export function getConfiguredMaxOutputTokens(modelLimit: number | undefined, configLimit: number, options: ModelOptions): number {
  const limit = modelLimit ?? configLimit;
  const requested = hostModelOption(options, 'max_tokens');
  return typeof requested === 'number' && Number.isSafeInteger(requested) && requested > 0
    ? Math.min(requested, limit) : limit;
}

export function getConfiguredSampling(
  config: { temperature?: number; topP?: number }, options: ModelOptions,
): { temperature?: number; top_p?: number } {
  const temperature = hostModelOption(options, 'temperature');
  const topP = hostModelOption(options, 'top_p');
  if (typeof temperature === 'number' && Number.isFinite(temperature) && temperature >= 0 && temperature <= 2) {
    return { temperature };
  }
  if (typeof topP === 'number' && Number.isFinite(topP) && topP >= 0 && topP <= 1) return { top_p: topP };
  return config.temperature === undefined ? { top_p: config.topP } : { temperature: config.temperature };
}

export function getConfiguredReasoningEffort(model: RoutedModel | undefined, options: ModelOptions): ReasoningEffort | undefined {
  if (!model?.thinking) return undefined;
  const value = hostModelOption(options, 'reasoningEffort');
  if (model.apiType === 'messages' && model.claude?.thinkingMode === 'adaptive') {
    const efforts: readonly ClaudeEffort[] = model.claude.reasoningEfforts ?? ['low', 'medium', 'high', 'max'];
    if (isClaudeEffort(value) && efforts.includes(value)) return value;
    return model.claude.defaultReasoningEffort ?? (efforts.includes('high') ? 'high' : efforts[0]);
  }
  if (model.apiType !== 'messages' && model.openai?.reasoningEfforts?.length) {
    if (isReasoningEffort(value) && model.openai.reasoningEfforts.includes(value)) return value;
    return model.openai.defaultReasoningEffort;
  }
  return isReasoningEffort(value) ? value : 'high';
}

export function toClaudeThinking(effort: ReasoningEffort | undefined, maxTokens: number, mode: 'manual' | 'adaptive' = 'manual'): { thinking: ClaudeThinking; output_config?: { effort: ClaudeEffort } } | undefined {
  if (!effort || effort === 'none') return undefined;
  if (mode === 'adaptive') {
    if (!isClaudeEffort(effort)) throw new vscode.LanguageModelError(t('Claude adaptive effort must be low, medium, high, xhigh or max.'));
    return { thinking: { type: 'adaptive' }, output_config: { effort } };
  }
  const requested = { minimal: 1024, low: 1024, medium: 4096, high: 8192, xhigh: 12000, max: 16000 }[effort];
  const budget = Math.min(requested, Math.max(0, maxTokens - 1024));
  return budget >= 1024 ? { thinking: { type: 'enabled', budget_tokens: budget } } : undefined;
}

export function clampClaudeTemperature(value: number | undefined): number | undefined {
  return value === undefined ? undefined : Math.max(0, Math.min(1, value));
}

export class InvalidToolArgumentsError extends Error {
  readonly reason: 'malformed-json' | 'non-object';
  readonly argumentLength: number;

  constructor(reason: InvalidToolArgumentsError['reason'], argumentLength: number) {
    super('Relay returned invalid tool call arguments.');
    this.name = 'InvalidToolArgumentsError';
    this.reason = reason;
    this.argumentLength = argumentLength;
  }
}

export function parseToolArguments(value: string): object {
  if (!value.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new InvalidToolArgumentsError('malformed-json', value.length);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new InvalidToolArgumentsError('non-object', value.length);
  }
  return parsed;
}

export function estimateTextTokens(value: string): number {
  let cjk = 0;
  let other = 0;
  for (const character of value) {
    if (/\p{Script=Han}|\p{Script=Hiragana}|\p{Script=Katakana}|\p{Script=Hangul}/u.test(character)) cjk++;
    else other++;
  }
  return Math.max(1, cjk + Math.ceil(other / 4));
}

type ThinkingPartConstructor = new (
  value: string,
  id?: string,
  metadata?: Record<string, unknown>,
) => vscode.LanguageModelResponsePart;

/**
 * The thinking part class is a proposed API surface. A host module may expose it,
 * omit it, or throw on unknown properties, so every failure degrades the same way.
 */
export function hostThinkingPart(): ThinkingPartConstructor | undefined {
  try {
    const constructor = (vscode as unknown as { LanguageModelThinkingPart?: ThinkingPartConstructor }).LanguageModelThinkingPart;
    return typeof constructor === 'function' ? constructor : undefined;
  } catch {
    return undefined;
  }
}

export function createThinkingPart(
  text: string,
  id?: string,
  metadata?: Record<string, unknown>,
): vscode.LanguageModelResponsePart | undefined {
  const ThinkingPart = hostThinkingPart();
  if (!ThinkingPart) {
    // Without a thinking part type, thinking text still reaches the user as
    // plain text and a metadata-only part has nothing to show.
    return text ? new vscode.LanguageModelTextPart(text) : undefined;
  }
  return new ThinkingPart(text, id, metadata);
}
