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

// Old hosts can still overwrite the UUID slot with a bare key. Once this
// profile was bound, never infer a destination for an unbound replacement.
function bindingMarker(profileId: string): string {
  return `${RELAY_API_KEY_SECRET}.bound.v1.${profileId}`;
}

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
    if (await this.secrets.get(bindingMarker(profile.id)) !== undefined) return undefined;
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
    const value = encodeCredential(profile, apiKey);
    await this.secrets.store(bindingMarker(profile.id), '1');
    await this.secrets.store(profileSecretKey(profile.id), value);
  }

  async clearProfileApiKey(profile: AuthProfile, mode: 'clearKey' | 'deleteConnection' = 'clearKey'): Promise<void> {
    const keys = [profileSecretKey(profile.id), legacyProfileSecretKey(profile.name)];
    const marker = bindingMarker(profile.id);
    if (mode === 'deleteConnection') keys.push(marker);
    // A still-configured UUID may receive a delayed plaintext write from an
    // older host. Keep its downgrade guard even across a clear and restart.
    else if (await this.secrets.get(marker) === undefined) await this.secrets.store(marker, '1');
    await this.deleteSecretKeys(keys);
  }

  async clearAllRelayApiKeys(profiles: readonly AuthProfile[], includeGlobalLegacyKeys = true): Promise<void> {
    await this.deleteSecretKeys([
      ...profiles.flatMap(profile => [profileSecretKey(profile.id), legacyProfileSecretKey(profile.name), bindingMarker(profile.id)]),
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
    const marker = bindingMarker(profile.id);
    const [target, source, bound] = await Promise.all([this.secrets.get(targetKey), this.secrets.get(sourceKey), this.secrets.get(marker)]);
    if (bound !== undefined && !target?.startsWith(BOUND_KEY_PREFIX)) return;
    if (target !== undefined) {
      if (target.startsWith(BOUND_KEY_PREFIX)) {
        if (bound === undefined) await this.secrets.store(marker, '1');
      } else if (target.trim()
        && this.legacyEndpoints.get(profile.id) === normalizeRelayBaseUrl(profile.baseUrl)
        && await this.secrets.get(targetKey) === target) {
        await this.secrets.store(targetKey, encodeCredential(profile, target));
        await this.secrets.store(marker, '1');
      }
      // The id-keyed secret is already in place, so any leftover legacy entry is
      // dead weight that must not stay resolvable per name.
      if (source !== undefined) await Promise.resolve(this.secrets.delete(sourceKey)).catch(() => undefined);
      return;
    }
    if (!source?.trim()) return;
    const credential = encodeCredential(profile, source);
    if (await this.secrets.get(targetKey) !== undefined || await this.secrets.get(sourceKey) !== source) return;
    try {
      await this.secrets.store(targetKey, credential);
      if (await this.secrets.get(targetKey) !== credential) return;
      if (await this.secrets.get(sourceKey) === source) await this.secrets.delete(sourceKey);
    } catch {
      if (await this.secrets.get(targetKey) === credential) await this.secrets.delete(targetKey);
      if (await this.secrets.get(sourceKey) === undefined) await this.secrets.store(sourceKey, source);
      return;
    }
    await this.secrets.store(marker, '1');
  }

  private async deleteSecretKeys(keys: readonly string[]): Promise<void> {
    const deleted: { key: string; value: string }[] = [];
    try {
      for (const key of new Set(keys)) {
        const value = await this.secrets.get(key);
        if (value === undefined) continue;
        await this.secrets.delete(key);
        deleted.push({ key, value });
      }
    } catch (error) {
      for (const { key, value } of deleted.reverse()) {
        try {
          if (await this.secrets.get(key) === undefined) await this.secrets.store(key, value);
        } catch { /* Surface the original clear error. */ }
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

function newCatalogArtifactPepper(): string {
  return randomBytes(32).toString('base64url');
}

function isCatalogArtifactPepper(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/u.test(value);
}
