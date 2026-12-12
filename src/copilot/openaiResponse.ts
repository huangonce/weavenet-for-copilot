import * as vscode from 'vscode';
import { t } from '../l10n';
import type { ExtensionConfig } from '../config/config';
import { RelayClient } from '../relay/client';
import {
  supportsImageInputForRoutedModel,
  supportsToolCallingForModel,
} from '../relay/models';
import type { ChatRequest, ReasoningEffort, ResponsesRequest, RoutedModel } from '../relay/types';
import {
  convertMessages,
  convertResponsesInput,
  convertResponsesTools,
  convertTools,
} from './convert';
import {
  getConfiguredMaxOutputTokens,
  getConfiguredReasoningEffort,
  getConfiguredSampling,
  parseToolArguments,
} from './helpers';
import type { DebugLogger } from './requestDiagnostics';
import { ResponsesCacheDiagnostics } from './responsesCacheDiagnostics';
import { cloneReplayState, ReplayBudget, replayDisplayText } from '../relay/replayState';
import type { ProtocolReplayState } from '../relay/replayState';
import { hasProtocolReplayCarrier, prepareProtocolTools, reconcileProtocolText, reportProtocolReplay, warnProtocolReplayUnavailable } from './protocolState';
import type { ResponsesOutputItem, ToolCall } from '../relay/types';
import { runResponseLifecycle } from './responseLifecycle';

import type { ProtocolResponseContext } from './responseLifecycle';

let cacheDiagnostics: ResponsesCacheDiagnostics | undefined;

export async function provideOpenAIResponse(context: ProtocolResponseContext): Promise<void> {
  const { config, routedModel, model, messages, options, token, apiKey, debug } = context;
  const tools = supportsToolCallingForModel(routedModel, config)
    ? convertTools(options.tools, routedModel.openai?.strictTools === true)
    : undefined;
  const client = new RelayClient({
    baseUrl: config.baseUrl,
    apiKey,
    requestHeaders: config.requestHeaders,
    requestTimeoutMs: config.requestTimeoutMs,
    streamIdleTimeoutMs: config.streamIdleTimeoutMs,
  });
  const promptCacheKey = config.openaiPromptCaching && supportsPromptCacheKey(routedModel, config)
    ? getOpenAIPromptCacheKey(config)
    : undefined;
  const replayReasoningContent = routedModel.openai?.replayReasoningContent === true;
  const replayAvailable = hasProtocolReplayCarrier();
  if (!replayAvailable) warnProtocolReplayUnavailable('OpenAI');
  // Buffering a replay payload needs the host carrier. Without it, tool calls
  // must be published immediately instead of waiting for an impossible replay.
  const bufferForReplay = replayReasoningContent && replayAvailable && options.includeEncryptedThinking !== false;
  const convertedMessages = convertMessages(
    messages,
    supportsImageInputForRoutedModel(routedModel, config),
    routedModel.openai?.developerRole === true,
    replayReasoningContent, context.protocolIdentity, routedModel.openai?.imageCompatibility === 'legacy-relay',
  );
  const hasImageInput = convertedMessages.some((message) =>
    Array.isArray(message.content) && message.content.some((part) => part.type === 'image_url'));
  const reasoningEffort = getConfiguredReasoningEffort(routedModel, options);
  const useImageHints = !hasImageInput || routedModel.openai?.imageCompatibility !== 'legacy-relay';
  const maxOutputTokens = getConfiguredMaxOutputTokens(model.maxOutputTokens, config.maxOutputTokens, options);
  const tokenLimit = useImageHints && (config.sendMaxTokens || options.modelOptions?.max_tokens !== undefined)
    ? createTokenLimit(routedModel, maxOutputTokens)
    : {};
  const sampling = getConfiguredSampling(config, options);
  // Standard images keep supported parameters. A relay-specific omission
  // policy must be selected explicitly instead of overriding every image request.
  const request: ChatRequest = {
    model: routedModel.upstreamId,
    messages: convertedMessages,
    stream: true,
    temperature: allowsSampling(routedModel, reasoningEffort) ? sampling.temperature : undefined,
    // OpenAI recommends changing temperature or top_p, but not both.
    top_p: allowsSampling(routedModel, reasoningEffort) ? sampling.top_p : undefined,
    ...(tools?.length ? {
      tools,
      tool_choice: options.toolMode === vscode.LanguageModelChatToolMode.Required ? 'required' : 'auto',
    } : {}),
    ...tokenLimit,
    ...(useImageHints && reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
    ...(useImageHints && promptCacheKey ? { prompt_cache_key: promptCacheKey } : {}),
    ...(useImageHints && routedModel.openai?.store === true ? { store: false as const } : {}),
    ...(tools?.length && routedModel.openai?.parallelToolCalls === true ? { parallel_tool_calls: true } : {}),
    stream_options: { include_usage: true },
  };
  logOpenAIRequest(debug, config, request);
  const replayBudget = new ReplayBudget();
  let replyText = '';
  let replyReasoning = '';
  const pendingTools: ToolCall[] = [];
  let finishReason: string | undefined;
  const truncationError = (): Error | undefined => finishReason === 'length' || finishReason === 'content_filter'
    ? new Error(`OpenAI response was truncated (${finishReason}). Partial output was retained, but the response is not complete.`)
    : undefined;

  await runResponseLifecycle(context, 'OpenAI', request.messages.length, request.tools?.length ?? 0, async (output, diagnostics) => {
    try {
      await client.streamChatCompletion(request, {
        onContent: (text) => {
          diagnostics.onContent();
          if (bufferForReplay) { replayBudget.reserve(text); replyText += text; }
          output.text(text);
        },
        onReasoning: (text) => {
          diagnostics.onReasoning();
          if (bufferForReplay) { replayBudget.reserve(text); replyReasoning += text; }
          output.thinking(text);
        },
        onRequest: diagnostics.onRequest,
        onRequestSettled: diagnostics.onRequestSettled,
        onOpenAIUsage: diagnostics.onOpenAIUsage,
        onResponse: diagnostics.onResponse,
        onStreamEnd: diagnostics.onStreamEnd,
        onOpenAIFinishReason: (reason) => {
          diagnostics.onOpenAIFinishReason(reason);
          finishReason = reason;
        },
        onRefusal: (text) => {
          diagnostics.onRefusal();
          if (bufferForReplay) { replayBudget.reserve(text); replyText += text; }
          output.text(text);
        },
        onToolCall: (toolCall) => {
          const argumentsValue = parseToolArguments(toolCall.function.arguments);
          diagnostics.onToolCall();
          if (bufferForReplay) { replayBudget.reserveJson(toolCall); pendingTools.push(cloneReplayState(toolCall)); }
          else output.report(new vscode.LanguageModelToolCallPart(toolCall.id, toolCall.function.name, argumentsValue));
        },
      }, token, routedModel.openai?.clientRequestId === true);
    } catch (error) {
      throw token.isCancellationRequested ? error : truncationError() ?? error;
    }
    if (token.isCancellationRequested) throw new vscode.CancellationError();
    const truncated = truncationError();
    if (truncated) throw truncated;
    if (bufferForReplay) {
      const parts = prepareProtocolTools(pendingTools);
      reportProtocolReplay(output, { version: 1, identity: context.protocolIdentity, apiType: 'chat-completions', displayText: replyText,
        chat: { role: 'assistant', content: replyText, reasoning_content: replyReasoning,
          ...(pendingTools.length ? { tool_calls: pendingTools } : {}) } });
      for (const part of parts) { if (token.isCancellationRequested) throw new vscode.CancellationError(); output.report(part); }
    }
  });
}

/**
 * OpenAI Responses API provider. Requests are stateless: `store` is always
 * disabled, `previous_response_id` is never sent, and a failed request never
 * falls back to Chat Completions. With the explicit `openai.encryptedReasoning`
 * capability the server's encrypted reasoning items are requested, carried
 * across turns on the thinking part, and replayed verbatim, which is how real
 * reasoning survives without server-side storage.
 */
export async function provideResponsesResponse(context: ProtocolResponseContext): Promise<void> {
  const { config, routedModel, model, messages, options, token, apiKey, debug } = context;
  const supportsImageInput = supportsImageInputForRoutedModel(routedModel, config);
  const tools = supportsToolCallingForModel(routedModel, config)
    ? convertResponsesTools(options.tools, routedModel.openai?.strictTools === true)
    : undefined;
  const client = new RelayClient({
    baseUrl: config.baseUrl,
    apiKey,
    requestHeaders: config.requestHeaders,
    requestTimeoutMs: config.requestTimeoutMs,
    streamIdleTimeoutMs: config.streamIdleTimeoutMs,
  });
  const replayAvailable = hasProtocolReplayCarrier();
  if (!replayAvailable) warnProtocolReplayUnavailable('Responses');
  const encryptedReasoning = routedModel.openai?.encryptedReasoning === true;
  const promptCacheKey = config.openaiPromptCaching && supportsPromptCacheKey(routedModel, config)
    ? getOpenAIPromptCacheKey(config)
    : undefined;
  const { input, instructions } = convertResponsesInput(
    messages,
    supportsImageInput,
    routedModel.openai?.replayReasoningContent === true,
    routedModel.openai?.assistantPhase !== false,
    encryptedReasoning, context.protocolIdentity,
    { leadingInstructionsAsDeveloper: routedModel.openai?.developerRole !== false },
  );
  const hasImageInput = input.some((item) =>
    'content' in item && Array.isArray(item.content) && item.content.some((part) => part.type === 'input_image'));
  const reasoningEffort = getConfiguredReasoningEffort(routedModel, options);
  // Reasoning and summaries are distinct capabilities. Unknown summary
  // support stays omitted even when the model supports reasoning.
  const reasoningSummary = routedModel.thinking === true && routedModel.openai?.reasoningSummary === true;
  const useImageHints = !hasImageInput || routedModel.openai?.imageCompatibility !== 'legacy-relay';
  const maxOutputTokens = getConfiguredMaxOutputTokens(model.maxOutputTokens, config.maxOutputTokens, options);
  const tokenLimit = useImageHints && (config.sendMaxTokens || options.modelOptions?.max_tokens !== undefined)
    ? createResponsesTokenLimit(routedModel, maxOutputTokens)
    : {};
  const sampling = getConfiguredSampling(config, options);
  const request: ResponsesRequest = {
    model: routedModel.upstreamId,
    input,
    stream: true,
    store: false,
    ...(useImageHints && promptCacheKey ? { prompt_cache_key: promptCacheKey } : {}),
    ...(encryptedReasoning && options.includeEncryptedThinking !== false ? { include: ['reasoning.encrypted_content'] } : {}),
    ...(instructions ? { instructions } : {}),
    temperature: allowsSampling(routedModel, reasoningEffort) ? sampling.temperature : undefined,
    // OpenAI recommends changing temperature or top_p, but not both.
    top_p: allowsSampling(routedModel, reasoningEffort) ? sampling.top_p : undefined,
    ...(tools?.length ? {
      tools,
      tool_choice: options.toolMode === vscode.LanguageModelChatToolMode.Required ? 'required' : 'auto',
    } : {}),
    ...tokenLimit,
    ...createResponsesReasoning(reasoningEffort, reasoningSummary),
    ...(tools?.length && routedModel.openai?.parallelToolCalls === true ? { parallel_tool_calls: true } : {}),
  };
  logResponsesRequest(debug, config, request);
  const replayBudget = new ReplayBudget();
  let replyText = '';
  let terminal: string | undefined;
  let incompleteReason: string | undefined;
  let outputItems: readonly ResponsesOutputItem[] | undefined;

  await runResponseLifecycle(context, 'Responses', input.length, request.tools?.length ?? 0, async (output, diagnostics) => {
    await client.streamResponses(request, {
      onContent: (text) => {
        diagnostics.onContent();
        replayBudget.reserve(text); replyText += text;
        output.text(text);
      },
      onReasoning: (text) => {
        diagnostics.onReasoning();
        output.thinking(text);
      },
      onResponsesOutputItems: (items) => { outputItems = cloneReplayState(items); },
      onResponsesSseTrace: config.debug ? diagnostics.onResponsesSseTrace : undefined,
      onRequest: (protocol, metadata) => {
        diagnostics.onRequest(protocol, metadata);
        if (config.debug) {
          cacheDiagnostics ??= new ResponsesCacheDiagnostics();
          const summary = cacheDiagnostics.summarize(request);
          debug(config, `Responses cache prefix: clientRequestId=${metadata.clientRequestId} cachePrefix=${JSON.stringify(summary)}`);
        }
      },
      onRequestSettled: diagnostics.onRequestSettled,
      onOpenAIUsage: diagnostics.onOpenAIUsage,
      onOpenAIFinishReason: reason => {
        incompleteReason = reason;
        diagnostics.onOpenAIFinishReason(reason);
      },
      onResponse: diagnostics.onResponse,
      onStreamEnd: (protocol, event) => { terminal = event; diagnostics.onStreamEnd(protocol, event); },
      onRefusal: (text) => {
        diagnostics.onRefusal();
        replayBudget.reserve(text); replyText += text;
        output.text(text);
      },
      onToolCall: diagnostics.onToolCall,
    }, token, routedModel.openai?.clientRequestId === true);
    if (token.isCancellationRequested) throw new vscode.CancellationError();
    if (!outputItems) throw new Error('Responses completed without its protocol replay payload.');
    if (terminal === 'incomplete') {
      const partialReplay: ProtocolReplayState = { version: 1, identity: context.protocolIdentity, apiType: 'responses',
        displayText: replyText, responses: outputItems.filter((item) => item.type === 'message') };
      replyText = reconcileProtocolText(output, replyText, replayDisplayText(partialReplay));
      throw new Error(incompleteReason
        ? t('Responses response was truncated (incomplete). Reason: {0}.', incompleteReason)
        : t('Responses response was truncated (incomplete).'));
    }
    const savedItems = outputItems;
    const replay: ProtocolReplayState = { version: 1, identity: context.protocolIdentity, apiType: 'responses', displayText: replyText, responses: savedItems };
    replyText = reconcileProtocolText(output, replyText, replayDisplayText(replay));
    const calls = outputItems.flatMap((item): ToolCall[] => item.type === 'function_call' ? [{
      id: item.call_id ?? '', type: 'function', function: { name: item.name, arguments: item.arguments },
    }] : []);
    const parts = prepareProtocolTools(calls);
    if (replayAvailable && options.includeEncryptedThinking !== false) reportProtocolReplay(output, { ...replay, displayText: replyText });
    for (const part of parts) { if (token.isCancellationRequested) throw new vscode.CancellationError(); output.report(part); }
  });
}

function allowsSampling(model: RoutedModel, effort: ReasoningEffort | undefined): boolean {
  if (model.openai?.sampling === false) return false;
  if (model.openai?.samplingEfforts) return effort !== undefined && model.openai.samplingEfforts.includes(effort);
  return model.openai?.sampling === true || model.thinking === false;
}

function getOpenAIPromptCacheKey(config: ExtensionConfig): string {
  if (config.openaiPromptCacheKey) return config.openaiPromptCacheKey;
  const workspaceId = vscode.workspace.workspaceFolders
    ?.map((folder) => folder.uri.toString())
    .join('|') || 'no-workspace';
  return `weavenet-${hashString(workspaceId)}`;
}

function logOpenAIRequest(debug: DebugLogger, config: ExtensionConfig, request: ChatRequest): void {
  if (!config.debug) return;
  const imageParts = countOpenAIImages(request);
  debug(
    config,
    `OpenAI Chat Completions request: model=${request.model}, messages=${request.messages.length}, tools=${request.tools?.length ?? 0}, `
      + `imageParts=${imageParts}, promptCacheKey=${Boolean(request.prompt_cache_key)}, `
      + `streamUsage=${Boolean(request.stream_options?.include_usage)}, `
      + `customEndpointImageCompatibility=${imageParts > 0}`,
  );
}

function logResponsesRequest(debug: DebugLogger, config: ExtensionConfig, request: ResponsesRequest): void {
  if (!config.debug) return;
  const imageParts = countResponsesImages(request);
  const firstItem = Array.isArray(request.input) ? request.input[0] : undefined;
  const developerPrefix = firstItem !== undefined && 'role' in firstItem && firstItem.role === 'developer';
  debug(
    config,
    `OpenAI Responses request: model=${request.model}, inputItems=${typeof request.input === 'string' ? 1 : request.input.length}, `
      + `tools=${request.tools?.length ?? 0}, imageParts=${imageParts}, store=${Boolean(request.store)}, `
      + `promptCacheKey=${Boolean(request.prompt_cache_key)}, `
      + `developerPrefix=${developerPrefix}, topLevelInstructions=${Boolean(request.instructions)}, `
      + `encryptedReasoning=${request.include?.includes('reasoning.encrypted_content') ?? false}, `
      + `reasoningSummary=${request.reasoning?.summary ?? 'off'}, `
      + `replayedReasoningItems=${countReplayedReasoningItems(request)}`,
  );
}

function countReplayedReasoningItems(request: ResponsesRequest): number {
  if (typeof request.input === 'string') return 0;
  return request.input.filter((item) => 'type' in item && item.type === 'reasoning' && Boolean(item.encrypted_content)).length;
}

function countOpenAIImages(request: ChatRequest): number {
  return request.messages.reduce((count, message) =>
    count + (Array.isArray(message.content) ? message.content.filter((part) => part.type === 'image_url').length : 0), 0);
}

function countResponsesImages(request: ResponsesRequest): number {
  if (typeof request.input === 'string') return 0;
  return request.input.reduce((count, item) =>
    count + ('content' in item && Array.isArray(item.content)
      ? item.content.filter((part) => part.type === 'input_image').length
      : 0), 0);
}

function supportsPromptCacheKey(model: RoutedModel, config: ExtensionConfig): boolean {
  if (model.openai?.promptCacheKey === false) return false;
  return model.openai?.promptCacheKey === true || Boolean(config.openaiPromptCacheKey);
}

function createTokenLimit(model: RoutedModel, value: number): Pick<ChatRequest, 'max_tokens' | 'max_completion_tokens'> {
  switch (model.openai?.tokenLimitField ?? 'max_tokens') {
    case 'max_completion_tokens': return { max_completion_tokens: value };
    case 'omit': return {};
    default: return { max_tokens: value };
  }
}

function createResponsesTokenLimit(model: RoutedModel, value: number): Pick<ResponsesRequest, 'max_output_tokens'> {
  return model.openai?.tokenLimitField === 'omit' ? {} : { max_output_tokens: value };
}

function createResponsesReasoning(
  effort: ReasoningEffort | undefined,
  summary: boolean,
): Pick<ResponsesRequest, 'reasoning'> {
  if (!effort && !summary) return {};
  return {
    reasoning: {
      ...(effort ? { effort } : {}),
      ...(summary ? { summary: 'auto' as const } : {}),
    },
  };
}

function hashString(value: string): string {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index++) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16);
}
