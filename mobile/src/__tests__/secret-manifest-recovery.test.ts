import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Keychain from 'react-native-keychain';
import * as api from '../api';
import type { StoredSession } from '../api';
import { SECRET_MANIFEST_KEY, SECRET_MANIFEST_SERVICE } from '../secret-manifest';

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
const MANIFEST_SERVICE = `${SERVICE}-manifest`;
const MANIFEST_KEY = SECRET_MANIFEST_KEY;
const V3_KEY = 'newapi.accounts.v3';
const OUTBOX_KEY = 'newapi.pending-secret-deletions.v1';
const SITE = 'https://a.example';
const ACCOUNT_ID = `${SITE}|7`;
const storage = jest.mocked(AsyncStorage);
const originalFetch = global.fetch;

function serviceFor(key: string): string {
  return `${SERVICE}.${encodeURIComponent(key)}`;
}

function makeSession(overrides: Partial<StoredSession> = {}): StoredSession {
  return {
    baseUrl: SITE,
    access_token: 'access-token',
    access_expires_at: 4_000_000_000,
    refresh_token: 'refresh-token',
    session_id: 'session-id',
    user: {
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
    },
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

describe('mobile known-secret manifest recovery', () => {
  it('uses a service that cannot collide with a per-secret service', () => {
    expect(SECRET_MANIFEST_SERVICE).toBe(MANIFEST_SERVICE);
    expect(MANIFEST_SERVICE).not.toBe(serviceFor('manifest'));
  });

  let values: Map<string, string>;
  let keychain: Map<string, string>;

  function seedManifest(keys: string[]): void {
    keychain.set(MANIFEST_SERVICE, JSON.stringify(keys));
  }

  function manifestKeys(): string[] {
    const raw = keychain.get(MANIFEST_SERVICE);
    return raw ? (JSON.parse(raw) as string[]) : [];
  }

  function seedV3(accounts: Record<string, Record<string, unknown>>, activeAccountId = ACCOUNT_ID): void {
    values.set(V3_KEY, JSON.stringify({ version: 3, activeAccountId, accounts }));
  }

  beforeEach(() => {
    api.__resetSecureMigrationStateForTests();
    jest.clearAllMocks();
    values = new Map();
    keychain = new Map();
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
      return { service, storage: 'keychain' };
    });
    jest.mocked(Keychain.resetGenericPassword).mockImplementation(async (options) => {
      keychain.delete(options?.service ?? '');
      return true;
    });
    global.fetch = jest.fn();
  });

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  test('cleans all manifest keys after reinstall or app-data deletion', async () => {
    seedManifest(['old-generation-a', 'old-generation-b']);
    keychain.set(serviceFor('old-generation-a'), 'secret-a');
    keychain.set(serviceFor('old-generation-b'), 'secret-b');

    await expect(api.migrateLegacyAccountStore()).resolves.toEqual({
      secureWriteFailed: false,
      cleanupPending: false,
    });

    expect(keychain.has(serviceFor('old-generation-a'))).toBe(false);
    expect(keychain.has(serviceFor('old-generation-b'))).toBe(false);
    expect(manifestKeys()).toEqual([]);
  });

  test('preserves referenced keys and deletes only orphaned manifest keys', async () => {
    seedV3({
      [ACCOUNT_ID]: {
        baseUrl: SITE,
        access_expires_at: 4_000_000_000,
        secret_key: 'keep-generation',
        user: makeSession().user,
      },
    });
    seedManifest(['keep-generation', 'orphan-generation']);
    keychain.set(serviceFor('keep-generation'), 'keep-secret');
    keychain.set(serviceFor('orphan-generation'), 'orphan-secret');

    await expect(api.migrateLegacyAccountStore()).resolves.toEqual({
      secureWriteFailed: false,
      cleanupPending: false,
    });

    expect(keychain.get(serviceFor('keep-generation'))).toBe('keep-secret');
    expect(keychain.has(serviceFor('orphan-generation'))).toBe(false);
    expect(manifestKeys()).toEqual(['keep-generation']);
  });

  test('uses the canonical account id for a legacy v3 record without secret_key', async () => {
    seedV3(
      {
        'legacy-map-key': {
          baseUrl: SITE,
          access_expires_at: 4_000_000_000,
          user: makeSession().user,
        },
      },
      'legacy-map-key',
    );
    seedManifest([ACCOUNT_ID, 'legacy-map-key']);
    keychain.set(serviceFor(ACCOUNT_ID), 'active-secret');
    keychain.set(serviceFor('legacy-map-key'), 'stale-secret');

    await expect(api.migrateLegacyAccountStore()).resolves.toEqual({
      secureWriteFailed: false,
      cleanupPending: false,
    });

    expect(keychain.get(serviceFor(ACCOUNT_ID))).toBe('active-secret');
    expect(keychain.has(serviceFor('legacy-map-key'))).toBe(false);
    expect(manifestKeys()).toEqual([ACCOUNT_ID]);
  });

  test('preserves the manifest and outbox when authoritative metadata is corrupt', async () => {
    values.set(V3_KEY, '{invalid-json');
    values.set(OUTBOX_KEY, JSON.stringify(['orphan-generation']));
    seedManifest(['keep-generation']);
    keychain.set(serviceFor('keep-generation'), 'keep-secret');
    keychain.set(serviceFor('orphan-generation'), 'orphan-secret');
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(api.migrateLegacyAccountStore()).resolves.toEqual({
      secureWriteFailed: true,
      cleanupPending: false,
    });

    expect(manifestKeys()).toEqual(['keep-generation']);
    expect(values.get(OUTBOX_KEY)).toBe(JSON.stringify(['orphan-generation']));
    expect(Keychain.resetGenericPassword).not.toHaveBeenCalled();
    expect(keychain.get(serviceFor('keep-generation'))).toBe('keep-secret');
    expect(keychain.get(serviceFor('orphan-generation'))).toBe('orphan-secret');
  });

  test.each([2, 3] as const)(
    'preserves outbox, manifest, and memory sessions after a later v%d batch write fails',
    async (version) => {
      const persisted = makeSession({ access_token: 'persisted-access' });
      if (version === 2) {
        values.set(
          'newapi.accounts.v2',
          JSON.stringify({
            version: 2,
            activeAccountId: ACCOUNT_ID,
            accounts: { [ACCOUNT_ID]: persisted },
          }),
        );
        keychain.set(serviceFor(ACCOUNT_ID), secretOf(persisted));
      } else {
        values.set(
          V3_KEY,
          JSON.stringify({
            version: 3,
            activeAccountId: ACCOUNT_ID,
            accounts: {
              [ACCOUNT_ID]: {
                baseUrl: persisted.baseUrl,
                access_expires_at: persisted.access_expires_at,
                secret_key: ACCOUNT_ID,
                user: persisted.user,
              },
            },
          }),
        );
        keychain.set(serviceFor(ACCOUNT_ID), secretOf(persisted));
      }
      seedManifest([ACCOUNT_ID]);
      values.set(OUTBOX_KEY, JSON.stringify(['previous-generation']));
      keychain.set(serviceFor('previous-generation'), 'previous-secret');
      const first = makeSession({ access_token: 'first-memory-access' });
      const second = makeSession({
        baseUrl: 'https://b.example',
        access_token: 'second-memory-access',
        refresh_token: 'second-memory-refresh',
        session_id: 'second-memory-session',
        user: {
          id: 9,
          username: 'bob',
          display_name: 'Bob',
          role: 1,
          status: 1,
          email: 'bob@example.com',
          group: 'default',
          quota: 0,
          used_quota: 0,
          request_count: 0,
        },
      });
      const secondId = api.accountIdOf(second);
      jest
        .mocked(Keychain.setGenericPassword)
        .mockImplementationOnce(async (_username, password, options) => {
          const service = options?.service ?? '';
          keychain.set(service, password);
          return { service, storage: 'keychain' };
        })
        .mockRejectedValueOnce(new Error(`first ${version} secure write failed`))
        .mockImplementationOnce(async (_username, password, options) => {
          const service = options?.service ?? '';
          keychain.set(service, password);
          return { service, storage: 'keychain' };
        })
        .mockRejectedValueOnce(new Error(`second ${version} secure write failed`));
      jest.spyOn(console, 'warn').mockImplementation(() => undefined);

      await expect(api.saveSession(first)).resolves.toEqual(first);
      await expect(api.saveSession(second)).resolves.toEqual(second);
      const pendingOutbox = JSON.parse(values.get(OUTBOX_KEY)!) as string[];
      const pendingManifest = manifestKeys();
      expect(pendingOutbox).toEqual(expect.arrayContaining(['previous-generation']));
      expect(pendingManifest).toEqual(expect.arrayContaining([ACCOUNT_ID]));

      jest.mocked(Keychain.setGenericPassword).mockReset().mockImplementation(async (_username, password, options) => {
        const service = options?.service ?? '';
        if (password === secretOf(first)) {
          throw new Error('first memory retry failed');
        }
        keychain.set(service, password);
        return { service, storage: 'keychain' };
      });
      jest.mocked(Keychain.setGenericPassword).mockClear();
      jest.mocked(Keychain.resetGenericPassword).mockClear();
      const deleteCount = jest.mocked(Keychain.resetGenericPassword).mock.calls.length;

      await expect(api.migrateLegacyAccountStore()).resolves.toEqual({
        secureWriteFailed: true,
        cleanupPending: false,
      });

      expect(Keychain.setGenericPassword).toHaveBeenCalledWith(
        expect.any(String),
        secretOf(first),
        expect.objectContaining({ service: expect.not.stringMatching(/manifest$/) }),
      );
      expect(
        jest.mocked(Keychain.setGenericPassword).mock.calls.filter(
          ([, password]) => password === secretOf(first) || password === secretOf(second),
        ),
      ).toEqual([
        [expect.any(String), secretOf(first), expect.objectContaining({ service: expect.any(String) })],
      ]);
      const outbox = JSON.parse(values.get(OUTBOX_KEY)!) as string[];
      expect(outbox).toEqual(expect.arrayContaining(pendingOutbox));
      expect(manifestKeys()).toEqual(expect.arrayContaining(pendingManifest));
      expect(Keychain.resetGenericPassword).toHaveBeenCalledTimes(deleteCount);
      await expect(api.loadSessionById(api.accountIdOf(first))).resolves.toEqual(first);
      await expect(api.loadSessionById(secondId)).resolves.toEqual(second);
      expect(keychain.get(serviceFor(ACCOUNT_ID))).toBe(secretOf(persisted));
      expect(keychain.get(serviceFor('previous-generation'))).toBe('previous-secret');
      if (version === 2) {
        expect(values.has('newapi.accounts.v2')).toBe(true);
        expect(values.has(V3_KEY)).toBe(true);
      } else {
        expect(JSON.parse(values.get(V3_KEY)!).accounts).not.toHaveProperty(api.accountIdOf(first));
        expect(JSON.parse(values.get(V3_KEY)!).accounts).not.toHaveProperty(secondId);
      }
    },
  );

  test('preserves outbox and manifest entries when a memory-session retry fails', async () => {
    const session = makeSession();
    jest
      .mocked(Keychain.setGenericPassword)
      .mockImplementationOnce(async (_username, password, options) => {
        const service = options?.service ?? '';
        keychain.set(service, password);
        return { service, storage: 'keychain' };
      })
      .mockRejectedValueOnce(new Error('initial secure write failed'));
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(api.saveSession(session)).resolves.toEqual(session);
    const pendingOutbox = JSON.parse(values.get(OUTBOX_KEY)!) as string[];
    const pendingManifest = manifestKeys();
    expect(pendingOutbox.length).toBeGreaterThan(0);
    expect(pendingManifest.length).toBeGreaterThan(0);

    jest
      .mocked(Keychain.setGenericPassword)
      .mockImplementationOnce(async (_username, password, options) => {
        const service = options?.service ?? '';
        keychain.set(service, password);
        return { service, storage: 'keychain' };
      })
      .mockRejectedValueOnce(new Error('retry secure write failed'));

    await expect(api.migrateLegacyAccountStore()).resolves.toEqual({
      secureWriteFailed: true,
      cleanupPending: false,
    });

    const outbox = JSON.parse(values.get(OUTBOX_KEY)!) as string[];
    expect(outbox).toEqual(expect.arrayContaining(pendingOutbox));
    expect(manifestKeys()).toEqual(expect.arrayContaining(pendingManifest));
    expect(Keychain.resetGenericPassword).not.toHaveBeenCalled();
  });

  test('updates the manifest on versioned secret writes and deletions', async () => {
    const session = makeSession();
    await api.saveSession(session);
    const stored = JSON.parse(values.get(V3_KEY)!) as {
      accounts: Record<string, { secret_key?: string }>;
    };
    const secretKey = stored.accounts[ACCOUNT_ID].secret_key!;

    expect(manifestKeys()).toEqual([secretKey]);
    expect(keychain.get(serviceFor(secretKey))).toBe(secretOf(session));
    expect(Keychain.setGenericPassword).toHaveBeenCalledWith(MANIFEST_KEY, JSON.stringify([secretKey]), {
      service: MANIFEST_SERVICE,
    });
    expect(keychain.get(MANIFEST_SERVICE)).not.toContain(session.access_token);

    await api.removeAccount(ACCOUNT_ID);

    expect(manifestKeys()).toEqual([]);
    expect(keychain.has(serviceFor(secretKey))).toBe(false);
  });

  test('keeps the session in memory without writing a secret when its manifest cannot be updated', async () => {
    jest.mocked(Keychain.setGenericPassword).mockImplementation(async (_username, password, options) => {
      const service = options?.service ?? '';
      if (service === MANIFEST_SERVICE) {
        throw new Error('manifest unavailable');
      }
      keychain.set(service, password);
      return { service, storage: 'keychain' };
    });
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const session = makeSession();

    await expect(api.saveSession(session)).resolves.toEqual(session);
    await expect(api.loadSession()).resolves.toEqual(session);
    await expect(api.migrateLegacyAccountStore()).resolves.toEqual({
      secureWriteFailed: true,
      cleanupPending: false,
    });

    const secretServices = [...keychain.keys()].filter(
      (service) => service.startsWith(`${SERVICE}.`) && service !== MANIFEST_SERVICE,
    );
    expect(secretServices).toEqual([]);
    expect(values.has(V3_KEY)).toBe(false);
  });

  test('removes a known manifest key when metadata is deleted but the secret is already missing', async () => {
    seedV3({
      [ACCOUNT_ID]: {
        baseUrl: SITE,
        access_expires_at: 4_000_000_000,
        secret_key: 'missing-generation',
        user: makeSession().user,
      },
    });
    seedManifest(['missing-generation']);

    await expect(api.removeAccount(ACCOUNT_ID)).resolves.toBe(true);

    expect(manifestKeys()).toEqual([]);
    expect(JSON.parse(values.get(V3_KEY)!).accounts).toEqual({});
  });

  test('fails closed without deleting secrets when the manifest is corrupt', async () => {
    keychain.set(MANIFEST_SERVICE, '{invalid-json');
    keychain.set(serviceFor('known-generation'), 'known-secret');
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(api.migrateLegacyAccountStore()).resolves.toEqual({
      secureWriteFailed: true,
      cleanupPending: false,
    });

    expect(keychain.get(MANIFEST_SERVICE)).toBe('{invalid-json');
    expect(keychain.get(serviceFor('known-generation'))).toBe('known-secret');
    expect(Keychain.resetGenericPassword).not.toHaveBeenCalled();
  });
});
