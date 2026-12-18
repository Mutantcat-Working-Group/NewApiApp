import React, { useEffect, useState } from 'react';
import { AccessibilityInfo, ScrollView, StyleSheet, Text } from 'react-native';
import ReactTestRenderer from 'react-test-renderer';
import App from '../App';
import {
  NewApiClient,
  accountIdOf,
  listAccounts,
  loadSession,
  loadSessionById,
  migrateLegacyAccountStore,
  setActiveAccount,
} from '../src/api';
import type { StoredSession } from '../src/api';
import DashboardScreen from '../src/components/DashboardScreen';
import type { DashboardScreenProps } from '../src/components/DashboardScreen';
import MobileTabBar from '../src/components/MobileTabBar';
import type { MobileTab } from '../src/components/MobileTabBar';
import MobileTabShell from '../src/components/MobileTabShell';
import type { LogStat, NewApiStatus, SelfUser } from '../src/types';
import { colors, spacing } from '../src/theme';

/** Mutable so a test can pretend the device has a home indicator (34pt). */
const mockInsets = { top: 0, bottom: 0, left: 0, right: 0 };

jest.mock('react-native-safe-area-context', () => ({
  SafeAreaProvider: ({ children }: { children: React.ReactNode }) => children,
  useSafeAreaInsets: () => mockInsets,
  initialWindowMetrics: null,
}));

jest.mock('@react-native-async-storage/async-storage', () => ({
  getItem: jest.fn(() => Promise.resolve(null)),
  setItem: jest.fn(() => Promise.resolve()),
  removeItem: jest.fn(() => Promise.resolve()),
}));

jest.mock('../src/cache', () => ({
  cacheKey: jest.fn(
    (accountId: string, name: string) => `${accountId}:${name}`,
  ),
  readCache: jest.fn(async () => null),
  writeCache: jest.fn(async () => undefined),
  clearCachePrefix: jest.fn(async () => undefined),
}));

jest.mock('../src/components/DashboardScreen', () => {
  const ReactModule = require('react');
  const { Text: RNText } = require('react-native');
  return {
    __esModule: true,
    default: () => ReactModule.createElement(RNText, null, 'dashboard-content'),
  };
});

jest.mock('../src/api', () => {
  const actual = jest.requireActual('../src/api');
  return {
    ...actual,
    loadSession: jest.fn(),
    listAccounts: jest.fn(),
    loadSessionById: jest.fn(),
    migrateLegacyAccountStore: jest.fn(),
    setActiveAccount: jest.fn(),
    storeSession: jest.fn(async () => true),
  };
});

/** The mocked-out DashboardScreen, used where the tests only need a placeholder. */
const MockedDashboardScreen = DashboardScreen;

type ShellHarnessProps = {
  initialTab?: MobileTab;
  showChannels?: boolean;
  onTabChange?: (tab: MobileTab) => void;
  renderScreen?: (tab: MobileTab) => React.ReactNode;
};

function ShellHarness({
  initialTab = 'dashboard',
  showChannels = true,
  onTabChange,
  renderScreen = tab => <Text testID={`content-${tab}`}>{tab}</Text>,
}: ShellHarnessProps) {
  const [activeTab, setActiveTab] = useState<MobileTab>(initialTab);
  return (
    <MobileTabShell
      activeTab={activeTab}
      showChannels={showChannels}
      onTabChange={tab => {
        setActiveTab(tab);
        onTabChange?.(tab);
      }}
      renderScreen={renderScreen}
    />
  );
}

function pressTab(
  tree: ReactTestRenderer.ReactTestRenderer,
  label: string,
): void {
  const button = tree.root.findByProps({ accessibilityLabel: label });
  ReactTestRenderer.act(() => button.props.onPress());
}

function hostNodesWithProps(
  tree: ReactTestRenderer.ReactTestRenderer,
  props: Record<string, unknown>,
): ReactTestRenderer.ReactTestInstance[] {
  return tree.root.findAll(
    node =>
      typeof node.type === 'string' &&
      Object.entries(props).every(([key, value]) => node.props[key] === value),
  );
}

function hostNodeWithProps(
  tree: ReactTestRenderer.ReactTestRenderer,
  props: Record<string, unknown>,
): ReactTestRenderer.ReactTestInstance {
  const nodes = hostNodesWithProps(tree, props);
  expect(nodes).toHaveLength(1);
  return nodes[0];
}

function screenNode(
  tree: ReactTestRenderer.ReactTestRenderer,
  tab: MobileTab,
): ReactTestRenderer.ReactTestInstance {
  return hostNodeWithProps(tree, { testID: `mobile-screen-${tab}` });
}

function MountProbe({
  tab,
  onMount,
}: {
  tab: MobileTab;
  onMount: (tab: MobileTab) => void;
}) {
  useEffect(() => onMount(tab), [onMount, tab]);
  return <Text testID={`content-${tab}`}>{tab}</Text>;
}

function screenDisplay(
  tree: ReactTestRenderer.ReactTestRenderer,
  tab: MobileTab,
): 'flex' | 'none' | undefined {
  return StyleSheet.flatten(screenNode(tree, tab).props.style).display;
}

function makeSession(id: number, role: number): StoredSession {
  return {
    baseUrl: `https://relay-${id}.example`,
    access_token: `access-${id}`,
    access_expires_at: 4_000_000_000,
    user: {
      id,
      username: `user-${id}`,
      display_name: `User ${id}`,
      role,
    } as StoredSession['user'],
  };
}

function dashboardProps(session: StoredSession): DashboardScreenProps {
  return {
    session,
    status: null,
    user: null,
    logStat: null,
    quotaDates: null,
    tokens: [],
    tokensTotal: 0,
    accounts: [session],
    activeAccountId: accountIdOf(session),
    loading: false,
    error: '',
    secureStorageWarning: null,
    dataSavedAt: null,
    rateLimit: null,
    onRefresh: jest.fn(),
    onLogout: jest.fn(),
    onSwitchAccount: jest.fn(),
    onRemoveAccount: jest.fn(),
    onAddAccount: jest.fn(),
  };
}

async function drainMicrotasks(): Promise<void> {
  for (let index = 0; index < 20; index += 1) {
    await Promise.resolve();
  }
}

afterEach(() => {
  mockInsets.top = 0;
  mockInsets.bottom = 0;
});

describe('MobileTabBar', () => {
  test('uses tab semantics inside a tablist and marks the selected tab', () => {
    let tree: ReactTestRenderer.ReactTestRenderer | undefined;
    ReactTestRenderer.act(() => {
      tree = ReactTestRenderer.create(
        <MobileTabBar activeTab="keys" onTabChange={jest.fn()} showChannels />,
      );
    });

    expect(
      hostNodesWithProps(tree!, { accessibilityRole: 'tablist' }),
    ).toHaveLength(1);
    const selected = hostNodeWithProps(tree!, { testID: 'mobile-tab-keys' });
    expect(selected.props.accessibilityRole).toBe('tab');
    expect(selected.props.accessibilityState).toEqual({ selected: true });
    expect(
      hostNodeWithProps(tree!, { testID: 'mobile-tab-dashboard' }).props
        .accessibilityState,
    ).toEqual({ selected: false });
  });

  test('renders all four decorative icons with selected and unselected colors', () => {
    let tree: ReactTestRenderer.ReactTestRenderer | undefined;
    ReactTestRenderer.act(() => {
      tree = ReactTestRenderer.create(
        <MobileTabBar
          activeTab="dashboard"
          onTabChange={jest.fn()}
          showChannels
        />,
      );
    });

    const expectedColors = {
      dashboard: colors.primary,
      keys: colors.textSecondary,
      logs: colors.textSecondary,
      channels: colors.textSecondary,
    };
    for (const [tab, color] of Object.entries(expectedColors)) {
      const icon = hostNodeWithProps(tree!, {
        testID: `mobile-tab-icon-${tab}`,
      });
      expect(icon.props.accessible).toBe(false);
      expect(icon.props.accessibilityElementsHidden).toBe(true);
      expect(icon.props.importantForAccessibility).toBe('no-hide-descendants');
      expect(
        icon
          .findAll(node => typeof node.type === 'string')
          .some(node => {
            const style = StyleSheet.flatten(node.props.style);
            return (
              style?.backgroundColor === color || style?.borderColor === color
            );
          }),
      ).toBe(true);
    }
  });

  test('hides the channels tab when channels are not allowed', () => {
    let tree: ReactTestRenderer.ReactTestRenderer | undefined;
    ReactTestRenderer.act(() => {
      tree = ReactTestRenderer.create(
        <MobileTabBar
          activeTab="dashboard"
          onTabChange={jest.fn()}
          showChannels={false}
        />,
      );
    });

    expect(
      hostNodesWithProps(tree!, { accessibilityLabel: '渠道' }),
    ).toHaveLength(0);
    expect(
      hostNodesWithProps(tree!, { accessibilityLabel: '日志' }),
    ).toHaveLength(1);
    expect(
      hostNodesWithProps(tree!, { testID: 'mobile-tab-icon-channels' }),
    ).toHaveLength(0);
  });

  test('announces the new tab label and stays quiet when the tab does not change', () => {
    const announce = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => {});
    try {
      let tree: ReactTestRenderer.ReactTestRenderer | undefined;
      ReactTestRenderer.act(() => {
        tree = ReactTestRenderer.create(
          <MobileTabBar
            activeTab="dashboard"
            onTabChange={jest.fn()}
            showChannels
          />,
        );
      });

      pressTab(tree!, '日志');
      expect(announce).toHaveBeenCalledTimes(1);
      expect(announce).toHaveBeenCalledWith('日志');

      pressTab(tree!, '密钥');
      expect(announce).toHaveBeenCalledTimes(2);
      expect(announce).toHaveBeenLastCalledWith('密钥');

      // 按的本来就是当前页：不重复播报，避免读屏一直念同一句。
      announce.mockClear();
      pressTab(tree!, '看板');
      expect(announce).not.toHaveBeenCalled();
    } finally {
      announce.mockRestore();
    }
  });
});

describe('MobileTabShell', () => {
  let tree: ReactTestRenderer.ReactTestRenderer | undefined;

  afterEach(() => {
    ReactTestRenderer.act(() => tree?.unmount());
    tree = undefined;
  });

  test('mounts only the initial dashboard screen', () => {
    const onMount = jest.fn();
    ReactTestRenderer.act(() => {
      tree = ReactTestRenderer.create(
        <MobileTabShell
          activeTab="dashboard"
          onTabChange={jest.fn()}
          showChannels
          renderScreen={tab => <MountProbe tab={tab} onMount={onMount} />}
        />,
      );
    });

    expect(onMount.mock.calls.map(([tab]) => tab)).toEqual(['dashboard']);
    expect(
      hostNodesWithProps(tree!, { testID: 'mobile-screen-dashboard' }),
    ).toHaveLength(1);
    expect(
      hostNodesWithProps(tree!, { testID: 'mobile-screen-keys' }),
    ).toHaveLength(0);
    expect(
      hostNodesWithProps(tree!, { testID: 'mobile-screen-logs' }),
    ).toHaveLength(0);
    expect(
      hostNodesWithProps(tree!, { testID: 'mobile-screen-channels' }),
    ).toHaveLength(0);
  });

  test('mounts keys and logs once when first visited without prefetching other tabs', () => {
    const onMount = jest.fn();
    ReactTestRenderer.act(() => {
      tree = ReactTestRenderer.create(
        <ShellHarness
          showChannels
          renderScreen={tab => <MountProbe tab={tab} onMount={onMount} />}
        />,
      );
    });

    pressTab(tree!, '密钥');
    expect(onMount.mock.calls.map(([tab]) => tab)).toEqual([
      'dashboard',
      'keys',
    ]);
    pressTab(tree!, '日志');
    expect(onMount.mock.calls.map(([tab]) => tab)).toEqual([
      'dashboard',
      'keys',
      'logs',
    ]);
    pressTab(tree!, '看板');
    expect(onMount.mock.calls.map(([tab]) => tab)).toEqual([
      'dashboard',
      'keys',
      'logs',
    ]);
    expect(
      hostNodesWithProps(tree!, { testID: 'mobile-screen-channels' }),
    ).toHaveLength(0);
  });

  test('keeps channels unrendered until an allowed visit', () => {
    const onMount = jest.fn();
    ReactTestRenderer.act(() => {
      tree = ReactTestRenderer.create(
        <ShellHarness
          showChannels
          renderScreen={tab => <MountProbe tab={tab} onMount={onMount} />}
        />,
      );
    });

    expect(onMount).not.toHaveBeenCalledWith('channels');
    expect(
      hostNodesWithProps(tree!, { testID: 'mobile-screen-channels' }),
    ).toHaveLength(0);

    pressTab(tree!, '渠道');

    expect(
      onMount.mock.calls.filter(([tab]) => tab === 'channels'),
    ).toHaveLength(1);
    expect(screenDisplay(tree!, 'channels')).toBe('flex');
  });

  test('keeps visited screens mounted and hides only the inactive screens', () => {
    ReactTestRenderer.act(() => {
      tree = ReactTestRenderer.create(<ShellHarness showChannels />);
    });

    pressTab(tree!, '密钥');
    pressTab(tree!, '日志');
    pressTab(tree!, '看板');

    expect(screenDisplay(tree!, 'dashboard')).toBe('flex');
    expect(screenDisplay(tree!, 'keys')).toBe('none');
    expect(screenDisplay(tree!, 'logs')).toBe('none');
    expect(
      hostNodesWithProps(tree!, { testID: 'mobile-screen-keys' }),
    ).toHaveLength(1);
    expect(
      hostNodesWithProps(tree!, { testID: 'mobile-screen-logs' }),
    ).toHaveLength(1);
  });

  test('hides parked screens from assistive technology, keeps the active one reachable', () => {
    ReactTestRenderer.act(() => {
      tree = ReactTestRenderer.create(<ShellHarness showChannels />);
    });

    pressTab(tree!, '密钥');

    const active = screenNode(tree!, 'keys');
    expect(active.props.accessibilityElementsHidden).toBe(false);
    expect(active.props.importantForAccessibility).toBe('auto');

    const parked = screenNode(tree!, 'dashboard');
    expect(parked.props.accessibilityElementsHidden).toBe(true);
    expect(parked.props.importantForAccessibility).toBe('no-hide-descendants');
  });

  test('puts the bottom safe area on the tab bar without padding the dashboard twice', () => {
    mockInsets.bottom = 34;
    const RealDashboardScreen: React.ComponentType<DashboardScreenProps> =
      jest.requireActual('../src/components/DashboardScreen').default;

    ReactTestRenderer.act(() => {
      tree = ReactTestRenderer.create(
        <MobileTabShell
          activeTab="dashboard"
          onTabChange={jest.fn()}
          showChannels
          renderScreen={tab =>
            tab === 'dashboard' ? (
              <RealDashboardScreen {...dashboardProps(makeSession(1, 1))} />
            ) : null
          }
        />,
      );
    });

    // 壳层不再吃底部安全区，标签栏自己吃饱，底色铺到 home indicator 底下。
    const shell = hostNodeWithProps(tree!, { testID: 'mobile-tab-shell' });
    expect(StyleSheet.flatten(shell.props.style).paddingBottom).toBeUndefined();

    const bar = hostNodeWithProps(tree!, { accessibilityRole: 'tablist' });
    const barStyle = StyleSheet.flatten(bar.props.style);
    expect(barStyle.paddingBottom).toBe(34);
    expect(barStyle.backgroundColor).toBe(colors.surface);

    // 看板内容只留自己的视觉留白，没有被安全区再顶一次。
    const scroll = tree!.root.findByType(ScrollView);
    const contentStyle = StyleSheet.flatten(scroll.props.contentContainerStyle);
    expect(contentStyle.paddingBottom).toBe(spacing.xl);
    expect(contentStyle.paddingTop).toBe(spacing.lg);
  });

  test('never renders or selects hidden channels and normalizes channels to dashboard', () => {
    const onTabChange = jest.fn();
    const onMount = jest.fn();
    ReactTestRenderer.act(() => {
      tree = ReactTestRenderer.create(
        <MobileTabShell
          activeTab="channels"
          onTabChange={onTabChange}
          showChannels={false}
          renderScreen={tab => <MountProbe tab={tab} onMount={onMount} />}
        />,
      );
    });

    expect(onMount.mock.calls.map(([tab]) => tab)).toEqual(['dashboard']);
    expect(screenDisplay(tree!, 'dashboard')).toBe('flex');
    expect(
      hostNodesWithProps(tree!, { testID: 'mobile-screen-channels' }),
    ).toHaveLength(0);
    expect(
      hostNodesWithProps(tree!, { accessibilityLabel: '渠道' }),
    ).toHaveLength(0);
    expect(onTabChange).not.toHaveBeenCalled();
  });
});

describe('App mobile tab integration', () => {
  let tree: ReactTestRenderer.ReactTestRenderer | undefined;
  const admin = makeSession(1, 10);
  const regularUser = makeSession(2, 1);
  /** What `getSelf()` answers per relay: the live profile, not the stored snapshot. */
  let liveUsers: Record<string, SelfUser>;
  let fetchSpy: jest.SpyInstance;

  /** Every client method the dashboard (or a future tab) can reach the network with. */
  const clientMethods = [
    'getStatus',
    'getSelf',
    'getSelfLogStat',
    'getQuotaDates',
    'getTokensPage',
    'getUsageLogs',
    'getChannels',
  ] as const;
  type ClientMethod = (typeof clientMethods)[number];
  let clientSpies: Record<ClientMethod, jest.SpyInstance>;

  function clientCallCounts(): number[] {
    return clientMethods.map(method => clientSpies[method].mock.calls.length);
  }

  function installClientSpies(): void {
    clientSpies = {
      getStatus: jest
        .spyOn(NewApiClient.prototype, 'getStatus')
        .mockResolvedValue({} as NewApiStatus),
      getSelf: jest
        .spyOn(NewApiClient.prototype, 'getSelf')
        .mockImplementation(function (this: unknown) {
          const baseUrl =
            (this as { baseUrlInput?: string }).baseUrlInput ?? '';
          const liveUser = liveUsers[baseUrl];
          return liveUser
            ? Promise.resolve(liveUser)
            : Promise.reject(new Error(`no self for ${baseUrl}`));
        }),
      getSelfLogStat: jest
        .spyOn(NewApiClient.prototype, 'getSelfLogStat')
        .mockResolvedValue({} as LogStat),
      getQuotaDates: jest
        .spyOn(NewApiClient.prototype, 'getQuotaDates')
        .mockResolvedValue([]),
      // 看板只拉第 1 页（100 条），密钥页拉它自己的第 1 页（20 条）：
      // 这里只记次数，用来验证“不预取、不补下一页”。
      getTokensPage: jest
        .spyOn(NewApiClient.prototype, 'getTokensPage')
        .mockResolvedValue({ items: [], total: 0, page: 1, page_size: 20 }),
      getUsageLogs: jest
        .spyOn(NewApiClient.prototype, 'getUsageLogs')
        .mockResolvedValue({ items: [], total: 0, page: 1, page_size: 20 }),
      getChannels: jest
        .spyOn(NewApiClient.prototype, 'getChannels')
        .mockResolvedValue({ items: [], total: 0, page: 1, page_size: 20 }),
    };
  }

  beforeEach(() => {
    jest.clearAllMocks();
    liveUsers = {
      [admin.baseUrl]: admin.user as SelfUser,
      [regularUser.baseUrl]: regularUser.user as SelfUser,
    };
    installClientSpies();
    fetchSpy = jest.spyOn(globalThis, 'fetch');
    jest.mocked(migrateLegacyAccountStore).mockResolvedValue({
      secureWriteFailed: false,
      cleanupPending: false,
    });
    jest.mocked(loadSession).mockResolvedValue(admin);
    jest.mocked(listAccounts).mockResolvedValue([admin, regularUser]);
    jest
      .mocked(loadSessionById)
      .mockImplementation(async accountId =>
        accountId === accountIdOf(admin) ? admin : regularUser,
      );
    jest.mocked(setActiveAccount).mockResolvedValue(regularUser);
  });

  afterEach(() => {
    ReactTestRenderer.act(() => tree?.unmount());
    tree = undefined;
    jest.restoreAllMocks();
  });

  test('only the opened tab loads data, and never past page 1', async () => {
    await ReactTestRenderer.act(async () => {
      tree = ReactTestRenderer.create(<App />);
      await drainMicrotasks();
    });

    // 看板是真的通过这批原型方法加载过，后面的对比才有意义。
    expect(clientSpies.getStatus.mock.calls.length).toBeGreaterThan(0);
    // 看板自己只发一次令牌请求：第 1 页 100 条，绝不翻第 2 页。
    expect(clientSpies.getTokensPage).toHaveBeenCalledTimes(1);
    expect(clientSpies.getTokensPage).toHaveBeenCalledWith(1, 100);
    // 没打开过的标签页一律不预取：日志页此刻一次都不该被调用。
    expect(clientSpies.getUsageLogs).not.toHaveBeenCalled();
    const before = clientCallCounts();
    const fetchBefore = fetchSpy.mock.calls.length;

    pressTab(tree!, '密钥');
    await ReactTestRenderer.act(async () => {
      await drainMicrotasks();
    });
    // 第一次打开密钥页只拉自己的第 1 页（20 条），不自动补齐后续页。
    expect(clientSpies.getTokensPage).toHaveBeenCalledTimes(2);
    expect(clientSpies.getTokensPage).toHaveBeenLastCalledWith(1, 20);

    pressTab(tree!, '日志');
    await ReactTestRenderer.act(async () => {
      await drainMicrotasks();
    });
    // 第一次打开日志页只拉第 1 页（20 条），空筛选条件不带过滤参数。
    expect(clientSpies.getUsageLogs).toHaveBeenCalledTimes(1);
    expect(clientSpies.getUsageLogs).toHaveBeenCalledWith(1, 20, {
      model_name: undefined,
      token_name: undefined,
    });
    // 管理员日志页额外只拉一次渠道名第 1 页（最多 100 条）。
    expect(clientSpies.getChannels).toHaveBeenCalledTimes(1);
    expect(clientSpies.getChannels).toHaveBeenCalledWith(1, 100);

    pressTab(tree!, '渠道');
    await ReactTestRenderer.act(async () => {
      await drainMicrotasks();
    });
    // 管理员第一次打开渠道页同样只拉第 1 页（20 条）。
    expect(clientSpies.getChannels).toHaveBeenCalledTimes(2);
    expect(clientSpies.getChannels).toHaveBeenLastCalledWith(1, 20);

    pressTab(tree!, '看板');
    await ReactTestRenderer.act(async () => {
      await drainMicrotasks();
    });
    // 切走的日志/渠道页只是 display:none：不重新加载，也不补下一页。
    expect(clientSpies.getUsageLogs).toHaveBeenCalledTimes(1);
    expect(clientSpies.getChannels).toHaveBeenCalledTimes(2);

    // 切回密钥/日志时屏幕仍然挂载：不重新加载，也不补下一页，更不重拉渠道名。
    pressTab(tree!, '密钥');
    await ReactTestRenderer.act(async () => {
      await drainMicrotasks();
    });
    pressTab(tree!, '日志');
    await ReactTestRenderer.act(async () => {
      await drainMicrotasks();
    });
    expect(clientSpies.getUsageLogs).toHaveBeenCalledTimes(1);
    expect(clientSpies.getChannels).toHaveBeenCalledTimes(2);

    // 除了密钥页多出来的那次分页请求，以及日志/渠道页各自的第 1 页，
    // 其余客户端调用次数一点没涨（看板自己那次已在 before 里）。
    const expected = clientMethods.map((method, index) =>
      method === 'getTokensPage'
        ? before[index] + 1
        : method === 'getUsageLogs'
          ? 1
          : method === 'getChannels'
            ? 2
            : before[index],
    );
    expect(clientCallCounts()).toEqual(expected);
    expect(fetchSpy).toHaveBeenCalledTimes(fetchBefore);
  });

  test('refreshes the dashboard with exactly one token page and never page 2', async () => {
    const pageItems = Array.from({ length: 100 }, (_, index) => ({
      id: index + 1,
      name: `token-${index + 1}`,
    }));
    clientSpies.getTokensPage.mockResolvedValue({
      items: pageItems,
      total: 250,
      page: 1,
      page_size: 100,
    });

    await ReactTestRenderer.act(async () => {
      tree = ReactTestRenderer.create(<App />);
      await drainMicrotasks();
    });

    // 首屏：总数取响应里的 total，列表只放这一页。
    const dashboard = tree!.root.findByType(MockedDashboardScreen);
    expect(dashboard.props.tokens).toHaveLength(100);
    expect(dashboard.props.tokensTotal).toBe(250);
    expect(clientSpies.getTokensPage.mock.calls).toEqual([[1, 100]]);

    await ReactTestRenderer.act(async () => {
      dashboard.props.onRefresh();
      await drainMicrotasks();
    });

    // 刷新再来一次，仍然只有第 1 页：一次刷新一个令牌请求，不翻第 2 页。
    expect(clientSpies.getTokensPage.mock.calls).toEqual([
      [1, 100],
      [1, 100],
    ]);
    expect(
      clientSpies.getTokensPage.mock.calls.filter(([page]) => page !== 1),
    ).toHaveLength(0);
    expect(
      clientSpies.getTokensPage.mock.calls.filter(([, size]) => size !== 100),
    ).toHaveLength(0);
    expect(tree!.root.findByType(MockedDashboardScreen).props.tokensTotal).toBe(
      250,
    );
  });

  test('remounts the shell and resets to dashboard when the account changes', async () => {
    jest
      .mocked(loadSession)
      .mockResolvedValueOnce(admin)
      .mockResolvedValue(regularUser);
    await ReactTestRenderer.act(async () => {
      tree = ReactTestRenderer.create(<App />);
      await drainMicrotasks();
    });

    const adminShell = tree!.root.findByType(MobileTabShell);
    expect(adminShell.props.showChannels).toBe(true);
    pressTab(tree!, '渠道');
    expect(tree!.root.findByType(MobileTabShell).props.activeTab).toBe(
      'channels',
    );

    await ReactTestRenderer.act(async () => {
      await tree!.root
        .findByType(MockedDashboardScreen)
        .props.onSwitchAccount(accountIdOf(regularUser));
      await drainMicrotasks();
    });

    const regularShell = tree!.root.findByType(MobileTabShell);
    expect(regularShell).not.toBe(adminShell);
    expect(regularShell.props.activeTab).toBe('dashboard');
    expect(regularShell.props.showChannels).toBe(false);
    expect(screenDisplay(tree!, 'dashboard')).toBe('flex');
    expect(
      hostNodesWithProps(tree!, { testID: 'mobile-screen-channels' }),
    ).toHaveLength(0);
    expect(
      hostNodesWithProps(tree!, { accessibilityLabel: '渠道' }),
    ).toHaveLength(0);
  });

  test('non-admin users get no channels tab and never call the channel API', async () => {
    jest.mocked(loadSession).mockResolvedValue(regularUser);
    jest.mocked(listAccounts).mockResolvedValue([regularUser]);
    jest.mocked(loadSessionById).mockResolvedValue(regularUser);

    await ReactTestRenderer.act(async () => {
      tree = ReactTestRenderer.create(<App />);
      await drainMicrotasks();
    });

    expect(tree!.root.findByType(MobileTabShell).props.showChannels).toBe(false);
    expect(
      hostNodesWithProps(tree!, { accessibilityLabel: '渠道' }),
    ).toHaveLength(0);
    // 没有入口就没有挂载：渠道接口一次都不该被调用。
    expect(clientSpies.getChannels).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();

    // 普通用户打开日志页只拉日志，绝不附带渠道名请求。
    pressTab(tree!, '日志');
    await ReactTestRenderer.act(async () => {
      await drainMicrotasks();
    });
    expect(clientSpies.getUsageLogs).toHaveBeenCalledTimes(1);
    expect(clientSpies.getChannels).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test('an account switch drops the visited tabs and only the new dashboard loads page 1', async () => {
    jest
      .mocked(loadSession)
      .mockResolvedValueOnce(admin)
      .mockResolvedValue(regularUser);
    await ReactTestRenderer.act(async () => {
      tree = ReactTestRenderer.create(<App />);
      await drainMicrotasks();
    });

    // 管理员把三个标签页都打开一遍：每个标签页只为自己发一次第 1 页。
    pressTab(tree!, '密钥');
    await ReactTestRenderer.act(async () => {
      await drainMicrotasks();
    });
    pressTab(tree!, '日志');
    await ReactTestRenderer.act(async () => {
      await drainMicrotasks();
    });
    pressTab(tree!, '渠道');
    await ReactTestRenderer.act(async () => {
      await drainMicrotasks();
    });
    expect(clientSpies.getUsageLogs).toHaveBeenCalledTimes(1);
    // 日志页的渠道名（1, 100） + 渠道页列表（1, 20）。
    expect(clientSpies.getChannels).toHaveBeenCalledTimes(2);
    expect(clientSpies.getChannels).toHaveBeenCalledWith(1, 100);
    expect(clientSpies.getChannels).toHaveBeenLastCalledWith(1, 20);

    const tokenCallsBeforeSwitch = clientSpies.getTokensPage.mock.calls.length;

    await ReactTestRenderer.act(async () => {
      await tree!.root
        .findByType(MockedDashboardScreen)
        .props.onSwitchAccount(accountIdOf(regularUser));
      await drainMicrotasks();
    });

    // 换账号就换整棵子树：旧账号的密钥/日志/渠道页不会被重新挂载，
    // 也不会替新账号预取；新账号的看板仍然只拉第 1 页（100 条）。
    expect(tree!.root.findByType(MobileTabShell).props.activeTab).toBe(
      'dashboard',
    );
    expect(clientSpies.getUsageLogs).toHaveBeenCalledTimes(1);
    expect(clientSpies.getChannels).toHaveBeenCalledTimes(2);
    expect(
      clientSpies.getTokensPage.mock.calls.slice(tokenCallsBeforeSwitch),
    ).toEqual([[1, 100]]);

    // 新账号第一次打开密钥页：还是只有第 1 页（20 条），不补页。
    pressTab(tree!, '密钥');
    await ReactTestRenderer.act(async () => {
      await drainMicrotasks();
    });
    expect(clientSpies.getTokensPage.mock.calls).toEqual([
      [1, 100],
      [1, 20],
      [1, 100],
      [1, 20],
    ]);
    expect(clientSpies.getUsageLogs).toHaveBeenCalledTimes(1);
    expect(clientSpies.getChannels).toHaveBeenCalledTimes(2);
  });

  test('gates channels on the live self role instead of a stale session snapshot', async () => {
    // 会话快照里还是普通用户，刷新后的 self 已经是管理员：以实时资料为准。
    const staleSession = makeSession(3, 1);
    const promotedUser = {
      ...admin.user,
      id: staleSession.user!.id,
    } as SelfUser;
    liveUsers[staleSession.baseUrl] = promotedUser;
    jest.mocked(loadSession).mockResolvedValue(staleSession);
    jest.mocked(listAccounts).mockResolvedValue([staleSession]);
    jest.mocked(loadSessionById).mockImplementation(async () => ({
      ...staleSession,
      user: promotedUser,
    }));

    await ReactTestRenderer.act(async () => {
      tree = ReactTestRenderer.create(<App />);
      await drainMicrotasks();
    });

    expect(tree!.root.findByType(MobileTabShell).props.showChannels).toBe(true);
    expect(
      hostNodesWithProps(tree!, { accessibilityLabel: '渠道' }),
    ).toHaveLength(1);
  });
});
