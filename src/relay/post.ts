import type { CancellationToken } from 'vscode';
import { fetchWithResponseTimeout, responseDiagnosticsMetadata } from './http';
import type { RelayProtocol, StreamCallbacks } from './types';
import { relayEndpointUrl } from './url';

export interface RelayPostOptions {
  readonly baseUrl: string;
  readonly headers: Record<string, string>;
  readonly requestTimeoutMs: number;
  readonly streamIdleTimeoutMs: number;
  readonly sendClientRequestId?: boolean;
}

const ENDPOINTS = { OpenAI: 'chat/completions', Responses: 'responses', Claude: 'messages' } as const;

/**
 * Sends exactly one generation POST. Never retry network-level failures here:
 * the upstream may already have accepted the request, which could duplicate
 * billing or tool execution.
 */
export async function postRelayRequest(
  options: RelayPostOptions,
  protocol: RelayProtocol,
  request: { readonly stream: boolean },
  token?: CancellationToken,
  diagnostics?: { readonly callbacks: StreamCallbacks; readonly clientRequestId: string; readonly attempt?: number },
): Promise<Response> {
  const body = JSON.stringify(request);
  const { callbacks, clientRequestId, attempt = 1 } = diagnostics ?? {};
  const sentId = options.sendClientRequestId ? clientRequestId : undefined;
  if (clientRequestId) {
    callbacks?.onRequest?.(protocol, {
      clientRequestId, bodyBytes: Buffer.byteLength(body), clientRequestIdSent: sentId !== undefined, attempt, stream: request.stream,
    });
  }
  const response = await fetchWithResponseTimeout(relayEndpointUrl(options.baseUrl, ENDPOINTS[protocol]), {
    method: 'POST',
    headers: {
      ...options.headers,
      'Content-Type': 'application/json',
      Accept: request.stream ? 'text/event-stream' : 'application/json',
      ...(sentId ? { 'X-Client-Request-Id': sentId } : {}),
    },
    body,
  }, options.requestTimeoutMs, token, clientRequestId
    ? settled => callbacks?.onRequestSettled?.(protocol, { clientRequestId, ...settled }) : undefined);
  if (clientRequestId) {
    callbacks?.onResponse?.(protocol, response.status, response.headers.get('content-type') ?? 'unknown',
      { ...responseDiagnosticsMetadata(response), clientRequestId });
  }
  return response;
}
