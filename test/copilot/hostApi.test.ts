import { describe, expect, it, vi } from 'vitest';

const host = vi.hoisted(() => ({ value: undefined as unknown, throws: false }));

vi.mock('vscode', () => ({
  get LanguageModelThinkingPart() {
    if (host.throws) throw new Error('Host does not expose proposed API properties.');
    return host.value;
  },
}));

import { hostThinkingPart, isHostThinkingPart } from '../../src/copilot/hostApi';

describe('host-private API access', () => {
  it('returns the thinking part constructor and recognizes its instances', () => {
    class Part { constructor(readonly value: string) {} }
    host.throws = false;
    host.value = Part;
    expect(hostThinkingPart()).toBe(Part);
    expect(isHostThinkingPart(new Part('x'))).toBe(true);
    expect(isHostThinkingPart({ value: 'x' })).toBe(false);
    expect(isHostThinkingPart(undefined)).toBe(false);
  });

  it.each([undefined, null, 'not a constructor', {}])('treats %j as an unsupported host', value => {
    host.throws = false;
    host.value = value;
    expect(hostThinkingPart()).toBeUndefined();
    expect(isHostThinkingPart(new (class Other {})())).toBe(false);
  });

  it('degrades instead of throwing when reading the property throws', () => {
    host.throws = true;
    expect(hostThinkingPart()).toBeUndefined();
    expect(isHostThinkingPart({})).toBe(false);
  });
});