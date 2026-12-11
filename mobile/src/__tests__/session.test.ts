jest.mock('@react-native-async-storage/async-storage', () => ({
  __esModule: true,
  default: {
    getItem: jest.fn(),
    setItem: jest.fn(),
    removeItem: jest.fn(),
  },
}));
jest.mock('../rate-limit', () => ({
  acquireSlot: jest.fn().mockResolvedValue(undefined),
  noteLimited: jest.fn(),
  noteServed: jest.fn(),
  releaseSlot: jest.fn(),
}));

import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  __resetRefreshCoordinatorForTests,
  NewApiClient,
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
import type { SelfUser } from '../types';

const ACCOUNTS_KEY = 'newapi.accounts.v2';
const LEGACY_SESSION_KEY = 'newapi.session.v1';
const SITE = 'https://a.example';
const CANONICAL_ID = `${SITE}|7`;
const storage = jest.mocked(AsyncStorage);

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

function withoutUserId(session: StoredSession): StoredSession {
  if (session.user) {
    Reflect.deleteProperty(session.user, 'id');
  }
  return session;
}

let values: Map<string, string>;

beforeEach(() => {
  jest.clearAllMocks();
  values = new Map<string, string>();
  storage.getItem.mockImplementation(async (key) => values.get(key) ?? null);
  storage.setItem.mockImplementation(async (key, value) => {
    values.set(key, value);
  });
  storage.removeItem.mockImplementation(async (key) => {
    values.delete(key);
  });
});

function seedAccountStore(store: AccountStoreFixture): void {
  values.set(ACCOUNTS_KEY, JSON.stringify(store));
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
  const raw = values.get(ACCOUNTS_KEY);
  if (!raw) {
    throw new Error('account store was not persisted');
  }
  return JSON.parse(raw) as AccountStoreFixture;
}

describe('account identity', () => {
  test('does not merge the same user id from different sites', () => {
    expect(isSameAccount(makeSession(), makeSession({ baseUrl: 'https://b.example' }))).toBe(false);
  });

  test('normalizes trailing slashes before comparing sites', () => {
    expect(accountIdOf(makeSession({ baseUrl: `${SITE}///` }))).toBe(CANONICAL_ID);
  });

  test('compares user ids on the same site even when usernames change', () => {
    const renamed = makeSession({ user: makeUser({ username: 'renamed' }) });
    expect(isSameAccount(makeSession(), renamed)).toBe(true);
    expect(isSameAccount(makeSession(), makeSession({ user: makeUser({ id: 8 }) }))).toBe(false);
  });

  test('falls back to site and username only when an id is missing', () => {
    const legacy = withoutUserId(makeSession({ baseUrl: `${SITE}///` }));
    const refreshed = makeSession();
    expect(isSameAccount(legacy, refreshed)).toBe(true);
    expect(isSameAccount(legacy, makeSession({ baseUrl: 'https://b.example' }))).toBe(false);
    expect(isSameAccount(legacy, makeSession({ user: makeUser({ username: 'bob' }) }))).toBe(false);
  });
});

describe('account store migration', () => {
  test('preserves non-equivalent legacy sessions that collide on canonical identity', async () => {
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

    const accounts = await listAccounts();

    expect(accounts.map((session) => session.access_token).sort()).toEqual(['first-token', 'second-token']);
    expect(readStoredAccountStore()).toEqual(original);
    expect(storage.setItem).not.toHaveBeenCalled();
    expect((await loadSessionById(CANONICAL_ID))?.access_token).toBe('first-token');
    await expect(setActiveAccount(CANONICAL_ID)).resolves.toEqual(first);
    expect(storage.setItem).not.toHaveBeenCalled();
  });

  test('deduplicates equivalent entries and prefers the active legacy entry', async () => {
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

    const accounts = await listAccounts();

    expect(accounts).toHaveLength(1);
    expect(accounts[0].baseUrl).toBe(SITE);
    expect(readStoredAccountStore()).toEqual({
      version: 2,
      activeAccountId: CANONICAL_ID,
      accounts: { [CANONICAL_ID]: active },
    });
  });

  test('does not fall back to the legacy single-session path when migration persistence fails', async () => {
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
    values.set(LEGACY_SESSION_KEY, JSON.stringify(makeSession({ access_token: 'legacy-token' })));
    storage.setItem.mockRejectedValueOnce(new Error('storage full'));

    await expect(listAccounts()).resolves.toEqual([stored, other]);
    expect(storage.getItem).not.toHaveBeenCalledWith(LEGACY_SESSION_KEY);
    expect(readStoredAccountStore()).toEqual(original);
  });
});

describe('account store compatibility', () => {
  test('remaps an active legacy entry when a refresh gains a user id', async () => {
    const legacy = withoutUserId(makeSession({ access_token: 'old-token' }));
    seedAccountStore({
      version: 2,
      activeAccountId: `${SITE}|alice`,
      accounts: { [`${SITE}|alice`]: legacy },
    });
    const refreshed = makeSession({ access_token: 'new-token' });

    await storeSession(refreshed);

    await expect(listAccounts()).resolves.toEqual([refreshed]);
    await expect(loadSession()).resolves.toEqual(refreshed);
    expect(readStoredAccountStore()).toEqual({
      version: 2,
      activeAccountId: CANONICAL_ID,
      accounts: { [CANONICAL_ID]: refreshed },
    });
  });

  test('remaps only the active entry in an ambiguous preserved store', async () => {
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

    await storeSession(refreshed);

    await expect(loadSession()).resolves.toEqual(refreshed);
    const accounts = await listAccounts();
    expect(accounts.map((session) => session.access_token).sort()).toEqual(['preserved-token', 'refreshed-token']);
    expect(readStoredAccountStore().accounts).toEqual({
      [CANONICAL_ID]: refreshed,
      [`${SITE}|alice-old`]: preserved,
    });
  });

  test('finds a preserved legacy entry by canonical identity when activating it', async () => {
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
    await expect(loadSession()).resolves.toEqual(first);
    expect(readStoredAccountStore().activeAccountId).toBe(`${SITE}|alice`);
    expect(Object.keys(readStoredAccountStore().accounts)).toHaveLength(3);
  });

  test('removes one preserved legacy entry by canonical identity without discarding its collision', async () => {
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

describe('refresh coordination', () => {
  const originalFetch = global.fetch;
  const fetchMock = jest.fn();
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
  ];

  beforeEach(() => {
    __resetRefreshCoordinatorForTests();
    fetchMock.mockReset();
    global.fetch = fetchMock;
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  test('shares one refresh promise for the same account', async () => {
    let calls = 0;
    const refresh = async () => {
      calls += 1;
      await Promise.resolve();
      return 'new-token';
    };

    const [a, b] = await Promise.all([
      refreshAccountSecret('https://a.example|1', refresh),
      refreshAccountSecret('https://a.example|1', refresh),
    ]);

    expect([a, b]).toEqual(['new-token', 'new-token']);
    expect(calls).toBe(1);
  });

  test.each(refreshFailures)(
    'preserves the account and surfaces SessionNetworkError for a $name during proactive refresh',
    async ({ respond }) => {
      const session = makeSession({
        access_token: 'expired-token',
        access_expires_at: 1,
        refresh_token: 'refresh-token',
      });
      seedActiveSession(session);
      fetchMock.mockImplementationOnce(respond);
      const client = new NewApiClient(SITE, CANONICAL_ID);

      await expect(client.getSelf()).rejects.toBeInstanceOf(SessionNetworkError);

      expect(storage.setItem).not.toHaveBeenCalled();
      expect(await loadSession()).toEqual(session);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    },
  );

  test.each(refreshFailures)(
    'preserves the account and surfaces SessionNetworkError for a $name after a 401',
    async ({ respond }) => {
      const session = makeSession({
        access_token: 'active-token',
        access_expires_at: Math.floor(Date.now() / 1000) + 3600,
        refresh_token: 'refresh-token',
      });
      seedActiveSession(session);
      fetchMock
        .mockResolvedValueOnce(makeResponse(401, { success: false, message: 'Unauthorized' }))
        .mockImplementationOnce(respond);
      const client = new NewApiClient(SITE, CANONICAL_ID);

      await expect(client.getSelf()).rejects.toBeInstanceOf(SessionNetworkError);

      expect(await loadSession()).toEqual(session);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    },
  );

  test('classifies a malformed refresh success as SessionNetworkError without dropping the account', async () => {
    const session = makeSession({
      access_token: 'expired-token',
      access_expires_at: 1,
      refresh_token: 'refresh-token',
    });
    seedActiveSession(session);
    fetchMock.mockResolvedValueOnce(makeResponse(200, { success: true, data: {} }));
    const client = new NewApiClient(SITE, CANONICAL_ID);

    await expect(client.getSelf()).rejects.toBeInstanceOf(SessionNetworkError);

    expect(await loadSession()).toEqual(session);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
