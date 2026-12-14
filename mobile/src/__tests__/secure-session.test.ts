import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Keychain from 'react-native-keychain';
import * as api from '../api';
import * as secretManifest from '../secret-manifest';
import type { SecureStorageMigrationStatus, StoredSession } from '../api';
import type { SelfUser } from '../types';

jest.mock('@react-native-async-storage/async-storage', () => ({
  __esModule: true,
  default: {
    getItem: jest.fn(),
    setItem: jest.fn(),
    removeItem: jest.fn(),
  },
}));

jest.mock('react-native-keychain', () => ({
  getGenericPassword: jest.fn(),
  setGenericPassword: jest.fn(),
  resetGenericPassword: jest.fn(),
}));

jest.mock('../secret-manifest', () => ({
  addKnownSecretKey: jest.fn(async () => undefined),
  removeKnownSecretKey: jest.fn(async () => undefined),
  reconcileKnownSecretKeys: jest.fn(async () => undefined),
}));

jest.mock('../rate-limit', () => ({
  acquireSlot: jest.fn().mockResolvedValue(undefined),
  noteLimited: jest.fn(),
  noteServed: jest.fn(),
  releaseSlot: jest.fn(),
}));

const SERVICE = 'org.mutantcat.newapiapp.session';
const V2_KEY = 'newapi.accounts.v2';
const V3_KEY = 'newapi.accounts.v3';
const LEGACY_SESSION_KEY = 'newapi.session.v1';
const OUTBOX_KEY = 'newapi.pending-secret-deletions.v1';
const TOMBSTONES_KEY = 'newapi.account-tombstones.v1';
const SITE = 'https://a.example';
const ACCOUNT_ID = `${SITE}|7`;
const storage = jest.mocked(AsyncStorage);
const originalFetch = global.fetch;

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

function metadataOf(session: StoredSession): Record<string, unknown> {
  const secretKey = session.secret_key ?? secretKeysByPayload.get(secretOf(session));
  const metadata: Record<string, unknown> = {
    baseUrl: session.baseUrl,
    access_expires_at: session.access_expires_at,
  };
  if (secretKey) {
    metadata.secret_key = secretKey;
  }
  if (session.user !== undefined) {
    metadata.user = session.user;
  }
  return metadata;
}

function secretOf(session: StoredSession): string {
  return JSON.stringify({
    access_token: session.access_token,
    refresh_token: session.refresh_token ?? '',
    session_id: session.session_id ?? '',
  });
}

function serviceFor(key: string): string {
  return `${SERVICE}.${encodeURIComponent(key)}`;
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

function seedV2Accounts(
  activeAccountId: string,
  accounts: Record<string, StoredSession>,
): string {
  const raw = JSON.stringify({
    version: 2,
    activeAccountId,
    accounts,
  });
  values.set(V2_KEY, raw);
  return raw;
}

function seedV2(session: StoredSession): string {
  return seedV2Accounts(ACCOUNT_ID, { [ACCOUNT_ID]: session });
}

function seedV3(session: StoredSession): void {
  values.set(
    V3_KEY,
    JSON.stringify({
      version: 3,
      activeAccountId: ACCOUNT_ID,
      accounts: { [ACCOUNT_ID]: metadataOf(session) },
    }),
  );
  keychain.set(serviceFor(ACCOUNT_ID), secretOf(session));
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
  values.set(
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
  keychain.set(serviceFor('generation-a'), secretOf(canonical));
  keychain.set(serviceFor('generation-b'), secretOf(active));
  return { canonical, active };
}

function readV3(): {
  version: number;
  activeAccountId: string | null;
  accounts: Record<string, Record<string, unknown>>;
} {
  const raw = values.get(V3_KEY);
  if (!raw) throw new Error('v3 account store was not persisted');
  return JSON.parse(raw) as {
    version: number;
    activeAccountId: string | null;
    accounts: Record<string, Record<string, unknown>>;
  };
}

let values: Map<string, string>;
let keychain: Map<string, string>;

beforeEach(() => {
  api.__resetSecureMigrationStateForTests();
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
  jest.mocked(Keychain.getGenericPassword).mockReset().mockImplementation(async (options) => {
    const service = options?.service ?? '';
    const password = keychain.get(service);
    return password ? { username: 'session', password, service, storage: 'keychain' } : false;
  });
  jest.mocked(Keychain.setGenericPassword).mockReset().mockImplementation(async (_username, password, options) => {
    const service = options?.service ?? '';
    keychain.set(service, password);
    secretKeysByPayload.set(password, decodeURIComponent(service.slice(SERVICE.length + 1)));
    return { service, storage: 'keychain' };
  });
  jest.mocked(Keychain.resetGenericPassword).mockReset().mockImplementation(async (options) => {
    keychain.delete(options?.service ?? '');
    return true;
  });
});

afterEach(() => {
  global.fetch = originalFetch;
  jest.restoreAllMocks();
});

describe('mobile secure session storage', () => {
  test('migrates every v2 secret before saving token-free v3 metadata', async () => {
    const first = makeSession();
    const second = makeSession({
      baseUrl: 'https://b.example',
      access_token: 'second-access',
      refresh_token: 'second-refresh',
      session_id: 'second-session',
      user: makeUser({ id: 9, username: 'bob' }),
    });
    const secondId = api.accountIdOf(second);
    values.set(
      V2_KEY,
      JSON.stringify({
        version: 2,
        activeAccountId: ACCOUNT_ID,
        accounts: { [ACCOUNT_ID]: first, [secondId]: second },
      }),
    );

    const migrate = api.migrateLegacyAccountStore;
    expect(typeof migrate).toBe('function');
    await expect(migrate()).resolves.toEqual({ secureWriteFailed: false, cleanupPending: false });

    expect(jest.mocked(Keychain.setGenericPassword).mock.calls).toEqual([
      [
        'session',
        secretOf(first),
        { service: expect.not.stringContaining(encodeURIComponent(ACCOUNT_ID)) },
      ],
      [
        'session',
        secretOf(second),
        { service: expect.not.stringContaining(encodeURIComponent(secondId)) },
      ],
    ]);
    expect(jest.mocked(Keychain.setGenericPassword).mock.calls[0][2]?.service).not.toBe(
      jest.mocked(Keychain.setGenericPassword).mock.calls[1][2]?.service,
    );
    expect(values.has(V2_KEY)).toBe(false);
    expect(readV3()).toEqual({
      version: 3,
      activeAccountId: ACCOUNT_ID,
      accounts: {
        [ACCOUNT_ID]: metadataOf(first),
        [secondId]: metadataOf(second),
      },
    });
    expect(readV3().accounts[ACCOUNT_ID]).not.toHaveProperty('access_token');
    expect(readV3().accounts[ACCOUNT_ID]).not.toHaveProperty('refresh_token');
    expect(readV3().accounts[ACCOUNT_ID]).not.toHaveProperty('session_id');
  });

  test('preserves v2 unchanged and creates no v3 when a secure write fails', async () => {
    const session = makeSession();
    const original = seedV2(session);
    jest.mocked(Keychain.setGenericPassword).mockRejectedValueOnce(new Error('keychain unavailable'));
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    const migrate = api.migrateLegacyAccountStore;
    await expect(migrate()).resolves.toEqual({ secureWriteFailed: true, cleanupPending: false });

    expect(values.get(V2_KEY)).toBe(original);
    expect(values.has(V3_KEY)).toBe(false);
    expect(warn).toHaveBeenCalled();
    await expect(api.loadSession()).resolves.toEqual(session);
  });

  test('rejects active-account changes after a failed secure migration without rewriting v2', async () => {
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
    jest
      .mocked(Keychain.setGenericPassword)
      .mockResolvedValueOnce({ service: serviceFor(ACCOUNT_ID), storage: 'keychain' })
      .mockRejectedValueOnce(new Error('keychain unavailable'));
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    const migrate = api.migrateLegacyAccountStore;
    await expect(migrate()).resolves.toEqual({ secureWriteFailed: true, cleanupPending: false });

    const activation = api.setActiveAccount(targetId);
    await expect(activation).rejects.toBeInstanceOf(api.SessionNetworkError);
    await expect(activation).rejects.toThrow(/plaintext account storage/i);

    expect(values.get(V2_KEY)).toBe(original);
    expect(values.has(V3_KEY)).toBe(false);
    expect(storage.setItem.mock.calls.every(([key]) => key === OUTBOX_KEY)).toBe(true);
  });

  test('blocks an activation queued behind a failing migration before rewriting v2', async () => {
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
    const failWrite = deferred<never>();
    jest
      .mocked(Keychain.setGenericPassword)
      .mockResolvedValueOnce({ service: serviceFor(ACCOUNT_ID), storage: 'keychain' })
      .mockImplementationOnce(() => {
        writeStarted.resolve();
        return failWrite.promise;
      });
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    const migration = api.migrateLegacyAccountStore();
    await writeStarted.promise;
    const activation = api.setActiveAccount(targetId);
    const activationError = activation.then(
      () => null,
      (error: unknown) => error,
    );

    failWrite.reject(new Error('keychain unavailable'));

    await expect(migration).resolves.toEqual({ secureWriteFailed: true, cleanupPending: false });
    expect(await activationError).toBeInstanceOf(api.SessionNetworkError);
    expect(await activationError).toHaveProperty('message', expect.stringMatching(/plaintext account storage/i));
    expect(values.get(V2_KEY)).toBe(original);
    expect(values.has(V3_KEY)).toBe(false);
    expect(storage.setItem.mock.calls.every(([key]) => key === OUTBOX_KEY)).toBe(true);
  });

  test('scrubs every matching v2 entry after a failed secure migration and preserves unrelated values', async () => {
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
    values.set(V2_KEY, original);
    values.set(LEGACY_SESSION_KEY, JSON.stringify(active));
    jest
      .mocked(Keychain.setGenericPassword)
      .mockImplementationOnce(async (_username, password, options) => {
        const service = options?.service ?? '';
        keychain.set(service, password);
        return { service, storage: 'keychain' };
      })
      .mockRejectedValueOnce(new Error('keychain unavailable'));
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    const migrate = api.migrateLegacyAccountStore;
    await expect(migrate()).resolves.toEqual({ secureWriteFailed: true, cleanupPending: false });
    const migratedService = jest.mocked(Keychain.setGenericPassword).mock.calls[0][2]?.service ?? '';
    expect(migratedService).not.toBe(serviceFor(ACCOUNT_ID));
    expect(keychain.get(migratedService)).toBe(secretOf(active));
    keychain.set(serviceFor(ACCOUNT_ID), secretOf(active));
    storage.setItem.mockClear();

    await expect(api.removeAccount(ACCOUNT_ID)).resolves.toBe(true);

    expect(storage.setItem.mock.calls[0][0]).toBe(TOMBSTONES_KEY);
    expect(JSON.parse(values.get(TOMBSTONES_KEY) ?? 'null')).toEqual({ [ACCOUNT_ID]: [null] });
    const scrubbed = values.get(V2_KEY) ?? '';
    expect(scrubbed).not.toContain(active.access_token);
    expect(JSON.parse(scrubbed)).toEqual({
      version: 2,
      activeAccountId: null,
      accounts: { [otherId]: other },
      unrelated: { keep: true },
    });
    expect(values.has(LEGACY_SESSION_KEY)).toBe(false);
    expect(Keychain.resetGenericPassword).toHaveBeenCalledWith({ service: serviceFor(ACCOUNT_ID) });
    expect(Keychain.resetGenericPassword).toHaveBeenCalledWith({ service: migratedService });
    expect(keychain.has(serviceFor(ACCOUNT_ID))).toBe(false);
    expect(keychain.has(migratedService)).toBe(false);
    expect(values.has(OUTBOX_KEY)).toBe(false);
    expect(values.has(V3_KEY)).toBe(false);
    await expect(api.listAccounts()).resolves.toEqual([other]);
    await expect(api.loadSession()).resolves.toBeNull();
    await expect(api.loadSessionById(ACCOUNT_ID)).resolves.toBeNull();

    api.__resetSecureMigrationStateForTests();
    await expect(api.listAccounts()).resolves.toEqual([other]);
    await expect(api.loadSession()).resolves.toBeNull();
    await expect(api.loadSessionById(ACCOUNT_ID)).resolves.toBeNull();
    expect(values.get(V2_KEY)).toBe(scrubbed);
  });

  test('preserves an unrelated legacy single-session record during blocked v2 scrubbing', async () => {
    const active = makeSession();
    const other = makeSession({
      baseUrl: 'https://b.example',
      access_token: 'other-access',
      user: makeUser({ id: 9, username: 'bob' }),
    });
    const otherId = api.accountIdOf(other);
    seedV2Accounts(ACCOUNT_ID, { [ACCOUNT_ID]: active, [otherId]: other });
    const legacyRaw = JSON.stringify(other);
    values.set(LEGACY_SESSION_KEY, legacyRaw);
    jest.mocked(Keychain.setGenericPassword).mockRejectedValueOnce(new Error('keychain unavailable'));
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    await api.migrateLegacyAccountStore();

    await expect(api.removeAccount(ACCOUNT_ID)).resolves.toBe(true);

    expect(values.get(LEGACY_SESSION_KEY)).toBe(legacyRaw);
    expect(JSON.parse(values.get(V2_KEY) ?? 'null').accounts).toEqual({ [otherId]: other });
  });

  test('retries tombstoned account cleanup and only succeeds after secure erasure', async () => {
    const session = makeSession();
    seedV2(session);
    jest.mocked(Keychain.setGenericPassword).mockRejectedValueOnce(new Error('keychain unavailable'));
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    await api.migrateLegacyAccountStore();
    keychain.set(serviceFor(ACCOUNT_ID), secretOf(session));
    jest.mocked(Keychain.resetGenericPassword).mockImplementation(async (options) => {
      if ((options?.service ?? '') === serviceFor(ACCOUNT_ID)) {
        throw new Error('delete failed');
      }
      keychain.delete(options?.service ?? '');
      return true;
    });
    const statuses: SecureStorageMigrationStatus[] = [];
    const unsubscribe = api.subscribeSecureStorageStatus((status) => statuses.push(status));

    await expect(api.removeAccount(ACCOUNT_ID)).rejects.toThrow(/cleanup|secret/i);
    await expect(api.removeAccount(ACCOUNT_ID)).rejects.toThrow(/cleanup|secret/i);
    unsubscribe();

    expect(JSON.parse(values.get(TOMBSTONES_KEY) ?? 'null')).toEqual({ [ACCOUNT_ID]: [null] });
    expect(JSON.parse(values.get(V2_KEY) ?? 'null').accounts).toEqual({});
    expect(keychain.has(serviceFor(ACCOUNT_ID))).toBe(true);
    expect(JSON.parse(values.get(OUTBOX_KEY) ?? 'null')).toContain(ACCOUNT_ID);
    expect(api.getSecureStorageStatus().cleanupPending).toBe(true);
    expect(statuses[statuses.length - 1]?.cleanupPending).toBe(true);
    expect(api.secureStorageWarningText(api.getSecureStorageStatus())).not.toBeNull();

    jest.mocked(Keychain.resetGenericPassword).mockImplementation(async (options) => {
      keychain.delete(options?.service ?? '');
      return true;
    });
    await expect(api.removeAccount(ACCOUNT_ID)).resolves.toBe(true);

    expect(JSON.parse(values.get(TOMBSTONES_KEY) ?? 'null')).toEqual({ [ACCOUNT_ID]: [null] });
    expect(keychain.has(serviceFor(ACCOUNT_ID))).toBe(false);
    expect(values.has(OUTBOX_KEY)).toBe(false);
    expect(api.getSecureStorageStatus().cleanupPending).toBe(false);
    await expect(api.listAccounts()).resolves.toEqual([]);
    await expect(api.loadSession()).resolves.toBeNull();
    await expect(api.loadSessionById(ACCOUNT_ID)).resolves.toBeNull();
  });

  test('retries tombstoned plaintext scrubbing until the rewrite persists', async () => {
    const session = makeSession();
    const original = seedV2(session);
    jest.mocked(Keychain.setGenericPassword).mockRejectedValueOnce(new Error('keychain unavailable'));
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    await api.migrateLegacyAccountStore();
    const setItem = storage.setItem.getMockImplementation()!;
    storage.setItem.mockImplementation(async (key: string, value: string) => {
      if (key === V2_KEY) throw new Error('plaintext write failed');
      await setItem(key, value);
    });

    await expect(api.removeAccount(ACCOUNT_ID)).rejects.toThrow(/cleanup.*plaintext/i);
    await expect(api.removeAccount(ACCOUNT_ID)).rejects.toThrow(/cleanup.*plaintext/i);

    expect(JSON.parse(values.get(TOMBSTONES_KEY) ?? 'null')).toEqual({ [ACCOUNT_ID]: [null] });
    expect(values.get(V2_KEY)).toBe(original);
    expect(Keychain.resetGenericPassword).toHaveBeenCalledWith({ service: serviceFor(ACCOUNT_ID) });
    expect(api.getSecureStorageStatus().cleanupPending).toBe(true);
    expect(api.secureStorageWarningText(api.getSecureStorageStatus())).not.toBeNull();

    storage.setItem.mockImplementation(setItem);
    await expect(api.removeAccount(ACCOUNT_ID)).resolves.toBe(true);

    expect(JSON.parse(values.get(TOMBSTONES_KEY) ?? 'null')).toEqual({ [ACCOUNT_ID]: [null] });
    expect(JSON.parse(values.get(V2_KEY) ?? 'null').accounts).toEqual({});
    expect(values.get(V2_KEY)).not.toBe(original);
    expect(values.has(OUTBOX_KEY)).toBe(false);
    expect(api.getSecureStorageStatus().cleanupPending).toBe(false);
    await expect(api.listAccounts()).resolves.toEqual([]);
    await expect(api.loadSession()).resolves.toBeNull();
  });

  test('allows logout to scrub a v2 account after a failed secure migration', async () => {
    const session = makeSession();
    seedV2(session);
    jest.mocked(Keychain.setGenericPassword).mockRejectedValueOnce(new Error('keychain unavailable'));
    global.fetch = jest.fn().mockRejectedValue(new Error('offline'));
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(api.migrateLegacyAccountStore()).resolves.toEqual({
      secureWriteFailed: true,
      cleanupPending: false,
    });
    await expect(new api.NewApiClient(SITE, ACCOUNT_ID).logout()).resolves.toBeUndefined();

    expect(JSON.parse(values.get(TOMBSTONES_KEY) ?? 'null')).toEqual({ [ACCOUNT_ID]: [null] });
    expect(JSON.parse(values.get(V2_KEY) ?? 'null').accounts).toEqual({});
    expect(values.get(V2_KEY)).not.toContain(session.access_token);
    expect(values.has(V3_KEY)).toBe(false);
    await expect(api.listAccounts()).resolves.toEqual([]);
    await expect(api.loadSession()).resolves.toBeNull();
  });

  test('surfaces tombstone persistence failures without hiding the account', async () => {
    const session = makeSession();
    const original = seedV2(session);
    jest.mocked(Keychain.setGenericPassword).mockRejectedValueOnce(new Error('keychain unavailable'));
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    await api.migrateLegacyAccountStore();
    storage.setItem.mockImplementation(async (key, value) => {
      if (key === TOMBSTONES_KEY) {
        throw new Error('tombstone storage unavailable');
      }
      values.set(key, value);
    });

    await expect(api.removeAccount(ACCOUNT_ID)).rejects.toThrow(/tombstone/i);

    expect(values.get(V2_KEY)).toBe(original);
    expect(values.has(TOMBSTONES_KEY)).toBe(false);
    await expect(api.listAccounts()).resolves.toEqual([session]);
  });

  test('keeps the memory session when tombstone persistence fails', async () => {
    const persisted = makeSession({
      access_token: 'persisted-access',
      secret_key: 'persisted-generation',
    });
    values.set(
      V3_KEY,
      JSON.stringify({
        version: 3,
        activeAccountId: ACCOUNT_ID,
        accounts: { [ACCOUNT_ID]: metadataOf(persisted) },
      }),
    );
    keychain.set(serviceFor('persisted-generation'), secretOf(persisted));
    const memory = makeSession({
      access_token: 'memory-access',
      refresh_token: 'memory-refresh',
      session_id: 'memory-session',
    });
    jest.mocked(Keychain.setGenericPassword).mockRejectedValueOnce(new Error('keychain unavailable'));
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    await expect(api.saveSession(memory)).resolves.toEqual(memory);
    const original = values.get(V3_KEY);
    storage.setItem.mockImplementation(async (key: string, value: string) => {
      if (key === TOMBSTONES_KEY) throw new Error('tombstone storage unavailable');
      values.set(key, value);
    });

    await expect(api.removeAccount(ACCOUNT_ID)).rejects.toThrow(/tombstone/i);

    expect(values.get(V3_KEY)).toBe(original);
    expect(values.has(TOMBSTONES_KEY)).toBe(false);
    await expect(api.listAccounts()).resolves.toEqual([memory]);
    await expect(api.loadSession()).resolves.toEqual(memory);
    await expect(api.loadSessionById(ACCOUNT_ID)).resolves.toEqual(memory);
  });

  test('keeps a committed fresh login visible when post-commit tombstone clearance fails', async () => {
    const session = makeSession();
    seedV2(session);
    jest.mocked(Keychain.setGenericPassword).mockRejectedValueOnce(new Error('keychain unavailable'));
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    await api.migrateLegacyAccountStore();
    await api.removeAccount(ACCOUNT_ID);

    const login = makeSession({
      access_token: 'fresh-login-token',
      refresh_token: 'fresh-refresh-token',
      session_id: 'fresh-session-id',
    });
    const setItem = storage.setItem.getMockImplementation()!;
    storage.setItem.mockImplementation(async (key: string, value: string) => {
      if (key === TOMBSTONES_KEY) throw new Error('tombstone clearance failed');
      await setItem(key, value);
    });

    await expect(api.saveSession(login)).rejects.toThrow(/tombstone/i);

    const committed = readV3().accounts[ACCOUNT_ID];
    const generation = committed.secret_key as string;
    expect(committed).toEqual(metadataOf(login));
    expect(JSON.parse(values.get(TOMBSTONES_KEY) ?? 'null')).toEqual({ [ACCOUNT_ID]: [null] });
    expect(keychain.get(serviceFor(generation))).toBe(secretOf(login));
    expect(JSON.parse(values.get(OUTBOX_KEY) ?? 'null')).toContain(generation);

    api.__resetSecureMigrationStateForTests();
    storage.setItem.mockImplementation(setItem);
    await api.migrateLegacyAccountStore();

    await expect(api.listAccounts()).resolves.toEqual([expect.objectContaining(metadataOf(login))]);
    await expect(api.loadSession()).resolves.toMatchObject(login);
    await expect(api.loadSessionById(ACCOUNT_ID)).resolves.toMatchObject(login);
    expect(keychain.has(serviceFor(generation))).toBe(true);
    expect(values.has(OUTBOX_KEY)).toBe(false);
  });

  test('hides a v3 account when its tombstone stores the same generation', async () => {
    const session = makeSession();
    seedV3(session);
    const setItem = storage.setItem.getMockImplementation()!;
    storage.setItem.mockImplementation(async (key: string, value: string) => {
      if (key === V3_KEY) throw new Error('metadata write failed');
      await setItem(key, value);
    });

    await expect(api.removeAccount(ACCOUNT_ID)).rejects.toThrow('metadata write failed');

    expect(JSON.parse(values.get(TOMBSTONES_KEY) ?? 'null')).toEqual({
      [ACCOUNT_ID]: [ACCOUNT_ID],
    });
    await expect(api.listAccounts()).resolves.toEqual([]);
    await expect(api.loadSession()).resolves.toBeNull();
    await expect(api.loadSessionById(ACCOUNT_ID)).resolves.toBeNull();
    expect(keychain.has(serviceFor(ACCOUNT_ID))).toBe(true);
  });

  test('strips a tombstoned incoming generation before a fresh login', async () => {
    values.set(TOMBSTONES_KEY, JSON.stringify({ [ACCOUNT_ID]: ['retired-generation'] }));
    const login = makeSession({
      access_token: 'fresh-login-token',
      refresh_token: 'fresh-refresh-token',
      session_id: 'fresh-session-id',
      secret_key: 'retired-generation',
    });

    const saved = await api.saveSession(login);

    expect(saved?.secret_key).toBeUndefined();
    expect(readV3().accounts[ACCOUNT_ID].secret_key).not.toBe('retired-generation');
    expect(JSON.parse(values.get(TOMBSTONES_KEY) ?? 'null')).toEqual({});
  });

  test('tombstones persisted and memory generations when removal metadata cannot be written', async () => {
    const persisted = makeSession({
      access_token: 'persisted-access',
      refresh_token: 'persisted-refresh',
      session_id: 'persisted-session',
      secret_key: 'persisted-generation',
    });
    values.set(
      V3_KEY,
      JSON.stringify({
        version: 3,
        activeAccountId: ACCOUNT_ID,
        accounts: { [ACCOUNT_ID]: metadataOf(persisted) },
      }),
    );
    keychain.set(serviceFor('persisted-generation'), secretOf(persisted));
    const memory = makeSession({
      access_token: 'memory-access',
      refresh_token: 'memory-refresh',
      session_id: 'memory-session',
    });
    jest.mocked(Keychain.setGenericPassword).mockRejectedValueOnce(new Error('keychain unavailable'));
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(api.saveSession(memory)).resolves.toEqual(memory);
    const setItem = storage.setItem.getMockImplementation()!;
    storage.setItem.mockImplementation(async (key: string, value: string) => {
      if (key === V3_KEY) throw new Error('metadata write failed');
      await setItem(key, value);
    });

    await expect(api.removeAccount(ACCOUNT_ID)).rejects.toThrow('metadata write failed');

    const tombstones = JSON.parse(values.get(TOMBSTONES_KEY) ?? 'null') as Record<
      string,
      Array<string | null>
    >;
    expect(tombstones[ACCOUNT_ID]).toEqual(
      expect.arrayContaining(['persisted-generation', ACCOUNT_ID]),
    );
    expect(tombstones[ACCOUNT_ID]).toHaveLength(2);
    expect(JSON.parse(values.get(OUTBOX_KEY) ?? 'null')).toEqual(
      expect.arrayContaining(['persisted-generation', ACCOUNT_ID]),
    );
    expect(readV3().accounts[ACCOUNT_ID].secret_key).toBe('persisted-generation');
    await expect(api.listAccounts()).resolves.toEqual([]);
    await expect(api.loadSession()).resolves.toBeNull();
    await expect(api.loadSessionById(ACCOUNT_ID)).resolves.toBeNull();

    api.__resetSecureMigrationStateForTests();

    await expect(api.listAccounts()).resolves.toEqual([]);
    await expect(api.loadSession()).resolves.toBeNull();
    await expect(api.loadSessionById(ACCOUNT_ID)).resolves.toBeNull();
  });

  test('keeps a fresh login visible after failed removal and tombstone clearance', async () => {
    const persisted = makeSession({
      access_token: 'persisted-access',
      refresh_token: 'persisted-refresh',
      session_id: 'persisted-session',
      secret_key: 'persisted-generation',
    });
    values.set(
      V3_KEY,
      JSON.stringify({
        version: 3,
        activeAccountId: ACCOUNT_ID,
        accounts: { [ACCOUNT_ID]: metadataOf(persisted) },
      }),
    );
    keychain.set(serviceFor('persisted-generation'), secretOf(persisted));
    const memory = makeSession({
      access_token: 'memory-access',
      refresh_token: 'memory-refresh',
      session_id: 'memory-session',
    });
    jest.mocked(Keychain.setGenericPassword).mockRejectedValueOnce(new Error('keychain unavailable'));
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    await expect(api.saveSession(memory)).resolves.toEqual(memory);
    const persist = storage.setItem.getMockImplementation()!;
    storage.setItem.mockImplementation(async (key: string, value: string) => {
      if (key === V3_KEY) throw new Error('metadata write failed');
      await persist(key, value);
    });

    await expect(api.removeAccount(ACCOUNT_ID)).rejects.toThrow('metadata write failed');
    const tombstones = JSON.parse(values.get(TOMBSTONES_KEY) ?? 'null') as Record<string, string[]>;
    expect(tombstones[ACCOUNT_ID]).toEqual(
      expect.arrayContaining(['persisted-generation', ACCOUNT_ID]),
    );

    storage.setItem.mockImplementation(persist);
    const login = makeSession({
      access_token: 'fresh-login-token',
      refresh_token: 'fresh-refresh-token',
      session_id: 'fresh-session-id',
      secret_key: ACCOUNT_ID,
    });
    storage.setItem.mockImplementation(async (key: string, value: string) => {
      if (key === TOMBSTONES_KEY) throw new Error('tombstone clearance failed');
      await persist(key, value);
    });

    await expect(api.saveSession(login)).rejects.toThrow(/tombstone/i);

    const committed = readV3().accounts[ACCOUNT_ID];
    const generation = committed.secret_key as string;
    expect(generation).not.toBe(ACCOUNT_ID);
    expect(generation).not.toBe('persisted-generation');
    expect(tombstones[ACCOUNT_ID]).not.toContain(generation);
    expect(committed).toEqual({ ...metadataOf(login), secret_key: generation });
    expect(keychain.get(serviceFor(generation))).toBe(secretOf(login));

    api.__resetSecureMigrationStateForTests();
    storage.setItem.mockImplementation(persist);
    await api.migrateLegacyAccountStore();

    const expected = { ...metadataOf(login), secret_key: generation };
    await expect(api.listAccounts()).resolves.toEqual([expect.objectContaining(expected)]);
    await expect(api.loadSession()).resolves.toMatchObject({ ...login, secret_key: generation });
    await expect(api.loadSessionById(ACCOUNT_ID)).resolves.toMatchObject({
      ...login,
      secret_key: generation,
    });
    expect(keychain.has(serviceFor(generation))).toBe(true);
    expect(values.has(OUTBOX_KEY)).toBe(false);
  });

  test('tombstones every conflicting duplicate when removal metadata cannot be written', async () => {
    const { active } = seedConflictingV3Duplicates();
    const setItem = storage.setItem.getMockImplementation()!;
    let tombstonesAtCommit: Record<string, Array<string | null>> | undefined;
    let outboxAtCommit: string[] = [];
    storage.setItem.mockImplementation(async (key: string, value: string) => {
      if (key === V3_KEY) {
        tombstonesAtCommit = JSON.parse(values.get(TOMBSTONES_KEY) ?? 'null') as Record<
          string,
          Array<string | null>
        >;
        outboxAtCommit = JSON.parse(values.get(OUTBOX_KEY) ?? 'null') as string[];
        throw new Error('metadata write failed');
      }
      await setItem(key, value);
    });

    await expect(api.removeAccount(ACCOUNT_ID, active)).rejects.toThrow('metadata write failed');

    expect(tombstonesAtCommit?.[ACCOUNT_ID]).toEqual(
      expect.arrayContaining(['generation-a', 'generation-b']),
    );
    expect(tombstonesAtCommit?.[ACCOUNT_ID]).toHaveLength(2);
    expect(outboxAtCommit).toEqual(expect.arrayContaining(['generation-a', 'generation-b']));
    expect(Object.keys(readV3().accounts)).toEqual([ACCOUNT_ID, 'legacy-alias']);

    api.__resetSecureMigrationStateForTests();

    await expect(api.listAccounts()).resolves.toEqual([]);
    await expect(api.loadSession()).resolves.toBeNull();
    await expect(api.loadSessionById(ACCOUNT_ID)).resolves.toBeNull();
  });

  test('keeps legacy bare-id tombstone arrays compatible', async () => {
    const session = makeSession();
    seedV3(session);
    values.set(TOMBSTONES_KEY, JSON.stringify([ACCOUNT_ID]));

    await expect(api.listAccounts()).resolves.toEqual([expect.objectContaining(metadataOf(session))]);
    await expect(api.loadSessionById(ACCOUNT_ID)).resolves.toMatchObject(session);

    values.delete(V3_KEY);
    seedV2(session);

    await expect(api.listAccounts()).resolves.toEqual([]);
    await expect(api.loadSession()).resolves.toBeNull();
  });

  test.each([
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
    values.set(
      V3_KEY,
      JSON.stringify({
        version: 3,
        activeAccountId: ACCOUNT_ID,
        accounts: { [ACCOUNT_ID]: metadataOf(current) },
      }),
    );
    keychain.set(serviceFor('old-generation'), secretOf(previous));
    keychain.set(serviceFor('new-generation'), secretOf(current));
    values.set(TOMBSTONES_KEY, JSON.stringify({ [ACCOUNT_ID]: tombstone }));
    values.set(OUTBOX_KEY, JSON.stringify(['old-generation', 'new-generation']));

    await api.migrateLegacyAccountStore();

    await expect(api.listAccounts()).resolves.toEqual([expect.objectContaining(metadataOf(current))]);
    await expect(api.loadSession()).resolves.toMatchObject(current);
    await expect(api.loadSessionById(ACCOUNT_ID)).resolves.toMatchObject(current);
    expect(keychain.has(serviceFor('old-generation'))).toBe(false);
    expect(keychain.has(serviceFor('new-generation'))).toBe(true);
    expect(values.has(OUTBOX_KEY)).toBe(false);
  });

  test('protects non-tombstoned duplicate generations while flushing listed ones', async () => {
    const { active } = seedConflictingV3Duplicates();
    values.set(TOMBSTONES_KEY, JSON.stringify({ [ACCOUNT_ID]: ['generation-a'] }));
    values.set(OUTBOX_KEY, JSON.stringify(['generation-a', 'generation-b']));

    await api.migrateLegacyAccountStore();

    await expect(api.listAccounts()).resolves.toEqual([expect.objectContaining(metadataOf(active))]);
    expect(keychain.has(serviceFor('generation-a'))).toBe(false);
    expect(keychain.has(serviceFor('generation-b'))).toBe(true);
    expect(values.has(OUTBOX_KEY)).toBe(false);
  });

  test('clears an account tombstone after an explicit fresh login', async () => {
    const session = makeSession();
    seedV2(session);
    jest.mocked(Keychain.setGenericPassword).mockRejectedValueOnce(new Error('keychain unavailable'));
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    await api.migrateLegacyAccountStore();
    await api.removeAccount(ACCOUNT_ID);
    expect(JSON.parse(values.get(TOMBSTONES_KEY) ?? 'null')).toEqual({ [ACCOUNT_ID]: [null] });

    const login = makeSession({
      access_token: 'fresh-login-token',
      refresh_token: 'fresh-refresh-token',
      session_id: 'fresh-session-id',
    });
    await expect(api.saveSession(login)).resolves.toEqual(login);

    expect(JSON.parse(values.get(TOMBSTONES_KEY) ?? 'null')).toEqual({});
    expect(values.has(V2_KEY)).toBe(false);
    expect(readV3().accounts[ACCOUNT_ID]).toEqual(metadataOf(login));
    await expect(api.loadSessionById(ACCOUNT_ID)).resolves.toMatchObject({
      baseUrl: login.baseUrl,
      access_token: login.access_token,
      refresh_token: login.refresh_token,
      session_id: login.session_id,
      user: login.user,
    });
  });

  test('keeps the tombstone after failed re-login fallback and hides plaintext after restart', async () => {
    const session = makeSession({ access_token: 'old-access-token' });
    const original = seedV2(session);
    jest.mocked(Keychain.setGenericPassword).mockRejectedValueOnce(new Error('keychain unavailable'));
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    await api.migrateLegacyAccountStore();
    await api.removeAccount(ACCOUNT_ID);

    const login = makeSession({
      access_token: 'fresh-login-token',
      refresh_token: 'fresh-refresh-token',
      session_id: 'fresh-session-id',
    });
    jest.mocked(Keychain.setGenericPassword).mockRejectedValueOnce(new Error('keychain unavailable'));

    await expect(api.saveSession(login)).resolves.toEqual(login);

    expect(JSON.parse(values.get(TOMBSTONES_KEY) ?? 'null')).toEqual({ [ACCOUNT_ID]: [null] });
    await expect(api.loadSession()).resolves.toEqual(login);
    await expect(api.loadSessionById(ACCOUNT_ID)).resolves.toEqual(login);
    await expect(api.listAccounts()).resolves.toEqual([login]);
    expect(values.get(V2_KEY)).not.toBe(original);
    expect(JSON.parse(values.get(V2_KEY) ?? 'null').accounts).toEqual({});
    expect(values.has(V3_KEY)).toBe(false);

    api.__resetSecureMigrationStateForTests();

    await expect(api.loadSession()).resolves.toBeNull();
    await expect(api.loadSessionById(ACCOUNT_ID)).resolves.toBeNull();
    await expect(api.listAccounts()).resolves.toEqual([]);
    expect(values.get(V2_KEY)).not.toBe(original);
    expect(JSON.parse(values.get(V2_KEY) ?? 'null').accounts).toEqual({});
    expect(JSON.parse(values.get(TOMBSTONES_KEY) ?? 'null')).toEqual({ [ACCOUNT_ID]: [null] });

    await expect(api.saveSession(login)).resolves.toEqual(login);

    expect(JSON.parse(values.get(TOMBSTONES_KEY) ?? 'null')).toEqual({});
    expect(values.has(V2_KEY)).toBe(false);
    expect(readV3().accounts[ACCOUNT_ID]).toEqual(metadataOf(login));
    await expect(api.loadSessionById(ACCOUNT_ID)).resolves.toMatchObject({
      baseUrl: login.baseUrl,
      access_token: login.access_token,
      refresh_token: login.refresh_token,
      session_id: login.session_id,
      user: login.user,
    });
  });

  test('treats an absent account as removed while plaintext migration is blocked', async () => {
    seedV2(makeSession());
    jest.mocked(Keychain.setGenericPassword).mockRejectedValueOnce(new Error('keychain unavailable'));
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    await api.migrateLegacyAccountStore();

    await expect(api.removeAccount('missing-account')).resolves.toBe(true);
    expect(Keychain.resetGenericPassword).not.toHaveBeenCalled();
  });

  test('does not normalize plaintext v2 after a failed secure migration', async () => {
    const session = makeSession();
    const legacyId = `${SITE}|alice`;
    const original = JSON.stringify({
      version: 2,
      activeAccountId: legacyId,
      accounts: { [legacyId]: session },
    });
    values.set(V2_KEY, original);
    jest.mocked(Keychain.setGenericPassword).mockRejectedValueOnce(new Error('keychain unavailable'));
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    const migrate = api.migrateLegacyAccountStore;
    await expect(migrate()).resolves.toEqual({ secureWriteFailed: true, cleanupPending: false });
    await expect(api.loadSession()).resolves.toEqual(session);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    expect(values.get(V2_KEY)).toBe(original);
    expect(values.has(V3_KEY)).toBe(false);
  });

  test('does not persist a legacy session to v2 after a failed secure migration', async () => {
    const session = makeSession({ access_token: 'legacy-access' });
    const original = JSON.stringify(session);
    values.set(LEGACY_SESSION_KEY, original);
    jest.mocked(Keychain.setGenericPassword).mockRejectedValueOnce(new Error('keychain unavailable'));
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    const migrate = api.migrateLegacyAccountStore;
    await expect(migrate()).resolves.toEqual({ secureWriteFailed: true, cleanupPending: false });
    await expect(api.loadSession()).resolves.toEqual(session);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    expect(values.has(V2_KEY)).toBe(false);
    expect(values.get(LEGACY_SESSION_KEY)).toBe(original);
    expect(values.has(V3_KEY)).toBe(false);
  });

  test('allows plaintext key normalization after a later successful secure migration', async () => {
    const session = makeSession();
    const legacyId = `${SITE}|alice`;
    const original = JSON.stringify({
      version: 2,
      activeAccountId: legacyId,
      accounts: { [legacyId]: session },
    });
    values.set(V2_KEY, original);
    jest.mocked(Keychain.setGenericPassword).mockRejectedValueOnce(new Error('keychain unavailable'));
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    const migrate = api.migrateLegacyAccountStore;
    await expect(migrate()).resolves.toEqual({ secureWriteFailed: true, cleanupPending: false });
    await expect(migrate()).resolves.toEqual({ secureWriteFailed: false, cleanupPending: false });
    expect(readV3().accounts[ACCOUNT_ID]).toEqual(metadataOf(session));

    values.delete(V3_KEY);
    values.set(V2_KEY, original);
    await expect(api.loadSession()).resolves.toEqual(session);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    expect(JSON.parse(values.get(V2_KEY)!)).toEqual({
      version: 2,
      activeAccountId: ACCOUNT_ID,
      accounts: { [ACCOUNT_ID]: session },
    });
  });

  test('migrates the legacy single-session key before secure migration', async () => {
    const session = makeSession({ access_token: 'legacy-access' });
    values.set(LEGACY_SESSION_KEY, JSON.stringify(session));

    const migrate = api.migrateLegacyAccountStore;
    await expect(migrate()).resolves.toEqual({ secureWriteFailed: false, cleanupPending: false });

    expect(Keychain.setGenericPassword).toHaveBeenCalledWith('session', secretOf(session), {
      service: expect.not.stringContaining(encodeURIComponent(ACCOUNT_ID)),
    });
    expect(values.has(LEGACY_SESSION_KEY)).toBe(false);
    expect(values.has(V2_KEY)).toBe(false);
    expect(readV3().accounts[ACCOUNT_ID]).toEqual(metadataOf(session));
  });

  test('uses an existing v3 store without rewriting secure secrets', async () => {
    const session = makeSession();
    seedV3(session);
    values.set(V2_KEY, JSON.stringify({ version: 2, activeAccountId: null, accounts: {} }));

    const migrate = api.migrateLegacyAccountStore;
    await expect(migrate()).resolves.toEqual({ secureWriteFailed: false, cleanupPending: false });

    expect(Keychain.setGenericPassword).not.toHaveBeenCalled();
    expect(values.has(V2_KEY)).toBe(false);
    expect(readV3().accounts[ACCOUNT_ID]).toEqual(metadataOf(session));
  });

  test('removes both plaintext keys when a valid v3 store already exists', async () => {
    const session = makeSession();
    seedV3(session);
    values.set(V2_KEY, JSON.stringify({ version: 2, activeAccountId: null, accounts: {} }));
    values.set(LEGACY_SESSION_KEY, JSON.stringify(session));

    const migrate = api.migrateLegacyAccountStore;
    await expect(migrate()).resolves.toEqual({ secureWriteFailed: false, cleanupPending: false });

    expect(values.has(V2_KEY)).toBe(false);
    expect(values.has(LEGACY_SESSION_KEY)).toBe(false);
    expect(readV3().accounts[ACCOUNT_ID]).toEqual(metadataOf(session));
  });

  test('keeps valid v3 usable and retries plaintext cleanup after a removal failure', async () => {
    const session = makeSession();
    seedV3(session);
    values.set(V2_KEY, JSON.stringify({ version: 2, activeAccountId: null, accounts: {} }));
    values.set(LEGACY_SESSION_KEY, JSON.stringify(session));
    storage.removeItem.mockRejectedValueOnce(new Error('storage unavailable'));
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    const migrate = api.migrateLegacyAccountStore;
    await expect(migrate()).resolves.toEqual({ secureWriteFailed: false, cleanupPending: true });

    expect(values.has(V2_KEY)).toBe(true);
    expect(values.has(LEGACY_SESSION_KEY)).toBe(false);
    expect(readV3().accounts[ACCOUNT_ID]).toEqual(metadataOf(session));
    expect(warn).toHaveBeenCalled();

    await expect(migrate()).resolves.toEqual({ secureWriteFailed: false, cleanupPending: false });
    expect(values.has(V2_KEY)).toBe(false);
    expect(values.has(LEGACY_SESSION_KEY)).toBe(false);
  });

  test('keeps legacy cleanup pending after a later secret flush succeeds', async () => {
    const active = makeSession();
    seedV3(active);
    values.set(V2_KEY, JSON.stringify({ version: 2, activeAccountId: null, accounts: {} }));
    values.set(LEGACY_SESSION_KEY, JSON.stringify(active));
    storage.removeItem.mockRejectedValueOnce(new Error('legacy cleanup failed'));
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(api.migrateLegacyAccountStore()).resolves.toEqual({
      secureWriteFailed: false,
      cleanupPending: true,
    });
    expect(values.has(V2_KEY)).toBe(true);

    keychain.set(serviceFor('orphan-generation'), 'orphan-secret');
    values.set(OUTBOX_KEY, JSON.stringify(['orphan-generation']));
    const other = makeSession({
      baseUrl: 'https://b.example',
      access_token: 'other-access',
      user: makeUser({ id: 9, username: 'bob' }),
    });

    await expect(api.saveSession(other)).resolves.toEqual(other);

    expect(keychain.has(serviceFor('orphan-generation'))).toBe(false);
    expect(values.has(OUTBOX_KEY)).toBe(false);
    expect(values.has(V2_KEY)).toBe(true);
    expect(api.getSecureStorageStatus().cleanupPending).toBe(true);
    expect(api.secureStorageWarningText(api.getSecureStorageStatus())).not.toBeNull();
  });

  test('reports secret cleanup still pending after legacy keys are removed', async () => {
    seedV3(makeSession());
    keychain.set(serviceFor('orphan-generation'), 'orphan-secret');
    values.set(OUTBOX_KEY, JSON.stringify(['orphan-generation']));
    jest.mocked(Keychain.resetGenericPassword).mockRejectedValue(new Error('delete failed'));
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(api.migrateLegacyAccountStore()).resolves.toEqual({
      secureWriteFailed: false,
      cleanupPending: true,
    });

    expect(values.get(OUTBOX_KEY)).toBe(JSON.stringify(['orphan-generation']));
    expect(keychain.has(serviceFor('orphan-generation'))).toBe(true);
  });

  test('removes both plaintext keys after a successful v2 migration', async () => {
    const session = makeSession();
    seedV2(session);
    values.set(LEGACY_SESSION_KEY, JSON.stringify(session));

    const migrate = api.migrateLegacyAccountStore;
    await expect(migrate()).resolves.toEqual({ secureWriteFailed: false, cleanupPending: false });

    expect(values.has(V2_KEY)).toBe(false);
    expect(values.has(LEGACY_SESSION_KEY)).toBe(false);
    expect(readV3().accounts[ACCOUNT_ID]).toEqual(metadataOf(session));
  });

  test('stores a new session secret separately from token-free v3 metadata', async () => {
    const session = makeSession();

    await api.saveSession(session);

    expect(Keychain.setGenericPassword).toHaveBeenCalledWith('session', secretOf(session), {
      service: expect.not.stringContaining(encodeURIComponent(ACCOUNT_ID)),
    });
    expect(values.has(V2_KEY)).toBe(false);
    expect(readV3().accounts[ACCOUNT_ID]).toEqual(metadataOf(session));
    expect(values.get(V3_KEY)).not.toContain('access-token');
    expect(values.get(V3_KEY)).not.toContain('refresh-token');
    expect(values.get(V3_KEY)).not.toContain('session-id');
  });

  test.each(['missing', 'rejecting'] as const)(
    'saves a fresh login without reading the previous secret when it is %s',
    async (failure) => {
      const previous = makeSession({ secret_key: 'old-generation' });
      values.set(
        V3_KEY,
        JSON.stringify({
          version: 3,
          activeAccountId: ACCOUNT_ID,
          accounts: { [ACCOUNT_ID]: metadataOf(previous) },
        }),
      );
      if (failure === 'rejecting') {
        keychain.set(serviceFor('old-generation'), secretOf(previous));
        jest.mocked(Keychain.getGenericPassword).mockRejectedValueOnce(new Error('keychain unavailable'));
      }
      const login = makeSession({
        access_token: 'fresh-login-token',
        refresh_token: 'fresh-refresh-token',
        session_id: 'fresh-session-id',
      });

      await expect(api.saveSession(login)).resolves.toEqual(login);

      expect(Keychain.getGenericPassword).not.toHaveBeenCalled();
      const stored = readV3().accounts[ACCOUNT_ID];
      expect(stored.secret_key).not.toBe('old-generation');
      expect(keychain.get(serviceFor(stored.secret_key as string))).toBe(secretOf(login));
      expect(Keychain.resetGenericPassword).toHaveBeenCalledWith({
        service: serviceFor('old-generation'),
      });
    },
  );

  test('keeps a new login in memory when the secure write fails', async () => {
    const session = makeSession();
    jest.mocked(Keychain.setGenericPassword).mockRejectedValue(new Error('keychain unavailable'));
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(api.saveSession(session)).resolves.toEqual(session);

    await expect(api.loadSession()).resolves.toEqual(session);
    await expect(api.listAccounts()).resolves.toEqual([session]);
    await expect(api.loadSessionById(ACCOUNT_ID)).resolves.toEqual(session);
    await expect(api.migrateLegacyAccountStore()).resolves.toEqual({
      secureWriteFailed: true,
      cleanupPending: false,
    });
    expect(values.has(V3_KEY)).toBe(false);
    expect(values.has(V2_KEY)).toBe(false);
    expect([...values.values()].join('\n')).not.toContain('access-token');
    expect([...values.values()].join('\n')).not.toContain('refresh-token');
    expect(warn).toHaveBeenCalled();
  });

  test.each(['login', 'refresh'] as const)(
    'keeps a %s in memory when recording the secret manifest fails',
    async (operation) => {
      const persisted = makeSession({ access_token: 'persisted-token' });
      if (operation === 'refresh') {
        seedV3(persisted);
      }
      const updated = makeSession({ access_token: `${operation}-token` });
      jest.mocked(secretManifest.addKnownSecretKey).mockRejectedValueOnce(new Error('manifest unavailable'));
      jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      const listener = jest.fn();
      const unsubscribe = api.subscribeSecureStorageStatus(listener);
      try {
        const save =
          operation === 'login'
            ? api.saveSession(updated)
            : api.storeSession(updated, persisted);

        await expect(save).resolves.toEqual(updated);
        await expect(api.loadSessionById(ACCOUNT_ID)).resolves.toEqual(updated);
        expect(Keychain.setGenericPassword).not.toHaveBeenCalled();
        expect(listener).toHaveBeenLastCalledWith(
          expect.objectContaining({ secureWriteFailed: true, memorySessionActive: true }),
        );
      } finally {
        unsubscribe();
      }
    },
  );

  test('publishes secure-storage status when memory fallback starts and clears after persistence', async () => {
    expect(typeof api.subscribeSecureStorageStatus).toBe('function');
    const listener = jest.fn();
    const unsubscribe = api.subscribeSecureStorageStatus(listener);
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const session = makeSession();
    jest.mocked(Keychain.setGenericPassword).mockRejectedValueOnce(new Error('keychain unavailable'));
    try {
      await expect(api.saveSession(session)).resolves.toEqual(session);
      expect(listener).toHaveBeenLastCalledWith(
        expect.objectContaining({ secureWriteFailed: true, memorySessionActive: true }),
      );

      await expect(api.saveSession(session)).resolves.toEqual(session);
      expect(listener).toHaveBeenLastCalledWith(
        expect.objectContaining({ secureWriteFailed: false, memorySessionActive: false }),
      );
    } finally {
      unsubscribe();
    }
  });

  test('clears a memory fallback when its account is removed', async () => {
    const session = makeSession();
    jest.mocked(Keychain.setGenericPassword).mockRejectedValueOnce(new Error('keychain unavailable'));
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(api.saveSession(session)).resolves.toEqual(session);
    await expect(api.removeAccount(ACCOUNT_ID)).resolves.toBe(true);

    await expect(api.loadSession()).resolves.toBeNull();
    await expect(api.loadSessionById(ACCOUNT_ID)).resolves.toBeNull();
    await expect(api.listAccounts()).resolves.toEqual([]);
  });

  test('loses only the memory fallback after a restart', async () => {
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
    jest.mocked(Keychain.setGenericPassword).mockRejectedValueOnce(new Error('keychain unavailable'));
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(api.saveSession(login)).resolves.toEqual(login);
    await expect(api.loadSession()).resolves.toEqual(login);

    api.__resetSecureMigrationStateForTests();

    await expect(api.loadSession()).resolves.toEqual(persisted);
    await expect(api.loadSessionById(loginId)).resolves.toBeNull();
    await expect(api.listAccounts()).resolves.toEqual([
      expect.objectContaining(metadataOf(persisted)),
    ]);
    expect(keychain.get(serviceFor(ACCOUNT_ID))).toBe(secretOf(persisted));
  });

  test('retries memory sessions during migration after secure storage recovers', async () => {
    const session = makeSession();
    jest.mocked(Keychain.setGenericPassword).mockRejectedValueOnce(new Error('keychain unavailable'));
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(api.saveSession(session)).resolves.toEqual(session);
    await expect(api.migrateLegacyAccountStore()).resolves.toEqual({
      secureWriteFailed: false,
      cleanupPending: false,
    });

    const metadata = readV3().accounts[ACCOUNT_ID];
    expect(metadata).toEqual(metadataOf(session));
    expect(keychain.get(serviceFor(metadata.secret_key as string))).toBe(secretOf(session));
    await expect(api.loadSessionById(ACCOUNT_ID)).resolves.toEqual({
      ...session,
      secret_key: expect.any(String),
    });
    expect(values.get(V3_KEY)).not.toContain('access-token');
  });

  test('does not leave an orphan secret when memory-session deletion intent cannot be persisted', async () => {
    const session = makeSession();
    jest.mocked(Keychain.setGenericPassword).mockRejectedValueOnce(new Error('keychain unavailable'));
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(api.saveSession(session)).resolves.toEqual(session);
    const persist = storage.setItem.getMockImplementation()!;
    storage.setItem.mockImplementation(async (key, value) => {
      if (key === OUTBOX_KEY) throw new Error('outbox write failed');
      await persist(key, value);
    });

    await expect(api.migrateLegacyAccountStore()).resolves.toEqual({
      secureWriteFailed: true,
      cleanupPending: false,
    });

    expect(Keychain.setGenericPassword).toHaveBeenCalledTimes(1);
    expect(keychain.size).toBe(0);
    expect(values.has(V3_KEY)).toBe(false);
  });

  test('retries other memory sessions after a later secure write succeeds', async () => {
    const first = makeSession({ access_token: 'memory-access' });
    const second = makeSession({
      baseUrl: 'https://b.example',
      access_token: 'persisted-access',
      user: makeUser({ id: 9, username: 'bob' }),
    });
    const secondId = api.accountIdOf(second);
    jest.mocked(Keychain.setGenericPassword).mockRejectedValueOnce(new Error('keychain unavailable'));
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(api.saveSession(first)).resolves.toEqual(first);
    await expect(api.saveSession(second)).resolves.toEqual(second);

    expect(Object.keys(readV3().accounts)).toEqual(expect.arrayContaining([ACCOUNT_ID, secondId]));
    expect(keychain.get(serviceFor(readV3().accounts[ACCOUNT_ID].secret_key as string))).toBe(
      secretOf(first),
    );
    expect(keychain.get(serviceFor(readV3().accounts[secondId].secret_key as string))).toBe(
      secretOf(second),
    );
    await expect(api.loadSessionById(ACCOUNT_ID)).resolves.toEqual({
      ...first,
      secret_key: expect.any(String),
    });
    await expect(api.loadSessionById(secondId)).resolves.toEqual({
      ...second,
      secret_key: expect.any(String),
    });
  });

  test('preserves v2 when migration succeeds but the new login secret write fails', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const existing = makeSession();
    const original = seedV2(existing);
    const login = makeSession({
      baseUrl: 'https://b.example',
      access_token: 'login-access',
      refresh_token: 'login-refresh',
      session_id: 'login-session',
      user: makeUser({ id: 9, username: 'bob' }),
    });
    jest
      .mocked(Keychain.setGenericPassword)
      .mockResolvedValueOnce({ service: serviceFor(ACCOUNT_ID), storage: 'keychain' })
      .mockRejectedValueOnce(new Error('keychain unavailable'));

    await expect(api.saveSession(login)).resolves.toEqual(login);

    await expect(api.loadSession()).resolves.toEqual(login);
    expect(values.get(V2_KEY)).toBe(original);
    expect(values.has(V3_KEY)).toBe(false);
  });

  test('blocks plaintext normalization after a secure account-store write fails', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const existing = makeSession();
    const legacyId = `${SITE}|alice`;
    const original = JSON.stringify({
      version: 2,
      activeAccountId: legacyId,
      accounts: { [legacyId]: existing },
    });
    values.set(V2_KEY, original);
    const login = makeSession({
      baseUrl: 'https://b.example',
      access_token: 'login-access',
      user: makeUser({ id: 9, username: 'bob' }),
    });
    jest
      .mocked(Keychain.setGenericPassword)
      .mockResolvedValueOnce({ service: serviceFor(ACCOUNT_ID), storage: 'keychain' })
      .mockRejectedValueOnce(new Error('keychain unavailable'));

    await expect(api.saveSession(login)).resolves.toEqual(login);
    await expect(api.loadSession()).resolves.toEqual(login);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    expect(values.get(V2_KEY)).toBe(original);
    expect(values.has(V3_KEY)).toBe(false);
  });

  test('refuses to overwrite an invalid v3 account store', async () => {
    values.set(V3_KEY, '{invalid-json');
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(api.saveSession(makeSession())).rejects.toThrow();

    expect(values.get(V3_KEY)).toBe('{invalid-json');
  });

  test('loadSession and loadSessionById reattach the Keychain secret', async () => {
    const session = makeSession();
    seedV3(session);

    await expect(api.loadSession()).resolves.toEqual(session);
    await expect(api.loadSessionById(ACCOUNT_ID)).resolves.toEqual(session);
    expect(Keychain.getGenericPassword).toHaveBeenCalledWith({
      service: serviceFor(ACCOUNT_ID),
    });
  });

  test('listAccounts can return metadata-only switcher entries', async () => {
    const session = makeSession();
    seedV3(session);

    const accounts = await api.listAccounts();

    expect(accounts).toHaveLength(1);
    expect(accounts[0].baseUrl).toBe(SITE);
    expect(accounts[0].user).toEqual(session.user);
    expect(accounts[0].access_token).toBe('');
    expect(Keychain.getGenericPassword).not.toHaveBeenCalled();
  });

  test('profile-only storeSession preserves the existing Keychain secret', async () => {
    const session = makeSession();
    seedV3(session);
    const profileOnly = {
      ...session,
      access_token: '',
      refresh_token: '',
      session_id: '',
      user: makeUser({ display_name: 'Alice Updated' }),
    };

    await expect(api.storeSession(profileOnly)).resolves.toEqual({
      ...session,
      user: profileOnly.user,
    });

    expect(Keychain.setGenericPassword).not.toHaveBeenCalled();
    expect(keychain.get(serviceFor(ACCOUNT_ID))).toBe(secretOf(session));
    expect(readV3().accounts[ACCOUNT_ID]).toEqual(metadataOf(profileOnly));
  });

  test('prefers a fresh profile when an explicit CAS profile update requests it', async () => {
    const session = makeSession();
    seedV3(session);
    const fresh = {
      ...session,
      user: makeUser({ display_name: 'Alice Updated' }),
    };

    await expect(
      api.storeSession(fresh, session, { preferSessionProfile: true }),
    ).resolves.toEqual(fresh);

    expect(readV3().accounts[ACCOUNT_ID]).toEqual(metadataOf(fresh));
  });

  test('preserves the latest profile by default during a refresh CAS', async () => {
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

  test('rejects a profile CAS when the expected v3 secret cannot be read', async () => {
    const session = makeSession();
    seedV3(session);
    const metadataExpected = {
      ...session,
      access_token: '',
      refresh_token: '',
      session_id: '',
    };
    jest
      .mocked(Keychain.getGenericPassword)
      .mockResolvedValueOnce({
        username: 'session',
        password: secretOf(session),
        service: serviceFor(ACCOUNT_ID),
        storage: 'keychain',
      })
      .mockRejectedValueOnce(new Error('keychain unavailable'));
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const merged = {
      ...metadataExpected,
      user: makeUser({ display_name: 'Alice Updated' }),
    };

    await expect(api.storeSession(merged, metadataExpected)).rejects.toBeInstanceOf(
      api.SessionNetworkError,
    );

    expect(Keychain.getGenericPassword).toHaveBeenCalledTimes(2);
    expect(Keychain.setGenericPassword).not.toHaveBeenCalled();
    expect(readV3().accounts[ACCOUNT_ID]).toEqual(metadataOf(session));
  });

  test('rejects a profile CAS when the latest v3 secret cannot be read', async () => {
    const session = makeSession();
    seedV3(session);
    jest.mocked(Keychain.getGenericPassword).mockRejectedValueOnce(new Error('keychain unavailable'));
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const merged = {
      ...session,
      user: makeUser({ display_name: 'Alice Updated' }),
    };

    await expect(api.storeSession(merged, session)).rejects.toBeInstanceOf(api.SessionNetworkError);

    expect(Keychain.getGenericPassword).toHaveBeenCalledTimes(1);
    expect(Keychain.setGenericPassword).not.toHaveBeenCalled();
    expect(readV3().accounts[ACCOUNT_ID]).toEqual(metadataOf(session));
  });

  test('removeAccount deletes the Keychain secret and metadata in the write queue', async () => {
    const session = makeSession();
    seedV3(session);

    await api.removeAccount(ACCOUNT_ID);

    expect(Keychain.resetGenericPassword).toHaveBeenCalledWith({
      service: serviceFor(ACCOUNT_ID),
    });
    expect(keychain.has(serviceFor(ACCOUNT_ID))).toBe(false);
    expect(readV3().accounts).toEqual({});
  });

  test('saveSession logout deletes the active Keychain secret', async () => {
    const session = makeSession();
    seedV3(session);

    await api.saveSession(null);

    expect(Keychain.resetGenericPassword).toHaveBeenCalledWith({
      service: serviceFor(ACCOUNT_ID),
    });
    expect(keychain.has(serviceFor(ACCOUNT_ID))).toBe(false);
    expect(readV3().accounts).toEqual({});
  });

  test('fails an explicit account request closed when only that account secret is unreadable', async () => {
    const accountA = makeSession({ access_token: 'account-a-token' });
    const accountB = makeSession({
      access_token: 'account-b-token',
      user: makeUser({ id: 8, username: 'bob' }),
    });
    const accountBId = api.accountIdOf(accountB);
    values.set(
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
    keychain.set(serviceFor(accountBId), secretOf(accountB));
    jest.mocked(Keychain.getGenericPassword).mockImplementation(async (options) => {
      const service = options?.service ?? '';
      if (service === serviceFor(ACCOUNT_ID)) {
        throw new Error('keychain unavailable');
      }
      const password = keychain.get(service);
      return password ? { username: 'session', password, service, storage: 'keychain' } : false;
    });
    const fetchMock = jest.fn();
    global.fetch = fetchMock;
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(new api.NewApiClient(SITE, ACCOUNT_ID).getSelf()).rejects.toBeInstanceOf(
      api.SessionNetworkError,
    );

    expect(Keychain.getGenericPassword).toHaveBeenCalledWith({ service: serviceFor(ACCOUNT_ID) });
    expect(Keychain.getGenericPassword).not.toHaveBeenCalledWith({ service: serviceFor(accountBId) });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(keychain.get(serviceFor(accountBId))).toBe(secretOf(accountB));
  });

  test('aborts a session update before writing when the previous secret is unreadable', async () => {
    const session = makeSession();
    seedV3(session);
    jest.mocked(Keychain.getGenericPassword).mockRejectedValueOnce(new Error('keychain unavailable'));
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const updated = makeSession({ access_token: 'updated-token' });

    await expect(api.storeSession(updated)).rejects.toBeInstanceOf(api.SessionNetworkError);

    expect(Keychain.setGenericPassword).not.toHaveBeenCalled();
    expect(Keychain.resetGenericPassword).not.toHaveBeenCalled();
    expect(keychain.get(serviceFor(ACCOUNT_ID))).toBe(secretOf(session));
    expect(readV3().accounts[ACCOUNT_ID]).toEqual(metadataOf(session));
  });

  test('aborts account deletion before deleting when the previous secret is unreadable', async () => {
    const session = makeSession();
    seedV3(session);
    jest.mocked(Keychain.getGenericPassword).mockRejectedValueOnce(new Error('keychain unavailable'));
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(api.removeAccount(ACCOUNT_ID)).rejects.toBeInstanceOf(api.SessionNetworkError);

    expect(Keychain.resetGenericPassword).not.toHaveBeenCalled();
    expect(keychain.get(serviceFor(ACCOUNT_ID))).toBe(secretOf(session));
    expect(readV3().accounts[ACCOUNT_ID]).toEqual(metadataOf(session));
  });

  test('keeps rotated credentials in memory when the updated secure write fails', async () => {
    const session = makeSession();
    const updated = makeSession({ access_token: 'updated-token' });
    seedV3(session);
    jest.mocked(Keychain.setGenericPassword).mockRejectedValueOnce(new Error('write failed'));
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(api.storeSession(updated)).resolves.toEqual(updated);

    await expect(api.loadSessionById(ACCOUNT_ID)).resolves.toEqual(updated);
    expect(Keychain.setGenericPassword).toHaveBeenCalledTimes(1);
    expect(Keychain.setGenericPassword).toHaveBeenCalledWith('session', secretOf(updated), {
      service: expect.not.stringContaining(encodeURIComponent(ACCOUNT_ID)),
    });
    expect(Keychain.resetGenericPassword).not.toHaveBeenCalled();
    expect(keychain.get(serviceFor(ACCOUNT_ID))).toBe(secretOf(session));
    expect(readV3().accounts[ACCOUNT_ID]).toEqual(metadataOf(session));
  });

  test('preserves the persisted generation when an unrelated account is removed', async () => {
    const previous = makeSession();
    const other = makeSession({
      baseUrl: 'https://b.example',
      user: makeUser({ id: 9, username: 'bob' }),
    });
    const otherId = api.accountIdOf(other);
    values.set(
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
    keychain.set(serviceFor(ACCOUNT_ID), secretOf(previous));
    keychain.set(serviceFor(otherId), secretOf(other));
    const updated = makeSession({ access_token: 'rotated-token' });
    jest.mocked(Keychain.setGenericPassword).mockRejectedValueOnce(new Error('write failed'));
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(api.storeSession(updated)).resolves.toEqual(updated);
    await expect(api.removeAccount(otherId)).resolves.toBe(true);
    api.__resetSecureMigrationStateForTests();

    await expect(api.loadSessionById(ACCOUNT_ID)).resolves.toEqual(previous);
    await expect(api.listAccounts()).resolves.toEqual([
      expect.objectContaining(metadataOf(previous)),
    ]);
    expect(keychain.get(serviceFor(ACCOUNT_ID))).toBe(secretOf(previous));
  });

  test('keeps the secure secret when deletion metadata persistence fails', async () => {
    const session = makeSession();
    seedV3(session);
    const persist = storage.setItem.getMockImplementation()!;
    storage.setItem.mockImplementation(async (key, value) => {
      if (key === V3_KEY) throw new Error('metadata write failed');
      await persist(key, value);
    });

    await expect(api.removeAccount(ACCOUNT_ID)).rejects.toThrow('metadata write failed');

    expect(Keychain.resetGenericPassword).not.toHaveBeenCalled();
    expect(Keychain.setGenericPassword).not.toHaveBeenCalled();
    expect(keychain.get(serviceFor(ACCOUNT_ID))).toBe(secretOf(session));
    expect(readV3().accounts[ACCOUNT_ID]).toEqual(metadataOf(session));
  });

  test('aborts account removal before metadata commit when deletion intent cannot be persisted', async () => {
    const session = makeSession();
    seedV3(session);
    const persist = storage.setItem.getMockImplementation()!;
    storage.setItem.mockImplementation(async (key, value) => {
      if (key === OUTBOX_KEY) throw new Error('outbox write failed');
      await persist(key, value);
    });
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(api.removeAccount(ACCOUNT_ID)).rejects.toThrow(/deletion intent/);

    expect(storage.setItem).not.toHaveBeenCalledWith(V3_KEY, expect.any(String));
    expect(Keychain.resetGenericPassword).not.toHaveBeenCalled();
    expect(keychain.get(serviceFor(ACCOUNT_ID))).toBe(secretOf(session));
    expect(readV3().accounts[ACCOUNT_ID]).toEqual(metadataOf(session));
  });

  test('recovers a crash after account-removal metadata commit on restart', async () => {
    const session = makeSession();
    seedV3(session);
    const persist = storage.setItem.getMockImplementation()!;
    storage.setItem.mockImplementation(async (key, value) => {
      await persist(key, value);
      if (key === V3_KEY) throw new Error('simulated crash after metadata commit');
    });

    await expect(api.removeAccount(ACCOUNT_ID)).rejects.toThrow('simulated crash after metadata commit');

    expect(readV3().accounts).toEqual({});
    expect(JSON.parse(values.get(OUTBOX_KEY)!)).toEqual([ACCOUNT_ID]);
    expect(keychain.get(serviceFor(ACCOUNT_ID))).toBe(secretOf(session));

    api.__resetSecureMigrationStateForTests();
    storage.setItem.mockImplementation(persist);
    await api.migrateLegacyAccountStore();

    expect(keychain.has(serviceFor(ACCOUNT_ID))).toBe(false);
    expect(values.has(OUTBOX_KEY)).toBe(false);
  });

  test('keeps metadata removed and surfaces an error when secure deletion fails', async () => {
    const session = makeSession();
    seedV3(session);
    jest.mocked(Keychain.resetGenericPassword).mockRejectedValueOnce(new Error('delete failed'));

    await expect(api.removeAccount(ACCOUNT_ID)).rejects.toThrow(
      'Account metadata was removed, but the session secret could not be deleted',
    );

    expect(readV3().accounts).toEqual({});
    expect(readV3().activeAccountId).toBeNull();
    expect(keychain.get(serviceFor(ACCOUNT_ID))).toBe(secretOf(session));
  });

  test('reattaches the refreshed secret when CAS falls back after an account key change', async () => {
    const refreshed = makeSession({ access_token: 'refreshed-token' });
    const legacyExpected = makeSession({
      access_token: 'stale-token',
      user: makeUser({ username: 'alice' }),
    });
    Reflect.deleteProperty(legacyExpected.user!, 'id');
    values.set(
      V3_KEY,
      JSON.stringify({
        version: 3,
        activeAccountId: ACCOUNT_ID,
        accounts: { [ACCOUNT_ID]: metadataOf(refreshed) },
      }),
    );
    keychain.set(serviceFor(ACCOUNT_ID), secretOf(refreshed));

    await expect(api.storeSession(legacyExpected, legacyExpected)).resolves.toEqual(refreshed);

    expect(Keychain.setGenericPassword).not.toHaveBeenCalled();
    expect(keychain.get(serviceFor(ACCOUNT_ID))).toBe(secretOf(refreshed));
  });

  test('applies an overlapping refresh after v2 to v3 migration changes the secret generation', async () => {
    const legacy = makeSession();
    seedV2(legacy);

    await expect(api.migrateLegacyAccountStore()).resolves.toEqual({
      secureWriteFailed: false,
      cleanupPending: false,
    });
    const migratedKey = readV3().accounts[ACCOUNT_ID].secret_key as string;
    expect(migratedKey).not.toBe(ACCOUNT_ID);
    const refreshed = makeSession({
      access_token: 'rotated-access-token',
      refresh_token: 'rotated-refresh-token',
      session_id: 'rotated-session-id',
      access_expires_at: legacy.access_expires_at + 60,
    });

    await expect(api.storeSession(refreshed, legacy)).resolves.toEqual(refreshed);

    const rotatedKey = readV3().accounts[ACCOUNT_ID].secret_key as string;
    expect(rotatedKey).not.toBe(migratedKey);
    expect(keychain.get(serviceFor(rotatedKey))).toBe(secretOf(refreshed));
    expect(keychain.has(serviceFor(migratedKey))).toBe(false);
  });

  test('returns the latest session when a stale CAS generation was deleted after rotation', async () => {
    const previous = makeSession();
    seedV3(previous);
    const staleExpected = (await api.listAccounts())[0];
    const latest = makeSession({ access_token: 'latest-token' });

    await api.storeSession(latest);

    const latestKey = readV3().accounts[ACCOUNT_ID].secret_key as string;
    expect(keychain.has(serviceFor(ACCOUNT_ID))).toBe(false);
    jest.mocked(Keychain.getGenericPassword).mockClear();
    jest.mocked(Keychain.setGenericPassword).mockClear();
    jest.mocked(Keychain.resetGenericPassword).mockClear();
    const staleRefresh = makeSession({ access_token: 'stale-refresh-token' });

    await expect(api.storeSession(staleRefresh, staleExpected)).resolves.toEqual({
      ...latest,
      secret_key: latestKey,
    });

    expect(Keychain.getGenericPassword).toHaveBeenCalledTimes(1);
    expect(Keychain.getGenericPassword).toHaveBeenCalledWith({ service: serviceFor(latestKey) });
    expect(Keychain.getGenericPassword).not.toHaveBeenCalledWith({ service: serviceFor(ACCOUNT_ID) });
    expect(Keychain.setGenericPassword).not.toHaveBeenCalled();
    expect(readV3().accounts[ACCOUNT_ID].secret_key).toBe(latestKey);
  });

  test('normalizes a missing legacy v2 expiry instead of rejecting the store', async () => {
    const legacy = makeSession();
    Reflect.deleteProperty(legacy, 'access_expires_at');
    seedV2(legacy);

    await expect(api.loadSession()).resolves.toEqual({ ...legacy, access_expires_at: 0 });

    const migrate = api.migrateLegacyAccountStore;
    await expect(migrate()).resolves.toEqual({ secureWriteFailed: false, cleanupPending: false });
    expect(readV3().accounts[ACCOUNT_ID]).toEqual(metadataOf({ ...legacy, access_expires_at: 0 }));
  });

  test('normalizes a missing verification expiry before writing v3 metadata', async () => {
    global.fetch = jest.fn().mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: {},
      json: async () => ({
        success: true,
        data: { access_token: 'verified-token', user: makeUser() },
      }),
    });

    await new api.NewApiClient(SITE).verifyLogin('flow-token', '123456');

    expect(readV3().accounts[ACCOUNT_ID]).toEqual(
      {
        ...metadataOf(makeSession({ access_token: 'verified-token', access_expires_at: 0 })),
        secret_key: expect.any(String),
      },
    );
  });

  test.each([undefined, Number.NaN, 0, -1])(
    'normalizes malformed login expiry %s before writing v3 metadata',
    async (accessExpiresAt) => {
      const fetchMock = jest
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          headers: {},
          json: async () => ({
            success: true,
            data: { password_login_enabled: true, password_login_encryption_enabled: false },
          }),
        })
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
        });
      global.fetch = fetchMock;

      await new api.NewApiClient(SITE).passwordLogin('alice', 'password');

      expect(readV3().accounts[ACCOUNT_ID]).toEqual(
        {
          ...metadataOf(makeSession({ access_token: 'login-token', access_expires_at: 0 })),
          secret_key: expect.any(String),
        },
      );
    },
  );

  test('preserves the canonical active credential when a legacy v3 map key is queued after restart', async () => {
    const session = makeSession();
    values.set(
      V3_KEY,
      JSON.stringify({
        version: 3,
        activeAccountId: 'legacy-map-key',
        accounts: { 'legacy-map-key': metadataOf(session) },
      }),
    );
    keychain.set(serviceFor(ACCOUNT_ID), secretOf(session));
    values.set(OUTBOX_KEY, JSON.stringify([ACCOUNT_ID]));

    await expect(api.migrateLegacyAccountStore()).resolves.toEqual({
      secureWriteFailed: false,
      cleanupPending: false,
    });

    expect(Keychain.resetGenericPassword).not.toHaveBeenCalledWith({ service: serviceFor(ACCOUNT_ID) });
    expect(keychain.get(serviceFor(ACCOUNT_ID))).toBe(secretOf(session));
    expect(values.has(OUTBOX_KEY)).toBe(false);
  });

  test('preserves the outbox and queued secrets when authoritative v3 metadata is invalid', async () => {
    values.set(V3_KEY, '{invalid-json');
    values.set(OUTBOX_KEY, JSON.stringify(['orphan-generation']));
    keychain.set(serviceFor('orphan-generation'), 'orphan-secret');
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(api.migrateLegacyAccountStore()).resolves.toEqual({
      secureWriteFailed: true,
      cleanupPending: false,
    });

    expect(values.get(OUTBOX_KEY)).toBe(JSON.stringify(['orphan-generation']));
    expect(Keychain.resetGenericPassword).not.toHaveBeenCalled();
    expect(keychain.get(serviceFor('orphan-generation'))).toBe('orphan-secret');
    expect(warn).toHaveBeenCalled();
  });

  test('serves public status without resolving an unreadable active secret', async () => {
    const session = makeSession();
    seedV3(session);
    jest.mocked(Keychain.getGenericPassword).mockRejectedValue(new Error('keychain unavailable'));
    global.fetch = jest.fn().mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: {},
      json: async () => ({ success: true, data: { version: 'test' } }),
    });

    await expect(new api.NewApiClient(SITE, ACCOUNT_ID).getStatus()).resolves.toEqual({ version: 'test' });

    expect(Keychain.getGenericPassword).not.toHaveBeenCalled();
    expect(global.fetch).toHaveBeenCalledWith(
      `${SITE}/api/status`,
      expect.objectContaining({ headers: expect.not.objectContaining({ Authorization: expect.anything() }) }),
    );
  });

  test('allows password login without reading an unrelated unreadable active secret', async () => {
    const active = makeSession();
    seedV3(active);
    jest.mocked(Keychain.getGenericPassword).mockRejectedValue(new Error('keychain unavailable'));
    global.fetch = jest
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: {},
        json: async () => ({
          success: true,
          data: { password_login_enabled: true, password_login_encryption_enabled: false },
        }),
      })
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
      });

    await expect(new api.NewApiClient(SITE).passwordLogin('bob', 'password')).resolves.toMatchObject({
      access_token: 'new-login-token',
    });

    expect(Keychain.getGenericPassword).not.toHaveBeenCalled();
    expect(global.fetch).toHaveBeenCalledTimes(2);
  });

  describe('versioned secret architecture', () => {
    test('removes the active alias and canonical duplicate with every secret generation', async () => {
      const { canonical, active } = seedConflictingV3Duplicates();

      await expect(api.loadSessionById(ACCOUNT_ID)).resolves.toEqual(active);
      await expect(api.setActiveAccount(ACCOUNT_ID)).resolves.toEqual(active);
      expect(readV3().activeAccountId).toBe('legacy-alias');
      await expect(api.removeAccount(ACCOUNT_ID, canonical)).resolves.toBe(false);
      expect(Object.keys(readV3().accounts)).toEqual([ACCOUNT_ID, 'legacy-alias']);

      const persist = storage.setItem.getMockImplementation()!;
      storage.setItem.mockImplementation(async (key, value) => {
        if (key === V3_KEY) {
          expect(JSON.parse(values.get(OUTBOX_KEY) ?? '[]')).toEqual(
            expect.arrayContaining(['generation-a', 'generation-b']),
          );
        }
        await persist(key, value);
      });

      await expect(api.removeAccount(ACCOUNT_ID, active)).resolves.toBe(true);

      expect(readV3().accounts).toEqual({});
      expect(readV3().activeAccountId).toBeNull();
      expect(keychain.has(serviceFor('generation-a'))).toBe(false);
      expect(keychain.has(serviceFor('generation-b'))).toBe(false);
      expect(values.has(OUTBOX_KEY)).toBe(false);
    });

    test('removes every duplicate and secret generation during logout', async () => {
      seedConflictingV3Duplicates();
      global.fetch = jest.fn().mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: {},
        json: async () => ({ success: true, data: {} }),
      });

      await expect(new api.NewApiClient(SITE, ACCOUNT_ID).logout()).resolves.toBeUndefined();

      expect(global.fetch).toHaveBeenCalledTimes(1);
      expect(readV3().accounts).toEqual({});
      expect(readV3().activeAccountId).toBeNull();
      expect(keychain.has(serviceFor('generation-a'))).toBe(false);
      expect(keychain.has(serviceFor('generation-b'))).toBe(false);
      expect(values.has(OUTBOX_KEY)).toBe(false);
    });

    test('removes every active identity duplicate when saveSession logs out', async () => {
      seedConflictingV3Duplicates();
      const persist = storage.setItem.getMockImplementation()!;
      let queuedAtCommit: string[] = [];
      storage.setItem.mockImplementation(async (key, value) => {
        if (key === V3_KEY) {
          queuedAtCommit = JSON.parse(values.get(OUTBOX_KEY) ?? '[]') as string[];
        }
        await persist(key, value);
      });

      await expect(api.saveSession(null)).resolves.toBeNull();

      expect(queuedAtCommit).toEqual(expect.arrayContaining(['generation-a', 'generation-b']));
      expect(readV3().accounts).toEqual({});
      expect(readV3().activeAccountId).toBeNull();
      expect(Keychain.resetGenericPassword).toHaveBeenCalledWith({
        service: serviceFor('generation-a'),
      });
      expect(Keychain.resetGenericPassword).toHaveBeenCalledWith({
        service: serviceFor('generation-b'),
      });
      expect(keychain.has(serviceFor('generation-a'))).toBe(false);
      expect(keychain.has(serviceFor('generation-b'))).toBe(false);
      expect(values.has(OUTBOX_KEY)).toBe(false);
    });

    test.each(['refresh', 'login'] as const)(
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
        storage.setItem.mockImplementation(async (key, value) => {
          if (key === V3_KEY) {
            queuedAtCommit = JSON.parse(values.get(OUTBOX_KEY) ?? '[]') as string[];
          }
          await persist(key, value);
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
        expect(keychain.get(serviceFor(stored.accounts[ACCOUNT_ID].secret_key as string))).toBe(
          secretOf(next),
        );
        expect(Keychain.resetGenericPassword).toHaveBeenCalledWith({
          service: serviceFor('generation-a'),
        });
        expect(Keychain.resetGenericPassword).toHaveBeenCalledWith({
          service: serviceFor('generation-b'),
        });
        expect(keychain.has(serviceFor('generation-a'))).toBe(false);
        expect(keychain.has(serviceFor('generation-b'))).toBe(false);
        expect(values.has(OUTBOX_KEY)).toBe(false);
      },
    );

    test.each(['refresh', 'login'] as const)(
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
        storage.setItem.mockImplementation(async (key, value) => {
          if (key === V3_KEY) {
            queuedAtCommit = JSON.parse(values.get(OUTBOX_KEY) ?? '[]') as string[];
          }
          await persist(key, value);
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
        expect(Keychain.setGenericPassword).not.toHaveBeenCalled();
        expect(keychain.get(serviceFor('generation-b'))).toBe(secretOf(active));
        expect(Keychain.resetGenericPassword).toHaveBeenCalledWith({
          service: serviceFor('generation-a'),
        });
        expect(Keychain.resetGenericPassword).not.toHaveBeenCalledWith({
          service: serviceFor('generation-b'),
        });
        expect(keychain.has(serviceFor('generation-a'))).toBe(false);
        expect(values.has(OUTBOX_KEY)).toBe(false);
      },
    );

    test('fails closed when any duplicate secret generation cannot be read', async () => {
      const { canonical, active } = seedConflictingV3Duplicates();
      jest.mocked(Keychain.getGenericPassword).mockImplementation(async (options) => {
        const service = options?.service ?? '';
        if (service === serviceFor('generation-a')) throw new Error('keychain unavailable');
        const password = keychain.get(service);
        return password ? { username: 'session', password, service, storage: 'keychain' } : false;
      });

      await expect(api.removeAccount(ACCOUNT_ID, active)).rejects.toBeInstanceOf(
        api.SessionNetworkError,
      );

      expect(Object.keys(readV3().accounts)).toEqual([ACCOUNT_ID, 'legacy-alias']);
      expect(readV3().activeAccountId).toBe('legacy-alias');
      expect(keychain.get(serviceFor('generation-a'))).toBe(secretOf(canonical));
      expect(keychain.has(serviceFor('generation-b'))).toBe(true);
      expect(Keychain.resetGenericPassword).not.toHaveBeenCalled();
    });

    test('preserves conflicting v3 records when their secret generations differ', async () => {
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
      values.set(V3_KEY, raw);
      keychain.set(serviceFor('generation-a'), secretOf(first));
      keychain.set(serviceFor('generation-b'), secretOf(second));

      await api.loadSession();
      await new Promise<void>((resolve) => setTimeout(resolve, 0));

      expect(values.get(V3_KEY)).toBe(raw);
      expect(keychain.get(serviceFor('generation-a'))).toBe(secretOf(first));
      expect(keychain.get(serviceFor('generation-b'))).toBe(secretOf(second));
      expect(values.has(OUTBOX_KEY)).toBe(false);
      expect(Keychain.resetGenericPassword).not.toHaveBeenCalled();
    });

    test('deduplicates the same v3 secret generation without queueing the selected key', async () => {
      const session = makeSession({ secret_key: 'shared-generation' });
      values.set(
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
      keychain.set(serviceFor('shared-generation'), secretOf(session));

      await api.loadSession();
      await new Promise<void>((resolve) => setTimeout(resolve, 0));

      expect(readV3().activeAccountId).toBe(ACCOUNT_ID);
      expect(Object.keys(readV3().accounts)).toEqual([ACCOUNT_ID]);
      expect(readV3().accounts[ACCOUNT_ID].secret_key).toBe('shared-generation');
      expect(keychain.get(serviceFor('shared-generation'))).toBe(secretOf(session));
      expect(values.has(OUTBOX_KEY)).toBe(false);
      expect(Keychain.resetGenericPassword).not.toHaveBeenCalled();
    });

    test('persists an in-memory duplicate collapse for an unchanged storeSession', async () => {
      const session = makeSession({ secret_key: 'shared-generation' });
      values.set(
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
      keychain.set(serviceFor('shared-generation'), secretOf(session));

      await expect(api.storeSession(session, session)).resolves.toEqual(session);

      const stored = readV3();
      expect(Object.keys(stored.accounts)).toEqual([ACCOUNT_ID]);
      expect(stored.activeAccountId).toBe(ACCOUNT_ID);
      expect(stored.accounts[ACCOUNT_ID].secret_key).toBe('shared-generation');
      expect(Keychain.setGenericPassword).not.toHaveBeenCalled();
      expect(keychain.get(serviceFor('shared-generation'))).toBe(secretOf(session));
    });

    test('deduplicates a missing selected generation using the canonical account id fallback', async () => {
      const session = makeSession();
      values.set(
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
      keychain.set(serviceFor(ACCOUNT_ID), secretOf(session));

      await api.loadSession();
      await new Promise<void>((resolve) => setTimeout(resolve, 0));

      expect(readV3().activeAccountId).toBe(ACCOUNT_ID);
      expect(Object.keys(readV3().accounts)).toEqual([ACCOUNT_ID]);
      expect(readV3().accounts[ACCOUNT_ID].secret_key).toBeUndefined();
      expect(keychain.get(serviceFor(ACCOUNT_ID))).toBe(secretOf(session));
      expect(values.has(OUTBOX_KEY)).toBe(false);
      expect(Keychain.resetGenericPassword).not.toHaveBeenCalled();
    });

    test('rotates credentials into a fresh secret key and retires the legacy account key', async () => {
      const previous = makeSession();
      seedV3(previous);
      const updated = makeSession({ access_token: 'updated-token' });

      await api.storeSession(updated);

      const metadata = readV3().accounts[ACCOUNT_ID];
      expect(metadata.secret_key).toEqual(expect.any(String));
      expect(metadata.secret_key).not.toBe(ACCOUNT_ID);
      expect(Keychain.setGenericPassword).toHaveBeenCalledWith('session', secretOf(updated), {
        service: serviceFor(metadata.secret_key as string),
      });
      expect(Keychain.resetGenericPassword).toHaveBeenCalledWith({ service: serviceFor(ACCOUNT_ID) });
      expect(keychain.has(serviceFor(ACCOUNT_ID))).toBe(false);
      expect(keychain.get(serviceFor(metadata.secret_key as string))).toBe(secretOf(updated));
    });

    test('queues the retired key before attempting deletion after metadata commit', async () => {
      const previous = makeSession();
      seedV3(previous);
      jest.mocked(Keychain.resetGenericPassword).mockImplementationOnce(async (options) => {
        expect(options?.service).toBe(serviceFor(ACCOUNT_ID));
        expect(JSON.parse(values.get(OUTBOX_KEY)!)).toContain(ACCOUNT_ID);
        keychain.delete(options?.service ?? '');
        return true;
      });

      await api.storeSession(makeSession({ access_token: 'updated-token' }));

      expect(values.has(OUTBOX_KEY)).toBe(false);
      expect(keychain.has(serviceFor(ACCOUNT_ID))).toBe(false);
    });

    test('rotates even when a refreshed session still carries the previous secret key', async () => {
      const previous = makeSession();
      seedV3(previous);
      const refreshed = { ...previous, access_token: 'rotated-token', secret_key: ACCOUNT_ID };

      await api.storeSession(refreshed);

      const metadata = readV3().accounts[ACCOUNT_ID];
      expect(metadata.secret_key).toEqual(expect.any(String));
      expect(metadata.secret_key).not.toBe(ACCOUNT_ID);
      expect(keychain.get(serviceFor(metadata.secret_key as string))).toBe(secretOf(refreshed));
      expect(keychain.has(serviceFor(ACCOUNT_ID))).toBe(false);
    });

    test('queues both generations before a failed metadata commit and cleans only the new orphan', async () => {
      const previous = makeSession();
      seedV3(previous);
      const updated = makeSession({
        access_token: 'rotated-access',
        refresh_token: 'rotated-refresh',
        session_id: 'rotated-session',
      });
      const persist = storage.setItem.getMockImplementation()!;
      storage.setItem.mockImplementation(async (key, value) => {
        if (key === V3_KEY) throw new Error('metadata write failed');
        await persist(key, value);
      });
      jest.spyOn(console, 'warn').mockImplementation(() => undefined);

      await expect(api.storeSession(updated, previous)).resolves.toEqual(updated);
      await expect(api.loadSession()).resolves.toEqual(updated);
      await expect(api.loadSessionById(ACCOUNT_ID)).resolves.toEqual(updated);

      const queued = JSON.parse(values.get(OUTBOX_KEY)!) as string[];
      expect(queued).toHaveLength(2);
      expect(queued).toEqual(expect.arrayContaining([ACCOUNT_ID, expect.any(String)]));
      const orphan = queued.find((key) => key !== ACCOUNT_ID)!;
      expect(keychain.get(serviceFor(orphan))).toBe(secretOf(updated));
      expect(keychain.get(serviceFor(ACCOUNT_ID))).toBe(secretOf(previous));
      expect(readV3().accounts[ACCOUNT_ID]).toEqual(metadataOf(previous));

      api.__resetSecureMigrationStateForTests();
      storage.setItem.mockImplementation(persist);
      await api.migrateLegacyAccountStore();

      expect(keychain.has(serviceFor(orphan))).toBe(false);
      expect(keychain.get(serviceFor(ACCOUNT_ID))).toBe(secretOf(previous));
      expect(values.has(OUTBOX_KEY)).toBe(false);
    });

    test('aborts credential rotation before metadata commit when deletion intent cannot be persisted', async () => {
      const previous = makeSession();
      seedV3(previous);
      const updated = makeSession({
        access_token: 'rotated-access',
        refresh_token: 'rotated-refresh',
        session_id: 'rotated-session',
      });
      const persist = storage.setItem.getMockImplementation()!;
      storage.setItem.mockImplementation(async (key, value) => {
        if (key === OUTBOX_KEY) throw new Error('outbox write failed');
        await persist(key, value);
      });
      jest.spyOn(console, 'warn').mockImplementation(() => undefined);

      await expect(api.storeSession(updated, previous)).resolves.toEqual(updated);
      await expect(api.loadSession()).resolves.toEqual(updated);
      await expect(api.loadSessionById(ACCOUNT_ID)).resolves.toEqual(updated);

      expect(storage.setItem).not.toHaveBeenCalledWith(V3_KEY, expect.any(String));
      expect(Keychain.resetGenericPassword).not.toHaveBeenCalledWith({ service: serviceFor(ACCOUNT_ID) });
      expect(keychain.get(serviceFor(ACCOUNT_ID))).toBe(secretOf(previous));
      expect(readV3().accounts[ACCOUNT_ID]).toEqual(metadataOf(previous));
    });

    test('recovers a crash after rotation metadata commit by deleting only the retired key on restart', async () => {
      const previous = makeSession();
      seedV3(previous);
      const updated = makeSession({ access_token: 'updated-token' });
      const persist = storage.setItem.getMockImplementation()!;
      storage.setItem.mockImplementation(async (key, value) => {
        await persist(key, value);
        if (key === V3_KEY) throw new Error('simulated crash after metadata commit');
      });

      jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      await expect(api.storeSession(updated, previous)).resolves.toEqual(updated);
      await expect(api.loadSession()).resolves.toEqual(updated);

      const metadata = readV3().accounts[ACCOUNT_ID];
      const newKey = metadata.secret_key as string;
      expect(newKey).not.toBe(ACCOUNT_ID);
      expect(JSON.parse(values.get(OUTBOX_KEY)!)).toEqual(
        expect.arrayContaining([ACCOUNT_ID, newKey]),
      );
      expect(keychain.get(serviceFor(newKey))).toBe(secretOf(updated));
      expect(keychain.get(serviceFor(ACCOUNT_ID))).toBe(secretOf(previous));

      api.__resetSecureMigrationStateForTests();
      storage.setItem.mockImplementation(persist);
      await api.migrateLegacyAccountStore();

      expect(keychain.has(serviceFor(ACCOUNT_ID))).toBe(false);
      expect(keychain.get(serviceFor(newKey))).toBe(secretOf(updated));
      expect(values.has(OUTBOX_KEY)).toBe(false);
    });

    test('retries legacy account-key deletion on a later outbox flush', async () => {
      const previous = makeSession();
      seedV3(previous);
      const updated = makeSession({ access_token: 'updated-token' });
      jest.mocked(Keychain.resetGenericPassword).mockRejectedValue(new Error('delete failed'));
      jest.spyOn(console, 'warn').mockImplementation(() => undefined);

      await api.storeSession(updated);

      const metadata = readV3().accounts[ACCOUNT_ID];
      expect(metadata.secret_key).not.toBe(ACCOUNT_ID);
      expect(JSON.parse(values.get(OUTBOX_KEY)!)).toEqual([ACCOUNT_ID]);
      expect(keychain.get(serviceFor(ACCOUNT_ID))).toBe(secretOf(previous));
      expect(keychain.get(serviceFor(metadata.secret_key as string))).toBe(secretOf(updated));

      api.__resetSecureMigrationStateForTests();
      jest.mocked(Keychain.resetGenericPassword).mockImplementation(async (options) => {
        keychain.delete(options?.service ?? '');
        return true;
      });
      await api.migrateLegacyAccountStore();

      expect(keychain.has(serviceFor(ACCOUNT_ID))).toBe(false);
      expect(keychain.get(serviceFor(metadata.secret_key as string))).toBe(secretOf(updated));
      expect(values.has(OUTBOX_KEY)).toBe(false);
    });

    test('aborts migration before metadata commit when deletion intent cannot be persisted', async () => {
      const session = makeSession();
      const original = seedV2(session);
      keychain.set(serviceFor(ACCOUNT_ID), secretOf(session));
      const persist = storage.setItem.getMockImplementation()!;
      storage.setItem.mockImplementation(async (key, value) => {
        if (key === OUTBOX_KEY) throw new Error('outbox write failed');
        await persist(key, value);
      });
      jest.spyOn(console, 'warn').mockImplementation(() => undefined);

      await expect(api.migrateLegacyAccountStore()).resolves.toEqual({
        secureWriteFailed: true,
        cleanupPending: false,
      });

      expect(storage.setItem).not.toHaveBeenCalledWith(V3_KEY, expect.any(String));
      expect(values.get(V2_KEY)).toBe(original);
      expect(values.has(V3_KEY)).toBe(false);
      expect(keychain.get(serviceFor(ACCOUNT_ID))).toBe(secretOf(session));
    });

    test('recovers a crash after migration metadata commit by deleting only legacy keys on restart', async () => {
      const session = makeSession();
      seedV2(session);
      keychain.set(serviceFor(ACCOUNT_ID), secretOf(session));
      const persist = storage.setItem.getMockImplementation()!;
      storage.setItem.mockImplementation(async (key, value) => {
        await persist(key, value);
        if (key === V3_KEY) throw new Error('simulated crash after metadata commit');
      });
      jest.spyOn(console, 'warn').mockImplementation(() => undefined);

      await expect(api.migrateLegacyAccountStore()).resolves.toEqual({
        secureWriteFailed: true,
        cleanupPending: false,
      });

      const metadata = readV3().accounts[ACCOUNT_ID];
      const newKey = metadata.secret_key as string;
      expect(newKey).not.toBe(ACCOUNT_ID);
      expect(JSON.parse(values.get(OUTBOX_KEY)!)).toEqual(
        expect.arrayContaining([ACCOUNT_ID, newKey]),
      );
      expect(keychain.get(serviceFor(newKey))).toBe(secretOf(session));
      expect(keychain.get(serviceFor(ACCOUNT_ID))).toBe(secretOf(session));

      api.__resetSecureMigrationStateForTests();
      storage.setItem.mockImplementation(persist);
      await expect(api.migrateLegacyAccountStore()).resolves.toEqual({
        secureWriteFailed: false,
        cleanupPending: false,
      });

      expect(keychain.has(serviceFor(ACCOUNT_ID))).toBe(false);
      expect(keychain.get(serviceFor(newKey))).toBe(secretOf(session));
      expect(values.has(OUTBOX_KEY)).toBe(false);
    });

    test('retries a failed migration with a new generation while preserving the v2 credential', async () => {
      const session = makeSession();
      const original = seedV2(session);
      const persist = storage.setItem.getMockImplementation()!;
      let failMetadata = true;
      storage.setItem.mockImplementation(async (key, value) => {
        if (key === V3_KEY && failMetadata) {
          failMetadata = false;
          throw new Error('metadata write failed');
        }
        await persist(key, value);
      });
      jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      const migrate = api.migrateLegacyAccountStore;

      await expect(migrate()).resolves.toEqual({ secureWriteFailed: true, cleanupPending: false });
      expect(values.get(V2_KEY)).toBe(original);
      const firstOrphan = (JSON.parse(values.get(OUTBOX_KEY)!) as string[])[0];

      await expect(migrate()).resolves.toEqual({ secureWriteFailed: false, cleanupPending: false });

      const metadata = readV3().accounts[ACCOUNT_ID];
      expect(metadata.secret_key).toEqual(expect.any(String));
      expect(metadata.secret_key).not.toBe(firstOrphan);
      expect(keychain.has(serviceFor(firstOrphan))).toBe(false);
      expect(keychain.get(serviceFor(metadata.secret_key as string))).toBe(secretOf(session));
      expect(Keychain.setGenericPassword).toHaveBeenCalledTimes(2);
    });

    test('never overwrites a newer generation when a stale migration is retried', async () => {
      const session = makeSession();
      seedV2(session);
      const persist = storage.setItem.getMockImplementation()!;
      let failMetadata = true;
      storage.setItem.mockImplementation(async (key, value) => {
        if (key === V3_KEY && failMetadata) {
          failMetadata = false;
          throw new Error('metadata write failed');
        }
        await persist(key, value);
      });
      jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      const migrate = api.migrateLegacyAccountStore;
      await migrate();
      const orphan = (JSON.parse(values.get(OUTBOX_KEY)!) as string[])[0];

      const newer = makeSession({ access_token: 'newer-token' });
      const newerKey = 'newer-generation';
      keychain.set(serviceFor(newerKey), secretOf(newer));
      values.set(
        V3_KEY,
        JSON.stringify({
          version: 3,
          activeAccountId: ACCOUNT_ID,
          accounts: { [ACCOUNT_ID]: { ...metadataOf(newer), secret_key: newerKey } },
        }),
      );

      await expect(migrate()).resolves.toEqual({ secureWriteFailed: false, cleanupPending: false });

      expect(Keychain.setGenericPassword).toHaveBeenCalledTimes(1);
      expect(keychain.get(serviceFor(newerKey))).toBe(secretOf(newer));
      expect(keychain.has(serviceFor(orphan))).toBe(false);
      expect(readV3().accounts[ACCOUNT_ID].secret_key).toBe(newerKey);
    });

    test('classifies a missing request secret as expired without sending a request', async () => {
      const session = makeSession();
      seedV3(session);
      keychain.delete(serviceFor(ACCOUNT_ID));
      const fetchMock = jest.fn();
      global.fetch = fetchMock;

      await expect(new api.NewApiClient(SITE, ACCOUNT_ID).getSelf()).rejects.toBeInstanceOf(
        api.SessionExpiredError,
      );

      expect(fetchMock).not.toHaveBeenCalled();
      expect(readV3().accounts[ACCOUNT_ID]).toEqual(metadataOf(session));
    });

    test.each(['missing', 'rejected'] as const)(
      'leaves the active account unchanged when the target secret is %s',
      async (failure) => {
        const active = makeSession();
        const target = makeSession({
          baseUrl: 'https://b.example',
          access_token: 'target-token',
          user: makeUser({ id: 8, username: 'bob' }),
        });
        const targetId = api.accountIdOf(target);
        values.set(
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
        keychain.set(serviceFor(ACCOUNT_ID), secretOf(active));
        if (failure === 'rejected') {
          jest.mocked(Keychain.getGenericPassword).mockImplementation(async (options) => {
            const service = options?.service ?? '';
            if (service === serviceFor(targetId)) throw new Error('keychain unavailable');
            const password = keychain.get(service);
            return password ? { username: 'session', password, service, storage: 'keychain' } : false;
          });
        }

        await expect(api.setActiveAccount(targetId)).rejects.toBeInstanceOf(
          failure === 'missing' ? api.SessionExpiredError : api.SessionNetworkError,
        );

        expect(readV3().activeAccountId).toBe(ACCOUNT_ID);
        expect(keychain.get(serviceFor(ACCOUNT_ID))).toBe(secretOf(active));
      },
    );

    test('allows metadata-only removal when the secret entry is missing', async () => {
      const session = makeSession();
      seedV3(session);
      keychain.delete(serviceFor(ACCOUNT_ID));

      await expect(api.removeAccount(ACCOUNT_ID)).resolves.toBe(true);

      expect(Keychain.resetGenericPassword).toHaveBeenCalledWith({ service: serviceFor(ACCOUNT_ID) });
      expect(readV3().accounts).toEqual({});
    });

    test('still removes the local account during logout when its secret is missing', async () => {
      const session = makeSession();
      seedV3(session);
      keychain.delete(serviceFor(ACCOUNT_ID));
      const fetchMock = jest.fn();
      global.fetch = fetchMock;

      await expect(new api.NewApiClient(SITE, ACCOUNT_ID).logout()).resolves.toBeUndefined();

      expect(fetchMock).not.toHaveBeenCalled();
      expect(readV3().accounts).toEqual({});
    });

    test('does not remove the local account during logout when the secret read is rejected', async () => {
      const session = makeSession();
      seedV3(session);
      jest.mocked(Keychain.getGenericPassword).mockRejectedValueOnce(new Error('keychain unavailable'));

      await expect(new api.NewApiClient(SITE, ACCOUNT_ID).logout()).rejects.toBeInstanceOf(
        api.SessionNetworkError,
      );

      expect(readV3().accounts[ACCOUNT_ID]).toEqual(metadataOf(session));
    });

    test('does not let profile or expiry changes block a removal CAS', async () => {
      const expected = makeSession({ access_expires_at: 1 });
      seedV3(expected);
      const latest = makeSession({
        access_expires_at: expected.access_expires_at + 3600,
        user: makeUser({ display_name: 'Alice Updated' }),
      });
      values.set(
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

    test('returns false and preserves the account when removal CAS loses to new credentials', async () => {
      const expected = makeSession({ access_token: 'old-token' });
      seedV3(expected);
      keychain.set(serviceFor(ACCOUNT_ID), secretOf(makeSession({ access_token: 'new-token' })));

      await expect(api.removeAccount(ACCOUNT_ID, expected)).resolves.toBe(false);

      expect(readV3().accounts[ACCOUNT_ID]).toEqual(metadataOf(expected));
      expect(Keychain.resetGenericPassword).not.toHaveBeenCalled();
    });

    test('surfaces a lost logout CAS while preserving the concurrent re-login', async () => {
      const previous = makeSession({ access_token: 'old-token' });
      seedV3(previous);
      let resolveResponse!: (response: Response) => void;
      global.fetch = jest.fn(
        () =>
          new Promise<Response>((resolve) => {
            resolveResponse = resolve;
          }),
      );
      const pending = new api.NewApiClient(SITE, ACCOUNT_ID).logout();
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      expect(global.fetch).toHaveBeenCalledTimes(1);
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
      expect(keychain.get(serviceFor(readV3().accounts[ACCOUNT_ID].secret_key as string))).toBe(
        secretOf(reloggedIn),
      );
    });

    test('retries queued secret deletions after a later successful secure mutation', async () => {
      const session = makeSession();
      seedV3(session);
      jest.mocked(Keychain.resetGenericPassword).mockRejectedValue(new Error('delete failed'));

      await expect(api.removeAccount(ACCOUNT_ID)).rejects.toThrow(/could not be deleted/);
      expect(JSON.parse(values.get(OUTBOX_KEY)!)).toEqual([ACCOUNT_ID]);
      expect(readV3().accounts).toEqual({});

      jest.mocked(Keychain.resetGenericPassword).mockImplementation(async (options) => {
        keychain.delete(options?.service ?? '');
        return true;
      });
      await api.saveSession(
        makeSession({
          baseUrl: 'https://b.example',
          access_token: 'other-token',
          user: makeUser({ id: 8, username: 'bob' }),
        }),
      );

      expect(keychain.has(serviceFor(ACCOUNT_ID))).toBe(false);
      expect(values.has(OUTBOX_KEY)).toBe(false);
    });

    test('maps structured migration status to distinct warning text', () => {
      const warning = (
        api as unknown as {
          secureStorageWarningText?: (status: {
            secureWriteFailed: boolean;
            cleanupPending: boolean;
          }) => string | null;
        }
      ).secureStorageWarningText;
      expect(typeof warning).toBe('function');
      expect(warning!({ secureWriteFailed: true, cleanupPending: false })).toMatch(/安全存储不可用/);
      expect(warning!({ secureWriteFailed: false, cleanupPending: true })).toMatch(/明文.*清理/);
      expect(warning!({ secureWriteFailed: false, cleanupPending: false })).toBeNull();
    });

    test('clears a secure-storage migration failure after a later successful save', async () => {
      const existing = makeSession();
      seedV2(existing);
      jest.mocked(Keychain.setGenericPassword).mockRejectedValueOnce(new Error('keychain unavailable'));
      jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      await expect(api.migrateLegacyAccountStore()).resolves.toEqual({
        secureWriteFailed: true,
        cleanupPending: false,
      });

      await api.saveSession(makeSession({ access_token: 'new-login-token' }));
      await expect(api.migrateLegacyAccountStore()).resolves.toEqual({
        secureWriteFailed: false,
        cleanupPending: false,
      });
    });
  });
});
