import type { ClaudeContentBlock, ClaudeStreamEvent, ToolCall } from './types';
import { cloneReplayState, MAX_PROTOCOL_REPLAY_ITEMS, ReplayBudget } from './replayState';

export interface CompletedClaudeTool {
  readonly index: number;
  readonly call: ToolCall;
  readonly input: object;
}

/** Rebuild output blocks at their original indices, independently of display deltas. */
export class ClaudeReplayCollector {
  private readonly blocks = new Map<number, NonNullable<ClaudeStreamEvent['content_block']>>();
  private readonly stopped = new Set<number>();
  private readonly budget = new ReplayBudget();

  consume(event: ClaudeStreamEvent): void {
    const index = event.index ?? 0;
    if (!Number.isInteger(index) || index < 0) throw new Error('Claude returned an invalid content block index.');
    if (event.type === 'content_block_start' && event.content_block) {
      if (this.blocks.has(index)) throw new Error('Claude repeated a content block index.');
      if (this.blocks.size >= MAX_PROTOCOL_REPLAY_ITEMS) throw new Error('Claude returned too many content blocks.');
      if (event.content_block.type === 'tool_use') {
        // Reserve the original position. The parser owns all tool payloads.
        this.blocks.set(index, { type: 'tool_use' });
        return;
      }
      const block = cloneReplayState(event.content_block);
      if (!['text', 'thinking', 'redacted_thinking'].includes(block.type ?? '')) {
        throw new Error('Claude returned an unsupported content block for replay.');
      }
      this.budget.reserveJson(block);
      this.blocks.set(index, block);
      return;
    }
    if (event.type === 'content_block_delta' && event.delta) {
      if (this.stopped.has(index)) throw new Error('Claude sent content after a block ended.');
      const delta = event.delta;
      let block = this.blocks.get(index);
      if (!block && (delta.type === 'text_delta' || delta.type === 'thinking_delta' || delta.type === 'signature_delta')) {
        if (this.blocks.size >= MAX_PROTOCOL_REPLAY_ITEMS) throw new Error('Claude returned too many content blocks.');
        block = delta.type === 'text_delta' ? { type: 'text', text: '' } : { type: 'thinking', thinking: '', signature: '' };
        this.blocks.set(index, block);
      }
      if (!block) return;
      if ((delta.type === 'text_delta' && block.type !== 'text')
        || ((delta.type === 'thinking_delta' || delta.type === 'signature_delta') && block.type !== 'thinking')) {
        throw new Error('Claude sent a delta for a different content block type.');
      }
      if (delta.type === 'text_delta' && delta.text !== undefined) {
        this.budget.reserve(delta.text);
        block.text = (block.text ?? '') + delta.text;
      } else if (delta.type === 'thinking_delta' && delta.thinking !== undefined) {
        this.budget.reserve(delta.thinking);
        block.thinking = (block.thinking ?? '') + delta.thinking;
      } else if (delta.type === 'signature_delta' && delta.signature !== undefined) {
        this.budget.reserve(delta.signature);
        block.signature = (block.signature ?? '') + delta.signature;
      }
    }
    if (event.type === 'content_block_stop') this.stopped.add(index);
  }

  finish(calls: readonly CompletedClaudeTool[], discardIncomplete: boolean): ClaudeContentBlock[] {
    const result: ClaudeContentBlock[] = [];
    let nextCall = 0;
    for (const [index, block] of [...this.blocks].sort(([a], [b]) => a - b)) {
      // Truncation may leave both unsigned thinking and partial tool JSON.
      // Preserve visible text without interpreting incomplete protocol state.
      if (discardIncomplete && block.type !== 'text') continue;
      if (block.type === 'thinking') {
        if (typeof block.thinking !== 'string' || typeof block.signature !== 'string' || !block.signature.trim()) {
          throw new Error('Claude thinking ended without its signature; the response cannot be replayed safely.');
        }
        result.push({ type: 'thinking', thinking: block.thinking, signature: block.signature });
      } else if (block.type === 'redacted_thinking') {
        if (typeof block.data !== 'string' || !block.data) throw new Error('Claude returned invalid redacted thinking.');
        result.push({ type: 'redacted_thinking', data: block.data });
      } else if (block.type === 'text') {
        if (typeof block.text !== 'string') throw new Error('Claude returned invalid text content.');
        result.push({ type: 'text', text: block.text });
      } else if (block.type === 'tool_use') {
        const completed = calls[nextCall++];
        if (completed?.index !== index) {
          throw new Error('Claude returned an invalid tool block.');
        }
        const { call, input } = completed;
        result.push({ type: 'tool_use', id: call.id, name: call.function.name, input });
      }
    }
    if (nextCall !== calls.length) throw new Error('Claude returned an invalid tool block.');
    return cloneReplayState(result);
  }
}
