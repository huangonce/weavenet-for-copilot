// Local CPU benchmarks only: no Relay requests, credentials, or timing gates.
// Pass an alternate compiled out directory to compare an earlier build.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const Module = require('node:module');
// eslint-disable-next-line no-redeclare -- explicit import keeps the script independent of Node's global
const { performance } = require('node:perf_hooks');
const { createHash } = require('node:crypto');
const ts = require('typescript');

const root = path.resolve(__dirname, '..');
const compiledRoot = path.resolve(process.argv[2] || path.join(root, 'out'));
const mockPath = path.join(root, 'test/support/vscode.mock.ts');
const mock = new Module(mockPath);
mock.filename = mockPath;
mock.paths = Module._nodeModulePaths(path.dirname(mockPath));
mock._compile(ts.transpileModule(fs.readFileSync(mockPath, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2024 },
}).outputText, mockPath);

const originalLoad = Module._load;
let metadata, cache, chat, helpers, prefixes, canonical, replay, carrier, registry, schema, vision, responses, batches;
let convert, protocol, emitter, visionReplay;
try {
  Module._load = function (name, parent, isMain) {
    return name === 'vscode' ? mock.exports : originalLoad.call(this, name, parent, isMain);
  };
  metadata = require(path.join(compiledRoot, 'metadata/openrouterFallback.js'));
  cache = require(path.join(compiledRoot, 'metadata/metadataCache.js'));
  chat = require(path.join(compiledRoot, 'relay/openai.js'));
  helpers = require(path.join(compiledRoot, 'copilot/helpers.js'));
  prefixes = require(path.join(compiledRoot, 'copilot/claudePrefix.js'));
  canonical = require(path.join(compiledRoot, 'copilot/canonicalRequest.js'));
  replay = require(path.join(compiledRoot, 'copilot/replayConversion.js'));
  carrier = require(path.join(compiledRoot, 'copilot/hostReplayCarrier.js'));
  registry = require(path.join(compiledRoot, 'copilot/modelRegistry.js'));
  schema = require(path.join(compiledRoot, 'relay/schema.js'));
  vision = require(path.join(compiledRoot, 'copilot/visionBudget.js'));
  responses = require(path.join(compiledRoot, 'relay/responsesReplay.js'));
  batches = require(path.join(compiledRoot, 'copilot/toolResultImageNormalization.js'));
  convert = require(path.join(compiledRoot, 'copilot/convert.js'));
  protocol = require(path.join(compiledRoot, 'copilot/protocolState.js'));
  emitter = require(path.join(compiledRoot, 'copilot/responsePartEmitter.js'));
  visionReplay = require(path.join(compiledRoot, 'copilot/visionReplay.js'));
} finally {
  Module._load = originalLoad;
}

const stored = new Map();
cache.initMetadataCache({ globalState: { get: key => stored.get(key) }, subscriptions: [] });
const cases = [];

function measure(name, workload, operation, verify, rounds = 7, batch = 1) {
  for (let index = 0; index < 2; index++) verify(operation());
  global.gc?.();
  const samples = [];
  for (let index = 0; index < rounds; index++) {
    let result;
    const start = performance.now();
    for (let iteration = 0; iteration < batch; iteration++) result = operation();
    samples.push((performance.now() - start) / batch);
    verify(result);
  }
  const sorted = [...samples].sort((a, b) => a - b);
  cases.push({ name, workload, rounds, batch, medianMs: sorted[Math.floor(rounds / 2)],
    minMs: sorted[0], maxMs: sorted.at(-1), samplesMs: samples });
}

for (const [count, size, bareOnly] of [[500, 1_000, false], [2_000, 10_000, true]]) {
  const entries = Array.from({ length: size }, (_, index) => ({
    id: `model-${index}`, fullId: `vendor/model-${index}`, contextWindow: 128_000 + index, toolCalling: true,
  }));
  stored.set(metadata.OPENROUTER_CACHE_KEY, { data: entries, fetchedAt: Date.now() });
  const models = Array.from({ length: count }, (_, index) => {
    const id = `${bareOnly || index % 2 ? '' : 'vendor/'}model-${(index * 17) % size}`;
    return { id, upstreamId: id, pickerId: id, apiType: 'chat-completions', catalogSource: 'discovery' };
  });
  measure(`metadata-${count}x${size}`, { models: count, catalogEntries: size, bareOnly },
    () => metadata.enrichModelsWithOpenRouter(models), result => {
      assert.equal(result.length, count);
      result.forEach((model, index) => {
        assert.equal(model.contextWindow, 128_000 + (index * 17) % size);
        assert.equal(model.toolCalling, true);
      });
    });
}

function toolCase(name, content, fragmentUnits, batch = 1) {
  const argumentsValue = JSON.stringify({ content });
  const lines = [];
  for (let offset = 0; offset < argumentsValue.length; offset += fragmentUnits) {
    lines.push(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0,
      ...(offset === 0 ? { id: 'call', function: { name: 'write_file', arguments: argumentsValue.slice(offset, offset + fragmentUnits) } }
        : { function: { arguments: argumentsValue.slice(offset, offset + fragmentUnits) } }),
    }] } }] })}`);
  }
  lines.push('data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}');
  measure(name, { argumentBytes: Buffer.byteLength(argumentsValue), fragments: lines.length - 1, fragmentUnits }, () => {
    let emitted;
    const pending = new Map();
    const state = { responseParts: 0, started: false, sawFinishReason: false };
    const callbacks = { onContent() {}, onReasoning() {}, onToolCall(call) { emitted = call; } };
    // Builds before 1.3.7 exported a line parser instead of the payload handler.
    if (chat.processOpenAISseLine) for (const line of lines) chat.processOpenAISseLine(line, pending, callbacks, state);
    else {
      for (const line of lines) chat.processOpenAISseData(line.slice(6), pending, callbacks, state);
      chat.flushToolCalls(pending, callbacks, state);
    }
    return emitted;
  }, call => {
    assert.equal(call.id, 'call');
    assert.equal(call.function.arguments, argumentsValue);
  }, 5, batch);
}
toolCase('tool-small', 'x'.repeat(256), 64, 5_000);
toolCase('tool-ascii-1MiB', 'x'.repeat(1024 * 1024), 128);
toolCase('tool-cjk-1MiB', '汉'.repeat(Math.floor(1024 * 1024 / 3)), 128);

for (const [name, value] of [
  ['ascii', 'const value = 42;\n'.repeat(16_384)],
  ['mixed', 'Hello 世界 かな 한글 😀\n'.repeat(8_192)],
]) {
  const expected = helpers.estimateTextTokens(value);
  measure(`token-count-${name}`, { utf8Bytes: Buffer.byteLength(value), estimatedTokens: expected },
    () => helpers.estimateTextTokens(value), result => assert.equal(result, expected));
}

for (const turns of [32, 128, 256]) {
  const request = { system: [{ type: 'text', text: 'Stable system' }], messages: [] };
  const snapshot = { messages: [] };
  for (let index = 0; index < turns; index++) {
    request.messages.push({ role: 'user', content: [{ type: 'text', text: 'x'.repeat(4096) }] });
    const prefix = prefixes.claudePrefix(request);
    const blocks = [{ type: 'thinking', thinking: 'thought', signature: `signature-${index}` }, { type: 'text', text: 'reply' }];
    request.messages.push({ role: 'assistant', content: blocks });
    snapshot.messages.push({ content: [{ kind: 'thinking', protocolReplay: {
      version: 1, apiType: 'messages', identity: 'same', displayText: 'reply', claude: blocks, claudePrefix: prefix,
    } }] });
  }
  const expected = prefixes.claudePrefix(request);
  measure(`claude-prefix-${turns}-turns`, { turns, wireBytes: Buffer.byteLength(JSON.stringify(request)) },
    // Older builds computed the next prefix in a separate pass after validation.
    () => prefixes.validateClaudePrefixes(snapshot, request, 'same') ?? prefixes.claudePrefix(request),
    result => assert.deepEqual(result, expected));
}

const { LanguageModelChatMessage, LanguageModelDataPart, LanguageModelToolCallPart, LanguageModelThinkingPart } = mock.exports;
const image = Buffer.alloc(4 * 1024 * 1024, 42);
const imageMessages = [LanguageModelChatMessage.User([new LanguageModelDataPart(image, 'image/png')])];
measure('image-snapshot', { bytes: image.length }, () => canonical.snapshotChatRequest(imageMessages),
  result => assert.deepEqual(Buffer.from(result.messages[0].content[0].base64, 'base64'), image));

const input = { rows: Array.from({ length: 1024 }, (_, i) => ({ label: `row ${i}`, value: i, selected: true })) };
const toolMessages = [LanguageModelChatMessage.Assistant([new LanguageModelToolCallPart('call', 'lookup', input)])];
const inputJson = JSON.stringify(input);
measure('tool-snapshot', { rows: input.rows.length }, () => canonical.snapshotChatRequest(toolMessages),
  result => assert.equal(result.messages[0].content[0].inputJson, inputJson));

const identity = 'a'.repeat(64);
const history = Array.from({ length: 128 }, (_, i) => {
  const call = new LanguageModelToolCallPart(`call_${i}`, 'lookup', { i, content: 'x'.repeat(4096) });
  const saved = carrier.hostReplayMetadata({ weavenetProtocolReplay: {
    version: 1, apiType: 'responses', identity, displayText: '',
    responses: [{ type: 'function_call', call_id: call.callId, name: call.name, arguments: JSON.stringify(call.input) }],
  } });
  return LanguageModelChatMessage.Assistant([call, new LanguageModelThinkingPart('', saved.id, saved.metadata)]);
});
measure('responses-tool-history', { turns: history.length }, () => {
  const snapshot = canonical.snapshotChatRequest(history);
  return snapshot.messages.map(message => replay.matchingReplayStates(message, 'responses', identity));
}, result => result.forEach((states, i) => assert.equal(states[0].responses[0].call_id, `call_${i}`)), 7, 5);

const http = require(path.join(compiledRoot, 'relay/http.js'));
const streamChunk = Buffer.from('data: {"choices":[{"delta":{"content":"token"}}]}\n\n');
async function measureStream() {
  const chunks = 20_000;
  const samples = [];
  for (let round = 0; round < 9; round++) {
    let remaining = chunks;
    let events = 0;
    const reader = { read: async () => remaining-- > 0 ? { value: streamChunk, done: false } : { value: undefined, done: true },
      cancel: async () => {}, releaseLock() {} };
    const token = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) };
    global.gc?.();
    const start = performance.now();
    await http.readSseStream({ body: { getReader: () => reader } },
      { protocol: 'OpenAI', idleTimeoutMs: 60_000, token, onEventData: () => { events++; return false; } });
    if (round >= 2) samples.push(performance.now() - start);
    assert.equal(events, chunks);
  }
  const sorted = [...samples].sort((a, b) => a - b);
  cases.push({ name: 'sse-transport', workload: { chunks }, rounds: samples.length, batch: 1,
    medianMs: sorted[3], minMs: sorted[0], maxMs: sorted.at(-1), samplesMs: samples });
}

const directory = Array.from({ length: 2_000 }, (_, index) => {
  const id = `model-${String((index * 17) % 2000).padStart(4, '0')}`;
  return { id, upstreamId: id, pickerId: id, apiType: 'responses', catalogSource: 'discovery' };
});
const config = { apiType: 'responses', includeModels: [], excludeModels: [], models: [], modelMetadataEnabled: false };
measure('catalog-assembly', { models: directory.length }, () => registry.assembleModelCatalog(config, directory), result => {
  assert.equal(result.length, directory.length);
  result.forEach((model, index) => assert.equal(model.pickerId, `model-${String(index).padStart(4, '0')}`));
});

const required = Array.from({ length: 2000 }, (_, index) => `field_${index}`);
const properties = Object.fromEntries(required.map(name => [name, { type: 'string', markdownDescription: name }]));
const toolSchema = { type: 'object', properties, required: required.slice().reverse() };
measure('strict-tool-schema', { fields: required.length },
  () => schema.toStrictJsonSchema(schema.sanitizeJsonSchema(toolSchema)), result => {
    assert.deepEqual(result.required, toolSchema.required);
    assert.equal(result.additionalProperties, false);
    assert.deepEqual(Object.keys(result.properties), required);
    assert.equal(result.properties.field_0.type, 'string');
  });

const pairedTools = canonical.snapshotChatRequest(Array.from({ length: 512 }, (_, index) => [
  LanguageModelChatMessage.Assistant([new LanguageModelToolCallPart(`id${index}`, 'read', {})]),
  LanguageModelChatMessage.User([new mock.exports.LanguageModelToolResultPart(`id${index}`, [new mock.exports.LanguageModelTextPart('ok')])]),
]).flat());
measure('ordered-tool-pairs', { pairs: 512 }, () => batches.normalizeToolResultBatches(pairedTools),
  result => assert.deepEqual(result.messages, pairedTools.messages), 7, 20);

const description = '窗口 A😀 "ok"\n'.repeat(1024);
measure('vision-description', { bytes: Buffer.byteLength(description), tokens: 256 },
  () => vision.truncateVisionDescription(description, 256, JSON.stringify), result => {
    assert.ok(helpers.estimateTextTokens(result) <= 256);
    assert.ok(JSON.parse(result).endsWith('…'));
  });

const text = 'x'.repeat(1024);
measure('responses-part-completion', { parts: 128, bytesPerPart: text.length }, () => {
  const collector = new responses.ResponsesReplayCollector();
  for (let i = 0; i < 128; i++) {
    collector.consume({ type: 'response.output_text.done', output_index: 0, item_id: 'msg', content_index: i, text });
  }
  return collector.finish();
}, result => {
  assert.equal(result.length, 1);
  assert.equal(result[0].content.length, 128);
  for (const part of result[0].content) assert.equal(part.text, text);
}, 7, 20);

const adjacent = canonical.snapshotChatRequest(Array.from({ length: 1024 }, (_, i) => LanguageModelChatMessage.User(`chunk ${i}`)));
measure('claude-adjacent-messages', { messages: adjacent.messages.length },
  () => convert.convertClaudeMessages(adjacent, { supportsImageInput: false }), result => {
    assert.equal(result.messages.length, 1);
    result.messages[0].content.forEach((part, i) => assert.equal(part.text, `chunk ${i}`));
    assert.equal(result.messages[0].content.length, adjacent.messages.length);
  }, 7, 5);

const conversation = canonical.snapshotChatRequest(Array.from({ length: 512 }, (_, i) => [
  LanguageModelChatMessage.User(`question ${i}`), LanguageModelChatMessage.Assistant(`answer ${i}`),
]).flat());
for (const [name, convertHistory] of [
  ['chat', () => convert.convertMessages(conversation, false, true, true, identity)],
  ['responses', () => convert.convertResponsesInput(conversation, false, true, true, false, identity).input],
]) {
  measure(`${name}-text-history`, { messages: conversation.messages.length }, convertHistory, result => {
    assert.equal(result.length, conversation.messages.length);
    assert.equal(result[0].content, 'question 0');
    const last = result.at(-1).content;
    assert.equal(typeof last === 'string' ? last : last[0].text, 'answer 511');
  }, 7, 20);
}

const toolArgument = JSON.stringify({ body: 'x'.repeat(512 * 1024) });
const turn = { version: 1, apiType: 'responses', identity, displayText: '',
  responses: [{ type: 'function_call', call_id: 'call', name: 'write_file', arguments: toolArgument }] };
measure('responses-tool-publication', { bytes: Buffer.byteLength(toolArgument) }, () => {
  const parts = [];
  const output = new emitter.ResponsePartEmitter({ report: part => parts.push(part) });
  protocol.publishProtocolTurn(output, { isCancellationRequested: false }, turn, true);
  return parts;
}, parts => {
  assert.equal(parts.length, 2);
  assert.deepEqual(carrier.decodeHostReplayMetadata(parts[0].metadata.encrypted_content).weavenetProtocolReplay, turn);
  assert.equal(parts[1].callId, 'call');
  assert.equal(JSON.stringify(parts[1].input), toolArgument);
});

const captions = Array.from({ length: 4 }, (_, i) => ({ key: String(i).repeat(64), text: `image ${i} ` + 'x'.repeat(4096) }));
const visionHistory = canonical.snapshotChatRequest(Array.from({ length: 128 }, () =>
  LanguageModelChatMessage.Assistant([new LanguageModelThinkingPart('', undefined, {
    weavenetVisionReplay: { version: 1, identity, entries: captions },
  })])));
measure('vision-history', { turns: 128, imagesPerTurn: captions.length },
  () => visionReplay.collectVisionReplayEntries(visionHistory, identity), result => {
    assert.equal(result.size, captions.length);
    for (const entry of captions) assert.equal(result.get(entry.key), entry.text);
  }, 7, 5);

const sourceHashes = Object.fromEntries(['metadata/openrouterFallback.js', 'relay/openai.js', 'copilot/helpers.js', 'copilot/claudePrefix.js',
  'relay/http.js', 'relay/replayState.js', 'utf8.js', ...(fs.existsSync(path.join(compiledRoot, 'relay/toolArguments.js')) ? ['relay/toolArguments.js'] : []),
  'copilot/modelRegistry.js', 'relay/models.js', 'relay/schema.js', 'copilot/visionBudget.js', 'relay/responsesReplay.js',
  'copilot/toolResultImageNormalization.js', 'copilot/convert.js', 'copilot/protocolState.js', 'copilot/responsePartEmitter.js', 'copilot/visionReplay.js',
  'copilot/canonicalRequest.js', 'copilot/replayConversion.js', 'copilot/hostReplayCarrier.js'].map(file =>
  [file, createHash('sha256').update(fs.readFileSync(path.join(compiledRoot, file))).digest('hex')]));
measureStream().then(() => process.stdout.write(JSON.stringify({ node: process.version, platform: process.platform, arch: process.arch,
  cpu: os.cpus()[0]?.model, warmups: 2, compiledRoot, sourceHashes, cases }, null, 2) + '\n'));
