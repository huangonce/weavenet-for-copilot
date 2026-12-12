import { describe, expect, it } from 'vitest';
import { AuthManager, profileSecretKey } from '../../src/auth/auth';
import {
  CATALOG_ARTIFACT_PEPPER_SECRET,
  CHATGPT_API_KEY_SECRET,
  CLAUDE_API_KEY_SECRET,
  LEGACY_API_KEY_SECRET,
  OPENAI_API_KEY_SECRET,
  RELAY_API_KEY_SECRET,
} from '../../src/constants';

const work = { id: '11111111-1111-4111-8111-111111111111', name: 'Work relay', baseUrl: 'https://work.example.test/v1' };
const personal = { id: '22222222-2222-4222-8222-222222222222', name: 'Personal relay', baseUrl: 'https://personal.example.test/v1' };

class InMemorySecrets {
  readonly values = new Map<string, string>();

  async get(key: string): Promise<string | undefined> { return this.values.get(key); }
  async store(key: string, value: string): Promise<void> { this.values.set(key, value); }
  async delete(key: string): Promise<void> { this.values.delete(key); }
}

class FailingSecrets extends InMemorySecrets {
  failDeleteKey: string | undefined;
  failStoreKey: string | undefined;

  override async store(key: string, value: string): Promise<void> {
    if (key === this.failStoreKey) throw new Error('store failed');
    await super.store(key, value);
  }

  override async delete(key: string): Promise<void> {
    if (key === this.failDeleteKey) throw new Error('delete failed');
    await super.delete(key);
  }
}

function legacyProfileKey(name: string): string {
  return `${RELAY_API_KEY_SECRET}.profile.${encodeURIComponent(name)}`;
}

describe('Relay API key storage', () => {
  it.each([true, false])('rejects stale plaintext after a key clear and a restart, previously bound=%s', async bound => {
    const secrets = new InMemorySecrets();
    const auth = new AuthManager(secrets as never);
    if (bound) await auth.storeApiKey(work, 'old');
    await auth.clearProfileApiKey(work);
    await secrets.store(profileSecretKey(work.id), 'delayed-plaintext-write');
    const reopened = new AuthManager(secrets as never);
    const moved = { ...work, baseUrl: personal.baseUrl };
    await reopened.migrateProfileApiKeys([moved]);
    expect(await reopened.getApiKey(moved)).toBeUndefined();
    await reopened.storeApiKey(moved, 'new');
    expect(await reopened.getApiKey(moved)).toBe('new');
    await reopened.clearProfileApiKey(moved, 'deleteConnection');
    expect(secrets.values.size).toBe(0);
  });

  it('binds keys to the normalized endpoint, including its path, across restarts', async () => {
    const secrets = new InMemorySecrets();
    const other = { ...work, baseUrl: personal.baseUrl };
    await new AuthManager(secrets as never).storeApiKey(work, 'original');
    const auth = new AuthManager(secrets as never);
    await expect(auth.getApiKey({ ...work, name: 'Renamed', baseUrl: 'https://WORK.example.test:443/v1/' })).resolves.toBe('original');
    await expect(auth.getApiKey({ ...work, baseUrl: 'https://work.example.test/other' })).resolves.toBeUndefined();
    await auth.migrateProfileApiKeys([other]);
    await expect(auth.getApiKey(other)).resolves.toBeUndefined();
    await auth.storeApiKey(other, 'replacement');
    await expect(auth.getApiKey(work)).resolves.toBeUndefined();
    await expect(auth.getApiKey(other)).resolves.toBe('replacement');
  });

  it.each(['uuid', 'name'])('upgrades %s legacy keys once without rebinding them to future addresses', async kind => {
    const secrets = new InMemorySecrets();
    await secrets.store(kind === 'uuid' ? profileSecretKey(work.id) : legacyProfileKey(work.name), 'original');
    await new AuthManager(secrets as never).migrateProfileApiKeys([work]);
    const other = { ...work, baseUrl: personal.baseUrl };
    const next = new AuthManager(secrets as never);
    await next.migrateProfileApiKeys([other]);
    expect(await next.getApiKey(work)).toBe('original');
    expect(await next.getApiKey(other)).toBeUndefined();
  });

  it.each(['uuid', 'name', 'bound', 'new'])('refuses an older host overwriting a %s binding, including after restart', async kind => {
    const secrets = new InMemorySecrets();
    const slot = profileSecretKey(work.id);
    const auth = new AuthManager(secrets as never);
    if (kind === 'bound') {
      // Exact 0.9.8 envelope, before separate downgrade detection.
      await secrets.store(slot, 'weavenet-key:v1\n' + JSON.stringify({ baseUrl: work.baseUrl, key: 'original' }));
    } else if (kind === 'new') await auth.storeApiKey(work, 'original');
    else await secrets.store(kind === 'uuid' ? slot : legacyProfileKey(work.name), 'original');
    await auth.migrateProfileApiKeys([work]);
    expect(await auth.getApiKey(work)).toBe('original');

    await secrets.store(slot, 'stale-value-from-older-window');
    expect(await auth.getApiKey(work)).toBeUndefined();
    const other = { ...work, baseUrl: personal.baseUrl };
    const reopened = new AuthManager(secrets as never);
    await reopened.migrateProfileApiKeys([other]);
    expect(await reopened.getApiKey(other)).toBeUndefined();
    await reopened.storeApiKey(other, 'new-key');
    expect(await reopened.getApiKey(other)).toBe('new-key');
    expect(await reopened.getApiKey(work)).toBeUndefined();
  });

  it('keeps a concurrently replaced UUID credential when legacy migration fails', async () => {
    const slot = profileSecretKey(work.id);
    class ConcurrentSecrets extends InMemorySecrets {
      override async delete(key: string) {
        if (key === legacyProfileKey(work.name)) {
          await new AuthManager(this as never).storeApiKey(work, 'concurrent');
          throw new Error('legacy cleanup failed');
        }
        await super.delete(key);
      }
    }
    const secrets = new ConcurrentSecrets();
    await secrets.store(legacyProfileKey(work.name), 'legacy');
    await new AuthManager(secrets as never).migrateProfileApiKeys([work]);
    expect(secrets.values.has(slot)).toBe(true);
    expect(await new AuthManager(secrets as never).getApiKey(work)).toBe('concurrent');
  });

  it('does not replace a concurrent key update when rolling back a multi-profile deletion', async () => {
    class ConcurrentSecrets extends InMemorySecrets {
      override async delete(key: string) {
        if (key === profileSecretKey(personal.id)) {
          await new AuthManager(this as never).storeApiKey(work, 'replacement');
          throw new Error('clear failed');
        }
        await super.delete(key);
      }
    }
    const auth = new AuthManager(new ConcurrentSecrets() as never);
    await auth.storeApiKey(work, 'original');
    await auth.storeApiKey(personal, 'personal-key');
    await expect(auth.clearAllRelayApiKeys([work, personal])).rejects.toThrow('clear failed');
    expect(await auth.getApiKey(work)).toBe('replacement');
    expect(await auth.getApiKey(personal)).toBe('personal-key');
  });

  it('limits partial bulk deletion to confirmed profile keys', async () => {
    const secrets = new InMemorySecrets();
    const auth = new AuthManager(secrets as never);
    await auth.storeApiKey(work, 'one');
    await auth.storeApiKey(personal, 'two');
    await secrets.store(OPENAI_API_KEY_SECRET, 'legacy');
    await auth.clearAllRelayApiKeys([work], false);
    expect(await auth.getApiKey(work)).toBeUndefined();
    expect(await auth.getApiKey(personal)).toBe('two');
    expect(await secrets.get(OPENAI_API_KEY_SECRET)).toBe('legacy');
  });

  it('creates one installation-local catalog artifact pepper in SecretStorage', async () => {
    const secrets = new InMemorySecrets();
    const first = new AuthManager(secrets as never);

    const pepper = await first.getCatalogArtifactPepper();

    expect(pepper).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    expect(secrets.values.get(CATALOG_ARTIFACT_PEPPER_SECRET)).toBe(pepper);
    await expect(first.getCatalogArtifactPepper()).resolves.toBe(pepper);
    await expect(new AuthManager(secrets as never).getCatalogArtifactPepper()).resolves.toBe(pepper);
  });

  it('uses a stable process-local pepper when SecretStorage cannot persist it', async () => {
    const secrets = new FailingSecrets();
    secrets.failStoreKey = CATALOG_ARTIFACT_PEPPER_SECRET;
    const auth = new AuthManager(secrets as never);

    const pepper = await auth.getCatalogArtifactPepper();

    expect(pepper).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    expect(secrets.values.has(CATALOG_ARTIFACT_PEPPER_SECRET)).toBe(false);
    await expect(auth.getCatalogArtifactPepper()).resolves.toBe(pepper);
  });

  it('isolates API keys by stable profile UUID and prefers the UUID key', async () => {
    const secrets = new InMemorySecrets();
    const auth = new AuthManager(secrets as never);
    await secrets.store(profileSecretKey(work.id), 'uuid-key');
    await secrets.store(legacyProfileKey(work.name), 'legacy-key');

    await expect(auth.getApiKey(work)).resolves.toBe('uuid-key');
    await expect(auth.getApiKey(personal)).resolves.toBeUndefined();
  });

  it('ignores a leftover legacy name-addressed key', async () => {
    const secrets = new InMemorySecrets();
    const auth = new AuthManager(secrets as never);
    await secrets.store(legacyProfileKey(work.name), '  legacy-key  ');

    // A stale entry must never authenticate a connection that merely reuses the
    // name; only migration (or an explicit key entry) can supply a key.
    await expect(auth.getApiKey(work)).resolves.toBeUndefined();
    expect(secrets.values.get(legacyProfileKey(work.name))).toBe('  legacy-key  ');
  });

  it('migrates a legacy key by copying, verifying, and deleting the source', async () => {
    const secrets = new InMemorySecrets();
    const auth = new AuthManager(secrets as never);
    await secrets.store(legacyProfileKey(work.name), 'work-key');

    await auth.migrateProfileApiKeys([work]);

    expect(await auth.getApiKey(work)).toBe('work-key');
    expect(secrets.values.has(legacyProfileKey(work.name))).toBe(false);
  });

  it('does not overwrite an existing UUID key during migration and drops the legacy copy', async () => {
    const secrets = new InMemorySecrets();
    const auth = new AuthManager(secrets as never);
    await secrets.store(profileSecretKey(work.id), 'existing-key');
    await secrets.store(legacyProfileKey(work.name), 'legacy-key');

    await auth.migrateProfileApiKeys([work]);

    await expect(auth.getApiKey(work)).resolves.toBe('existing-key');
    expect(secrets.values.has(legacyProfileKey(work.name))).toBe(false);
  });

  it('leaves the legacy key in place but unusable when migration storage fails', async () => {
    const secrets = new FailingSecrets();
    const auth = new AuthManager(secrets as never);
    await secrets.store(legacyProfileKey(work.name), 'legacy-key');
    secrets.failStoreKey = profileSecretKey(work.id);

    await auth.migrateProfileApiKeys([work]);

    // The source is kept so a later activation can retry the migration, but the
    // runtime never falls back to it.
    await expect(auth.getApiKey(work)).resolves.toBeUndefined();
    expect(secrets.values.get(legacyProfileKey(work.name))).toBe('legacy-key');
    expect(secrets.values.has(profileSecretKey(work.id))).toBe(false);
  });

  it('rolls the migration back when the copied key cannot be verified', async () => {
    const secrets = new FailingSecrets();
    const auth = new AuthManager(secrets as never);
    await secrets.store(legacyProfileKey(work.name), 'legacy-key');
    secrets.failDeleteKey = legacyProfileKey(work.name);

    await auth.migrateProfileApiKeys([work]);

    await expect(auth.getApiKey(work)).resolves.toBeUndefined();
    expect(secrets.values.get(legacyProfileKey(work.name))).toBe('legacy-key');
    expect(secrets.values.has(profileSecretKey(work.id))).toBe(false);
  });

  it('deletes both UUID and legacy keys for one profile without touching others', async () => {
    const secrets = new InMemorySecrets();
    const auth = new AuthManager(secrets as never);
    await Promise.all([
      secrets.store(profileSecretKey(work.id), 'work-key'),
      secrets.store(legacyProfileKey(work.name), 'legacy-work-key'),
      secrets.store(profileSecretKey(personal.id), 'personal-key'),
    ]);

    await auth.clearProfileApiKey(work);

    await expect(auth.getApiKey(work)).resolves.toBeUndefined();
    await expect(auth.getApiKey(personal)).resolves.toBe('personal-key');
  });

  it('clears all current and legacy Relay keys transactionally', async () => {
    const secrets = new InMemorySecrets();
    const auth = new AuthManager(secrets as never);
    await Promise.all([
      secrets.store(profileSecretKey(work.id), 'work-key'),
      secrets.store(legacyProfileKey(work.name), 'legacy-work-key'),
      secrets.store(RELAY_API_KEY_SECRET, 'default-key'),
      secrets.store(OPENAI_API_KEY_SECRET, 'openai-key'),
      secrets.store(CHATGPT_API_KEY_SECRET, 'chatgpt-key'),
      secrets.store(CLAUDE_API_KEY_SECRET, 'claude-key'),
      secrets.store(LEGACY_API_KEY_SECRET, 'legacy-key'),
    ]);

    await auth.clearAllRelayApiKeys([work]);

    expect(secrets.values.size).toBe(0);
  });

  it('restores deleted key snapshots after a clear failure', async () => {
    const secrets = new FailingSecrets();
    const auth = new AuthManager(secrets as never);
    await secrets.store(profileSecretKey(work.id), 'work-key');
    await secrets.store(profileSecretKey(personal.id), 'personal-key');
    secrets.failDeleteKey = profileSecretKey(personal.id);

    await expect(auth.clearAllRelayApiKeys([work, personal])).rejects.toThrow('delete failed');
    await expect(auth.getApiKey(work)).resolves.toBe('work-key');
    await expect(auth.getApiKey(personal)).resolves.toBe('personal-key');
  });

});
