import React from 'react';
import { Text } from 'react-native';
import ReactTestRenderer from 'react-test-renderer';
import App from '../App';
import DashboardScreen from '../src/components/DashboardScreen';
import {
  NewApiClient,
  RateLimitError,
  accountIdOf,
  listAccounts,
  loadSession,
  loadSessionById,
  migrateLegacyAccountStore,
  setActiveAccount,
} from '../src/api';
import type { StoredSession } from '../src/api';
import { cacheKey, readCache, writeCache } from '../src/cache';
import type { TokenItem } from '../src/types';

/**
 * 看板快照的落盘契约：缓存是为了限流时还能看到上一次的数据，
 * 不值得为它把整串可复制的令牌 key 写在 AsyncStorage 明文里。
 * 展示状态保留 key，只有缓存副本被剥掉；降级读回时卡片显示 “-”。
 */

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
  ...jest.requireActual('../src/cache'),
  readCache: jest.fn(async () => null),
  writeCache: jest.fn(async () => undefined),
  clearCachePrefix: jest.fn(async () => undefined),
}));

jest.mock('../src/api', () => {
  const actual = jest.requireActual('../src/api');
  return {
    ...actual,
    NewApiClient: jest.fn(),
    loadSession: jest.fn(),
    listAccounts: jest.fn(),
    loadSessionById: jest.fn(),
    migrateLegacyAccountStore: jest.fn(),
    setActiveAccount: jest.fn(),
  };
});

const PLAINTEXT_KEY = 'sk-plaintext-secret-1234567890';

const session: StoredSession = {
  baseUrl: 'https://relay.example',
  access_token: 'access-token',
  access_expires_at: 4_000_000_000,
  user: {
    id: 1,
    username: 'tester',
    display_name: 'Tester',
  } as StoredSession['user'],
};

function token(overrides: Partial<TokenItem> = {}): TokenItem {
  return {
    id: 4,
    name: '生产密钥',
    key: PLAINTEXT_KEY,
    status: 1,
    created_time: 0,
    accessed_time: 0,
    expired_time: 0,
    remain_quota: 500000,
    unlimited_quota: false,
    model_limits_enabled: false,
    group: 'vip',
    ...overrides,
  };
}

/** 缓存的看板快照形状；测试只关心 tokens/tokensTotal 这一段。 */
type CachedSnapshot = {
  status: unknown;
  user: unknown;
  logStat: unknown;
  quotaDates: unknown;
  tokens: TokenItem[];
  tokensTotal?: number;
};

function cachedSnapshots(): CachedSnapshot[] {
  return jest
    .mocked(writeCache)
    .mock.calls.map(([, data]) => data as CachedSnapshot)
    .filter(
      data => Boolean(data) && Array.isArray((data as CachedSnapshot).tokens),
    );
}

function textsOf(tree: ReactTestRenderer.ReactTestRenderer): string[] {
  return tree.root
    .findAllByType(Text)
    .map(node => [node.props.children].flat(Infinity).join(''));
}

/** 看板只发一次 `getTokensPage(1, 100)`：这里按服务端分页响应伪造。 */
function tokenPage(tokens: TokenItem[], total = tokens.length) {
  return { items: tokens, total, page: 1, page_size: 100 };
}

function mockClient(tokens: TokenItem[], total = tokens.length): void {
  (NewApiClient as unknown as jest.Mock).mockImplementation(() => ({
    getStatus: jest.fn().mockResolvedValue({}),
    getSelf: jest.fn().mockResolvedValue(session.user),
    getTokensPage: jest.fn().mockResolvedValue(tokenPage(tokens, total)),
    getSelfLogStat: jest.fn().mockResolvedValue({}),
    getQuotaDates: jest.fn().mockResolvedValue(null),
    logout: jest.fn().mockResolvedValue(undefined),
  }));
}

function mockStalledClient(): void {
  const stall = () => new Promise<never>(() => undefined);
  (NewApiClient as unknown as jest.Mock).mockImplementation(() => ({
    getStatus: stall,
    getSelf: stall,
    getTokensPage: stall,
    getSelfLogStat: stall,
    getQuotaDates: stall,
    logout: jest.fn().mockResolvedValue(undefined),
  }));
}

/** 第一轮请求全部 429：看板只能靠缓存快照和降级提示撑住。 */
function mockRateLimitedClient(): jest.Mock {
  const limit = () => Promise.reject(new RateLimitError(9_000));
  const factory = jest.fn().mockImplementation(() => ({
    getStatus: limit,
    getSelf: limit,
    getTokensPage: limit,
    getSelfLogStat: limit,
    getQuotaDates: limit,
    logout: jest.fn().mockResolvedValue(undefined),
  }));
  (NewApiClient as unknown as jest.Mock).mockImplementation(factory);
  return factory;
}

describe('dashboard snapshot cache', () => {
  let tree: ReactTestRenderer.ReactTestRenderer | undefined;

  beforeEach(() => {
    jest.clearAllMocks();
    jest.mocked(writeCache).mockImplementation(async () => undefined);
    jest.mocked(readCache).mockResolvedValue(null);
    jest.mocked(loadSession).mockResolvedValue(session);
    jest.mocked(listAccounts).mockResolvedValue([session]);
    jest.mocked(loadSessionById).mockResolvedValue(session);
    jest.mocked(migrateLegacyAccountStore).mockResolvedValue({
      secureWriteFailed: false,
      cleanupPending: false,
    });
    jest.mocked(setActiveAccount).mockResolvedValue(session);
  });

  afterEach(() => {
    ReactTestRenderer.act(() => tree?.unmount());
    tree = undefined;
  });

  async function renderApp(): Promise<void> {
    await ReactTestRenderer.act(async () => {
      tree = ReactTestRenderer.create(<App />);
    });
    for (let index = 0; index < 20; index += 1) {
      await ReactTestRenderer.act(async () => {
        await Promise.resolve();
      });
    }
  }

  test('落盘前剥掉明文 key，界面上的展示数据仍然带着 key', async () => {
    mockClient([token()]);

    await renderApp();

    // 展示态照旧：卡片还要用它显示打码后的 key。
    const dashboard = tree!.root.findByType(DashboardScreen);
    expect(dashboard.props.tokens[0].key).toBe(PLAINTEXT_KEY);

    const snapshots = cachedSnapshots();
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0].tokens[0].name).toBe('生产密钥');
    expect(snapshots[0].tokens[0].key).toBe('');
    expect(JSON.stringify(snapshots[0])).not.toContain(PLAINTEXT_KEY);
    // 缓存仍然按账号隔离：换账号读不到别人的快照。
    expect(jest.mocked(writeCache).mock.calls[0][0]).toBe(
      cacheKey(accountIdOf(session), 'dashboard'),
    );
  });

  test('缓存写入服务端总数，界面卡片用的是总数而不是这一页的条数', async () => {
    // 服务端说还有更多：列表只有这 1 条，总数是 250。
    mockClient([token()], 250);

    await renderApp();

    const dashboard = tree!.root.findByType(DashboardScreen);
    expect(dashboard.props.tokens).toHaveLength(1);
    expect(dashboard.props.tokensTotal).toBe(250);

    const snapshots = cachedSnapshots();
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0].tokensTotal).toBe(250);

    // 提示“没显示全”，但不为剩余部分再发任何请求。
    expect(textsOf(tree!)).toContain('仅显示前 1 个令牌，共 250 个');
  });

  test('429 时保留缓存快照，不丢数据也不立即重发整批请求', async () => {
    jest.mocked(readCache).mockResolvedValue({
      savedAt: Date.now(),
      data: {
        status: null,
        user: null,
        logStat: null,
        quotaDates: null,
        tokens: [token()],
        tokensTotal: 250,
      },
    });
    const factory = mockRateLimitedClient();

    await renderApp();

    const dashboard = tree!.root.findByType(DashboardScreen);
    // 缓存铺底仍在：限流不该把界面清空，也不该把上一轮快照写回去。
    expect(dashboard.props.tokens).toHaveLength(1);
    expect(dashboard.props.tokens[0].name).toBe('生产密钥');
    expect(dashboard.props.tokens[0].key).toBe('');
    expect(dashboard.props.tokensTotal).toBe(250);
    expect(dashboard.props.error).toContain('站点请求频率已到上限');
    expect(dashboard.props.loading).toBe(false);
    expect(jest.mocked(writeCache)).not.toHaveBeenCalled();

    // 同一轮最多一批请求：重试排在服务器给的 Retry-After 之后，不是当场再来一轮。
    expect(factory).toHaveBeenCalledTimes(1);
  });

  test('降级读回旧缓存时也不回显明文 key，卡片显示 “-”', async () => {
    jest.mocked(readCache).mockResolvedValue({
      savedAt: Date.now(),
      data: {
        status: null,
        user: null,
        logStat: null,
        quotaDates: null,
        // 旧版本缓存里可能还留着明文 key。
        tokens: [token()],
      },
    });
    // 本轮请求一直不返回：界面只能靠缓存铺底。
    mockStalledClient();

    await renderApp();

    const dashboard = tree!.root.findByType(DashboardScreen);
    expect(dashboard.props.tokens).toHaveLength(1);
    expect(dashboard.props.tokens[0].name).toBe('生产密钥');
    expect(dashboard.props.tokens[0].key).toBe('');
    // 旧缓存没有 tokensTotal：退回已缓存的条数，不显示 0，也不假装还有更多。
    expect(dashboard.props.tokensTotal).toBe(1);
    expect(textsOf(tree!)).toContain('-');
  });
});
