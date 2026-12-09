import type { ResponsesSseTrace, ResponsesStreamEvent } from './types';

// Never pass relay-defined strings to the log, even when they occupy a type field.
const EVENT_TYPES = new Set([
  'error', 'message', 'ping',
  ...[
    'created', 'queued', 'in_progress', 'completed', 'incomplete', 'failed', 'cancelled',
    'output_item.added', 'output_item.done', 'content_part.added', 'content_part.done',
    'output_text.delta', 'output_text.done', 'output_text.annotation.added',
    'refusal.delta', 'refusal.done', 'function_call_arguments.delta', 'function_call_arguments.done',
    'reasoning_text.delta', 'reasoning_text.done', 'reasoning_summary_text.delta', 'reasoning_summary_text.done',
    'reasoning_summary_part.added', 'reasoning_summary_part.done', 'compaction.compacting',
    'audio.delta', 'audio.done', 'audio.transcript.delta', 'audio.transcript.done',
    'file_search_call.in_progress', 'file_search_call.searching', 'file_search_call.completed',
    'web_search_call.in_progress', 'web_search_call.searching', 'web_search_call.completed',
    'code_interpreter_call.in_progress', 'code_interpreter_call.interpreting', 'code_interpreter_call.completed',
    'code_interpreter_call_code.delta', 'code_interpreter_call_code.done',
    'image_generation_call.in_progress', 'image_generation_call.generating', 'image_generation_call.completed',
    'image_generation_call.partial_image', 'mcp_list_tools.in_progress', 'mcp_list_tools.completed',
    'mcp_list_tools.failed', 'mcp_call.in_progress', 'mcp_call.completed', 'mcp_call.failed',
    'mcp_call_arguments.delta', 'mcp_call_arguments.done', 'custom_tool_call_input.delta', 'custom_tool_call_input.done',
    'shell_call_command.added', 'shell_call_command.delta', 'shell_call_command.done',
    'shell_call_output_content.delta', 'shell_call_output_content.done',
  ].map(type => `response.${type}`),
]);
const OUTPUT_TYPES = new Set([
  'message', 'reasoning', 'compaction', 'function_call', 'function_call_output',
  'file_search_call', 'web_search_call', 'computer_call', 'computer_call_output',
  'code_interpreter_call', 'image_generation_call', 'local_shell_call', 'local_shell_call_output',
  'shell_call', 'shell_call_output', 'apply_patch_call', 'apply_patch_call_output',
  'mcp_call', 'mcp_list_tools', 'mcp_approval_request', 'mcp_approval_response',
  'custom_tool_call', 'custom_tool_call_output', 'tool_search_call', 'tool_search_output',
  'program', 'program_output', 'additional_tools',
]);
const MAX_EVENT_RUNS = 256;

export class ResponsesSseTraceCollector {
  private readonly events: Array<{ type: string; count: number; sseEvent?: string }> = [];
  private omittedEvents = 0;
  private completedOutput: ResponsesSseTrace['completedOutput'];

  record(sseEventName: string | undefined, event?: ResponsesStreamEvent, dataKind?: 'empty-data' | 'malformed-json' | '[DONE]'): void {
    const sseEvent = sseEventName === undefined ? undefined : safeType(sseEventName, EVENT_TYPES);
    const type = dataKind ?? safeType(event?.type, EVENT_TYPES);
    if (type === 'response.completed' || sseEvent === 'response.completed') {
      this.completedOutput = countCompletedOutput(event?.response?.output);
    }

    const previous = this.events.at(-1);
    if (this.omittedEvents === 0 && previous?.type === type && previous.sseEvent === sseEvent) {
      previous.count++;
    } else if (this.events.length < MAX_EVENT_RUNS) {
      this.events.push({ type, count: 1, sseEvent });
    } else {
      this.omittedEvents++;
    }
  }

  snapshot(): ResponsesSseTrace {
    return { events: this.events, omittedEvents: this.omittedEvents || undefined, completedOutput: this.completedOutput };
  }
}

function safeType(value: unknown, knownTypes: ReadonlySet<string>): string {
  if (value === undefined) return 'missing-type';
  return typeof value === 'string' && knownTypes.has(value) ? value : 'unknown';
}

function countCompletedOutput(output: unknown): NonNullable<ResponsesSseTrace['completedOutput']> {
  if (output === undefined) return 'missing';
  if (!Array.isArray(output)) return 'invalid';
  const counts: Record<string, number> = {};
  for (const item of output as unknown[]) {
    const value = item !== null && typeof item === 'object' && 'type' in item ? item.type : undefined;
    const type = safeType(value, OUTPUT_TYPES);
    counts[type] = (counts[type] ?? 0) + 1;
  }
  return counts;
}
