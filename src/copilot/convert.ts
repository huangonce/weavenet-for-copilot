import * as vscode from 'vscode';
import { t } from '../l10n';
import type {
  ChatContentPart,
  ChatMessage,
  ClaudeCacheControl,
  ClaudeContentBlock,
  ClaudeContentBlockText,
  ClaudeMessage,
  ClaudeToolDefinition,
  ResponsesInputContentPart,
  ResponsesInputItem,
  ResponsesToolDefinition,
  ToolDefinition,
  ToolCall,
} from '../relay/types';
import { matchingReplayStates, hasForeignProtocolState } from './replayConversion';
import { sanitizeJsonSchema, toStrictJsonSchema } from '../relay/schema';
import {
  canonicalToolInput,
  isCanonicalImagePart,
  normalizeImageMediaType,
} from './canonicalRequest';
import type {
  CanonicalChatRequestSnapshot,
  CanonicalDataPart,
  CanonicalInputPart,
  CanonicalMessageRole,
  CanonicalThinkingPart,
  CanonicalToolResultContentPart,
} from './canonicalRequest';

export { normalizeImageMediaType as normalizeClaudeImageMediaType } from './canonicalRequest';

/** Thinking models reject empty reasoning_text, so tool calls without recoverable thinking need a stand-in. */
const REASONING_PLACEHOLDER = '(reasoning omitted)';
/**
 * Rebuilds the original reasoning item from a replayed thinking part. The
 * encrypted payload is opaque and is only ever passed back verbatim, which is
 * what makes reasoning replay possible without server-side storage.
 */
export function encryptedReasoningItem(part: CanonicalThinkingPart): ResponsesInputItem | undefined {
  if (!part.encryptedContent || !part.id) return undefined;
  return {
    type: 'reasoning',
    id: part.id,
    encrypted_content: part.encryptedContent,
    summary: [...part.summary],
  };
}

export function convertMessages(
  request: CanonicalChatRequestSnapshot,
  supportsImageInput: boolean,
  supportsDeveloperRole = false,
  replayReasoningContent = false,
  protocolIdentity?: string,
  legacyImageShape = false,
): ChatMessage[] {
  const messages = request.messages;
  const result: ChatMessage[] = [];

  for (const message of messages) {
    const role = message.role === 'system' && supportsDeveloperRole ? 'developer' : message.role;
    assertRolePartCompatibility(message.role, message.content, 'OpenAI Chat Completions');
    const only = message.content.length === 1 ? message.content[0] : undefined;
    if (only?.kind === 'text') {
      if (role !== 'assistant') result.push({ role, content: only.value });
      else if (only.value) result.push({ role, content: only.value, ...(replayReasoningContent ? { reasoning_content: '' } : {}) });
      continue;
    }
    if ((role === 'system' || role === 'developer') && message.content.some(isCanonicalImagePart)) {
      if (!supportsImageInput) throw unsupportedImageCapabilityError('OpenAI Chat Completions');
      throw unsupportedImageRoleError('OpenAI Chat Completions', role);
    }
    const replay = matchingReplayStates(message, 'chat-completions', protocolIdentity);
    if (replay.length) {
      for (const state of replay) {
        const { reasoning_content, ...plain } = state.chat!;
        result.push(replayReasoningContent ? { ...plain, reasoning_content } : plain);
      }
      continue;
    }
    const foreign = replayReasoningContent && hasForeignProtocolState(message, 'chat-completions', protocolIdentity);
    if (foreign && message.content.some(part => part.kind === 'toolCall')) {
      throw new vscode.LanguageModelError(t('Thinking tool history belongs to a different model or connection. Start a new conversation.'));
    }
    let reasoningContent = '';
    const contentParts: ChatContentPart[] = [];
    let textContent = '';
    const toolCalls: ToolCall[] = [];
    const toolResults: ChatMessage[] = [];

    for (const part of message.content) {
      if (part.kind === 'text') {
        textContent += part.value;
        contentParts.push({ type: 'text', text: part.value });
      } else if (part.kind === 'toolCall') {
        toolCalls.push({
          id: part.callId,
          type: 'function',
          function: {
            name: part.name,
            arguments: part.inputJson,
          },
        });
      } else if (part.kind === 'toolResult') {
        toolResults.push({
          role: 'tool',
          tool_call_id: part.callId,
          content: stringifyToolResult(part.content),
        });
      } else if (part.kind === 'data') {
        const imagePart = requireOpenAIImage(part, 'OpenAI Chat Completions');
        if (!supportsImageInput) throw unsupportedImageCapabilityError('OpenAI Chat Completions');
        if (role === 'assistant') throw unsupportedImageRoleError('OpenAI Chat Completions', role);
        contentParts.push({
          type: 'image_url',
          image_url: {
            url: `data:${imagePart.mediaType};base64,${imagePart.base64}`,
            detail: 'auto',
            ...(legacyImageShape ? { media_type: imagePart.mediaType } : {}),
          },
        });
      } else if (part.kind === 'thinking') {
        if (replayReasoningContent && !foreign) reasoningContent += part.value;
      } else assertNever(part);
    }

    if (role === 'assistant') {
      if (textContent || toolCalls.length > 0 || (replayReasoningContent && reasoningContent)) {
        result.push({
          role,
          content: textContent,
          ...(replayReasoningContent ? { reasoning_content: reasoningContent } : {}),
          ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
        });
      }
    } else if (contentParts.length > 0) {
      result.push({
        role,
        content: supportsImageInput && contentParts.some((part) => part.type === 'image_url')
          ? contentParts
          : textContent,
      });
    }

    result.push(...toolResults);
  }

  return result;
}

export function convertTools(
  tools: readonly vscode.LanguageModelChatTool[] | undefined,
  enableStrict = false,
): ToolDefinition[] | undefined {
  if (!tools?.length) {
    return undefined;
  }

  return tools.map((tool) => ({ type: 'function', function: convertFunctionTool(tool, enableStrict) }));
}

function convertFunctionTool(tool: vscode.LanguageModelChatTool, enableStrict: boolean): ToolDefinition['function'] {
  const parameters = sanitizeJsonSchema(tool.inputSchema) ?? { type: 'object', properties: {} };
  const strictParameters = enableStrict ? toStrictJsonSchema(parameters) : undefined;
  return {
    name: tool.name,
    description: tool.description,
    parameters: strictParameters ?? parameters,
    ...(strictParameters ? { strict: true as const } : {}),
  };
}

/**
 * Converts VS Code chat messages to OpenAI Responses API input items.
 * System messages normally use top-level `instructions`. Models that support
 * caching the initial instruction block can put it in a leading developer
 * message. Assistant tool calls are preserved as top-level `function_call` items (not nested content
 * parts) so the following `function_call_output` items keep a matching
 * call_id; dropping them would leave the call_id dangling and can make strict
 * relays reject the history with a 400. Assistant message text uses
 * `output_text` parts, matching the output message schema that strict relays
 * validate against. A `reasoning` item requires the `id` of the response that
 * produced it: with `encryptedReasoning` the real item is carried across turns
 * on the thinking part and replayed verbatim, otherwise a stand-in is only sent
 * for relays that demand it via `replayReasoningContent`. Replayed items keep
 * their original interleaved order instead of being grouped by type.
 */
export function convertResponsesInput(
  request: CanonicalChatRequestSnapshot,
  supportsImageInput: boolean,
  replayReasoningContent = false,
  includeAssistantPhase = false,
  encryptedReasoning = false,
  protocolIdentity?: string,
  { leadingInstructionsAsDeveloper = false }: { leadingInstructionsAsDeveloper?: boolean } = {},
): { input: ResponsesInputItem[]; instructions?: string } {
  const messages = request.messages;
  const result: ResponsesInputItem[] = [];
  const instructionParts: string[] = [];
  const developerPrefixParts: string[] = [];
  let inPreamble = leadingInstructionsAsDeveloper;

  for (const message of messages) {
    const { role } = message;
    assertRolePartCompatibility(message.role, message.content, 'OpenAI Responses');
    if (role === 'system') {
      const parts = inPreamble ? developerPrefixParts : instructionParts;
      for (const part of message.content) {
        if (part.kind === 'text') {
          parts.push(part.value);
        } else if (isCanonicalImagePart(part)) {
          if (!supportsImageInput) throw unsupportedImageCapabilityError('OpenAI Responses');
          throw unsupportedImageRoleError('OpenAI Responses', role);
        }
      }
      continue;
    }
    inPreamble = false;
    const only = message.content.length === 1 ? message.content[0] : undefined;
    if (only?.kind === 'text') {
      result.push({ role, content: role === 'user' ? only.value : [{ type: 'output_text', text: only.value }] });
      continue;
    }
    const replay = matchingReplayStates(message, 'responses', protocolIdentity);
    if (replay.length) {
      for (const state of replay) for (const item of state.responses ?? []) {
        if (item.type === 'reasoning') {
          if (encryptedReasoning && item.id && item.encrypted_content) result.push({ ...item, summary: item.summary ?? [] });
          else if (replayReasoningContent && item.content?.length) {
            const plain = { ...item, summary: item.summary ?? [] };
            delete plain.encrypted_content;
            result.push(plain);
          }
        } else if (item.type === 'message') {
          const { phase, ...plain } = item;
          result.push({ ...plain, role: 'assistant', content: item.content ?? [],
            ...(includeAssistantPhase && phase !== undefined ? { phase } : {}) } as ResponsesInputItem);
        } else result.push(item as ResponsesInputItem);
      }
      continue;
    }
    if (role === 'assistant') {
      const foreign = hasForeignProtocolState(message, 'responses', protocolIdentity);
      if (foreign && message.content.some(part => part.kind === 'toolCall')) {
        throw new vscode.LanguageModelError(t('Responses tool history belongs to a different model or connection. Start a new conversation.'));
      }
      const allowLegacyEncrypted = !protocolIdentity && !foreign;
      if (protocolIdentity && encryptedReasoning && message.content.some(part => part.kind === 'thinking' && part.encryptedContent)
        && message.content.some(part => part.kind === 'toolCall')) {
        throw new vscode.LanguageModelError(t('Unbound encrypted tool history cannot be reused safely. Start a new conversation.'));
      }
      // Items are emitted in their original interleaved order rather than
      // grouped by type, so replayed history matches the order the model
      // produced it in. A real reasoning item (carried across turns on the
      // thinking part) replays at its own position; the synthesized stand-in
      // stays directly in front of each group of tool calls, which is the
      // placement the relays requiring it expect.
      let segment: ResponsesInputContentPart[] = [];
      let pendingThinking = '';
      let previousWasToolCall = false;
      const flushText = () => {
        if (segment.length === 0) return;
        result.push({ role, content: segment });
        segment = [];
      };

      for (const part of message.content) {
        if (part.kind === 'toolCall') {
          flushText();
          if (replayReasoningContent && !encryptedReasoning && !previousWasToolCall) {
            result.push({
              type: 'reasoning',
              content: [{ type: 'reasoning_text', text: pendingThinking || REASONING_PLACEHOLDER }],
              summary: [],
            });
          }
          result.push({
            type: 'function_call',
            call_id: part.callId,
            name: part.name,
            arguments: part.inputJson,
          });
          previousWasToolCall = true;
          continue;
        }
        previousWasToolCall = false;
        if (part.kind === 'text') {
          segment.push({ type: 'output_text', text: part.value });
        } else if (part.kind === 'thinking') {
          const replayed = encryptedReasoning && allowLegacyEncrypted ? encryptedReasoningItem(part) : undefined;
          if (replayed) {
            flushText();
            result.push(replayed);
          } else if (replayReasoningContent && !encryptedReasoning && !foreign) pendingThinking += part.value;
        } else if (part.kind === 'data') {
          requireCanonicalImage(part);
          if (!supportsImageInput) throw unsupportedImageCapabilityError('OpenAI Responses');
          throw unsupportedImageRoleError('OpenAI Responses', role);
        } else if (part.kind !== 'toolResult') assertNever(part);
      }
      flushText();
    } else {
      const toolResults: ResponsesInputItem[] = [];
      const contentParts: ResponsesInputContentPart[] = [];
      let textContent = '';
      for (const part of message.content) {
        if (part.kind === 'text') {
          textContent += part.value;
          contentParts.push({ type: 'input_text', text: part.value });
        } else if (part.kind === 'toolResult') {
          toolResults.push({
            type: 'function_call_output',
            call_id: part.callId,
            output: stringifyToolResult(part.content),
          });
        } else if (part.kind === 'data') {
          const imagePart = requireOpenAIImage(part, 'OpenAI Responses');
          if (!supportsImageInput) throw unsupportedImageCapabilityError('OpenAI Responses');
          contentParts.push({
            type: 'input_image',
            image_url: `data:${imagePart.mediaType};base64,${imagePart.base64}`,
            detail: 'auto',
          });
        } else if (part.kind !== 'thinking' && part.kind !== 'toolCall') assertNever(part);
      }
      if (contentParts.length > 0) {
        result.push({
          role,
          content: contentParts.some((part) => part.type === 'input_image') ? contentParts : textContent,
        });
      }
      result.push(...toolResults);
    }
  }

  const developerPrefix = developerPrefixParts.join('\n\n');
  if (developerPrefix) {
    result.unshift({ type: 'message', role: 'developer', content: developerPrefix });
  }
  return {
    input: result,
    ...(instructionParts.length > 0 ? { instructions: instructionParts.join('\n\n') } : {}),
  };
}

export function convertResponsesTools(
  tools: readonly vscode.LanguageModelChatTool[] | undefined,
  enableStrict = false,
): ResponsesToolDefinition[] | undefined {
  if (!tools?.length) {
    return undefined;
  }

  return tools.map((tool) => {
    const definition = convertFunctionTool(tool, enableStrict);
    // Responses may normalize an omitted strict flag into strict mode. Explicitly
    // opt out when disabled or unsafe so optional parameters stay optional.
    return { type: 'function', ...definition, strict: definition.strict ?? false };
  });
}

function stringifyToolResult(content: readonly CanonicalToolResultContentPart[]): string {
  let result = '';
  for (const part of content) {
    if (part.kind === 'data') {
      throw new vscode.LanguageModelError(isCanonicalImagePart(part)
        ? 'This Relay protocol cannot encode images inside tool results. Attach the image to a user message instead.'
        : 'This Relay protocol cannot encode non-text data inside tool results. Return text instead.');
    }
    result += part.value;
  }
  return result;
}

function unsupportedImageRoleError(protocol: string, role: string): vscode.LanguageModelError {
  return new vscode.LanguageModelError(
    `${protocol} cannot encode image attachments in ${role} messages. Attach the image to a user message instead.`,
  );
}

function unsupportedImageCapabilityError(protocol: string): vscode.LanguageModelError {
  return new vscode.LanguageModelError(
    `${protocol} target does not support image input. Resolve the image through the vision proxy before conversion.`,
  );
}

function requireCanonicalImage(part: CanonicalDataPart): CanonicalDataPart {
  if (isCanonicalImagePart(part)) return part;
  throw new vscode.LanguageModelError(
    'This Relay protocol cannot encode non-image data attachments. Convert the data to text before sending it.',
  );
}

function requireOpenAIImage(
  part: CanonicalDataPart,
  protocol: 'OpenAI Chat Completions' | 'OpenAI Responses',
): { readonly mediaType: string; readonly base64: string } {
  requireCanonicalImage(part);
  const mediaType = normalizeImageMediaType(part.mimeType);
  if (!mediaType) {
    throw new vscode.LanguageModelError(
      `${protocol} accepts only JPEG, PNG, GIF, or WebP image attachments. Convert the image and try again.`,
    );
  }
  return { mediaType, base64: part.base64 };
}

function assertRolePartCompatibility(
  role: CanonicalMessageRole,
  content: readonly CanonicalInputPart[],
  protocol: string,
): void {
  if (role !== 'assistant' && role !== 'user' && role !== 'system') {
    throw new vscode.LanguageModelError('This message role is not supported and cannot be sent safely.');
  }
  for (const part of content) {
    if (part.kind === 'toolCall' && role !== 'assistant') {
      throw new vscode.LanguageModelError(`${protocol} cannot encode a tool call in a ${role} message.`);
    }
    if (part.kind === 'toolResult' && role !== 'user') {
      throw new vscode.LanguageModelError(`${protocol} cannot encode a tool result in a ${role} message.`);
    }
    if (part.kind === 'thinking' && role !== 'assistant') {
      throw new vscode.LanguageModelError(`${protocol} cannot encode thinking data in a ${role} message.`);
    }
  }
}

function assertNever(value: never): never {
  throw new vscode.LanguageModelError(`Unsupported canonical message part: ${String(value)}`);
}

// ---------------------------------------------------------------------------
// Claude Messages conversion
// ---------------------------------------------------------------------------

export interface ClaudeConversionOptions {
  readonly supportsImageInput: boolean;
  readonly promptCaching?: boolean;
  readonly cacheTTL?: '5m' | '1h';
  readonly protocolIdentity?: string;
  readonly requiresThinkingState?: boolean;
}

export function convertClaudeMessages(
  request: CanonicalChatRequestSnapshot,
  options: ClaudeConversionOptions,
): { system?: string | ClaudeContentBlockText[]; messages: ClaudeMessage[] } {
  const messages = request.messages;
  const result: { role: ClaudeMessage['role']; content: ClaudeContentBlock[] }[] = [];
  const system: string[] = [];
  const pendingToolUseIds = new Set<string>();
  let pendingIndex: number | undefined;

  const discardPendingToolUses = () => {
    if (pendingIndex === undefined) return;
    const message = result[pendingIndex];
    message.content = message.content.filter((block) =>
      block.type !== 'tool_use' || !pendingToolUseIds.has(block.id));
    if (!message.content.length) result.splice(pendingIndex, 1);
    pendingToolUseIds.clear();
    pendingIndex = undefined;
  };

  for (const message of messages) {
    const { role } = message;
    assertRolePartCompatibility(message.role, message.content, 'Claude Messages');
    const blocks: ClaudeContentBlock[] = [];
    let textContent = '';
    let interruptsToolChain = false;
    if (role === 'assistant' || role === 'system') discardPendingToolUses();
    const replay = matchingReplayStates(message, 'messages', options.protocolIdentity);
    if (replay.length) {
      for (const state of replay) for (const block of state.claude ?? []) {
        if (block.type === 'text' && !block.text) continue;
        blocks.push(block);
        if (block.type === 'tool_use') pendingToolUseIds.add(block.id);
      }
    } else if (role === 'assistant' && message.content.some(part => part.kind === 'toolCall')
      && (hasForeignProtocolState(message, 'messages', options.protocolIdentity)
        || (options.requiresThinkingState && message.content.some(part => part.kind === 'thinking' && part.value)))) {
      throw new vscode.LanguageModelError(t('Native thinking tool history is missing its matching signed state. Start a new conversation.'));
    }
    for (const part of replay.length ? [] : message.content) {
      if (part.kind === 'text') {
        if (role === 'system') textContent += part.value;
        // Anthropic rejects empty text blocks.
        else if (part.value) blocks.push({ type: 'text', text: part.value });
        interruptsToolChain = role === 'user';
      } else if (part.kind === 'toolCall') {
        blocks.push({ type: 'tool_use', id: part.callId, name: part.name, input: canonicalToolInput(part) });
        if (role === 'assistant') pendingToolUseIds.add(part.callId);
      } else if (part.kind === 'toolResult') {
        const content = stringifyToolResult(part.content);
        if (pendingToolUseIds.delete(part.callId)) {
          blocks.push({ type: 'tool_result', tool_use_id: part.callId, content });
          if (!pendingToolUseIds.size) pendingIndex = undefined;
        }
      } else if (part.kind === 'data') {
        const imagePart = requireCanonicalImage(part);
        if (!options.supportsImageInput) throw unsupportedImageCapabilityError('Claude Messages');
        if (role !== 'user') throw unsupportedImageRoleError('Claude Messages', role);
        const mediaType = normalizeImageMediaType(imagePart.mimeType);
        if (!mediaType) {
          throw new vscode.LanguageModelError(
            'Claude Messages accepts only JPEG, PNG, GIF, or WebP image attachments. Convert the image and try again.',
          );
        }
        blocks.push({
          type: 'image',
          source: { type: 'base64', media_type: mediaType, data: imagePart.base64 },
        });
        interruptsToolChain = role === 'user';
      } else if (part.kind !== 'thinking') assertNever(part);
    }
    if (interruptsToolChain) discardPendingToolUses();
    if (role === 'system') {
      if (textContent) system.push(textContent);
    } else if (blocks.length) {
      if (role === 'assistant' && pendingToolUseIds.size > 0) pendingIndex = result.length;
      result.push({ role, content: blocks });
    }
  }
  discardPendingToolUses();
  // Removing an unanswered tool can join two previously separated user turns.
  // Append into our own arrays only after resolving those boundaries.
  const merged: typeof result = [];
  for (const message of result) {
    const previous = merged.at(-1);
    if (previous?.role === message.role) previous.content.push(...message.content);
    else merged.push(message);
  }
  if (options.promptCaching) applyLastTwoUserCacheControl(merged, options.cacheTTL ?? '5m');
  return {
    system: buildClaudeSystem(system.join('\n\n'), options.promptCaching, options.cacheTTL),
    messages: merged,
  };
}

export function convertClaudeTools(
  tools: readonly vscode.LanguageModelChatTool[] | undefined,
  promptCaching = false,
  cacheTTL: '5m' | '1h' = '5m',
): ClaudeToolDefinition[] | undefined {
  if (!tools?.length) return undefined;
  const mapped: ClaudeToolDefinition[] = tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    input_schema: sanitizeJsonSchema(tool.inputSchema) ?? { type: 'object', properties: {} },
  }));
  if (promptCaching) mapped[mapped.length - 1].cache_control = makeCacheControl(cacheTTL);
  return mapped;
}

export function applyLastTwoUserCacheControl(messages: ClaudeMessage[], ttl: '5m' | '1h'): void {
  let count = 0;
  for (let index = messages.length - 1; index >= 0 && count < 2; index--) {
    const message = messages[index];
    if (message.role !== 'user' || typeof message.content === 'string' || !message.content.length) continue;
    const last = message.content.length - 1;
    message.content[last] = {
      ...message.content[last],
      cache_control: makeCacheControl(ttl),
    } as ClaudeContentBlock;
    count++;
  }
}

function buildClaudeSystem(
  text: string,
  caching = false,
  ttl: '5m' | '1h' = '5m',
): string | ClaudeContentBlockText[] | undefined {
  if (!text) return undefined;
  return caching ? [{ type: 'text', text, cache_control: makeCacheControl(ttl) }] : text;
}

function makeCacheControl(ttl: '5m' | '1h'): ClaudeCacheControl {
  return ttl === '1h' ? { type: 'ephemeral', ttl: '1h' } : { type: 'ephemeral' };
}
