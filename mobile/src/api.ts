import AsyncStorage from '@react-native-async-storage/async-storage';
import { encryptLoginPassword } from './crypto/login-crypto';
import { SessionExpiredError, SessionNetworkError } from './session-errors';
import {
  acquireSlot,
  noteLimited,
  noteServed,
  releaseSlot,
  type RateLimitClass,
} from './rate-limit';
import type {
  ApiEnvelope,
  EncryptionKeyInfo,
  LogStat,
  LoginChallenge,
  LoginResult,
  NewApiStatus,
  PageResult,
  QuotaDateItem,
  SelfUser,
  TokenItem,
} from './types';

export { SessionExpiredError, SessionNetworkError } from './session-errors';

export type StoredSession = {
  baseUrl: string;
  access_token: string;
  access_expires_at: number;
  refresh_token?: string;
  session_id?: string;
  user?: SelfUser;
};

type AccountStore = {
  version: 2;
  activeAccountId: string | null;
  accounts: Record<string, StoredSession>;
};

type AccountStoreMigration =
  | { kind: 'accounts'; snapshot: string | null; store: AccountStore }
  | {
      kind: 'legacy-session';
      accountSnapshot: string | null;
      legacySnapshot: string;
      store: AccountStore;
    };

const LEGACY_SESSION_KEY = 'newapi.session.v1';
const ACCOUNTS_KEY = 'newapi.accounts.v2';
const PAGE_SIZE = 100;
const MAX_TOKEN_PAGES = 20;
const DEFAULT_REQUEST_TIMEOUT_MS = 20_000;

function abortErrorFrom(signal?: AbortSignal): Error {
  const reason = signal?.reason;
  if (reason instanceof Error && reason.name === 'AbortError') {
    return reason;
  }
  const error = new Error('请求已取消');
  error.name = 'AbortError';
  return error;
}

function timeoutError(): SessionNetworkError {
  return new SessionNetworkError('请求超时，请检查网络');
}

/** Wait for a rate-limit slot without making cancellation wait behind the queue. */
function acquireSlotWithAbort(critical: boolean, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(abortErrorFrom(signal));
  }
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    let slotGranted = false;
    let releaseOnGrant = false;
    const cleanup = () => signal.removeEventListener('abort', onAbort);
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(abortErrorFrom(signal));
      if (slotGranted) {
        releaseSlot();
      } else {
        releaseOnGrant = true;
      }
    };
    const acquisition = acquireSlot(critical);
    signal.addEventListener('abort', onAbort, { once: true });
    acquisition.then(
      () => {
        slotGranted = true;
        if (releaseOnGrant) {
          releaseSlot();
          return;
        }
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      },
    );
    // The signal may have aborted between the initial check and listener setup.
    if (signal.aborted) onAbort();
  });
}

/**
 * Fetch with a deadline that can also be cancelled by the caller. Headers are
 * not the end of a request: the deadline and external signal stay attached until
 * the response body has been consumed.
 */
export async function fetchWithTimeout(
  input: RequestInfo | URL,
  init: RequestInit = {},
  timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<Response> {
  const controller = new AbortController();
  let timedOut = false;
  let cleanedUp = false;
  const abort = () => controller.abort();
  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    clearTimeout(timeoutId);
    signal?.removeEventListener('abort', abort);
  };
  const stoppedError = (): Error | null => {
    if (timedOut) return timeoutError();
    if (signal?.aborted) return abortErrorFrom(signal);
    return null;
  };
  const classifyError = (error: unknown): unknown => stoppedError() ?? error;

  if (signal?.aborted) {
    abort();
  } else {
    signal?.addEventListener('abort', abort, { once: true });
  }
  const timeoutId = setTimeout(() => {
    timedOut = true;
    abort();
  }, timeoutMs);

  const consumeBody = async <T,>(read: () => Promise<T>): Promise<T> => {
    try {
      const result = await read();
      const stopped = stoppedError();
      if (stopped) throw stopped;
      return result;
    } catch (error) {
      throw classifyError(error);
    } finally {
      cleanup();
    }
  };

  try {
    const response = await fetch(input, { ...init, signal: controller.signal });
    return new Proxy(response, {
      get(target, property) {
        if (property === 'json' || property === 'text') {
          return (...args: unknown[]) =>
            consumeBody(() => Reflect.apply(target[property], target, args));
        }
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  } catch (error) {
    cleanup();
    throw classifyError(error);
  }
}

function isAbortError(error: unknown): boolean {
  return Boolean(
    error &&
      typeof error === 'object' &&
      'name' in error &&
      (error as { name?: unknown }).name === 'AbortError',
  );
}

/** 站点在密码步骤后要求 2FA 验证码时抛出，登录页据此切换到验证码步骤。 */
export class LoginVerificationRequiredError extends Error {
  readonly challenge: LoginChallenge;

  constructor(message: string, challenge: LoginChallenge) {
    super(message);
    this.name = 'LoginVerificationRequiredError';
    this.challenge = challenge;
  }
}

/**
 * new-api 返回 429 时抛出。调用方保留界面上的缓存数据并稍后重试，
 * 因为 429 只说明这一轮被限流，不代表账号或数据有问题。
 */
export class RateLimitError extends Error {
  readonly retryAfterMs: number | null;
  readonly limited: boolean;

  constructor(retryAfterMs: number | null = null) {
    super('站点接口限流（429），已保留上一次数据，稍后自动重试');
    this.name = 'RateLimitError';
    this.retryAfterMs = retryAfterMs;
    this.limited = true;
  }
}

/** new-api 把 Retry-After 写成整数秒（固定窗口限流器）。 */
export function retryAfterMsOf(headers: Record<string, string>): number | null {
  const raw = (headers['retry-after'] ?? '').trim();
  if (raw) {
    const seconds = Number(raw);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return seconds * 1000;
    }
    const at = Date.parse(raw);
    if (Number.isFinite(at)) {
      return at - Date.now();
    }
  }
  return null;
}

/**
 * 登录、刷新、登出和令牌密钥读取走的是 new-api 的 CriticalRateLimit
 * （默认 20 次 / 20 分钟），比整个 /api 分组的限额紧得多，单独一档排队。
 */
const CRITICAL_ROUTE_PATTERN =
  /^\/api\/user\/(auth\/|login)|^\/api\/token\/(?:\d+\/key|batch\/keys)/;

function rateLimitClassOf(path: string): RateLimitClass {
  return CRITICAL_ROUTE_PATTERN.test(path) ? 'critical' : 'global';
}

type RawResponse = {
  ok: boolean;
  status: number;
  data: ApiEnvelope<unknown>;
  headers: Record<string, string>;
};

/** Refresh a moment before the server would reject the token, not after. */
const TOKEN_REFRESH_SKEW_SECONDS = 60;

/** A machine clock behind the server's must not turn every request into a refresh. */
const PROACTIVE_REFRESH_COOLDOWN_MS = 60_000;

/**
 * new-api reports a missing credential with HTTP 200 and a message such as
 * "无权进行此操作，未登录且未提供 access token", so the status code alone cannot
 * tell a dead session from an ordinary failure.
 */
const AUTH_FAILURE_PATTERN =
  /未登录|未提供\s*access\s*token|access\s*token\s*(?:无效|缺失|错误|过期)|invalid\s+access\s+token|access\s+token\s+(?:expired|invalid)|unauthorized|not\s+logged\s+in|login\s+(?:has\s+)?expired/i;

function isAuthFailure(response: RawResponse): boolean {
  if (response.status === 401) {
    return true;
  }
  if (response.data?.success) {
    return false;
  }
  return AUTH_FAILURE_PATTERN.test(response.data?.message ?? '');
}

const REFRESH_AUTH_FAILURE_PATTERN =
  /(?:invalid|expired|revoked)\s+refresh\s+(?:token|cookie)|refresh\s+(?:token|cookie)\s+(?:(?:is|has)\s+)?(?:invalid|expired|revoked)|(?:无效|已(?:经)?过期|已(?:经)?失效)(?:的)?刷新(?:令牌|token)|刷新(?:令牌|token)\s*(?:无效|已(?:经)?过期|已(?:经)?失效)/i;

function isRefreshAuthFailure(response: RawResponse): boolean {
  return (
    isAuthFailure(response) ||
    REFRESH_AUTH_FAILURE_PATTERN.test(response.data?.message ?? '')
  );
}

/**
 * True when the access token is expired or about to be. Refreshing up front
 * avoids the burst of 401s a cold start otherwise produces, where a failed
 * refresh could race the in-flight requests and drop the session they rely on.
 */
export function accessTokenNeedsRefresh(session: StoredSession): boolean {
  const now = Math.floor(Date.now() / 1000);
  const declared = session.access_expires_at;
  if (!Number.isFinite(declared) || declared <= 0) {
    return false;
  }
  // Sites report the expiry in seconds; tolerate milliseconds just in case.
  const seconds = declared > 1e11 ? Math.floor(declared / 1000) : declared;
  return seconds - TOKEN_REFRESH_SKEW_SECONDS <= now;
}

function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, '');
}

export function accountIdOf(session: StoredSession): string {
  const site = normalizeBaseUrl(session.baseUrl);
  const identity = session.user?.id ?? session.user?.username ?? '';
  return `${site}|${identity}`;
}

const refreshFlights = new Map<string, Promise<StoredSession>>();

export function refreshAccountSecret(
  accountId: string,
  refresh: () => Promise<StoredSession>,
): Promise<StoredSession> {
  const existing = refreshFlights.get(accountId);
  if (existing) return existing;
  const flight = refresh().finally(() => {
    if (refreshFlights.get(accountId) === flight) refreshFlights.delete(accountId);
  });
  refreshFlights.set(accountId, flight);
  return flight;
}

function refreshAccountSession(
  accountId: string,
  previousSession: StoredSession,
  refresh: () => Promise<StoredSession>,
): Promise<StoredSession> {
  return refreshAccountSecret(accountId, async () => {
    const latest = await loadSessionById(accountId);
    if (!latest) {
      throw new SessionExpiredError();
    }
    if (
      !authStateEqual(previousSession, latest) ||
      previousSession.access_expires_at !== latest.access_expires_at
    ) {
      return latest;
    }
    return refresh();
  });
}

export function __resetRefreshCoordinatorForTests(): void {
  refreshFlights.clear();
}

export function isSameAccount(a: StoredSession, b: StoredSession): boolean {
  if (normalizeBaseUrl(a.baseUrl) !== normalizeBaseUrl(b.baseUrl)) {
    return false;
  }
  const aId = a.user?.id;
  const bId = b.user?.id;
  if (aId != null && bId != null) {
    return aId === bId;
  }
  const aUsername = a.user?.username;
  const bUsername = b.user?.username;
  return Boolean(aUsername && bUsername && aUsername === bUsername);
}

/** 只比较认证状态；资料或有效期更新不能阻止刷新时的 CAS。 */
function authStateEqual(a: StoredSession, b: StoredSession): boolean {
  return (
    normalizeBaseUrl(a.baseUrl) === normalizeBaseUrl(b.baseUrl) &&
    a.access_token === b.access_token &&
    (a.refresh_token ?? '') === (b.refresh_token ?? '') &&
    (a.session_id ?? '') === (b.session_id ?? '')
  );
}

/** Field-level comparison, so a no-op refresh does not rewrite the store. */
export function sessionsEqual(a: StoredSession, b: StoredSession): boolean {
  if (a === b) {
    return true;
  }
  if (!authStateEqual(a, b) || a.access_expires_at !== b.access_expires_at) {
    return false;
  }
  return JSON.stringify(a.user ?? null) === JSON.stringify(b.user ?? null);
}

function mergeLatestProfile(session: StoredSession, latest: StoredSession): StoredSession {
  if (!latest.user) {
    return session;
  }
  return {
    ...session,
    user: {
      ...session.user,
      ...latest.user,
    },
  };
}

export function hostOf(baseUrl: string): string {
  try {
    return new URL(baseUrl).host;
  } catch {
    return baseUrl;
  }
}

/**
 * fetch 抛出的原生错误只有 “Network request failed”，用户看不出是明文被拦、
 * 域名解析失败还是证书不受信。按协议补一句提示，至少能点出 http 这个最常见的坑。
 */
function cleartextHint(baseUrl: string): string {
  return /^http:\/\//i.test(baseUrl.trim()) ? '（当前是 http:// 明文地址，需确认服务器支持）' : '';
}

/** 与站点同源的 Origin，用于通过 new-api 的 SessionCookieOriginGuard 校验。 */
function originOf(baseUrl: string): string {
  try {
    const parsed = new URL(baseUrl);
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return baseUrl;
  }
}

function collectHeaders(headers: Headers | Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  const headerList = headers as Headers;
  if (typeof headerList.forEach === 'function') {
    headerList.forEach((value, key) => {
      out[String(key).toLowerCase()] = String(value);
    });
  } else {
    const headerRecord = headers as Record<string, string>;
    Object.keys(headerRecord).forEach((key) => {
      out[key.toLowerCase()] = headerRecord[key];
    });
  }
  return out;
}

function getRefreshCookie(headers: Record<string, string>): string | undefined {
  const header = headers['set-cookie'] ?? '';
  const match = /new_api_refresh=([^;]+)/i.exec(header);
  if (!match) {
    return undefined;
  }
  try {
    return decodeURIComponent(match[1]);
  } catch {
    throw new SessionNetworkError('Malformed refresh cookie');
  }
}

let accountWriteChain: Promise<void> = Promise.resolve();

function serializeAccountWrite<T>(write: () => Promise<T>): Promise<T> {
  const result = accountWriteChain.then(write, write);
  accountWriteChain = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

function emptyAccountStore(): AccountStore {
  return { version: 2, activeAccountId: null, accounts: {} };
}

function migrateAccountKeys(store: AccountStore): { store: AccountStore; changed: boolean } {
  const groups = new Map<string, Array<{ key: string; session: StoredSession }>>();
  for (const [key, session] of Object.entries(store.accounts)) {
    const id = accountIdOf(session);
    const group = groups.get(id);
    if (group) {
      group.push({ key, session });
    } else {
      groups.set(id, [{ key, session }]);
    }
  }

  const accounts: AccountStore['accounts'] = {};
  for (const [id, entries] of groups) {
    const first = entries[0];
    if (entries.some((entry) => !sessionsEqual(first.session, entry.session))) {
      // 一个规范 key 不能代表两个不同登录；整个 store 保持原样，避免部分覆盖。
      return { store, changed: false };
    }
    const selected = entries.find((entry) => entry.key === store.activeAccountId) ?? first;
    accounts[id] = selected.session;
  }

  const oldActive = store.activeAccountId ? store.accounts[store.activeAccountId] : undefined;
  const activeAccountId = oldActive ? accountIdOf(oldActive) : null;
  const oldKeys = Object.keys(store.accounts);
  const changed =
    oldKeys.length !== Object.keys(accounts).length ||
    oldKeys.some((key) => !Object.prototype.hasOwnProperty.call(accounts, key)) ||
    store.activeAccountId !== activeAccountId;
  return {
    store: changed ? { ...store, accounts, activeAccountId } : store,
    changed,
  };
}

function isStoredSession(value: unknown): value is StoredSession {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const session = value as Partial<StoredSession>;
  return typeof session.baseUrl === 'string' && typeof session.access_token === 'string';
}

function parseAccountStore(raw: string | null): AccountStore | null {
  if (!raw) {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as Partial<AccountStore> | null;
    if (
      !parsed ||
      parsed.version !== 2 ||
      !parsed.accounts ||
      typeof parsed.accounts !== 'object' ||
      Array.isArray(parsed.accounts) ||
      !Object.values(parsed.accounts).every(isStoredSession) ||
      (parsed.activeAccountId != null && typeof parsed.activeAccountId !== 'string')
    ) {
      return null;
    }
    return {
      version: 2,
      activeAccountId: parsed.activeAccountId ?? null,
      accounts: parsed.accounts,
    };
  } catch {
    return null;
  }
}

function parseLegacySession(raw: string | null): StoredSession | null {
  if (!raw) {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    return isStoredSession(parsed) && parsed.baseUrl && parsed.access_token ? parsed : null;
  } catch {
    return null;
  }
}

function findAccountKey(store: AccountStore, accountId: string): string | null {
  if (Object.prototype.hasOwnProperty.call(store.accounts, accountId)) {
    return accountId;
  }
  const matches = Object.keys(store.accounts).filter(
    (key) => accountIdOf(store.accounts[key]) === accountId,
  );
  if (matches.length === 0) {
    return null;
  }
  return store.activeAccountId && matches.includes(store.activeAccountId)
    ? store.activeAccountId
    : matches[0];
}

async function readAccountStore(): Promise<AccountStore> {
  const raw = await AsyncStorage.getItem(ACCOUNTS_KEY);
  const parsed = parseAccountStore(raw);
  if (parsed) {
    const migration = migrateAccountKeys(parsed);
    if (migration.changed) {
      scheduleAccountStoreMigration({
        kind: 'accounts',
        snapshot: raw,
        store: migration.store,
      });
    }
    return migration.store;
  }

  const legacyRaw = await AsyncStorage.getItem(LEGACY_SESSION_KEY);
  const legacy = parseLegacySession(legacyRaw);
  if (legacyRaw && legacy) {
    const store = emptyAccountStore();
    const id = accountIdOf(legacy);
    store.accounts[id] = legacy;
    store.activeAccountId = id;
    scheduleAccountStoreMigration({
      kind: 'legacy-session',
      accountSnapshot: raw,
      legacySnapshot: legacyRaw,
      store,
    });
    return store;
  }
  return emptyAccountStore();
}

async function writeAccountStore(store: AccountStore): Promise<void> {
  await AsyncStorage.setItem(ACCOUNTS_KEY, JSON.stringify(store));
}

/** 迁移写入排在同一串行队列中，并在锁内重读快照，避免覆盖更新的账号状态。 */
function scheduleAccountStoreMigration(migration: AccountStoreMigration): void {
  void serializeAccountWrite(async () => {
    try {
      if (migration.kind === 'accounts') {
        if ((await AsyncStorage.getItem(ACCOUNTS_KEY)) !== migration.snapshot) {
          return;
        }
        await AsyncStorage.setItem(ACCOUNTS_KEY, JSON.stringify(migration.store));
        return;
      }
      if (
        (await AsyncStorage.getItem(ACCOUNTS_KEY)) !== migration.accountSnapshot ||
        (await AsyncStorage.getItem(LEGACY_SESSION_KEY)) !== migration.legacySnapshot
      ) {
        return;
      }
      await AsyncStorage.setItem(ACCOUNTS_KEY, JSON.stringify(migration.store));
      await AsyncStorage.removeItem(LEGACY_SESSION_KEY);
    } catch {
      // 继续使用内存中的迁移结果；写入失败不能当成存储损坏并回退到单会话。
    }
  }).catch(() => {
    // 持久化失败只影响迁移，读取仍返回内存中的迁移结果。
  });
}

export async function listAccounts(): Promise<StoredSession[]> {
  return Object.values((await readAccountStore()).accounts);
}

export async function loadSession(): Promise<StoredSession | null> {
  const store = await readAccountStore();
  return store.activeAccountId ? (store.accounts[store.activeAccountId] ?? null) : null;
}

export async function loadSessionById(accountId: string): Promise<StoredSession | null> {
  const store = await readAccountStore();
  const key = findAccountKey(store, accountId);
  return key ? store.accounts[key] : null;
}

/**
 * 更新账号数据但不改变当前活跃账号（后台刷新时使用）。
 * 传入 `expected` 时按认证状态执行 compare-and-swap：账号已删除则返回 null，
 * 认证状态并发变化则返回最新会话，避免旧刷新结果覆盖新登录；仅资料变化时
 * 将最新资料合并到刷新后的会话。
 */
export async function storeSession(
  session: StoredSession,
  expected?: StoredSession,
): Promise<StoredSession | null> {
  return serializeAccountWrite(async () => {
    const store = await readAccountStore();
    let nextSession = session;
    if (expected) {
      const expectedId = accountIdOf(expected);
      const key = findAccountKey(store, expectedId);
      if (!key) {
        return (
          Object.values(store.accounts).find((candidate) => isSameAccount(candidate, expected)) ??
          null
        );
      }
      const latest = store.accounts[key];
      if (!authStateEqual(expected, latest)) {
        return latest;
      }
      nextSession = mergeLatestProfile(session, latest);
    }
    const id = accountIdOf(nextSession);
    const existing = store.accounts[id];
    const activeEntry = store.activeAccountId ? store.accounts[store.activeAccountId] : null;
    const needsMigration = Boolean(
      activeEntry && store.activeAccountId !== id && isSameAccount(activeEntry, nextSession),
    );
    if (existing && sessionsEqual(existing, nextSession) && !needsMigration) {
      return existing;
    }
    store.accounts[id] = nextSession;
    // 账号 id 优先使用用户 id，刷新可能把同一次登录写到新 key 上；跟着迁移，
    // 否则活跃账号一直指向旧条目，看板就再也取不到它的令牌。
    const activeId = store.activeAccountId;
    if (activeId && activeId !== id) {
      const active = store.accounts[activeId];
      if (active && isSameAccount(active, nextSession)) {
        delete store.accounts[activeId];
        store.activeAccountId = id;
      }
    }
    await writeAccountStore(store);
    return nextSession;
  });
}

export async function saveSession(session: StoredSession | null): Promise<void> {
  await serializeAccountWrite(async () => {
    const store = await readAccountStore();
    if (session) {
      const id = accountIdOf(session);
      store.accounts[id] = session;
      store.activeAccountId = id;
    } else {
      if (store.activeAccountId) {
        delete store.accounts[store.activeAccountId];
      }
      const remaining = Object.keys(store.accounts);
      store.activeAccountId = remaining[0] ?? null;
    }
    await writeAccountStore(store);
  });
}

export async function setActiveAccount(accountId: string): Promise<StoredSession | null> {
  return serializeAccountWrite(async () => {
    const store = await readAccountStore();
    const key = findAccountKey(store, accountId);
    if (!key) {
      return null;
    }
    if (store.activeAccountId !== key) {
      store.activeAccountId = key;
      await writeAccountStore(store);
    }
    return store.accounts[key];
  });
}

export async function removeAccount(accountId: string, expected?: StoredSession): Promise<void> {
  await serializeAccountWrite(async () => {
    const store = await readAccountStore();
    const key = findAccountKey(store, accountId);
    if (!key) {
      return;
    }
    if (expected && !sessionsEqual(expected, store.accounts[key])) {
      return;
    }
    delete store.accounts[key];
    if (store.activeAccountId === key) {
      const remaining = Object.keys(store.accounts);
      store.activeAccountId = remaining[0] ?? null;
    }
    await writeAccountStore(store);
  });
}

export function formatQuota(quota: number, status: NewApiStatus | null): string {
  if (status && !status.display_in_currency) {
    return String(quota);
  }
  if (!status || !Number.isFinite(status.quota_per_unit) || status.quota_per_unit <= 0) {
    return String(quota);
  }

  const usd = quota / status.quota_per_unit;
  const type = (status.quota_display_type ?? 'USD').toUpperCase();

  if (type === 'TOKENS') {
    return String(quota);
  }
  if (type === 'CNY') {
    return `CNY ${usd * (status.usd_exchange_rate || 1)}`;
  }
  if (type === 'CUSTOM') {
    const symbol = status.custom_currency_symbol || '';
    const rate = status.custom_currency_exchange_rate || 1;
    return `${symbol}${usd * rate}`.trim();
  }
  return `$${usd}`;
}

export class NewApiClient {
  /** When the token was last refreshed ahead of time, to keep a skewed clock in check. */
  private lastProactiveRefreshAt = 0;
  private readonly abortController = new AbortController();

  constructor(
    private readonly baseUrlInput: string,
    private readonly accountId?: string,
    signal?: AbortSignal,
  ) {
    const abort = () => this.abortController.abort();
    if (signal?.aborted) {
      abort();
    } else {
      signal?.addEventListener('abort', abort, { once: true });
    }
  }

  cancelPendingRequests(): void {
    this.abortController.abort();
  }

  private get baseUrl() {
    return normalizeBaseUrl(this.baseUrlInput);
  }

  private async scopedSession(): Promise<StoredSession | null> {
    const store = await readAccountStore();
    const key = this.accountId ? findAccountKey(store, this.accountId) : null;
    const direct = key ? store.accounts[key] : null;
    if (direct?.access_token) {
      return direct;
    }
    // 存储的 key 可能已经不再等于创建客户端时的 id（旧版本，或刷新重写过账号）；
    // 直接账号和活跃回退必须来自同一快照，避免读取之间重新登录后被误登出。
    const active = store.activeAccountId ? store.accounts[store.activeAccountId] : null;
    if (active?.access_token && normalizeBaseUrl(active.baseUrl) === this.baseUrl) {
      return active;
    }
    return direct;
  }

  /** 只清除失效会话所属的账号，不牵连其它账号。 */
  private async dropSession(session: StoredSession | null): Promise<void> {
    const accountId = session ? accountIdOf(session) : this.accountId;
    if (!accountId) {
      return;
    }
    await removeAccount(accountId, session ?? undefined);
  }

  private endpoint(path: string) {
    return `${this.baseUrl}${path}`;
  }

  /**
   * 走客户端的请求预算（见 rate-limit.ts）发一个请求：预算不足时排队等待，
   * 而不是让服务端回 429。返回 429 时不在这里重试——服务端给出的等待时间
   * 会作为退避写进预算，由调用方决定是否还要再发一次。
   */
  private async rawRequest(
    path: string,
    init: {
      method?: string;
      headers?: Record<string, string>;
      body?: string;
    } = {},
  ): Promise<RawResponse> {
    const cls = rateLimitClassOf(path);
    await acquireSlotWithAbort(cls === 'critical', this.abortController.signal);
    try {
      const headers: Record<string, string> = {
        Accept: 'application/json',
        // 让 new-api 的错误提示按中文返回（语言回退链：用户设置 -> 上下文 -> 请求头 -> 默认）
        'Accept-Language': 'zh-CN',
        ...(init.headers ?? {}),
      };
      let response: Response;
      try {
        response = await fetchWithTimeout(
          this.endpoint(path),
          {
            method: init.method ?? 'GET',
            headers,
            body: init.body,
          },
          DEFAULT_REQUEST_TIMEOUT_MS,
          this.abortController.signal,
        );
      } catch (error) {
        if (
          isAbortError(error) ||
          this.abortController.signal.aborted ||
          error instanceof SessionNetworkError
        ) {
          throw error;
        }
        // 明文 HTTP 被系统策略拦掉、DNS 解析失败、证书不受信都会落到这里，
        // 原生 fetch 只会抛出 “Network request failed”，对用户毫无指向性。
        throw new Error(`无法连接 ${hostOf(this.baseUrl)}，请检查地址是否可达${cleartextHint(this.baseUrl)}`);
      }
      const responseHeaders = collectHeaders(response.headers);
      let data: ApiEnvelope<unknown> = { success: response.ok };
      try {
        data = (await response.json()) as ApiEnvelope<unknown>;
      } catch (error) {
        if (
          isAbortError(error) ||
          this.abortController.signal.aborted ||
          error instanceof SessionNetworkError
        ) {
          throw error;
        }
        data = { success: response.ok };
      }
      const result: RawResponse = {
        ok: response.ok,
        status: response.status,
        data,
        headers: responseHeaders,
      };
      if (result.status === 429) {
        noteLimited(cls, retryAfterMsOf(result.headers));
      } else {
        noteServed();
      }
      return result;
    } finally {
      releaseSlot();
    }
  }

  private async request<T>(
    path: string,
    init: Parameters<NewApiClient['rawRequest']>[1] & { auth?: boolean } = {},
  ): Promise<T> {
    const sendInit = { method: init.method, headers: init.headers, body: init.body };
    const session = await this.scopedSession();
    if (init.auth !== false && !session?.access_token) {
      // 照样发出去只会换来 new-api 的“未登录且未提供 access token”，
      // 那句话会原样变成界面上刺眼的红色提示。
      throw new SessionExpiredError();
    }

    const headers: Record<string, string> = { ...(init.headers ?? {}) };
    let current = session;
    if (
      current?.refresh_token &&
      Date.now() - this.lastProactiveRefreshAt > PROACTIVE_REFRESH_COOLDOWN_MS &&
      accessTokenNeedsRefresh(current)
    ) {
      try {
        const refreshed = await this.tryRefresh(current);
        if (refreshed) {
          this.lastProactiveRefreshAt = Date.now();
          current = refreshed;
        }
      } catch (refreshError) {
        // 限流和传输失败不代表会话失效，只有明确的过期才能删除账号。
        if (
          refreshError instanceof RateLimitError ||
          refreshError instanceof SessionNetworkError
        ) {
          throw refreshError;
        }
        if (refreshError instanceof SessionExpiredError) {
          await this.dropSession(current ?? session);
        }
        throw refreshError;
      }
    }
    if (current?.access_token) {
      headers.Authorization = `Bearer ${current.access_token}`;
    }

    let response = await this.rawRequest(path, { ...sendInit, headers });
    if (response.status === 429) {
      throw new RateLimitError(retryAfterMsOf(response.headers));
    }
    if (isAuthFailure(response)) {
      let refreshed: StoredSession | null = null;
      try {
        refreshed = current?.refresh_token ? await this.tryRefresh(current) : null;
      } catch (refreshError) {
        // 刷新被限流或站点不可达不代表会话失效，别把账号丢掉。
        if (
          refreshError instanceof RateLimitError ||
          refreshError instanceof SessionNetworkError
        ) {
          throw refreshError;
        }
        if (refreshError instanceof SessionExpiredError) {
          await this.dropSession(current ?? session);
        }
        throw refreshError;
      }
      if (refreshed?.access_token) {
        // 用刷新刚拿到的令牌重试：重新读存储可能取不到，请求就光着出去了。
        current = refreshed;
        headers.Authorization = `Bearer ${refreshed.access_token}`;
        response = await this.rawRequest(path, { ...sendInit, headers });
        if (response.status === 429) {
          throw new RateLimitError(retryAfterMsOf(response.headers));
        }
      }
      if (!refreshed?.access_token || isAuthFailure(response)) {
        await this.dropSession(current ?? session);
        throw new SessionExpiredError();
      }
    }

    if (!response.data.success) {
      throw new Error(response.data.message || `请求失败 (${response.status})`);
    }
    return response.data.data as T;
  }

  private tryRefresh(session: StoredSession): Promise<StoredSession> {
    // new-api rotates the refresh cookie on every use, so parallel 401s must
    // not each redeem the same token; the losers would look like a dead session.
    return refreshAccountSession(accountIdOf(session), session, () => this.refresh(session));
  }

  getStatus(): Promise<NewApiStatus> {
    // 公共接口：登录页在任何会话存在之前就会调用它。
    return this.request<NewApiStatus>('/api/status', { auth: false });
  }

  /** GET /api/user/login/encryption-key，站点未开启加密时 enabled 为 false。 */
  async getEncryptionKey(): Promise<EncryptionKeyInfo> {
    const response = await this.rawRequest('/api/user/login/encryption-key');
    if (response.status === 429) {
      throw new RateLimitError(retryAfterMsOf(response.headers));
    }
    if (!response.data.success) {
      throw new Error(response.data.message || '获取登录加密公钥失败');
    }
    return (response.data.data ?? { enabled: false }) as EncryptionKeyInfo;
  }

  async passwordLogin(username: string, password: string): Promise<LoginResult> {
    const status = await this.getStatus();
    if (!status.password_login_enabled) {
      throw new Error('该中转站未开放账号密码登录');
    }
    if (status.turnstile_check) {
      throw new Error('该中转站开启了 Cloudflare Turnstile 验证，第三方客户端无法完成登录');
    }

    const body: Record<string, string> = { username };
    if (status.password_login_encryption_enabled) {
      const key = await this.getEncryptionKey();
      if (!key.enabled || !key.kid || !key.public_key) {
        throw new Error('该中转站开启了登录密码加密，但未能获取公钥，请稍后重试');
      }
      const encrypted = encryptLoginPassword(password, { kid: key.kid, public_key: key.public_key });
      body.password_encrypted = encrypted.password_encrypted;
      body.encryption_key_id = encrypted.encryption_key_id;
    } else {
      body.password = password;
    }

    const login = await this.rawRequest('/api/user/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (login.status === 429) {
      throw new RateLimitError(retryAfterMsOf(login.headers));
    }
    if (!login.data.success) {
      throw new Error(login.data.message || '登录失败');
    }

    const data = login.data.data as (LoginResult & Partial<LoginChallenge>) | undefined;
    if (!data || typeof data !== 'object') {
      throw new Error('登录响应异常，请稍后重试');
    }
    if (data.require_verification) {
      const twoFa = (data.methods ?? []).find(
        (method) => method.method === '2fa' && method.available,
      );
      if (!twoFa) {
        throw new Error(
          '该账号使用的登录验证方式暂不支持，请先在网页端完成验证流程',
        );
      }
      const challenge: LoginChallenge = {
        require_verification: true,
        flow_token: data.flow_token ?? '',
        expires_at: data.expires_at ?? 0,
        methods: data.methods ?? [],
      };
      throw new LoginVerificationRequiredError(
        '该账号开启了 2FA 验证，请输入动态验证码完成登录',
        challenge,
      );
    }
    if (!data.access_token) {
      throw new Error('登录响应缺少访问令牌，请稍后重试');
    }

    const refreshToken = getRefreshCookie(login.headers);
    await saveSession({
      baseUrl: this.baseUrl,
      access_token: data.access_token,
      access_expires_at: data.access_expires_at,
      refresh_token: refreshToken,
      session_id: data.session?.sid,
      user: data.user,
    });
    return data as LoginResult;
  }

  /** 通过 new-api 新版登录验证流程提交 2FA 验证码。 */
  async verifyLogin(flowToken: string, code: string): Promise<LoginResult> {
    const response = await this.rawRequest('/api/user/login/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ flow_token: flowToken, code: code.trim(), method: '2fa' }),
    });
    if (response.status === 429) {
      throw new RateLimitError(retryAfterMsOf(response.headers));
    }
    if (!response.data.success) {
      throw new Error(response.data.message || '登录验证失败');
    }

    const data = response.data.data as LoginResult | undefined;
    if (!data?.access_token) {
      throw new Error('登录验证响应缺少访问令牌，请稍后重试');
    }
    const refreshToken = getRefreshCookie(response.headers);
    await saveSession({
      baseUrl: this.baseUrl,
      access_token: data.access_token,
      access_expires_at: data.access_expires_at,
      refresh_token: refreshToken,
      session_id: data.session?.sid,
      user: data.user,
    });
    return data;
  }

  /** 兑换刷新 Cookie，并返回它产生的新会话。 */
  async refresh(session: StoredSession): Promise<StoredSession> {
    if (!session?.refresh_token) {
      throw new SessionExpiredError('缺少刷新令牌，请重新登录');
    }
    let response: RawResponse;
    try {
      response = await this.rawRequest('/api/user/auth/refresh', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: `new_api_refresh=${encodeURIComponent(session.refresh_token)}`,
          'X-Auth-Session': session.session_id ?? '',
          Origin: originOf(this.baseUrl),
        },
        body: '{}',
      });
    } catch (error) {
      if (
        error instanceof RateLimitError ||
        error instanceof SessionExpiredError ||
        error instanceof SessionNetworkError ||
        isAbortError(error)
      ) {
        throw error;
      }
      throw new SessionNetworkError(error instanceof Error ? error.message : String(error));
    }
    if (response.status === 429) {
      // 会话本身没问题，只是关键路由的预算用完了。
      throw new RateLimitError(retryAfterMsOf(response.headers));
    }
    if (response.status === 408 || response.status >= 500) {
      throw new SessionNetworkError(response.data?.message || undefined);
    }
    if (!response.ok) {
      if (isRefreshAuthFailure(response)) {
        throw new SessionExpiredError(response.data?.message || '刷新会话失败');
      }
      throw new SessionNetworkError(response.data?.message || undefined);
    }
    if (!response.data || typeof response.data.success !== 'boolean') {
      throw new SessionNetworkError('刷新响应格式异常');
    }
    if (!response.data.success) {
      if (isRefreshAuthFailure(response)) {
        throw new SessionExpiredError(response.data.message || '刷新会话失败');
      }
      throw new SessionNetworkError(response.data.message || undefined);
    }

    const data = response.data.data as LoginResult | undefined;
    if (
      !data ||
      typeof data !== 'object' ||
      typeof data.access_token !== 'string' ||
      !data.access_token.trim()
    ) {
      throw new SessionNetworkError('刷新响应缺少访问令牌');
    }
    if (
      typeof data.access_expires_at !== 'number' ||
      !Number.isFinite(data.access_expires_at) ||
      data.access_expires_at <= 0
    ) {
      throw new SessionNetworkError('刷新响应中的访问令牌有效期无效');
    }
    const nextRefreshToken = getRefreshCookie(response.headers) ?? session.refresh_token;
    const next: StoredSession = {
      ...session,
      access_token: data.access_token,
      access_expires_at: data.access_expires_at,
      refresh_token: nextRefreshToken,
      session_id: data.session?.sid ?? session.session_id,
      user: data.user ?? session.user,
    };
    const stored = await storeSession(next, session);
    if (!stored) {
      throw new SessionExpiredError('刷新期间账号已被删除');
    }
    return stored;
  }

  /** 先通知服务端吊销会话，再清除本地会话。 */
  async logout(): Promise<void> {
    const session = await this.scopedSession();
    if (!session) {
      return;
    }
    if (session.access_token) {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${session.access_token}`,
        'X-Auth-Session': session.session_id ?? '',
        Origin: originOf(this.baseUrl),
      };
      if (session.refresh_token) {
        headers.Cookie = `new_api_refresh=${encodeURIComponent(session.refresh_token)}`;
      }
      try {
        await this.rawRequest('/api/user/auth/logout', {
          method: 'POST',
          headers,
          body: '{}',
        });
      } catch {
        // 服务端不可达时仍然清除本地会话
      }
    }
    if (this.accountId) {
      await removeAccount(this.accountId, session);
    } else {
      await removeAccount(accountIdOf(session), session);
    }
  }

  getSelf(): Promise<SelfUser> {
    return this.request<SelfUser>('/api/user/self');
  }

  /** 翻页拉全量令牌（服务端每页最多 100 条）。 */
  async getTokens(): Promise<TokenItem[]> {
    const items: TokenItem[] = [];
    for (let page = 1; page <= MAX_TOKEN_PAGES; page += 1) {
      const result = await this.request<PageResult<TokenItem>>(
        `/api/token/?p=${page}&page_size=${PAGE_SIZE}`,
      );
      const pageItems = result.items ?? [];
      items.push(...pageItems);
      const total = typeof result.total === 'number' ? result.total : items.length;
      if (pageItems.length < PAGE_SIZE || items.length >= total) {
        break;
      }
    }
    return items;
  }

  getSelfLogStat(): Promise<LogStat> {
    const now = Math.floor(Date.now() / 1000);
    const dayAgo = now - 24 * 60 * 60;
    return this.request<LogStat>(
      `/api/log/self/stat?start_timestamp=${dayAgo}&end_timestamp=${now}`,
    );
  }

  /** 按小时聚合的自用量。new-api 用它算 near-24h 的 token 与请求次数。 */
  getQuotaDates(startTimestamp: number, endTimestamp: number): Promise<QuotaDateItem[]> {
    return this.request<QuotaDateItem[]>(
      `/api/data/self?start_timestamp=${startTimestamp}&end_timestamp=${endTimestamp}`,
    );
  }
}
