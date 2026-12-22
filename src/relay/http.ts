import type { CancellationToken } from 'vscode';
import type { RelayProtocol, ResponseDiagnosticsMetadata } from './types';
import { createRelayRequestError, createRelayResponseParseError, createRelayStreamError, RelayRequestError, RelayResponseParseError } from './errors';

export const MAX_ERROR_RESPONSE_BYTES = 64 * 1024;
export const MAX_COMPLETE_RESPONSE_BYTES = 10 * 1024 * 1024;
export const MAX_SSE_EVENT_BYTES = 1024 * 1024;

export class RelayTimeoutError extends Error {
  constructor(readonly phase: 'response' | 'stream', readonly timeoutMs: number) {
    super(`Relay ${phase} timed out after ${timeoutMs}ms.`);
    this.name = 'RelayTimeoutError';
  }
}

export interface AbortContext {
  readonly signal: AbortSignal;
  readonly abortSource: 'none' | 'vscode' | 'timeout';
  dispose(): void;
}

export interface FetchTransportDiagnostics {
  readonly responseReceived: boolean;
  readonly signalAborted: boolean;
  readonly abortSource: AbortContext['abortSource'];
  readonly tokenCancellationRequested: boolean;
}

export interface JsonResponse<T> {
  readonly value: T;
  readonly status: number;
  readonly contentType: string;
  readonly requestId?: string;
}

export interface RelayErrorResponse {
  readonly body: string;
  readonly error: RelayRequestError;
}

export interface SseReaderOptions {
  readonly protocol: RelayProtocol;
  readonly idleTimeoutMs: number;
  readonly token?: CancellationToken;
  readonly maxEventBytes?: number;
  readonly includeEventType?: boolean;
  /** Return true only when this protocol has received its terminal event. */
  readonly onEventData: (data: string, eventType?: string) => boolean;
}

export interface SafeResponseMetadata {
  readonly status: number;
  readonly responseType: string;
  readonly requestId?: string;
}

const SSE_DECODE_SLICE_BYTES = 64 * 1024;
const MAX_RESPONSE_TYPE_LENGTH = 200;
const MAX_REQUEST_ID_LENGTH = 100;

export function safeResponseMetadata(response: Response): SafeResponseMetadata {
  return {
    status: response.status,
    responseType: safeHeaderValue(response.headers.get('content-type'), MAX_RESPONSE_TYPE_LENGTH) ?? 'unknown',
    requestId: responseRequestId(response),
  };
}

export function responseDiagnosticsMetadata(response: Response): ResponseDiagnosticsMetadata {
  const safe = (name: string, maximumLength = 100): string | undefined =>
    safeHeaderValue(response.headers.get(name), maximumLength);
  // Number(null) is 0, so only parse when the header actually exists;
  // relays that omit `openai-processing-ms` must not report a fake 0.
  const rawProcessingMs = response.headers.get('openai-processing-ms');
  const processing = rawProcessingMs === null ? NaN : Number(rawProcessingMs);
  return {
    requestId: responseRequestId(response),
    clientRequestId: safe('x-client-request-id'),
    processingMs: Number.isFinite(processing) && processing >= 0 ? processing : undefined,
    rateLimitLimitRequests: safe('x-ratelimit-limit-requests'),
    rateLimitRemainingRequests: safe('x-ratelimit-remaining-requests'),
    rateLimitResetRequests: safe('x-ratelimit-reset-requests'),
    rateLimitLimitTokens: safe('x-ratelimit-limit-tokens'),
    rateLimitRemainingTokens: safe('x-ratelimit-remaining-tokens'),
    rateLimitResetTokens: safe('x-ratelimit-reset-tokens'),
    retryAfter: safe('retry-after'),
  };
}

function responseRequestId(response: Response): string | undefined {
  return safeHeaderValue(response.headers.get('request-id'), MAX_REQUEST_ID_LENGTH)
    ?? safeHeaderValue(response.headers.get('x-request-id'), MAX_REQUEST_ID_LENGTH);
}

function safeHeaderValue(value: string | null, maximumLength: number): string | undefined {
  if (!value) return undefined;
  const printable = value.replace(/[\u0000-\u001f\u007f-\u009f]/gu, '').trim();
  if (!printable) return undefined;
  return printable.length <= maximumLength ? printable : `${printable.slice(0, maximumLength - 3)}...`;
}

/**
 * Shared bounded UTF-8 transport. Protocol handlers retain their own terminal
 * and error semantics; EOF itself never dispatches an unfinished SSE event.
 */
export async function readSseStream(response: Response, options: SseReaderOptions): Promise<boolean> {
  if (!response.body) throw new Error('Relay returned an empty response body.');
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const parser = new SseDataParser(options);
  const idle = createIdleReader(reader, options.idleTimeoutMs, options.token);
  try {
    while (true) {
      const { value, done } = await idle.read();
      // An already queued chunk can win the read race in the same turn as cancellation.
      if (options.token?.isCancellationRequested) throw cancellationError();
      if (done) return parser.consume(decoder.decode());
      for (let offset = 0; offset < value.byteLength; offset += SSE_DECODE_SLICE_BYTES) {
        const slice = value.subarray(offset, Math.min(offset + SSE_DECODE_SLICE_BYTES, value.byteLength));
        if (parser.consume(decoder.decode(slice, { stream: true }))) return true;
      }
    }
  } finally {
    idle.dispose();
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

/**
 * WHATWG SSE parsing: CRLF/CR/LF lines, blank-line dispatch and data folding.
 * https://html.spec.whatwg.org/multipage/server-sent-events.html#event-stream-interpretation
 */
class SseDataParser {
  private partialLine = '';
  private data: string | undefined;
  private eventType: string | undefined;
  private eventBytes = 0;
  private skipLineFeed = false;
  private readonly maxEventBytes: number;

  constructor(private readonly options: SseReaderOptions) {
    this.maxEventBytes = options.maxEventBytes ?? MAX_SSE_EVENT_BYTES;
  }

  consume(decoded: string): boolean {
    if (!decoded.length) return false;
    let start = 0;
    if (this.skipLineFeed && decoded.charCodeAt(0) === 10) {
      if (this.eventBytes) this.reserve(1);
      start = 1;
    }
    this.skipLineFeed = decoded.endsWith('\r');

    // Advance each search independently so mixed CR/LF streams stay linear.
    let cr = decoded.indexOf('\r', start);
    let lf = decoded.indexOf('\n', start);
    while (cr >= 0 || lf >= 0) {
      const end = cr >= 0 && (lf < 0 || cr < lf) ? cr : lf;
      const endingBytes = end === cr && lf === cr + 1 ? 2 : 1;
      if (end === start && !this.partialLine) {
        if (this.dispatch()) return true;
      } else {
        const part = decoded.slice(start, end);
        this.reserve(Buffer.byteLength(part) + endingBytes);
        this.field(this.partialLine + part);
        this.partialLine = '';
      }
      start = end + endingBytes;
      if (cr === end) cr = decoded.indexOf('\r', start);
      if (lf === start - 1) lf = decoded.indexOf('\n', start);
    }
    if (start < decoded.length) {
      const tail = decoded.slice(start);
      this.reserve(Buffer.byteLength(tail));
      this.partialLine += tail;
    }
    return false;
  }

  private reserve(bytes: number): void {
    this.eventBytes += bytes;
    if (this.eventBytes > this.maxEventBytes) {
      throw createRelayStreamError(this.options.protocol, `SSE event exceeds ${this.maxEventBytes} bytes`);
    }
  }

  private field(line: string): void {
    if (line.startsWith('data:') || line === 'data') {
      const value = line.slice(line[5] === ' ' ? 6 : 5);
      this.data = this.data === undefined ? value : this.data + '\n' + value;
    } else if (this.options.includeEventType && (line.startsWith('event:') || line === 'event')) {
      this.eventType = line.slice(line[6] === ' ' ? 7 : 6);
    }
  }

  private dispatch(): boolean {
    const { data, eventType } = this;
    this.eventBytes = 0;
    this.eventType = undefined;
    this.data = undefined;
    if (data === undefined) return false;
    const terminal = eventType === undefined ? this.options.onEventData(data) : this.options.onEventData(data, eventType);
    if (this.options.token?.isCancellationRequested) throw cancellationError();
    return terminal;
  }
}

export async function throwIfNotOk(
  response: Response,
  idleTimeoutMs = 60_000,
  token?: CancellationToken,
  maxBodyBytes = MAX_ERROR_RESPONSE_BYTES,
): Promise<void> {
  if (response.ok) return;

  throw (await readRelayErrorResponse(response, idleTimeoutMs, token, maxBodyBytes)).error;
}

export async function readRelayErrorResponse(
  response: Response,
  idleTimeoutMs = 60_000,
  token?: CancellationToken,
  maxBodyBytes = MAX_ERROR_RESPONSE_BYTES,
): Promise<RelayErrorResponse> {
  let body = '';
  try {
    body = await readBodyText(response, maxBodyBytes, reader => createIdleReader(reader, idleTimeoutMs, token), 'excerpt');
  } catch (error) {
    if (isCancellationOrTimeout(error)) throw error;
  }
  return {
    body,
    error: createRelayRequestError(
      response.status,
      response.statusText,
      response.headers.get('content-type') ?? '',
      body,
      responseRequestId(response),
    ),
  };
}

export function createAbortContext(token?: CancellationToken, timeoutMs?: number): AbortContext {
  const controller = new AbortController();
  let abortSource: AbortContext['abortSource'] = 'none';
  if (token?.isCancellationRequested) {
    abortSource = 'vscode';
    controller.abort();
  }
  const cancellation = typeof token?.onCancellationRequested === 'function'
    ? token.onCancellationRequested(() => {
      if (!controller.signal.aborted) abortSource = 'vscode';
      controller.abort();
    })
    : undefined;
  const timeout = timeoutMs === undefined ? undefined : setTimeout(() => {
    if (controller.signal.aborted) return;
    abortSource = 'timeout';
    controller.abort(new RelayTimeoutError('response', timeoutMs));
  }, timeoutMs);
  return {
    signal: controller.signal,
    get abortSource() { return abortSource; },
    dispose: () => {
      cancellation?.dispose();
      if (timeout) clearTimeout(timeout);
    },
  };
}

export async function fetchWithResponseTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  token?: CancellationToken,
  onSettled?: (diagnostics: FetchTransportDiagnostics) => void,
): Promise<Response> {
  const context = createAbortContext(token, timeoutMs);
  let responseReceived = false;
  try {
    // Relay requests may contain API keys and connection-scoped headers.
    // Refuse redirects instead of risking forwarding them to another origin.
    const response = await fetch(url, { ...init, redirect: 'error', signal: context.signal });
    responseReceived = true;
    return response;
  } catch (error) {
    if (context.signal.reason instanceof RelayTimeoutError) throw context.signal.reason;
    throw error;
  } finally {
    onSettled?.({
      responseReceived,
      signalAborted: context.signal.aborted,
      abortSource: context.abortSource,
      tokenCancellationRequested: token?.isCancellationRequested ?? false,
    });
    context.dispose();
  }
}

export async function fetchJsonWithRetry<T>(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  token?: CancellationToken,
  maxBodyBytes = MAX_COMPLETE_RESPONSE_BYTES,
): Promise<JsonResponse<T>> {
  const method = (init.method ?? 'GET').toUpperCase();
  if (method !== 'GET') {
    throw new Error(`fetchJsonWithRetry only supports GET requests, received ${method}.`);
  }
  try {
    return await fetchJsonOnce<T>(url, init, timeoutMs, token, maxBodyBytes);
  } catch (error) {
    if (token?.isCancellationRequested || !isRetryableGetError(error)) throw error;
    return fetchJsonOnce<T>(url, init, timeoutMs, token, maxBodyBytes);
  }
}

async function fetchJsonOnce<T>(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  token: CancellationToken | undefined,
  maxBodyBytes: number,
): Promise<JsonResponse<T>> {
  const context = createAbortContext(token, timeoutMs);
  try {
    const response = await fetch(url, { ...init, redirect: 'error', signal: context.signal });
    if (!response.ok) {
      const excerpt = await readBodyText(response, Math.min(maxBodyBytes, MAX_ERROR_RESPONSE_BYTES),
        reader => createAbortReader(reader, context.signal), 'excerpt');
      throw createRelayRequestError(
        response.status,
        response.statusText,
        response.headers.get('content-type') ?? '',
        excerpt,
        responseRequestId(response),
      );
    }
    const body = await readResponseTextWithSignal(response, context.signal, maxBodyBytes);
    const metadata = safeResponseMetadata(response);
    let value: T;
    try {
      value = JSON.parse(body) as T;
    } catch {
      throw createRelayResponseParseError(response.status, metadata.responseType, body, url, metadata.requestId);
    }
    return {
      value,
      status: response.status,
      contentType: metadata.responseType,
      requestId: metadata.requestId,
    };
  } catch (error) {
    if (context.signal.reason instanceof RelayTimeoutError) throw context.signal.reason;
    throw error;
  } finally {
    context.dispose();
  }
}

export function readResponseTextWithSignal(response: Response, signal: AbortSignal, maxBodyBytes: number): Promise<string> {
  return readBodyText(response, maxBodyBytes, reader => createAbortReader(reader, signal));
}

/** Only diagnostic excerpts may end inside a UTF-8 sequence or omit trailing bytes. */
async function readBodyText(
  response: Response,
  maxBodyBytes: number,
  createReader: (reader: ReadableStreamDefaultReader<Uint8Array>) => IdleReader,
  mode: 'complete' | 'excerpt' = 'complete',
): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const guarded = createReader(reader);
  const decoder = new TextDecoder('utf-8', { fatal: mode === 'complete' });
  let result = '';
  let remaining = maxBodyBytes;
  try {
    while (mode === 'complete' || remaining > 0) {
      const { value, done } = await guarded.read();
      if (done) break;
      if (value.byteLength > remaining) {
        if (mode === 'complete') throw new Error(`Relay response body exceeds ${maxBodyBytes} bytes.`);
        return result + decoder.decode(value.subarray(0, remaining));
      }
      remaining -= value.byteLength;
      result += decoder.decode(value, { stream: true });
    }
    return result + decoder.decode();
  } finally {
    guarded.dispose();
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

function createAbortReader(reader: ReadableStreamDefaultReader<Uint8Array>, signal: AbortSignal): IdleReader {
  return { read: () => readWithAbortSignal(reader, signal), dispose() {} };
}

async function readWithAbortSignal<T>(
  reader: ReadableStreamDefaultReader<T>,
  signal: AbortSignal,
): Promise<ReadableStreamReadResult<T>> {
  if (signal.aborted) throw signal.reason ?? cancellationError();
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      reader.read(),
      new Promise<never>((_, reject) => {
        // AbortSignal.reason is arbitrary by design; callers receive it unchanged.
        // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
        onAbort = () => reject(signal.reason ?? cancellationError());
        signal.addEventListener('abort', onAbort, { once: true });
      }),
    ]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

export interface IdleReader {
  read(): Promise<ReadableStreamReadResult<Uint8Array>>;
  dispose(): void;
}

/**
 * Bounds the wait for each chunk using one timer and one cancellation listener
 * for the whole stream. Cancelling a reader settles its pending read at once,
 * so neither a race nor an extra promise is needed per chunk.
 */
export function createIdleReader(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  timeoutMs: number,
  token?: CancellationToken,
): IdleReader {
  let failure: Error | undefined;
  let timer: NodeJS.Timeout | undefined;
  const fail = (error: Error): void => {
    failure ??= error;
    void reader.cancel().catch(() => undefined);
  };
  // fail() runs in callbacks, including while a read is pending.
  const throwFailure = (): void => { if (failure) throw failure; };
  const cancellation = token?.onCancellationRequested?.(() => fail(cancellationError()));
  return {
    async read() {
      if (token?.isCancellationRequested && !failure) fail(cancellationError());
      throwFailure();
      if (timer) timer.refresh();
      else timer = setTimeout(() => fail(new RelayTimeoutError('stream', timeoutMs)), timeoutMs);
      try {
        const result = await reader.read();
        throwFailure();
        return result;
      } catch (error) {
        throwFailure();
        throw error;
      }
    },
    dispose() {
      clearTimeout(timer);
      cancellation?.dispose();
    },
  };
}

function cancellationError(): Error {
  const error = new Error('Operation cancelled.');
  error.name = 'CancellationError';
  return error;
}

export function readResponseText(
  response: Response,
  idleTimeoutMs: number,
  token?: CancellationToken,
  maxBodyBytes = MAX_COMPLETE_RESPONSE_BYTES,
): Promise<string> {
  return readBodyText(response, maxBodyBytes, reader => createIdleReader(reader, idleTimeoutMs, token));
}

function isCancellationOrTimeout(error: unknown): boolean {
  return error instanceof RelayTimeoutError ||
    (error instanceof Error && (error.name === 'CancellationError' || error.name === 'AbortError'));
}

function isRetryableGetError(error: unknown): boolean {
  return !(error instanceof RelayResponseParseError) &&
    !(error instanceof Error && error.name === 'AbortError') &&
    !(error instanceof RelayRequestError && error.status >= 400 && error.status < 500);
}
