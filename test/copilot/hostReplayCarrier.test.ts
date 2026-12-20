import { describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import { LanguageModelThinkingPart } from '../support/vscode.mock';
import { hostReplayMetadata, decodeHostReplayMetadata } from '../../src/copilot/hostReplayCarrier';
import { snapshotChatRequest } from '../../src/copilot/canonicalRequest';
import { convertMessages, convertResponsesInput } from '../../src/copilot/convert';
import { PROTOCOL_REPLAY_METADATA_KEY, MAX_PROTOCOL_REPLAY_BYTES } from '../../src/relay/replayState';
import { VISION_REPLAY_METADATA_KEY } from '../../src/relay/visionReplay';

const identity = 'a'.repeat(64);
const protocol = { version: 1, identity, apiType: 'chat-completions', displayText: 'answer',
  chat: { role: 'assistant', content: 'answer', reasoning_content: 'original thought' } };
function snapshot(metadata: Record<string, unknown>) {
  return snapshotChatRequest([{ role: vscode.LanguageModelChatMessageRole.Assistant,
    content: [new vscode.LanguageModelTextPart('answer'), new LanguageModelThinkingPart('', 'carrier', metadata)], name: undefined }]);
}

describe('Agent Host opaque replay carrier', () => {
  it.each([
    { ...protocol, responses: [] },
    { version: 1, identity, apiType: 'messages', displayText: '', claude: [{ type: 'thinking', thinking: 'x', signature: ' ' }] },
    ...[
      { summary: [{ type: 'summary_text', text: 42 }] },
      { content: [{ type: 'input_text', text: 'unexpected' }] },
      { content: 'invalid' },
      { summary: Array.from({ length: 513 }, () => ({ type: 'summary_text', text: 'entry' })) },
      { encrypted_content: 'weavenet-replay:v1:AAAA' },
    ].map(fields => ({ version: 1, identity, apiType: 'responses', displayText: '', responses: [{ type: 'reasoning', ...fields }] })),
  ])('rejects mixed or invalid replay data in native and bridge history %#', state => {
    const direct = { [PROTOCOL_REPLAY_METADATA_KEY]: state };
    const carrier = hostReplayMetadata(direct);
    expect(() => snapshot(direct)).toThrow('Invalid protocol replay');
    expect(() => snapshot({ encrypted_content: carrier.metadata.encrypted_content })).toThrow('Invalid protocol replay');
  });

  it('reuses matching verified metadata while accepting an equivalent legacy envelope', () => {
    const direct = { [PROTOCOL_REPLAY_METADATA_KEY]: protocol };
    const carrier = hostReplayMetadata(direct);
    const parse = vi.spyOn(JSON, 'parse');
    try {
      const history = snapshot(carrier.metadata);
      expect(parse).not.toHaveBeenCalled();
      expect(history.messages[0].content[1]).toMatchObject({ protocolReplay: protocol });
    } finally {
      parse.mockRestore();
    }
    const legacy = Buffer.from(JSON.stringify({ version: 1, metadata: direct }, null, 2));
    expect(snapshot({ ...direct, encrypted_content: `weavenet-replay:v1:${legacy.toString('base64')}` })
      .messages[0].content[1]).toMatchObject({ protocolReplay: protocol });
  });

  it('rejects accessor-backed protocol metadata without running the accessor', () => {
    const getter = vi.fn(() => protocol);
    const metadata = Object.defineProperty({}, PROTOCOL_REPLAY_METADATA_KEY, { get: getter });
    expect(() => snapshot(metadata)).toThrow('direct data property');
    expect(getter).not.toHaveBeenCalled();
  });

  it('restores protocol state when the bridge only retains encrypted_content', () => {
    const carrier = hostReplayMetadata({ [PROTOCOL_REPLAY_METADATA_KEY]: protocol });
    const history = snapshot({ encrypted_content: carrier.metadata.encrypted_content });
    expect(history.messages[0].content[1]).toMatchObject({ protocolReplay: protocol });
    expect(history.messages[0].content[1]).not.toHaveProperty('encryptedContent');
    expect(convertMessages(history, false, false, true, identity)).toEqual([protocol.chat]);
    const metadata = decodeHostReplayMetadata(carrier.metadata.encrypted_content);
    expect(metadata).toEqual({ [PROTOCOL_REPLAY_METADATA_KEY]: protocol });
    expect(hostReplayMetadata({ [PROTOCOL_REPLAY_METADATA_KEY]: protocol }).id).not.toBe(carrier.id);
  });

  it('restores vision metadata without leaking the envelope to any remote request', () => {
    const vision = { version: 1, identity, entries: [{ key: 'b'.repeat(64), text: 'original description' }] };
    const carrier = hostReplayMetadata({ [VISION_REPLAY_METADATA_KEY]: vision });
    const history = snapshot({ encrypted_content: carrier.metadata.encrypted_content });
    expect(history.messages[0].content[1]).toMatchObject({ visionReplay: vision });
    expect(JSON.stringify(convertResponsesInput(history, false))).not.toContain('weavenet-replay');
    expect(JSON.stringify(convertMessages(history, false))).not.toContain('original description');
  });

  it('keeps native encrypted reasoning distinct from the extension envelope', () => {
    const history = snapshot({ encrypted_content: 'upstream-encrypted-payload' });
    expect(history.messages[0].content[1]).toMatchObject({ encryptedContent: 'upstream-encrypted-payload' });
    expect(decodeHostReplayMetadata('upstream-encrypted-payload')).toBeUndefined();
  });

  it('rejects a reserved envelope or conflicting native data in the old encrypted field', () => {
    const native = { encrypted_content: 'native' };
    expect(() => snapshot({ ...native, weavenetResponsesReasoning: { encryptedContent: 'different' } }))
      .toThrow('Conflicting host protocol replay');
    expect(() => snapshot({ weavenetResponsesReasoning: { encryptedContent: 'weavenet-replay:v1:AAAA' } }))
      .toThrow('Conflicting host protocol replay');
    expect(snapshot({ ...native, weavenetResponsesReasoning: { encryptedContent: 'native' } })
      .messages[0].content[1]).toMatchObject({ encryptedContent: 'native' });
  });

  it('rejects conflicts and validates decoded state rather than trusting an opaque string', () => {
    const carrier = hostReplayMetadata({ [PROTOCOL_REPLAY_METADATA_KEY]: protocol });
    expect(() => snapshot({ ...carrier.metadata, [PROTOCOL_REPLAY_METADATA_KEY]: { ...protocol, identity: 'b'.repeat(64) } }))
      .toThrow('Conflicting host protocol replay');
    const invalid = hostReplayMetadata({ [PROTOCOL_REPLAY_METADATA_KEY]: { ...protocol, identity: 'bad' } });
    expect(() => snapshot({ encrypted_content: invalid.metadata.encrypted_content })).toThrow('Invalid protocol replay');
  });

  it.each(['weavenet-replay:v2:AAAA', 'weavenet-replay:v1:not_base64', 'weavenet-replay:v1:====',
    'weavenet-replay:v1:' + Buffer.from('{"version":2,"metadata":{}}').toString('base64'),
    'weavenet-replay:v1:' + Buffer.from('{"version":1,"metadata":{"unknown":{}}}').toString('base64'),
  ])('rejects malformed or unsupported envelopes', value => {
    expect(() => snapshot({ encrypted_content: value })).toThrow('Invalid host replay');
  });

  it('bounds payload size before decoding or emitting', () => {
    expect(() => decodeHostReplayMetadata('weavenet-replay:v1:' + 'A'.repeat(7 * 1024 * 1024))).toThrow();
    expect(() => hostReplayMetadata({ [PROTOCOL_REPLAY_METADATA_KEY]: 'x'.repeat(MAX_PROTOCOL_REPLAY_BYTES + 512 * 1024) })).toThrow();
  });

  it('rejects invalid UTF-8 even when replacement characters could produce valid replay JSON', () => {
    const payload = Buffer.from(JSON.stringify({ version: 1, metadata: { [PROTOCOL_REPLAY_METADATA_KEY]: protocol } }));
    payload[payload.indexOf('original thought')] = 0xff;
    expect(() => snapshot({ encrypted_content: 'weavenet-replay:v1:' + payload.toString('base64') })).toThrow('Invalid host replay');
  });
});
