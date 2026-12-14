import React, { useEffect, useState } from 'react';
import { StyleSheet, Text } from 'react-native';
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
import MobileTabBar from '../src/components/MobileTabBar';
import type { MobileTab } from '../src/components/MobileTabBar';
import MobileTabShell from '../src/components/MobileTabShell';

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
    NewApiClient: jest.fn(),
    loadSession: jest.fn(),
    listAccounts: jest.fn(),
    loadSessionById: jest.fn(),
    migrateLegacyAccountStore: jest.fn(),
    setActiveAccount: jest.fn(),
  };
});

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
  return StyleSheet.flatten(
    tree.root.findByProps({ testID: `mobile-screen-${tab}` }).props.style,
  ).display;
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

async function drainMicrotasks(): Promise<void> {
  for (let index = 0; index < 20; index += 1) {
    await Promise.resolve();
  }
}

describe('MobileTabBar', () => {
  test('exposes labeled button semantics and selected state', () => {
    let tree: ReactTestRenderer.ReactTestRenderer | undefined;
    ReactTestRenderer.act(() => {
      tree = ReactTestRenderer.create(
        <MobileTabBar activeTab="keys" onTabChange={jest.fn()} showChannels />,
      );
    });

    const selected = tree!.root.findByProps({ accessibilityLabel: '密钥' });
    expect(selected.props.accessibilityRole).toBe('button');
    expect(selected.props.accessibilityState).toEqual({ selected: true });
    expect(
      tree!.root.findByProps({ accessibilityLabel: '看板' }).props
        .accessibilityState,
    ).toEqual({
      selected: false,
    });
  });

  test('hides the channels button when channels are not allowed', () => {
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

  function mockClient(): void {
    (NewApiClient as unknown as jest.Mock).mockImplementation(
      (baseUrl: string) => ({
        getStatus: jest.fn().mockResolvedValue({}),
        getSelf: jest
          .fn()
          .mockResolvedValue(
            baseUrl === admin.baseUrl ? admin.user : regularUser.user,
          ),
        getTokens: jest.fn().mockResolvedValue([]),
        getSelfLogStat: jest.fn().mockResolvedValue({}),
        getQuotaDates: jest.fn().mockResolvedValue(null),
        logout: jest.fn().mockResolvedValue(undefined),
      }),
    );
  }

  beforeEach(() => {
    jest.clearAllMocks();
    mockClient();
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
  });

  test('does not request data when switching tabs', async () => {
    await ReactTestRenderer.act(async () => {
      tree = ReactTestRenderer.create(<App />);
      await drainMicrotasks();
    });

    const requestsBeforeTabSwitch = (NewApiClient as unknown as jest.Mock).mock
      .calls.length;
    pressTab(tree!, '密钥');
    pressTab(tree!, '日志');
    pressTab(tree!, '看板');

    expect((NewApiClient as unknown as jest.Mock).mock.calls.length).toBe(
      requestsBeforeTabSwitch,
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
        .findByType(DashboardScreen)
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
});
