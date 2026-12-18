import React from 'react';
import { RefreshControl, Text } from 'react-native';
import ReactTestRenderer from 'react-test-renderer';
import UsageLogsScreen, {
  formatUseTime,
  logsCacheKey,
} from '../src/components/UsageLogsScreen';
import type { UsageLogsCachePage } from '../src/components/UsageLogsScreen';
import { PermissionError, RateLimitError, accountIdOf } from '../src/api';
import type { StoredSession } from '../src/api';
import { writeCache } from '../src/cache';
import { channelNamesCacheKey } from '../src/channel-names';
import type {
  Channel,
  LogItem,
  NewApiStatus,
  PageResult,
  SelfUser,
} from '../src/types';

/**
 * 这里守的是日志页的请求预算：挂载只拉第 1 页、搜索 500ms 防抖、
 * 条件变化中断上一代请求、翻页只加一页、刷新只回第 1 页、
 * 429 只读同账号同查询的缓存。断言落在客户端方法的入参和调用次数上。
 */

jest.mock('react-native-safe-area-context', () => ({
  SafeAreaProvider: ({ children }: { children: React.ReactNode }) => children,
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
  initialWindowMetrics: null,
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
    getUsageLogs: (..._args: unknown[]) =>
      Promise.resolve({ items: [], total: 0, page: 1, page_size: 20 }),
    getChannels: (..._args: unknown[]) =>
      Promise.resolve({ items: [], total: 0, page: 1, page_size: 100 }),
  };
  class FakeNewApiClient {
    readonly baseUrl: string;
    readonly accountId?: string;
    readonly signal?: AbortSignal;
    getUsageLogs = jest.fn((...args: unknown[]) =>
      config.getUsageLogs(...args),
    );
    getChannels = jest.fn((...args: unknown[]) =>
      config.getChannels(...args),
    );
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
  getUsageLogs: jest.Mock;
  getChannels: jest.Mock;
};

type ClientConfig = {
  getUsageLogs: (...args: unknown[]) => Promise<unknown>;
  getChannels: (...args: unknown[]) => Promise<unknown>;
};

const apiMock = jest.requireMock('../src/api') as unknown as {
  __clients: FakeClient[];
  __config: ClientConfig;
};
const storageMock = jest.requireMock(
  '@react-native-async-storage/async-storage',
) as unknown as { __store: Map<string, string> };

const status: NewApiStatus = {
  version: 'v1',
  system_name: 'Relay',
  logo: '',
  quota_per_unit: 500000,
  display_in_currency: true,
  quota_display_type: 'USD',
  custom_currency_symbol: '',
  custom_currency_exchange_rate: 1,
  usd_exchange_rate: 1,
  password_login_enabled: true,
  password_login_encryption_enabled: false,
  register_enabled: false,
  turnstile_check: false,
};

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

function logItem(overrides: Partial<LogItem> = {}): LogItem {
  return {
    id: 1,
    user_id: 7,
    created_at: 1_700_000_000,
    type: 2,
    token_name: '生产令牌',
    model_name: 'gpt-4o',
    quota: 500000,
    prompt_tokens: 10,
    completion_tokens: 5,
    use_time: 1.234,
    channel_name: '主渠道',
    ...overrides,
  };
}

function page(items: LogItem[], total = items.length): PageResult<LogItem> {
  return { items, total, page: 1, page_size: 20 };
}

function channel(overrides: Partial<Channel> = {}): Channel {
  return {
    id: 12,
    type: 1,
    status: 1,
    name: '生产',
    key: 'sk-channel-secret-123456',
    models: 'gpt-4o',
    group: 'default',
    balance: 0,
    used_quota: 0,
    response_time: 0,
    test_time: 0,
    created_time: 0,
    ...overrides,
  };
}

function channelPage(
  items: Channel[],
  total = items.length,
): PageResult<Channel> {
  return { items, total, page: 1, page_size: 100 };
}

function fullPage(prefix: string): LogItem[] {
  return Array.from({ length: 20 }, (_, index) =>
    logItem({ id: index + 1, model_name: `${prefix}${index + 1}` }),
  );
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

function mockUsageLogs(
  ...results: Array<Promise<unknown> | Error | unknown>
): jest.Mock {
  const mock = jest.fn();
  for (const result of results) {
    if (result instanceof Error) {
      mock.mockRejectedValueOnce(result);
    } else if (result instanceof Promise) {
      mock.mockReturnValueOnce(result);
    } else {
      mock.mockResolvedValueOnce(result);
    }
  }
  apiMock.__config.getUsageLogs = mock;
  return mock;
}

function mockChannelNames(
  ...results: Array<Promise<unknown> | Error | unknown>
): jest.Mock {
  const mock = jest.fn();
  for (const result of results) {
    if (result instanceof Error) {
      mock.mockRejectedValueOnce(result);
    } else if (result instanceof Promise) {
      mock.mockReturnValueOnce(result);
    } else {
      mock.mockResolvedValueOnce(result);
    }
  }
  apiMock.__config.getChannels = mock;
  return mock;
}

function render(
  screen = <UsageLogsScreen session={session} status={status} />,
) {
  let tree: ReactTestRenderer.ReactTestRenderer | undefined;
  ReactTestRenderer.act(() => {
    tree = ReactTestRenderer.create(screen);
  });
  return tree!;
}

async function flush(): Promise<void> {
  await ReactTestRenderer.act(async () => {});
}

/** 推进防抖计时器，并在同一轮 act 里把落地的 promise 冲干净。 */
async function advance(ms: number): Promise<void> {
  await ReactTestRenderer.act(async () => {
    jest.advanceTimersByTime(ms);
  });
}

function textsOf(tree: ReactTestRenderer.ReactTestRenderer): string[] {
  return tree.root
    .findAllByType(Text)
    .map(node => [node.props.children].flat(Infinity).join(''));
}

function joinedText(tree: ReactTestRenderer.ReactTestRenderer): string {
  return textsOf(tree).join('\n');
}

/** 只认宿主节点：testID 同时挂在复合组件上，按 host 找才唯一。 */
function hostWithTestID(
  tree: ReactTestRenderer.ReactTestRenderer,
  testID: string,
): ReactTestRenderer.ReactTestInstance {
  const nodes = tree.root.findAll(
    node => typeof node.type === 'string' && node.props.testID === testID,
  );
  expect(nodes).toHaveLength(1);
  return nodes[0];
}

/** 播报区里到底念了什么：只取该节点子树里的文本。 */
function regionText(node: ReactTestRenderer.ReactTestInstance): string {
  return node
    .findAllByType(Text)
    .map(text => [text.props.children].flat(Infinity).join(''))
    .join('\n');
}

function client(): FakeClient {
  return apiMock.__clients[apiMock.__clients.length - 1];
}

function mountClient(): FakeClient {
  return apiMock.__clients[0];
}

async function type(
  tree: ReactTestRenderer.ReactTestRenderer,
  testID: string,
  value: string,
): Promise<void> {
  await ReactTestRenderer.act(async () => {
    tree.root.findByProps({ testID }).props.onChangeText(value);
  });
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

async function refresh(
  tree: ReactTestRenderer.ReactTestRenderer,
): Promise<void> {
  await ReactTestRenderer.act(async () => {
    tree.root.findByType(RefreshControl).props.onRefresh();
  });
}

beforeEach(() => {
  jest.useFakeTimers();
  apiMock.__clients.length = 0;
  storageMock.__store.clear();
  apiMock.__config.getUsageLogs = jest.fn(() =>
    Promise.resolve(page([]) as never),
  );
  apiMock.__config.getChannels = jest.fn(() =>
    Promise.resolve({
      items: [],
      total: 0,
      page: 1,
      page_size: 100,
    } as never),
  );
});

afterEach(() => {
  jest.useRealTimers();
});

test('挂载只请求第 1 页，空筛选条件不带过滤参数', async () => {
  mockUsageLogs(page(fullPage('模型'), 60));
  render();
  await flush();

  expect(apiMock.__clients).toHaveLength(1);
  expect(mountClient().baseUrl).toBe('https://relay.example');
  expect(mountClient().accountId).toBe(accountIdOf(session));
  expect(mountClient().getUsageLogs).toHaveBeenCalledTimes(1);
  expect(mountClient().getUsageLogs).toHaveBeenCalledWith(1, 20, {
    model_name: undefined,
    token_name: undefined,
  });
});

test('空查询的防抖窗口结束也不会再补一次请求', async () => {
  mockUsageLogs(page([logItem()]));
  render();
  await flush();
  expect(mountClient().getUsageLogs).toHaveBeenCalledTimes(1);

  await advance(500);
  expect(mountClient().getUsageLogs).toHaveBeenCalledTimes(1);
});

test('输入后不立即请求，500ms 后只发一次并按新条件拉第 1 页', async () => {
  mockUsageLogs(
    page([logItem({ model_name: '初始' })]),
    page([logItem({ id: 2, model_name: '命中' })]),
  );
  const tree = render();
  await flush();
  expect(mountClient().getUsageLogs).toHaveBeenCalledTimes(1);

  await type(tree, 'logs-model-query', 'gpt');
  // 防抖没走完：一个字都不发。
  expect(mountClient().getUsageLogs).toHaveBeenCalledTimes(1);
  await advance(499);
  expect(mountClient().getUsageLogs).toHaveBeenCalledTimes(1);

  await advance(1);
  const searchClient = client();
  expect(searchClient.getUsageLogs).toHaveBeenCalledTimes(1);
  expect(searchClient.getUsageLogs).toHaveBeenCalledWith(1, 20, {
    model_name: 'gpt',
    token_name: undefined,
  });
  expect(joinedText(tree)).toContain('命中');
  expect(joinedText(tree)).not.toContain('初始');
});

test('快速输入会中断上一代搜索，迟到的结果不覆盖最新查询', async () => {
  const mountPending = deferred<PageResult<LogItem>>();
  const stalePending = deferred<PageResult<LogItem>>();
  const latestPending = deferred<PageResult<LogItem>>();
  mockUsageLogs(
    mountPending.promise,
    stalePending.promise,
    latestPending.promise,
  );
  const tree = render();
  await flush();

  await type(tree, 'logs-model-query', 'g');
  await advance(500);
  const staleClient = client();
  expect(staleClient.getUsageLogs).toHaveBeenCalledTimes(1);
  expect(staleClient.getUsageLogs).toHaveBeenLastCalledWith(1, 20, {
    model_name: 'g',
    token_name: undefined,
  });

  await type(tree, 'logs-model-query', 'gp');
  await advance(500);
  // 条件一变就中断上一代的请求。
  expect(staleClient.signal?.aborted).toBe(true);
  const latestClient = client();
  expect(latestClient).not.toBe(staleClient);
  expect(latestClient.getUsageLogs).toHaveBeenLastCalledWith(1, 20, {
    model_name: 'gp',
    token_name: undefined,
  });

  await ReactTestRenderer.act(async () => {
    latestPending.resolve(page([logItem({ id: 2, model_name: '最新结果' })]));
  });
  // 旧查询最后才回来：必须被丢弃。
  await ReactTestRenderer.act(async () => {
    stalePending.resolve(page([logItem({ id: 3, model_name: '过期结果' })]));
  });
  await ReactTestRenderer.act(async () => {
    mountPending.resolve(page([logItem({ id: 4, model_name: '挂载结果' })]));
  });

  const texts = joinedText(tree);
  expect(texts).toContain('最新结果');
  expect(texts).not.toContain('过期结果');
  expect(texts).not.toContain('挂载结果');
  expect(latestClient.getUsageLogs).toHaveBeenCalledTimes(1);
});

test('防抖后的查询与上一次相同时不重复请求', async () => {
  mockUsageLogs(
    page([logItem({ model_name: '第一次' })]),
    page([logItem({ id: 2, model_name: '第二次' })]),
  );
  const tree = render();
  await flush();

  await type(tree, 'logs-model-query', 'gpt');
  await advance(500);
  expect(client().getUsageLogs).toHaveBeenCalledTimes(1);

  // 只多了空格：trim 之后是同一组条件，不推进 generation。
  await type(tree, 'logs-model-query', 'gpt  ');
  await advance(500);
  expect(client().getUsageLogs).toHaveBeenCalledTimes(1);
  expect(apiMock.__clients).toHaveLength(2);

  // 令牌条件确实变了才允许再发一次。
  await type(tree, 'logs-token-query', '生产');
  await advance(500);
  expect(client().getUsageLogs).toHaveBeenCalledTimes(1);
  expect(client().getUsageLogs).toHaveBeenLastCalledWith(1, 20, {
    model_name: 'gpt',
    token_name: '生产',
  });
});

test('只有空格的条件按空查询处理：不发请求，也不带过滤参数', async () => {
  mockUsageLogs(page([logItem()]));
  const tree = render();
  await flush();
  expect(mountClient().getUsageLogs).toHaveBeenCalledTimes(1);

  await type(tree, 'logs-model-query', '   ');
  await advance(500);
  await type(tree, 'logs-token-query', '  ');
  await advance(500);

  // trim 之后还是空条件：不换 scope、不新建客户端、也不发请求。
  expect(apiMock.__clients).toHaveLength(1);
  expect(apiMock.__config.getUsageLogs).toHaveBeenCalledTimes(1);
  expect(apiMock.__config.getUsageLogs).toHaveBeenLastCalledWith(1, 20, {
    model_name: undefined,
    token_name: undefined,
  });
});

test('“加载更多”只请求第 2 页并追加到列表', async () => {
  mockUsageLogs(
    page(fullPage('模型'), 21),
    page([logItem({ id: 21, model_name: '最后一条' })], 21),
  );
  const tree = render();
  await flush();

  expect(joinedText(tree)).toContain('加载更多');
  await press(tree, '加载更多');

  expect(mountClient().getUsageLogs).toHaveBeenCalledTimes(2);
  expect(mountClient().getUsageLogs).toHaveBeenLastCalledWith(2, 20, {
    model_name: undefined,
    token_name: undefined,
  });
  const texts = textsOf(tree);
  expect(texts).toContain('模型1');
  expect(texts).toContain('最后一条');
  // 第 2 页不足一页 → 夹住 total，页脚消失。
  expect(texts).not.toContain('加载更多');
});

test('同一帧连点“加载更多”只发一次第 2 页请求', async () => {
  const secondPage = deferred<PageResult<LogItem>>();
  mockUsageLogs(page(fullPage('模型'), 60), secondPage.promise);
  const tree = render();
  await flush();

  const loadMore = tree.root.findByProps({ accessibilityLabel: '加载更多' });
  await ReactTestRenderer.act(async () => {
    // 加载态要等下一次提交才生效：同一帧里的第二下只能由在飞请求去重。
    loadMore.props.onPress();
    loadMore.props.onPress();
  });
  expect(mountClient().getUsageLogs).toHaveBeenCalledTimes(2);
  expect(mountClient().getUsageLogs).toHaveBeenLastCalledWith(2, 20, {
    model_name: undefined,
    token_name: undefined,
  });

  await ReactTestRenderer.act(async () => {
    secondPage.resolve(
      page([logItem({ id: 21, model_name: '第二页唯一' })], 60),
    );
  });

  // 复用同一个在飞请求：同一行不会被追加两遍。
  expect(textsOf(tree).filter(text => text === '第二页唯一')).toHaveLength(1);
  expect(mountClient().getUsageLogs).toHaveBeenCalledTimes(2);
});

test('下拉刷新只重拉第 1 页并替换列表', async () => {
  mockUsageLogs(
    page(fullPage('旧'), 40),
    page(
      Array.from({ length: 20 }, (_, index) =>
        logItem({ id: index + 21, model_name: `第二页${index + 1}` }),
      ),
      40,
    ),
    page([logItem({ id: 101, model_name: '刷新后' })], 1),
  );
  const tree = render();
  await flush();
  await press(tree, '加载更多');
  expect(mountClient().getUsageLogs).toHaveBeenCalledTimes(2);
  expect(joinedText(tree)).toContain('第二页1');

  // 第 2 页已经落地，再加一次刷新：只回第 1 页。
  await refresh(tree);
  expect(mountClient().getUsageLogs).toHaveBeenCalledTimes(3);
  expect(mountClient().getUsageLogs).toHaveBeenLastCalledWith(1, 20, {
    model_name: undefined,
    token_name: undefined,
  });
  const texts = textsOf(tree);
  expect(texts).toContain('刷新后');
  expect(texts).not.toContain('旧1');
});

test('首屏第 1 页还在飞时下拉刷新：复用同一请求，不重复花预算', async () => {
  const firstPage = deferred<PageResult<LogItem>>();
  const usageLogs = mockUsageLogs(
    firstPage.promise,
    page([logItem({ id: 99, model_name: '第二个请求' })]),
  );
  const tree = render();
  await flush();

  // 首屏那次请求还没落地：这次下拉刷新必须并进它，而不是再发一次。
  await refresh(tree);
  expect(usageLogs).toHaveBeenCalledTimes(1);
  expect(mountClient().getUsageLogs).toHaveBeenCalledTimes(1);
  expect(mountClient().getUsageLogs).toHaveBeenCalledWith(1, 20, {
    model_name: undefined,
    token_name: undefined,
  });
  // 没有为刷新新建客户端，也没有把首屏请求作废。
  expect(apiMock.__clients).toHaveLength(1);
  expect(mountClient().signal?.aborted).toBe(false);

  await ReactTestRenderer.act(async () => {
    firstPage.resolve(page([logItem({ id: 1, model_name: '首屏结果' })], 1));
  });

  const text = joinedText(tree);
  expect(text).toContain('首屏结果');
  expect(text).not.toContain('第二个请求');
  expect(usageLogs).toHaveBeenCalledTimes(1);
});

test('上一次刷新还在飞时再次下拉，也不会补发第 1 页请求', async () => {
  mockUsageLogs(page([logItem({ model_name: '首屏' })], 1));
  const tree = render();
  await flush();
  expect(mountClient().getUsageLogs).toHaveBeenCalledTimes(1);

  const refreshPending = deferred<PageResult<LogItem>>();
  const usageLogs = mockUsageLogs(
    refreshPending.promise,
    page([logItem({ id: 3, model_name: '第三次' })]),
  );
  await refresh(tree);
  expect(usageLogs).toHaveBeenCalledTimes(1);
  await refresh(tree);
  expect(usageLogs).toHaveBeenCalledTimes(1);
  expect(mountClient().getUsageLogs).toHaveBeenCalledTimes(2);

  await ReactTestRenderer.act(async () => {
    refreshPending.resolve(
      page([logItem({ id: 2, model_name: '刷新结果' })], 1),
    );
  });
  expect(joinedText(tree)).toContain('刷新结果');
  expect(usageLogs).toHaveBeenCalledTimes(1);
});

test('第 1 页不足一页即末页：不显示“加载更多”，也不再发请求', async () => {
  // 服务端声称还有 50 条，但这一页没装满：按末页处理。
  mockUsageLogs(page([logItem({ model_name: '唯一' })], 50));
  const tree = render();
  await flush();

  const texts = textsOf(tree);
  expect(texts).toContain('唯一');
  expect(texts).not.toContain('加载更多');
  expect(
    tree.root.findAllByProps({ accessibilityLabel: '加载更多' }),
  ).toHaveLength(0);
  expect(mountClient().getUsageLogs).toHaveBeenCalledTimes(1);
});

test('空页判定没有更多数据，空列表显示空状态', async () => {
  mockUsageLogs(page([], 30));
  const tree = render();
  await flush();

  expect(joinedText(tree)).toContain('还没有使用记录');
  expect(joinedText(tree)).not.toContain('加载更多');
  expect(mountClient().getUsageLogs).toHaveBeenCalledTimes(1);
});

test('翻页返回短页后夹住 total，页脚消失且不再发请求', async () => {
  mockUsageLogs(
    page(fullPage('模型'), 40),
    page([logItem({ id: 21, model_name: '第二十一' })], 40),
  );
  const tree = render();
  await flush();

  await press(tree, '加载更多');
  expect(mountClient().getUsageLogs).toHaveBeenCalledTimes(2);
  expect(joinedText(tree)).toContain('第二十一');
  expect(joinedText(tree)).not.toContain('加载更多');
  expect(joinedText(tree)).toContain('共 21 条');
  expect(
    tree.root.findAllByProps({ accessibilityLabel: '加载更多' }),
  ).toHaveLength(0);
});

test('只有成功的第一页写缓存，带 savedAt 且不含密钥字段', async () => {
  mockUsageLogs(page([logItem({ model_name: '缓存模型' })], 1));
  render();
  await flush();

  const raw = storageMock.__store.get(
    logsCacheKey(accountIdOf(session), { model: '', token: '' }),
  );
  expect(raw).toBeTruthy();
  const cached = JSON.parse(raw as string) as {
    savedAt: number;
    data: UsageLogsCachePage;
  };
  expect(cached.data.items[0].model_name).toBe('缓存模型');
  expect(typeof cached.savedAt).toBe('number');
  // 日志行本来就不含 token/key 明文。
  expect(raw).not.toContain('access_token');
  expect(raw).not.toContain('"key"');
});

test('429 只读取同账号同查询的缓存，并提示降级且不自动重试', async () => {
  await writeCache<UsageLogsCachePage>(
    logsCacheKey(accountIdOf(session), { model: 'gpt', token: '' }),
    { items: [logItem({ id: 99, model_name: '缓存命中' })], total: 1 },
  );
  mockUsageLogs(
    new RateLimitError(15_000),
    new RateLimitError(15_000),
    new RateLimitError(15_000),
  );
  const tree = render();
  await flush();

  // 空查询没有缓存：如实说没数据可显示。
  let text = joinedText(tree);
  expect(text).toContain('站点请求频率已到上限');
  expect(text).toContain('暂时没有可显示的数据');
  expect(text).not.toContain('已保留当前数据');
  expect(text).not.toContain('缓存命中');

  // 换成有缓存的查询：命中同一查询的缓存。
  await type(tree, 'logs-model-query', 'gpt');
  await advance(500);
  expect(client().getUsageLogs).toHaveBeenLastCalledWith(1, 20, {
    model_name: 'gpt',
    token_name: undefined,
  });
  text = joinedText(tree);
  expect(text).toContain('缓存命中');
  expect(text).toContain('站点请求频率已到上限');
  expect(text).toContain('15 秒后重试');
  expect(text).toMatch(/显示的是 .*缓存的数据/);

  // 另一个查询没有缓存：不能借用 gpt 的那份。
  await type(tree, 'logs-model-query', 'claude');
  await advance(500);
  text = joinedText(tree);
  expect(text).not.toContain('缓存命中');
  expect(text).toContain('暂时没有可显示的数据');

  // 没有任何自动重试：调用次数只跟查询次数一致。
  expect(apiMock.__config.getUsageLogs).toHaveBeenCalledTimes(3);
  await advance(60_000);
  expect(apiMock.__config.getUsageLogs).toHaveBeenCalledTimes(3);
});

test('网络错误保留当前数据并显示重试入口', async () => {
  mockUsageLogs(page([logItem({ model_name: '保留的数据' })]));
  const tree = render();
  await flush();

  mockUsageLogs(Promise.reject(new Error('Network request failed')));
  await refresh(tree);

  const text = joinedText(tree);
  expect(text).toContain('保留的数据');
  expect(text).toContain('Network request failed');
  expect(
    tree.root.findAllByProps({ accessibilityLabel: '重新加载日志' }).length,
  ).toBeGreaterThan(0);
});

test('降级提示：role/aria-live 齐全，原因在播报区内，重试按钮在外', async () => {
  mockUsageLogs(new RateLimitError(15_000));
  const tree = render();
  await flush();

  const region = hostWithTestID(tree, 'logs-notice-live');
  expect(region.props.accessibilityRole).toBe('alert');
  expect(region.props.accessibilityLiveRegion).toBe('polite');
  // 播报区必须带上“为什么降级”的原因，只念标题等于没说。
  expect(regionText(region)).toContain('站点请求频率已到上限');
  expect(regionText(region)).toContain('约 15 秒后重试');

  // 重试按钮是独立可聚焦控件：不能落进播报区，否则每次提示都把按钮念一遍。
  expect(
    region.findAllByProps({ accessibilityLabel: '重试加载日志' }),
  ).toHaveLength(0);
  const banner = hostWithTestID(tree, 'logs-notice');
  expect(
    banner.findAllByProps({ accessibilityLabel: '重试加载日志' }).length,
  ).toBeGreaterThan(0);
});

test('加载失败提示：role/aria-live 齐全，原因在播报区内，重试按钮在外', async () => {
  mockUsageLogs(page([logItem({ model_name: '保留的数据' })]));
  const tree = render();
  await flush();

  mockUsageLogs(Promise.reject(new Error('Network request failed')));
  await refresh(tree);

  const region = hostWithTestID(tree, 'logs-error-live');
  expect(region.props.accessibilityRole).toBe('alert');
  expect(region.props.accessibilityLiveRegion).toBe('polite');
  expect(regionText(region)).toContain('Network request failed');

  expect(
    region.findAllByProps({ accessibilityLabel: '重新加载日志' }),
  ).toHaveLength(0);
  const banner = hostWithTestID(tree, 'logs-error');
  expect(
    banner.findAllByProps({ accessibilityLabel: '重新加载日志' }).length,
  ).toBeGreaterThan(0);
});

test('账号切换中断旧账号请求，迟到的响应不再改界面', async () => {
  const first = deferred<PageResult<LogItem>>();
  const second = deferred<PageResult<LogItem>>();
  mockUsageLogs(first.promise, second.promise);
  const tree = render();
  await flush();

  const other: StoredSession = { ...session, baseUrl: 'https://other.example' };
  await ReactTestRenderer.act(async () => {
    tree.update(<UsageLogsScreen session={other} status={status} />);
  });

  expect(apiMock.__clients).toHaveLength(2);
  // 旧账号的客户端被中断，新账号重新拉第 1 页。
  expect(mountClient().signal?.aborted).toBe(true);
  expect(apiMock.__config.getUsageLogs).toHaveBeenCalledTimes(2);
  expect(apiMock.__config.getUsageLogs).toHaveBeenLastCalledWith(1, 20, {
    model_name: undefined,
    token_name: undefined,
  });

  await ReactTestRenderer.act(async () => {
    second.resolve(page([logItem({ id: 2, model_name: '新账号日志' })]));
  });
  await ReactTestRenderer.act(async () => {
    first.resolve(page([logItem({ id: 1, model_name: '旧账号日志' })]));
  });

  const text = joinedText(tree);
  expect(text).toContain('新账号日志');
  expect(text).not.toContain('旧账号日志');
});

test('换查询会中断旧查询的在途请求', async () => {
  const mountPending = deferred<PageResult<LogItem>>();
  const stalePending = deferred<PageResult<LogItem>>();
  mockUsageLogs(mountPending.promise, stalePending.promise, page([], 0));
  const tree = render();
  await flush();

  await type(tree, 'logs-model-query', 'gpt');
  await advance(500);
  const staleClient = client();
  expect(staleClient.getUsageLogs).toHaveBeenCalledTimes(1);

  await type(tree, 'logs-model-query', 'claude');
  await advance(500);
  expect(staleClient.signal?.aborted).toBe(true);

  await ReactTestRenderer.act(async () => {
    stalePending.resolve(
      page([logItem({ id: 2, model_name: '过期查询结果' })]),
    );
  });
  expect(joinedText(tree)).not.toContain('过期查询结果');
});

test('卸载时中断在途请求，迟到的结果不会触发状态更新', async () => {
  const pending = deferred<PageResult<LogItem>>();
  mockUsageLogs(pending.promise);
  const tree = render();
  await flush();

  expect(mountClient().signal?.aborted).toBe(false);
  await ReactTestRenderer.act(async () => {
    tree.unmount();
  });
  expect(mountClient().signal?.aborted).toBe(true);

  await ReactTestRenderer.act(async () => {
    pending.resolve(page([logItem({ model_name: '迟到' })]));
  });
});

test('日志卡片渲染时间、模型、令牌、渠道、token 合计、quota 与耗时', async () => {
  const item = logItem({
    id: 42,
    created_at: 1_700_000_000,
    model_name: 'gpt-4o-mini',
    token_name: '生产令牌',
    channel_name: '主渠道',
    prompt_tokens: 120,
    completion_tokens: 30,
    quota: 500000,
    use_time: 1.234,
  });
  mockUsageLogs(page([item]));
  const tree = render();
  await flush();

  const text = joinedText(tree);
  expect(text).toContain(
    new Date(1_700_000_000 * 1000).toLocaleString('zh-CN'),
  );
  expect(text).toContain('gpt-4o-mini');
  expect(text).toContain('生产令牌');
  expect(text).toContain('主渠道');
  expect(text).toContain('Tokens 120 + 30 = 150');
  // quota 按站点设置换算：500000 / quota_per_unit = $1。
  expect(text).toContain('$1');
  expect(text).toContain('1.23s');
  expect(
    tree.root.findAllByProps({ testID: 'log-card-42' }).length,
  ).toBeGreaterThan(0);
});

test('缺失字段回退到未知模型/未知令牌/短横线，零耗时不编造', async () => {
  mockUsageLogs(
    page([
      logItem({
        id: 7,
        model_name: '',
        token_name: '',
        channel_name: '',
        prompt_tokens: 0,
        completion_tokens: 0,
        use_time: 0,
        quota: 0,
      }),
    ]),
  );
  const tree = render();
  await flush();

  const text = joinedText(tree);
  expect(text).toContain('未知模型');
  expect(text).toContain('未知令牌');
  expect(text).toContain('渠道 -');
  expect(text).toContain('Tokens 0 + 0 = 0');
  expect(text).toContain('用时 0s');
});

test.each([
  {
    case: '优先显示日志里的非空渠道名并带上数字 ID',
    item: logItem({ channel: 12, channel_name: '主渠道' }),
    expected: '主渠道 (#12)',
  },
  {
    case: '渠道名为空时显示数字 ID',
    item: logItem({ channel: 12, channel_name: '' }),
    expected: '#12',
  },
  {
    case: '渠道名仅为空白时显示数字 ID',
    item: logItem({ channel: 12, channel_name: '   ' }),
    expected: '#12',
  },
  {
    case: '缺少渠道 ID 时只显示渠道名',
    item: logItem({ channel: undefined, channel_name: '主渠道' }),
    expected: '主渠道',
  },
  {
    case: '缺少渠道 ID 时显示短横线',
    item: logItem({ channel: undefined, channel_name: '' }),
    expected: '-',
  },
  {
    case: '渠道 ID 为零时显示短横线',
    item: logItem({ channel: 0, channel_name: '' }),
    expected: '-',
  },
])('$case', async ({ item, expected }) => {
  mockUsageLogs(page([item]));
  const tree = render();
  await flush();

  expect(joinedText(tree)).toContain(`渠道 ${expected}`);
  // 渠道展示只使用当前日志响应，不增加渠道列表请求或自动翻页。
  expect(mountClient().getUsageLogs).toHaveBeenCalledTimes(1);
  expect(apiMock.__config.getChannels).not.toHaveBeenCalled();
  expect(apiMock.__clients).toHaveLength(1);
});

test('管理员拉一次渠道名（第 1 页 100 条）并把数字 ID 映射成 name (#id)', async () => {
  mockUsageLogs(
    page([logItem({ id: 1, channel: 12, channel_name: '' })]),
  );
  const names = mockChannelNames(
    channelPage([channel({ id: 12, name: '生产' })]),
  );
  const tree = render(
    <UsageLogsScreen
      session={session}
      status={status}
      canManageChannels
    />,
  );
  await flush();

  expect(names).toHaveBeenCalledTimes(1);
  expect(names).toHaveBeenCalledWith(1, 100);
  expect(apiMock.__config.getUsageLogs).toHaveBeenCalledTimes(1);
  expect(apiMock.__config.getUsageLogs).toHaveBeenCalledWith(1, 20, {
    model_name: undefined,
    token_name: undefined,
  });
  const text = joinedText(tree);
  expect(text).toContain('生产 (#12)');
  expect(text).not.toContain('sk-channel-secret-123456');

  // 渠道名缓存只存 id/name 对，任何明文 key 都不落盘。
  const raw = storageMock.__store.get(channelNamesCacheKey(accountIdOf(session)));
  expect(raw).toBeTruthy();
  expect(raw).not.toContain('sk-channel-secret-123456');
  expect(raw).not.toContain('"key"');
  const cached = JSON.parse(raw as string) as {
    savedAt: number;
    data: unknown;
  };
  expect(cached.data).toEqual([{ id: 12, name: '生产' }]);
});

test('日志自带的 channel_name 优先于拉到的渠道名', async () => {
  mockUsageLogs(
    page([logItem({ id: 1, channel: 12, channel_name: '日志渠道' })]),
  );
  mockChannelNames(channelPage([channel({ id: 12, name: '渠道表名称' })]));
  const tree = render(
    <UsageLogsScreen
      session={session}
      status={status}
      canManageChannels
    />,
  );
  await flush();

  const text = joinedText(tree);
  expect(text).toContain('日志渠道 (#12)');
  expect(text).not.toContain('渠道表名称');
});

test('缓存里的渠道名先渲染，不等待唯一的网络刷新请求', async () => {
  await writeCache(channelNamesCacheKey(accountIdOf(session)), [
    { id: 12, name: '缓存渠道' },
  ]);
  mockUsageLogs(
    page([logItem({ id: 1, channel: 12, channel_name: '' })]),
  );
  const pending = deferred<PageResult<Channel>>();
  const names = mockChannelNames(pending.promise);
  const tree = render(
    <UsageLogsScreen
      session={session}
      status={status}
      canManageChannels
    />,
  );
  await flush();
  await flush();

  expect(names).toHaveBeenCalledTimes(1);
  expect(names).toHaveBeenCalledWith(1, 100);
  expect(joinedText(tree)).toContain('缓存渠道 (#12)');

  await ReactTestRenderer.act(async () => {
    pending.resolve(channelPage([channel({ id: 12, name: '新渠道' })]));
  });
  const text = joinedText(tree);
  expect(text).toContain('新渠道 (#12)');
  expect(text).not.toContain('缓存渠道 (#12)');

  const raw = storageMock.__store.get(channelNamesCacheKey(accountIdOf(session)));
  expect(raw).toContain('新渠道');
});

test('非管理员不发任何渠道名请求，日志只显示 #id', async () => {
  mockUsageLogs(
    page([logItem({ id: 1, channel: 12, channel_name: '' })]),
  );
  const names = mockChannelNames(
    channelPage([channel({ id: 12, name: '生产' })]),
  );
  const tree = render();

  await flush();

  const text = joinedText(tree);
  expect(text).toContain('渠道 #12');
  expect(text).not.toContain('生产 (#12)');
  expect(names).not.toHaveBeenCalled();
  expect(mountClient().getChannels).not.toHaveBeenCalled();
  expect(apiMock.__clients).toHaveLength(1);
});

test('管理员权限被收回后清空缓存的渠道名，日志回退到 #id 且不再请求渠道', async () => {
  mockUsageLogs(
    page([logItem({ id: 1, channel: 12, channel_name: '' })]),
  );
  const names = mockChannelNames(
    channelPage([channel({ id: 12, name: '生产' })]),
  );
  const tree = render(
    <UsageLogsScreen
      session={session}
      status={status}
      canManageChannels
    />,
  );
  await flush();

  expect(names).toHaveBeenCalledTimes(1);
  expect(joinedText(tree)).toContain('生产 (#12)');

  await ReactTestRenderer.act(async () => {
    tree.update(
      <UsageLogsScreen
        session={session}
        status={status}
        canManageChannels={false}
      />,
    );
  });

  const text = joinedText(tree);
  expect(text).not.toContain('生产 (#12)');
  expect(text).toContain('渠道 #12');
  expect(names).toHaveBeenCalledTimes(1);
  expect(apiMock.__config.getChannels).toHaveBeenCalledTimes(1);
});

test.each([
  ['普通错误', new Error('channel names unavailable')],
  ['429 限流', new RateLimitError(15_000)],
  ['403 无权限', new PermissionError(403, '需要管理员权限')],
])('渠道名请求失败（%s）被静默忽略，日志照常加载', async (_label, failure) => {
  mockUsageLogs(
    page([
      logItem({
        id: 1,
        model_name: '日志照常加载',
        channel: 12,
        channel_name: '',
      }),
    ]),
  );
  mockChannelNames(failure);
  const tree = render(
    <UsageLogsScreen
      session={session}
      status={status}
      canManageChannels
    />,
  );
  await flush();

  const text = joinedText(tree);
  expect(text).toContain('日志照常加载');
  expect(text).toContain('渠道 #12');
  expect(
    tree.root.findAllByProps({ testID: 'logs-error' }),
  ).toHaveLength(0);
  expect(
    tree.root.findAllByProps({ testID: 'logs-notice' }),
  ).toHaveLength(0);
  expect(
    tree.root.findAllByProps({ testID: 'logs-empty' }),
  ).toHaveLength(0);
});

test('管理员挂载只发一次渠道名请求，翻页、刷新和搜索都不重发', async () => {
  const firstPage = Array.from({ length: 20 }, (_, index) =>
    logItem({
      id: index + 1,
      model_name: `模型${index + 1}`,
      channel: 12,
      channel_name: '',
    }),
  );
  mockUsageLogs(
    page(firstPage, 40),
    page([logItem({ id: 21, model_name: '第二页', channel: 12, channel_name: '' })], 40),
    page([logItem({ id: 30, model_name: '刷新结果', channel: 12, channel_name: '' })], 1),
    page([logItem({ id: 31, model_name: '搜索结果', channel: 12, channel_name: '' })], 1),
  );
  const names = mockChannelNames(
    channelPage([channel({ id: 12, name: '生产' })]),
  );
  const tree = render(
    <UsageLogsScreen
      session={session}
      status={status}
      canManageChannels
    />,
  );
  await flush();

  expect(names).toHaveBeenCalledTimes(1);
  expect(names).toHaveBeenCalledWith(1, 100);
  expect(joinedText(tree)).toContain('生产 (#12)');

  await press(tree, '加载更多');
  expect(mountClient().getUsageLogs).toHaveBeenCalledTimes(2);
  expect(names).toHaveBeenCalledTimes(1);

  await refresh(tree);
  expect(mountClient().getUsageLogs).toHaveBeenCalledTimes(3);
  expect(names).toHaveBeenCalledTimes(1);
  expect(joinedText(tree)).toContain('刷新结果');
  expect(joinedText(tree)).toContain('生产 (#12)');

  await type(tree, 'logs-model-query', 'gpt');
  await advance(500);
  expect(apiMock.__config.getUsageLogs).toHaveBeenCalledTimes(4);
  expect(names).toHaveBeenCalledTimes(1);
  expect(joinedText(tree)).toContain('生产 (#12)');
});

test('管理员卸载/切换账号会中断旧作用域的渠道名请求', async () => {
  const oldNames = deferred<PageResult<Channel>>();
  const other: StoredSession = {
    ...session,
    baseUrl: 'https://other.example',
    user: { ...selfUser, id: 8 },
  };
  const newNames = deferred<PageResult<Channel>>();
  mockUsageLogs(
    page([logItem({ id: 1, channel: 12, channel_name: '' })]),
    page([logItem({ id: 2, channel: 12, channel_name: '' })]),
  );
  const names = mockChannelNames(oldNames.promise, newNames.promise);
  const tree = render(
    <UsageLogsScreen
      session={session}
      status={status}
      canManageChannels
    />,
  );
  await flush();

  const oldNamesClient = apiMock.__clients.find(
    entry => entry.getChannels.mock.calls.length > 0,
  );
  expect(oldNamesClient).toBeDefined();
  expect(oldNamesClient?.signal?.aborted).toBe(false);

  await ReactTestRenderer.act(async () => {
    tree.update(
      <UsageLogsScreen
        session={other}
        status={status}
        canManageChannels
      />,
    );
  });

  expect(oldNamesClient?.signal?.aborted).toBe(true);
  expect(names).toHaveBeenCalledTimes(2);

  await ReactTestRenderer.act(async () => {
    newNames.resolve(channelPage([channel({ id: 12, name: '新站渠道' })]));
  });
  await ReactTestRenderer.act(async () => {
    oldNames.resolve(channelPage([channel({ id: 12, name: '旧站渠道' })]));
  });

  const text = joinedText(tree);
  expect(text).toContain('新站渠道 (#12)');
  expect(text).not.toContain('旧站渠道');

  const newNamesClient = apiMock.__clients.find(
    entry =>
      entry.baseUrl === other.baseUrl && entry.getChannels.mock.calls.length > 0,
  );
  expect(newNamesClient?.signal?.aborted).toBe(false);
  await ReactTestRenderer.act(async () => {
    tree.unmount();
  });
  expect(newNamesClient?.signal?.aborted).toBe(true);
});

test('formatUseTime 保留两位小数并区分零/缺值', () => {
  expect(formatUseTime(1.234)).toBe('1.23s');
  expect(formatUseTime(12)).toBe('12.00s');
  expect(formatUseTime(0)).toBe('0s');
  expect(formatUseTime(undefined)).toBe('-');
  expect(formatUseTime(-1)).toBe('-');
  expect(formatUseTime(Number.NaN)).toBe('-');
});
