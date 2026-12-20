import { createRelayStreamError } from './errors';
import type { RelayProtocol } from './types';

// Walk only parsed tool inputs. A JSON literal such as 1e999 becomes Infinity,
// which JSON.stringify would silently replace with null in a tool or its replay.
function checkNumbers(value: unknown): void {
  if (typeof value === 'number' && !Number.isFinite(value)) throw new RangeError();
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const child of value) checkNumbers(child);
  } else {
    for (const key in value) if (Object.hasOwn(value, key)) checkNumbers((value as Record<string, unknown>)[key]);
  }
}

export function parseRelayToolArguments(protocol: RelayProtocol, value: string): object {
  try {
    const parsed: unknown = JSON.parse(value);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      checkNumbers(parsed);
      return parsed;
    }
  } catch {
    // Parser errors can contain fragments of private arguments.
  }
  throw createRelayStreamError(protocol, protocol === 'Responses'
    ? 'received invalid function call arguments' : 'received invalid tool call arguments');
}

export function stringifyRelayToolInput(protocol: 'OpenAI' | 'Claude', value: unknown = {}): string {
  try {
    checkNumbers(value);
    return JSON.stringify(value);
  } catch {
    throw createRelayStreamError(protocol, 'received invalid tool call arguments');
  }
}
