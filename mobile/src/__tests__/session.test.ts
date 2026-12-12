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

jest.mock('../secret-manifest', () => ({
  addKnownSecretKey: jest.fn(async () => undefined),
  removeKnownSecretKey: jest.fn(async () => undefined),
  reconcileKnownSecretKeys: jest.fn(async () => undefined),
}));

import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Keychain from 'react-native-keychain';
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
  migrateLegacyAccountStore,
  refreshAccountSecret,
  removeAccount,
  saveSession,
  setActiveAccount,
  storeSession,
  type StoredSession,
} from '../api';
import type { SelfUser } from '../types';

const ACCOUNTS_V2_KEY = 'newapi.accounts.v2';
const ACCOUNTS_V3_KEY = 'newapi.accounts.v3';
const LEGACY_SESSION_KEY = 'newapi.session.v1';
const KEYCHAIN_SERVICE = 'org.mutantcat.newapiapp.session';
const SITE = 'https://a.example';
const CANONICAL_ID = `${SITE}|7`;
const storage = jest.mocked(AsyncStorage);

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

function storedMetadataOf(session: StoredSession): StoredSession {
  const metadata = { ...session } as Partial<StoredSession>;
  delete metadata.access_token;
  delete metadata.refresh_token;
  delete metadata.session_id;
  const secretKey = session.secret_key ?? secretKeysByPayload.get(secretPayloadOf(session));
  if (secretKey) metadata.secret_key = secretKey;
  return metadata as StoredSession;
}

function makeResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers,
    json: async () => body,
  } as unknown as Response;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function flushAccountWrites(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

function withoutUserId(session: StoredSession): StoredSession {
  if (session.user) {
    Reflect.deleteProperty(session.user, 'id');
  }
  return session;
}

let values: Map<string, string>;
let keychain: Map<string, string>;

function serviceFor(key: string): string {
  return `${KEYCHAIN_SERVICE}.${encodeURIComponent(key)}`;
}

beforeEach(() => {
  __resetSecureMigrationStateForTests();
  jest.clearAllMocks();
  values = new Map<string, string>();
  keychain = new Map<string, string>();
  secretKeysByPayload.clear();
  storage.getItem.mockImplementation(async (key) => values.get(key) ?? null);
  storage.setItem.mockImplementation(async (key, value) => {
    values.set(key, value);
  });
  storage.removeItem.mockImplementation(async (key) => {
    values.delete(key);
  });
  jest.mocked(Keychain.getGenericPassword).mockImplementation(async (options) => {
    const service = options?.service ?? '';
    const password = keychain.get(service);
    return password ? { username: 'session', password, service, storage: 'keychain' } : false;
  });
  jest.mocked(Keychain.setGenericPassword).mockImplementation(async (_username, password, options) => {
    const service = options?.service ?? '';
    keychain.set(service, password);
    secretKeysByPayload.set(password, decodeURIComponent(service.slice(KEYCHAIN_SERVICE.length + 1)));
    return { service, storage: 'keychain' };
  });
  jest.mocked(Keychain.resetGenericPassword).mockImplementation(async (options) => {
    keychain.delete(options?.service ?? '');
    return true;
  });
});

function seedAccountStore(store: AccountStoreFixture): void {
  values.set(ACCOUNTS_V2_KEY, JSON.stringify(store));
}

function seedActiveSession(session: StoredSession): void {
  const accountId = accountIdOf(session);
  seedAccountStore({
    version: 2,
    activeAccountId: accountId,
    accounts: { [accountId]: session },
  });
}

function secretOf(session: StoredSession): string {
  return JSON.stringify({
    access_token: session.access_token,
    refresh_token: session.refresh_token ?? '',
    session_id: session.session_id ?? '',
  });
}

function seedSecureSession(session: StoredSession): void {
  const accountId = accountIdOf(session);
  values.set(
    ACCOUNTS_V3_KEY,
    JSON.stringify({
      version: 3,
      activeAccountId: accountId,
      accounts: { [accountId]: storedMetadataOf(session) },
    }),
  );
  keychain.set(serviceFor(accountId), secretOf(session));
}

function readStoredAccountStore(): AccountStoreFixture {
  const raw = values.get(ACCOUNTS_V3_KEY) ?? values.get(ACCOUNTS_V2_KEY);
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
    await flushAccountWrites();

    expect(accounts).toHaveLength(1);
    expect(accounts[0].baseUrl).toBe(SITE);
    expect(readStoredAccountStore()).toEqual({
      version: 2,
      activeAccountId: CANONICAL_ID,
      accounts: { [CANONICAL_ID]: active },
    });
  });

  test('persists a legacy single session through the serialized write queue', async () => {
    const legacy = makeSession({ access_token: 'legacy-token' });
    values.set(LEGACY_SESSION_KEY, JSON.stringify(legacy));

    await expect(loadSession()).resolves.toEqual(legacy);
    await flushAccountWrites();

    expect(readStoredAccountStore()).toEqual({
      version: 2,
      activeAccountId: CANONICAL_ID,
      accounts: { [CANONICAL_ID]: legacy },
    });
    expect(values.has(LEGACY_SESSION_KEY)).toBe(false);
  });

  test('serializes migration persistence and cleans plaintext legacy after v3 is stored', async () => {
    const blockerSession = makeSession({ access_token: 'blocker-token' });
    seedActiveSession(blockerSession);
    const writeStarted = deferred<void>();
    const releaseWrite = deferred<void>();
    storage.setItem.mockImplementationOnce(async (key, value) => {
      writeStarted.resolve();
      await releaseWrite.promise;
      values.set(key, value);
    });

    const blockedSave = saveSession(blockerSession);
    await writeStarted.promise;
    const legacy = makeSession({ access_token: 'legacy-token' });
    values.delete(ACCOUNTS_V2_KEY);
    values.set(LEGACY_SESSION_KEY, JSON.stringify(legacy));

    const pendingAccounts = listAccounts();
    try {
      await flushAccountWrites();
      expect(storage.setItem).toHaveBeenCalledTimes(1);
    } finally {
      releaseWrite.resolve();
      await blockedSave;
    }
    await expect(pendingAccounts).resolves.toEqual([metadataOf(blockerSession)]);
    await flushAccountWrites();

    expect(readStoredAccountStore().accounts[CANONICAL_ID]).toEqual(storedMetadataOf(blockerSession));
    expect(values.has(LEGACY_SESSION_KEY)).toBe(false);
  });

  test('serializes a concurrent loader behind v2-to-v3 migration so it cannot see an empty store', async () => {
    const stored = makeSession({ access_token: 'migrated-token' });
    seedActiveSession(stored);
    const writeStarted = deferred<void>();
    const releaseWrite = deferred<void>();
    jest.mocked(Keychain.setGenericPassword).mockImplementationOnce(async (_username, password, options) => {
      writeStarted.resolve();
      await releaseWrite.promise;
      const service = options?.service ?? '';
      keychain.set(service, password);
      secretKeysByPayload.set(password, decodeURIComponent(service.slice(KEYCHAIN_SERVICE.length + 1)));
      return { service, storage: 'keychain' };
    });

    const originalGetItem = storage.getItem.getMockImplementation()!;
    const releaseLoaderRead = deferred<void>();
    let blockNextV2Read = false;
    storage.getItem.mockImplementation(async (key) => {
      if (key === ACCOUNTS_V2_KEY && blockNextV2Read) {
        blockNextV2Read = false;
        await releaseLoaderRead.promise;
        return values.get(key) ?? null;
      }
      return originalGetItem(key);
    });

    const migration = migrateLegacyAccountStore();
    let loader: ReturnType<typeof loadSession> | null = null;
    try {
      await writeStarted.promise;
      blockNextV2Read = true;
      loader = loadSession();
      // The unfixed reader reaches the v2 read and pauses here. The fixed reader
      // remains queued behind migration until the v3 record is authoritative.
      await flushAccountWrites();
      releaseWrite.resolve();
      await migration;
      releaseLoaderRead.resolve();

      await expect(loader).resolves.toEqual({
        ...stored,
        refresh_token: '',
        session_id: '',
        secret_key: expect.any(String),
      });
      expect(values.has(ACCOUNTS_V2_KEY)).toBe(false);
      expect(values.has(ACCOUNTS_V3_KEY)).toBe(true);
    } finally {
      releaseWrite.resolve();
      releaseLoaderRead.resolve();
      await migration;
      await loader;
    }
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
    await flushAccountWrites();
    expect(storage.setItem).toHaveBeenCalledTimes(1);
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

    await expect(listAccounts()).resolves.toEqual([metadataOf(refreshed)]);
    await expect(loadSession()).resolves.toEqual({
      ...refreshed,
      refresh_token: '',
      session_id: '',
      secret_key: expect.any(String),
    });
    expect(readStoredAccountStore()).toEqual({
      version: 3,
      activeAccountId: CANONICAL_ID,
      accounts: { [CANONICAL_ID]: storedMetadataOf(refreshed) },
    });
  });

  test('preserves an ambiguous legacy store when secure migration cannot represent its collisions', async () => {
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
    const raw = values.get(ACCOUNTS_V2_KEY);
    const refreshed = makeSession({ access_token: 'refreshed-token', user: makeUser({ username: 'alice' }) });

    await expect(storeSession(refreshed)).rejects.toBeInstanceOf(SessionNetworkError);

    expect(values.get(ACCOUNTS_V2_KEY)).toBe(raw);
    expect(values.has(ACCOUNTS_V3_KEY)).toBe(false);
    expect(readStoredAccountStore()).toEqual(original);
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

describe('logout coordination', () => {
  const originalFetch = global.fetch;
  const fetchMock = jest.fn();

  beforeEach(() => {
    fetchMock.mockReset();
    global.fetch = fetchMock;
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it.each(['explicit', 'implicit'] as const)(
    'preserves a queued re-login when %s account logout captures the prior session',
    async (mode) => {
      const reloggedIn = makeSession({
        access_token: 'relogin-token',
        access_expires_at: Math.floor(Date.now() / 1000) + 7200,
        refresh_token: 'relogin-refresh-token',
        session_id: 'relogin-session',
      });
      const blockerEntered = deferred<void>();
      const releaseBlocker = deferred<void>();
      storage.setItem.mockImplementationOnce(async (key, value) => {
        blockerEntered.resolve();
        await releaseBlocker.promise;
        values.set(key, value);
      });

      const blocker = saveSession(makeSession({ access_token: 'blocker-token' }));
      await blockerEntered.promise;
      const client =
        mode === 'explicit' ? new NewApiClient(SITE, CANONICAL_ID) : new NewApiClient(SITE);
      const pendingLogout = client.logout();
      const relogin = saveSession(reloggedIn);
      await flushAccountWrites();

      const logoutResult = pendingLogout.then(
        () => {
          throw new Error('Expected logout to reject after losing its account CAS');
        },
        (error: unknown) => {
          expect(error).toBeInstanceOf(SessionNetworkError);
          expect((error as Error).message).toMatch(/local session was preserved/);
        },
      );
      releaseBlocker.resolve();
      await Promise.all([blocker, relogin, logoutResult]);

      expect(await loadSession()).toEqual({ ...reloggedIn, secret_key: expect.any(String) });
      expect(readStoredAccountStore().accounts[CANONICAL_ID]).toEqual(storedMetadataOf(reloggedIn));
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe('Bearer blocker-token');
    },
  );

  it('preserves a re-login that lands during the first account-store read', async () => {
    const reloggedIn = makeSession({
      access_token: 'relogin-token',
      access_expires_at: Math.floor(Date.now() / 1000) + 7200,
      refresh_token: 'relogin-refresh-token',
      session_id: 'relogin-session',
    });
    seedAccountStore({ version: 2, activeAccountId: null, accounts: {} });
    const firstReadStarted = deferred<void>();
    const releaseFirstRead = deferred<void>();
    storage.getItem.mockImplementationOnce(async (key) => {
      const snapshot = values.get(key) ?? null;
      firstReadStarted.resolve();
      await releaseFirstRead.promise;
      return snapshot;
    });
    fetchMock.mockResolvedValue(makeResponse(200, { success: true }));

    const pendingLogout = new NewApiClient(SITE, CANONICAL_ID).logout();
    await firstReadStarted.promise;
    const relogin = saveSession(reloggedIn);
    releaseFirstRead.resolve();
    await Promise.all([relogin, pendingLogout]);
    const afterRelogin = readStoredAccountStore();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(readStoredAccountStore()).toEqual(afterRelogin);
    expect(storage.getItem.mock.calls.filter(([key]) => key === ACCOUNTS_V2_KEY)).toHaveLength(2);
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
    fetchMock.mockReset();
    global.fetch = fetchMock;
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  test('shares one refresh promise for the same account', async () => {
    let calls = 0;
    const refreshed = makeSession({ access_token: 'new-token' });
    const refresh = async () => {
      calls += 1;
      await Promise.resolve();
      return refreshed;
    };

    const [a, b] = await Promise.all([
      refreshAccountSecret('https://a.example|1', refresh),
      refreshAccountSecret('https://a.example|1', refresh),
    ]);

    expect([a, b]).toEqual([refreshed, refreshed]);
    expect(calls).toBe(1);
  });

  test('refreshes different accounts concurrently while same-account calls serialize', async () => {
    const first = makeSession({ access_token: 'first-token' });
    const second = makeSession({
      baseUrl: 'https://b.example',
      access_token: 'second-token',
      user: makeUser({ id: 9, username: 'bob' }),
    });
    const firstStarted = deferred<void>();
    const releaseFirst = deferred<void>();
    let firstCalls = 0;
    let secondCalls = 0;
    let active = 0;
    let maxActive = 0;

    const firstRequest = refreshAccountSecret(accountIdOf(first), async () => {
      firstCalls += 1;
      active += 1;
      maxActive = Math.max(maxActive, active);
      firstStarted.resolve();
      await releaseFirst.promise;
      active -= 1;
      return makeSession({ access_token: 'refreshed-first' });
    });
    await firstStarted.promise;
    const duplicateFirstRequest = refreshAccountSecret(accountIdOf(first), async () => {
      firstCalls += 1;
      return makeSession({ access_token: 'duplicate-first' });
    });
    const secondRequest = refreshAccountSecret(accountIdOf(second), async () => {
      secondCalls += 1;
      active += 1;
      maxActive = Math.max(maxActive, active);
      await Promise.resolve();
      active -= 1;
      return makeSession({ access_token: 'refreshed-second' });
    });

    await expect(secondRequest).resolves.toEqual(makeSession({ access_token: 'refreshed-second' }));
    expect(firstCalls).toBe(1);
    expect(secondCalls).toBe(1);
    expect(maxActive).toBe(2);
    releaseFirst.resolve();
    await expect(firstRequest).resolves.toEqual(makeSession({ access_token: 'refreshed-first' }));
    await expect(duplicateFirstRequest).resolves.toEqual(makeSession({ access_token: 'refreshed-first' }));
    expect(firstCalls).toBe(1);
  });

  test('reuses a session stored after the request read its stale credentials', async () => {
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
    seedSecureSession(refreshed);
    const refreshedStore = values.get(ACCOUNTS_V3_KEY) as string;
    const refreshedSecret = keychain.get(serviceFor(CANONICAL_ID)) as string;
    seedSecureSession(session);
    storage.getItem.mockImplementationOnce(async (key) => {
      const staleValue = values.get(key) ?? null;
      if (key === ACCOUNTS_V3_KEY) {
        values.set(ACCOUNTS_V3_KEY, refreshedStore);
        keychain.set(serviceFor(CANONICAL_ID), refreshedSecret);
      }
      return staleValue;
    });
    fetchMock.mockResolvedValueOnce(makeResponse(200, { success: true, data: makeUser() }));

    await expect(new NewApiClient(SITE, CANONICAL_ID).getSelf()).resolves.toEqual(makeUser());

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe(`${SITE}/api/user/self`);
    expect(fetchMock.mock.calls[0][1]).toMatchObject({
      headers: { Authorization: 'Bearer new-token' },
    });
    expect(await loadSession()).toEqual({
      ...refreshed,
      session_id: '',
    });
  });

  test('does not recreate an account removed after its refresh started', async () => {
    const session = makeSession({
      access_token: 'expired-token',
      access_expires_at: 1,
      refresh_token: 'refresh-token',
      session_id: 'session-id',
    });
    seedActiveSession(session);
    const response = deferred<Response>();
    const refreshStarted = deferred<void>();
    fetchMock.mockImplementationOnce(() => {
      refreshStarted.resolve();
      return response.promise;
    });

    const pending = new NewApiClient(SITE, CANONICAL_ID).refresh(session);
    await refreshStarted.promise;
    await removeAccount(CANONICAL_ID);
    const afterRemoval = readStoredAccountStore();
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

    await expect(pending).rejects.toBeInstanceOf(SessionExpiredError);
    expect(await loadSessionById(CANONICAL_ID)).toBeNull();
    expect(readStoredAccountStore()).toEqual(afterRemoval);
  });

  test('returns a concurrent re-login instead of overwriting it with an older refresh', async () => {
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
    const response = deferred<Response>();
    const refreshStarted = deferred<void>();
    fetchMock.mockImplementationOnce(() => {
      refreshStarted.resolve();
      return response.promise;
    });

    const pending = new NewApiClient(SITE, CANONICAL_ID).refresh(session);
    await refreshStarted.promise;
    await saveSession(reloggedIn);
    const afterRelogin = readStoredAccountStore();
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

    await expect(pending).resolves.toEqual({ ...reloggedIn, secret_key: expect.any(String) });
    expect(await loadSession()).toEqual({ ...reloggedIn, secret_key: expect.any(String) });
    expect(readStoredAccountStore()).toEqual(afterRelogin);
  });

  test('persists refreshed credentials while preserving a profile-only update', async () => {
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
    seedSecureSession(session);
    const response = deferred<Response>();
    const refreshStarted = deferred<void>();
    fetchMock.mockImplementationOnce(() => {
      refreshStarted.resolve();
      return response.promise;
    });

    const pending = new NewApiClient(SITE, CANONICAL_ID).refresh(session);
    await refreshStarted.promise;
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
    await saveSession({
      ...session,
      access_token: '',
      refresh_token: '',
      session_id: '',
      user: updatedUser,
    });

    const stored = await pending;
    expect(stored).toEqual({
      ...session,
      access_token: 'new-token',
      access_expires_at: accessExpiresAt,
      refresh_token: 'new-refresh-token',
      session_id: 'new-session',
      user: updatedUser,
    });
    expect(await loadSession()).toEqual({ ...stored, secret_key: expect.any(String) });
  });

  test('does not delete a concurrent re-login when an older refresh is rejected', async () => {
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
    const refreshStarted = deferred<void>();
    fetchMock.mockImplementationOnce(() => {
      refreshStarted.resolve();
      return response.promise;
    });

    const pending = new NewApiClient(SITE, CANONICAL_ID).getSelf();
    await refreshStarted.promise;
    await saveSession(reloggedIn);
    response.resolve(makeResponse(401, { success: false, message: 'invalid refresh token' }));

    await expect(pending).rejects.toBeInstanceOf(SessionExpiredError);
    expect(await loadSession()).toEqual({ ...reloggedIn, secret_key: expect.any(String) });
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

  test.each(['proactive refresh', 'after a 401'] as const)(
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
        fetchMock.mockResolvedValueOnce(makeResponse(401, { success: false, message: 'Unauthorized' }));
      }
      fetchMock.mockResolvedValueOnce(
        makeResponse(
          429,
          { success: false, message: 'Too Many Requests' },
          { 'retry-after': '2' },
        ),
      );
      const client = new NewApiClient(SITE, CANONICAL_ID);

      await expect(client.getSelf()).rejects.toBeInstanceOf(RateLimitError);

      expect(await loadSession()).toEqual(session);
      expect(fetchMock).toHaveBeenCalledTimes(proactive ? 1 : 2);
    },
  );

  test.each([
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
    fetchMock.mockImplementationOnce(respond);
    const client = new NewApiClient(SITE, CANONICAL_ID);

    await expect(client.getSelf()).rejects.toBeInstanceOf(SessionExpiredError);

    expect(await loadSessionById(CANONICAL_ID)).toBeNull();
    expect(await listAccounts()).toEqual([unrelated]);
    expect(await loadSession()).toEqual(unrelated);
  });

  test('classifies malformed refresh-cookie encoding as SessionNetworkError', async () => {
    const session = makeSession({
      access_token: 'expired-token',
      access_expires_at: 1,
      refresh_token: 'refresh-token',
    });
    seedActiveSession(session);
    fetchMock.mockResolvedValueOnce(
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
    expect(await loadSession()).toEqual(session);
  });

  test.each([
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
      fetchMock.mockResolvedValueOnce(makeResponse(200, { success: true, data }));
      const client = new NewApiClient(SITE, CANONICAL_ID);

      await expect(client.refresh(session)).rejects.toBeInstanceOf(SessionNetworkError);

      expect(storage.setItem).not.toHaveBeenCalled();
      expect(await loadSession()).toEqual(session);
    },
  );
});
