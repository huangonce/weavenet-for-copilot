import { isDeepStrictEqual } from 'node:util';
import { isHighSurrogate, jsonStringBytes } from '../utf8';
import { createRelayStreamError } from './errors';
import { parseRelayToolArguments } from './toolArguments';
import { relayText } from './textFields';
import type { ResponsesMessageOutputContentPart, ResponsesOutputItem, ResponsesOutputItemFunctionCall, ResponsesStreamEvent } from './types';
import { cloneReplayState, MAX_PROTOCOL_REPLAY_ITEMS, ReplayBudget } from './replayState';

/** Retains message boundaries and phase even when only added+delta events carry them. */
export class ResponsesReplayCollector {
  private readonly items = new Map<number, ResponsesOutputItem>();
  private readonly indices = new Map<string, number>();
  private readonly itemIds: string[] = [];
  private readonly sizes = new Map<number, number>();
  private readonly completedMessageParts = new Map<number, Set<number>>();
  private readonly functionPhases = new Map<number, 'pending' | 'final' | 'incomplete'>();
  private readonly budget = new ReplayBudget();
  private nextIndex = 0;

  itemAt(index: number): ResponsesOutputItem | undefined {
    return this.items.get(index);
  }

  consume(event: ResponsesStreamEvent): number | undefined {
    if ((event.type === 'response.output_item.added' || event.type === 'response.output_item.done') && event.item) {
      const existing = event.type === 'response.output_item.done' && event.output_index === undefined && !event.item.id
        ? [...this.items].filter(([, item]) => item.type === event.item!.type) : [];
      return this.put(event.item, event.output_index ?? (existing.length === 1 ? existing[0][0] : undefined),
        event.type === 'response.output_item.added');
    } else if (event.type === 'response.output_text.delta' || event.type === 'response.refusal.delta'
      || event.type === 'response.output_text.done' || event.type === 'response.refusal.done' || event.type === 'response.content_part.done') {
      return this.consumeMessagePart(event);
    } else if (event.type === 'response.reasoning_text.delta' || event.type === 'response.reasoning_summary_text.delta') {
      const index = this.index(event.output_index ?? (event.item_id ? undefined : 0), event.item_id);
      const prior = this.items.get(index);
      if (prior && prior.type !== 'reasoning') throw new Error('Responses changed the type of an output index.');
      if (!prior) this.put({ type: 'reasoning', id: event.item_id, content: [], summary: [] }, index);
      const item = this.items.get(index);
      if (item?.type !== 'reasoning') return;
      const partIndex = event.summary_index ?? event.content_index ?? 0;
      if (!Number.isInteger(partIndex) || partIndex < 0 || partIndex >= MAX_PROTOCOL_REPLAY_ITEMS) throw new Error('Invalid Responses reasoning index.');
      const summary = event.type === 'response.reasoning_summary_text.delta';
      const field = summary ? 'summary' : 'content';
      const type = summary ? 'summary_text' : 'reasoning_text';
      if (!item[field]) this.adjustBytes(index, `,"${field}":[]`.length);
      const parts: { type: 'summary_text' | 'reasoning_text'; text: string }[] = item[field] ??= [];
      if (!Array.isArray(parts)) throw createRelayStreamError('Responses', 'received invalid reasoning parts');
      if (parts.length <= partIndex) {
        const added = partIndex + 1 - parts.length;
        this.adjustBytes(index, added * `,{"type":"${type}","text":""}`.length - Number(!parts.length));
        while (parts.length <= partIndex) parts.push({ type, text: '' });
      }
      const part = parts[partIndex];
      if (part?.type !== type || typeof part.text !== 'string') throw createRelayStreamError('Responses', 'received invalid reasoning part');
      const delta = event.delta ?? '';
      this.appendBytes(index, part.text, delta);
      part.text += delta;
      return index;
    } else if (event.type === 'response.function_call_arguments.done' || event.type === 'response.function_call_arguments.delta') {
      this.consumeArguments(event);
    }
  }

  finish(
    output?: readonly ResponsesOutputItem[],
    termination: 'completed' | 'incomplete' = 'completed',
    onItem?: (item: ResponsesOutputItem, index: number) => void,
  ): ResponsesOutputItem[] {
    if (output?.length) {
      for (const [index, item] of output.entries()) this.put(item, index);
      for (const [index, item] of this.items) {
        if (index < output.length) continue;
        if (termination === 'completed' && item.type === 'function_call') {
          throw createRelayStreamError('Responses', 'terminal snapshot omitted a function call');
        }
        this.items.delete(index);
      }
    }
    const ordered = [...this.items].filter(([, item]) => termination === 'completed' || item.type !== 'function_call')
      .sort(([a], [b]) => a - b);
    const seen = new Set<string>();
    for (const [index, item] of ordered) {
      if (item.type !== 'function_call') continue;
      if (this.functionPhases.get(index) !== 'final' || !item.name?.trim() || !item.call_id?.trim() || !item.arguments.trim()) {
        throw createRelayStreamError('Responses', 'received an incomplete function call');
      }
      if (seen.has(item.call_id)) throw createRelayStreamError('Responses', 'received duplicate function call IDs');
      seen.add(item.call_id);
      parseRelayToolArguments('Responses', item.arguments);
      if (item.status === 'in_progress') item.status = 'completed';
    }
    const result = cloneReplayState(ordered.map(([, item]) => item));
    if (onItem) for (const [index, item] of ordered) onItem(item, index);
    return result;
  }

  private consumeArguments(event: ResponsesStreamEvent): void {
    const index = this.index(event.output_index ?? (event.item_id ? undefined : 0), event.item_id);
    const done = event.type === 'response.function_call_arguments.done';
    let item = this.items.get(index);
    if (done || !item || (event.item_id && item.id !== event.item_id)) {
      // Arguments can arrive before item.added. Give the placeholder the same
      // index and memory budget as any ordinary function item.
      this.put({ type: 'function_call', id: event.item_id, name: event.name ?? '', arguments: event.arguments ?? '',
        status: done ? 'completed' : undefined }, index, !done);
      if (done) return;
      item = this.items.get(index);
    }
    if (item?.type !== 'function_call') throw createRelayStreamError('Responses', 'function arguments changed output type');
    const delta = event.delta ?? '';
    if (!delta) return;
    if (this.functionPhases.get(index) === 'final') {
      throw createRelayStreamError('Responses', 'received invalid or late function arguments');
    }
    this.appendBytes(index, item.arguments, delta);
    item.arguments += delta;
  }

  private appendBytes(index: number, prior: string, delta: string): void {
    if (typeof delta !== 'string') throw createRelayStreamError('Responses', 'received invalid output delta');
    // Two escaped lone surrogates (12 bytes) may join into one code point (4 bytes).
    const first = delta.charCodeAt(0);
    const joined = first >= 0xdc00 && first <= 0xdfff && isHighSurrogate(prior.charCodeAt(prior.length - 1));
    this.adjustBytes(index, jsonStringBytes(delta) - 2 - (joined ? 8 : 0));
  }

  private adjustBytes(index: number, change: number): void {
    this.budget.adjust(change);
    this.sizes.set(index, (this.sizes.get(index) ?? 0) + change);
  }

  private mergeFunction(index: number, item: ResponsesOutputItemFunctionCall, prior: ResponsesOutputItemFunctionCall | undefined, added: boolean): void {
    for (const key of ['id', 'call_id', 'name'] as const) {
      const next = item[key];
      const previous = prior?.[key];
      if ((next !== undefined && typeof next !== 'string') || (next && previous && next !== previous)) {
        throw createRelayStreamError('Responses', 'received inconsistent function call identity');
      }
      if (!next && previous) item[key] = previous;
    }
    const phase = this.functionPhases.get(index);
    if (item.arguments !== undefined && typeof item.arguments !== 'string') {
      throw createRelayStreamError('Responses', 'received invalid function call arguments');
    }
    if (!item.arguments?.trim()) item.arguments = prior?.arguments ?? '';
    else if (phase === 'final' && prior && item.arguments !== prior.arguments) {
      // A repeated final snapshot may format the same JSON differently.
      if (!isDeepStrictEqual(parseRelayToolArguments('Responses', prior.arguments), parseRelayToolArguments('Responses', item.arguments))) {
        throw createRelayStreamError('Responses', 'received inconsistent function call arguments');
      }
    } else if (added && prior?.arguments) item.arguments = prior.arguments;

    if (phase === 'incomplete' || (item.status !== undefined && item.status !== 'completed' && !(added && item.status === 'in_progress'))) {
      this.functionPhases.set(index, 'incomplete');
    } else {
      this.functionPhases.set(index, added && phase !== 'final' ? 'pending' : 'final');
    }
  }

  private consumeMessagePart(event: ResponsesStreamEvent): number | undefined {
    const done = event.type !== 'response.output_text.delta' && event.type !== 'response.refusal.delta';
    const refusal = event.type === 'response.refusal.delta' || event.type === 'response.refusal.done'
      || (event.type === 'response.content_part.done' && event.part?.type === 'refusal');
    const value = !done ? event.delta : event.type === 'response.content_part.done'
      ? messagePartText(event.part) : refusal ? event.refusal : event.text;
    if (value == null || value === '') return;
    if (typeof value !== 'string') throw createRelayStreamError('Responses', 'received invalid message text');
    const index = this.index(event.output_index ?? (event.item_id ? undefined : 0), event.item_id);
    let item = this.items.get(index);
    if (!item || (event.item_id && !item.id && item.type === 'message')) {
      this.put({ type: 'message', role: 'assistant', content: [], ...item, id: event.item_id }, index);
      item = this.items.get(index);
    }
    if (item?.type !== 'message') throw createRelayStreamError('Responses', 'message changed output type');
    const partIndex = event.content_index ?? 0;
    if (!Number.isInteger(partIndex) || partIndex < 0 || partIndex >= MAX_PROTOCOL_REPLAY_ITEMS) throw new Error('Invalid Responses content index.');
    const content = item.content ??= [];
    const previous = content[partIndex];
    const prior = messagePartText(previous) ?? '';
    const completed = this.completedMessageParts.get(index);
    if (prior && (previous.type === 'refusal') !== refusal) throw createRelayStreamError('Responses', 'message part changed type');
    if (completed?.has(partIndex)) {
      if (!done || prior !== value) throw createRelayStreamError('Responses', 'received conflicting completed message part');
      return index;
    }
    if (done && !value.startsWith(prior)) throw createRelayStreamError('Responses', 'completed output disagrees with streamed text');
    if (!done && prior && previous) {
      // Regular text deltas need only their own escaped size, not a new part.
      this.appendBytes(index, prior, value);
      if (refusal) previous.refusal = prior + value;
      else previous.text = prior + value;
      return index;
    }
    const part: ResponsesMessageOutputContentPart = refusal ? { type: 'refusal', refusal: value } : { type: 'output_text', text: value };
    // Only this slot and its preceding placeholders change. Rebuilding every
    // earlier part for each content_part.done would be quadratic.
    const bytes = Buffer.byteLength(JSON.stringify(part));
    const gap = partIndex - content.length;
    this.adjustBytes(index, previous ? bytes - Buffer.byteLength(JSON.stringify(previous))
      : bytes + gap * EMPTY_PART_BYTES + (content.length ? 1 : 0));
    setMessagePart(content, partIndex, part);
    if (done) {
      const parts = completed ?? new Set<number>();
      parts.add(partIndex);
      this.completedMessageParts.set(index, parts);
    }
    return index;
  }

  private put(raw: ResponsesOutputItem, explicitIndex?: number, added = false): number | undefined {
    if (!['message', 'function_call', 'reasoning'].includes(raw.type)) {
      if (explicitIndex !== undefined && this.functionPhases.has(explicitIndex)) throw createRelayStreamError('Responses', 'function call changed output type');
      return;
    }
    const index = this.index(explicitIndex, raw.id);
    const prior = this.items.get(index);
    // A complete flat call only contains immutable primitives. Merging missing
    // identity fields can only grow it, so the size check below covers both.
    const item = !added && raw.type === 'function_call' && typeof raw.arguments === 'string' && raw.arguments.trim()
      && !Object.values(raw).some(value => typeof value === 'object')
      ? { ...raw } : cloneReplayState(raw);
    if (item.type === 'reasoning') {
      // The Agent Host bridge represents absent optional fields as JSON null.
      if (item.encrypted_content === null) delete item.encrypted_content;
      if (item.content === null) delete item.content;
      if (item.summary === null) delete item.summary;
      for (const part of [...(item.summary ?? []), ...(item.content ?? [])]) relayText('Responses', part?.text);
    } else if (item.type === 'message') {
      for (const part of item.content ?? []) relayText('Responses', part?.type === 'refusal' ? part.refusal : part?.text);
    }
    if (prior && prior.type !== item.type && (prior.type === 'function_call' || item.type === 'function_call')) {
      throw createRelayStreamError('Responses', 'function call changed output type');
    }
    if (item.type === 'function_call') this.mergeFunction(index, item, prior?.type === 'function_call' ? prior : undefined, added);
    if (prior?.type !== item.type) this.completedMessageParts.delete(index);
    if (item.type === 'message' && prior?.type === 'message') {
      if (!Object.hasOwn(item, 'phase') && Object.hasOwn(prior, 'phase')) item.phase = prior.phase;
      if (!item.content) item.content = prior.content;
      else {
        for (const partIndex of this.completedMessageParts.get(index) ?? []) {
          const finished = prior.content?.[partIndex];
          const snapshot = item.content[partIndex];
          if (finished && (!snapshot || (snapshot.type === finished.type && !messagePartText(snapshot)))) {
            setMessagePart(item.content, partIndex, finished);
          } else if (finished && (snapshot.type !== finished.type || !messagePartText(snapshot)?.startsWith(messagePartText(finished) ?? ''))) {
            throw createRelayStreamError('Responses', 'completed output disagrees with streamed text');
          }
        }
      }
    }
    if (item.type === 'reasoning' && prior?.type === 'reasoning') {
      if (!item.content?.length && prior.content?.length) item.content = prior.content;
      if (!item.summary?.length && prior.summary?.length) item.summary = prior.summary;
    }
    const bytes = Buffer.byteLength(JSON.stringify(item), 'utf8');
    this.budget.adjust(bytes - (this.sizes.get(index) ?? 0));
    this.sizes.set(index, bytes);
    this.items.set(index, item);
    return index;
  }

  private index(explicit?: number, id?: string): number {
    const prior = id ? this.indices.get(id) : undefined;
    if (prior !== undefined && explicit !== undefined && explicit !== prior) {
      throw new Error('Responses changed an item output index.');
    }
    const index = explicit ?? prior ?? this.nextIndex;
    if (!Number.isInteger(index) || index < 0 || index >= MAX_PROTOCOL_REPLAY_ITEMS) throw new Error('Invalid Responses output index.');
    // IDs may first arrive on a delta or be absent from later snapshots.
    // Keep this binding for the entire stream, independent of item replacement.
    if (id != null && prior === undefined) {
      if (typeof id !== 'string' || !id.trim() || this.itemIds[index] !== undefined) {
        throw createRelayStreamError('Responses', 'received inconsistent function call or output item identity');
      }
      this.itemIds[index] = id;
      this.indices.set(id, index);
    }
    this.nextIndex = Math.max(this.nextIndex, index + 1);
    return index;
  }
}

function messagePartText(part: ResponsesMessageOutputContentPart | undefined): string | undefined {
  const value = part?.type === 'output_text' ? part.text : part?.type === 'refusal' ? part.refusal : undefined;
  return typeof value === 'string' ? value : undefined;
}

const EMPTY_PART_BYTES = Buffer.byteLength('{"type":"output_text","text":""},');

function setMessagePart(content: ResponsesMessageOutputContentPart[], index: number, part: ResponsesMessageOutputContentPart): void {
  while (content.length < index) content.push({ type: 'output_text', text: '' });
  content[index] = part;
}
