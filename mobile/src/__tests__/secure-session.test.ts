import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Keychain from 'react-native-keychain';
import * as api from '../api';
import type { StoredSession } from '../api';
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
const SITE = 'https://a.example';
const ACCOUNT_ID = `${SITE}|7`;
const storage = jest.mocked(AsyncStorage);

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

function metadataOf(session: StoredSession): Record<string, unknown> {
  const metadata: Record<string, unknown> = {
    baseUrl: session.baseUrl,
    access_expires_at: session.access_expires_at,
  };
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

function keychainKey(username: string): string {
  return `${SERVICE}\u0000${username}`;
}

function seedV2(session: StoredSession): string {
  const raw = JSON.stringify({
    version: 2,
    activeAccountId: ACCOUNT_ID,
    accounts: { [ACCOUNT_ID]: session },
  });
  values.set(V2_KEY, raw);
  return raw;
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
  keychain.set(keychainKey(ACCOUNT_ID), secretOf(session));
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
  jest.clearAllMocks();
  values = new Map<string, string>();
  keychain = new Map<string, string>();
  storage.getItem.mockImplementation(async (key) => values.get(key) ?? null);
  storage.setItem.mockImplementation(async (key, value) => {
    values.set(key, value);
  });
  storage.removeItem.mockImplementation(async (key) => {
    values.delete(key);
  });
  jest.mocked(Keychain.getGenericPassword).mockImplementation(async (options) => {
    const username = (options as { username?: string } | undefined)?.username ?? '';
    const password = keychain.get(keychainKey(username));
    return password
      ? { username, password, service: SERVICE, storage: 'keychain' }
      : false;
  });
  jest.mocked(Keychain.setGenericPassword).mockImplementation(async (username, password) => {
    keychain.set(keychainKey(username), password);
    return { service: SERVICE, storage: 'keychain' };
  });
  jest.mocked(Keychain.resetGenericPassword).mockImplementation(async (options) => {
    const username = (options as { username?: string } | undefined)?.username ?? '';
    keychain.delete(keychainKey(username));
    return true;
  });
});

afterEach(() => {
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

    const migrate = (
      api as unknown as { migrateLegacyAccountStore: () => Promise<boolean> }
    ).migrateLegacyAccountStore;
    expect(typeof migrate).toBe('function');
    await expect(migrate()).resolves.toBe(true);

    expect(jest.mocked(Keychain.setGenericPassword).mock.calls).toEqual([
      [ACCOUNT_ID, secretOf(first), { service: SERVICE }],
      [secondId, secretOf(second), { service: SERVICE }],
    ]);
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

    const migrate = (
      api as unknown as { migrateLegacyAccountStore: () => Promise<boolean> }
    ).migrateLegacyAccountStore;
    await expect(migrate()).resolves.toBe(false);

    expect(values.get(V2_KEY)).toBe(original);
    expect(values.has(V3_KEY)).toBe(false);
    expect(warn).toHaveBeenCalled();
    await expect(api.loadSession()).resolves.toEqual(session);
  });

  test('migrates the legacy single-session key before secure migration', async () => {
    const session = makeSession({ access_token: 'legacy-access' });
    values.set(LEGACY_SESSION_KEY, JSON.stringify(session));

    const migrate = (
      api as unknown as { migrateLegacyAccountStore: () => Promise<boolean> }
    ).migrateLegacyAccountStore;
    await expect(migrate()).resolves.toBe(true);

    expect(Keychain.setGenericPassword).toHaveBeenCalledWith(ACCOUNT_ID, secretOf(session), {
      service: SERVICE,
    });
    expect(values.has(LEGACY_SESSION_KEY)).toBe(false);
    expect(values.has(V2_KEY)).toBe(false);
    expect(readV3().accounts[ACCOUNT_ID]).toEqual(metadataOf(session));
  });

  test('uses an existing v3 store without rewriting secure secrets', async () => {
    const session = makeSession();
    seedV3(session);
    values.set(V2_KEY, JSON.stringify({ version: 2, activeAccountId: null, accounts: {} }));

    const migrate = (
      api as unknown as { migrateLegacyAccountStore: () => Promise<boolean> }
    ).migrateLegacyAccountStore;
    await expect(migrate()).resolves.toBe(true);

    expect(Keychain.setGenericPassword).not.toHaveBeenCalled();
    expect(values.has(V2_KEY)).toBe(true);
    expect(readV3().accounts[ACCOUNT_ID]).toEqual(metadataOf(session));
  });

  test('stores a new session secret separately from token-free v3 metadata', async () => {
    const session = makeSession();

    await api.saveSession(session);

    expect(Keychain.setGenericPassword).toHaveBeenCalledWith(ACCOUNT_ID, secretOf(session), {
      service: SERVICE,
    });
    expect(values.has(V2_KEY)).toBe(false);
    expect(readV3().accounts[ACCOUNT_ID]).toEqual(metadataOf(session));
    expect(values.get(V3_KEY)).not.toContain('access-token');
    expect(values.get(V3_KEY)).not.toContain('refresh-token');
    expect(values.get(V3_KEY)).not.toContain('session-id');
  });

  test('does not create v3 metadata when a new session secure write fails', async () => {
    jest.mocked(Keychain.setGenericPassword).mockRejectedValueOnce(new Error('keychain unavailable'));

    await expect(api.saveSession(makeSession())).rejects.toThrow();

    expect(values.has(V3_KEY)).toBe(false);
    expect(values.has(V2_KEY)).toBe(false);
  });

  test('preserves v2 when migration succeeds but the new login secret write fails', async () => {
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
      .mockResolvedValueOnce({ service: SERVICE, storage: 'keychain' })
      .mockRejectedValueOnce(new Error('keychain unavailable'));

    await expect(api.saveSession(login)).rejects.toThrow();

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
      service: SERVICE,
      username: ACCOUNT_ID,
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

    expect(Keychain.setGenericPassword).toHaveBeenCalledWith(ACCOUNT_ID, secretOf(session), {
      service: SERVICE,
    });
    expect(readV3().accounts[ACCOUNT_ID]).toEqual(metadataOf(profileOnly));
  });

  test('removeAccount deletes the Keychain secret and metadata in the write queue', async () => {
    const session = makeSession();
    seedV3(session);

    await api.removeAccount(ACCOUNT_ID);

    expect(Keychain.resetGenericPassword).toHaveBeenCalledWith({
      service: SERVICE,
      username: ACCOUNT_ID,
    });
    expect(keychain.has(keychainKey(ACCOUNT_ID))).toBe(false);
    expect(readV3().accounts).toEqual({});
  });

  test('saveSession logout deletes the active Keychain secret', async () => {
    const session = makeSession();
    seedV3(session);

    await api.saveSession(null);

    expect(Keychain.resetGenericPassword).toHaveBeenCalledWith({
      service: SERVICE,
      username: ACCOUNT_ID,
    });
    expect(keychain.has(keychainKey(ACCOUNT_ID))).toBe(false);
    expect(readV3().accounts).toEqual({});
  });
});
