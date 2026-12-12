import { randomUUID } from 'node:crypto';
import { ResponsesReplayCollector } from './responsesReplay';
import { ResponsesStreamOutput } from './responsesStreamOutput';
import { ResponsesSseTraceCollector } from './responsesSseTrace';
import type { CancellationToken } from 'vscode';
import { createIncompleteStreamError, createRelayStreamError } from './errors';
import {
  fetchWithResponseTimeout,
  MAX_COMPLETE_RESPONSE_BYTES,
  MAX_SSE_EVENT_BYTES,
  readResponseText,
  readSseStream,
  responseDiagnosticsMetadata,
  throwIfNotOk,
} from './http';
import type {
  OpenAIUsage,
  ResponsesFullResponse,
  ResponsesOutputItem,
  ResponsesRequest,
  ResponsesStreamEvent,
  ResponsesUsage,
  StreamCallbacks,
  ToolCall,
} from './types';
import { relayEndpointUrl } from './url';

export interface OpenAIResponsesRequestOptions {
  readonly baseUrl: string;
  readonly headers: Record<string, string>;
  readonly requestTimeoutMs: number;
  readonly streamIdleTimeoutMs: number;
  readonly sendClientRequestId?: boolean;
}

interface ResponsesStreamState {
  parts: number;
  started: boolean;
  responseId?: string;
  output?: ResponsesStreamOutput;
  /** Which terminal event closed the stream: normal completion or truncation. */
  termination?: 'completed' | 'incomplete';
}

export async function streamOpenAIResponses(
  options: OpenAIResponsesRequestOptions,
  request: ResponsesRequest,
  callbacks: StreamCallbacks,
  token?: CancellationToken,
): Promise<void> {
  // The Responses protocol never falls back to another protocol on failure.
  // Each logical request produces exactly one POST to /responses.
  const clientRequestId = randomUUID();
  const body = JSON.stringify(request);
  callbacks.onRequest?.('Responses', {
    clientRequestId,
    bodyBytes: Buffer.byteLength(body),
    clientRequestIdSent: options.sendClientRequestId === true,
    attempt: 1,
    stream: request.stream,
  });
  // Never retry network-level POST failures. The upstream may already have
  // accepted the request, which could duplicate billing or tool execution.
  const response = await fetchWithResponseTimeout(relayEndpointUrl(options.baseUrl, 'responses'), {
    method: 'POST',
    headers: {
      ...options.headers,
      'Content-Type': 'application/json',
      Accept: request.stream ? 'text/event-stream' : 'application/json',
      ...(options.sendClientRequestId ? { 'X-Client-Request-Id': clientRequestId } : {}),
    },
    body,
  }, options.requestTimeoutMs, token, (diagnostics) => callbacks.onRequestSettled?.('Responses', {
    clientRequestId,
    ...diagnostics,
  }));
  callbacks.onResponse?.(
    'Responses',
    response.status,
    response.headers.get('content-type') ?? 'unknown',
    { ...responseDiagnosticsMetadata(response), clientRequestId },
  );
  await throwIfNotOk(response, options.streamIdleTimeoutMs, token);

  const contentType = response.headers.get('content-type')?.toLowerCase() ?? '';
  if (!request.stream || !contentType.includes('text/event-stream')) {
    const termination = await processResponsesFullResponse(response, callbacks, options.streamIdleTimeoutMs, token);
    callbacks.onStreamEnd?.('Responses', termination);
    return;
  }

  const outcome = await processResponsesStream(response, callbacks, options.streamIdleTimeoutMs, token);
  if (outcome.terminal) {
    callbacks.onStreamEnd?.('Responses', outcome.termination ?? 'completed');
    if (outcome.parts === 0 && outcome.termination !== 'incomplete') {
      throw createIncompleteStreamError('Responses', 'empty-response');
    }
    return;
  }
  throw createIncompleteStreamError(
    'Responses',
    outcome.parts === 0 ? 'missing-terminal-empty-response' : 'missing-terminal-event',
  );
}

export async function processResponsesStream(
  response: Response,
  callbacks: StreamCallbacks,
  idleTimeoutMs: number,
  token?: CancellationToken,
  maxEventBytes = MAX_SSE_EVENT_BYTES,
): Promise<{ parts: number; started: boolean; terminal: boolean; termination?: 'completed' | 'incomplete' }> {
  const state: ResponsesStreamState = { parts: 0, started: false };
  const trace = callbacks.onResponsesSseTrace ? new ResponsesSseTraceCollector() : undefined;
  try {
    const terminal = await readSseStream(response, {
      protocol: 'Responses', idleTimeoutMs, token, maxEventBytes, includeEventType: true,
      onEventData: (data, eventType) => processResponsesSseData(data, callbacks, state, trace, eventType),
    });
    return { parts: state.parts, started: state.started, termination: state.termination, terminal };
  } finally {
    if (trace) callbacks.onResponsesSseTrace?.(trace.snapshot());
  }
}

export function processResponsesSseLine(
  line: string,
  // Retain the existing line-parser signature. All state now lives in the collector.
  _pendingFunctionCalls: Map<number, ToolCall>,
  callbacks: StreamCallbacks,
  state: ResponsesStreamState,
): boolean {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith(':') || !trimmed.startsWith('data:')) return false;
  const data = trimmed.slice('data:'.length).trim();
  return processResponsesSseData(data, callbacks, state);
}

function processResponsesSseData(
  data: string,
  callbacks: StreamCallbacks,
  state: ResponsesStreamState,
  trace?: ResponsesSseTraceCollector,
  eventType?: string,
): boolean {
  if (state.termination) return true;
  if (!data) {
    trace?.record(eventType, undefined, 'empty-data');
    rejectFailureEvent(eventType);
    return false;
  }
  let event: ResponsesStreamEvent;
  try {
    event = parseResponsesEvent(data);
  } catch (error) {
    trace?.record(eventType, undefined, data.trim() === '[DONE]' ? '[DONE]' : 'malformed-json');
    throw error;
  }
  trace?.record(eventType, event);
  validateStreamEvent(event, eventType, state);
  const output = state.output ??= new ResponsesStreamOutput(callbacks);
  output.consume(event);
  state.parts = output.parts;
  switch (event.type) {
    case 'response.created':
    case 'response.in_progress':
      if (!state.started) {
        state.started = true;
        callbacks.onProcessingStarted?.('Responses');
      }
      return false;
    case 'response.completed':
    case 'response.incomplete': {
      // `response.incomplete` is a legitimate terminal event (e.g. the model
      // hit max_output_tokens). The partially generated output is still valid,
      // so it is reported as a terminal event rather than an error; the
      // termination value distinguishes truncation from normal completion.
      const termination = responseTermination(event.response, event.type === 'response.incomplete' ? 'incomplete' : 'completed');
      if (termination === 'incomplete') reportIncompleteReason(event.response?.incomplete_details, callbacks);
      if (event.response?.usage) {
        const usage = toOpenAIUsage(event.response.usage);
        if (usage) callbacks.onOpenAIUsage?.(usage);
      }
      const outputItems = output.finish(event.response?.output, termination);
      state.parts = output.parts + publishOutputItems(outputItems, callbacks);
      reportResponsesMetadata(event.response, callbacks);
      state.termination = termination;
      return true;
    }
    default:
      return false;
  }
}

function rejectFailureEvent(type: string | undefined): void {
  if (type === 'error') throw createRelayStreamError('Responses', 'relay stream error');
  if (type === 'response.failed' || type === 'response.cancelled') {
    throw createRelayStreamError('Responses', 'response failed or was cancelled');
  }
}

function validateStreamEvent(event: ResponsesStreamEvent, eventType: string | undefined, state: ResponsesStreamState): void {
  if (!event || typeof event !== 'object' || Array.isArray(event)) {
    throw createRelayStreamError('Responses', 'invalid stream event');
  }
  if (event.error != null) throw createRelayStreamError('Responses', event.error);
  if (event.response !== undefined) validateResponseEnvelope(event.response);
  rejectFailureEvent(eventType);
  rejectFailureEvent(event.type);
  if (event.type !== 'response.completed' && event.type !== 'response.incomplete'
    && (event.response?.status === 'failed' || event.response?.status === 'cancelled')) {
    throw createRelayStreamError('Responses', 'response failed or was cancelled');
  }
  // Relays may omit IDs on some frames. Every explicit ID must identify the same response.
  for (const id of [event.response_id, event.response?.id]) {
    if (id === undefined) continue;
    if (typeof id !== 'string' || !id.trim() || (state.responseId !== undefined && id !== state.responseId)) {
      throw createRelayStreamError('Responses', 'invalid or inconsistent response ID');
    }
    state.responseId = id;
  }
}

function validateResponseEnvelope(payload: ResponsesFullResponse, requireOutput = false): void {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw createRelayStreamError('Responses', 'invalid response envelope');
  if (payload.error != null) throw createRelayStreamError('Responses', payload.error);
  if ((payload.output !== undefined || requireOutput)
    && (!Array.isArray(payload.output) || payload.output.some(item => !item || typeof item.type !== 'string' || !item.type.trim()))) {
    throw createRelayStreamError('Responses', 'invalid response envelope');
  }
}

function responseTermination(
  response: ResponsesFullResponse | undefined,
  eventStatus?: 'completed' | 'incomplete',
): 'completed' | 'incomplete' {
  const status = response?.status;
  if (eventStatus && status !== undefined && status !== eventStatus) {
    throw createRelayStreamError('Responses', 'terminal event and response status disagree');
  }
  if (status === 'failed') throw createRelayStreamError('Responses', 'response failed');
  if (status !== undefined && status !== 'completed' && status !== 'incomplete') {
    throw createIncompleteStreamError('Responses', 'missing-terminal-event');
  }
  // Relays can omit the JSON status. A non-null truncation record still
  // prevents tool execution, even when an explicit completion contradicts it.
  if (response?.incomplete_details != null) {
    if ((eventStatus ?? status) === 'completed') {
      throw createRelayStreamError('Responses', 'completion conflicts with incomplete_details');
    }
    return 'incomplete';
  }
  return eventStatus ?? status ?? 'completed';
}

/** Only protocol constants may reach diagnostics or a user-facing error. */
function reportIncompleteReason(details: ResponsesFullResponse['incomplete_details'], callbacks: StreamCallbacks): void {
  const reason = details?.reason;
  if (reason === 'max_output_tokens' || reason === 'max_messages' || reason === 'content_filter'
    || reason === 'steered' || reason === 'reasoning_deadline_exceeded') {
    callbacks.onOpenAIFinishReason?.(reason);
  }
}

function reportResponsesMetadata(response: ResponsesFullResponse | undefined, callbacks: StreamCallbacks): void {
  if (!response || !callbacks.onResponsesMetadata) return;
  const { id, model, service_tier, prompt_cache_diagnostics } = response;
  callbacks.onResponsesMetadata({ id, model, service_tier, prompt_cache_diagnostics });
}

function emitResponseMessage(item: ResponsesOutputItem, callbacks: StreamCallbacks): number {
  if (item.type !== 'message') return 0;
  let parts = 0;
  for (const part of item.content ?? []) {
    if (part.type === 'output_text' && part.text) {
      callbacks.onContent(part.text);
      parts++;
    } else if (part.type === 'refusal' && part.refusal) {
      callbacks.onRefusal?.(part.refusal);
      parts++;
    }
  }
  return parts;
}

export async function processResponsesFullResponse(
  response: Response,
  callbacks: StreamCallbacks,
  idleTimeoutMs = 60_000,
  token?: CancellationToken,
  maxBodyBytes = MAX_COMPLETE_RESPONSE_BYTES,
  allowEmptyOutput = false,
): Promise<'completed' | 'incomplete'> {
  const body = await readResponseText(response, idleTimeoutMs, token, maxBodyBytes);
  let payload: ResponsesFullResponse;
  try {
    payload = JSON.parse(body) as ResponsesFullResponse;
  } catch {
    throw createRelayStreamError('Responses', 'received malformed JSON from the relay');
  }
  validateResponseEnvelope(payload, allowEmptyOutput);
  const termination = responseTermination(payload);
  if (allowEmptyOutput && payload.object !== undefined && payload.object !== 'response') {
    throw createRelayStreamError('Responses', 'invalid response envelope');
  }
  if (termination === 'incomplete') reportIncompleteReason(payload.incomplete_details, callbacks);
  if (payload.usage) {
    const usage = toOpenAIUsage(payload.usage);
    if (usage) callbacks.onOpenAIUsage?.(usage);
  }
  const outputItems = new ResponsesReplayCollector().finish(payload.output, termination);
  let parts = 0;
  for (const item of outputItems) {
    if (item.type === 'message') {
      parts += emitResponseMessage(item, callbacks);
    } else if (item.type === 'reasoning') {
      for (const part of [...(item.summary ?? []), ...(item.content ?? [])]) {
        if (part.text) {
          callbacks.onReasoning(part.text);
          parts++;
        }
      }
    }
  }
  parts += publishOutputItems(outputItems, callbacks);
  reportResponsesMetadata(payload, callbacks);
  // A reasoning model may spend the entire budget before producing visible
  // text. Propagate truncation to the provider even when output is empty.
  if (parts === 0 && termination === 'completed' && !(allowEmptyOutput && payload.status === 'completed')) {
    throw createIncompleteStreamError('Responses', 'empty-response');
  }
  // `status === 'incomplete'` (e.g. max_output_tokens truncation) is not an
  // error: the partial output above was still delivered to the caller. The
  // return value lets the caller distinguish truncation in its terminal log.
  return termination;
}

function publishOutputItems(items: ResponsesOutputItem[], callbacks: StreamCallbacks): number {
  // Derive both views from the same validated batch before invoking a callback.
  const calls = items.flatMap((item): ToolCall[] => item.type === 'function_call' ? [{
    type: 'function', id: item.call_id!, function: { name: item.name, arguments: item.arguments },
  }] : []);
  callbacks.onResponsesOutputItems?.(items);
  for (const call of calls) callbacks.onToolCall(call);
  return calls.length;
}

function parseResponsesEvent(value: string): ResponsesStreamEvent {
  try {
    return JSON.parse(value) as ResponsesStreamEvent;
  } catch {
    throw createRelayStreamError('Responses', 'received malformed JSON from the relay');
  }
}

function toOpenAIUsage(usage: ResponsesUsage | undefined): OpenAIUsage | undefined {
  if (!usage) return undefined;
  const inputTokens = usage.input_tokens;
  const outputTokens = usage.output_tokens;
  const cachedTokens = usage.input_tokens_details?.cached_tokens;
  const cacheWriteTokens = usage.input_tokens_details?.cache_write_tokens;
  const reasoningTokens = usage.output_tokens_details?.reasoning_tokens;
  return {
    prompt_tokens: inputTokens,
    completion_tokens: outputTokens,
    total_tokens: usage.total_tokens,
    prompt_tokens_details: cachedTokens === undefined && cacheWriteTokens === undefined ? undefined : {
      ...(cachedTokens === undefined ? {} : { cached_tokens: cachedTokens }),
      ...(cacheWriteTokens === undefined ? {} : { cache_write_tokens: cacheWriteTokens }),
    },
    completion_tokens_details: reasoningTokens === undefined ? undefined : { reasoning_tokens: reasoningTokens },
  };
}
