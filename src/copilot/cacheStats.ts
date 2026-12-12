import { createHmac, randomBytes } from 'node:crypto';
import type * as vscode from 'vscode';
import type { ExtensionConfig } from '../config/config';
import type { RelayProtocol } from '../relay/types';
import { t } from '../l10n';
import { canonicalRelayHeaders } from '../relay/headers';
import { normalizeRelayBaseUrl } from '../relay/url';

const MAX_GROUPS = 128;

export interface CacheUsage {
  readonly inputTotal?: number;
  readonly cacheRead?: number;
  readonly cacheWrite?: number;
}

interface Group {
  route: number;
  connection: string;
  model: string;
  protocol: RelayProtocol;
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
}

/** No request bodies, credentials, URLs or per-request history are retained. */
export class CacheStats {
  private readonly groups = new Map<string, Group>();
  private readonly key = randomBytes(32);
  private nextRoute = 1;

  record(
    config: Pick<ExtensionConfig, 'profileId' | 'profileName'> & Partial<Pick<ExtensionConfig, 'baseUrl' | 'requestHeaders'>>,
    model: Pick<vscode.LanguageModelChatInformation, 'id' | 'name'>,
    protocol: RelayProtocol,
    { inputTotal, cacheRead, cacheWrite }: CacheUsage,
    credential?: string,
  ): void {
    const endpoint = config.baseUrl && normalizeRelayBaseUrl(config.baseUrl);
    const id = createHmac('sha256', this.key).update(JSON.stringify([
      config.profileId, endpoint, canonicalRelayHeaders(config.requestHeaders ?? {}), credential, model.id, protocol,
    ])).digest('hex');
    const group = this.groups.get(id) ?? {
      route: this.nextRoute++,
      connection: '', model: '', protocol, requests: 0, reportedReads: 0, reportedReadTokens: 0, hits: 0,
      paired: 0, input: 0, hitInput: 0, read: 0, reportedWrites: 0, written: 0,
    };
    group.connection = displayName(config.profileName);
    group.model = displayName(model.name);
    group.requests++;
    if (cacheWrite !== undefined) {
      group.reportedWrites++;
      group.written += cacheWrite;
    }
    // An explicit zero read is a miss. Missing counts and impossible pairs
    // must not dilute rates or push them over 100%.
    if (cacheRead !== undefined && (inputTotal === undefined || cacheRead <= inputTotal)) {
      group.reportedReads++;
      group.reportedReadTokens += cacheRead;
      if (cacheRead > 0) group.hits++;
      if (inputTotal !== undefined) {
        group.paired++;
        group.read += cacheRead;
        group.input += inputTotal;
        if (cacheRead > 0) group.hitInput += inputTotal;
      }
    }
    this.groups.delete(id);
    this.groups.set(id, group);
    if (this.groups.size > MAX_GROUPS) this.groups.delete(this.groups.keys().next().value!);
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
