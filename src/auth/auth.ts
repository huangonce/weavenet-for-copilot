import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import {
  CATALOG_ARTIFACT_PEPPER_SECRET,
  CHATGPT_API_KEY_SECRET,
  CLAUDE_API_KEY_SECRET,
  LEGACY_API_KEY_SECRET,
  OPENAI_API_KEY_SECRET,
  RELAY_API_KEY_SECRET,
} from '../constants';
import type { ConnectionProfile } from '../config/config';
import { t } from '../l10n';
import { normalizeRelayBaseUrl } from '../relay/url';

type AuthProfile = Pick<ConnectionProfile, 'id' | 'name' | 'baseUrl'>;

// Store the endpoint and credential in one SecretStorage write. The newline
// also prevents older extension hosts from treating the envelope as an HTTP key.
const BOUND_KEY_PREFIX = 'weavenet-key:v1\n';

function encodeCredential(profile: AuthProfile, key: string): string {
  const baseUrl = normalizeRelayBaseUrl(profile.baseUrl);
  if (!baseUrl) throw new Error('Invalid Relay base URL.');
  return BOUND_KEY_PREFIX + JSON.stringify({ baseUrl, key: key.trim() });
}

export class AuthManager {
  private catalogArtifactPepperTask: Promise<string> | undefined;
  private readonly legacyEndpoints = new Map<string, string>();

  constructor(private readonly secrets: vscode.SecretStorage) {}

  /**
   * Reads only the id-keyed secret. The legacy name-keyed entry is consumed by
   * migration during activation and is deliberately never used as a runtime
   * fallback: a stale entry left behind (for example after a connection was
   * removed by editing settings directly) would otherwise silently
   * authenticate an unrelated connection that reuses the same name.
   */
  async getApiKey(profile: AuthProfile): Promise<string | undefined> {
    const value = await this.secrets.get(profileSecretKey(profile.id));
    const baseUrl = normalizeRelayBaseUrl(profile.baseUrl);
    if (!value || !baseUrl) return undefined;
    if (value.startsWith(BOUND_KEY_PREFIX)) {
      try {
        const credential = JSON.parse(value.slice(BOUND_KEY_PREFIX.length)) as { baseUrl?: unknown; key?: unknown };
        if (credential.baseUrl === baseUrl && typeof credential.key === 'string') return credential.key.trim() || undefined;
      } catch {
        // An incomplete record cannot safely be associated with a Relay.
      }
      return undefined;
    }
    // Old UUID keys can be read during catalog migration before the regular
    // activation migration has persisted their original destination.
    if (!this.legacyEndpoints.has(profile.id)) this.legacyEndpoints.set(profile.id, baseUrl);
    return this.legacyEndpoints.get(profile.id) === baseUrl ? value.trim() || undefined : undefined;
  }

  async hasApiKey(profile: AuthProfile): Promise<boolean> {
    return Boolean(await this.getApiKey(profile));
  }

  /**
   * Installation-local secret used to key persisted catalog identities. If
   * SecretStorage is temporarily unavailable, the process-local fallback is
   * still safe; it merely prevents restoration on the next activation.
   */
  getCatalogArtifactPepper(): Promise<string> {
    this.catalogArtifactPepperTask ??= this.loadOrCreateCatalogArtifactPepper();
    return this.catalogArtifactPepperTask;
  }

  async promptForApiKeyValue(profileName: string): Promise<string | undefined> {
    const relayLabel = `“${profileName}”`;
    const apiKey = await vscode.window.showInputBox({
      prompt: t('Enter the API key for {0}', relayLabel),
      placeHolder: 'sk-...',
      password: true,
      ignoreFocusOut: true,
      validateInput: (value) => (value.trim() ? undefined : t('API key is required')),
    });

    return apiKey?.trim() || undefined;
  }

  async storeApiKey(profile: AuthProfile, apiKey: string): Promise<void> {
    await this.secrets.store(profileSecretKey(profile.id), encodeCredential(profile, apiKey));
  }

  async clearProfileApiKey(profile: AuthProfile): Promise<void> {
    await this.deleteSecretKeys([profileSecretKey(profile.id), legacyProfileSecretKey(profile.name)]);
  }

  async clearAllRelayApiKeys(profiles: readonly AuthProfile[], includeGlobalLegacyKeys = true): Promise<void> {
    await this.deleteSecretKeys([
      ...profiles.flatMap((profile) => [profileSecretKey(profile.id), legacyProfileSecretKey(profile.name)]),
      ...(includeGlobalLegacyKeys ? [
        RELAY_API_KEY_SECRET,
        OPENAI_API_KEY_SECRET,
        LEGACY_API_KEY_SECRET,
        CHATGPT_API_KEY_SECRET,
        CLAUDE_API_KEY_SECRET,
      ] : []),
    ]);
  }

  async migrateProfileApiKeys(profiles: readonly AuthProfile[]): Promise<void> {
    for (const profile of profiles) {
      const endpoint = normalizeRelayBaseUrl(profile.baseUrl);
      if (endpoint && !this.legacyEndpoints.has(profile.id)) this.legacyEndpoints.set(profile.id, endpoint);
    }
    for (const profile of profiles) await this.migrateProfileApiKey(profile);
  }

  private async migrateProfileApiKey(profile: AuthProfile): Promise<void> {
    const targetKey = profileSecretKey(profile.id);
    const sourceKey = legacyProfileSecretKey(profile.name);
    const [target, source] = await Promise.all([this.secrets.get(targetKey), this.secrets.get(sourceKey)]);
    if (target !== undefined) {
      if (!target.startsWith(BOUND_KEY_PREFIX) && target.trim()
        && this.legacyEndpoints.get(profile.id) === normalizeRelayBaseUrl(profile.baseUrl)
        && await this.secrets.get(targetKey) === target) {
        await this.storeApiKey(profile, target);
      }
      // The id-keyed secret is already in place, so any leftover legacy entry is
      // dead weight that must not stay resolvable per name.
      if (source !== undefined) await Promise.resolve(this.secrets.delete(sourceKey)).catch(() => undefined);
      return;
    }
    if (!source?.trim()) return;
    const credential = encodeCredential(profile, source);
    try {
      await this.secrets.store(targetKey, credential);
      if (await this.secrets.get(targetKey) !== credential) throw new Error('Could not verify the migrated API key.');
      await this.secrets.delete(sourceKey);
    } catch {
      await restoreSecret(this.secrets, targetKey, target);
      // Keep the legacy source so a later activation can retry the migration;
      // the runtime itself never falls back to it.
      await restoreSecret(this.secrets, sourceKey, source);
    }
  }

  private async deleteSecretKeys(keys: readonly string[]): Promise<void> {
    const uniqueKeys = [...new Set(keys)];
    const existing = await Promise.all(uniqueKeys.map(async (key) => ({ key, value: await this.secrets.get(key) })));
    const snapshots = existing.filter((entry): entry is { key: string; value: string } => entry.value !== undefined);
    try {
      for (const key of uniqueKeys) {
        await this.secrets.delete(key);
      }
    } catch (error) {
      for (const { key, value } of snapshots) {
        await Promise.resolve(this.secrets.store(key, value)).catch(() => undefined);
      }
      throw error;
    }
  }

  private async loadOrCreateCatalogArtifactPepper(): Promise<string> {
    try {
      const existing = await this.secrets.get(CATALOG_ARTIFACT_PEPPER_SECRET);
      if (isCatalogArtifactPepper(existing)) return existing;
    } catch {
      return newCatalogArtifactPepper();
    }
    const generated = newCatalogArtifactPepper();
    try {
      await this.secrets.store(CATALOG_ARTIFACT_PEPPER_SECRET, generated);
    } catch {
      // Keep the generated value for this process. Persisted cache entries
      // will simply become unreadable after restart, never cross credentials.
    }
    return generated;
  }
}

export function profileSecretKey(profileId: string): string {
  return `${RELAY_API_KEY_SECRET}.profileId.${profileId}`;
}

function legacyProfileSecretKey(profileName: string): string {
  return `${RELAY_API_KEY_SECRET}.profile.${encodeURIComponent(profileName)}`;
}

async function restoreSecret(secrets: vscode.SecretStorage, key: string, value: string | undefined): Promise<void> {
  if (value === undefined) {
    await secrets.delete(key);
  } else {
    await secrets.store(key, value);
  }
}

function newCatalogArtifactPepper(): string {
  return randomBytes(32).toString('base64url');
}

function isCatalogArtifactPepper(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/u.test(value);
}
