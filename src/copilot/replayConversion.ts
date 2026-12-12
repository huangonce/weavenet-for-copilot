import * as vscode from 'vscode';
import { t } from '../l10n';
import type { CanonicalChatMessage, CanonicalChatRequestSnapshot, CanonicalInputPart } from './canonicalRequest';
import { canonicalToolInput } from './canonicalRequest';
import type { ApiType } from '../config/config';
import type { ProtocolReplayState } from '../relay/replayState';
import { parseToolArguments } from './helpers';
import { replayDisplayText } from '../relay/replayState';

/** Rebind only a legacy identity verified for the exact original catalog and credentials. */
export function upgradeReplayIdentity(snapshot: CanonicalChatRequestSnapshot, legacy: string, current: string): CanonicalChatRequestSnapshot {
  if (legacy === current) return snapshot;
  let messages: CanonicalChatMessage[] | undefined;
  for (let i = 0; i < snapshot.messages.length; i++) {
    const message = snapshot.messages[i];
    if (message.role !== 'assistant') continue;
    let content: CanonicalInputPart[] | undefined;
    for (let j = 0; j < message.content.length; j++) {
      const part = message.content[j];
      if (part.kind !== 'thinking') continue;
      const protocol = part.protocolReplay?.identity === legacy;
      const vision = part.visionReplay?.identity === legacy;
      if (!protocol && !vision) continue;
      content ??= message.content.slice();
      content[j] = Object.freeze({
        ...part,
        ...(protocol ? { protocolReplay: Object.freeze({ ...part.protocolReplay, identity: current }) } : {}),
        ...(vision ? { visionReplay: Object.freeze({ ...part.visionReplay, identity: current }) } : {}),
      });
    }
    if (!content) continue;
    messages ??= snapshot.messages.slice();
    messages[i] = Object.freeze({ ...message, content: Object.freeze(content) });
  }
  return messages ? Object.freeze({ ...snapshot, messages: Object.freeze(messages) }) : snapshot;
}

function replayMismatch(): never {
  throw new vscode.LanguageModelError(t('The saved protocol state no longer matches this conversation. Start a new conversation after editing or trimming its assistant/tool history.'));
}

// Descend only as far as the bounded snapshot. Object key order and prototypes
// are irrelevant for JSON, while array positions and own keys must match.
function sameJson(actual: unknown, expected: unknown): boolean {
  if (actual === expected) return true;
  if (!actual || !expected || typeof actual !== 'object' || typeof expected !== 'object'
    || Array.isArray(actual) !== Array.isArray(expected)) return false;
  const keys = Object.keys(actual);
  return keys.length === Object.keys(expected).length && keys.every(key => Object.hasOwn(expected, key)
    && sameJson((actual as Record<string, unknown>)[key], (expected as Record<string, unknown>)[key]));
}

/** Match the visible history as well as identity; never resurrect deleted/edited tool calls. */
export function matchingReplayStates(message: CanonicalChatMessage, apiType: ApiType, identity?: string): readonly ProtocolReplayState[] {
  if (message.role !== 'assistant' || !identity) return [];
  const states: ProtocolReplayState[] = [];
  let foreign = false;
  for (const part of message.content) {
    if (part.kind !== 'thinking' || !part.protocolReplay) continue;
    const state = part.protocolReplay;
    if (state.apiType === apiType && state.identity === identity) states.push(state);
    else foreign = true;
  }
  if (!states.length) return [];
  if (foreign) replayMismatch();
  const tools = message.content.filter(part => part.kind === 'toolCall');
  let index = 0;
  const checkTool = (id: string | undefined, name: string, input: unknown) => {
    const tool = tools[index++];
    if (!tool || tool.callId !== id || tool.name !== name) replayMismatch();
    // inputJson is already strict JSON. Only an object can bypass parseToolArguments.
    if (tool.inputJson.startsWith('{') && tool.inputJson === input) return;
    const expected = typeof input === 'string' ? parseToolArguments(input) : input;
    if (!sameJson(canonicalToolInput(tool), expected)) replayMismatch();
  };
  let expectedText = '';
  for (const state of states) {
    if (replayDisplayText(state) !== state.displayText) replayMismatch();
    expectedText += state.displayText;
    if (state.apiType === 'messages') {
      for (const block of state.claude ?? []) if (block.type === 'tool_use') checkTool(block.id, block.name, block.input);
    } else if (state.apiType === 'chat-completions') {
      for (const call of state.chat?.tool_calls ?? []) checkTool(call.id, call.function.name, call.function.arguments);
    } else {
      for (const item of state.responses ?? []) if (item.type === 'function_call') checkTool(item.call_id, item.name, item.arguments);
    }
  }
  const displayText = message.content.filter(part => part.kind === 'text').map(part => part.value).join('');
  if (index !== tools.length || displayText !== expectedText) replayMismatch();
  return states;
}

export function hasForeignProtocolState(message: CanonicalChatMessage, apiType: ApiType, identity?: string): boolean {
  return message.content.some((part) => part.kind === 'thinking' && !!part.protocolReplay
    && (part.protocolReplay.apiType !== apiType || part.protocolReplay.identity !== identity));
}
