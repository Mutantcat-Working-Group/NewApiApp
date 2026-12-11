import React from 'react';
import ReactTestRenderer from 'react-test-renderer';
import App from '../App';
import DashboardScreen from '../src/components/DashboardScreen';
import {
  NewApiClient,
  SessionNetworkError,
  listAccounts,
  loadSession,
  loadSessionById,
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
    default: ({ error, loading }: { error: string; loading: boolean }) =>
      React.createElement(Text, null, `${loading ? 'loading' : 'idle'}:${error}`),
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
  };
});

const session: StoredSession = {
  baseUrl: 'https://relay.example',
  access_token: 'access-token',
  access_expires_at: 4_000_000_000,
  user: { id: 1, username: 'tester', display_name: 'Tester' } as StoredSession['user'],
};

function abortError(): Error {
  const error = new Error('The operation was aborted');
  error.name = 'AbortError';
  return error;
}

function mockClientFailure(error: Error): void {
  (NewApiClient as unknown as jest.Mock).mockImplementation(() => ({
    getStatus: jest.fn().mockRejectedValue(error),
    getSelf: jest.fn().mockResolvedValue(session.user),
    getTokens: jest.fn().mockResolvedValue([]),
    getSelfLogStat: jest.fn().mockResolvedValue({}),
    getQuotaDates: jest.fn().mockResolvedValue(null),
  }));
}

describe('App current request errors', () => {
  let tree: ReactTestRenderer.ReactTestRenderer | undefined;

  beforeEach(() => {
    jest.clearAllMocks();
    jest.mocked(loadSession).mockResolvedValue(session);
    jest.mocked(listAccounts).mockResolvedValue([session]);
    jest.mocked(loadSessionById).mockResolvedValue(session);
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
});
