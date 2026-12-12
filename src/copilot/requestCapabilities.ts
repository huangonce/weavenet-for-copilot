import type { ReasoningEffort, RoutedModel } from '../relay/types';
import type { ProtocolResponseContext } from './responseLifecycle';
import {
  clampClaudeTemperature,
  getConfiguredMaxOutputTokens,
  getConfiguredReasoningEffort,
  getConfiguredSampling,
  toClaudeThinking,
} from './helpers';

type RequestContext = Pick<ProtocolResponseContext, 'config' | 'routedModel' | 'model' | 'options'>;

/** Chat opts in to developer messages. Responses uses them unless explicitly disabled. */
export function resolveDeveloperRole(model: RoutedModel): boolean {
  return model.openai?.developerRole ?? (model.apiType === 'responses');
}

function allowsSampling(model: RoutedModel, effort: ReasoningEffort | undefined): boolean {
  if (model.openai?.sampling === false) return false;
  const efforts = model.openai?.samplingEfforts;
  if (efforts) return effort !== undefined && efforts.includes(effort);
  return model.openai?.sampling === true || model.thinking === false;
}

function openAITokenLimit({ config, routedModel, model, options }: RequestContext, useImageHints: boolean) {
  const field = routedModel.openai?.tokenLimitField;
  if (!useImageHints || field === 'omit' || (!config.sendMaxTokens && options.modelOptions?.max_tokens === undefined)) return {};
  const limit = getConfiguredMaxOutputTokens(model.maxOutputTokens, config.maxOutputTokens, options);
  if (routedModel.apiType === 'responses') return { max_output_tokens: limit };
  return field === 'max_completion_tokens' ? { max_completion_tokens: limit } : { max_tokens: limit };
}

export function resolveOpenAIRequestCapabilities(context: RequestContext, hasImageInput: boolean) {
  const { config, routedModel, options } = context;
  const reasoningEffort = getConfiguredReasoningEffort(routedModel, options);
  const useImageHints = !hasImageInput || routedModel.openai?.imageCompatibility !== 'legacy-relay';
  return {
    useImageHints,
    reasoningEffort,
    reasoningSummary: routedModel.thinking === true && routedModel.openai?.reasoningSummary === true,
    tokenLimit: openAITokenLimit(context, useImageHints),
    sampling: allowsSampling(routedModel, reasoningEffort) ? getConfiguredSampling(config, options) : {},
  };
}

export function resolveClaudeRequestCapabilities(
  { config, routedModel, model, options }: RequestContext,
  required: boolean,
  replayAvailable: boolean,
) {
  const thinkingMode = routedModel.claude?.thinkingMode;
  const manual = thinkingMode === 'manual';
  const maxOutputTokens = getConfiguredMaxOutputTokens(model.maxOutputTokens, config.maxOutputTokens, options);
  // Generic reasoning support does not imply a manual budget or a specific thinking mode.
  const thinking = thinkingMode && replayAvailable && !(required && manual)
    ? toClaudeThinking(getConfiguredReasoningEffort(routedModel, options), maxOutputTokens, thinkingMode)
    : undefined;
  const sampling = !thinking && (routedModel.claude?.sampling ?? manual)
    ? getConfiguredSampling(config, options) : {};
  return {
    thinkingMode,
    thinking,
    maxOutputTokens,
    forcedAllowed: routedModel.claude?.forcedToolChoice ?? manual,
    sampling: { temperature: clampClaudeTemperature(sampling.temperature), top_p: sampling.top_p },
  };
}
