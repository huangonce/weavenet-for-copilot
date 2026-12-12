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

interface PendingToolState {
  argumentEnd: number;
  provisionalId: boolean;
}

interface OpenAIStreamState {
  responseParts: number;
  started: boolean;
  sawFinishReason: boolean;
  choiceIndex?: number;
  finishReason?: string;
  toolCalls?: number;
  pendingToolBytes?: number;
  pendingTools?: Map<number, PendingToolState>;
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
  const terminal = await readSseStream(response, {
    protocol: 'OpenAI', idleTimeoutMs, token, maxEventBytes, includeEventType: true,
    onEventData: (data, eventType) => processOpenAISseData(data, pendingToolCalls, callbacks, state, eventType),
  });
  // A usage chunk or a late relay error can follow finish_reason. Publish
  // straight from the pending batch only after the transport settles.
  if ((terminal || state.sawFinishReason) && pendingToolCalls.size) {
    if (state.sawFinishReason && state.finishReason !== 'tool_calls') {
      throw createRelayStreamError('OpenAI', 'received unfinished tool calls');
    }
    flushToolCalls(pendingToolCalls, callbacks, state, token);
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
  const terminal = processOpenAISseData(data, pendingToolCalls, callbacks, state);
  // The standalone line parser has no enclosing transport to flush the batch.
  if (state.finishReason === 'tool_calls' && pendingToolCalls.size) flushToolCalls(pendingToolCalls, callbacks, state);
  return terminal;
}

function processOpenAISseData(
  data: string,
  pendingToolCalls: Map<number, ToolCall>,
  callbacks: StreamCallbacks,
  state: OpenAIStreamState,
  eventType?: string,
): boolean {
  if (!data || data === '[DONE]') {
    if (eventType === 'error') throw createRelayStreamError('OpenAI', 'relay stream error');
    return Boolean(data);
  }
  const chunk = parseOpenAIStreamJson(data);
  if (!chunk || typeof chunk !== 'object' || Array.isArray(chunk)) throw createRelayStreamError('OpenAI', 'invalid stream event');
  if (chunk.error != null || eventType === 'error' || ('type' in chunk && chunk.type === 'error')) {
    throw createRelayStreamError('OpenAI', chunk.error ?? chunk);
  }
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
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw createRelayStreamError('OpenAI', 'invalid response envelope');
  if (payload.error != null) throw createRelayStreamError('OpenAI', payload.error);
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
  if (!Array.isArray(completedToolCalls)) throw createRelayStreamError('OpenAI', 'received invalid tool calls');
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
  if (!Array.isArray(deltas)) throw createRelayStreamError('OpenAI', 'received invalid tool call deltas');
  let pendingBytes = state.pendingToolBytes ?? 0;
  if (state.pendingToolBytes === undefined && pendingToolCalls.size) {
    for (const call of pendingToolCalls.values()) pendingBytes += toolCallBytes(call);
  }
  const progress = state.pendingTools ??= new Map<number, PendingToolState>();
  for (const delta of deltas) {
    if (!delta || !Number.isSafeInteger(delta.index) || delta.index < 0) {
      throw createRelayStreamError('OpenAI', 'received an invalid tool call index');
    }
    const { index, id, function: fn } = delta;
    if ((delta.type != null && delta.type !== 'function')
      || (fn != null && (typeof fn !== 'object' || Array.isArray(fn)))
      || (fn?.name != null && typeof fn.name !== 'string')) {
      throw createRelayStreamError('OpenAI', 'received invalid tool call metadata');
    }
    const prior = pendingToolCalls.get(index);
    const previous = progress.get(index);
    let call: ToolCall;
    if (prior && id == null && !fn?.name) {
      call = prior;
    } else {
      if (id != null && (typeof id !== 'string' || !id.trim()
        || (prior && prior.id !== id && !previous?.provisionalId))) {
        throw createRelayStreamError('OpenAI', 'received inconsistent tool call identity');
      }
      if (!prior && pendingToolCalls.size >= MAX_PENDING_TOOL_CALLS) {
        throw createRelayStreamError('OpenAI', `pending tool calls exceed the local ${MAX_PENDING_TOOL_CALLS}-call buffer limit`);
      }
      const nextId = id ?? prior?.id ?? `call_${index}`;
      const oldName = prior?.function.name ?? '';
      let name = oldName;
      if (fn?.name && !oldName.startsWith(fn.name)) {
        name = fn.name.startsWith(oldName) ? fn.name : oldName + fn.name;
      }
      if (nextId !== prior?.id) pendingBytes += Buffer.byteLength(nextId) - Buffer.byteLength(prior?.id ?? '');
      if (name !== oldName) pendingBytes += Buffer.byteLength(name) - Buffer.byteLength(oldName);
      call = { id: nextId, type: 'function', function: { name, arguments: prior?.function.arguments ?? '' } };
    }

    let args = call.function.arguments;
    let end = previous?.argumentEnd ?? args.charCodeAt(args.length - 1);
    const fragment: unknown = fn?.arguments;
    if (typeof fragment === 'string' && fragment.length) {
      // Deltas are append-only, even when a nested object repeats a prefix.
      // A surrogate pair split across frames occupies four UTF-8 bytes, not six.
      const first = fragment.charCodeAt(0);
      const joined = end >= 0xd800 && end <= 0xdbff && first >= 0xdc00 && first <= 0xdfff;
      pendingBytes += Buffer.byteLength(fragment) - (joined ? 2 : 0);
      args += fragment;
      end = fragment.charCodeAt(fragment.length - 1);
    } else if (fragment != null && typeof fragment !== 'string') {
      const snapshot = JSON.stringify(fragment);
      pendingBytes += Buffer.byteLength(snapshot) - Buffer.byteLength(args);
      args = snapshot;
      end = args.charCodeAt(args.length - 1);
    }
    if (pendingBytes > MAX_PENDING_TOOL_BYTES) {
      throw createRelayStreamError('OpenAI', `pending tool calls exceed the local ${MAX_PENDING_TOOL_BYTES}-byte buffer limit`);
    }
    // Commit only after all checks. The common argument-only path allocates
    // neither a new ToolCall nor any bookkeeping objects per fragment.
    state.pendingToolBytes = pendingBytes;
    call.function.arguments = args;
    if (call !== prior) pendingToolCalls.set(index, call);
    if (previous) {
      previous.argumentEnd = end;
      if (id != null) previous.provisionalId = false;
    } else {
      progress.set(index, { argumentEnd: end, provisionalId: !prior && id == null });
    }
  }
}

function toolCallBytes(call: ToolCall): number {
  return Buffer.byteLength(call.id, 'utf8') + Buffer.byteLength(call.function.name, 'utf8')
    + Buffer.byteLength(call.function.arguments, 'utf8');
}

function flushToolCalls(
  pending: Map<number, ToolCall>, callbacks: StreamCallbacks, state: OpenAIStreamState, token?: CancellationToken,
): void {
  const toolCalls = pending.size === 1 ? [...pending.values()]
    : [...pending.keys()].sort((a, b) => a - b).map(index => pending.get(index)!);
  validateToolCalls(toolCalls);
  pending.clear();
  state.pendingTools?.clear();
  state.pendingToolBytes = 0;
  state.responseParts += toolCalls.length;
  state.toolCalls = toolCalls.length;
  for (const toolCall of toolCalls) {
    if (token?.isCancellationRequested) throw new DOMException('Request cancelled', 'AbortError');
    callbacks.onToolCall(toolCall);
  }
}

function validateToolCalls(toolCalls: readonly ToolCall[]): void {
  if (toolCalls.length === 1) return validateToolCall(toolCalls[0]);
  if (toolCalls.length === 0) return;
  const ids = new Set<string>();
  for (const toolCall of toolCalls) {
    validateToolCall(toolCall);
    if (ids.has(toolCall.id)) throw createRelayStreamError('OpenAI', 'received duplicate tool call IDs');
    ids.add(toolCall.id);
  }
}

function validateToolCall(toolCall: ToolCall): void {
  if (typeof toolCall?.id !== 'string' || !toolCall.id.trim()
    || (toolCall.type != null && toolCall.type !== 'function')
    || typeof toolCall.function?.name !== 'string' || !toolCall.function.name.trim()) {
    throw createRelayStreamError('OpenAI', 'received an incomplete tool call');
  }
  if (typeof toolCall.function.arguments !== 'string') throw createRelayStreamError('OpenAI', 'received invalid tool call arguments');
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
