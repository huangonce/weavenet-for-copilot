import * as vscode from 'vscode';
import type { ConfiguredModel, ConnectionProfile } from './config';
import { normalizeConnectionProfiles, readStoredProfiles } from './config';
import { CONFIG_SECTION } from '../constants';
import { t } from '../l10n';

let connectionMutation = Promise.resolve();

/**
 * Queues a connection mutation behind the previous one. A failed mutation never
 * blocks the next one: the queue always drains in order.
 */
export function queueConnectionMutation<T>(
  previous: Promise<void>,
  operation: () => Promise<T>,
): { result: Promise<T>; next: Promise<void> } {
  const result = previous.then(operation, operation);
  return { result, next: result.then(() => undefined, () => undefined) };
}

/**
 * Serializes connection config/secret mutations so concurrent commands cannot
 * interleave (e.g. two edits racing over the same profile).
 */
export function runConnectionMutation<T>(operation: () => Promise<T>): Promise<T> {
  const queued = queueConnectionMutation(connectionMutation, operation);
  connectionMutation = queued.next;
  return queued.result;
}

/** Commands operate on selectable profiles but write back the original settings records. */
export function readEditableProfiles() {
  const stored = readStoredProfiles();
  const sources = new Map<string, Record<string, unknown>>();
  const profiles = normalizeConnectionProfiles(stored, sources);
  return { stored, profiles, sources };
}

export function editStoredProfile(source: Record<string, unknown>, previous: ConnectionProfile, edited: ConnectionProfile): Record<string, unknown> {
  const result = { ...source };
  for (const key of ['name', 'baseUrl', 'apiType', 'includeModels', 'excludeModels'] as const) {
    if (JSON.stringify(previous[key]) === JSON.stringify(edited[key])) continue;
    if (edited[key] === undefined) delete result[key];
    else result[key] = edited[key];
  }
  if (JSON.stringify(previous.models) !== JSON.stringify(edited.models)) {
    result.models = mergeEditedModels(source.models, previous, edited.models ?? []);
  }
  return result;
}

/** Reserve unchanged declarations before matching edits. Opaque entries were
 * hidden from the editor, so an edit must never be interpreted as their removal. */
function mergeEditedModels(raw: unknown, profile: ConnectionProfile, models: ConfiguredModel[]): unknown[] {
  if (!Array.isArray(raw)) return models;
  const keyOf = (model: ConfiguredModel) => JSON.stringify([model.id, model.apiType]);
  const known = new Map<string, Array<{ original: object; visible: ConfiguredModel; signature: string }>>();
  const hidden = new Map<number, unknown>();
  for (const [index, original] of (raw as unknown[]).entries()) {
    const visible = normalizeConnectionProfiles([{ ...profile, models: [original] }])[0]?.models?.[0];
    if (!visible || !original || typeof original !== 'object') {
      hidden.set(index, original);
      continue;
    }
    const key = keyOf(visible);
    const entries = known.get(key) ?? [];
    entries.push({ original, visible, signature: JSON.stringify(visible) });
    known.set(key, entries);
  }
  // Deleting or moving an earlier duplicate must not transfer its opaque
  // metadata to a later one. Preserve occurrence order for identical matches.
  const exact = models.map(model => {
    const entries = known.get(keyOf(model));
    if (!entries) return undefined;
    const signature = JSON.stringify(model);
    const index = entries.findIndex(entry => entry.signature === signature);
    return index < 0 ? undefined : entries.splice(index, 1)[0];
  });
  const result: unknown[] = models.map((model, index) => {
    const entry = exact[index] ?? known.get(keyOf(model))?.shift();
    return entry ? patchVisibleFields(entry.original, entry.visible, model) : model;
  });
  for (const [index, value] of hidden) result.splice(index, 0, value);
  return result;
}

function patchVisibleFields(original: object, previous: object, edited: object): Record<string, unknown> {
  const result: Record<string, unknown> = { ...original };
  for (const key of new Set([...Object.keys(previous), ...Object.keys(edited)])) {
    const value = (edited as Record<string, unknown>)[key];
    const before: unknown = (previous as Record<string, unknown>)[key];
    if (JSON.stringify(before) === JSON.stringify(value)) continue;
    const stored = result[key];
    if (stored && typeof stored === 'object' && !Array.isArray(stored) && before && typeof before === 'object') {
      const nested = patchVisibleFields(stored, before, value && typeof value === 'object' ? value : {});
      if (Object.keys(nested).length) result[key] = nested;
      else delete result[key];
    } else if (value === undefined) delete result[key];
    else result[key] = value;
  }
  return result;
}

/** Persists the connection pool as the only workspace-independent mutable setting. */
export async function saveProfiles(profiles: readonly unknown[]): Promise<void> {
  const configuration = vscode.workspace.getConfiguration(CONFIG_SECTION);
  await configuration.update('profiles', profiles, vscode.ConfigurationTarget.Global);
}

/** Best-effort rollback of a failed mutation; a rollback failure is surfaced but never thrown. */
export async function restoreProfiles(previous: readonly unknown[], written: readonly unknown[]): Promise<void> {
  try {
    const current = readStoredProfiles();
    if (JSON.stringify(current) === JSON.stringify(written)) {
      await saveProfiles(previous);
      return;
    }
    // Secret storage is asynchronous. Undo our additions/removals without
    // overwriting settings saved by another window while it was pending.
    const added = new Set(written.filter(entry => !previous.includes(entry)).map(entry => JSON.stringify(entry)));
    const restored = current.filter(entry => !added.has(JSON.stringify(entry)));
    const currentIds = new Set(normalizeConnectionProfiles(restored).map(profile => profile.id));
    previous.forEach((entry, index) => {
      if (written.includes(entry)) return;
      const [removed] = normalizeConnectionProfiles([entry]);
      if (removed && !currentIds.has(removed.id)) restored.splice(index, 0, entry);
    });
    await saveProfiles(restored);
  } catch (error) {
    void vscode.window.showErrorMessage(t('WeaveNet could not restore the connection configuration: {0}', errorMessage(error)));
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'Unknown error.';
}
