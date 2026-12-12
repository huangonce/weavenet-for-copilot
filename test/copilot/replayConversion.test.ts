import { describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import { LanguageModelThinkingPart } from '../support/vscode.mock';
import { snapshotChatRequest } from '../../src/copilot/canonicalRequest';
import { matchingReplayStates, upgradeReplayIdentity } from '../../src/copilot/replayConversion';
import { PROTOCOL_REPLAY_METADATA_KEY } from '../../src/relay/replayState';
import type { ProtocolReplayState } from '../../src/relay/replayState';
import { VISION_REPLAY_METADATA_KEY } from '../../src/relay/visionReplay';

describe('protocol tool history equality', () => {
  const identity = 'a'.repeat(64);
  const carrier = (replay: ProtocolReplayState) =>
    new LanguageModelThinkingPart('', undefined, { [PROTOCOL_REPLAY_METADATA_KEY]: replay });

  it('upgrades only matching legacy carriers and preserves the original snapshot', () => {
    const current = 'b'.repeat(64);
    const foreign = 'c'.repeat(64);
    const replay: ProtocolReplayState = { version: 1, identity, apiType: 'responses', displayText: '', responses: [] };
    const combined = new LanguageModelThinkingPart('', undefined, {
      [PROTOCOL_REPLAY_METADATA_KEY]: { ...replay, identity: foreign },
      [VISION_REPLAY_METADATA_KEY]: { version: 1, identity, entries: [] },
    });
    const original = snapshotChatRequest([
      { role: vscode.LanguageModelChatMessageRole.Assistant, name: undefined, content: [carrier(replay)] },
      { role: vscode.LanguageModelChatMessageRole.Assistant, name: undefined, content: [carrier({ ...replay, identity: foreign })] },
      { role: vscode.LanguageModelChatMessageRole.Assistant, name: undefined, content: [combined] },
    ]);
    expect(upgradeReplayIdentity(original, identity, identity)).toBe(original);
    expect(upgradeReplayIdentity(original, 'd'.repeat(64), current)).toBe(original);
    const result = upgradeReplayIdentity(original, identity, current);
    expect(result.messages[1]).toBe(original.messages[1]);
    expect(result.messages[2].content[0]).toMatchObject({ protocolReplay: { identity: foreign }, visionReplay: { identity: current } });
    expect(original.messages[2].content[0]).toMatchObject({ visionReplay: { identity } });
    expect(matchingReplayStates(result.messages[0], 'responses', current)).toHaveLength(1);
    expect(matchingReplayStates(original.messages[0], 'responses', identity)).toHaveLength(1);
  });

  it('rejects mixed identities and altered text boundaries within one assistant turn', () => {
    const chat = (displayText: string, content: string, route = identity) => carrier({
      version: 1, identity: route, apiType: 'chat-completions', displayText,
      chat: { role: 'assistant', content, reasoning_content: 'Reason' },
    });
    const match = (...parts: LanguageModelThinkingPart[]) => matchingReplayStates(snapshotChatRequest([{
      role: vscode.LanguageModelChatMessageRole.Assistant, name: undefined,
      content: [new vscode.LanguageModelTextPart('AB'), ...parts],
    }]).messages[0], 'chat-completions', identity);
    expect(match(chat('A', 'A'), chat('B', 'B'))).toHaveLength(2);
    expect(match(chat('AB', 'AB', 'b'.repeat(64)))).toEqual([]);
    expect(() => match(chat('AB', 'AB'), chat('', '', 'b'.repeat(64)))).toThrow('no longer matches');
    expect(() => match(chat('A', 'AB'), chat('B', ''))).toThrow('no longer matches');
  });

  it('only skips parsing for identical object arguments and checks every visible call', () => {
    const tool = new vscode.LanguageModelToolCallPart('call', 'search', { x: 1 });
    const message = (args: string, ...tools: vscode.LanguageModelToolCallPart[]) => snapshotChatRequest([{
      role: vscode.LanguageModelChatMessageRole.Assistant, name: undefined,
      content: [...tools, carrier({ version: 1, identity, apiType: 'responses', displayText: '',
        responses: [{ type: 'function_call', call_id: 'call', name: 'search', arguments: args }] })],
    }]).messages[0];
    const original = message('{"x":1}', tool);
    const parse = vi.spyOn(JSON, 'parse');
    try {
      expect(matchingReplayStates(original, 'responses', identity)).toHaveLength(1);
      expect(parse).not.toHaveBeenCalled();
    } finally {
      parse.mockRestore();
    }
    const array = new vscode.LanguageModelToolCallPart('call', 'search', []);
    expect(() => matchingReplayStates(message('[]', array), 'responses', identity)).toThrow('invalid tool call arguments');
    const nullValue = new vscode.LanguageModelToolCallPart('call', 'search', { x: null });
    expect(() => matchingReplayStates(message('{"x":1e999}', nullValue), 'responses', identity)).toThrow('no longer matches');
    for (const tools of [[], [tool, tool], [new vscode.LanguageModelToolCallPart('other', 'search', { x: 1 })],
      [new vscode.LanguageModelToolCallPart('call', 'edited', { x: 1 })]]) {
      expect(() => matchingReplayStates(message('{"x":1}', ...tools), 'responses', identity)).toThrow('no longer matches');
    }
  });

  it('accepts reordered object keys but rejects reordered argument arrays', () => {
    const replay: ProtocolReplayState = {
      version: 1, identity, apiType: 'chat-completions', displayText: 'Answer',
      chat: { role: 'assistant', content: 'Answer', reasoning_content: 'Reason', tool_calls: [{
        id: 'call', type: 'function', function: { name: 'search', arguments: '{"z":[2,1],"a":{"y":false,"x":1}}' },
      }] },
    };
    const message = (values: number[]) => snapshotChatRequest([{
      role: vscode.LanguageModelChatMessageRole.Assistant,
      name: undefined,
      content: [new vscode.LanguageModelTextPart('Answer'),
        new vscode.LanguageModelToolCallPart('call', 'search', { a: { x: 1, y: false }, z: values }),
        carrier(replay)],
    }]).messages[0];
    expect(matchingReplayStates(message([2, 1]), 'chat-completions', identity)).toHaveLength(1);
    expect(() => matchingReplayStates(message([1, 2]), 'chat-completions', identity)).toThrow('no longer matches');
  });
});
