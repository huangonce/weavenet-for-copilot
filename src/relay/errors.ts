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
  const upstreamMessage = extractUpstreamMessage(body, responseKind);
  const detail = extractUpstreamDetail(body, responseKind);
  const requestId = detail.requestId ?? stringField(responseRequestId);

  if (upstreamMessage && isContextWindowError(upstreamMessage)) {
    return new RelayRequestError(
      "The request exceeds this model's context window. Start a new chat or reduce attached files and workspace context.",
      status,
      responseKind,
      detail.code,
      detail.type,
      requestId,
    );
  }

  const statusLabel = `HTTP ${status}${statusText ? ` ${statusText}` : ''}`;
  if (status === 426) {
    return new RelayRequestError(
      `Relay request failed: ${statusLabel} - this endpoint is served over WebSocket, but the extension uses HTTP streaming. Use a relay group that exposes the Responses API over HTTP, or route this model to Chat Completions.`,
      status,
      responseKind,
      detail.code,
      detail.type,
      requestId,
    );
  }
  if (responseKind === 'html') {
    const hint = status === 502
      ? ' The upstream connection failed. If this occurred at the end of a long conversation, start a new chat or reduce attached context.'
      : '';
    return new RelayRequestError(`Relay gateway returned ${statusLabel}.${hint}`, status, responseKind, detail.code, detail.type, requestId);
  }

  const suffix = upstreamMessage ? ` - ${truncate(upstreamMessage, 300)}` : '';
  return new RelayRequestError(`Relay request failed: ${statusLabel}${suffix}`, status, responseKind, detail.code, detail.type, requestId);
}

export function createRelayStreamError(
  protocol: RelayStreamError['protocol'],
  upstreamError?: unknown,
): RelayStreamError {
  const detail = detailFromValue(upstreamError);
  const upstreamMessage = typeof upstreamError === 'string'
    ? upstreamError
    : findMessage(upstreamError);
  const rateLimited = isRateLimited(detail.code, detail.type, upstreamMessage);
  if (upstreamMessage && isContextWindowError(upstreamMessage)) {
    return new RelayStreamError(
      "The request exceeds this model's context window. Start a new chat or reduce attached files and workspace context.",
      protocol,
      detail.code,
      detail.type,
      detail.requestId,
      rateLimited,
    );
  }

  const messageDetail = upstreamMessage ? ` - ${truncate(upstreamMessage, 300)}` : '';
  return new RelayStreamError(
    `Relay ${protocol} stream failed${messageDetail}`,
    protocol,
    detail.code,
    detail.type,
    detail.requestId,
    rateLimited,
  );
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

function extractUpstreamMessage(
  body: string,
  responseKind: RelayRequestError['responseKind'],
): string | undefined {
  if (responseKind === 'json') {
    return messageFromJson(body);
  }
  if (responseKind === 'sse') {
    for (const line of body.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('data:')) continue;
      const message = messageFromJson(trimmed.slice('data:'.length).trim());
      if (message) return message;
    }
  }
  if (responseKind === 'text') {
    return body.trim() || undefined;
  }
  return undefined;
}

function messageFromJson(value: string): string | undefined {
  try {
    const parsed = JSON.parse(value) as unknown;
    return findMessage(parsed);
  } catch {
    return undefined;
  }
}

function extractUpstreamDetail(
  body: string,
  responseKind: RelayRequestError['responseKind'],
): { code?: string; type?: string; requestId?: string } {
  if (responseKind !== 'json' && responseKind !== 'sse') return {};
  const value = responseKind === 'sse'
    ? body.split(/\r?\n/).find((line) => line.trim().startsWith('data:'))?.trim().slice('data:'.length).trim()
    : body;
  if (!value) return {};
  try {
    return detailFromValue(JSON.parse(value));
  } catch {
    return {};
  }
}

function detailFromValue(value: unknown): { code?: string; type?: string; requestId?: string } {
  if (!value || typeof value !== 'object') return {};
  const payload = value as Record<string, unknown>;
  const error = payload.error && typeof payload.error === 'object'
    ? payload.error as Record<string, unknown>
    : payload;
  return {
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
