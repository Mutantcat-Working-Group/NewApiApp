import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import Clipboard from '@react-native-clipboard/clipboard';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  NewApiClient,
  RateLimitError,
  accountIdOf,
  isPermissionError,
} from '../api';
import type { StoredSession } from '../api';
import { cacheKey, formatCacheAge, readCache, writeCache } from '../cache';
import { formatNumber } from '../format';
import type { PageResult, TokenItem, TokenPayload } from '../types';
import { colors, radius, spacing } from '../theme';
import KeyFormModal from './KeyFormModal';
import LoadMoreFooter from './LoadMoreFooter';

/** 一页 20 条；绝不为了“一次看完”连发多页。 */
const PAGE_SIZE = 20;
const CACHE_NAME = 'keys:page1';

/** 缓存里只存第 1 页成功的响应，限流时用来铺底。 */
export type KeysCachePage = {
  items: TokenItem[];
  total: number;
};

type LoadMode = 'initial' | 'more' | 'refresh';

type KeyScope = {
  accountId: string;
  controller: AbortController;
  client: NewApiClient;
};

type Flight = {
  scope: KeyScope;
  page: number;
  promise: Promise<PageResult<TokenItem>>;
};

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isAbortError(error: unknown): boolean {
  return Boolean(
    error &&
      typeof error === 'object' &&
      'name' in error &&
      (error as { name?: unknown }).name === 'AbortError',
  );
}

/** 服务端返回的是打了码的 key，这里再收一次，避免长串把卡片撑破。 */
function maskKey(key: string | undefined): string {
  if (!key) {
    return '-';
  }
  if (key.length <= 12) {
    return key;
  }
  return `${key.slice(0, 8)}...${key.slice(-4)}`;
}

function formatExpiry(timestamp: number | undefined): string {
  if (!timestamp || timestamp <= 0) {
    return '永久';
  }
  const date = new Date(timestamp * 1000);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(
    date.getDate(),
  )}`;
}

function itemLabel(item: TokenItem): string {
  return item.name || `密钥 #${item.id}`;
}

/** 追加时按 id 去重：翻页间隙新建或删除会让列表错位。 */
function appendItems(current: TokenItem[], incoming: TokenItem[]): TokenItem[] {
  const seen = new Set(current.map(item => item.id));
  return [...current, ...incoming.filter(item => !seen.has(item.id))];
}

function degradedText(
  savedAt: number | null,
  retryAfterMs: number | null,
): string {
  const parts = ['站点请求频率已到上限'];
  parts.push(
    savedAt === null
      ? '已保留当前数据'
      : `显示的是 ${formatCacheAge(savedAt)}缓存的数据`,
  );
  const seconds = retryAfterMs ? Math.ceil(retryAfterMs / 1000) : null;
  parts.push(seconds ? `约 ${seconds} 秒后重试` : '稍后重试');
  return parts.join('，');
}

export type KeysScreenProps = {
  session: StoredSession;
};

/**
 * 密钥管理页。请求预算规则：
 * - 每个挂载实例只建一个客户端，用一个 AbortController 统一取消；
 * - 挂载只拉第 1 页，翻页必须手动点“加载更多”；
 * - 刷新、开关、删除、新建之后只重拉第 1 页；
 * - 同一页在飞行中的请求直接复用，切账号/卸载后的迟到响应一律丢弃。
 */
export default function KeysScreen({ session }: KeysScreenProps) {
  const insets = useSafeAreaInsets();
  const baseUrl = session.baseUrl;
  const accountId = accountIdOf(session);

  const scope = useMemo<KeyScope>(() => {
    const controller = new AbortController();
    return {
      accountId,
      controller,
      client: new NewApiClient(baseUrl, accountId, controller.signal),
    };
  }, [baseUrl, accountId]);

  const scopeRef = useRef<KeyScope | null>(null);
  const flightRef = useRef<Flight | null>(null);

  const [items, setItems] = useState<TokenItem[]>([]);
  const [page, setPage] = useState(0);
  const [total, setTotal] = useState(0);
  const [initialLoading, setInitialLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [mutating, setMutating] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [feedback, setFeedback] = useState('');
  const [forbidden, setForbidden] = useState(false);
  const [formOpen, setFormOpen] = useState(false);

  const itemsRef = useRef<TokenItem[]>([]);
  useEffect(() => {
    itemsRef.current = items;
  }, [items]);

  const loadPage = useCallback(
    async (target: KeyScope, nextPage: number, mode: LoadMode) => {
      const isStale = () => scopeRef.current !== target;
      const request = () => {
        const flight = flightRef.current;
        if (flight && flight.scope === target && flight.page === nextPage) {
          return flight.promise;
        }
        const promise = target.client.getTokensPage(nextPage, PAGE_SIZE);
        const entry: Flight = { scope: target, page: nextPage, promise };
        flightRef.current = entry;
        const settle = () => {
          if (flightRef.current === entry) {
            flightRef.current = null;
          }
        };
        // 两个分支都要挂上，否则被丢弃的请求会变成未处理的 rejection。
        promise.then(settle, settle);
        return promise;
      };

      if (mode === 'initial') {
        setInitialLoading(true);
      }
      if (mode === 'more') {
        setLoadingMore(true);
      }
      if (mode === 'refresh') {
        setRefreshing(true);
      }
      if (mode !== 'more') {
        setError('');
      }

      try {
        const result = await request();
        if (isStale()) {
          return;
        }
        const nextItems = result.items ?? [];
        const nextTotal =
          typeof result.total === 'number' ? result.total : nextItems.length;
        setItems(current =>
          mode === 'more' ? appendItems(current, nextItems) : nextItems,
        );
        setPage(nextPage);
        setTotal(nextTotal);
        setForbidden(false);
        setNotice('');
        if (nextPage === 1) {
          // 只缓存成功的第一页：它是所有操作之后都要回到的那一页。
          void writeCache<KeysCachePage>(
            cacheKey(target.accountId, CACHE_NAME),
            {
              items: nextItems,
              total: nextTotal,
            },
          );
        }
      } catch (cause) {
        if (isStale() || isAbortError(cause)) {
          return;
        }
        if (cause instanceof RateLimitError) {
          // 限流只代表这一轮没拿到数据：保留界面上的内容，最多补一份缓存。
          let savedAt: number | null = null;
          if (nextPage === 1) {
            const cached = await readCache<KeysCachePage>(
              cacheKey(target.accountId, CACHE_NAME),
            );
            if (isStale()) {
              return;
            }
            if (cached && itemsRef.current.length === 0) {
              const cachedItems = cached.data?.items ?? [];
              savedAt = cached.savedAt;
              setItems(cachedItems);
              setPage(1);
              setTotal(
                typeof cached.data?.total === 'number'
                  ? cached.data.total
                  : cachedItems.length,
              );
            }
          }
          setNotice(degradedText(savedAt, cause.retryAfterMs));
        } else if (isPermissionError(cause)) {
          setForbidden(true);
          setError('站点拒绝访问');
        } else {
          setError(messageOf(cause));
        }
      } finally {
        if (!isStale()) {
          setInitialLoading(false);
          setLoadingMore(false);
          setRefreshing(false);
        }
      }
    },
    [],
  );

  // 新 scope（首次挂载或换账号）清空旧界面重新拉第 1 页；离开时中断在途请求。
  useEffect(() => {
    scopeRef.current = scope;
    flightRef.current = null;
    setItems([]);
    setPage(0);
    setTotal(0);
    setError('');
    setNotice('');
    setFeedback('');
    setForbidden(false);
    setFormOpen(false);
    setInitialLoading(true);
    void loadPage(scope, 1, 'initial');
    return () => {
      scope.controller.abort();
      if (scopeRef.current === scope) {
        scopeRef.current = null;
      }
      if (flightRef.current?.scope === scope) {
        flightRef.current = null;
      }
    };
  }, [scope, loadPage]);

  const currentScope = () => scopeRef.current;

  function handleRefresh() {
    const target = currentScope();
    if (!target) {
      return;
    }
    void loadPage(target, 1, 'refresh');
  }

  function handleLoadMore() {
    const target = currentScope();
    if (!target || loadingMore || initialLoading) {
      return;
    }
    if (itemsRef.current.length >= total) {
      return;
    }
    void loadPage(target, page + 1, 'more');
  }

  function handleActionError(cause: unknown, prefix: string): void {
    if (isPermissionError(cause)) {
      setForbidden(true);
      setError('站点拒绝访问');
      return;
    }
    if (cause instanceof RateLimitError) {
      setNotice(degradedText(null, cause.retryAfterMs));
      return;
    }
    setError(`${prefix}：${messageOf(cause)}`);
  }

  async function copyKey(item: TokenItem) {
    const target = currentScope();
    if (!target) {
      return;
    }
    setFeedback('');
    try {
      // 明文 key 需要单独请求（关键路由），只在用户点复制时发一次。
      const key = await target.client.getTokenKey(item.id);
      Clipboard.setString(key);
      setFeedback(`已复制「${itemLabel(item)}」的密钥`);
    } catch (cause) {
      setFeedback(`复制失败：${messageOf(cause)}`);
    }
  }

  async function toggleStatus(item: TokenItem) {
    const target = currentScope();
    if (!target || forbidden) {
      return;
    }
    setMutating(true);
    try {
      await target.client.updateTokenStatus(item.id, item.status === 1 ? 2 : 1);
      await loadPage(target, 1, 'refresh');
    } catch (cause) {
      handleActionError(cause, '切换状态失败');
    } finally {
      setMutating(false);
    }
  }

  async function removeToken(item: TokenItem) {
    const target = currentScope();
    if (!target || forbidden) {
      return;
    }
    setMutating(true);
    try {
      await target.client.deleteToken(item.id);
      await loadPage(target, 1, 'refresh');
    } catch (cause) {
      handleActionError(cause, '删除失败');
    } finally {
      setMutating(false);
    }
  }

  function confirmDelete(item: TokenItem) {
    if (forbidden || mutating) {
      return;
    }
    Alert.alert(
      '删除密钥',
      `删除「${itemLabel(item)}」后无法恢复，确定继续吗？`,
      [
        { text: '取消', style: 'cancel' },
        {
          text: '删除',
          style: 'destructive',
          onPress: () => void removeToken(item),
        },
      ],
    );
  }

  async function handleCreate(payload: TokenPayload) {
    const target = currentScope();
    if (!target) {
      throw new Error('页面已关闭，请重新进入后再试');
    }
    try {
      await target.client.createToken(payload);
    } catch (cause) {
      if (isPermissionError(cause)) {
        setForbidden(true);
        setError('站点拒绝访问');
      }
      // 交给弹窗展示，并保持打开状态。
      throw cause instanceof Error ? cause : new Error(messageOf(cause));
    }
    setFormOpen(false);
    await loadPage(target, 1, 'refresh');
  }

  const hasMore = items.length > 0 && items.length < total;
  const showEmptyState = !initialLoading && items.length === 0;
  const actionDisabled = forbidden || mutating;

  return (
    <View style={styles.root}>
      <ScrollView
        style={styles.flex}
        contentContainerStyle={[
          styles.content,
          // 底部安全区归标签栏：这里只留视觉留白。
          { paddingTop: insets.top + spacing.lg, paddingBottom: spacing.xl },
        ]}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={handleRefresh}
            tintColor={colors.primary}
          />
        }
      >
        <View style={styles.header}>
          <View style={styles.headerText}>
            <Text style={styles.title}>密钥</Text>
            <Text style={styles.subtitle} numberOfLines={1}>
              共 {total || items.length} 个 · 分组{' '}
              {session.user?.group || 'default'}
            </Text>
          </View>
          <Pressable
            testID="keys-create"
            accessibilityRole="button"
            accessibilityLabel="新建密钥"
            accessibilityState={{ disabled: actionDisabled }}
            disabled={actionDisabled}
            onPress={() => {
              if (actionDisabled) {
                return;
              }
              setFeedback('');
              setFormOpen(true);
            }}
            style={({ pressed }) => [
              styles.createButton,
              pressed && styles.createButtonPressed,
              actionDisabled && styles.disabledButton,
            ]}
          >
            <Text style={styles.createButtonText}>+ 新建</Text>
          </Pressable>
        </View>

        {forbidden ? (
          <View
            style={[styles.banner, styles.bannerDanger]}
            testID="keys-forbidden"
          >
            <Text style={styles.bannerDangerTitle}>站点拒绝访问</Text>
            <Text style={styles.bannerText}>
              当前账号没有密钥管理权限，写操作已禁用。
            </Text>
          </View>
        ) : null}

        {notice ? (
          <View
            style={[styles.banner, styles.bannerWarning]}
            testID="keys-notice"
          >
            <Text style={styles.bannerWarningTitle}>已降级显示</Text>
            <Text style={styles.bannerText}>{notice}</Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="重试"
              onPress={handleRefresh}
              style={styles.bannerAction}
            >
              <Text style={styles.bannerActionText}>重试</Text>
            </Pressable>
          </View>
        ) : null}

        {feedback ? (
          <View
            style={[styles.banner, styles.bannerInfo]}
            testID="keys-feedback"
          >
            <Text style={styles.bannerInfoText}>{feedback}</Text>
          </View>
        ) : null}

        {error && items.length > 0 ? (
          <View
            style={[styles.banner, styles.bannerDanger]}
            testID="keys-error"
          >
            <Text style={styles.bannerDangerTitle}>{error}</Text>
          </View>
        ) : null}

        {initialLoading ? (
          <View style={styles.loading} testID="keys-loading">
            <ActivityIndicator color={colors.primary} />
            <Text style={styles.loadingText}>正在加载密钥…</Text>
          </View>
        ) : null}

        {showEmptyState ? (
          <View style={styles.empty} testID="keys-empty">
            <Text style={styles.emptyTitle}>
              {error
                ? '密钥加载失败'
                : notice
                ? '暂时无法加载密钥'
                : '还没有创建任何密钥'}
            </Text>
            <Text style={styles.emptyText}>
              {error || notice || '创建第一个密钥后，这里会显示密钥列表。'}
            </Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="重试"
              onPress={handleRefresh}
              style={styles.retryButton}
            >
              <Text style={styles.retryButtonText}>重试</Text>
            </Pressable>
          </View>
        ) : null}

        {items.map(item => (
          <View
            key={item.id}
            style={styles.card}
            testID={`key-card-${item.id}`}
          >
            <View style={styles.cardHead}>
              <Text style={styles.cardName} numberOfLines={1}>
                {itemLabel(item)}
              </Text>
              <View
                style={[
                  styles.badge,
                  item.status === 1 ? styles.badgeOn : styles.badgeOff,
                ]}
              >
                <Text
                  style={[
                    styles.badgeText,
                    item.status === 1
                      ? styles.badgeTextOn
                      : styles.badgeTextOff,
                  ]}
                >
                  {item.status === 1 ? '启用' : '禁用'}
                </Text>
              </View>
            </View>

            <Text style={styles.cardKey} numberOfLines={1}>
              {maskKey(item.key)}
            </Text>
            <Text style={styles.cardMeta} numberOfLines={1}>
              剩余{' '}
              {item.unlimited_quota ? '无限' : formatNumber(item.remain_quota)}{' '}
              · {formatExpiry(item.expired_time)}过期
            </Text>
            <Text style={styles.cardMeta} numberOfLines={1}>
              分组 {item.group || 'default'}
            </Text>

            <View style={styles.actions}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`复制 ${itemLabel(item)}`}
                onPress={() => void copyKey(item)}
                style={({ pressed }) => [
                  styles.actionButton,
                  pressed && styles.actionPressed,
                ]}
              >
                <Text style={styles.actionText}>复制</Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`${
                  item.status === 1 ? '停用' : '启用'
                } ${itemLabel(item)}`}
                accessibilityState={{ disabled: actionDisabled }}
                disabled={actionDisabled}
                onPress={() => void toggleStatus(item)}
                style={({ pressed }) => [
                  styles.actionButton,
                  pressed && styles.actionPressed,
                  actionDisabled && styles.disabledButton,
                ]}
              >
                <Text style={styles.actionText}>
                  {item.status === 1 ? '停用' : '启用'}
                </Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`删除 ${itemLabel(item)}`}
                accessibilityState={{ disabled: actionDisabled }}
                disabled={actionDisabled}
                onPress={() => confirmDelete(item)}
                style={({ pressed }) => [
                  styles.actionButton,
                  pressed && styles.actionPressed,
                  actionDisabled && styles.disabledButton,
                ]}
              >
                <Text style={[styles.actionText, styles.actionDanger]}>
                  删除
                </Text>
              </Pressable>
            </View>
          </View>
        ))}

        <LoadMoreFooter
          hasMore={hasMore}
          loading={loadingMore}
          onPress={handleLoadMore}
        />
      </ScrollView>

      {formOpen ? (
        <KeyFormModal
          defaultGroup={session.user?.group || 'default'}
          onClose={() => setFormOpen(false)}
          onSubmit={handleCreate}
        />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: colors.background,
  },
  flex: {
    flex: 1,
  },
  content: {
    paddingHorizontal: spacing.lg,
    gap: spacing.md,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.md,
  },
  headerText: {
    flexShrink: 1,
    gap: 2,
  },
  title: {
    fontSize: 20,
    fontWeight: '700',
    color: colors.text,
  },
  subtitle: {
    fontSize: 12,
    color: colors.textSecondary,
  },
  createButton: {
    minHeight: 44,
    minWidth: 88,
    paddingHorizontal: spacing.md,
    borderRadius: radius.md,
    backgroundColor: colors.primary,
    alignItems: 'center',
    justifyContent: 'center',
  },
  createButtonPressed: {
    opacity: 0.85,
  },
  createButtonText: {
    fontSize: 14,
    fontWeight: '700',
    color: '#ffffff',
  },
  disabledButton: {
    opacity: 0.45,
  },
  banner: {
    borderRadius: radius.sm,
    padding: spacing.md,
    gap: 2,
  },
  bannerDanger: {
    backgroundColor: colors.dangerSoft,
  },
  bannerWarning: {
    backgroundColor: colors.warningSoft,
  },
  bannerInfo: {
    backgroundColor: colors.primarySoft,
    paddingVertical: spacing.sm,
  },
  bannerDangerTitle: {
    fontSize: 13,
    fontWeight: '600',
    color: colors.danger,
  },
  bannerWarningTitle: {
    fontSize: 13,
    fontWeight: '600',
    color: colors.warning,
  },
  bannerText: {
    fontSize: 12,
    lineHeight: 17,
    color: colors.textSecondary,
  },
  bannerInfoText: {
    fontSize: 13,
    color: colors.primary,
  },
  bannerAction: {
    alignSelf: 'flex-start',
    minHeight: 44,
    justifyContent: 'center',
  },
  bannerActionText: {
    fontSize: 13,
    fontWeight: '600',
    color: colors.warning,
  },
  loading: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.sm,
    paddingVertical: spacing.xl,
  },
  loadingText: {
    fontSize: 13,
    color: colors.textSecondary,
  },
  empty: {
    backgroundColor: colors.surface,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    padding: spacing.lg,
    alignItems: 'center',
    gap: spacing.sm,
  },
  emptyTitle: {
    fontSize: 15,
    fontWeight: '600',
    color: colors.text,
  },
  emptyText: {
    fontSize: 13,
    lineHeight: 18,
    color: colors.textSecondary,
    textAlign: 'center',
  },
  retryButton: {
    minHeight: 44,
    minWidth: 96,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.primary,
    backgroundColor: colors.primarySoft,
    paddingHorizontal: spacing.lg,
  },
  retryButtonText: {
    fontSize: 14,
    fontWeight: '600',
    color: colors.primary,
  },
  card: {
    backgroundColor: colors.surface,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    padding: spacing.md,
    gap: 3,
  },
  cardHead: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
  },
  cardName: {
    flex: 1,
    fontSize: 15,
    fontWeight: '600',
    color: colors.text,
  },
  badge: {
    borderRadius: radius.sm,
    paddingHorizontal: spacing.sm,
    paddingVertical: 2,
  },
  badgeOn: {
    backgroundColor: colors.successSoft,
  },
  badgeOff: {
    backgroundColor: colors.dangerSoft,
  },
  badgeText: {
    fontSize: 11,
    fontWeight: '500',
  },
  badgeTextOn: {
    color: colors.success,
  },
  badgeTextOff: {
    color: colors.danger,
  },
  cardKey: {
    fontSize: 12,
    color: colors.textSecondary,
    fontFamily: 'Menlo',
  },
  cardMeta: {
    fontSize: 12,
    color: colors.textSecondary,
  },
  actions: {
    flexDirection: 'row',
    gap: spacing.sm,
    marginTop: spacing.sm,
  },
  actionButton: {
    flex: 1,
    minHeight: 44,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radius.sm,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    backgroundColor: colors.background,
  },
  actionPressed: {
    backgroundColor: colors.primarySoft,
  },
  actionText: {
    fontSize: 13,
    fontWeight: '600',
    color: colors.text,
  },
  actionDanger: {
    color: colors.danger,
  },
});
