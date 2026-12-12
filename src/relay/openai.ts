import { randomUUID } from 'node:crypto';
import type { CancellationToken } from 'vscode';
import { createIncompleteStreamError, createRelayStreamError } from './errors';
import { fetchWithResponseTimeout, MAX_COMPLETE_RESPONSE_BYTES, MAX_SSE_EVENT_BYTES, readRelayErrorResponse, readResponseText, readSseStream, responseDiagnosticsMetadata } from './http';
import type { RelayErrorResponse } from './http';
import type { ChatRequest, OpenAIFullResponse, StreamCallbacks, StreamChunk, ToolCall } from './types';
import { relayEndpointUrl } from './url';

export interface OpenAIRequestOptions {
  readonly baseUrl: string;
  readonly headers: Record<string, string>;
  readonly requestTimeoutMs: number;
  readonly streamIdleTimeoutMs: number;
  readonly sendClientRequestId?: boolean;
}

interface OpenAIStreamState {
  responseParts: number;
  started: boolean;
  sawFinishReason: boolean;
  choiceIndex?: number;
  finishReason?: string;
  toolCalls?: number;
  pendingToolBytes?: number;
  pendingArgumentEnds?: Map<number, number>;
  provisionalIds?: Set<number>;
}

// Local Extension Host memory guards, not upstream API limits. The event size
// guard alone cannot bound a tool assembled from arbitrarily many small deltas.
const MAX_PENDING_TOOL_BYTES = 4 * 1024 * 1024;
const MAX_PENDING_TOOL_CALLS = 512;

export async function streamOpenAIChatCompletion(
  options: OpenAIRequestOptions,
  request: ChatRequest,
  callbacks: StreamCallbacks,
  token?: CancellationToken,
): Promise<void> {
  let currentRequest = request;
  const clientRequestId = randomUUID();
  let attempt = 0;
  while (true) {
    attempt++;
    const response = await fetchOpenAI(options, currentRequest, clientRequestId, attempt, callbacks, token);
    callbacks.onResponse?.(
      'OpenAI',
      response.status,
      response.headers.get('content-type') ?? 'unknown',
      { ...responseDiagnosticsMetadata(response), clientRequestId },
    );
    if (!response.ok) {
      const failure = await readRelayErrorResponse(response, options.streamIdleTimeoutMs, token);
      if (currentRequest.stream && isStreamingUnsupported(failure)) {
        currentRequest = { ...request, stream: false, stream_options: undefined };
        continue;
      }
      throw failure.error;
    }

    const contentType = response.headers.get('content-type')?.toLowerCase() ?? '';
    if (!currentRequest.stream || !contentType.includes('text/event-stream')) {
      await processOpenAIFullResponse(response, callbacks, options.streamIdleTimeoutMs, token);
      callbacks.onStreamEnd?.('OpenAI', 'finish_reason');
      return;
    }

    const outcome = await processOpenAIStream(response, callbacks, options.streamIdleTimeoutMs, token);
    if (outcome.terminal || (outcome.responseParts > 0 && outcome.sawFinishReason)) {
      validateOpenAIFinishReason(outcome.finishReason, outcome.toolCalls);
      if (outcome.responseParts === 0) {
        throw createIncompleteStreamError('OpenAI', 'empty-response');
      }
      callbacks.onStreamEnd?.('OpenAI', outcome.terminal ? '[DONE]' : 'finish_reason');
      return;
    }
    throw createIncompleteStreamError(
      'OpenAI',
      outcome.responseParts === 0 ? 'missing-terminal-empty-response' : 'missing-terminal-event',
    );
  }
}

async function fetchOpenAI(
  options: OpenAIRequestOptions,
  request: ChatRequest,
  clientRequestId: string,
  attempt: number,
  callbacks: StreamCallbacks,
  token?: CancellationToken,
): Promise<Response> {
  const body = JSON.stringify(request);
  callbacks.onRequest?.('OpenAI', {
    clientRequestId,
    bodyBytes: Buffer.byteLength(body),
    clientRequestIdSent: options.sendClientRequestId === true,
    attempt,
    stream: request.stream,
  });
  // Never retry network-level POST failures. The upstream may already have
  // accepted the request, which could duplicate billing or tool execution.
  return fetchWithResponseTimeout(relayEndpointUrl(options.baseUrl, 'chat/completions'), {
    method: 'POST',
    headers: {
      ...options.headers,
      'Content-Type': 'application/json',
      Accept: request.stream ? 'text/event-stream' : 'application/json',
      ...(options.sendClientRequestId ? { 'X-Client-Request-Id': clientRequestId } : {}),
    },
    body,
  }, options.requestTimeoutMs, token, (diagnostics) => callbacks.onRequestSettled?.('OpenAI', {
    clientRequestId,
    ...diagnostics,
  }));
}

export async function processOpenAIStream(
  response: Response,
  callbacks: StreamCallbacks,
  idleTimeoutMs: number,
  token?: CancellationToken,
  maxEventBytes = MAX_SSE_EVENT_BYTES,
): Promise<{
  responseParts: number;
  started: boolean;
  sawFinishReason: boolean;
  finishReason?: string;
  toolCalls: number;
  terminal: boolean;
}> {
  const pendingToolCalls = new Map<number, ToolCall>();
  const state: OpenAIStreamState = { responseParts: 0, started: false, sawFinishReason: false };
  // A usage chunk or a late relay error can follow finish_reason. Keep the
  // validated batch private until the transport has actually settled.
  const completed: ToolCall[] = [];
  const staged = { ...callbacks, onToolCall: (call: ToolCall) => completed.push(call) };
  const terminal = await readSseStream(response, {
    protocol: 'OpenAI', idleTimeoutMs, token, maxEventBytes,
    onEventData: (data) => processOpenAISseData(data, pendingToolCalls, staged, state),
  });
  if (terminal && !state.sawFinishReason) {
    const flushed = flushToolCalls(pendingToolCalls, staged);
    state.pendingToolBytes = 0;
    state.pendingArgumentEnds?.clear();
    state.responseParts += flushed;
    state.toolCalls = (state.toolCalls ?? 0) + flushed;
  } else if ((terminal || state.sawFinishReason) && pendingToolCalls.size > 0) {
    throw createRelayStreamError(
      'OpenAI',
      `finish_reason=${state.finishReason ?? 'unknown'} was received with unfinished tool calls`,
    );
  }
  if (completed.length) {
    validateOpenAIFinishReason(state.finishReason, completed.length);
    for (const call of completed) {
      if (token?.isCancellationRequested) throw new DOMException('Request cancelled', 'AbortError');
      callbacks.onToolCall(call);
    }
  }
  return {
    responseParts: state.responseParts, started: state.started, sawFinishReason: state.sawFinishReason,
    finishReason: state.finishReason, toolCalls: state.toolCalls ?? 0, terminal,
  };
}

export function processOpenAISseLine(
  line: string,
  pendingToolCalls: Map<number, ToolCall>,
  callbacks: StreamCallbacks,
  state: OpenAIStreamState,
): boolean {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith(':') || !trimmed.startsWith('data:')) return false;
  const data = trimmed.slice('data:'.length).trim();
  return processOpenAISseData(data, pendingToolCalls, callbacks, state);
}

function processOpenAISseData(
  data: string,
  pendingToolCalls: Map<number, ToolCall>,
  callbacks: StreamCallbacks,
  state: OpenAIStreamState,
): boolean {
  if (data === '[DONE]') return true;
  if (!data) return false;
  const chunk = parseOpenAIStreamJson(data);
  if (chunk.error) throw createRelayStreamError('OpenAI', chunk.error);
  if (chunk.usage) {
    if (!state.started) {
      state.started = true;
      callbacks.onProcessingStarted?.('OpenAI');
    }
    callbacks.onOpenAIUsage?.(chunk.usage);
  }
  const choice = chunk.choices?.[0];
  if (choice?.index !== undefined) {
    if (!Number.isSafeInteger(choice.index) || choice.index < 0
      || (state.choiceIndex !== undefined && choice.index !== state.choiceIndex)) {
      throw createRelayStreamError('OpenAI', 'received an invalid or inconsistent choice index');
    }
    state.choiceIndex = choice.index;
  }
  if (state.sawFinishReason && choice) {
    if (choice.delta?.tool_calls?.length || choice.delta?.content || choice.delta?.refusal
      || choice.delta?.reasoning || choice.delta?.reasoning_content
      || (choice.finish_reason && choice.finish_reason !== state.finishReason)) {
      throw createRelayStreamError('OpenAI', 'received conflicting data after the choice finished');
    }
    return false;
  }
  if (choice && (Object.hasOwn(choice, 'delta') || Object.hasOwn(choice, 'finish_reason'))) {
    if (!state.started) {
      state.started = true;
      callbacks.onProcessingStarted?.('OpenAI');
    }
  }
  const delta = choice?.delta;
  const reasoning = delta?.reasoning_content ?? delta?.reasoning;
  if (reasoning) {
    callbacks.onReasoning(reasoning);
    state.responseParts++;
  }
  if (delta?.content) {
    callbacks.onContent(delta.content);
    state.responseParts++;
  }
  if (delta?.refusal) {
    callbacks.onRefusal?.(delta.refusal);
    state.responseParts++;
  }
  if (delta?.tool_calls) mergeToolCallDeltas(delta.tool_calls, pendingToolCalls, state);
  if (choice?.finish_reason) {
    state.sawFinishReason = true;
    state.finishReason = choice.finish_reason;
    callbacks.onOpenAIFinishReason?.(choice.finish_reason);
    if (choice.finish_reason === 'tool_calls') {
      const flushed = flushToolCalls(pendingToolCalls, callbacks);
      state.pendingToolBytes = 0;
      state.pendingArgumentEnds?.clear();
      state.responseParts += flushed;
      state.toolCalls = (state.toolCalls ?? 0) + flushed;
    }
  }
  return false;
}

export async function processOpenAIFullResponse(
  response: Response,
  callbacks: StreamCallbacks,
  idleTimeoutMs = 60_000,
  token?: CancellationToken,
  maxBodyBytes = MAX_COMPLETE_RESPONSE_BYTES,
  allowProbeLengthTermination = false,
): Promise<void> {
  const body = await readResponseText(response, idleTimeoutMs, token, maxBodyBytes);
  let payload: OpenAIFullResponse;
  try {
    payload = JSON.parse(body) as OpenAIFullResponse;
  } catch {
    throw createRelayStreamError('OpenAI', 'received malformed JSON from the relay');
  }
  if (payload.error) throw createRelayStreamError('OpenAI', payload.error);
  if (payload.usage) callbacks.onOpenAIUsage?.(payload.usage);
  const choice = payload.choices?.[0];
  const message = choice?.message;
  let parts = 0;
  const text = extractText(message?.content);
  const reasoning = message?.reasoning_content ?? message?.reasoning;
  if (reasoning) { callbacks.onReasoning(reasoning); parts++; }
  if (text) { callbacks.onContent(text); parts++; }
  if (message?.refusal) { callbacks.onRefusal?.(message.refusal); parts++; }
  const completedToolCalls = message?.tool_calls ?? [];
  validateToolCalls(completedToolCalls);
  const toolCalls = completedToolCalls.length;
  if (choice?.finish_reason) callbacks.onOpenAIFinishReason?.(choice.finish_reason);
  if (allowProbeLengthTermination && choice?.finish_reason === 'length' && message && typeof message === 'object'
    && !Array.isArray(message) && toolCalls === 0) return;
  validateOpenAIFinishReason(choice?.finish_reason ?? undefined, toolCalls);
  for (const toolCall of completedToolCalls) callbacks.onToolCall(toolCall);
  parts += toolCalls;
  if (parts === 0) throw createIncompleteStreamError('OpenAI', 'empty-response');
}

function mergeToolCallDeltas(
  deltas: NonNullable<NonNullable<StreamChunk['choices']>[number]['delta']>['tool_calls'],
  pendingToolCalls: Map<number, ToolCall>,
  state: OpenAIStreamState,
): void {
  let pendingBytes = state.pendingToolBytes ?? [...pendingToolCalls.values()].reduce((bytes, call) => bytes + toolCallBytes(call), 0);
  const argumentEnds = state.pendingArgumentEnds ??= new Map<number, number>();
  for (const delta of deltas ?? []) {
    if (!Number.isSafeInteger(delta.index) || delta.index < 0) {
      throw createRelayStreamError('OpenAI', 'received an invalid tool call index');
    }
    const prior = pendingToolCalls.get(delta.index);
    if (delta.id != null && (typeof delta.id !== 'string' || !delta.id.trim()
      || (prior && prior.id !== delta.id && !state.provisionalIds?.has(delta.index)))) {
      throw createRelayStreamError('OpenAI', 'received inconsistent tool call identity');
    }
    if (!prior && pendingToolCalls.size >= MAX_PENDING_TOOL_CALLS) {
      throw createRelayStreamError('OpenAI', `pending tool calls exceed the local ${MAX_PENDING_TOOL_CALLS}-call buffer limit`);
    }
    const current: ToolCall = prior ? { ...prior, function: { ...prior.function } } : {
      id: delta.id ?? `call_${delta.index}`,
      type: 'function' as const,
      function: { name: '', arguments: '' },
    };
    let argumentEnd = argumentEnds.get(delta.index)
      ?? (prior ? prior.function.arguments.charCodeAt(prior.function.arguments.length - 1) : NaN);
    let argumentBytesChange = 0;
    if (delta.id) current.id = delta.id;
    if (delta.function?.name) {
      const nameDelta = delta.function.name;
      if (!current.function.name) current.function.name = nameDelta;
      else if (nameDelta === current.function.name || current.function.name.startsWith(nameDelta)) {
        // Ignore repeated complete snapshots and stale prefixes.
      } else if (nameDelta.startsWith(current.function.name)) current.function.name = nameDelta;
      else current.function.name += nameDelta;
    }
    const argumentsDelta: unknown = delta.function?.arguments;
    if (typeof argumentsDelta === 'string') {
      const merged = mergeToolArgumentDelta(current.function.arguments, argumentsDelta, argumentEnd);
      current.function.arguments = merged.value;
      argumentBytesChange = merged.bytesChange;
      argumentEnd = merged.end;
    } else if (argumentsDelta !== undefined && argumentsDelta !== null) {
      current.function.arguments = JSON.stringify(argumentsDelta);
      argumentBytesChange = Buffer.byteLength(current.function.arguments, 'utf8')
        - Buffer.byteLength(prior?.function.arguments ?? '', 'utf8');
      argumentEnd = current.function.arguments.charCodeAt(current.function.arguments.length - 1);
    }
    const idBytesChange = current.id === prior?.id ? 0
      : Buffer.byteLength(current.id, 'utf8') - Buffer.byteLength(prior?.id ?? '', 'utf8');
    const nameBytesChange = current.function.name === prior?.function.name ? 0
      : Buffer.byteLength(current.function.name, 'utf8') - Buffer.byteLength(prior?.function.name ?? '', 'utf8');
    const bytes = pendingBytes + idBytesChange + nameBytesChange + argumentBytesChange;
    if (bytes > MAX_PENDING_TOOL_BYTES) {
      throw createRelayStreamError('OpenAI', `pending tool calls exceed the local ${MAX_PENDING_TOOL_BYTES}-byte buffer limit`);
    }
    state.pendingToolBytes = pendingBytes = bytes;
    // A relay may supply an ID after the first fragment. A real ID can
    // itself be "call_0", so its spelling cannot indicate a placeholder.
    if (!prior && !delta.id) (state.provisionalIds ??= new Set()).add(delta.index);
    if (delta.id) state.provisionalIds?.delete(delta.index);
    argumentEnds.set(delta.index, argumentEnd);
    pendingToolCalls.set(delta.index, current);
  }
}

function toolCallBytes(call: ToolCall): number {
  return Buffer.byteLength(call.id, 'utf8') + Buffer.byteLength(call.function.name, 'utf8')
    + Buffer.byteLength(call.function.arguments, 'utf8');
}

function mergeToolArgumentDelta(current: string, incoming: string, previousEnd: number): {
  value: string; bytesChange: number; end: number;
} {
  // Chat arguments are append-only deltas. A nested object can repeat the
  // current prefix, so its contents cannot distinguish a delta from a snapshot.
  // A JSON string can encode the two halves of a surrogate pair in separate
  // events. Joined UTF-8 then uses four bytes rather than two replacements (6).
  const first = incoming.charCodeAt(0);
  const joinedSurrogate = previousEnd >= 0xd800 && previousEnd <= 0xdbff && first >= 0xdc00 && first <= 0xdfff;
  return {
    value: current + incoming,
    bytesChange: Buffer.byteLength(incoming, 'utf8') - (joinedSurrogate ? 2 : 0),
    end: incoming.length ? incoming.charCodeAt(incoming.length - 1) : previousEnd,
  };
}

function flushToolCalls(pending: Map<number, ToolCall>, callbacks: StreamCallbacks): number {
  const toolCalls = [...pending].sort(([a], [b]) => a - b).map(([, toolCall]) => toolCall);
  emitValidatedToolCalls(toolCalls, callbacks);
  pending.clear();
  return toolCalls.length;
}

function emitValidatedToolCalls(toolCalls: readonly ToolCall[], callbacks: StreamCallbacks): void {
  validateToolCalls(toolCalls);
  for (const toolCall of toolCalls) callbacks.onToolCall(toolCall);
}

function validateToolCalls(toolCalls: readonly ToolCall[]): void {
  const ids = new Set<string>();
  for (const toolCall of toolCalls) {
    validateToolCall(toolCall);
    if (ids.has(toolCall.id)) throw createRelayStreamError('OpenAI', 'received duplicate tool call IDs');
    ids.add(toolCall.id);
  }
}

function validateToolCall(toolCall: ToolCall): void {
  if (!toolCall.id.trim() || !toolCall.function.name.trim()) {
    throw createRelayStreamError('OpenAI', 'received an incomplete tool call');
  }
  const argumentsValue = toolCall.function.arguments.trim();
  if (!argumentsValue) return;
  try {
    const parsed: unknown = JSON.parse(argumentsValue);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
  } catch {
    throw createRelayStreamError('OpenAI', 'received invalid tool call arguments');
  }
}

export function validateOpenAIFinishReason(reason: string | undefined, toolCalls: number): void {
  if (reason === undefined) return;
  if (reason === 'stop') {
    if (toolCalls === 0) return;
    throw createRelayStreamError('OpenAI', 'finish_reason=stop was received with tool calls');
  }
  if (reason === 'tool_calls') {
    if (toolCalls > 0) return;
    throw createRelayStreamError('OpenAI', 'finish_reason=tool_calls was received without a valid tool call');
  }
  if (reason === 'length') {
    throw createRelayStreamError('OpenAI', 'the response reached its output token limit and may be incomplete');
  }
  if (reason === 'content_filter') {
    throw createRelayStreamError('OpenAI', 'the response was blocked by content filtering');
  }
  throw createRelayStreamError('OpenAI', `received unsupported finish_reason=${reason}`);
}

function parseOpenAIStreamJson(value: string): StreamChunk {
  try { return JSON.parse(value) as StreamChunk; }
  catch { throw createRelayStreamError('OpenAI', 'received malformed JSON from the relay'); }
}

function extractText(value: string | Array<{ text?: string }> | null | undefined): string | undefined {
  if (typeof value === 'string') return value || undefined;
  if (!Array.isArray(value)) return undefined;
  const text = value.map((part) => part.text ?? '').join('');
  return text || undefined;
}

const STREAM_REJECTIONS = new Set(['streaming_not_supported', 'stream_not_supported', 'unsupported_streaming']);
const PARAMETER_REJECTIONS = new Set(['unsupported_parameter', 'unsupported_value', 'unknown_parameter', 'unrecognized_parameter']);
const GENERIC_REQUEST_ERRORS = new Set(['invalid_request_error', 'invalid_request', 'bad_request', 'invalid_parameter', 'invalid_value']);

function isStreamingUnsupported({ error, body }: RelayErrorResponse): boolean {
  if (![400, 404, 415, 422, 501].includes(error.status)) return false;
  if (error.responseKind === 'text') return rejectsStreaming(body);
  if (error.responseKind !== 'json') return false;

  // A second generation POST requires a rejection of streaming itself. Never
  // match unrelated fields, echoed request data or HTTP reason phrases.
  let payload: unknown;
  try { payload = JSON.parse(body); }
  catch { return false; }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
  const envelope = payload as Record<string, unknown>;
  const detail = envelope.error && typeof envelope.error === 'object'
    ? envelope.error as Record<string, unknown> : envelope;
  if ([detail.param, envelope.param].some(param => param != null && param !== 'stream')) return false;
  // A message mentioning streaming cannot override a structured rejection
  // for credentials, quota, model selection or another unrelated failure.
  let explicit = false;
  for (const field of [detail.code, detail.type, envelope.code, envelope.type]) {
    if (field == null || field === '') continue;
    if (typeof field !== 'string') return false;
    const code = field.trim().toLowerCase();
    if (STREAM_REJECTIONS.has(code)) explicit = true;
    else if (PARAMETER_REJECTIONS.has(code)) explicit ||= (detail.param ?? envelope.param) === 'stream';
    else if (!GENERIC_REQUEST_ERRORS.has(code)) return false;
  }
  if (explicit) return true;
  return rejectsStreaming(typeof envelope.error === 'string' ? envelope.error : detail.message ?? detail.detail);
}

function rejectsStreaming(message: unknown): boolean {
  if (typeof message !== 'string') return false;
  const text = message.trim().toLowerCase().replace(/['"`]/g, '').replace(/\s+/g, ' ');
  return /^(?:the )?(?:stream(?:ing)?|sse|(?:text\/)?event-stream)(?:=true| (?:mode|parameter|requests?))?(?: is| are)? (?:unsupported|not supported|disabled|not allowed)\b/.test(text)
    || /^(?:(?:this|the) )?(?:model|endpoint|server|relay) (?:does not|doesnt) support (?:stream(?:ing)?|sse|(?:text\/)?event-stream)(?:[.!,:;]|$| (?:requests?|responses?)\b)/.test(text)
    || /^(?:unsupported|unknown|unrecognized) (?:request )?(?:parameter|field|argument|option):? stream(?:[.!,:;](?: |$)|$| is not supported\b)/.test(text)
    || /^(?:unsupported (?:streaming|sse|(?:text\/)?event-stream)|stream must be false)(?:[.!,:;]|$)/.test(text);
}
