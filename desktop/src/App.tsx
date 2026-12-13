import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, ConfigProvider, message } from 'antd';
import zhCN from 'antd/locale/zh_CN';
import { getCurrentWebviewWindow, WebviewWindow } from '@tauri-apps/api/webviewWindow';
import { listen } from '@tauri-apps/api/event';
import Dashboard from './components/Dashboard';
import FloatingBalance from './components/FloatingBalance';
import LoginCard from './components/LoginCard';
import { useSleepWatchdog } from './hooks/useSleepWatchdog';
import {
  NewApiClient,
  RateLimitError,
  SessionExpiredError,
  accountIdOf,
  getAccountsChangedSource,
  getSecureStorageStatus,
  isSameAccount,
  listAccounts,
  loadSession,
  loadSessionById,
  migrateLegacyAccountStore,
  notifyAccountsChanged,
  removeAccount,
  setActiveAccount,
  storeSession,
  sessionsEqual,
  secureStorageWarningText,
  subscribeSecureStorageStatus,
} from './api';
import type {
  AccountsChangedEvent,
  SecureStorageMigrationStatus,
  StoredSession,
} from './api';
import { cacheKey, readCache, writeCache, clearCachePrefix } from './cache';
import { subscribeRateLimit } from './rate-limit';
import type { RateLimitStatus } from './rate-limit';
import { createRequestGate, resetLoadingAfterFailedAccountSwitch } from './request-state';
import type {
  CheckinStatus,
  GroupInfo,
  LogItem,
  LogStat,
  NewApiStatus,
  QuotaDateItem,
  SelfUser,
  SubscriptionPlan,
  SubscriptionSelf,
  TokenItem,
  TopUpInfo,
  TopUpItem,
} from './types';

/** 一次成功刷新后落盘的看板快照，限流或排队时用它继续显示。 */
type DashboardSnapshot = {
  status: NewApiStatus | null;
  user: SelfUser | null;
  logStat: LogStat | null;
  tokens: TokenItem[];
  notice: string;
  groups: Record<string, GroupInfo>;
  models: string[];
  quotaDates: QuotaDateItem[];
  usageLogs: LogItem[];
  topUpInfo: TopUpInfo | null;
  topUps: TopUpItem[];
  checkin: CheckinStatus | null;
  subscriptionPlans: SubscriptionPlan[];
  subscriptionSelf: SubscriptionSelf | null;
  affCode: string;
};

const SNAPSHOT_NAME = 'dashboard';

function isAbortError(error: unknown): boolean {
  return Boolean(
    error &&
      typeof error === 'object' &&
      'name' in error &&
      (error as { name?: unknown }).name === 'AbortError',
  );
}

function readSnapshot(accountId: string): { savedAt: number; data: DashboardSnapshot } | null {
  return readCache<DashboardSnapshot>(cacheKey(accountId, SNAPSHOT_NAME));
}

function currentWindowLabel(): string | null {
  if (typeof window === 'undefined' || !('__TAURI_INTERNALS__' in window)) {
    return null;
  }
  try {
    return getCurrentWebviewWindow().label;
  } catch {
    return null;
  }
}

const CLEAN_SECURE_STORAGE_STATUS: SecureStorageMigrationStatus = {
  secureWriteFailed: false,
  cleanupPending: false,
};

function mergeSecureStorageStatus(
  previous: SecureStorageMigrationStatus,
  migrated: SecureStorageMigrationStatus,
): SecureStorageMigrationStatus {
  const shared = getSecureStorageStatus();
  return {
    ...previous,
    ...migrated,
    secureWriteFailed: migrated.secureWriteFailed || shared.secureWriteFailed,
    cleanupPending: migrated.cleanupPending || shared.cleanupPending,
    memorySessionActive: shared.memorySessionActive,
  };
}

function App({
  secureStorageStatus = CLEAN_SECURE_STORAGE_STATUS,
}: {
  secureStorageStatus?: SecureStorageMigrationStatus;
}) {
  const isBalanceWindow = currentWindowLabel() === 'balance';

  return (
    <ConfigProvider
      locale={zhCN}
      theme={{
        token: {
          colorPrimary: '#2f6fed',
          borderRadius: 8,
        },
      }}
    >
      {isBalanceWindow ? (
        <FloatingBalance secureStorageStatus={secureStorageStatus} />
      ) : (
        <MainApp secureStorageStatus={secureStorageStatus} />
      )}
    </ConfigProvider>
  );
}

function SecureStorageWarning({ status }: { status: SecureStorageMigrationStatus }) {
  const warning = secureStorageWarningText(status);
  if (!warning) {
    return null;
  }
  return (
    <Alert
      type="warning"
      showIcon
      message={warning}
      style={{ marginBottom: 12 }}
    />
  );
}

function MainApp({ secureStorageStatus }: { secureStorageStatus: SecureStorageMigrationStatus }) {
  const [migrationStatus, setMigrationStatus] = useState(() =>
    mergeSecureStorageStatus(secureStorageStatus, secureStorageStatus),
  );
  useEffect(
    () =>
      subscribeSecureStorageStatus((next) => {
        setMigrationStatus((previous) => ({
          ...previous,
          secureWriteFailed: next.secureWriteFailed,
          cleanupPending: next.cleanupPending,
          memorySessionActive: next.memorySessionActive,
        }));
      }),
    [],
  );
  const secureStorageWarning = secureStorageWarningText(migrationStatus);
  const [session, setSession] = useState<StoredSession | null>(() => loadSession());
  const [accounts, setAccounts] = useState<StoredSession[]>(() => listAccounts());
  const [addingAccount, setAddingAccount] = useState(false);
  const [status, setStatus] = useState<NewApiStatus | null>(null);
  const [user, setUser] = useState<SelfUser | null>(null);
  const [logStat, setLogStat] = useState<LogStat | null>(null);
  const [tokens, setTokens] = useState<TokenItem[]>([]);
  const [notice, setNotice] = useState('');
  const [groups, setGroups] = useState<Record<string, GroupInfo>>({});
  const [models, setModels] = useState<string[]>([]);
  const [quotaDates, setQuotaDates] = useState<QuotaDateItem[]>([]);
  const [usageLogs, setUsageLogs] = useState<LogItem[]>([]);
  const [topUpInfo, setTopUpInfo] = useState<TopUpInfo | null>(null);
  const [topUps, setTopUps] = useState<TopUpItem[]>([]);
  const [checkin, setCheckin] = useState<CheckinStatus | null>(null);
  const [subscriptionPlans, setSubscriptionPlans] = useState<SubscriptionPlan[]>([]);
  const [subscriptionSelf, setSubscriptionSelf] = useState<SubscriptionSelf | null>(null);
  const [affCode, setAffCode] = useState('');
  const [loading, setLoading] = useState(false);
  const [loadingExtras, setLoadingExtras] = useState(false);
  const [error, setError] = useState('');
  /** True once the dashboard holds real data, so a 429 can keep showing it. */
  const hasDataRef = useRef(false);
  const rateLimitRetryRef = useRef<number | null>(null);
  /** Grows while the site keeps refusing, so a ban is not probed on a fixed cadence. */
  const rateLimitBackoffRef = useRef(12_000);
  const refreshingRef = useRef(false);
  const refreshQueuedRef = useRef(false);
  /** 界面正在显示的这份数据是什么时候从站点拿到的，null 表示还没有任何数据。 */
  const [dataSavedAt, setDataSavedAt] = useState<number | null>(null);
  const [rateLimit, setRateLimit] = useState<RateLimitStatus | null>(null);
  /** 每次成功加载自增，触发落盘（effect 里读到的是已经提交的最新 state）。 */
  const [persistTick, setPersistTick] = useState(0);
  /** 跨窗口切换时对比用：监听回调里拿不到最新的 session state。 */
  const sessionRef = useRef<StoredSession | null>(loadSession());
  const eventSourceRef = useRef(getAccountsChangedSource());
  const [requestGate] = useState(createRequestGate);

  const invalidatePendingRequests = useCallback(() => {
    requestGate.invalidate();
    refreshingRef.current = false;
    refreshQueuedRef.current = false;
    if (rateLimitRetryRef.current !== null) {
      window.clearTimeout(rateLimitRetryRef.current);
      rateLimitRetryRef.current = null;
    }
  }, [requestGate]);

  const notifyAfterExpiryTransition = useCallback(() => {
    void notifyAccountsChanged({ ignoreSelf: true });
  }, []);

  useEffect(() => subscribeRateLimit(setRateLimit), []);

  useEffect(() => () => invalidatePendingRequests(), [invalidatePendingRequests]);

  /** 把缓存里的快照铺回界面。限流时界面显示的就是这份数据，并带降级提示。 */
  const applySnapshot = useCallback((snapshot: DashboardSnapshot) => {
    setStatus(snapshot.status);
    setUser(snapshot.user);
    setLogStat(snapshot.logStat);
    setTokens(snapshot.tokens);
    setNotice(snapshot.notice);
    setGroups(snapshot.groups);
    setModels(snapshot.models);
    setQuotaDates(snapshot.quotaDates);
    setUsageLogs(snapshot.usageLogs);
    setTopUpInfo(snapshot.topUpInfo);
    setTopUps(snapshot.topUps);
    setCheckin(snapshot.checkin);
    setSubscriptionPlans(snapshot.subscriptionPlans);
    setSubscriptionSelf(snapshot.subscriptionSelf);
    setAffCode(snapshot.affCode);
  }, []);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | null = null;
    void listen<AccountsChangedEvent>('accounts-changed', ({ payload }) => {
      if (disposed) {
        return;
      }
      // Expiry cleanup broadcasts after committing its local logout. Ignore
      // this window's own event even if it arrives after emit() resolves.
      if (payload?.ignoreSelf === true && payload.source === eventSourceRef.current) {
        return;
      }
      const nextAccounts = listAccounts();
      setAccounts((prev) =>
        prev.length === nextAccounts.length &&
        prev.every((item, i) => sessionsEqual(item, nextAccounts[i] ?? item))
          ? prev
          : nextAccounts,
      );
      // The window tracks which account is active; a token rotated in the
      // background is the same account, and re-rendering it would restart
      // the dashboard load that produced the write.
      const previous = sessionRef.current;
      const next = loadSession();
      sessionRef.current = next;
      if (previous && next && isSameAccount(previous, next)) {
        return;
      }
      // 另一个窗口换了账号或退出了：立即使旧请求失效，避免等待存储变更期间
      // 旧账号的响应又写回界面。
      invalidatePendingRequests();
      // 旧账号的数据（以及它的缓存降级提示）不能留在界面上。
      if (previous && !(next && isSameAccount(previous, next))) {
        resetDashboardData();
      }
      setSession(next);
    }).then((cleanup) => {
      if (disposed) {
        cleanup();
      } else {
        unlisten = cleanup;
      }
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [invalidatePendingRequests]);

  function resetDashboardData() {
    hasDataRef.current = false;
    setDataSavedAt(null);
    setStatus(null);
    setUser(null);
    setLogStat(null);
    setTokens([]);
    setNotice('');
    setGroups({});
    setModels([]);
    setQuotaDates([]);
    setUsageLogs([]);
    setTopUpInfo(null);
    setTopUps([]);
    setCheckin(null);
    setSubscriptionPlans([]);
    setSubscriptionSelf(null);
    setAffCode('');
    setError('');
  }

  const loadExtras = useCallback(async (client: NewApiClient, ticket: number) => {
    const isCurrent = () => requestGate.isCurrent(ticket);
    const ignore = (err: unknown) => {
      if (
        err instanceof SessionExpiredError ||
        err instanceof RateLimitError ||
        isAbortError(err)
      ) {
        throw err;
      }
      // 附加数据按站点能力可选加载，单项失败不阻塞看板
    };
    const setIfCurrent = <T,>(setter: (value: T) => void, value: T) => {
      if (isCurrent()) {
        setter(value);
      }
    };

    if (!isCurrent()) {
      return;
    }
    setLoadingExtras(true);
    try {
      await Promise.all([
        client.getNotice().then((value) => setIfCurrent(setNotice, value)).catch(ignore),
        client.getGroups().then((value) => setIfCurrent(setGroups, value)).catch(ignore),
        client.getUserModels().then((value) => setIfCurrent(setModels, value)).catch(ignore),
        client
          .getQuotaDates(
            Math.floor(Date.now() / 1000) - 30 * 24 * 60 * 60,
            Math.floor(Date.now() / 1000),
          )
          .then((value) => setIfCurrent(setQuotaDates, value))
          .catch(ignore),
        client
          .getUsageLogs(1, 30)
          .then((result) => setIfCurrent(setUsageLogs, result.items ?? []))
          .catch(ignore),
        client.getTopUpInfo().then((value) => setIfCurrent(setTopUpInfo, value)).catch(ignore),
        client
          .getTopUpHistory(1, 20)
          .then((result) => setIfCurrent(setTopUps, result.items ?? []))
          .catch(ignore),
        client.getCheckinStatus().then((value) => setIfCurrent(setCheckin, value)).catch(ignore),
        client
          .getSubscriptionPlans()
          .then((value) => setIfCurrent(setSubscriptionPlans, value))
          .catch(ignore),
        client
          .getSubscriptionSelf()
          .then((value) => setIfCurrent(setSubscriptionSelf, value))
          .catch(ignore),
        client.getAffCode().then((value) => setIfCurrent(setAffCode, value)).catch(ignore),
      ]);
    } finally {
      if (isCurrent()) {
        setLoadingExtras(false);
      }
    }
  }, [requestGate]);

  const loadDashboard = useCallback(async () => {
    if (!session) {
      return;
    }
    if (refreshingRef.current) {
      refreshQueuedRef.current = true;
      return;
    }
    invalidatePendingRequests();
    const { ticket, signal } = requestGate.begin();
    refreshingRef.current = true;
    setLoading(true);
    setLoadingExtras(false);
    setError('');
    const activeAccountId = accountIdOf(session);
    // 冷启动先铺缓存：还没有任何数据时，站点限流不该让界面空着。
    if (!hasDataRef.current) {
      const cached = readSnapshot(activeAccountId);
      if (cached) {
        applySnapshot(cached.data);
        setDataSavedAt(cached.savedAt);
      }
    }
    let activeClient: NewApiClient | null = null;
    try {
      activeClient = new NewApiClient(session.baseUrl, activeAccountId, signal);
      const [nextStatus, nextUser, nextTokens, nextStat] = await Promise.all([
        activeClient.getStatus(),
        activeClient.getSelf(),
        activeClient.getTokens(),
        activeClient.getSelfLogStat(),
      ]);
      if (!requestGate.isCurrent(ticket)) {
        return;
      }
      setStatus(nextStatus);
      setUser(nextUser);
      setTokens(nextTokens);
      setLogStat(nextStat);
      hasDataRef.current = true;
      setDataSavedAt(null);
      rateLimitBackoffRef.current = 12_000;
      await loadExtras(activeClient, ticket);
      if (!requestGate.isCurrent(ticket)) {
        return;
      }
      // Merge into the stored session only if it has not changed since the
      // read: a refresh or another window may have rotated tokens or re-logged in.
      const stored = loadSessionById(activeAccountId);
      if (stored) {
        const merged = { ...stored, user: nextUser };
        if (!sessionsEqual(stored, merged)) {
          const saved = await storeSession(merged, stored, { preferSessionProfile: true });
          if (saved) {
            const migrated = await migrateLegacyAccountStore();
            setMigrationStatus((previous) => mergeSecureStorageStatus(previous, migrated));
          }
        }
      }
      if (!requestGate.isCurrent(ticket)) {
        return;
      }
      // 记号推进后，下面的 effect 会把这个账号的新快照写进磁盘缓存。
      setPersistTick((t) => t + 1);
    } catch (loadError) {
      if (!requestGate.isCurrent(ticket)) {
        return;
      }
      activeClient?.cancelPendingRequests();
      if (isAbortError(loadError)) {
        return;
      }
      if (loadError instanceof SessionExpiredError) {
        resetDashboardData();
        let removalResult: boolean | null = null;
        let cleanupError: unknown = null;
        try {
          // This window is deliberately transitioning to logged-out. Suppress
          // the normal auto-switch event so another account cannot replace the
          // stale session before the state transition below commits.
          removalResult = await removeAccount(activeAccountId, session, { notify: false });
        } catch (error) {
          // Missing secure material must not trap the window in a reload loop,
          // even when local metadata cleanup cannot complete right now.
          cleanupError = error;
          console.warn('Unable to remove the expired account metadata', error);
        }
        if (!requestGate.isCurrent(ticket)) {
          return;
        }
        if (removalResult === false) {
          let currentSession: StoredSession | null = null;
          let savedAccounts: StoredSession[] = [];
          try {
            currentSession = loadSession();
          } catch (reloadError) {
            console.warn('Unable to reload the current session after a lost cleanup CAS', reloadError);
          }
          try {
            savedAccounts = listAccounts();
          } catch (reloadError) {
            console.warn('Unable to reload accounts after a lost cleanup CAS', reloadError);
          }
          if (!requestGate.isCurrent(ticket)) {
            return;
          }
          sessionRef.current = currentSession;
          setSession(currentSession);
          setAccounts(savedAccounts);
          setError(
            currentSession
              ? '账号状态已变化，已刷新当前登录状态。'
              : '账号状态已变化，但当前会话无法读取。',
          );
          notifyAfterExpiryTransition();
          return;
        }
        let savedAccounts: StoredSession[] = [];
        try {
          savedAccounts = listAccounts();
        } catch (error) {
          console.warn('Unable to refresh the account list after session expiry', error);
        }
        if (!requestGate.isCurrent(ticket)) {
          return;
        }
        // Do not write the stale metadata session back into state: the effect
        // would immediately retry the same unreadable secret forever.
        sessionRef.current = null;
        setSession(null);
        setAccounts(savedAccounts.filter((account) => accountIdOf(account) !== activeAccountId));
        setError(
          cleanupError instanceof Error
            ? `无法清理失效会话：${cleanupError.message}`
            : loadError.message,
        );
        notifyAfterExpiryTransition();
        return;
      }
      if (loadError instanceof RateLimitError) {
        // 429 只说明这一轮刷新被限流，看板里已有的数据仍然准确：保留它并稍后重试
        if (hasDataRef.current) {
          message.warning('站点接口限流（429），已保留上一次数据，稍后自动重试');
        }
        // 连缓存都没有时也继续重试，直到真正拿到数据为止
        scheduleRateLimitRetry(loadError.retryAfterMs);
        return;
      }
      setError(loadError instanceof Error ? loadError.message : String(loadError));
    } finally {
      if (requestGate.isCurrent(ticket)) {
        requestGate.finish(ticket);
        refreshingRef.current = false;
        const stillLoggedIn = Boolean(loadSession());
        if (refreshQueuedRef.current && stillLoggedIn) {
          refreshQueuedRef.current = false;
          void loadDashboard();
        } else {
          refreshQueuedRef.current = false;
          setLoading(false);
        }
      }
    }
  }, [session, invalidatePendingRequests, notifyAfterExpiryTransition, requestGate]);

  // 每次成功刷新后把看板快照落盘；下次冷启动或限流时用它顶着。
  useEffect(() => {
    if (!session || persistTick === 0) {
      return;
    }
    const snapshot: DashboardSnapshot = {
      status,
      user,
      logStat,
      tokens,
      notice,
      groups,
      models,
      quotaDates,
      usageLogs,
      topUpInfo,
      topUps,
      checkin,
      subscriptionPlans,
      subscriptionSelf,
      affCode,
    };
    writeCache(cacheKey(accountIdOf(session), SNAPSHOT_NAME), snapshot);
  }, [
    persistTick,
    session,
    status,
    user,
    logStat,
    tokens,
    notice,
    groups,
    models,
    quotaDates,
    usageLogs,
    topUpInfo,
    topUps,
    checkin,
    subscriptionPlans,
    subscriptionSelf,
    affCode,
  ]);

  function scheduleRateLimitRetry(retryAfterMs: number | null) {
    if (!loadSession() || rateLimitRetryRef.current !== null) {
      return;
    }
    // 服务端给了 Retry-After 就照它的时间等，否则用客户端自己的退避节奏。
    const delay =
      retryAfterMs !== null ? Math.max(retryAfterMs, 3_000) : rateLimitBackoffRef.current;
    rateLimitRetryRef.current = window.setTimeout(() => {
      rateLimitRetryRef.current = null;
      if (loadSession()) {
        void loadDashboard();
      }
    }, Math.min(delay, 120_000));
    // Still limited? Ask again later, not again soon.
    rateLimitBackoffRef.current = Math.min(rateLimitBackoffRef.current * 2, 60_000);
  }

  useEffect(() => {
    if (session) {
      // A different account is a different quota bucket: start over politely.
      rateLimitBackoffRef.current = 12_000;
      void loadDashboard();
    } else if (rateLimitRetryRef.current !== null) {
      window.clearTimeout(rateLimitRetryRef.current);
      rateLimitRetryRef.current = null;
    }
    return () => {
      if (rateLimitRetryRef.current !== null) {
        window.clearTimeout(rateLimitRetryRef.current);
        rateLimitRetryRef.current = null;
      }
    };
  }, [session, loadDashboard]);

  useSleepWatchdog({
    onResume: () => {
      if (session) {
        void loadDashboard();
      }
    },
  });

  useEffect(() => {
    sessionRef.current = session;
  }, [session]);

  function handleLoggedIn() {
    invalidatePendingRequests();
    setAddingAccount(false);
    const next = loadSession();
    sessionRef.current = next;
    setSession(next);
    setAccounts(listAccounts());
    void migrateLegacyAccountStore().then((migrated) => {
      setMigrationStatus((previous) => mergeSecureStorageStatus(previous, migrated));
    });
  }

  function handleCancelAddAccount() {
    setAddingAccount(false);
    setError('');
  }

  function handleAddAccount() {
    setAddingAccount(true);
    setError('');
  }

  async function handleSwitchAccount(accountId: string) {
    invalidatePendingRequests();
    const ticket = requestGate.currentTicket();
    try {
      await setActiveAccount(accountId);
      if (!requestGate.isCurrent(ticket)) {
        return;
      }
      resetDashboardData();
      const next = loadSession();
      sessionRef.current = next;
      setSession(next);
      setAccounts(listAccounts());
    } catch (switchError) {
      if (!requestGate.isCurrent(ticket)) {
        return;
      }
      resetLoadingAfterFailedAccountSwitch(
        requestGate,
        refreshingRef,
        refreshQueuedRef,
        setLoading,
        setLoadingExtras,
      );
      if (!isAbortError(switchError)) {
        setError(switchError instanceof Error ? switchError.message : String(switchError));
      }
    }
  }

  async function handleRemoveAccount(accountId: string) {
    invalidatePendingRequests();
    const ticket = requestGate.currentTicket();
    try {
      const target = listAccounts().find((item) => accountIdOf(item) === accountId);
      if (target) {
        await new NewApiClient(target.baseUrl, accountId).logout();
      } else {
        await removeAccount(accountId);
      }
      clearCachePrefix(accountId);
      if (!requestGate.isCurrent(ticket)) {
        return;
      }
      resetDashboardData();
      const next = loadSession();
      sessionRef.current = next;
      setSession(next);
      setAccounts(listAccounts());
    } catch (removeError) {
      if (!requestGate.isCurrent(ticket)) {
        return;
      }
      resetLoadingAfterFailedAccountSwitch(
        requestGate,
        refreshingRef,
        refreshQueuedRef,
        setLoading,
        setLoadingExtras,
      );
      if (!isAbortError(removeError)) {
        setError(removeError instanceof Error ? removeError.message : String(removeError));
      }
    }
  }

  async function handleOpenFloatingWindow() {
    try {
      const existing = await WebviewWindow.getByLabel('balance');
      if (existing) {
        await existing.show();
        await existing.setAlwaysOnTop(true);
        return;
      }
      const floatingWindow = new WebviewWindow('balance', {
        url: 'index.html',
        width: 260,
        height: 126,
        resizable: false,
        decorations: false,
        transparent: true,
        alwaysOnTop: true,
        skipTaskbar: true,
        title: 'NewApiApp Balance',
      });
      floatingWindow.once('tauri://error', (event) => {
        message.error(`Failed to open floating window: ${String(event.payload)}`);
      });
    } catch (openError) {
      message.error(openError instanceof Error ? openError.message : String(openError));
    }
  }

  if (!session || addingAccount) {
    return (
      <>
        {secureStorageWarning ? (
          <div
            style={{
              position: 'fixed',
              top: 16,
              left: '50%',
              transform: 'translateX(-50%)',
              width: 'min(640px, calc(100% - 32px))',
              zIndex: 2000,
            }}
          >
            <SecureStorageWarning status={migrationStatus} />
          </div>
        ) : null}
        <LoginCard
          onLoggedIn={handleLoggedIn}
          onCancel={addingAccount && session ? handleCancelAddAccount : undefined}
          notice={error}
          accounts={accounts}
          activeAccountId={session ? accountIdOf(session) : null}
          onSwitchAccount={handleSwitchAccount}
        />
      </>
    );
  }

  return (
    <>
      {secureStorageWarning ? <SecureStorageWarning status={migrationStatus} /> : null}
      <Dashboard
      session={session}
      accounts={accounts}
      activeAccountId={accountIdOf(session)}
      status={status}
      user={user}
      logStat={logStat}
      tokens={tokens}
      notice={notice}
      groups={groups}
      models={models}
      quotaDates={quotaDates}
      usageLogs={usageLogs}
      topUpInfo={topUpInfo}
      topUps={topUps}
      checkin={checkin}
      subscriptionPlans={subscriptionPlans}
      subscriptionSelf={subscriptionSelf}
      affCode={affCode}
      loading={loading}
      loadingExtras={loadingExtras}
      error={error}
      dataSavedAt={dataSavedAt}
      rateLimit={rateLimit}
      onRefresh={() => void loadDashboard()}
      onSwitchAccount={handleSwitchAccount}
      onRemoveAccount={handleRemoveAccount}
      onAddAccount={handleAddAccount}
      onOpenFloatingWindow={() => void handleOpenFloatingWindow()}
      />
    </>
  );
}

export default App;
