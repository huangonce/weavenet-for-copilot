import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import { migrateProfilePoolConfiguration } from '../../src/migration/profilePool';

const WORK_ID = '11111111-1111-4111-8111-111111111111';
const PERSONAL_ID = '22222222-2222-4222-8222-222222222222';

interface ConfigurationFixture {
  readonly settings: Map<string, unknown>;
  readonly updates: ReturnType<typeof vi.fn>;
  failUpdate(key: string, value: unknown): void;
}

function configurationFixture(initial: Record<string, unknown>): ConfigurationFixture {
  const settings = new Map(Object.entries(initial));
  let failure: { key: string; value: unknown } | undefined;
  const updates = vi.fn(async (key: string, value: unknown) => {
    if (failure?.key === key && Object.is(failure.value, value)) throw new Error('configuration update failed');
    if (value === undefined) settings.delete(key);
    else settings.set(key, value);
  });
  vi.spyOn(vscode.workspace, 'getConfiguration').mockReturnValue({
    inspect: <T>(key: string) => ({ globalValue: settings.get(key) as T | undefined }),
    update: updates,
  } as never);
  return {
    settings,
    updates,
    failUpdate(key: string, value: unknown) { failure = { key, value }; },
  };
}

beforeEach(() => vi.restoreAllMocks());

describe('profile pool migration', () => {
  it('adds UUIDs, preserves valid UUIDs, and places the former active profile first', async () => {
    const fixture = configurationFixture({
      profiles: [
        { name: 'Personal', baseUrl: 'https://personal.example.test/v1' },
        { id: WORK_ID, name: 'Work', baseUrl: 'https://work.example.test/v1' },
      ],
      activeProfile: 'Work',
    });

    const result = await migrateProfilePoolConfiguration();

    expect(result.migrated).toBe(true);
    expect(result.profiles.map((profile) => profile.name)).toEqual(['Work', 'Personal']);
    expect(result.profiles[0].id).toBe(WORK_ID);
    expect(result.profiles[1].id).toMatch(/^[0-9a-f-]{36}$/u);
    expect(fixture.settings.get('activeProfile')).toBeUndefined();
  });

  it('regenerates duplicate valid UUIDs instead of dropping a connection', async () => {
    configurationFixture({
      profiles: [
        { id: WORK_ID, name: 'Work', baseUrl: 'https://work.example.test/v1' },
        { id: WORK_ID, name: 'Personal', baseUrl: 'https://personal.example.test/v1' },
      ],
    });

    const result = await migrateProfilePoolConfiguration();

    expect(result.profiles).toHaveLength(2);
    expect(result.profiles[0].id).toBe(WORK_ID);
    expect(result.profiles[1].id).not.toBe(WORK_ID);
  });

  it('materializes explicit legacy route settings only into the former active profile', async () => {
    configurationFixture({
      profiles: [
        { id: WORK_ID, name: 'Work', baseUrl: 'https://work.example.test/v1' },
        { id: PERSONAL_ID, name: 'Personal', baseUrl: 'https://personal.example.test/v1' },
      ],
      activeProfile: 'Personal',
      includeModels: ['^legacy-'],
      excludeModels: ['-old$'],
      requestHeaders: { 'X-Tenant': 'legacy' },
      models: [{ id: 'private-model', route: 'claude' }],
    });

    const { profiles } = await migrateProfilePoolConfiguration();

    expect(profiles[0]).toMatchObject({
      id: PERSONAL_ID,
      name: 'Personal',
      includeModels: ['^legacy-'],
      excludeModels: ['-old$'],
      requestHeaders: { 'X-Tenant': 'legacy' },
      models: [{ id: 'private-model', apiType: 'messages' }],
    });
    expect(profiles[1]).toMatchObject({ id: WORK_ID, name: 'Work' });
    expect(profiles[1].includeModels).toBeUndefined();
  });

  it('preserves explicit empty values on the former active profile', async () => {
    configurationFixture({
      profiles: [{
        id: WORK_ID,
        name: 'Work',
        baseUrl: 'https://work.example.test/v1',
        includeModels: [],
        excludeModels: [],
        requestHeaders: {},
        models: [],
      }],
      activeProfile: 'Work',
      includeModels: ['^legacy-'],
      excludeModels: ['-old$'],
      requestHeaders: { 'X-Tenant': 'legacy' },
      models: [{ id: 'private-model', route: 'claude' }],
    });

    const { profiles } = await migrateProfilePoolConfiguration();

    expect(profiles[0]).toMatchObject({ includeModels: [], excludeModels: [], requestHeaders: {}, models: [] });
  });

  it('is idempotent after the upgraded settings are persisted', async () => {
    const fixture = configurationFixture({
      profiles: [{ name: 'Work', baseUrl: 'https://work.example.test/v1' }],
      activeProfile: 'Work',
    });

    const first = await migrateProfilePoolConfiguration();
    fixture.updates.mockClear();
    const second = await migrateProfilePoolConfiguration();

    expect(second).toEqual({ migrated: false, profiles: first.profiles });
    expect(fixture.updates).not.toHaveBeenCalled();
  });

  it('does not rewrite modern settings when runtime normalization omits invalid models or unknown fields', async () => {
    const profiles = [{ id: WORK_ID, name: ' Work ', baseUrl: 'https://work.example.test/v1/', apiType: 'responses',
      customConnectionOption: { keep: true }, models: [
        { id: ' good ', apiType: 'responses', customModelOption: 'keep' },
        { id: 'valuable-private-model', name: 'Keep my overrides', apiType: 'response', maxInputTokens: 100_000 },
        { id: '', name: 'Unfinished declaration' }, null, 'unfinished',
      ] }, { name: '', customOption: 'unfinished connection' }];
    const before = JSON.stringify(profiles);
    const fixture = configurationFixture({ profiles });

    const result = await migrateProfilePoolConfiguration();

    expect(result.migrated).toBe(false);
    expect(result.profiles[0].models).toEqual([expect.objectContaining({ id: 'good', apiType: 'responses' })]);
    expect(fixture.updates).not.toHaveBeenCalled();
    expect(JSON.stringify(fixture.settings.get('profiles'))).toBe(before);
  });

  it('preserves unknown and invalid entries while upgrading known legacy model fields', async () => {
    const invalidModels = [
      { id: 'typo', apiType: 'response', route: 'openai', maxInputTokens: 100_000 },
      { id: 'future', route: 'future-protocol', customOption: true },
      { name: 'Unfinished', route: 'claude' }, null, 42,
    ];
    const invalidProfiles = [null, { name: 'Unfinished connection', customOption: true },
      { id: PERSONAL_ID, name: 'Future', baseUrl: 'https://future.example.test/v1', apiType: 'future-api' }];
    const fixture = configurationFixture({ profiles: [
      { id: WORK_ID, name: 'Work', baseUrl: 'https://work.example.test/v1', customOption: 'keep', models: [
        { id: ' native ', route: 'claude', contextWindows: [100_000], customOption: 'keep' }, ...invalidModels,
      ] }, ...invalidProfiles,
    ] });

    const result = await migrateProfilePoolConfiguration();

    expect(result.migrated).toBe(true);
    expect(result.profiles).toHaveLength(1);
    expect(result.profiles[0].models).toEqual([expect.objectContaining({ id: 'native', apiType: 'messages' })]);
    expect(fixture.settings.get('profiles')).toEqual([
      { id: WORK_ID, name: 'Work', baseUrl: 'https://work.example.test/v1', apiType: 'chat-completions', customOption: 'keep', models: [
        { id: ' native ', apiType: 'messages', customOption: 'keep' }, ...invalidModels,
      ] }, ...invalidProfiles,
    ]);
    fixture.updates.mockClear();
    expect((await migrateProfilePoolConfiguration()).migrated).toBe(false);
    expect(fixture.updates).not.toHaveBeenCalled();
  });

  it('retains malformed models fields when another legacy setting requires a write', async () => {
    const profiles = [{ id: WORK_ID, name: 'Work', baseUrl: 'https://work.example.test/v1', apiType: 'responses',
      models: { unfinished: true } }];
    const fixture = configurationFixture({ profiles, activeProfile: 'Work' });
    expect((await migrateProfilePoolConfiguration()).profiles).toHaveLength(1);
    expect(fixture.settings.get('profiles')).toEqual(profiles);
  });

  it('rolls profiles and active selection back when persisting the migration fails', async () => {
    const previousProfiles = [{ name: 'Work', baseUrl: 'https://work.example.test/v1', customOption: true,
      models: [{ id: 'native', route: 'claude' }, { id: 'typo', apiType: 'response' }, null] }];
    const fixture = configurationFixture({ profiles: previousProfiles, activeProfile: 'Work' });
    fixture.failUpdate('activeProfile', undefined);

    await expect(migrateProfilePoolConfiguration()).rejects.toThrow('configuration update failed');

    expect(fixture.settings.get('profiles')).toEqual(previousProfiles);
    expect(fixture.settings.get('activeProfile')).toBe('Work');
  });

  it('never rolls back a rejected first write or overwrites a concurrent replacement', async () => {
    const work = { name: 'Work', baseUrl: 'https://work.example.test/v1' };
    const fixture = configurationFixture({ profiles: [work], activeProfile: 'Work' });
    const replacement = [{ ...work, name: 'Concurrent', id: WORK_ID }];
    fixture.updates.mockImplementationOnce(async () => {
      fixture.settings.set('profiles', replacement);
      throw new Error('update rejected');
    });
    await expect(migrateProfilePoolConfiguration()).rejects.toThrow('update rejected');
    expect(fixture.updates).toHaveBeenCalledOnce();
    expect(fixture.settings.get('profiles')).toBe(replacement);
  });

  it('rolls back only untouched migrated UUIDs and retains concurrent additions, edits and deletions', async () => {
    const work = { name: 'Work', baseUrl: 'https://work.example.test/v1' };
    const personal = { id: PERSONAL_ID, name: 'Personal', baseUrl: 'https://personal.example.test/v1' };
    const removed = { id: WORK_ID, name: 'Other', baseUrl: 'https://other.example.test/v1' };
    const fixture = configurationFixture({ profiles: [work, personal, removed], activeProfile: 'Work' });
    const added = { name: 'New', id: '33333333-3333-4333-8333-333333333333', apiType: 'messages', baseUrl: personal.baseUrl };
    const edited = { ...personal, name: 'Renamed', apiType: 'responses' };
    fixture.updates.mockImplementationOnce(async (_key: string, upgraded: unknown[]) => {
      fixture.settings.set('profiles', [added, edited, upgraded[0]]);
    });
    fixture.failUpdate('activeProfile', undefined);
    await expect(migrateProfilePoolConfiguration()).rejects.toThrow('configuration update failed');
    expect(fixture.settings.get('profiles')).toEqual([added, edited, work]);
    expect(fixture.updates.mock.calls.map(([key]) => key)).toEqual(['profiles', 'activeProfile', 'profiles']);
  });

  it('leaves a new active selection in place after a later migration step fails', async () => {
    const profiles = [{ name: 'Work', id: WORK_ID, baseUrl: 'https://work.example.test/v1', apiType: 'responses' }];
    const fixture = configurationFixture({ profiles, activeProfile: 'Work', openaiApiStrategy: 'responses' });
    fixture.updates.mockImplementationOnce(async () => { fixture.settings.delete('activeProfile'); })
      .mockImplementationOnce(async () => {
        fixture.settings.set('activeProfile', 'New');
        throw new Error('strategy write rejected');
      });
    await expect(migrateProfilePoolConfiguration()).rejects.toThrow('strategy write rejected');
    expect(fixture.settings.get('activeProfile')).toBe('New');
    expect(fixture.settings.get('openaiApiStrategy')).toBe('responses');
    expect(fixture.updates).toHaveBeenCalledTimes(2);
  });
});
