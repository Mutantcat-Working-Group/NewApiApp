import React from 'react';
import { Text as RNText } from 'react-native';
import ReactTestRenderer from 'react-test-renderer';
import App from '../App';
import DashboardScreen from '../src/components/DashboardScreen';
import LoginForm from '../src/components/LoginForm';
import {
  NewApiClient,
  SessionExpiredError,
  SessionNetworkError,
  accountIdOf,
  listAccounts,
  loadSession,
  loadSessionById,
  migrateLegacyAccountStore,
  removeAccount,
  setActiveAccount,
} from '../src/api';
import type { StoredSession } from '../src/api';

jest.mock('react-native-safe-area-context', () => ({
  SafeAreaProvider: ({ children }: { children: React.ReactNode }) => children,
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
  initialWindowMetrics: null,
}));

jest.mock('@react-native-async-storage/async-storage', () => ({
  getItem: jest.fn(() => Promise.resolve(null)),
  setItem: jest.fn(() => Promise.resolve()),
  removeItem: jest.fn(() => Promise.resolve()),
}));

jest.mock('../src/cache', () => ({
  cacheKey: jest.fn((accountId: string, name: string) => `${accountId}:${name}`),
  readCache: jest.fn(async () => null),
  writeCache: jest.fn(async () => undefined),
  clearCachePrefix: jest.fn(async () => undefined),
}));

jest.mock('../src/components/DashboardScreen', () => {
  const React = require('react');
  const { Text } = require('react-native');
  return {
    __esModule: true,
    default: ({
      error,
      loading,
      user,
      secureStorageWarning,
    }: {
      error: string;
      loading: boolean;
      user: unknown;
      secureStorageWarning: string | null;
    }) =>
      React.createElement(
        Text,
        null,
        `${loading ? 'loading' : 'idle'}:${error}:${user ? 'user' : 'empty'}:${secureStorageWarning ?? ''}`,
      ),
  };
});

jest.mock('../src/api', () => {
  const actual = jest.requireActual('../src/api');
  return {
    ...actual,
    NewApiClient: jest.fn(),
    loadSession: jest.fn(),
    listAccounts: jest.fn(),
    loadSessionById: jest.fn(),
    migrateLegacyAccountStore: jest.fn(),
    removeAccount: jest.fn(),
    setActiveAccount: jest.fn(),
  };
});

const session: StoredSession = {
  baseUrl: 'https://relay.example',
  access_token: 'access-token',
  access_expires_at: 4_000_000_000,
  user: { id: 1, username: 'tester', display_name: 'Tester' } as StoredSession['user'],
};

/** 第 1 页空令牌：看板只发这一个请求。 */
function emptyTokenPage() {
  return { items: [], total: 0, page: 1, page_size: 100 };
}

function abortError(): Error {
  const error = new Error('The operation was aborted');
  error.name = 'AbortError';
  return error;
}

function abortedPromise(signal?: AbortSignal): Promise<never> {
  return new Promise<never>((_resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    signal?.addEventListener('abort', () => reject(abortError()), { once: true });
  });
}

async function drainMicrotasks(): Promise<void> {
  for (let i = 0; i < 20; i += 1) {
    await Promise.resolve();
  }
}

describe('App current request errors', () => {
  let tree: ReactTestRenderer.ReactTestRenderer | undefined;
  let requestSignals: AbortSignal[];
  let logoutMock: jest.Mock;

  function mockClient(create: (signal?: AbortSignal) => Record<string, unknown>): void {
    (NewApiClient as unknown as jest.Mock).mockImplementation(
      (_baseUrl: string, _accountId: string | undefined, signal?: AbortSignal) => {
        if (signal) requestSignals.push(signal);
        return create(signal);
      },
    );
  }

  function mockClientSuccess(): void {
    mockClient(() => ({
      getStatus: jest.fn().mockResolvedValue({}),
      getSelf: jest.fn().mockResolvedValue(session.user),
      getTokensPage: jest.fn().mockResolvedValue(emptyTokenPage()),
      getSelfLogStat: jest.fn().mockResolvedValue({}),
      getQuotaDates: jest.fn().mockResolvedValue(null),
      logout: logoutMock,
    }));
  }

  function mockClientFailure(error: Error): void {
    mockClient(() => ({
      getStatus: jest.fn().mockRejectedValue(error),
      getSelf: jest.fn().mockResolvedValue(session.user),
      getTokensPage: jest.fn().mockResolvedValue(emptyTokenPage()),
      getSelfLogStat: jest.fn().mockResolvedValue({}),
      getQuotaDates: jest.fn().mockResolvedValue(null),
      logout: logoutMock,
    }));
  }

  beforeEach(() => {
    jest.clearAllMocks();
    requestSignals = [];
    logoutMock = jest.fn().mockResolvedValue(undefined);
    jest.mocked(loadSession).mockReset().mockResolvedValue(session);
    jest.mocked(listAccounts).mockReset().mockResolvedValue([session]);
    jest.mocked(loadSessionById).mockReset().mockResolvedValue(session);
    jest.mocked(migrateLegacyAccountStore).mockReset().mockResolvedValue({
      secureWriteFailed: false,
      cleanupPending: false,
    });
    jest.mocked(removeAccount).mockReset().mockResolvedValue(true);
    jest.mocked(setActiveAccount).mockReset().mockResolvedValue(session);
  });

  afterEach(() => {
    ReactTestRenderer.act(() => tree?.unmount());
    tree = undefined;
  });

  async function renderDashboard(): Promise<ReactTestRenderer.ReactTestInstance> {
    await ReactTestRenderer.act(async () => {
      tree = ReactTestRenderer.create(<App />);
    });
    await ReactTestRenderer.act(async () => {
      await Promise.resolve();
    });
    return tree!.root.findByType(DashboardScreen);
  }

  function currentDashboard(): ReactTestRenderer.ReactTestInstance {
    return tree!.root.findByType(DashboardScreen);
  }

  test('surfaces a startup secure-storage migration warning in dashboard state', async () => {
    mockClientSuccess();
    jest.mocked(migrateLegacyAccountStore).mockResolvedValue({
      secureWriteFailed: true,
      cleanupPending: false,
    });

    const dashboard = await renderDashboard();

    expect(dashboard.props.secureStorageWarning).toBe(
      '安全存储不可用，旧数据已保留；下次启动将重试迁移与清理。',
    );
  });

  test('distinguishes a plaintext-cleanup-only warning in dashboard state', async () => {
    mockClientSuccess();
    jest.mocked(migrateLegacyAccountStore).mockResolvedValue({
      secureWriteFailed: false,
      cleanupPending: true,
    });

    const dashboard = await renderDashboard();

    expect(dashboard.props.secureStorageWarning).toBe(
      '安全存储已可用，但旧版明文数据清理未完成；下次启动将重试清理。',
    );
  });

  test('keeps the startup warning on the login screen and clears it after login', async () => {
    mockClientSuccess();
    jest
      .mocked(migrateLegacyAccountStore)
      .mockResolvedValueOnce({ secureWriteFailed: true, cleanupPending: false })
      .mockResolvedValueOnce({ secureWriteFailed: false, cleanupPending: false });
    jest.mocked(loadSession).mockResolvedValueOnce(null);
    jest.mocked(listAccounts).mockResolvedValue([]);

    await ReactTestRenderer.act(async () => {
      tree = ReactTestRenderer.create(<App />);
    });
    await ReactTestRenderer.act(async () => {
      await Promise.resolve();
    });

    const login = tree!.root.findByType(LoginForm);
    expect(login.props.secureStorageWarning).toBe(
      '安全存储不可用，旧数据已保留；下次启动将重试迁移与清理。',
    );

    await ReactTestRenderer.act(async () => {
      await login.props.onLoggedIn();
    });

    expect(currentDashboard().props.secureStorageWarning).toBeNull();
  });

  test('refreshes the warning status after login instead of hiding pending cleanup', async () => {
    mockClientSuccess();
    jest
      .mocked(migrateLegacyAccountStore)
      .mockResolvedValueOnce({ secureWriteFailed: true, cleanupPending: false })
      .mockResolvedValueOnce({ secureWriteFailed: false, cleanupPending: true });
    jest.mocked(loadSession).mockResolvedValueOnce(null);
    jest.mocked(listAccounts).mockResolvedValue([]);

    await ReactTestRenderer.act(async () => {
      tree = ReactTestRenderer.create(<App />);
    });
    await ReactTestRenderer.act(async () => {
      await Promise.resolve();
    });
    const login = tree!.root.findByType(LoginForm);

    await ReactTestRenderer.act(async () => {
      await login.props.onLoggedIn();
    });

    expect(currentDashboard().props.secureStorageWarning).toBe(
      '安全存储已可用，但旧版明文数据清理未完成；下次启动将重试清理。',
    );
  });

  test('shows the startup secure-storage warning alongside a login-screen error', async () => {
    jest.mocked(migrateLegacyAccountStore).mockResolvedValue({
      secureWriteFailed: true,
      cleanupPending: false,
    });
    jest.mocked(loadSession).mockRejectedValueOnce(new Error('session load failed'));
    jest.mocked(listAccounts).mockResolvedValue([]);

    await ReactTestRenderer.act(async () => {
      tree = ReactTestRenderer.create(<App />);
    });
    await ReactTestRenderer.act(async () => {
      await Promise.resolve();
    });

    const texts = tree!.root.findAllByType(RNText).map((node) => node.props.children);
    expect(texts).toContain('安全存储提示');
    expect(texts).toContain('安全存储不可用，旧数据已保留；下次启动将重试迁移与清理。');
    expect(texts).toContain('无法读取当前账号的安全会话：session load failed');
  });

  test('shows a current network timeout and clears loading', async () => {
    mockClientFailure(new SessionNetworkError('请求超时，请检查网络'));

    const dashboard = await renderDashboard();

    expect(dashboard.props.error).toBe('请求超时，请检查网络');
    expect(dashboard.props.loading).toBe(false);
  });

  test('does not silently ignore a current AbortError', async () => {
    mockClientFailure(abortError());

    const dashboard = await renderDashboard();

    expect(dashboard.props.error).toBe('The operation was aborted');
    expect(dashboard.props.loading).toBe(false);
  });

  test('aborts sibling requests when the current dashboard ticket fails', async () => {
    const failure = new Error('dashboard failed');
    let siblingAborted = false;
    mockClient((signal) => {
      const stalledSibling = () =>
        new Promise<never>((_resolve, reject) => {
          signal?.addEventListener(
            'abort',
            () => {
              siblingAborted = true;
              reject(abortError());
            },
            { once: true },
          );
        });
      return {
        getStatus: jest.fn().mockRejectedValue(failure),
        getSelf: stalledSibling,
        getTokensPage: stalledSibling,
        getSelfLogStat: stalledSibling,
        getQuotaDates: stalledSibling,
        logout: logoutMock,
      };
    });

    const dashboard = await renderDashboard();

    expect(requestSignals).toHaveLength(1);
    expect(requestSignals[0].aborted).toBe(true);
    expect(siblingAborted).toBe(true);
    expect(dashboard.props.error).toBe('dashboard failed');
    expect(dashboard.props.loading).toBe(false);
  });

  test('failed logout clears loading and shows the error', async () => {
    mockClientSuccess();
    const dashboard = await renderDashboard();
    logoutMock.mockRejectedValueOnce(new Error('logout failed'));

    await ReactTestRenderer.act(async () => {
      await dashboard.props.onLogout();
    });

    expect(currentDashboard().props.error).toBe('logout failed');
    expect(currentDashboard().props.loading).toBe(false);
  });

  test('failed logout reloads authoritative state after partial local removal', async () => {
    mockClientSuccess();
    const dashboard = await renderDashboard();
    const removalError = 'Account metadata was removed, but the session secret could not be deleted';
    logoutMock.mockRejectedValueOnce(new Error(removalError));
    jest.mocked(loadSession).mockResolvedValueOnce(null);
    jest.mocked(listAccounts).mockResolvedValueOnce([]);

    await ReactTestRenderer.act(async () => {
      await dashboard.props.onLogout();
    });

    expect(tree!.root.findAllByType(DashboardScreen)).toHaveLength(0);
    expect(tree!.root.findByType(LoginForm).props.notice).toBe(removalError);
    expect(loadSession).toHaveBeenCalledTimes(2);
    expect(listAccounts).toHaveBeenCalledTimes(2);
  });

  test('failed account removal reloads authoritative state after partial local removal', async () => {
    mockClientSuccess();
    const dashboard = await renderDashboard();
    const removalError = 'Account metadata was removed, but the known secret-key manifest could not be updated';
    logoutMock.mockRejectedValueOnce(new Error(removalError));
    jest.mocked(listAccounts).mockResolvedValueOnce([session]).mockResolvedValueOnce([]);
    jest.mocked(loadSession).mockResolvedValueOnce(null);

    await ReactTestRenderer.act(async () => {
      await dashboard.props.onRemoveAccount(accountIdOf(session));
    });

    expect(tree!.root.findAllByType(DashboardScreen)).toHaveLength(0);
    expect(tree!.root.findByType(LoginForm).props.notice).toBe(removalError);
    expect(loadSession).toHaveBeenCalledTimes(2);
    expect(listAccounts).toHaveBeenCalledTimes(3);
  });

  test.each(['session', 'accounts'] as const)(
    'failed logout stays logged out when the %s reload fails',
    async (source) => {
      mockClientSuccess();
      const dashboard = await renderDashboard();
      logoutMock.mockRejectedValueOnce(new Error('logout failed'));
      if (source === 'session') {
        jest.mocked(loadSession).mockRejectedValueOnce(new Error('reload failed'));
      } else {
        jest.mocked(listAccounts).mockRejectedValueOnce(new Error('reload failed'));
      }

      await ReactTestRenderer.act(async () => {
        await dashboard.props.onLogout();
      });
      await ReactTestRenderer.act(async () => {
        await drainMicrotasks();
      });

      expect(tree!.root.findAllByType(DashboardScreen)).toHaveLength(0);
      expect(tree!.root.findByType(LoginForm).props.notice).toContain('logout failed');
      expect(tree!.root.findByType(LoginForm).props.notice).toContain('reload failed');
    },
  );

  test('logs out when expiry cleanup cannot reload the account list', async () => {
    mockClientFailure(new SessionExpiredError('expired'));
    jest.mocked(removeAccount).mockResolvedValueOnce(false);
    jest.mocked(listAccounts)
      .mockResolvedValueOnce([session])
      .mockRejectedValueOnce(new Error('account reload failed'));

    await ReactTestRenderer.act(async () => {
      tree = ReactTestRenderer.create(<App />);
    });
    await ReactTestRenderer.act(async () => {
      await drainMicrotasks();
    });

    expect(tree!.root.findAllByType(DashboardScreen)).toHaveLength(0);
    expect(tree!.root.findByType(LoginForm).props.notice).toContain('account reload failed');
  });

  test('failed account removal clears loading and shows the error', async () => {
    mockClientSuccess();
    const dashboard = await renderDashboard();
    logoutMock.mockRejectedValueOnce(new Error('remove failed'));

    await ReactTestRenderer.act(async () => {
      await dashboard.props.onRemoveAccount(accountIdOf(session));
    });

    expect(currentDashboard().props.error).toBe('remove failed');
    expect(currentDashboard().props.loading).toBe(false);
  });

  test('failed account switch clears loading and shows the error', async () => {
    mockClientSuccess();
    const dashboard = await renderDashboard();
    jest.mocked(setActiveAccount).mockRejectedValueOnce(new Error('switch failed'));

    await ReactTestRenderer.act(async () => {
      await dashboard.props.onSwitchAccount('other-account');
    });

    expect(currentDashboard().props.error).toBe('switch failed');
    expect(currentDashboard().props.loading).toBe(false);
  });

  test('clears the token total when the reset keeps the previous session on screen', async () => {
    mockClient(() => ({
      getStatus: jest.fn().mockResolvedValue({}),
      getSelf: jest.fn().mockResolvedValue(session.user),
      // 服务端说还有更多令牌：总数 250，页内 0 条。
      getTokensPage: jest
        .fn()
        .mockResolvedValue({ items: [], total: 250, page: 1, page_size: 100 }),
      getSelfLogStat: jest.fn().mockResolvedValue({}),
      getQuotaDates: jest.fn().mockResolvedValue(null),
      logout: logoutMock,
    }));
    const dashboard = await renderDashboard();
    expect(dashboard.props.tokensTotal).toBe(250);

    // 切账号失败：界面留在原账号上，但上一轮的总数不能继续挂着。
    jest.mocked(setActiveAccount).mockRejectedValueOnce(new Error('switch failed'));

    await ReactTestRenderer.act(async () => {
      await dashboard.props.onSwitchAccount('other-account');
    });

    expect(currentDashboard().props.tokensTotal).toBe(0);
    expect(currentDashboard().props.tokens).toEqual([]);
  });

  test('invalidates and resets before awaiting account switch storage', async () => {
    mockClient((signal) => ({
      getStatus: () => abortedPromise(signal),
      getSelf: jest.fn().mockResolvedValue(session.user),
      getTokensPage: jest.fn().mockResolvedValue(emptyTokenPage()),
      getSelfLogStat: jest.fn().mockResolvedValue({}),
      getQuotaDates: jest.fn().mockResolvedValue(null),
      logout: logoutMock,
    }));
    let resolveSwitch!: (value: StoredSession | null) => void;
    jest.mocked(setActiveAccount).mockReturnValueOnce(
      new Promise<StoredSession | null>((resolve) => {
        resolveSwitch = resolve;
      }),
    );
    const dashboard = await renderDashboard();
    expect(dashboard.props.loading).toBe(true);
    let action: Promise<void> | undefined;

    try {
      await ReactTestRenderer.act(async () => {
        action = dashboard.props.onSwitchAccount('other-account') as unknown as Promise<void>;
        await Promise.resolve();
      });

      expect(requestSignals[0].aborted).toBe(true);
      expect(currentDashboard().props.loading).toBe(false);
      expect(currentDashboard().props.user).toBeNull();
    } finally {
      resolveSwitch(session);
      await ReactTestRenderer.act(async () => {
        await action;
      });
    }
  });

  test('invalidates and resets before awaiting account removal storage', async () => {
    mockClient((signal) => ({
      getStatus: () => abortedPromise(signal),
      getSelf: jest.fn().mockResolvedValue(session.user),
      getTokensPage: jest.fn().mockResolvedValue(emptyTokenPage()),
      getSelfLogStat: jest.fn().mockResolvedValue({}),
      getQuotaDates: jest.fn().mockResolvedValue(null),
      logout: logoutMock,
    }));
    let resolveAccounts!: (value: StoredSession[]) => void;
    const dashboard = await renderDashboard();
    expect(dashboard.props.loading).toBe(true);
    jest.mocked(listAccounts).mockReturnValueOnce(
      new Promise<StoredSession[]>((resolve) => {
        resolveAccounts = resolve;
      }),
    );
    let action: Promise<void> | undefined;

    try {
      await ReactTestRenderer.act(async () => {
        action = dashboard.props.onRemoveAccount('other-account') as unknown as Promise<void>;
        await Promise.resolve();
      });

      expect(requestSignals[0].aborted).toBe(true);
      expect(currentDashboard().props.loading).toBe(false);
      expect(currentDashboard().props.user).toBeNull();
    } finally {
      resolveAccounts([]);
      await ReactTestRenderer.act(async () => {
        await action;
      });
      await drainMicrotasks();
    }
  });
});
