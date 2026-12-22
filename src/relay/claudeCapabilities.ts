import type { ClaudeEffort, ClaudeRequestCapabilities } from './types';
import { isRecord } from '../json';

const CLAUDE_EFFORTS: readonly ClaudeEffort[] = ['low', 'medium', 'high', 'xhigh', 'max'];
export function isClaudeEffort(value: unknown): value is ClaudeEffort {
  return typeof value === 'string' && CLAUDE_EFFORTS.includes(value as ClaudeEffort);
}

export function normalizeClaudeRequestCapabilities(value: unknown): ClaudeRequestCapabilities | undefined {
  if (!isRecord(value)) return undefined;
  const record = value;
  const thinkingMode = record.thinkingMode === 'manual' || record.thinkingMode === 'adaptive' ? record.thinkingMode : undefined;
  const reasoningEfforts = Array.isArray(record.reasoningEfforts) ? [...new Set(record.reasoningEfforts.filter(isClaudeEffort))] : undefined;
  const defaultReasoningEffort = isClaudeEffort(record.defaultReasoningEffort)
    && (!reasoningEfforts?.length || reasoningEfforts.includes(record.defaultReasoningEffort)) ? record.defaultReasoningEffort : undefined;
  const sampling = typeof record.sampling === 'boolean' ? record.sampling : undefined;
  const forcedToolChoice = typeof record.forcedToolChoice === 'boolean' ? record.forcedToolChoice : undefined;
  const automaticCaching = typeof record.automaticCaching === 'boolean' ? record.automaticCaching : undefined;
  return thinkingMode || reasoningEfforts?.length || defaultReasoningEffort || sampling !== undefined || forcedToolChoice !== undefined || automaticCaching !== undefined
    ? { thinkingMode, reasoningEfforts, defaultReasoningEffort, sampling, forcedToolChoice, automaticCaching } : undefined;
}
