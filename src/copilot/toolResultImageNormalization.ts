import * as vscode from 'vscode';
import { t } from '../l10n';
import { createCanonicalSnapshot, isCanonicalImagePart } from './canonicalRequest';
import type {
  CanonicalChatMessage,
  CanonicalChatRequestSnapshot,
  CanonicalInputPart,
  CanonicalToolResultPart,
} from './canonicalRequest';

export const IMAGE_ONLY_TOOL_RESULT_TEXT = '[Image output attached in the following user message.]';

/**
 * Relay tool-result fields are text-only. Preserve each tool result as text and
 * replay its images as an ordinary user attachment after the complete parallel
 * tool-call batch has been answered. This keeps every protocol's tool chain
 * valid without serializing image bytes into tool output strings.
 */
export function normalizeToolResultBatches(
  snapshot: CanonicalChatRequestSnapshot,
): CanonicalChatRequestSnapshot {
  const messages: CanonicalChatMessage[] = [];
  const pending = new Set<string>();
  const deferred: CanonicalChatMessage[] = [];
  let assistantIndex = 0;
  let changed = false;

  const finishBatch = (): void => {
    // At the next assistant turn or EOF, discard only unanswered calls.
    if (pending.size) {
      const assistant = messages[assistantIndex];
      const content = assistant.content.filter(part => part.kind !== 'toolCall' || !pending.has(part.callId));
      if (content.length) messages[assistantIndex] = createMessage('assistant', content, assistant.name);
      else messages.splice(assistantIndex, 1);
      pending.clear();
      changed = true;
    }
    if (deferred.length) {
      messages.push(...deferred);
      deferred.length = 0;
    }
  };

  for (const message of snapshot.messages) {
    if (message.role === 'assistant') {
      if (pending.size) finishBatch();
      assistantIndex = messages.length;
    }

    // Copy only messages requiring reordering. A text-only tool result can
    // usually stay in the original frozen message after its ID is checked.
    const answering = message.role === 'user' && pending.size > 0;
    let results: CanonicalInputPart[] | undefined;
    let later: CanonicalInputPart[] | undefined;
    for (let i = 0; i < message.content.length; i++) {
      const part = message.content[i];
      if (part.kind === 'toolCall') {
        if (message.role !== 'assistant') throw unmatchedToolError();
        if (pending.has(part.callId)) {
          throw new vscode.LanguageModelError(t('Tool call IDs in one pending batch must be unique to promote image tool results safely.'));
        }
        pending.add(part.callId);
      } else if (part.kind === 'toolResult') {
        if (!answering || !pending.delete(part.callId)) throw unmatchedToolError();
        if (snapshot.hasImages && part.content.some(isCanonicalImagePart)) {
          results ??= message.content.slice(0, i);
          results.push(stripToolResultImages(part, later ??= []));
        } else results?.push(part);
      } else if (answering) {
        results ??= message.content.slice(0, i);
        (later ??= []).push(part);
      }
    }
    if (results && later) {
      messages.push(createMessage('user', results, message.name));
      deferred.push(createMessage('user', later, message.name));
      changed = true;
    } else {
      messages.push(message);
    }
    if (!pending.size && deferred.length) finishBatch();
  }
  finishBatch();
  return changed ? createCanonicalSnapshot(messages) : snapshot;
}

function unmatchedToolError(): vscode.LanguageModelError {
  return new vscode.LanguageModelError(t('A tool result must match one earlier, unique, unconsumed assistant tool call.'));
}

function stripToolResultImages(part: CanonicalToolResultPart, later: CanonicalInputPart[]): CanonicalToolResultPart {
  const content = part.content.filter(nested => nested.kind === 'text');
  for (const nested of part.content) if (isCanonicalImagePart(nested)) later.push(nested);
  if (!content.some(nested => nested.value.trim())) {
    content.push(Object.freeze({ kind: 'text' as const, value: IMAGE_ONLY_TOOL_RESULT_TEXT }));
  }
  return Object.freeze({ ...part, content: Object.freeze(content) });
}

function createMessage(
  role: CanonicalChatMessage['role'],
  content: CanonicalInputPart[],
  name?: string,
): CanonicalChatMessage {
  return Object.freeze({
    role,
    content: Object.freeze(content),
    ...(name === undefined ? {} : { name }),
  });
}
