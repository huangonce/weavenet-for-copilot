import { createRelayStreamError } from './errors';
import { ResponsesReplayCollector } from './responsesReplay';
import type { ResponsesMessageOutputContentPart, ResponsesOutputItem, ResponsesStreamEvent, StreamCallbacks, ToolCall } from './types';

type TextKind = 'output_text' | 'refusal' | 'summary_text' | 'reasoning_text';

/** Deltas and snapshots describe the same indexed parts. Only publish their unseen suffixes. */
export class ResponsesStreamOutput {
  private readonly replay = new ResponsesReplayCollector();
  private readonly published = new Map<string, string>();
  private readonly closed = new Set<number>();
  private nextItem = 0;
  private nextMessagePart = 0;
  parts = 0;

  constructor(private readonly callbacks: StreamCallbacks) {}

  consume(event: ResponsesStreamEvent): void {
    const index = this.replay.consume(event);
    if (index === undefined) return;
    if (event.type === 'response.output_item.done') {
      if (index < this.nextItem) return;
      this.closed.add(index);
      while (this.closed.delete(this.nextItem)) {
        this.publishItem(this.replay.itemAt(this.nextItem)!, this.nextItem);
        this.nextItem++;
        this.nextMessagePart = 0;
      }
      return;
    }

    // A relay may omit intermediate events. Keep later slots in replay until
    // preceding items finish, so terminal-only commentary still precedes the answer.
    if (index !== this.nextItem) return;
    const item = this.replay.itemAt(index);
    if (item?.type === 'message') {
      const partIndex = event.content_index ?? 0;
      if (partIndex !== this.nextMessagePart || event.type === 'response.output_item.added') return;
      const part = item.content?.[partIndex];
      if (part) this.publishMessagePart(index, partIndex, part, event.delta);
      if (event.type?.endsWith('.done')) this.nextMessagePart++;
    } else if (item?.type === 'reasoning' && event.delta) {
      const partIndex = event.summary_index ?? event.content_index ?? 0;
      const part = event.type === 'response.reasoning_summary_text.delta' ? item.summary?.[partIndex] : item.content?.[partIndex];
      if (part) this.publish(index, partIndex, part.type, part.text, event.delta);
    }
  }

  finish(output?: readonly ResponsesOutputItem[], completedCalls?: ReadonlyMap<number, ToolCall>): ResponsesOutputItem[] {
    const seen = new Set<string>();
    const items = this.replay.finish(output, (item, index) => {
      if (completedCalls && item.type === 'function_call') {
        const call = completedCalls.get(index);
        if (!call || seen.has(call.id) || (item.call_id && item.call_id !== call.id)
          || (item.name && item.name !== call.function.name)) {
          throw createRelayStreamError('Responses', 'inconsistent function call in replay');
        }
        // A relay can repeat an empty item.added placeholder, even after
        // arguments.done. Publish and replay the same finalized argument bytes.
        item.arguments = call.function.arguments;
        item.name = call.function.name;
        if (item.status === 'in_progress') item.status = 'completed';
        seen.add(call.id);
      }
      this.publishItem(item, index);
    });
    if (completedCalls && seen.size !== completedCalls.size) {
      throw createRelayStreamError('Responses', 'missing function call in replay');
    }
    return items;
  }

  private publishItem(item: ResponsesOutputItem, index: number): void {
    if (item.type === 'message') {
      item.content?.forEach((part, i) => this.publishMessagePart(index, i, part));
    } else if (item.type === 'reasoning') {
      item.summary?.forEach((part, i) => this.publish(index, i, 'summary_text', part.text));
      item.content?.forEach((part, i) => this.publish(index, i, 'reasoning_text', part.text));
    }
  }

  private publishMessagePart(index: number, partIndex: number, part: ResponsesMessageOutputContentPart, delta?: string): void {
    if (part.type === 'output_text') this.publish(index, partIndex, part.type, part.text, delta);
    else if (part.type === 'refusal') this.publish(index, partIndex, part.type, part.refusal, delta);
  }

  private publish(index: number, partIndex: number, kind: TextKind, text: string | undefined, delta?: string): void {
    if (!text) return;
    const key = `${index}/${kind}/${partIndex}`;
    const prior = this.published.get(key) ?? '';
    let suffix = delta;
    // In-order deltas are append-only. Avoid rescanning the accumulated text on every token.
    if (!suffix || prior.length + suffix.length !== text.length) {
      if (!text.startsWith(prior)) throw createRelayStreamError('Responses', 'completed output disagrees with streamed text');
      suffix = text.slice(prior.length);
    }
    if (!suffix) return;
    if (kind === 'output_text') this.callbacks.onContent(suffix);
    else if (kind === 'refusal') this.callbacks.onRefusal?.(suffix);
    else this.callbacks.onReasoning(suffix);
    this.published.set(key, text);
    this.parts++;
  }
}
