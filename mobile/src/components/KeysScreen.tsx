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

/** 在飞请求连同它所属的 generation 一起记账，跨代一律不复用。 */
type Flight = {
  scope: KeyScope;
  page: number;
  generation: number;
  mode: LoadMode;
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

/**
 * 缓存白名单：只保留卡片展示要用的字段。明文 key 是复制时才单独取的，
 * 既不能落盘，也不能从旧缓存里被回显。
 */
function withoutPlaintextKey(item: TokenItem): TokenItem {
  return {
    key: '',
    id: item.id,
    name: item.name,
    status: item.status,
    created_time: item.created_time,
    accessed_time: item.accessed_time,
    expired_time: item.expired_time,
    remain_quota: item.remain_quota,
    used_quota: item.used_quota,
    unlimited_quota: item.unlimited_quota,
    model_limits_enabled: item.model_limits_enabled,
    group: item.group,
  };
}

function degradedText(
  savedAt: number | null,
  retryAfterMs: number | null,
  hasData: boolean,
): string {
  const parts = ['站点请求频率已到上限'];
  if (!hasData) {
    // 没有数据也没有缓存：不能说“已保留当前数据”。
    parts.push('暂时没有可显示的数据');
  } else if (savedAt === null) {
    parts.push('已保留当前数据');
  } else {
    parts.push(`显示的是 ${formatCacheAge(savedAt)}缓存的数据`);
  }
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
 * - 下拉刷新、新建成功之后只重拉第 1 页；
 * - 开关和删除只改本地列表（服务端已经确认），不再回拉第 1 页；
 * - 一页返回的行数少于 PAGE_SIZE 就夹住 total，翻页到此为止；
 * - 只有同一代（generation）里同一页的在飞请求才复用；换账号、下拉刷新、
 *   任何写操作都会推进 generation，旧一代的迟到响应一律丢弃。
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
  /** 每个“重新开始”的时点推进一次：旧一代的响应再晚到也不能改界面。 */
  const generationRef = useRef(0);
  /** 复制请求的同步闩：连点两下只发一次 getTokenKey。 */
  const copyingRef = useRef<number | null>(null);
  /**
   * 开关/删除的同步闩。`mutating` 这个 state 要等下一次提交才生效，
   * 同一帧里的第二下按压看不见它，只有同步闩能挡下来。
   * 记录闩的持有者是哪个 scope：换账号后旧请求的收尾不能替新账号放行。
   */
  const mutatingRef = useRef<KeyScope | null>(null);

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
  const [copyingId, setCopyingId] = useState<number | null>(null);

  const itemsRef = useRef<TokenItem[]>([]);

  /** 替换列表时必须同步刷新 ref：429 的空列表判断不能落后一次提交。 */
  const applyItems = useCallback((next: TokenItem[]) => {
    itemsRef.current = next;
    setItems(next);
  }, []);

  /** 推进 generation：之前所有在飞请求从此刻起都作废。 */
  const invalidate = useCallback(() => {
    generationRef.current += 1;
    return generationRef.current;
  }, []);

  const loadPage = useCallback(
    async (target: KeyScope, nextPage: number, mode: LoadMode) => {
      const generation = generationRef.current;
      const isStale = () =>
        scopeRef.current !== target || generationRef.current !== generation;
      const request = () => {
        const flight = flightRef.current;
        if (
          flight &&
          flight.scope === target &&
          flight.page === nextPage &&
          flight.generation === generation
        ) {
          return flight.promise;
        }
        const promise = target.client.getTokensPage(nextPage, PAGE_SIZE);
        const entry: Flight = {
          scope: target,
          page: nextPage,
          generation,
          mode,
          promise,
        };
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
        const pageItems = result.items ?? [];
        // 短页就是末页：把 total 夹到实际行数，“加载更多”随之消失，
        // 之后也不会再为这一页发请求。
        const shortPage = pageItems.length < PAGE_SIZE;
        const merged =
          mode === 'more' ? appendItems(itemsRef.current, pageItems) : pageItems;
        const nextTotal = shortPage
          ? merged.length
          : typeof result.total === 'number'
          ? result.total
          : merged.length;
        applyItems(merged);
        setPage(nextPage);
        setTotal(nextTotal);
        setForbidden(false);
        setNotice('');
        if (nextPage === 1) {
          // 只缓存成功的第一页：它是所有操作之后都要回到的那一页。
          // 明文 key 永不进缓存，缓存只留卡片展示要用的字段。
          void writeCache<KeysCachePage>(
            cacheKey(target.accountId, CACHE_NAME),
            {
              items: merged.map(withoutPlaintextKey),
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
            const cachedItems = (cached?.data?.items ?? []).map(
              withoutPlaintextKey,
            );
            if (cachedItems.length > 0 && itemsRef.current.length === 0) {
              savedAt = cached?.savedAt ?? null;
              applyItems(cachedItems);
              setPage(1);
              setTotal(
                typeof cached?.data?.total === 'number'
                  ? cached.data.total
                  : cachedItems.length,
              );
            }
          }
          setNotice(
            degradedText(
              savedAt,
              cause.retryAfterMs,
              itemsRef.current.length > 0,
            ),
          );
        } else if (isPermissionError(cause)) {
          setForbidden(true);
          setError('站点拒绝访问');
        } else {
          setError(messageOf(cause));
        }
      } finally {
        if (scopeRef.current === target) {
          const latest = flightRef.current;
          // 已经被更新一代的请求接管时，加载态归后者管：这里清掉会闪一下空列表。
          const superseded =
            latest !== null &&
            latest.scope === target &&
            latest.generation > generation;
          if (!superseded) {
            setInitialLoading(false);
            setLoadingMore(false);
            setRefreshing(false);
          }
        }
      }
    },
    [applyItems],
  );

  // 新 scope（首次挂载或换账号）清空旧界面重新拉第 1 页；离开时中断在途请求。
  useEffect(() => {
    scopeRef.current = scope;
    flightRef.current = null;
    // 换账号就是换一代：旧账号的在飞请求从此作废。
    invalidate();
    copyingRef.current = null;
    // 旧账号的动作收尾时 scope 已经变了，它不会再清这些状态：
    // 必须在这里复位，否则新账号的按钮会一直停在禁用态。
    mutatingRef.current = null;
    applyItems([]);
    setPage(0);
    setTotal(0);
    setError('');
    setNotice('');
    setFeedback('');
    setForbidden(false);
    setFormOpen(false);
    setCopyingId(null);
    setMutating(false);
    setLoadingMore(false);
    setRefreshing(false);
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
  }, [scope, loadPage, applyItems, invalidate]);

  const currentScope = () => scopeRef.current;

  function handleRefresh() {
    const target = currentScope();
    if (!target) {
      return;
    }
    const flight = flightRef.current;
    // 同一代里已经有一次下拉刷新在飞：复用它，别为同一次手势再烧一次预算。
    if (
      flight &&
      flight.scope === target &&
      flight.page === 1 &&
      flight.mode === 'refresh' &&
      flight.generation === generationRef.current
    ) {
      return;
    }
    // 下拉刷新开启新的一代：在飞的翻页请求不能再往替换后的列表里追加。
    invalidate();
    void loadPage(target, 1, 'refresh');
  }

  function handleLoadMore() {
    const target = currentScope();
    if (!target || loadingMore || initialLoading) {
      return;
    }
    const flight = flightRef.current;
    if (
      flight &&
      flight.scope === target &&
      flight.mode !== 'more' &&
      flight.generation === generationRef.current
    ) {
      // 第 1 页还在飞：等它落地再翻页，否则两代数据会拼进同一个列表。
      return;
    }
    if (itemsRef.current.length >= total) {
      // 已经到末页（含服务端返回短页被夹住的情况）：不再发请求。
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
      setNotice(
        degradedText(null, cause.retryAfterMs, itemsRef.current.length > 0),
      );
      return;
    }
    setError(`${prefix}：${messageOf(cause)}`);
  }

  async function copyKey(item: TokenItem) {
    const target = currentScope();
    // 闩在 await 之前同步落位：连点第二下不会走到发请求那一步。
    if (!target || copyingRef.current !== null) {
      return;
    }
    copyingRef.current = item.id;
    setCopyingId(item.id);
    setFeedback('');
    try {
      // 明文 key 需要单独请求（关键路由），只在用户点复制时发一次。
      const key = await target.client.getTokenKey(item.id);
      if (scopeRef.current !== target) {
        return;
      }
      Clipboard.setString(key);
      setFeedback(`已复制「${itemLabel(item)}」的密钥`);
    } catch (cause) {
      if (scopeRef.current !== target) {
        return;
      }
      setFeedback(`复制失败：${messageOf(cause)}`);
    } finally {
      copyingRef.current = null;
      if (scopeRef.current === target) {
        setCopyingId(null);
      }
    }
  }

  async function toggleStatus(item: TokenItem) {
    const target = currentScope();
    // 闩在 await 之前同步落位：同一帧里的第二下按压走不到发请求那一步。
    if (!target || forbidden || mutatingRef.current !== null) {
      return;
    }
    mutatingRef.current = target;
    const nextStatus = item.status === 1 ? 2 : 1;
    setMutating(true);
    try {
      await target.client.updateTokenStatus(item.id, nextStatus);
      if (scopeRef.current !== target) {
        return;
      }
      // 服务端已确认：本地翻转状态，不再回拉第 1 页。
      invalidate();
      applyItems(
        itemsRef.current.map(current =>
          current.id === item.id ? { ...current, status: nextStatus } : current,
        ),
      );
    } catch (cause) {
      if (scopeRef.current !== target) {
        return;
      }
      handleActionError(cause, '切换状态失败');
    } finally {
      // 只有闩的持有者能解开它：换账号后旧请求收尾不能放行新账号的第二下。
      if (mutatingRef.current === target) {
        mutatingRef.current = null;
      }
      if (scopeRef.current === target) {
        setMutating(false);
      }
    }
  }

  async function removeToken(item: TokenItem) {
    const target = currentScope();
    if (!target || forbidden || mutatingRef.current !== null) {
      return;
    }
    mutatingRef.current = target;
    setMutating(true);
    try {
      await target.client.deleteToken(item.id);
      if (scopeRef.current !== target) {
        return;
      }
      // 删掉后就地收敛列表和总数，不再回拉第 1 页。
      invalidate();
      applyItems(itemsRef.current.filter(current => current.id !== item.id));
      setTotal(current => Math.max(current - 1, 0));
    } catch (cause) {
      if (scopeRef.current !== target) {
        return;
      }
      handleActionError(cause, '删除失败');
    } finally {
      if (mutatingRef.current === target) {
        mutatingRef.current = null;
      }
      if (scopeRef.current === target) {
        setMutating(false);
      }
    }
  }

  function confirmDelete(item: TokenItem) {
    // 同一帧里刚发起的动作还没提交 state：同步闩一起看，别再弹一个确认框。
    if (forbidden || mutating || mutatingRef.current !== null) {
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
      if (scopeRef.current === target && isPermissionError(cause)) {
        setForbidden(true);
        setError('站点拒绝访问');
      }
      // 交给弹窗展示，并保持打开状态。
      throw cause instanceof Error ? cause : new Error(messageOf(cause));
    }
    if (scopeRef.current !== target) {
      return;
    }
    // 新建是唯一还需要回拉第 1 页的动作：只有服务端知道新条目的完整字段。
    invalidate();
    setFormOpen(false);
    await loadPage(target, 1, 'refresh');
  }

  const hasMore = items.length > 0 && items.length < total;
  const showEmptyState = !initialLoading && items.length === 0;
  const actionDisabled = forbidden || mutating;
  // 复制请求在飞时全体复制按钮一起禁用：闩是全局的，按钮也要说实话。
  const copyDisabled = copyingId !== null;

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
            {/* 播报范围盖住标题和原因：只播标题会让读屏用户听不到为什么被拒。 */}
            <View
              style={styles.bannerBody}
              testID="keys-forbidden-live"
              accessibilityRole="alert"
              accessibilityLiveRegion="polite"
            >
              <Text style={styles.bannerDangerTitle}>站点拒绝访问</Text>
              <Text style={styles.bannerText}>
                当前账号没有密钥管理权限，写操作已禁用。
              </Text>
            </View>
          </View>
        ) : null}

        {notice ? (
          <View
            style={[styles.banner, styles.bannerWarning]}
            testID="keys-notice"
          >
            {/* 标题、降级原因和重试提示一起播报；“重试”按钮留在播报区外，
                仍是独立的可聚焦控件。 */}
            <View
              style={styles.bannerBody}
              testID="keys-notice-live"
              accessibilityRole="alert"
              accessibilityLiveRegion="polite"
            >
              <Text style={styles.bannerWarningTitle}>已降级显示</Text>
              <Text style={styles.bannerText}>{notice}</Text>
            </View>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="重试加载密钥列表"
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
            <Text
              style={styles.bannerInfoText}
              accessibilityRole="alert"
              accessibilityLiveRegion="polite"
            >
              {feedback}
            </Text>
          </View>
        ) : null}

        {error && items.length > 0 ? (
          <View
            style={[styles.banner, styles.bannerDanger]}
            testID="keys-error"
          >
            <Text
              style={styles.bannerDangerTitle}
              accessibilityRole="alert"
              accessibilityLiveRegion="polite"
            >
              {error}
            </Text>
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
              accessibilityLabel="重新加载密钥列表"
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
                accessibilityState={{ disabled: copyDisabled }}
                disabled={copyDisabled}
                onPress={() => void copyKey(item)}
                style={({ pressed }) => [
                  styles.actionButton,
                  pressed && styles.actionPressed,
                  copyDisabled && styles.disabledButton,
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
  bannerBody: {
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
