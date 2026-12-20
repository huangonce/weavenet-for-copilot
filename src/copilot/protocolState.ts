import * as vscode from 'vscode';
import { hostThinkingPart } from './hostApi';
import { createThinkingPart, parseToolArguments } from './helpers';
import { t } from '../l10n';
import { hostReplayMetadata } from './hostReplayCarrier';
import { forEachReplayTool } from './replayConversion';
import { snapshotProtocolReplay, validateToolCallParts } from './canonicalRequest';
import type { ResponsePartEmitter } from './responsePartEmitter';
import type { ProtocolReplayState } from '../relay/replayState';
import { cloneReplayState, PROTOCOL_REPLAY_METADATA_KEY, replayDisplayText } from '../relay/replayState';

/** Thinking parts carry state in LM history; Agent Host additionally needs the opaque encrypted_content envelope. */
export function hasProtocolReplayCarrier(): boolean {
  return hostThinkingPart() !== undefined;
}

let warnedMissingCarrier = false;

/** One-shot notice so degraded replay is never silent. */
export function warnProtocolReplayUnavailable(protocol: 'OpenAI' | 'Responses' | 'Claude'): void {
  if (warnedMissingCarrier) return;
  warnedMissingCarrier = true;
  try {
    void Promise.resolve(vscode.window.showWarningMessage(
      t('This VS Code host cannot carry {0} protocol state, so native thinking and reasoning replay are disabled for this session. Update VS Code to restore them.', protocol),
    )).catch(() => undefined);
  } catch {
    // A host without a usable notification surface must not break the request.
  }
}

export function reconcileProtocolText(output: ResponsePartEmitter, displayed: string, actual: string): string {
  if (displayed === actual) return displayed;
  if (!actual.startsWith(displayed)) throw new vscode.LanguageModelError('The Relay stream disagrees with its completed response text. No tools were published.');
  output.text(actual.slice(displayed.length));
  return actual;
}

function reportProtocolReplay(output: ResponsePartEmitter, state: ProtocolReplayState): void {
  if (replayDisplayText(state) !== state.displayText) throw new vscode.LanguageModelError('The Relay response text does not match its protocol replay payload. No tools were published.');
  // Keep the host's plain JSON representation separate from the native tool
  // input. Validate it before encoding, without decoding our own envelope.
  const replay = cloneReplayState(state);
  snapshotProtocolReplay(replay);
  const carrier = hostReplayMetadata({ [PROTOCOL_REPLAY_METADATA_KEY]: replay });
  const part = createThinkingPart('', carrier.id, carrier.metadata);
  if (!part) throw new vscode.LanguageModelError('This VS Code host cannot preserve protocol replay metadata.');
  output.report(part);
}

/** Validate the entire batch before making any individual tool visible to the host. */
export function publishProtocolTurn(
  output: ResponsePartEmitter,
  token: vscode.CancellationToken,
  state: ProtocolReplayState,
  includeReplay: boolean,
): void {
  if (token.isCancellationRequested) throw new vscode.CancellationError();
  const parts: vscode.LanguageModelToolCallPart[] = [];
  forEachReplayTool(state, (id, name, input) => {
    parts.push(new vscode.LanguageModelToolCallPart(id ?? '', name, typeof input === 'string' ? parseToolArguments(input) : input));
  });
  validateToolCallParts(parts);
  if (includeReplay) reportProtocolReplay(output, state);
  for (const part of parts) {
    if (token.isCancellationRequested) throw new vscode.CancellationError();
    output.report(part);
  }
}
