import AsyncStorage from '@react-native-async-storage/async-storage';
import { encryptLoginPassword } from './crypto/login-crypto';
import { deleteSecret, readSecret, writeSecret } from './secure-store';
import {
  addKnownSecretKey,
  reconcileKnownSecretKeys,
  removeKnownSecretKey,
} from './secret-manifest';
import {
  PENDING_SECRET_DELETIONS_KEY,
  SecretDeletionOutbox,
  createSecretKey,
  publishSecureStorageStatus,
  secretKeyOf,
  type SecureStorageMigrationStatus,
} from './secure-session-storage';
import { scrubPlaintextAccountRecord } from './plaintext-account-scrubber';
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
  Channel,
  ChannelUpdatePayload,
  EncryptionKeyInfo,
  LogItem,
  LogStat,
  LoginChallenge,
  LoginResult,
  NewApiStatus,
  PageResult,
  QuotaDateItem,
  SelfUser,
  TokenItem,
  TokenPayload,
} from './types';

export { SessionExpiredError, SessionNetworkError } from './session-errors';
export {
  getSecureStorageStatus,
  secureStorageWarningText,
  subscribeSecureStorageStatus,
} from './secure-session-storage';
export type { SecureStorageMigrationStatus } from './secure-session-storage';

export type StoredSession = {
  baseUrl: string;
  access_token: string;
  access_expires_at: number;
  refresh_token?: string;
  session_id?: string;
  secret_key?: string;
  user?: SelfUser;
};

type AccountStore = {
  version: 2 | 3;
  activeAccountId: string | null;
  accounts: Record<string, StoredSession>;
};

type PendingSecureSession = {
  accountId: string;
  session: StoredSession;
  replacedKey?: string;
  activeAccountId?: string | null;
};

/** Newest credentials stay here only until secure persistence succeeds. */
const memorySessions = new Map<string, StoredSession>();
let memoryActiveAccountId: string | null = null;

class SecureStorageWriteError extends SessionNetworkError {}

type AccountStoreMigration =
  | {
      kind: 'accounts';
      key: string;
      snapshot: string | null;
      store: AccountStore;
      discardedSecretKeys?: string[];
    }
  | {
      kind: 'legacy-session';
      accountKey: string;
      accountSnapshot: string | null;
      legacySnapshot: string;
      store: AccountStore;
    };

const LEGACY_SESSION_KEY = 'newapi.session.v1';
const ACCOUNTS_V2_KEY = 'newapi.accounts.v2';
const ACCOUNTS_V3_KEY = 'newapi.accounts.v3';
const ACCOUNT_TOMBSTONES_KEY = 'newapi.account-tombstones.v1';

const secretDeletionOutbox = new SecretDeletionOutbox({
  storage: {
    getItem: (key) => AsyncStorage.getItem(key),
    setItem: (key, value) => AsyncStorage.setItem(key, value),
    removeItem: (key) => AsyncStorage.removeItem(key),
  },
  deleteSecret: deleteSecretAndRecordKey,
  referencedKeys: readReferencedSecretKeys,
});

function persistsPlaintext(migration: AccountStoreMigration): boolean {
  return migration.kind === 'legacy-session' || migration.key === ACCOUNTS_V2_KEY;
}
// A failed secure write makes plaintext the fallback; do not rewrite that
// fallback until secure persistence succeeds again.
let blockPlaintextPersistence = false;
let legacyCleanupPending = false;
let secretCleanupPending = false;

function assertPlaintextAccountStoreMutationAllowed(store: AccountStore): void {
  if (blockPlaintextPersistence && store.version === 2) {
    throw new SessionNetworkError(
      'Refusing to modify plaintext account storage after a secure-storage failure; retry secure persistence first',
    );
  }
}

type AccountTombstoneGeneration = string | null;
type AccountTombstones = Map<string, AccountTombstoneGeneration[]>;

function normalizeAccountTombstoneGenerations(
  generations: Iterable<AccountTombstoneGeneration>,
): AccountTombstoneGeneration[] {
  return [...new Set(generations)].sort((left, right) => {
    if (left === null) return right === null ? 0 : -1;
    if (right === null) return 1;
    return left.localeCompare(right);
  });
}

function isAccountTombstoneGeneration(value: unknown): value is AccountTombstoneGeneration {
  return value === null || (typeof value === 'string' && value.length > 0);
}

/** Account ids and secret generations only: tombstones never contain credential material. */
async function readAccountTombstones(): Promise<AccountTombstones> {
  let raw: string | null;
  try {
    raw = await AsyncStorage.getItem(ACCOUNT_TOMBSTONES_KEY);
  } catch (error) {
    const detail = error instanceof Error ? `: ${error.message}` : '';
    throw new SessionNetworkError(`Unable to read account tombstones${detail}`);
  }
  if (raw === null) return new Map();
  try {
    const parsed = JSON.parse(raw) as unknown;
    let entries: Array<[string, AccountTombstoneGeneration[]]>;
    if (Array.isArray(parsed)) {
      // Older builds stored bare ids. Their generation is unknown, so they
      // remain v2 tombstones and cannot hide a newer v3 generation.
      if (parsed.some((accountId) => typeof accountId !== 'string' || accountId.length === 0)) {
        throw new Error('invalid shape');
      }
      entries = parsed.map((accountId) => [accountId, [null]]);
    } else if (parsed && typeof parsed === 'object') {
      entries = Object.entries(parsed).map(([accountId, value]) => {
        if (accountId.length === 0) throw new Error('invalid shape');
        const generations = Array.isArray(value) ? value : [value];
        if (
          generations.length === 0 ||
          generations.some((generation) => !isAccountTombstoneGeneration(generation))
        ) {
          throw new Error('invalid shape');
        }
        return [accountId, normalizeAccountTombstoneGenerations(generations)] as const;
      });
    } else {
      throw new Error('invalid shape');
    }
    return new Map(entries.sort(([left], [right]) => left.localeCompare(right)));
  } catch {
    throw new SessionNetworkError('Unable to parse account tombstones; preserving fail-closed state');
  }
}

async function writeAccountTombstones(
  tombstones: ReadonlyMap<string, AccountTombstoneGeneration[]>,
): Promise<void> {
  try {
    const entries = [...tombstones.entries()].map(([accountId, generations]) => {
      const normalized = normalizeAccountTombstoneGenerations(generations);
      if (normalized.length === 0) throw new Error('invalid shape');
      return [accountId, normalized] as const;
    });
    await AsyncStorage.setItem(
      ACCOUNT_TOMBSTONES_KEY,
      JSON.stringify(Object.fromEntries(entries.sort(([left], [right]) => left.localeCompare(right)))),
    );
  } catch (error) {
    const detail = error instanceof Error ? `: ${error.message}` : '';
    throw new SessionNetworkError(`Unable to persist account tombstones${detail}`);
  }
}

async function clearAccountTombstone(accountId: string): Promise<void> {
  const tombstones = await readAccountTombstones();
  if (!tombstones.delete(accountId)) return;
  await writeAccountTombstones(tombstones);
}

function isTombstonedSession(
  version: 2 | 3,
  session: StoredSession,
  tombstones: ReadonlyMap<string, AccountTombstoneGeneration[]>,
): boolean {
  const accountId = accountIdOf(session);
  if (!tombstones.has(accountId)) return false;
  if (version === 2) return true;
  return (tombstones.get(accountId) ?? []).includes(secretGenerationOf(session));
}

function isTombstonedGeneration(
  accountId: string,
  generation: string | undefined,
  tombstones: ReadonlyMap<string, AccountTombstoneGeneration[]>,
): boolean {
  return generation !== undefined && (tombstones.get(accountId) ?? []).includes(generation);
}

function withoutTombstonedGeneration(
  session: StoredSession,
  tombstones: ReadonlyMap<string, AccountTombstoneGeneration[]>,
): StoredSession {
  if (!isTombstonedGeneration(accountIdOf(session), session.secret_key, tombstones)) {
    return session;
  }
  const stripped = { ...session };
  delete stripped.secret_key;
  return stripped;
}

async function createSessionSecretKey(accountId: string): Promise<string> {
  const tombstones = await readAccountTombstones();
  let secretKey = createSecretKey();
  while (isTombstonedGeneration(accountId, secretKey, tombstones)) {
    secretKey = createSecretKey();
  }
  return secretKey;
}

function filterTombstonedAccounts(
  store: AccountStore,
  tombstones: AccountTombstones,
): AccountStore {
  if (tombstones.size === 0) return store;
  const accounts = Object.fromEntries(
    Object.entries(store.accounts).filter(
      ([, session]) => !isTombstonedSession(store.version, session, tombstones),
    ),
  );
  const activeAccountId = store.activeAccountId && accounts[store.activeAccountId]
    ? store.activeAccountId
    : null;
  if (
    Object.keys(accounts).length === Object.keys(store.accounts).length &&
    activeAccountId === store.activeAccountId
  ) {
    return store;
  }
  return { ...store, accounts, activeAccountId };
}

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

/**
 * 权限拒绝只认明确的措辞。刻意不收裸的「permission」/「权限」：像
 * 「渠道「权限组A」已存在」这种普通业务报错也会命中，界面就会误进无权限态。
 * 也不收「管理员权限」这种光秃秃的名词：new-api 的成功回执里同样会出现它
 * （「管理员权限配置已保存」「已授予管理员权限」），匹配上就把保存成功当成
 * 拒绝。这里只收自带否定或要求语义的拒绝形状——「无/没有/缺少/未授予管理员
 * 权限」「管理员权限不足/缺失」「需要管理员权限」「仅限管理员」——外加英文的
 * 「permission required」/「administrator permission required」。这些是管理端
 * 接口表达拒绝的常见措辞，而且常常还带着「Unauthorized」前缀，不写进这张表
 * 就会被当成会话失效而登出。
 */
const PERMISSION_DENIAL_PHRASES =
  'insufficient privileges|forbidden|permission denied|access denied|permission required|admin(?:istrator)? permission required|无权限|没有权限|权限不足|(?:无|没有|缺少|未授予)管理员权限|管理员权限(?:不足|缺失)|需要管理员权限|需要管理权限|仅限管理员|无权|拒绝访问|禁止访问|访问被拒绝';

export const PERMISSION_DENIAL_PATTERN = new RegExp(
  `unauthorized|${PERMISSION_DENIAL_PHRASES}`,
  'i',
);

/**
 * 鉴权判断用的更窄一份：new-api 会把「Unauthorized」加在权限拒绝和会话失效
 * 两种消息前面，所以只有自带明确拒绝措辞的消息才算权限问题，光有前缀不算。
 */
const EXPLICIT_PERMISSION_DENIAL_PATTERN = new RegExp(
  PERMISSION_DENIAL_PHRASES,
  'i',
);

/** HTTP 403 本身就足够权威，即便服务端没写任何拒绝措辞。 */
const FORBIDDEN_STATUS_PATTERN = /(?:^|\D)403(?:\D|$)/;

/**
 * 站点明确拒绝一次操作时抛出。带上状态码，界面就不必再从提示文案里猜
 * 这是不是权限问题——403 和不带「Unauthorized」前缀的拒绝提示
 * （比如「需要管理员权限」）都不会被当成会话失效。
 */
export class PermissionError extends Error {
  readonly status: number;

  constructor(status: number, message?: string) {
    super(message || `请求被拒绝 (${status})`);
    this.name = 'PermissionError';
    this.status = status;
  }
}

/**
 * 分成两条来源：类型化的 PermissionError 是权威结论，其余靠文案兜底
 * （200 + success:false 的管理端拒绝会被 request 也包成 PermissionError，
 * 但从别处递上来的纯文本错误仍按收紧后的措辞判断）。
 */
export function isPermissionError(error: unknown): boolean {
  if (error instanceof PermissionError) {
    return true;
  }
  if (!(error instanceof Error)) {
    return false;
  }
  return (
    PERMISSION_DENIAL_PATTERN.test(error.message) ||
    FORBIDDEN_STATUS_PATTERN.test(error.message)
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
 * tell a dead session from an ordinary failure. Token-level wording counts too:
 * a 403 that says 「无效的令牌」/「令牌已失效」/「令牌已经过期」/「token expired」/
 * "token has expired" is an expired credential, not a missing permission, and
 * must be refreshed instead of becoming a 403 banner. Sites put the state word on
 * either side of the noun (「无效的令牌」 vs 「令牌失效」, "invalid token" vs
 * "token invalid") and often prefix it with 已/已经 or "has/is", so both orders
 * and those fillers are accepted.
 *
 * 「令牌过期」只在说的是凭据本身时才算失效：new-api 的令牌编辑接口会用
 * 「令牌过期时间不能早于当前时间」「令牌过期时间已更新」这类业务文案，把它们
 * 当成掉线会在保存表单时把用户踢出登录，所以后面紧跟 时间/日期/天数 时不算。
 */
const EXPLICIT_AUTH_FAILURE_PATTERN =
  /未登录|未提供\s*access\s*token|access\s*token\s*(?:无效|缺失|错误|过期)|invalid\s+(?:access\s+)?token|(?:access\s+)?token\s+(?:has\s+|is\s+)?(?:expired|invalid)|无效的?令牌|令牌\s*(?:已(?:经)?\s*)?(?:无效|失效)|令牌\s*(?:已(?:经)?\s*)?过期(?!\s*(?:时间|日期|天数))|not\s+logged\s+in|login\s+(?:has\s+)?expired/i;
const AUTH_FAILURE_PATTERN = new RegExp(
  `${EXPLICIT_AUTH_FAILURE_PATTERN.source}|unauthorized`,
  'i',
);

/**
 * New API can prefix an ordinary permission denial with "Unauthorized", so a
 * denial that carries its own wording outranks the generic auth prefixes for
 * every status. Only two things outrank the denial: HTTP 401 (the site said
 * the session itself is gone) and a message that explicitly reports a missing
 * or expired credential.
 */
function isAuthFailure(response: RawResponse): boolean {
  if (response.status === 401) {
    return true;
  }
  const message = response.data?.message ?? '';
  // Keep explicit missing/expired credentials authoritative: new-api's
  // unauthenticated message itself starts with "无权进行此操作", and a 403 can
  // carry 「无效的令牌」/「token expired」 for an expired token.
  if (EXPLICIT_AUTH_FAILURE_PATTERN.test(message)) {
    return true;
  }
  if (EXPLICIT_PERMISSION_DENIAL_PATTERN.test(message)) {
    // 「Unauthorized: 需要管理员权限」这类文案说的是这项操作要管理员，不是会话没了。
    return false;
  }
  if (response.status === 403) {
    // 403 说的是“这个账号有会话但没有这项权限”，重试刷新只会白白丢掉会话。
    return false;
  }
  if (response.data?.success) {
    return false;
  }
  return AUTH_FAILURE_PATTERN.test(message);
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
 * - 403 一律是权限问题，不管服务端有没有写拒绝措辞；
 * - 200 + success:false 的管理端拒绝（new-api 有时这么回）靠收紧后的措辞识别。
 * 其余失败保持普通 Error，界面照原样展示服务端的话。
 */
function failureOf(response: RawResponse): Error {
  const message = response.data?.message ?? '';
  if (
    response.status === 403 ||
    EXPLICIT_PERMISSION_DENIAL_PATTERN.test(message)
  ) {
    return new PermissionError(response.status, message);
  }
  return new Error(message || `请求失败 (${response.status})`);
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

function buildQuery(values: Record<string, string | number | undefined>): string {
  return Object.entries(values)
    .filter((entry): entry is [string, string | number] => entry[1] !== undefined && entry[1] !== '')
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`)
    .join('&');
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

export function __resetSecureMigrationStateForTests(): void {
  memorySessions.clear();
  memoryActiveAccountId = null;
  blockPlaintextPersistence = false;
  legacyCleanupPending = false;
  secretCleanupPending = false;
  publishCurrentSecureStorageStatus();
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

function mergeLatestProfile(
  session: StoredSession,
  latest: StoredSession,
  preferSessionProfile = false,
): StoredSession {
  if (!latest.user) {
    return session;
  }
  return {
    ...session,
    user: preferSessionProfile
      ? {
          ...latest.user,
          ...session.user,
        }
      : {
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

function emptyAccountStore(version: 2 | 3 = 3): AccountStore {
  return { version, activeAccountId: null, accounts: {} };
}

function accountStoreKey(store: AccountStore): string {
  return store.version === 3 ? ACCOUNTS_V3_KEY : ACCOUNTS_V2_KEY;
}

function secretPayloadOf(session: StoredSession): string {
  return JSON.stringify({
    access_token: session.access_token,
    refresh_token: session.refresh_token ?? '',
    session_id: session.session_id ?? '',
  });
}

function normalizeAccessExpiry(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

/** In-memory metadata keeps the StoredSession shape; persistence omits secrets. */
function metadataOf(session: StoredSession): StoredSession {
  return {
    ...session,
    access_expires_at: normalizeAccessExpiry(session.access_expires_at),
    access_token: '',
    refresh_token: '',
    session_id: '',
  };
}

function metadataForStorage(session: StoredSession): Omit<StoredSession, 'access_token' | 'refresh_token' | 'session_id'> {
  const metadata: Omit<StoredSession, 'access_token' | 'refresh_token' | 'session_id'> = {
    baseUrl: session.baseUrl,
    access_expires_at: normalizeAccessExpiry(session.access_expires_at),
  };
  if (session.secret_key !== undefined) {
    metadata.secret_key = session.secret_key;
  }
  if (session.user !== undefined) {
    metadata.user = session.user;
  }
  return metadata;
}

/**
 * Memory fallback sessions are runtime-only. Exclude them from ordinary
 * metadata writes unless the caller has just persisted their secure secret.
 */
function accountStoreForPersistence(
  store: AccountStore,
  includeMemoryAccountIds: Iterable<string> = [],
  persistedStore: AccountStore = emptyAccountStore(store.version),
): AccountStore {
  const included = new Set(includeMemoryAccountIds);
  const accounts: AccountStore['accounts'] = {};
  for (const [key, session] of Object.entries(store.accounts)) {
    const id = accountIdOf(session);
    if (memorySessions.has(id) && !included.has(id)) {
      const persistedKey = findAccountKey(persistedStore, id);
      if (persistedKey) {
        accounts[persistedKey] = persistedStore.accounts[persistedKey];
      }
      continue;
    }
    accounts[key] = session;
  }
  let activeAccountId = store.activeAccountId;
  if (activeAccountId) {
    const active = store.accounts[activeAccountId];
    const activeId = active ? accountIdOf(active) : null;
    if (activeId && memorySessions.has(activeId) && !included.has(activeId)) {
      activeAccountId = findAccountKey(persistedStore, activeId);
    }
    if (activeAccountId && !accounts[activeAccountId]) {
      activeAccountId = null;
    }
  }
  return { ...store, accounts, activeAccountId };
}

function serializeAccountStore(
  store: AccountStore,
  includeMemoryAccountIds: Iterable<string> = [],
  persistedStore?: AccountStore,
): string {
  const persistentStore = accountStoreForPersistence(store, includeMemoryAccountIds, persistedStore);
  if (persistentStore.version === 2) {
    return JSON.stringify(persistentStore);
  }
  return JSON.stringify({
    ...persistentStore,
    accounts: Object.fromEntries(
      Object.entries(persistentStore.accounts).map(([key, session]) => [
        key,
        metadataForStorage(session),
      ]),
    ),
  });
}

async function reattachSecret(session: StoredSession | null): Promise<StoredSession | null> {
  if (!session || session.access_token) {
    return session;
  }
  let raw: string | null;
  try {
    raw = await readSecret(secretKeyOf(session, accountIdOf(session)));
  } catch (error) {
    throw secureStorageReadError(error);
  }
  if (!raw) {
    return session;
  }
  try {
    return sessionWithSecret(session, raw);
  } catch (error) {
    throw secureStorageReadError(error);
  }
}

function sessionWithSecret(session: StoredSession, raw: string): StoredSession {
  const secret = JSON.parse(raw) as Partial<StoredSession>;
  if (typeof secret.access_token !== 'string' || !secret.access_token) {
    throw new Error('Secure session payload is missing an access token');
  }
  return {
    ...session,
    access_token: secret.access_token,
    refresh_token: typeof secret.refresh_token === 'string' ? secret.refresh_token : '',
    session_id: typeof secret.session_id === 'string' ? secret.session_id : '',
  };
}

function secureStorageReadError(error: unknown): SessionNetworkError {
  const detail = error instanceof Error ? `: ${error.message}` : '';
  return new SessionNetworkError(`Unable to read the saved session from system secure storage${detail}`);
}

/** Request and mutation paths must not continue with metadata after a secure-read failure. */
async function reattachSecretOrThrow(session: StoredSession | null): Promise<StoredSession | null> {
  if (!session) {
    return null;
  }
  const reattached = await reattachSecret(session);
  if (!reattached?.access_token) {
    throw new SessionExpiredError();
  }
  return reattached;
}

function secureStorageError(error: unknown): SessionNetworkError {
  const detail = error instanceof Error ? `: ${error.message}` : '';
  return new SessionNetworkError(`Unable to save sessions to system secure storage${detail}`);
}

function secureStorageWriteError(error: unknown): SecureStorageWriteError {
  const detail = error instanceof Error ? `: ${error.message}` : '';
  return new SecureStorageWriteError(`Unable to save sessions to system secure storage${detail}`);
}

function cacheMemorySession(session: StoredSession, makeActive: boolean, error: unknown): void {
  const accountId = accountIdOf(session);
  memorySessions.set(accountId, session);
  if (makeActive) {
    memoryActiveAccountId = accountId;
  }
  blockPlaintextPersistence = true;
  publishSecureStorageStatus({
    secureWriteFailed: true,
    cleanupPending: hasPendingCleanup(),
    memorySessionActive: true,
  });
  console.warn('Unable to persist the newest session securely; keeping it in memory', error);
}

function hasPendingCleanup(): boolean {
  return legacyCleanupPending || secretCleanupPending;
}

function publishCurrentSecureStorageStatus(): void {
  publishSecureStorageStatus({
    secureWriteFailed: blockPlaintextPersistence || memorySessions.size > 0,
    cleanupPending: legacyCleanupPending || secretCleanupPending,
    memorySessionActive: memorySessions.size > 0,
  });
}

function forgetMemorySession(accountId: string): void {
  memorySessions.delete(accountId);
  publishCurrentSecureStorageStatus();
}

async function writeSecretAndRecordKey(key: string, value: string): Promise<void> {
  // Record the name first. If the credential write then fails, startup can
  // safely remove the idempotent manifest entry; the reverse order could leave
  // an untracked Keychain secret after app-data deletion.
  try {
    await addKnownSecretKey(key);
    await writeSecret(key, value);
  } catch (error) {
    throw secureStorageWriteError(error);
  }
}

async function deleteSecretAndRecordKey(key: string): Promise<void> {
  await deleteSecret(key);
  await removeKnownSecretKey(key);
}

async function ensureSecureAccountStore(
  store: AccountStore,
  pending?: PendingSecureSession,
  options: RecoveryOptions = {},
): Promise<AccountStore> {
  try {
    return await secureAccountStore(store, pending, options);
  } catch (error) {
    blockPlaintextPersistence = true;
    if (error instanceof SecureStorageWriteError) {
      throw error;
    }
    throw secureStorageError(error);
  }
}

/** Plaintext cleanup is best-effort; valid v3 remains authoritative on failure. */
async function cleanupLegacyAccountKeys(): Promise<boolean> {
  let cleaned = true;
  for (const key of [ACCOUNTS_V2_KEY, LEGACY_SESSION_KEY]) {
    try {
      await AsyncStorage.removeItem(key);
    } catch (error) {
      cleaned = false;
      console.warn('Unable to remove a plaintext legacy session key; retrying on next startup', key, error);
    }
  }
  legacyCleanupPending = !cleaned;
  publishCurrentSecureStorageStatus();
  return cleaned;
}

type RecoveryOptions = {
  /** Write credentials and metadata without finalizing recovery or memory cleanup. */
  deferRecovery?: boolean;
  /** A committed fresh login may retire its tombstone before queued deletions flush. */
  clearTombstoneAccountId?: string;
};

/** Moves a legacy store only after every credential has been stored securely. */
async function secureAccountStore(
  store: AccountStore,
  pending?: PendingSecureSession,
  options: RecoveryOptions = {},
): Promise<AccountStore> {
  if (store.version === 3) {
    return store;
  }
  const ids = new Set<string>();
  for (const session of Object.values(store.accounts)) {
    const id = accountIdOf(session);
    if (ids.has(id)) {
      throw new SessionNetworkError('Cannot migrate conflicting sessions with the same account id');
    }
    ids.add(id);
  }

  const secureStore = emptyAccountStore(3);
  secureStore.activeAccountId = store.activeAccountId;
  const writtenKeys: string[] = [];
  const legacySecretKeys: string[] = [];
  try {
    for (const [key, session] of Object.entries(store.accounts)) {
      const id = accountIdOf(session);
      legacySecretKeys.push(id);
      if (pending && (key === pending.replacedKey || id === pending.accountId)) {
        continue;
      }
      const secretKey = await createSessionSecretKey(id);
      writtenKeys.push(secretKey);
      await writeSecretAndRecordKey(secretKey, secretPayloadOf(session));
      secureStore.accounts[key] = { ...metadataOf(session), secret_key: secretKey };
    }
    if (pending) {
      const secretKey = await createSessionSecretKey(pending.accountId);
      writtenKeys.push(secretKey);
      await writeSecretAndRecordKey(secretKey, secretPayloadOf(pending.session));
      if (pending.replacedKey) {
        delete secureStore.accounts[pending.replacedKey];
      }
      secureStore.accounts[pending.accountId] = {
        ...metadataOf(pending.session),
        secret_key: secretKey,
      };
      if (pending.activeAccountId !== undefined) {
        secureStore.activeAccountId = pending.activeAccountId;
      }
    }
    await persistSecretDeletionIntent([...writtenKeys, ...legacySecretKeys]);
    await writeAccountStore(
      secureStore,
      Object.values(secureStore.accounts).map((session) => accountIdOf(session)),
    );
  } catch (error) {
    await queueSecretDeletions(writtenKeys);
    throw error;
  }

  if (options.clearTombstoneAccountId) {
    await clearAccountTombstone(options.clearTombstoneAccountId);
  }
  if (options.deferRecovery) {
    return secureStore;
  }
  for (const legacyKey of legacySecretKeys) {
    if (!writtenKeys.includes(legacyKey)) {
      await deleteSecretBestEffort(legacyKey);
    }
  }
  await flushSecretDeletions();
  await cleanupLegacyAccountKeys();
  blockPlaintextPersistence = false;
  for (const session of Object.values(store.accounts)) {
    const id = accountIdOf(session);
    if (memorySessions.get(id) === session) {
      forgetMemorySession(id);
    }
  }
  if (memoryActiveAccountId && findAccountKey(secureStore, memoryActiveAccountId)) {
    memoryActiveAccountId = null;
  }
  return secureStore;
}

function secretGenerationOf(session: StoredSession): string {
  return secretKeyOf(session, accountIdOf(session));
}

function secretGenerationKeys(
  sessions: Iterable<StoredSession>,
  preservedKey?: string,
): string[] {
  return [
    ...new Set([...sessions].map(secretGenerationOf).filter((key) => key !== preservedKey)),
  ];
}

function migrateAccountKeys(store: AccountStore): {
  store: AccountStore;
  changed: boolean;
  discardedSecretKeys: string[];
} {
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
  const discardedSecretKeys: string[] = [];
  for (const [id, entries] of groups) {
    const selected = entries.find((entry) => entry.key === store.activeAccountId) ?? entries[0];
    const selectedGeneration = secretGenerationOf(selected.session);
    if (
      entries.some(
        (entry) =>
          secretGenerationOf(entry.session) !== selectedGeneration ||
          !sessionsEqual(selected.session, entry.session),
      )
    ) {
      // 一个规范 key 不能代表两个登录或两代 secret；整个 store 保持原样，
      // 避免任何一代凭据被静默丢弃。
      return { store, changed: false, discardedSecretKeys: [] };
    }
    accounts[id] = selected.session;
    for (const entry of entries) {
      if (entry === selected) continue;
      const generation = secretGenerationOf(entry.session);
      if (generation !== selectedGeneration) discardedSecretKeys.push(generation);
    }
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
    discardedSecretKeys,
  };
}

function isStoredSession(value: unknown, version: 2 | 3): value is StoredSession {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const session = value as Partial<StoredSession>;
  if (typeof session.baseUrl !== 'string') {
    return false;
  }
  if (version === 2) {
    return typeof session.access_token === 'string';
  }
  return (
    (session.access_token === undefined || typeof session.access_token === 'string') &&
    (session.refresh_token === undefined || typeof session.refresh_token === 'string') &&
    (session.session_id === undefined || typeof session.session_id === 'string') &&
    (session.secret_key === undefined || (typeof session.secret_key === 'string' && session.secret_key.length > 0))
  );
}

function parseAccountStore(raw: string | null): AccountStore | null {
  if (!raw) {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as Partial<AccountStore> | null;
    if (
      !parsed ||
      (parsed.version !== 2 && parsed.version !== 3) ||
      !parsed.accounts ||
      typeof parsed.accounts !== 'object' ||
      Array.isArray(parsed.accounts) ||
      !Object.values(parsed.accounts).every((session) => isStoredSession(session, parsed.version as 2 | 3)) ||
      (parsed.activeAccountId != null && typeof parsed.activeAccountId !== 'string')
    ) {
      return null;
    }
    const version = parsed.version;
    return {
      version,
      activeAccountId: parsed.activeAccountId ?? null,
      accounts: Object.fromEntries(
        Object.entries(parsed.accounts).map(([key, session]) => [
          key,
          version === 3
            ? metadataOf(session)
            : { ...session, access_expires_at: normalizeAccessExpiry(session.access_expires_at) },
        ]),
      ),
    };
  } catch {
    return null;
  }
}

async function readPersistedV3Sessions(accountId: string): Promise<StoredSession[]> {
  const raw = await AsyncStorage.getItem(ACCOUNTS_V3_KEY);
  if (raw === null) return [];
  const store = parseAccountStore(raw);
  if (!store || store.version !== 3) return [];
  return Object.values(store.accounts).filter((session) => accountIdOf(session) === accountId);
}

function accountTombstoneSecretKeys(
  accountId: string,
  generations: Iterable<AccountTombstoneGeneration>,
): string[] {
  return [...new Set([...generations].map((generation) => generation ?? accountId))];
}

async function readReferencedSecretKeys(): Promise<Set<string>> {
  const referenced = new Set<string>();
  const tombstones = await readAccountTombstones();
  const secureRaw = await AsyncStorage.getItem(ACCOUNTS_V3_KEY);
  const raw = secureRaw !== null ? secureRaw : await AsyncStorage.getItem(ACCOUNTS_V2_KEY);
  if (raw === null) {
    return referenced;
  }
  const store = parseAccountStore(raw);
  if (!store || (secureRaw !== null ? store.version !== 3 : store.version !== 2)) {
    throw new SessionNetworkError(
      'Unable to validate account metadata; preserving pending secret deletions',
    );
  }
  for (const session of Object.values(store.accounts)) {
    if (!isTombstonedSession(store.version, session, tombstones)) {
      referenced.add(secretKeyOf(session, accountIdOf(session)));
    }
  }
  return referenced;
}

async function queueSecretDeletions(keys: Iterable<string>): Promise<void> {
  const unique = [...new Set(keys)];
  if (unique.length === 0) return;
  if (await secretDeletionOutbox.queue(unique)) return;
  // If the non-sensitive outbox itself is unavailable, still make a best-effort
  // attempt to remove the orphan rather than leaving a known credential behind.
  for (const key of unique) {
    try {
      await deleteSecretAndRecordKey(key);
    } catch (error) {
      console.warn('Unable to delete an orphaned session secret', key, error);
    }
  }
}

async function persistSecretDeletionIntent(keys: Iterable<string>): Promise<void> {
  try {
    if (!(await secretDeletionOutbox.queue(keys))) {
      throw new Error('Unable to persist secret deletion intent before committing account metadata');
    }
  } catch (error) {
    throw secureStorageWriteError(error);
  }
}

async function deleteSecretBestEffort(key: string): Promise<void> {
  // Persist the intent first so a crash between metadata commit and deletion
  // cannot permanently orphan the retired credential.
  await queueSecretDeletions([key]);
  try {
    await deleteSecretAndRecordKey(key);
  } catch (error) {
    console.warn('Unable to delete an old session secret; it remains queued for retry', key, error);
  }
}

async function flushSecretDeletions(): Promise<void> {
  try {
    await secretDeletionOutbox.flush();
  } finally {
    secretCleanupPending = await hasPendingSecretDeletions();
    publishCurrentSecureStorageStatus();
  }
}

async function hasPendingSecretDeletions(): Promise<boolean> {
  try {
    const raw = await AsyncStorage.getItem(PENDING_SECRET_DELETIONS_KEY);
    if (raw === null) return false;
    const parsed = JSON.parse(raw) as unknown;
    return !Array.isArray(parsed) || parsed.length > 0;
  } catch {
    return true;
  }
}

function cleanupErrorDetail(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Explicit removal is allowed to scrub plaintext even while migration is blocked. */
async function scrubBlockedPlaintextAccount(accountId: string): Promise<void> {
  const failures: string[] = [];
  let raw: string | null = null;
  try {
    raw = await AsyncStorage.getItem(ACCOUNTS_V2_KEY);
    if (raw !== null) {
      const scrubbed = scrubPlaintextAccountRecord(raw, accountId, accountIdOf);
      if (scrubbed !== raw) {
        await AsyncStorage.setItem(ACCOUNTS_V2_KEY, scrubbed);
      }
    }
  } catch (error) {
    failures.push(`plaintext account cleanup failed: ${cleanupErrorDetail(error)}`);
  }

  try {
    const legacyRaw = await AsyncStorage.getItem(LEGACY_SESSION_KEY);
    if (legacySessionAccountId(legacyRaw) === accountId) {
      await AsyncStorage.removeItem(LEGACY_SESSION_KEY);
    }
  } catch (error) {
    failures.push(`legacy session cleanup failed: ${cleanupErrorDetail(error)}`);
  }

  let queued = false;
  try {
    const tombstones = await readAccountTombstones();
    const generations = new Set<AccountTombstoneGeneration>(tombstones.get(accountId) ?? []);
    for (const session of await readPersistedV3Sessions(accountId)) {
      generations.add(secretGenerationOf(session));
    }
    queued = await secretDeletionOutbox.queue(accountTombstoneSecretKeys(accountId, generations));
  } catch (error) {
    failures.push(`secret deletion intent failed: ${cleanupErrorDetail(error)}`);
  }
  let deleted = false;
  try {
    await deleteSecretAndRecordKey(accountId);
    deleted = true;
  } catch (error) {
    console.warn('Unable to delete the removed account secret; it remains queued for retry', error);
  }
  try {
    await flushSecretDeletions();
  } catch (error) {
    failures.push(`queued secret cleanup failed: ${cleanupErrorDetail(error)}`);
  }
  const pending = await hasPendingSecretDeletions();
  if (pending) {
    failures.push('secure credential cleanup is still pending');
  } else if (!queued && !deleted) {
    failures.push('secure credential deletion could not be persisted or completed');
  }

  legacyCleanupPending = failures.length > 0;
  secretCleanupPending = pending || (!queued && !deleted);
  publishCurrentSecureStorageStatus();
  if (failures.length > 0) {
    throw new SessionNetworkError(`Account removal cleanup is incomplete: ${failures.join('; ')}`);
  }
}

function parseLegacySession(raw: string | null): StoredSession | null {
  if (!raw) {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    return isStoredSession(parsed, 2) && parsed.baseUrl && parsed.access_token
      ? { ...parsed, access_expires_at: normalizeAccessExpiry(parsed.access_expires_at) }
      : null;
  } catch {
    return null;
  }
}

function legacySessionAccountId(raw: string | null): string | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return isStoredSession(parsed, 2) ? accountIdOf(parsed) : null;
  } catch {
    return null;
  }
}

function findAccountKeys(store: AccountStore, accountId: string): string[] {
  return Object.keys(store.accounts).filter(
    (key) => accountIdOf(store.accounts[key]) === accountId,
  );
}

function findAccountKey(store: AccountStore, accountId: string): string | null {
  const matches = findAccountKeys(store, accountId);
  if (store.activeAccountId && matches.includes(store.activeAccountId)) {
    return store.activeAccountId;
  }
  return matches.includes(accountId) ? accountId : (matches[0] ?? null);
}

async function readAccountStoreUnlocked(
  options: { scheduleMigrations?: boolean } = {},
): Promise<AccountStore> {
  const scheduleMigrations = options.scheduleMigrations !== false;
  const tombstones = await readAccountTombstones();
  const secureRaw = await AsyncStorage.getItem(ACCOUNTS_V3_KEY);
  if (secureRaw !== null) {
    const secureStore = parseAccountStore(secureRaw);
    if (secureStore?.version === 3) {
      const migration = migrateAccountKeys(filterTombstonedAccounts(secureStore, tombstones));
      if (migration.changed && scheduleMigrations) {
        scheduleAccountStoreMigration({
          kind: 'accounts',
          key: ACCOUNTS_V3_KEY,
          snapshot: secureRaw,
          store: migration.store,
          discardedSecretKeys: migration.discardedSecretKeys,
        });
      }
      return migration.store;
    }
    console.warn('Ignoring an invalid secure account-store record');
    return emptyAccountStore();
  }

  const raw = await AsyncStorage.getItem(ACCOUNTS_V2_KEY);
  const parsed = parseAccountStore(raw);
  if (parsed?.version === 2) {
    const migration = migrateAccountKeys(filterTombstonedAccounts(parsed, tombstones));
    if (migration.changed && scheduleMigrations && !blockPlaintextPersistence) {
      scheduleAccountStoreMigration({
        kind: 'accounts',
        key: ACCOUNTS_V2_KEY,
        snapshot: raw,
        store: migration.store,
        discardedSecretKeys: migration.discardedSecretKeys,
      });
    }
    return migration.store;
  }

  const legacyRaw = await AsyncStorage.getItem(LEGACY_SESSION_KEY);
  const legacy = parseLegacySession(legacyRaw);
  if (legacyRaw && legacy) {
    const store = emptyAccountStore(2);
    const id = accountIdOf(legacy);
    store.accounts[id] = legacy;
    store.activeAccountId = id;
    const filtered = filterTombstonedAccounts(store, tombstones);
    if (filtered.activeAccountId && scheduleMigrations && !blockPlaintextPersistence) {
      scheduleAccountStoreMigration({
        kind: 'legacy-session',
        accountKey: ACCOUNTS_V2_KEY,
        accountSnapshot: raw,
        legacySnapshot: legacyRaw,
        store: filtered,
      });
    }
    return filtered;
  }
  return emptyAccountStore();
}

/** Queue-owned callers must use the unlocked helper to avoid self-deadlock. */
function readAccountStore(options: { scheduleMigrations?: boolean } = {}): Promise<AccountStore> {
  return serializeAccountWrite(() => readAccountStoreUnlocked(options));
}

async function readRuntimeAccountStoreUnlocked(
  options: { scheduleMigrations?: boolean } = {},
): Promise<AccountStore> {
  const store = await readAccountStoreUnlocked(options);
  if (memorySessions.size === 0) {
    return store;
  }
  const accounts = { ...store.accounts };
  for (const [accountId, session] of memorySessions) {
    const key = findAccountKey(store, accountId) ?? accountId;
    accounts[key] = session;
  }
  return { ...store, accounts };
}

function readRuntimeAccountStore(
  options: { scheduleMigrations?: boolean } = {},
): Promise<AccountStore> {
  return serializeAccountWrite(() => readRuntimeAccountStoreUnlocked(options));
}

async function finalizeMemorySessionRecovery(legacySecretKeys: Iterable<string>): Promise<void> {
  for (const legacyKey of legacySecretKeys) {
    await deleteSecretBestEffort(legacyKey);
  }
  await flushSecretDeletions();
  await reconcileKnownSecretKeys(await readReferencedSecretKeys());
}

/** Persist all runtime fallback sessions before finalizing recovery state. */
async function persistMemorySessions(): Promise<void> {
  if (memorySessions.size === 0) {
    return;
  }
  const diskStore = await readAccountStoreUnlocked({ scheduleMigrations: false });
  const baseStore = diskStore.version === 2
    ? await secureAccountStore(diskStore, undefined, { deferRecovery: true })
    : diskStore;
  const secureStore: AccountStore = { ...baseStore, accounts: { ...baseStore.accounts } };
  const entries = [...memorySessions.entries()];
  const writtenKeys: string[] = [];
  try {
    for (const [accountId, session] of entries) {
      const existingKey = findAccountKey(secureStore, accountId);
      const previous = existingKey ? secureStore.accounts[existingKey] : null;
      const previousKey = previous ? secretKeyOf(previous, accountIdOf(previous)) : null;
      const secretKey = await createSessionSecretKey(accountId);
      await persistSecretDeletionIntent([
        secretKey,
        ...(previousKey && previousKey !== secretKey ? [previousKey] : []),
      ]);
      writtenKeys.push(secretKey);
      await writeSecretAndRecordKey(secretKey, secretPayloadOf(session));
      if (existingKey && existingKey !== accountId) {
        delete secureStore.accounts[existingKey];
      }
      secureStore.accounts[accountId] = metadataOf({ ...session, secret_key: secretKey });
    }
    if (memoryActiveAccountId) {
      secureStore.activeAccountId = memoryActiveAccountId;
    }
    await writeAccountStore(
      secureStore,
      entries.map(([accountId]) => accountId),
    );
  } catch (error) {
    await queueSecretDeletions(writtenKeys);
    throw error;
  }
  for (const [accountId, session] of entries) {
    if (memorySessions.get(accountId) === session) {
      forgetMemorySession(accountId);
    }
  }
  memoryActiveAccountId = null;
  await finalizeMemorySessionRecovery(
    diskStore.version === 2 ? Object.values(diskStore.accounts).map((session) => accountIdOf(session)) : [],
  );
  blockPlaintextPersistence = false;
  publishCurrentSecureStorageStatus();
}

async function retryMemorySessionsAfterWrite(): Promise<void> {
  if (memorySessions.size === 0) {
    return;
  }
  try {
    await persistMemorySessions();
  } catch (error) {
    blockPlaintextPersistence = true;
    publishCurrentSecureStorageStatus();
    console.warn('Unable to retry in-memory sessions after a successful secure write', error);
  }
}

async function writeAccountStore(
  store: AccountStore,
  includeMemoryAccountIds: Iterable<string> = [],
): Promise<void> {
  assertPlaintextAccountStoreMutationAllowed(store);
  const key = accountStoreKey(store);
  const existing = await AsyncStorage.getItem(key);
  if (store.version === 3 && existing !== null && parseAccountStore(existing)?.version !== 3) {
    throw new SessionNetworkError('Refusing to overwrite an invalid secure account store');
  }
  const persistedStore = existing ? parseAccountStore(existing) : null;
  try {
    await AsyncStorage.setItem(
      key,
      serializeAccountStore(
        store,
        includeMemoryAccountIds,
        persistedStore ?? emptyAccountStore(store.version),
      ),
    );
  } catch (error) {
    throw secureStorageWriteError(error);
  }
}

/** 迁移写入排在同一串行队列中，并在锁内重读快照，避免覆盖更新的账号状态。 */
function scheduleAccountStoreMigration(migration: AccountStoreMigration): void {
  if (blockPlaintextPersistence && persistsPlaintext(migration)) {
    return;
  }
  void serializeAccountWrite(async () => {
    try {
      if (blockPlaintextPersistence && persistsPlaintext(migration)) {
        return;
      }
      if (migration.kind === 'accounts') {
        if (
          (migration.key === ACCOUNTS_V2_KEY && (await AsyncStorage.getItem(ACCOUNTS_V3_KEY)) !== null) ||
          (await AsyncStorage.getItem(migration.key)) !== migration.snapshot
        ) {
          return;
        }
        await persistSecretDeletionIntent(migration.discardedSecretKeys ?? []);
        await AsyncStorage.setItem(
          migration.key,
          serializeAccountStore(
            migration.store,
            Object.values(migration.store.accounts).map((session) => accountIdOf(session)),
          ),
        );
        await flushSecretDeletions();
        return;
      }
      if (
        (await AsyncStorage.getItem(ACCOUNTS_V3_KEY)) !== null ||
        (await AsyncStorage.getItem(migration.accountKey)) !== migration.accountSnapshot ||
        (await AsyncStorage.getItem(LEGACY_SESSION_KEY)) !== migration.legacySnapshot
      ) {
        return;
      }
      await AsyncStorage.setItem(
        migration.accountKey,
        serializeAccountStore(
          migration.store,
          Object.values(migration.store.accounts).map((session) => accountIdOf(session)),
        ),
      );
      await AsyncStorage.removeItem(LEGACY_SESSION_KEY);
    } catch {
      // 继续使用内存中的迁移结果；写入失败不能当成存储损坏并回退到单会话。
    }
  }).catch(() => {
    // 持久化失败只影响迁移，读取仍返回内存中的迁移结果。
  });
}

/**
 * Startup migration runs in the same queue as every account mutation. Legacy
 * key normalization happens in memory first; v2 is removed only after every
 * secure write and the v3 metadata write succeed.
 */
export async function migrateLegacyAccountStore(): Promise<SecureStorageMigrationStatus> {
  const migrate = async (): Promise<SecureStorageMigrationStatus> => {
    await retryMemorySessionsAfterWrite();
    if (memorySessions.size > 0) {
      return { secureWriteFailed: true, cleanupPending: false };
    }
    const secureRaw = await AsyncStorage.getItem(ACCOUNTS_V3_KEY);
    if (secureRaw !== null) {
      const secureStore = parseAccountStore(secureRaw);
      if (secureStore?.version !== 3) {
        console.warn('Cannot migrate sessions because the v3 account store is invalid');
        return { secureWriteFailed: true, cleanupPending: false };
      }
      const migration = migrateAccountKeys(
        filterTombstonedAccounts(secureStore, await readAccountTombstones()),
      );
      if (migration.changed) {
        await persistSecretDeletionIntent(migration.discardedSecretKeys);
        await writeAccountStore(migration.store);
      }
      await reconcileKnownSecretKeys(await readReferencedSecretKeys());
      await flushSecretDeletions();
      await cleanupLegacyAccountKeys();
      return { secureWriteFailed: false, cleanupPending: hasPendingCleanup() };
    }

    const legacyAccountRaw = await AsyncStorage.getItem(ACCOUNTS_V2_KEY);
    const legacySessionRaw = await AsyncStorage.getItem(LEGACY_SESSION_KEY);
    if (legacyAccountRaw === null && legacySessionRaw === null) {
      await reconcileKnownSecretKeys([]);
      await flushSecretDeletions();
      legacyCleanupPending = false;
      return { secureWriteFailed: false, cleanupPending: hasPendingCleanup() };
    }
    const legacyStore = await readAccountStoreUnlocked({ scheduleMigrations: false });
    if (legacyStore.version !== 2) {
      console.warn('Cannot migrate sessions because the legacy account store is invalid');
      return { secureWriteFailed: true, cleanupPending: false };
    }
    await flushSecretDeletions();
    await secureAccountStore(legacyStore);
    await reconcileKnownSecretKeys(await readReferencedSecretKeys());
    return { secureWriteFailed: false, cleanupPending: hasPendingCleanup() };
  };
  let callbackEntered = false;
  return serializeAccountWrite(async () => {
    callbackEntered = true;
    try {
      return await migrate();
    } catch (error) {
      blockPlaintextPersistence = true;
      throw error;
    }
  }).catch((error: unknown) => {
    if (!callbackEntered) {
      blockPlaintextPersistence = true;
    }
    console.warn('Session secure-storage migration was skipped; legacy data was preserved', error);
    return { secureWriteFailed: true, cleanupPending: false };
  });
}

type SecretInspection = {
  key: string;
  raw: string | null;
};

type SessionSecretRemoval = {
  session: StoredSession;
  inspection?: SecretInspection;
};

async function inspectSecret(session: StoredSession): Promise<SecretInspection> {
  const key = secretKeyOf(session, accountIdOf(session));
  if (session.access_token) {
    return { key, raw: secretPayloadOf(session) };
  }
  let raw: string | null;
  try {
    raw = await readSecret(key);
  } catch (error) {
    throw secureStorageReadError(error);
  }
  return { key, raw };
}

async function commitSession(
  store: AccountStore,
  accountId: string,
  session: StoredSession,
  previous: StoredSession | null,
  retiredSecretKeys: Iterable<string> = [],
  options: RecoveryOptions = {},
): Promise<void> {
  // A credential change always gets a new generation, even if the caller's
  // session object still carries the previous metadata key.
  const secretKey = await createSessionSecretKey(accountId);
  const versioned = { ...session, secret_key: secretKey };
  if (memoryActiveAccountId === accountId) {
    store.activeAccountId = accountId;
  }
  store.accounts[accountId] = metadataOf(versioned);
  const previousKey = previous ? secretKeyOf(previous, accountIdOf(previous)) : null;
  try {
    await writeSecretAndRecordKey(secretKey, secretPayloadOf(versioned));
  } catch (error) {
    await queueSecretDeletions([secretKey]);
    throw error instanceof SecureStorageWriteError ? error : secureStorageError(error);
  }
  const deletionKeys = [...new Set([
    secretKey,
    ...(previousKey ? [previousKey] : []),
    ...retiredSecretKeys,
  ])];
  try {
    await persistSecretDeletionIntent(deletionKeys);
  } catch (error) {
    await queueSecretDeletions([secretKey]);
    throw error;
  }
  try {
    await writeAccountStore(store, [accountId]);
  } catch (error) {
    await queueSecretDeletions([secretKey]);
    throw error;
  }
  if (options.clearTombstoneAccountId) {
    await clearAccountTombstone(options.clearTombstoneAccountId);
  }
  if (options.deferRecovery) {
    return;
  }
  blockPlaintextPersistence = false;
  forgetMemorySession(accountId);
  if (memoryActiveAccountId === accountId) {
    memoryActiveAccountId = null;
  }
  await flushSecretDeletions();
}

async function deleteSecretAndStore(
  store: AccountStore,
  removals: SessionSecretRemoval | SessionSecretRemoval[],
): Promise<void> {
  const entries = Array.isArray(removals) ? removals : [removals];
  const removedAccountId = accountIdOf(entries[0].session);
  // Runtime reads filter tombstones and apply memory overlays; raw metadata is
  // still needed to retire every persisted generation before the commit.
  const persistedEntries = store.version === 3
    ? (await readPersistedV3Sessions(removedAccountId)).map((session) => ({ session }))
    : [];
  const allEntries: SessionSecretRemoval[] = [...entries, ...persistedEntries];
  const entriesByKey = new Map<string, SessionSecretRemoval>();
  for (const entry of allEntries) {
    const key = secretKeyOf(entry.session, removedAccountId);
    const existing = entriesByKey.get(key);
    if (!existing || (!existing.inspection && entry.inspection)) {
      entriesByKey.set(key, entry);
    }
  }
  const inspectionsByKey = new Map<string, SecretInspection>();
  // Inspect every generation before the metadata commit. A missing secret is
  // already clean; any rejected read preserves the complete account state.
  for (const entry of entriesByKey.values()) {
    const inspection = entry.inspection ?? (await inspectSecret(entry.session));
    const existing = inspectionsByKey.get(inspection.key);
    if (!existing || (existing.raw === null && inspection.raw !== null)) {
      inspectionsByKey.set(inspection.key, inspection);
    }
  }
  const inspections = [...inspectionsByKey.values()];
  const tombstones = await readAccountTombstones();
  const generations = new Set<AccountTombstoneGeneration>(tombstones.get(removedAccountId) ?? []);
  if (store.version === 2) {
    generations.add(null);
  } else {
    for (const inspection of inspections) {
      generations.add(inspection.key);
    }
  }
  await persistSecretDeletionIntent(accountTombstoneSecretKeys(removedAccountId, generations));
  tombstones.set(removedAccountId, normalizeAccountTombstoneGenerations(generations));
  await writeAccountTombstones(tombstones);
  forgetMemorySession(removedAccountId);
  if (memoryActiveAccountId === removedAccountId) {
    memoryActiveAccountId = null;
  }
  await writeAccountStore(store);
  for (const inspection of inspections) {
    if (inspection.raw !== null) {
      try {
        await deleteSecretAndRecordKey(inspection.key);
      } catch (error) {
        const detail = error instanceof Error ? `: ${error.message}` : '';
        throw new SessionNetworkError(
          `Account metadata was removed, but the session secret could not be deleted from system secure storage${detail}`,
        );
      }
    } else {
      try {
        await removeKnownSecretKey(inspection.key);
      } catch (error) {
        const detail = error instanceof Error ? `: ${error.message}` : '';
        throw new SessionNetworkError(
          `Account metadata was removed, but the known secret-key manifest could not be updated${detail}`,
        );
      }
    }
  }
  await flushSecretDeletions();
}

async function removalCasMatches(
  store: AccountStore,
  previous: StoredSession,
  expected: StoredSession,
  inspection: SecretInspection,
): Promise<boolean> {
  if (!isSameAccount(expected, previous)) return false;
  if (store.version === 2) return authStateEqual(expected, previous);

  const expectedKey = secretKeyOf(expected, accountIdOf(expected));
  const sameGeneration = expectedKey === inspection.key;
  if (inspection.raw === null) return sameGeneration;

  let latest = previous;
  try {
    latest = sessionWithSecret(previous, inspection.raw);
  } catch (error) {
    throw secureStorageReadError(error);
  }
  let expectedWithSecret = expected;
  if (!expected.access_token) {
    if (sameGeneration) {
      expectedWithSecret = latest;
    } else {
      let expectedRaw: string | null;
      try {
        expectedRaw = await readSecret(expectedKey);
      } catch (error) {
        throw secureStorageReadError(error);
      }
      if (!expectedRaw) return false;
      try {
        expectedWithSecret = sessionWithSecret(expected, expectedRaw);
      } catch (error) {
        throw secureStorageReadError(error);
      }
    }
  }
  return authStateEqual(expectedWithSecret, latest);
}

export async function listAccounts(): Promise<StoredSession[]> {
  return Object.values((await readRuntimeAccountStore()).accounts);
}

export async function loadSession(): Promise<StoredSession | null> {
  if (memoryActiveAccountId) {
    const activeMemory = memorySessions.get(memoryActiveAccountId);
    if (activeMemory) {
      return activeMemory;
    }
  }
  const store = await readAccountStore();
  const active = store.activeAccountId ? (store.accounts[store.activeAccountId] ?? null) : null;
  const session = active ? (memorySessions.get(accountIdOf(active)) ?? active) : null;
  return reattachSecret(session);
}

export async function loadSessionById(accountId: string): Promise<StoredSession | null> {
  const store = await readRuntimeAccountStore();
  const key = findAccountKey(store, accountId);
  return reattachSecret(key ? store.accounts[key] : null);
}

/**
 * 更新账号数据但不改变当前活跃账号（后台刷新时使用）。
 * 传入 `expected` 时按认证状态执行 compare-and-swap：账号已删除则返回 null，
 * 认证状态并发变化则返回最新会话，避免旧刷新结果覆盖新登录；仅资料变化时
 * 将最新资料合并到刷新后的会话，除非调用方明确标记传入资料为最新。
 */
export async function storeSession(
  incoming: StoredSession,
  expected?: StoredSession,
  options?: { preferSessionProfile?: boolean },
): Promise<StoredSession | null> {
  return serializeAccountWrite(async () => {
    const tombstones = await readAccountTombstones();
    const session = withoutTombstonedGeneration(incoming, tombstones);
    const store = await readRuntimeAccountStoreUnlocked({ scheduleMigrations: false });
    let nextSession = session;
    if (expected) {
      const expectedId = accountIdOf(expected);
      const key = findAccountKey(store, expectedId);
      if (!key) {
        const fallback = Object.values(store.accounts).find((candidate) =>
          isSameAccount(candidate, expected),
        );
        if (!fallback) {
          return null;
        }
        return store.version === 3 ? await reattachSecretOrThrow(fallback) : fallback;
      }
      const latestMetadata = store.accounts[key];
      const generationChanged =
        store.version === 3 &&
        secretGenerationOf(expected) !== secretGenerationOf(latestMetadata);
      const latest =
        store.version === 3 ? await reattachSecretOrThrow(latestMetadata) : latestMetadata;
      // Migration can change only the secret generation. Token-bearing
      // expectations may still prove that an overlapping refresh is current.
      if (generationChanged && !expected.access_token) {
        return latest;
      }
      const expectedWithSecret =
        generationChanged || store.version !== 3
          ? expected
          : await reattachSecretOrThrow(expected);
      if (!latest || !expectedWithSecret || !authStateEqual(expectedWithSecret, latest)) {
        return latest;
      }
      nextSession = mergeLatestProfile(session, latest, options?.preferSessionProfile);
    }

    const id = accountIdOf(nextSession);
    const matchingKeys = store.version === 3 ? findAccountKeys(store, id) : [];
    const matchingSessions = matchingKeys.map((key) => store.accounts[key]);
    const activeEntry = store.activeAccountId ? store.accounts[store.activeAccountId] : null;
    const activeIsSameAccount = Boolean(
      activeEntry && store.activeAccountId !== id && isSameAccount(activeEntry, nextSession),
    );
    const sourceKey = findAccountKey(store, id);
    const source =
      (sourceKey ? store.accounts[sourceKey] : null) ?? (activeIsSameAccount ? activeEntry : null);
    const existing =
      store.version === 3 ? await reattachSecretOrThrow(source ?? null) : (source ?? null);
    if (!nextSession.access_token) {
      if (!existing?.access_token) {
        throw secureStorageError(new Error('The existing secure session secret is unavailable'));
      }
      nextSession = {
        ...existing,
        ...nextSession,
        access_token: existing.access_token,
        refresh_token: existing.refresh_token,
        session_id: existing.session_id,
      };
    }

    const current = existing;
    // Reads collapse identical v3 duplicates in memory. Compare against raw v3 so
    // an unchanged session still persists that collapse.
    const persistedStore =
      store.version === 3 ? parseAccountStore(await AsyncStorage.getItem(ACCOUNTS_V3_KEY)) : null;
    const persistedMatchingCount =
      persistedStore?.version === 3 ? findAccountKeys(persistedStore, id).length : 0;
    const hasPersistedDuplicates =
      persistedMatchingCount > 1 && persistedMatchingCount > matchingKeys.length;
    const needsMigration =
      activeIsSameAccount || matchingKeys.length > 1 || hasPersistedDuplicates;
    if (
      current &&
      sessionsEqual(current, nextSession) &&
      !needsMigration &&
      !memorySessions.has(id)
    ) {
      if (store.version === 2) {
        await ensureSecureAccountStore(store);
      }
      return current;
    }

    try {
      const oldActiveId = activeIsSameAccount ? store.activeAccountId : null;
      if (store.version === 2) {
        await ensureSecureAccountStore(store, {
          accountId: id,
          session: nextSession,
          replacedKey: oldActiveId ?? undefined,
          activeAccountId: memoryActiveAccountId ?? (oldActiveId ? id : store.activeAccountId),
        });
      } else {
        const previous = existing ?? current;
        const reuseSecret = Boolean(
          previous &&
          !memorySessions.has(id) &&
          !isTombstonedGeneration(id, secretGenerationOf(previous), tombstones) &&
          isSameAccount(previous, nextSession) &&
          authStateEqual(previous, nextSession),
        );
        const preservedGeneration =
          reuseSecret && previous ? secretGenerationOf(previous) : undefined;
        const retiredSecretKeys = secretGenerationKeys(
          [...matchingSessions, ...(previous ? [previous] : [])],
          preservedGeneration,
        );
        for (const matchingKey of matchingKeys) {
          delete store.accounts[matchingKey];
        }
        // 账号 id 优先使用用户 id，刷新可能把同一次登录写到新 key 上；跟着迁移，
        // 否则活跃账号一直指向旧条目，看板就再也取不到它的令牌。
        if (oldActiveId && oldActiveId !== id) {
          delete store.accounts[oldActiveId];
          store.activeAccountId = id;
        }
        if (memoryActiveAccountId === id) {
          store.activeAccountId = id;
        }
        if (reuseSecret && previous) {
          const preservedKey =
            previous.secret_key ??
            (id === accountIdOf(previous) ? undefined : accountIdOf(previous));
          await persistSecretDeletionIntent(retiredSecretKeys);
          store.accounts[id] = metadataOf({ ...nextSession, secret_key: preservedKey });
          await writeAccountStore(store, [id]);
          blockPlaintextPersistence = false;
          forgetMemorySession(id);
          if (memoryActiveAccountId === id) {
            memoryActiveAccountId = null;
          }
          await flushSecretDeletions();
        } else {
          await commitSession(store, id, nextSession, previous, retiredSecretKeys);
        }
      }
      await retryMemorySessionsAfterWrite();
      return nextSession;
    } catch (error) {
      if (error instanceof SecureStorageWriteError) {
        cacheMemorySession(nextSession, false, error);
        return nextSession;
      }
      throw error;
    }
  });
}

export async function saveSession(incoming: StoredSession | null): Promise<StoredSession | null> {
  return serializeAccountWrite(async () => {
    const tombstones = await readAccountTombstones();
    const session = incoming ? withoutTombstonedGeneration(incoming, tombstones) : null;
    const store = await readRuntimeAccountStoreUnlocked({ scheduleMigrations: false });
    if (session) {
      const id = accountIdOf(session);
      const matchingKeys = store.version === 3 ? findAccountKeys(store, id) : [];
      const matchingSessions = matchingKeys.map((key) => store.accounts[key]);
      const activeEntry = store.activeAccountId ? store.accounts[store.activeAccountId] : null;
      const activeIsSameAccount = Boolean(
        activeEntry && store.activeAccountId !== id && isSameAccount(activeEntry, session),
      );
      const sourceKey = findAccountKey(store, id);
      const source =
        (sourceKey ? store.accounts[sourceKey] : null) ?? (activeIsSameAccount ? activeEntry : null);
      const existing =
        store.version === 3 && !session.access_token
          ? await reattachSecretOrThrow(source ?? null)
          : (source ?? null);
      let nextSession = session;
      if (!nextSession.access_token) {
        if (!existing?.access_token) {
          throw secureStorageError(new Error('The existing secure session secret is unavailable'));
        }
        nextSession = {
          ...existing,
          ...nextSession,
          access_token: existing.access_token,
          refresh_token: existing.refresh_token,
          session_id: existing.session_id,
        };
      }
      try {
        const oldActiveId = activeIsSameAccount ? store.activeAccountId : null;
        if (store.version === 2) {
          await ensureSecureAccountStore(
            store,
            {
              accountId: id,
              session: nextSession,
              replacedKey: oldActiveId ?? undefined,
              activeAccountId: id,
            },
            { clearTombstoneAccountId: id },
          );
        } else {
          const reuseSecret = Boolean(
            existing &&
            !memorySessions.has(id) &&
            !isTombstonedGeneration(id, secretGenerationOf(existing), tombstones) &&
            isSameAccount(existing, nextSession) &&
            authStateEqual(existing, nextSession),
          );
          const preservedGeneration =
            reuseSecret && existing ? secretGenerationOf(existing) : undefined;
          const retiredSecretKeys = secretGenerationKeys(
            [...matchingSessions, ...(existing ? [existing] : [])],
            preservedGeneration,
          );
          for (const matchingKey of matchingKeys) {
            delete store.accounts[matchingKey];
          }
          store.activeAccountId = id;
          if (oldActiveId && oldActiveId !== id) {
            delete store.accounts[oldActiveId];
          }
          if (reuseSecret && existing) {
            const preservedKey =
              existing.secret_key ??
              (id === accountIdOf(existing) ? undefined : accountIdOf(existing));
            await persistSecretDeletionIntent(retiredSecretKeys);
            store.accounts[id] = metadataOf({ ...nextSession, secret_key: preservedKey });
            await writeAccountStore(store, [id]);
            await clearAccountTombstone(id);
            blockPlaintextPersistence = false;
            await flushSecretDeletions();
          } else {
            await commitSession(store, id, nextSession, existing, retiredSecretKeys, {
              clearTombstoneAccountId: id,
            });
          }
        }
        if (nextSession.access_token) {
          await clearAccountTombstone(id);
        }
        forgetMemorySession(id);
        memoryActiveAccountId = null;
        await retryMemorySessionsAfterWrite();
        return nextSession;
      } catch (error) {
        if (error instanceof SecureStorageWriteError) {
          cacheMemorySession(nextSession, true, error);
          return nextSession;
        }
        throw error;
      }
    }

    const activeKey = memoryActiveAccountId
      ? (findAccountKey(store, memoryActiveAccountId) ?? memoryActiveAccountId)
      : store.activeAccountId;
    const active = activeKey
      ? (memoryActiveAccountId
          ? memorySessions.get(memoryActiveAccountId)
          : store.accounts[activeKey]) ?? store.accounts[activeKey] ?? null
      : null;
    if (activeKey && active) {
      const removalKeys =
        store.version === 3 ? findAccountKeys(store, accountIdOf(active)) : [activeKey];
      const removals = store.version === 3
        ? removalKeys.map((key) => ({ session: store.accounts[key] }))
        : [{ session: active }];
      if (store.version === 3 && !removals.some((entry) => entry.session === active)) {
        removals.push({ session: active });
      }
      for (const removalKey of removalKeys) {
        delete store.accounts[removalKey];
      }
      if (store.activeAccountId === activeKey) {
        const remaining = Object.keys(store.accounts).filter((key) => {
          const sessionEntry = store.accounts[key];
          return !memorySessions.has(accountIdOf(sessionEntry));
        });
        store.activeAccountId = remaining[0] ?? null;
      }
      await deleteSecretAndStore(store, removals);
      if (store.version === 2) {
        await ensureSecureAccountStore(store);
      }
      return null;
    }
    if (store.version === 2) {
      await ensureSecureAccountStore(store);
      return null;
    }
    await writeAccountStore(store);
    await flushSecretDeletions();
    return null;
  });
}

export async function setActiveAccount(accountId: string): Promise<StoredSession | null> {
  return serializeAccountWrite(async () => {
    const store = await readRuntimeAccountStoreUnlocked({ scheduleMigrations: false });
    const key = findAccountKey(store, accountId);
    if (!key) {
      return null;
    }
    const target = store.accounts[key];
    const targetId = accountIdOf(target);
    if (memorySessions.has(targetId)) {
      memoryActiveAccountId = targetId;
      return target.access_token ? target : await reattachSecretOrThrow(target);
    }
    assertPlaintextAccountStoreMutationAllowed(store);
    memoryActiveAccountId = null;
    const session = store.version === 3 ? await reattachSecretOrThrow(target) : target;
    if (store.activeAccountId !== key) {
      store.activeAccountId = key;
      await writeAccountStore(store);
      await flushSecretDeletions();
    }
    return session;
  });
}

export async function removeAccount(accountId: string, expected?: StoredSession): Promise<boolean> {
  return serializeAccountWrite(async () => {
    const tombstones = await readAccountTombstones();
    const store = await readRuntimeAccountStoreUnlocked({ scheduleMigrations: false });
    const key = findAccountKey(store, accountId);
    // A tombstone is the durable deletion intent. Cleanup failures hide the
    // account from normal reads, but explicit removal must retry them. A stale
    // generation tombstone must not intercept removal of a newer committed login.
    if (
      tombstones.has(accountId) &&
      (!key || isTombstonedSession(store.version, store.accounts[key], tombstones))
    ) {
      forgetMemorySession(accountId);
      if (memoryActiveAccountId === accountId) {
        memoryActiveAccountId = null;
      }
      await scrubBlockedPlaintextAccount(accountId);
      return true;
    }
    if (!key) {
      forgetMemorySession(accountId);
      if (memoryActiveAccountId === accountId) {
        memoryActiveAccountId = null;
      }
      return true;
    }
    const matchingKeys = findAccountKeys(store, accountId);
    const previous = store.accounts[key];
    if (store.version === 2 && blockPlaintextPersistence) {
      const diskStore = await readAccountStoreUnlocked({ scheduleMigrations: false });
      if (!findAccountKey(diskStore, accountId)) {
        forgetMemorySession(accountId);
        if (memoryActiveAccountId === accountId) {
          memoryActiveAccountId = null;
        }
        return true;
      }
      if (
        expected &&
        (!isSameAccount(expected, previous) || !authStateEqual(expected, previous))
      ) {
        return false;
      }
      // The tombstone is the durable deletion intent. Explicit removal may then
      // scrub only the matching plaintext records without rewriting other accounts.
      const blockedTombstones = await readAccountTombstones();
      for (const matchingKey of matchingKeys) {
        blockedTombstones.set(accountIdOf(store.accounts[matchingKey]), [null]);
      }
      await writeAccountTombstones(blockedTombstones);
      forgetMemorySession(accountId);
      if (memoryActiveAccountId === accountId) {
        memoryActiveAccountId = null;
      }
      await scrubBlockedPlaintextAccount(accountId);
      return true;
    }
    // Ambiguous plaintext v2 collisions cannot yet be represented by secure
    // migration, so retain the legacy single-record removal contract for v2.
    const keys = store.version === 3 ? matchingKeys : [key];
    assertPlaintextAccountStoreMutationAllowed(store);
    const inspection = await inspectSecret(previous);
    if (expected && !(await removalCasMatches(store, previous, expected, inspection))) {
      return false;
    }
    const removals = keys.map((removalKey) => ({
      session: store.accounts[removalKey],
      inspection: removalKey === key ? inspection : undefined,
    }));
    for (const removalKey of keys) {
      delete store.accounts[removalKey];
    }
    if (store.activeAccountId !== null && keys.includes(store.activeAccountId)) {
      const remaining = Object.keys(store.accounts).filter((remainingKey) => {
        const sessionEntry = store.accounts[remainingKey];
        return !memorySessions.has(accountIdOf(sessionEntry));
      });
      store.activeAccountId = remaining[0] ?? null;
    }
    await deleteSecretAndStore(store, removals);
    return true;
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

const CHANNEL_UPDATE_WRITABLE_FIELDS = [
  'id',
  'type',
  'name',
  'key',
  'base_url',
  'models',
  'group',
  'weight',
  'priority',
  'model_mapping',
  'test_model',
  'auto_ban',
  'status_code_mapping',
  'tag',
  'remark',
  'setting',
  'param_override',
  'header_override',
  'settings',
  'other',
] as const satisfies readonly (keyof ChannelUpdatePayload)[];

function sanitizeChannelUpdatePayload(
  channel: ChannelUpdatePayload,
): ChannelUpdatePayload {
  const sanitized: Record<string, unknown> = {};
  for (const field of CHANNEL_UPDATE_WRITABLE_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(channel, field)) {
      sanitized[field] = channel[field];
    }
  }
  return sanitized as ChannelUpdatePayload;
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
    const store = await readRuntimeAccountStore();
    let session: StoredSession | null = null;
    if (this.accountId) {
      const key = findAccountKey(store, this.accountId);
      session = key ? store.accounts[key] : null;
    } else if (memoryActiveAccountId) {
      session = memorySessions.get(memoryActiveAccountId) ?? null;
    } else {
      const active = store.activeAccountId ? store.accounts[store.activeAccountId] : null;
      session = active ? (memorySessions.get(accountIdOf(active)) ?? active) : null;
    }
    return session?.access_token ? session : await reattachSecretOrThrow(session);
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
    await acquireSlot(cls === 'critical', this.abortController.signal);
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
    if (init.auth === false) {
      const response = await this.rawRequest(path, sendInit);
      if (response.status === 429) {
        throw new RateLimitError(retryAfterMsOf(response.headers));
      }
      if (!response.data.success) {
        throw failureOf(response);
      }
      return response.data.data as T;
    }
    const session = await this.scopedSession();
    if (!session?.access_token) {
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
      throw failureOf(response);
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
      access_expires_at: normalizeAccessExpiry(data.access_expires_at),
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
      access_expires_at: normalizeAccessExpiry(data.access_expires_at),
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
      access_expires_at: normalizeAccessExpiry(data.access_expires_at),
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
    let session: StoredSession | null;
    try {
      session = await this.scopedSession();
    } catch (error) {
      if (!(error instanceof SessionExpiredError)) {
        throw error;
      }
      const active = this.accountId ? await loadSessionById(this.accountId) : await loadSession();
      const accountId = this.accountId ?? (active ? accountIdOf(active) : null);
      if (!accountId) {
        return;
      }
      if (!(await removeAccount(accountId, active ?? undefined))) {
        throw new SessionNetworkError('Account changed during logout; the local session was preserved');
      }
      return;
    }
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
    const accountId = this.accountId ?? accountIdOf(session);
    if (!(await removeAccount(accountId, session))) {
      throw new SessionNetworkError('Account changed during logout; the local session was preserved');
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

  getTokensPage(page = 1, pageSize = 20): Promise<PageResult<TokenItem>> {
    return this.request<PageResult<TokenItem>>(`/api/token/?p=${page}&size=${pageSize}`);
  }

  getUsageLogs(
    page = 1,
    pageSize = 20,
    filters: { model_name?: string; token_name?: string } = {},
  ): Promise<PageResult<LogItem>> {
    const query = buildQuery({
      p: page,
      size: pageSize,
      model_name: filters.model_name,
      token_name: filters.token_name,
    });
    return this.request<PageResult<LogItem>>(`/api/log/self?${query}`);
  }

  createToken(payload: TokenPayload): Promise<void> {
    return this.request<void>('/api/token/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  }

  updateTokenStatus(id: number, status: number): Promise<void> {
    return this.request<void>('/api/token/?status_only=1', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, status }),
    });
  }

  deleteToken(id: number): Promise<void> {
    return this.request<void>(`/api/token/${id}`, { method: 'DELETE' });
  }

  getTokenKey(id: number): Promise<string> {
    return this.request<{ key: string }>(`/api/token/${id}/key`, { method: 'POST' }).then(
      (data) => data.key,
    );
  }

  getChannels(page = 1, pageSize = 20): Promise<PageResult<Channel>> {
    return this.request<PageResult<Channel>>(`/api/channel/?p=${page}&page_size=${pageSize}`);
  }

  createChannel(channel: Partial<Channel>): Promise<void> {
    return this.request<void>('/api/channel/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'single', channel }),
    });
  }

  updateChannel(channel: ChannelUpdatePayload): Promise<void> {
    return this.request<void>('/api/channel/', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(sanitizeChannelUpdatePayload(channel)),
    });
  }

  updateChannelStatus(id: number, status: number): Promise<void> {
    return this.request<void>(`/api/channel/${id}/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status }),
    });
  }

  testChannel(id: number, testModel?: string): Promise<unknown> {
    const query = testModel ? `?model=${encodeURIComponent(testModel)}` : '';
    return this.request<unknown>(`/api/channel/test/${id}${query}`);
  }

  deleteChannel(id: number): Promise<void> {
    return this.request<void>(`/api/channel/${id}`, { method: 'DELETE' });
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
