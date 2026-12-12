import { emit } from '@tauri-apps/api/event';
import { fetch as tauriFetch } from '@tauri-apps/plugin-http';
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

const V2_KEY = 'newapi.accounts.v2';
const V3_KEY = 'newapi.accounts.v3';
const LEGACY_SESSION_KEY = 'newapi.session.v1';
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

function metadataOf(session: StoredSession): StoredSession {
  return {
    ...session,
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

describe('desktop secure session storage', () => {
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

    const migrate = (
      api as unknown as { migrateLegacyAccountStore: () => Promise<boolean> }
    ).migrateLegacyAccountStore;
    expect(migrate).toBeTypeOf('function');
    await expect(migrate()).resolves.toBe(true);

    expect(secure.writeSecret.mock.calls).toEqual([
      [ACCOUNT_ID, secretOf(first)],
      [secondId, secretOf(second)],
    ]);
    expect(storage.values.has(V2_KEY)).toBe(false);
    expect(readV3()).toEqual({
      version: 3,
      activeAccountId: ACCOUNT_ID,
      accounts: {
        [ACCOUNT_ID]: metadataOf(first),
        [secondId]: metadataOf(second),
      },
    });
    expect(emit).toHaveBeenCalledWith('accounts-changed', null);
  });

  it('preserves v2 unchanged and creates no v3 when a secure write fails', async () => {
    const session = makeSession();
    const original = seedV2(session);
    secure.writeSecret.mockRejectedValueOnce(new Error('keychain unavailable'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const migrate = (
      api as unknown as { migrateLegacyAccountStore: () => Promise<boolean> }
    ).migrateLegacyAccountStore;
    await expect(migrate()).resolves.toBe(false);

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

    const migrate = (
      api as unknown as { migrateLegacyAccountStore: () => Promise<boolean> }
    ).migrateLegacyAccountStore;
    await expect(migrate()).resolves.toBe(false);

    const activation = api.setActiveAccount(targetId);
    await expect(activation).rejects.toBeInstanceOf(api.SessionNetworkError);
    await expect(activation).rejects.toThrow(/plaintext account storage/i);

    expect(storage.values.get(V2_KEY)).toBe(original);
    expect(storage.values.has(V3_KEY)).toBe(false);
    expect(storage.setItem).not.toHaveBeenCalled();
  });

  it('rejects account removal after a failed secure migration without deleting secrets or rewriting v2', async () => {
    const active = makeSession();
    const other = makeSession({
      baseUrl: 'https://b.example',
      access_token: 'second-access',
      user: makeUser({ id: 9, username: 'bob' }),
    });
    const otherId = api.accountIdOf(other);
    const original = seedV2Accounts(ACCOUNT_ID, {
      [ACCOUNT_ID]: active,
      [otherId]: other,
    });
    secure.writeSecret
      .mockImplementationOnce(async (key: string, value: string) => {
        secure.secrets.set(key, value);
      })
      .mockRejectedValueOnce(new Error('keychain unavailable'));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const migrate = (
      api as unknown as { migrateLegacyAccountStore: () => Promise<boolean> }
    ).migrateLegacyAccountStore;
    await expect(migrate()).resolves.toBe(false);
    expect(secure.secrets.has(ACCOUNT_ID)).toBe(true);

    const removal = api.removeAccount(ACCOUNT_ID);
    await expect(removal).rejects.toBeInstanceOf(api.SessionNetworkError);
    await expect(removal).rejects.toThrow(/plaintext account storage/i);

    expect(secure.deleteSecret).not.toHaveBeenCalled();
    expect(secure.secrets.has(ACCOUNT_ID)).toBe(true);
    expect(storage.values.get(V2_KEY)).toBe(original);
    expect(storage.values.has(V3_KEY)).toBe(false);
    expect(storage.setItem).not.toHaveBeenCalled();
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

    const migrate = (
      api as unknown as { migrateLegacyAccountStore: () => Promise<boolean> }
    ).migrateLegacyAccountStore;
    await expect(migrate()).resolves.toBe(false);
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

    const migrate = (
      api as unknown as { migrateLegacyAccountStore: () => Promise<boolean> }
    ).migrateLegacyAccountStore;
    await expect(migrate()).resolves.toBe(false);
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

    const migrate = (
      api as unknown as { migrateLegacyAccountStore: () => Promise<boolean> }
    ).migrateLegacyAccountStore;
    await expect(migrate()).resolves.toBe(false);
    await expect(migrate()).resolves.toBe(true);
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

    const migrate = (
      api as unknown as { migrateLegacyAccountStore: () => Promise<boolean> }
    ).migrateLegacyAccountStore;
    await expect(migrate()).resolves.toBe(true);

    expect(secure.writeSecret).toHaveBeenCalledWith(ACCOUNT_ID, secretOf(session));
    expect(storage.values.has(LEGACY_SESSION_KEY)).toBe(false);
    expect(storage.values.has(V2_KEY)).toBe(false);
    expect(readV3().accounts[ACCOUNT_ID]).toEqual(metadataOf(session));
  });

  it('uses an existing v3 store without rewriting secure secrets', async () => {
    const session = makeSession();
    seedV3(session);
    storage.values.set(V2_KEY, JSON.stringify({ version: 2, activeAccountId: null, accounts: {} }));

    const migrate = (
      api as unknown as { migrateLegacyAccountStore: () => Promise<boolean> }
    ).migrateLegacyAccountStore;
    await expect(migrate()).resolves.toBe(true);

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

    const migrate = (
      api as unknown as { migrateLegacyAccountStore: () => Promise<boolean> }
    ).migrateLegacyAccountStore;
    await expect(migrate()).resolves.toBe(true);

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

    const migrate = (
      api as unknown as { migrateLegacyAccountStore: () => Promise<boolean> }
    ).migrateLegacyAccountStore;
    await expect(migrate()).resolves.toBe(false);

    expect(storage.values.has(V2_KEY)).toBe(true);
    expect(storage.values.has(LEGACY_SESSION_KEY)).toBe(false);
    expect(readV3().accounts[ACCOUNT_ID]).toEqual(metadataOf(session));
    expect(warn).toHaveBeenCalled();

    await expect(migrate()).resolves.toBe(true);
    expect(storage.values.has(V2_KEY)).toBe(false);
    expect(storage.values.has(LEGACY_SESSION_KEY)).toBe(false);
  });

  it('removes both plaintext keys after a successful v2 migration', async () => {
    const session = makeSession();
    seedV2(session);
    storage.values.set(LEGACY_SESSION_KEY, JSON.stringify(session));

    const migrate = (
      api as unknown as { migrateLegacyAccountStore: () => Promise<boolean> }
    ).migrateLegacyAccountStore;
    await expect(migrate()).resolves.toBe(true);

    expect(storage.values.has(V2_KEY)).toBe(false);
    expect(storage.values.has(LEGACY_SESSION_KEY)).toBe(false);
    expect(readV3().accounts[ACCOUNT_ID]).toEqual(metadataOf(session));
  });

  it('stores a new session secret separately from v3 metadata', async () => {
    const session = makeSession();

    await api.saveSession(session);

    expect(secure.writeSecret).toHaveBeenCalledWith(ACCOUNT_ID, secretOf(session));
    expect(storage.values.has(V2_KEY)).toBe(false);
    expect(readV3().accounts[ACCOUNT_ID]).toEqual(metadataOf(session));
    expect(storage.values.get(V3_KEY)).not.toContain('access-token');
    expect(storage.values.get(V3_KEY)).not.toContain('refresh-token');
    expect(storage.values.get(V3_KEY)).not.toContain('session-id');
  });

  it('does not create v3 metadata when a new session secure write fails', async () => {
    secure.writeSecret.mockRejectedValueOnce(new Error('keychain unavailable'));

    await expect(api.saveSession(makeSession())).rejects.toThrow();

    expect(storage.values.has(V3_KEY)).toBe(false);
    expect(storage.values.has(V2_KEY)).toBe(false);
  });

  it('preserves v2 when migration succeeds but the new login secret write fails', async () => {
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

    await expect(api.saveSession(login)).rejects.toThrow();

    expect(storage.values.get(V2_KEY)).toBe(original);
    expect(storage.values.has(V3_KEY)).toBe(false);
  });

  it('blocks plaintext normalization after a secure account-store write fails', async () => {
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

    await expect(api.saveSession(login)).rejects.toThrow();
    expect(api.loadSession()).toEqual(existing);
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

    expect(secure.writeSecret).toHaveBeenCalledWith(ACCOUNT_ID, secretOf(session));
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

    expect(secure.writeSecret).toHaveBeenCalledWith(ACCOUNT_ID, secretOf(session));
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

    expect(secure.writeSecret).toHaveBeenCalledWith(ACCOUNT_ID, secretOf(session));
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

  it('restores the known secure backup when an updated credential write fails', async () => {
    const session = makeSession();
    const updated = makeSession({ access_token: 'updated-token' });
    seedV3(session);
    secure.writeSecret.mockRejectedValueOnce(new Error('write failed'));

    await expect(api.storeSession(updated)).rejects.toThrow('write failed');

    expect(secure.writeSecret).toHaveBeenNthCalledWith(1, ACCOUNT_ID, secretOf(updated));
    expect(secure.writeSecret).toHaveBeenNthCalledWith(2, ACCOUNT_ID, secretOf(session));
    expect(secure.deleteSecret).not.toHaveBeenCalled();
    expect(secure.secrets.get(ACCOUNT_ID)).toBe(secretOf(session));
    expect(readV3().accounts[ACCOUNT_ID]).toEqual(metadataOf(session));
  });

  it('keeps the secure secret when deletion metadata persistence fails', async () => {
    const session = makeSession();
    seedV3(session);
    storage.setItem.mockImplementationOnce(() => {
      throw new Error('metadata write failed');
    });

    await expect(api.removeAccount(ACCOUNT_ID)).rejects.toThrow('metadata write failed');

    expect(secure.deleteSecret).not.toHaveBeenCalled();
    expect(secure.writeSecret).not.toHaveBeenCalled();
    expect(secure.secrets.get(ACCOUNT_ID)).toBe(secretOf(session));
    expect(readV3().accounts[ACCOUNT_ID]).toEqual(metadataOf(session));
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

  it('normalizes a missing legacy v2 expiry instead of rejecting the store', async () => {
    const legacy = makeSession();
    Reflect.deleteProperty(legacy, 'access_expires_at');
    seedV2(legacy);

    expect(api.loadSession()).toEqual({ ...legacy, access_expires_at: 0 });

    const migrate = (
      api as unknown as { migrateLegacyAccountStore: () => Promise<boolean> }
    ).migrateLegacyAccountStore;
    await expect(migrate()).resolves.toBe(true);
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
      metadataOf(makeSession({ access_token: 'verified-token', access_expires_at: 0 })),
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
        metadataOf(makeSession({ access_token: 'login-token', access_expires_at: 0 })),
      );
    },
  );
});
