import { fetch as tauriFetch } from '@tauri-apps/plugin-http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  __resetRefreshCoordinatorForTests,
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
  setActiveAccount,
  storeSession,
  type StoredSession,
} from '../api';

vi.mock('@tauri-apps/plugin-http', () => ({ fetch: vi.fn() }));
vi.mock('../rate-limit', () => ({
  acquireSlot: vi.fn().mockResolvedValue(undefined),
  noteLimited: vi.fn(),
  noteServed: vi.fn(),
  releaseSlot: vi.fn(),
}));
import type { SelfUser } from '../types';

const ACCOUNTS_KEY = 'newapi.accounts.v2';
const LEGACY_SESSION_KEY = 'newapi.session.v1';
const SITE = 'https://a.example';
const CANONICAL_ID = `${SITE}|7`;

type AccountStoreFixture = {
  version: 2;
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

function makeResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers,
    json: async () => body,
  } as unknown as Response;
}

function createMockLockManager() {
  let tail = Promise.resolve();
  return {
    request: vi.fn(async <T>(_name: string, callback: () => Promise<T>): Promise<T> => {
      const previous = tail;
      let release!: () => void;
      tail = new Promise<void>((resolve) => {
        release = resolve;
      });
      await previous;
      try {
        return await callback();
      } finally {
        release();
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
  storage = createStorage();
  vi.stubGlobal('localStorage', storage);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function seedAccountStore(store: AccountStoreFixture): void {
  storage.values.set(ACCOUNTS_KEY, JSON.stringify(store));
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
  const raw = storage.values.get(ACCOUNTS_KEY);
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
  it('preserves non-equivalent legacy sessions that collide on canonical identity', () => {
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
    expect(setActiveAccount(CANONICAL_ID)).toEqual(first);
    expect(storage.setItem).not.toHaveBeenCalled();
  });

  it('deduplicates equivalent entries and prefers the active legacy entry', () => {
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

    const accounts = listAccounts();

    expect(accounts).toHaveLength(1);
    expect(accounts[0].baseUrl).toBe(SITE);
    expect(readStoredAccountStore()).toEqual({
      version: 2,
      activeAccountId: CANONICAL_ID,
      accounts: { [CANONICAL_ID]: active },
    });
  });

  it('does not fall back to the legacy single-session path when migration persistence fails', () => {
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
  });
});

describe('account store compatibility', () => {
  it('remaps an active legacy entry when a refresh gains a user id', () => {
    const legacy = withoutUserId(makeSession({ access_token: 'old-token' }));
    seedAccountStore({
      version: 2,
      activeAccountId: `${SITE}|alice`,
      accounts: { [`${SITE}|alice`]: legacy },
    });
    const refreshed = makeSession({ access_token: 'new-token' });

    storeSession(refreshed);

    expect(listAccounts()).toEqual([refreshed]);
    expect(loadSession()).toEqual(refreshed);
    expect(readStoredAccountStore()).toEqual({
      version: 2,
      activeAccountId: CANONICAL_ID,
      accounts: { [CANONICAL_ID]: refreshed },
    });
  });

  it('remaps only the active entry in an ambiguous preserved store', () => {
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
    const refreshed = makeSession({ access_token: 'refreshed-token', user: makeUser({ username: 'alice' }) });

    storeSession(refreshed);

    expect(loadSession()).toEqual(refreshed);
    expect(listAccounts().map((session) => session.access_token).sort()).toEqual(['preserved-token', 'refreshed-token']);
    expect(readStoredAccountStore().accounts).toEqual({
      [CANONICAL_ID]: refreshed,
      [`${SITE}|alice-old`]: preserved,
    });
  });

  it('finds a preserved legacy entry by canonical identity when activating it', () => {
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

    expect(setActiveAccount(CANONICAL_ID)).toEqual(first);
    expect(loadSession()).toEqual(first);
    expect(readStoredAccountStore().activeAccountId).toBe(`${SITE}|alice`);
    expect(Object.keys(readStoredAccountStore().accounts)).toHaveLength(3);
  });

  it('removes one preserved legacy entry by canonical identity without discarding its collision', () => {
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

    removeAccount(CANONICAL_ID);

    expect(readStoredAccountStore()).toEqual({
      version: 2,
      activeAccountId: `${SITE}|alice-old`,
      accounts: { [`${SITE}|alice-old`]: preserved },
    });
  });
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
    vi.stubGlobal('navigator', {});
  });

  it('shares one refresh promise for the same account', async () => {
    let calls = 0;
    const refresh = async () => {
      calls += 1;
      await new Promise((resolve) => setTimeout(resolve, 5));
      return 'new-token';
    };

    const [a, b] = await Promise.all([
      refreshAccountSecret('https://a.example|1', refresh),
      refreshAccountSecret('https://a.example|1', refresh),
    ]);

    expect(a).toBe('new-token');
    expect(b).toBe('new-token');
    expect(calls).toBe(1);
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
      expect(locks.request).toHaveBeenCalledTimes(2);
      expect(locks.request).toHaveBeenNthCalledWith(
        1,
        `newapi-refresh:${CANONICAL_ID}`,
        expect.any(Function),
      );
      expect(locks.request).toHaveBeenNthCalledWith(
        2,
        `newapi-refresh:${CANONICAL_ID}`,
        expect.any(Function),
      );
      expect(loadSession()).toEqual(refreshed);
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
    removeAccount(CANONICAL_ID);
    const afterRemoval = readStoredAccountStore();
    releaseBlocker.resolve();
    await blocker;

    await expect(request).rejects.toBeInstanceOf(SessionExpiredError);
    expect(tauriFetch).not.toHaveBeenCalled();
    expect(loadSessionById(CANONICAL_ID)).toBeNull();
    expect(readStoredAccountStore()).toEqual(afterRemoval);
    expect(listAccounts()).toEqual([unrelated]);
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

    expect(locks.request).toHaveBeenCalledTimes(2);
    expect(tauriFetch).toHaveBeenCalledTimes(3);
    expect(loadSession()).toEqual(refreshed);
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
      name: 'HTTP 200 auth message',
      respond: () =>
        Promise.resolve(makeResponse(200, { success: false, message: 'invalid access token' })),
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
