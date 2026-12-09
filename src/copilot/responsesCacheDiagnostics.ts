import { createHash, createHmac, randomBytes } from 'node:crypto';
import type { ResponsesRequest } from '../relay/types';

/** A single debug-enabled extension host can compare signatures across requests. */
export class ResponsesCacheDiagnostics {
  private readonly key = randomBytes(32);
  private readonly scope = this.sign('scope', '');
  private readonly recentLengths = new Set<number>();

  private sign(field: string, bytes: string | Buffer): string {
    return createHmac('sha256', this.key).update(field).update('\0').update(bytes).digest('hex').slice(0, 32);
  }

  summarize(request: ResponsesRequest) {
    const { model, input, instructions, tools, ...options } = request;
    const items = typeof input === 'string' ? [input] : input;
    let start = 0;
    for (const item of items) {
      if (typeof item === 'string' || !('role' in item) || item.role !== 'developer') break;
      start++;
    }

    const historyItems = items.length - start;
    const checkpoints = new Set([...this.recentLengths, historyItems]);
    for (let count = 1; count < historyItems; count *= 2) checkpoints.add(count);
    const historyPrefixes: Record<number, string> = {};
    // Newlines delimit serialized JSON items unambiguously. Only keyed digests
    // leave this method. Hash.copy lets all checkpoints share one pass.
    const history = createHash('sha256').update(typeof input === 'string' ? 'string\n' : 'array\n');
    if (checkpoints.has(0)) historyPrefixes[0] = this.sign('history', history.copy().digest());
    for (let index = start; index < items.length; index++) {
      history.update(JSON.stringify(items[index])).update('\n');
      const count = index - start + 1;
      if (checkpoints.has(count)) historyPrefixes[count] = this.sign('history', history.copy().digest());
    }

    // Include recent request boundaries even when multiple conversations
    // interleave. Retain only lengths, never past messages or tool definitions.
    this.recentLengths.delete(historyItems);
    this.recentLengths.add(historyItems);
    if (this.recentLengths.size > 16) this.recentLengths.delete(this.recentLengths.values().next().value!);

    return {
      scope: this.scope,
      developer: start ? this.sign('developer', JSON.stringify(items.slice(0, start))) : null,
      instructions: instructions === undefined ? null : this.sign('instructions', JSON.stringify(instructions)),
      tools: tools === undefined ? null : this.sign('tools', JSON.stringify(tools)),
      options: this.sign('options', JSON.stringify([model, options])),
      historyItems,
      historyPrefixes,
    };
  }
}
