import type { RelayProtocol } from './types';

export class RelayRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly responseKind: 'json' | 'sse' | 'html' | 'text' | 'empty',
    readonly upstreamCode?: string,
    readonly upstreamType?: string,
    readonly requestId?: string,
  ) {
    super(message);
    this.name = 'RelayRequestError';
  }
}

/** A successful HTTP response that cannot be decoded; never retains response text or URL credentials. */
export class RelayResponseParseError extends Error {
  constructor(
    readonly status: number,
    readonly responseKind: RelayRequestError['responseKind'],
    readonly endpointPath?: string,
    readonly requestId?: string,
  ) {
    super('The Relay response could not be parsed as JSON.');
    this.name = 'RelayResponseParseError';
  }
}

export function createRelayResponseParseError(
  status: number,
  contentType: string,
  body: string,
  url: string,
  requestId?: string,
): RelayResponseParseError {
  let endpointPath: string | undefined;
  try {
    const path = new URL(url).pathname;
    // Only expose standard endpoint paths. Custom API prefixes can contain
    // tenant identifiers or credentials and are irrelevant to JSON decoding.
    if (path === '/models' || path === '/v1/models') endpointPath = path;
    else if (path.endsWith('/models')) endpointPath = '/…/models';
  } catch { /* The request may have used a URL shape with no safe endpoint. */ }
  return new RelayResponseParseError(status, classifyResponse(contentType, body), endpointPath, requestId);
}

type IncompleteStreamReason = 'missing-terminal-event' | 'empty-response' | 'missing-terminal-empty-response';
const CONTEXT_WINDOW_MESSAGE = "The request exceeds this model's context window. Start a new chat or reduce attached files and workspace context.";

export class RelayStreamError extends Error {
  constructor(
    message: string,
    readonly protocol: RelayProtocol,
    readonly upstreamCode?: string,
    readonly upstreamType?: string,
    readonly requestId?: string,
    readonly rateLimited = false,
    readonly reason?: IncompleteStreamReason,
  ) {
    super(message);
    this.name = 'RelayStreamError';
  }
}

export function createRelayRequestError(
  status: number,
  statusText: string,
  contentType: string,
  body: string,
  responseRequestId?: string,
): RelayRequestError {
  const responseKind = classifyResponse(contentType, body);
  const { message, code, type, requestId } = responseDetail(body, responseKind);
  const statusLabel = `HTTP ${status}${statusText ? ` ${statusText}` : ''}`;
  let description: string;
  if (message && isContextWindowError(message)) {
    description = CONTEXT_WINDOW_MESSAGE;
  } else if (status === 426) {
    description = `Relay request failed: ${statusLabel} - this endpoint is served over WebSocket, but the extension uses HTTP streaming. Use a relay group that exposes the Responses API over HTTP, or route this model to Chat Completions.`;
  } else if (responseKind === 'html') {
    const hint = status === 502
      ? ' The upstream connection failed. If this occurred at the end of a long conversation, start a new chat or reduce attached context.'
      : '';
    description = `Relay gateway returned ${statusLabel}.${hint}`;
  } else {
    description = `Relay request failed: ${statusLabel}${message ? ` - ${truncate(message, 300)}` : ''}`;
  }
  return new RelayRequestError(description, status, responseKind, code, type, requestId ?? stringField(responseRequestId));
}

export function createRelayStreamError(
  protocol: RelayStreamError['protocol'],
  upstreamError?: unknown,
): RelayStreamError {
  const { message, code, type, requestId } = typeof upstreamError === 'string'
    ? { message: upstreamError } : detailFromValue(upstreamError);
  const description = message && isContextWindowError(message) ? CONTEXT_WINDOW_MESSAGE
    : `Relay ${protocol} stream failed${message ? ` - ${truncate(message, 300)}` : ''}`;
  return new RelayStreamError(description, protocol, code, type, requestId, isRateLimited(code, type, message));
}

export function createIncompleteStreamError(
  protocol: RelayStreamError['protocol'],
  reason: IncompleteStreamReason,
): RelayStreamError {
  const message = reason === 'empty-response'
    ? `Relay ${protocol} stream completed without any text, reasoning, or tool calls.`
    : reason === 'missing-terminal-empty-response'
      ? `Relay ${protocol} stream ended without a response or terminal event.`
      : `Relay ${protocol} stream ended before its terminal event was received.`;
  return new RelayStreamError(message, protocol, undefined, undefined, undefined, false, reason);
}

function classifyResponse(
  contentType: string,
  body: string,
): RelayRequestError['responseKind'] {
  const normalizedType = contentType.toLowerCase();
  const trimmed = body.trimStart();
  if (!trimmed) return 'empty';
  if (normalizedType.includes('text/html') || /^<!doctype html\b|^<html\b/i.test(trimmed)) return 'html';
  if (normalizedType.includes('text/event-stream') || /^data:\s*/m.test(trimmed)) return 'sse';
  if (normalizedType.includes('json') || /^[{[]/.test(trimmed)) return 'json';
  return 'text';
}

interface ErrorDetail {
  message?: string;
  code?: string;
  type?: string;
  requestId?: string;
}

function responseDetail(body: string, kind: RelayRequestError['responseKind']): ErrorDetail {
  if (kind === 'json') return parseDetail(body);
  if (kind === 'text') return { message: body.trim() };
  if (kind !== 'sse') return {};
  // Keep metadata from the first data line, even if the message arrives later.
  let first: ErrorDetail | undefined;
  for (const line of body.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) continue;
    const detail = parseDetail(trimmed.slice('data:'.length).trim());
    first ??= detail;
    if (detail.message) {
      first.message = detail.message;
      break;
    }
  }
  return first ?? {};
}

function parseDetail(value: string): ErrorDetail {
  try { return detailFromValue(JSON.parse(value)); }
  catch { return {}; }
}

function detailFromValue(value: unknown): ErrorDetail {
  if (!value || typeof value !== 'object') return {};
  const payload = value as Record<string, unknown>;
  const error = payload.error && typeof payload.error === 'object'
    ? payload.error as Record<string, unknown>
    : payload;
  return {
    message: findMessage(payload),
    code: stringField(error.code),
    type: stringField(error.type),
    requestId: stringField(error.request_id) ?? stringField(payload.request_id),
  };
}

function stringField(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? truncate(value.trim(), 100) : undefined;
}

function findMessage(value: unknown, depth = 0): string | undefined {
  if (depth > 4 || !value || typeof value !== 'object') return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.message === 'string' && record.message.trim()) return record.message.trim();
  for (const key of ['error', 'response', 'detail']) {
    const nested = record[key];
    if (typeof nested === 'string' && nested.trim()) return nested.trim();
    const message = findMessage(nested, depth + 1);
    if (message) return message;
  }
  return undefined;
}

function isContextWindowError(message: string): boolean {
  return /context window|context length|maximum context|input exceeds.*context|too many tokens/i.test(message);
}

export function isRateLimited(...values: Array<string | undefined>): boolean {
  return /rate.?limit|quota|insufficient.?credit|billing|payment.?required/i.test(
    values.filter(Boolean).join(' '),
  );
}

function truncate(value: string, limit: number): string {
  return value.length <= limit ? value : `${value.slice(0, limit - 3)}...`;
}
