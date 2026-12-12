import React from 'react';
import { Text } from 'react-native';
import ReactTestRenderer from 'react-test-renderer';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Keychain from 'react-native-keychain';
import App from '../App';
import LoginForm from '../src/components/LoginForm';
import { publishSecureStorageStatus } from '../src/secure-session-storage';
import {
  NewApiClient,
  SessionExpiredError,
  __resetSecureMigrationStateForTests,
} from '../src/api';

jest.mock('react-native-safe-area-context', () => ({
  SafeAreaProvider: ({ children }: { children: React.ReactNode }) => children,
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
  initialWindowMetrics: null,
}));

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

jest.mock('../src/cache', () => ({
  cacheKey: jest.fn((accountId: string, name: string) => `${accountId}:${name}`),
  readCache: jest.fn(async () => null),
  writeCache: jest.fn(async () => undefined),
  clearCachePrefix: jest.fn(async () => undefined),
}));

jest.mock('../src/rate-limit', () => ({
  acquireSlot: jest.fn().mockResolvedValue(undefined),
  noteLimited: jest.fn(),
  noteServed: jest.fn(),
  releaseSlot: jest.fn(),
  subscribeRateLimit: jest.fn(() => () => undefined),
}));

jest.mock('../src/components/DashboardScreen', () => {
  const ReactModule = require('react');
  const { Text: RNText } = require('react-native');
  return { __esModule: true, default: () => ReactModule.createElement(RNText, null, 'dashboard') };
});

jest.mock('../src/components/LoginForm', () => {
  const ReactModule = require('react');
  const { Text: RNText } = require('react-native');
  return {
    __esModule: true,
    default: ({ secureStorageWarning }: { secureStorageWarning?: string | null }) =>
      ReactModule.createElement(RNText, null, secureStorageWarning ?? 'login'),
  };
});

const SERVICE = 'org.mutantcat.newapiapp.session';
const V3_KEY = 'newapi.accounts.v3';
const OUTBOX_KEY = 'newapi.pending-secret-deletions.v1';
const SITE = 'https://relay.example';
const ACCOUNT_ID = `${SITE}|7`;
const ACCOUNT_SERVICE = `${SERVICE}.${encodeURIComponent(ACCOUNT_ID)}`;
const storage = jest.mocked(AsyncStorage);
const originalFetch = global.fetch;

async function drainMicrotasks(): Promise<void> {
  for (let i = 0; i < 100; i += 1) {
    await Promise.resolve();
  }
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

describe('App expired secure-session recovery', () => {
  let tree: ReactTestRenderer.ReactTestRenderer | undefined;
  let values: Map<string, string>;
  let keychain: Map<string, string>;
  let accountReads: number;
  let metadataWriteAttempts: number;

  beforeEach(() => {
    __resetSecureMigrationStateForTests();
    jest.clearAllMocks();
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    values = new Map();
    keychain = new Map();
    accountReads = 0;
    metadataWriteAttempts = 0;
    values.set(
      V3_KEY,
      JSON.stringify({
        version: 3,
        activeAccountId: ACCOUNT_ID,
        accounts: {
          [ACCOUNT_ID]: {
            baseUrl: SITE,
            access_expires_at: 4_000_000_000,
            user: { id: 7, username: 'tester', display_name: 'Tester' },
          },
        },
      }),
    );

    storage.getItem.mockImplementation(async (key) => values.get(key) ?? null);
    storage.setItem.mockImplementation(async (key, value) => {
      if (key === V3_KEY) {
        metadataWriteAttempts += 1;
        throw new Error('metadata write failed');
      }
      values.set(key, value);
    });
    storage.removeItem.mockImplementation(async (key) => {
      values.delete(key);
    });

    jest.mocked(Keychain.getGenericPassword).mockImplementation(async (options) => {
      const service = options?.service ?? '';
      if (service === ACCOUNT_SERVICE) {
        accountReads += 1;
        if (accountReads > 7) {
          throw new Error('secure read limit exceeded');
        }
        return false;
      }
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
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: {},
      json: async () => ({ success: true, data: { version: 'test' } }),
    });
  });

  afterEach(async () => {
    await ReactTestRenderer.act(async () => {
      tree?.unmount();
    });
    tree = undefined;
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  test('updates the visible warning from secure-storage status events', async () => {
    values.delete(V3_KEY);
    await ReactTestRenderer.act(async () => {
      tree = ReactTestRenderer.create(<App />);
      await drainMicrotasks();
    });
    expect(tree!.root.findAllByType(Text).map((node) => node.props.children)).toContain('login');

    await ReactTestRenderer.act(async () => {
      publishSecureStorageStatus({
        secureWriteFailed: true,
        cleanupPending: false,
        memorySessionActive: true,
      });
      await drainMicrotasks();
    });
    expect(
      tree!.root.findAllByType(Text).some((node) => String(node.props.children).includes('内存')),
    ).toBe(true);

    await ReactTestRenderer.act(async () => {
      publishSecureStorageStatus({
        secureWriteFailed: false,
        cleanupPending: false,
        memorySessionActive: false,
      });
      await drainMicrotasks();
    });
    expect(tree!.root.findAllByType(Text).map((node) => node.props.children)).toContain('login');
  });

  test('logs out with bounded secure reads even when metadata cleanup fails', async () => {
    await ReactTestRenderer.act(async () => {
      tree = ReactTestRenderer.create(<App />);
      await drainMicrotasks();
    });

    const texts = tree!.root.findAllByType(Text).map((node) => node.props.children);
    expect(texts).toContain('login');
    expect(texts).not.toContain('dashboard');
    expect(metadataWriteAttempts).toBe(1);
    expect(accountReads).toBeLessThanOrEqual(6);
    expect(JSON.parse(values.get(V3_KEY)!).accounts[ACCOUNT_ID]).toBeDefined();
  });

  test('stays logged out when expiry cleanup commits metadata but cannot delete the secret', async () => {
    keychain.set(
      ACCOUNT_SERVICE,
      JSON.stringify({
        access_token: 'expired-token',
        refresh_token: 'expired-refresh',
        session_id: 'expired-session',
      }),
    );
    storage.setItem.mockImplementation(async (key, value) => {
      if (key === V3_KEY) {
        metadataWriteAttempts += 1;
      }
      values.set(key, value);
    });
    jest.mocked(Keychain.getGenericPassword).mockImplementation(async (options) => {
      const service = options?.service ?? '';
      const password = keychain.get(service);
      return password ? { username: 'session', password, service, storage: 'keychain' } : false;
    });
    jest.mocked(Keychain.resetGenericPassword).mockRejectedValueOnce(new Error('delete failed'));
    jest.spyOn(NewApiClient.prototype, 'getSelf').mockRejectedValueOnce(
      new SessionExpiredError('expired'),
    );

    await ReactTestRenderer.act(async () => {
      tree = ReactTestRenderer.create(<App />);
      await drainMicrotasks();
    });

    const texts = tree!.root.findAllByType(Text).map((node) => node.props.children);
    expect(texts).toContain('login');
    expect(texts).not.toContain('dashboard');
    expect(metadataWriteAttempts).toBe(1);
    expect(JSON.parse(values.get(V3_KEY)!).accounts[ACCOUNT_ID]).toBeUndefined();
    expect(keychain.has(ACCOUNT_SERVICE)).toBe(true);
    expect(JSON.parse(values.get(OUTBOX_KEY)!)).toContain(ACCOUNT_ID);
  });

  test('keeps a concurrent re-login visible when expiry cleanup loses its CAS', async () => {
    const user = { id: 7, username: 'tester', display_name: 'Tester' };
    global.fetch = jest.fn().mockImplementation(async (input) => {
      const path = new URL(String(input)).pathname;
      const data =
        path === '/api/status'
          ? { version: 'test' }
          : path === '/api/user/self'
            ? user
            : path.startsWith('/api/token/')
              ? { items: [], total: 0 }
              : path === '/api/data/self'
                ? []
                : {};
      return {
        ok: true,
        status: 200,
        headers: {},
        json: async () => ({ success: true, data }),
      };
    });
    keychain.set(
      ACCOUNT_SERVICE,
      JSON.stringify({
        access_token: 'old-token',
        refresh_token: 'old-refresh',
        session_id: 'old-session',
      }),
    );
    const newService = `${SERVICE}.${encodeURIComponent('new-generation')}`;
    jest.mocked(Keychain.getGenericPassword).mockImplementation(async (options) => {
      const service = options?.service ?? '';
      if (service === ACCOUNT_SERVICE || service === newService) {
        accountReads += 1;
        if (accountReads > 12) {
          throw new Error('secure read limit exceeded');
        }
      }
      const password = keychain.get(service);
      return password ? { username: 'session', password, service, storage: 'keychain' } : false;
    });
    jest.spyOn(NewApiClient.prototype, 'getSelf').mockImplementationOnce(async () => {
      values.set(
        V3_KEY,
        JSON.stringify({
          version: 3,
          activeAccountId: ACCOUNT_ID,
          accounts: {
            [ACCOUNT_ID]: {
              baseUrl: SITE,
              access_expires_at: 4_000_000_000,
              secret_key: 'new-generation',
              user,
            },
          },
        }),
      );
      keychain.set(
        newService,
        JSON.stringify({
          access_token: 'new-token',
          refresh_token: 'new-refresh',
          session_id: 'new-session',
        }),
      );
      throw new SessionExpiredError('expired');
    });

    await ReactTestRenderer.act(async () => {
      tree = ReactTestRenderer.create(<App />);
      await drainMicrotasks();
    });

    const texts = tree!.root.findAllByType(Text).map((node) => node.props.children);
    expect(texts).toContain('dashboard');
    expect(texts).not.toContain('login');
    expect(metadataWriteAttempts).toBe(0);
    expect(accountReads).toBeLessThanOrEqual(12);
  });

  test('boot keeps saved accounts visible when only the active secret is unreadable', async () => {
    const secondSite = 'https://healthy.example';
    const secondUserId = 8;
    const secondAccountId = `${secondSite}|${secondUserId}`;
    const secondService = `${SERVICE}.${encodeURIComponent(secondAccountId)}`;
    const activeUser = { id: 7, username: 'tester', display_name: 'Tester' };
    const healthyUser = { id: secondUserId, username: 'healthy', display_name: 'Healthy' };
    values.set(
      V3_KEY,
      JSON.stringify({
        version: 3,
        activeAccountId: ACCOUNT_ID,
        accounts: {
          [ACCOUNT_ID]: {
            baseUrl: SITE,
            access_expires_at: 4_000_000_000,
            user: activeUser,
          },
          [secondAccountId]: {
            baseUrl: secondSite,
            access_expires_at: 4_000_000_000,
            user: healthyUser,
          },
        },
      }),
    );
    keychain.set(
      secondService,
      JSON.stringify({
        access_token: 'healthy-token',
        refresh_token: 'healthy-refresh',
        session_id: 'healthy-session',
      }),
    );
    storage.setItem.mockImplementation(async (key, value) => {
      if (key === V3_KEY) {
        metadataWriteAttempts += 1;
      }
      values.set(key, value);
    });
    jest.mocked(Keychain.getGenericPassword).mockImplementation(async (options) => {
      const service = options?.service ?? '';
      if (service === ACCOUNT_SERVICE) {
        throw new Error('keychain unavailable');
      }
      const password = keychain.get(service);
      return password ? { username: 'session', password, service, storage: 'keychain' } : false;
    });
    global.fetch = jest.fn().mockImplementation(async (input) => {
      const path = new URL(String(input)).pathname;
      const data =
        path === '/api/status'
          ? { version: 'test' }
          : path === '/api/user/self'
            ? healthyUser
            : path.startsWith('/api/token/')
              ? { items: [], total: 0 }
              : path === '/api/data/self'
                ? []
                : {};
      return {
        ok: true,
        status: 200,
        headers: {},
        json: async () => ({ success: true, data }),
      };
    });

    await ReactTestRenderer.act(async () => {
      tree = ReactTestRenderer.create(<App />);
      await drainMicrotasks();
    });

    const login = tree!.root.findByType(LoginForm);
    expect(login.props.notice).toMatch(/secure storage/i);
    expect(login.props.accounts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ baseUrl: SITE, user: activeUser }),
        expect.objectContaining({ baseUrl: secondSite, user: healthyUser }),
      ]),
    );

    await ReactTestRenderer.act(async () => {
      await login.props.onSwitchAccount(secondAccountId);
      await drainMicrotasks();
    });

    const texts = tree!.root.findAllByType(Text).map((node) => node.props.children);
    expect(texts).toContain('dashboard');
    expect(texts).not.toContain('login');
    expect(metadataWriteAttempts).toBe(1);
  });
});
