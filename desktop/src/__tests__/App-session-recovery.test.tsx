import React from 'react';
import ReactTestRenderer from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../App';
import type { SelfUser } from '../types';
import {
  NewApiClient,
  SessionExpiredError,
  __resetSecureMigrationStateForTests,
  getAccountsChangedSource,
  storeSession,
} from '../api';

const secure = vi.hoisted(() => ({
  secrets: new Map<string, string>(),
  readSecret: vi.fn(),
  writeSecret: vi.fn(),
  deleteSecret: vi.fn(),
}));

vi.mock('../secure-store', () => secure);
vi.mock('@tauri-apps/plugin-http', () => ({ fetch: vi.fn() }));
vi.mock('@tauri-apps/api/event', () => ({ emit: vi.fn(), listen: vi.fn() }));
vi.mock('@tauri-apps/api/webviewWindow', () => ({
  getCurrentWebviewWindow: () => ({ label: 'main' }),
  WebviewWindow: class {},
}));
vi.mock('antd', () => ({
  ConfigProvider: ({ children }: { children: React.ReactNode }) => children,
  Alert: ({ message }: { message: string }) => React.createElement('div', { message }),
  message: { warning: vi.fn() },
}));
vi.mock('../hooks/useSleepWatchdog', () => ({ useSleepWatchdog: vi.fn() }));
vi.mock('../cache', () => ({
  cacheKey: vi.fn((accountId: string, name: string) => `${accountId}:${name}`),
  readCache: vi.fn(() => null),
  writeCache: vi.fn(),
  clearCachePrefix: vi.fn(),
}));
vi.mock('../rate-limit', () => ({
  acquireSlot: vi.fn().mockResolvedValue(undefined),
  noteLimited: vi.fn(),
  noteServed: vi.fn(),
  releaseSlot: vi.fn(),
  subscribeRateLimit: vi.fn(() => () => undefined),
}));
vi.mock('../components/Dashboard', () => ({
  default: () => React.createElement('dashboard'),
}));
vi.mock('../components/LoginCard', () => ({
  default: () => React.createElement('login'),
}));
vi.mock('../components/FloatingBalance', () => ({
  default: () => React.createElement('balance'),
}));

const V3_KEY = 'newapi.accounts.v3';
const MEMORY_SESSION_ACCOUNTS_KEY = 'newapi.memory-session-accounts.v1';
const SITE = 'https://relay.example';
const ACCOUNT_ID = `${SITE}|7`;

function createStorage() {
  const values = new Map<string, string>();
  return {
    values,
    getItem: vi.fn((key: string) => values.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => {
      if (key === V3_KEY) {
        throw new Error('metadata write failed');
      }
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
    request: vi.fn(async <T,>(_name: string, callback: () => Promise<T>): Promise<T> => {
      const previous = tails.get(_name) ?? Promise.resolve();
      let release!: () => void;
      const tail = new Promise<void>((resolve) => {
        release = resolve;
      });
      tails.set(_name, tail);
      await previous;
      try {
        return await callback();
      } finally {
        release();
        if (tails.get(_name) === tail) tails.delete(_name);
      }
    }),
  };
}

async function drainMicrotasks(): Promise<void> {
  for (let i = 0; i < 100; i += 1) {
    await Promise.resolve();
  }
}

describe('App expired secure-session recovery', () => {
  let tree: ReactTestRenderer.ReactTestRenderer | undefined;
  let storage: ReturnType<typeof createStorage>;
  let accountsChangedListener: ((event: { source: string; ignoreSelf?: boolean }) => void) | undefined;
  let accountReads: number;
  let metadataWriteAttempts: number;

  beforeEach(() => {
    __resetSecureMigrationStateForTests();
    vi.clearAllMocks();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const originalError = console.error;
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      if (typeof args[0] === 'string' && args[0].includes('react-test-renderer is deprecated')) {
        return;
      }
      originalError(...args);
    });
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    storage = createStorage();
    accountsChangedListener = undefined;
    accountReads = 0;
    metadataWriteAttempts = 0;
    storage.values.set(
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
    const originalSetItem = storage.setItem.getMockImplementation()!;
    storage.setItem.mockImplementation((key, value) => {
      if (key === V3_KEY) metadataWriteAttempts += 1;
      return originalSetItem(key, value);
    });
    secure.secrets.clear();
    secure.readSecret.mockReset().mockImplementation(async () => {
      accountReads += 1;
      if (accountReads > 9) {
        throw new Error('secure read limit exceeded');
      }
      return null;
    });
    secure.writeSecret.mockReset().mockImplementation(async (key: string, value: string) => {
      secure.secrets.set(key, value);
    });
    secure.deleteSecret.mockReset().mockImplementation(async (key: string) => {
      secure.secrets.delete(key);
    });
    vi.stubGlobal('localStorage', storage);
    vi.stubGlobal('sessionStorage', storage);
    vi.stubGlobal('navigator', { locks: createLockManager() });
    const events = new EventTarget();
    vi.stubGlobal('window', {
      setTimeout,
      clearTimeout,
      __TAURI_INTERNALS__: {},
      addEventListener: events.addEventListener.bind(events),
      removeEventListener: events.removeEventListener.bind(events),
      dispatchEvent: events.dispatchEvent.bind(events),
    });
  });

  afterEach(async () => {
    await ReactTestRenderer.act(async () => {
      tree?.unmount();
    });
    tree = undefined;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('updates the visible warning when another window reports a memory-only session', async () => {
    const { listen } = await import('@tauri-apps/api/event');
    vi.mocked(listen).mockResolvedValue(() => undefined);
    storage.values.delete(V3_KEY);
    await ReactTestRenderer.act(async () => {
      tree = ReactTestRenderer.create(<App />);
      await drainMicrotasks();
    });
    expect(tree!.root.findAllByType('div')).toHaveLength(0);

    await ReactTestRenderer.act(async () => {
      storage.values.set(
        MEMORY_SESSION_ACCOUNTS_KEY,
        JSON.stringify({ [ACCOUNT_ID]: 'memory-generation' }),
      );
      window.dispatchEvent(new Event('storage'));
      await drainMicrotasks();
    });
    expect(
      tree!.root.findAllByType('div').some((node) => String(node.props.message).includes('内存')),
    ).toBe(true);

    await ReactTestRenderer.act(async () => {
      storage.values.delete(MEMORY_SESSION_ACCOUNTS_KEY);
      window.dispatchEvent(new Event('newapi-secure-storage-status'));
      await drainMicrotasks();
    });
    expect(tree!.root.findAllByType('div')).toHaveLength(0);
  });

  it('updates the visible warning when another window reports pending credential cleanup', async () => {
    const { listen } = await import('@tauri-apps/api/event');
    vi.mocked(listen).mockResolvedValue(() => undefined);
    storage.values.delete(V3_KEY);
    await ReactTestRenderer.act(async () => {
      tree = ReactTestRenderer.create(<App />);
      await drainMicrotasks();
    });
    expect(tree!.root.findAllByType('div')).toHaveLength(0);

    await ReactTestRenderer.act(async () => {
      storage.values.set('newapi.pending-secret-deletions.v1', JSON.stringify(['retired-secret']));
      window.dispatchEvent(new Event('storage'));
      await drainMicrotasks();
    });

    expect(
      tree!.root.findAllByType('div').some((node) =>
        String(node.props.message).includes('明文数据清理未完成'),
      ),
    ).toBe(true);
  });

  it('keeps an initial secure-storage failure visible when no shared marker exists', async () => {
    const { listen } = await import('@tauri-apps/api/event');
    vi.mocked(listen).mockResolvedValue(() => undefined);
    storage.values.delete(V3_KEY);

    await ReactTestRenderer.act(async () => {
      tree = ReactTestRenderer.create(
        <App secureStorageStatus={{ secureWriteFailed: true, cleanupPending: false }} />,
      );
      await drainMicrotasks();
    });

    expect(
      tree!.root.findAllByType('div').some((node) => String(node.props.message).includes('安全存储不可用')),
    ).toBe(true);
  });

  it('notifies other windows after a successful expired-account removal', async () => {
    const setItem = storage.setItem.getMockImplementation()!;
    storage.setItem.mockImplementation((key, value) => {
      if (key === V3_KEY) {
        metadataWriteAttempts += 1;
        storage.values.set(key, value);
        return;
      }
      setItem(key, value);
    });
    const { fetch } = await import('@tauri-apps/plugin-http');
    const { emit, listen } = await import('@tauri-apps/api/event');
    vi.mocked(listen).mockResolvedValue(() => undefined);
    vi.mocked(emit).mockResolvedValue(undefined);
    vi.mocked(fetch).mockResolvedValue({
      ok: true,
      status: 200,
      headers: {},
      json: async () => ({ success: true, data: { version: 'test' } }),
    } as unknown as Response);

    await ReactTestRenderer.act(async () => {
      tree = ReactTestRenderer.create(<App />);
      await drainMicrotasks();
    });

    const hosts = tree!.root.findAll((node) => typeof node.type === 'string').map((node) => node.type);
    expect(hosts).toContain('login');
    expect(hosts).not.toContain('dashboard');
    expect(JSON.parse(storage.values.get(V3_KEY)!).accounts).toEqual({});
    expect(emit).toHaveBeenCalledExactlyOnceWith('accounts-changed', {
      source: getAccountsChangedSource(),
      ignoreSelf: true,
    });
  });

  it('logs out and notifies other windows even when metadata cleanup fails', async () => {
    const { fetch } = await import('@tauri-apps/plugin-http');
    const { emit, listen } = await import('@tauri-apps/api/event');
    vi.mocked(listen).mockImplementation(async (event, listener) => {
      if (event === 'accounts-changed') {
        accountsChangedListener = (payload) =>
          (listener as (event: { payload: unknown }) => void)({ payload });
      }
      return () => undefined;
    });
    vi.mocked(emit).mockImplementation(async (_event, payload) => {
      accountsChangedListener?.(payload as { source: string; ignoreSelf?: boolean });
    });
    vi.mocked(fetch).mockResolvedValue({
      ok: true,
      status: 200,
      headers: {},
      json: async () => ({ success: true, data: { version: 'test' } }),
    } as unknown as Response);

    await ReactTestRenderer.act(async () => {
      tree = ReactTestRenderer.create(<App />);
      await drainMicrotasks();
    });

    const hosts = tree!.root.findAll((node) => typeof node.type === 'string').map((node) => node.type);
    expect(hosts).toContain('login');
    expect(hosts).not.toContain('dashboard');
    expect(metadataWriteAttempts).toBe(1);
    expect(accountReads).toBeLessThanOrEqual(4);
    expect(emit).toHaveBeenCalledExactlyOnceWith('accounts-changed', {
      source: expect.any(String),
      ignoreSelf: true,
    });
  });

  it('ignores a self-event delivered after expiry notification resolves', async () => {
    const setItem = storage.setItem.getMockImplementation()!;
    storage.setItem.mockImplementation((key, value) => {
      if (key === V3_KEY) {
        metadataWriteAttempts += 1;
        storage.values.set(key, value);
        return;
      }
      setItem(key, value);
    });
    const { fetch } = await import('@tauri-apps/plugin-http');
    const { emit, listen } = await import('@tauri-apps/api/event');
    const { listAccounts } = await import('../api');
    vi.mocked(listen).mockImplementation(async (event, listener) => {
      if (event === 'accounts-changed') {
        accountsChangedListener = (payload) =>
          (listener as (event: { payload: unknown }) => void)({ payload });
      }
      return () => undefined;
    });
    vi.mocked(emit).mockResolvedValue(undefined);
    vi.mocked(fetch).mockResolvedValue({
      ok: true,
      status: 200,
      headers: {},
      json: async () => ({ success: true, data: { version: 'test' } }),
    } as unknown as Response);

    await ReactTestRenderer.act(async () => {
      tree = ReactTestRenderer.create(<App />);
      await drainMicrotasks();
    });
    expect(emit).toHaveBeenCalledExactlyOnceWith('accounts-changed', {
      source: getAccountsChangedSource(),
      ignoreSelf: true,
    });
    const selfEvent = vi.mocked(emit).mock.calls[0][1] as {
      source: string;
      ignoreSelf: true;
    };

    const api = await import('../api');
    const readAccounts = vi.spyOn(api, 'listAccounts').mockReturnValue([]);
    const readSession = vi.spyOn(api, 'loadSession').mockReturnValue(null);
    await ReactTestRenderer.act(async () => {
      accountsChangedListener?.(selfEvent);
      await drainMicrotasks();
    });
    expect(readAccounts).not.toHaveBeenCalled();
    expect(readSession).not.toHaveBeenCalled();

    readAccounts.mockRestore();
    readSession.mockRestore();
    storage.setItem.mockImplementation((key, value) => {
      storage.values.set(key, value);
    });
    const otherUser: SelfUser = {
      id: 9,
      username: 'other',
      display_name: 'Other',
      role: 1,
      status: 1,
      email: 'other@example.com',
      group: 'default',
      quota: 0,
      used_quota: 0,
      request_count: 0,
    };
    const otherSession = {
      baseUrl: SITE,
      access_token: 'other-token',
      access_expires_at: 4_000_000_000,
      refresh_token: 'other-refresh',
      session_id: 'other-session',
      user: otherUser,
    };
    await ReactTestRenderer.act(async () => {
      await expect(storeSession(otherSession)).resolves.toBeDefined();
    });
    expect(storage.values.get(V3_KEY)).toContain('other');
    await ReactTestRenderer.act(async () => {
      accountsChangedListener?.({ source: 'another-window', ignoreSelf: undefined });
      await drainMicrotasks();
    });
    expect(accountsChangedListener).toBeTypeOf('function');
    expect(storage.values.get(V3_KEY)).toContain('other');
    expect(listAccounts().map((account) => account.user?.username)).toEqual(['other']);

    const hosts = tree!.root.findAll((node) => typeof node.type === 'string').map((node) => node.type);
    expect(hosts).toContain('login');
    expect(hosts).not.toContain('dashboard');
  });

  it('reloads and notifies other windows when expiry cleanup loses its CAS', async () => {
    const { fetch } = await import('@tauri-apps/plugin-http');
    const { emit, listen } = await import('@tauri-apps/api/event');
    vi.mocked(listen).mockResolvedValue(() => undefined);
    vi.mocked(emit).mockResolvedValue(undefined);
    const user = { id: 7, username: 'tester', display_name: 'Tester' };
    vi.mocked(fetch).mockImplementation(async (input) => {
      const path = new URL(String(input)).pathname;
      const data =
        path === '/api/status'
          ? { version: 'test' }
          : path === '/api/user/self'
            ? user
            : path.startsWith('/api/token/')
              ? { items: [], total: 0 }
              : {};
      return {
        ok: true,
        status: 200,
        headers: {},
        json: async () => ({ success: true, data }),
      } as unknown as Response;
    });
    secure.secrets.set(
      ACCOUNT_ID,
      JSON.stringify({
        access_token: 'old-token',
        refresh_token: 'old-refresh',
        session_id: 'old-session',
      }),
    );
    secure.readSecret.mockImplementation(async (key: string) => {
      accountReads += 1;
      if (accountReads > 30) {
        throw new Error('secure read limit exceeded');
      }
      return secure.secrets.get(key) ?? null;
    });
    vi.spyOn(NewApiClient.prototype, 'getSelf').mockImplementationOnce(async () => {
      storage.values.set(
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
      secure.secrets.set(
        'new-generation',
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

    const hosts = tree!.root.findAll((node) => typeof node.type === 'string').map((node) => node.type);
    expect(hosts).toContain('dashboard');
    expect(hosts).not.toContain('login');
    expect(metadataWriteAttempts).toBe(0);
    expect(accountReads).toBeLessThanOrEqual(30);
    expect(JSON.parse(storage.values.get(V3_KEY)!).accounts[ACCOUNT_ID].secret_key).toBe(
      'new-generation',
    );
    expect(emit).toHaveBeenCalledExactlyOnceWith('accounts-changed', {
      source: getAccountsChangedSource(),
      ignoreSelf: true,
    });
  });
});
