import { randomUUID } from 'node:crypto';
import { exceedsUtf8Bytes } from '../utf8';
import { MAX_PROTOCOL_REPLAY_BYTES, PROTOCOL_REPLAY_METADATA_KEY, type ProtocolReplayState } from '../relay/replayState';
import { MAX_VISION_REPLAY_BYTES, VISION_REPLAY_METADATA_KEY, type VisionReplayState } from '../relay/visionReplay';

export const HOST_REPLAY_PREFIX = 'weavenet-replay:';
const PREFIX = `${HOST_REPLAY_PREFIX}v1:`;
const MAX_PAYLOAD_BYTES = MAX_PROTOCOL_REPLAY_BYTES + MAX_VISION_REPLAY_BYTES + 256;
const MAX_ENCODED_LENGTH = PREFIX.length + 4 * Math.ceil(MAX_PAYLOAD_BYTES / 3);

/** Agent Host preserves encrypted_content, but drops arbitrary thinking metadata. This envelope is opaque, not encrypted. */
export function hostReplayMetadata(metadata: Readonly<Record<string, unknown>>): {
  id: string; metadata: Record<string, unknown>;
} {
  return { id: `weavenet-replay-${randomUUID()}`, metadata: { ...metadata, encrypted_content: PREFIX + encode(metadata) } };
}

function encode(metadata: Readonly<Record<string, unknown>>): string {
  const json = JSON.stringify({ version: 1, metadata });
  if (exceedsUtf8Bytes(json, MAX_PAYLOAD_BYTES)) throw new Error('Host replay metadata exceeds the bounded response limit.');
  return Buffer.from(json, 'utf8').toString('base64');
}

/** Decoded fields still require the same strict, identity-bound snapshot validation as ordinary metadata. */
export function decodeHostReplayMetadata(
  value: unknown,
  protocol?: ProtocolReplayState,
  vision?: VisionReplayState,
): Record<string, unknown> | undefined {
  if (typeof value !== 'string' || !value.startsWith(HOST_REPLAY_PREFIX)) return undefined;
  if (!value.startsWith(PREFIX) || value.length > MAX_ENCODED_LENGTH) throw new Error('Invalid host replay envelope.');
  const encoded = value.slice(PREFIX.length);
  if (!encoded || encoded.length % 4 !== 0) throw new Error('Invalid host replay envelope.');
  // Native chat can retain both copies. Reuse only a validated snapshot with
  // exactly the same wire bytes. The Agent Host may retain the envelope alone.
  if (protocol || vision) {
    const known = protocol ? { [PROTOCOL_REPLAY_METADATA_KEY]: protocol } : { [VISION_REPLAY_METADATA_KEY]: vision };
    if (encoded === encode(known)) return known;
  }
  const bytes = Buffer.from(encoded, 'base64');
  // Re-encoding rejects ignored bytes, non-standard alphabets and invalid padding.
  if (bytes.length > MAX_PAYLOAD_BYTES || bytes.toString('base64') !== encoded) throw new Error('Invalid host replay envelope.');
  const envelope: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes));
  if (!record(envelope) || envelope.version !== 1 || Object.keys(envelope).some(key => key !== 'version' && key !== 'metadata')
    || !record(envelope.metadata)) throw new Error('Invalid host replay envelope.');
  const metadata = envelope.metadata;
  const keys = Object.keys(metadata);
  if (keys.length !== 1 || ![PROTOCOL_REPLAY_METADATA_KEY, VISION_REPLAY_METADATA_KEY].includes(keys[0])) {
    throw new Error('Invalid host replay envelope.');
  }
  return metadata;
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
