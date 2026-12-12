import { fetch as tauriFetch } from '@tauri-apps/plugin-http';
import { emit } from '@tauri-apps/api/event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as api from '../api';
import type { StoredSession } from '../api';
import type { SelfUser } from '../types';

const secure = vi.hoisted(() => ({
  secrets: new Map<string, string>(),
  readSecret: vi.fn(),
  writeSecret: vi.fn(),
  deleteSecret: vi.fn(),
}));

vi.mock('../secure-store', () => secure);
vi.mock('@tauri-apps/plugin-http', () => ({ fetch: vi.fn() }));
vi.mock('@tauri-apps/api/event', () => ({ emit: vi.fn() }));
vi.mock('../rate-limit', () => ({
  acquireSlot: vi.fn().mockResolvedValue(undefined),
  noteLimited: vi.fn(),
  noteServed: vi.fn(),
  releaseSlot: vi.fn(),
}));

const V3_KEY = 'newapi.accounts.v3';
const MANIFEST_KEY = '__newapi_secret_manifest_v1__';
const SITE = 'https://a.example';
const ACCOUNT_ID = `${SITE}|7`;

function makeUser(overrides: Partial<SelfUser> = {}): SelfUser {
  return {
    id: 7,
    username: 'alice',
    display_name: 'Alice',
    role: 1,
    status: 1,
    email: 'alice@example.com',
    group: 'default',
    quota: 0,
    used_quota: 0,
    request_count: 0,
    ...overrides,
  };
}

function makeSession(overrides: Partial<StoredSession> = {}): StoredSession {
  return {
    baseUrl: SITE,
    access_token: 'access-token',
    access_expires_at: 4_000_000_000,
    refresh_token: 'refresh-token',
    session_id: 'session-id',
    user: makeUser(),
    ...overrides,
  };
}

function secretOf(session: StoredSession): string {
  return JSON.stringify({
    access_token: session.access_token,
    refresh_token: session.refresh_token ?? '',
    session_id: session.session_id ?? '',
  });
}

function metadataOf(session: StoredSession, secretKey: string): Record<string, unknown> {
  return {
    baseUrl: session.baseUrl,
    access_expires_at: session.access_expires_at,
    secret_key: secretKey,
    user: session.user,
  };
}

function createStorage() {
  const values = new Map<string, string>();
  return {
    values,
    getItem: vi.fn((key: string) => values.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => {
      values.set(key, value);
    }),
    removeItem: vi.fn((key: string) => {
      values.delete(key);
    }),
  };
}

function createLockManager() {
  const tails = new Map<string, Promise<void>>();
  return {
    request: vi.fn(async <T,>(name: string, callback: () => Promise<T>): Promise<T> => {
      const previous = tails.get(name) ?? Promise.resolve();
      let release!: () => void;
      const tail = new Promise<void>((resolve) => {
        release = resolve;
      });
      tails.set(name, tail);
      await previous;
      try {
        return await callback();
      } finally {
        release();
        if (tails.get(name) === tail) tails.delete(name);
      }
    }),
  };
}

function seedV3(session: StoredSession, secretKey: string): void {
  storage.values.set(
    V3_KEY,
    JSON.stringify({
      version: 3,
      activeAccountId: ACCOUNT_ID,
      accounts: { [ACCOUNT_ID]: metadataOf(session, secretKey) },
    }),
  );
  secure.secrets.set(secretKey, secretOf(session));
}

function manifestKeys(): string[] {
  const raw = secure.secrets.get(MANIFEST_KEY);
  return raw ? (JSON.parse(raw) as string[]) : [];
}

let storage: ReturnType<typeof createStorage>;

beforeEach(() => {
  api.__resetSecureMigrationStateForTests();
  vi.clearAllMocks();
  storage = createStorage();
  secure.secrets.clear();
  secure.readSecret.mockReset().mockImplementation(async (key: string) => secure.secrets.get(key) ?? null);
  secure.writeSecret.mockReset().mockImplementation(async (key: string, value: string) => {
    secure.secrets.set(key, value);
  });
  secure.deleteSecret.mockReset().mockImplementation(async (key: string) => {
    secure.secrets.delete(key);
  });
  vi.mocked(tauriFetch).mockReset();
  vi.mocked(emit).mockReset().mockResolvedValue(undefined);
  vi.stubGlobal('localStorage', storage);
  vi.stubGlobal('navigator', { locks: createLockManager() });
  vi.stubGlobal('window', { setTimeout, clearTimeout, __TAURI_INTERNALS__: {} });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('desktop known-secret manifest recovery', () => {
  it('cleans all manifest keys when metadata and legacy records are absent', async () => {
    secure.secrets.set(MANIFEST_KEY, JSON.stringify(['orphan-generation']));
    secure.secrets.set('orphan-generation', 'orphan-secret');

    await expect(api.migrateLegacyAccountStore()).resolves.toEqual({
      secureWriteFailed: false,
      cleanupPending: false,
    });

    expect(secure.secrets.has('orphan-generation')).toBe(false);
    expect(manifestKeys()).toEqual([]);
  });

  it('preserves referenced keys and deletes only unreferenced manifest keys', async () => {
    const session = makeSession();
    seedV3(session, 'referenced-generation');
    secure.secrets.set(MANIFEST_KEY, JSON.stringify(['referenced-generation', 'orphan-generation']));
    secure.secrets.set('orphan-generation', 'orphan-secret');

    await expect(api.migrateLegacyAccountStore()).resolves.toEqual({
      secureWriteFailed: false,
      cleanupPending: false,
    });

    expect(secure.secrets.get('referenced-generation')).toBe(secretOf(session));
    expect(secure.secrets.has('orphan-generation')).toBe(false);
    expect(manifestKeys()).toEqual(['referenced-generation']);
  });

  it('fails closed and preserves manifest secrets when authoritative metadata is corrupt', async () => {
    storage.values.set(V3_KEY, '{invalid-json');
    secure.secrets.set(MANIFEST_KEY, JSON.stringify(['known-generation']));
    secure.secrets.set('known-generation', 'known-secret');
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(api.migrateLegacyAccountStore()).resolves.toEqual({
      secureWriteFailed: true,
      cleanupPending: false,
    });

    expect(storage.values.get(V3_KEY)).toBe('{invalid-json');
    expect(secure.secrets.get(MANIFEST_KEY)).toBe(JSON.stringify(['known-generation']));
    expect(secure.secrets.get('known-generation')).toBe('known-secret');
    expect(secure.deleteSecret).not.toHaveBeenCalled();
  });

  it.each([2, 3] as const)(
    'preserves outbox, manifest, and memory sessions after a later v%d batch write fails',
    async (version) => {
      const persisted = makeSession({ access_token: 'persisted-access' });
      if (version === 2) {
        storage.values.set(
          'newapi.accounts.v2',
          JSON.stringify({
            version: 2,
            activeAccountId: ACCOUNT_ID,
            accounts: { [ACCOUNT_ID]: persisted },
          }),
        );
        secure.secrets.set(ACCOUNT_ID, secretOf(persisted));
      } else {
        seedV3(persisted, ACCOUNT_ID);
      }
      secure.secrets.set(MANIFEST_KEY, JSON.stringify([ACCOUNT_ID]));
      storage.values.set('newapi.pending-secret-deletions.v1', JSON.stringify(['previous-generation']));
      secure.secrets.set('previous-generation', 'previous-secret');
      const first = makeSession({ access_token: 'first-memory-access' });
      const second = makeSession({
        baseUrl: 'https://b.example',
        access_token: 'second-memory-access',
        refresh_token: 'second-memory-refresh',
        session_id: 'second-memory-session',
        user: makeUser({ id: 9, username: 'bob' }),
      });
      const secondId = api.accountIdOf(second);
      secure.writeSecret
        .mockImplementationOnce(async (key: string, value: string) => {
          secure.secrets.set(key, value);
        })
        .mockRejectedValueOnce(new Error(`first ${version} secure write failed`))
        .mockImplementationOnce(async (key: string, value: string) => {
          secure.secrets.set(key, value);
        })
        .mockRejectedValueOnce(new Error(`second ${version} secure write failed`));
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);

      await expect(api.saveSession(first)).resolves.toEqual(first);
      await expect(api.saveSession(second)).resolves.toEqual(second);
      const pendingOutbox = JSON.parse(storage.values.get('newapi.pending-secret-deletions.v1')!) as string[];
      const pendingManifest = manifestKeys();
      expect(pendingOutbox).toEqual(expect.arrayContaining(['previous-generation']));
      expect(pendingManifest).toEqual(expect.arrayContaining([ACCOUNT_ID]));

      secure.writeSecret.mockReset().mockImplementation(async (key: string, value: string) => {
        if (value === secretOf(first)) {
          throw new Error('first memory retry failed');
        }
        secure.secrets.set(key, value);
      });
      secure.writeSecret.mockClear();
      secure.deleteSecret.mockClear();
      const deleteCount = secure.deleteSecret.mock.calls.length;

      await expect(api.migrateLegacyAccountStore()).resolves.toEqual({
        secureWriteFailed: true,
        cleanupPending: false,
      });

      expect(secure.writeSecret).toHaveBeenCalledWith(expect.any(String), secretOf(first));
      expect(
        secure.writeSecret.mock.calls.filter(
          ([, value]) => value === secretOf(first) || value === secretOf(second),
        ),
      ).toEqual([[expect.any(String), secretOf(first)]]);
      const outbox = JSON.parse(storage.values.get('newapi.pending-secret-deletions.v1')!) as string[];
      expect(outbox).toEqual(expect.arrayContaining(pendingOutbox));
      expect(manifestKeys()).toEqual(expect.arrayContaining(pendingManifest));
      expect(secure.deleteSecret).toHaveBeenCalledTimes(deleteCount);
      expect(api.loadSessionById(api.accountIdOf(first))).toEqual(first);
      expect(api.loadSessionById(secondId)).toEqual(second);
      expect(secure.secrets.get(ACCOUNT_ID)).toBe(secretOf(persisted));
      expect(secure.secrets.get('previous-generation')).toBe('previous-secret');
      if (version === 2) {
        expect(storage.values.has('newapi.accounts.v2')).toBe(true);
        expect(storage.values.has(V3_KEY)).toBe(true);
      } else {
        const accounts = JSON.parse(storage.values.get(V3_KEY)!).accounts;
        expect(accounts[ACCOUNT_ID].secret_key).toBe(ACCOUNT_ID);
        expect(accounts).not.toHaveProperty(secondId);
      }
    },
  );

  it('preserves outbox and manifest entries when a memory-session retry fails', async () => {
    const session = makeSession();
    secure.writeSecret
      .mockImplementationOnce(async (key: string, value: string) => {
        secure.secrets.set(key, value);
      })
      .mockRejectedValueOnce(new Error('initial secure write failed'));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(api.saveSession(session)).resolves.toEqual(session);
    const pendingOutbox = JSON.parse(storage.values.get('newapi.pending-secret-deletions.v1')!) as string[];
    const pendingManifest = manifestKeys();
    expect(pendingOutbox.length).toBeGreaterThan(0);
    expect(pendingManifest.length).toBeGreaterThan(0);

    secure.writeSecret
      .mockImplementationOnce(async (key: string, value: string) => {
        secure.secrets.set(key, value);
      })
      .mockRejectedValueOnce(new Error('retry secure write failed'));

    await expect(api.migrateLegacyAccountStore()).resolves.toEqual({
      secureWriteFailed: true,
      cleanupPending: false,
    });

    const outbox = JSON.parse(storage.values.get('newapi.pending-secret-deletions.v1')!) as string[];
    expect(outbox).toEqual(expect.arrayContaining(pendingOutbox));
    expect(manifestKeys()).toEqual(expect.arrayContaining(pendingManifest));
    expect(secure.deleteSecret).not.toHaveBeenCalled();
  });

  it('records a versioned key in the manifest before writing its secret', async () => {
    const writes: string[] = [];
    secure.writeSecret.mockImplementation(async (key: string, value: string) => {
      writes.push(key);
      secure.secrets.set(key, value);
    });

    await api.saveSession(makeSession());

    expect(writes.length).toBeGreaterThanOrEqual(2);
    expect(writes[0]).toBe(MANIFEST_KEY);
    expect(writes[1]).not.toBe(ACCOUNT_ID);
    expect(manifestKeys()).toContain(writes[1]);
  });

  it('removes a deleted generation from the manifest after secure deletion', async () => {
    const session = makeSession();
    seedV3(session, 'generation');
    secure.secrets.set(MANIFEST_KEY, JSON.stringify(['generation']));
    const events: string[] = [];
    secure.writeSecret.mockImplementation(async (key: string, value: string) => {
      events.push(`write:${key}`);
      secure.secrets.set(key, value);
    });
    secure.deleteSecret.mockImplementation(async (key: string) => {
      events.push(`delete:${key}`);
      secure.secrets.delete(key);
    });

    await expect(api.removeAccount(ACCOUNT_ID)).resolves.toBe(true);

    expect(events.indexOf('delete:generation')).toBeGreaterThanOrEqual(0);
    expect(events.indexOf(`write:${MANIFEST_KEY}`)).toBeGreaterThan(
      events.indexOf('delete:generation'),
    );
    expect(manifestKeys()).toEqual([]);
  });

  it('keeps the session in memory without writing a secret when the manifest cannot be updated', async () => {
    const session = makeSession();
    secure.writeSecret.mockRejectedValueOnce(new Error('manifest write failed'));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(api.saveSession(session)).resolves.toEqual(session);

    expect(api.loadSession()).toEqual(session);
    expect(secure.writeSecret).toHaveBeenCalledTimes(1);
    expect(secure.writeSecret).toHaveBeenCalledWith(MANIFEST_KEY, expect.any(String));
    expect([...secure.secrets.keys()]).toEqual([]);
  });
});
