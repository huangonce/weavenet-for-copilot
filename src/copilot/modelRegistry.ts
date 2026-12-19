import type * as vscode from 'vscode';
import type { ExtensionConfig } from '../config/config';
import { enrichModelsWithOpenRouter, scheduleOpenRouterRefresh } from '../metadata/openrouterFallback';
import { RelayClient } from '../relay/client';
import { assignUniquePickerIds, filterModels, fromConfiguredModel, toRoutedModel } from '../relay/models';
import { normalizeOpenAIRequestCapabilities } from '../relay/openaiCapabilities';
import { normalizeClaudeRequestCapabilities } from '../relay/claudeCapabilities';
import type { ApiType, ModelMetadataSources, RoutedModel } from '../relay/types';
import { formatLogError, type DebugLogger } from './requestDiagnostics';

export interface ModelLoadResult {
  readonly models: RoutedModel[];
  readonly directory: RoutedModel[];
  readonly directoryError?: unknown;
}

/** Offline restore and online refresh share exactly the same catalog assembly. */
export function assembleModelCatalog(config: ExtensionConfig, directory: readonly RoutedModel[]): RoutedModel[] {
  return projectCatalog(config, directory).models;
}

/** Discovery only reads /models and replaces the directory on success. */
export async function loadAllModels(
  config: ExtensionConfig,
  apiKey: string | undefined,
  debug: DebugLogger,
  previousDirectory: readonly RoutedModel[] = [],
  token?: vscode.CancellationToken,
): Promise<ModelLoadResult> {
  if (config.modelMetadataEnabled) void scheduleOpenRouterRefresh(config.metadataRefreshHours * 3_600_000);
  let directoryError: unknown;
  if (apiKey) {
    const client = RelayClient.fromConfig(config, apiKey);
    try {
      const response = await client.listModels(token);
      return projectCatalog(config, (response.data ?? []).map(model => toRoutedModel(model, config.apiType)));
    } catch (error) {
      if (token?.isCancellationRequested) throw error;
      directoryError = error;
      debug(config, `[models] directory unavailable; retaining the last catalog: ${formatLogError(error)}`);
    }
  }
  const models = assembleModelCatalog(config, previousDirectory);
  // The original failure is surfaced unchanged; callers compare it by identity.
  // eslint-disable-next-line @typescript-eslint/only-throw-error
  if (!models.length && directoryError) throw directoryError;
  return { models, directory: [...previousDirectory], ...(directoryError === undefined ? {} : { directoryError }) };
}

/** Keep the persisted directory free of configured overrides and public pricing. */
function projectCatalog(config: ExtensionConfig, source: readonly RoutedModel[]): ModelLoadResult {
  const declarations = Map.groupBy(config.models, model => model.id);
  const groups = Map.groupBy(source.filter(model => model.id === model.upstreamId), model => model.upstreamId);
  for (const id of declarations.keys()) if (!groups.has(id)) groups.set(id, []);
  const directory: RoutedModel[] = [];
  const models: RoutedModel[] = [];
  for (const [id, group] of groups) {
    // A malformed ID cannot be URI-encoded for VS Code and would break the entire picker.
    if (!id.isWellFormed()) continue;
    const entries = declarations.get(id);
    if (!entries && group.length === 1) {
      directory.push(group[0]);
      models.push(group[0]);
      continue;
    }
    const variants = new Map<ApiType, RoutedModel>();
    for (const model of group) {
      const existing = variants.get(model.apiType);
      variants.set(model.apiType, existing ? mergeRoutedModels(existing, model) : model);
    }
    if (!entries) {
      directory.push(...variants.values());
      models.push(...variants.values());
      continue;
    }
    const fallback = variants.get(config.apiType) ?? variants.values().next().value;
    const routes = new Map<ApiType, RoutedModel>();
    for (const entry of entries) {
      const override = fromConfiguredModel(entry, config.apiType);
      const { apiType } = override;
      let prior = routes.get(apiType);
      if (!prior && fallback) {
        // Older verified snapshots may have only one of the declared APIs.
        prior = variants.get(apiType) ?? mergeRoutedModels(fallback, toRoutedModel(fallback, apiType));
        directory.push(prior);
      }
      routes.set(apiType, prior ? mergeRoutedModels(prior, override) : override);
    }
    models.push(...routes.values());
  }
  const visible = filterModels(models, config);
  return { directory, models: assignUniquePickerIds(config.modelMetadataEnabled ? enrichModelsWithOpenRouter(visible) : visible) };
}

function mergeRoutedModels(existing: RoutedModel, override: RoutedModel): RoutedModel {
  const merged: RoutedModel = { ...existing, ...definedEntries(override) };
  if (existing.openai || override.openai) merged.openai = normalizeOpenAIRequestCapabilities({ ...existing.openai, ...definedEntries(override.openai ?? {}) });
  if (existing.claude || override.claude) merged.claude = normalizeClaudeRequestCapabilities({ ...existing.claude, ...definedEntries(override.claude ?? {}) });
  const sources: ModelMetadataSources = { ...existing.metadataSources };
  for (const key of ['contextWindow', 'maxInputTokens', 'maxOutputTokens', 'toolCalling', 'imageInput', 'thinking', 'referencePricing'] as const) {
    if (override[key] !== undefined) sources[key] = override.metadataSources?.[key];
  }
  merged.metadataSources = sources;
  return merged;
}

function definedEntries<T extends object>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as Partial<T>;
}
