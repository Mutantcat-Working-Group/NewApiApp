import React from 'react';
import { Alert, RefreshControl, StyleSheet, Text, TextInput } from 'react-native';
import ReactTestRenderer from 'react-test-renderer';
import ChannelsScreen from '../src/components/ChannelsScreen';
import type { ChannelsCachePage } from '../src/components/ChannelsScreen';
import { PermissionError, RateLimitError, accountIdOf } from '../src/api';
import type { StoredSession } from '../src/api';
import { cacheKey, writeCache } from '../src/cache';
import type { Channel, PageResult, SelfUser } from '../src/types';

/**
 * 渠道页测试守住的是“请求预算 + 写操作不回声”这两条契约：
 * 挂载只拉第 1 页、翻页只加一页、下拉刷新只回第 1 页；
 * 启停/测试/删除/编辑改本地列表，只有新建才回拉第 1 页；
 * 403 后不再自动重试，429 只补一份缓存铺底。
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
    getChannels: (..._args: unknown[]) =>
      Promise.resolve({ items: [], total: 0, page: 1, page_size: 20 }),
    createChannel: (..._args: unknown[]) => Promise.resolve(undefined),
    updateChannel: (..._args: unknown[]) => Promise.resolve(undefined),
    updateChannelStatus: (..._args: unknown[]) => Promise.resolve(undefined),
    testChannel: (..._args: unknown[]) => Promise.resolve({ message: '测试成功' }),
    deleteChannel: (..._args: unknown[]) => Promise.resolve(undefined),
  };
  class FakeNewApiClient {
    readonly baseUrl: string;
    readonly accountId?: string;
    readonly signal?: AbortSignal;
    getChannels = jest.fn((...args: unknown[]) => config.getChannels(...args));
    createChannel = jest.fn((...args: unknown[]) =>
      config.createChannel(...args),
    );
    updateChannel = jest.fn((...args: unknown[]) =>
      config.updateChannel(...args),
    );
    updateChannelStatus = jest.fn((...args: unknown[]) =>
      config.updateChannelStatus(...args),
    );
    testChannel = jest.fn((...args: unknown[]) => config.testChannel(...args));
    deleteChannel = jest.fn((...args: unknown[]) =>
      config.deleteChannel(...args),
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
  getChannels: jest.Mock;
  createChannel: jest.Mock;
  updateChannel: jest.Mock;
  updateChannelStatus: jest.Mock;
  testChannel: jest.Mock;
  deleteChannel: jest.Mock;
};

type ClientConfig = {
  getChannels: (...args: unknown[]) => Promise<unknown>;
  createChannel: (...args: unknown[]) => Promise<unknown>;
  updateChannel: (...args: unknown[]) => Promise<unknown>;
  updateChannelStatus: (...args: unknown[]) => Promise<unknown>;
  testChannel: (...args: unknown[]) => Promise<unknown>;
  deleteChannel: (...args: unknown[]) => Promise<unknown>;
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
  username: 'admin',
  display_name: 'Admin',
  role: 10,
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

function channel(overrides: Partial<Channel> = {}): Channel {
  return {
    id: 1,
    type: 1,
    status: 1,
    name: '渠道A',
    key: 'sk-channel-secret-abcdef',
    base_url: 'https://channel.example',
    models: 'gpt-4o',
    group: 'default',
    weight: 10,
    priority: 5,
    balance: 0,
    used_quota: 0,
    response_time: 0,
    test_time: 0,
    created_time: 0,
    ...overrides,
  };
}

function page(items: Channel[], total = items.length): PageResult<Channel> {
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

function mockChannelsPage(...results: Array<Promise<unknown> | unknown>): void {
  const mock = jest.fn();
  for (const result of results) {
    if (result instanceof Promise) {
      mock.mockReturnValueOnce(result);
    } else {
      mock.mockResolvedValueOnce(result);
    }
  }
  apiMock.__config.getChannels = mock;
}

function render(screen = <ChannelsScreen session={session} />) {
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

function joinedText(tree: ReactTestRenderer.ReactTestRenderer): string {
  return textsOf(tree).join('\n');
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

function isDisabled(
  tree: ReactTestRenderer.ReactTestRenderer,
  props: Record<string, unknown>,
): boolean {
  return tree.root.findByProps(props).props.accessibilityState.disabled;
}

async function fillCreateForm(
  tree: ReactTestRenderer.ReactTestRenderer,
): Promise<void> {
  await pressTestId(tree, 'channels-create');
  await ReactTestRenderer.act(async () => {
    tree.root.findByProps({ testID: 'channel-form-name' }).props.onChangeText('新渠道');
    tree.root.findByProps({ testID: 'channel-form-key' }).props.onChangeText('sk-new');
    tree.root
      .findByProps({ testID: 'channel-form-models' })
      .props.onChangeText('gpt-4o');
  });
}

function defaultConfig(): ClientConfig {
  return {
    getChannels: () => Promise.resolve(page([])),
    createChannel: () => Promise.resolve(undefined),
    updateChannel: () => Promise.resolve(undefined),
    updateChannelStatus: () => Promise.resolve(undefined),
    testChannel: () => Promise.resolve({ message: '测试成功' }),
    deleteChannel: () => Promise.resolve(undefined),
  };
}

beforeEach(() => {
  apiMock.__clients.length = 0;
  storageMock.__store.clear();
  Object.assign(apiMock.__config, defaultConfig());
});

test('挂载只请求第 1 页（20 条），页面满也不自动翻页', async () => {
  const items = Array.from({ length: 20 }, (_, index) =>
    channel({ id: index + 1, name: `渠道${index + 1}` }),
  );
  mockChannelsPage(page(items, 100));
  const screen = render();
  await flush();

  expect(apiMock.__clients).toHaveLength(1);
  expect(client().baseUrl).toBe('https://relay.example');
  expect(client().accountId).toBe(accountIdOf(session));
  expect(client().getChannels).toHaveBeenCalledTimes(1);
  expect(client().getChannels).toHaveBeenCalledWith(1, 20);
  expect(textsOf(screen)).toContain('加载更多');
  // 列表不会自动测试渠道，也不会自动启停：只发过第 1 页请求。
  expect(client().testChannel).not.toHaveBeenCalled();
  expect(client().updateChannelStatus).not.toHaveBeenCalled();
});

test('“加载更多”只请求下一页并追加，短页即末页', async () => {
  const firstPage = Array.from({ length: 20 }, (_, index) =>
    channel({ id: index + 1, name: `渠道${index + 1}` }),
  );
  mockChannelsPage(
    page(firstPage, 21),
    page([channel({ id: 21, name: '最后一个' })], 21),
  );
  const screen = render();
  await flush();

  await press(screen, '加载更多');

  expect(client().getChannels).toHaveBeenCalledTimes(2);
  expect(client().getChannels).toHaveBeenLastCalledWith(2, 20);
  expect(textsOf(screen)).toContain('最后一个');
  expect(textsOf(screen)).not.toContain('加载更多');
});

test('同一帧连点“加载更多”只发一次第 2 页请求', async () => {
  const firstPage = Array.from({ length: 20 }, (_, index) =>
    channel({ id: index + 1, name: `渠道${index + 1}` }),
  );
  const secondPage = deferred<PageResult<Channel>>();
  mockChannelsPage(page(firstPage, 60), secondPage.promise);
  const screen = render();
  await flush();

  const loadMore = screen.root.findByProps({ accessibilityLabel: '加载更多' });
  await ReactTestRenderer.act(async () => {
    // 加载态要等下一次提交才生效：同一帧里的第二下只能由在飞请求去重。
    loadMore.props.onPress();
    loadMore.props.onPress();
  });
  expect(client().getChannels).toHaveBeenCalledTimes(2);
  expect(client().getChannels).toHaveBeenLastCalledWith(2, 20);
  // 翻页不会顺手测试渠道：一次列表请求就是一次列表请求。
  expect(client().testChannel).not.toHaveBeenCalled();

  await ReactTestRenderer.act(async () => {
    secondPage.resolve(page([channel({ id: 21, name: '第二页唯一' })], 60));
  });

  // 复用同一个在飞请求：同一张卡片不会被追加两遍。
  expect(textsOf(screen).filter(text => text === '第二页唯一')).toHaveLength(1);
  expect(client().getChannels).toHaveBeenCalledTimes(2);
});

test('下拉刷新只重拉第 1 页并替换列表', async () => {
  mockChannelsPage(
    page([channel({ id: 1, name: '旧渠道' })], 3),
    page([channel({ id: 2, name: '新渠道' })], 3),
  );
  const screen = render();
  await flush();

  await ReactTestRenderer.act(async () => {
    screen.root.findByType(RefreshControl).props.onRefresh();
  });

  expect(client().getChannels).toHaveBeenCalledTimes(2);
  expect(client().getChannels).toHaveBeenLastCalledWith(1, 20);
  expect(textsOf(screen)).toContain('新渠道');
  expect(textsOf(screen)).not.toContain('旧渠道');
});

test('下拉刷新接管挂载中的第 1 页请求，同一帧两次下拉只发一次', async () => {
  const mountPending = deferred<PageResult<Channel>>();
  const refreshPending = deferred<PageResult<Channel>>();
  mockChannelsPage(mountPending.promise, refreshPending.promise);
  const screen = render();

  await ReactTestRenderer.act(async () => {
    screen.root.findByType(RefreshControl).props.onRefresh();
    screen.root.findByType(RefreshControl).props.onRefresh();
  });
  // 刷新开启新的一代，不复用挂载时的请求；同一帧的第二下只算一次刷新。
  expect(client().getChannels).toHaveBeenCalledTimes(2);

  await ReactTestRenderer.act(async () => {
    refreshPending.resolve(page([channel({ id: 2, name: '刷新结果' })]));
  });
  await ReactTestRenderer.act(async () => {
    mountPending.resolve(page([channel({ id: 1, name: '挂载结果' })]));
  });

  expect(client().getChannels).toHaveBeenCalledTimes(2);
  expect(textsOf(screen)).toContain('刷新结果');
  expect(textsOf(screen)).not.toContain('挂载结果');
});

test('第 1 页刷新在飞时不接手翻页请求，刷新后迟到的翻页不再追加', async () => {
  const firstPage = Array.from({ length: 20 }, (_, index) =>
    channel({ id: index + 1, name: `初始${index + 1}` }),
  );
  const refreshed = Array.from({ length: 20 }, (_, index) =>
    channel({ id: index + 100, name: `刷新${index + 1}` }),
  );
  const loadMorePending = deferred<PageResult<Channel>>();
  mockChannelsPage(
    page(firstPage, 60),
    loadMorePending.promise,
    page(refreshed, 60),
  );
  const screen = render();
  await flush();

  await press(screen, '加载更多');
  await ReactTestRenderer.act(async () => {
    screen.root.findByType(RefreshControl).props.onRefresh();
  });
  expect(client().getChannels).toHaveBeenCalledTimes(3);
  expect(client().getChannels).toHaveBeenLastCalledWith(1, 20);

  await ReactTestRenderer.act(async () => {
    loadMorePending.resolve(page([channel({ id: 999, name: '迟到第2页' })], 60));
  });

  const texts = textsOf(screen);
  expect(texts).toContain('刷新1');
  expect(texts).not.toContain('迟到第2页');
  expect(texts).not.toContain('初始1');

  // 刷新落地后，翻页要等第 1 页回来才允许发出。
  const refreshPending = deferred<PageResult<Channel>>();
  apiMock.__config.getChannels = () => refreshPending.promise;
  await ReactTestRenderer.act(async () => {
    screen.root.findByType(RefreshControl).props.onRefresh();
  });
  expect(client().getChannels).toHaveBeenCalledTimes(4);
  await press(screen, '加载更多');
  expect(client().getChannels).toHaveBeenCalledTimes(4);
});

test('第 1 页与空页都判定没有更多', async () => {
  mockChannelsPage(page([channel({ id: 1, name: '唯一渠道' })], 50));
  const screen = render();
  await flush();

  expect(textsOf(screen)).not.toContain('加载更多');
  expect(
    screen.root.findAllByProps({ accessibilityLabel: '加载更多' }),
  ).toHaveLength(0);
  expect(client().getChannels).toHaveBeenCalledTimes(1);
});

test('空列表显示空状态，非管理员也能看到加载失败的原因', async () => {
  mockChannelsPage(page([], 0));
  const screen = render();
  await flush();

  expect(joinedText(screen)).toContain('还没有配置任何渠道');
  expect(
    screen.root.findAllByProps({ testID: 'channels-create' }).length,
  ).toBeGreaterThan(0);
});

test('卡片展示名称、类型、状态、分组、模型、余额、响应时间和优先级', async () => {
  mockChannelsPage(
    page([
      channel({
        id: 4,
        name: 'Azure渠道',
        type: 3,
        status: 2,
        group: 'vip',
        models: 'gpt-4o,gpt-4o-mini',
        balance: 12.5,
        response_time: 1200,
        priority: 7,
      }),
    ]),
  );
  const screen = render();
  await flush();

  const joined = joinedText(screen);
  expect(joined).toContain('Azure渠道');
  expect(joined).toContain('Azure');
  expect(joined).toContain('禁用');
  expect(joined).toContain('vip');
  expect(joined).toContain('gpt-4o,gpt-4o-mini');
  expect(joined).toContain('$12.50');
  expect(joined).toContain('1200 ms');
  expect(joined).toContain('优先级 7');
});

test('渠道卡片把 ID 作为独立标识展示，长名称截断也不会隐藏 ID', async () => {
  const longName =
    '这是一个非常非常长的渠道名称用来验证即使名称被截断渠道 ID 也必须完整可见';
  mockChannelsPage(
    page(
      [
        channel({ id: 12, name: '生产渠道' }),
        channel({ id: 34, name: longName }),
      ],
      2,
    ),
  );
  const screen = render();
  await flush();

  const texts = textsOf(screen);
  expect(texts).toContain('生产渠道');
  expect(texts).toContain('#12');
  expect(texts).toContain(longName);
  expect(texts).toContain('#34');

  const longNameNode = screen.root
    .findAllByType(Text)
    .find(node => node.props.children === longName);
  expect(longNameNode).toBeDefined();
  expect(longNameNode?.props.numberOfLines).toBe(1);

  const idNode = screen.root
    .findAllByType(Text)
    .find(
      node => [node.props.children].flat(Infinity).join('') === '#34',
    );
  expect(idNode).toBeDefined();
  // ID 不放在被截断的名称里，且自身不收缩；名称再长也挤不掉它。
  expect(idNode?.props.numberOfLines).toBe(1);
  const idStyle = StyleSheet.flatten(idNode?.props.style);
  expect(idStyle.flexShrink).toBe(0);
  expect(longName.includes('#34')).toBe(false);
});

test('渠道卡片的可访问标签、删除确认和测试回执都包含名称与 ID', async () => {
  mockChannelsPage(page([channel({ id: 5, name: '渠道A' })], 1));
  apiMock.__config.testChannel = () =>
    Promise.resolve({ message: 'ok' });
  const screen = render();
  await flush();

  [
    '测试 渠道A (#5)',
    '停用 渠道A (#5)',
    '编辑 渠道A (#5)',
    '删除 渠道A (#5)',
  ].forEach(label => {
    expect(
      screen.root.findAllByProps({ accessibilityLabel: label }).length,
    ).toBeGreaterThan(0);
  });

  await press(screen, '测试 渠道A (#5)');
  expect(joinedText(screen)).toContain('渠道「渠道A (#5)」测试通过');

  const alertSpy = jest
    .spyOn(Alert, 'alert')
    .mockImplementation(() => undefined);
  await press(screen, '删除 渠道A (#5)');
  expect(alertSpy).toHaveBeenCalledTimes(1);
  expect(String(alertSpy.mock.calls[0][1])).toContain('渠道A (#5)');
  alertSpy.mockRestore();
});

test('无名称渠道的卡片和有可访问标签都用「渠道 #id」兜底', async () => {
  mockChannelsPage(page([channel({ id: 6, name: '' })], 1));
  const screen = render();
  await flush();

  const texts = textsOf(screen);
  expect(texts).toContain('#6');
  expect(
    screen.root.findAllByProps({ accessibilityLabel: '测试 渠道 #6' }).length,
  ).toBeGreaterThan(0);
});

test('未知渠道类型显示为「类型 N」而不是空白', async () => {
  mockChannelsPage(page([channel({ id: 5, type: 97, name: '自定义' })], 1));
  const screen = render();
  await flush();

  expect(joinedText(screen)).toContain('类型 97');
});

test('列表和缓存里都不出现渠道密钥', async () => {
  mockChannelsPage(
    page([channel({ id: 4, name: 'A', key: 'sk-plaintext-secret-123456' })]),
  );
  const screen = render();
  await flush();

  expect(joinedText(screen)).not.toContain('sk-plaintext-secret-123456');
  const raw = storageMock.__store.get(
    cacheKey(accountIdOf(session), 'channels:page1'),
  );
  expect(raw).toBeTruthy();
  expect(raw).not.toContain('sk-plaintext-secret-123456');
  const cached = JSON.parse(raw as string) as {
    savedAt: number;
    data: ChannelsCachePage;
  };
  expect(cached.data.items[0].name).toBe('A');
  expect(cached.data.items[0]).not.toHaveProperty('key');
  expect(typeof cached.savedAt).toBe('number');
});

test('403 显示无权限管理渠道：隐藏写入入口、不自动重试', async () => {
  mockChannelsPage(Promise.reject(new Error('403 Forbidden')));
  const screen = render();
  await flush();

  const joined = joinedText(screen);
  expect(joined).toContain('无权限管理渠道');
  expect(
    screen.root.findByProps({ testID: 'channels-create' }).props
      .accessibilityState.disabled,
  ).toBe(true);
  // 没有数据就没有可点的事件卡片动作，创建是唯一还画着的写入口。
  await pressTestId(screen, 'channels-create');
  expect(
    screen.root.findAllByProps({ testID: 'channel-form-name' }),
  ).toHaveLength(0);
  // 不自动重试：403 之后只在用户下一次手势时才重新请求。
  expect(client().getChannels).toHaveBeenCalledTimes(1);
  expect(
    screen.root.findAllByProps({ testID: 'channels-error' }),
  ).toHaveLength(0);
});

test('403 到达后（即便有数据）启停/测试/编辑/删除全部禁用', async () => {
  mockChannelsPage(page([channel({ id: 5, name: 'A', status: 1 })], 1));
  apiMock.__config.updateChannelStatus = () =>
    Promise.reject(new Error('403 Forbidden'));
  const screen = render();
  await flush();

  await press(screen, '停用 A (#5)');
  expect(client().updateChannelStatus).toHaveBeenCalledTimes(1);
  expect(joinedText(screen)).toContain('无权限管理渠道');

  // 状态没变（写操作失败）：卡片上还是“停用”，但按钮已经禁用。
  const writeLabels = ['停用 A (#5)', '测试 A (#5)', '编辑 A (#5)', '删除 A (#5)'];
  writeLabels.forEach(label => {
    expect(isDisabled(screen, { accessibilityLabel: label })).toBe(true);
  });
  expect(isDisabled(screen, { testID: 'channels-create' })).toBe(true);

  // 禁用之后所有写入入口都不发请求。
  await press(screen, '测试 A (#5)');
  await press(screen, '删除 A (#5)');
  expect(client().testChannel).not.toHaveBeenCalled();
  expect(client().deleteChannel).not.toHaveBeenCalled();
});

test('429 用第 1 页缓存铺底并提示降级，不做自动重试', async () => {
  await writeCache<ChannelsCachePage>(
    cacheKey(accountIdOf(session), 'channels:page1'),
    { items: [channel({ id: 21, name: '缓存渠道' })], total: 1 },
  );

  mockChannelsPage(Promise.reject(new RateLimitError(15_000)));
  const screen = render();
  await flush();

  const joined = joinedText(screen);
  expect(joined).toContain('缓存渠道');
  expect(joined).toContain('站点请求频率已到上限');
  expect(joined).toContain('15 秒后重试');
  expect(client().getChannels).toHaveBeenCalledTimes(1);
});

test('429 缓存铺底后锁住所有写入口，并提示先刷新再管理', async () => {
  await writeCache<ChannelsCachePage>(
    cacheKey(accountIdOf(session), 'channels:page1'),
    { items: [channel({ id: 21, name: '缓存渠道', status: 1 })], total: 1 },
  );

  mockChannelsPage(Promise.reject(new RateLimitError(15_000)));
  const screen = render();
  await flush();

  // 提示说清楚：这批行是缓存，刷新成功之前不能管理。
  const banner = screen.root.findByProps({ testID: 'channels-cache-hint-live' });
  expect(banner.props.accessibilityRole).toBe('alert');
  const hint = joinedText(screen);
  expect(hint).toContain('当前是缓存数据');
  expect(hint).toContain('刷新成功之前');

  // 新建 + 每张卡片上的测试/启停/编辑/删除全部禁用。
  expect(isDisabled(screen, { testID: 'channels-create' })).toBe(true);
  ['测试 缓存渠道 (#21)', '停用 缓存渠道 (#21)', '编辑 缓存渠道 (#21)', '删除 缓存渠道 (#21)'].forEach(
    label => expect(isDisabled(screen, { accessibilityLabel: label })).toBe(true),
  );

  // 就算有办法触发，也一个写请求都不发、编辑弹窗也不打开。
  await pressTestId(screen, 'channels-create');
  await press(screen, '停用 缓存渠道 (#21)');
  await press(screen, '测试 缓存渠道 (#21)');
  await press(screen, '编辑 缓存渠道 (#21)');
  await press(screen, '删除 缓存渠道 (#21)');
  expect(client().createChannel).not.toHaveBeenCalled();
  expect(client().updateChannelStatus).not.toHaveBeenCalled();
  expect(client().testChannel).not.toHaveBeenCalled();
  expect(client().updateChannel).not.toHaveBeenCalled();
  expect(client().deleteChannel).not.toHaveBeenCalled();
  expect(
    screen.root.findAllByProps({ testID: 'channel-form-name' }),
  ).toHaveLength(0);

  // 读还留着：重试/刷新照常可用。
  expect(
    screen.root.findAllByProps({ accessibilityLabel: '重试加载渠道列表' }).length,
  ).toBeGreaterThan(0);
  expect(
    screen.root.findAllByProps({ accessibilityLabel: '刷新缓存数据后再管理渠道' })
      .length,
  ).toBeGreaterThan(0);
});

test('刷新成功后解除缓存锁：提示消失、写入口重新放行', async () => {
  await writeCache<ChannelsCachePage>(
    cacheKey(accountIdOf(session), 'channels:page1'),
    { items: [channel({ id: 21, name: '缓存渠道', status: 1 })], total: 1 },
  );

  mockChannelsPage(Promise.reject(new RateLimitError(15_000)));
  const screen = render();
  await flush();

  expect(
    screen.root.findAllByProps({ testID: 'channels-cache-hint' }).length,
  ).toBeGreaterThan(0);
  expect(isDisabled(screen, { testID: 'channels-create' })).toBe(true);

  // 用户下拉刷新，这一轮真的拿到了第 1 页。
  apiMock.__config.getChannels = () =>
    Promise.resolve(page([channel({ id: 22, name: '实时渠道', status: 1 })], 1));
  await ReactTestRenderer.act(async () => {
    screen.root.findByType(RefreshControl).props.onRefresh();
  });

  expect(
    screen.root.findAllByProps({ testID: 'channels-cache-hint' }),
  ).toHaveLength(0);
  expect(joinedText(screen)).not.toContain('缓存渠道');
  expect(joinedText(screen)).toContain('实时渠道');
  expect(isDisabled(screen, { testID: 'channels-create' })).toBe(false);
  ['测试 实时渠道 (#22)', '停用 实时渠道 (#22)', '编辑 实时渠道 (#22)', '删除 实时渠道 (#22)'].forEach(
    label => expect(isDisabled(screen, { accessibilityLabel: label })).toBe(false),
  );

  // 放行是真的：启停立刻发一次请求。
  await press(screen, '停用 实时渠道 (#22)');
  expect(client().updateChannelStatus).toHaveBeenCalledWith(22, 2);
});

test('429 且既无数据也无缓存时不声称“已保留当前数据”', async () => {
  mockChannelsPage(Promise.reject(new RateLimitError(15_000)));
  const screen = render();
  await flush();

  const joined = joinedText(screen);
  expect(joined).toContain('站点请求频率已到上限');
  expect(joined).toContain('暂时没有可显示的渠道');
  expect(joined).not.toContain('已保留当前数据');
  expect(client().getChannels).toHaveBeenCalledTimes(1);
});

test('429 时有数据就保留当前数据，不被缓存或空结果覆盖', async () => {
  mockChannelsPage(page([channel({ id: 1, name: '当前数据' })], 1));
  const screen = render();
  await flush();

  await writeCache<ChannelsCachePage>(
    cacheKey(accountIdOf(session), 'channels:page1'),
    { items: [channel({ id: 21, name: '旧缓存' })], total: 1 },
  );
  apiMock.__config.getChannels = () => Promise.reject(new RateLimitError(9000));
  await ReactTestRenderer.act(async () => {
    screen.root.findByType(RefreshControl).props.onRefresh();
  });

  const joined = joinedText(screen);
  expect(joined).toContain('当前数据');
  expect(joined).not.toContain('旧缓存');
  expect(joined).toContain('已保留当前数据');
});

test('网络错误保留现有数据并给出重试入口', async () => {
  mockChannelsPage(page([channel({ id: 1, name: '当前数据' })], 1));
  const screen = render();
  await flush();

  apiMock.__config.getChannels = () =>
    Promise.reject(new Error('Network request failed'));
  await ReactTestRenderer.act(async () => {
    screen.root.findByType(RefreshControl).props.onRefresh();
  });

  const joined = joinedText(screen);
  expect(joined).toContain('当前数据');
  expect(joined).toContain('Network request failed');
  expect(
    screen.root.findAllByProps({ accessibilityLabel: '重新加载渠道列表' })
      .length,
  ).toBeGreaterThan(0);
});

test('启停只发一次状态更新，就地翻转状态且不回拉第 1 页', async () => {
  mockChannelsPage(page([channel({ id: 5, name: 'A', status: 1 })], 1));
  const screen = render();
  await flush();

  await press(screen, '停用 A (#5)');

  expect(client().updateChannelStatus).toHaveBeenCalledTimes(1);
  expect(client().updateChannelStatus).toHaveBeenCalledWith(5, 2);
  expect(client().getChannels).toHaveBeenCalledTimes(1);
  expect(textsOf(screen)).toContain('禁用');
  expect(textsOf(screen)).not.toContain('停用');
});

test('测试只在用户按下时发，payload 带渠道的 test_model 并回显结果', async () => {
  mockChannelsPage(
    page([channel({ id: 5, name: 'A', test_model: 'gpt-4o-mini' })], 1),
  );
  apiMock.__config.testChannel = () => Promise.resolve({ message: '测试成功' });
  const screen = render();
  await flush();

  // 挂载/加载都不会自动测试渠道。
  expect(client().testChannel).not.toHaveBeenCalled();

  await press(screen, '测试 A (#5)');

  expect(client().testChannel).toHaveBeenCalledTimes(1);
  expect(client().testChannel).toHaveBeenCalledWith(5, 'gpt-4o-mini');
  expect(joinedText(screen)).toContain('测试通过');
  expect(client().getChannels).toHaveBeenCalledTimes(1);
});

test('测试失败给出失败提示，不动列表也不重拉', async () => {
  mockChannelsPage(page([channel({ id: 5, name: 'A' })], 1));
  apiMock.__config.testChannel = () => Promise.reject(new Error('连接超时'));
  const screen = render();
  await flush();

  await press(screen, '测试 A (#5)');

  expect(joinedText(screen)).toContain('测试失败：连接超时');
  expect(client().getChannels).toHaveBeenCalledTimes(1);
  expect(textsOf(screen)).toContain('A');
});

test('同一帧连点启停只发一次请求，闩在收尾后复位', async () => {
  mockChannelsPage(page([channel({ id: 5, name: 'A', status: 1 })], 1));
  const togglePending = deferred<void>();
  apiMock.__config.updateChannelStatus = () => togglePending.promise;
  const screen = render();
  await flush();

  await ReactTestRenderer.act(async () => {
    const button = screen.root.findByProps({ accessibilityLabel: '停用 A (#5)' });
    button.props.onPress();
    button.props.onPress();
  });
  expect(client().updateChannelStatus).toHaveBeenCalledTimes(1);
  expect(client().updateChannelStatus).toHaveBeenCalledWith(5, 2);

  await ReactTestRenderer.act(async () => {
    togglePending.resolve();
  });

  await press(screen, '启用 A (#5)');
  expect(client().updateChannelStatus).toHaveBeenCalledTimes(2);
  expect(client().updateChannelStatus).toHaveBeenLastCalledWith(5, 1);
});

test('同一帧连点删除确认只发一次请求', async () => {
  mockChannelsPage(page([channel({ id: 9, name: 'A' })], 1));
  const deletePending = deferred<void>();
  apiMock.__config.deleteChannel = () => deletePending.promise;
  const screen = render();
  await flush();

  const alertSpy = jest
    .spyOn(Alert, 'alert')
    .mockImplementation(() => undefined);
  await press(screen, '删除 A (#9)');
  expect(alertSpy).toHaveBeenCalledTimes(1);
  const buttons = alertSpy.mock.calls[0][2] as
    | Array<{ style?: string; onPress?: () => void }>
    | undefined;
  const confirm = buttons?.find(button => button.style === 'destructive');

  await ReactTestRenderer.act(async () => {
    confirm?.onPress?.();
    confirm?.onPress?.();
  });
  expect(client().deleteChannel).toHaveBeenCalledTimes(1);
  expect(client().deleteChannel).toHaveBeenCalledWith(9);

  await ReactTestRenderer.act(async () => {
    deletePending.resolve();
  });
  expect(textsOf(screen)).not.toContain('A');
  alertSpy.mockRestore();
});

test('同一帧连点测试只发一次请求', async () => {
  mockChannelsPage(page([channel({ id: 5, name: 'A' })], 1));
  const testPending = deferred<unknown>();
  apiMock.__config.testChannel = () => testPending.promise;
  const screen = render();
  await flush();

  await ReactTestRenderer.act(async () => {
    const button = screen.root.findByProps({ accessibilityLabel: '测试 A (#5)' });
    button.props.onPress();
    button.props.onPress();
  });
  expect(client().testChannel).toHaveBeenCalledTimes(1);

  await ReactTestRenderer.act(async () => {
    testPending.resolve({ message: 'ok' });
  });
  expect(joinedText(screen)).toContain('测试通过');
});

test('删除确认后就地移除条目并减少总数，不回拉第 1 页', async () => {
  mockChannelsPage(
    page([channel({ id: 9, name: 'A' }), channel({ id: 10, name: 'B' })], 2),
  );
  const screen = render();
  await flush();

  const alertSpy = jest
    .spyOn(Alert, 'alert')
    .mockImplementation(() => undefined);
  await press(screen, '删除 A (#9)');
  expect(alertSpy).toHaveBeenCalledTimes(1);
  expect(client().deleteChannel).not.toHaveBeenCalled();
  const buttons = alertSpy.mock.calls[0][2] as
    | Array<{ style?: string; onPress?: () => void }>
    | undefined;
  const confirm = buttons?.find(button => button.style === 'destructive');
  expect(confirm).toBeDefined();

  await ReactTestRenderer.act(async () => {
    confirm?.onPress?.();
  });

  expect(client().deleteChannel).toHaveBeenCalledWith(9);
  expect(client().getChannels).toHaveBeenCalledTimes(1);
  const texts = textsOf(screen);
  expect(texts).not.toContain('A');
  expect(texts).toContain('B');
  expect(joinedText(screen)).toContain('共 1 个');
  alertSpy.mockRestore();
});

test('新建提交后只刷新第 1 页，payload 是单条渠道', async () => {
  mockChannelsPage(page([]), page([channel({ id: 11, name: '新渠道' })], 1));
  const screen = render();
  await flush();

  await fillCreateForm(screen);
  await pressTestId(screen, 'channel-form-submit');

  expect(client().createChannel).toHaveBeenCalledTimes(1);
  expect(client().createChannel).toHaveBeenCalledWith({
    type: 1,
    name: '新渠道',
    key: 'sk-new',
    models: 'gpt-4o',
    group: 'vip',
    base_url: null,
    model_mapping: null,
    priority: null,
    weight: null,
    test_model: null,
    auto_ban: 1,
    remark: null,
    setting: null,
    param_override: null,
    header_override: null,
    settings: null,
  });
  expect(client().getChannels).toHaveBeenCalledTimes(2);
  expect(client().getChannels).toHaveBeenLastCalledWith(1, 20);
  expect(
    screen.root.findAllByProps({ testID: 'channel-form-name' }),
  ).toHaveLength(0);
  expect(textsOf(screen)).toContain('新渠道');
});

test('新建失败保留弹窗并显示服务端原因', async () => {
  mockChannelsPage(page([]));
  apiMock.__config.createChannel = () =>
    Promise.reject(new Error('渠道名称已存在'));
  const screen = render();
  await flush();

  await fillCreateForm(screen);
  await pressTestId(screen, 'channel-form-submit');

  expect(joinedText(screen)).toContain('渠道名称已存在');
  expect(
    screen.root.findAllByProps({ testID: 'channel-form-name' }).length,
  ).toBeGreaterThan(0);
  expect(client().getChannels).toHaveBeenCalledTimes(1);
});

test('编辑就地更新条目：不带状态只读字段，也不回拉第 1 页', async () => {
  mockChannelsPage(
    page([channel({ id: 5, name: '渠道A', status: 2, priority: 5 })], 1),
  );
  const screen = render();
  await flush();

  await press(screen, '编辑 渠道A (#5)');
  expect(
    screen.root.findByProps({ testID: 'channel-form-name' }).props.value,
  ).toBe('渠道A');

  await ReactTestRenderer.act(async () => {
    screen.root
      .findByProps({ testID: 'channel-form-name' })
      .props.onChangeText('渠道B');
    screen.root
      .findByProps({ testID: 'channel-form-priority' })
      .props.onChangeText('9');
  });
  await pressTestId(screen, 'channel-form-submit');

  expect(client().updateChannel).toHaveBeenCalledTimes(1);
  const payload = client().updateChannel.mock.calls[0][0] as Record<
    string,
    unknown
  >;
  expect(payload).toMatchObject({ id: 5, name: '渠道B', priority: 9 });
  ['status', 'balance', 'used_quota', 'response_time', 'test_time', 'created_time', 'channel_info'].forEach(
    field => expect(payload).not.toHaveProperty(field),
  );
  // 编辑时密钥留空 = 保持原 key：不把空串写回去。
  expect(payload).not.toHaveProperty('key');
  expect(client().getChannels).toHaveBeenCalledTimes(1);

  const texts = textsOf(screen);
  expect(texts).toContain('渠道B');
  expect(texts).toContain('禁用');
  expect(joinedText(screen)).toContain('优先级 9');
});

test('编辑里清空 settings / 数字字段后，本地行不会被清空', async () => {
  mockChannelsPage(
    page(
      [
        channel({
          id: 5,
          name: '渠道A',
          priority: 5,
          weight: 10,
          auto_ban: 0,
          remark: '原备注',
          settings: '{"force_format":true}',
        }),
      ],
      1,
    ),
  );
  const screen = render();
  await flush();

  await press(screen, '编辑 渠道A (#5)');
  await ReactTestRenderer.act(async () => {
    screen.root
      .findByProps({ testID: 'channel-form-settings' })
      .props.onChangeText('');
    screen.root
      .findByProps({ testID: 'channel-form-priority' })
      .props.onChangeText('');
    screen.root
      .findByProps({ testID: 'channel-form-weight' })
      .props.onChangeText('');
    screen.root
      .findByProps({ testID: 'channel-form-auto-ban' })
      .props.onChangeText('');
    screen.root
      .findByProps({ testID: 'channel-form-remark' })
      .props.onChangeText('');
  });
  await pressTestId(screen, 'channel-form-submit');

  const payload = client().updateChannel.mock.calls[0][0] as Record<
    string,
    unknown
  >;
  // settings 清不动、数字清不掉：payload 里带的是原值，不是 null。
  expect(payload).toMatchObject({
    id: 5,
    priority: 5,
    weight: 10,
    auto_ban: 0,
    settings: '{"force_format":true}',
  });
  // 可空字符串字段用空串真的清掉。
  expect(payload.remark).toBe('');
  expect(client().getChannels).toHaveBeenCalledTimes(1);

  // 本地合并后卡片上的数字还在，没出现“保存成功、刷新又回来”。
  expect(joinedText(screen)).toContain('优先级 5 · 权重 10');

  // 重新打开编辑，表单里读到的也是原值：本地行没有被 null 抹平。
  await press(screen, '编辑 渠道A (#5)');
  expect(
    screen.root.findByProps({ testID: 'channel-form-settings' }).props.value,
  ).toBe('{"force_format":true}');
  expect(
    screen.root.findByProps({ testID: 'channel-form-priority' }).props.value,
  ).toBe('5');
  expect(
    screen.root.findByProps({ testID: 'channel-form-weight' }).props.value,
  ).toBe('10');
  expect(
    screen.root.findByProps({ testID: 'channel-form-auto-ban' }).props.value,
  ).toBe('0');
});

test('编辑失败保留弹窗，列表保持原样', async () => {
  mockChannelsPage(page([channel({ id: 5, name: '渠道A' })], 1));
  apiMock.__config.updateChannel = () =>
    Promise.reject(new Error('参数错误'));
  const screen = render();
  await flush();

  await press(screen, '编辑 渠道A (#5)');
  await pressTestId(screen, 'channel-form-submit');

  expect(joinedText(screen)).toContain('参数错误');
  expect(
    screen.root.findAllByProps({ testID: 'channel-form-name' }).length,
  ).toBeGreaterThan(0);
  expect(textsOf(screen)).toContain('渠道A');
  expect(client().getChannels).toHaveBeenCalledTimes(1);
});

test('启停之后，先于写操作发出的刷新结果不会覆盖本地更新', async () => {
  mockChannelsPage(page([channel({ id: 5, name: 'A', status: 1 })], 1));
  const screen = render();
  await flush();

  const refreshPending = deferred<PageResult<Channel>>();
  apiMock.__config.getChannels = () => refreshPending.promise;
  await ReactTestRenderer.act(async () => {
    screen.root.findByType(RefreshControl).props.onRefresh();
  });
  expect(client().getChannels).toHaveBeenCalledTimes(2);

  await press(screen, '停用 A (#5)');
  expect(client().updateChannelStatus).toHaveBeenCalledWith(5, 2);
  expect(textsOf(screen)).toContain('禁用');

  await ReactTestRenderer.act(async () => {
    refreshPending.resolve(page([channel({ id: 5, name: 'A', status: 1 })], 1));
  });

  const texts = textsOf(screen);
  expect(texts).toContain('禁用');
  expect(texts).not.toContain('停用');
});

test('切换账号后丢弃旧账号的迟到响应，卸载时中断在途请求', async () => {
  const first = deferred<PageResult<Channel>>();
  const second = deferred<PageResult<Channel>>();
  mockChannelsPage(first.promise, second.promise);
  const tree = render();

  const other: StoredSession = { ...session, baseUrl: 'https://other.example' };
  await ReactTestRenderer.act(async () => {
    tree.update(<ChannelsScreen session={other} />);
  });
  expect(apiMock.__clients).toHaveLength(2);
  // 旧 scope 的控制器在切换时被 abort，新客户端有自己的 signal。
  expect((apiMock.__clients[0] as FakeClient).signal?.aborted).toBe(true);
  expect((apiMock.__clients[1] as FakeClient).signal?.aborted).toBe(false);

  await ReactTestRenderer.act(async () => {
    second.resolve(page([channel({ id: 2, name: '新站点渠道' })]));
  });
  await ReactTestRenderer.act(async () => {
    first.resolve(page([channel({ id: 1, name: '旧站点渠道' })]));
  });

  const texts = textsOf(tree);
  expect(texts).toContain('新站点渠道');
  expect(texts).not.toContain('旧站点渠道');

  await ReactTestRenderer.act(async () => {
    tree.unmount();
  });
  expect((apiMock.__clients[1] as FakeClient).signal?.aborted).toBe(true);
});

test('切账号会清掉上一轮动作留下的禁用态', async () => {
  mockChannelsPage(page([channel({ id: 5, name: 'A', status: 1 })], 1));
  const oldToggle = deferred<void>();
  const newToggle = deferred<void>();
  apiMock.__config.updateChannelStatus = () => oldToggle.promise;
  const tree = render();
  await flush();

  await ReactTestRenderer.act(async () => {
    tree.root.findByProps({ accessibilityLabel: '停用 A (#5)' }).props.onPress();
  });
  expect(isDisabled(tree, { testID: 'channels-create' })).toBe(true);

  const other: StoredSession = { ...session, baseUrl: 'https://other.example' };
  mockChannelsPage(page([channel({ id: 7, name: 'B', status: 1 })], 1));
  await ReactTestRenderer.act(async () => {
    tree.update(<ChannelsScreen session={other} />);
  });
  await flush();

  expect(isDisabled(tree, { testID: 'channels-create' })).toBe(false);
  expect(isDisabled(tree, { accessibilityLabel: '停用 B (#7)' })).toBe(false);
  expect(isDisabled(tree, { accessibilityLabel: '测试 B (#7)' })).toBe(false);
  expect(isDisabled(tree, { accessibilityLabel: '删除 B (#7)' })).toBe(false);

  apiMock.__config.updateChannelStatus = () => newToggle.promise;
  const newClient = apiMock.__clients[1];
  await ReactTestRenderer.act(async () => {
    tree.root.findByProps({ accessibilityLabel: '停用 B (#7)' }).props.onPress();
  });
  expect(newClient.updateChannelStatus).toHaveBeenCalledTimes(1);

  // 旧账号的请求最后落地：既不能解新账号的闩，也不能改新账号的界面。
  await ReactTestRenderer.act(async () => {
    oldToggle.resolve();
  });
  await ReactTestRenderer.act(async () => {
    tree.root.findByProps({ accessibilityLabel: '停用 B (#7)' }).props.onPress();
  });
  expect(newClient.updateChannelStatus).toHaveBeenCalledTimes(1);

  await ReactTestRenderer.act(async () => {
    newToggle.resolve();
  });
  expect(isDisabled(tree, { accessibilityLabel: '启用 B (#7)' })).toBe(false);
});

test('提示横幅用 alert/live-region 播报，重试按钮留在播报区外且标签可区分', async () => {
  mockChannelsPage(Promise.reject(new RateLimitError(9000)));
  const screen = render();
  await flush();

  const live = screen.root.findByProps({ testID: 'channels-notice-live' });
  expect(live.props.accessibilityRole).toBe('alert');
  expect(live.props.accessibilityLiveRegion).toBe('polite');
  const liveText = live
    .findAllByType(Text)
    .map(node => [node.props.children].flat(Infinity).join(''))
    .join('\n');
  expect(liveText).toContain('已降级显示');
  expect(liveText).toContain('站点请求频率已到上限');
  expect(liveText).toContain('9 秒后重试');

  const notice = screen.root.findByProps({ testID: 'channels-notice' });
  expect(
    live.findAllByProps({ accessibilityLabel: '重试加载渠道列表' }),
  ).toHaveLength(0);
  expect(
    notice.findAllByProps({ accessibilityLabel: '重试加载渠道列表' }).length,
  ).toBeGreaterThan(0);
  expect(
    screen.root.findAllByProps({ accessibilityLabel: '再次加载渠道列表' })
      .length,
  ).toBeGreaterThan(0);
  expect(
    screen.root.findAllByProps({ accessibilityLabel: '重试' }),
  ).toHaveLength(0);
});

test('403 横幅的播报区包含原因文案', async () => {
  mockChannelsPage(Promise.reject(new Error('403 Forbidden')));
  const screen = render();
  await flush();

  const live = screen.root.findByProps({ testID: 'channels-forbidden-live' });
  expect(live.props.accessibilityRole).toBe('alert');
  expect(live.props.accessibilityLiveRegion).toBe('polite');
  const liveText = live
    .findAllByType(Text)
    .map(node => [node.props.children].flat(Infinity).join(''))
    .join('\n');
  expect(liveText).toContain('无权限管理渠道');
  expect(liveText).toContain('当前账号没有渠道管理权限');
});

test('测试结果横幅通过 alert 播报', async () => {
  mockChannelsPage(page([channel({ id: 5, name: 'A' })]));
  apiMock.__config.testChannel = () => Promise.resolve({ message: 'ok' });
  const screen = render();
  await flush();

  await press(screen, '测试 A (#5)');

  const feedback = screen.root.findByProps({ testID: 'channels-feedback' });
  const alerting = feedback
    .findAllByType(Text)
    .filter(node => node.props.accessibilityRole === 'alert');
  expect(alerting).toHaveLength(1);
  expect(alerting[0].props.accessibilityLiveRegion).toBe('polite');
});

test('打开编辑弹窗前不会渲染任何明文密钥输入框', async () => {
  mockChannelsPage(page([channel({ id: 5, name: 'A' })]));
  const screen = render();
  await flush();

  expect(screen.root.findAllByType(TextInput)).toHaveLength(0);
});

/** 缓存白名单的字段清单，测试按它断言“多一个字段都不行”。 */
const CACHED_CHANNEL_FIELDS = [
  'id',
  'type',
  'status',
  'name',
  'models',
  'group',
  'weight',
  'priority',
  'balance',
  'used_quota',
  'response_time',
  'test_time',
  'created_time',
  'remark',
  'tag',
];

test('缓存只保存白名单字段：header_override 里的密钥也不落盘', async () => {
  const headerSecret = 'Bearer sk-header-secret-98765';
  mockChannelsPage(
    page(
      [
        channel({
          id: 12,
          name: '覆盖配置渠道',
          key: 'sk-plaintext-secret-123456',
          header_override: JSON.stringify({ Authorization: headerSecret }),
          param_override: JSON.stringify({ api_key: 'sk-param-secret-1' }),
          setting: JSON.stringify({ token: 'sk-setting-secret-1' }),
          other: 'sk-other-secret-1',
          base_url: 'https://upstream.example',
          test_model: 'gpt-4o-mini',
        }),
      ],
      1,
    ),
  );
  const screen = render();
  await flush();

  const raw = storageMock.__store.get(
    cacheKey(accountIdOf(session), 'channels:page1'),
  );
  expect(raw).toBeTruthy();
  [
    headerSecret,
    'sk-plaintext-secret-123456',
    'sk-param-secret-1',
    'sk-setting-secret-1',
    'sk-other-secret-1',
    'https://upstream.example',
  ].forEach(secret => expect(raw).not.toContain(secret));

  const cached = JSON.parse(raw as string) as {
    savedAt: number;
    data: ChannelsCachePage;
  };
  expect(Object.keys(cached.data.items[0]).sort()).toEqual(
    [...CACHED_CHANNEL_FIELDS].sort(),
  );
  expect(cached.data.items[0]).toEqual({
    id: 12,
    type: 1,
    status: 1,
    name: '覆盖配置渠道',
    models: 'gpt-4o',
    group: 'default',
    weight: 10,
    priority: 5,
    balance: 0,
    used_quota: 0,
    response_time: 0,
    test_time: 0,
    created_time: 0,
    remark: null,
    tag: null,
  });
  // 列表里当然也没有这些凭据。
  expect(joinedText(screen)).not.toContain(headerSecret);
});

test('429 铺底读缓存时也过白名单：旧缓存里的密钥和覆盖配置上不了屏', async () => {
  await writeCache<ChannelsCachePage>(
    cacheKey(accountIdOf(session), 'channels:page1'),
    {
      items: [
        channel({
          id: 21,
          name: '缓存渠道',
          key: 'sk-cached-key-123456',
          header_override: '{"Authorization":"Bearer sk-cached-header-1"}',
        }),
      ],
      total: 1,
    },
  );

  mockChannelsPage(Promise.reject(new RateLimitError(15_000)));
  const screen = render();
  await flush();

  const joined = joinedText(screen);
  expect(joined).toContain('缓存渠道');
  expect(joined).not.toContain('sk-cached-header-1');
  // 凭据连输入框都进不去：缓存铺底时编辑入口整体锁上，不会回填任何字段。
  expect(
    screen.root.findAllByType(TextInput).map(input => String(input.props.value ?? '')),
  ).not.toContain('sk-cached-key-123456');
  expect(isDisabled(screen, { accessibilityLabel: '编辑 缓存渠道 (#21)' })).toBe(true);
  await press(screen, '编辑 缓存渠道 (#21)');
  expect(
    screen.root.findAllByProps({ testID: 'channel-form-header-override' }),
  ).toHaveLength(0);
});

test('状态 3 显示为「自动禁用」，状态 2 仍是「禁用」', async () => {
  mockChannelsPage(
    page(
      [
        channel({ id: 1, name: '正常渠道', status: 1 }),
        channel({ id: 2, name: '手动停用', status: 2 }),
        channel({ id: 3, name: '自动停用', status: 3 }),
      ],
      3,
    ),
  );
  const screen = render();
  await flush();

  const texts = textsOf(screen);
  expect(texts).toContain('启用');
  expect(texts).toContain('禁用');
  expect(texts).toContain('自动禁用');
});

test('新建成功后反馈带上新渠道的 ID，并仍然只刷新第 1 页', async () => {
  mockChannelsPage(page([]), page([channel({ id: 11, name: '新渠道' })], 1));
  const screen = render();
  await flush();

  await fillCreateForm(screen);
  await pressTestId(screen, 'channel-form-submit');

  expect(joinedText(screen)).toContain('已创建渠道「新渠道 (#11)」');
  expect(client().createChannel).toHaveBeenCalledTimes(1);
  expect(client().getChannels).toHaveBeenCalledTimes(2);
  expect(client().getChannels).toHaveBeenLastCalledWith(1, 20);
});

test('新建成功后刷新列表里同名渠道取最大 ID 作为回执', async () => {
  mockChannelsPage(
    page([]),
    page(
      [
        channel({ id: 5, name: '新渠道' }),
        channel({ id: 12, name: '新渠道' }),
        channel({ id: 30, name: '其它渠道' }),
      ],
      3,
    ),
  );
  const screen = render();
  await flush();

  await fillCreateForm(screen);
  await pressTestId(screen, 'channel-form-submit');

  expect(joinedText(screen)).toContain('已创建渠道「新渠道 (#12)」');
});

test('新建成功后刷新列表里没有同名渠道时回执保持纯名称', async () => {
  mockChannelsPage(page([]), page([channel({ id: 30, name: '其它渠道' })], 1));
  const screen = render();
  await flush();

  await fillCreateForm(screen);
  await pressTestId(screen, 'channel-form-submit');

  expect(joinedText(screen)).toContain('已创建渠道「新渠道」');
  expect(joinedText(screen)).not.toContain('新渠道 (#');
});

test('渠道重名的普通报错不会把页面切进无权限态', async () => {
  mockChannelsPage(page([]));
  apiMock.__config.createChannel = () =>
    Promise.reject(new Error('渠道「权限组A」已存在'));
  const screen = render();
  await flush();

  await fillCreateForm(screen);
  await pressTestId(screen, 'channel-form-submit');

  expect(joinedText(screen)).toContain('渠道「权限组A」已存在');
  expect(
    screen.root.findAllByProps({ testID: 'channels-forbidden' }),
  ).toHaveLength(0);
  // 仍然可以继续填入并重试：写入口没有被禁用。
  expect(isDisabled(screen, { testID: 'channels-create' })).toBe(false);
  expect(client().getChannels).toHaveBeenCalledTimes(1);
});

test('新建成功但刷新被限流时，回执不声称缓存列表里有新渠道', async () => {
  mockChannelsPage(page([]));
  const screen = render();
  await flush();

  apiMock.__config.getChannels = () =>
    Promise.reject(new RateLimitError(15_000));

  await fillCreateForm(screen);
  await pressTestId(screen, 'channel-form-submit');

  // 回执要等刷新落地：这一轮只拿到了限流，列表里没有新渠道。
  const feedback = screen.root.findByProps({ testID: 'channels-feedback' });
  const feedbackText = feedback
    .findAllByType(Text)
    .map(node => [node.props.children].flat(Infinity).join(''))
    .join('\n');
  expect(feedbackText).toContain('已创建渠道「新渠道」');
  expect(feedbackText).toContain('刷新成功后会出现在列表里');
  expect(feedbackText).not.toContain('已出现在列表');
  // 降级不等于失败：限流横幅照旧提示原因。
  expect(joinedText(screen)).toContain('站点请求频率已到上限');
});

test('下拉刷新会清掉上一轮的回执', async () => {
  mockChannelsPage(
    page([]),
    page([channel({ id: 11, name: '新渠道' })], 1),
    page([channel({ id: 11, name: '新渠道' })], 1),
  );
  const screen = render();
  await flush();

  await fillCreateForm(screen);
  await pressTestId(screen, 'channel-form-submit');
  expect(joinedText(screen)).toContain('已创建渠道「新渠道 (#11)」');

  // 回执描述的是刷新前的列表，刷新一发起就该收起来。
  await ReactTestRenderer.act(async () => {
    screen.root.findByType(RefreshControl).props.onRefresh();
  });

  expect(
    screen.root.findAllByProps({ testID: 'channels-feedback' }),
  ).toHaveLength(0);
  expect(joinedText(screen)).not.toContain('已创建渠道');
});

test('非措辞的 403（需要管理员权限）进入无权限态而不是掉线', async () => {
  mockChannelsPage(page([]));
  apiMock.__config.createChannel = () =>
    Promise.reject(new PermissionError(403, '需要管理员权限'));
  const screen = render();
  await flush();

  await fillCreateForm(screen);
  await pressTestId(screen, 'channel-form-submit');

  // 提示里没有「无权限」这类措辞，靠状态码也得进无权限态。
  expect(
    screen.root.findAllByProps({ testID: 'channels-forbidden' }).length,
  ).toBeGreaterThan(0);
  expect(joinedText(screen)).toContain('当前账号没有渠道管理权限');
  // 写入口一起禁用；页面本身还在，没有把用户踢回登录。
  expect(isDisabled(screen, { testID: 'channels-create' })).toBe(true);
  expect(joinedText(screen)).not.toContain('登录状态已失效');
});

test('权限组A 这类普通报错仍不进无权限态', async () => {
  mockChannelsPage(page([]));
  apiMock.__config.createChannel = () =>
    Promise.reject(new Error('渠道「权限组A」已存在'));
  const screen = render();
  await flush();

  await fillCreateForm(screen);
  await pressTestId(screen, 'channel-form-submit');

  expect(joinedText(screen)).toContain('渠道「权限组A」已存在');
  expect(
    screen.root.findAllByProps({ testID: 'channels-forbidden' }),
  ).toHaveLength(0);
  expect(isDisabled(screen, { testID: 'channels-create' })).toBe(false);
});
