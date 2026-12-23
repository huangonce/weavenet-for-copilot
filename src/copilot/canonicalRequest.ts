import { types as utilTypes } from 'node:util';
import { isHostThinkingPart } from './hostApi';
import { decodeHostReplayMetadata, HOST_REPLAY_PREFIX } from './hostReplayCarrier';
import * as vscode from 'vscode';
import type { ProtocolReplayState } from '../relay/replayState';
import { MAX_PROTOCOL_REPLAY_BYTES, MAX_PROTOCOL_REPLAY_ITEMS, PROTOCOL_REPLAY_METADATA_KEY } from '../relay/replayState';
import { isVisionReplayState, MAX_VISION_REPLAY_BYTES, VISION_REPLAY_METADATA_KEY } from '../relay/visionReplay';
import type { VisionReplayState } from '../relay/visionReplay';
import { tokenLimit } from '../relay/tokenLimits';
import { isRecord } from '../json';
import { t } from '../l10n';
import { exceedsUtf8Bytes, jsonStringBytes } from '../utf8';
import { isReasoningEffort } from '../relay/openaiCapabilities';
import type { ReasoningEffort } from '../relay/types';

const SYSTEM_ROLE = 3;
// Long agent sessions need far more than 512 messages; the total text, tool JSON
// and part budgets below are the real amplification guards.
const MAX_MESSAGES = 2_048;
const MAX_PARTS = 8_192;
const MAX_TOOLS = 128;
const MAX_JSON_NODES = 16_384;
const MAX_JSON_PROPERTIES = 65_536;
const MAX_JSON_DEPTH = 24;
const MAX_CALL_ID_BYTES = 512;
const MAX_TOOL_NAME_BYTES = 512;
const MAX_TOOL_DESCRIPTION_BYTES = 1024 * 1024;
const MAX_TOOL_JSON_STRING_BYTES = 1024 * 1024;
const MAX_TOOL_JSON_KEY_BYTES = 16 * 1024;
const MAX_MIME_TYPE_BYTES = 256;
const MAX_MESSAGE_NAME_BYTES = 512;
const MAX_TEXT_BYTES = 4 * 1024 * 1024;
const MAX_TOOL_JSON_BYTES = 4 * 1024 * 1024;
const MAX_TOTAL_TOOL_DEFINITION_BYTES = 4 * 1024 * 1024;
const MAX_TOTAL_TEXT_BYTES = 16 * 1024 * 1024;
const MAX_TOTAL_TOOL_JSON_BYTES = 16 * 1024 * 1024;
const MAX_REASONING_SUMMARIES = 1_024;
export const MAX_VISION_IMAGES = 8;
const MAX_VISION_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_VISION_TOTAL_IMAGE_BYTES = 20 * 1024 * 1024;
const IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);
const RESPONSES_REASONING_METADATA_KEY = 'weavenetResponsesReasoning';

const SNAPSHOT_BRAND: unique symbol = Symbol('CanonicalChatRequestSnapshot');

export type CanonicalMessageRole = 'user' | 'assistant' | 'system';

export interface CanonicalTextPart {
  readonly kind: 'text';
  readonly value: string;
}

export interface CanonicalDataPart {
  readonly kind: 'data';
  readonly mimeType: string;
  readonly base64: string;
  readonly byteLength: number;
}

export interface CanonicalToolCallPart {
  readonly kind: 'toolCall';
  readonly callId: string;
  readonly name: string;
  readonly inputJson: string;
}

export interface CanonicalToolResultPart {
  readonly kind: 'toolResult';
  readonly callId: string;
  readonly content: readonly CanonicalToolResultContentPart[];
}

export interface CanonicalThinkingPart {
  readonly kind: 'thinking';
  readonly value: string;
  readonly id?: string;
  readonly encryptedContent?: string;
  readonly protocolReplay?: ProtocolReplayState;
  readonly visionReplay?: VisionReplayState;
  readonly summary: readonly CanonicalReasoningSummary[];
}

export interface CanonicalReasoningSummary {
  readonly type: 'summary_text';
  readonly text: string;
}

export type CanonicalToolResultContentPart = CanonicalTextPart | CanonicalDataPart;
export type CanonicalInputPart =
  | CanonicalTextPart
  | CanonicalDataPart
  | CanonicalToolCallPart
  | CanonicalToolResultPart
  | CanonicalThinkingPart;

export interface CanonicalChatMessage {
  readonly role: CanonicalMessageRole;
  readonly content: readonly CanonicalInputPart[];
  readonly name?: string;
}

export interface CanonicalChatRequestSnapshot {
  readonly [SNAPSHOT_BRAND]: true;
  readonly messages: readonly CanonicalChatMessage[];
  readonly hasImages: boolean;
}

export interface CanonicalChatResponseOptions {
  readonly tools?: readonly vscode.LanguageModelChatTool[];
  readonly toolMode: vscode.LanguageModelChatToolMode;
  readonly modelOptions?: Readonly<Record<string, unknown>>;
  readonly contextSize?: number;
  readonly configuredReasoningEffort?: ReasoningEffort;
  readonly includeEncryptedThinking?: boolean;
}

interface JsonBudget {
  jsonNodes: number;
  jsonProperties: number;
  toolJsonBytes: number;
}

interface SnapshotState extends JsonBudget {
  parts: number;
  imageCount: number;
  imageBytes: number;
  textBytes: number;
}

export function snapshotChatRequest(
  rawMessages: readonly vscode.LanguageModelChatRequestMessage[],
): CanonicalChatRequestSnapshot {
  const messageValues = readDenseArray(rawMessages, 'The message list', MAX_MESSAGES);
  const state: SnapshotState = {
    ...newJsonBudget(),
    parts: 0,
    imageCount: 0,
    imageBytes: 0,
    textBytes: 0,
  };
  const messages = messageValues.map((raw, index) => snapshotMessage(raw, index, state));
  return Object.freeze({
    [SNAPSHOT_BRAND]: true as const,
    messages: Object.freeze(messages),
    hasImages: state.imageCount > 0,
  });
}

export function snapshotChatResponseOptions(
  rawOptions: vscode.ProvideLanguageModelChatResponseOptions,
): CanonicalChatResponseOptions {
  assertHostRecord(rawOptions, 'The response options');
  const rawTools = readHostProperty(rawOptions, 'tools', 'The response options');
  const rawToolMode = readHostProperty(rawOptions, 'toolMode', 'The response options');
  const tools = rawTools === undefined || rawTools === null
    ? undefined
    : snapshotTools(rawTools);
  if (
    rawToolMode !== undefined
    && rawToolMode !== null
    && rawToolMode !== vscode.LanguageModelChatToolMode.Auto
    && rawToolMode !== vscode.LanguageModelChatToolMode.Required
  ) {
    throw new vscode.LanguageModelError('The response tool mode is invalid and cannot be sent safely.');
  }
  const selectedOptions = snapshotSelectedModelOptions(rawOptions);
  const includeEncryptedThinking = readHostProperty(rawOptions, 'includeEncryptedThinking', 'The response options');
  if (includeEncryptedThinking !== undefined && typeof includeEncryptedThinking !== 'boolean') {
    throw new vscode.LanguageModelError('The response includeEncryptedThinking option must be a boolean.');
  }
  return Object.freeze({
    ...(tools === undefined ? {} : { tools }),
    toolMode: rawToolMode ?? vscode.LanguageModelChatToolMode.Auto,
    ...selectedOptions,
    ...(includeEncryptedThinking === undefined ? {} : { includeEncryptedThinking }),
  });
}

export function createCanonicalSnapshot(
  messages: readonly CanonicalChatMessage[],
): CanonicalChatRequestSnapshot {
  const frozenMessages = Object.freeze([...messages]);
  return Object.freeze({
    [SNAPSHOT_BRAND]: true as const,
    messages: frozenMessages,
    hasImages: frozenMessages.some((message) => message.content.some((part) =>
      isCanonicalImagePart(part)
      || (part.kind === 'toolResult' && part.content.some(isCanonicalImagePart)))),
  });
}

export function dataPartBytes(part: CanonicalDataPart): Uint8Array {
  const decoded = Buffer.from(part.base64, 'base64');
  return new Uint8Array(decoded.buffer, decoded.byteOffset, decoded.byteLength);
}

export function isCanonicalImagePart(part: CanonicalInputPart | CanonicalToolResultContentPart): part is CanonicalDataPart {
  return part.kind === 'data' && part.mimeType.startsWith('image/');
}

export function normalizeImageMediaType(value: string): string | undefined {
  const type = value.trim().toLowerCase();
  if (type === 'image/jpg') return 'image/jpeg';
  return IMAGE_TYPES.has(type) ? type : undefined;
}

export function canonicalToolInput(part: CanonicalToolCallPart): unknown {
  return JSON.parse(part.inputJson) as unknown;
}

function snapshotMessage(raw: unknown, index: number, state: SnapshotState): CanonicalChatMessage {
  assertHostRecord(raw, `Message ${index + 1}`);
  const roleValue = readHostProperty(raw, 'role', `Message ${index + 1}`);
  const contentValue = readHostProperty(raw, 'content', `Message ${index + 1}`);
  const nameValue = readHostProperty(raw, 'name', `Message ${index + 1}`);
  const role = snapshotRole(roleValue);
  if (nameValue !== undefined) assertBoundedString(nameValue, 'Message name', MAX_MESSAGE_NAME_BYTES, true);
  const rawParts = readDenseArray(contentValue, `Message ${index + 1} content`, MAX_PARTS - state.parts);
  state.parts += rawParts.length;
  const content: CanonicalInputPart[] = [];
  for (let i = 0; i < rawParts.length; i++) {
    const part = snapshotPart(rawParts[i], state, `Message ${index + 1} part ${i + 1}`, role);
    if (part) content.push(part);
  }
  return Object.freeze({
    role,
    content: Object.freeze(content),
    ...(nameValue === undefined ? {} : { name: nameValue }),
  });
}

function snapshotRole(value: unknown): CanonicalMessageRole {
  if (value === vscode.LanguageModelChatMessageRole.User) return 'user';
  if (value === vscode.LanguageModelChatMessageRole.Assistant) return 'assistant';
  if (value === SYSTEM_ROLE) return 'system';
  throw new vscode.LanguageModelError('This message role is not supported and cannot be sent safely.');
}

function snapshotPart(raw: unknown, state: SnapshotState, subject: string, role: CanonicalMessageRole): CanonicalInputPart | undefined {
  assertNotProxy(raw, subject);
  if (raw instanceof vscode.LanguageModelTextPart) return snapshotTextPart(raw, subject, state);
  if (raw instanceof vscode.LanguageModelDataPart) {
    const mime = readHostProperty(raw, 'mimeType', subject);
    if (role === 'assistant' && mime === 'usage') return;
    return snapshotDataValues(readHostProperty(raw, 'data', subject), mime, state, subject);
  }
  if (raw instanceof vscode.LanguageModelToolCallPart) {
    const { callId, name, input } = readToolCallPart(raw, state, subject);
    return Object.freeze({ kind: 'toolCall', callId, name, inputJson: JSON.stringify(input) });
  }
  if (raw instanceof vscode.LanguageModelToolResultPart) return snapshotToolResultPart(raw, state, subject);
  if (isHostThinkingPart(raw)) return snapshotThinkingPart(raw, state, subject);
  return snapshotStructuralImagePart(raw, state, subject);
}

function snapshotTextPart(raw: vscode.LanguageModelTextPart, subject: string, state: SnapshotState): CanonicalTextPart {
  const value = readHostProperty(raw, 'value', subject);
  // Empty text parts are API-legal: tool-call-only assistant turns and tools returning '' produce them.
  consumeTextBudget(state, value, `${subject} text`);
  return Object.freeze({ kind: 'text' as const, value });
}

function snapshotStructuralImagePart(raw: unknown, state: SnapshotState, subject: string): CanonicalDataPart {
  assertRecordPrototype(raw, subject);
  const allowed = new Set(['mimeType', 'mime_type', 'mediaType', 'data', 'value', 'bytes']);
  if (Object.keys(raw).some(key => !allowed.has(key))) throw unsupportedPartError(subject);
  const mime = readSingleAlias(raw, ['mimeType', 'mime_type', 'mediaType'], subject);
  const data = readSingleAlias(raw, ['data', 'value', 'bytes'], subject);
  if (typeof mime !== 'string' || !mime.trim().toLowerCase().startsWith('image/')) throw unsupportedPartError(subject);
  return snapshotDataValues(data, mime, state, subject);
}

function snapshotDataValues(data: unknown, mime: unknown, state: SnapshotState, subject: string): CanonicalDataPart {
  assertBoundedString(mime, `${subject} MIME type`, MAX_MIME_TYPE_BYTES, false);
  const mimeType = mime.trim().toLowerCase();
  if (mimeType === 'stateful_marker') {
    throw new vscode.LanguageModelError(t('WeaveNet needs the full conversation history. Resend it or start a new chat.'));
  }
  if (!mimeType || /[\r\n;,]/u.test(mimeType)) {
    throw new vscode.LanguageModelError(`${subject} has an invalid MIME type and cannot be sent safely.`);
  }
  if (!mimeType.startsWith('image/')) {
    throw new vscode.LanguageModelError(
      `${subject} is a non-image data attachment and cannot be sent safely. Convert the data to text before sending it.`,
    );
  }
  const byteLength = binaryByteLength(data, subject);
  state.imageCount += 1;
  if (state.imageCount > MAX_VISION_IMAGES) {
    throw new vscode.LanguageModelError('An image request can contain at most 8 images. Reduce the number of images and try again.');
  }
  if (byteLength > MAX_VISION_IMAGE_BYTES) {
    throw new vscode.LanguageModelError('Each image must be at most 10 MiB. Resize the image and try again.');
  }
  state.imageBytes += byteLength;
  if (state.imageBytes > MAX_VISION_TOTAL_IMAGE_BYTES) {
    throw new vscode.LanguageModelError('Images in one request must total at most 20 MiB. Reduce the attachments and try again.');
  }
  const bytes = copyBytes(data, subject, byteLength);
  return Object.freeze({
    kind: 'data' as const,
    mimeType,
    base64: bytes.toString('base64'),
    byteLength: bytes.byteLength,
  });
}

function readToolCallPart(raw: vscode.LanguageModelToolCallPart, state: JsonBudget, subject: string) {
  const callId = readHostProperty(raw, 'callId', subject);
  const name = readHostProperty(raw, 'name', subject);
  const input = readHostProperty(raw, 'input', subject);
  assertBoundedString(callId, `${subject} call ID`, MAX_CALL_ID_BYTES, false);
  assertBoundedString(name, `${subject} tool name`, MAX_TOOL_NAME_BYTES, false);
  const snapshot = snapshotStrictJson(input, state, `${subject} input`, 'A cyclic tool input cannot be sent safely.');
  return { callId, name, input: snapshot.value };
}

/** Check outgoing calls against the same limits as history, without serializing them again. */
export function validateToolCallParts(parts: readonly vscode.LanguageModelToolCallPart[]): void {
  if (!parts.length) return;
  if (parts.length > MAX_PARTS) throw snapshotLimitError();
  const budget = newJsonBudget();
  const ids = new Set<string>();
  for (const part of parts) {
    const { callId } = readToolCallPart(part, budget, 'Protocol tool');
    if (ids.has(callId)) throw new vscode.LanguageModelError('Protocol tool call IDs must be non-empty and unique.');
    ids.add(callId);
  }
}

function snapshotToolResultPart(
  raw: vscode.LanguageModelToolResultPart,
  state: SnapshotState,
  subject: string,
): CanonicalToolResultPart {
  const callId = readHostProperty(raw, 'callId', subject);
  const contentValue = readHostProperty(raw, 'content', subject);
  assertBoundedString(callId, `${subject} call ID`, MAX_CALL_ID_BYTES, false);
  const rawContent = readDenseArray(contentValue, `${subject} content`, MAX_PARTS - state.parts);
  state.parts += rawContent.length;
  const content = rawContent.map((part, index): CanonicalToolResultContentPart => {
    const nestedSubject = `${subject} content ${index + 1}`;
    assertNotProxy(part, nestedSubject);
    if (part instanceof vscode.LanguageModelTextPart) return snapshotTextPart(part, nestedSubject, state);
    if (part instanceof vscode.LanguageModelDataPart) {
      return snapshotDataValues(readHostProperty(part, 'data', nestedSubject), readHostProperty(part, 'mimeType', nestedSubject), state, nestedSubject);
    }
    try {
      return snapshotStructuralImagePart(part, state, nestedSubject);
    } catch (error) {
      if (error instanceof vscode.LanguageModelError && (
        error.message.includes('unsupported message part')
        || error.message.includes('unsupported prototype')
        || error.message.includes('invalid binary data')
        || error.message.includes('invalid MIME type')
      )) {
        throw new vscode.LanguageModelError(
          'An unsupported tool-result container cannot be inspected or sent safely. Return direct text or data parts instead.',
        );
      }
      throw error;
    }
  });
  return Object.freeze({ kind: 'toolResult' as const, callId, content: Object.freeze(content) });
}

function snapshotThinkingPart(raw: object, state: SnapshotState, subject: string): CanonicalThinkingPart {
  const rawValue = readHostProperty(raw, 'value', subject);
  const value = snapshotThinkingText(rawValue, state, subject);
  const id = readHostProperty(raw, 'id', subject);
  const metadata = readHostProperty(raw, 'metadata', subject);
  if (id !== undefined && id !== '') assertBoundedString(id, `${subject} thinking ID`, MAX_CALL_ID_BYTES, false);
  let encryptedContent: string | undefined;
  let protocolReplay: ProtocolReplayState | undefined;
  let visionReplay: VisionReplayState | undefined;
  const summary: CanonicalReasoningSummary[] = [];
  if (metadata !== undefined && metadata !== null) {
    assertHostRecord(metadata, `${subject} metadata`);
    if (Object.hasOwn(metadata, PROTOCOL_REPLAY_METADATA_KEY)) {
      const replay = readOwnData(metadata, PROTOCOL_REPLAY_METADATA_KEY, `${subject} metadata`);
      if (replay != null) protocolReplay = snapshotProtocolReplay(replay, state, subject);
    }
    if (Object.hasOwn(metadata, VISION_REPLAY_METADATA_KEY)) {
      const vision = readOwnData(metadata, VISION_REPLAY_METADATA_KEY, `${subject} metadata`);
      if (vision !== undefined && vision !== null) visionReplay = snapshotVisionReplay(vision, state, subject);
    }
    const hostEncrypted = readHostProperty(metadata, 'encrypted_content', `${subject} metadata`)
      ?? readHostProperty(metadata, 'encrypted', `${subject} metadata`);
    let hostReplay: Record<string, unknown> | undefined;
    try {
      hostReplay = decodeHostReplayMetadata(hostEncrypted, protocolReplay, visionReplay);
    } catch {
      throw new vscode.LanguageModelError('Invalid host replay metadata cannot be sent safely.');
    }
    if (hostReplay) {
      const protocol = hostReplay[PROTOCOL_REPLAY_METADATA_KEY];
      const vision = hostReplay[VISION_REPLAY_METADATA_KEY];
      if (protocol !== undefined && protocol !== protocolReplay) {
        if (protocolReplay && JSON.stringify(protocolReplay) !== JSON.stringify(protocol)) {
          throw new vscode.LanguageModelError('Conflicting host protocol replay metadata cannot be sent safely.');
        }
        protocolReplay ??= snapshotProtocolReplay(protocol, state, subject);
      }
      if (vision !== undefined && vision !== visionReplay) {
        if (visionReplay && JSON.stringify(visionReplay) !== JSON.stringify(vision)) {
          throw new vscode.LanguageModelError('Conflicting host vision replay metadata cannot be sent safely.');
        }
        visionReplay ??= snapshotVisionReplay(vision, state, subject);
      }
    } else if (typeof hostEncrypted === 'string' && hostEncrypted) {
      consumeTextBudget(state, hostEncrypted, `${subject} encrypted reasoning`, false);
      encryptedContent = hostEncrypted;
    }
    const carried = readHostProperty(metadata, RESPONSES_REASONING_METADATA_KEY, `${subject} metadata`);
    if (carried !== undefined && carried !== null) {
      assertHostRecord(carried, `${subject} reasoning metadata`);
      const encrypted = readHostProperty(carried, 'encryptedContent', `${subject} reasoning metadata`);
      if (typeof encrypted === 'string' && encrypted) {
        if (encrypted.startsWith(HOST_REPLAY_PREFIX) || (encryptedContent && encryptedContent !== encrypted)) {
          throw new vscode.LanguageModelError('Conflicting host protocol replay metadata cannot be sent safely.');
        }
        consumeTextBudget(state, encrypted, `${subject} encrypted reasoning`, false);
        encryptedContent = encrypted;
      }
      const rawSummary = readHostProperty(carried, 'summary', `${subject} reasoning metadata`);
      if (rawSummary !== undefined && rawSummary !== null) {
        const entries = readDenseArray(rawSummary, `${subject} reasoning summary`, MAX_REASONING_SUMMARIES);
        for (const entry of entries) {
          assertHostRecord(entry, `${subject} reasoning summary entry`);
          const type = readHostProperty(entry, 'type', `${subject} reasoning summary entry`);
          const text = readHostProperty(entry, 'text', `${subject} reasoning summary entry`);
          if (type === 'summary_text' && typeof text === 'string') {
            consumeTextBudget(state, text, `${subject} reasoning summary text`);
            summary.push(Object.freeze({ type: 'summary_text', text }));
          }
        }
      }
    }
  }
  return Object.freeze({
    kind: 'thinking' as const,
    value,
    ...(id === undefined || id === '' ? {} : { id }),
    ...(encryptedContent === undefined ? {} : { encryptedContent }),
    ...(protocolReplay === undefined ? {} : { protocolReplay }),
    ...(visionReplay === undefined ? {} : { visionReplay }),
    summary: Object.freeze(summary),
  });
}

export function snapshotVisionReplay(raw: unknown, state: JsonBudget = newJsonBudget(), subject = 'Vision replay'): VisionReplayState {
  const snapshot = snapshotStrictJson(raw, state, subject, 'Vision replay state cannot be cyclic.');
  if (snapshot.jsonBytes > MAX_VISION_REPLAY_BYTES) throw snapshotLimitError();
  if (!isVisionReplayState(snapshot.value)) throw new vscode.LanguageModelError('Invalid vision replay metadata cannot be sent safely.');
  return snapshot.value;
}

export function snapshotProtocolReplay(raw: unknown, state: JsonBudget = newJsonBudget(), subject = 'Protocol replay'): ProtocolReplayState {
  const snapshot = snapshotStrictJson(raw, state, subject, 'Protocol replay state cannot be cyclic.');
  if (snapshot.jsonBytes > MAX_PROTOCOL_REPLAY_BYTES) throw snapshotLimitError();
  const value = snapshot.value as Record<string, unknown>;
  const string = (entry: unknown) => typeof entry === 'string';
  const array = (entry: unknown): entry is unknown[] => Array.isArray(entry) && entry.length <= MAX_PROTOCOL_REPLAY_ITEMS;
  const invalid = () => new vscode.LanguageModelError('Invalid protocol replay metadata cannot be sent safely.');
  if (!isRecord(value) || value.version !== 1 || typeof value.identity !== 'string' || !/^[a-f0-9]{64}$/.test(value.identity)
    || !string(value.displayText)) throw invalid();
  if (value.apiType === 'messages') {
    if (value.chat !== undefined || value.responses !== undefined) throw invalid();
    if (value.claudePrefix !== undefined && (!isRecord(value.claudePrefix)
      || typeof value.claudePrefix.hash !== 'string' || !/^[a-f0-9]{64}$/.test(value.claudePrefix.hash)
      || !Number.isInteger(value.claudePrefix.messageCount) || Number(value.claudePrefix.messageCount) < 0
      || Number(value.claudePrefix.messageCount) > MAX_MESSAGES)) throw invalid();
    if (!array(value.claude)) throw invalid();
    for (const block of value.claude) {
      if (!isRecord(block)) throw invalid();
      if (block.type === 'text' && string(block.text)) continue;
      if (block.type === 'thinking' && string(block.thinking) && string(block.signature) && block.signature.trim()) continue;
      if (block.type === 'redacted_thinking' && string(block.data) && block.data) continue;
      if (block.type === 'tool_use' && string(block.id) && string(block.name) && isRecord(block.input)) continue;
      throw invalid();
    }
  } else if (value.apiType === 'chat-completions') {
    if (value.claude !== undefined || value.responses !== undefined) throw invalid();
    if (!isRecord(value.chat) || value.chat.role !== 'assistant' || !string(value.chat.content)
      || !string(value.chat.reasoning_content)) throw invalid();
    if (value.chat.tool_calls !== undefined) {
      if (!array(value.chat.tool_calls)) throw invalid();
      for (const call of value.chat.tool_calls) {
        if (!isRecord(call) || call.type !== 'function' || !string(call.id) || !isRecord(call.function)
          || !string(call.function.name) || !string(call.function.arguments)) throw invalid();
      }
    }
  } else if (value.apiType === 'responses') {
    if (value.chat !== undefined || value.claude !== undefined) throw invalid();
    const validTextParts = (parts: unknown, type: string) => parts === undefined
      || (array(parts) && parts.every(part => isRecord(part) && part.type === type && string(part.text)));
    if (!array(value.responses)) throw invalid();
    for (const item of value.responses) {
      if (!isRecord(item)) throw invalid();
      if (item.type === 'message') {
        if ((item.role !== undefined && item.role !== 'assistant') || !array(item.content)
          || (item.phase !== undefined && item.phase !== null && item.phase !== 'commentary' && item.phase !== 'final_answer')) throw invalid();
        for (const part of item.content) {
          if (!isRecord(part) || !((part.type === 'output_text' && string(part.text)) || (part.type === 'refusal' && string(part.refusal)))) throw invalid();
        }
      } else if (item.type === 'function_call') {
        if (!string(item.call_id) || !string(item.name) || !string(item.arguments)) throw invalid();
      } else if (item.type === 'reasoning') {
        if (item.encrypted_content !== undefined && (!string(item.encrypted_content)
          || item.encrypted_content.startsWith(HOST_REPLAY_PREFIX))) throw invalid();
        if (item.id !== undefined && !string(item.id)) throw invalid();
        if (!validTextParts(item.summary, 'summary_text') || !validTextParts(item.content, 'reasoning_text')) throw invalid();
      } else throw invalid();
    }
  } else throw invalid();
  return snapshot.value as ProtocolReplayState;
}

function snapshotThinkingText(rawValue: unknown, state: SnapshotState, subject: string): string {
  const label = `${subject} thinking text`;
  if (typeof rawValue === 'string') {
    consumeTextBudget(state, rawValue, label);
    return rawValue;
  }
  const values = readDenseArray(rawValue, label, MAX_PARTS);
  const before = state.textBytes;
  for (const chunk of values) {
    consumeTextBudget(state, chunk, label);
    if (state.textBytes - before > MAX_TEXT_BYTES) throw snapshotLimitError();
  }
  return values.join('');
}

function newJsonBudget(): JsonBudget {
  return { jsonNodes: 0, jsonProperties: 0, toolJsonBytes: 0 };
}

function snapshotStrictJson(
  value: unknown,
  state: JsonBudget,
  subject: string,
  cycleMessage: string,
): { readonly value: unknown; readonly jsonBytes: number } {
  const active = new WeakSet<object>();
  // Literals, escaped strings and punctuation account for the exact compact
  // JSON size, including repeated references. Only tool calls need the string.
  let jsonBytes = 0;
  const consumeJsonBytes = (bytes: number): void => {
    jsonBytes += bytes;
    if (jsonBytes > MAX_TOOL_JSON_BYTES) throw snapshotLimitError();
  };
  const visit = (candidate: unknown, depth: number, path: string): unknown => {
    if (candidate === null) {
      consumeJsonBytes(4);
      return candidate;
    }
    if (typeof candidate === 'string') {
      assertBoundedString(candidate, path, MAX_TOOL_JSON_STRING_BYTES, true);
      consumeJsonBytes(jsonStringBytes(candidate));
      return candidate;
    }
    if (typeof candidate === 'boolean') {
      consumeJsonBytes(candidate ? 4 : 5);
      return candidate;
    }
    if (typeof candidate === 'number') {
      if (!Number.isFinite(candidate)) throw unsupportedToolJsonError(path);
      consumeJsonBytes(String(candidate).length);
      return candidate;
    }
    if (!candidate || typeof candidate !== 'object') throw unsupportedToolJsonError(path);
    assertNotProxy(candidate, path);
    if (active.has(candidate)) throw new vscode.LanguageModelError(cycleMessage);
    if (depth >= MAX_JSON_DEPTH) throw snapshotLimitError();
    state.jsonNodes += 1;
    if (state.jsonNodes > MAX_JSON_NODES) throw snapshotLimitError();
    active.add(candidate);
    try {
      if (Array.isArray(candidate)) {
        const items = readDenseArray(candidate, path, MAX_JSON_NODES - state.jsonNodes, false);
        state.jsonProperties += items.length;
        if (state.jsonProperties > MAX_JSON_PROPERTIES) throw snapshotLimitError();
        consumeJsonBytes(2 + Math.max(0, items.length - 1));
        for (let i = 0; i < items.length; i++) items[i] = visit(items[i], depth + 1, `${path}[${i}]`);
        return Object.freeze(items);
      }
      assertRecordPrototype(candidate, path);
      const keys = Object.keys(candidate);
      state.jsonProperties += keys.length;
      if (state.jsonProperties > MAX_JSON_PROPERTIES) throw snapshotLimitError();
      consumeJsonBytes(2 + Math.max(0, keys.length - 1));
      const clone = Object.create(null) as Record<string, unknown>;
      for (const key of keys) {
        assertBoundedString(key, `${path} property name`, MAX_TOOL_JSON_KEY_BYTES, true);
        consumeJsonBytes(jsonStringBytes(key) + 1);
        clone[key] = visit(readOwnData(candidate, key, path), depth + 1, `${path}.${key}`);
      }
      return Object.freeze(clone);
    } finally {
      active.delete(candidate);
    }
  };
  const snapshot = visit(value, 0, subject);
  state.toolJsonBytes += jsonBytes;
  if (state.toolJsonBytes > MAX_TOTAL_TOOL_JSON_BYTES) throw snapshotLimitError();
  return { value: snapshot, jsonBytes };
}

function snapshotTools(value: unknown): readonly vscode.LanguageModelChatTool[] {
  const values = readDenseArray(value, 'The response tool list', MAX_TOOLS);
  const state = newJsonBudget();
  let definitionBytes = 2 + Math.max(0, values.length - 1);
  return Object.freeze(values.map((raw, index) => {
    const subject = `Tool definition ${index + 1}`;
    assertHostRecord(raw, subject);
    const name = readHostProperty(raw, 'name', subject);
    const description = readHostProperty(raw, 'description', subject) ?? '';
    const inputSchema = readHostProperty(raw, 'inputSchema', subject);
    assertBoundedString(name, `${subject} name`, MAX_TOOL_NAME_BYTES, false);
    assertBoundedString(description, `${subject} description`, MAX_TOOL_DESCRIPTION_BYTES, true);
    definitionBytes += jsonStringBytes(name) + jsonStringBytes(description) + 64;
    let canonicalSchema: object | undefined;
    if (inputSchema !== undefined && inputSchema !== null) {
      const { value: result, jsonBytes } = snapshotStrictJson(
        inputSchema,
        state,
        `${subject} input schema`,
        'A cyclic tool input schema cannot be sent safely.',
      );
      if (!result || typeof result !== 'object' || Array.isArray(result)) {
        throw new vscode.LanguageModelError(`${subject} input schema must be a strict JSON object.`);
      }
      definitionBytes += jsonBytes;
      canonicalSchema = result;
    }
    if (definitionBytes > MAX_TOTAL_TOOL_DEFINITION_BYTES) throw snapshotLimitError();
    return Object.freeze({
      name,
      description,
      ...(canonicalSchema === undefined ? {} : { inputSchema: canonicalSchema }),
    });
  }));
}

function snapshotSelectedModelOptions(options: object): Pick<CanonicalChatResponseOptions, 'modelOptions' | 'contextSize' | 'configuredReasoningEffort'> {
  const selected: Record<string, unknown> = {};
  let contextSize: number | undefined;
  let configuredReasoningEffort: ReasoningEffort | undefined;
  for (const name of ['modelConfiguration', 'modelOptions'] as const) {
    const container = readHostProperty(options, name, 'The response options');
    if (container === undefined || container === null) continue;
    const subject = `The response options.${name}`;
    assertHostRecord(container, subject);
    const effort = readHostProperty(container, 'reasoningEffort', subject);
    // Configuration includes schema defaults, not just user choices. Explicit
    // per-request LM options win; Agent Host supplies effort via configuration.
    if (isReasoningEffort(effort)) {
      selected.reasoningEffort = effort;
      if (name === 'modelConfiguration') configuredReasoningEffort = effort;
    }
    if (name === 'modelConfiguration') {
      contextSize = tokenLimit(readHostProperty(container, 'contextSize', subject));
      continue;
    }
    for (const key of ['max_tokens', 'temperature', 'top_p'] as const) {
      const value = readHostProperty(container, key, subject);
      if (typeof value !== 'number' || !Number.isFinite(value)) continue;
      if (key === 'max_tokens' ? Number.isSafeInteger(value) && value > 0
        : value >= 0 && value <= (key === 'temperature' ? 2 : 1)) selected[key] = value;
    }
  }
  return {
    ...(contextSize === undefined ? {} : { contextSize }),
    ...(configuredReasoningEffort && configuredReasoningEffort !== selected.reasoningEffort ? { configuredReasoningEffort } : {}),
    ...(Object.keys(selected).length ? { modelOptions: Object.freeze(selected) } : {}),
  };
}

function binaryByteLength(value: unknown, subject: string): number {
  assertNotProxy(value, `${subject} bytes`);
  if (typeof SharedArrayBuffer !== 'undefined' && utilTypes.isSharedArrayBuffer(value)) {
    throw new vscode.LanguageModelError(`${subject} uses shared binary memory and cannot be sent safely.`);
  }
  try {
    if (value instanceof Uint8Array) {
      return typedArrayByteLength(value);
    }
    if (value instanceof ArrayBuffer) {
      return arrayBufferByteLength(value);
    }
  } catch {
    throw new vscode.LanguageModelError(`${subject} binary data cannot be inspected safely.`);
  }
  throw new vscode.LanguageModelError(`${subject} has invalid binary data and cannot be sent safely.`);
}

function copyBytes(value: unknown, subject: string, expectedLength: number): Buffer {
  try {
    const copy = Buffer.alloc(expectedLength);
    const source = value instanceof Uint8Array ? value : new Uint8Array(value as ArrayBuffer);
    Uint8Array.prototype.set.call(copy, source);
    return copy;
  } catch {
    throw new vscode.LanguageModelError(`${subject} binary data cannot be copied safely.`);
  }
}

function readSingleAlias(record: object, names: readonly string[], subject: string): unknown {
  const present = names.filter((name) => Object.prototype.hasOwnProperty.call(record, name));
  if (present.length !== 1) throw unsupportedPartError(subject);
  return readOwnData(record, present[0], subject);
}

function readDenseArray(value: unknown, subject: string, maxLength: number, allowHostAccessors = true): unknown[] {
  assertNotProxy(value, subject);
  if (!Array.isArray(value)) throw new vscode.LanguageModelError(`${subject} must be an array and cannot be sent safely.`);
  const length = (value as unknown[]).length;
  if (!Number.isSafeInteger(length) || length < 0 || length > maxLength) throw snapshotLimitError();
  const result: unknown[] = [];
  for (let index = 0; index < length; index += 1) {
    if (!Object.prototype.hasOwnProperty.call(value, index)) {
      throw new vscode.LanguageModelError(`${subject} contains a sparse entry and cannot be sent safely.`);
    }
    result.push(allowHostAccessors ? readHostProperty(value, String(index), subject) : readOwnData(value, String(index), subject));
  }
  return result;
}

const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype) as object;
// These accessors are read once from the intrinsic prototypes and always invoked with .call(),
// so a hostile object cannot substitute its own byteLength/buffer implementation.
/* eslint-disable @typescript-eslint/unbound-method */
const typedArrayByteLengthGetter = Object.getOwnPropertyDescriptor(typedArrayPrototype, 'byteLength')?.get;
const typedArrayBufferGetter = Object.getOwnPropertyDescriptor(typedArrayPrototype, 'buffer')?.get;
const arrayBufferByteLengthGetter = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength')?.get;
/* eslint-enable @typescript-eslint/unbound-method */

function typedArrayByteLength(value: Uint8Array): number {
  if (!typedArrayByteLengthGetter) throw new TypeError('Typed array byteLength getter unavailable');
  if (!typedArrayBufferGetter) throw new TypeError('Typed array buffer getter unavailable');
  const buffer = typedArrayBufferGetter.call(value) as ArrayBufferLike;
  if (typeof SharedArrayBuffer !== 'undefined' && utilTypes.isSharedArrayBuffer(buffer)) {
    throw new TypeError('Shared typed-array backing is unsupported');
  }
  return typedArrayByteLengthGetter.call(value) as number;
}

function arrayBufferByteLength(value: ArrayBuffer): number {
  if (!arrayBufferByteLengthGetter) throw new TypeError('ArrayBuffer byteLength getter unavailable');
  return arrayBufferByteLengthGetter.call(value) as number;
}

function consumeTextBudget(state: SnapshotState, value: unknown, subject: string, allowEmpty = true): asserts value is string {
  assertBoundedString(value, subject, MAX_TEXT_BYTES, allowEmpty);
  state.textBytes += Buffer.byteLength(value, 'utf8');
  if (state.textBytes > MAX_TOTAL_TEXT_BYTES) throw snapshotLimitError();
}

// Callers reject proxies at the container boundary, before enumerating its keys.
function readOwnData(record: object, key: string, subject: string): unknown {
  let descriptor: PropertyDescriptor | undefined;
  try {
    descriptor = Object.getOwnPropertyDescriptor(record, key);
  } catch {
    throw new vscode.LanguageModelError(`${subject} is dynamic and cannot be inspected safely.`);
  }
  if (!descriptor || !('value' in descriptor)) {
    throw new vscode.LanguageModelError(`${subject}.${key} must be a direct data property and cannot be sent safely.`);
  }
  return descriptor.value;
}

// The extension host revives request objects as class instances whose fields are prototype
// accessors, so each property is read exactly once here and immediately snapshotted; that single
// read is what prevents a later value from differing, and Proxies are still rejected outright.
function readHostProperty(record: unknown, key: string, subject: string): unknown {
  if (!record || typeof record !== 'object') throw new vscode.LanguageModelError(`${subject} is invalid and cannot be sent safely.`);
  assertNotProxy(record, subject);
  try {
    return (record as Record<string, unknown>)[key];
  } catch {
    throw new vscode.LanguageModelError(`${subject}.${key} cannot be read safely.`);
  }
}

function assertRecordPrototype(value: unknown, subject: string): asserts value is object {
  if (!value || typeof value !== 'object') throw new vscode.LanguageModelError(`${subject} is invalid and cannot be sent safely.`);
  assertNotProxy(value, subject);
  let prototype: object | null;
  try {
    prototype = Object.getPrototypeOf(value) as object | null;
  } catch {
    throw new vscode.LanguageModelError(`${subject} is dynamic and cannot be inspected safely.`);
  }
  if (prototype !== Object.prototype && prototype !== null) {
    throw new vscode.LanguageModelError(`${subject} has an unsupported prototype and cannot be sent safely.`);
  }
}

// Host-supplied top-level containers (the request message array, response options) may legitimately
// be class instances from the extension host's own RPC revival, so only Proxies are rejected here;
// every property is read once through readHostProperty and immediately snapshotted.
function assertHostRecord(value: unknown, subject: string): asserts value is object {
  if (!value || typeof value !== 'object') throw new vscode.LanguageModelError(`${subject} is invalid and cannot be sent safely.`);
  assertNotProxy(value, subject);
}

function assertNotProxy(value: unknown, subject: string): void {
  if (!value || (typeof value !== 'object' && typeof value !== 'function')) return;
  try {
    if (utilTypes.isProxy(value)) throw new vscode.LanguageModelError(`${subject} is dynamic and cannot be sent safely.`);
  } catch (error) {
    if (error instanceof vscode.LanguageModelError) throw error;
    throw new vscode.LanguageModelError(`${subject} is dynamic and cannot be inspected safely.`);
  }
}

function assertBoundedString(
  value: unknown,
  subject: string,
  maxBytes: number,
  allowEmpty: boolean,
): asserts value is string {
  if (typeof value !== 'string' || (!allowEmpty && !value.trim()) || exceedsUtf8Bytes(value, maxBytes)) {
    throw new vscode.LanguageModelError(`${subject} must be ${allowEmpty ? 'a string' : 'a non-empty string'} of at most ${maxBytes} UTF-8 bytes.`);
  }
}

function unsupportedPartError(subject: string): vscode.LanguageModelError {
  return new vscode.LanguageModelError(
    `${subject} is an unsupported message part and cannot be inspected or sent safely. Use direct text, data, tool call, or tool result parts.`,
  );
}

function unsupportedToolJsonError(subject: string): vscode.LanguageModelError {
  return new vscode.LanguageModelError(`${subject} is not strict JSON data and cannot be sent safely.`);
}

function snapshotLimitError(): vscode.LanguageModelError {
  return new vscode.LanguageModelError(
    'The message is too large or complex to snapshot safely. Reduce its size and try again.',
  );
}
