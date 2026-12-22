import { afterEach, describe, expect, it, vi } from 'vitest';
import type * as vscode from 'vscode';
import { RelayResponseParseError } from '../../src/relay/errors';
import { describeConnectionTestError } from '../../src/copilot/connection';
import { formatLogError } from '../../src/copilot/requestDiagnostics';
import { fetchJsonWithRetry, fetchWithResponseTimeout, readRelayErrorResponse, readResponseText, readSseStream, createIdleReader, throwIfNotOk } from '../../src/relay/http';

afterEach(() => vi.restoreAllMocks());

function controlledCancellationToken(): { token: vscode.CancellationToken; cancel(): void } {
  let cancellationRequested = false;
  let notifyCancellation: (() => void) | undefined;
  const token: vscode.CancellationToken = {
    get isCancellationRequested() { return cancellationRequested; },
    onCancellationRequested: (listener, thisArgs, disposables) => {
      const disposable = { dispose: () => { notifyCancellation = undefined; } };
      notifyCancellation = () => listener.call(thisArgs, undefined);
      disposables?.push(disposable);
      return disposable;
    },
  };
  return {
    token,
    cancel: () => {
      cancellationRequested = true;
      notifyCancellation?.();
    },
  };
}

describe('shared SSE reader', () => {
  it('rejects malformed UTF-8 before an SSE tool payload can be dispatched', async () => {
    const onEventData = vi.fn(() => false);
    const body = Buffer.concat([Buffer.from('data: {"name":"read'), Buffer.of(0xff), Buffer.from('"}\n\n')]);
    await expect(readSseStream(new Response(body), {
      protocol: 'OpenAI', idleTimeoutMs: 1_000, onEventData,
    })).rejects.toThrow(/utf-8/i);
    expect(onEventData).not.toHaveBeenCalled();
  });

  it('rejects an incomplete UTF-8 sequence at the end of a full response', async () => {
    const response = new Response(Uint8Array.of(0xf0, 0x9f));
    await expect(readResponseText(response, 1_000)).rejects.toThrow(/utf-8/i);
    expect(response.body?.locked).toBe(false);
  });

  it('limits a diagnostic excerpt at a byte boundary without losing the HTTP status', async () => {
    const response = new Response('abc汉 ignored', { status: 403 });
    const { body, error } = await readRelayErrorResponse(response, 1_000, undefined, 4);
    expect(error.status).toBe(403);
    expect(body).toBe('abc\uFFFD');
    expect(response.body?.locked).toBe(false);
  });

  function chunksResponse(value: string, bytewise = false): Response {
    const bytes = new TextEncoder().encode(value);
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        if (bytewise) for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
        else controller.enqueue(bytes);
        controller.close();
      },
    }));
  }

  it.each(['\n', '\r\n', '\r'])('folds data fields and decodes UTF-8 with %j line endings across byte boundaries', async (newline) => {
    const response = chunksResponse([
      '\uFEFF: heartbeat',
      'event: message',
      'id: ignored',
      'data:  汉🙂',
      'data: second',
      'data',
      '',
      '',
    ].join(newline), true);
    const onEventData = vi.fn(() => false);

    await expect(readSseStream(response, { protocol: 'OpenAI', idleTimeoutMs: 1_000, onEventData })).resolves.toBe(false);

    expect(onEventData).toHaveBeenCalledExactlyOnceWith(' 汉🙂\nsecond\n');
    expect(response.body?.locked).toBe(false);
  });

  it('treats split CRLF as one line ending and supports mixed newline styles', async () => {
    const onEventData = vi.fn(() => false);
    await readSseStream(chunksResponse('data: first\r\ndata: second\rdata: third\n\r\n', true), {
      protocol: 'Claude', idleTimeoutMs: 1_000, onEventData,
    });
    expect(onEventData).toHaveBeenCalledExactlyOnceWith('first\nsecond\nthird');
  });

  it.each([true, false])('resets data and event fields across mixed boundaries, bytewise=%s', async bytewise => {
    const response = chunksResponse('event: stale\r\n\r\nevent: one\nevent:  two\rdata: x\r\ndata\ndata: z\n\ndata:\r\rdata: last\n\n', bytewise);
    const onEventData = vi.fn(() => false);
    await readSseStream(response, { protocol: 'Responses', idleTimeoutMs: 1_000, includeEventType: true, onEventData });
    expect(onEventData.mock.calls).toEqual([['x\n\nz', ' two'], [''], ['last']]);
  });

  it.each(['\n', '\r', '\r\n'])('counts each byte before the blank line for %j, including split CRLF', async newline => {
    const fields = [': comment', 'event: message', 'data: 汉🙂', ''].join(newline);
    const maxEventBytes = Buffer.byteLength(fields);
    const onEventData = vi.fn(() => false);
    const options = { protocol: 'OpenAI' as const, idleTimeoutMs: 1_000, maxEventBytes, onEventData };
    for (const bytewise of [false, true]) {
      await readSseStream(chunksResponse(fields + newline, bytewise), options);
      await expect(readSseStream(chunksResponse(fields + newline, bytewise), { ...options, maxEventBytes: maxEventBytes - 1 }))
        .rejects.toThrow('SSE event exceeds');
    }
    expect(onEventData.mock.calls).toEqual([['汉🙂'], ['汉🙂']]);
  });

  it('preserves a split UTF-8 character at the internal 64 KiB decode boundary', async () => {
    const value = 'x'.repeat(64 * 1024 - 7) + '🙂';
    const onEventData = vi.fn(() => false);
    await readSseStream(chunksResponse(`data: ${value}\r\n\r\n`), {
      protocol: 'OpenAI', idleTimeoutMs: 1_000, onEventData,
    });
    expect(onEventData).toHaveBeenCalledExactlyOnceWith(value);
  });

  it('rejects truncated UTF-8 in an unfinished SSE line at EOF', async () => {
    const onEventData = vi.fn(() => false);
    const body = Buffer.concat([Buffer.from('data: partial'), Buffer.of(0xf0, 0x9f)]);
    await expect(readSseStream(new Response(body), {
      protocol: 'Responses', idleTimeoutMs: 1_000, onEventData,
    })).rejects.toThrow(/utf-8/i);
    expect(onEventData).not.toHaveBeenCalled();
  });

  it.each(['', '\n', '\r', '\r\n'])('discards the pending event at EOF after %j', async (ending) => {
    const onEventData = vi.fn(() => false);
    await expect(readSseStream(chunksResponse(`data: incomplete${ending}`, true), {
      protocol: 'Responses', idleTimeoutMs: 1_000, onEventData,
    })).resolves.toBe(false);
    expect(onEventData).not.toHaveBeenCalled();
  });

  it('dispatches an empty data field but ignores comments and unrelated fields', async () => {
    const onEventData = vi.fn(() => false);
    await readSseStream(chunksResponse(': heartbeat\nunknown: ignored\n\ndata\n\n'), {
      protocol: 'OpenAI', idleTimeoutMs: 1_000, onEventData,
    });
    expect(onEventData).toHaveBeenCalledExactlyOnceWith('');
  });

  it('stops at the protocol terminal event and releases an open reader', async () => {
    const cancel = vi.fn();
    const response = new Response(new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new TextEncoder().encode('data: terminal\n\ndata: ignored\n\n')); },
      cancel,
    }));
    const onEventData = vi.fn(() => true);

    await expect(readSseStream(response, { protocol: 'Responses', idleTimeoutMs: 1_000, onEventData })).resolves.toBe(true);

    expect(onEventData).toHaveBeenCalledExactlyOnceWith('terminal');
    expect(cancel).toHaveBeenCalledOnce();
    expect(response.body?.locked).toBe(false);
  });

  it('bounds a whole event assembled from individually small data lines', async () => {
    const onEventData = vi.fn(() => false);
    await expect(readSseStream(chunksResponse('data: aa\ndata: bb\ndata: cc\n\n', true), {
      protocol: 'Claude', idleTimeoutMs: 1_000, maxEventBytes: 20, onEventData,
    })).rejects.toThrow('SSE event exceeds 20 bytes');
    expect(onEventData).not.toHaveBeenCalled();
  });

  it('counts UTF-8 bytes and bounds an unterminated line', async () => {
    await expect(readSseStream(chunksResponse('data: 汉汉', true), {
      protocol: 'OpenAI', idleTimeoutMs: 1_000, maxEventBytes: 11, onEventData: () => false,
    })).rejects.toThrow('SSE event exceeds 11 bytes');
  });

  it('resets the event budget between many events in one large network chunk', async () => {
    const onEventData = vi.fn(() => false);
    await readSseStream(chunksResponse('data: ok\n\n'.repeat(10_000)), {
      protocol: 'OpenAI', idleTimeoutMs: 1_000, maxEventBytes: 16, onEventData,
    });
    expect(onEventData).toHaveBeenCalledTimes(10_000);
  });

  it('propagates protocol errors and releases the reader', async () => {
    const response = chunksResponse('data: invalid\n\n');
    const failure = new Error('protocol error');
    await expect(readSseStream(response, {
      protocol: 'Responses', idleTimeoutMs: 1_000, onEventData: () => { throw failure; },
    })).rejects.toBe(failure);
    expect(response.body?.locked).toBe(false);
  });

  it('cancels an idle reader and releases its lock after timeout', async () => {
    const cancel = vi.fn();
    const response = new Response(new ReadableStream<Uint8Array>({ cancel }));
    await expect(readSseStream(response, {
      protocol: 'Claude', idleTimeoutMs: 5, onEventData: () => false,
    })).rejects.toMatchObject({ name: 'RelayTimeoutError', phase: 'stream' });
    expect(cancel).toHaveBeenCalledOnce();
    expect(response.body?.locked).toBe(false);
  });

  it('honors cancellation while waiting for the next event', async () => {
    const cancellation = controlledCancellationToken();
    const cancel = vi.fn();
    const response = new Response(new ReadableStream<Uint8Array>({ cancel }));
    const pending = readSseStream(response, {
      protocol: 'OpenAI', idleTimeoutMs: 1_000, token: cancellation.token, onEventData: () => false,
    });
    cancellation.cancel();
    await expect(pending).rejects.toMatchObject({ name: 'CancellationError' });
    expect(cancel).toHaveBeenCalledOnce();
    expect(response.body?.locked).toBe(false);
  });

  it('stops dispatching the current chunk when an event callback cancels the request', async () => {
    const cancellation = controlledCancellationToken();
    const response = chunksResponse('data: first\n\ndata: terminal\n\n');
    const onEventData = vi.fn((data: string) => {
      cancellation.cancel();
      return data === 'terminal';
    });
    await expect(readSseStream(response, {
      protocol: 'Responses', idleTimeoutMs: 1_000, token: cancellation.token, onEventData,
    })).rejects.toMatchObject({ name: 'CancellationError' });
    expect(onEventData).toHaveBeenCalledExactlyOnceWith('first');
    expect(response.body?.locked).toBe(false);
  });

  it('shares one cancellation listener across chunks and renews the idle deadline per chunk', async () => {
    const dispose = vi.fn();
    const onCancellationRequested = vi.fn(() => ({ dispose }));
    const token = { isCancellationRequested: false, onCancellationRequested } as unknown as vscode.CancellationToken;
    let sent = 0;
    const response = new Response(new ReadableStream<Uint8Array>({
      async pull(controller) {
        await new Promise(resolve => { setTimeout(resolve, 30); });
        if (sent++ < 6) controller.enqueue(new TextEncoder().encode('data: ok\n\n'));
        else controller.close();
      },
    }, { highWaterMark: 0 }));
    const onEventData = vi.fn(() => false);
    // The whole stream outlasts the idle limit, while each gap stays below it.
    await readSseStream(response, { protocol: 'OpenAI', idleTimeoutMs: 120, token, onEventData });
    expect(onEventData).toHaveBeenCalledTimes(6);
    expect(onCancellationRequested).toHaveBeenCalledOnce();
    expect(dispose).toHaveBeenCalledOnce();
  });

  it('discards an already queued chunk when cancellation wins before dispatch', async () => {
    const cancellation = controlledCancellationToken();
    const response = chunksResponse('data: queued\n\n');
    const onEventData = vi.fn(() => true);
    const pending = readSseStream(response, {
      protocol: 'OpenAI', idleTimeoutMs: 1_000, token: cancellation.token, onEventData,
    });
    cancellation.cancel();
    await expect(pending).rejects.toMatchObject({ name: 'CancellationError' });
    expect(onEventData).not.toHaveBeenCalled();
    expect(response.body?.locked).toBe(false);
  });
});

describe('relay HTTP safety', () => {
  it('retains a 401 without retrying when its error excerpt is oversized or contains invalid UTF-8', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response(Uint8Array.of(0xff, 0xff, 0xff), { status: 401 }));
    await expect(fetchJsonWithRetry('https://example.test/models', {}, 100, undefined, 2))
      .rejects.toMatchObject({ status: 401 });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('refuses redirects for authenticated Relay requests', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}'));

    await fetchWithResponseTimeout('https://example.test/models', {
      headers: { Authorization: 'Bearer secret' },
    }, 100);

    expect(fetchMock).toHaveBeenCalledWith('https://example.test/models', expect.objectContaining({ redirect: 'error' }));
  });

  it('reports successful fetch transport state without exposing request details', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}'));
    const onSettled = vi.fn();

    await fetchWithResponseTimeout('https://example.test/models', {}, 100, undefined, onSettled);

    expect(onSettled).toHaveBeenCalledWith({
      responseReceived: true,
      signalAborted: false,
      abortSource: 'none',
      tokenCancellationRequested: false,
    });
  });

  it('reports VS Code cancellation as the fetch abort source', async () => {
    const cancellation = controlledCancellationToken();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => new Promise((_, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
    }));
    const onSettled = vi.fn();
    const pending = fetchWithResponseTimeout('https://example.test', {}, 1_000, cancellation.token, onSettled);

    cancellation.cancel();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(onSettled).toHaveBeenCalledWith({
      responseReceived: false,
      signalAborted: true,
      abortSource: 'vscode',
      tokenCancellationRequested: true,
    });
  });

  it('reports timeout as the fetch abort source', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => new Promise((_, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
    }));
    const onSettled = vi.fn();

    await expect(fetchWithResponseTimeout('https://example.test', {}, 5, undefined, onSettled))
      .rejects.toMatchObject({ name: 'RelayTimeoutError' });
    expect(onSettled).toHaveBeenCalledWith({
      responseReceived: false,
      signalAborted: true,
      abortSource: 'timeout',
      tokenCancellationRequested: false,
    });
  });

  it('rejects non-GET retry requests before sending them', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    await expect(fetchJsonWithRetry('https://example.test', { method: 'POST' }, 100)).rejects.toThrow('only supports GET');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('keeps the request timeout active while reading a JSON body', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(
      new ReadableStream<Uint8Array>({ start() {} }),
      { headers: { 'content-type': 'application/json' } },
    ));
    await expect(fetchJsonWithRetry('https://example.test/models', {}, 5)).rejects.toMatchObject({
      name: 'RelayTimeoutError',
      phase: 'response',
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does not retry a client error response', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(
      JSON.stringify({ error: { message: 'invalid key' } }),
      { status: 401, headers: { 'content-type': 'application/json' } },
    ));
    await expect(fetchJsonWithRetry('https://example.test/models', {}, 100)).rejects.toMatchObject({ status: 401 });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('rejects a JSON response body that exceeds its configured limit', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('{"data":[]}'));
    await expect(fetchJsonWithRetry('https://example.test/models', {}, 100, undefined, 4)).rejects.toThrow('exceeds 4 bytes');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('retries one server error and returns the second JSON response', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('unavailable', { status: 503 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: [] }), {
        headers: { 'content-type': 'application/json' },
      }));
    await expect(fetchJsonWithRetry('https://example.test/models', {}, 100)).resolves.toMatchObject({ value: { data: [] } });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('returns safe HTTP response metadata for a successful model request', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ data: [] }), {
      headers: { 'content-type': 'application/json', 'x-request-id': 'req_models' },
    }));
    await expect(fetchJsonWithRetry('https://example.test/models', {}, 100)).resolves.toEqual({
      value: { data: [] },
      status: 200,
      contentType: 'application/json',
      requestId: 'req_models',
    });
  });

  it.each([
    ['html', '<!doctype html><html>private-response-token</html>', 'text/html'],
    ['json', '{"private-response-token":', 'application/json'],
    ['empty', '  ', 'application/json'],
    ['text', 'private-response-token', 'text/plain'],
  ])('preserves safe metadata for successful %s responses without retrying JSON parse failures', async (responseKind, body, contentType) => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(body, {
      headers: { 'content-type': contentType, 'x-request-id': 'req_directory' },
    }));
    const failure = await fetchJsonWithRetry('https://private-user:private-password@private-host.example/private-path-secret/models?key=private-query-secret', {}, 100)
      .then(() => undefined, (error: unknown) => error);

    expect(failure).toBeInstanceOf(RelayResponseParseError);
    expect(failure).toMatchObject({ status: 200, responseKind, requestId: 'req_directory', endpointPath: '/…/models' });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(failure).not.toHaveProperty('cause');
    const rendered = [String(failure), JSON.stringify(failure), formatLogError(failure), JSON.stringify(describeConnectionTestError(failure))].join('\n');
    expect(rendered).not.toMatch(/private-response-token|private-user|private-password|private-host|private-path-secret|private-query-secret/);
    expect(formatLogError(failure)).toContain(`status=200, responseKind=${responseKind}, endpoint=/…/models, requestId=req_directory`);
    expect(describeConnectionTestError(failure)).toMatchObject({ category: 'invalidResponse', status: 200, responseType: responseKind });
  });

  it.each(['/models', '/v1/models'])('retains the standard directory endpoint %s without its query', async endpoint => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('<html>login</html>', { headers: { 'content-type': 'text/html' } }));
    await expect(fetchJsonWithRetry(`https://relay.example.test${endpoint}?token=secret`, {}, 100))
      .rejects.toMatchObject({ endpointPath: endpoint, responseKind: 'html' });
  });

  it('does not expose arbitrary endpoint paths in parse errors', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('invalid'));
    await expect(fetchJsonWithRetry('https://relay.example.test/private-path-secret', {}, 100))
      .rejects.toMatchObject({ endpointPath: undefined });
  });

  it('accepts valid JSON even when a Relay mislabels its content type', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{"data":[]}', { headers: { 'content-type': 'text/html' } }));
    await expect(fetchJsonWithRetry('https://relay.example.test/v1/models', {}, 100)).resolves.toMatchObject({ value: { data: [] } });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('cancels while reading a JSON body without retrying', async () => {
    const cancellation = controlledCancellationToken();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(
      new ReadableStream<Uint8Array>({ start() {} }),
    ));
    const pending = fetchJsonWithRetry('https://example.test/models', {}, 1_000, cancellation.token);
    cancellation.cancel();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('times out an idle stream reader', async () => {
    const reader = new ReadableStream<Uint8Array>({ start() {} }).getReader();
    await expect(createIdleReader(reader, 5).read()).rejects.toMatchObject({
      name: 'RelayTimeoutError',
      phase: 'stream',
    });
  });

  it('cancels a stream reader when the cancellation token fires', async () => {
    const cancellation = controlledCancellationToken();
    const cancel = vi.fn();
    const reader = new ReadableStream<Uint8Array>({ cancel }).getReader();
    const pending = createIdleReader(reader, 1_000, cancellation.token).read();
    cancellation.cancel();
    await expect(pending).rejects.toMatchObject({ name: 'CancellationError' });
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('releases a complete-response reader after a read fails', async () => {
    const response = new Response(new ReadableStream<Uint8Array>({
      pull(controller) { controller.error(new Error('read failed')); },
    }));
    await expect(readResponseText(response, 100)).rejects.toThrow('read failed');
    expect(response.body?.locked).toBe(false);
  });

  it('bounds error response bodies before creating a request error', async () => {
    await expect(throwIfNotOk(new Response('x'.repeat(32), { status: 500 }), 100, undefined, 8))
      .rejects.toMatchObject({ status: 500 });
  });

  it('preserves cancellation while reading an error response body', async () => {
    const cancellation = controlledCancellationToken();
    const pending = throwIfNotOk(new Response(
      new ReadableStream<Uint8Array>({ start() {} }),
      { status: 500 },
    ), 1_000, cancellation.token);

    cancellation.cancel();
    await expect(pending).rejects.toMatchObject({ name: 'CancellationError' });
  });

  it('preserves idle timeouts while reading an error response body', async () => {
    await expect(throwIfNotOk(new Response(
      new ReadableStream<Uint8Array>({ start() {} }),
      { status: 500 },
    ), 5)).rejects.toMatchObject({ name: 'RelayTimeoutError', phase: 'stream' });
  });

  it('rejects and cancels a complete response body above its limit', async () => {
    const cancel = vi.fn();
    const response = new Response(new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new TextEncoder().encode('too large')); },
      cancel,
    }));
    await expect(readResponseText(response, 100, undefined, 4)).rejects.toThrow('exceeds 4 bytes');
    expect(cancel).toHaveBeenCalledOnce();
    expect(response.body?.locked).toBe(false);
  });
});
