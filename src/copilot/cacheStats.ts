import * as vscode from 'vscode';
import type { CacheRouteId } from './catalogIdentity';
import type { RelayProtocol } from '../relay/types';
import { t } from '../l10n';
import { safeCacheDiagnostic } from './responsesCacheDiagnostics';

const MAX_GROUPS = 128;
const MAX_REQUESTS = 100;
export type CacheWindow = 0 | 5 | 20 | 100;

export interface CacheUsage {
  readonly inputTotal?: number;
  readonly inputUncached?: number;
  readonly cacheRead?: number;
  readonly cacheWrite?: number;
  readonly diagnostic?: string;
}

export interface CacheRequest extends Omit<CacheUsage, 'inputUncached'> {
  readonly uncached?: number;
}

interface Metrics {
  requests: number;
  reportedReads: number;
  reportedReadTokens: number;
  hits: number;
  paired: number;
  input: number;
  hitInput: number;
  read: number;
  reportedWrites: number;
  written: number;
  uncached: number;
  reportedUncached: number;
  diagnostics: Record<string, number>;
}

export interface CacheStatsRow extends Metrics {
  route: number;
  totalRequests: number;
  connection: string;
  model: string;
  protocol: RelayProtocol;
  lastRequests: CacheRequest[];
}

function emptyMetrics(): Metrics {
  return {
    requests: 0, reportedReads: 0, reportedReadTokens: 0, hits: 0, paired: 0,
    input: 0, hitInput: 0, read: 0, reportedWrites: 0, written: 0,
    uncached: 0, reportedUncached: 0, diagnostics: {},
  };
}

function count(value: number | undefined): number | undefined {
  return value !== undefined && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function validCacheRead(inputTotal: number | undefined, value: number | undefined): number | undefined {
  const read = count(value);
  return inputTotal !== undefined && read !== undefined && read > inputTotal ? undefined : read;
}

function normalizeUsage(protocol: RelayProtocol, usage: CacheUsage): CacheRequest {
  const inputTotal = count(usage.inputTotal);
  const cacheWrite = count(usage.cacheWrite);
  const cacheRead = validCacheRead(inputTotal, usage.cacheRead);
  // Claude adds creation tokens to its normalized total. Chat and Responses
  // write details can overlap the uncached input, so do not deduct them again.
  let uncached = protocol === 'Claude' ? count(usage.inputUncached) : undefined;
  if (uncached === undefined && inputTotal !== undefined && cacheRead !== undefined) {
    const separatelyBilled = protocol === 'Claude' ? cacheWrite : 0;
    if (separatelyBilled !== undefined) uncached = count(inputTotal - cacheRead - separatelyBilled);
  }
  const diagnostic = usage.diagnostic === undefined ? undefined : safeCacheDiagnostic(usage.diagnostic);
  return { inputTotal, cacheRead, cacheWrite, uncached, diagnostic };
}

function accumulate(group: Metrics, { inputTotal, cacheRead, cacheWrite, uncached, diagnostic }: CacheRequest): void {
  group.requests++;
  if (diagnostic) group.diagnostics[diagnostic] = (group.diagnostics[diagnostic] ?? 0) + 1;
  if (uncached !== undefined) {
    group.reportedUncached++;
    group.uncached += uncached;
  }
  if (cacheWrite !== undefined) {
    group.reportedWrites++;
    group.written += cacheWrite;
  }
  if (cacheRead === undefined) return;
  group.reportedReads++;
  group.reportedReadTokens += cacheRead;
  if (cacheRead > 0) group.hits++;
  if (inputTotal === undefined) return;
  group.paired++;
  group.read += cacheRead;
  group.input += inputTotal;
  if (cacheRead > 0) group.hitInput += inputTotal;
}

/** Host-local numeric samples and allowlisted categories only. */
export class CacheStats {
  private readonly groups = new Map<CacheRouteId, Omit<CacheStatsRow, 'totalRequests'>>();
  private readonly changes = new vscode.EventEmitter<void>();
  readonly onDidChange = this.changes.event;
  private nextRoute = 1;

  record(
    id: CacheRouteId,
    connectionName: string | undefined,
    modelName: string,
    protocol: RelayProtocol,
    usage: CacheUsage,
  ): void {
    const group = this.groups.get(id) ?? {
      ...emptyMetrics(),
      route: this.nextRoute++,
      connection: '', model: '', protocol, lastRequests: [] as CacheRequest[],
    };
    group.connection = displayName(connectionName);
    group.model = displayName(modelName);
    const sample = normalizeUsage(protocol, usage);
    accumulate(group, sample);
    group.lastRequests.unshift(sample);
    if (group.lastRequests.length > MAX_REQUESTS) group.lastRequests.pop();
    this.groups.delete(id);
    this.groups.set(id, group);
    if (this.groups.size > MAX_GROUPS) this.groups.delete(this.groups.keys().next().value!);
    this.changes.fire();
  }

  rows(window: CacheWindow = 0, expanded?: ReadonlySet<number>): CacheStatsRow[] {
    return [...this.groups.values()].reverse().map(group => {
      const totalRequests = group.requests;
      const limit = Math.min(window || MAX_REQUESTS, group.lastRequests.length);
      const lastRequests = expanded && !expanded.has(group.route) ? []
        : group.lastRequests.slice(0, limit).map(sample => ({ ...sample }));
      if (!window || totalRequests <= window) return { ...group, totalRequests, diagnostics: { ...group.diagnostics }, lastRequests };
      const metrics = emptyMetrics();
      for (let i = 0; i < limit; i++) accumulate(metrics, group.lastRequests[i]);
      return { ...group, totalRequests, ...metrics, lastRequests };
    });
  }

  items() {
    return [...this.groups.values()].reverse().map(group => {
      const protocol = group.protocol === 'OpenAI' ? 'Chat Completions' : group.protocol;
      const requestRate = percent(group.hits, group.reportedReads);
      const hitReuse = percent(group.read, group.hitInput);
      const overallReuse = percent(group.read, group.input);
      const unavailable = t('unavailable');
      const matchedRead = group.paired ? group.read : unavailable;
      return {
        label: group.model,
        description: `${group.connection} #${group.route} · ${protocol}`,
        detail: t('Request hits {0} · Input reuse {1} · Reuse on hits {2}', requestRate, overallReuse, hitReuse),
        summary: [
          t('Successful requests: {0}', group.requests),
          t('Requests with a cache hit: {0} / {1} ({2})', group.hits, group.reportedReads, requestRate),
          t('Input tokens reused: {0} / {1} ({2})', matchedRead, group.paired ? group.input : unavailable, overallReuse),
          t('Input tokens reused on hits: {0} / {1} ({2})', matchedRead, group.hitInput || unavailable, hitReuse),
          t('Cache reads: {0} tokens across {1} requests', group.reportedReads ? group.reportedReadTokens : unavailable, group.reportedReads),
          t('Cache writes: {0} tokens across {1} requests', group.reportedWrites ? group.written : unavailable, group.reportedWrites),
          t('Missing or invalid counts: reads {0}, input/read pairs {1}, writes {2}',
            group.requests - group.reportedReads, group.requests - group.paired, group.requests - group.reportedWrites),
        ].join('\n'),
      };
    });
  }
}

function displayName(value: string | undefined): string {
  if (!value || /https?:\/\/|bearer\s+|\bsk-/iu.test(value)) return t('unavailable');
  return value.replace(/[\p{Cc}\p{Cf}]/gu, ' ').replaceAll('$(', '(').slice(0, 100);
}

function percent(numerator: number, denominator: number): string {
  return denominator ? `${(100 * numerator / denominator).toFixed(2)}%` : t('unavailable');
}

export const cacheStats = new CacheStats();
