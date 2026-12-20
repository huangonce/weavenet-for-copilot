import type * as vscode from 'vscode';
import { hostThinkingPart } from './hostApi';
import { createThinkingPart } from './helpers';
import { hostReplayMetadata } from './hostReplayCarrier';
import { snapshotVisionReplay, type CanonicalChatRequestSnapshot } from './canonicalRequest';
import { MAX_VISION_REPLAY_BYTES, MAX_VISION_REPLAY_ENTRIES, MAX_VISION_REPLAY_HISTORY_ENTRIES, VISION_REPLAY_METADATA_KEY, type VisionReplayEntry } from '../relay/visionReplay';

/** Packs internally generated entries; raw host metadata is validated by canonical snapshotting. */
export function createVisionReplayPart(identity: string, entries: readonly VisionReplayEntry[]): vscode.LanguageModelResponsePart | undefined {
  if (!hostThinkingPart()) return undefined;
  const retained: VisionReplayEntry[] = [];
  const keys = new Set<string>();
  let bytes = Buffer.byteLength(JSON.stringify({ version: 1, identity, entries: [] }), 'utf8');
  for (let index = entries.length - 1; index >= 0 && retained.length < MAX_VISION_REPLAY_ENTRIES; index--) {
    const entry = entries[index];
    if (keys.has(entry.key)) continue;
    const entryBytes = Buffer.byteLength(JSON.stringify(entry), 'utf8') + Number(retained.length > 0);
    if (bytes + entryBytes > MAX_VISION_REPLAY_BYTES) continue;
    bytes += entryBytes;
    keys.add(entry.key);
    retained.unshift(entry);
  }
  if (!retained.length) return undefined;
  const replay = snapshotVisionReplay({ version: 1, identity, entries: retained });
  const carrier = hostReplayMetadata({ [VISION_REPLAY_METADATA_KEY]: replay });
  return createThinkingPart('', carrier.id, carrier.metadata);
}

/** The newest matching history is bounded; conflicting copies never become evidence. */
export function collectVisionReplayEntries(snapshot: CanonicalChatRequestSnapshot, identity: string): ReadonlyMap<string, string> {
  const entries = new Map<string, string>();
  // Reference the request's immutable strings only for this scan. A null
  // marks a conflict even if the earlier entry has left the display window.
  const seen = new Map<string, string | null>();
  let bytes = 0;
  for (const message of snapshot.messages) {
    if (message.role !== 'assistant') continue;
    for (const part of message.content) {
      if (part.kind !== 'thinking' || part.visionReplay?.identity !== identity) continue;
      for (const entry of part.visionReplay.entries) {
        const original = seen.get(entry.key);
        if (original === null) continue;
        const retained = entries.delete(entry.key);
        if (original !== undefined && original !== entry.text) {
          if (retained) bytes -= Buffer.byteLength(original);
          seen.set(entry.key, null);
          continue;
        }
        if (original === undefined) seen.set(entry.key, entry.text);
        entries.set(entry.key, entry.text);
        if (retained) continue; // Same text, only its recency changed.
        bytes += Buffer.byteLength(entry.text, 'utf8');
        while (entries.size > MAX_VISION_REPLAY_HISTORY_ENTRIES || bytes > MAX_VISION_REPLAY_BYTES) {
          const oldest = entries.entries().next().value!;
          bytes -= Buffer.byteLength(oldest[1], 'utf8');
          entries.delete(oldest[0]);
        }
      }
    }
  }
  return entries;
}
