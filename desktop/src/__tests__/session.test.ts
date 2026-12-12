import { fetch as tauriFetch } from '@tauri-apps/plugin-http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  __resetRefreshCoordinatorForTests,
  __resetSecureMigrationStateForTests,
  NewApiClient,
  RateLimitError,
  SessionExpiredError,
  SessionNetworkError,
  accountIdOf,
  isSameAccount,
  listAccounts,
  loadSession,
  loadSessionById,
  refreshAccountSecret,
  removeAccount,
  saveSession,
  setActiveAccount,
  storeSession,
  type StoredSession,
} from '../api';

const secure = vi.hoisted(() => ({
  secrets: new Map<string, string>(),
  readSecret: vi.fn(),
  writeSecret: vi.fn(),
  deleteSecret: vi.fn(),
}));

vi.mock('../secure-store', () => secure);
vi.mock('@tauri-apps/plugin-http', () => ({ fetch: vi.fn() }));
vi.mock('../rate-limit', () => ({
  acquireSlot: vi.fn().mockResolvedValue(undefined),
  noteLimited: vi.fn(),
  noteServed: vi.fn(),
  releaseSlot: vi.fn(),
}));
import type { SelfUser } from '../types';

const ACCOUNTS_V2_KEY = 'newapi.accounts.v2';
const ACCOUNTS_V3_KEY = 'newapi.accounts.v3';
const LEGACY_SESSION_KEY = 'newapi.session.v1';
const SITE = 'https://a.example';
const CANONICAL_ID = `${SITE}|7`;

type AccountStoreFixture = {
  version: 2 | 3;
  activeAccountId: string | null;
  accounts: Record<string, StoredSession>;
};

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
    access_token: 'token',
    access_expires_at: 1,
    user: makeUser(),
    ...overrides,
  };
}

const secretKeysByPayload = new Map<string, string>();

function secretPayloadOf(session: StoredSession): string {
  return JSON.stringify({
    access_token: session.access_token,
    refresh_token: session.refresh_token ?? '',
    session_id: session.session_id ?? '',
  });
}

function metadataOf(session: StoredSession): StoredSession {
  const secretKey = session.secret_key ?? secretKeysByPayload.get(secretPayloadOf(session));
  return {
    ...session,
    access_token: '',
    refresh_token: '',
    session_id: '',
    ...(secretKey ? { secret_key: secretKey } : {}),
  };
}

function makeResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers,
    json: async () => body,
  } as unknown as Response;
}

function createMockLockManager() {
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
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function withoutUserId(session: StoredSession): StoredSession {
  if (session.user) {
    Reflect.deleteProperty(session.user, 'id');
  }
  return session;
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

let storage: ReturnType<typeof createStorage>;

beforeEach(() => {
  __resetSecureMigrationStateForTests();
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
  vi.stubGlobal('localStorage', storage);
  vi.stubGlobal('navigator', { locks: createMockLockManager() });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function seedAccountStore(store: AccountStoreFixture): void {
  storage.values.set(ACCOUNTS_V2_KEY, JSON.stringify(store));
}

function seedActiveSession(session: StoredSession): void {
  const accountId = accountIdOf(session);
  seedAccountStore({
    version: 2,
    activeAccountId: accountId,
    accounts: { [accountId]: session },
  });
}

function readStoredAccountStore(): AccountStoreFixture {
  const raw = storage.values.get(ACCOUNTS_V3_KEY) ?? storage.values.get(ACCOUNTS_V2_KEY);
  if (!raw) {
    throw new Error('account store was not persisted');
  }
  return JSON.parse(raw) as AccountStoreFixture;
}

describe('account identity', () => {
  it('does not merge the same user id from different sites', () => {
    expect(isSameAccount(makeSession(), makeSession({ baseUrl: 'https://b.example' }))).toBe(false);
  });

  it('normalizes trailing slashes before comparing sites', () => {
    expect(accountIdOf(makeSession({ baseUrl: `${SITE}///` }))).toBe(CANONICAL_ID);
  });

  it('compares user ids on the same site even when usernames change', () => {
    const renamed = makeSession({ user: makeUser({ username: 'renamed' }) });
    expect(isSameAccount(makeSession(), renamed)).toBe(true);
    expect(isSameAccount(makeSession(), makeSession({ user: makeUser({ id: 8 }) }))).toBe(false);
  });

  it('falls back to site and username only when an id is missing', () => {
    const legacy = withoutUserId(makeSession({ baseUrl: `${SITE}///` }));
    const refreshed = makeSession();
    expect(isSameAccount(legacy, refreshed)).toBe(true);
    expect(isSameAccount(legacy, makeSession({ baseUrl: 'https://b.example' }))).toBe(false);
    expect(isSameAccount(legacy, makeSession({ user: makeUser({ username: 'bob' }) }))).toBe(false);
  });
});

describe('account store migration', () => {
  it('preserves non-equivalent legacy sessions that collide on canonical identity', async () => {
    const first = makeSession({ access_token: 'first-token', user: makeUser({ username: 'alice' }) });
    const second = makeSession({ access_token: 'second-token', user: makeUser({ username: 'alice-old' }) });
    const original: AccountStoreFixture = {
      version: 2,
      activeAccountId: `${SITE}|alice`,
      accounts: {
        [`${SITE}|alice`]: first,
        [`${SITE}|alice-old`]: second,
      },
    };
    seedAccountStore(original);

    const accounts = listAccounts();

    expect(accounts.map((session) => session.access_token).sort()).toEqual(['first-token', 'second-token']);
    expect(readStoredAccountStore()).toEqual(original);
    expect(storage.setItem).not.toHaveBeenCalled();
    expect(loadSessionById(CANONICAL_ID)?.access_token).toBe('first-token');
    await expect(setActiveAccount(CANONICAL_ID)).resolves.toEqual(first);
    expect(storage.setItem).not.toHaveBeenCalled();
  });

  it('deduplicates equivalent entries and prefers the active legacy entry inside the Web Lock', async () => {
    const active = makeSession();
    const duplicate = makeSession({ baseUrl: `${SITE}/` });
    seedAccountStore({
      version: 2,
      activeAccountId: `${SITE}|alice`,
      accounts: {
        [`${SITE}|alice`]: active,
        [`${SITE}|alice-old`]: duplicate,
      },
    });
    const locks = createMockLockManager();
    vi.stubGlobal('navigator', { locks });

    const accounts = listAccounts();

    expect(accounts).toHaveLength(1);
    expect(accounts[0].baseUrl).toBe(SITE);
    expect(storage.setItem).not.toHaveBeenCalled();
    expect(locks.request).toHaveBeenCalledWith('newapi-account-store', expect.any(Function));
    await vi.waitFor(() => {
      expect(readStoredAccountStore()).toEqual({
        version: 2,
        activeAccountId: CANONICAL_ID,
        accounts: { [CANONICAL_ID]: active },
      });
    });
  });

  it('persists a legacy single session through the account-store Web Lock', async () => {
    const legacy = makeSession({ access_token: 'legacy-token' });
    storage.values.set(LEGACY_SESSION_KEY, JSON.stringify(legacy));
    const locks = createMockLockManager();
    vi.stubGlobal('navigator', { locks });

    expect(loadSession()).toEqual(legacy);
    expect(storage.setItem).not.toHaveBeenCalled();
    expect(storage.removeItem).not.toHaveBeenCalled();

    await vi.waitFor(() => {
      expect(readStoredAccountStore()).toEqual({
        version: 2,
        activeAccountId: CANONICAL_ID,
        accounts: { [CANONICAL_ID]: legacy },
      });
    });
    expect(storage.values.has(LEGACY_SESSION_KEY)).toBe(false);
  });

  it('keeps legacy migration in memory without writing when Web Locks is unavailable', () => {
    const legacy = makeSession({ access_token: 'legacy-token' });
    storage.values.set(LEGACY_SESSION_KEY, JSON.stringify(legacy));
    vi.stubGlobal('navigator', {});

    expect(loadSession()).toEqual(legacy);
    expect(storage.setItem).not.toHaveBeenCalled();
    expect(storage.removeItem).not.toHaveBeenCalled();
    expect(storage.values.has(ACCOUNTS_V2_KEY)).toBe(false);
  });

  it('does not overwrite newer state with a stale scheduled key migration', async () => {
    const active = makeSession();
    seedAccountStore({
      version: 2,
      activeAccountId: `${SITE}|alice`,
      accounts: {
        [`${SITE}|alice`]: active,
        [`${SITE}|alice-old`]: makeSession({ baseUrl: `${SITE}/` }),
      },
    });
    const locks = createMockLockManager();
    vi.stubGlobal('navigator', { locks });

    listAccounts();
    const newer = makeSession({ access_token: 'newer-token' });
    seedActiveSession(newer);

    expect(locks.request).toHaveBeenCalledTimes(1);
    await locks.request.mock.results[0].value;
    expect(storage.setItem).not.toHaveBeenCalled();
    expect(loadSession()).toEqual(newer);
    expect(readStoredAccountStore().accounts[CANONICAL_ID]).toEqual(newer);
  });

  it('does not overwrite newer state or remove legacy data with a stale scheduled session migration', async () => {
    const legacy = makeSession({ access_token: 'legacy-token' });
    storage.values.set(LEGACY_SESSION_KEY, JSON.stringify(legacy));
    const locks = createMockLockManager();
    vi.stubGlobal('navigator', { locks });

    loadSession();
    const newer = makeSession({ access_token: 'newer-token' });
    seedActiveSession(newer);

    expect(locks.request).toHaveBeenCalledTimes(1);
    await locks.request.mock.results[0].value;
    expect(storage.setItem).not.toHaveBeenCalled();
    expect(storage.removeItem).not.toHaveBeenCalled();
    expect(loadSession()).toEqual(newer);
    expect(storage.values.get(LEGACY_SESSION_KEY)).toBe(JSON.stringify(legacy));
  });

  it('does not fall back to the legacy single-session path when locked migration persistence fails', async () => {
    const stored = makeSession({ access_token: 'stored-token' });
    const other = makeSession({
      baseUrl: 'https://b.example',
      access_token: 'other-token',
      user: makeUser({ id: 9, username: 'bob' }),
    });
    const original: AccountStoreFixture = {
      version: 2,
      activeAccountId: `${SITE}|alice`,
      accounts: {
        [`${SITE}|alice`]: stored,
        [`https://b.example|9`]: other,
      },
    };
    seedAccountStore(original);
    storage.values.set(LEGACY_SESSION_KEY, JSON.stringify(makeSession({ access_token: 'legacy-token' })));
    storage.setItem.mockImplementationOnce(() => {
      throw new Error('storage full');
    });

    expect(listAccounts()).toEqual([stored, other]);
    expect(storage.getItem).not.toHaveBeenCalledWith(LEGACY_SESSION_KEY);
    expect(readStoredAccountStore()).toEqual(original);
    await vi.waitFor(() => expect(storage.setItem).toHaveBeenCalledTimes(1));
    expect(readStoredAccountStore()).toEqual(original);
  });
});

describe('account store compatibility', () => {
  it('remaps an active legacy entry when a refresh gains a user id', async () => {
    const legacy = withoutUserId(makeSession({ access_token: 'old-token' }));
    seedAccountStore({
      version: 2,
      activeAccountId: `${SITE}|alice`,
      accounts: { [`${SITE}|alice`]: legacy },
    });
    const refreshed = makeSession({ access_token: 'new-token' });

    await storeSession(refreshed);

    expect(listAccounts()).toEqual([metadataOf(refreshed)]);
    expect(loadSession()).toEqual(metadataOf(refreshed));
    expect(readStoredAccountStore()).toEqual({
      version: 3,
      activeAccountId: CANONICAL_ID,
      accounts: { [CANONICAL_ID]: metadataOf(refreshed) },
    });
  });

  it('preserves an ambiguous legacy store when secure migration cannot represent its collisions', async () => {
    const active = makeSession({ access_token: 'active-token', user: makeUser({ username: 'alice' }) });
    const preserved = makeSession({ access_token: 'preserved-token', user: makeUser({ username: 'alice-old' }) });
    const original: AccountStoreFixture = {
      version: 2,
      activeAccountId: `${SITE}|alice`,
      accounts: {
        [`${SITE}|alice`]: active,
        [`${SITE}|alice-old`]: preserved,
      },
    };
    seedAccountStore(original);
    const raw = storage.values.get(ACCOUNTS_V2_KEY);
    const refreshed = makeSession({ access_token: 'refreshed-token', user: makeUser({ username: 'alice' }) });

    await expect(storeSession(refreshed)).rejects.toBeInstanceOf(SessionNetworkError);

    expect(storage.values.get(ACCOUNTS_V2_KEY)).toBe(raw);
    expect(storage.values.has(ACCOUNTS_V3_KEY)).toBe(false);
    expect(readStoredAccountStore()).toEqual(original);
  });

  it('finds a preserved legacy entry by canonical identity when activating it', async () => {
    const first = makeSession({ access_token: 'first-token', user: makeUser({ username: 'alice' }) });
    const second = makeSession({ access_token: 'second-token', user: makeUser({ username: 'alice-old' }) });
    const other = makeSession({ baseUrl: 'https://b.example', access_token: 'other-token' });
    seedAccountStore({
      version: 2,
      activeAccountId: `${SITE}|bob`,
      accounts: {
        [`${SITE}|alice`]: first,
        [`${SITE}|alice-old`]: second,
        [`${SITE}|bob`]: other,
      },
    });

    await expect(setActiveAccount(CANONICAL_ID)).resolves.toEqual(first);
    expect(loadSession()).toEqual(first);
    expect(readStoredAccountStore().activeAccountId).toBe(`${SITE}|alice`);
    expect(Object.keys(readStoredAccountStore().accounts)).toHaveLength(3);
  });

  it('removes one preserved legacy entry by canonical identity without discarding its collision', async () => {
    const active = makeSession({ access_token: 'active-token', user: makeUser({ username: 'alice' }) });
    const preserved = makeSession({ access_token: 'preserved-token', user: makeUser({ username: 'alice-old' }) });
    seedAccountStore({
      version: 2,
      activeAccountId: `${SITE}|alice`,
      accounts: {
        [`${SITE}|alice`]: active,
        [`${SITE}|alice-old`]: preserved,
      },
    });

    await removeAccount(CANONICAL_ID);

    expect(readStoredAccountStore()).toEqual({
      version: 2,
      activeAccountId: `${SITE}|alice-old`,
      accounts: { [`${SITE}|alice-old`]: preserved },
    });
  });
});

describe('account store locking', () => {
  it('serializes every account mutation through the shared Web Lock', async () => {
    const first = makeSession({ access_token: 'first-token' });
    const second = makeSession({
      baseUrl: 'https://b.example',
      access_token: 'second-token',
      user: makeUser({ id: 9, username: 'bob' }),
    });
    const third = makeSession({
      baseUrl: 'https://c.example',
      access_token: 'third-token',
      user: makeUser({ id: 10, username: 'carol' }),
    });
    const fourth = makeSession({
      baseUrl: 'https://d.example',
      access_token: 'fourth-token',
      user: makeUser({ id: 11, username: 'dave' }),
    });
    seedAccountStore({
      version: 2,
      activeAccountId: CANONICAL_ID,
      accounts: {
        [CANONICAL_ID]: first,
        [accountIdOf(second)]: second,
      },
    });
    const locks = createMockLockManager();
    vi.stubGlobal('navigator', { locks });
    const blockerEntered = deferred<void>();
    const releaseBlocker = deferred<void>();
    const blocker = locks.request('newapi-account-store', async () => {
      blockerEntered.resolve();
      await releaseBlocker.promise;
    });
    await blockerEntered.promise;

    const mutations = [
      saveSession(third),
      storeSession(fourth),
      setActiveAccount(CANONICAL_ID),
      removeAccount(accountIdOf(second)),
    ];

    try {
      await vi.waitFor(() => expect(locks.request).toHaveBeenCalledTimes(5));
      expect(locks.request.mock.calls.map(([name]) => name)).toEqual(
        Array(5).fill('newapi-account-store'),
      );
      expect(storage.setItem).not.toHaveBeenCalled();
      expect(readStoredAccountStore().accounts[CANONICAL_ID]).toEqual(first);
    } finally {
      releaseBlocker.resolve();
      await blocker;
    }

    await Promise.all(mutations);

    expect(readStoredAccountStore()).toEqual({
      version: 3,
      activeAccountId: CANONICAL_ID,
      accounts: {
        [CANONICAL_ID]: metadataOf(first),
        [accountIdOf(third)]: metadataOf(third),
        [accountIdOf(fourth)]: metadataOf(fourth),
      },
    });
  });

  it.each(['is unavailable', 'rejects before entry'] as const)(
    'fails closed without writing when the account-store Web Lock %s',
    async (lockFailure) => {
      const session = makeSession();
      seedActiveSession(session);
      const locks = createMockLockManager();
      if (lockFailure === 'is unavailable') {
        vi.stubGlobal('navigator', {});
      } else {
        locks.request.mockRejectedValue(new Error('Web Locks unavailable'));
        vi.stubGlobal('navigator', { locks });
      }
      const mutations: Array<() => Promise<unknown>> = [
        () => storeSession(makeSession({ access_token: 'new-token' })),
        () => saveSession(makeSession({ access_token: 'new-token' })),
        () => setActiveAccount(CANONICAL_ID),
        () => removeAccount(CANONICAL_ID),
      ];

      for (const mutate of mutations) {
        const result = Promise.resolve().then(mutate);
        await expect(result).rejects.toBeInstanceOf(SessionNetworkError);
        await expect(result).rejects.toThrow(/Web Locks/i);
      }

      expect(storage.setItem).not.toHaveBeenCalled();
      expect(loadSession()).toEqual(session);
    },
  );
});

describe('logout coordination', () => {
  beforeEach(() => {
    vi.mocked(tauriFetch).mockReset();
    vi.stubGlobal('window', { setTimeout, clearTimeout });
  });

  it.each(['explicit', 'implicit'] as const)(
    'does not delete a concurrent re-login when %s account logout removal is deferred',
    async (mode) => {
      const session = makeSession({
        access_token: 'old-token',
        access_expires_at: Math.floor(Date.now() / 1000) + 3600,
        refresh_token: 'old-refresh-token',
        session_id: 'old-session',
      });
      const reloggedIn = makeSession({
        access_token: 'relogin-token',
        access_expires_at: Math.floor(Date.now() / 1000) + 7200,
        refresh_token: 'relogin-refresh-token',
        session_id: 'relogin-session',
      });
      seedActiveSession(session);
      const response = deferred<Response>();
      vi.mocked(tauriFetch).mockReturnValueOnce(response.promise);
      const client =
        mode === 'explicit' ? new NewApiClient(SITE, CANONICAL_ID) : new NewApiClient(SITE);

      const pending = client.logout();
      await vi.waitFor(() => expect(tauriFetch).toHaveBeenCalledTimes(1));
      await saveSession(reloggedIn);
      response.resolve(makeResponse(200, { success: true, data: {} }));
      await expect(pending).rejects.toThrow('Account changed during logout');

      expect(loadSession()).toEqual(metadataOf(reloggedIn));
      expect(readStoredAccountStore().accounts[CANONICAL_ID]).toEqual(metadataOf(reloggedIn));
    },
  );

  it.each(['explicit', 'implicit'] as const)(
    'preserves a queued re-login when %s account logout captures no session',
    async (mode) => {
      const reloggedIn = makeSession({
        access_token: 'relogin-token',
        access_expires_at: Math.floor(Date.now() / 1000) + 7200,
        refresh_token: 'relogin-refresh-token',
        session_id: 'relogin-session',
      });
      const locks = createMockLockManager();
      vi.stubGlobal('navigator', { locks });
      const blockerEntered = deferred<void>();
      const releaseBlocker = deferred<void>();
      const blocker = locks.request('newapi-account-store', async () => {
        blockerEntered.resolve();
        await releaseBlocker.promise;
      });
      await blockerEntered.promise;

      const relogin = saveSession(reloggedIn);
      await vi.waitFor(() => expect(locks.request).toHaveBeenCalledTimes(2));
      const client =
        mode === 'explicit' ? new NewApiClient(SITE, CANONICAL_ID) : new NewApiClient(SITE);
      const pendingLogout = client.logout();

      releaseBlocker.resolve();
      await Promise.all([blocker, relogin, pendingLogout]);

      expect(loadSession()).toEqual(metadataOf(reloggedIn));
      expect(readStoredAccountStore().accounts[CANONICAL_ID]).toEqual(metadataOf(reloggedIn));
      expect(tauriFetch).not.toHaveBeenCalled();
    },
  );
});

describe('refresh coordination', () => {
  const refreshFailures = [
    {
      name: 'network error',
      respond: () => Promise.reject(new Error('offline')),
    },
    {
      name: '5xx response',
      respond: () => Promise.resolve(makeResponse(503, { success: false, message: 'Unavailable' })),
    },
    {
      name: 'timeout response',
      respond: () => Promise.resolve(makeResponse(408, { success: false, message: 'Request Timeout' })),
    },
    {
      name: '403 response',
      respond: () => Promise.resolve(makeResponse(403, { success: false, message: 'Forbidden' })),
    },
    {
      name: '404 response',
      respond: () => Promise.resolve(makeResponse(404, { success: false, message: 'Not Found' })),
    },
    {
      name: '405 response',
      respond: () => Promise.resolve(makeResponse(405, { success: false, message: 'Method Not Allowed' })),
    },
    {
      name: '409 response',
      respond: () => Promise.resolve(makeResponse(409, { success: false, message: 'Conflict' })),
    },
  ];

  beforeEach(() => {
    __resetRefreshCoordinatorForTests();
    vi.mocked(tauriFetch).mockReset();
    vi.stubGlobal('window', { setTimeout, clearTimeout });
    vi.stubGlobal('navigator', { locks: createMockLockManager() });
  });

  it('shares one refresh promise for the same account', async () => {
    let calls = 0;
    const refreshed = makeSession({ access_token: 'new-token' });
    const refresh = async () => {
      calls += 1;
      await new Promise((resolve) => setTimeout(resolve, 5));
      return refreshed;
    };

    const [a, b] = await Promise.all([
      refreshAccountSecret('https://a.example|1', refresh),
      refreshAccountSecret('https://a.example|1', refresh),
    ]);

    expect(a).toBe(refreshed);
    expect(b).toBe(refreshed);
    expect(calls).toBe(1);
  });

  it('refreshes different accounts concurrently while same-account lock calls serialize', async () => {
    const first = makeSession({
      access_token: 'expired-a',
      access_expires_at: 1,
      refresh_token: 'refresh-a',
      session_id: 'session-a',
    });
    const second = makeSession({
      baseUrl: 'https://b.example',
      access_token: 'expired-b',
      access_expires_at: 1,
      refresh_token: 'refresh-b',
      session_id: 'session-b',
      user: makeUser({ id: 9, username: 'bob' }),
    });
    seedAccountStore({
      version: 2,
      activeAccountId: CANONICAL_ID,
      accounts: {
        [CANONICAL_ID]: first,
        [accountIdOf(second)]: second,
      },
    });
    const locks = createMockLockManager();
    vi.stubGlobal('navigator', { locks });
    const firstEntered = deferred<void>();
    const secondEntered = deferred<void>();
    const releaseFirst = deferred<void>();
    const releaseSecond = deferred<void>();
    const refreshCalls: string[] = [];
    vi.mocked(tauriFetch).mockImplementation(async (url, init) => {
      if (String(url).endsWith('/api/user/auth/refresh')) {
        const cookie = String((init?.headers as Record<string, string>).Cookie);
        const refreshToken = /new_api_refresh=([^;]+)/.exec(cookie)?.[1] ?? '';
        refreshCalls.push(refreshToken);
        if (refreshToken === 'refresh-a') {
          firstEntered.resolve();
          await releaseFirst.promise;
        } else {
          secondEntered.resolve();
          await releaseSecond.promise;
        }
        return makeResponse(
          200,
          {
            success: true,
            data: {
              access_token: `new-${refreshToken}`,
              access_expires_at: Math.floor(Date.now() / 1000) + 3600,
              user: refreshToken === 'refresh-a' ? first.user : second.user,
              session: { sid: `new-${refreshToken}` },
            },
          },
          { 'set-cookie': `new_api_refresh=new-${refreshToken}` },
        );
      }
      if (String(url).endsWith('/api/user/self')) {
        const authorization = String((init?.headers as Record<string, string>).Authorization);
        return makeResponse(200, {
          success: true,
          data: authorization === 'Bearer new-refresh-a' ? first.user : second.user,
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    const firstClient = new NewApiClient(SITE, CANONICAL_ID);
    const secondClient = new NewApiClient(second.baseUrl, accountIdOf(second));
    const firstRequest = firstClient.getSelf();
    await firstEntered.promise;
    const duplicateFirstRequest = firstClient.getSelf();
    await vi.waitFor(() => expect(locks.request).toHaveBeenCalledTimes(2));
    const secondRequest = secondClient.getSelf();
    await secondEntered.promise;

    expect(refreshCalls).toEqual(['refresh-a', 'refresh-b']);
    releaseFirst.resolve();
    releaseSecond.resolve();

    await expect(Promise.all([firstRequest, duplicateFirstRequest, secondRequest])).resolves.toEqual([
      first.user,
      first.user,
      second.user,
    ]);
    expect(refreshCalls).toEqual(['refresh-a', 'refresh-b']);
    expect(locks.request.mock.calls.map(([name]) => name)).toEqual([
      `newapi-refresh:${CANONICAL_ID}`,
      `newapi-refresh:${CANONICAL_ID}`,
      `newapi-refresh:${accountIdOf(second)}`,
      'newapi-account-store',
      'newapi-account-store',
    ]);
  });

  it.each(['access token', 'expiry', 'refresh token', 'session id'] as const)(
    'reuses the session after another desktop realm advances its %s',
    async (changedField) => {
      const previous = makeSession({
        access_token: 'old-token',
        access_expires_at: Math.floor(Date.now() / 1000) - 60,
        refresh_token: 'old-refresh-token',
        session_id: 'old-session',
      });
      const refreshed = makeSession({
        access_token: changedField === 'access token' ? 'new-token' : previous.access_token,
        access_expires_at:
          changedField === 'expiry' ? previous.access_expires_at + 3600 : previous.access_expires_at,
        refresh_token: changedField === 'refresh token' ? 'new-refresh-token' : previous.refresh_token,
        session_id: changedField === 'session id' ? 'new-session' : previous.session_id,
      });
      seedActiveSession(previous);
      const locks = createMockLockManager();
      vi.stubGlobal('navigator', { locks });
      const firstRefreshResponse = deferred<Response>();
      const refreshResponse = makeResponse(
        200,
        {
          success: true,
          data: {
            access_token: refreshed.access_token,
            access_expires_at: refreshed.access_expires_at,
            user: refreshed.user,
            session: { sid: refreshed.session_id },
          },
        },
        { 'set-cookie': `new_api_refresh=${refreshed.refresh_token}` },
      );
      let refreshCalls = 0;
      vi.mocked(tauriFetch).mockImplementation(async (url) => {
        if (String(url).endsWith('/api/user/auth/refresh')) {
          refreshCalls += 1;
          return refreshCalls === 1 ? firstRefreshResponse.promise : refreshResponse;
        }
        if (String(url).endsWith('/api/user/self')) {
          return makeResponse(200, { success: true, data: makeUser() });
        }
        throw new Error(`Unexpected request: ${url}`);
      });

      const firstRequest = new NewApiClient(SITE, CANONICAL_ID).getSelf();
      await vi.waitFor(() => expect(refreshCalls).toBe(1));

      // A fresh module instance models the floating window's separate JS realm.
      vi.resetModules();
      const secondApi = await import('../api');
      const secondRequest = new secondApi.NewApiClient(SITE, CANONICAL_ID).getSelf();
      await vi.waitFor(() => {
        expect(Math.max(refreshCalls, locks.request.mock.calls.length)).toBe(2);
      });
      firstRefreshResponse.resolve(refreshResponse);

      await expect(Promise.all([firstRequest, secondRequest])).resolves.toEqual([
        makeUser(),
        makeUser(),
      ]);
      expect(refreshCalls).toBe(1);
      expect(locks.request.mock.calls.map(([name]) => name)).toEqual([
        `newapi-refresh:${CANONICAL_ID}`,
        `newapi-refresh:${CANONICAL_ID}`,
        'newapi-account-store',
      ]);
      expect(loadSession()).toEqual(metadataOf(refreshed));
    },
  );

  it('does not refresh or recreate an account removed while the desktop lock is queued', async () => {
    const session = makeSession({
      access_token: 'expired-token',
      access_expires_at: 1,
      refresh_token: 'refresh-token',
      session_id: 'session-id',
    });
    const unrelated = makeSession({
      baseUrl: 'https://b.example',
      access_token: 'other-token',
      user: makeUser({ id: 9, username: 'bob' }),
    });
    seedAccountStore({
      version: 2,
      activeAccountId: CANONICAL_ID,
      accounts: {
        [CANONICAL_ID]: session,
        [accountIdOf(unrelated)]: unrelated,
      },
    });
    const locks = createMockLockManager();
    vi.stubGlobal('navigator', { locks });
    vi.mocked(tauriFetch).mockImplementation(async (url) => {
      if (String(url).endsWith('/api/user/auth/refresh')) {
        return makeResponse(
          200,
          {
            success: true,
            data: {
              access_token: 'stale-refreshed-token',
              access_expires_at: Math.floor(Date.now() / 1000) + 3600,
              user: session.user,
              session: { sid: 'stale-refreshed-session' },
            },
          },
          { 'set-cookie': 'new_api_refresh=stale-refreshed-token' },
        );
      }
      if (String(url).endsWith('/api/user/self')) {
        return makeResponse(200, { success: true, data: makeUser() });
      }
      throw new Error(`Unexpected request: ${url}`);
    });
    const client = new NewApiClient(SITE, CANONICAL_ID);
    const lockName = `newapi-refresh:${CANONICAL_ID}`;
    const blockerEntered = deferred<void>();
    const releaseBlocker = deferred<void>();
    const blocker = locks.request(lockName, async () => {
      blockerEntered.resolve();
      await releaseBlocker.promise;
    });
    await blockerEntered.promise;

    const request = client.getSelf();
    await vi.waitFor(() => expect(locks.request).toHaveBeenCalledTimes(2));
    await removeAccount(CANONICAL_ID);
    const afterRemoval = readStoredAccountStore();
    releaseBlocker.resolve();
    await blocker;

    await expect(request).rejects.toBeInstanceOf(SessionExpiredError);
    expect(tauriFetch).not.toHaveBeenCalled();
    expect(loadSessionById(CANONICAL_ID)).toBeNull();
    expect(readStoredAccountStore()).toEqual(afterRemoval);
    expect(listAccounts()).toEqual([unrelated]);
  });

  it('does not recreate an account removed after its refresh started', async () => {
    const session = makeSession({
      access_token: 'expired-token',
      access_expires_at: 1,
      refresh_token: 'refresh-token',
      session_id: 'session-id',
    });
    seedActiveSession(session);
    const locks = createMockLockManager();
    vi.stubGlobal('navigator', { locks });
    const response = deferred<Response>();
    vi.mocked(tauriFetch).mockReturnValueOnce(response.promise);

    const pending = new NewApiClient(SITE, CANONICAL_ID).refresh(session);
    await vi.waitFor(() => expect(tauriFetch).toHaveBeenCalledTimes(1));
    const blockerEntered = deferred<void>();
    const releaseBlocker = deferred<void>();
    const blocker = locks.request('newapi-account-store', async () => {
      blockerEntered.resolve();
      await releaseBlocker.promise;
    });
    await blockerEntered.promise;
    const removal = removeAccount(CANONICAL_ID);
    const pendingRejection = expect(pending).rejects.toBeInstanceOf(SessionExpiredError);
    response.resolve(
      makeResponse(
        200,
        {
          success: true,
          data: {
            access_token: 'stale-refreshed-token',
            access_expires_at: Math.floor(Date.now() / 1000) + 3600,
            user: session.user,
            session: { sid: 'stale-refreshed-session' },
          },
        },
        { 'set-cookie': 'new_api_refresh=stale-refreshed-refresh-token' },
      ),
    );

    try {
      await vi.waitFor(() => expect(locks.request).toHaveBeenCalledTimes(3));
      expect(locks.request.mock.calls.map(([name]) => name)).toEqual([
        'newapi-account-store',
        'newapi-account-store',
        'newapi-account-store',
      ]);
      expect(loadSessionById(CANONICAL_ID)).toEqual(session);
    } finally {
      releaseBlocker.resolve();
      await blocker;
    }

    await removal;
    await pendingRejection;
    expect(loadSessionById(CANONICAL_ID)).toBeNull();
    expect(listAccounts()).toEqual([]);
  });

  it('returns a concurrent re-login instead of overwriting it with an older refresh', async () => {
    const session = makeSession({
      access_token: 'expired-token',
      access_expires_at: 1,
      refresh_token: 'refresh-token',
      session_id: 'session-id',
    });
    const reloggedIn = makeSession({
      access_token: 'relogin-token',
      access_expires_at: Math.floor(Date.now() / 1000) + 7200,
      refresh_token: 'relogin-refresh-token',
      session_id: 'relogin-session-id',
      user: makeUser({ username: 'alice-relogin' }),
    });
    seedActiveSession(session);
    const locks = createMockLockManager();
    vi.stubGlobal('navigator', { locks });
    const response = deferred<Response>();
    vi.mocked(tauriFetch).mockReturnValueOnce(response.promise);

    const pending = new NewApiClient(SITE, CANONICAL_ID).refresh(session);
    await vi.waitFor(() => expect(tauriFetch).toHaveBeenCalledTimes(1));
    const blockerEntered = deferred<void>();
    const releaseBlocker = deferred<void>();
    const blocker = locks.request('newapi-account-store', async () => {
      blockerEntered.resolve();
      await releaseBlocker.promise;
    });
    await blockerEntered.promise;
    const relogin = saveSession(reloggedIn);
    response.resolve(
      makeResponse(
        200,
        {
          success: true,
          data: {
            access_token: 'stale-refreshed-token',
            access_expires_at: Math.floor(Date.now() / 1000) + 3600,
            user: session.user,
            session: { sid: 'stale-refreshed-session' },
          },
        },
        { 'set-cookie': 'new_api_refresh=stale-refreshed-refresh-token' },
      ),
    );

    try {
      await vi.waitFor(() => expect(locks.request).toHaveBeenCalledTimes(3));
      expect(locks.request.mock.calls.map(([name]) => name)).toEqual([
        'newapi-account-store',
        'newapi-account-store',
        'newapi-account-store',
      ]);
      expect(loadSession()).toEqual(session);
    } finally {
      releaseBlocker.resolve();
      await blocker;
    }

    await relogin;
    await expect(pending).resolves.toEqual({ ...reloggedIn, secret_key: expect.any(String) });
    expect(loadSession()).toEqual(metadataOf(reloggedIn));
    expect(readStoredAccountStore().accounts[CANONICAL_ID]).toEqual(metadataOf(reloggedIn));
  });

  it('persists refreshed credentials while preserving a profile-only update', async () => {
    const session = makeSession({
      access_token: 'expired-token',
      access_expires_at: 1,
      refresh_token: 'refresh-token',
      session_id: 'session-id',
    });
    const updatedUser = makeUser({
      display_name: 'Alice Updated',
      quota: 123,
      used_quota: 45,
    });
    const accessExpiresAt = Math.floor(Date.now() / 1000) + 3600;
    seedActiveSession(session);
    const locks = createMockLockManager();
    vi.stubGlobal('navigator', { locks });
    const blockerEntered = deferred<void>();
    const releaseBlocker = deferred<void>();
    const blocker = locks.request('newapi-account-store', async () => {
      blockerEntered.resolve();
      await releaseBlocker.promise;
    });
    await blockerEntered.promise;
    const response = deferred<Response>();
    vi.mocked(tauriFetch).mockReturnValueOnce(response.promise);

    const pending = new NewApiClient(SITE, CANONICAL_ID).refresh(session);
    await vi.waitFor(() => expect(tauriFetch).toHaveBeenCalledTimes(1));
    response.resolve(
      makeResponse(
        200,
        {
          success: true,
          data: {
            access_token: 'new-token',
            access_expires_at: accessExpiresAt,
            user: makeUser({ display_name: 'Stale refresh profile' }),
            session: { sid: 'new-session' },
          },
        },
        { 'set-cookie': 'new_api_refresh=new-refresh-token' },
      ),
    );

    try {
      await vi.waitFor(() => expect(locks.request).toHaveBeenCalledTimes(2));
      seedActiveSession({ ...session, user: updatedUser });
    } finally {
      releaseBlocker.resolve();
      await blocker;
    }

    const stored = await pending;
    expect(stored).toEqual({
      ...session,
      access_token: 'new-token',
      access_expires_at: accessExpiresAt,
      refresh_token: 'new-refresh-token',
      session_id: 'new-session',
      user: updatedUser,
    });
    expect(loadSession()).toEqual(metadataOf(stored));
  });

  it('does not delete a concurrent re-login when an older refresh is rejected', async () => {
    const session = makeSession({
      access_token: 'expired-token',
      access_expires_at: 1,
      refresh_token: 'refresh-token',
      session_id: 'session-id',
    });
    const reloggedIn = makeSession({
      access_token: 'relogin-token',
      access_expires_at: Math.floor(Date.now() / 1000) + 7200,
      refresh_token: 'relogin-refresh-token',
      session_id: 'relogin-session-id',
    });
    seedActiveSession(session);
    const response = deferred<Response>();
    vi.mocked(tauriFetch).mockReturnValueOnce(response.promise);

    const pending = new NewApiClient(SITE, CANONICAL_ID).getSelf();
    await vi.waitFor(() => expect(tauriFetch).toHaveBeenCalledTimes(1));
    await saveSession(reloggedIn);
    response.resolve(makeResponse(401, { success: false, message: 'invalid refresh token' }));

    await expect(pending).rejects.toBeInstanceOf(SessionExpiredError);
    expect(loadSession()).toEqual(metadataOf(reloggedIn));
  });

  it.each(['is unavailable', 'rejects before entry'] as const)(
    'does not fetch and fails closed when Web Locks %s',
    async (lockFailure) => {
      const session = makeSession({
        access_token: 'expired-token',
        access_expires_at: 1,
        refresh_token: 'refresh-token',
      });
      seedActiveSession(session);
      const locks = createMockLockManager();
      if (lockFailure === 'is unavailable') {
        vi.stubGlobal('navigator', {});
      } else {
        locks.request.mockRejectedValueOnce(new Error('Web Locks unavailable'));
        vi.stubGlobal('navigator', { locks });
      }

      await expect(new NewApiClient(SITE, CANONICAL_ID).getSelf()).rejects.toThrow(
        /cannot safely coordinate token refresh/i,
      );

      expect(tauriFetch).not.toHaveBeenCalled();
      expect(storage.setItem).not.toHaveBeenCalled();
      expect(loadSession()).toEqual(session);
      if (lockFailure === 'rejects before entry') {
        expect(locks.request).toHaveBeenCalledTimes(1);
      }
    },
  );

  it('does not retry when the Web Locks callback ran and threw', async () => {
    const session = makeSession({
      access_token: 'expired-token',
      access_expires_at: 1,
      refresh_token: 'refresh-token',
    });
    seedActiveSession(session);
    const locks = createMockLockManager();
    vi.stubGlobal('navigator', { locks });
    vi.mocked(tauriFetch).mockRejectedValueOnce(new Error('offline'));

    await expect(new NewApiClient(SITE, CANONICAL_ID).getSelf()).rejects.toBeInstanceOf(
      SessionNetworkError,
    );

    expect(locks.request).toHaveBeenCalledTimes(1);
    expect(tauriFetch).toHaveBeenCalledTimes(1);
    expect(loadSession()).toEqual(session);
  });

  it('releases the desktop lock after a classified refresh failure', async () => {
    const session = makeSession({
      access_token: 'expired-token',
      access_expires_at: 1,
      refresh_token: 'refresh-token',
    });
    const refreshed = makeSession({
      access_token: 'new-token',
      access_expires_at: Math.floor(Date.now() / 1000) + 3600,
      refresh_token: 'new-refresh-token',
    });
    seedActiveSession(session);
    const locks = createMockLockManager();
    vi.stubGlobal('navigator', { locks });
    vi.mocked(tauriFetch)
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(
        makeResponse(
          200,
          {
            success: true,
            data: {
              access_token: refreshed.access_token,
              access_expires_at: refreshed.access_expires_at,
              user: refreshed.user,
            },
          },
          { 'set-cookie': `new_api_refresh=${refreshed.refresh_token}` },
        ),
      )
      .mockResolvedValueOnce(makeResponse(200, { success: true, data: makeUser() }));
    const client = new NewApiClient(SITE, CANONICAL_ID);

    await expect(client.getSelf()).rejects.toBeInstanceOf(SessionNetworkError);
    await expect(client.getSelf()).resolves.toEqual(makeUser());

    expect(locks.request.mock.calls.map(([name]) => name)).toEqual([
      `newapi-refresh:${CANONICAL_ID}`,
      `newapi-refresh:${CANONICAL_ID}`,
      'newapi-account-store',
    ]);
    expect(tauriFetch).toHaveBeenCalledTimes(3);
    expect(loadSession()).toEqual(metadataOf(refreshed));
  });

  it.each(refreshFailures)(
    'preserves the account and surfaces SessionNetworkError for a $name during proactive refresh',
    async ({ respond }) => {
      const session = makeSession({
        access_token: 'expired-token',
        access_expires_at: 1,
        refresh_token: 'refresh-token',
      });
      seedActiveSession(session);
      vi.mocked(tauriFetch).mockImplementationOnce(respond);
      const client = new NewApiClient(SITE, CANONICAL_ID);

      await expect(client.getSelf()).rejects.toBeInstanceOf(SessionNetworkError);

      expect(storage.setItem).not.toHaveBeenCalled();
      expect(loadSession()).toEqual(session);
      expect(tauriFetch).toHaveBeenCalledTimes(1);
    },
  );

  it.each(refreshFailures)(
    'preserves the account and surfaces SessionNetworkError for a $name after a 401',
    async ({ respond }) => {
      const session = makeSession({
        access_token: 'active-token',
        access_expires_at: Math.floor(Date.now() / 1000) + 3600,
        refresh_token: 'refresh-token',
      });
      seedActiveSession(session);
      vi.mocked(tauriFetch)
        .mockResolvedValueOnce(makeResponse(401, { success: false, message: 'Unauthorized' }))
        .mockImplementationOnce(respond);
      const client = new NewApiClient(SITE, CANONICAL_ID);

      await expect(client.getSelf()).rejects.toBeInstanceOf(SessionNetworkError);

      expect(loadSession()).toEqual(session);
      expect(tauriFetch).toHaveBeenCalledTimes(2);
    },
  );

  it.each(['proactive refresh', 'after a 401'] as const)(
    'classifies refresh 429 as RateLimitError without dropping the account during %s',
    async (trigger) => {
      const proactive = trigger === 'proactive refresh';
      const session = makeSession({
        access_token: proactive ? 'expired-token' : 'active-token',
        access_expires_at: proactive ? 1 : Math.floor(Date.now() / 1000) + 3600,
        refresh_token: 'refresh-token',
      });
      seedActiveSession(session);
      if (!proactive) {
        vi.mocked(tauriFetch).mockResolvedValueOnce(
          makeResponse(401, { success: false, message: 'Unauthorized' }),
        );
      }
      vi.mocked(tauriFetch).mockResolvedValueOnce(
        makeResponse(
          429,
          { success: false, message: 'Too Many Requests' },
          { 'retry-after': '2' },
        ),
      );
      const client = new NewApiClient(SITE, CANONICAL_ID);

      await expect(client.getSelf()).rejects.toBeInstanceOf(RateLimitError);

      expect(loadSession()).toEqual(session);
      expect(tauriFetch).toHaveBeenCalledTimes(proactive ? 1 : 2);
    },
  );

  it.each([
    {
      name: '401 response',
      respond: () => Promise.resolve(makeResponse(401, { success: false, message: 'Unauthorized' })),
    },
    {
      name: 'HTTP 200 access-token auth message',
      respond: () =>
        Promise.resolve(makeResponse(200, { success: false, message: 'invalid access token' })),
    },
    {
      name: 'HTTP 200 invalid refresh token message',
      respond: () =>
        Promise.resolve(makeResponse(200, { success: false, message: 'invalid refresh token' })),
    },
    {
      name: 'HTTP 200 expired refresh token message',
      respond: () =>
        Promise.resolve(makeResponse(200, { success: false, message: 'refresh token expired' })),
    },
    {
      name: 'HTTP 200 has-expired refresh token message',
      respond: () =>
        Promise.resolve(makeResponse(200, { success: false, message: 'refresh token has expired' })),
    },
    {
      name: 'HTTP 200 Chinese invalid refresh token message',
      respond: () =>
        Promise.resolve(makeResponse(200, { success: false, message: '刷新令牌无效' })),
    },
    {
      name: 'HTTP 200 Chinese expired refresh token message',
      respond: () =>
        Promise.resolve(makeResponse(200, { success: false, message: '刷新令牌已过期' })),
    },
    {
      name: 'HTTP 200 Chinese already-expired refresh token message',
      respond: () =>
        Promise.resolve(makeResponse(200, { success: false, message: '刷新令牌已经过期' })),
    },
    {
      name: 'HTTP 400 invalid refresh token message',
      respond: () =>
        Promise.resolve(makeResponse(400, { success: false, message: 'invalid refresh token' })),
    },
    {
      name: 'HTTP 400 Chinese invalid refresh token message',
      respond: () =>
        Promise.resolve(makeResponse(400, { success: false, message: '刷新令牌无效' })),
    },
    {
      name: 'HTTP 401 expired refresh token message',
      respond: () =>
        Promise.resolve(makeResponse(401, { success: false, message: 'refresh token expired' })),
    },
    {
      name: '403 auth message',
      respond: () =>
        Promise.resolve(makeResponse(403, { success: false, message: 'Access token invalid' })),
    },
  ])('deletes only the affected account after an explicit $name refresh failure', async ({ respond }) => {
    const session = makeSession({
      access_token: 'expired-token',
      access_expires_at: 1,
      refresh_token: 'refresh-token',
    });
    const unrelated = makeSession({
      baseUrl: 'https://b.example',
      access_token: 'other-token',
      user: makeUser({ id: 9, username: 'bob' }),
    });
    seedAccountStore({
      version: 2,
      activeAccountId: CANONICAL_ID,
      accounts: {
        [CANONICAL_ID]: session,
        [accountIdOf(unrelated)]: unrelated,
      },
    });
    vi.mocked(tauriFetch).mockImplementationOnce(respond);
    const client = new NewApiClient(SITE, CANONICAL_ID);

    await expect(client.getSelf()).rejects.toBeInstanceOf(SessionExpiredError);

    expect(loadSessionById(CANONICAL_ID)).toBeNull();
    expect(listAccounts()).toEqual([unrelated]);
    expect(loadSession()).toEqual(unrelated);
  });

  it('classifies malformed refresh-cookie encoding as SessionNetworkError', async () => {
    const session = makeSession({
      access_token: 'expired-token',
      access_expires_at: 1,
      refresh_token: 'refresh-token',
    });
    seedActiveSession(session);
    vi.mocked(tauriFetch).mockResolvedValueOnce(
      makeResponse(
        200,
        {
          success: true,
          data: {
            access_token: 'new-token',
            access_expires_at: Math.floor(Date.now() / 1000) + 3600,
            user: session.user,
          },
        },
        { 'set-cookie': 'new_api_refresh=bad%token; Path=/' },
      ),
    );

    await expect(new NewApiClient(SITE, CANONICAL_ID).refresh(session)).rejects.toBeInstanceOf(
      SessionNetworkError,
    );
    expect(storage.setItem).not.toHaveBeenCalled();
    expect(loadSession()).toEqual(session);
  });

  it.each([
    { name: 'missing access token', data: {} },
    { name: 'blank access token', data: { access_token: '   ' } },
    { name: 'missing expiry', data: { access_token: 'new-token' } },
    {
      name: 'non-numeric expiry',
      data: { access_token: 'new-token', access_expires_at: 'later' },
    },
    {
      name: 'non-finite expiry',
      data: { access_token: 'new-token', access_expires_at: Number.NaN },
    },
    {
      name: 'zero expiry',
      data: { access_token: 'new-token', access_expires_at: 0 },
    },
    {
      name: 'negative expiry',
      data: { access_token: 'new-token', access_expires_at: -1 },
    },
  ])(
    'classifies malformed refresh success with $name as SessionNetworkError without dropping the account',
    async ({ data }) => {
      const session = makeSession({
        access_token: 'expired-token',
        access_expires_at: 1,
        refresh_token: 'refresh-token',
      });
      seedActiveSession(session);
      vi.mocked(tauriFetch).mockResolvedValueOnce(makeResponse(200, { success: true, data }));
      const client = new NewApiClient(SITE, CANONICAL_ID);

      await expect(client.refresh(session)).rejects.toBeInstanceOf(SessionNetworkError);

      expect(storage.setItem).not.toHaveBeenCalled();
      expect(loadSession()).toEqual(session);
    },
  );
});
