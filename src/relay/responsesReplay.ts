import { stableJsonValue } from '../json';
import { createRelayStreamError } from './errors';
import type { ResponsesMessageOutputContentPart, ResponsesOutputItem, ResponsesOutputItemFunctionCall, ResponsesOutputItemMessage, ResponsesStreamEvent } from './types';
import { cloneReplayState, MAX_PROTOCOL_REPLAY_ITEMS, ReplayBudget } from './replayState';

/** Retains message boundaries and phase even when only added+delta events carry them. */
export class ResponsesReplayCollector {
  private readonly items = new Map<number, ResponsesOutputItem>();
  private readonly indices = new Map<string, number>();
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
    } else if (event.type === 'response.output_text.delta' || event.type === 'response.refusal.delta') {
      const index = this.index(event.output_index ?? (event.item_id ? undefined : 0), event.item_id);
      const prior = this.items.get(index);
      if (prior && prior.type !== 'message') throw new Error('Responses changed the type of an output index.');
      let item: ResponsesOutputItemMessage = prior?.type === 'message' ? prior
        : { type: 'message', role: 'assistant', id: event.item_id, content: [] };
      if (!prior) {
        this.put(item, index);
        item = this.items.get(index) as ResponsesOutputItemMessage;
      }
      const partIndex = event.content_index ?? 0;
      if (!Number.isInteger(partIndex) || partIndex < 0 || partIndex >= MAX_PROTOCOL_REPLAY_ITEMS) throw new Error('Invalid Responses content index.');
      const content = item.content ??= [];
      while (content.length <= partIndex) content.push({ type: 'output_text', text: '' });
      const delta = event.delta ?? '';
      this.budget.reserve(delta);
      this.sizes.set(index, (this.sizes.get(index) ?? 0) + Buffer.byteLength(delta, 'utf8'));
      if (event.type === 'response.refusal.delta') {
        content[partIndex] = { type: 'refusal', refusal: (content[partIndex].refusal ?? '') + delta };
      } else {
        content[partIndex] = { type: 'output_text', text: (content[partIndex].text ?? '') + delta };
      }
      return index;
    } else if (event.type === 'response.output_text.done' || event.type === 'response.refusal.done' || event.type === 'response.content_part.done') {
      return this.completeMessagePart(event);
    } else if (event.type === 'response.reasoning_text.delta' || event.type === 'response.reasoning_summary_text.delta') {
      const index = this.index(event.output_index ?? (event.item_id ? undefined : 0), event.item_id);
      const prior = this.items.get(index);
      if (prior && prior.type !== 'reasoning') throw new Error('Responses changed the type of an output index.');
      if (!prior) this.put({ type: 'reasoning', id: event.item_id, content: [], summary: [] }, index);
      const item = this.items.get(index);
      if (item?.type !== 'reasoning') return;
      const partIndex = event.summary_index ?? event.content_index ?? 0;
      if (!Number.isInteger(partIndex) || partIndex < 0 || partIndex >= MAX_PROTOCOL_REPLAY_ITEMS) throw new Error('Invalid Responses reasoning index.');
      const delta = event.delta ?? '';
      this.budget.reserve(delta);
      this.sizes.set(index, (this.sizes.get(index) ?? 0) + Buffer.byteLength(delta, 'utf8'));
      if (event.type === 'response.reasoning_summary_text.delta') {
        const parts = item.summary ??= [];
        while (parts.length <= partIndex) parts.push({ type: 'summary_text', text: '' });
        parts[partIndex].text += delta;
      } else {
        const parts = item.content ??= [];
        while (parts.length <= partIndex) parts.push({ type: 'reasoning_text', text: '' });
        parts[partIndex].text += delta;
      }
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
      parseArguments(item.arguments);
      if (item.status === 'in_progress') item.status = 'completed';
    }
    if (onItem) for (const [index, item] of ordered) onItem(item, index);
    return cloneReplayState(ordered.map(([, item]) => item));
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
    if (typeof delta !== 'string' || this.functionPhases.get(index) === 'final') {
      throw createRelayStreamError('Responses', 'received invalid or late function arguments');
    }
    this.budget.reserve(delta);
    this.sizes.set(index, (this.sizes.get(index) ?? 0) + Buffer.byteLength(delta, 'utf8'));
    item.arguments += delta;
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
      if (JSON.stringify(stableJsonValue(parseArguments(prior.arguments))) !== JSON.stringify(stableJsonValue(parseArguments(item.arguments)))) {
        throw createRelayStreamError('Responses', 'received inconsistent function call arguments');
      }
    } else if (added && prior?.arguments) item.arguments = prior.arguments;

    if (phase === 'incomplete' || (item.status !== undefined && item.status !== 'completed' && !(added && item.status === 'in_progress'))) {
      this.functionPhases.set(index, 'incomplete');
    } else {
      this.functionPhases.set(index, added && phase !== 'final' ? 'pending' : 'final');
    }
  }

  private completeMessagePart(event: ResponsesStreamEvent): number | undefined {
    const part: ResponsesMessageOutputContentPart | undefined = event.type === 'response.output_text.done'
      ? { type: 'output_text', text: event.text }
      : event.type === 'response.refusal.done' ? { type: 'refusal', refusal: event.refusal } : event.part;
    const value = messagePartText(part);
    if (!part || !value) return;

    const index = this.index(event.output_index ?? (event.item_id ? undefined : 0), event.item_id);
    const prior = this.items.get(index);
    if (prior?.type === 'function_call') throw createRelayStreamError('Responses', 'function call changed output type');
    if (prior && (prior.type !== 'message' || (prior.id && event.item_id && prior.id !== event.item_id))) return;
    const partIndex = event.content_index ?? 0;
    if (!Number.isInteger(partIndex) || partIndex < 0 || partIndex >= MAX_PROTOCOL_REPLAY_ITEMS) throw new Error('Invalid Responses content index.');
    const completed = this.completedMessageParts.get(index) ?? new Set<number>();
    // Both text.done and content_part.done can describe the same part.
    if (completed.has(partIndex)) return index;
    const content = [...(prior?.content ?? [])];
    // Keep only the content needed for display and replay.
    const completedPart: ResponsesMessageOutputContentPart = part.type === 'refusal'
      ? { type: 'refusal', refusal: value }
      : { type: 'output_text', text: value };
    setMessagePart(content, partIndex, completedPart);
    this.put({ type: 'message', role: 'assistant', ...prior, id: prior?.id ?? event.item_id, content }, index);
    completed.add(partIndex);
    this.completedMessageParts.set(index, completed);
    return index;
  }

  private put(raw: ResponsesOutputItem, explicitIndex?: number, added = false): number | undefined {
    if (!['message', 'function_call', 'reasoning'].includes(raw.type)) {
      if (explicitIndex !== undefined && this.functionPhases.has(explicitIndex)) throw createRelayStreamError('Responses', 'function call changed output type');
      return;
    }
    const index = this.index(explicitIndex, raw.id);
    if (!this.items.has(index) && this.items.size >= MAX_PROTOCOL_REPLAY_ITEMS) throw new Error('Responses returned too many output items.');
    const prior = this.items.get(index);
    const item = cloneReplayState(raw);
    if (item.type === 'reasoning') {
      // The Agent Host bridge represents absent optional fields as JSON null.
      if (item.encrypted_content === null) delete item.encrypted_content;
      if (item.content === null) delete item.content;
      if (item.summary === null) delete item.summary;
    }
    if (prior && prior.type !== item.type && (prior.type === 'function_call' || item.type === 'function_call')) {
      throw createRelayStreamError('Responses', 'function call changed output type');
    }
    if (item.type === 'function_call') this.mergeFunction(index, item, prior?.type === 'function_call' ? prior : undefined, added);
    const sameItem = prior && (!item.id || !prior.id || item.id === prior.id);
    if (!sameItem || item.type !== prior?.type) this.completedMessageParts.delete(index);
    if (sameItem && item.type === 'message' && prior.type === 'message') {
      if (!Object.hasOwn(item, 'phase') && Object.hasOwn(prior, 'phase')) item.phase = prior.phase;
      if (!item.content) item.content = prior.content;
      else {
        for (const partIndex of this.completedMessageParts.get(index) ?? []) {
          const finished = prior.content?.[partIndex];
          const snapshot = item.content[partIndex];
          if (finished && (!snapshot || (snapshot.type === finished.type && !messagePartText(snapshot)))) {
            setMessagePart(item.content, partIndex, finished);
          }
        }
      }
    }
    if (sameItem && item.type === 'reasoning' && prior.type === 'reasoning') {
      if (!item.content?.length && prior.content?.length) item.content = prior.content;
      if (!item.summary?.length && prior.summary?.length) item.summary = prior.summary;
    }
    const bytes = Buffer.byteLength(JSON.stringify(item), 'utf8');
    this.budget.adjust(bytes - (this.sizes.get(index) ?? 0));
    this.sizes.set(index, bytes);
    this.items.set(index, item);
    if (item.id) this.indices.set(item.id, index);
    return index;
  }

  private index(explicit?: number, id?: string): number {
    const prior = id ? this.indices.get(id) : undefined;
    if (prior !== undefined && explicit !== undefined && explicit !== prior) {
      throw new Error('Responses changed an item output index.');
    }
    const index = explicit ?? prior ?? this.nextIndex;
    if (!Number.isInteger(index) || index < 0 || index >= MAX_PROTOCOL_REPLAY_ITEMS) throw new Error('Invalid Responses output index.');
    this.nextIndex = Math.max(this.nextIndex, index + 1);
    return index;
  }
}

function parseArguments(value: string): object {
  let parsed: unknown;
  try { parsed = JSON.parse(value); }
  catch { throw createRelayStreamError('Responses', 'received invalid function call arguments'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw createRelayStreamError('Responses', 'received invalid function call arguments');
  }
  return parsed;
}

function messagePartText(part: ResponsesMessageOutputContentPart | undefined): string | undefined {
  const value = part?.type === 'output_text' ? part.text : part?.type === 'refusal' ? part.refusal : undefined;
  return typeof value === 'string' ? value : undefined;
}

function setMessagePart(content: ResponsesMessageOutputContentPart[], index: number, part: ResponsesMessageOutputContentPart): void {
  while (content.length < index) content.push({ type: 'output_text', text: '' });
  content[index] = part;
}
