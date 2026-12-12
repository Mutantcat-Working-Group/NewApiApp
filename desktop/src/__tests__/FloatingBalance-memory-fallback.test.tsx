import React from 'react';
import ReactTestRenderer from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import FloatingBalance from '../components/FloatingBalance';
import {
  NewApiClient,
  __resetSecureMigrationStateForTests,
  notifyAccountsChanged,
  removeAccount,
  saveSession,
  secureStorageWarningText,
} from '../api';
import type { StoredSession } from '../api';
import type { NewApiStatus, SelfUser } from '../types';

const secure = vi.hoisted(() => ({
  secrets: new Map<string, string>(),
  readSecret: vi.fn(),
  writeSecret: vi.fn(),
  deleteSecret: vi.fn(),
}));

const eventMocks = vi.hoisted(() => ({
  emit: vi.fn(),
  listen: vi.fn(),
}));

vi.mock('../secure-store', () => secure);
vi.mock('../secret-manifest', () => ({
  addKnownSecretKey: vi.fn(async () => undefined),
  removeKnownSecretKey: vi.fn(async () => undefined),
  reconcileKnownSecretKeys: vi.fn(async () => undefined),
}));
vi.mock('@tauri-apps/plugin-http', () => ({ fetch: vi.fn() }));
vi.mock('@tauri-apps/api/event', () => eventMocks);
vi.mock('@tauri-apps/api/webviewWindow', () => ({
  getCurrentWebviewWindow: () => ({ close: vi.fn(), hide: vi.fn() }),
}));
vi.mock('antd', () => ({
  Button: ({ children }: { children?: React.ReactNode }) => React.createElement('button', null, children),
  Dropdown: ({ children }: { children?: React.ReactNode }) => React.createElement('dropdown', null, children),
  Space: ({ children }: { children?: React.ReactNode }) => React.createElement('space', null, children),
  Spin: () => React.createElement('spin'),
  Typography: {
    Text: ({ children }: { children?: React.ReactNode }) => React.createElement('span', null, children),
  },
}));
vi.mock('@ant-design/icons', () => ({
  CheckOutlined: () => React.createElement('check-icon'),
  CloseOutlined: () => React.createElement('close-icon'),
  ReloadOutlined: () => React.createElement('reload-icon'),
  UserOutlined: () => React.createElement('user-icon'),
}));
vi.mock('../hooks/useSleepWatchdog', () => ({ useSleepWatchdog: vi.fn() }));
vi.mock('../components/FittedText', () => ({
  default: ({ text }: { text: string }) => React.createElement('fitted-text', null, text),
}));
vi.mock('../cache', () => ({
  cacheKey: vi.fn((accountId: string, name: string) => `${accountId}:${name}`),
  formatCacheAge: vi.fn((savedAt: number) => String(savedAt)),
  readCache: vi.fn(() => null),
  writeCache: vi.fn(),
}));
vi.mock('../rate-limit', () => ({
  acquireSlot: vi.fn().mockResolvedValue(undefined),
  noteLimited: vi.fn(),
  noteServed: vi.fn(),
  releaseSlot: vi.fn(),
  subscribeRateLimit: vi.fn(() => () => undefined),
}));

const V3_KEY = 'newapi.accounts.v3';
const SITE = 'https://relay.example';
const ACCOUNT_ID = `${SITE}|7`;

const user: SelfUser = {
  id: 7,
  username: 'alice',
  display_name: 'Alice',
  role: 1,
  status: 1,
  email: 'alice@example.com',
  group: 'default',
  quota: 12345,
  used_quota: 678,
  request_count: 0,
};

const session: StoredSession = {
  baseUrl: SITE,
  access_token: 'persisted-access',
  access_expires_at: 4_000_000_000,
  refresh_token: 'persisted-refresh',
  session_id: 'persisted-session',
  user,
};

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
  return {
    request: vi.fn(async <T,>(_name: string, callback: () => Promise<T>): Promise<T> => callback()),
  };
}

async function drainMicrotasks(): Promise<void> {
  for (let i = 0; i < 100; i += 1) {
    await Promise.resolve();
  }
}

function renderedText(tree: ReactTestRenderer.ReactTestRenderer): string {
  return JSON.stringify(tree.toJSON());
}

describe('FloatingBalance memory fallback', () => {
  let tree: ReactTestRenderer.ReactTestRenderer | undefined;
  let storage: ReturnType<typeof createStorage>;
  let accountsChangedListener: ((event: { source: string; ignoreSelf?: boolean }) => void) | undefined;

  beforeEach(() => {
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
    storage.values.set(
      V3_KEY,
      JSON.stringify({
        version: 3,
        activeAccountId: ACCOUNT_ID,
        accounts: {
          [ACCOUNT_ID]: {
            baseUrl: SITE,
            access_expires_at: session.access_expires_at,
            user,
          },
        },
      }),
    );
    secure.secrets.clear();
    secure.readSecret.mockReset().mockImplementation(async (key: string) => secure.secrets.get(key) ?? null);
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
      setInterval,
      clearInterval,
      __TAURI_INTERNALS__: {},
      addEventListener: events.addEventListener.bind(events),
      removeEventListener: events.removeEventListener.bind(events),
      dispatchEvent: events.dispatchEvent.bind(events),
    });
    accountsChangedListener = undefined;
    eventMocks.listen.mockReset().mockImplementation(async (event: string, callback: (event: { payload: unknown }) => void) => {
      if (event === 'accounts-changed') {
        accountsChangedListener = (payload) => callback({ payload });
      }
      return () => undefined;
    });
    eventMocks.emit.mockReset().mockResolvedValue(undefined);
    vi.spyOn(NewApiClient.prototype, 'getStatus').mockResolvedValue({
      display_in_currency: false,
    } as NewApiStatus);
    vi.spyOn(NewApiClient.prototype, 'getSelf').mockResolvedValue(user);
    __resetSecureMigrationStateForTests();
  });

  afterEach(async () => {
    await ReactTestRenderer.act(async () => {
      tree?.unmount();
    });
    tree = undefined;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('clears stale balance after a suppressed expiry removal is followed by a change notification', async () => {
    secure.secrets.set(
      ACCOUNT_ID,
      JSON.stringify({
        access_token: session.access_token,
        refresh_token: session.refresh_token,
        session_id: session.session_id,
      }),
    );
    await ReactTestRenderer.act(async () => {
      tree = ReactTestRenderer.create(
        <FloatingBalance secureStorageStatus={{ secureWriteFailed: false, cleanupPending: false }} />,
      );
      await drainMicrotasks();
    });
    expect(renderedText(tree!)).toContain('12345');

    await ReactTestRenderer.act(async () => {
      await removeAccount(ACCOUNT_ID, undefined, { notify: false });
      await drainMicrotasks();
    });
    expect(renderedText(tree!)).toContain('12345');

    await ReactTestRenderer.act(async () => {
      await notifyAccountsChanged();
      accountsChangedListener?.({ source: 'another-window', ignoreSelf: undefined });
      await drainMicrotasks();
    });

    const text = renderedText(tree!);
    expect(text).toContain('未登录');
    expect(text).not.toContain('Alice');
    expect(text).not.toContain('12345');
  });

  it('renders the computed memory-only warning while logged in', async () => {
    secure.writeSecret.mockRejectedValueOnce(new Error('keychain unavailable'));

    await ReactTestRenderer.act(async () => {
      await saveSession({
        ...session,
        access_token: 'memory-access',
        refresh_token: 'memory-refresh',
        session_id: 'memory-session',
      });
      tree = ReactTestRenderer.create(
        <FloatingBalance secureStorageStatus={{ secureWriteFailed: false, cleanupPending: false }} />,
      );
      await drainMicrotasks();
    });

    const text = renderedText(tree!);
    const warning = secureStorageWarningText({
      secureWriteFailed: true,
      cleanupPending: false,
      memorySessionActive: true,
    });
    expect(text).toContain('Alice');
    expect(text).toContain(warning!);
    expect(text).not.toContain('旧数据已保留');
  });

  it('clears stale balance and shows the memory-only warning after another window falls back', async () => {
    await ReactTestRenderer.act(async () => {
      tree = ReactTestRenderer.create(
        <FloatingBalance secureStorageStatus={{ secureWriteFailed: false, cleanupPending: false }} />,
      );
      await drainMicrotasks();
    });
    expect(renderedText(tree!)).toContain('Alice');
    expect(renderedText(tree!)).toContain('12345');

    secure.writeSecret.mockRejectedValueOnce(new Error('keychain unavailable'));
    eventMocks.emit.mockImplementation(async (_event, payload) => {
      window.dispatchEvent(new Event('storage'));
      accountsChangedListener?.(payload as { source: string; ignoreSelf?: boolean });
    });
    vi.resetModules();
    const otherRealm = await import('../api');

    await ReactTestRenderer.act(async () => {
      otherRealm.__resetSecureMigrationStateForTests();
      await otherRealm.saveSession({
        ...session,
        access_token: 'rotated-access',
        refresh_token: 'rotated-refresh',
        session_id: 'rotated-session',
      });
      await drainMicrotasks();
    });

    const text = renderedText(tree!);
    expect(text).toContain('未登录');
    expect(text).toContain('内存');
    expect(text).not.toContain('Alice');
    expect(text).not.toContain('12345');
  });
});
