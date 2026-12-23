import * as vscode from 'vscode';
import { t } from '../l10n';
import { isClaudeEffort } from '../relay/claudeCapabilities';
import { hostThinkingPart } from './hostApi';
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

export function getConfiguredReasoningEffort(model: RoutedModel | undefined, options: ModelOptions & { readonly configuredReasoningEffort?: ReasoningEffort }): ReasoningEffort | undefined {
  if (!model?.thinking) return undefined;
  const value = hostModelOption(options, 'reasoningEffort');
  const candidates = [value, options.configuredReasoningEffort];
  if (model.apiType === 'messages' && model.claude?.thinkingMode === 'adaptive') {
    const efforts: readonly ClaudeEffort[] = model.claude.reasoningEfforts ?? ['low', 'medium', 'high', 'max'];
    const requested = candidates.find((effort): effort is ClaudeEffort => isClaudeEffort(effort) && efforts.includes(effort));
    if (requested) return requested;
    return model.claude.defaultReasoningEffort ?? (efforts.includes('high') ? 'high' : efforts[0]);
  }
  if (model.apiType !== 'messages' && model.openai?.reasoningEfforts?.length) {
    const efforts = model.openai.reasoningEfforts;
    return candidates.find((effort): effort is ReasoningEffort => isReasoningEffort(effort) && efforts.includes(effort))
      ?? model.openai.defaultReasoningEffort;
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

const cjkScript = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

/** Script lookups dominate non-English estimates: 0 unknown, 1 CJK, 2 other. */
const scriptKinds = new Uint8Array(0x10000);

export function estimateTextTokens(value: string): number {
  if (!/[^\p{ASCII}]/u.test(value)) return Math.max(1, Math.ceil(value.length / 4));
  let cjk = 0;
  let other = 0;
  for (let index = 0; index < value.length; index++) {
    const unit = value.charCodeAt(index);
    if (unit < 0x80) { other++; continue; }
    let wide: boolean;
    if (unit >= 0xd800 && unit <= 0xdfff) {
      // A surrogate has no script of its own, so classify the whole code point.
      const point = value.codePointAt(index)!;
      if (point > 0xffff) index++;
      wide = cjkScript.test(String.fromCodePoint(point));
    } else {
      const known = scriptKinds[unit] ||= cjkScript.test(value[index]) ? 1 : 2;
      wide = known === 1;
    }
    if (wide) cjk++;
    else other++;
  }
  return cjk + Math.ceil(other / 4);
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
