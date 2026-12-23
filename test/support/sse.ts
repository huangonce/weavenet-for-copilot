import { processClaudeSseData } from '../../src/relay/claude';
import { flushToolCalls, processOpenAISseData } from '../../src/relay/openai';
import { processResponsesSseData } from '../../src/relay/openaiResponses';
import type { StreamCallbacks, ToolCall } from '../../src/relay/types';

/** Feed single `data:` lines to the protocol handlers without a transport. */
function payload(line: string): string | undefined {
  const trimmed = line.trim();
  return trimmed.startsWith('data:') ? trimmed.slice('data:'.length).trim() : undefined;
}

export function processClaudeSseLine(
  line: string, tools: Map<number, ToolCall>, callbacks: StreamCallbacks, state: Parameters<typeof processClaudeSseData>[3],
): boolean {
  const data = payload(line);
  return data !== undefined && processClaudeSseData(data, tools, callbacks, state);
}

export function processResponsesSseLine(
  line: string, _tools: Map<number, ToolCall>, callbacks: StreamCallbacks, state: Parameters<typeof processResponsesSseData>[2],
): boolean {
  const data = payload(line);
  return data !== undefined && processResponsesSseData(data, callbacks, state);
}

export function processOpenAISseLine(
  line: string, tools: Map<number, ToolCall>, callbacks: StreamCallbacks, state: Parameters<typeof processOpenAISseData>[3],
): boolean {
  const data = payload(line);
  if (data === undefined) return false;
  const terminal = processOpenAISseData(data, tools, callbacks, state);
  // The transport normally flushes the batch once the stream settles.
  if (state.finishReason === 'tool_calls' && tools.size) flushToolCalls(tools, callbacks, state);
  return terminal;
}
