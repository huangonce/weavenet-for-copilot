import type { CancellationToken } from 'vscode';
import type { ExtensionConfig } from '../config/config';
import type {
  ApiType,
  ChatRequest,
  ClaudeRequest,
  ModelsResponse,
  ResponsesRequest,
  StreamCallbacks,
} from './types';
import { streamClaudeMessages } from './claude';
import { filteredRelayHeaders } from './headers';
import { fetchJsonWithRetryMetadata, fetchWithResponseTimeout, MAX_ERROR_RESPONSE_BYTES, readResponseText, throwIfNotOk } from './http';
import { streamOpenAIChatCompletion } from './openai';
import { streamOpenAIResponses } from './openaiResponses';
import {
  probeClaudeMessages,
  probeOpenAIChatCompletion,
  probeOpenAIResponses,
} from './probes';
import type { RelayProtocolProbeResult } from './probes';
import { relayEndpointUrl } from './url';

export interface RelayClientOptions {
  baseUrl: string;
  apiKey: string;
  requestHeaders: Record<string, string>;
  authScheme?: 'bearer' | 'x-api-key';
  anthropicVersion?: string;
  requestTimeoutMs: number;
  streamIdleTimeoutMs: number;
}

export interface RelayEndpointTestResult {
  readonly endpoint: '/models' | '/chat/completions' | '/responses' | '/messages';
  readonly status: number;
  readonly responseType: string;
  readonly requestId?: string;
  readonly stream?: boolean;
  readonly termination?: '[DONE]' | 'finish_reason' | 'message_stop' | 'completed' | 'incomplete';
}

export class RelayClient {
  constructor(private readonly options: RelayClientOptions) {}

  static fromConfig(config: ExtensionConfig, apiKey: string, apiType: ApiType = config.apiType): RelayClient {
    const { baseUrl, requestHeaders, anthropicVersion, requestTimeoutMs, streamIdleTimeoutMs } = config;
    return new RelayClient({
      baseUrl, apiKey, requestHeaders, anthropicVersion, requestTimeoutMs, streamIdleTimeoutMs,
      authScheme: apiType === 'messages' ? 'x-api-key' : 'bearer',
    });
  }

  async listModels(token?: CancellationToken): Promise<ModelsResponse> {
    return (await this.readCatalog(token)).value;
  }

  /** Explicit diagnostic only; ordinary chat and host token estimates never call this endpoint. */
  async countResponsesInputTokens(
    request: Pick<ResponsesRequest, 'model' | 'input' | 'instructions' | 'tools'>,
    token?: CancellationToken,
  ): Promise<number> {
    const response = await fetchWithResponseTimeout(this.endpoint('responses/input_tokens'), {
      method: 'POST',
      headers: { ...this.headersFor('bearer'), 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(request),
    }, this.options.requestTimeoutMs, token);
    await throwIfNotOk(response, this.options.streamIdleTimeoutMs, token);
    const text = await readResponseText(response, this.options.streamIdleTimeoutMs, token, MAX_ERROR_RESPONSE_BYTES);
    let payload: unknown;
    try { payload = JSON.parse(text); }
    catch { throw new Error('The Relay returned an invalid input token count.'); }
    const count = payload && typeof payload === 'object' ? (payload as { input_tokens?: unknown }).input_tokens : undefined;
    if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) {
      throw new Error('The Relay returned an invalid input token count.');
    }
    return count;
  }

  async testModels(token?: CancellationToken): Promise<{ models: ModelsResponse; diagnostic: RelayEndpointTestResult }> {
    const response = await this.readCatalog(token);
    return {
      models: response.value,
      diagnostic: { endpoint: '/models', status: response.status, responseType: response.contentType, requestId: response.requestId },
    };
  }

  async testOpenAIChatCompletion(model: string, stream = false, token?: CancellationToken, tokenLimitField: 'max_tokens' | 'max_completion_tokens' = 'max_tokens'): Promise<RelayProtocolProbeResult> {
    return probeOpenAIChatCompletion(this.requestOptions('bearer'), model, stream, token, tokenLimitField);
  }

  async testOpenAIResponses(model: string, stream = false, token?: CancellationToken): Promise<RelayProtocolProbeResult> {
    return probeOpenAIResponses(this.requestOptions('bearer'), model, stream, token);
  }

  async testClaudeMessages(model: string, stream = false, token?: CancellationToken): Promise<RelayProtocolProbeResult> {
    return probeClaudeMessages(this.requestOptions('x-api-key'), model, stream, token);
  }

  async streamChatCompletion(
    request: ChatRequest,
    callbacks: StreamCallbacks,
    token?: CancellationToken,
    sendClientRequestId = false,
  ): Promise<void> {
    await streamOpenAIChatCompletion({ ...this.requestOptions(), sendClientRequestId }, request, callbacks, token);
  }

  async streamResponses(
    request: ResponsesRequest,
    callbacks: StreamCallbacks,
    token?: CancellationToken,
    sendClientRequestId = false,
  ): Promise<void> {
    await streamOpenAIResponses({ ...this.requestOptions(), sendClientRequestId }, request, callbacks, token);
  }

  async streamClaudeMessages(
    request: ClaudeRequest,
    callbacks: StreamCallbacks,
    token?: CancellationToken,
  ): Promise<void> {
    await streamClaudeMessages(this.requestOptions(), request, callbacks, token);
  }

  private requestOptions(authScheme?: RelayClientOptions['authScheme']) {
    return {
      baseUrl: this.options.baseUrl,
      headers: this.headersFor(authScheme),
      anthropicVersion: this.options.anthropicVersion,
      requestTimeoutMs: this.options.requestTimeoutMs,
      streamIdleTimeoutMs: this.options.streamIdleTimeoutMs,
    };
  }

  private headersFor(authScheme = this.options.authScheme ?? 'bearer'): Record<string, string> {
    const headers = filteredRelayHeaders(this.options.requestHeaders);
    if (authScheme === 'x-api-key') {
      headers.set('x-api-key', this.options.apiKey);
      headers.set('anthropic-version', this.options.anthropicVersion ?? '2023-06-01');
    } else {
      headers.set('authorization', `Bearer ${this.options.apiKey}`);
    }
    return Object.fromEntries(headers.entries());
  }

  private async readCatalog(token?: CancellationToken) {
    const endpoint = this.endpoint('models');
    const headers = this.headersFor();
    const first = await fetchJsonWithRetryMetadata<ModelsResponse>(endpoint, { headers }, this.options.requestTimeoutMs, token);
    validateModelCatalog(first.value);
    const data = first.value.data;
    if (first.value.has_more !== true) return { ...first, value: { data } };
    let page = first.value;
    let bytes = Buffer.byteLength(JSON.stringify(data), 'utf8');
    const cursors = new Set<string>();
    let pages = 1;
    while (page.has_more === true) {
      if (token?.isCancellationRequested) {
        const error = new Error('Model discovery cancelled.'); error.name = 'AbortError'; throw error;
      }
      const cursor = page.last_id;
      if (typeof cursor !== 'string' || !cursor || cursor.length > 512 || cursors.has(cursor) || !page.data.length || ++pages > 100) {
        throw new Error('Relay model pagination contains an invalid or repeated cursor.');
      }
      cursors.add(cursor);
      // Build a cursor on this same endpoint; never follow an upstream-provided URL with credentials.
      const url = new URL(endpoint);
      url.searchParams.set('after_id', cursor);
      url.searchParams.set('limit', '1000');
      const response = await fetchJsonWithRetryMetadata<ModelsResponse>(url.toString(), { headers }, this.options.requestTimeoutMs, token);
      validateModelCatalog(response.value);
      page = response.value;
      bytes += Buffer.byteLength(JSON.stringify(page.data), 'utf8');
      if (data.length + page.data.length > 10_000 || bytes > 10 * 1024 * 1024) {
        throw new Error('Relay model pagination exceeds the aggregate directory limit.');
      }
      data.push(...page.data);
    }
    return { ...first, value: { data } };
  }

  private endpoint(path: string): string {
    return relayEndpointUrl(this.options.baseUrl, path);
  }
}

function validateModelCatalog(response: ModelsResponse): asserts response is ModelsResponse & Required<Pick<ModelsResponse, 'data'>> {
  if (!response || typeof response !== 'object' || (
    !Array.isArray(response.data)
    || response.data.length > 10_000
    || response.data.some((model) => !model || typeof model !== 'object' || typeof model.id !== 'string' || !model.id.trim())
  )) {
    throw new Error('Relay model catalog has an invalid or excessive data array.');
  }
}
