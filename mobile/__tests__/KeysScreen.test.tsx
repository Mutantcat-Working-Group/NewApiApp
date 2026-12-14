import React from 'react';
import { Alert, RefreshControl, Text } from 'react-native';
import ReactTestRenderer from 'react-test-renderer';
import Clipboard from '@react-native-clipboard/clipboard';
import KeysScreen from '../src/components/KeysScreen';
import type { KeysCachePage } from '../src/components/KeysScreen';
import { RateLimitError, accountIdOf } from '../src/api';
import type { StoredSession } from '../src/api';
import { cacheKey, writeCache } from '../src/cache';
import type { PageResult, SelfUser, TokenItem } from '../src/types';

/**
 * 组件测试守住的是“请求预算”契约：挂载只拉第 1 页、翻页只加一页、
 * 刷新只回第 1 页、同一查询在飞行中不重复发。网络在客户端边界上换掉，
 * 断言落在每个客户端方法的入参和调用次数上。
 */

jest.mock('react-native-safe-area-context', () => ({
  SafeAreaProvider: ({ children }: { children: React.ReactNode }) => children,
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
  initialWindowMetrics: null,
}));

jest.mock('@react-native-clipboard/clipboard', () => ({
  __esModule: true,
  default: {
    setString: jest.fn(),
    getString: jest.fn(async () => ''),
  },
}));

jest.mock('@react-native-async-storage/async-storage', () => {
  const store = new Map<string, string>();
  return {
    __esModule: true,
    __store: store,
    default: {
      getItem: async (key: string) => store.get(key) ?? null,
      setItem: async (key: string, value: string) => {
        store.set(key, value);
      },
      removeItem: async (key: string) => {
        store.delete(key);
      },
      getAllKeys: async () => [...store.keys()],
    },
  };
});

jest.mock('../src/api', () => {
  const actual = jest.requireActual('../src/api');
  const clients: unknown[] = [];
  const config = {
    getTokensPage: (..._args: unknown[]) =>
      Promise.resolve({ items: [], total: 0, page: 1, page_size: 20 }),
    getTokenKey: (..._args: unknown[]) => Promise.resolve('sk-fetched'),
    updateTokenStatus: (..._args: unknown[]) => Promise.resolve(undefined),
    deleteToken: (..._args: unknown[]) => Promise.resolve(undefined),
    createToken: (..._args: unknown[]) => Promise.resolve(undefined),
  };
  class FakeNewApiClient {
    readonly baseUrl: string;
    readonly accountId?: string;
    readonly signal?: AbortSignal;
    getTokensPage = jest.fn((...args: unknown[]) =>
      config.getTokensPage(...args),
    );
    getTokenKey = jest.fn((...args: unknown[]) => config.getTokenKey(...args));
    updateTokenStatus = jest.fn((...args: unknown[]) =>
      config.updateTokenStatus(...args),
    );
    deleteToken = jest.fn((...args: unknown[]) => config.deleteToken(...args));
    createToken = jest.fn((...args: unknown[]) => config.createToken(...args));
    constructor(baseUrl: string, accountId?: string, signal?: AbortSignal) {
      this.baseUrl = baseUrl;
      this.accountId = accountId;
      this.signal = signal;
      clients.push(this);
    }
  }
  return {
    ...actual,
    NewApiClient: FakeNewApiClient,
    __clients: clients,
    __config: config,
  };
});

type FakeClient = {
  baseUrl: string;
  accountId?: string;
  signal?: AbortSignal;
  getTokensPage: jest.Mock;
  getTokenKey: jest.Mock;
  updateTokenStatus: jest.Mock;
  deleteToken: jest.Mock;
  createToken: jest.Mock;
};

type ClientConfig = {
  getTokensPage: (...args: unknown[]) => Promise<unknown>;
  getTokenKey: (...args: unknown[]) => Promise<unknown>;
  updateTokenStatus: (...args: unknown[]) => Promise<unknown>;
  deleteToken: (...args: unknown[]) => Promise<unknown>;
  createToken: (...args: unknown[]) => Promise<unknown>;
};

const apiMock = jest.requireMock('../src/api') as unknown as {
  __clients: FakeClient[];
  __config: ClientConfig & Record<string, unknown>;
};
const storageMock = jest.requireMock(
  '@react-native-async-storage/async-storage',
) as unknown as { __store: Map<string, string> };

const selfUser: SelfUser = {
  id: 7,
  username: 'alice',
  display_name: 'Alice',
  role: 1,
  status: 1,
  email: '',
  group: 'vip',
  quota: 0,
  used_quota: 0,
  request_count: 0,
};

const session: StoredSession = {
  baseUrl: 'https://relay.example',
  access_token: 'token',
  access_expires_at: Date.now() / 1000 + 3600,
  user: selfUser,
};

function token(overrides: Partial<TokenItem> = {}): TokenItem {
  return {
    id: 1,
    name: 'A',
    key: 'sk-abcdefghijklmnop',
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

function page(items: TokenItem[], total = items.length): PageResult<TokenItem> {
  return { items, total, page: 1, page_size: 20 };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function mockTokensPage(...results: Array<Promise<unknown> | unknown>): void {
  const mock = jest.fn();
  for (const result of results) {
    if (result instanceof Promise) {
      mock.mockReturnValueOnce(result);
    } else {
      mock.mockResolvedValueOnce(result);
    }
  }
  apiMock.__config.getTokensPage = mock;
}

function render(screen = <KeysScreen session={session} />) {
  let tree: ReactTestRenderer.ReactTestRenderer | undefined;
  ReactTestRenderer.act(() => {
    tree = ReactTestRenderer.create(screen);
  });
  return tree!;
}

async function flush(): Promise<void> {
  await ReactTestRenderer.act(async () => {});
}

function textsOf(tree: ReactTestRenderer.ReactTestRenderer): string[] {
  return tree.root
    .findAllByType(Text)
    .map(node => [node.props.children].flat(Infinity).join(''));
}

function client(): FakeClient {
  return apiMock.__clients[0];
}

async function press(
  tree: ReactTestRenderer.ReactTestRenderer,
  label: string,
): Promise<void> {
  const button = tree.root.findByProps({ accessibilityLabel: label });
  await ReactTestRenderer.act(async () => {
    button.props.onPress();
  });
}

async function pressTestId(
  tree: ReactTestRenderer.ReactTestRenderer,
  testID: string,
): Promise<void> {
  const button = tree.root.findByProps({ testID });
  await ReactTestRenderer.act(async () => {
    button.props.onPress();
  });
}

function defaultConfig(): ClientConfig {
  return {
    getTokensPage: () => Promise.resolve(page([])),
    getTokenKey: () => Promise.resolve('sk-fetched'),
    updateTokenStatus: () => Promise.resolve(undefined),
    deleteToken: () => Promise.resolve(undefined),
    createToken: () => Promise.resolve(undefined),
  };
}

beforeEach(() => {
  apiMock.__clients.length = 0;
  storageMock.__store.clear();
  Object.assign(apiMock.__config, defaultConfig());
  (Clipboard.setString as jest.Mock).mockClear();
});

test('挂载只请求第 1 页，页面满也不自动翻页', async () => {
  const items = Array.from({ length: 20 }, (_, index) =>
    token({ id: index + 1, name: `令牌${index + 1}` }),
  );
  mockTokensPage(page(items, 100));
  const screen = render();
  await flush();

  expect(apiMock.__clients).toHaveLength(1);
  expect(client().baseUrl).toBe('https://relay.example');
  expect(client().accountId).toBe(accountIdOf(session));
  expect(client().getTokensPage).toHaveBeenCalledTimes(1);
  expect(client().getTokensPage).toHaveBeenCalledWith(1, 20);
  // 总量 100 > 一页 20，但程序化补拉会烧掉预算：只留手动入口。
  expect(textsOf(screen)).toContain('加载更多');
});

test('“加载更多”只请求下一页并追加', async () => {
  mockTokensPage(
    page([token({ id: 1, name: 'A' })], 2),
    page([token({ id: 2, name: 'B' })], 2),
  );
  const screen = render();
  await flush();

  await press(screen, '加载更多');

  expect(client().getTokensPage).toHaveBeenCalledTimes(2);
  expect(client().getTokensPage).toHaveBeenLastCalledWith(2, 20);
  const texts = textsOf(screen);
  expect(texts).toContain('A');
  expect(texts).toContain('B');
  expect(texts).not.toContain('加载更多');
});

test('下拉刷新只重拉第 1 页并替换列表', async () => {
  mockTokensPage(
    page([token({ id: 1, name: '旧名称' })], 3),
    page([token({ id: 2, name: '新名称' })], 3),
  );
  const screen = render();
  await flush();

  const refreshControl = screen.root.findByType(RefreshControl);
  await ReactTestRenderer.act(async () => {
    refreshControl.props.onRefresh();
  });

  expect(client().getTokensPage).toHaveBeenCalledTimes(2);
  expect(client().getTokensPage).toHaveBeenLastCalledWith(1, 20);
  const texts = textsOf(screen);
  expect(texts).toContain('新名称');
  expect(texts).not.toContain('旧名称');
});

test('同一查询在飞行中去重，不重复发请求', async () => {
  const pending = deferred<PageResult<TokenItem>>();
  mockTokensPage(pending.promise);
  const screen = render();
  // 挂载的请求还没回来时再拉两次第 1 页。
  await ReactTestRenderer.act(async () => {
    screen.root.findByType(RefreshControl).props.onRefresh();
    screen.root.findByType(RefreshControl).props.onRefresh();
  });
  expect(client().getTokensPage).toHaveBeenCalledTimes(1);

  await ReactTestRenderer.act(async () => {
    pending.resolve(page([token({ id: 1, name: 'A' })]));
  });
  expect(client().getTokensPage).toHaveBeenCalledTimes(1);
  expect(textsOf(screen)).toContain('A');
});

test('切换账号后丢弃旧账号的迟到响应', async () => {
  const first = deferred<PageResult<TokenItem>>();
  const second = deferred<PageResult<TokenItem>>();
  mockTokensPage(first.promise, second.promise);
  const tree = render();

  const other: StoredSession = { ...session, baseUrl: 'https://other.example' };
  await ReactTestRenderer.act(async () => {
    tree.update(<KeysScreen session={other} />);
  });
  expect(apiMock.__clients).toHaveLength(2);
  expect(apiMock.__config.getTokensPage).toHaveBeenCalledTimes(2);
  expect(apiMock.__config.getTokensPage).toHaveBeenLastCalledWith(1, 20);

  // 新账号的响应先到，旧账号的最后才到：旧数据不能再改写当前界面。
  await ReactTestRenderer.act(async () => {
    second.resolve(page([token({ id: 2, name: '新站点密钥' })]));
  });
  await ReactTestRenderer.act(async () => {
    first.resolve(page([token({ id: 1, name: '旧站点密钥' })]));
  });

  const texts = textsOf(tree);
  expect(texts).toContain('新站点密钥');
  expect(texts).not.toContain('旧站点密钥');
});

test('复制成功把密钥写进剪贴板并提示', async () => {
  mockTokensPage(page([token({ id: 3, name: 'A' })]));
  apiMock.__config.getTokenKey = () => Promise.resolve('sk-plain-key');
  const screen = render();
  await flush();

  await press(screen, '复制 A');

  expect(client().getTokenKey).toHaveBeenCalledWith(3);
  expect(Clipboard.setString).toHaveBeenCalledWith('sk-plain-key');
  expect(textsOf(screen)).toContain('已复制「A」的密钥');
});

test('复制失败提示错误且不写剪贴板', async () => {
  mockTokensPage(page([token({ id: 3, name: 'A' })]));
  apiMock.__config.getTokenKey = () => Promise.reject(new Error('密钥不存在'));
  const screen = render();
  await flush();

  await press(screen, '复制 A');

  expect(Clipboard.setString).not.toHaveBeenCalled();
  expect(textsOf(screen)).toContain('复制失败：密钥不存在');
});

test('停用只发一次状态更新，然后只刷新第 1 页', async () => {
  mockTokensPage(
    page([token({ id: 5, name: 'A', status: 1 })]),
    page([token({ id: 5, name: 'A', status: 2 })]),
  );
  const screen = render();
  await flush();

  await press(screen, '停用 A');

  expect(client().updateTokenStatus).toHaveBeenCalledTimes(1);
  expect(client().updateTokenStatus).toHaveBeenCalledWith(5, 2);
  expect(client().getTokensPage).toHaveBeenCalledTimes(2);
  expect(client().getTokensPage).toHaveBeenLastCalledWith(1, 20);
  expect(textsOf(screen)).toContain('禁用');
});

test('删除先确认，确认后调用删除并刷新第 1 页', async () => {
  mockTokensPage(page([token({ id: 9, name: 'A' })]), page([], 0));
  const screen = render();
  await flush();

  const alertSpy = jest
    .spyOn(Alert, 'alert')
    .mockImplementation(() => undefined);
  await press(screen, '删除 A');

  expect(alertSpy).toHaveBeenCalledTimes(1);
  expect(client().deleteToken).not.toHaveBeenCalled();
  const buttons = alertSpy.mock.calls[0][2] as
    | Array<{ style?: string; onPress?: () => void }>
    | undefined;
  const confirm = buttons?.find(button => button.style === 'destructive');
  expect(confirm).toBeDefined();

  await ReactTestRenderer.act(async () => {
    confirm?.onPress?.();
  });

  expect(client().deleteToken).toHaveBeenCalledWith(9);
  expect(client().getTokensPage).toHaveBeenCalledTimes(2);
  expect(client().getTokensPage).toHaveBeenLastCalledWith(1, 20);
  alertSpy.mockRestore();
});

test('创建发送固定 payload，成功后只刷新第 1 页', async () => {
  mockTokensPage(page([]), page([token({ id: 11, name: '生产密钥' })], 1));
  const screen = render();
  await flush();

  await pressTestId(screen, 'keys-create');
  await ReactTestRenderer.act(async () => {
    screen.root
      .findByProps({ testID: 'key-form-name' })
      .props.onChangeText('生产密钥');
  });
  await pressTestId(screen, 'key-form-submit');

  expect(client().createToken).toHaveBeenCalledTimes(1);
  // group 默认取会话的用户分组。
  expect(client().createToken).toHaveBeenCalledWith({
    name: '生产密钥',
    expired_time: -1,
    remain_quota: 0,
    unlimited_quota: true,
    model_limits_enabled: false,
    group: 'vip',
    cross_group_retry: false,
  });
  expect(client().getTokensPage).toHaveBeenCalledTimes(2);
  expect(client().getTokensPage).toHaveBeenLastCalledWith(1, 20);
  expect(screen.root.findAllByProps({ testID: 'key-form-name' })).toHaveLength(
    0,
  );
  expect(textsOf(screen)).toContain('生产密钥');
});

test('创建失败保留弹窗并显示错误', async () => {
  mockTokensPage(page([]));
  apiMock.__config.createToken = () =>
    Promise.reject(new Error('密钥名称已存在'));
  const screen = render();
  await flush();

  await pressTestId(screen, 'keys-create');
  await ReactTestRenderer.act(async () => {
    screen.root
      .findByProps({ testID: 'key-form-name' })
      .props.onChangeText('重复');
  });
  await pressTestId(screen, 'key-form-submit');

  expect(
    screen.root.findAllByProps({ testID: 'key-form-name' }).length,
  ).toBeGreaterThan(0);
  expect(textsOf(screen)).toContain('密钥名称已存在');
  // 失败不刷新列表，省一次请求。
  expect(client().getTokensPage).toHaveBeenCalledTimes(1);
});

test('站点拒绝访问（403）时提示并禁用写操作', async () => {
  mockTokensPage(Promise.reject(new Error('403 Forbidden')));
  const screen = render();
  await flush();

  expect(textsOf(screen)).toContain('站点拒绝访问');
  expect(
    screen.root.findByProps({ testID: 'keys-create' }).props.accessibilityState
      .disabled,
  ).toBe(true);

  await pressTestId(screen, 'keys-create');
  expect(screen.root.findAllByProps({ testID: 'key-form-name' })).toHaveLength(
    0,
  );
});

test('429 时回退到第 1 页缓存，提示降级且不崩溃', async () => {
  await writeCache<KeysCachePage>(
    cacheKey(accountIdOf(session), 'keys:page1'),
    {
      items: [token({ id: 21, name: '缓存密钥' })],
      total: 1,
    },
  );

  mockTokensPage(Promise.reject(new RateLimitError(15_000)));
  const screen = render();
  await flush();

  const texts = textsOf(screen);
  expect(texts).toContain('缓存密钥');
  const joined = texts.join('\n');
  expect(joined).toContain('站点请求频率已到上限');
  expect(joined).toContain('15 秒后重试');
  // 限流不做自动重试，也不再补请求。
  expect(client().getTokensPage).toHaveBeenCalledTimes(1);
});

test('网络错误保留现有数据，只显示错误提示', async () => {
  mockTokensPage(page([token({ id: 1, name: 'A' })], 1));
  const screen = render();
  await flush();

  apiMock.__config.getTokensPage = () =>
    Promise.reject(new Error('Network request failed'));
  await ReactTestRenderer.act(async () => {
    screen.root.findByType(RefreshControl).props.onRefresh();
  });

  const texts = textsOf(screen);
  expect(texts).toContain('A');
  expect(texts).toContain('Network request failed');
});

test('空列表显示空状态和创建入口', async () => {
  mockTokensPage(page([], 0));
  const screen = render();
  await flush();

  const texts = textsOf(screen);
  expect(texts).toContain('还没有创建任何密钥');
  expect(
    screen.root.findAllByProps({ testID: 'keys-create' }).length,
  ).toBeGreaterThan(0);
});

test('成功加载第 1 页后写入第 1 页缓存', async () => {
  mockTokensPage(page([token({ id: 4, name: 'A' })], 1));
  render();
  await flush();

  const raw = storageMock.__store.get(
    cacheKey(accountIdOf(session), 'keys:page1'),
  );
  expect(raw).toBeTruthy();
  const cached = JSON.parse(raw as string) as {
    savedAt: number;
    data: KeysCachePage;
  };
  expect(cached.data.items[0].name).toBe('A');
  expect(typeof cached.savedAt).toBe('number');
});

test('卸载时中断客户端的所有在途请求', async () => {
  const pending = deferred<PageResult<TokenItem>>();
  mockTokensPage(pending.promise);
  const screen = render();
  await flush();

  expect(client().signal?.aborted).toBe(false);
  await ReactTestRenderer.act(async () => {
    screen.unmount();
  });
  expect(client().signal?.aborted).toBe(true);

  // 中断后迟到的结果不能再触发状态更新（会被忽略，不会抛错）。
  await ReactTestRenderer.act(async () => {
    pending.resolve(page([token({ id: 1, name: '迟到' })]));
  });
});
