import { useCallback, useEffect, useRef, useState } from 'react';
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow';
import { listen } from '@tauri-apps/api/event';
import { Button, Dropdown, Space, Spin, Typography } from 'antd';
import type { MenuProps } from 'antd';
import { CheckOutlined, CloseOutlined, ReloadOutlined, UserOutlined } from '@ant-design/icons';
import {
  NewApiClient,
  RateLimitError,
  accountIdOf,
  formatQuota,
  getSecureStorageStatus,
  hostOf,
  isSameAccount,
  listAccounts,
  loadSession,
  sessionsEqual,
  setActiveAccount,
  secureStorageWarningText,
  subscribeSecureStorageStatus,
} from '../api';
import type { SecureStorageMigrationStatus, StoredSession } from '../api';
import type { NewApiStatus, SelfUser } from '../types';
import { useSleepWatchdog } from '../hooks/useSleepWatchdog';
import FittedText from './FittedText';
import { cacheKey, formatCacheAge, readCache, writeCache } from '../cache';
import { subscribeRateLimit } from '../rate-limit';
import type { RateLimitStatus } from '../rate-limit';
import {
  cancelPendingRequestsForCurrentTicket,
  createRequestGate,
  resetLoadingAfterFailedAccountSwitch,
} from '../request-state';

const REFRESH_INTERVAL_MS = 30000;

function isAbortError(error: unknown): boolean {
  return Boolean(
    error &&
      typeof error === 'object' &&
      'name' in error &&
      (error as { name?: unknown }).name === 'AbortError',
  );
}

/** 浮动窗只需要余额和站点信息，缓存也只存这两个。 */
type BalanceSnapshot = {
  status: NewApiStatus | null;
  user: SelfUser | null;
};

const SNAPSHOT_NAME = 'balance';

export default function FloatingBalance({
  secureStorageStatus,
}: {
  secureStorageStatus: SecureStorageMigrationStatus;
}) {
  const [migrationStatus, setMigrationStatus] = useState(() => {
    const shared = getSecureStorageStatus();
    return {
      ...secureStorageStatus,
      secureWriteFailed: secureStorageStatus.secureWriteFailed || shared.secureWriteFailed,
      cleanupPending: secureStorageStatus.cleanupPending || shared.cleanupPending,
      memorySessionActive: shared.memorySessionActive,
    };
  });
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
  const [status, setStatus] = useState<NewApiStatus | null>(null);
  const [user, setUser] = useState<SelfUser | null>(session?.user ?? null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [dataSavedAt, setDataSavedAt] = useState<number | null>(null);
  const [rateLimit, setRateLimit] = useState<RateLimitStatus | null>(null);
  const refreshingRef = useRef(false);
  const refreshQueuedRef = useRef(false);
  /** 已经有实时数据时不再用缓存铺底，否则每轮轮询会闪一下旧值。 */
  const hasDataRef = useRef(false);
  const sessionRef = useRef<StoredSession | null>(session);
  const [requestGate] = useState(createRequestGate);

  const invalidatePendingRequests = useCallback(() => {
    requestGate.invalidate();
    refreshingRef.current = false;
    refreshQueuedRef.current = false;
  }, [requestGate]);

  useEffect(() => subscribeRateLimit(setRateLimit), []);

  useEffect(() => () => invalidatePendingRequests(), [invalidatePendingRequests]);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | null = null;
    void listen('accounts-changed', () => {
      if (disposed) {
        return;
      }
      const previous = sessionRef.current;
      const next = loadSession();
      const nextAccounts = listAccounts();
      const sameAccount = Boolean(previous && next && isSameAccount(previous, next));
      if (!sameAccount) {
        invalidatePendingRequests();
        hasDataRef.current = false;
        setStatus(null);
        setDataSavedAt(null);
        setError('');
      }
      sessionRef.current = next;
      setAccounts((prev) =>
        prev.length === nextAccounts.length &&
        prev.every((item, i) => sessionsEqual(item, nextAccounts[i] ?? item))
          ? prev
          : nextAccounts,
      );
      // Same account with a rotated token must not restart the polling timer.
      setSession((prev) => (prev && next && isSameAccount(prev, next) ? prev : next));
      setUser(next?.user ?? null);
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

  useEffect(() => {
    sessionRef.current = session;
  }, [session]);

  const load = useCallback(async () => {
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
    setError('');
    // 冷启动或第一次被限流时，先把上次的余额顶上去，窗口不空。
    if (!hasDataRef.current) {
      const cached = readCache<BalanceSnapshot>(cacheKey(accountIdOf(session), SNAPSHOT_NAME));
      if (cached?.data) {
        setStatus(cached.data.status);
        setUser(cached.data.user);
        setDataSavedAt(cached.savedAt);
      }
    }
    let client: NewApiClient | null = null;
    try {
      client = new NewApiClient(session.baseUrl, accountIdOf(session), signal);
      const [nextStatus, nextUser] = await Promise.all([client.getStatus(), client.getSelf()]);
      if (!requestGate.isCurrent(ticket)) {
        return;
      }
      setStatus(nextStatus);
      setUser(nextUser);
      setDataSavedAt(null);
      hasDataRef.current = true;
      writeCache(cacheKey(accountIdOf(session), SNAPSHOT_NAME), {
        status: nextStatus,
        user: nextUser,
      });
    } catch (loadError) {
      if (!cancelPendingRequestsForCurrentTicket(requestGate, ticket, client)) {
        return;
      }
      if (isAbortError(loadError)) {
        return;
      }
      if (loadError instanceof RateLimitError) {
        // 浮动窗很小，限流时只留一行提示，数字继续显示上一次的结果
        const seconds = loadError.retryAfterMs ? Math.ceil(loadError.retryAfterMs / 1000) : null;
        setError(seconds ? `限流，${seconds} 秒后重试` : '限流，稍后重试');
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
          void load();
        } else {
          refreshQueuedRef.current = false;
          setLoading(false);
        }
      }
    }
  }, [session, invalidatePendingRequests, requestGate]);

  useEffect(() => {
    void load();
    const timer = window.setInterval(() => void load(), REFRESH_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [load]);

  useSleepWatchdog({
    onResume: () => {
      void load();
    },
  });

  const handleClose = useCallback(async () => {
    const current = getCurrentWebviewWindow();
    try {
      await current.close();
    } catch {
      // 某些平台上 close 可能被拒绝，退一步隐藏窗口，保证按钮一定有反应
      try {
        await current.hide();
      } catch {
        // 隐藏也失败时不再抛出，窗口仍可通过任务栏恢复
      }
    }
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        void handleClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleClose]);

  const accountItems: MenuProps['items'] = accounts.map((account) => {
    const id = accountIdOf(account);
    const isActive = Boolean(session && accountIdOf(session) === id);
    return {
      key: id,
      label: (
        <div className="floating-account-item">
          <span>{account.user?.display_name || account.user?.username || hostOf(account.baseUrl)}</span>
          <span className="floating-account-host">{hostOf(account.baseUrl)}</span>
        </div>
      ),
      icon: isActive ? <CheckOutlined /> : null,
    };
  });

  async function handleAccountSwitch(accountId: string) {
    invalidatePendingRequests();
    const ticket = requestGate.currentTicket();
    try {
      await setActiveAccount(accountId);
      if (!requestGate.isCurrent(ticket)) {
        return;
      }
      hasDataRef.current = false;
      const next = loadSession();
      sessionRef.current = next;
      setAccounts(listAccounts());
      setSession(next);
      setUser(next?.user ?? null);
      setDataSavedAt(null);
    } catch (switchError) {
      if (!requestGate.isCurrent(ticket)) {
        return;
      }
      resetLoadingAfterFailedAccountSwitch(
        requestGate,
        refreshingRef,
        refreshQueuedRef,
        setLoading,
      );
      if (!isAbortError(switchError)) {
        setError(switchError instanceof Error ? switchError.message : String(switchError));
      }
    }
  }

  if (!session) {
    return (
      <div className="floating-root" data-tauri-drag-region>
        {secureStorageWarning ? (
          <Typography.Text type="warning" className="floating-error">
            {secureStorageWarning}
          </Typography.Text>
        ) : null}
        <Typography.Text type="secondary">未登录</Typography.Text>
        <Button size="small" type="text" onClick={() => void handleClose()}>
          关闭
        </Button>
      </div>
    );
  }

  return (
    <div className="floating-root" data-tauri-drag-region>
      <div className="floating-head">
        <Dropdown
          menu={{ items: accountItems, onClick: ({ key }) => void handleAccountSwitch(key) }}
          trigger={['click']}
        >
          <Button size="small" type="text" icon={<UserOutlined />} className="floating-account-button">
            <span className="floating-title">
              {user?.display_name || user?.username || '余额'}
            </span>
          </Button>
        </Dropdown>
        <Space size={4}>
          <Button
            size="small"
            type="text"
            icon={<ReloadOutlined />}
            onClick={() => void load()}
            loading={loading}
          />
          <Button
            size="small"
            type="text"
            icon={<CloseOutlined />}
            onClick={() => void handleClose()}
          />
        </Space>
      </div>
      {secureStorageWarning ? (
        <Typography.Text type="warning" className="floating-error">
          {secureStorageWarning}
        </Typography.Text>
      ) : null}
      {error ? (
        <Typography.Text type="danger" className="floating-error">
          {error}
        </Typography.Text>
      ) : null}
      {dataSavedAt !== null ? (
        <Typography.Text type="warning" className="floating-error">
          缓存 {formatCacheAge(dataSavedAt)}
          {rateLimit?.limited && rateLimit.retryInMs
            ? ` · ${Math.ceil(rateLimit.retryInMs / 1000)}s 后重试`
            : ''}
        </Typography.Text>
      ) : null}
      <div className="floating-metrics">
        <div className="floating-value">
          {loading && !user ? (
            <Spin size="small" />
          ) : (
            <FittedText text={formatQuota(user?.quota ?? 0, status)} />
          )}
        </div>
        <Typography.Text type="secondary" className="floating-sub">
          已用 {formatQuota(user?.used_quota ?? 0, status)}
        </Typography.Text>
      </div>
    </div>
  );
}
