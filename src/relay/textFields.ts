import { createRelayStreamError } from './errors';
import type { RelayProtocol } from './types';

/**
 * Relay JSON is untrusted. A non-string has no usable length, so it would
 * bypass output buffering limits and be rendered as "[object Object]".
 */
export function relayText(protocol: RelayProtocol, value: unknown): string {
  if (value == null) return '';
  if (typeof value !== 'string') throw createRelayStreamError(protocol, 'received a non-text value in a text field');
  return value;
}
