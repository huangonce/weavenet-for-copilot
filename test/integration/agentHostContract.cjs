'use strict';

// Runs the real MIT-licensed VS Code translation and renderer handler, not a
// protocol replica. Only service/DI and byte-buffer dependencies are substituted.
const assert = require('node:assert/strict');
// eslint-disable-next-line no-redeclare -- explicit import keeps the script independent of Node's global
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

const COMMIT = 'fd90a6deb021003d28f232fd2199a70348aa3d28';
const SOURCE_FILES = Object.freeze({
  byokResponsesTranslation: {
    path: 'src/vs/platform/agentHost/node/copilot/byokResponsesTranslation.ts',
    sha256: '067c16266408580348d13abb3397f3f729dc19dd1311b5880c7e5d4b727c402c',
  },
  agentHostByokLmHandler: {
    path: 'src/vs/workbench/contrib/chat/browser/agentSessions/agentHost/agentHostByokLmHandler.ts',
    sha256: '030e2b1bf36fea015ac41569fdc6e3cd067dc83880288d01f3d75e0011e93cf3',
  },
  languageModels: {
    path: 'src/vs/workbench/contrib/chat/common/languageModels.ts',
    sha256: '9adcdf70a3efac8ffc4eefbd7f60ea634309fcc48c04f7ba80fcc2f70e1dccee',
  },
  agentHostByokLm: {
    path: 'src/vs/platform/agentHost/common/agentHostByokLm.ts',
    sha256: '17ee0e69ff465282c455e2ea35ce4d883cb86d38b68855bdd40e71ad5dca592f',
  },
  chatSessionsService: {
    path: 'src/vs/workbench/contrib/chat/common/chatSessionsService.ts',
    sha256: '25b5f02efc9e3ee7e88d8add6df04f0f154338badd426ada51f98defd9601670',
  },
});
const FIXTURES = path.join(__dirname, 'fixtures', 'vscode-agent-host');
const ChatMessageRole = Object.freeze({ System: 0, User: 1, Assistant: 2 });
const ChatImageMimeType = Object.freeze({ PNG: 'image/png', JPEG: 'image/jpeg', GIF: 'image/gif', WEBP: 'image/webp', BMP: 'image/bmp' });

// Exact bytes from https://github.com/microsoft/vscode/blob/<COMMIT>/<spec.path>.
// Read-only .ts.txt fixtures keep host tests independent of network and credentials.
async function sourceFile(name, { fixtureDir = FIXTURES }) {
  const spec = SOURCE_FILES[name];
  const source = await fs.readFile(path.join(fixtureDir, `${name}.ts.txt`));
  const actual = crypto.createHash('sha256').update(source).digest('hex');
  assert.equal(actual, spec.sha256, `Pinned official source integrity mismatch: ${name}. Restore ${spec.path} from microsoft/vscode@${COMMIT}.`);
  return source.toString('utf8');
}

function evaluate(name, source, imports) {
  const compiled = ts.transpileModule(source, {
    fileName: `${name}.ts`,
    reportDiagnostics: true,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, experimentalDecorators: true },
  });
  const errors = compiled.diagnostics?.filter(diagnostic => diagnostic.category === ts.DiagnosticCategory.Error) ?? [];
  assert.equal(errors.length, 0, ts.formatDiagnosticsWithColorAndContext(errors, {
    getCanonicalFileName: value => value, getCurrentDirectory: () => __dirname, getNewLine: () => '\n',
  }));
  const mod = { exports: {} };
  // Execute in this realm so DTO prototypes and Error instanceof checks are real.
  const run = vm.runInThisContext(`(function(require,module,exports){${compiled.outputText}\n})`, { filename: `official/${COMMIT}/${name}.js` });
  run(specifier => {
    assert.ok(Object.hasOwn(imports, specifier), `Unstubbed official runtime dependency: ${specifier}`);
    return imports[specifier];
  }, mod, mod.exports);
  return mod.exports;
}

// Compile only the specified pure declarations from the verified workbench
// modules. Importing entire modules would initialize unrelated VS Code services.
function officialFunctions(name, source, names) {
  const file = ts.createSourceFile(`${name}.ts`, source, ts.ScriptTarget.Latest);
  const functions = file.statements.filter(statement =>
    ts.isFunctionDeclaration(statement) && names.includes(statement.name?.text));
  assert.equal(functions.length, names.length, `Missing pinned helpers in ${name}`);
  const helpers = evaluate(name, functions.map(statement => statement.getText(file)).join('\n'), {});
  for (const key of names) assert.equal(typeof helpers[key], 'function', `Missing official export ${key}`);
  return helpers;
}

function sessionTypes(source) {
  const file = ts.createSourceFile('chatSessionsService.ts', source, ts.ScriptTarget.Latest);
  const namespace = file.statements.find(statement => ts.isModuleDeclaration(statement) && statement.name.text === 'SessionType');
  assert.ok(namespace?.body && ts.isModuleBlock(namespace.body), 'Missing official SessionType namespace');
  for (const statement of namespace.body.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    const declaration = statement.declarationList.declarations.find(entry => entry.name.getText(file) === 'AgentHostCopilot');
    if (!declaration) continue;
    assert.ok(declaration.initializer && ts.isStringLiteral(declaration.initializer));
    return { AgentHostCopilot: declaration.initializer.text };
  }
  assert.fail('Missing official SessionType.AgentHostCopilot');
}

function bufferServices() {
  return {
    decodeBase64: value => {
      // VS Code's decoder rejects invalid alphabet characters, unlike Buffer.from.
      if (typeof value !== 'string' || /[^A-Za-z0-9+/=]/.test(value)) throw new Error('Invalid base64');
      return Buffer.from(value, 'base64');
    },
    VSBuffer: { fromString: value => Buffer.from(value, 'utf8') },
  };
}

async function loadOfficialAgentHost(options = {}) {
  const [translationSource, handlerSource, modelsSource, byokSource, sessionsSource] = await Promise.all([
    sourceFile('byokResponsesTranslation', options), sourceFile('agentHostByokLmHandler', options),
    sourceFile('languageModels', options), sourceFile('agentHostByokLm', options), sourceFile('chatSessionsService', options),
  ]);
  const { getModelContextWindowTotal } = officialFunctions('languageModels', modelsSource, ['getModelContextWindowTotal']);
  const byok = officialFunctions('agentHostByokLm', byokSource, ['getByokLmSelectionModelId', 'getByokLmAgentModelId']);
  const SessionType = sessionTypes(sessionsSource);
  const translation = evaluate('byokResponsesTranslation', translationSource, {
    '../../../../base/common/buffer.js': bufferServices(),
  });
  const decorator = () => {};
  const { AgentHostByokLmHandler } = evaluate('agentHostByokLmHandler', handlerSource, {
    '../../../../../../base/common/lifecycle.js': { Disposable: class {} },
    '../../../../../../base/common/event.js': {},
    '../../../../../../base/common/buffer.js': bufferServices(),
    '../../../../../../platform/agentHost/common/agentHostByokLm.js': byok,
    '../../../../../../platform/contextkey/common/contextkey.js': { IContextKeyService: decorator },
    '../../../../../../platform/log/common/log.js': { ILogService: decorator },
    '../../../../../services/chat/common/chatEntitlementService.js': {
      IChatEntitlementService: decorator, ChatEntitlementContextKeys: { clientByokEnabled: { key: 'clientByokEnabled' } },
    },
    '../../../common/languageModels.js': { ILanguageModelsService: decorator, ChatMessageRole, ChatImageMimeType, getModelContextWindowTotal },
    '../../../common/chatSessionsService.js': { SessionType },
  });
  for (const name of ['responsesRequestToBridge', 'bridgeResultToResponsesBody', 'bridgeResultToResponsesSseFrames']) {
    assert.equal(typeof translation[name], 'function', `Official contract export missing: ${name}`);
  }
  for (const name of ['chat', 'listModels', '_toChatMessages', '_encodeReasoningMetadata', '_decodeReasoningMetadata', '_decodeUsage']) {
    assert.equal(typeof AgentHostByokLmHandler.prototype[name], 'function', `Official handler method missing: ${name}`);
  }

  function createHandler({
    sendChatRequest = () => assert.fail('Expected model enumeration only'),
    vendor = 'weavenet', modelId = 'fixture-model', warn = () => {},
    models = [{ vendor, id: modelId, isBYOK: true }], hidden = new Set(), clientByokEnabled = true,
  } = {}) {
    const catalog = new Map(models.map(metadata => [metadata.identifier ?? `${metadata.vendor}/${metadata.id}`, metadata]));
    // Bypass constructor subscription/DI wiring only. Every chat, metadata,
    // message, usage and option conversion runs the original unmodified methods.
    const handler = Object.create(AgentHostByokLmHandler.prototype);
    handler._chatEntitlementService = { clientByokEnabled };
    handler._logService = { warn };
    handler._languageModelsService = {
      lookupLanguageModel: identifier => catalog.get(identifier),
      getLanguageModelIds: () => [...catalog.keys()],
      isModelHidden: identifier => hidden.has(identifier),
      sendChatRequest,
    };
    return handler;
  }
  return { ...translation, createHandler, getModelContextWindowTotal, ChatMessageRole, ChatImageMimeType, commit: COMMIT };
}

function responseFromParts(parts, result = Promise.resolve()) {
  return {
    stream: (async function* () { yield* parts; })(),
    result,
  };
}

function parseSseFrames(frames) {
  return frames.map(frame => {
    const event = /^event: (.+)$/m.exec(frame)?.[1];
    const data = /^data: (.+)$/m.exec(frame)?.[1];
    assert.ok(event && data, 'Official SSE frame must contain event and data.');
    const value = JSON.parse(data);
    assert.equal(value.type, event);
    return value;
  });
}

module.exports = { COMMIT, SOURCE_FILES, FIXTURES, loadOfficialAgentHost, responseFromParts, parseSseFrames };
