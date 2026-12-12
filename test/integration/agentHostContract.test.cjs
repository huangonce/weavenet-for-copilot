'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs/promises');
const path = require('node:path');
const { loadOfficialAgentHost, responseFromParts, parseSseFrames, DEFAULT_CACHE, SOURCE_FILES } = require('./agentHostContract.cjs');
const token = { isCancellationRequested: false };
const vendor = 'weavenet';
const model = 'fixture-model';

// No credentials, extension activation or live model requests are needed.
const official = loadOfficialAgentHost();

test('official BYOK catalog distinguishes the full model window from picker input budgets', async () => {
  const api = await official;
  const inputs = [128_000, 384_000, 872_000];
  const metadata = {
    vendor, id: model, name: 'Fixture', isBYOK: true, maxInputTokens: 872_000, maxOutputTokens: 128_000,
    capabilities: { vision: true, toolCalling: true },
    configurationSchema: { properties: {
      contextSize: { type: 'number', enum: inputs, default: inputs[0] },
      reasoningEffort: { type: 'string', enum: ['low', 'high', 'max'], default: 'high' },
    } },
  };
  assert.deepEqual(inputs.map(input => api.getModelContextWindowTotal(metadata, input)), [256_000, 512_000, 1_000_000]);
  assert.equal(api.getModelContextWindowTotal({ ...metadata, maxContextWindowTokens: 400_000 }, inputs[1]), 400_000);
  const models = await api.createHandler({ models: [metadata] }).listModels(token);
  assert.deepEqual(models, [{
    vendor, id: model, name: 'Fixture', modelIdentifier: `${vendor}/${model}`,
    maxContextWindowTokens: 1_000_000, maxPromptTokens: 872_000, maxOutputTokens: 128_000,
    supportsVision: true, supportedReasoningEfforts: ['low', 'high', 'max'], defaultReasoningEffort: 'high',
  }]);
});

test('official discovery honors entitlement, per-group visibility and agent-host copies', async () => {
  const api = await official;
  const metadata = { vendor, id: model, isBYOK: true, name: 'Text', maxInputTokens: 16_384, maxOutputTokens: 4_096 };
  const models = [
    metadata,
    { ...metadata, id: 'built-in', isBYOK: false },
    { ...metadata, id: 'agent-copy', targetChatSessionType: 'agent-host-copilotcli' },
    { ...metadata, identifier: `${vendor}/group/${model}` },
    { ...metadata, id: 'hidden' },
  ];
  const hidden = new Set([`agent-host-copilotcli:${vendor}/group/${model}`, `${vendor}/hidden`]);
  const listed = await api.createHandler({ models, hidden }).listModels(token);
  assert.deepEqual(listed.map(entry => entry.modelIdentifier), [`${vendor}/${model}`]);
  assert.equal(listed[0].supportsVision, false);
  assert.equal(listed[0].supportedReasoningEfforts, undefined);
  assert.deepEqual(await api.createHandler({ models, clientByokEnabled: false }).listModels(token), []);
});

test('official tool cap preserves previously called tools and the order of retained tools', async () => {
  const api = await official;
  const tools = Array.from({ length: 130 }, (_, i) => ({ type: 'function', name: `tool_${i}`, parameters: { type: 'object' } }));
  const original = api.responsesRequestToBridge(vendor, { model, tools, input: [
    { type: 'function_call', call_id: 'last', name: 'tool_129', arguments: '{}' },
    { type: 'function_call_output', call_id: 'last', output: 'ok' },
  ] });
  const { request, droppedToolNames } = api.capBridgeTools(original);
  assert.equal(request.tools.length, 128);
  assert.deepEqual(request.tools.map(tool => tool.name), [...tools.slice(0, 127), tools[129]].map(tool => tool.name));
  assert.deepEqual(droppedToolNames, ['tool_127', 'tool_128']);
});

test('official handler forwards the caller token and turns a cancelled LM request into an error', async () => {
  const api = await official;
  const cancelled = { isCancellationRequested: true };
  let received;
  const handler = api.createHandler({ sendChatRequest: async (_id, _from, _messages, _options, current) => {
    received = current;
    throw new Error('synthetic cancellation');
  } });
  const result = await handler.chat(api.responsesRequestToBridge(vendor, { model, input: 'fixture' }), cancelled);
  assert.equal(received, cancelled);
  assert.deepEqual(result, { output: [], error: 'synthetic cancellation' });
});

test('real handler and Responses wire round trip reasoning, options, tools and vision', async () => {
  const api = await official;
  const opaque = 'weavenet-replay:v1:synthetic-opaque-state';
  let secondRequest;
  const first = api.createHandler({ sendChatRequest: async (_id, _from, messages, options) => {
    assert.equal(messages[0].role, api.ChatMessageRole.User);
    assert.deepEqual(options, {
      modelOptions: { temperature: 0.3, top_p: 0.8, max_tokens: 1234 },
      configuration: { reasoningEffort: 'high' }, includeEncryptedThinking: true,
      tools: [{ name: 'search', description: '', inputSchema: { type: 'object' } }],
    });
    return responseFromParts([
      { type: 'thinking', id: 'rs_unique', value: 'summary', metadata: { encrypted_content: opaque, arbitrary: 'not-carried' } },
      { type: 'text', value: 'Checking.' },
      { type: 'tool_use', toolCallId: 'call_1', name: 'search', parameters: { q: 'docs' } },
    ]);
  } });
  const request = api.responsesRequestToBridge(vendor, { model, input: 'question',
    reasoning: { effort: 'high' }, temperature: 0.3, top_p: 0.8, max_output_tokens: 1234,
    tools: [{ type: 'function', name: 'search', parameters: { type: 'object' } }],
  });
  const result = await first.chat(request, token);
  assert.equal(result.error, undefined);
  const body = JSON.parse(api.bridgeResultToResponsesBody(result, model));
  const events = parseSseFrames(api.bridgeResultToResponsesSseFrames(result, model));
  const completed = events.at(-1).response;
  assert.equal(events.at(-1).type, 'response.completed');
  assert.equal(completed.output[0].encrypted_content, opaque);
  assert.equal(body.output[0].encrypted_content, opaque);
  assert.equal(Object.hasOwn(body.output[0], 'metadata'), false, 'Arbitrary bridge metadata does not survive the official wire.');
  assert.deepEqual(completed.output.map(item => item.type), ['reasoning', 'message', 'function_call']);
  const second = api.createHandler({ sendChatRequest: async (_id, _from, messages) => {
    secondRequest = messages;
    return responseFromParts([{ type: 'text', value: 'Done.' }]);
  } });
  const next = api.responsesRequestToBridge(vendor, { model, input: [
    ...completed.output,
    { type: 'function_call_output', call_id: 'call_1', output: [
      { type: 'input_text', text: 'Result' }, { type: 'input_image', image_url: 'data:image/png;base64,AQID' },
    ] },
  ] });
  assert.equal((await second.chat(next, token)).error, undefined);
  const thinking = secondRequest.flatMap(message => message.content).find(part => part.type === 'thinking');
  assert.deepEqual(thinking.metadata, { encrypted_content: opaque });
  assert.deepEqual(thinking.value, ['summary']);
  const tool = secondRequest.flatMap(message => message.content).find(part => part.type === 'tool_use');
  assert.deepEqual(tool.parameters, { q: 'docs' });
  const toolResult = secondRequest.flatMap(message => message.content).find(part => part.type === 'tool_result');
  assert.equal(toolResult.value[1].mimeType, 'image/png');
  assert.deepEqual([...toolResult.value[1].data], [1, 2, 3]);
});

test('official usage forwards cached input tokens and derives totals only from input plus output', async () => {
  const api = await official;
  const handler = api.createHandler({ sendChatRequest: async () => responseFromParts([
    { type: 'text', value: 'Answer' },
    { type: 'data', mimeType: 'usage', data: Buffer.from(JSON.stringify({
      prompt_tokens: 100, completion_tokens: 10, total_tokens: 999,
      prompt_tokens_details: { cached_tokens: 75 }, cache_read_input_tokens: 75, cache_creation_input_tokens: 20,
      completion_tokens_details: { reasoning_tokens: 4 },
    })) },
  ]) });
  const result = await handler.chat(api.responsesRequestToBridge(vendor, { model, input: 'question' }), token);
  assert.deepEqual(result.usage, { inputTokens: 100, cachedTokens: 75, outputTokens: 10, reasoningTokens: 4 });
  const body = JSON.parse(api.bridgeResultToResponsesBody(result, model));
  assert.deepEqual(body.usage, { input_tokens: 100, input_tokens_details: { cached_tokens: 75 },
    output_tokens: 10, output_tokens_details: { reasoning_tokens: 4 }, total_tokens: 110 });
});

test('upstream limitation: bridge cannot signal incomplete; provider must reject instead', async () => {
  const api = await official;
  const fakeStatus = { output: [{ type: 'message', content: [{ type: 'text', text: 'Partial' }] }],
    status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } };
  const body = JSON.parse(api.bridgeResultToResponsesBody(fakeStatus, model));
  assert.equal(body.status, 'completed');
  assert.equal(body.incomplete_details, null);
  assert.equal(parseSseFrames(api.bridgeResultToResponsesSseFrames(fakeStatus, model)).at(-1).type, 'response.completed');
  const handler = api.createHandler({ sendChatRequest: async () => responseFromParts([
    { type: 'text', value: 'Partial' },
  ], Promise.resolve().then(() => { throw new Error('Provider response was truncated'); })) });
  const result = await handler.chat(api.responsesRequestToBridge(vendor, { model, input: 'question' }), token);
  assert.deepEqual(result, { output: [], error: 'Provider response was truncated' });
  // The real handler discards partial output on error. Do not synthesize an
  // incomplete wire status that the pinned upstream cannot actually produce.
});

test('the GitHub API fallback after 429 is still subject to the pinned digest', async () => {
  await official;
  const root = await fs.mkdtemp(path.join(DEFAULT_CACHE, 'retry-'));
  const seen = [];
  try {
    const request = async (url, { headers, redirect }) => {
      seen.push({ url, headers, redirect });
      if (url.startsWith('https://raw.githubusercontent.com/')) return new Response(null, { status: 429 });
      return new Response('invalid upstream content');
    };
    if (process.env.WEAVENET_AGENT_HOST_OFFLINE === '1') return;
    await assert.rejects(loadOfficialAgentHost({ cacheDir: root, fetch: request, sourceToken: 'fixture' }), /integrity mismatch/);
    assert.ok(seen.some(({ url }) => url.startsWith('https://api.github.com/repos/microsoft/vscode/contents/')));
    for (const { url, headers, redirect } of seen) {
      assert.equal(redirect, 'error');
      assert.equal(headers.Authorization, url.startsWith('https://api.github.com/repos/microsoft/vscode/contents/')
        ? 'Bearer fixture' : undefined);
    }
    assert.deepEqual(await fs.readdir(root), []);
  } finally {
    await fs.rmdir(root);
  }
});

test('offline cache remains fail-closed for absent and modified pinned sources', async () => {
  await official;
  const root = await fs.mkdtemp(path.join(DEFAULT_CACHE, 'integrity-'));
  try {
    await assert.rejects(loadOfficialAgentHost({ cacheDir: root, offline: true }), /not cached/);
    for (const name of Object.keys(SOURCE_FILES)) {
      await fs.copyFile(path.join(DEFAULT_CACHE, `${name}.ts`), path.join(root, `${name}.ts`));
    }
    for (const name of Object.keys(SOURCE_FILES)) {
      const file = path.join(root, `${name}.ts`);
      await fs.writeFile(file, '// changed contract');
      await assert.rejects(loadOfficialAgentHost({ cacheDir: root, offline: true }), new RegExp(`integrity mismatch: ${name}`));
      await fs.copyFile(path.join(DEFAULT_CACHE, `${name}.ts`), file);
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
