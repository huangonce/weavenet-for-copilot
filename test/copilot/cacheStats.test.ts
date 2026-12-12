import { describe, expect, it } from 'vitest';
import { CacheStats } from '../../src/copilot/cacheStats';

const config = { profileId: 'private-profile-id', profileName: 'Work' };
const model = { id: 'internal-picker-id', name: '[WN] Astra' };

describe('in-memory cache usage', () => {
  it('uses different denominators for request hits, overall reuse and reuse on hits', () => {
    const stats = new CacheStats();
    stats.record(config, model, 'Responses', { inputTotal: 100, cacheRead: 90, cacheWrite: 7 });
    stats.record(config, model, 'Responses', { inputTotal: 300, cacheRead: 0, cacheWrite: 0 });
    stats.record(config, model, 'Responses', { inputTotal: 600 });
    stats.record(config, model, 'Responses', { cacheRead: 5, cacheWrite: 3 });
    stats.record(config, model, 'Responses', { inputTotal: 2, cacheRead: 3 });
    const [entry] = stats.items();
    expect(entry.label).toBe('[WN] Astra');
    expect(entry.description).toBe('Work #1 · Responses');
    expect(entry.detail).toContain('66.67%');
    expect(entry.detail).toContain('22.50%');
    expect(entry.detail).toContain('90.00%');
    expect(entry.summary).toContain('90 / 400');
    expect(entry.summary).toContain('90 / 100');
    expect(entry.summary).toContain('95 tokens across 3 requests');
    expect(entry.summary).toContain('10 tokens across 3 requests');
    expect(entry.summary).toContain('reads 2, input/read pairs 3, writes 2');
    expect(JSON.stringify(entry)).not.toMatch(/private-profile-id|internal-picker-id/);
  });

  it('isolates changed endpoints, tenants and credentials and merges equivalent URLs', () => {
    const stats = new CacheStats();
    const route = { ...config, baseUrl: 'https://a.example.test/v1' };
    const usage = { inputTotal: 100, cacheRead: 90 };
    stats.record(route, model, 'Responses', usage, 'private-one');
    stats.record({ ...route, baseUrl: `${route.baseUrl}/` }, model, 'Responses', usage, 'private-one');
    stats.record({ ...route, baseUrl: 'https://b.example.test/v1' }, model, 'Responses', { inputTotal: 100, cacheRead: 0 }, 'private-one');
    stats.record(route, model, 'Responses', usage, 'private-two');
    stats.record({ ...route, requestHeaders: { 'X-Tenant': 'fixture' } }, model, 'Responses', usage, 'private-one');
    const items = stats.items();
    expect(items).toHaveLength(4);
    expect(items[3].summary).toContain('180 / 200');
    expect(items[2].detail).toContain('0.00%');
    expect(JSON.stringify(items)).not.toMatch(/private-|example\.test|fixture/);
  });

  it('distinguishes missing counts from zero reads or writes and isolates protocols and profiles', () => {
    const stats = new CacheStats();
    stats.record(config, model, 'Responses', {});
    stats.record(config, model, 'OpenAI', { inputTotal: 100, cacheRead: 0, cacheWrite: 0 });
    stats.record({ profileId: 'second', profileName: 'Personal' }, model, 'Responses', { inputTotal: 100, cacheRead: 100 });
    const entries = stats.items();
    expect(entries).toHaveLength(3);
    expect(entries[0].detail).toContain('100.00%');
    expect(entries[1].detail).toContain('Request hits 0.00%');
    expect(entries[1].detail).toContain('Reuse on hits unavailable');
    expect(entries[1].summary).toContain('0 tokens across 1 requests');
    expect(entries[2].detail).not.toContain('%');
    expect(entries[2].summary).toContain('Cache reads: unavailable');
  });

  it('limits history to the 128 most recently used groups, hiding URLs and key-like names', () => {
    const stats = new CacheStats();
    for (let index = 0; index < 128; index++) {
      stats.record(config, { id: String(index), name: String(index) }, 'Claude', {});
    }
    stats.record(config, { id: '0', name: 'Renamed' }, 'Claude', {});
    stats.record({ ...config, profileName: 'https://private.example' }, { id: 'new', name: 'sk-secret' }, 'Claude', {});
    const entries = stats.items();
    expect(entries).toHaveLength(128);
    expect(entries[1].label).toBe('Renamed');
    expect(entries.some(entry => entry.label === '1')).toBe(false);
    expect(JSON.stringify(entries)).not.toMatch(/sk-secret|private\.example/);
  });
});
