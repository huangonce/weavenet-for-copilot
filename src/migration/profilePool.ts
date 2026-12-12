import { createHmac, randomUUID } from 'node:crypto';
import * as vscode from 'vscode';
import { AuthManager } from '../auth/auth';
import { CONFIG_SECTION, MODEL_SNAPSHOT_KEY_PREFIX } from '../constants';
import { getConfig, isApiType, isValidProfileId, normalizeConnectionProfiles } from '../config/config';
import type { ApiType, ConnectionProfile } from '../config/config';
import { t } from '../l10n';
import { RelayClient } from '../relay/client';
import type { RoutedModel } from '../relay/types';
import { canonicalRelayHeaders, isReservedRelayHeader } from '../relay/headers';
import { isReasoningEffort } from '../relay/openaiCapabilities';
import { normalizeRelayBaseUrl } from '../relay/url';
import { MAX_SNAPSHOT_MODELS } from '../copilot/modelSnapshotStore';
import { catalogArtifactRevision } from '../copilot/catalogIdentity';
import { assignUniquePickerIds, toRoutedModel } from '../relay/models';
import { readLegacyCatalogSnapshot } from './catalogUpgrade';
import { stableJsonValue } from '../json';

interface LegacyCatalog {
  models: RoutedModel[];
  directory: RoutedModel[];
  verifyCurrent?: () => Promise<void>;
  preserve?: (profile: ConnectionProfile) => Promise<void>;
}
export interface ProfilePoolMigrationResult { readonly migrated: boolean; readonly profiles: ConnectionProfile[] }

interface ProfileChange {
  previous: Record<string, unknown>;
  written: Record<string, unknown>;
}

/** Re-read settings: the configuration object captured before an await can be stale. */
function globalValue<T>(key: string): T | undefined {
  return vscode.workspace.getConfiguration(CONFIG_SECTION).inspect<T>(key)?.globalValue;
}

function rollbackProfileChanges(previous: unknown[], written: unknown[], changes: Map<string, ProfileChange>): unknown[] | undefined {
  const current = globalValue<unknown[]>('profiles');
  if (!Array.isArray(current)) return undefined;
  if (JSON.stringify(current) === JSON.stringify(written)) return previous;
  // Keep concurrent insertions, removals, edits and reordering. The generated
  // UUID is also the identity for a migrated entry originally lacking an ID.
  let changed = false;
  const merged = current.map(value => {
    if (!record(value) || typeof value.id !== 'string') return value;
    const id = value.id.trim().toLowerCase();
    const change = changes.get(id);
    if (!change || JSON.stringify(change.written) !== JSON.stringify(value)) return value;
    changes.delete(id);
    changed = true;
    return change.previous;
  });
  return changed ? merged : undefined;
}

/** The only setting upgrade boundary that understands old route/variant declarations. */
export async function migrateProfilePoolConfiguration(context?: vscode.ExtensionContext): Promise<ProfilePoolMigrationResult> {
  const configuration = vscode.workspace.getConfiguration(CONFIG_SECTION);
  const previousProfiles = configuration.inspect<unknown[]>('profiles')?.globalValue ?? [];
  const previousActiveProfile = configuration.inspect<string>('activeProfile')?.globalValue ?? '';
  const previousStrategy = configuration.inspect<string>('openaiApiStrategy')?.globalValue;
  const previousIdentity = JSON.stringify(previousProfiles);
  const seenIds = new Set<string>();
  const changes = new Map<string, ProfileChange>();
  let upgraded: unknown[] = [];
  const catalogs = new Map<string, LegacyCatalog>();
  let migratedProtocols = false;
  let unresolvedAuto = false;
  for (const value of previousProfiles) {
    if (!record(value)) { upgraded.push(value); continue; }
    const entry = { ...value };
    // Unknown protocols and malformed profiles belong to the user. Migration
    // must not discard them or prevent other connections from activating.
    if (entry.apiType !== undefined && !isApiType(entry.apiType)) { upgraded.push(value); continue; }
    const oldId = typeof entry.id === 'string' ? entry.id.trim().toLowerCase() : '';
    const id = isValidProfileId(oldId) && !seenIds.has(oldId) ? oldId : randomUUID();
    if (!normalizeConnectionProfiles([{ ...entry, id, models: [] }]).length) { upgraded.push(value); continue; }
    if (id !== oldId) entry.id = id;
    seenIds.add(id);
    if (typeof entry.name === 'string' && entry.name.trim() === previousActiveProfile.trim()) {
      for (const key of ['includeModels', 'excludeModels', 'requestHeaders', 'models']) {
        const legacyValue = configuration.inspect<unknown>(key)?.globalValue;
        if (entry[key] === undefined && legacyValue !== undefined) entry[key] = legacyValue;
      }
    }
    const models: unknown[] = Array.isArray(entry.models) ? entry.models : [];
    if (!isApiType(entry.apiType)) {
      const strategy = previousStrategy === 'auto' || previousStrategy === 'responses' ? previousStrategy : 'chat';
      const catalog = context ? await legacyCatalog(context, { ...entry, id }, strategy) : { models: [], directory: [] };
      catalogs.set(id, catalog);
      entry.apiType = strategy === 'responses' ? 'responses' : 'chat-completions';
      if (entry.models === undefined || Array.isArray(entry.models)) {
        entry.models = models.map(model => !record(model) ? model : upgradeModel(model, entry.apiType as ApiType, strategy,
          catalog.models.find(item => item.upstreamId === (typeof model.id === 'string' ? model.id.trim() : model.id)
            && (model.route === 'claude') === (item.apiType === 'messages'))));
        const declaredIds = new Set(models.filter(record).map(model => typeof model.id === 'string' ? model.id.trim() : model.id));
        for (const model of catalog.models) {
          if (!declaredIds.has(model.upstreamId) && model.apiType !== entry.apiType) {
            (entry.models as unknown[]).push({ id: model.upstreamId, apiType: model.apiType });
          }
        }
      }
      unresolvedAuto ||= strategy === 'auto' && catalog.models.length === 0;
      migratedProtocols = true;
    } else {
      // Profiles may already have a modern default while individual declarations still use the old format.
      if (Array.isArray(entry.models)) entry.models = models.map(model => record(model) ? upgradeModel(model, entry.apiType as ApiType) : model);
    }
    if (JSON.stringify(entry) !== JSON.stringify(value)) changes.set(id, { previous: value, written: entry });
    upgraded.push(entry);
  }
  const active = previousActiveProfile.trim() ? upgraded.findIndex(profile => record(profile)
    && typeof profile.name === 'string' && profile.name.trim() === previousActiveProfile.trim()) : -1;
  if (active > 0) upgraded = [upgraded[active], ...upgraded.slice(0, active), ...upgraded.slice(active + 1)];
  const profiles = normalizeConnectionProfiles(upgraded);
  // Runtime normalization may omit invalid declarations and unknown fields. It
  // is not a migration and must never become the persisted source of truth.
  const profilesChanged = previousIdentity !== JSON.stringify(upgraded);
  const migrated = previousActiveProfile !== '' || previousStrategy !== undefined || profilesChanged;
  if (!migrated) return { migrated: false, profiles };
  for (const catalog of catalogs.values()) await catalog.verifyCurrent?.();
  if (JSON.stringify(globalValue<unknown[]>('profiles') ?? []) !== previousIdentity
    || (globalValue<string>('activeProfile') ?? '') !== previousActiveProfile
    || globalValue<string>('openaiApiStrategy') !== previousStrategy) {
    throw new Error(t('Connections changed while migration was preparing. Reload to retry.'));
  }
  const rollback: Array<() => Promise<void>> = [];
  const retireSetting = async (key: string, expected: string | undefined) => {
    if (expected === undefined) return;
    if (globalValue<string>(key) !== expected) throw new Error(t('Connections changed while migration was preparing. Reload to retry.'));
    await configuration.update(key, undefined, vscode.ConfigurationTarget.Global);
    rollback.push(async () => {
      if (globalValue(key) === undefined) await configuration.update(key, expected, vscode.ConfigurationTarget.Global);
    });
  };
  try {
    if (profilesChanged) {
      await configuration.update('profiles', upgraded, vscode.ConfigurationTarget.Global);
      rollback.push(async () => {
        const restored = rollbackProfileChanges(previousProfiles, upgraded, changes);
        if (restored) await configuration.update('profiles', restored, vscode.ConfigurationTarget.Global);
      });
    }
    if (previousActiveProfile) await retireSetting('activeProfile', previousActiveProfile);
    await retireSetting('openaiApiStrategy', previousStrategy);
    for (const profile of profiles) await catalogs.get(profile.id)?.preserve?.(profile);
  } catch (error) {
    for (const undo of rollback.reverse()) await undo().catch(() => undefined);
    throw error;
  }
  if (migratedProtocols) void vscode.window.showInformationMessage(unresolvedAuto
    ? t('WeaveNet uses explicit APIs. Uncached auto models use Chat; check mixed-protocol connections.')
    : t('WeaveNet retained known APIs and keys. Newly discovered models inherit the connection API.'), t('Manage Connections'))
    .then(action => { if (action === t('Manage Connections')) void vscode.commands.executeCommand('weavenet-copilot.manageConnections'); });
  return { migrated: true, profiles };
}

function upgradeModel(model: Record<string, unknown>, defaultApi: ApiType, strategy?: string, cached?: RoutedModel): Record<string, unknown> {
  if (typeof model.id !== 'string' || !model.id.trim()
    || model.apiType !== undefined && !isApiType(model.apiType)
    || model.route !== undefined && !['openai', 'chatgpt', 'claude'].includes(model.route as string)
    || model.openaiApi !== undefined && !['chat', 'responses'].includes(model.openaiApi as string)) return model;
  if (strategy === undefined && model.route === undefined && model.openaiApi === undefined) {
    const current = { ...model }; delete current.contextWindows; return current;
  }
  const apiType = isApiType(model.apiType) ? model.apiType : model.route === 'claude' ? 'messages'
    : strategy === 'chat' || model.openaiApi === 'chat' ? 'chat-completions'
    : strategy === 'responses' || model.openaiApi === 'responses' ? 'responses'
    : cached?.apiType === 'responses' ? 'responses'
    : model.route === 'openai' || model.route === 'chatgpt' ? 'chat-completions' : defaultApi;
  const result = { ...model, apiType };
  for (const key of ['route', 'openaiApi', 'contextWindows']) delete (result as Record<string, unknown>)[key];
  return result;
}

async function legacyCatalog(context: vscode.ExtensionContext, entry: Record<string, unknown>, strategy: string): Promise<LegacyCatalog> {
  const profile = { id: entry.id as string, name: entry.name as string, baseUrl: entry.baseUrl as string };
  const auth = new AuthManager(context.secrets);
  const apiKey = await auth.getApiKey(profile);
  const verifyCurrent = async () => { if (await auth.getApiKey(profile) !== apiKey) throw new Error(t('The Relay credentials changed during migration. Reload to retry.')); };
  if (!apiKey) return { models: [], directory: [], verifyCurrent };
  const pepper = await auth.getCatalogArtifactPepper();
  const patterns = (value: unknown) => Array.isArray(value) ? [...new Set(value.flatMap(item => {
    try { return typeof item === 'string' && item.trim() ? [new RegExp(item.trim()).source] : []; } catch { return []; }
  }))].sort() : [];
  const oldModels = legacyConfiguredModels(entry.models);
  const oldIdentity = stableJsonValue({ profileId: profile.id, baseUrl: normalizeRelayBaseUrl(entry.baseUrl as string) ?? entry.baseUrl,
    openaiApiStrategy: strategy, requestHeaders: legacyRequestHeaders(entry.requestHeaders),
    includeModels: patterns(entry.includeModels), excludeModels: patterns(entry.excludeModels), models: oldModels });
  const revision = createHmac('sha256', pepper).update('credential\0').update(apiKey).update('\0catalog\0').update(JSON.stringify(oldIdentity)).digest('hex');
  const snapshot = readLegacyCatalogSnapshot(context.globalState, profile.id, revision);
  let models: RoutedModel[];
  let directory: RoutedModel[];
  if (snapshot) { models = snapshot.models; directory = snapshot.directory; }
  else {
    const config = getConfig(normalizeConnectionProfiles([{ ...entry, models: [] }])[0]);
    const client = new RelayClient({ baseUrl: entry.baseUrl as string, apiKey, requestHeaders: config.requestHeaders,
      authScheme: 'bearer', requestTimeoutMs: config.requestTimeoutMs, streamIdleTimeoutMs: config.streamIdleTimeoutMs });
    const catalog = await client.listModels();
    directory = (catalog.data ?? []).map(model => toRoutedModel(model, model.id.toLowerCase().startsWith('claude-')
      ? 'messages' : strategy === 'responses' ? 'responses' : 'chat-completions'));
    models = directory;
  }
  return { models, directory, verifyCurrent, preserve: async newProfile => {
    const config = getConfig(newProfile);
    const revision = catalogArtifactRevision(config, apiKey, pepper);
    const converted = assignUniquePickerIds(directory.slice(0, MAX_SNAPSHOT_MODELS).map(model => {
      const declarations = config.models.filter(item => item.id === model.upstreamId);
      const sameApi = declarations.find(item => (item.apiType ?? config.apiType) === model.apiType);
      const apiType = sameApi?.apiType ?? declarations.at(-1)?.apiType ?? config.apiType;
      return { ...model, apiType, catalogSource: 'discovery' as const };
    }));
    // Keep the original verified record until a later successful directory refresh prunes it.
    await context.globalState.update(`${MODEL_SNAPSHOT_KEY_PREFIX}${newProfile.id}.${revision}`, {
      schemaVersion: 3, profileId: newProfile.id, catalogRevision: revision,
      savedAt: snapshot?.savedAt ?? Date.now(), directory: converted,
    });
  } };
}
// These rules reproduce the published v2 identity; runtime normalizers may evolve independently.
function legacyConfiguredModels(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) return [];
  return value.filter(record).flatMap(model => {
    const id = typeof model.id === 'string' ? model.id.trim() : '';
    if (!id || !['openai', 'chatgpt', 'claude'].includes(model.route as string)) return [];
    const windows = Array.isArray(model.contextWindows)
      ? [...new Set(model.contextWindows.map(legacyPositiveNumber).filter((item): item is number => item !== undefined))]
        .sort((left, right) => left - right)
      : [];
    return [{
      id, route: model.route,
      name: typeof model.name === 'string' && model.name.trim() ? model.name.trim() : undefined,
      openaiApi: model.openaiApi === 'chat' || model.openaiApi === 'responses' ? model.openaiApi : undefined,
      maxInputTokens: legacyPositiveNumber(model.maxInputTokens),
      maxOutputTokens: legacyPositiveNumber(model.maxOutputTokens),
      toolCalling: typeof model.toolCalling === 'boolean' ? model.toolCalling : undefined,
      imageInput: typeof model.imageInput === 'boolean' ? model.imageInput : undefined,
      thinking: typeof model.thinking === 'boolean' ? model.thinking : undefined,
      contextWindows: windows.length ? windows : undefined,
      openai: legacyOpenAICapabilities(model.openai),
    }];
  });
}

function legacyRequestHeaders(value: unknown): Array<readonly [string, string]> {
  const headers: Record<string, string> = {};
  if (record(value)) {
    for (const [name, entry] of Object.entries(value)) {
      const key = name.trim();
      if (key && typeof entry === 'string' && !isReservedRelayHeader(key)) headers[key] = entry;
    }
  }
  return canonicalRelayHeaders(headers);
}

function legacyPositiveNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

function legacyOpenAICapabilities(value: unknown): Record<string, unknown> | undefined {
  if (!record(value)) return undefined;
  const efforts = Array.isArray(value.reasoningEfforts) ? [...new Set(value.reasoningEfforts.filter(isReasoningEffort))] : [];
  const result: Record<string, unknown> = {
    tokenLimitField: ['max_tokens', 'max_completion_tokens', 'omit'].includes(value.tokenLimitField as string)
      ? value.tokenLimitField : undefined,
    reasoningEfforts: efforts.length ? efforts : undefined,
    defaultReasoningEffort: isReasoningEffort(value.defaultReasoningEffort)
      && (!efforts.length || efforts.includes(value.defaultReasoningEffort)) ? value.defaultReasoningEffort : undefined,
  };
  for (const key of ['contextWindow', 'promptCacheKey', 'store', 'strictTools', 'parallelToolCalls', 'replayReasoningContent',
    'assistantPhase', 'encryptedReasoning', 'reasoningSummary', 'developerRole', 'clientRequestId']) {
    if (typeof value[key] === 'boolean') result[key] = value[key];
  }
  return Object.values(result).some(item => item !== undefined) ? result : undefined;
}
function record(value: unknown): value is Record<string, unknown> { return !!value && typeof value === 'object' && !Array.isArray(value); }
