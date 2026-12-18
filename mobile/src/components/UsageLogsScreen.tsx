import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { NewApiClient, RateLimitError, accountIdOf, formatQuota } from '../api';
import type { StoredSession } from '../api';
import { cacheKey, formatCacheAge, readCache, writeCache } from '../cache';
import {
  CHANNEL_NAMES_PAGE_SIZE,
  channelNameEntriesFromCache,
  channelNamesCacheKey,
  toChannelNameEntries,
  toChannelNameMap,
} from '../channel-names';
import type { ChannelNameMap } from '../channel-names';
import type { LogItem, NewApiStatus, PageResult } from '../types';
import { colors, radius, spacing } from '../theme';
import LoadMoreFooter from './LoadMoreFooter';

/** 一页 20 条；绝不为了“一次看完”连发多页。 */
const PAGE_SIZE = 20;
const CACHE_PREFIX = 'logs:page1:';
/** 搜索防抖：每敲一个字都发请求会把站点的请求预算瞬间烧光。 */
const SEARCH_DEBOUNCE_MS = 500;

/** 已经生效（防抖之后）的搜索条件；trim 过，空串表示不过滤。 */
export type LogQuery = {
  model: string;
  token: string;
};

/** 缓存里只存第 1 页成功的响应，限流时用来铺底。 */
export type UsageLogsCachePage = {
  items: LogItem[];
  total: number;
};

type LoadMode = 'initial' | 'more' | 'refresh';

type LogScope = {
  accountId: string;
  query: LogQuery;
  controller: AbortController;
  client: NewApiClient;
};

/** 在飞请求连同它所属的 generation 一起记账，跨代一律不复用。 */
type Flight = {
  scope: LogScope;
  page: number;
  generation: number;
  mode: LoadMode;
  promise: Promise<PageResult<LogItem>>;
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

/**
 * 查询指纹：缓存键和 generation 都用它区分查询，避免把
 * “模型 gpt / 令牌 a” 的结果错当成另一组条件的缓存。
 */
export function queryFingerprint(query: LogQuery): string {
  return `${encodeURIComponent(query.model)}|${encodeURIComponent(
    query.token,
  )}`;
}

/** 账号 + 查询双重隔离的缓存键：429 只能读到同一组条件的那一份。 */
export function logsCacheKey(accountId: string, query: LogQuery): string {
  return cacheKey(accountId, `${CACHE_PREFIX}${queryFingerprint(query)}`);
}

/** /api/log/self 通常只带数字渠道 ID，名称缺省时用日志名或拉到的渠道名补全。 */
export function formatLogChannel(
  item: LogItem,
  channelNames: ChannelNameMap = {},
): string {
  const logName = item.channel_name?.trim();
  const id =
    typeof item.channel === 'number' &&
    Number.isFinite(item.channel) &&
    item.channel > 0
      ? item.channel
      : undefined;
  const mappedName =
    id !== undefined && typeof channelNames[id] === 'string'
      ? channelNames[id].trim()
      : '';
  const name = logName || mappedName;
  if (id !== undefined && name) {
    return `${name} (#${id})`;
  }
  if (name) {
    return name;
  }
  return id !== undefined ? `#${id}` : '-';
}

/** use_time 以秒为单位返回；0 表示瞬时完成，负数/缺值不编造耗时。 */
export function formatUseTime(useTime: number | undefined): string {
  if (typeof useTime !== 'number' || !Number.isFinite(useTime) || useTime < 0) {
    return '-';
  }
  if (useTime === 0) {
    return '0s';
  }
  return `${useTime.toFixed(2)}s`;
}

function formatCreatedAt(createdAt: number | undefined): string {
  if (typeof createdAt !== 'number' || !Number.isFinite(createdAt)) {
    return '-';
  }
  return new Date(createdAt * 1000).toLocaleString('zh-CN');
}

/** 追加时按 id 去重：翻页间隙新增日志会让同一行出现两次。 */
function appendItems(current: LogItem[], incoming: LogItem[]): LogItem[] {
  const seen = new Set(current.map(item => item.id));
  return [...current, ...incoming.filter(item => !seen.has(item.id))];
}

/** 缓存只留卡片展示要用的字段：日志行本来就不含令牌明文/密钥。 */
function cacheable(item: LogItem): LogItem {
  return {
    id: item.id,
    user_id: item.user_id,
    created_at: item.created_at,
    type: item.type,
    token_name: item.token_name,
    model_name: item.model_name,
    quota: item.quota,
    prompt_tokens: item.prompt_tokens,
    completion_tokens: item.completion_tokens,
    use_time: item.use_time,
    is_stream: item.is_stream,
    channel: item.channel,
    channel_name: item.channel_name,
    token_id: item.token_id,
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

export type UsageLogsScreenProps = {
  session: StoredSession;
  /** 看板拉到的站点设置：quota 按站点币种显示。 */
  status: NewApiStatus | null;
  /** 只有管理员才允许拉一次渠道名来补全日志里的渠道 ID。 */
  canManageChannels?: boolean;
};

/**
 * 使用日志页。请求预算规则：
 * - 挂载只拉第 1 页，翻页必须手动点“加载更多”；
 * - 搜索框 500ms 防抖，防抖后的条件变化才开新的一代；
 * - 条件变化时中断上一代请求（AbortController），迟到的结果一律丢弃；
 * - 同一代里同一页的在飞请求复用，不重复发；
 * - 下拉刷新只重拉第 1 页；第 1 页已在飞（首次加载或上一次刷新）就直接复用；
 * - 一页返回的行数少于 PAGE_SIZE 就夹住 total，翻页到此为止；
 * - 只有成功的第一页写缓存；429 只读同一查询、同一账号的缓存。
 */
export default function UsageLogsScreen({
  session,
  status,
  canManageChannels = false,
}: UsageLogsScreenProps) {
  const insets = useSafeAreaInsets();
  const baseUrl = session.baseUrl;
  const accountId = accountIdOf(session);

  const [modelQuery, setModelQuery] = useState('');
  const [tokenQuery, setTokenQuery] = useState('');
  const [debounced, setDebounced] = useState<LogQuery>({
    model: '',
    token: '',
  });

  // 防抖窗口内不请求；条件没变（例如只多了空格）就不推进 generation，
  // 否则同一组条件会被当成新查询再拉一次第 1 页。
  useEffect(() => {
    const timer = setTimeout(() => {
      const next = { model: modelQuery.trim(), token: tokenQuery.trim() };
      setDebounced(previous =>
        previous.model === next.model && previous.token === next.token
          ? previous
          : next,
      );
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [modelQuery, tokenQuery]);

  // 每个“查询代”一个控制器和一个客户端：条件一变，旧代整体中断。
  const scope = useMemo<LogScope>(() => {
    const controller = new AbortController();
    return {
      accountId,
      query: debounced,
      controller,
      client: new NewApiClient(baseUrl, accountId, controller.signal),
    };
  }, [baseUrl, accountId, debounced]);

  const scopeRef = useRef<LogScope | null>(null);
  const flightRef = useRef<Flight | null>(null);
  /** 每个“重新开始”的时点推进一次：旧一代的响应再晚到也不能改界面。 */
  const generationRef = useRef(0);

  const [items, setItems] = useState<LogItem[]>([]);
  const [page, setPage] = useState(0);
  const [total, setTotal] = useState(0);
  const [initialLoading, setInitialLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [channelNames, setChannelNames] = useState<ChannelNameMap>({});
  /** 每个账号/base-url 作用域最多发一次渠道名请求，查询/刷新/翻页都不重发。 */
  const channelNamesRequestedScopesRef = useRef<Set<string>>(new Set());

  const itemsRef = useRef<LogItem[]>([]);

  /** 替换列表时必须同步刷新 ref：429 的空列表判断不能落后一次提交。 */
  const applyItems = useCallback((next: LogItem[]) => {
    itemsRef.current = next;
    setItems(next);
  }, []);

  /** 推进 generation：之前所有在飞请求从此刻起都作废。 */
  const invalidate = useCallback(() => {
    generationRef.current += 1;
    return generationRef.current;
  }, []);

  const loadPage = useCallback(
    async (target: LogScope, nextPage: number, mode: LoadMode) => {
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
        const promise = target.client.getUsageLogs(nextPage, PAGE_SIZE, {
          model_name: target.query.model || undefined,
          token_name: target.query.token || undefined,
        });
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
          mode === 'more'
            ? appendItems(itemsRef.current, pageItems)
            : pageItems;
        const nextTotal = shortPage
          ? merged.length
          : typeof result.total === 'number'
          ? result.total
          : merged.length;
        applyItems(merged);
        setPage(nextPage);
        setTotal(nextTotal);
        setNotice('');
        if (nextPage === 1) {
          // 只缓存成功的第一页：它是 429 时唯一需要铺底的那一页。
          void writeCache<UsageLogsCachePage>(
            logsCacheKey(target.accountId, target.query),
            { items: merged.map(cacheable), total: nextTotal },
          );
        }
      } catch (cause) {
        if (isStale() || isAbortError(cause)) {
          return;
        }
        if (cause instanceof RateLimitError) {
          // 限流只代表这一轮没拿到数据：保留界面上的内容，最多补一份
          // 同账号、同查询的第 1 页缓存。
          let savedAt: number | null = null;
          if (nextPage === 1) {
            const cached = await readCache<UsageLogsCachePage>(
              logsCacheKey(target.accountId, target.query),
            );
            if (isStale()) {
              return;
            }
            const cachedItems = cached?.data?.items ?? [];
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
        } else {
          // 网络/超时：保留当前数据，只提示并给手动重试入口。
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

  // 管理员专属：先读本账号缓存让渠道名立刻出现，再只请求一次渠道第 1 页
  // （最多 100 条）。失败/429/403 一律静默忽略；渠道名只是锦上添花。
  // 这个 effect 只跟账号/base-url/权限走，不跟日志查询、翻页或刷新重跑。
  useEffect(() => {
    // 权限被收回或作用域切换时先清掉旧名字：不能继续显示上一个账号/权限下的缓存。
    setChannelNames({});
    if (!canManageChannels) {
      return;
    }
    const scopeKey = `${accountId}|${baseUrl}`;
    const controller = new AbortController();
    let active = true;
    void (async () => {
      const cached = await readCache<unknown>(channelNamesCacheKey(accountId));
      if (!active) {
        return;
      }
      if (cached) {
        setChannelNames(
          toChannelNameMap(channelNameEntriesFromCache(cached.data)),
        );
      }
      if (channelNamesRequestedScopesRef.current.has(scopeKey)) {
        return;
      }
      channelNamesRequestedScopesRef.current.add(scopeKey);
      try {
        const client = new NewApiClient(baseUrl, accountId, controller.signal);
        const result = await client.getChannels(1, CHANNEL_NAMES_PAGE_SIZE);
        if (!active || controller.signal.aborted) {
          return;
        }
        const entries = toChannelNameEntries(result?.items ?? []);
        setChannelNames(toChannelNameMap(entries));
        // 只写 id/name 对：渠道 key 等任何其它字段都不会落到 AsyncStorage。
        void writeCache(channelNamesCacheKey(accountId), entries);
      } catch {
        // 名称是可选增强：网络错误、429、403 都保留缓存里的名字即可。
      }
    })();
    return () => {
      active = false;
      controller.abort();
    };
  }, [accountId, baseUrl, canManageChannels]);

  // 新 scope（首次挂载、换账号或换查询）清空旧界面重新拉第 1 页；
  // 离开这一代时中断它的在途请求。
  useEffect(() => {
    scopeRef.current = scope;
    flightRef.current = null;
    // 换账号/换查询就是换一代：旧一代的在飞请求从此作废。
    invalidate();
    applyItems([]);
    setPage(0);
    setTotal(0);
    setError('');
    setNotice('');
    setLoadingMore(false);
    setRefreshing(false);
    setInitialLoading(true);
    void loadPage(scope, 1, 'initial');
    return () => {
      // 换条件或卸载：中断这一代的请求，迟到的结果不会再改状态。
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
    // 同一代里第 1 页还在飞（首次加载或上一次刷新）：复用它，既不为同一次
    // 手势再烧一次预算，也不把首屏那次在飞请求作废成第二个重复请求。
    if (
      flight &&
      flight.scope === target &&
      flight.page === 1 &&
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
    if (!target || loadingMore || initialLoading || refreshing) {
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

  const hasMore = items.length > 0 && items.length < total;
  const showEmptyState = !initialLoading && items.length === 0;

  return (
    <View style={styles.root}>
      <ScrollView
        style={styles.flex}
        contentContainerStyle={[
          styles.content,
          // 底部安全区归标签栏：这里只留视觉留白。
          { paddingTop: insets.top + spacing.lg, paddingBottom: spacing.xl },
        ]}
        keyboardShouldPersistTaps="handled"
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={handleRefresh}
            tintColor={colors.primary}
          />
        }
      >
        <View style={styles.header}>
          <Text style={styles.title}>日志</Text>
          <Text style={styles.subtitle} numberOfLines={1}>
            共 {total || items.length} 条
            {debounced.model || debounced.token ? ' · 已筛选' : ''}
          </Text>
        </View>

        <View style={styles.search}>
          <TextInput
            testID="logs-model-query"
            accessibilityLabel="按模型名称搜索日志"
            value={modelQuery}
            onChangeText={setModelQuery}
            placeholder="模型名称"
            placeholderTextColor={colors.textSecondary}
            autoCapitalize="none"
            autoCorrect={false}
            returnKeyType="search"
            style={styles.input}
          />
          <TextInput
            testID="logs-token-query"
            accessibilityLabel="按令牌名称搜索日志"
            value={tokenQuery}
            onChangeText={setTokenQuery}
            placeholder="令牌名称"
            placeholderTextColor={colors.textSecondary}
            autoCapitalize="none"
            autoCorrect={false}
            returnKeyType="search"
            style={styles.input}
          />
        </View>

        {notice ? (
          <View
            style={[styles.banner, styles.bannerWarning]}
            testID="logs-notice"
          >
            <View
              style={styles.bannerBody}
              testID="logs-notice-live"
              accessibilityRole="alert"
              accessibilityLiveRegion="polite"
            >
              <Text style={styles.bannerWarningTitle}>已降级显示</Text>
              <Text style={styles.bannerText}>{notice}</Text>
            </View>
            {/* 重试按钮留在播报区外：仍是独立的可聚焦控件。 */}
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="重试加载日志"
              onPress={handleRefresh}
              style={styles.bannerAction}
            >
              <Text style={styles.bannerActionText}>重试</Text>
            </Pressable>
          </View>
        ) : null}

        {error && items.length > 0 ? (
          <View
            style={[styles.banner, styles.bannerDanger]}
            testID="logs-error"
          >
            <View
              style={styles.bannerBody}
              testID="logs-error-live"
              accessibilityRole="alert"
              accessibilityLiveRegion="polite"
            >
              <Text style={styles.bannerDangerTitle}>加载失败</Text>
              <Text style={styles.bannerText}>{error}</Text>
            </View>
            {/* 网络/超时只保留当前数据，重试留给用户手动点。 */}
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="重新加载日志"
              onPress={handleRefresh}
              style={styles.bannerAction}
            >
              <Text style={styles.bannerDangerActionText}>重试</Text>
            </Pressable>
          </View>
        ) : null}

        {initialLoading ? (
          <View style={styles.loading} testID="logs-loading">
            <ActivityIndicator color={colors.primary} />
            <Text style={styles.loadingText}>正在加载日志…</Text>
          </View>
        ) : null}

        {showEmptyState ? (
          <View style={styles.empty} testID="logs-empty">
            <Text style={styles.emptyTitle}>
              {error
                ? '日志加载失败'
                : notice
                ? '暂时无法加载日志'
                : '还没有使用记录'}
            </Text>
            <Text style={styles.emptyText}>
              {error ||
                notice ||
                '发起一次模型请求后，这里会显示用量、令牌和耗时。'}
            </Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="重新加载日志"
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
            testID={`log-card-${item.id}`}
          >
            <View style={styles.cardHead}>
              <Text style={styles.cardModel} numberOfLines={1}>
                {item.model_name || '未知模型'}
              </Text>
              <Text style={styles.cardQuota} numberOfLines={1}>
                {formatQuota(item.quota, status)}
              </Text>
            </View>

            <Text style={styles.cardTime} numberOfLines={1}>
              {formatCreatedAt(item.created_at)}
            </Text>
            <Text style={styles.cardMeta} numberOfLines={1}>
              令牌 {item.token_name || '未知令牌'} · 渠道{' '}
              {formatLogChannel(item, channelNames)}
            </Text>
            <Text style={styles.cardMeta} numberOfLines={1}>
              Tokens {item.prompt_tokens ?? 0} + {item.completion_tokens ?? 0} ={' '}
              {(item.prompt_tokens ?? 0) + (item.completion_tokens ?? 0)} · 用时{' '}
              {formatUseTime(item.use_time)}
            </Text>
          </View>
        ))}

        <LoadMoreFooter
          hasMore={hasMore}
          loading={loadingMore}
          onPress={handleLoadMore}
        />
      </ScrollView>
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
  search: {
    flexDirection: 'row',
    gap: spacing.sm,
  },
  input: {
    flex: 1,
    minHeight: 44,
    paddingHorizontal: spacing.md,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    backgroundColor: colors.surface,
    fontSize: 14,
    color: colors.text,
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
  bannerDangerActionText: {
    fontSize: 13,
    fontWeight: '600',
    color: colors.danger,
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
  cardModel: {
    flex: 1,
    fontSize: 15,
    fontWeight: '600',
    color: colors.text,
  },
  cardQuota: {
    fontSize: 13,
    fontWeight: '600',
    color: colors.primary,
  },
  cardTime: {
    fontSize: 12,
    color: colors.textSecondary,
  },
  cardMeta: {
    fontSize: 12,
    color: colors.textSecondary,
  },
});
