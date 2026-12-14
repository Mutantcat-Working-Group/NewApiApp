import { emit } from '@tauri-apps/api/event';
import { fetch as tauriFetch } from '@tauri-apps/plugin-http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as api from '../api';
import type { StoredSession } from '../api';
import { SECURE_STORAGE_STATUS_EVENT } from '../secure-session-storage';
import type { SelfUser } from '../types';

const secure = vi.hoisted(() => ({
  secrets: new Map<string, string>(),
  readSecret: vi.fn(),
  writeSecret: vi.fn(),
  deleteSecret: vi.fn(),
}));

vi.mock('../secure-store', () => secure);
vi.mock('../secret-manifest', () => ({
  addKnownSecretKey: vi.fn(async () => undefined),
  removeKnownSecretKey: vi.fn(async () => undefined),
  reconcileKnownSecretKeys: vi.fn(async () => undefined),
}));
vi.mock('@tauri-apps/plugin-http', () => ({ fetch: vi.fn() }));
vi.mock('@tauri-apps/api/event', () => ({ emit: vi.fn(), listen: vi.fn() }));
vi.mock('../rate-limit', () => ({
  acquireSlot: vi.fn().mockResolvedValue(undefined),
  noteLimited: vi.fn(),
  noteServed: vi.fn(),
  releaseSlot: vi.fn(),
}));

const V2_KEY = 'newapi.accounts.v2';
const V3_KEY = 'newapi.accounts.v3';
const LEGACY_SESSION_KEY = 'newapi.session.v1';
const OUTBOX_KEY = 'newapi.pending-secret-deletions.v1';
const TOMBSTONES_KEY = 'newapi.account-tombstones.v1';
const PLAINTEXT_BLOCKED_KEY = 'newapi.plaintext-persistence-blocked.v1';
const MEMORY_SESSION_ACCOUNTS_KEY = 'newapi.memory-session-accounts.v1';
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
    access_expires_at: Math.floor(Date.now() / 1000) + 3600,
    refresh_token: 'refresh-token',
    session_id: 'session-id',
    user: makeUser(),
    ...overrides,
  };
}

const secretKeysByPayload = new Map<string, string>();

function metadataOf(session: StoredSession): StoredSession {
  const secretKey = session.secret_key ?? secretKeysByPayload.get(secretOf(session));
  return {
    ...session,
    ...(secretKey ? { secret_key: secretKey } : {}),
    access_token: '',
    refresh_token: '',
    session_id: '',
  };
}

function secretOf(session: StoredSession): string {
  return JSON.stringify({
    access_token: session.access_token,
    refresh_token: session.refresh_token ?? '',
    session_id: session.session_id ?? '',
  });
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
    request: vi.fn(async <T>(name: string, callback: () => Promise<T>): Promise<T> => {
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

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function createWindow() {
  const listeners = new Map<string, Set<(event: Event) => void>>();
  return {
    setTimeout,
    clearTimeout,
    __TAURI_INTERNALS__: {},
    addEventListener: vi.fn((type: string, listener: (event: Event) => void) => {
      const entries = listeners.get(type) ?? new Set();
      entries.add(listener);
      listeners.set(type, entries);
    }),
    removeEventListener: vi.fn((type: string, listener: (event: Event) => void) => {
      listeners.get(type)?.delete(listener);
    }),
    dispatchEvent: vi.fn((event: Event) => {
      for (const listener of listeners.get(event.type) ?? []) {
        listener(event);
      }
      return true;
    }),
  };
}

function dispatchStorageEvent(
  target: ReturnType<typeof createWindow>,
  key: string | null,
  newValue: string | null,
  oldValue: string | null,
): void {
  target.dispatchEvent({
    type: 'storage',
    key,
    newValue,
    oldValue,
    storageArea: storage,
  } as unknown as Event);
}

function seedV2Accounts(
  activeAccountId: string,
  accounts: Record<string, StoredSession>,
): string {
  const raw = JSON.stringify({
    version: 2,
    activeAccountId,
    accounts,
  });
  storage.values.set(V2_KEY, raw);
  return raw;
}

function seedV2(session: StoredSession): string {
  return seedV2Accounts(ACCOUNT_ID, { [ACCOUNT_ID]: session });
}

function seedV3(session: StoredSession): void {
  storage.values.set(
    V3_KEY,
    JSON.stringify({
      version: 3,
      activeAccountId: ACCOUNT_ID,
      accounts: { [ACCOUNT_ID]: metadataOf(session) },
    }),
  );
  secure.secrets.set(ACCOUNT_ID, secretOf(session));
}

function seedConflictingV3Duplicates() {
  const canonical = makeSession({
    access_token: 'canonical-access',
    refresh_token: 'canonical-refresh',
    session_id: 'canonical-session',
    secret_key: 'generation-a',
  });
  const active = makeSession({
    access_token: 'alias-access',
    refresh_token: 'alias-refresh',
    session_id: 'alias-session',
    secret_key: 'generation-b',
  });
  storage.values.set(
    V3_KEY,
    JSON.stringify({
      version: 3,
      activeAccountId: 'legacy-alias',
      accounts: {
        [ACCOUNT_ID]: metadataOf(canonical),
        'legacy-alias': metadataOf(active),
      },
    }),
  );
  secure.secrets.set('generation-a', secretOf(canonical));
  secure.secrets.set('generation-b', secretOf(active));
  return { canonical, active };
}

function readV3(): {
  version: number;
  activeAccountId: string | null;
  accounts: Record<string, StoredSession>;
} {
  const raw = storage.values.get(V3_KEY);
  if (!raw) throw new Error('v3 account store was not persisted');
  return JSON.parse(raw) as {
    version: number;
    activeAccountId: string | null;
    accounts: Record<string, StoredSession>;
  };
}

let storage: ReturnType<typeof createStorage>;

beforeEach(() => {
  api.__resetSecureMigrationStateForTests();
  storage = createStorage();
  secure.secrets.clear();
  secretKeysByPayload.clear();
  secure.readSecret.mockReset().mockImplementation(async (key: string) => secure.secrets.get(key) ?? null);
  secure.writeSecret.mockReset().mockImplementation(async (key: string, value: string) => {
    secure.secrets.set(key, value);
    secretKeysByPayload.set(value, key);
  });
  secure.deleteSecret.mockReset().mockImplementation(async (key: string) => {
    secure.secrets.delete(key);
  });
  vi.mocked(tauriFetch).mockReset();
  vi.mocked(emit).mockReset().mockResolvedValue(undefined);
  vi.stubGlobal('localStorage', storage);
  vi.stubGlobal('sessionStorage', storage);
  vi.stubGlobal('navigator', { locks: createLockManager() });
  vi.stubGlobal('window', { setTimeout, clearTimeout, __TAURI_INTERNALS__: {} });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('desktop secure session storage', () => {
  it('correlates account-change events with a stable per-window source', async () => {
    await api.notifyAccountsChanged();
    await api.notifyAccountsChanged({ ignoreSelf: true });

    const first = vi.mocked(emit).mock.calls[0];
    const second = vi.mocked(emit).mock.calls[1];
    expect(first[0]).toBe('accounts-changed');
    expect(second[0]).toBe('accounts-changed');
    expect(first[1]).toEqual({ source: expect.any(String), ignoreSelf: undefined });
    const firstEvent = first[1] as { source: string; ignoreSelf?: boolean };
    expect(firstEvent.source).not.toBe('');
    expect(second[1]).toEqual({ source: firstEvent.source, ignoreSelf: true });
  });

  it('uses the same event source after reloading the api module', async () => {
    await api.notifyAccountsChanged({ ignoreSelf: true });

    vi.resetModules();
    const reloadedApi = await import('../api');
    await reloadedApi.notifyAccountsChanged();

    expect(emit).toHaveBeenNthCalledWith(1, 'accounts-changed', {
      source: expect.any(String),
      ignoreSelf: true,
    });
    expect(emit).toHaveBeenNthCalledWith(2, 'accounts-changed', {
      source: (vi.mocked(emit).mock.calls[0][1] as { source: string }).source,
      ignoreSelf: undefined,
    });
  });

  it('migrates every v2 secret before saving token-free v3 metadata', async () => {
    const first = makeSession();
    const second = makeSession({
      baseUrl: 'https://b.example',
      access_token: 'second-access',
      refresh_token: 'second-refresh',
      session_id: 'second-session',
      user: makeUser({ id: 9, username: 'bob' }),
    });
    const secondId = api.accountIdOf(second);
    storage.values.set(
      V2_KEY,
      JSON.stringify({
        version: 2,
        activeAccountId: ACCOUNT_ID,
        accounts: { [ACCOUNT_ID]: first, [secondId]: second },
      }),
    );

    const migrate = api.migrateLegacyAccountStore;
    expect(migrate).toBeTypeOf('function');
    await expect(migrate()).resolves.toEqual({ secureWriteFailed: false, cleanupPending: false });

    expect(secure.writeSecret.mock.calls).toEqual([
      [expect.any(String), secretOf(first)],
      [expect.any(String), secretOf(second)],
    ]);
    expect(secure.writeSecret.mock.calls[0][0]).not.toBe(ACCOUNT_ID);
    expect(secure.writeSecret.mock.calls[1][0]).not.toBe(secondId);
    expect(secure.writeSecret.mock.calls[0][0]).not.toBe(secure.writeSecret.mock.calls[1][0]);
    expect(storage.values.has(V2_KEY)).toBe(false);
    expect(readV3()).toEqual({
      version: 3,
      activeAccountId: ACCOUNT_ID,
      accounts: {
        [ACCOUNT_ID]: metadataOf(first),
        [secondId]: metadataOf(second),
      },
    });
    expect(emit).toHaveBeenCalledWith('accounts-changed', {
      source: expect.any(String),
      ignoreSelf: undefined,
    });
  });

  it('preserves v2 unchanged and creates no v3 when a secure write fails', async () => {
    const session = makeSession();
    const original = seedV2(session);
    secure.writeSecret.mockRejectedValueOnce(new Error('keychain unavailable'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const migrate = api.migrateLegacyAccountStore;
    await expect(migrate()).resolves.toEqual({ secureWriteFailed: true, cleanupPending: false });

    expect(storage.values.get(V2_KEY)).toBe(original);
    expect(storage.values.has(V3_KEY)).toBe(false);
    expect(emit).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalled();
  });

  it('rejects active-account changes after a failed secure migration without rewriting v2', async () => {
    const active = makeSession();
    const target = makeSession({
      baseUrl: 'https://b.example',
      access_token: 'second-access',
      refresh_token: 'second-refresh',
      session_id: 'second-session',
      user: makeUser({ id: 9, username: 'bob' }),
    });
    const targetId = api.accountIdOf(target);
    const original = seedV2Accounts(ACCOUNT_ID, {
      [ACCOUNT_ID]: active,
      [targetId]: target,
    });
    secure.writeSecret
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('keychain unavailable'));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const migrate = api.migrateLegacyAccountStore;
    await expect(migrate()).resolves.toEqual({ secureWriteFailed: true, cleanupPending: false });

    const activation = api.setActiveAccount(targetId);
    await expect(activation).rejects.toBeInstanceOf(api.SessionNetworkError);
    await expect(activation).rejects.toThrow(/plaintext account storage/i);

    expect(storage.values.get(V2_KEY)).toBe(original);
    expect(storage.values.has(V3_KEY)).toBe(false);
    expect(
      storage.setItem.mock.calls.every(
        ([key]) => key === OUTBOX_KEY || key === PLAINTEXT_BLOCKED_KEY,
      ),
    ).toBe(true);
  });

  it('blocks an activation queued behind a failing migration before rewriting v2', async () => {
    const active = makeSession();
    const target = makeSession({
      baseUrl: 'https://b.example',
      access_token: 'second-access',
      refresh_token: 'second-refresh',
      session_id: 'second-session',
      user: makeUser({ id: 9, username: 'bob' }),
    });
    const targetId = api.accountIdOf(target);
    const original = seedV2Accounts(ACCOUNT_ID, {
      [ACCOUNT_ID]: active,
      [targetId]: target,
    });
    const writeStarted = deferred<void>();
    const failWrite = deferred<void>();
    secure.writeSecret
      .mockResolvedValueOnce(undefined)
      .mockImplementationOnce(() => {
        writeStarted.resolve();
        return failWrite.promise;
      });
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const migration = api.migrateLegacyAccountStore();
    await writeStarted.promise;
    const activation = api.setActiveAccount(targetId);
    const activationError = activation.then(
      () => null,
      (error: unknown) => error,
    );
    expect(navigator.locks.request).toHaveBeenCalledTimes(2);

    failWrite.reject(new Error('keychain unavailable'));

    await expect(migration).resolves.toEqual({ secureWriteFailed: true, cleanupPending: false });
    expect(await activationError).toBeInstanceOf(api.SessionNetworkError);
    expect(await activationError).toHaveProperty('message', expect.stringMatching(/plaintext account storage/i));
    expect(storage.values.get(V2_KEY)).toBe(original);
    expect(storage.values.has(V3_KEY)).toBe(false);
    expect(
      storage.setItem.mock.calls.every(
        ([key]) => key === OUTBOX_KEY || key === PLAINTEXT_BLOCKED_KEY,
      ),
    ).toBe(true);
  });

  it('shares the plaintext mutation block with a second WebView module realm', async () => {
    const active = makeSession();
    const target = makeSession({
      baseUrl: 'https://b.example',
      access_token: 'second-access',
      refresh_token: 'second-refresh',
      session_id: 'second-session',
      user: makeUser({ id: 9, username: 'bob' }),
    });
    const targetId = api.accountIdOf(target);
    const original = seedV2Accounts(ACCOUNT_ID, {
      [ACCOUNT_ID]: active,
      [targetId]: target,
    });
    secure.writeSecret.mockRejectedValueOnce(new Error('keychain unavailable'));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(api.migrateLegacyAccountStore()).resolves.toEqual({
      secureWriteFailed: true,
      cleanupPending: false,
    });
    expect(storage.values.get(PLAINTEXT_BLOCKED_KEY)).toBe('1');

    vi.resetModules();
    const secondRealm = await import('../api');

    await expect(secondRealm.setActiveAccount(targetId)).rejects.toThrow(/plaintext account storage/i);
    expect(storage.values.get(V2_KEY)).toBe(original);
    expect(storage.values.has(V3_KEY)).toBe(false);
  });

  it('scrubs every matching v2 entry after a failed secure migration and preserves unrelated values', async () => {
    const active = makeSession();
    const other = makeSession({
      baseUrl: 'https://b.example',
      access_token: 'second-access',
      user: makeUser({ id: 9, username: 'bob' }),
    });
    const otherId = api.accountIdOf(other);
    const otherLiteral = JSON.stringify(other);
    const original = `{
  "version": 2,
  "activeAccountId": ${JSON.stringify(ACCOUNT_ID)},
  "accounts": {
    ${JSON.stringify(ACCOUNT_ID)}: ${JSON.stringify(active)},
    "legacy-alias": ${JSON.stringify(active)},
    ${JSON.stringify(otherId)}: ${otherLiteral}
  },
  "unrelated": { "keep": true }
}`;
    storage.values.set(V2_KEY, original);
    storage.values.set(LEGACY_SESSION_KEY, JSON.stringify(active));
    secure.writeSecret
      .mockImplementationOnce(async (key: string, value: string) => {
        secure.secrets.set(key, value);
      })
      .mockRejectedValueOnce(new Error('keychain unavailable'));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const migrate = api.migrateLegacyAccountStore;
    await expect(migrate()).resolves.toEqual({ secureWriteFailed: true, cleanupPending: false });
    const migratedKey = secure.writeSecret.mock.calls[0][0];
    expect(migratedKey).not.toBe(ACCOUNT_ID);
    expect(secure.secrets.get(migratedKey)).toBe(secretOf(active));
    secure.secrets.set(ACCOUNT_ID, secretOf(active));
    storage.setItem.mockClear();

    await expect(api.removeAccount(ACCOUNT_ID)).resolves.toBe(true);

    expect(storage.setItem.mock.calls[0][0]).toBe(TOMBSTONES_KEY);
    expect(JSON.parse(storage.values.get(TOMBSTONES_KEY) ?? 'null')).toEqual({ [ACCOUNT_ID]: [null] });
    const scrubbed = storage.values.get(V2_KEY) ?? '';
    expect(scrubbed).not.toContain(active.access_token);
    expect(JSON.parse(scrubbed)).toEqual({
      version: 2,
      activeAccountId: null,
      accounts: { [otherId]: other },
      unrelated: { keep: true },
    });
    expect(storage.values.has(LEGACY_SESSION_KEY)).toBe(false);
    expect(secure.deleteSecret).toHaveBeenCalledWith(ACCOUNT_ID);
    expect(secure.deleteSecret).toHaveBeenCalledWith(migratedKey);
    expect(secure.secrets.has(ACCOUNT_ID)).toBe(false);
    expect(secure.secrets.has(migratedKey)).toBe(false);
    expect(storage.values.has(OUTBOX_KEY)).toBe(false);
    expect(storage.values.has(V3_KEY)).toBe(false);
    expect(api.listAccounts()).toEqual([other]);
    expect(api.loadSession()).toBeNull();
    expect(api.loadSessionById(ACCOUNT_ID)).toBeNull();
    expect(emit).toHaveBeenCalledWith('accounts-changed', {
      source: expect.any(String),
      ignoreSelf: undefined,
    });

    vi.resetModules();
    const reloadedApi = await import('../api');
    expect(reloadedApi.listAccounts()).toEqual([other]);
    expect(reloadedApi.loadSession()).toBeNull();
    expect(reloadedApi.loadSessionById(ACCOUNT_ID)).toBeNull();
    expect(storage.values.get(V2_KEY)).toBe(scrubbed);
  });

  it('preserves an unrelated legacy single-session record during blocked v2 scrubbing', async () => {
    const active = makeSession();
    const other = makeSession({
      baseUrl: 'https://b.example',
      access_token: 'other-access',
      user: makeUser({ id: 9, username: 'bob' }),
    });
    const otherId = api.accountIdOf(other);
    seedV2Accounts(ACCOUNT_ID, { [ACCOUNT_ID]: active, [otherId]: other });
    const legacyRaw = JSON.stringify(other);
    storage.values.set(LEGACY_SESSION_KEY, legacyRaw);
    secure.writeSecret.mockRejectedValueOnce(new Error('keychain unavailable'));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await api.migrateLegacyAccountStore();

    await expect(api.removeAccount(ACCOUNT_ID)).resolves.toBe(true);

    expect(storage.values.get(LEGACY_SESSION_KEY)).toBe(legacyRaw);
    expect(JSON.parse(storage.values.get(V2_KEY) ?? 'null').accounts).toEqual({
      [otherId]: other,
    });
  });

  it('retries tombstoned account cleanup and only succeeds after secure erasure', async () => {
    const session = makeSession();
    seedV2(session);
    secure.writeSecret.mockRejectedValueOnce(new Error('keychain unavailable'));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await api.migrateLegacyAccountStore();
    secure.secrets.set(ACCOUNT_ID, secretOf(session));
    secure.deleteSecret.mockImplementation(async (key: string) => {
      if (key === ACCOUNT_ID) throw new Error('delete failed');
      secure.secrets.delete(key);
    });
    const target = createWindow();
    vi.stubGlobal('window', target);
    const statuses: Array<{ secureWriteFailed: boolean; cleanupPending: boolean; memorySessionActive?: boolean }> = [];
    const unsubscribe = api.subscribeSecureStorageStatus((status) => statuses.push(status));

    await expect(api.removeAccount(ACCOUNT_ID)).rejects.toThrow(/cleanup|secret/i);
    await expect(api.removeAccount(ACCOUNT_ID)).rejects.toThrow(/cleanup|secret/i);
    unsubscribe();

    expect(JSON.parse(storage.values.get(TOMBSTONES_KEY) ?? 'null')).toEqual({ [ACCOUNT_ID]: [null] });
    expect(JSON.parse(storage.values.get(V2_KEY) ?? 'null').accounts).toEqual({});
    expect(secure.secrets.has(ACCOUNT_ID)).toBe(true);
    expect(JSON.parse(storage.values.get(OUTBOX_KEY) ?? 'null')).toContain(ACCOUNT_ID);
    expect(api.getSecureStorageStatus().cleanupPending).toBe(true);
    expect(statuses[statuses.length - 1]?.cleanupPending).toBe(true);
    expect(api.secureStorageWarningText(api.getSecureStorageStatus())).not.toBeNull();

    secure.deleteSecret.mockImplementation(async (key: string) => {
      secure.secrets.delete(key);
    });
    await expect(api.removeAccount(ACCOUNT_ID)).resolves.toBe(true);

    expect(JSON.parse(storage.values.get(TOMBSTONES_KEY) ?? 'null')).toEqual({ [ACCOUNT_ID]: [null] });
    expect(secure.secrets.has(ACCOUNT_ID)).toBe(false);
    expect(storage.values.has(OUTBOX_KEY)).toBe(false);
    expect(api.getSecureStorageStatus().cleanupPending).toBe(false);
    expect(api.listAccounts()).toEqual([]);
    expect(api.loadSession()).toBeNull();
    expect(api.loadSessionById(ACCOUNT_ID)).toBeNull();
  });

  it('retries tombstoned plaintext scrubbing until the rewrite persists', async () => {
    const session = makeSession();
    const original = seedV2(session);
    secure.writeSecret.mockRejectedValueOnce(new Error('keychain unavailable'));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await api.migrateLegacyAccountStore();
    const setItem = storage.setItem.getMockImplementation()!;
    storage.setItem.mockImplementation((key: string, value: string) => {
      if (key === V2_KEY) throw new Error('plaintext write failed');
      setItem(key, value);
    });

    await expect(api.removeAccount(ACCOUNT_ID)).rejects.toThrow(/cleanup.*plaintext/i);
    await expect(api.removeAccount(ACCOUNT_ID)).rejects.toThrow(/cleanup.*plaintext/i);

    expect(JSON.parse(storage.values.get(TOMBSTONES_KEY) ?? 'null')).toEqual({ [ACCOUNT_ID]: [null] });
    expect(storage.values.get(V2_KEY)).toBe(original);
    expect(secure.deleteSecret).toHaveBeenCalledWith(ACCOUNT_ID);
    expect(api.getSecureStorageStatus().cleanupPending).toBe(true);
    expect(api.secureStorageWarningText(api.getSecureStorageStatus())).not.toBeNull();

    storage.setItem.mockImplementation(setItem);
    await expect(api.removeAccount(ACCOUNT_ID)).resolves.toBe(true);

    expect(JSON.parse(storage.values.get(TOMBSTONES_KEY) ?? 'null')).toEqual({ [ACCOUNT_ID]: [null] });
    expect(JSON.parse(storage.values.get(V2_KEY) ?? 'null').accounts).toEqual({});
    expect(storage.values.get(V2_KEY)).not.toBe(original);
    expect(storage.values.has(OUTBOX_KEY)).toBe(false);
    expect(api.getSecureStorageStatus().cleanupPending).toBe(false);
    expect(api.listAccounts()).toEqual([]);
    expect(api.loadSession()).toBeNull();
  });

  it('allows logout to scrub a v2 account after a failed secure migration', async () => {
    const session = makeSession();
    seedV2(session);
    secure.writeSecret.mockRejectedValueOnce(new Error('keychain unavailable'));
    vi.mocked(tauriFetch).mockRejectedValueOnce(new Error('offline'));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(api.migrateLegacyAccountStore()).resolves.toEqual({
      secureWriteFailed: true,
      cleanupPending: false,
    });
    await expect(new api.NewApiClient(SITE, ACCOUNT_ID).logout()).resolves.toBeUndefined();

    expect(JSON.parse(storage.values.get(TOMBSTONES_KEY) ?? 'null')).toEqual({ [ACCOUNT_ID]: [null] });
    expect(JSON.parse(storage.values.get(V2_KEY) ?? 'null').accounts).toEqual({});
    expect(storage.values.get(V2_KEY)).not.toContain(session.access_token);
    expect(storage.values.has(V3_KEY)).toBe(false);
    expect(api.listAccounts()).toEqual([]);
    expect(api.loadSession()).toBeNull();
  });

  it('surfaces tombstone persistence failures without hiding the account', async () => {
    const session = makeSession();
    const original = seedV2(session);
    secure.writeSecret.mockRejectedValueOnce(new Error('keychain unavailable'));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await api.migrateLegacyAccountStore();
    storage.setItem.mockImplementation((key: string, value: string) => {
      if (key === TOMBSTONES_KEY) {
        throw new Error('tombstone storage unavailable');
      }
      storage.values.set(key, value);
    });

    await expect(api.removeAccount(ACCOUNT_ID)).rejects.toThrow(/tombstone/i);

    expect(storage.values.get(V2_KEY)).toBe(original);
    expect(storage.values.has(TOMBSTONES_KEY)).toBe(false);
    expect(api.listAccounts()).toEqual([session]);
    expect(emit).not.toHaveBeenCalled();
  });

  it('keeps the memory session when tombstone persistence fails', async () => {
    const persisted = makeSession({
      access_token: 'persisted-access',
      secret_key: 'persisted-generation',
    });
    storage.values.set(
      V3_KEY,
      JSON.stringify({
        version: 3,
        activeAccountId: ACCOUNT_ID,
        accounts: { [ACCOUNT_ID]: metadataOf(persisted) },
      }),
    );
    secure.secrets.set('persisted-generation', secretOf(persisted));
    const memory = makeSession({
      access_token: 'memory-access',
      refresh_token: 'memory-refresh',
      session_id: 'memory-session',
    });
    secure.writeSecret.mockRejectedValueOnce(new Error('keychain unavailable'));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await expect(api.saveSession(memory)).resolves.toEqual(memory);
    const original = storage.values.get(V3_KEY);
    storage.setItem.mockImplementation((key: string, value: string) => {
      if (key === TOMBSTONES_KEY) throw new Error('tombstone storage unavailable');
      storage.values.set(key, value);
    });

    await expect(api.removeAccount(ACCOUNT_ID)).rejects.toThrow(/tombstone/i);

    expect(storage.values.get(V3_KEY)).toBe(original);
    expect(storage.values.has(TOMBSTONES_KEY)).toBe(false);
    expect(api.listAccounts()).toEqual([memory]);
    expect(api.loadSession()).toEqual(memory);
    expect(api.loadSessionById(ACCOUNT_ID)).toEqual(memory);
  });

  it('keeps a committed fresh login visible when post-commit tombstone clearance fails', async () => {
    const session = makeSession();
    seedV2(session);
    secure.writeSecret.mockRejectedValueOnce(new Error('keychain unavailable'));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await api.migrateLegacyAccountStore();
    await api.removeAccount(ACCOUNT_ID);

    const login = makeSession({
      access_token: 'fresh-login-token',
      refresh_token: 'fresh-refresh-token',
      session_id: 'fresh-session-id',
    });
    const persist = storage.setItem.getMockImplementation()!;
    storage.setItem.mockImplementation((key: string, value: string) => {
      if (key === TOMBSTONES_KEY) throw new Error('tombstone clearance failed');
      persist(key, value);
    });

    await expect(api.saveSession(login)).rejects.toThrow(/tombstone/i);

    const committed = readV3().accounts[ACCOUNT_ID];
    const generation = committed.secret_key!;
    expect(committed).toEqual(metadataOf(login));
    expect(JSON.parse(storage.values.get(TOMBSTONES_KEY) ?? 'null')).toEqual({ [ACCOUNT_ID]: [null] });
    expect(secure.secrets.get(generation)).toBe(secretOf(login));
    expect(JSON.parse(storage.values.get(OUTBOX_KEY) ?? 'null')).toContain(generation);

    vi.resetModules();
    const restarted = await import('../api');
    restarted.__resetSecureMigrationStateForTests();
    storage.setItem.mockImplementation(persist);
    await restarted.migrateLegacyAccountStore();

    expect(restarted.listAccounts()).toEqual([metadataOf(login)]);
    expect(restarted.loadSession()).toEqual(metadataOf(login));
    expect(restarted.loadSessionById(ACCOUNT_ID)).toEqual(metadataOf(login));
    expect(secure.secrets.has(generation)).toBe(true);
    expect(storage.values.has(OUTBOX_KEY)).toBe(false);
  });

  it('hides a v3 account when its tombstone stores the same generation', async () => {
    const session = makeSession();
    seedV3(session);
    const persist = storage.setItem.getMockImplementation()!;
    storage.setItem.mockImplementation((key: string, value: string) => {
      if (key === V3_KEY) throw new Error('metadata write failed');
      persist(key, value);
    });

    await expect(api.removeAccount(ACCOUNT_ID)).rejects.toThrow('metadata write failed');

    expect(JSON.parse(storage.values.get(TOMBSTONES_KEY) ?? 'null')).toEqual({
      [ACCOUNT_ID]: [ACCOUNT_ID],
    });
    expect(api.listAccounts()).toEqual([]);
    expect(api.loadSession()).toBeNull();
    expect(api.loadSessionById(ACCOUNT_ID)).toBeNull();
    expect(secure.secrets.has(ACCOUNT_ID)).toBe(true);
  });

  it('strips a tombstoned incoming generation before a fresh login', async () => {
    storage.values.set(TOMBSTONES_KEY, JSON.stringify({ [ACCOUNT_ID]: ['retired-generation'] }));
    const login = makeSession({
      access_token: 'fresh-login-token',
      refresh_token: 'fresh-refresh-token',
      session_id: 'fresh-session-id',
      secret_key: 'retired-generation',
    });

    const saved = await api.saveSession(login);

    expect(saved?.secret_key).toBeUndefined();
    expect(readV3().accounts[ACCOUNT_ID].secret_key).not.toBe('retired-generation');
    expect(JSON.parse(storage.values.get(TOMBSTONES_KEY) ?? 'null')).toEqual({});
  });

  it('tombstones persisted and memory generations when removal metadata cannot be written', async () => {
    const persisted = makeSession({
      access_token: 'persisted-access',
      refresh_token: 'persisted-refresh',
      session_id: 'persisted-session',
      secret_key: 'persisted-generation',
    });
    storage.values.set(
      V3_KEY,
      JSON.stringify({
        version: 3,
        activeAccountId: ACCOUNT_ID,
        accounts: { [ACCOUNT_ID]: metadataOf(persisted) },
      }),
    );
    secure.secrets.set('persisted-generation', secretOf(persisted));
    const memory = makeSession({
      access_token: 'memory-access',
      refresh_token: 'memory-refresh',
      session_id: 'memory-session',
    });
    secure.writeSecret.mockRejectedValueOnce(new Error('keychain unavailable'));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(api.saveSession(memory)).resolves.toEqual(memory);
    const memoryGeneration = JSON.parse(
      storage.values.get(MEMORY_SESSION_ACCOUNTS_KEY) ?? 'null',
    )[ACCOUNT_ID] as string;
    const persist = storage.setItem.getMockImplementation()!;
    storage.setItem.mockImplementation((key, value) => {
      if (key === V3_KEY) throw new Error('metadata write failed');
      persist(key, value);
    });

    await expect(api.removeAccount(ACCOUNT_ID)).rejects.toThrow('metadata write failed');

    const tombstones = JSON.parse(storage.values.get(TOMBSTONES_KEY) ?? 'null') as Record<
      string,
      Array<string | null>
    >;
    expect(tombstones[ACCOUNT_ID]).toEqual(
      expect.arrayContaining(['persisted-generation', memoryGeneration]),
    );
    expect(tombstones[ACCOUNT_ID]).toHaveLength(2);
    expect(JSON.parse(storage.values.get(OUTBOX_KEY) ?? 'null')).toEqual(
      expect.arrayContaining(['persisted-generation', memoryGeneration]),
    );
    expect(readV3().accounts[ACCOUNT_ID].secret_key).toBe('persisted-generation');
    expect(api.listAccounts()).toEqual([]);
    expect(api.loadSession()).toBeNull();
    expect(api.loadSessionById(ACCOUNT_ID)).toBeNull();

    vi.resetModules();
    const restarted = await import('../api');
    restarted.__resetSecureMigrationStateForTests();

    expect(restarted.listAccounts()).toEqual([]);
    expect(restarted.loadSession()).toBeNull();
    expect(restarted.loadSessionById(ACCOUNT_ID)).toBeNull();
  });

  it('keeps a fresh login visible after failed removal and tombstone clearance', async () => {
    const persisted = makeSession({
      access_token: 'persisted-access',
      refresh_token: 'persisted-refresh',
      session_id: 'persisted-session',
      secret_key: 'persisted-generation',
    });
    storage.values.set(
      V3_KEY,
      JSON.stringify({
        version: 3,
        activeAccountId: ACCOUNT_ID,
        accounts: { [ACCOUNT_ID]: metadataOf(persisted) },
      }),
    );
    secure.secrets.set('persisted-generation', secretOf(persisted));
    const memory = makeSession({
      access_token: 'memory-access',
      refresh_token: 'memory-refresh',
      session_id: 'memory-session',
    });
    secure.writeSecret.mockRejectedValueOnce(new Error('keychain unavailable'));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await expect(api.saveSession(memory)).resolves.toEqual(memory);
    const memoryGeneration = JSON.parse(
      storage.values.get(MEMORY_SESSION_ACCOUNTS_KEY) ?? 'null',
    )[ACCOUNT_ID] as string;
    const persist = storage.setItem.getMockImplementation()!;
    storage.setItem.mockImplementation((key, value) => {
      if (key === V3_KEY) throw new Error('metadata write failed');
      persist(key, value);
    });

    await expect(api.removeAccount(ACCOUNT_ID)).rejects.toThrow('metadata write failed');
    const tombstones = JSON.parse(storage.values.get(TOMBSTONES_KEY) ?? 'null') as Record<
      string,
      string[]
    >;
    expect(tombstones[ACCOUNT_ID]).toEqual(
      expect.arrayContaining(['persisted-generation', memoryGeneration]),
    );

    storage.setItem.mockImplementation(persist);
    const login = makeSession({
      access_token: 'fresh-login-token',
      refresh_token: 'fresh-refresh-token',
      session_id: 'fresh-session-id',
      secret_key: memoryGeneration,
    });
    storage.setItem.mockImplementation((key, value) => {
      if (key === TOMBSTONES_KEY) throw new Error('tombstone clearance failed');
      persist(key, value);
    });

    await expect(api.saveSession(login)).rejects.toThrow(/tombstone/i);

    const committed = readV3().accounts[ACCOUNT_ID];
    const generation = committed.secret_key!;
    expect(generation).not.toBe(memoryGeneration);
    expect(generation).not.toBe('persisted-generation');
    expect(tombstones[ACCOUNT_ID]).not.toContain(generation);
    expect(committed).toEqual({ ...metadataOf(login), secret_key: generation });
    expect(secure.secrets.get(generation)).toBe(secretOf(login));

    vi.resetModules();
    const restarted = await import('../api');
    restarted.__resetSecureMigrationStateForTests();
    storage.setItem.mockImplementation(persist);
    await restarted.migrateLegacyAccountStore();

    const expected = { ...metadataOf(login), secret_key: generation };
    expect(restarted.listAccounts()).toEqual([expected]);
    expect(restarted.loadSession()).toEqual(expected);
    expect(restarted.loadSessionById(ACCOUNT_ID)).toEqual(expected);
    expect(secure.secrets.has(generation)).toBe(true);
    expect(storage.values.has(OUTBOX_KEY)).toBe(false);
  });

  it('tombstones every conflicting duplicate when removal metadata cannot be written', async () => {
    const { active } = seedConflictingV3Duplicates();
    const persist = storage.setItem.getMockImplementation()!;
    let tombstonesAtCommit: Record<string, Array<string | null>> | undefined;
    let outboxAtCommit: string[] = [];
    storage.setItem.mockImplementation((key, value) => {
      if (key === V3_KEY) {
        tombstonesAtCommit = JSON.parse(storage.values.get(TOMBSTONES_KEY) ?? 'null') as Record<
          string,
          Array<string | null>
        >;
        outboxAtCommit = JSON.parse(storage.values.get(OUTBOX_KEY) ?? 'null') as string[];
        throw new Error('metadata write failed');
      }
      persist(key, value);
    });

    await expect(api.removeAccount(ACCOUNT_ID, active)).rejects.toThrow('metadata write failed');

    expect(tombstonesAtCommit?.[ACCOUNT_ID]).toEqual(
      expect.arrayContaining(['generation-a', 'generation-b']),
    );
    expect(tombstonesAtCommit?.[ACCOUNT_ID]).toHaveLength(2);
    expect(outboxAtCommit).toEqual(expect.arrayContaining(['generation-a', 'generation-b']));
    expect(Object.keys(readV3().accounts)).toEqual([ACCOUNT_ID, 'legacy-alias']);

    vi.resetModules();
    const restarted = await import('../api');
    restarted.__resetSecureMigrationStateForTests();

    expect(restarted.listAccounts()).toEqual([]);
    expect(restarted.loadSession()).toBeNull();
    expect(restarted.loadSessionById(ACCOUNT_ID)).toBeNull();
  });

  it('keeps legacy bare-id tombstone arrays compatible', () => {
    const session = makeSession();
    seedV3(session);
    storage.values.set(TOMBSTONES_KEY, JSON.stringify([ACCOUNT_ID]));

    expect(api.listAccounts()).toEqual([metadataOf(session)]);
    expect(api.loadSessionById(ACCOUNT_ID)).toEqual(metadataOf(session));

    storage.values.delete(V3_KEY);
    seedV2(session);

    expect(api.listAccounts()).toEqual([]);
    expect(api.loadSession()).toBeNull();
  });

  it.each([
    { name: 'legacy bare generation', tombstone: 'old-generation' },
    { name: 'generation array', tombstone: ['old-generation'] },
  ])('keeps a newer v3 generation visible and protected from a stale $name tombstone', async ({ tombstone }) => {
    const previous = makeSession({
      access_token: 'old-access-token',
      secret_key: 'old-generation',
    });
    const current = makeSession({
      access_token: 'new-access-token',
      secret_key: 'new-generation',
    });
    storage.values.set(
      V3_KEY,
      JSON.stringify({
        version: 3,
        activeAccountId: ACCOUNT_ID,
        accounts: { [ACCOUNT_ID]: metadataOf(current) },
      }),
    );
    secure.secrets.set('old-generation', secretOf(previous));
    secure.secrets.set('new-generation', secretOf(current));
    storage.values.set(TOMBSTONES_KEY, JSON.stringify({ [ACCOUNT_ID]: tombstone }));
    storage.values.set(OUTBOX_KEY, JSON.stringify(['old-generation', 'new-generation']));

    await api.migrateLegacyAccountStore();

    expect(api.listAccounts()).toEqual([metadataOf(current)]);
    expect(api.loadSession()).toEqual(metadataOf(current));
    expect(api.loadSessionById(ACCOUNT_ID)).toEqual(metadataOf(current));
    expect(secure.secrets.has('old-generation')).toBe(false);
    expect(secure.secrets.has('new-generation')).toBe(true);
    expect(storage.values.has(OUTBOX_KEY)).toBe(false);
  });

  it('protects non-tombstoned duplicate generations while flushing listed ones', async () => {
    const { active } = seedConflictingV3Duplicates();
    storage.values.set(TOMBSTONES_KEY, JSON.stringify({ [ACCOUNT_ID]: ['generation-a'] }));
    storage.values.set(OUTBOX_KEY, JSON.stringify(['generation-a', 'generation-b']));

    await api.migrateLegacyAccountStore();

    expect(api.listAccounts()).toEqual([metadataOf(active)]);
    expect(secure.secrets.has('generation-a')).toBe(false);
    expect(secure.secrets.has('generation-b')).toBe(true);
    expect(storage.values.has(OUTBOX_KEY)).toBe(false);
  });

  it('clears an account tombstone after an explicit fresh login', async () => {
    const session = makeSession();
    const original = seedV2(session);
    secure.writeSecret.mockRejectedValueOnce(new Error('keychain unavailable'));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await api.migrateLegacyAccountStore();
    await api.removeAccount(ACCOUNT_ID);
    expect(JSON.parse(storage.values.get(TOMBSTONES_KEY) ?? 'null')).toEqual({ [ACCOUNT_ID]: [null] });

    const login = makeSession({
      access_token: 'fresh-login-token',
      refresh_token: 'fresh-refresh-token',
      session_id: 'fresh-session-id',
    });
    await expect(api.saveSession(login)).resolves.toEqual(login);

    expect(JSON.parse(storage.values.get(TOMBSTONES_KEY) ?? 'null')).toEqual({});
    expect(storage.values.has(V2_KEY)).toBe(false);
    expect(readV3().accounts[ACCOUNT_ID]).toEqual(metadataOf(login));
    const secretKey = readV3().accounts[ACCOUNT_ID].secret_key!;
    expect(secure.secrets.get(secretKey)).toBe(secretOf(login));
    expect(api.loadSessionById(ACCOUNT_ID)).toEqual(metadataOf(login));
    expect(storage.values.get(V2_KEY)).not.toBe(original);
  });

  it('keeps the tombstone after failed re-login fallback and hides plaintext after restart', async () => {
    const session = makeSession({ access_token: 'old-access-token' });
    const original = seedV2(session);
    secure.writeSecret.mockRejectedValueOnce(new Error('keychain unavailable'));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await api.migrateLegacyAccountStore();
    await api.removeAccount(ACCOUNT_ID);

    const login = makeSession({
      access_token: 'fresh-login-token',
      refresh_token: 'fresh-refresh-token',
      session_id: 'fresh-session-id',
    });
    secure.writeSecret.mockRejectedValueOnce(new Error('keychain unavailable'));

    await expect(api.saveSession(login)).resolves.toEqual(login);

    expect(JSON.parse(storage.values.get(TOMBSTONES_KEY) ?? 'null')).toEqual({ [ACCOUNT_ID]: [null] });
    expect(api.loadSession()).toEqual(login);
    expect(api.loadSessionById(ACCOUNT_ID)).toEqual(login);
    expect(api.listAccounts()).toEqual([login]);
    expect(storage.values.get(V2_KEY)).not.toBe(original);
    expect(JSON.parse(storage.values.get(V2_KEY) ?? 'null').accounts).toEqual({});
    expect(storage.values.has(V3_KEY)).toBe(false);

    vi.resetModules();
    const restarted = await import('../api');
    restarted.__resetSecureMigrationStateForTests();

    expect(restarted.loadSession()).toBeNull();
    expect(restarted.loadSessionById(ACCOUNT_ID)).toBeNull();
    expect(restarted.listAccounts()).toEqual([]);
    expect(storage.values.get(V2_KEY)).not.toBe(original);
    expect(JSON.parse(storage.values.get(V2_KEY) ?? 'null').accounts).toEqual({});
    expect(JSON.parse(storage.values.get(TOMBSTONES_KEY) ?? 'null')).toEqual({ [ACCOUNT_ID]: [null] });

    await expect(restarted.saveSession(login)).resolves.toEqual(login);

    expect(JSON.parse(storage.values.get(TOMBSTONES_KEY) ?? 'null')).toEqual({});
    expect(storage.values.has(V2_KEY)).toBe(false);
    expect(readV3().accounts[ACCOUNT_ID]).toEqual(metadataOf(login));
    expect(restarted.loadSessionById(ACCOUNT_ID)).toEqual(metadataOf(login));
  });

  it('treats an absent account as removed while plaintext migration is blocked', async () => {
    seedV2(makeSession());
    secure.writeSecret.mockRejectedValueOnce(new Error('keychain unavailable'));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await api.migrateLegacyAccountStore();

    await expect(api.removeAccount('missing-account')).resolves.toBe(true);
    expect(secure.deleteSecret).not.toHaveBeenCalled();
  });

  it('does not normalize plaintext v2 after a failed secure migration', async () => {
    const session = makeSession();
    const legacyId = `${SITE}|alice`;
    const original = JSON.stringify({
      version: 2,
      activeAccountId: legacyId,
      accounts: { [legacyId]: session },
    });
    storage.values.set(V2_KEY, original);
    secure.writeSecret.mockImplementationOnce(async () => {
      throw new Error('keychain unavailable');
    });
    const locks = createLockManager();
    vi.stubGlobal('navigator', { locks });
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const migrate = api.migrateLegacyAccountStore;
    await expect(migrate()).resolves.toEqual({ secureWriteFailed: true, cleanupPending: false });
    expect(api.loadSession()).toEqual(session);
    await Promise.allSettled(locks.request.mock.results.map((result) => result.value));

    expect(storage.values.get(V2_KEY)).toBe(original);
    expect(storage.values.has(V3_KEY)).toBe(false);
  });

  it('does not persist a legacy session to v2 after a failed secure migration', async () => {
    const session = makeSession({ access_token: 'legacy-access' });
    const original = JSON.stringify(session);
    storage.values.set(LEGACY_SESSION_KEY, original);
    const locks = createLockManager();
    vi.stubGlobal('navigator', { locks });
    secure.writeSecret.mockRejectedValueOnce(new Error('keychain unavailable'));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const migrate = api.migrateLegacyAccountStore;
    await expect(migrate()).resolves.toEqual({ secureWriteFailed: true, cleanupPending: false });
    expect(api.loadSession()).toEqual(session);
    await Promise.allSettled(locks.request.mock.results.map((result) => result.value));

    expect(storage.values.has(V2_KEY)).toBe(false);
    expect(storage.values.get(LEGACY_SESSION_KEY)).toBe(original);
    expect(storage.values.has(V3_KEY)).toBe(false);
  });

  it('allows plaintext key normalization after a later successful secure migration', async () => {
    const session = makeSession();
    const legacyId = `${SITE}|alice`;
    const original = JSON.stringify({
      version: 2,
      activeAccountId: legacyId,
      accounts: { [legacyId]: session },
    });
    storage.values.set(V2_KEY, original);
    secure.writeSecret.mockImplementationOnce(async () => {
      throw new Error('keychain unavailable');
    });
    const locks = createLockManager();
    vi.stubGlobal('navigator', { locks });
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const migrate = api.migrateLegacyAccountStore;
    await expect(migrate()).resolves.toEqual({ secureWriteFailed: true, cleanupPending: false });
    await expect(migrate()).resolves.toEqual({ secureWriteFailed: false, cleanupPending: false });
    expect(readV3().accounts[ACCOUNT_ID]).toEqual(metadataOf(session));

    storage.values.delete(V3_KEY);
    storage.values.set(V2_KEY, original);
    expect(api.loadSession()).toEqual(session);
    await Promise.allSettled(locks.request.mock.results.map((result) => result.value));

    expect(JSON.parse(storage.values.get(V2_KEY)!)).toEqual({
      version: 2,
      activeAccountId: ACCOUNT_ID,
      accounts: { [ACCOUNT_ID]: session },
    });
  });

  it('migrates the legacy single-session key before secure migration', async () => {
    const session = makeSession({ access_token: 'legacy-access' });
    storage.values.set(LEGACY_SESSION_KEY, JSON.stringify(session));

    const migrate = api.migrateLegacyAccountStore;
    await expect(migrate()).resolves.toEqual({ secureWriteFailed: false, cleanupPending: false });

    expect(secure.writeSecret).toHaveBeenCalledWith(expect.any(String), secretOf(session));
    expect(storage.values.has(LEGACY_SESSION_KEY)).toBe(false);
    expect(storage.values.has(V2_KEY)).toBe(false);
    expect(readV3().accounts[ACCOUNT_ID]).toEqual(metadataOf(session));
  });

  it('uses an existing v3 store without rewriting secure secrets', async () => {
    const session = makeSession();
    seedV3(session);
    storage.values.set(V2_KEY, JSON.stringify({ version: 2, activeAccountId: null, accounts: {} }));

    const migrate = api.migrateLegacyAccountStore;
    await expect(migrate()).resolves.toEqual({ secureWriteFailed: false, cleanupPending: false });

    expect(secure.writeSecret).not.toHaveBeenCalled();
    expect(secure.readSecret).not.toHaveBeenCalled();
    expect(storage.values.has(V2_KEY)).toBe(false);
    expect(readV3().accounts[ACCOUNT_ID]).toEqual(metadataOf(session));
  });

  it('removes both plaintext keys when a valid v3 store already exists', async () => {
    const session = makeSession();
    seedV3(session);
    storage.values.set(V2_KEY, JSON.stringify({ version: 2, activeAccountId: null, accounts: {} }));
    storage.values.set(LEGACY_SESSION_KEY, JSON.stringify(session));

    const migrate = api.migrateLegacyAccountStore;
    await expect(migrate()).resolves.toEqual({ secureWriteFailed: false, cleanupPending: false });

    expect(storage.values.has(V2_KEY)).toBe(false);
    expect(storage.values.has(LEGACY_SESSION_KEY)).toBe(false);
    expect(readV3().accounts[ACCOUNT_ID]).toEqual(metadataOf(session));
  });

  it('keeps valid v3 usable and retries plaintext cleanup after a removal failure', async () => {
    const session = makeSession();
    seedV3(session);
    storage.values.set(V2_KEY, JSON.stringify({ version: 2, activeAccountId: null, accounts: {} }));
    storage.values.set(LEGACY_SESSION_KEY, JSON.stringify(session));
    storage.removeItem.mockImplementationOnce(() => {
      throw new Error('storage unavailable');
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const migrate = api.migrateLegacyAccountStore;
    await expect(migrate()).resolves.toEqual({ secureWriteFailed: false, cleanupPending: true });

    expect(storage.values.has(V2_KEY)).toBe(true);
    expect(storage.values.has(LEGACY_SESSION_KEY)).toBe(false);
    expect(readV3().accounts[ACCOUNT_ID]).toEqual(metadataOf(session));
    expect(warn).toHaveBeenCalled();

    await expect(migrate()).resolves.toEqual({ secureWriteFailed: false, cleanupPending: false });
    expect(storage.values.has(V2_KEY)).toBe(false);
    expect(storage.values.has(LEGACY_SESSION_KEY)).toBe(false);
  });

  it('keeps legacy cleanup pending after a later secret flush succeeds', async () => {
    const active = makeSession();
    seedV3(active);
    storage.values.set(V2_KEY, JSON.stringify({ version: 2, activeAccountId: null, accounts: {} }));
    storage.values.set(LEGACY_SESSION_KEY, JSON.stringify(active));
    storage.removeItem.mockImplementationOnce(() => {
      throw new Error('legacy cleanup failed');
    });
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(api.migrateLegacyAccountStore()).resolves.toEqual({
      secureWriteFailed: false,
      cleanupPending: true,
    });
    expect(storage.values.has(V2_KEY)).toBe(true);

    secure.secrets.set('orphan-generation', 'orphan-secret');
    storage.values.set(OUTBOX_KEY, JSON.stringify(['orphan-generation']));
    const other = makeSession({
      baseUrl: 'https://b.example',
      access_token: 'other-access',
      user: makeUser({ id: 9, username: 'bob' }),
    });

    await expect(api.saveSession(other)).resolves.toEqual(other);

    expect(secure.secrets.has('orphan-generation')).toBe(false);
    expect(storage.values.has(OUTBOX_KEY)).toBe(false);
    expect(storage.values.has(V2_KEY)).toBe(true);
    expect(api.getSecureStorageStatus().cleanupPending).toBe(true);
    expect(api.secureStorageWarningText(api.getSecureStorageStatus())).not.toBeNull();
  });

  it('reports secret cleanup still pending after legacy keys are removed', async () => {
    seedV3(makeSession());
    secure.secrets.set('orphan-generation', 'orphan-secret');
    storage.values.set(OUTBOX_KEY, JSON.stringify(['orphan-generation']));
    secure.deleteSecret.mockRejectedValue(new Error('delete failed'));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(api.migrateLegacyAccountStore()).resolves.toEqual({
      secureWriteFailed: false,
      cleanupPending: true,
    });

    expect(storage.values.get(OUTBOX_KEY)).toBe(JSON.stringify(['orphan-generation']));
    expect(secure.secrets.has('orphan-generation')).toBe(true);
  });

  it('removes both plaintext keys after a successful v2 migration', async () => {
    const session = makeSession();
    seedV2(session);
    storage.values.set(LEGACY_SESSION_KEY, JSON.stringify(session));

    const migrate = api.migrateLegacyAccountStore;
    await expect(migrate()).resolves.toEqual({ secureWriteFailed: false, cleanupPending: false });

    expect(storage.values.has(V2_KEY)).toBe(false);
    expect(storage.values.has(LEGACY_SESSION_KEY)).toBe(false);
    expect(readV3().accounts[ACCOUNT_ID]).toEqual(metadataOf(session));
  });

  it('stores a new session secret separately from v3 metadata', async () => {
    const session = makeSession();

    await api.saveSession(session);

    expect(secure.writeSecret).toHaveBeenCalledWith(expect.any(String), secretOf(session));
    expect(storage.values.has(V2_KEY)).toBe(false);
    expect(readV3().accounts[ACCOUNT_ID]).toEqual(metadataOf(session));
    expect(storage.values.get(V3_KEY)).not.toContain('access-token');
    expect(storage.values.get(V3_KEY)).not.toContain('refresh-token');
    expect(storage.values.get(V3_KEY)).not.toContain('session-id');
  });

  it.each(['missing', 'rejecting'] as const)(
    'saves a fresh login without reading the previous secret when it is %s',
    async (failure) => {
      const previous = makeSession({ secret_key: 'old-generation' });
      storage.values.set(
        V3_KEY,
        JSON.stringify({
          version: 3,
          activeAccountId: ACCOUNT_ID,
          accounts: { [ACCOUNT_ID]: metadataOf(previous) },
        }),
      );
      if (failure === 'rejecting') {
        secure.secrets.set('old-generation', secretOf(previous));
        secure.readSecret.mockRejectedValueOnce(new Error('keychain unavailable'));
      }
      const login = makeSession({
        access_token: 'fresh-login-token',
        refresh_token: 'fresh-refresh-token',
        session_id: 'fresh-session-id',
      });

      await expect(api.saveSession(login)).resolves.toEqual(login);

      expect(secure.readSecret).not.toHaveBeenCalled();
      const stored = readV3().accounts[ACCOUNT_ID];
      expect(stored.secret_key).not.toBe('old-generation');
      expect(secure.secrets.get(stored.secret_key!)).toBe(secretOf(login));
      expect(secure.deleteSecret).toHaveBeenCalledWith('old-generation');
    },
  );

  it('keeps a new login in memory when the secure write fails', async () => {
    const session = makeSession();
    secure.writeSecret.mockRejectedValue(new Error('keychain unavailable'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(api.saveSession(session)).resolves.toEqual(session);

    expect(api.loadSession()).toEqual(session);
    expect(api.listAccounts()).toEqual([session]);
    expect(api.loadSessionById(ACCOUNT_ID)).toEqual(session);
    await expect(api.migrateLegacyAccountStore()).resolves.toEqual({
      secureWriteFailed: true,
      cleanupPending: false,
    });
    expect(storage.values.has(V3_KEY)).toBe(false);
    expect(storage.values.has(V2_KEY)).toBe(false);
    expect([...storage.values.values()].join('\n')).not.toContain('access-token');
    expect([...storage.values.values()].join('\n')).not.toContain('refresh-token');
    expect(warn).toHaveBeenCalled();
  });

  it('broadcasts accounts-changed when memory fallback starts and clears', async () => {
    const session = makeSession();
    const memoryMarkersAtEmit: Array<string | null> = [];
    vi.mocked(emit).mockImplementation(async () => {
      memoryMarkersAtEmit.push(storage.values.get(MEMORY_SESSION_ACCOUNTS_KEY) ?? null);
    });
    secure.writeSecret.mockRejectedValueOnce(new Error('keychain unavailable'));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(api.saveSession(session)).resolves.toEqual(session);
    expect(emit).toHaveBeenCalledWith('accounts-changed', {
      source: expect.any(String),
      ignoreSelf: undefined,
    });
    expect(memoryMarkersAtEmit.some((raw) => {
      if (!raw) return false;
      const markers = JSON.parse(raw) as Record<string, string>;
      return typeof markers[ACCOUNT_ID] === 'string';
    })).toBe(true);

    memoryMarkersAtEmit.length = 0;
    await expect(api.migrateLegacyAccountStore()).resolves.toEqual({
      secureWriteFailed: false,
      cleanupPending: false,
    });
    expect(emit).toHaveBeenCalledWith('accounts-changed', {
      source: expect.any(String),
      ignoreSelf: undefined,
    });
    expect(memoryMarkersAtEmit).toContain('{}');
  });

  it('fails closed in a stale realm without removing the memory holder account', async () => {
    const persisted = makeSession({ access_token: 'persisted-access' });
    seedV3(persisted);
    const memory = makeSession({
      access_token: 'memory-access',
      refresh_token: 'memory-refresh',
      session_id: 'memory-session',
    });
    secure.writeSecret.mockRejectedValueOnce(new Error('keychain unavailable'));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(api.saveSession(memory)).resolves.toEqual(memory);
    const marker = JSON.parse(storage.values.get(MEMORY_SESSION_ACCOUNTS_KEY)!) as Record<string, string>;
    expect(marker).toEqual({ [ACCOUNT_ID]: expect.any(String) });
    const generation = marker[ACCOUNT_ID];
    const persistedRaw = storage.values.get(V3_KEY);

    vi.resetModules();
    const staleRealm = await import('../api');

    await staleRealm.migrateLegacyAccountStore();

    expect(storage.values.get(MEMORY_SESSION_ACCOUNTS_KEY)).toBe(
      JSON.stringify({ [ACCOUNT_ID]: generation }),
    );
    expect(staleRealm.loadSession()).toBeNull();
    expect(staleRealm.loadSessionById(ACCOUNT_ID)).toBeNull();
    expect(staleRealm.listAccounts()).toEqual([]);
    await expect(staleRealm.removeAccount(ACCOUNT_ID, persisted)).rejects.toThrow(/memory|only available/i);
    await expect(new staleRealm.NewApiClient(SITE, ACCOUNT_ID).getSelf()).rejects.toBeInstanceOf(
      staleRealm.SessionExpiredError,
    );
    expect(tauriFetch).not.toHaveBeenCalled();
    expect(storage.values.get(V3_KEY)).toBe(persistedRaw);
    expect(secure.deleteSecret).not.toHaveBeenCalledWith(ACCOUNT_ID);
    expect(secure.secrets.has(ACCOUNT_ID)).toBe(true);

    vi.mocked(tauriFetch).mockResolvedValue({
      ok: true,
      status: 200,
      headers: {},
      json: async () => ({ success: true, data: { version: 'test' } }),
    } as unknown as Response);
    await expect(new api.NewApiClient(SITE, ACCOUNT_ID).getStatus()).resolves.toEqual({ version: 'test' });
    expect(tauriFetch).toHaveBeenCalledTimes(1);
    expect(api.loadSession()).toEqual(memory);
    expect(api.loadSessionById(ACCOUNT_ID)).toEqual(memory);
    expect(api.listAccounts()).toEqual([memory]);

    await expect(api.saveSession(memory)).resolves.toEqual(memory);
    expect(storage.values.get(MEMORY_SESSION_ACCOUNTS_KEY)).toBe('{}');
    expect(readV3().accounts[ACCOUNT_ID].secret_key).toBe(generation);
    expect(staleRealm.loadSessionById(ACCOUNT_ID)).toEqual(metadataOf(memory));
  });

  it('preserves memory-session markers held by another realm during startup migration', async () => {
    seedV3(makeSession({ access_token: 'persisted-access' }));
    storage.values.set(
      MEMORY_SESSION_ACCOUNTS_KEY,
      JSON.stringify({ [ACCOUNT_ID]: 'held-generation' }),
    );

    await expect(api.migrateLegacyAccountStore()).resolves.toEqual({
      secureWriteFailed: false,
      cleanupPending: false,
    });

    expect(storage.values.get(MEMORY_SESSION_ACCOUNTS_KEY)).toBe(
      JSON.stringify({ [ACCOUNT_ID]: 'held-generation' }),
    );
    expect(api.loadSession()).toBeNull();
    expect(api.loadSessionById(ACCOUNT_ID)).toBeNull();
    expect(api.listAccounts()).toEqual([]);
  });

  it('does not delete a newer memory marker installed during an unlocked read', async () => {
    const persisted = makeSession({
      access_token: 'persisted-access',
      secret_key: 'persisted-generation',
    });
    storage.values.set(
      V3_KEY,
      JSON.stringify({
        version: 3,
        activeAccountId: ACCOUNT_ID,
        accounts: { [ACCOUNT_ID]: metadataOf(persisted) },
      }),
    );
    secure.secrets.set('persisted-generation', secretOf(persisted));
    const memory = makeSession({
      access_token: 'memory-access',
      refresh_token: 'memory-refresh',
      session_id: 'memory-session',
    });
    const windowMock = createWindow();
    vi.stubGlobal('window', windowMock);
    vi.resetModules();
    const holderRealm = await import('../api');
    secure.writeSecret.mockRejectedValueOnce(new Error('keychain unavailable'));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(holderRealm.saveSession(memory)).resolves.toEqual(memory);
    const newerGeneration = JSON.parse(
      storage.values.get(MEMORY_SESSION_ACCOUNTS_KEY)!,
    )[ACCOUNT_ID] as string;
    expect(newerGeneration).not.toBe('persisted-generation');

    vi.resetModules();
    const readerRealm = await import('../api');
    const getItem = storage.getItem.getMockImplementation()!;
    let markerReads = 0;
    storage.getItem.mockImplementation((key: string) => {
      const value = getItem(key);
      if (key !== MEMORY_SESSION_ACCOUNTS_KEY) {
        return value;
      }
      markerReads += 1;
      // Model another realm installing its newer marker after the reader's
      // generation check but before the reader deletes the marker.
      if (markerReads === 1) {
        return JSON.stringify({ [ACCOUNT_ID]: 'persisted-generation' });
      }
      return value;
    });

    readerRealm.loadSession();
    storage.getItem.mockImplementation(getItem);

    expect(storage.values.get(MEMORY_SESSION_ACCOUNTS_KEY)).toBe(
      JSON.stringify({ [ACCOUNT_ID]: newerGeneration }),
    );
    expect(holderRealm.loadSession()).toEqual(memory);
    expect(holderRealm.loadSessionById(ACCOUNT_ID)).toEqual(memory);
    expect(holderRealm.listAccounts()).toEqual([memory]);
  });

  it('preserves other realm markers while retrying memory held in the current realm', async () => {
    const persisted = makeSession({ access_token: 'persisted-access' });
    seedV3(persisted);
    const memory = makeSession({
      baseUrl: 'https://b.example',
      access_token: 'memory-access',
      user: makeUser({ id: 9, username: 'bob' }),
    });
    const memoryId = api.accountIdOf(memory);
    secure.writeSecret.mockRejectedValue(new Error('keychain unavailable'));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await expect(api.saveSession(memory)).resolves.toEqual(memory);
    const generation = JSON.parse(storage.values.get(MEMORY_SESSION_ACCOUNTS_KEY)!)[memoryId];
    const markers = { [ACCOUNT_ID]: 'other-realm-generation', [memoryId]: generation };
    storage.values.set(MEMORY_SESSION_ACCOUNTS_KEY, JSON.stringify(markers));

    await expect(api.migrateLegacyAccountStore()).resolves.toEqual({
      secureWriteFailed: true,
      cleanupPending: false,
    });

    expect(JSON.parse(storage.values.get(MEMORY_SESSION_ACCOUNTS_KEY)!)).toEqual(markers);
    expect(api.loadSessionById(memoryId)).toEqual(memory);
    expect(api.loadSessionById(ACCOUNT_ID)).toBeNull();
  });

  it('allows an explicit fresh login to clear a stale memory-session marker', async () => {
    const persisted = makeSession({ access_token: 'persisted-access' });
    seedV3(persisted);
    storage.values.set(
      MEMORY_SESSION_ACCOUNTS_KEY,
      JSON.stringify({ [ACCOUNT_ID]: 'stale-generation' }),
    );
    const login = makeSession({
      access_token: 'fresh-login-token',
      refresh_token: 'fresh-refresh-token',
      session_id: 'fresh-session-id',
    });

    await expect(api.saveSession(login)).resolves.toEqual(login);

    expect(storage.values.get(MEMORY_SESSION_ACCOUNTS_KEY)).toBe('{}');
    expect(readV3().accounts[ACCOUNT_ID]).toEqual(metadataOf(login));
    expect(secure.secrets.get(readV3().accounts[ACCOUNT_ID].secret_key!)).toBe(secretOf(login));
  });

  it('evicts a stale memory holder after another module realm freshly logs in', async () => {
    const persisted = makeSession({ access_token: 'persisted-access' });
    seedV3(persisted);
    const staleMemory = makeSession({
      access_token: 'stale-memory-access',
      refresh_token: 'stale-memory-refresh',
      session_id: 'stale-memory-session',
    });
    const windowMock = createWindow();
    vi.stubGlobal('window', windowMock);
    vi.resetModules();
    const realmA = await import('../api');
    secure.writeSecret.mockRejectedValueOnce(new Error('keychain unavailable'));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(realmA.saveSession(staleMemory)).resolves.toEqual(staleMemory);
    const marker = JSON.parse(storage.values.get(MEMORY_SESSION_ACCOUNTS_KEY)!) as Record<string, string>;
    expect(marker).toEqual({ [ACCOUNT_ID]: expect.any(String) });
    const generation = marker[ACCOUNT_ID];
    expect(realmA.loadSession()).toEqual(staleMemory);

    vi.resetModules();
    const realmB = await import('../api');
    const freshLogin = makeSession({
      access_token: 'fresh-login-access',
      refresh_token: 'fresh-login-refresh',
      session_id: 'fresh-login-session',
    });

    await expect(realmB.saveSession(freshLogin)).resolves.toEqual(freshLogin);
    expect(storage.values.get(MEMORY_SESSION_ACCOUNTS_KEY)).toBe('{}');
    const stored = readV3().accounts[ACCOUNT_ID];
    const freshSecretKey = stored.secret_key!;
    const persistedRaw = storage.values.get(V3_KEY);
    expect(secure.secrets.get(freshSecretKey)).toBe(secretOf(freshLogin));

    vi.mocked(emit).mockClear();
    windowMock.dispatchEvent.mockClear();
    secure.deleteSecret.mockClear();
    dispatchStorageEvent(
      windowMock,
      MEMORY_SESSION_ACCOUNTS_KEY,
      '{}',
      JSON.stringify({ [ACCOUNT_ID]: generation }),
    );

    expect(realmA.loadSession()).toEqual(metadataOf(freshLogin));
    expect(realmA.loadSessionById(ACCOUNT_ID)).toEqual(metadataOf(freshLogin));
    expect(realmA.listAccounts()).toEqual([metadataOf(freshLogin)]);
    expect(windowMock.dispatchEvent).toHaveBeenCalledWith(expect.objectContaining({
      type: SECURE_STORAGE_STATUS_EVENT,
      detail: expect.objectContaining({ memorySessionActive: false }),
    }));
    expect(emit).toHaveBeenCalledExactlyOnceWith('accounts-changed', {
      source: expect.any(String),
      ignoreSelf: undefined,
    });

    await expect(realmA.removeAccount(ACCOUNT_ID, staleMemory)).resolves.toBe(false);
    expect(storage.values.get(V3_KEY)).toBe(persistedRaw);
    expect(secure.secrets.get(freshSecretKey)).toBe(secretOf(freshLogin));
    expect(secure.deleteSecret).not.toHaveBeenCalledWith(freshSecretKey);
  });

  it('preserves local memory sessions still present in the shared marker', async () => {
    const memory = makeSession();
    const otherMemoryId = 'https://b.example|9';
    const windowMock = createWindow();
    vi.stubGlobal('window', windowMock);
    vi.resetModules();
    const realm = await import('../api');
    secure.writeSecret.mockRejectedValueOnce(new Error('keychain unavailable'));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(realm.saveSession(memory)).resolves.toEqual(memory);
    expect(windowMock.addEventListener).toHaveBeenCalledWith('storage', expect.any(Function));
    const generation = JSON.parse(storage.values.get(MEMORY_SESSION_ACCOUNTS_KEY)!)[ACCOUNT_ID];

    vi.mocked(emit).mockClear();
    windowMock.dispatchEvent.mockClear();
    dispatchStorageEvent(
      windowMock,
      MEMORY_SESSION_ACCOUNTS_KEY,
      JSON.stringify({ [ACCOUNT_ID]: generation, [otherMemoryId]: 'other-generation' }),
      JSON.stringify({ [ACCOUNT_ID]: generation }),
    );

    expect(realm.loadSession()).toEqual(memory);
    expect(realm.loadSessionById(ACCOUNT_ID)).toEqual(memory);
    expect(realm.listAccounts()).toEqual([memory]);
    expect(emit).not.toHaveBeenCalled();
    expect(windowMock.dispatchEvent).toHaveBeenCalledTimes(1);
  });

  it('clears a memory fallback when its account is removed', async () => {
    const session = makeSession();
    secure.writeSecret.mockRejectedValueOnce(new Error('keychain unavailable'));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(api.saveSession(session)).resolves.toEqual(session);
    await expect(api.removeAccount(ACCOUNT_ID)).resolves.toBe(true);

    expect(api.loadSession()).toBeNull();
    expect(api.loadSessionById(ACCOUNT_ID)).toBeNull();
    expect(api.listAccounts()).toEqual([]);
  });

  it('loses only the memory fallback after a restart', async () => {
    const persisted = makeSession({ access_token: 'persisted-access' });
    seedV3(persisted);
    const login = makeSession({
      baseUrl: 'https://b.example',
      access_token: 'memory-access',
      refresh_token: 'memory-refresh',
      session_id: 'memory-session',
      user: makeUser({ id: 9, username: 'bob' }),
    });
    const loginId = api.accountIdOf(login);
    secure.writeSecret.mockRejectedValueOnce(new Error('keychain unavailable'));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(api.saveSession(login)).resolves.toEqual(login);
    expect(api.loadSession()).toEqual(login);

    vi.resetModules();
    const restarted = await import('../api');
    restarted.__resetSecureMigrationStateForTests();

    expect(restarted.loadSession()).toEqual(metadataOf(persisted));
    expect(restarted.loadSessionById(loginId)).toBeNull();
    expect(restarted.listAccounts()).toEqual([metadataOf(persisted)]);
    expect(secure.secrets.get(ACCOUNT_ID)).toBe(secretOf(persisted));
  });

  it('retries memory sessions during migration after secure storage recovers', async () => {
    const session = makeSession();
    secure.writeSecret.mockRejectedValueOnce(new Error('keychain unavailable'));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(api.saveSession(session)).resolves.toEqual(session);
    await expect(api.migrateLegacyAccountStore()).resolves.toEqual({
      secureWriteFailed: false,
      cleanupPending: false,
    });

    expect(readV3().accounts[ACCOUNT_ID]).toEqual(metadataOf(session));
    expect(secure.secrets.get(readV3().accounts[ACCOUNT_ID].secret_key!)).toBe(secretOf(session));
    expect(api.loadSessionById(ACCOUNT_ID)?.access_token).toBe('');
    expect(storage.values.get(V3_KEY)).not.toContain('access-token');
  });

  it('reconciles a marker left by failed removal after its generation commits securely', async () => {
    const session = makeSession();
    secure.writeSecret.mockRejectedValueOnce(new Error('keychain unavailable'));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(api.saveSession(session)).resolves.toEqual(session);
    const marker = JSON.parse(storage.values.get(MEMORY_SESSION_ACCOUNTS_KEY) ?? 'null') as Record<
      string,
      string
    >;
    const generation = marker[ACCOUNT_ID];
    expect(generation).toEqual(expect.any(String));

    const persist = storage.setItem.getMockImplementation()!;
    storage.setItem.mockImplementation((key, value) => {
      if (key === MEMORY_SESSION_ACCOUNTS_KEY) {
        throw new Error('marker removal failed');
      }
      persist(key, value);
    });

    await expect(api.migrateLegacyAccountStore()).resolves.toEqual({
      secureWriteFailed: false,
      cleanupPending: false,
    });

    expect(readV3().accounts[ACCOUNT_ID].secret_key).toBe(generation);
    expect(secure.secrets.get(generation)).toBe(secretOf(session));
    expect(JSON.parse(storage.values.get(MEMORY_SESSION_ACCOUNTS_KEY) ?? 'null')).toEqual({
      [ACCOUNT_ID]: generation,
    });

    storage.setItem.mockImplementation(persist);
    vi.resetModules();
    const restarted = await import('../api');
    restarted.__resetSecureMigrationStateForTests();

    await expect(restarted.migrateLegacyAccountStore()).resolves.toEqual({
      secureWriteFailed: false,
      cleanupPending: false,
    });

    expect(JSON.parse(storage.values.get(MEMORY_SESSION_ACCOUNTS_KEY) ?? 'null')).toEqual({});
    expect(restarted.loadSessionById(ACCOUNT_ID)).toEqual(metadataOf(session));
    expect(restarted.listAccounts()).toEqual([metadataOf(session)]);
  });

  it('keeps a differing-generation marker fail-closed', async () => {
    const persisted = makeSession({
      access_token: 'persisted-access-token',
      secret_key: 'persisted-generation',
    });
    storage.values.set(
      V3_KEY,
      JSON.stringify({
        version: 3,
        activeAccountId: ACCOUNT_ID,
        accounts: { [ACCOUNT_ID]: metadataOf(persisted) },
      }),
    );
    secure.secrets.set('persisted-generation', secretOf(persisted));
    storage.values.set(
      MEMORY_SESSION_ACCOUNTS_KEY,
      JSON.stringify({ [ACCOUNT_ID]: 'memory-generation' }),
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(api.migrateLegacyAccountStore()).resolves.toEqual({
      secureWriteFailed: false,
      cleanupPending: false,
    });

    expect(JSON.parse(storage.values.get(MEMORY_SESSION_ACCOUNTS_KEY) ?? 'null')).toEqual({
      [ACCOUNT_ID]: 'memory-generation',
    });
    expect(api.loadSession()).toBeNull();
    expect(api.loadSessionById(ACCOUNT_ID)).toBeNull();
    expect(api.listAccounts()).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('does not leave an orphan secret when memory-session deletion intent cannot be persisted', async () => {
    const session = makeSession();
    secure.writeSecret.mockRejectedValueOnce(new Error('keychain unavailable'));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(api.saveSession(session)).resolves.toEqual(session);
    const persist = storage.setItem.getMockImplementation()!;
    storage.setItem.mockImplementation((key, value) => {
      if (key === OUTBOX_KEY) throw new Error('outbox write failed');
      persist(key, value);
    });

    await expect(api.migrateLegacyAccountStore()).resolves.toEqual({
      secureWriteFailed: true,
      cleanupPending: false,
    });

    expect(secure.writeSecret).toHaveBeenCalledTimes(1);
    expect(secure.secrets.size).toBe(0);
    expect(storage.values.has(V3_KEY)).toBe(false);
  });

  it('retries other memory sessions after a later secure write succeeds', async () => {
    const first = makeSession({ access_token: 'memory-access' });
    const second = makeSession({
      baseUrl: 'https://b.example',
      access_token: 'persisted-access',
      user: makeUser({ id: 9, username: 'bob' }),
    });
    const secondId = api.accountIdOf(second);
    secure.writeSecret.mockRejectedValueOnce(new Error('keychain unavailable'));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(api.saveSession(first)).resolves.toEqual(first);
    await expect(api.saveSession(second)).resolves.toEqual(second);

    expect(Object.keys(readV3().accounts)).toEqual(expect.arrayContaining([ACCOUNT_ID, secondId]));
    expect(secure.secrets.get(readV3().accounts[ACCOUNT_ID].secret_key!)).toBe(secretOf(first));
    expect(secure.secrets.get(readV3().accounts[secondId].secret_key!)).toBe(secretOf(second));
    expect(api.loadSessionById(ACCOUNT_ID)?.access_token).toBe('');
    expect(api.loadSessionById(secondId)?.access_token).toBe('');
  });

  it('preserves v2 when migration succeeds but the new login secret write fails', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const existing = makeSession();
    const original = seedV2(existing);
    const login = makeSession({
      baseUrl: 'https://b.example',
      access_token: 'login-access',
      refresh_token: 'login-refresh',
      session_id: 'login-session',
      user: makeUser({ id: 9, username: 'bob' }),
    });
    secure.writeSecret
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('keychain unavailable'));

    await expect(api.saveSession(login)).resolves.toEqual(login);

    expect(api.loadSession()).toEqual(login);
    expect(storage.values.get(V2_KEY)).toBe(original);
    expect(storage.values.has(V3_KEY)).toBe(false);
  });

  it('blocks plaintext normalization after a secure account-store write fails', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const existing = makeSession();
    const legacyId = `${SITE}|alice`;
    const original = JSON.stringify({
      version: 2,
      activeAccountId: legacyId,
      accounts: { [legacyId]: existing },
    });
    storage.values.set(V2_KEY, original);
    const login = makeSession({
      baseUrl: 'https://b.example',
      access_token: 'login-access',
      user: makeUser({ id: 9, username: 'bob' }),
    });
    secure.writeSecret
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('keychain unavailable'));
    const locks = createLockManager();
    vi.stubGlobal('navigator', { locks });

    await expect(api.saveSession(login)).resolves.toEqual(login);
    expect(api.loadSession()).toEqual(login);
    await Promise.allSettled(locks.request.mock.results.map((result) => result.value));

    expect(storage.values.get(V2_KEY)).toBe(original);
    expect(storage.values.has(V3_KEY)).toBe(false);
  });

  it('refuses to overwrite an invalid v3 account store', async () => {
    storage.values.set(V3_KEY, '{invalid-json');
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(api.saveSession(makeSession())).rejects.toThrow();

    expect(storage.values.get(V3_KEY)).toBe('{invalid-json');
  });

  it('preserves the existing secret for a profile-only storeSession', async () => {
    const session = makeSession();
    seedV3(session);
    const profileOnly = {
      ...metadataOf(session),
      user: makeUser({ display_name: 'Alice Updated' }),
    };

    await expect(api.storeSession(profileOnly)).resolves.toEqual({
      ...session,
      user: profileOnly.user,
    });

    expect(secure.writeSecret).not.toHaveBeenCalled();
    expect(secure.secrets.get(ACCOUNT_ID)).toBe(secretOf(session));
    expect(readV3().accounts[ACCOUNT_ID]).toEqual(metadataOf(profileOnly));
  });

  it('persists a profile-only CAS update when expected is loaded v3 metadata', async () => {
    const session = makeSession();
    seedV3(session);
    const metadataExpected = api.loadSession();
    expect(metadataExpected).toEqual(metadataOf(session));
    const merged = {
      ...metadataExpected!,
      user: makeUser({ display_name: 'Alice Updated' }),
    };

    await expect(api.storeSession(merged, metadataExpected!)).resolves.toEqual({
      ...session,
      user: merged.user,
    });

    expect(secure.writeSecret).not.toHaveBeenCalled();
    expect(secure.secrets.get(ACCOUNT_ID)).toBe(secretOf(session));
    expect(readV3().accounts[ACCOUNT_ID]).toEqual(metadataOf(merged));
  });

  it('prefers a fresh profile when an explicit CAS profile update requests it', async () => {
    const session = makeSession();
    seedV3(session);
    const metadataExpected = api.loadSession()!;
    const fresh = {
      ...session,
      user: makeUser({ display_name: 'Alice Updated' }),
    };

    await expect(
      api.storeSession(fresh, metadataExpected, { preferSessionProfile: true }),
    ).resolves.toEqual(fresh);

    expect(readV3().accounts[ACCOUNT_ID]).toEqual(metadataOf(fresh));
  });

  it('preserves the latest profile by default during a refresh CAS', async () => {
    const latest = makeSession({ user: makeUser({ display_name: 'Alice Latest' }) });
    seedV3(latest);
    const refreshed = {
      ...latest,
      access_expires_at: latest.access_expires_at + 60,
      user: makeUser({ display_name: 'Alice Stale' }),
    };

    await expect(api.storeSession(refreshed, latest)).resolves.toEqual({
      ...refreshed,
      user: latest.user,
    });

    expect(readV3().accounts[ACCOUNT_ID].user).toEqual(latest.user);
  });

  it('rejects a profile CAS when the expected v3 secret cannot be read', async () => {
    const session = makeSession();
    seedV3(session);
    const metadataExpected = api.loadSession()!;
    secure.readSecret
      .mockResolvedValueOnce(secretOf(session))
      .mockRejectedValueOnce(new Error('keychain unavailable'));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const merged = {
      ...metadataExpected,
      user: makeUser({ display_name: 'Alice Updated' }),
    };

    await expect(api.storeSession(merged, metadataExpected)).rejects.toBeInstanceOf(
      api.SessionNetworkError,
    );

    expect(secure.readSecret).toHaveBeenCalledTimes(2);
    expect(secure.writeSecret).not.toHaveBeenCalled();
    expect(readV3().accounts[ACCOUNT_ID]).toEqual(metadataOf(session));
  });

  it('rejects a profile CAS when the latest v3 secret cannot be read', async () => {
    const session = makeSession();
    seedV3(session);
    const metadataExpected = api.loadSession()!;
    secure.readSecret.mockRejectedValueOnce(new Error('keychain unavailable'));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const merged = {
      ...metadataExpected,
      user: makeUser({ display_name: 'Alice Updated' }),
    };

    await expect(api.storeSession(merged, metadataExpected)).rejects.toBeInstanceOf(
      api.SessionNetworkError,
    );

    expect(secure.readSecret).toHaveBeenCalledTimes(1);
    expect(secure.writeSecret).not.toHaveBeenCalled();
    expect(readV3().accounts[ACCOUNT_ID]).toEqual(metadataOf(session));
  });

  it('preserves the existing secret for a profile-only saveSession', async () => {
    const session = makeSession();
    seedV3(session);
    const profileOnly = {
      ...metadataOf(session),
      user: makeUser({ display_name: 'Alice Updated' }),
    };

    await api.saveSession(profileOnly);

    expect(secure.writeSecret).not.toHaveBeenCalled();
    expect(secure.secrets.get(ACCOUNT_ID)).toBe(secretOf(session));
    expect(readV3().accounts[ACCOUNT_ID]).toEqual(metadataOf(profileOnly));
  });

  it('deletes the secure secret when an account is removed', async () => {
    const session = makeSession();
    seedV3(session);

    await api.removeAccount(ACCOUNT_ID);

    expect(secure.deleteSecret).toHaveBeenCalledWith(ACCOUNT_ID);
    expect(secure.secrets.has(ACCOUNT_ID)).toBe(false);
    expect(readV3().accounts).toEqual({});
  });

  it('deletes the active secure secret when saveSession logs out', async () => {
    const session = makeSession();
    seedV3(session);

    await api.saveSession(null);

    expect(secure.deleteSecret).toHaveBeenCalledWith(ACCOUNT_ID);
    expect(secure.secrets.has(ACCOUNT_ID)).toBe(false);
    expect(readV3().accounts).toEqual({});
  });

  it('lazily reattaches a secure secret when desktop client metadata has empty tokens', async () => {
    const session = makeSession();
    seedV3(session);
    vi.mocked(tauriFetch).mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: {},
      json: async () => ({ success: true, data: session.user }),
    } as unknown as Response);

    await expect(new api.NewApiClient(SITE, ACCOUNT_ID).getSelf()).resolves.toEqual(session.user);

    expect(secure.readSecret).toHaveBeenCalledWith(ACCOUNT_ID);
    expect(tauriFetch).toHaveBeenCalledWith(
      `${SITE}/api/user/self`,
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer access-token' }),
      }),
    );
  });

  it('fails an explicit account request closed when only that account secret is unreadable', async () => {
    const accountA = makeSession({ access_token: 'account-a-token' });
    const accountB = makeSession({
      access_token: 'account-b-token',
      user: makeUser({ id: 8, username: 'bob' }),
    });
    const accountBId = api.accountIdOf(accountB);
    storage.values.set(
      V3_KEY,
      JSON.stringify({
        version: 3,
        activeAccountId: accountBId,
        accounts: {
          [ACCOUNT_ID]: metadataOf(accountA),
          [accountBId]: metadataOf(accountB),
        },
      }),
    );
    secure.secrets.set(accountBId, secretOf(accountB));
    secure.readSecret.mockImplementation(async (key: string) => {
      if (key === ACCOUNT_ID) {
        throw new Error('keychain unavailable');
      }
      return secure.secrets.get(key) ?? null;
    });
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(new api.NewApiClient(SITE, ACCOUNT_ID).getSelf()).rejects.toBeInstanceOf(
      api.SessionNetworkError,
    );

    expect(secure.readSecret).toHaveBeenCalledWith(ACCOUNT_ID);
    expect(secure.readSecret).not.toHaveBeenCalledWith(accountBId);
    expect(tauriFetch).not.toHaveBeenCalled();
    expect(secure.secrets.get(accountBId)).toBe(secretOf(accountB));
  });

  it('aborts a session update before writing when the previous secret is unreadable', async () => {
    const session = makeSession();
    seedV3(session);
    secure.readSecret.mockRejectedValueOnce(new Error('keychain unavailable'));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const updated = makeSession({ access_token: 'updated-token' });

    await expect(api.storeSession(updated)).rejects.toBeInstanceOf(api.SessionNetworkError);

    expect(secure.writeSecret).not.toHaveBeenCalled();
    expect(secure.deleteSecret).not.toHaveBeenCalled();
    expect(secure.secrets.get(ACCOUNT_ID)).toBe(secretOf(session));
    expect(readV3().accounts[ACCOUNT_ID]).toEqual(metadataOf(session));
  });

  it('aborts account deletion before deleting when the previous secret is unreadable', async () => {
    const session = makeSession();
    seedV3(session);
    secure.readSecret.mockRejectedValueOnce(new Error('keychain unavailable'));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(api.removeAccount(ACCOUNT_ID)).rejects.toBeInstanceOf(api.SessionNetworkError);

    expect(secure.deleteSecret).not.toHaveBeenCalled();
    expect(secure.secrets.get(ACCOUNT_ID)).toBe(secretOf(session));
    expect(readV3().accounts[ACCOUNT_ID]).toEqual(metadataOf(session));
  });

  it('keeps rotated credentials in memory when the updated secure write fails', async () => {
    const session = makeSession();
    const updated = makeSession({ access_token: 'updated-token' });
    seedV3(session);
    secure.writeSecret.mockRejectedValueOnce(new Error('write failed'));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(api.storeSession(updated)).resolves.toEqual(updated);

    expect(api.loadSessionById(ACCOUNT_ID)).toEqual(updated);
    expect(secure.writeSecret).toHaveBeenCalledTimes(1);
    expect(secure.writeSecret).toHaveBeenCalledWith(expect.any(String), secretOf(updated));
    expect(secure.writeSecret.mock.calls[0][0]).not.toBe(ACCOUNT_ID);
    expect(secure.deleteSecret).not.toHaveBeenCalled();
    expect(secure.secrets.get(ACCOUNT_ID)).toBe(secretOf(session));
    expect(readV3().accounts[ACCOUNT_ID]).toEqual(metadataOf(session));
  });

  it('does not reuse a persisted generation for rotated memory credentials', async () => {
    const persisted = makeSession({
      access_token: 'persisted-access-token',
      secret_key: 'persisted-generation',
    });
    storage.values.set(
      V3_KEY,
      JSON.stringify({
        version: 3,
        activeAccountId: ACCOUNT_ID,
        accounts: { [ACCOUNT_ID]: metadataOf(persisted) },
      }),
    );
    secure.secrets.set('persisted-generation', secretOf(persisted));
    const updated = makeSession({
      access_token: 'rotated-access-token',
      secret_key: 'persisted-generation',
    });
    secure.writeSecret.mockRejectedValueOnce(new Error('write failed'));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(api.storeSession(updated)).resolves.toEqual(updated);

    const marker = JSON.parse(storage.values.get(MEMORY_SESSION_ACCOUNTS_KEY)!) as Record<string, string>;
    expect(marker[ACCOUNT_ID]).toEqual(expect.any(String));
    expect(marker[ACCOUNT_ID]).not.toBe('persisted-generation');
    expect(secure.secrets.get('persisted-generation')).toBe(secretOf(persisted));

    const persistedRaw = storage.values.get(V3_KEY);
    const persist = storage.setItem.getMockImplementation()!;
    storage.setItem.mockImplementation((key, value) => {
      if (key === V3_KEY) throw new Error('metadata write failed');
      persist(key, value);
    });

    await expect(api.storeSession(updated)).resolves.toEqual(updated);

    expect(secure.secrets.get('persisted-generation')).toBe(secretOf(persisted));
    expect(storage.values.get(V3_KEY)).toBe(persistedRaw);
  });

  it('preserves but does not expose the stale generation after the memory holder is lost', async () => {
    const previous = makeSession();
    const other = makeSession({
      baseUrl: 'https://b.example',
      user: makeUser({ id: 9, username: 'bob' }),
    });
    const otherId = api.accountIdOf(other);
    storage.values.set(
      V3_KEY,
      JSON.stringify({
        version: 3,
        activeAccountId: ACCOUNT_ID,
        accounts: {
          [ACCOUNT_ID]: metadataOf(previous),
          [otherId]: metadataOf(other),
        },
      }),
    );
    secure.secrets.set(ACCOUNT_ID, secretOf(previous));
    secure.secrets.set(otherId, secretOf(other));
    const updated = makeSession({ access_token: 'rotated-token' });
    secure.writeSecret.mockRejectedValueOnce(new Error('write failed'));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(api.storeSession(updated)).resolves.toEqual(updated);
    await expect(api.removeAccount(otherId)).resolves.toBe(true);
    vi.resetModules();
    const restarted = await import('../api');

    expect(restarted.loadSessionById(ACCOUNT_ID)).toBeNull();
    expect(restarted.listAccounts()).toEqual([]);
    expect(readV3().accounts[ACCOUNT_ID]).toEqual(metadataOf(previous));
    expect(secure.secrets.get(ACCOUNT_ID)).toBe(secretOf(previous));
  });

  it('keeps the secure secret when deletion metadata persistence fails', async () => {
    const session = makeSession();
    seedV3(session);
    const persist = storage.setItem.getMockImplementation()!;
    storage.setItem.mockImplementation((key, value) => {
      if (key === V3_KEY) throw new Error('metadata write failed');
      persist(key, value);
    });

    await expect(api.removeAccount(ACCOUNT_ID)).rejects.toThrow('metadata write failed');

    expect(secure.deleteSecret).not.toHaveBeenCalled();
    expect(secure.writeSecret).not.toHaveBeenCalled();
    expect(secure.secrets.get(ACCOUNT_ID)).toBe(secretOf(session));
    expect(readV3().accounts[ACCOUNT_ID]).toEqual(metadataOf(session));
  });

  it('aborts account removal before metadata commit when deletion intent cannot be persisted', async () => {
    const session = makeSession();
    seedV3(session);
    const persist = storage.setItem.getMockImplementation()!;
    storage.setItem.mockImplementation((key, value) => {
      if (key === OUTBOX_KEY) throw new Error('outbox write failed');
      persist(key, value);
    });
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(api.removeAccount(ACCOUNT_ID)).rejects.toThrow(/deletion intent/);

    expect(storage.setItem).not.toHaveBeenCalledWith(V3_KEY, expect.any(String));
    expect(secure.deleteSecret).not.toHaveBeenCalled();
    expect(secure.secrets.get(ACCOUNT_ID)).toBe(secretOf(session));
    expect(readV3().accounts[ACCOUNT_ID]).toEqual(metadataOf(session));
  });

  it('recovers a crash after account-removal metadata commit on restart', async () => {
    const session = makeSession();
    seedV3(session);
    const persist = storage.setItem.getMockImplementation()!;
    storage.setItem.mockImplementation((key, value) => {
      persist(key, value);
      if (key === V3_KEY) throw new Error('simulated crash after metadata commit');
    });

    await expect(api.removeAccount(ACCOUNT_ID)).rejects.toThrow('simulated crash after metadata commit');

    expect(readV3().accounts).toEqual({});
    expect(JSON.parse(storage.values.get(OUTBOX_KEY)!)).toEqual([ACCOUNT_ID]);
    expect(secure.secrets.get(ACCOUNT_ID)).toBe(secretOf(session));

    api.__resetSecureMigrationStateForTests();
    storage.setItem.mockImplementation(persist);
    await api.migrateLegacyAccountStore();

    expect(secure.secrets.has(ACCOUNT_ID)).toBe(false);
    expect(storage.values.has(OUTBOX_KEY)).toBe(false);
  });

  it('keeps metadata removed and surfaces an error when secure deletion fails', async () => {
    const session = makeSession();
    seedV3(session);
    secure.deleteSecret.mockRejectedValueOnce(new Error('delete failed'));

    await expect(api.removeAccount(ACCOUNT_ID)).rejects.toThrow(
      'Account metadata was removed, but the session secret could not be deleted',
    );

    expect(readV3().accounts).toEqual({});
    expect(readV3().activeAccountId).toBeNull();
    expect(secure.secrets.get(ACCOUNT_ID)).toBe(secretOf(session));
  });

  it('reattaches the refreshed secret when CAS falls back after an account key change', async () => {
    const refreshed = makeSession({ access_token: 'refreshed-token' });
    const legacyExpected = makeSession({
      access_token: 'stale-token',
      user: makeUser({ username: 'alice' }),
    });
    Reflect.deleteProperty(legacyExpected.user!, 'id');
    storage.values.set(
      V3_KEY,
      JSON.stringify({
        version: 3,
        activeAccountId: ACCOUNT_ID,
        accounts: { [ACCOUNT_ID]: metadataOf(refreshed) },
      }),
    );
    secure.secrets.set(ACCOUNT_ID, secretOf(refreshed));

    await expect(api.storeSession(legacyExpected, legacyExpected)).resolves.toEqual(refreshed);

    expect(secure.writeSecret).not.toHaveBeenCalled();
    expect(secure.secrets.get(ACCOUNT_ID)).toBe(secretOf(refreshed));
  });

  it('applies an overlapping refresh after v2 to v3 migration changes the secret generation', async () => {
    const legacy = makeSession();
    seedV2(legacy);

    await expect(api.migrateLegacyAccountStore()).resolves.toEqual({
      secureWriteFailed: false,
      cleanupPending: false,
    });
    const migratedKey = readV3().accounts[ACCOUNT_ID].secret_key!;
    expect(migratedKey).not.toBe(ACCOUNT_ID);
    const refreshed = makeSession({
      access_token: 'rotated-access-token',
      refresh_token: 'rotated-refresh-token',
      session_id: 'rotated-session-id',
      access_expires_at: legacy.access_expires_at + 60,
    });

    await expect(api.storeSession(refreshed, legacy)).resolves.toEqual(refreshed);

    const rotatedKey = readV3().accounts[ACCOUNT_ID].secret_key!;
    expect(rotatedKey).not.toBe(migratedKey);
    expect(secure.secrets.get(rotatedKey)).toBe(secretOf(refreshed));
    expect(secure.secrets.has(migratedKey)).toBe(false);
  });

  it('returns the latest session when a stale CAS generation was deleted after rotation', async () => {
    const previous = makeSession();
    seedV3(previous);
    const staleExpected = api.loadSession()!;
    const latest = makeSession({ access_token: 'latest-token' });

    await api.storeSession(latest);

    const latestKey = readV3().accounts[ACCOUNT_ID].secret_key!;
    expect(secure.secrets.has(ACCOUNT_ID)).toBe(false);
    secure.readSecret.mockClear();
    secure.writeSecret.mockClear();
    secure.deleteSecret.mockClear();
    const staleRefresh = makeSession({ access_token: 'stale-refresh-token' });

    await expect(api.storeSession(staleRefresh, staleExpected)).resolves.toEqual({
      ...latest,
      secret_key: latestKey,
    });

    expect(secure.readSecret).toHaveBeenCalledTimes(1);
    expect(secure.readSecret).toHaveBeenCalledWith(latestKey);
    expect(secure.readSecret).not.toHaveBeenCalledWith(ACCOUNT_ID);
    expect(secure.writeSecret).not.toHaveBeenCalled();
    expect(readV3().accounts[ACCOUNT_ID].secret_key).toBe(latestKey);
  });

  it('normalizes a missing legacy v2 expiry instead of rejecting the store', async () => {
    const legacy = makeSession();
    Reflect.deleteProperty(legacy, 'access_expires_at');
    seedV2(legacy);

    expect(api.loadSession()).toEqual({ ...legacy, access_expires_at: 0 });

    const migrate = api.migrateLegacyAccountStore;
    await expect(migrate()).resolves.toEqual({ secureWriteFailed: false, cleanupPending: false });
    expect(readV3().accounts[ACCOUNT_ID]).toEqual(metadataOf({ ...legacy, access_expires_at: 0 }));
  });

  it('normalizes a missing verification expiry before writing v3 metadata', async () => {
    vi.mocked(tauriFetch).mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: {},
      json: async () => ({
        success: true,
        data: { access_token: 'verified-token', user: makeUser() },
      }),
    } as unknown as Response);

    await new api.NewApiClient(SITE).verifyLogin('flow-token', '123456');

    expect(readV3().accounts[ACCOUNT_ID]).toEqual(
      {
        ...metadataOf(makeSession({ access_token: 'verified-token', access_expires_at: 0 })),
        secret_key: expect.any(String),
      },
    );
  });

  it.each([undefined, Number.NaN, 0, -1])(
    'normalizes malformed login expiry %s before writing v3 metadata',
    async (accessExpiresAt) => {
      vi.mocked(tauriFetch)
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          headers: {},
          json: async () => ({
            success: true,
            data: { password_login_enabled: true, password_login_encryption_enabled: false },
          }),
        } as unknown as Response)
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          headers: {},
          json: async () => ({
            success: true,
            data: {
              access_token: 'login-token',
              access_expires_at: accessExpiresAt,
              user: makeUser(),
            },
          }),
        } as unknown as Response);

      await new api.NewApiClient(SITE).passwordLogin('alice', 'password');

      expect(readV3().accounts[ACCOUNT_ID]).toEqual(
        {
          ...metadataOf(makeSession({ access_token: 'login-token', access_expires_at: 0 })),
          secret_key: expect.any(String),
        },
      );
    },
  );

  it('preserves the canonical active credential when a legacy v3 map key is queued after restart', async () => {
    const session = makeSession();
    storage.values.set(
      V3_KEY,
      JSON.stringify({
        version: 3,
        activeAccountId: 'legacy-map-key',
        accounts: { 'legacy-map-key': metadataOf(session) },
      }),
    );
    secure.secrets.set(ACCOUNT_ID, secretOf(session));
    storage.values.set(OUTBOX_KEY, JSON.stringify([ACCOUNT_ID]));

    await expect(api.migrateLegacyAccountStore()).resolves.toEqual({
      secureWriteFailed: false,
      cleanupPending: false,
    });

    expect(secure.deleteSecret).not.toHaveBeenCalledWith(ACCOUNT_ID);
    expect(secure.secrets.get(ACCOUNT_ID)).toBe(secretOf(session));
    expect(storage.values.has(OUTBOX_KEY)).toBe(false);
  });

  it('preserves the outbox and queued secrets when authoritative v3 metadata is invalid', async () => {
    storage.values.set(V3_KEY, '{invalid-json');
    storage.values.set(OUTBOX_KEY, JSON.stringify(['orphan-generation']));
    secure.secrets.set('orphan-generation', 'orphan-secret');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(api.migrateLegacyAccountStore()).resolves.toEqual({
      secureWriteFailed: true,
      cleanupPending: false,
    });

    expect(storage.values.get(OUTBOX_KEY)).toBe(JSON.stringify(['orphan-generation']));
    expect(secure.deleteSecret).not.toHaveBeenCalled();
    expect(secure.secrets.get('orphan-generation')).toBe('orphan-secret');
    expect(warn).toHaveBeenCalled();
  });

  it('serves public status without resolving an unreadable active secret', async () => {
    const session = makeSession();
    seedV3(session);
    secure.readSecret.mockRejectedValue(new Error('keychain unavailable'));
    vi.mocked(tauriFetch).mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: {},
      json: async () => ({ success: true, data: { version: 'test' } }),
    } as unknown as Response);

    await expect(new api.NewApiClient(SITE, ACCOUNT_ID).getStatus()).resolves.toEqual({ version: 'test' });

    expect(secure.readSecret).not.toHaveBeenCalled();
    expect(tauriFetch).toHaveBeenCalledWith(
      `${SITE}/api/status`,
      expect.objectContaining({ headers: expect.not.objectContaining({ Authorization: expect.anything() }) }),
    );
  });

  it('allows password login without reading an unrelated unreadable active secret', async () => {
    const active = makeSession();
    seedV3(active);
    secure.readSecret.mockRejectedValue(new Error('keychain unavailable'));
    vi.mocked(tauriFetch)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: {},
        json: async () => ({
          success: true,
          data: { password_login_enabled: true, password_login_encryption_enabled: false },
        }),
      } as unknown as Response)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: {},
        json: async () => ({
          success: true,
          data: {
            access_token: 'new-login-token',
            access_expires_at: 4_000_000_000,
            user: makeUser({ id: 8, username: 'bob' }),
          },
        }),
      } as unknown as Response);

    await expect(new api.NewApiClient(SITE).passwordLogin('bob', 'password')).resolves.toMatchObject({
      access_token: 'new-login-token',
    });

    expect(secure.readSecret).not.toHaveBeenCalled();
    expect(tauriFetch).toHaveBeenCalledTimes(2);
  });

  describe('versioned secret architecture', () => {
    it('removes the active alias and canonical duplicate with every secret generation', async () => {
      const { canonical, active } = seedConflictingV3Duplicates();

      expect(api.loadSessionById(ACCOUNT_ID)).toEqual(metadataOf(active));
      await expect(api.setActiveAccount(ACCOUNT_ID)).resolves.toEqual(active);
      expect(readV3().activeAccountId).toBe('legacy-alias');
      await expect(api.removeAccount(ACCOUNT_ID, canonical)).resolves.toBe(false);
      expect(Object.keys(readV3().accounts)).toEqual([ACCOUNT_ID, 'legacy-alias']);

      const persist = storage.setItem.getMockImplementation()!;
      storage.setItem.mockImplementation((key, value) => {
        if (key === V3_KEY) {
          expect(JSON.parse(storage.values.get(OUTBOX_KEY) ?? '[]')).toEqual(
            expect.arrayContaining(['generation-a', 'generation-b']),
          );
        }
        persist(key, value);
      });

      await expect(api.removeAccount(ACCOUNT_ID, active)).resolves.toBe(true);

      expect(readV3().accounts).toEqual({});
      expect(readV3().activeAccountId).toBeNull();
      expect(secure.secrets.has('generation-a')).toBe(false);
      expect(secure.secrets.has('generation-b')).toBe(false);
      expect(storage.values.has(OUTBOX_KEY)).toBe(false);
    });

    it('removes every duplicate and secret generation during logout', async () => {
      seedConflictingV3Duplicates();
      vi.mocked(tauriFetch).mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: {},
        json: async () => ({ success: true, data: {} }),
      } as unknown as Response);

      await expect(new api.NewApiClient(SITE, ACCOUNT_ID).logout()).resolves.toBeUndefined();

      expect(tauriFetch).toHaveBeenCalledTimes(1);
      expect(readV3().accounts).toEqual({});
      expect(readV3().activeAccountId).toBeNull();
      expect(secure.secrets.has('generation-a')).toBe(false);
      expect(secure.secrets.has('generation-b')).toBe(false);
      expect(storage.values.has(OUTBOX_KEY)).toBe(false);
    });

    it('removes every active identity duplicate when saveSession logs out', async () => {
      seedConflictingV3Duplicates();
      const persist = storage.setItem.getMockImplementation()!;
      let queuedAtCommit: string[] = [];
      storage.setItem.mockImplementation((key, value) => {
        if (key === V3_KEY) {
          queuedAtCommit = JSON.parse(storage.values.get(OUTBOX_KEY) ?? '[]') as string[];
        }
        persist(key, value);
      });

      await expect(api.saveSession(null)).resolves.toBeNull();

      expect(queuedAtCommit).toEqual(expect.arrayContaining(['generation-a', 'generation-b']));
      expect(readV3().accounts).toEqual({});
      expect(readV3().activeAccountId).toBeNull();
      expect(secure.deleteSecret).toHaveBeenCalledWith('generation-a');
      expect(secure.deleteSecret).toHaveBeenCalledWith('generation-b');
      expect(secure.secrets.has('generation-a')).toBe(false);
      expect(secure.secrets.has('generation-b')).toBe(false);
      expect(storage.values.has(OUTBOX_KEY)).toBe(false);
    });

    it.each(['refresh', 'login'] as const)(
      'collapses every duplicate generation when %s rotates the active identity',
      async (operation) => {
        const { active } = seedConflictingV3Duplicates();
        const next = operation === 'refresh'
          ? {
              ...active,
              access_token: 'refreshed-access',
              refresh_token: 'refreshed-refresh',
              session_id: 'refreshed-session',
            }
          : makeSession({
              access_token: 'fresh-login-access',
              refresh_token: 'fresh-login-refresh',
              session_id: 'fresh-login-session',
            });
        const persist = storage.setItem.getMockImplementation()!;
        let queuedAtCommit: string[] = [];
        storage.setItem.mockImplementation((key, value) => {
          if (key === V3_KEY) {
            queuedAtCommit = JSON.parse(storage.values.get(OUTBOX_KEY) ?? '[]') as string[];
          }
          persist(key, value);
        });

        const write = operation === 'refresh'
          ? api.storeSession(next, active)
          : api.saveSession(next);
        await expect(write).resolves.toEqual(next);

        const stored = readV3();
        expect(Object.keys(stored.accounts)).toEqual([ACCOUNT_ID]);
        expect(stored.activeAccountId).toBe(ACCOUNT_ID);
        expect(stored.accounts[ACCOUNT_ID].secret_key).toEqual(expect.any(String));
        expect(stored.accounts[ACCOUNT_ID].secret_key).not.toBe('generation-a');
        expect(stored.accounts[ACCOUNT_ID].secret_key).not.toBe('generation-b');
        expect(queuedAtCommit).toEqual(expect.arrayContaining([
          'generation-a',
          'generation-b',
          stored.accounts[ACCOUNT_ID].secret_key,
        ]));
        expect(secure.secrets.get(stored.accounts[ACCOUNT_ID].secret_key!)).toBe(secretOf(next));
        expect(secure.deleteSecret).toHaveBeenCalledWith('generation-a');
        expect(secure.deleteSecret).toHaveBeenCalledWith('generation-b');
        expect(secure.secrets.has('generation-a')).toBe(false);
        expect(secure.secrets.has('generation-b')).toBe(false);
        expect(storage.values.has(OUTBOX_KEY)).toBe(false);
      },
    );

    it.each(['refresh', 'login'] as const)(
      'preserves only the active generation when %s reuses the active identity',
      async (operation) => {
        const { active } = seedConflictingV3Duplicates();
        const next = operation === 'refresh'
          ? { ...active, access_expires_at: active.access_expires_at + 60 }
          : {
              ...active,
              access_token: '',
              refresh_token: '',
              session_id: '',
              access_expires_at: active.access_expires_at + 60,
            };
        const expected = { ...active, access_expires_at: active.access_expires_at + 60 };
        const persist = storage.setItem.getMockImplementation()!;
        let queuedAtCommit: string[] = [];
        storage.setItem.mockImplementation((key, value) => {
          if (key === V3_KEY) {
            queuedAtCommit = JSON.parse(storage.values.get(OUTBOX_KEY) ?? '[]') as string[];
          }
          persist(key, value);
        });

        const write = operation === 'refresh'
          ? api.storeSession(next, active)
          : api.saveSession(next);
        await expect(write).resolves.toEqual(expected);

        const stored = readV3();
        expect(Object.keys(stored.accounts)).toEqual([ACCOUNT_ID]);
        expect(stored.activeAccountId).toBe(ACCOUNT_ID);
        expect(stored.accounts[ACCOUNT_ID].secret_key).toBe('generation-b');
        expect(queuedAtCommit).toEqual(expect.arrayContaining(['generation-a']));
        expect(queuedAtCommit).not.toContain('generation-b');
        expect(secure.writeSecret).not.toHaveBeenCalled();
        expect(secure.secrets.get('generation-b')).toBe(secretOf(active));
        expect(secure.deleteSecret).toHaveBeenCalledWith('generation-a');
        expect(secure.deleteSecret).not.toHaveBeenCalledWith('generation-b');
        expect(secure.secrets.has('generation-a')).toBe(false);
        expect(storage.values.has(OUTBOX_KEY)).toBe(false);
      },
    );

    it('fails closed when any duplicate secret generation cannot be read', async () => {
      const { canonical, active } = seedConflictingV3Duplicates();
      secure.readSecret.mockImplementation(async (key: string) => {
        if (key === 'generation-a') throw new Error('keychain unavailable');
        return secure.secrets.get(key) ?? null;
      });

      await expect(api.removeAccount(ACCOUNT_ID, active)).rejects.toBeInstanceOf(
        api.SessionNetworkError,
      );

      expect(Object.keys(readV3().accounts)).toEqual([ACCOUNT_ID, 'legacy-alias']);
      expect(readV3().activeAccountId).toBe('legacy-alias');
      expect(secure.secrets.get('generation-a')).toBe(secretOf(canonical));
      expect(secure.secrets.has('generation-b')).toBe(true);
      expect(secure.deleteSecret).not.toHaveBeenCalled();
    });

    it('preserves conflicting v3 records when their secret generations differ', async () => {
      const first = makeSession({ secret_key: 'generation-a' });
      const second = makeSession({ secret_key: 'generation-b' });
      const raw = JSON.stringify({
        version: 3,
        activeAccountId: 'legacy-alias',
        accounts: {
          [ACCOUNT_ID]: metadataOf(first),
          'legacy-alias': metadataOf(second),
        },
      });
      storage.values.set(V3_KEY, raw);
      secure.secrets.set('generation-a', secretOf(first));
      secure.secrets.set('generation-b', secretOf(second));
      const locks = createLockManager();
      vi.stubGlobal('navigator', { locks });

      api.loadSession();
      await Promise.allSettled(locks.request.mock.results.map((result) => result.value));

      expect(storage.values.get(V3_KEY)).toBe(raw);
      expect(secure.secrets.get('generation-a')).toBe(secretOf(first));
      expect(secure.secrets.get('generation-b')).toBe(secretOf(second));
      expect(storage.values.has(OUTBOX_KEY)).toBe(false);
      expect(secure.deleteSecret).not.toHaveBeenCalled();
    });

    it('deduplicates the same v3 secret generation without queueing the selected key', async () => {
      const session = makeSession({ secret_key: 'shared-generation' });
      storage.values.set(
        V3_KEY,
        JSON.stringify({
          version: 3,
          activeAccountId: 'legacy-alias',
          accounts: {
            [ACCOUNT_ID]: metadataOf(session),
            'legacy-alias': metadataOf(session),
          },
        }),
      );
      secure.secrets.set('shared-generation', secretOf(session));
      const locks = createLockManager();
      vi.stubGlobal('navigator', { locks });

      api.loadSession();
      await Promise.allSettled(locks.request.mock.results.map((result) => result.value));

      expect(readV3().activeAccountId).toBe(ACCOUNT_ID);
      expect(Object.keys(readV3().accounts)).toEqual([ACCOUNT_ID]);
      expect(readV3().accounts[ACCOUNT_ID].secret_key).toBe('shared-generation');
      expect(secure.secrets.get('shared-generation')).toBe(secretOf(session));
      expect(storage.values.has(OUTBOX_KEY)).toBe(false);
      expect(secure.deleteSecret).not.toHaveBeenCalled();
    });

    it('persists an in-memory duplicate collapse for an unchanged storeSession', async () => {
      const session = makeSession({ secret_key: 'shared-generation' });
      storage.values.set(
        V3_KEY,
        JSON.stringify({
          version: 3,
          activeAccountId: 'legacy-alias',
          accounts: {
            [ACCOUNT_ID]: metadataOf(session),
            'legacy-alias': metadataOf(session),
          },
        }),
      );
      secure.secrets.set('shared-generation', secretOf(session));

      await expect(api.storeSession(session, session)).resolves.toEqual(session);

      const stored = readV3();
      expect(Object.keys(stored.accounts)).toEqual([ACCOUNT_ID]);
      expect(stored.activeAccountId).toBe(ACCOUNT_ID);
      expect(stored.accounts[ACCOUNT_ID].secret_key).toBe('shared-generation');
      expect(secure.writeSecret).not.toHaveBeenCalled();
      expect(secure.secrets.get('shared-generation')).toBe(secretOf(session));
    });

    it('deduplicates a missing selected generation using the canonical account id fallback', async () => {
      const session = makeSession();
      storage.values.set(
        V3_KEY,
        JSON.stringify({
          version: 3,
          activeAccountId: 'legacy-alias',
          accounts: {
            [ACCOUNT_ID]: metadataOf(session),
            'legacy-alias': metadataOf(session),
          },
        }),
      );
      secure.secrets.set(ACCOUNT_ID, secretOf(session));
      const locks = createLockManager();
      vi.stubGlobal('navigator', { locks });

      api.loadSession();
      await Promise.allSettled(locks.request.mock.results.map((result) => result.value));

      expect(readV3().activeAccountId).toBe(ACCOUNT_ID);
      expect(Object.keys(readV3().accounts)).toEqual([ACCOUNT_ID]);
      expect(readV3().accounts[ACCOUNT_ID].secret_key).toBeUndefined();
      expect(secure.secrets.get(ACCOUNT_ID)).toBe(secretOf(session));
      expect(storage.values.has(OUTBOX_KEY)).toBe(false);
      expect(secure.deleteSecret).not.toHaveBeenCalled();
    });

    it('rotates credentials into a fresh secret key and retires the legacy account key', async () => {
      const previous = makeSession();
      seedV3(previous);
      const updated = makeSession({ access_token: 'updated-token' });

      await api.storeSession(updated);

      const metadata = readV3().accounts[ACCOUNT_ID];
      expect(metadata.secret_key).toEqual(expect.any(String));
      expect(metadata.secret_key).not.toBe(ACCOUNT_ID);
      expect(secure.writeSecret).toHaveBeenCalledWith(metadata.secret_key, secretOf(updated));
      expect(secure.deleteSecret).toHaveBeenCalledWith(ACCOUNT_ID);
      expect(secure.secrets.has(ACCOUNT_ID)).toBe(false);
      expect(secure.secrets.get(metadata.secret_key!)).toBe(secretOf(updated));
    });

    it('queues the retired key before attempting deletion after metadata commit', async () => {
      const previous = makeSession();
      seedV3(previous);
      secure.deleteSecret.mockImplementationOnce(async (key: string) => {
        expect(JSON.parse(storage.values.get(OUTBOX_KEY)!)).toContain(key);
        secure.secrets.delete(key);
      });

      await api.storeSession(makeSession({ access_token: 'updated-token' }));

      expect(storage.values.has(OUTBOX_KEY)).toBe(false);
      expect(secure.secrets.has(ACCOUNT_ID)).toBe(false);
    });

    it('queues a new generation before writing so a crash cannot orphan it', async () => {
      const previous = makeSession();
      const updated = makeSession({ access_token: 'updated-token' });
      seedV3(previous);
      secure.writeSecret.mockImplementationOnce(async (key: string, value: string) => {
        expect(JSON.parse(storage.values.get(OUTBOX_KEY) ?? '[]')).toContain(key);
        secure.secrets.set(key, value);
      });

      await api.storeSession(updated);

      const metadata = readV3().accounts[ACCOUNT_ID];
      expect(secure.secrets.get(metadata.secret_key!)).toBe(secretOf(updated));
      expect(storage.values.has(OUTBOX_KEY)).toBe(false);
    });

    it('rotates even when a refreshed session still carries the previous secret key', async () => {
      const previous = makeSession();
      seedV3(previous);
      const refreshed = { ...previous, access_token: 'rotated-token', secret_key: ACCOUNT_ID };

      await api.storeSession(refreshed);

      const metadata = readV3().accounts[ACCOUNT_ID];
      expect(metadata.secret_key).toEqual(expect.any(String));
      expect(metadata.secret_key).not.toBe(ACCOUNT_ID);
      expect(secure.secrets.get(metadata.secret_key as string)).toBe(secretOf(refreshed));
      expect(secure.secrets.has(ACCOUNT_ID)).toBe(false);
    });

    it('queues both generations before a failed metadata commit and cleans only the new orphan', async () => {
      const previous = makeSession();
      seedV3(previous);
      const updated = makeSession({
        access_token: 'rotated-access',
        refresh_token: 'rotated-refresh',
        session_id: 'rotated-session',
      });
      const persist = storage.setItem.getMockImplementation()!;
      storage.setItem.mockImplementation((key, value) => {
        if (key === V3_KEY) throw new Error('metadata write failed');
        persist(key, value);
      });
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);

      await expect(api.storeSession(updated, previous)).resolves.toEqual(updated);
      expect(api.loadSession()).toEqual(updated);
      expect(api.loadSessionById(ACCOUNT_ID)).toEqual(updated);

      const queued = JSON.parse(storage.values.get(OUTBOX_KEY)!) as string[];
      expect(queued).toHaveLength(2);
      expect(queued).toEqual(expect.arrayContaining([ACCOUNT_ID, expect.any(String)]));
      const orphan = queued.find((key) => key !== ACCOUNT_ID)!;
      expect(secure.secrets.get(orphan)).toBe(secretOf(updated));
      expect(secure.secrets.get(ACCOUNT_ID)).toBe(secretOf(previous));
      expect(readV3().accounts[ACCOUNT_ID]).toEqual(metadataOf(previous));

      api.__resetSecureMigrationStateForTests();
      storage.setItem.mockImplementation(persist);
      await api.migrateLegacyAccountStore();

      expect(secure.secrets.has(orphan)).toBe(false);
      expect(secure.secrets.get(ACCOUNT_ID)).toBe(secretOf(previous));
      expect(storage.values.has(OUTBOX_KEY)).toBe(false);
    });

    it('aborts credential rotation before metadata commit when deletion intent cannot be persisted', async () => {
      const previous = makeSession();
      seedV3(previous);
      const updated = makeSession({
        access_token: 'rotated-access',
        refresh_token: 'rotated-refresh',
        session_id: 'rotated-session',
      });
      const persist = storage.setItem.getMockImplementation()!;
      storage.setItem.mockImplementation((key, value) => {
        if (key === OUTBOX_KEY) throw new Error('outbox write failed');
        persist(key, value);
      });
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);

      await expect(api.storeSession(updated, previous)).resolves.toEqual(updated);
      expect(api.loadSession()).toEqual(updated);
      expect(api.loadSessionById(ACCOUNT_ID)).toEqual(updated);

      expect(storage.setItem).not.toHaveBeenCalledWith(V3_KEY, expect.any(String));
      expect(secure.writeSecret).not.toHaveBeenCalled();
      expect(secure.deleteSecret).not.toHaveBeenCalledWith(ACCOUNT_ID);
      expect(secure.secrets.get(ACCOUNT_ID)).toBe(secretOf(previous));
      expect(readV3().accounts[ACCOUNT_ID]).toEqual(metadataOf(previous));
    });

    it('recovers a crash after rotation metadata commit by deleting only the retired key on restart', async () => {
      const previous = makeSession();
      seedV3(previous);
      const updated = makeSession({ access_token: 'updated-token' });
      const persist = storage.setItem.getMockImplementation()!;
      storage.setItem.mockImplementation((key, value) => {
        persist(key, value);
        if (key === V3_KEY) throw new Error('simulated crash after metadata commit');
      });

      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      await expect(api.storeSession(updated, previous)).resolves.toEqual(updated);
      expect(api.loadSession()).toEqual(updated);

      const metadata = readV3().accounts[ACCOUNT_ID];
      const newKey = metadata.secret_key!;
      expect(newKey).not.toBe(ACCOUNT_ID);
      expect(JSON.parse(storage.values.get(OUTBOX_KEY)!)).toEqual(
        expect.arrayContaining([ACCOUNT_ID, newKey]),
      );
      expect(secure.secrets.get(newKey)).toBe(secretOf(updated));
      expect(secure.secrets.get(ACCOUNT_ID)).toBe(secretOf(previous));

      api.__resetSecureMigrationStateForTests();
      storage.setItem.mockImplementation(persist);
      await api.migrateLegacyAccountStore();

      expect(secure.secrets.has(ACCOUNT_ID)).toBe(false);
      expect(secure.secrets.get(newKey)).toBe(secretOf(updated));
      expect(storage.values.has(OUTBOX_KEY)).toBe(false);
    });

    it('retries legacy account-key deletion on a later outbox flush', async () => {
      const previous = makeSession();
      seedV3(previous);
      const updated = makeSession({ access_token: 'updated-token' });
      secure.deleteSecret.mockRejectedValue(new Error('delete failed'));
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);

      await api.storeSession(updated);

      const metadata = readV3().accounts[ACCOUNT_ID];
      expect(metadata.secret_key).not.toBe(ACCOUNT_ID);
      expect(JSON.parse(storage.values.get(OUTBOX_KEY)!)).toEqual([ACCOUNT_ID]);
      expect(secure.secrets.get(ACCOUNT_ID)).toBe(secretOf(previous));
      expect(secure.secrets.get(metadata.secret_key!)).toBe(secretOf(updated));

      api.__resetSecureMigrationStateForTests();
      secure.deleteSecret.mockImplementation(async (key: string) => {
        secure.secrets.delete(key);
      });
      await api.migrateLegacyAccountStore();

      expect(secure.secrets.has(ACCOUNT_ID)).toBe(false);
      expect(secure.secrets.get(metadata.secret_key!)).toBe(secretOf(updated));
      expect(storage.values.has(OUTBOX_KEY)).toBe(false);
    });

    it('queues migrated generations before writing so a crash cannot orphan them', async () => {
      const session = makeSession();
      seedV2(session);
      secure.writeSecret.mockImplementationOnce(async (key: string, value: string) => {
        expect(JSON.parse(storage.values.get(OUTBOX_KEY) ?? '[]')).toContain(key);
        secure.secrets.set(key, value);
      });

      await expect(api.migrateLegacyAccountStore()).resolves.toEqual({
        secureWriteFailed: false,
        cleanupPending: false,
      });

      const metadata = readV3().accounts[ACCOUNT_ID];
      expect(secure.secrets.get(metadata.secret_key!)).toBe(secretOf(session));
      expect(storage.values.has(OUTBOX_KEY)).toBe(false);
    });

    it('aborts migration before metadata commit when deletion intent cannot be persisted', async () => {
      const session = makeSession();
      const original = seedV2(session);
      secure.secrets.set(ACCOUNT_ID, secretOf(session));
      const persist = storage.setItem.getMockImplementation()!;
      storage.setItem.mockImplementation((key, value) => {
        if (key === OUTBOX_KEY) throw new Error('outbox write failed');
        persist(key, value);
      });
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);

      await expect(api.migrateLegacyAccountStore()).resolves.toEqual({
        secureWriteFailed: true,
        cleanupPending: false,
      });

      expect(storage.setItem).not.toHaveBeenCalledWith(V3_KEY, expect.any(String));
      expect(secure.writeSecret).not.toHaveBeenCalled();
      expect(storage.values.get(V2_KEY)).toBe(original);
      expect(storage.values.has(V3_KEY)).toBe(false);
      expect(secure.secrets.get(ACCOUNT_ID)).toBe(secretOf(session));
    });

    it('recovers a crash after migration metadata commit by deleting only legacy keys on restart', async () => {
      const session = makeSession();
      seedV2(session);
      secure.secrets.set(ACCOUNT_ID, secretOf(session));
      const persist = storage.setItem.getMockImplementation()!;
      storage.setItem.mockImplementation((key, value) => {
        persist(key, value);
        if (key === V3_KEY) throw new Error('simulated crash after metadata commit');
      });
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);

      await expect(api.migrateLegacyAccountStore()).resolves.toEqual({
        secureWriteFailed: true,
        cleanupPending: false,
      });

      const metadata = readV3().accounts[ACCOUNT_ID];
      const newKey = metadata.secret_key!;
      expect(newKey).not.toBe(ACCOUNT_ID);
      expect(JSON.parse(storage.values.get(OUTBOX_KEY)!)).toEqual(
        expect.arrayContaining([ACCOUNT_ID, newKey]),
      );
      expect(secure.secrets.get(newKey)).toBe(secretOf(session));
      expect(secure.secrets.get(ACCOUNT_ID)).toBe(secretOf(session));

      api.__resetSecureMigrationStateForTests();
      storage.setItem.mockImplementation(persist);
      await expect(api.migrateLegacyAccountStore()).resolves.toEqual({
        secureWriteFailed: false,
        cleanupPending: false,
      });

      expect(secure.secrets.has(ACCOUNT_ID)).toBe(false);
      expect(secure.secrets.get(newKey)).toBe(secretOf(session));
      expect(storage.values.has(OUTBOX_KEY)).toBe(false);
    });

    it('retries a failed migration with a new generation while preserving the v2 credential', async () => {
      const session = makeSession();
      const original = seedV2(session);
      const persist = storage.setItem.getMockImplementation()!;
      let failMetadata = true;
      storage.setItem.mockImplementation((key, value) => {
        if (key === V3_KEY && failMetadata) {
          failMetadata = false;
          throw new Error('metadata write failed');
        }
        persist(key, value);
      });
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const migrate = api.migrateLegacyAccountStore;

      await expect(migrate()).resolves.toEqual({ secureWriteFailed: true, cleanupPending: false });
      expect(storage.values.get(V2_KEY)).toBe(original);
      const firstOrphan = (JSON.parse(storage.values.get(OUTBOX_KEY)!) as string[])[0];

      await expect(migrate()).resolves.toEqual({ secureWriteFailed: false, cleanupPending: false });

      const metadata = readV3().accounts[ACCOUNT_ID];
      expect(metadata.secret_key).toEqual(expect.any(String));
      expect(metadata.secret_key).not.toBe(firstOrphan);
      expect(secure.secrets.has(firstOrphan)).toBe(false);
      expect(secure.secrets.get(metadata.secret_key!)).toBe(secretOf(session));
      expect(secure.writeSecret).toHaveBeenCalledTimes(2);
    });

    it('never overwrites a newer generation when a stale migration is retried', async () => {
      const session = makeSession();
      seedV2(session);
      const persist = storage.setItem.getMockImplementation()!;
      let failMetadata = true;
      storage.setItem.mockImplementation((key, value) => {
        if (key === V3_KEY && failMetadata) {
          failMetadata = false;
          throw new Error('metadata write failed');
        }
        persist(key, value);
      });
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const migrate = api.migrateLegacyAccountStore;
      await migrate();
      const orphan = (JSON.parse(storage.values.get(OUTBOX_KEY)!) as string[])[0];

      const newer = makeSession({ access_token: 'newer-token' });
      const newerKey = 'newer-generation';
      secure.secrets.set(newerKey, secretOf(newer));
      storage.values.set(
        V3_KEY,
        JSON.stringify({
          version: 3,
          activeAccountId: ACCOUNT_ID,
          accounts: { [ACCOUNT_ID]: { ...metadataOf(newer), secret_key: newerKey } },
        }),
      );

      await expect(migrate()).resolves.toEqual({ secureWriteFailed: false, cleanupPending: false });

      expect(secure.writeSecret).toHaveBeenCalledTimes(1);
      expect(secure.secrets.get(newerKey)).toBe(secretOf(newer));
      expect(secure.secrets.has(orphan)).toBe(false);
      expect(readV3().accounts[ACCOUNT_ID].secret_key).toBe(newerKey);
    });

    it('classifies a missing request secret as expired without sending a request', async () => {
      const session = makeSession();
      seedV3(session);
      secure.secrets.delete(ACCOUNT_ID);

      await expect(new api.NewApiClient(SITE, ACCOUNT_ID).getSelf()).rejects.toBeInstanceOf(
        api.SessionExpiredError,
      );

      expect(tauriFetch).not.toHaveBeenCalled();
      expect(readV3().accounts[ACCOUNT_ID]).toEqual(metadataOf(session));
    });

    it.each(['missing', 'rejected'] as const)(
      'leaves the active account unchanged when the target secret is %s',
      async (failure) => {
        const active = makeSession();
        const target = makeSession({
          baseUrl: 'https://b.example',
          access_token: 'target-token',
          user: makeUser({ id: 8, username: 'bob' }),
        });
        const targetId = api.accountIdOf(target);
        storage.values.set(
          V3_KEY,
          JSON.stringify({
            version: 3,
            activeAccountId: ACCOUNT_ID,
            accounts: {
              [ACCOUNT_ID]: metadataOf(active),
              [targetId]: metadataOf(target),
            },
          }),
        );
        secure.secrets.set(ACCOUNT_ID, secretOf(active));
        if (failure === 'rejected') {
          secure.readSecret.mockImplementation(async (key: string) => {
            if (key === targetId) throw new Error('keychain unavailable');
            return secure.secrets.get(key) ?? null;
          });
        }

        await expect(api.setActiveAccount(targetId)).rejects.toBeInstanceOf(
          failure === 'missing' ? api.SessionExpiredError : api.SessionNetworkError,
        );

        expect(readV3().activeAccountId).toBe(ACCOUNT_ID);
        expect(secure.secrets.get(ACCOUNT_ID)).toBe(secretOf(active));
      },
    );

    it('allows metadata-only removal when the secret entry is missing', async () => {
      const session = makeSession();
      seedV3(session);
      secure.secrets.delete(ACCOUNT_ID);

      await expect(api.removeAccount(ACCOUNT_ID)).resolves.toBe(true);

      expect(secure.deleteSecret).toHaveBeenCalledWith(ACCOUNT_ID);
      expect(readV3().accounts).toEqual({});
    });

    it('still removes the local account during logout when its secret is missing', async () => {
      const session = makeSession();
      seedV3(session);
      secure.secrets.delete(ACCOUNT_ID);

      await expect(new api.NewApiClient(SITE, ACCOUNT_ID).logout()).resolves.toBeUndefined();

      expect(tauriFetch).not.toHaveBeenCalled();
      expect(readV3().accounts).toEqual({});
    });

    it('does not remove the local account during logout when the secret read is rejected', async () => {
      const session = makeSession();
      seedV3(session);
      secure.readSecret.mockRejectedValueOnce(new Error('keychain unavailable'));

      await expect(new api.NewApiClient(SITE, ACCOUNT_ID).logout()).rejects.toBeInstanceOf(
        api.SessionNetworkError,
      );

      expect(readV3().accounts[ACCOUNT_ID]).toEqual(metadataOf(session));
    });

    it('does not let profile or expiry changes block a removal CAS', async () => {
      const expected = makeSession({ access_expires_at: 1 });
      seedV3(expected);
      const latest = makeSession({
        access_expires_at: expected.access_expires_at + 3600,
        user: makeUser({ display_name: 'Alice Updated' }),
      });
      storage.values.set(
        V3_KEY,
        JSON.stringify({
          version: 3,
          activeAccountId: ACCOUNT_ID,
          accounts: { [ACCOUNT_ID]: metadataOf(latest) },
        }),
      );

      await expect(api.removeAccount(ACCOUNT_ID, expected)).resolves.toBe(true);

      expect(readV3().accounts).toEqual({});
    });

    it('returns false and preserves the account when removal CAS loses to new credentials', async () => {
      const expected = makeSession({ access_token: 'old-token' });
      seedV3(expected);
      secure.secrets.set(ACCOUNT_ID, secretOf(makeSession({ access_token: 'new-token' })));

      await expect(api.removeAccount(ACCOUNT_ID, expected)).resolves.toBe(false);

      expect(readV3().accounts[ACCOUNT_ID]).toEqual(metadataOf(expected));
      expect(secure.deleteSecret).not.toHaveBeenCalled();
    });

    it('surfaces a lost logout CAS while preserving the concurrent re-login', async () => {
      const previous = makeSession({ access_token: 'old-token' });
      seedV3(previous);
      let resolveResponse!: (response: Response) => void;
      vi.mocked(tauriFetch).mockReturnValueOnce(
        new Promise<Response>((resolve) => {
          resolveResponse = resolve;
        }),
      );
      const pending = new api.NewApiClient(SITE, ACCOUNT_ID).logout();
      await vi.waitFor(() => expect(tauriFetch).toHaveBeenCalledTimes(1));
      const reloggedIn = makeSession({ access_token: 'relogin-token' });
      await api.saveSession(reloggedIn);
      resolveResponse({
        ok: true,
        status: 200,
        headers: {},
        json: async () => ({ success: true, data: {} }),
      } as unknown as Response);

      await expect(pending).rejects.toBeInstanceOf(api.SessionNetworkError);

      expect(readV3().accounts[ACCOUNT_ID]).toEqual(metadataOf(reloggedIn));
      expect(secure.secrets.get(readV3().accounts[ACCOUNT_ID].secret_key!)).toBe(secretOf(reloggedIn));
    });

    it('retries queued secret deletions after a later successful secure mutation', async () => {
      const session = makeSession();
      seedV3(session);
      secure.deleteSecret.mockRejectedValue(new Error('delete failed'));

      await expect(api.removeAccount(ACCOUNT_ID)).rejects.toThrow(/could not be deleted/);
      expect(JSON.parse(storage.values.get(OUTBOX_KEY)!)).toEqual([ACCOUNT_ID]);
      expect(readV3().accounts).toEqual({});

      secure.deleteSecret.mockImplementation(async (key: string) => {
        secure.secrets.delete(key);
      });
      await api.saveSession(
        makeSession({
          baseUrl: 'https://b.example',
          access_token: 'other-token',
          user: makeUser({ id: 8, username: 'bob' }),
        }),
      );

      expect(secure.secrets.has(ACCOUNT_ID)).toBe(false);
      expect(storage.values.has(OUTBOX_KEY)).toBe(false);
    });

    it('maps structured migration status to distinct warning text', () => {
      const warning = (
        api as unknown as {
          secureStorageWarningText?: (status: {
            secureWriteFailed: boolean;
            cleanupPending: boolean;
          }) => string | null;
        }
      ).secureStorageWarningText;
      expect(warning).toBeTypeOf('function');
      expect(warning!({ secureWriteFailed: true, cleanupPending: false })).toMatch(/安全存储不可用/);
      expect(warning!({ secureWriteFailed: false, cleanupPending: true })).toMatch(/明文.*清理/);
      expect(warning!({ secureWriteFailed: false, cleanupPending: false })).toBeNull();
    });

    it('clears a secure-storage migration failure after a later successful save', async () => {
      const existing = makeSession();
      seedV2(existing);
      secure.writeSecret.mockRejectedValueOnce(new Error('keychain unavailable'));
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      await expect(api.migrateLegacyAccountStore()).resolves.toEqual({
        secureWriteFailed: true,
        cleanupPending: false,
      });
      expect(storage.values.get(PLAINTEXT_BLOCKED_KEY)).toBe('1');

      await api.saveSession(makeSession({ access_token: 'new-login-token' }));
      expect(storage.values.has(PLAINTEXT_BLOCKED_KEY)).toBe(false);
      await expect(api.migrateLegacyAccountStore()).resolves.toEqual({
        secureWriteFailed: false,
        cleanupPending: false,
      });
    });
  });
});
