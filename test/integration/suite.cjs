const assert = require('node:assert/strict');
const { createHash, createHmac } = require('node:crypto');
const vscode = require('vscode');
const http = require('node:http');
const path = require('node:path');

const extensionId = 'huangonce.weavenet-for-copilot';
const expectedCommands = [
  'weavenet-copilot.manageConnections',
  'weavenet-copilot.refreshModels',
  'weavenet-copilot.setRelayKey',
  'weavenet-copilot.testConnection',
  'weavenet-copilot.compareInputTokens',
  'weavenet-copilot.showCacheStats',
  'weavenet-copilot.showCacheDashboard',
];

async function run() {
  const configuration = vscode.workspace.getConfiguration('weavenet-copilot');
  const previousMetadataEnabled = configuration.inspect('modelMetadataEnabled')?.globalValue;
  const previousInputCap = configuration.inspect('maxInputTokens')?.globalValue;
  try {
    await configuration.update('modelMetadataEnabled', false, vscode.ConfigurationTarget.Global);
    await configuration.update('maxInputTokens', undefined, vscode.ConfigurationTarget.Global);
    await runChecks();
  } finally {
    await configuration.update('maxInputTokens', previousInputCap, vscode.ConfigurationTarget.Global);
    await configuration.update('modelMetadataEnabled', previousMetadataEnabled, vscode.ConfigurationTarget.Global);
  }
}

async function runChecks() {
  const extension = vscode.extensions.getExtension(extensionId);
  assert.ok(extension, `Extension ${extensionId} was not discovered.`);
  const expectedHost = process.env.VSCODE_VERSION?.trim();
  if (expectedHost && /^\d+\.\d+\.\d+$/u.test(expectedHost)) {
    assert.equal(vscode.version, expectedHost, 'The requested VS Code host must run this test.');
  }
  if (process.env.VSCODE_TEST_VSIX?.trim()) {
    assert.equal(extension.packageJSON.version, require('../../package.json').version, 'Unexpected installed VSIX version.');
    assert.equal(path.relative(process.env.WEAVENET_TEST_INSTALL_DIR, path.dirname(extension.extensionPath)), '',
      'The extension must load from the isolated VSIX installation directory.');
  }

  await extension.activate();
  assert.equal(extension.isActive, true, 'Extension did not activate.');

  const provider = extension.packageJSON.contributes.languageModelChatProviders.find(entry => entry.vendor === 'weavenet');
  assert.equal(provider.managementCommand, 'weavenet-copilot.manageConnections', 'Provider management entry is missing.');
  const properties = extension.packageJSON.contributes.configuration.properties;
  assert.equal(properties['weavenet-copilot.openaiApiStrategy'], undefined, 'Retired global API strategy is still exposed.');
  assert.deepEqual(properties['weavenet-copilot.profiles'].items.properties.apiType.enum, ['chat-completions', 'responses', 'messages']);
  const models = require(path.join(extension.extensionPath, 'out', 'relay', 'models.js'));
  const { getConfig } = require(path.join(extension.extensionPath, 'out', 'config', 'config.js'));
  const information = models.toChatInformation(models.toRoutedModel({ id: 'smoke', context_length: 8192, max_completion_tokens: 4096 }, 'chat-completions'), getConfig(), true);
  assert.equal(information.maxInputTokens, 4096, 'Shared context window must reserve output tokens.');
  assert.equal(information.maxOutputTokens, 4096);
  const { assembleModelCatalog } = require(path.join(extension.extensionPath, 'out', 'copilot', 'modelRegistry.js'));
  const { ModelSnapshotStore } = require(path.join(extension.extensionPath, 'out', 'copilot', 'modelSnapshotStore.js'));
  const profileId = '11111111-1111-4111-8111-111111111111';
  const revision = 'a'.repeat(64);
  const config = { ...getConfig({ id: profileId, name: 'Smoke', baseUrl: 'https://relay.example.test/v1', apiType: 'messages',
    models: [{ id: 'shared', apiType: 'responses', toolCalling: true }, { id: 'shared' }, { id: 'fixed' }] }), modelMetadataEnabled: false };
  const directory = ['messages', 'responses'].map(apiType => models.toRoutedModel({ id: 'shared', context_length: 8192 }, apiType));
  const values = new Map();
  const state = { get: key => values.get(key), keys: () => [...values.keys()], update: async (key, value) => {
    if (value === undefined) values.delete(key); else values.set(key, value);
  } };
  const store = new ModelSnapshotStore(state);
  await store.update(profileId, revision, directory);
  const record = store.get(profileId, revision);
  assert.equal(record.schemaVersion, 3);
  assert.equal(record.directory.length, 2);
  assert.equal(record.models, undefined);
  assert.equal(record.snapshots, undefined);
  const assembled = assembleModelCatalog(config, record.directory);
  assert.deepEqual(assembled.map(model => [model.upstreamId, model.apiType, model.pickerId]), [
    ['fixed', 'messages', 'fixed'], ['shared', 'messages', 'shared::messages'], ['shared', 'responses', 'shared::responses'],
  ]);
  assert.equal(assembled[2].toolCalling, true);
  assert.deepEqual(assembled, assembleModelCatalog(config, directory), 'Offline assembly must match online assembly.');
  await store.clear();
  const legacyModels = [{ id: 'legacy', upstreamId: 'legacy', pickerId: 'legacy', protocol: 'openai', route: 'openai', openaiApi: 'responses' }];
  values.set(`weavenet-copilot.modelSnapshots.v2.${profileId}.${revision}`, {
    schemaVersion: 2, profileId, catalogRevision: revision, savedAt: Date.now(), models: legacyModels,
    snapshots: { openai: legacyModels, chatgpt: [], claude: [] },
  });
  const upgraded = store.get(profileId, revision);
  assert.equal(upgraded.directory[0].apiType, 'responses');
  assert.equal(upgraded.directory[0].protocol, undefined);
  assert.equal(upgraded.directory[0].route, undefined);
  assert.equal(upgraded.directory[0].openaiApi, undefined);
  await store.deleteProfile(profileId);
  assert.equal(values.size, 0, 'Queued legacy upgrades must not resurrect deleted directories.');
  if (typeof vscode.LanguageModelThinkingPart === 'function') {
    const { snapshotChatRequest } = require(path.join(extension.extensionPath, 'out', 'copilot', 'canonicalRequest.js'));
    const snapshot = snapshotChatRequest([{ role: vscode.LanguageModelChatMessageRole.Assistant,
      content: [new vscode.LanguageModelThinkingPart(['first', ' second'])], name: undefined }]);
    assert.equal(snapshot.messages[0].content[0].value, 'first second', 'Host array thinking must be accepted.');
    const identity = 'a'.repeat(64);
    const replay = { version: 1, identity, apiType: 'messages', displayText: 'answer', claude: [
      { type: 'thinking', thinking: 'signed thought', signature: 'opaque-signature' },
      { type: 'redacted_thinking', data: 'opaque-redacted-data' }, { type: 'text', text: 'answer' },
    ] };
    const carried = new vscode.LanguageModelThinkingPart('', undefined, { weavenetProtocolReplay: replay });
    const restored = snapshotChatRequest([{ role: vscode.LanguageModelChatMessageRole.Assistant,
      content: [new vscode.LanguageModelTextPart('answer'), carried], name: undefined }]);
    const { convertClaudeMessages, convertResponsesInput } = require(path.join(extension.extensionPath, 'out', 'copilot', 'convert.js'));
    const nativeContent = convertClaudeMessages(restored, { supportsImageInput: false, protocolIdentity: identity }).messages[0].content;
    assert.deepEqual(JSON.parse(JSON.stringify(nativeContent)), replay.claude);
    const phase = { version: 1, identity, apiType: 'responses', displayText: 'intermediate', responses: [
      { type: 'message', role: 'assistant', phase: 'commentary', content: [{ type: 'output_text', text: 'intermediate' }] },
    ] };
    const phaseSnapshot = snapshotChatRequest([{ role: vscode.LanguageModelChatMessageRole.Assistant,
      content: [new vscode.LanguageModelTextPart('intermediate'), new vscode.LanguageModelThinkingPart('', undefined, { weavenetProtocolReplay: phase })], name: undefined }]);
    assert.equal(convertResponsesInput(phaseSnapshot, false, false, true, false, identity).input[0].phase, 'commentary');
  }
  const commands = await vscode.commands.getCommands(true);
  for (const command of expectedCommands) {
    assert.ok(commands.includes(command), `Command ${command} was not registered.`);
  }

  await checkHostProviderContract();

  await checkUnknownSnapshotSchemaIgnored(extension, profileId);

  await checkLiveRequestPaths(extension);
}

/**
 * Exercises discovery through the production provider registered in the host.
 * Positive requests and token counting use the separately registered RPC fixture.
 */
async function checkHostProviderContract() {
  const configuration = vscode.workspace.getConfiguration('weavenet-copilot');
  const previousProfiles = configuration.inspect('profiles')?.globalValue ?? [];
  await configuration.update('profiles', [{
    id: '33333333-3333-4333-8333-333333333333',
    name: 'Smoke',
    baseUrl: 'http://127.0.0.1:1/v1',
    apiType: 'chat-completions',
  }], vscode.ConfigurationTarget.Global);
  try {
    const discovered = await vscode.lm.selectChatModels({ vendor: 'weavenet' });
    assert.ok(Array.isArray(discovered), 'Host model enumeration must resolve.');
    assert.equal(discovered.length, 0, 'An unreachable relay without a key must not publish models.');
    assert.equal((await vscode.lm.selectChatModels({ vendor: 'weavenet' })).length, 0, 'Enumeration must stay stable.');
  } finally {
    await configuration.update('profiles', previousProfiles, vscode.ConfigurationTarget.Global);
  }
}

/** The compiled snapshot store must ignore an unknown schema version. */
async function checkUnknownSnapshotSchemaIgnored(extension, profileId) {
  const { ModelSnapshotStore } = require(path.join(extension.extensionPath, 'out', 'copilot', 'modelSnapshotStore.js'));
  const stored = new Map([[`weavenet-copilot.modelSnapshots.v3.${profileId}.${'b'.repeat(64)}`, {
    schemaVersion: 4, profileId, catalogRevision: 'b'.repeat(64), savedAt: Date.now(), directory: [],
  }]]);
  const store = new ModelSnapshotStore({ get: (key) => stored.get(key), keys: () => [...stored.keys()], update: async () => undefined });
  assert.equal(store.get(profileId, 'b'.repeat(64)), undefined, 'Unknown snapshot schema versions must be ignored.');
}

/** Minimal ExtensionContext stand-in backed by in-memory secrets and global state. */
function createHostContext(secretEntries = []) {
  const secrets = new Map(secretEntries);
  const state = new Map();
  return {
    secrets,
    context: {
      subscriptions: [],
      secrets: {
        get: async (key) => secrets.get(key),
        store: async (key, value) => { secrets.set(key, value); },
        delete: async (key) => { secrets.delete(key); },
        onDidChange: () => ({ dispose: () => undefined }),
      },
      globalState: {
        get: (key) => state.get(key),
        keys: () => [...state.keys()],
        update: async (key, value) => { if (value === undefined) state.delete(key); else state.set(key, value); },
      },
    },
  };
}

const MOCK_DIRECTORY = {
  data: [
    { id: 'mock-chat', context_length: 16384, max_completion_tokens: 8192, capabilities: { tool_calling: true } },
    { id: 'mock-claude', context_length: 16384, max_completion_tokens: 8192,
      capabilities: { tool_calling: true, reasoning: true, claude: { thinkingMode: 'manual', sampling: true, forcedToolChoice: true, automaticCaching: true } } },
    { id: 'mock-responses', context_length: 1_008_192, max_completion_tokens: 128_000,
      capabilities: { vision: true, tool_calling: true, reasoning: true, openai: { tokenCounting: true, strictTools: true } } },
  ],
};

const sseBody = (events, newline = '\n', folded = false) => events.map(event =>
  JSON.stringify(event, null, folded ? 2 : undefined).split('\n').map(line => `data: ${line}`).join(newline)
    + newline + newline).join('');

const RESPONSES_TOOL = { type: 'function_call', id: 'fc_live', call_id: 'call_responses', name: 'search',
  arguments: JSON.stringify({ q: 'response docs' }), status: 'completed' };

const MOCK_SSE = {
  '/v1/chat/completions': sseBody([
    { choices: [{ delta: { reasoning_content: 'mock chat thought' } }] },
    { choices: [{ delta: { content: 'mock answer' } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_live', type: 'function',
      function: { name: 'search', arguments: '{"q":"docs \ud83d' } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '\ude00汉"}' } }] } }] },
    { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
    { choices: [], usage: { prompt_tokens: 120, completion_tokens: 7, total_tokens: 127,
      prompt_tokens_details: { cached_tokens: 60 }, completion_tokens_details: { reasoning_tokens: 3 } } },
  ], '\r\n', true) + 'data: [DONE]\r\n\r\n',
  '/v1/messages': sseBody([
    { type: 'message_start', message: { id: 'msg_live', usage: {
      input_tokens: 5, cache_read_input_tokens: 10, cache_creation_input_tokens: 2, output_tokens: 1 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'mock thought' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'mock-signature' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'mock answer' } },
    { type: 'content_block_stop', index: 1 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 3 } },
    { type: 'message_stop' },
  ]),
  '/v1/responses': sseBody([
    { type: 'response.created', response: { id: 'resp_live' } },
    { type: 'response.output_text.delta', output_index: 1, content_index: 0, delta: 'mock answer' },
    { type: 'response.output_item.added', output_index: 2, item: { ...RESPONSES_TOOL, arguments: '', status: 'in_progress' } },
    { type: 'response.function_call_arguments.delta', output_index: 2, delta: RESPONSES_TOOL.arguments },
    { type: 'response.function_call_arguments.done', output_index: 2, arguments: RESPONSES_TOOL.arguments },
    { type: 'response.output_item.done', output_index: 2, item: RESPONSES_TOOL },
    { type: 'response.completed', response: { id: 'resp_live', status: 'completed',
      output: [{ type: 'reasoning', id: 'rs_live', summary: [], encrypted_content: 'native-encrypted-reasoning' },
        { type: 'message', role: 'assistant', phase: 'commentary', content: [{ type: 'output_text', text: 'mock answer' }] }, RESPONSES_TOOL],
      usage: { input_tokens: 5, input_tokens_details: { cached_tokens: 4 }, output_tokens: 7, total_tokens: 12 } } },
  ]),
};

/** Loopback relay used by the live request check; every call is recorded for assertions. */
function handleMockRelay(request, response, recorded, control) {
  const chunks = [];
  request.on('data', chunk => chunks.push(chunk));
  request.on('end', () => {
    const raw = Buffer.concat(chunks).toString('utf8');
    const pathname = new URL(request.url, 'http://127.0.0.1').pathname;
    let body;
    try { body = raw ? JSON.parse(raw) : undefined; } catch { body = undefined; }
    const entry = { method: request.method, path: pathname, headers: request.headers, raw, body };
    recorded.push(entry);
    if (request.method === 'GET' && pathname === '/models') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'x-request-id': 'req_frontend' });
      response.end('<!doctype html><html>Private frontend content</html>');
      return;
    }
    if (request.method === 'GET' && pathname.endsWith('/models')) {
      const payload = JSON.stringify(MOCK_DIRECTORY);
      response.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) });
      response.end(payload);
      return;
    }
    if (request.method === 'POST' && control.respond) {
      control.respond(entry, response);
      return;
    }
    if (request.method === 'POST' && pathname === '/v1/responses/input_tokens') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ object: 'response.input_tokens', input_tokens: 7 }));
      return;
    }
    const stream = request.method === 'POST' ? MOCK_SSE[pathname] : undefined;
    if (stream !== undefined) {
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache',
        ...(pathname === '/v1/messages' ? { 'request-id': 'mock-claude-request' } : { 'x-request-id': 'mock-openai-request' }) });
      if (pathname === '/v1/chat/completions') {
        // Split a CRLF between network writes as well as folding JSON across
        // several data fields. Tool argument surrogate halves cross events.
        const split = stream.indexOf('\r\n') + 1;
        response.write(stream.slice(0, split));
        setImmediate(() => { if (!response.destroyed) response.end(stream.slice(split)); });
      } else {
        response.end(stream);
      }
      return;
    }
    const payload = JSON.stringify({ error: { message: `Unexpected mock relay request: ${request.method} ${pathname}` } });
    response.writeHead(404, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) });
    response.end(payload);
  });
}

/**
 * Drives real streaming requests through a loopback mock relay. The smoke host
 * has no credentials, so the provider is built directly with in-memory secrets;
 * every byte still travels the real fetch/SSE pipeline, and Claude replay is
 * asserted on the parts the provider hands back to the host.
 */
async function checkLiveRequestPaths(extension) {
  const { RELAY_API_KEY_SECRET, CATALOG_ARTIFACT_PEPPER_SECRET } = require(path.join(extension.extensionPath, 'out', 'constants.js'));
  const { WeaveNetChatProvider } = require(path.join(extension.extensionPath, 'out', 'copilot', 'provider.js'));
  const configuration = vscode.workspace.getConfiguration('weavenet-copilot');
  const previousProfiles = configuration.inspect('profiles')?.globalValue ?? [];
  const recorded = [];
  const relayControl = { respond: undefined };
  const server = http.createServer((request, response) => handleMockRelay(request, response, recorded, relayControl));
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  const profiles = [
    { id: '44444444-4444-4444-8444-444444444444', name: 'Live chat', baseUrl, apiType: 'chat-completions', includeModels: ['^mock-chat$'] },
    { id: '55555555-5555-4555-8555-555555555555', name: 'Live messages', baseUrl, apiType: 'messages', includeModels: ['^mock-claude$'] },
    { id: '66666666-6666-4666-8666-666666666666', name: 'Live responses', baseUrl, apiType: 'responses', includeModels: ['^mock-responses$'] },
  ];
  await configuration.update('profiles', profiles, vscode.ConfigurationTarget.Global);
  const entries = profiles.map(profile => [`${RELAY_API_KEY_SECRET}.profileId.${profile.id}`, 'live-key']);
  const { context, secrets } = createHostContext(entries);
  const provider = new WeaveNetChatProvider(context);
  const { cacheStats } = require(path.join(extension.extensionPath, 'out', 'copilot', 'cacheStats.js'));
  const diagnostics = [];
  provider.debug = (_config, message) => diagnostics.push(message);
  const source = new vscode.CancellationTokenSource();
  try {
    await provider.migrateRelayKeys(profiles);
    const migratedKey = secrets.get(entries[0][0]);
    assert.ok(migratedKey && migratedKey !== 'live-key', 'The legacy UUID secret should be bound during activation.');
    const beforeBadPath = recorded.length;
    const { RelayClient } = require(path.join(extension.extensionPath, 'out', 'relay', 'client.js'));
    const { describeConnectionTestError } = require(path.join(extension.extensionPath, 'out', 'copilot', 'connection.js'));
    const badPathClient = new RelayClient({ baseUrl: new URL(baseUrl).origin, apiKey: 'live-key', requestHeaders: {},
      requestTimeoutMs: 5000, streamIdleTimeoutMs: 5000 });
    await assert.rejects(badPathClient.testModels(), error => {
      const failure = describeConnectionTestError(error);
      assert.equal(failure.category, 'invalidResponse', `Unexpected loopback directory failure: ${error.name}: ${error.message}; cause=${error.cause?.code ?? error.cause?.message ?? 'none'}`);
      assert.equal(failure.status, 200);
      assert.equal(failure.responseType, 'html');
      assert.equal(failure.endpointPath, '/models');
      assert.equal(failure.requestId, 'req_frontend');
      assert.ok(failure.message.includes('/v1'), 'A webpage response should identify the API base-path mistake.');
      assert.ok(!JSON.stringify(error).includes('Private frontend content'), 'Diagnostics must not retain the upstream page.');
      return true;
    });
    assert.deepEqual(recorded.slice(beforeBadPath).map(entry => [entry.method, entry.path]), [['GET', '/models']],
      'A bad base path must not trigger retries, guessed alternative endpoints or generation probes.');
    const info = await provider.provideLanguageModelChatInformation({ silent: true }, source.token);
    const discoveredIds = info.map(model => model.id).sort();
    const catalogReport = `received=[${discoveredIds.join(', ')}] relay=[${recorded.map(entry => `${entry.method} ${entry.path}`).join(', ')}]`;
    assert.equal(discoveredIds.length, 3, `The relay directory was not discovered through provideLanguageModelChatInformation. ${catalogReport}`);
    const modelFor = suffix => {
      const matches = info.filter(entry => entry.id.endsWith(`::${suffix}`));
      assert.equal(matches.length, 1, `Model ${suffix} was not discovered exactly once. ${catalogReport}`);
      return matches[0];
    };
    for (const suffix of ['mock-chat', 'mock-claude', 'mock-responses']) {
      assert.ok(modelFor(suffix).id.startsWith('weavenet::'), `Catalog ids must be qualified by vendor and connection. ${catalogReport}`);
    }
    const longModel = modelFor('mock-responses');
    assert.equal(longModel.maxOutputTokens, 128_000);
    assert.equal(longModel.maxInputTokens + longModel.maxOutputTokens, 1_000_000,
      'A discovered window above one million must reserve output inside the one-million-token ceiling.');
    const contextSize = longModel.configurationSchema?.properties.contextSize;
    assert.equal(contextSize?.type, 'number');
    assert.equal(contextSize.group, 'tokens');
    assert.deepEqual(contextSize.enum, [128_000, 384_000, 872_000]);
    assert.deepEqual(contextSize.enumItemLabels, ['256K', '512K', '1M']);
    assert.ok(contextSize.enum.length > 1 && contextSize.enum.every(value => Number.isSafeInteger(value) && value > 0));
    assert.ok(contextSize.enum.includes(512_000 - longModel.maxOutputTokens),
      'The 512K context choice must give the host an input budget with output already reserved.');
    assert.equal(Math.max(...contextSize.enum), longModel.maxInputTokens);
    assert.ok(contextSize.enum.includes(contextSize.default));
    assert.equal(modelFor('mock-chat').configurationSchema?.properties.contextSize, undefined);
    const tool = { name: 'search', description: 'Search the documentation',
      inputSchema: { type: 'object', properties: { q: { type: 'string' },
        errorMessage: { type: 'string' }, data: { enum: [{ errorMessage: 'business value', $schema: 'literal' }] } }, required: ['q'] } };
    const composedTool = { name: 'compose', description: 'Accept both fields', inputSchema: {
      type: 'object', properties: { a: { type: 'string' } }, required: ['a'],
      allOf: [{ type: 'object', properties: { b: { type: 'string' } }, required: ['b'] }],
    } };
    const collect = async (model, messages, options = {}) => {
      const parts = [];
      await provider.provideLanguageModelChatResponse(model, messages, options, { report: part => parts.push(part) }, source.token);
      return parts;
    };
    const textParts = parts => parts.filter(part => part instanceof vscode.LanguageModelTextPart).map(part => part.value);
    const requestTo = pathname => {
      const match = recorded.filter(entry => entry.path === pathname);
      return match;
    };

    const chatParts = await collect(modelFor('mock-chat'), [vscode.LanguageModelChatMessage.User('hello')], { tools: [tool] });
    assert.deepEqual(textParts(chatParts), ['mock answer'], 'Chat Completions text was not streamed to the host.');
    const toolCall = chatParts.find(part => part instanceof vscode.LanguageModelToolCallPart);
    assert.ok(toolCall, 'The streamed Chat Completions tool call was not published.');
    assert.equal(toolCall.name, 'search');
    assert.deepEqual(typeof toolCall.input === 'string' ? JSON.parse(toolCall.input) : toolCall.input, { q: 'docs 😀汉' },
      'Folded CRLF events and split surrogate pairs must preserve the exact tool input.');
    const [chatRequest] = requestTo('/v1/chat/completions');
    assert.ok(chatRequest, 'The Chat Completions endpoint was never reached.');
    assert.equal(chatRequest.body.model, 'mock-chat');
    assert.equal(chatRequest.body.stream, true);
    assert.equal(chatRequest.headers.authorization, 'Bearer live-key');
    assert.deepEqual(chatRequest.body.messages.map(message => message.role), ['user']);
    assert.equal(chatRequest.body.tools[0].function.name, 'search');

    const claudeParts = await collect(modelFor('mock-claude'), [vscode.LanguageModelChatMessage.User('hello')], { tools: [tool] });
    assert.deepEqual(textParts(claudeParts), ['mock answer'], 'Claude text was not streamed to the host.');
    const signed = claudeParts.find(part => part.metadata?.weavenetProtocolReplay);
    assert.ok(signed, 'Claude signed thinking state was not attached to a thinking part.');
    const replay = signed.metadata.weavenetProtocolReplay;
    assert.equal(replay.version, 1);
    assert.equal(replay.apiType, 'messages');
    assert.deepEqual(replay.claude[0], { type: 'thinking', thinking: 'mock thought', signature: 'mock-signature' });
    const [claudeRequest] = requestTo('/v1/messages');
    assert.ok(claudeRequest, 'The Messages endpoint was never reached.');
    assert.equal(claudeRequest.headers['x-api-key'], 'live-key');
    assert.ok(claudeRequest.headers['anthropic-version'], 'The Messages request must declare an anthropic-version.');
    assert.ok(claudeRequest.body.thinking, 'Manual Claude thinking must request a thinking budget.');
    assert.deepEqual(claudeRequest.body.cache_control, { type: 'ephemeral' });
    assert.ok(claudeRequest.body.tools.every(entry => entry.cache_control === undefined));
    assert.ok(claudeRequest.body.messages.every(message => message.content.every(block => block.cache_control === undefined)),
      'Automatic caching must not add explicit block breakpoints.');
    assert.ok(diagnostics.some(message => message.startsWith('Claude transport started:')),
      'Claude must report request transport diagnostics.');
    assert.ok(diagnostics.some(message => message.startsWith('Claude transport settled:')),
      'Claude must settle transport diagnostics.');
    assert.match(diagnostics.find(message => message.startsWith('Claude request completed:')) ?? '', /requestId=mock-claude-request/,
      'Claude request IDs must survive the native request-id response header.');

    await collect(modelFor('mock-claude'), [
      vscode.LanguageModelChatMessage.User('hello'),
      vscode.LanguageModelChatMessage.Assistant(claudeParts),
      vscode.LanguageModelChatMessage.User('second'),
    ], { tools: [tool] });
    const [, continuation] = requestTo('/v1/messages');
    assert.ok(continuation, 'The continuation request was never sent.');
    const replayedBlocks = continuation.body.messages.at(-2).content;
    assert.deepEqual(replayedBlocks.map(block => block.type), ['thinking', 'text'],
      'The replayed Claude turn must resend the signed thinking block before the text block.');
    assert.equal(replayedBlocks[0].thinking, 'mock thought');
    assert.equal(replayedBlocks[0].signature, 'mock-signature');
    assert.equal(replayedBlocks[1].text, 'mock answer');

    let prefixFailure;
    try {
      await collect(modelFor('mock-claude'), [
        vscode.LanguageModelChatMessage.User('different first turn'),
        vscode.LanguageModelChatMessage.Assistant(claudeParts),
        vscode.LanguageModelChatMessage.User('second'),
      ], { tools: [tool] });
    } catch (error) {
      prefixFailure = error;
    }
    assert.ok(prefixFailure, 'A changed prefix must not replay signed thinking.');
    assert.match(String(prefixFailure.message), /Start a new conversation/);
    assert.equal(requestTo('/v1/messages').length, 2, 'An invalid signature must never be sent to the relay.');

    const legacy = legacyClaudeTurn(profiles[1], secrets.get(CATALOG_ARTIFACT_PEPPER_SECRET), replay);
    const resume = prompt => collect(modelFor('mock-claude'), [
      vscode.LanguageModelChatMessage.User(prompt), legacy, vscode.LanguageModelChatMessage.User('after upgrading'),
    ], { tools: [tool] });
    const resumed = await resume('hello');
    assert.deepEqual(requestTo('/v1/messages').at(-1).body.messages.at(-2).content, replayedBlocks);
    assert.equal(resumed.find(part => part.metadata?.weavenetProtocolReplay)?.metadata.weavenetProtocolReplay.identity,
      replay.identity, 'Resumed turns must emit the current replay identity.');
    await assert.rejects(resume('edited before upgrading'), /Start a new conversation/);
    assert.equal(requestTo('/v1/messages').length, 3, 'Legacy history must still pass signed-prefix checks before dispatch.');

    const responsesParts = await collect(modelFor('mock-responses'), [vscode.LanguageModelChatMessage.User('hello')], { tools: [tool, composedTool] });
    assert.deepEqual(textParts(responsesParts), ['mock answer'], 'Responses text was not streamed to the host.');
    const responseTools = responsesParts.filter(part => part instanceof vscode.LanguageModelToolCallPart);
    assert.equal(responseTools.length, 1, 'Responses argument-done and item-done must publish exactly one host tool call.');
    assert.equal(responseTools[0].callId, 'call_responses');
    assert.equal(responseTools[0].name, 'search');
    assert.deepEqual(typeof responseTools[0].input === 'string' ? JSON.parse(responseTools[0].input) : responseTools[0].input,
      { q: 'response docs' });
    const [responsesRequest] = requestTo('/v1/responses');
    assert.ok(responsesRequest, 'The Responses endpoint was never reached.');
    assert.equal(responsesRequest.body.model, 'mock-responses');
    assert.equal(responsesRequest.body.stream, true);
    assert.equal(responsesRequest.body.store, false);
    assert.equal(responsesRequest.body.tools[0].strict, false, 'Responses must explicitly preserve the non-strict tool contract.');
    assert.equal(responsesRequest.body.tools[1].strict, false, 'Unsupported strict composition must use the non-strict contract.');
    assert.deepEqual(responsesRequest.body.tools[1].parameters, composedTool.inputSchema,
      'Skipping strict conversion must preserve every original constraint.');
    assert.match(diagnostics.find(message => message.startsWith('Responses request completed:')) ?? '', /parts=\{[^}]*tools:1[,}]/,
      'The two completion events must count the Responses tool once in diagnostics.');
    for (const schema of [chatRequest.body.tools[0].function.parameters,
      claudeRequest.body.tools[0].input_schema, responsesRequest.body.tools[0].parameters]) {
      assert.deepEqual(schema, tool.inputSchema, 'All protocols must preserve business keys and enum data in tool schemas.');
    }
    const samples = cacheStats.rows(5);
    assert.deepEqual(Object.fromEntries(samples.map(row => [
      row.protocol, [row.requests, row.input, row.read, row.uncached, row.reportedWrites ? row.written : undefined],
    ])), {
      OpenAI: [1, 120, 60, 60, undefined],
      Claude: [3, 51, 30, 15, 6],
      Responses: [1, 5, 4, 1, undefined],
    }, 'The dashboard must account for cache writes according to the wire protocol.');

    relayControl.respond = (_entry, response) => {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end(sseBody([{ type: 'response.completed', response: {
        status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'answer' }] }],
        usage: { input_tokens: 100, output_tokens: 2, input_tokens_details: { cached_tokens: 120 } },
      } }]));
    };
    try {
      const parts = await collect(longModel, [vscode.LanguageModelChatMessage.User('Check cache accounting')]);
      const usage = parts.find(part => part instanceof vscode.LanguageModelDataPart && part.mimeType === 'usage');
      assert.deepEqual(JSON.parse(Buffer.from(usage.data).toString()), { prompt_tokens: 100, completion_tokens: 2, total_tokens: 102 });
      const route = cacheStats.rows(5).find(row => row.protocol === 'Responses');
      assert.deepEqual([route.requests, route.reportedReads, route.lastRequests[0].cacheRead], [2, 1, undefined]);
    } finally {
      relayControl.respond = undefined;
    }

    assert.equal(requestTo('/v1/responses/input_tokens').length, 0, 'Generation must not trigger remote token counting.');
    const diagnosticModels = await provider.getTokenCountingModels(source.token);
    assert.deepEqual(diagnosticModels.map(model => model.id), [modelFor('mock-responses').id]);
    const beforeCount = recorded.length;
    const counts = await provider.compareInputTokenCount(modelFor('mock-responses').id, 'sample token text', source.token);
    assert.ok(Number.isInteger(counts.localEstimate) && counts.localEstimate > 0);
    assert.equal(counts.serverCount, 7);
    const diagnosticPosts = recorded.slice(beforeCount).filter(entry => entry.method === 'POST');
    assert.equal(diagnosticPosts.length, 1, 'Manual token diagnostics must send exactly one non-generation POST.');
    assert.equal(diagnosticPosts[0].path, '/v1/responses/input_tokens');
    assert.deepEqual(diagnosticPosts[0].body, { model: 'mock-responses', input: [{ role: 'user', content: 'sample token text' }] });

    const beforeIncomplete = recorded.length;
    relayControl.respond = (_entry, response) => {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end(sseBody([
        { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'partial answer' },
        { type: 'response.output_item.added', output_index: 1, item: {
          type: 'function_call', id: 'fc_partial', call_id: 'call_partial', name: 'search', arguments: '' } },
        { type: 'response.function_call_arguments.delta', output_index: 1, delta: '{"q":"unfinished' },
        { type: 'response.incomplete', response: { id: 'resp_partial', status: 'incomplete',
          incomplete_details: { reason: 'max_output_tokens' } } },
      ]));
    };
    try {
      const partial = [];
      await assert.rejects(provider.provideLanguageModelChatResponse(modelFor('mock-responses'),
        [vscode.LanguageModelChatMessage.User('truncated output')], { tools: [tool] }, { report: part => partial.push(part) }, source.token), /truncated \(incomplete\)/);
      assert.deepEqual(textParts(partial), ['partial answer'], 'A truncated tool must not hide legitimate partial text.');
      assert.ok(partial.every(part => !(part instanceof vscode.LanguageModelToolCallPart)), 'Incomplete tools must not be published.');
      assert.equal(recorded.slice(beforeIncomplete).filter(entry => entry.method === 'POST').length, 1);
    } finally {
      relayControl.respond = undefined;
    }

    await checkCancelledToolRequest(provider, modelFor('mock-chat'), tool, recorded, relayControl);
    const cancellation = new vscode.CancellationTokenSource();
    const received = [];
    try {
      await assert.rejects(provider.provideLanguageModelChatResponse(modelFor('mock-chat'),
        [vscode.LanguageModelChatMessage.User('cancel during flush')], { tools: [tool] }, {
          report(part) {
            received.push(part);
            cancellation.cancel();
          },
        }, cancellation.token), error => error instanceof vscode.CancellationError);
      assert.equal(received.length, 1, 'Synchronous cancellation must stop the current batch before the next part.');
      assert.ok(!(received[0] instanceof vscode.LanguageModelToolCallPart));
    } finally {
      cancellation.dispose();
    }

    for (const [suffix, endpoint] of [
      ['mock-chat', '/v1/chat/completions'], ['mock-claude', '/v1/messages'], ['mock-responses', '/v1/responses'],
    ]) {
      for (const outcome of ['error', 'empty']) {
        const before = recorded.length;
        relayControl.respond = (_entry, response) => {
          response.writeHead(200, { 'content-type': 'text/event-stream' });
          response.end(outcome === 'empty' ? '' : sseBody([{ type: 'error', error: { message: 'mock stream failure' } }]));
        };
        try {
          await assert.rejects(collect(modelFor(suffix), [vscode.LanguageModelChatMessage.User('fail this request')]),
            `${suffix} must reject an ${outcome} stream.`);
          const posts = recorded.slice(before).filter(entry => entry.method === 'POST');
          assert.equal(posts.length, 1, `${suffix} must not repeat a POST after an ${outcome} stream.`);
          assert.equal(posts[0].path, endpoint);
          assert.equal(posts[0].body.stream, true);
        } finally {
          relayControl.respond = undefined;
        }
      }
    }

    await checkReviewedToolBoundaries(provider, modelFor, recorded, relayControl, source.token);

    const statsBeforeFailure = cacheStats.items();
    for (const protocol of ['Chat Completions', 'Responses', 'Claude']) {
      assert.ok(statsBeforeFailure.some(item => item.description.endsWith(protocol)), `Missing cache stats for ${protocol}`);
    }
    await checkCacheDashboard(extension);
    const chatsBeforeKeyRemoval = requestTo('/v1/chat/completions').length;
    secrets.delete(entries[0][0]);
    let failure;
    try {
      await collect(modelFor('mock-chat'), [vscode.LanguageModelChatMessage.User('hello')]);
    } catch (error) {
      failure = error;
    }
    assert.ok(failure, 'A request without an API key must fail closed.');
    assert.match(String(failure.message), /not configured/, `Unexpected fail-closed error: ${failure.message}`);
    assert.equal(requestTo('/v1/chat/completions').length, chatsBeforeKeyRemoval, 'A key-less request must not reach the relay.');

    assert.deepEqual(cacheStats.items(), statsBeforeFailure);
    secrets.set(entries[0][0], migratedKey);
    // The in-memory store can rotate a bound key before a change notification arrives.
    const beforeRotation = recorded.length;
    const responsesKey = secrets.get(entries[2][0]);
    try {
      await provider.storeRelayKey(profiles[2], 'rotated-fixture');
      await assert.rejects(collect(longModel, [vscode.LanguageModelChatMessage.User('after rotation')]), { code: 'NotFound' });
      await assert.rejects(provider.compareInputTokenCount(longModel.id, 'after rotation', source.token), { code: 'NotFound' });
      assert.equal(recorded.length, beforeRotation, 'A stale model must not send a request under a replacement key.');
    } finally {
      secrets.set(entries[2][0], responsesKey);
    }
    const official = await require('./agentHostContract.cjs').loadOfficialAgentHost();
    await require('./agentHostRpc.cjs').checkProviderBridge({ official, provider, model: longModel, recorded, token: source.token });
    await require('./rpc.cjs').checkRegisteredRequests({ provider, recorded, profiles, relayControl, official });
    await require('./vision.cjs').checkVisionReplayRequests({ extension, provider, recorded, profiles, official });
    assert.equal(requestTo('/v1/responses/input_tokens').length, 1,
      'RPC generation and host countTokens must not repeat the manual remote diagnostic.');
  } finally {
    source.dispose();
    for (const disposable of context.subscriptions) disposable?.dispose?.();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await configuration.update('profiles', previousProfiles, vscode.ConfigurationTarget.Global);
  }
}

// Recreate this fixture's v1.0.0 serialization independently of the installed identity helpers.
function legacyClaudeTurn(profile, pepper, replay) {
  const catalog = JSON.stringify({
    apiType: profile.apiType, baseUrl: profile.baseUrl, excludeModels: [], includeModels: profile.includeModels,
    modelMetadataEnabled: false, models: [], profileId: profile.id, requestHeaders: [],
  });
  const artifactIdentity = createHmac('sha256', pepper).update('credential\0live-key\0catalog\0').update(catalog).digest('hex');
  const identity = createHash('sha256').update(JSON.stringify({ artifactIdentity, model: 'mock-claude', apiType: 'messages' })).digest('hex');
  assert.notEqual(identity, replay.identity);
  const saved = JSON.parse(JSON.stringify({ ...replay, identity }));
  return vscode.LanguageModelChatMessage.Assistant([
    new vscode.LanguageModelTextPart(saved.displayText),
    new vscode.LanguageModelThinkingPart('', undefined, { weavenetProtocolReplay: saved }),
  ]);
}

async function checkCacheDashboard(extension) {
  const groups = vscode.window.tabGroups;
  const { t } = require(path.join(extension.extensionPath, 'out', 'l10n.js'));
  const isDashboard = tab => tab.input instanceof vscode.TabInputWebview && tab.input.viewType.endsWith('weavenet.cacheDashboard');
  const tabs = () => groups.all.flatMap(group => group.tabs);
  const reveal = async () => {
    const active = Promise.withResolvers();
    const check = () => {
      const tab = groups.activeTabGroup.activeTab;
      if (tab && isDashboard(tab)) active.resolve(tab);
    };
    const subscription = groups.onDidChangeTabs(check);
    try {
      await vscode.commands.executeCommand('weavenet-copilot.showCacheDashboard');
      check();
      return await within(active.promise, 'Cache diagnostics did not become the active Webview.');
    } finally {
      subscription.dispose();
    }
  };
  const scratch = await vscode.workspace.openTextDocument({ language: 'plaintext' });
  try {
    const first = await reveal();
    assert.equal(first.label, t('Cache diagnostics'));
    const column = first.group.viewColumn;
    await vscode.window.showTextDocument(scratch, { viewColumn: column, preview: false });
    assert.equal(tabs().filter(isDashboard).length, 1);
    // Older hosts may recreate Tab objects when reporting the active editor.
    const replacements = [];
    const subscription = groups.onDidChangeTabs(event => {
      replacements.push(...event.opened.filter(isDashboard), ...event.closed.filter(isDashboard));
    });
    try {
      const second = await reveal();
      assert.equal(second.group.viewColumn, column);
      assert.equal(replacements.length, 0, 'Reopening cache diagnostics should reveal the original panel.');
      assert.equal(tabs().filter(isDashboard).length, 1, 'Only one cache dashboard should be open.');
    } finally {
      subscription.dispose();
    }
  } finally {
    const created = tabs().filter(tab => isDashboard(tab) || tab.input?.uri?.toString() === scratch.uri.toString());
    if (created.length) await groups.close(created, true);
  }
}

async function checkCancelledToolRequest(provider, model, tool, recorded, control) {
  const source = new vscode.CancellationTokenSource();
  const delivered = Promise.withResolvers();
  const closed = Promise.withResolvers();
  const parts = [];
  const before = recorded.length;
  control.respond = (_entry, response) => {
    response.once('close', closed.resolve);
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write(sseBody([
      { choices: [{ delta: { content: 'before cancellation' } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_partial', type: 'function',
        function: { name: 'search', arguments: '{"q":"unfinished' } }] } }] },
    ]));
    // Keep the body open until the client aborts it.
  };
  const pending = provider.provideLanguageModelChatResponse(model,
    [vscode.LanguageModelChatMessage.User('cancel this request')], { tools: [tool] }, {
      report(part) {
        parts.push(part);
        if (part instanceof vscode.LanguageModelTextPart && part.value === 'before cancellation') delivered.resolve();
      },
    }, source.token).then(() => undefined, error => error);
  try {
    await within(delivered.promise, 'The host never received text before cancellation.');
    source.cancel();
    const failure = await within(pending, 'Cancelling the provider did not end the request.');
    assert.ok(failure instanceof vscode.CancellationError, 'Cancellation must retain the host cancellation error type.');
    await within(closed.promise, 'Cancellation did not close the Relay response.');
    assert.equal(parts.filter(part => part instanceof vscode.LanguageModelToolCallPart).length, 0,
      'An unfinished tool call must never be published on cancellation.');
    assert.equal(recorded.slice(before).filter(entry => entry.method === 'POST').length, 1,
      'Cancellation must not start another POST.');
  } finally {
    source.cancel();
    source.dispose();
    control.respond = undefined;
  }
}

async function checkReviewedToolBoundaries(provider, modelFor, recorded, control, token) {
  const tool = { name: 'nested', description: 'Read a nested object', inputSchema: {
    type: 'object', properties: { a: { type: 'object', properties: { a: { type: 'number' } } } }, required: ['a'],
  } };
  const claudeEvents = args => [
    { type: 'message_start', message: { id: 'msg_boundary', content: [] } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'visible text' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'boundary_call', name: 'nested', input: {} } },
    { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: args } },
    { type: 'content_block_stop', index: 1 },
  ];
  const cases = [
    { label: 'Responses nested replay carrier before a tool', model: 'mock-responses', tools: 0, fails: true,
      body: sseBody([
        { type: 'response.completed', response: { status: 'completed', output: [
          { type: 'reasoning', id: 'rs', encrypted_content: 'weavenet-replay:v1:AAAA', summary: [] },
          { ...RESPONSES_TOOL, name: 'nested', arguments: '{"a":{"a":1}}' },
        ] } },
      ]) },
    { label: 'Responses conflicting text after a pending tool', model: 'mock-responses', tools: 0, fails: true,
      body: sseBody([
        { type: 'response.output_item.done', output_index: 0, item: { ...RESPONSES_TOOL, name: 'nested', arguments: '{"a":{"a":1}}' } },
        { type: 'response.output_text.done', output_index: 1, content_index: 0, text: 'first' },
        { type: 'response.output_text.done', output_index: 1, content_index: 0, text: 'second' },
        { type: 'response.completed', response: { status: 'completed' } },
      ]) },
    { label: 'Chat tool ID changes mid-call', model: 'mock-chat', tools: 0, fails: true, body: sseBody([
      { choices: [{ index: 0, delta: { tool_calls: [
        { index: 0, id: 'call_a', function: { name: 'nested', arguments: '{"a":' } },
      ] } }] },
      { choices: [{ index: 0, delta: { tool_calls: [
        { index: 0, id: 'call_b', function: { arguments: '{"a":1}}' } },
      ] }, finish_reason: 'tool_calls' }] },
    ]) + 'data: [DONE]\n\n' },
    { label: 'Responses changes response ID after a completed tool', model: 'mock-responses', tools: 0, fails: true,
      body: sseBody([
        { type: 'response.created', response: { id: 'resp_a' } },
        { type: 'response.output_item.done', output_index: 0, item: { ...RESPONSES_TOOL, name: 'nested', arguments: '{"a":{"a":1}}' } },
        { type: 'response.completed', response: { id: 'resp_b', status: 'completed' } },
      ]) },
    { label: 'Claude tool arguments missing the delta type', model: 'mock-claude', tools: 0, fails: true,
      body: sseBody([...claudeEvents('{"a":{"a":1}}').map(event => event.type === 'content_block_delta'
        ? { ...event, delta: { partial_json: event.delta.partial_json } } : event),
      { type: 'message_delta', delta: { stop_reason: 'tool_use' } }, { type: 'message_stop' }]) },
    { label: 'Chat duplicate tool IDs', model: 'mock-chat', tools: 0, fails: true, body: sseBody([
      { choices: [{ delta: { tool_calls: [0, 1].map(index => ({ index, id: 'repeated', type: 'function',
        function: { name: 'nested', arguments: '{}' } })) }, finish_reason: 'tool_calls' }] },
    ]) + 'data: [DONE]\n\n' },
    { label: 'Responses mixed snapshots and deltas', model: 'mock-responses', tools: 0, text: 'First. Second.', body: sseBody([
      { type: 'response.output_item.done', output_index: 0, item: { type: 'message', id: 'm1', role: 'assistant', phase: 'commentary',
        content: [{ type: 'output_text', text: 'First. ' }] } },
      { type: 'response.output_text.delta', output_index: 1, item_id: 'm2', content_index: 0, delta: 'Second.' },
      { type: 'response.completed', response: { status: 'completed' } },
    ]) },
    { label: 'Responses terminal reasoning summary', model: 'mock-responses', tools: 0, summary: 'Visible summary', body: sseBody([
      { type: 'response.completed', response: { status: 'completed', output: [
        { type: 'reasoning', id: 'r1', summary: [{ type: 'summary_text', text: 'Visible summary' }] },
      ] } },
    ]) },
    { label: 'Chat append-only nested arguments', model: 'mock-chat', tools: 1, body: sseBody([
      ...['{"a":', '{"a":1}', '}'].map((fragment, index) => ({ choices: [{ delta: { tool_calls: [{ index: 0,
        ...(index === 0 ? { id: 'boundary_call' } : {}), function: { ...(index === 0 ? { name: 'nested' } : {}), arguments: fragment },
      }] } }] })), { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
    ]) + 'data: [DONE]\n\n' },
    { label: 'Claude missing stop reason', model: 'mock-claude', tools: 0, fails: true,
      body: sseBody([...claudeEvents('{"a":{"a":1}}'), { type: 'message_stop' }]) },
    { label: 'Claude unknown stop reason', model: 'mock-claude', tools: 0, fails: true,
      body: sseBody([...claudeEvents('{"a":{"a":1}}'), { type: 'message_delta', delta: { stop_reason: 'unknown_reason' } }, { type: 'message_stop' }]) },
    { label: 'Claude DONE with explicit tool_use', model: 'mock-claude', tools: 1,
      body: sseBody([...claudeEvents('{"a":{"a":1}}'), { type: 'message_delta', delta: { stop_reason: 'tool_use' } }]) + 'data: [DONE]\n\n' },
    { label: 'Claude overflowing tool input', model: 'mock-claude', tools: 0, fails: true,
      body: sseBody([...claudeEvents('{"a":{"a":1e999}}'), { type: 'message_delta', delta: { stop_reason: 'tool_use' } }, { type: 'message_stop' }]) },
    { label: 'Claude truncated tool input', model: 'mock-claude', tools: 0, fails: true,
      body: sseBody([...claudeEvents('{"a":{"a":'), { type: 'message_delta', delta: { stop_reason: 'max_tokens' } }, { type: 'message_stop' }]) },
  ];
  try {
    for (const test of cases) {
      const before = recorded.length;
      const parts = [];
      control.respond = (_entry, response) => {
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.end(test.body);
      };
      const pending = provider.provideLanguageModelChatResponse(modelFor(test.model),
        [vscode.LanguageModelChatMessage.User('Check tool boundaries')], { tools: [tool] }, { report: part => parts.push(part) }, token);
      if (test.fails) {
        await assert.rejects(pending, undefined, test.label);
        assert.ok(parts.every(part => !part.metadata?.weavenetProtocolReplay), `${test.label}: unexpected replay state`);
      } else await pending;
      const calls = parts.filter(part => part instanceof vscode.LanguageModelToolCallPart);
      assert.equal(calls.length, test.tools, test.label);
      if (calls.length) assert.deepEqual(calls[0].input, { a: { a: 1 } }, test.label);
      if (test.text) assert.equal(parts.filter(part => part instanceof vscode.LanguageModelTextPart).map(part => part.value).join(''), test.text, test.label);
      if (test.summary) assert.equal(parts.flatMap(part => part.value ?? []).join(''), test.summary, test.label);
      if (test.model === 'mock-claude') assert.equal(parts.filter(part => part instanceof vscode.LanguageModelTextPart).map(part => part.value).join(''), 'visible text', test.label);
      assert.equal(recorded.slice(before).filter(entry => entry.method === 'POST').length, 1, `${test.label}: no generation retry`);
    }
  } finally {
    control.respond = undefined;
  }
}

async function within(operation, message) {
  let timer;
  try {
    return await Promise.race([operation, new Promise((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(message)), 5_000);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { run };
