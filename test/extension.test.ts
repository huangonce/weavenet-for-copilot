import { afterEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import {
  addConnection,
  clearActiveRelayKey,
  clearAllConnections,
  configureActiveRelay,
  copyConnection,
  compareInputTokens,
  deleteConnection,
  editConnection,
  formatConnectionFailure,
  pickVisionProxyModel,
  registerConnectionCommands,
  showInitialConnectionPrompt,
  testConnection,
  validateProfileName,
} from '../src/commands/connectionCommands';
import { errorMessage, queueConnectionMutation, runConnectionMutation, saveProfiles } from '../src/config/connectionMutations';
import { createStatusBarItem, renderStatus } from '../src/ui/statusBarPresenter';
import type { ConnectionProfile } from '../src/config/config';
import { getProfileConfiguration } from '../src/config/config';
import { cacheStats } from '../src/copilot/cacheStats';
import type { WeaveNetChatProvider } from '../src/copilot/provider';
import { ConnectionTestError } from '../src/copilot/connection';
import type { ConnectionStatus } from '../src/copilot/connectionRuntimeManager';
import * as openrouterFallback from '../src/metadata/openrouterFallback';

const WORK_ID = '11111111-1111-4111-8111-111111111111';
const PERSONAL_ID = '22222222-2222-4222-8222-222222222222';
const WORK_PROFILE: ConnectionProfile = { id: WORK_ID, name: 'Work', baseUrl: 'https://work.example.test/v1', apiType: 'chat-completions' };
const PERSONAL_PROFILE: ConnectionProfile = { id: PERSONAL_ID, name: 'Personal', baseUrl: 'https://personal.example.test/v1', apiType: 'chat-completions' };

function configurationFixture(initialProfiles: ConnectionProfile[] = [WORK_PROFILE], settings: Record<string, unknown> = {}) {
  let profiles = initialProfiles;
  const update = vi.fn(async (key: string, value: unknown) => {
    if (key === 'profiles') profiles = (value ?? []) as ConnectionProfile[];
  });
  vi.spyOn(vscode.workspace, 'getConfiguration').mockReturnValue({
    get: <T>(key: string) => settings[key] as T | undefined,
    inspect: <T>(key: string) => key === 'profiles' ? { globalValue: profiles as T } : undefined,
    update,
  } as never);
  vi.spyOn(vscode.window, 'showQuickPick').mockImplementation(async (items) => (await items)[0] as never);
  return { get profiles() { return profiles; }, update };
}

function providerFixture(overrides: Record<string, unknown> = {}) {
  const fixture = {
    promptForRelayKeyValue: vi.fn().mockResolvedValue('new-key'),
    storeRelayKey: vi.fn().mockResolvedValue(undefined),
    clearRelayKeyForProfile: vi.fn().mockResolvedValue(undefined),
    clearAllRelayKeys: vi.fn().mockResolvedValue(undefined),
    testConnection: vi.fn().mockResolvedValue({
      schemaVersion: 2,
      profileId: WORK_ID,
      fingerprint: 'a'.repeat(64),
      connectionName: 'Work',
      host: 'relay.example.test',
      testedAt: 1,
      completedAt: 11,
      modelCount: 2,
      elapsedMs: 10,
      overall: 'success',
      capabilities: {
        openai: { nonStreaming: 'supported', streaming: 'supported', mode: 'streaming' },
        claude: { nonStreaming: 'skipped', streaming: 'skipped', mode: 'unknown' },
      },
      probes: [{ probe: 'models', verdict: 'supported', endpointPath: '/models', startedAt: 1, elapsedMs: 2, status: 200, responseType: 'application/json' }],
    }),
    clearConnectionDiagnostics: vi.fn().mockResolvedValue(undefined),
    clearAllConnectionDiagnostics: vi.fn().mockResolvedValue(undefined),
    logMetadata: vi.fn(),
    refreshModels: vi.fn().mockResolvedValue(undefined),
    refreshConnection: vi.fn().mockResolvedValue(undefined),
    getTokenCountingModels: vi.fn().mockResolvedValue([{ id: 'model', version: 'upstream-id', name: 'Sample model', detail: 'Relay' }]),
    compareInputTokenCount: vi.fn().mockResolvedValue({ localEstimate: 7, serverCount: 9 }),
    isSafeVisionProxyCandidate: vi.fn().mockReturnValue(true),
    ...overrides,
  };
  return fixture as typeof fixture & WeaveNetChatProvider;
}

function pickProfile(profile: ConnectionProfile): void {
  vi.spyOn(vscode.window, 'showQuickPick').mockImplementation(async (items) => 'apiType' in ((await items)[0] as object) ? (await items)[0] as never : { profile } as never);
}

afterEach(() => vi.restoreAllMocks());

describe('manual input token comparison', () => {
  it('sends only the user-entered sample to the selected eligible model and reports both counts', async () => {
    configurationFixture();
    vi.spyOn(vscode.window, 'showInputBox').mockResolvedValue('sample text');
    const message = vi.spyOn(vscode.window, 'showInformationMessage');
    const provider = providerFixture();
    await compareInputTokens(provider);
    expect(provider.compareInputTokenCount).toHaveBeenCalledWith('model', 'sample text', expect.any(Object), 'upstream-id');
    expect(message).toHaveBeenCalledWith(expect.stringContaining('local estimate 7, Relay input count 9'));
    expect(provider.refreshModels).not.toHaveBeenCalled();
  });

  it('does not prompt for text or send a diagnostic without a declared capable model', async () => {
    configurationFixture();
    const input = vi.spyOn(vscode.window, 'showInputBox');
    const provider = providerFixture({ getTokenCountingModels: vi.fn().mockResolvedValue([]) });
    await compareInputTokens(provider);
    expect(input).not.toHaveBeenCalled();
    expect(provider.compareInputTokenCount).not.toHaveBeenCalled();
  });

  it('does not send a count request when the sample entry is cancelled', async () => {
    configurationFixture();
    vi.spyOn(vscode.window, 'showInputBox').mockResolvedValue(undefined);
    const provider = providerFixture();
    await compareInputTokens(provider);
    expect(provider.compareInputTokenCount).not.toHaveBeenCalled();
  });

  it('keeps cancellation quiet and reports failures without retrying', async () => {
    configurationFixture();
    vi.spyOn(vscode.window, 'showInputBox').mockResolvedValue('sample');
    const error = vi.spyOn(vscode.window, 'showErrorMessage');
    const comparison = vi.fn().mockRejectedValueOnce(new vscode.CancellationError()).mockRejectedValueOnce(new Error('offline'));
    const provider = providerFixture({ compareInputTokenCount: comparison });
    await compareInputTokens(provider);
    expect(error).not.toHaveBeenCalled();
    await compareInputTokens(provider);
    expect(comparison).toHaveBeenCalledTimes(2);
    expect(error).toHaveBeenCalledOnce();
  });
});

describe('connection mutation queue', () => {
  it('runs queued mutations strictly in order and continues after failures', async () => {
    const order: string[] = [];
    let releaseFirst: (() => void) | undefined;
    const first = queueConnectionMutation(Promise.resolve(), async () => {
      order.push('first:start');
      await new Promise<void>((resolve) => { releaseFirst = resolve; });
      order.push('first:end');
      throw new Error('first failed');
    });
    const second = queueConnectionMutation(first.next, async () => {
      order.push('second');
      return 'completed';
    });

    await Promise.resolve();
    expect(order).toEqual(['first:start']);
    releaseFirst?.();
    await expect(first.result).rejects.toThrow('first failed');
    await expect(second.result).resolves.toBe('completed');
    expect(order).toEqual(['first:start', 'first:end', 'second']);
  });

  it('validates safe and unique connection names', () => {
    const profiles = [WORK_PROFILE];
    expect(validateProfileName('   ', profiles)).toBe('Connection name is required.');
    expect(validateProfileName('Work', profiles)).toBe('A connection with this name already exists.');
    expect(validateProfileName('Personal', profiles)).toBeUndefined();
    expect(validateProfileName('bad\nname', profiles)).toContain('control characters');
    expect(validateProfileName('x'.repeat(101), profiles)).toContain('100 characters');
  });

  it('renders aggregate connection states with per-connection details', () => {
    const item = { text: '', tooltip: '' } as unknown as vscode.StatusBarItem;
    renderStatus(item, {
      phase: 'unconfigured', connectionCount: 0, modelCount: 0, warningCount: 0, refreshingCount: 0, connections: [],
    });
    expect(item.text).toContain('Add Relay Connection');

    renderStatus(item, {
      phase: 'refreshing', connectionCount: 2, modelCount: 1, warningCount: 1, refreshingCount: 1,
      connections: [
        { profileId: WORK_ID, connectionName: 'Work', host: 'work.example.test', phase: 'ready', modelCount: 1 },
        { profileId: PERSONAL_ID, connectionName: 'Personal', host: 'personal.example.test', phase: 'refreshing', modelCount: 0 },
      ],
    });
    expect(item.text).toContain('2 connections');
    expect(item.text).toContain('refreshing');
    expect(item.tooltip).toContain('Work (work.example.test)');
    expect(item.tooltip).toContain('Personal (personal.example.test)');

    renderStatus(item, {
      phase: 'degraded', connectionCount: 2, modelCount: 3, warningCount: 1, refreshingCount: 0,
      connections: [
        { profileId: WORK_ID, connectionName: 'Work', phase: 'ready', modelCount: 3 },
        { profileId: PERSONAL_ID, connectionName: 'Personal', phase: 'error', modelCount: 0, message: 'offline' },
      ],
    });
    expect(item.text).toContain('3 models');
    expect(item.text).toContain('1 warning');
    expect(item.tooltip).toContain('offline');
  });

  it('formats structured failures without losing request diagnostics', () => {
    expect(formatConnectionFailure({ category: 'authentication', message: 'denied', status: 401, responseType: 'json', requestId: 'req-1' }))
      .toBe('Category: authentication\nHTTP status: 401\nResponse type: json\nRequest ID: req-1');
    expect(errorMessage(new Error('failed'))).toBe('failed');
    expect(errorMessage('failed')).toBe('Unknown error.');
  });

  it('creates a UUID connection and stores its key against that profile', async () => {
    const config = configurationFixture([]);
    const provider = providerFixture();
    vi.spyOn(vscode.window, 'showInputBox')
      .mockResolvedValueOnce('Personal')
      .mockResolvedValueOnce('https://personal.example.test/v1');

    await addConnection(provider);

    expect(config.profiles).toHaveLength(1);
    expect(config.profiles[0]).toMatchObject({ name: 'Personal', baseUrl: 'https://personal.example.test/v1' });
    expect(config.profiles[0].id).toMatch(/^[0-9a-f-]{36}$/u);
    expect(provider.storeRelayKey).toHaveBeenCalledWith(config.profiles[0], 'new-key');
    expect(provider.refreshModels).toHaveBeenCalledOnce();
  });

  it('does not save a connection or prompt for a key when API selection is cancelled', async () => {
    const config = configurationFixture([]);
    const provider = providerFixture();
    vi.spyOn(vscode.window, 'showInputBox').mockResolvedValueOnce('Work').mockResolvedValueOnce('https://work.example.test/v1');
    vi.spyOn(vscode.window, 'showQuickPick').mockResolvedValueOnce(undefined);
    await addConnection(provider);
    expect(config.update).not.toHaveBeenCalled();
    expect(provider.promptForRelayKeyValue).not.toHaveBeenCalled();
  });

  it('rolls profile creation back and deletes its UUID key when secret storage fails', async () => {
    const config = configurationFixture([]);
    const provider = providerFixture({ storeRelayKey: vi.fn().mockRejectedValue(new Error('secret failure')) });
    vi.spyOn(vscode.window, 'showInputBox')
      .mockResolvedValueOnce('Personal')
      .mockResolvedValueOnce('https://personal.example.test/v1');
    const showError = vi.spyOn(vscode.window, 'showErrorMessage');

    await addConnection(provider);

    expect(config.profiles).toEqual([]);
    const failedProfile = provider.storeRelayKey.mock.calls[0][0];
    expect(provider.clearRelayKeyForProfile).toHaveBeenCalledWith(failedProfile, 'deleteConnection');
    expect(showError).toHaveBeenCalledWith(expect.stringContaining('secret failure'));
  });

  it.each([
    ['creation', addConnection],
    ['editing', editConnection],
  ] as const)('releases the mutation queue after %s while still awaiting its model refresh', async (_name, operation) => {
    const config = configurationFixture([WORK_PROFILE]);
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const provider = providerFixture({ refreshModels: vi.fn(() => { started.resolve(); return release.promise; }) });
    pickProfile(WORK_PROFILE);
    vi.spyOn(vscode.window, 'showInputBox')
      .mockResolvedValueOnce('Personal')
      .mockResolvedValueOnce('https://personal.example.test/v1')
      .mockResolvedValueOnce('{}')
      .mockResolvedValueOnce('[]');
    let completed = false;
    const command = operation(provider).then(() => { completed = true; });
    await started.promise;
    const nextMutation = runConnectionMutation(() => saveProfiles([...config.profiles, { ...PERSONAL_PROFILE, name: 'Queued' }]));
    try {
      await vi.waitFor(() => expect(config.profiles.some((profile) => profile.name === 'Queued')).toBe(true));
      expect(completed).toBe(false);
    } finally {
      release.resolve();
      await Promise.all([command, nextMutation]);
    }
    expect(completed).toBe(true);
  });

  it.each([
    ['creation', addConnection],
    ['editing', editConnection],
  ] as const)('keeps saved %s changes and reports only the refresh failure', async (_name, operation) => {
    const config = configurationFixture([WORK_PROFILE]);
    const provider = providerFixture({ refreshModels: vi.fn().mockRejectedValue(new Error('catalog offline')) });
    pickProfile(WORK_PROFILE);
    vi.spyOn(vscode.window, 'showInputBox')
      .mockResolvedValueOnce('Personal')
      .mockResolvedValueOnce('https://personal.example.test/v1')
      .mockResolvedValueOnce('{}')
      .mockResolvedValueOnce('[]');
    const warning = vi.spyOn(vscode.window, 'showWarningMessage');
    const error = vi.spyOn(vscode.window, 'showErrorMessage');

    await expect(operation(provider)).resolves.toBeUndefined();

    expect(config.profiles.some((profile) => profile.name === 'Personal')).toBe(true);
    expect(config.update).toHaveBeenCalledOnce();
    expect(provider.clearRelayKeyForProfile).not.toHaveBeenCalled();
    expect(warning).toHaveBeenCalledExactlyOnceWith('WeaveNet saved the connection settings, but could not refresh models: catalog offline');
    expect(error).not.toHaveBeenCalled();
  });

  it('does not announce a created connection after it was deleted during its refresh', async () => {
    const config = configurationFixture([]);
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const provider = providerFixture({ refreshModels: vi.fn(() => { started.resolve(); return release.promise; }) });
    vi.spyOn(vscode.window, 'showInputBox')
      .mockResolvedValueOnce('Personal')
      .mockResolvedValueOnce('https://personal.example.test/v1');
    const info = vi.spyOn(vscode.window, 'showInformationMessage');
    const command = addConnection(provider);
    await started.promise;
    const deletion = runConnectionMutation(() => saveProfiles([]));
    try {
      await vi.waitFor(() => expect(config.profiles).toEqual([]));
    } finally {
      release.resolve();
      await Promise.all([command, deletion]);
    }
    expect(info).not.toHaveBeenCalled();
  });

  it.each(['add', 'copy', 'edit', 'delete'] as const)('preserves unrelated raw profile records during %s', async operation => {
    const unsupported = { ...PERSONAL_PROFILE, id: WORK_ID, apiType: 'future-api', options: { policy: 1 } };
    const original = { ...WORK_PROFILE, extra: { preference: true }, models: [{ id: 'future', apiType: 'unknown' }] };
    const config = configurationFixture([unsupported, original] as unknown as ConnectionProfile[]);
    const provider = providerFixture();
    pickProfile(WORK_PROFILE);
    const input = vi.spyOn(vscode.window, 'showInputBox');
    if (operation === 'add') {
      input.mockResolvedValueOnce('New').mockResolvedValueOnce('https://new.example.test/v1');
      await addConnection(provider);
    } else if (operation === 'copy') {
      input.mockResolvedValueOnce('Copy');
      await copyConnection(provider);
      expect(config.profiles[2]).toMatchObject({ name: 'Copy', models: [] });
    } else if (operation === 'edit') {
      pickProfile(getProfileConfiguration().profiles[0]);
      input.mockResolvedValueOnce('Renamed').mockResolvedValueOnce(WORK_PROFILE.baseUrl)
        .mockResolvedValueOnce('{}').mockResolvedValueOnce('[]');
      await editConnection(provider);
      expect(config.profiles[1]).toEqual({ ...original, name: 'Renamed' });
    } else {
      vi.spyOn(vscode.window, 'showWarningMessage').mockResolvedValue('Delete Connection and API Key' as never);
      await deleteConnection(provider);
    }
    expect(config.profiles[0]).toEqual(unsupported);
    if (operation === 'add' || operation === 'copy') {
      expect(config.profiles).toHaveLength(3);
      expect(config.profiles[1]).toEqual(original);
    }
    if (operation === 'delete') expect(config.profiles).toHaveLength(1);
  });

  it('clears only the profiles shown in the confirmation and keeps later credentials and diagnostics', async () => {
    const config = configurationFixture([WORK_PROFILE]);
    const provider = providerFixture();
    vi.spyOn(vscode.window, 'showWarningMessage').mockImplementationOnce(async () => {
      await saveProfiles([WORK_PROFILE, PERSONAL_PROFILE]);
      return 'Clear All Connections' as never;
    });
    await clearAllConnections(provider);
    expect(config.profiles).toEqual([PERSONAL_PROFILE]);
    expect(provider.clearAllRelayKeys).toHaveBeenCalledExactlyOnceWith([WORK_PROFILE], false);
    expect(provider.clearConnectionDiagnostics).toHaveBeenCalledExactlyOnceWith(WORK_PROFILE);
    expect(provider.clearAllConnectionDiagnostics).not.toHaveBeenCalled();
  });

  it('deletes a connection and always deletes its UUID-scoped key', async () => {
    const config = configurationFixture([WORK_PROFILE, PERSONAL_PROFILE]);
    const provider = providerFixture();
    pickProfile(WORK_PROFILE);
    vi.spyOn(vscode.window, 'showWarningMessage').mockResolvedValue('Delete Connection and API Key' as never);

    await deleteConnection(provider);

    expect(config.profiles).toEqual([PERSONAL_PROFILE]);
    expect(provider.clearRelayKeyForProfile).toHaveBeenCalledWith(WORK_PROFILE, 'deleteConnection');
    expect(provider.clearConnectionDiagnostics).toHaveBeenCalledWith(WORK_PROFILE);
    expect(provider.refreshModels).toHaveBeenCalledOnce();
  });

  it('preserves a concurrent addition while rolling back a failed key deletion', async () => {
    const config = configurationFixture([WORK_PROFILE]);
    const provider = providerFixture({ clearRelayKeyForProfile: vi.fn(async () => {
      await saveProfiles([PERSONAL_PROFILE]);
      throw new Error('secret delete failed');
    }) });
    pickProfile(WORK_PROFILE);
    vi.spyOn(vscode.window, 'showWarningMessage').mockResolvedValue('Delete Connection and API Key' as never);
    await deleteConnection(provider);
    expect(config.profiles).toEqual([WORK_PROFILE, PERSONAL_PROFILE]);
  });

  it('rolls deletion back if key deletion fails but does not roll back for diagnostic cleanup failures', async () => {
    const config = configurationFixture([WORK_PROFILE, PERSONAL_PROFILE]);
    const provider = providerFixture({ clearRelayKeyForProfile: vi.fn().mockRejectedValue(new Error('secret delete failed')) });
    pickProfile(WORK_PROFILE);
    vi.spyOn(vscode.window, 'showWarningMessage').mockResolvedValue('Delete Connection and API Key' as never);

    await deleteConnection(provider);
    expect(config.profiles).toEqual([WORK_PROFILE, PERSONAL_PROFILE]);
    expect(provider.refreshModels).not.toHaveBeenCalled();

    vi.restoreAllMocks();
    const cleanupConfig = configurationFixture([WORK_PROFILE, PERSONAL_PROFILE]);
    const cleanupProvider = providerFixture({ clearConnectionDiagnostics: vi.fn().mockRejectedValue(new Error('memento failure')) });
    pickProfile(WORK_PROFILE);
    vi.spyOn(vscode.window, 'showWarningMessage').mockResolvedValue('Delete Connection and API Key' as never);
    await deleteConnection(cleanupProvider);
    expect(cleanupConfig.profiles).toEqual([PERSONAL_PROFILE]);
    expect(cleanupProvider.logMetadata).toHaveBeenCalledWith(expect.stringContaining('memento failure'));
  });

  it('clears all current profiles, keys, and diagnostics after confirmation', async () => {
    const config = configurationFixture([WORK_PROFILE, PERSONAL_PROFILE]);
    const provider = providerFixture();
    vi.spyOn(vscode.window, 'showWarningMessage').mockResolvedValue('Clear All Connections' as never);

    await clearAllConnections(provider);

    expect(config.profiles).toEqual([]);
    expect(provider.clearAllRelayKeys).toHaveBeenCalledWith([WORK_PROFILE, PERSONAL_PROFILE]);
    expect(provider.clearAllConnectionDiagnostics).toHaveBeenCalledOnce();
    expect(provider.refreshModels).toHaveBeenCalledOnce();
  });

  it('keeps opaque entries and fields while modifying and adding model declarations', async () => {
    const hidden = { id: 'future', apiType: 'future-api' };
    const source = { ...WORK_PROFILE, models: [
      { id: 'alpha', name: 'Old', extra: true, openai: { strictTools: true, opaque: 'keep' } },
      hidden,
      { id: 'alpha', apiType: 'messages', extra: 2 },
    ] };
    const config = configurationFixture([source] as unknown as ConnectionProfile[]);
    pickProfile(getProfileConfiguration().profiles[0]);
    vi.spyOn(vscode.window, 'showInputBox')
      .mockResolvedValueOnce(WORK_PROFILE.name)
      .mockResolvedValueOnce(WORK_PROFILE.baseUrl)
      .mockResolvedValueOnce('{}')
      .mockResolvedValueOnce('[{"id":"alpha","name":"New"},{"id":"alpha","apiType":"messages"},{"id":"new"}]');
    await editConnection(providerFixture());
    expect(config.profiles[0].models).toEqual([
      { id: 'alpha', name: 'New', extra: true, openai: { opaque: 'keep' } },
      hidden,
      { id: 'alpha', apiType: 'messages', extra: 2 },
      { id: 'new' },
    ]);
  });

  it.each([
    { names: ['second'], expected: [2] },
    { names: ['second', 'first'], expected: [2, 1] },
    { names: ['edited', 'first'], expected: [2, 1] },
    { names: ['new', 'first', 'second'], expected: [undefined, 1, 2] },
  ])('keeps hidden fields attached to matching duplicate overrides after editing $names', async ({ names, expected }) => {
    const original = { ...WORK_PROFILE, models: [
      { id: 'same', name: 'first', extra: 1 },
      { id: 'same', name: 'second', extra: 2 },
    ] };
    const config = configurationFixture([original]);
    pickProfile(getProfileConfiguration().profiles[0]);
    vi.spyOn(vscode.window, 'showInputBox')
      .mockResolvedValueOnce(WORK_PROFILE.name)
      .mockResolvedValueOnce(WORK_PROFILE.baseUrl)
      .mockResolvedValueOnce('{}')
      .mockResolvedValueOnce(JSON.stringify(names.map(name => ({ id: 'same', name }))));
    await editConnection(providerFixture());
    expect(config.profiles[0].models).toEqual(names.map((name, i) => ({ id: 'same', name, extra: expected[i] })));
  });

  it('edits a connection while preserving its UUID and key identity', async () => {
    const config = configurationFixture([WORK_PROFILE]);
    const provider = providerFixture();
    pickProfile(WORK_PROFILE);
    vi.spyOn(vscode.window, 'showInputBox')
      .mockResolvedValueOnce('Company')
      .mockResolvedValueOnce('https://company.example.test/v1')
      .mockResolvedValueOnce('{"includeModels":["gpt"],"excludeModels":["legacy"]}')
      .mockResolvedValueOnce('[{"id":"gpt-test","apiType":"chat-completions"}]');

    await editConnection(provider);

    expect(config.profiles).toEqual([{
      id: WORK_ID,
      name: 'Company',
      baseUrl: 'https://company.example.test/v1',
      apiType: 'chat-completions',
      includeModels: ['gpt'],
      excludeModels: ['legacy'],
      models: [{ id: 'gpt-test', apiType: 'chat-completions' }],
    }]);
    expect(provider.clearConnectionDiagnostics).toHaveBeenCalledWith(WORK_PROFILE);
    expect(provider.refreshModels).toHaveBeenCalledOnce();
  });

  it('edits a connection without prompting for or changing its request headers', async () => {
    const headerProfile: ConnectionProfile = { ...WORK_PROFILE, requestHeaders: { 'X-Tenant': 'team-a' } };
    const config = configurationFixture([headerProfile]);
    const provider = providerFixture();
    pickProfile(headerProfile);
    vi.spyOn(vscode.window, 'showInputBox')
      .mockResolvedValueOnce('Company')
      .mockResolvedValueOnce('https://company.example.test/v1')
      .mockResolvedValueOnce('{}')
      .mockResolvedValueOnce('[]');

    await editConnection(provider);

    expect(config.profiles).toEqual([{
      id: WORK_ID,
      name: 'Company',
      baseUrl: 'https://company.example.test/v1',
      apiType: 'chat-completions',
      requestHeaders: { 'X-Tenant': 'team-a' },
      models: [],
    }]);
  });

  it('copies settings under a new UUID without copying or probing an API key', async () => {
    const config = configurationFixture([WORK_PROFILE]);
    const provider = providerFixture();
    pickProfile(WORK_PROFILE);
    vi.spyOn(vscode.window, 'showInputBox').mockResolvedValue('Work copy');

    await copyConnection(provider);

    expect(config.profiles).toHaveLength(2);
    expect(config.profiles[1]).toMatchObject({ name: 'Work copy', baseUrl: WORK_PROFILE.baseUrl });
    expect(config.profiles[1].id).not.toBe(WORK_ID);
    expect(provider.storeRelayKey).not.toHaveBeenCalled();
    expect(provider.clearRelayKeyForProfile).not.toHaveBeenCalled();
    expect(provider.refreshModels).toHaveBeenCalledOnce();
  });

  it('shows per-profile connection test diagnostics and structured failures', async () => {
    configurationFixture([WORK_PROFILE]);
    const provider = providerFixture();
    const pick = vi.spyOn(vscode.window, 'showQuickPick').mockImplementation(async (items) => (await items)[0] as never);
    const info = vi.spyOn(vscode.window, 'showInformationMessage');
    const progress = vi.spyOn(vscode.window, 'withProgress');

    await testConnection(provider);

    expect(pick).toHaveBeenCalledOnce();
    expect(provider.testConnection).toHaveBeenCalledWith(WORK_PROFILE);
    expect(progress).toHaveBeenCalledWith(expect.objectContaining({
      title: 'Testing connection “Work” (may use a small amount of provider quota)',
    }), expect.any(Function));
    expect(info).toHaveBeenCalledWith(
      'Connection “Work” test success: relay.example.test, 10 ms.',
      expect.objectContaining({ detail: expect.stringContaining('models: supported') }),
    );
    expect(info.mock.calls[0][1]).toMatchObject({ detail: expect.stringContaining('Host: relay.example.test') });
    expect(info.mock.calls[0][1]).toMatchObject({ detail: expect.stringContaining('Endpoint: /models') });

    provider.testConnection.mockRejectedValueOnce(new Error('offline'));
    const error = vi.spyOn(vscode.window, 'showErrorMessage');
    await testConnection(provider);
    expect(error).toHaveBeenCalledWith(
      'Connection “Work” test failed: Connection failed.',
      expect.objectContaining({ detail: 'Host: work.example.test\nCategory: unknown' }),
    );
  });

  it('names the selected connection in failures and shows only its safe host', async () => {
    const profile = { ...WORK_PROFILE, name: 'NewApi', baseUrl: 'https://user:secret@newapi.example.test:8443/v1?key=hidden#private' };
    configurationFixture();
    pickProfile(profile);
    const failure = new ConnectionTestError({ category: 'invalidResponse', message: 'The Relay returned HTML.',
      status: 200, responseType: 'html', requestId: 'req-newapi', endpointPath: '/v1/models' });
    const provider = providerFixture({ testConnection: vi.fn().mockRejectedValue(failure) });
    const error = vi.spyOn(vscode.window, 'showErrorMessage');

    await testConnection(provider);

    expect(error).toHaveBeenCalledWith('Connection “NewApi” test failed: The Relay returned HTML.', {
      modal: false,
      detail: 'Host: newapi.example.test:8443\nCategory: invalidResponse\nEndpoint: /v1/models\nHTTP status: 200\nResponse type: html\nRequest ID: req-newapi',
    });
    expect(JSON.stringify(error.mock.calls)).not.toMatch(/secret|hidden|private|user:/);
  });

  it('includes the failed probe endpoint in the selected connection diagnostic', async () => {
    const profile = { ...WORK_PROFILE, name: 'NewApi' };
    configurationFixture([profile]);
    const provider = providerFixture();
    const result = await provider.testConnection(profile);
    provider.testConnection.mockResolvedValue({ ...result, overall: 'degraded', probes: [{
      probe: 'openai.streaming', verdict: 'indeterminate', endpointPath: '/chat/completions', startedAt: 1, elapsedMs: 5,
      failure: { category: 'protocol', message: 'The Relay stream did not complete.', endpointPath: '/v1/chat/completions' },
    }] });
    const info = vi.spyOn(vscode.window, 'showInformationMessage');

    await testConnection(provider);

    expect(info).toHaveBeenCalledWith('Connection “NewApi” test degraded: relay.example.test, 10 ms.',
      expect.objectContaining({ detail: expect.stringContaining('Endpoint: /v1/chat/completions') }));
    expect(info.mock.calls[0][1]).toMatchObject({ detail: expect.stringContaining('The Relay stream did not complete.') });
  });

  it('creates a connection when setting a key with an empty pool', async () => {
    const config = configurationFixture([]);
    const provider = providerFixture();
    vi.spyOn(vscode.window, 'showInputBox')
      .mockResolvedValueOnce('Personal')
      .mockResolvedValueOnce('https://personal.example.test/v1');

    await configureActiveRelay(provider);

    expect(config.profiles).toHaveLength(1);
    expect(provider.storeRelayKey).toHaveBeenCalledWith(config.profiles[0], 'new-key');
  });

  it('rejects an API key when the selected connection changed while prompting', async () => {
    configurationFixture([WORK_PROFILE]);
    const provider = providerFixture({ promptForRelayKeyValue: vi.fn(async () => {
      await saveProfiles([{ ...WORK_PROFILE, baseUrl: PERSONAL_PROFILE.baseUrl }]);
      return 'synthetic';
    }) });
    const error = vi.spyOn(vscode.window, 'showErrorMessage');
    await configureActiveRelay(provider);
    expect(provider.storeRelayKey).not.toHaveBeenCalled();
    expect(provider.refreshConnection).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith(expect.stringContaining('changed while entering'));
  });

  it('reports a failed key save without refreshing the connection', async () => {
    configurationFixture([WORK_PROFILE]);
    const provider = providerFixture();
    provider.storeRelayKey.mockRejectedValueOnce(new Error('secret storage unavailable'));
    vi.spyOn(vscode.window, 'showQuickPick').mockResolvedValue({ profile: WORK_PROFILE } as never);
    const error = vi.spyOn(vscode.window, 'showErrorMessage');

    await configureActiveRelay(provider);

    expect(error).toHaveBeenCalledWith(expect.stringContaining('could not save the API key'));
    expect(provider.refreshConnection).not.toHaveBeenCalled();
  });

  it('reports a failed key clear without refreshing the connection', async () => {
    configurationFixture([WORK_PROFILE]);
    const provider = providerFixture();
    provider.clearRelayKeyForProfile.mockRejectedValueOnce(new Error('secret storage unavailable'));
    vi.spyOn(vscode.window, 'showQuickPick').mockResolvedValue({ profile: WORK_PROFILE } as never);
    const error = vi.spyOn(vscode.window, 'showErrorMessage');

    await clearActiveRelayKey(provider);

    expect(error).toHaveBeenCalledWith(expect.stringContaining('could not clear the API key'));
    expect(provider.refreshConnection).not.toHaveBeenCalled();
  });

  it('selects among multiple profiles when setting or clearing a key and refreshes only that connection', async () => {
    configurationFixture([WORK_PROFILE, PERSONAL_PROFILE]);
    const provider = providerFixture();
    const pick = vi.spyOn(vscode.window, 'showQuickPick')
      .mockResolvedValueOnce({ profile: PERSONAL_PROFILE } as never)
      .mockResolvedValueOnce({ profile: WORK_PROFILE } as never);
    const info = vi.spyOn(vscode.window, 'showInformationMessage');

    await configureActiveRelay(provider);
    expect(provider.storeRelayKey).toHaveBeenCalledWith(PERSONAL_PROFILE, 'new-key');
    expect(provider.refreshConnection).toHaveBeenCalledWith(PERSONAL_ID);

    await clearActiveRelayKey(provider);
    expect(provider.clearRelayKeyForProfile).toHaveBeenCalledWith(WORK_PROFILE);
    expect(provider.refreshConnection).toHaveBeenCalledWith(WORK_ID);
    expect(info).toHaveBeenCalledWith('WeaveNet API key for “Work” cleared.');
    expect(pick).toHaveBeenCalledTimes(2);
  });

  it('reports an empty connection pool when clearing a key', async () => {
    configurationFixture([]);
    const provider = providerFixture();
    const info = vi.spyOn(vscode.window, 'showInformationMessage');

    await clearActiveRelayKey(provider);

    expect(info).toHaveBeenCalledWith('WeaveNet has no Relay connection API key to clear.');
    expect(provider.clearRelayKeyForProfile).not.toHaveBeenCalled();
  });

  it('saves only the UUID profile array and never writes activeProfile', async () => {
    const config = configurationFixture([]);
    await saveProfiles([WORK_PROFILE]);
    expect(config.profiles).toEqual([WORK_PROFILE]);
    expect(config.update).toHaveBeenCalledOnce();
    expect(config.update).toHaveBeenCalledWith('profiles', [WORK_PROFILE], vscode.ConfigurationTarget.Global);
  });
});

describe('status bar presenter', () => {
  it('creates a status bar item wired to provider status changes', () => {
    const show = vi.fn();
    const item = { text: '', tooltip: undefined, command: undefined, show } as unknown as vscode.StatusBarItem;
    const create = vi.spyOn(vscode.window, 'createStatusBarItem').mockReturnValue(item);
    const emitter = new vscode.EventEmitter<ConnectionStatus>();
    const provider = {
      onDidChangeConnectionStatus: emitter.event,
      getConnectionStatus: () => ({ phase: 'ready' as const, connectionCount: 1, modelCount: 2, warningCount: 0, refreshingCount: 0, connections: [] }),
    } as never;
    const subscriptions: { dispose(): void }[] = [];
    createStatusBarItem({ subscriptions } as never, provider);

    expect(create).toHaveBeenCalledWith(vscode.StatusBarAlignment.Left, 100);
    expect(item.command).toBe('weavenet-copilot.manageConnections');
    expect(show).toHaveBeenCalledOnce();
    expect(item.text).toContain('2 models');
    expect(subscriptions).toHaveLength(2);

    emitter.fire({ phase: 'refreshing', connectionCount: 2, modelCount: 1, warningCount: 0, refreshingCount: 2, connections: [] });
    expect(item.text).toContain('refreshing');
  });
});

describe('pick vision proxy model', () => {
  it('lists vision-capable models, including WeaveNet models with native image input', async () => {
    const update = vi.fn().mockResolvedValue(undefined);
    vi.spyOn(vscode.workspace, 'getConfiguration').mockReturnValue({ update } as never);
    vi.spyOn(vscode.lm, 'selectChatModels').mockResolvedValue([
      { name: 'GPT-4o', id: 'gpt-4o', vendor: 'copilot', family: 'gpt-4o' },
      { name: 'Ambiguous A', id: 'shared', vendor: 'other', family: 'alpha' },
      { name: 'Ambiguous B', id: 'shared', vendor: 'other', family: 'beta' },
      { name: 'WeaveNet Text Model', id: 'some-model', vendor: 'weavenet', family: 'weavenet' },
      { name: 'WeaveNet Vision Model', id: 'gpt-4o-vision', vendor: 'weavenet', family: 'weavenet' },
    ] as never);
    const provider = providerFixture({
      isSafeVisionProxyCandidate: vi.fn().mockImplementation((candidate: { vendor: string; id: string }) =>
        candidate.vendor !== 'weavenet' || candidate.id === 'gpt-4o-vision',
      ),
    });
    const pick = vi.spyOn(vscode.window, 'showQuickPick').mockImplementation(async (items) => (await items)[1] as never);

    await pickVisionProxyModel(provider);

    const offered = pick.mock.calls[0][0] as unknown as readonly { modelKey: string }[];
    expect(offered).toHaveLength(2);
    expect(offered.map((item) => item.modelKey)).toEqual(['copilot/gpt-4o', 'weavenet/gpt-4o-vision']);
    expect(update).toHaveBeenCalledWith('visionProxyModel', 'weavenet/gpt-4o-vision', vscode.ConfigurationTarget.Global);
  });

  it('informs the user instead of prompting when no vision-capable models are installed', async () => {
    vi.spyOn(vscode.lm, 'selectChatModels').mockResolvedValue([
      { name: 'WeaveNet Text Model', id: 'some-model', vendor: 'weavenet', family: 'weavenet' },
    ] as never);
    const provider = providerFixture({
      isSafeVisionProxyCandidate: vi.fn().mockReturnValue(false),
    });
    const pick = vi.spyOn(vscode.window, 'showQuickPick');
    const info = vi.spyOn(vscode.window, 'showInformationMessage').mockResolvedValue(undefined);

    await pickVisionProxyModel(provider);

    expect(pick).not.toHaveBeenCalled();
    expect(info).toHaveBeenCalledWith(expect.stringContaining('No vision-capable language models were found'));
  });
});

describe('command registration', () => {
  function metadataCommand(provider: WeaveNetChatProvider): () => Promise<void> {
    let command: (() => Promise<void>) | undefined;
    vi.spyOn(vscode.commands, 'registerCommand').mockImplementation((id, handler) => {
      if (id === 'weavenet-copilot.refreshModelMetadata') command = handler;
      return new vscode.Disposable(() => undefined);
    });
    registerConnectionCommands({ subscriptions: [] } as never, provider);
    return command!;
  }

  it('awaits the manual metadata refresh without refreshing Relay connections', async () => {
    configurationFixture([WORK_PROFILE], { metadataRefreshHours: 3 });
    const pending = Promise.withResolvers<void>();
    const refresh = vi.spyOn(openrouterFallback, 'scheduleOpenRouterRefresh').mockReturnValue(pending.promise);
    const provider = providerFixture();
    let completed = false;
    const command = metadataCommand(provider)().then(() => { completed = true; });
    try {
      expect(refresh).toHaveBeenCalledExactlyOnceWith(3 * 3_600_000, true);
      await Promise.resolve();
      expect(completed).toBe(false);
    } finally {
      pending.resolve();
      await command;
    }
    expect(provider.refreshModels).not.toHaveBeenCalled();
    expect(provider.refreshConnection).not.toHaveBeenCalled();
  });

  it('does not issue a fallback Relay refresh when metadata refresh has no work', async () => {
    configurationFixture([WORK_PROFILE]);
    vi.spyOn(openrouterFallback, 'scheduleOpenRouterRefresh').mockReturnValue(undefined);
    const provider = providerFixture();

    await metadataCommand(provider)();

    expect(provider.refreshModels).not.toHaveBeenCalled();
    expect(provider.refreshConnection).not.toHaveBeenCalled();
  });

  it('respects disabled online metadata without prompting or contacting a provider', async () => {
    configurationFixture([WORK_PROFILE], { modelMetadataEnabled: false });
    const refresh = vi.spyOn(openrouterFallback, 'scheduleOpenRouterRefresh');
    const provider = providerFixture();
    const warning = vi.spyOn(vscode.window, 'showWarningMessage');

    await metadataCommand(provider)();

    expect(refresh).not.toHaveBeenCalled();
    expect(provider.refreshModels).not.toHaveBeenCalled();
    expect(warning).not.toHaveBeenCalled();
  });

  it('registers every connection management command against the shared provider', () => {
    const registered: string[] = [];
    const register = vi.spyOn(vscode.commands, 'registerCommand').mockImplementation((_id: string, _handler: unknown) => {
      registered.push(_id);
      return new vscode.Disposable(() => undefined);
    });
    const provider = providerFixture();

    const disposable = registerConnectionCommands({ subscriptions: [] } as never, provider);

    expect(register).toHaveBeenCalledTimes(17);
    expect(registered).toEqual([
      'weavenet-copilot.setRelayKey',
      'weavenet-copilot.clearRelayKey',
      'weavenet-copilot.addConnection',
      'weavenet-copilot.editConnection',
      'weavenet-copilot.copyConnection',
      'weavenet-copilot.deleteConnection',
      'weavenet-copilot.clearAllConnections',
      'weavenet-copilot.testConnection',
      'weavenet-copilot.compareInputTokens',
      'weavenet-copilot.showCacheStats',
      'weavenet-copilot.showCacheDashboard',
      'weavenet-copilot.manageConnections',
      'weavenet-copilot.refreshModels',
      'weavenet-copilot.refreshModelMetadata',
      'weavenet-copilot.pickVisionProxyModel',
      'weavenet-copilot.showDebugLog',
      'weavenet-copilot.openSettings',
    ]);
    expect(disposable).toBeInstanceOf(vscode.Disposable);
  });
});

describe('command handlers and the management menu', () => {
  type Handler = () => unknown;

  function registerAll(provider: WeaveNetChatProvider): Map<string, Handler> {
    const handlers = new Map<string, Handler>();
    vi.spyOn(vscode.commands, 'registerCommand').mockImplementation((id, handler) => {
      handlers.set(id, handler as Handler);
      return new vscode.Disposable(() => undefined);
    });
    registerConnectionCommands({ subscriptions: [] } as never, provider);
    return handlers;
  }

  it('wires the simple commands straight to the provider and to VS Code', async () => {
    configurationFixture([WORK_PROFILE]);
    const provider = providerFixture({ showDebugLog: vi.fn() });
    const execute = vi.spyOn(vscode.commands, 'executeCommand').mockResolvedValue(undefined);
    const handlers = registerAll(provider);

    await handlers.get('weavenet-copilot.refreshModels')!();
    expect(provider.refreshModels).toHaveBeenCalledWith('invalidate', true);

    handlers.get('weavenet-copilot.showDebugLog')!();
    expect(provider.showDebugLog).toHaveBeenCalledOnce();

    await handlers.get('weavenet-copilot.openSettings')!();
    expect(execute).toHaveBeenCalledWith('workbench.action.openSettings', 'weavenet-copilot');
  });

  it('opens local cache usage from both command and management menu', async () => {
    const provider = providerFixture();
    const handlers = registerAll(provider);
    const info = vi.spyOn(vscode.window, 'showInformationMessage');
    const row = { label: '[WN] Example', description: 'Work · Responses', detail: 'Reuse', summary: 'Usage details' };
    vi.spyOn(cacheStats, 'items').mockReturnValueOnce([]).mockReturnValueOnce([row]);
    await handlers.get('weavenet-copilot.showCacheStats')!();
    expect(info).toHaveBeenCalledWith(expect.stringContaining('No WeaveNet requests'));
    vi.spyOn(vscode.window, 'showQuickPick').mockResolvedValueOnce({ command: 'cacheStats' } as never).mockResolvedValueOnce(row as never);
    await handlers.get('weavenet-copilot.manageConnections')!();
    expect(info).toHaveBeenCalledWith('[WN] Example · Work · Responses', { modal: true, detail: 'Usage details' });
    expect(provider.refreshModels).not.toHaveBeenCalled();
  });

  it.each([
    ['weavenet-copilot.setRelayKey', 'Select a connection whose API key will be set'],
    ['weavenet-copilot.clearRelayKey', 'Select a connection whose API key will be cleared'],
    ['weavenet-copilot.editConnection', 'Select a connection to edit'],
    ['weavenet-copilot.copyConnection', 'Select a connection to copy'],
    ['weavenet-copilot.deleteConnection', 'Select a connection to delete'],
  ])('%s opens the connection picker and stops when it is dismissed', async (command, placeholder) => {
    configurationFixture([WORK_PROFILE, PERSONAL_PROFILE]);
    const pick = vi.spyOn(vscode.window, 'showQuickPick').mockResolvedValue(undefined);
    const provider = providerFixture();

    await registerAll(provider).get(command)!();

    expect(pick).toHaveBeenCalledOnce();
    expect(pick.mock.calls[0][1]).toMatchObject({ placeHolder: placeholder });
    expect(provider.storeRelayKey).not.toHaveBeenCalled();
    expect(provider.clearRelayKeyForProfile).not.toHaveBeenCalled();
  });

  it('stops the management menu when it is dismissed', async () => {
    configurationFixture([WORK_PROFILE]);
    vi.spyOn(vscode.window, 'showQuickPick').mockResolvedValue(undefined);
    const provider = providerFixture();

    await registerAll(provider).get('weavenet-copilot.manageConnections')!();

    expect(provider.refreshModels).not.toHaveBeenCalled();
    expect(provider.testConnection).not.toHaveBeenCalled();
  });

  it('refreshes every connection from the management menu', async () => {
    configurationFixture([WORK_PROFILE]);
    vi.spyOn(vscode.window, 'showQuickPick').mockResolvedValue({ command: 'refresh' } as never);
    const provider = providerFixture();

    await registerAll(provider).get('weavenet-copilot.manageConnections')!();

    expect(provider.refreshModels).toHaveBeenCalledWith('invalidate', true);
  });

  it('refreshes only the selected connection from the management menu', async () => {
    configurationFixture([WORK_PROFILE, PERSONAL_PROFILE]);
    const pick = vi.spyOn(vscode.window, 'showQuickPick')
      .mockResolvedValueOnce({ command: 'refreshOne' } as never)
      .mockResolvedValueOnce({ profile: PERSONAL_PROFILE } as never);
    const provider = providerFixture();

    await registerAll(provider).get('weavenet-copilot.manageConnections')!();

    expect(pick).toHaveBeenCalledTimes(2);
    expect(provider.refreshConnection).toHaveBeenCalledExactlyOnceWith(PERSONAL_ID);
    expect(provider.refreshModels).not.toHaveBeenCalled();
  });

  it('does not refresh a connection when the picker is dismissed', async () => {
    configurationFixture([WORK_PROFILE, PERSONAL_PROFILE]);
    vi.spyOn(vscode.window, 'showQuickPick')
      .mockResolvedValueOnce({ command: 'refreshOne' } as never)
      .mockResolvedValueOnce(undefined);
    const provider = providerFixture();

    await registerAll(provider).get('weavenet-copilot.manageConnections')!();

    expect(provider.refreshConnection).not.toHaveBeenCalled();
  });

  it('dispatches each registered command to its own flow', async () => {
    const fixture = configurationFixture([WORK_PROFILE, PERSONAL_PROFILE]);
    // Dismiss every picker/prompt: the proof is which provider method each command reaches first.
    vi.spyOn(vscode.window, 'showQuickPick').mockResolvedValue(undefined);
    vi.spyOn(vscode.window, 'showInputBox').mockResolvedValue(undefined);
    vi.spyOn(vscode.window, 'showWarningMessage').mockResolvedValue(undefined);
    const provider = providerFixture();
    const handlers = registerAll(provider);

    await handlers.get('weavenet-copilot.addConnection')!();
    expect(provider.promptForRelayKeyValue).not.toHaveBeenCalled();

    await handlers.get('weavenet-copilot.clearAllConnections')!();
    expect(vscode.window.showWarningMessage).toHaveBeenCalledOnce();
    expect(provider.clearAllRelayKeys).not.toHaveBeenCalled();
    expect(fixture.update).not.toHaveBeenCalled();

    await handlers.get('weavenet-copilot.testConnection')!();
    expect(provider.testConnection).not.toHaveBeenCalled();

    await handlers.get('weavenet-copilot.compareInputTokens')!();
    expect(provider.compareInputTokenCount).not.toHaveBeenCalled();

    await handlers.get('weavenet-copilot.pickVisionProxyModel')!();
    expect(fixture.update).not.toHaveBeenCalled();
  });

  it.each([
    ['add', 'input', 'Connection name'],
    ['setKey', 'quick', 'Select a connection whose API key will be set'],
    ['clearKey', 'quick', 'Select a connection whose API key will be cleared'],
    ['edit', 'quick', 'Select a connection to edit'],
    ['copy', 'quick', 'Select a connection to copy'],
    ['delete', 'quick', 'Select a connection to delete'],
    ['clearAll', 'warning', 'Clear all 2 WeaveNet Relay connection(s)?'],
  ] as const)('the %s menu entry opens its own prompt: %s', async (command, kind, text) => {
    configurationFixture([WORK_PROFILE, PERSONAL_PROFILE]);
    const quick = vi.spyOn(vscode.window, 'showQuickPick').mockResolvedValueOnce({ command } as never).mockResolvedValue(undefined);
    const input = vi.spyOn(vscode.window, 'showInputBox').mockResolvedValue(undefined);
    const warning = vi.spyOn(vscode.window, 'showWarningMessage').mockResolvedValue(undefined);
    const provider = providerFixture();

    await registerAll(provider).get('weavenet-copilot.manageConnections')!();

    if (kind === 'quick') {
      expect(quick).toHaveBeenCalledTimes(2);
      expect(quick.mock.calls[1][1]).toMatchObject({ placeHolder: text });
      expect(input).not.toHaveBeenCalled();
      expect(warning).not.toHaveBeenCalled();
    } else if (kind === 'input') {
      expect(input).toHaveBeenCalledOnce();
      expect(input.mock.calls[0][0]).toMatchObject({ prompt: text });
      expect(quick).toHaveBeenCalledOnce();
    } else {
      expect(warning).toHaveBeenCalledOnce();
      expect(warning.mock.calls[0][0]).toBe(text);
      expect(quick).toHaveBeenCalledOnce();
      expect(input).not.toHaveBeenCalled();
    }
    expect(provider.refreshModels).not.toHaveBeenCalled();
    expect(provider.storeRelayKey).not.toHaveBeenCalled();
  });

  it('runs the test and token-comparison menu entries against their own provider methods', async () => {
    configurationFixture([WORK_PROFILE]);
    const quick = vi.spyOn(vscode.window, 'showQuickPick');
    const provider = providerFixture();
    const handler = registerAll(provider).get('weavenet-copilot.manageConnections')!;

    quick.mockResolvedValueOnce({ command: 'test' } as never).mockImplementation(async items => (await items)[0] as never);
    await handler();
    expect(provider.testConnection).toHaveBeenCalledOnce();
    expect(provider.compareInputTokenCount).not.toHaveBeenCalled();

    provider.testConnection.mockClear();
    quick.mockReset();
    quick.mockResolvedValueOnce({ command: 'tokens' } as never).mockImplementation(async items => (await items)[0] as never);
    await handler();
    expect(provider.getTokenCountingModels).toHaveBeenCalled();
    expect(provider.testConnection).not.toHaveBeenCalled();
  });
  it('runs the metadata and vision menu entries against their own services', async () => {
    configurationFixture([WORK_PROFILE], { metadataRefreshHours: 2 });
    const refresh = vi.spyOn(openrouterFallback, 'scheduleOpenRouterRefresh').mockReturnValue(undefined);
    const quick = vi.spyOn(vscode.window, 'showQuickPick')
      .mockResolvedValueOnce({ command: 'metadata' } as never)
      .mockResolvedValueOnce({ command: 'vision' } as never)
      .mockResolvedValue(undefined);
    const provider = providerFixture({ getVisionProxyCandidates: vi.fn().mockResolvedValue([]) });
    const handler = registerAll(provider).get('weavenet-copilot.manageConnections')!;

    await handler();
    expect(refresh).toHaveBeenCalledExactlyOnceWith(2 * 3_600_000, true);

    await handler();
    expect(refresh).toHaveBeenCalledOnce();
    expect(quick).toHaveBeenCalledTimes(2);
  });
  it('offers every management action exactly once', async () => {
    configurationFixture([WORK_PROFILE]);
    const pick = vi.spyOn(vscode.window, 'showQuickPick').mockResolvedValue(undefined);

    await registerAll(providerFixture()).get('weavenet-copilot.manageConnections')!();

    const commands = (pick.mock.calls[0][0] as unknown as { command: string }[]).map(item => item.command);
    expect(commands).toEqual(['add', 'refresh', 'refreshOne', 'setKey', 'clearKey', 'edit', 'copy', 'test', 'tokens', 'cacheStats', 'cacheDashboard', 'delete', 'clearAll', 'metadata', 'vision']);
    expect(new Set(commands).size).toBe(commands.length);
  });
});

describe('initial connection prompt', () => {
  function context(prompted = false) {
    const store = new Map<string, unknown>(prompted ? [['weavenet-copilot.addConnectionPrompted', true]] : []);
    return {
      store,
      globalState: {
        get: <T>(key: string) => store.get(key) as T | undefined,
        update: vi.fn(async (key: string, value: unknown) => { store.set(key, value); }),
      },
    };
  }

  it('asks once when there are no connections and starts the add flow on request', async () => {
    configurationFixture([]);
    const ctx = context();
    const info = vi.spyOn(vscode.window, 'showInformationMessage').mockResolvedValue('Add Relay Connection' as never);
    const execute = vi.spyOn(vscode.commands, 'executeCommand').mockResolvedValue(undefined);

    await showInitialConnectionPrompt(ctx as never);

    expect(info).toHaveBeenCalledOnce();
    expect(ctx.store.get('weavenet-copilot.addConnectionPrompted')).toBe(true);
    expect(execute).toHaveBeenCalledExactlyOnceWith('weavenet-copilot.addConnection');
  });

  it('does not start the add flow when the notification is dismissed', async () => {
    configurationFixture([]);
    vi.spyOn(vscode.window, 'showInformationMessage').mockResolvedValue(undefined);
    const execute = vi.spyOn(vscode.commands, 'executeCommand').mockResolvedValue(undefined);

    await showInitialConnectionPrompt(context() as never);

    expect(execute).not.toHaveBeenCalled();
  });

  it('never asks again after the first prompt', async () => {
    configurationFixture([]);
    const info = vi.spyOn(vscode.window, 'showInformationMessage');

    await showInitialConnectionPrompt(context(true) as never);

    expect(info).not.toHaveBeenCalled();
  });

  it('does not ask when a connection already exists', async () => {
    configurationFixture([WORK_PROFILE]);
    const ctx = context();
    const info = vi.spyOn(vscode.window, 'showInformationMessage');

    await showInitialConnectionPrompt(ctx as never);

    expect(info).not.toHaveBeenCalled();
    expect(ctx.globalState.update).not.toHaveBeenCalled();
  });
});
