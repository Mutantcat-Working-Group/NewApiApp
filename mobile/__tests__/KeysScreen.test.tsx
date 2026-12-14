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
 * 下拉刷新只回第 1 页、开关/删除改本地列表、同一代里同一页不重复发。
 * 网络在客户端边界上换掉，断言落在每个客户端方法的入参和调用次数上。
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
  const firstPage = Array.from({ length: 20 }, (_, index) =>
    token({ id: index + 1, name: `令牌${index + 1}` }),
  );
  mockTokensPage(
    page(firstPage, 21),
    page([token({ id: 21, name: '最后一个' })], 21),
  );
  const screen = render();
  await flush();

  expect(textsOf(screen)).toContain('加载更多');
  await press(screen, '加载更多');

  expect(client().getTokensPage).toHaveBeenCalledTimes(2);
  expect(client().getTokensPage).toHaveBeenLastCalledWith(2, 20);
  const texts = textsOf(screen);
  expect(texts).toContain('令牌1');
  expect(texts).toContain('最后一个');
  // 第 2 页不足一页 → 夹住 total，页脚消失。
  expect(texts).not.toContain('加载更多');
});

test('同一帧连点“加载更多”只发一次第 2 页请求', async () => {
  const firstPage = Array.from({ length: 20 }, (_, index) =>
    token({ id: index + 1, name: `令牌${index + 1}` }),
  );
  const secondPage = deferred<PageResult<TokenItem>>();
  mockTokensPage(page(firstPage, 60), secondPage.promise);
  const screen = render();
  await flush();

  const loadMore = screen.root.findByProps({ accessibilityLabel: '加载更多' });
  await ReactTestRenderer.act(async () => {
    // 加载态要等下一次提交才生效：同一帧里的第二下只能由在飞请求去重。
    loadMore.props.onPress();
    loadMore.props.onPress();
  });
  expect(client().getTokensPage).toHaveBeenCalledTimes(2);
  expect(client().getTokensPage).toHaveBeenLastCalledWith(2, 20);

  await ReactTestRenderer.act(async () => {
    secondPage.resolve(page([token({ id: 21, name: '第二页唯一' })], 60));
  });

  // 复用同一个在飞请求：同一页不会被追加两遍。
  expect(textsOf(screen).filter(text => text === '第二页唯一')).toHaveLength(1);
  expect(client().getTokensPage).toHaveBeenCalledTimes(2);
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

test('下拉刷新接管挂载中的第 1 页请求，同一帧重复下拉只发一次', async () => {
  const mountPending = deferred<PageResult<TokenItem>>();
  const refreshPending = deferred<PageResult<TokenItem>>();
  mockTokensPage(mountPending.promise, refreshPending.promise);
  const screen = render();
  // 挂载的请求还没回来时再拉两次第 1 页。
  await ReactTestRenderer.act(async () => {
    screen.root.findByType(RefreshControl).props.onRefresh();
    screen.root.findByType(RefreshControl).props.onRefresh();
  });
  // 下拉刷新开启新的一代：不复用挂载时的请求；但同一帧的第二下只算一次刷新。
  expect(client().getTokensPage).toHaveBeenCalledTimes(2);

  await ReactTestRenderer.act(async () => {
    refreshPending.resolve(page([token({ id: 1, name: '刷新结果' })]));
  });
  await ReactTestRenderer.act(async () => {
    mountPending.resolve(page([token({ id: 1, name: '挂载结果' })]));
  });
  expect(client().getTokensPage).toHaveBeenCalledTimes(2);
  const texts = textsOf(screen);
  expect(texts).toContain('刷新结果');
  expect(texts).not.toContain('挂载结果');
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

test('第 1 页刷新在飞时不接手翻页请求', async () => {
  const firstPage = Array.from({ length: 20 }, (_, index) =>
    token({ id: index + 1, name: `令牌${index + 1}` }),
  );
  mockTokensPage(page(firstPage, 40));
  const screen = render();
  await flush();

  const refreshPending = deferred<PageResult<TokenItem>>();
  apiMock.__config.getTokensPage = () => refreshPending.promise;
  await ReactTestRenderer.act(async () => {
    screen.root.findByType(RefreshControl).props.onRefresh();
  });
  expect(client().getTokensPage).toHaveBeenCalledTimes(2);

  // 刷新还没落地：页脚还在，但翻页要等第 1 页先回来。
  await press(screen, '加载更多');
  expect(client().getTokensPage).toHaveBeenCalledTimes(2);

  await ReactTestRenderer.act(async () => {
    refreshPending.resolve(page(firstPage, 40));
  });
  expect(textsOf(screen)).toContain('加载更多');
});

test('被刷新接管的翻页请求结束后不会把“加载更多”卡在加载态', async () => {
  const firstPage = Array.from({ length: 20 }, (_, index) =>
    token({ id: index + 1, name: `令牌${index + 1}` }),
  );
  const loadMorePending = deferred<PageResult<TokenItem>>();
  mockTokensPage(page(firstPage, 60), loadMorePending.promise, page(firstPage, 60));
  const screen = render();
  await flush();

  await press(screen, '加载更多');
  expect(screen.root.findAllByProps({ testID: 'load-more-spinner' }).length).toBeGreaterThan(0);

  await ReactTestRenderer.act(async () => {
    screen.root.findByType(RefreshControl).props.onRefresh();
  });
  expect(client().getTokensPage).toHaveBeenCalledTimes(3);

  // 旧翻页请求最后才失败：它的加载态必须收敛，页脚不能永远转圈。
  await ReactTestRenderer.act(async () => {
    loadMorePending.reject(new Error('Network request failed'));
  });

  expect(screen.root.findAllByProps({ testID: 'load-more-spinner' })).toHaveLength(
    0,
  );
  expect(
    screen.root.findAllByProps({ accessibilityLabel: '加载更多' }).length,
  ).toBeGreaterThan(0);
});

test('刷新替换列表后，迟到的翻页结果不再追加', async () => {
  const initial = Array.from({ length: 20 }, (_, index) =>
    token({ id: index + 1, name: `初始${index + 1}` }),
  );
  const refreshed = Array.from({ length: 20 }, (_, index) =>
    token({ id: index + 100, name: `刷新${index + 1}` }),
  );
  const loadMorePending = deferred<PageResult<TokenItem>>();
  mockTokensPage(
    page(initial, 60),
    loadMorePending.promise,
    page(refreshed, 60),
  );
  const screen = render();
  await flush();

  // 第 2 页还在飞的时候下拉刷新：刷新开启新的一代。
  await ReactTestRenderer.act(async () => {
    screen.root.findByProps({ accessibilityLabel: '加载更多' }).props.onPress();
  });
  await ReactTestRenderer.act(async () => {
    screen.root.findByType(RefreshControl).props.onRefresh();
  });

  expect(client().getTokensPage).toHaveBeenCalledTimes(3);
  expect(client().getTokensPage).toHaveBeenLastCalledWith(1, 20);

  await ReactTestRenderer.act(async () => {
    loadMorePending.resolve(page([token({ id: 999, name: '迟到第2页' })], 60));
  });

  const texts = textsOf(screen);
  expect(texts).toContain('刷新1');
  expect(texts).not.toContain('迟到第2页');
  // 刷新后列表从第 1 页重新开始：旧的翻页行不能留在里面。
  expect(texts).not.toContain('初始1');
});

test('写操作之后，先于写操作发出的刷新结果不会覆盖本地更新', async () => {
  mockTokensPage(page([token({ id: 5, name: 'A', status: 1 })], 1));
  const screen = render();
  await flush();

  const refreshPending = deferred<PageResult<TokenItem>>();
  apiMock.__config.getTokensPage = () => refreshPending.promise;
  await ReactTestRenderer.act(async () => {
    screen.root.findByType(RefreshControl).props.onRefresh();
  });
  expect(client().getTokensPage).toHaveBeenCalledTimes(2);

  // 刷新还没回来时停用：写操作推进 generation，本地状态已经翻转。
  await press(screen, '停用 A');
  expect(client().updateTokenStatus).toHaveBeenCalledWith(5, 2);
  expect(textsOf(screen)).toContain('禁用');

  // 旧的刷新结果带着 status=1 迟到：必须被丢弃，不能把界面改回启用。
  await ReactTestRenderer.act(async () => {
    refreshPending.resolve(page([token({ id: 5, name: 'A', status: 1 })], 1));
  });

  const texts = textsOf(screen);
  expect(texts).toContain('禁用');
  expect(texts).not.toContain('停用');
});

test('连点复制只发一次 getTokenKey，请求在飞时按钮禁用', async () => {
  mockTokensPage(page([token({ id: 3, name: 'A' })]));
  const keyPending = deferred<string>();
  apiMock.__config.getTokenKey = () => keyPending.promise;
  const screen = render();
  await flush();

  await ReactTestRenderer.act(async () => {
    const button = screen.root.findByProps({ accessibilityLabel: '复制 A' });
    button.props.onPress();
    button.props.onPress();
    button.props.onPress();
  });

  expect(client().getTokenKey).toHaveBeenCalledTimes(1);
  expect(client().getTokenKey).toHaveBeenCalledWith(3);
  expect(
    screen.root.findByProps({ accessibilityLabel: '复制 A' }).props
      .accessibilityState.disabled,
  ).toBe(true);

  await ReactTestRenderer.act(async () => {
    keyPending.resolve('sk-plain-key');
  });

  expect(Clipboard.setString).toHaveBeenCalledTimes(1);
  expect(Clipboard.setString).toHaveBeenCalledWith('sk-plain-key');
  expect(textsOf(screen)).toContain('已复制「A」的密钥');
  expect(
    screen.root.findByProps({ accessibilityLabel: '复制 A' }).props
      .accessibilityState.disabled,
  ).toBe(false);
});

test('第 1 页不足一页即末页：不显示“加载更多”，也不再发请求', async () => {
  // 服务端声称还有 50 条，但这一页没有装满：按末页处理，别把预算烧在空页上。
  mockTokensPage(page([token({ id: 1, name: 'A' })], 50));
  const screen = render();
  await flush();

  const texts = textsOf(screen);
  expect(texts).toContain('A');
  expect(texts).not.toContain('加载更多');
  expect(
    screen.root.findAllByProps({ accessibilityLabel: '加载更多' }),
  ).toHaveLength(0);
  expect(client().getTokensPage).toHaveBeenCalledTimes(1);
});

test('空页直接判定没有更多数据', async () => {
  mockTokensPage(page([], 30));
  const screen = render();
  await flush();

  const texts = textsOf(screen);
  expect(texts).toContain('还没有创建任何密钥');
  expect(texts).not.toContain('加载更多');
  expect(client().getTokensPage).toHaveBeenCalledTimes(1);
});

test('翻页返回短页后夹住 total，页脚消失且不再发请求', async () => {
  const firstPage = Array.from({ length: 20 }, (_, index) =>
    token({ id: index + 1, name: `令牌${index + 1}` }),
  );
  mockTokensPage(
    page(firstPage, 40),
    page([token({ id: 21, name: '第二十一' })], 40),
  );
  const screen = render();
  await flush();

  await press(screen, '加载更多');

  expect(client().getTokensPage).toHaveBeenCalledTimes(2);
  expect(textsOf(screen)).toContain('第二十一');
  expect(textsOf(screen)).not.toContain('加载更多');
  // 页脚没了就没有入口：总数被夹到实际行数。
  expect(
    screen.root.findAllByProps({ accessibilityLabel: '加载更多' }),
  ).toHaveLength(0);
  expect(textsOf(screen).join('\n')).toContain('共 21 个');
});

test('切账号后旧账号写操作的失败不再冒错误提示', async () => {
  mockTokensPage(page([token({ id: 5, name: 'A', status: 1 })], 1));
  const togglePending = deferred<void>();
  apiMock.__config.updateTokenStatus = () => togglePending.promise;
  const tree = render();
  await flush();

  await ReactTestRenderer.act(async () => {
    tree.root
      .findByProps({ accessibilityLabel: '停用 A' })
      .props.onPress();
  });
  expect(client().updateTokenStatus).toHaveBeenCalledTimes(1);

  const other: StoredSession = { ...session, baseUrl: 'https://other.example' };
  mockTokensPage(page([token({ id: 2, name: '新站点密钥' })], 1));
  await ReactTestRenderer.act(async () => {
    tree.update(<KeysScreen session={other} />);
  });
  await flush();

  await ReactTestRenderer.act(async () => {
    togglePending.reject(new Error('服务端返回 551'));
  });

  const texts = textsOf(tree);
  expect(texts).toContain('新站点密钥');
  expect(texts.join('\n')).not.toContain('切换状态失败');
  expect(texts.join('\n')).not.toContain('551');
  // 旧站点的失败不能把新站点的界面标成被拒或失败。
  expect(
    tree.root.findAllByProps({ testID: 'keys-forbidden' }),
  ).toHaveLength(0);
  expect(tree.root.findAllByProps({ testID: 'keys-error' })).toHaveLength(0);
});

test('切账号会清掉上一轮动作留下的禁用态，新账号可以继续操作', async () => {
  mockTokensPage(page([token({ id: 5, name: 'A', status: 1 })], 1));
  const oldToggle = deferred<void>();
  const newToggle = deferred<void>();
  apiMock.__config.updateTokenStatus = () => oldToggle.promise;
  const tree = render();
  await flush();

  await ReactTestRenderer.act(async () => {
    tree.root.findByProps({ accessibilityLabel: '停用 A' }).props.onPress();
  });
  expect(client().updateTokenStatus).toHaveBeenCalledTimes(1);
  // 旧账号的动作还在飞：写操作全体禁用。
  expect(
    tree.root.findByProps({ testID: 'keys-create' }).props.accessibilityState
      .disabled,
  ).toBe(true);
  expect(
    tree.root.findByProps({ accessibilityLabel: '停用 A' }).props
      .accessibilityState.disabled,
  ).toBe(true);

  const other: StoredSession = { ...session, baseUrl: 'https://other.example' };
  mockTokensPage(page([token({ id: 7, name: 'B', status: 1 })], 1));
  await ReactTestRenderer.act(async () => {
    tree.update(<KeysScreen session={other} />);
  });
  await flush();

  // 新账号的三个写入口都必须是可用的：旧动作的收尾不会再清这些状态。
  expect(
    tree.root.findByProps({ testID: 'keys-create' }).props.accessibilityState
      .disabled,
  ).toBe(false);
  expect(
    tree.root.findByProps({ accessibilityLabel: '停用 B' }).props
      .accessibilityState.disabled,
  ).toBe(false);
  expect(
    tree.root.findByProps({ accessibilityLabel: '删除 B' }).props
      .accessibilityState.disabled,
  ).toBe(false);

  // 闩也跟着复位：新账号的切换真的发得出去。
  apiMock.__config.updateTokenStatus = () => newToggle.promise;
  await ReactTestRenderer.act(async () => {
    tree.root.findByProps({ accessibilityLabel: '停用 B' }).props.onPress();
  });
  const newClient = apiMock.__clients[1];
  expect(newClient.updateTokenStatus).toHaveBeenCalledTimes(1);
  expect(newClient.updateTokenStatus).toHaveBeenCalledWith(7, 2);

  // 旧账号的请求最后才落地：它既不能解新账号的闩，也不能改新账号的界面。
  await ReactTestRenderer.act(async () => {
    oldToggle.resolve();
  });
  // 新账号的动作还在飞：旧请求的收尾不能替它放行第二次。
  await ReactTestRenderer.act(async () => {
    tree.root.findByProps({ accessibilityLabel: '停用 B' }).props.onPress();
  });
  expect(newClient.updateTokenStatus).toHaveBeenCalledTimes(1);

  await ReactTestRenderer.act(async () => {
    newToggle.resolve();
  });
  expect(
    tree.root.findByProps({ accessibilityLabel: '启用 B' }).props
      .accessibilityState.disabled,
  ).toBe(false);
  expect(textsOf(tree)).toContain('B');
});

test('同一帧连点停用只发一次状态更新，闩在收尾后复位', async () => {
  mockTokensPage(page([token({ id: 5, name: 'A', status: 1 })], 1));
  const togglePending = deferred<void>();
  apiMock.__config.updateTokenStatus = () => togglePending.promise;
  const screen = render();
  await flush();

  // 两次按压发生在同一帧：state 还没提交，只有同步闩能挡住第二次。
  await ReactTestRenderer.act(async () => {
    const button = screen.root.findByProps({ accessibilityLabel: '停用 A' });
    button.props.onPress();
    button.props.onPress();
  });

  expect(client().updateTokenStatus).toHaveBeenCalledTimes(1);
  expect(client().updateTokenStatus).toHaveBeenCalledWith(5, 2);

  await ReactTestRenderer.act(async () => {
    togglePending.resolve();
  });

  // 闩复位后还能再点一次：状态已经翻转成“启用”。
  apiMock.__config.updateTokenStatus = () => Promise.resolve(undefined);
  await press(screen, '启用 A');
  expect(client().updateTokenStatus).toHaveBeenCalledTimes(2);
  expect(client().updateTokenStatus).toHaveBeenLastCalledWith(5, 1);
});

test('删除动作同样只发一次请求', async () => {
  mockTokensPage(page([token({ id: 9, name: 'A' })], 1));
  const deletePending = deferred<void>();
  apiMock.__config.deleteToken = () => deletePending.promise;
  const screen = render();
  await flush();

  const alertSpy = jest
    .spyOn(Alert, 'alert')
    .mockImplementation(() => undefined);
  await press(screen, '删除 A');
  const buttons = alertSpy.mock.calls[0][2] as
    | Array<{ style?: string; onPress?: () => void }>
    | undefined;
  const confirm = buttons?.find(button => button.style === 'destructive');
  expect(confirm).toBeDefined();

  // 确认按两下（同一帧）：同步闩保证只有一次删除请求。
  await ReactTestRenderer.act(async () => {
    confirm?.onPress?.();
    confirm?.onPress?.();
  });
  expect(client().deleteToken).toHaveBeenCalledTimes(1);
  expect(client().deleteToken).toHaveBeenCalledWith(9);

  await ReactTestRenderer.act(async () => {
    deletePending.resolve();
  });
  expect(textsOf(screen)).not.toContain('A');
  alertSpy.mockRestore();
});

test('第 1 页缓存只留展示字段，明文 key 不落盘', async () => {
  mockTokensPage(
    page([token({ id: 4, name: 'A', key: 'sk-plaintext-secret-123456' })], 1),
  );
  render();
  await flush();

  const raw = storageMock.__store.get(
    cacheKey(accountIdOf(session), 'keys:page1'),
  );
  expect(raw).toBeTruthy();
  expect(raw).not.toContain('sk-plaintext-secret-123456');
  const cached = JSON.parse(raw as string) as { data: KeysCachePage };
  expect(cached.data.items[0].name).toBe('A');
  expect(cached.data.items[0].key).toBe('');
});

test('429 且既无数据也无缓存时，不声称“已保留当前数据”', async () => {
  mockTokensPage(Promise.reject(new RateLimitError(15_000)));
  const screen = render();
  await flush();

  const joined = textsOf(screen).join('\n');
  expect(joined).toContain('站点请求频率已到上限');
  expect(joined).toContain('暂时没有可显示的数据');
  expect(joined).not.toContain('已保留当前数据');
  expect(client().getTokensPage).toHaveBeenCalledTimes(1);
});

test('提示横幅用 alert/live-region 播报，两个“重试”按钮标签可区分', async () => {
  mockTokensPage(Promise.reject(new RateLimitError(9_000)));
  const screen = render();
  await flush();

  // 播报区是包住标题和原因的容器：读屏一次把“为什么降级”念完。
  const notice = screen.root.findByProps({ testID: 'keys-notice' });
  const live = screen.root.findByProps({ testID: 'keys-notice-live' });
  expect(live.props.accessibilityRole).toBe('alert');
  expect(live.props.accessibilityLiveRegion).toBe('polite');
  const liveText = live
    .findAllByType(Text)
    .map(node => [node.props.children].flat(Infinity).join(''))
    .join('\n');
  expect(liveText).toContain('已降级显示');
  expect(liveText).toContain('站点请求频率已到上限');
  expect(liveText).toContain('9 秒后重试');

  // 重试按钮留在播报区外：不会被当成一段朗读文本吞掉。
  expect(
    live.findAllByProps({ accessibilityLabel: '重试加载密钥列表' }),
  ).toHaveLength(0);
  expect(
    notice.findAllByProps({ accessibilityLabel: '重试加载密钥列表' }).length,
  ).toBeGreaterThan(0);
  expect(
    screen.root.findAllByProps({ accessibilityLabel: '重新加载密钥列表' })
      .length,
  ).toBeGreaterThan(0);
  // 不再有两个同名按钮让读屏无法区分。
  expect(screen.root.findAllByProps({ accessibilityLabel: '重试' })).toHaveLength(
    0,
  );
});

test('403 横幅的播报区包含原因文案，不只是标题', async () => {
  mockTokensPage(Promise.reject(new Error('403 Forbidden')));
  const screen = render();
  await flush();

  const live = screen.root.findByProps({ testID: 'keys-forbidden-live' });
  expect(live.props.accessibilityRole).toBe('alert');
  expect(live.props.accessibilityLiveRegion).toBe('polite');
  const liveText = live
    .findAllByType(Text)
    .map(node => [node.props.children].flat(Infinity).join(''))
    .join('\n');
  expect(liveText).toContain('站点拒绝访问');
  expect(liveText).toContain('当前账号没有密钥管理权限，写操作已禁用。');
});

test('复制结果横幅同样通过 alert 播报', async () => {
  mockTokensPage(page([token({ id: 3, name: 'A' })]));
  apiMock.__config.getTokenKey = () => Promise.resolve('sk-plain-key');
  const screen = render();
  await flush();

  await press(screen, '复制 A');

  const feedback = screen.root.findByProps({ testID: 'keys-feedback' });
  const alerting = feedback
    .findAllByType(Text)
    .filter(node => node.props.accessibilityRole === 'alert');
  expect(alerting).toHaveLength(1);
  expect(alerting[0].props.accessibilityLiveRegion).toBe('polite');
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

test('停用只发一次状态更新，就地翻转状态且不回拉第 1 页', async () => {
  mockTokensPage(page([token({ id: 5, name: 'A', status: 1 })], 1));
  const screen = render();
  await flush();

  await press(screen, '停用 A');

  expect(client().updateTokenStatus).toHaveBeenCalledTimes(1);
  expect(client().updateTokenStatus).toHaveBeenCalledWith(5, 2);
  // 服务端已确认：本地改状态，省掉一次第 1 页请求。
  expect(client().getTokensPage).toHaveBeenCalledTimes(1);
  const texts = textsOf(screen);
  expect(texts).toContain('禁用');
  expect(texts).not.toContain('停用');
});

test('删除确认后就地移除条目并减少总数，不回拉第 1 页', async () => {
  mockTokensPage(
    page([token({ id: 9, name: 'A' }), token({ id: 10, name: 'B' })], 2),
  );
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
  // 本地收敛列表：不为了删一条而重拉第 1 页。
  expect(client().getTokensPage).toHaveBeenCalledTimes(1);
  const texts = textsOf(screen);
  expect(texts).not.toContain('A');
  expect(texts).toContain('B');
  expect(texts.join('\n')).toContain('共 1 个');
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
