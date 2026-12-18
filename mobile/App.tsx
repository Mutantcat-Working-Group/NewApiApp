// NewApiApp mobile — 由异猫工作群（mutantcat.org）发行
// GitHub: https://github.com/Mutantcat-Working-Group
/**
 * NewApiApp - new-api relay panel client (mobile)
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, StatusBar, StyleSheet, View } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import ChannelsScreen from './src/components/ChannelsScreen';
import DashboardScreen from './src/components/DashboardScreen';
import type { DashboardScreenProps } from './src/components/DashboardScreen';
import KeysScreen from './src/components/KeysScreen';
import LoginForm from './src/components/LoginForm';
import MobileTabShell from './src/components/MobileTabShell';
import UsageLogsScreen from './src/components/UsageLogsScreen';
import type { MobileTab } from './src/components/MobileTabBar';
import {
  NewApiClient,
  RateLimitError,
  SessionExpiredError,
  SessionNetworkError,
  accountIdOf,
  getSecureStorageStatus,
  listAccounts,
  loadSession,
  migrateLegacyAccountStore,
  loadSessionById,
  removeAccount,
  setActiveAccount,
  storeSession,
  sessionsEqual,
  secureStorageWarningText,
  subscribeSecureStorageStatus,
} from './src/api';
import type { SecureStorageMigrationStatus, StoredSession } from './src/api';
import { cacheKey, clearCachePrefix, readCache, writeCache } from './src/cache';
import { subscribeRateLimit } from './src/rate-limit';
import type { RateLimitStatus } from './src/rate-limit';
import type { LogStat, NewApiStatus, QuotaDateItem, SelfUser, TokenItem } from './src/types';
import { colors } from './src/theme';

/** 一次成功刷新后落盘的看板快照，限流或排队时用它继续显示。 */
type DashboardSnapshot = {
  status: NewApiStatus | null;
  user: SelfUser | null;
  logStat: LogStat | null;
  /** 近 24 小时的按小时用量原始行；图表和合计数都由它派生。 */
  quotaDates: QuotaDateItem[] | null;
  /** 只缓存第 1 页的令牌；列表本来也只显示这一页。 */
  tokens: TokenItem[];
  /** 服务端报的令牌总数（不是已加载数量）；旧缓存没有这个字段。 */
  tokensTotal?: number;
};

const SNAPSHOT_NAME = 'dashboard';

/**
 * 看板只拉第 1 页令牌。服务端每页最多 100 条，一次刷新就一个请求；
 * 不做全量翻页聚合（设计 §11：不自动加载全部密钥分页），
 * 总数用响应的 total，列表只列这一页。
 */
const DASHBOARD_TOKEN_PAGE_SIZE = 100;

/**
 * 落盘前去掉令牌的明文 key。看板缓存是 AsyncStorage 里的明文 JSON，
 * 留着一串复制即用的凭据只为了让卡片显示打了码的 key，不值得；
 * 内存里的展示状态仍然保留 key，只有缓存这份副本被剥掉。
 */
function withoutTokenKeys(tokens: TokenItem[] | undefined): TokenItem[] {
  return (tokens ?? []).map(token => ({ ...token, key: '' }));
}

function mergeSecureStorageStatus(
  previous: SecureStorageMigrationStatus,
  migrated: SecureStorageMigrationStatus,
): SecureStorageMigrationStatus {
  const current = getSecureStorageStatus();
  return {
    ...previous,
    ...migrated,
    secureWriteFailed: migrated.secureWriteFailed || current.secureWriteFailed,
    cleanupPending: migrated.cleanupPending || current.cleanupPending,
    memorySessionActive: current.memorySessionActive,
  };
}

/** 限流重试的最大间隔；服务端给的 Retry-After 通常比这个小。 */
const MAX_RETRY_DELAY_MS = 120_000;

function isAbortError(error: unknown): boolean {
  return Boolean(
    error &&
      typeof error === 'object' &&
      'name' in error &&
      (error as { name?: unknown }).name === 'AbortError',
  );
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** new-api 的管理员角色值（>= 这个数才有渠道等管理权限）。 */
const ADMIN_ROLE = 10;

function MobileDashboard(props: DashboardScreenProps) {
  const [activeTab, setActiveTab] = useState<MobileTab>('dashboard');
  // 优先用刷新后的实时 self 资料判断权限；会话快照可能与服务端已经不一致，
  // 只在拿不到实时资料时退回快照。
  const role = props.user?.role ?? props.session.user?.role ?? 0;
  const showChannels = role >= ADMIN_ROLE;

  return (
    <MobileTabShell
      activeTab={activeTab}
      onTabChange={setActiveTab}
      showChannels={showChannels}
      renderScreen={tab => {
        if (tab === 'dashboard') {
          return <DashboardScreen {...props} />;
        }
        if (tab === 'keys') {
          // 密钥页自己管分页、刷新和缓存回退，只在第一次切到这个 tab 时挂载。
          return <KeysScreen session={props.session} />;
        }
        if (tab === 'logs') {
          // 日志页同理：分页、搜索防抖、限流回退都在组件内部，
          // 打开这个 tab 只发一次第 1 页请求。
          return (
            <UsageLogsScreen
              session={props.session}
              status={props.status}
              canManageChannels={showChannels}
            />
          );
        }
        // 渠道页只有管理员看得到（标签栏已经按角色过滤），
        // 打开时同样只拉第 1 页，写操作不再回拉。
        return <ChannelsScreen session={props.session} />;
      }}
    />
  );
}

function App() {
  return (
    <SafeAreaProvider>
      <StatusBar barStyle="dark-content" />
      <AppContent />
    </SafeAreaProvider>
  );
}

function AppContent() {
  const [session, setSession] = useState<StoredSession | null>(null);
  const [accounts, setAccounts] = useState<StoredSession[]>([]);
  const [addingAccount, setAddingAccount] = useState(false);
  const [booting, setBooting] = useState(true);
  const [secureStorageStatus, setSecureStorageStatus] = useState<SecureStorageMigrationStatus>({
    secureWriteFailed: false,
    cleanupPending: false,
  });
  const [status, setStatus] = useState<NewApiStatus | null>(null);
  const [user, setUser] = useState<SelfUser | null>(null);
  const [logStat, setLogStat] = useState<LogStat | null>(null);
  const [quotaDates, setQuotaDates] = useState<QuotaDateItem[] | null>(null);
  const [tokens, setTokens] = useState<TokenItem[]>([]);
  /** 服务端报的令牌总数；列表只显示第 1 页，卡片和标题用这个数。 */
  const [tokensTotal, setTokensTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  /** 界面上的数据取自缓存时的时间戳；null 表示当前显示的是实时数据。 */
  const [dataSavedAt, setDataSavedAt] = useState<number | null>(null);
  const [rateLimit, setRateLimit] = useState<RateLimitStatus | null>(null);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const refreshTokenRef = useRef(0);
  const requestAbortRef = useRef<AbortController | null>(null);
  /** 看板上是否已经有数据；只在真的空着时才用缓存铺底，避免旧快照盖掉新数据。 */
  const hasDataRef = useRef(false);

  useEffect(() => subscribeRateLimit(setRateLimit), []);
  useEffect(() => subscribeSecureStorageStatus(setSecureStorageStatus), []);

  const clearRetryTimer = useCallback(() => {
    if (retryTimerRef.current !== null) {
      clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
  }, []);

  const invalidatePendingRequests = useCallback(() => {
    refreshTokenRef.current += 1;
    requestAbortRef.current?.abort();
    requestAbortRef.current = null;
    clearRetryTimer();
    setLoading(false);
    return refreshTokenRef.current;
  }, [clearRetryTimer]);

  const resetDashboard = useCallback(() => {
    hasDataRef.current = false;
    setStatus(null);
    setUser(null);
    setLogStat(null);
    setQuotaDates(null);
    setTokens([]);
    setTokensTotal(0);
    setDataSavedAt(null);
    setError('');
  }, []);

  const reloadAccountStateAfterFailure = useCallback(
    async (ticket: number, failure: unknown) => {
      const failureMessage = errorMessageOf(failure);
      try {
        const [nextSession, savedAccounts] = await Promise.all([loadSession(), listAccounts()]);
        if (ticket !== refreshTokenRef.current) {
          return;
        }
        setSession(nextSession);
        setAccounts(savedAccounts);
        if (!nextSession || (session && accountIdOf(nextSession) !== accountIdOf(session))) {
          resetDashboard();
        }
        setError(failureMessage);
      } catch (reloadError) {
        if (ticket !== refreshTokenRef.current) {
          return;
        }
        requestAbortRef.current = null;
        setLoading(false);
        setSession(null);
        setAccounts([]);
        resetDashboard();
        setError(`${failureMessage}；无法刷新账号状态：${errorMessageOf(reloadError)}`);
      }
    },
    [resetDashboard, session],
  );

  const loadDashboard = useCallback(
    async (activeSession: StoredSession) => {
      const activeAccountId = accountIdOf(activeSession);
      refreshTokenRef.current += 1;
      const ticket = refreshTokenRef.current;
      requestAbortRef.current?.abort();
      const controller = new AbortController();
      requestAbortRef.current = controller;
      clearRetryTimer();
      setLoading(true);
      setError('');
      // 冷启动先铺缓存：站点限流不该让界面空着。已有数据时不用旧快照覆盖。
      if (!hasDataRef.current) {
        const cached = await readCache<DashboardSnapshot>(
          cacheKey(activeAccountId, SNAPSHOT_NAME),
        );
        if (cached && ticket === refreshTokenRef.current && !hasDataRef.current) {
          setStatus(cached.data.status);
          setUser(cached.data.user);
          setLogStat(cached.data.logStat);
          setQuotaDates(cached.data.quotaDates ?? null);
          // 旧版本缓存里可能还留着明文 key：读回来也先剥掉，卡片显示 “-”。
          setTokens(withoutTokenKeys(cached.data.tokens));
          // 旧快照没存 tokensTotal：按已缓存的这一页条数退回去，别显示 0。
          setTokensTotal(cached.data.tokensTotal ?? cached.data.tokens?.length ?? 0);
          setDataSavedAt(cached.savedAt);
        }
      }
      if (ticket !== refreshTokenRef.current) {
        return;
      }
      try {
        const client = new NewApiClient(activeSession.baseUrl, activeAccountId, controller.signal);
        const now = Math.floor(Date.now() / 1000);
        const dayAgo = now - 24 * 60 * 60;
        const [nextStatus, nextUser, nextTokensPage, nextStat, nextQuotaDates] = await Promise.all([
          client.getStatus(),
          client.getSelf(),
          // 只请求第 1 页：刷新一次就一个令牌请求，总数从响应的 total 里取。
          client.getTokensPage(1, DASHBOARD_TOKEN_PAGE_SIZE),
          client.getSelfLogStat(),
          // 服务端只提供按小时聚合的原始用量行：近一小时/近 24 小时合计、
          // 模型分布和逐小时走势都由 src/usage.ts 在客户端算。
          // 站点禁用该接口时不影响其它卡片，但限流与会话失效必须照样抛出去。
          client.getQuotaDates(dayAgo, now).catch((extraError: unknown) => {
            if (
              extraError instanceof RateLimitError ||
              extraError instanceof SessionExpiredError ||
              extraError instanceof SessionNetworkError ||
              isAbortError(extraError)
            ) {
              throw extraError;
            }
            // null 表示这一项拿不到，卡片显示 “-”，不要伪装成 0。
            return null;
          }),
        ]);
        if (ticket !== refreshTokenRef.current) {
          // 期间切了账号：这一批结果已经不属于当前界面。
          return;
        }
        // 列表只有这一页；总数优先用服务端给的 total，缺字段时退回页内条数。
        const nextTokens = nextTokensPage.items ?? [];
        const nextTokensTotal =
          typeof nextTokensPage.total === 'number' ? nextTokensPage.total : nextTokens.length;
        setStatus(nextStatus);
        setUser(nextUser);
        setTokens(nextTokens);
        setTokensTotal(nextTokensTotal);
        setLogStat(nextStat);
        setQuotaDates(nextQuotaDates);
        setDataSavedAt(null);
        hasDataRef.current = true;
        void writeCache<DashboardSnapshot>(cacheKey(activeAccountId, SNAPSHOT_NAME), {
          status: nextStatus,
          user: nextUser,
          logStat: nextStat,
          quotaDates: nextQuotaDates,
          // 缓存副本剥掉明文 key：界面用的是内存里的 nextTokens，不受影响。
          tokens: withoutTokenKeys(nextTokens),
          tokensTotal: nextTokensTotal,
        });
        // Merge into whatever is stored now: a refresh triggered by one of the
        // requests above may have rotated the tokens, and this snapshot is stale.
        const stored = await loadSessionById(activeAccountId);
        if (stored && ticket === refreshTokenRef.current) {
          const merged = { ...stored, user: nextUser };
          if (!sessionsEqual(stored, merged)) {
            const saved = await storeSession(merged, stored, { preferSessionProfile: true });
            if (saved) {
              const migrated = await migrateLegacyAccountStore();
              setSecureStorageStatus((previous) => mergeSecureStorageStatus(previous, migrated));
            }
          }
        }
      } catch (loadError) {
        if (ticket !== refreshTokenRef.current) {
          return;
        }
        controller.abort();
        if (loadError instanceof SessionExpiredError) {
          resetDashboard();
          let removalResult: boolean | null = null;
          let cleanupError: unknown = null;
          try {
            removalResult = await removeAccount(activeAccountId, activeSession);
          } catch (removeError) {
            // The UI must still leave the expired session even when local
            // metadata or secure-storage cleanup cannot complete right now.
            cleanupError = removeError;
            console.warn('Unable to remove the expired account metadata', removeError);
          }
          if (ticket !== refreshTokenRef.current) {
            return;
          }
          if (removalResult === false) {
            try {
              const [currentSession, savedAccounts] = await Promise.all([loadSession(), listAccounts()]);
              if (ticket !== refreshTokenRef.current) {
                return;
              }
              setSession(currentSession);
              setAccounts(savedAccounts);
              setError('账号状态已变化，已刷新当前登录状态。');
            } catch (reloadError) {
              if (ticket !== refreshTokenRef.current) {
                return;
              }
              setSession(null);
              setAccounts([]);
              resetDashboard();
              setError(`账号状态已变化，但当前会话无法读取：${errorMessageOf(reloadError)}`);
            }
            return;
          }
          let savedAccounts: StoredSession[] = [];
          try {
            savedAccounts = await listAccounts();
          } catch (accountListError) {
            console.warn('Unable to refresh the account list after session expiry', accountListError);
          }
          if (ticket !== refreshTokenRef.current) {
            return;
          }
          // Never put the same stale metadata session back into React state:
          // doing so restarts this effect and loops on the missing secret.
          setSession(null);
          setAccounts(savedAccounts.filter((account) => accountIdOf(account) !== activeAccountId));
          setError(
            cleanupError instanceof Error
              ? `无法清理失效会话：${cleanupError.message}`
              : loadError.message,
          );
          return;
        }
        if (loadError instanceof RateLimitError) {
          // 429 只说明这一轮被限流：保留界面上已有的（可能是缓存的）数据，稍后重试。
          setError('站点请求频率已到上限，当前显示的是上一次的数据');
          const delay = Math.min(
            loadError.retryAfterMs ?? 15_000,
            MAX_RETRY_DELAY_MS,
          );
          retryTimerRef.current = setTimeout(() => {
            retryTimerRef.current = null;
            void loadDashboard(activeSession);
          }, Math.max(delay, 3_000));
          return;
        }
        setError(loadError instanceof Error ? loadError.message : String(loadError));
      } finally {
        if (ticket === refreshTokenRef.current) {
          requestAbortRef.current = null;
          setLoading(false);
        }
      }
    },
    [clearRetryTimer, resetDashboard],
  );

  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const migrated = await migrateLegacyAccountStore();
        if (active) {
          setSecureStorageStatus((previous) => mergeSecureStorageStatus(previous, migrated));
        }
        const [sessionResult, accountsResult] = await Promise.allSettled([
          loadSession(),
          listAccounts(),
        ]);
        if (!active) {
          return;
        }
        if (accountsResult.status === 'fulfilled') {
          setAccounts(accountsResult.value);
        } else {
          setAccounts([]);
          setError(
            accountsResult.reason instanceof Error
              ? accountsResult.reason.message
              : String(accountsResult.reason),
          );
        }
        if (sessionResult.status === 'fulfilled') {
          setSession(sessionResult.value);
        } else {
          setSession(null);
          const detail =
            sessionResult.reason instanceof Error
              ? sessionResult.reason.message
              : String(sessionResult.reason);
          setError(`无法读取当前账号的安全会话：${detail}`);
        }
      } catch (bootError) {
        if (active) {
          setError(bootError instanceof Error ? bootError.message : String(bootError));
        }
      } finally {
        if (active) {
          setBooting(false);
        }
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (session) {
      void loadDashboard(session);
    }
  }, [session, loadDashboard]);

  // 回到前台时刷新：移动端进程会被挂起，定时器不可靠，靠这个事件补一次。
  useEffect(() => {
    const subscription = AppState.addEventListener('change', (next) => {
      if (next === 'active' && session) {
        void loadDashboard(session);
      }
    });
    return () => subscription.remove();
  }, [session, loadDashboard]);

  useEffect(() => {
    return () => {
      refreshTokenRef.current += 1;
      requestAbortRef.current?.abort();
      requestAbortRef.current = null;
      clearRetryTimer();
    };
  }, [clearRetryTimer]);

  const handleRefresh = useCallback(() => {
    if (!session || loading) {
      return;
    }
    void loadDashboard(session);
  }, [session, loading, loadDashboard]);

  const handleLogout = useCallback(async () => {
    const ticket = invalidatePendingRequests();
    try {
      const activeId = session ? accountIdOf(session) : null;
      if (session) {
        await new NewApiClient(session.baseUrl, activeId ?? undefined).logout();
      }
      if (activeId) {
        await clearCachePrefix(activeId);
      }
      if (ticket !== refreshTokenRef.current) {
        return;
      }
      const [nextSession, savedAccounts] = await Promise.all([loadSession(), listAccounts()]);
      if (ticket !== refreshTokenRef.current) {
        return;
      }
      setSession(nextSession);
      setAccounts(savedAccounts);
      resetDashboard();
    } catch (logoutError) {
      if (ticket !== refreshTokenRef.current) {
        return;
      }
      requestAbortRef.current = null;
      setLoading(false);
      await reloadAccountStateAfterFailure(ticket, logoutError);
    }
  }, [session, invalidatePendingRequests, reloadAccountStateAfterFailure, resetDashboard]);

  const handleLoggedIn = useCallback(async () => {
    try {
      const [stored, savedAccounts] = await Promise.all([loadSession(), listAccounts()]);
      setAddingAccount(false);
      setSession(stored);
      setAccounts(savedAccounts);
      const migrated = await migrateLegacyAccountStore();
      setSecureStorageStatus((previous) => mergeSecureStorageStatus(previous, migrated));
    } catch (loginError) {
      setError(loginError instanceof Error ? loginError.message : String(loginError));
    }
  }, []);

  const handleSwitchAccount = useCallback(
    async (accountId: string) => {
      const ticket = invalidatePendingRequests();
      resetDashboard();
      try {
        await setActiveAccount(accountId);
        if (ticket !== refreshTokenRef.current) {
          return;
        }
        const [stored, savedAccounts] = await Promise.all([loadSession(), listAccounts()]);
        if (ticket !== refreshTokenRef.current) {
          return;
        }
        setSession(stored);
        setAccounts(savedAccounts);
      } catch (switchError) {
        if (ticket !== refreshTokenRef.current) {
          return;
        }
        requestAbortRef.current = null;
        setLoading(false);
        setError(switchError instanceof Error ? switchError.message : String(switchError));
      }
    },
    [invalidatePendingRequests, resetDashboard],
  );

  const handleRemoveAccount = useCallback(
    async (accountId: string) => {
      const ticket = invalidatePendingRequests();
      resetDashboard();
      try {
        const target = (await listAccounts()).find((item) => accountIdOf(item) === accountId);
        if (ticket !== refreshTokenRef.current) {
          return;
        }
        if (target) {
          await new NewApiClient(target.baseUrl, accountId).logout();
        } else {
          await removeAccount(accountId);
        }
        await clearCachePrefix(accountId);
        if (ticket !== refreshTokenRef.current) {
          return;
        }
        const [stored, savedAccounts] = await Promise.all([loadSession(), listAccounts()]);
        if (ticket !== refreshTokenRef.current) {
          return;
        }
        setSession(stored);
        setAccounts(savedAccounts);
      } catch (removeError) {
        if (ticket !== refreshTokenRef.current) {
          return;
        }
        requestAbortRef.current = null;
        setLoading(false);
        await reloadAccountStateAfterFailure(ticket, removeError);
      }
    },
    [invalidatePendingRequests, reloadAccountStateAfterFailure, resetDashboard],
  );

  if (booting) {
    return <View style={styles.boot} />;
  }

  const secureStorageWarning = secureStorageWarningText(secureStorageStatus);

  if (!session || addingAccount) {
    return (
      <LoginForm
        onLoggedIn={handleLoggedIn}
        onCancel={addingAccount && session ? () => setAddingAccount(false) : undefined}
        notice={error}
        secureStorageWarning={secureStorageWarning}
        accounts={accounts}
        activeAccountId={session ? accountIdOf(session) : null}
        onSwitchAccount={handleSwitchAccount}
      />
    );
  }

  return (
    // 这个 key 是账号切换的唯一重挂载点：换了账号就重建整个看板子树
    // （tab 状态回到看板、占位页不残留上一个账号的界面）。MobileTabShell
    // 里再挂一个同样的 key 是多余的，删掉免得两处各说一遍。
    <MobileDashboard
      key={accountIdOf(session)}
      session={session}
      status={status}
      user={user}
      logStat={logStat}
      quotaDates={quotaDates}
      tokens={tokens}
      tokensTotal={tokensTotal}
      accounts={accounts}
      activeAccountId={accountIdOf(session)}
      loading={loading}
      error={error}
      secureStorageWarning={secureStorageWarning}
      dataSavedAt={dataSavedAt}
      rateLimit={rateLimit}
      onRefresh={handleRefresh}
      onLogout={handleLogout}
      onSwitchAccount={handleSwitchAccount}
      onRemoveAccount={handleRemoveAccount}
      onAddAccount={() => {
        setAddingAccount(true);
        setError('');
      }}
    />
  );
}

const styles = StyleSheet.create({
  boot: {
    flex: 1,
    backgroundColor: colors.background,
  },
});

export default App;
