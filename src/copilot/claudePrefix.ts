import { createHash } from 'node:crypto';
import * as vscode from 'vscode';
import { t } from '../l10n';
import type { ClaudeContentBlock, ClaudeMessage, ClaudeRequest, ClaudeToolDefinition } from '../relay/types';
import type { ProtocolReplayState } from '../relay/replayState';
import type { CanonicalChatRequestSnapshot } from './canonicalRequest';

/** Cache breakpoints may move; business values inside tool input must remain intact. */
function cleanBlock(block: ClaudeContentBlock | ClaudeToolDefinition): unknown {
  const plain = 'cache_control' in block ? { ...block } : block;
  if ('cache_control' in plain) delete plain.cache_control;
  if ('type' in block && block.type === 'tool_result' && Array.isArray(block.content)) {
    return { ...plain, content: block.content.map(cleanBlock) };
  }
  return plain;
}

type Prefix = NonNullable<ProtocolReplayState['claudePrefix']>;
interface SignedTurn {
  hash: string;
  blocks: readonly ClaudeContentBlock[];
}

function matchesTurn(message: ClaudeMessage, blocks: readonly ClaudeContentBlock[]): boolean {
  if (message.role !== 'assistant' || !Array.isArray(message.content)) return false;
  let index = 0;
  for (const expected of blocks) {
    if (expected.type === 'text' && !expected.text) continue;
    const actual = message.content[index++];
    // Conversion normally retains the exact frozen replay block. A detached
    // copy must match the same serialized bytes, including business fields.
    if (!actual || (actual !== expected && JSON.stringify(cleanBlock(actual)) !== JSON.stringify(cleanBlock(expected)))) return false;
  }
  return true;
}

function changedPrefix(): vscode.LanguageModelError {
  return new vscode.LanguageModelError(t('The system prompt, tools or earlier messages changed before signed thinking. Start a new conversation; invalid signatures were not sent.'));
}

export function claudePrefix(
  request: Pick<ClaudeRequest, 'system' | 'tools' | 'messages'>,
  checkpoints?: ReadonlyMap<number, readonly SignedTurn[]>,
): Prefix {
  const system = Array.isArray(request.system) ? request.system.map(cleanBlock) : request.system;
  const tools = request.tools?.map(cleanBlock);
  // Retain the exact existing JSON bytes, including omitted undefined fields.
  // Remove only the empty messages array's closing bracket and object brace.
  const hash = createHash('sha256').update(JSON.stringify({ system, tools, messages: [] }).slice(0, -2));
  request.messages.forEach((message, index) => {
    const turns = checkpoints?.get(index);
    if (turns) {
      const digest = hash.copy().update(']}').digest('hex');
      for (const turn of turns) {
        if (digest !== turn.hash || !matchesTurn(message, turn.blocks)) throw changedPrefix();
      }
    }
    if (index) hash.update(',');
    hash.update(JSON.stringify({ role: message.role, content: typeof message.content === 'string'
      ? message.content : message.content.map(cleanBlock) }));
  });
  return { hash: hash.update(']}').digest('hex'), messageCount: request.messages.length };
}

/** Validate every saved signature while computing the prefix for the next turn. */
export function validateClaudePrefixes(snapshot: CanonicalChatRequestSnapshot, request: ClaudeRequest, identity: string): Prefix {
  const checkpoints = new Map<number, SignedTurn[]>();
  for (const message of snapshot.messages) {
    for (const part of message.content) {
      const state = part.kind === 'thinking' ? part.protocolReplay : undefined;
      if (state?.apiType !== 'messages' || state.identity !== identity
        || !state.claude?.some(block => block.type === 'thinking' || block.type === 'redacted_thinking')) continue;
      if (!state.claudePrefix) throw new vscode.LanguageModelError(t('This signed thinking history has no prefix fingerprint. Start a new conversation after upgrading.'));
      const { hash, messageCount } = state.claudePrefix;
      if (!Number.isSafeInteger(messageCount) || messageCount < 0 || messageCount >= request.messages.length) throw changedPrefix();
      const turns = checkpoints.get(messageCount) ?? [];
      turns.push({ hash, blocks: state.claude });
      checkpoints.set(messageCount, turns);
    }
  }
  return claudePrefix(request, checkpoints);
}
