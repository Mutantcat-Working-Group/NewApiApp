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
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  NewApiClient,
  RateLimitError,
  accountIdOf,
  isPermissionError,
} from '../api';
import type { StoredSession } from '../api';
import { cacheKey, formatCacheAge, readCache, writeCache } from '../cache';
import { channelTypeLabel } from '../channel-types';
import type { Channel, PageResult } from '../types';
import { colors, radius, spacing } from '../theme';
import ChannelFormModal from './ChannelFormModal';
import type { ChannelFormValues } from './ChannelFormModal';
import LoadMoreFooter from './LoadMoreFooter';

/** 一页 20 条；绝不为了“一次看完”连发多页。 */
const PAGE_SIZE = 20;
const CACHE_NAME = 'channels:page1';

/**
 * 缓存里只存第 1 页成功的响应，限流时用来铺底。
 * 条目是白名单投影（见 toCachedChannel），不带密钥与覆盖配置。
 */
export type ChannelsCachePage = {
  items: CachedChannel[];
  total: number;
};

/**
 * 渠道缓存的白名单：只留可公开展示的元数据。除了 key，
 * header_override / param_override / setting / other 里也可能塞着凭据，
 * 所以这里按白名单投影，而不是“删掉 key”这种黑名单做法。
 */
export type CachedChannel = Pick<
  Channel,
  | 'id'
  | 'type'
  | 'status'
  | 'name'
  | 'models'
  | 'group'
  | 'weight'
  | 'priority'
  | 'balance'
  | 'used_quota'
  | 'response_time'
  | 'test_time'
  | 'created_time'
  | 'remark'
  | 'tag'
>;

/** 投影只挑白名单字段：白名单之外的东西不会被复制过来。 */
export function toCachedChannel(channel: Channel): CachedChannel {
  return {
    id: channel.id,
    type: channel.type,
    status: channel.status,
    name: channel.name,
    models: channel.models,
    group: channel.group,
    weight: channel.weight ?? null,
    priority: channel.priority ?? null,
    balance: channel.balance,
    used_quota: channel.used_quota,
    response_time: channel.response_time,
    test_time: channel.test_time,
    created_time: channel.created_time,
    remark: channel.remark ?? null,
    tag: channel.tag ?? null,
  };
}

type LoadMode = 'initial' | 'more' | 'refresh';

/**
 * 一次加载的结局。新建成功后的回执必须按它分档措辞：降级时列表里
 * 并没有新渠道，不能顺势说“已出现在列表里”。
 */
type LoadOutcome = 'loaded' | 'degraded' | 'failed' | 'stale';

type ChannelsScope = {
  accountId: string;
  controller: AbortController;
  client: NewApiClient;
};

/** 在飞请求连同它所属的 generation 一起记账，跨代一律不复用。 */
type Flight = {
  scope: ChannelsScope;
  page: number;
  generation: number;
  mode: LoadMode;
  promise: Promise<PageResult<Channel>>;
};

/** 弹窗当前在做什么：新建没有目标渠道，编辑带着它。 */
type FormState =
  | { mode: 'create' }
  | { mode: 'edit'; channel: Channel }
  | null;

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

export function channelLabel(channel: Pick<Channel, 'id' | 'name'>): string {
  const name = channel.name?.trim();
  return name ? `${name} (#${channel.id})` : `渠道 #${channel.id}`;
}

/** 追加时按 id 去重：翻页间隙新建或删除会让列表错位。 */
function appendItems(current: Channel[], incoming: Channel[]): Channel[] {
  const seen = new Set(current.map(item => item.id));
  return [...current, ...incoming.filter(item => !seen.has(item.id))];
}

/**
 * 状态边界：明文密钥不进 React state。列表从不显示它，编辑表单也用
 * “留空 = 保持原 key”，所以让它在 state 里多待一刻都没有意义。
 */
function stripChannelKey(channel: Channel): Channel {
  if (!('key' in channel)) {
    return channel;
  }
  const clone = { ...channel };
  delete clone.key;
  return clone;
}

/** 渠道状态：1 启用、2 手动禁用、3 因测试失败被自动禁用。 */
export function channelStatusLabel(status: number): string {
  if (status === 1) {
    return '启用';
  }
  if (status === 3) {
    return '自动禁用';
  }
  return '禁用';
}

/** 余额只有站点真的算过才有意义：0 或缺失一律显示为 “-”。 */
export function formatChannelBalance(balance: number | null | undefined): string {
  if (typeof balance !== 'number' || !Number.isFinite(balance) || balance === 0) {
    return '-';
  }
  return `$${balance.toFixed(2)}`;
}

/** 未测试过的渠道 response_time 为 0，别把它伪装成 0 ms。 */
export function formatResponseTime(responseTime: number | null | undefined): string {
  if (
    typeof responseTime !== 'number' ||
    !Number.isFinite(responseTime) ||
    responseTime <= 0
  ) {
    return '-';
  }
  return `${Math.round(responseTime)} ms`;
}

/** 测试结果只取服务端给的说明，取不到就不编。 */
function testFeedback(channel: Channel, result: unknown): string {
  const detail =
    result && typeof result === 'object' && 'message' in result
      ? String((result as { message?: unknown }).message ?? '')
      : typeof result === 'string'
      ? result
      : '';
  return detail
    ? `渠道「${channelLabel(channel)}」测试通过：${detail}`
    : `渠道「${channelLabel(channel)}」测试通过`;
}

function degradedText(
  savedAt: number | null,
  retryAfterMs: number | null,
  hasData: boolean,
): string {
  const parts = ['站点请求频率已到上限'];
  if (!hasData) {
    // 没有数据也没有缓存：不能说“已保留当前数据”。
    parts.push('暂时没有可显示的渠道');
  } else if (savedAt === null) {
    parts.push('已保留当前数据');
  } else {
    parts.push(`显示的是 ${formatCacheAge(savedAt)}缓存的数据`);
  }
  const seconds = retryAfterMs ? Math.ceil(retryAfterMs / 1000) : null;
  parts.push(seconds ? `约 ${seconds} 秒后重试` : '稍后重试');
  return parts.join('，');
}

/**
 * 新建成功的回执按刷新结局分档：
 * - loaded：第 1 页真的从服务端回来了，新渠道就在这份列表里；
 * - degraded（429 降级）：界面上是缓存或上一轮的数据，里面没有新渠道，
 *   只能说“刷新成功后会出现在列表里”；
 * - failed：刷新失败，原因另有横幅，回执照样只承诺它确实建成了。
 */
function matchingCreatedChannel(
  name: string,
  items: readonly Channel[],
): Pick<Channel, 'id' | 'name'> | null {
  const target = name.trim();
  let match: Pick<Channel, 'id' | 'name'> | null = null;
  for (const item of items) {
    if (item.name?.trim() !== target) {
      continue;
    }
    // 重名时取最大 ID：新建的渠道通常是最新的一条。
    if (!match || item.id > match.id) {
      match = { id: item.id, name: item.name };
    }
  }
  return match;
}

function createFeedback(
  name: string,
  outcome: LoadOutcome,
  created: Pick<Channel, 'id' | 'name'> | null = null,
): string {
  if (outcome === 'loaded') {
    return `已创建渠道「${created ? channelLabel(created) : name}」`;
  }
  if (outcome === 'degraded') {
    return `已创建渠道「${name}」，列表暂未刷新（显示的是缓存数据），刷新成功后会出现在列表里`;
  }
  return `已创建渠道「${name}」，列表刷新失败，请下拉刷新确认`;
}

export type ChannelsScreenProps = {
  session: StoredSession;
};

/**
 * 渠道管理页（仅管理员可见）。请求预算规则与密钥页一致：
 * - 每个挂载实例只建一个客户端，用一个 AbortController 统一取消；
 * - 挂载只拉第 1 页，翻页必须手动点“加载更多”；
 * - 下拉刷新、新建成功之后只重拉第 1 页；
 * - 启停/删除/编辑只改本地列表，不再回拉第 1 页；
 * - 测试只在用户按下时发一次，绝不自动跑；
 * - 一页返回的行数少于 PAGE_SIZE 就夹住 total，翻页到此为止；
 * - 只有同一代（generation）里同一页的在飞请求才复用；换账号、下拉刷新、
 *   任何写操作都会推进 generation，旧一代的迟到响应一律丢弃。
 */
export default function ChannelsScreen({ session }: ChannelsScreenProps) {
  const insets = useSafeAreaInsets();
  const baseUrl = session.baseUrl;
  const accountId = accountIdOf(session);

  const scope = useMemo<ChannelsScope>(() => {
    const controller = new AbortController();
    return {
      accountId,
      controller,
      client: new NewApiClient(baseUrl, accountId, controller.signal),
    };
  }, [baseUrl, accountId]);

  const scopeRef = useRef<ChannelsScope | null>(null);
  const flightRef = useRef<Flight | null>(null);
  /** 每个“重新开始”的时点推进一次：旧一代的响应再晚到也不能改界面。 */
  const generationRef = useRef(0);
  /**
   * 启停/删除的同步闩。`mutating` 这个 state 要等下一次提交才生效，
   * 同一帧里的第二下按压看不见它，只有同步闩能挡下来。
   * 记录闩的持有者是哪个 scope：换账号后旧请求的收尾不能替新账号放行。
   */
  const mutatingRef = useRef<ChannelsScope | null>(null);
  /** 测试请求的同步闩，和写操作分开记，失败提示才不会串。 */
  const testingRef = useRef<ChannelsScope | null>(null);

  const [items, setItems] = useState<Channel[]>([]);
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
  const [form, setForm] = useState<FormState>(null);
  const [testingId, setTestingId] = useState<number | null>(null);
  /**
   * 当前列表是不是 429 时从缓存铺底来的。为真时所有写操作（新建/编辑/启停/
   * 删除/测试）一律禁用，只有刷新/重试/“加载更多”还能用。
   */
  const [cacheHydrated, setCacheHydrated] = useState(false);

  const itemsRef = useRef<Channel[]>([]);
  /**
   * 缓存铺底的同步标记。缓存里只有展示用的白名单字段（没有 key、覆盖配置，
   * 状态也可能是旧的），所以这一批列表只能读不能写：编辑会把缺失字段当 null
   * 提交上去，启停会基于过期状态算反。state 要等下一次提交才生效，
   * 同一帧里的按压看不见它，所以另记一份 ref。
   */
  const cacheHydratedRef = useRef(false);

  const markCacheHydrated = useCallback((value: boolean) => {
    cacheHydratedRef.current = value;
    setCacheHydrated(value);
  }, []);

  /**
   * 替换列表时必须同步刷新 ref：429 的空列表判断不能落后一次提交。
   * 顺带在状态边界剥掉明文密钥：服务端回传的 key 不该在 state 里滞留。
   */
  const applyItems = useCallback((next: Channel[]) => {
    const sanitized = next.map(stripChannelKey);
    itemsRef.current = sanitized;
    setItems(sanitized);
  }, []);

  /** 推进 generation：之前所有在飞请求从此刻起都作废。 */
  const invalidate = useCallback(() => {
    generationRef.current += 1;
    return generationRef.current;
  }, []);

  const loadPage = useCallback(
    async (
      target: ChannelsScope,
      nextPage: number,
      mode: LoadMode,
    ): Promise<LoadOutcome> => {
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
        const promise = target.client.getChannels(nextPage, PAGE_SIZE);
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
          return 'stale';
        }
        const pageItems = result.items ?? [];
        // 短页就是末页：把 total 夹到实际行数，“加载更多”随之消失。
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
          // 真的从服务端拿到了第 1 页：缓存铺底的列表已被替换，写操作重新放行。
          markCacheHydrated(false);
          // 只缓存成功的第一页，且按白名单投影：密钥与覆盖配置都不落盘。
          void writeCache<ChannelsCachePage>(
            cacheKey(target.accountId, CACHE_NAME),
            {
              items: merged.map(toCachedChannel),
              total: nextTotal,
            },
          );
        }
        return 'loaded';
      } catch (cause) {
        if (isStale() || isAbortError(cause)) {
          return 'stale';
        }
        if (cause instanceof RateLimitError) {
          // 限流只代表这一轮没拿到数据：保留界面上的内容，最多补一份缓存。
          let savedAt: number | null = null;
          if (nextPage === 1) {
            const cached = await readCache<ChannelsCachePage>(
              cacheKey(target.accountId, CACHE_NAME),
            );
            if (isStale()) {
              return 'stale';
            }
            // 读也要过一遍投影：更早版本写下的缓存里可能还有 key 或覆盖配置，
            // 它们不能借“降级铺底”这条路回到 state 里。
            const cachedItems = (cached?.data?.items ?? []).map(toCachedChannel);
            if (cachedItems.length > 0 && itemsRef.current.length === 0) {
              savedAt = cached?.savedAt ?? null;
              applyItems(cachedItems);
              setPage(1);
              setTotal(
                typeof cached?.data?.total === 'number'
                  ? cached.data.total
                  : cachedItems.length,
              );
              // 这批行只够展示：缺字段、状态也可能过期，写操作必须锁上。
              markCacheHydrated(true);
            }
          }
          setNotice(
            degradedText(
              savedAt,
              cause.retryAfterMs,
              itemsRef.current.length > 0,
            ),
          );
          return 'degraded';
        } else if (isPermissionError(cause)) {
          // 403 不自动重试：权限不会自己变，重发只会继续烧预算。
          setForbidden(true);
          setError('无权限管理渠道');
        } else {
          setError(messageOf(cause));
        }
        return 'failed';
      } finally {
        if (scopeRef.current === target) {
          const latest = flightRef.current;
          // 已经被更新一代的请求接管时，加载态归后者管。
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
    [applyItems, markCacheHydrated],
  );

  // 新 scope（首次挂载或换账号）清空旧界面重新拉第 1 页；离开时中断在途请求。
  useEffect(() => {
    scopeRef.current = scope;
    flightRef.current = null;
    // 换账号就是换一代：旧账号的在飞请求从此作废。
    invalidate();
    // 旧账号的动作收尾时 scope 已经变了，它不会再清这些状态：
    // 必须在这里复位，否则新账号的按钮会一直停在禁用态。
    mutatingRef.current = null;
    testingRef.current = null;
    // 新账号还没读到任何缓存：写入口先按“正常数据”对待。
    markCacheHydrated(false);
    applyItems([]);
    setPage(0);
    setTotal(0);
    setError('');
    setNotice('');
    setFeedback('');
    setForbidden(false);
    setForm(null);
    setTestingId(null);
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
  }, [scope, loadPage, applyItems, invalidate, markCacheHydrated]);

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
    // 上一轮的“已创建/已保存/测试通过”描述的是刷新前的列表，刷新一发起就作废。
    setFeedback('');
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
      setError('无权限管理渠道');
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

  async function toggleStatus(channel: Channel) {
    const target = currentScope();
    // 闩在 await 之前同步落位：同一帧里的第二下按压走不到发请求那一步。
    if (
      !target ||
      forbidden ||
      cacheHydratedRef.current ||
      mutatingRef.current !== null
    ) {
      return;
    }
    mutatingRef.current = target;
    const nextStatus = channel.status === 1 ? 2 : 1;
    setMutating(true);
    try {
      await target.client.updateChannelStatus(channel.id, nextStatus);
      if (scopeRef.current !== target) {
        return;
      }
      // 服务端已确认：本地翻转状态，不再回拉第 1 页。
      invalidate();
      applyItems(
        itemsRef.current.map(current =>
          current.id === channel.id ? { ...current, status: nextStatus } : current,
        ),
      );
    } catch (cause) {
      if (scopeRef.current !== target) {
        return;
      }
      handleActionError(cause, '切换状态失败');
    } finally {
      if (mutatingRef.current === target) {
        mutatingRef.current = null;
      }
      if (scopeRef.current === target) {
        setMutating(false);
      }
    }
  }

  async function runTest(channel: Channel) {
    const target = currentScope();
    if (
      !target ||
      forbidden ||
      cacheHydratedRef.current ||
      testingRef.current !== null
    ) {
      return;
    }
    testingRef.current = target;
    setTestingId(channel.id);
    setFeedback('');
    try {
      const result = await target.client.testChannel(
        channel.id,
        channel.test_model ?? undefined,
      );
      if (scopeRef.current !== target) {
        return;
      }
      setFeedback(testFeedback(channel, result));
    } catch (cause) {
      if (scopeRef.current !== target) {
        return;
      }
      setFeedback(`测试失败：${messageOf(cause)}`);
    } finally {
      if (testingRef.current === target) {
        testingRef.current = null;
      }
      if (scopeRef.current === target) {
        setTestingId(null);
      }
    }
  }

  async function removeChannel(channel: Channel) {
    const target = currentScope();
    if (
      !target ||
      forbidden ||
      cacheHydratedRef.current ||
      mutatingRef.current !== null
    ) {
      return;
    }
    mutatingRef.current = target;
    setMutating(true);
    try {
      await target.client.deleteChannel(channel.id);
      if (scopeRef.current !== target) {
        return;
      }
      // 删掉后就地收敛列表和总数，不再回拉第 1 页。
      invalidate();
      applyItems(itemsRef.current.filter(current => current.id !== channel.id));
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

  function confirmDelete(channel: Channel) {
    // 同一帧里刚发起的动作还没提交 state：同步闩一起看，别再弹一个确认框。
    if (
      forbidden ||
      cacheHydratedRef.current ||
      mutating ||
      mutatingRef.current !== null
    ) {
      return;
    }
    Alert.alert(
      '删除渠道',
      `删除「${channelLabel(channel)}」后无法恢复，确定继续吗？`,
      [
        { text: '取消', style: 'cancel' },
        {
          text: '删除',
          style: 'destructive',
          onPress: () => void removeChannel(channel),
        },
      ],
    );
  }

  /**
   * 弹窗提交。新建是唯一还需要回拉第 1 页的动作（只有服务端知道新条目的
   * 完整字段）；编辑把表单值就地并进列表，并保留服务端维护的只读字段。
   */
  async function handleSave(values: ChannelFormValues): Promise<void> {
    const target = currentScope();
    if (!target) {
      throw new Error('页面已关闭，请重新进入后再试');
    }
    if (!form) {
      throw new Error('表单状态已失效，请重新打开');
    }
    if (cacheHydratedRef.current) {
      // 兜底：弹窗打开后才被 429 铺底换代的情况也不许把缓存行写回服务端。
      throw new Error('当前是缓存数据，请先刷新成功后再提交');
    }
    if (form.mode === 'create') {
      try {
        // 外层封装由 api.ts 负责：POST /api/channel/ 收到的是
        // `{ mode: 'single', channel }`。
        await target.client.createChannel(values);
      } catch (cause) {
        if (scopeRef.current === target && isPermissionError(cause)) {
          setForbidden(true);
          setError('无权限管理渠道');
        }
        // 交给弹窗展示，并保持打开状态。
        throw cause instanceof Error ? cause : new Error(messageOf(cause));
      }
      if (scopeRef.current !== target) {
        return;
      }
      invalidate();
      setForm(null);
      // 弹窗一关，失败原因就没了着落；成功也要给一句回执，别让用户猜。
      // 回执放在刷新之后：刷新可能降级成缓存，那时列表里并没有新渠道，
      // 措辞必须说清“稍后刷新才看得到”，不能让人以为已经在列表里了。
      const outcome = await loadPage(target, 1, 'refresh');
      if (scopeRef.current !== target || outcome === 'stale') {
        return;
      }
      const created =
        outcome === 'loaded'
          ? matchingCreatedChannel(values.name, itemsRef.current)
          : null;
      setFeedback(createFeedback(values.name, outcome, created));
      return;
    }

    const editing = form.channel;
    try {
      await target.client.updateChannel({ id: editing.id, ...values });
    } catch (cause) {
      if (scopeRef.current === target && isPermissionError(cause)) {
        setForbidden(true);
        setError('无权限管理渠道');
      }
      throw cause instanceof Error ? cause : new Error(messageOf(cause));
    }
    if (scopeRef.current !== target) {
      return;
    }
    invalidate();
    setForm(null);
    // 本地副本不带明文 key（applyItems 在状态边界会再剥一次）。
    const local = { ...values };
    delete local.key;
    applyItems(
      itemsRef.current.map(current =>
        current.id === editing.id ? { ...current, ...local } : current,
      ),
    );
    setFeedback(`已保存「${channelLabel({ id: editing.id, name: values.name })}」`);
  }

  const hasMore = items.length > 0 && items.length < total;
  const showEmptyState = !initialLoading && items.length === 0;
  /**
   * 403 之后所有写入口一起禁用：读还可以，写一律不发。
   * 缓存铺底（429）同理：缓存里没有完整字段，状态也可能过期，
   * 刷新成功之前只允许读。
   */
  const actionDisabled =
    forbidden || cacheHydrated || mutating || testingId !== null;

  function openCreate() {
    if (actionDisabled || cacheHydratedRef.current) {
      return;
    }
    setFeedback('');
    setForm({ mode: 'create' });
  }

  function openEdit(channel: Channel) {
    if (actionDisabled || cacheHydratedRef.current) {
      return;
    }
    setFeedback('');
    setForm({ mode: 'edit', channel });
  }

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
            <Text style={styles.title}>渠道</Text>
            <Text style={styles.subtitle} numberOfLines={1}>
              共 {total || items.length} 个 · 分组{' '}
              {session.user?.group || 'default'}
            </Text>
          </View>
          <Pressable
            testID="channels-create"
            accessibilityRole="button"
            accessibilityLabel="新建渠道"
            accessibilityState={{ disabled: actionDisabled }}
            disabled={actionDisabled}
            onPress={openCreate}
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
            testID="channels-forbidden"
          >
            {/* 播报范围盖住标题和原因：只播标题会让读屏用户听不到为什么被拒。 */}
            <View
              style={styles.bannerBody}
              testID="channels-forbidden-live"
              accessibilityRole="alert"
              accessibilityLiveRegion="polite"
            >
              <Text style={styles.bannerDangerTitle}>无权限管理渠道</Text>
              <Text style={styles.bannerText}>
                当前账号没有渠道管理权限，新建、编辑、启停、测试和删除都已禁用。
              </Text>
            </View>
          </View>
        ) : null}

        {notice ? (
          <View
            style={[styles.banner, styles.bannerWarning]}
            testID="channels-notice"
          >
            {/* 标题、降级原因和重试提示一起播报；“重试”按钮留在播报区外，
                仍是独立的可聚焦控件。 */}
            <View
              style={styles.bannerBody}
              testID="channels-notice-live"
              accessibilityRole="alert"
              accessibilityLiveRegion="polite"
            >
              <Text style={styles.bannerWarningTitle}>已降级显示</Text>
              <Text style={styles.bannerText}>{notice}</Text>
            </View>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="重试加载渠道列表"
              onPress={handleRefresh}
              style={styles.bannerAction}
            >
              <Text style={styles.bannerActionText}>重试</Text>
            </Pressable>
          </View>
        ) : null}

        {cacheHydrated ? (
          <View
            style={[styles.banner, styles.bannerWarning]}
            testID="channels-cache-hint"
          >
            {/* 缓存行只够展示：把“先刷新再管理”说清楚，别让用户以为按钮坏了。 */}
            <View
              style={styles.bannerBody}
              testID="channels-cache-hint-live"
              accessibilityRole="alert"
              accessibilityLiveRegion="polite"
            >
              <Text style={styles.bannerWarningTitle}>当前是缓存数据</Text>
              <Text style={styles.bannerText}>
                列表来自本机缓存：字段不完整，状态也可能已过期。
              </Text>
              <Text style={styles.bannerText}>
                刷新成功之前，新建、编辑、启停、测试和删除都已禁用；请先下拉刷新或点重试。
              </Text>
            </View>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="刷新缓存数据后再管理渠道"
              onPress={handleRefresh}
              style={styles.bannerAction}
            >
              <Text style={styles.bannerActionText}>刷新</Text>
            </Pressable>
          </View>
        ) : null}

        {feedback ? (
          <View
            style={[styles.banner, styles.bannerInfo]}
            testID="channels-feedback"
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
            testID="channels-error"
          >
            <Text
              style={styles.bannerDangerTitle}
              accessibilityRole="alert"
              accessibilityLiveRegion="polite"
            >
              {error}
            </Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="重新加载渠道列表"
              onPress={handleRefresh}
              style={styles.bannerAction}
            >
              <Text style={styles.bannerActionText}>重试</Text>
            </Pressable>
          </View>
        ) : null}

        {initialLoading ? (
          <View style={styles.loading} testID="channels-loading">
            <ActivityIndicator color={colors.primary} />
            <Text style={styles.loadingText}>正在加载渠道…</Text>
          </View>
        ) : null}

        {showEmptyState ? (
          <View style={styles.empty} testID="channels-empty">
            <Text style={styles.emptyTitle}>
              {forbidden
                ? '无权限查看渠道'
                : error
                ? '渠道加载失败'
                : notice
                ? '暂时无法加载渠道'
                : '还没有配置任何渠道'}
            </Text>
            <Text style={styles.emptyText}>
              {error ||
                notice ||
                (forbidden
                  ? '当前账号只能管理自己的密钥与日志。'
                  : '在后台配置第一个渠道后，这里会显示渠道列表。')}
            </Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="再次加载渠道列表"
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
            testID={`channel-card-${item.id}`}
          >
            <View style={styles.cardHead}>
              <View style={styles.cardTitle}>
                <Text style={styles.cardName} numberOfLines={1}>
                  {item.name?.trim() || '未命名渠道'}
                </Text>
                <Text
                  style={styles.channelId}
                  numberOfLines={1}
                  testID={`channel-id-${item.id}`}
                >
                  #{item.id}
                </Text>
              </View>
              <View
                style={[
                  styles.badge,
                  item.status === 1
                    ? styles.badgeOn
                    : item.status === 3
                    ? styles.badgeWarn
                    : styles.badgeOff,
                ]}
              >
                <Text
                  style={[
                    styles.badgeText,
                    item.status === 1
                      ? styles.badgeTextOn
                      : item.status === 3
                      ? styles.badgeTextWarn
                      : styles.badgeTextOff,
                  ]}
                >
                  {channelStatusLabel(item.status)}
                </Text>
              </View>
            </View>

            <Text style={styles.cardMeta} numberOfLines={1}>
              {channelTypeLabel(item.type)} · 分组 {item.group || 'default'}
            </Text>
            <Text style={styles.cardMeta} numberOfLines={2}>
              模型 {item.models || '-'}
            </Text>
            <Text style={styles.cardMeta} numberOfLines={1}>
              余额 {formatChannelBalance(item.balance)} · 响应{' '}
              {formatResponseTime(item.response_time)}
            </Text>
            <Text style={styles.cardMeta} numberOfLines={1}>
              优先级 {item.priority ?? '-'} · 权重 {item.weight ?? '-'}
            </Text>

            <View style={styles.actions}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`测试 ${channelLabel(item)}`}
                accessibilityState={{ disabled: actionDisabled }}
                disabled={actionDisabled}
                onPress={() => void runTest(item)}
                style={({ pressed }) => [
                  styles.actionButton,
                  pressed && styles.actionPressed,
                  actionDisabled && styles.disabledButton,
                ]}
              >
                <Text style={styles.actionText}>
                  {testingId === item.id ? '测试中…' : '测试'}
                </Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`${
                  item.status === 1 ? '停用' : '启用'
                } ${channelLabel(item)}`}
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
                accessibilityLabel={`编辑 ${channelLabel(item)}`}
                accessibilityState={{ disabled: actionDisabled }}
                disabled={actionDisabled}
                onPress={() => openEdit(item)}
                style={({ pressed }) => [
                  styles.actionButton,
                  pressed && styles.actionPressed,
                  actionDisabled && styles.disabledButton,
                ]}
              >
                <Text style={styles.actionText}>编辑</Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`删除 ${channelLabel(item)}`}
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

      {form ? (
        <ChannelFormModal
          mode={form.mode}
          channel={form.mode === 'edit' ? form.channel : undefined}
          defaultGroup={session.user?.group || 'default'}
          onClose={() => setForm(null)}
          onSubmit={handleSave}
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
  cardTitle: {
    flex: 1,
    minWidth: 0,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  cardName: {
    flexShrink: 1,
    fontSize: 15,
    fontWeight: '600',
    color: colors.text,
  },
  channelId: {
    flexShrink: 0,
    overflow: 'hidden',
    borderRadius: radius.sm,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    backgroundColor: colors.background,
    paddingHorizontal: spacing.sm,
    paddingVertical: 2,
    fontSize: 11,
    fontWeight: '600',
    color: colors.textSecondary,
  },
  badge: {
    flexShrink: 0,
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
  badgeWarn: {
    backgroundColor: colors.warningSoft,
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
  badgeTextWarn: {
    color: colors.warning,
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
    paddingHorizontal: 2,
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
