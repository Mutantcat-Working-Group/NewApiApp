import { fetch as tauriFetch } from '@tauri-apps/plugin-http';
import { emit } from '@tauri-apps/api/event';
import { encryptLoginPassword } from './crypto/login-crypto';
import { deleteSecret, readSecret, writeSecret } from './secure-store';
import {
  addKnownSecretKey,
  reconcileKnownSecretKeys,
  removeKnownSecretKey,
} from './secret-manifest';
import {
  MEMORY_SESSION_ACCOUNTS_KEY,
  PENDING_SECRET_DELETIONS_KEY,
  PLAINTEXT_PERSISTENCE_BLOCKED_KEY,
  SecretDeletionOutbox,
  addMemorySessionAccount,
  type AccountsChangedEvent,
  createSecretKey,
  notifySecureStorageStatus,
  readMemorySessionAccountGenerations,
  removeMemorySessionAccount,
  secretKeyOf,
  setSecureStorageCleanupPending,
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
  CheckinResult,
  CheckinStatus,
  EncryptionKeyInfo,
  GroupInfo,
  LogItem,
  LogStat,
  LoginChallenge,
  LoginResult,
  NewApiStatus,
  PageResult,
  QuotaDateItem,
  SelfUser,
  SubscriptionPlan,
  SubscriptionSelf,
  TokenPayload,
  TokenItem,
  TopUpInfo,
  TopUpItem,
} from './types';

export { SessionExpiredError, SessionNetworkError } from './session-errors';
export {
  currentSecureStorageStatus as getSecureStorageStatus,
  secureStorageWarningText,
  subscribeSecureStorageStatus,
} from './secure-session-storage';
export type { AccountsChangedEvent, SecureStorageMigrationStatus } from './secure-session-storage';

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
const memorySessionGenerations = new Map<string, string>();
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
const ACCOUNT_STORE_LOCK_NAME = 'newapi-account-store';

const secretDeletionOutbox = new SecretDeletionOutbox({
  storage: {
    getItem: (key) => localStorage.getItem(key),
    setItem: (key, value) => localStorage.setItem(key, value),
    removeItem: (key) => localStorage.removeItem(key),
  },
  deleteSecret: deleteSecretAndRecordKey,
  referencedKeys: readReferencedSecretKeys,
});

function persistsPlaintext(migration: AccountStoreMigration): boolean {
  return migration.kind === 'legacy-session' || migration.key === ACCOUNTS_V2_KEY;
}
// A failed secure write makes plaintext the fallback; do not rewrite that
// fallback until secure persistence succeeds again. The marker shares that
// fail-closed state with other WebView module realms.
let blockPlaintextPersistence = false;
let legacyCleanupPending = false;

function isPlaintextPersistenceBlocked(): boolean {
  if (blockPlaintextPersistence) return true;
  if (typeof localStorage === 'undefined') return true;
  try {
    return localStorage.getItem(PLAINTEXT_PERSISTENCE_BLOCKED_KEY) === '1';
  } catch (error) {
    console.warn('Unable to read the plaintext-persistence failure marker', error);
    return true;
  }
}

function blockPlaintextPersistenceAfterSecureFailure(): void {
  blockPlaintextPersistence = true;
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(PLAINTEXT_PERSISTENCE_BLOCKED_KEY, '1');
  } catch (error) {
    console.warn('Unable to persist the plaintext-persistence failure marker', error);
  }
  notifySecureStorageStatus();
}

function clearPlaintextPersistenceBlock(): void {
  blockPlaintextPersistence = false;
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.removeItem(PLAINTEXT_PERSISTENCE_BLOCKED_KEY);
  } catch (error) {
    console.warn('Unable to clear the plaintext-persistence failure marker', error);
  }
  notifySecureStorageStatus();
}

function assertPlaintextAccountStoreMutationAllowed(store: AccountStore): void {
  if (isPlaintextPersistenceBlocked() && store.version === 2) {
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
function readAccountTombstones(): AccountTombstones {
  if (typeof localStorage === 'undefined') {
    throw new SessionNetworkError('Local storage is unavailable for account tombstones');
  }
  let raw: string | null;
  try {
    raw = localStorage.getItem(ACCOUNT_TOMBSTONES_KEY);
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

function writeAccountTombstones(tombstones: ReadonlyMap<string, AccountTombstoneGeneration[]>): void {
  if (typeof localStorage === 'undefined') {
    throw new SessionNetworkError('Local storage is unavailable for account tombstones');
  }
  try {
    const entries = [...tombstones.entries()].map(([accountId, generations]) => {
      const normalized = normalizeAccountTombstoneGenerations(generations);
      if (normalized.length === 0) throw new Error('invalid shape');
      return [accountId, normalized] as const;
    });
    localStorage.setItem(
      ACCOUNT_TOMBSTONES_KEY,
      JSON.stringify(Object.fromEntries(entries.sort(([left], [right]) => left.localeCompare(right)))),
    );
  } catch (error) {
    const detail = error instanceof Error ? `: ${error.message}` : '';
    throw new SessionNetworkError(`Unable to persist account tombstones${detail}`);
  }
}

function clearAccountTombstone(accountId: string): void {
  const tombstones = readAccountTombstones();
  if (!tombstones.delete(accountId)) return;
  writeAccountTombstones(tombstones);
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

function createSessionSecretKey(accountId: string, preferred?: string): string {
  const tombstones = readAccountTombstones();
  if (preferred && !isTombstonedGeneration(accountId, preferred, tombstones)) {
    return preferred;
  }
  let secretKey = createSecretKey();
  while (isTombstonedGeneration(accountId, secretKey, tombstones)) {
    secretKey = createSecretKey();
  }
  return secretKey;
}

function filterTombstonedAccounts(
  store: AccountStore,
  tombstones: AccountTombstones = readAccountTombstones(),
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
const REQUEST_TIMEOUT_MS = 20_000;

function isAbortError(error: unknown): boolean {
  return Boolean(
    error &&
      typeof error === 'object' &&
      'name' in error &&
      (error as { name?: unknown }).name === 'AbortError',
  );
}

function abortErrorFrom(signal: AbortSignal): Error {
  const reason = signal.reason;
  if (reason instanceof Error && reason.name === 'AbortError') {
    return reason;
  }
  const error = new Error('请求已取消');
  error.name = 'AbortError';
  return error;
}

/** Thrown when the site asks for a 2FA code after the password step. */
export class LoginVerificationRequiredError extends Error {
  readonly challenge: LoginChallenge;

  constructor(message: string, challenge: LoginChallenge) {
    super(message);
    this.name = 'LoginVerificationRequiredError';
    this.challenge = challenge;
  }
}

/**
 * Thrown when new-api answers 429 and the client's own budget has nothing left
 * to spend. Callers keep the last cached data on screen and retry later.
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

type RawResponse = {
  ok: boolean;
  status: number;
  data: ApiEnvelope<unknown>;
  headers: Record<string, string>;
};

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

/**
 * Desktop windows have separate JS realms, so the module-level flight map is
 * not enough. Web Locks serializes refresh per account across same-origin
 * windows; the session store tells the next caller whether it can reuse the
 * result without persisting tokens in lock metadata.
 */
async function refreshAccountSession(
  accountId: string,
  previousSession: StoredSession,
  refresh: () => Promise<StoredSession>,
): Promise<StoredSession> {
  const refreshInThisRealm = () =>
    refreshAccountSecret(accountId, async () => {
      const latest = await reattachSecretOrThrow(loadSessionById(accountId));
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
  if (typeof navigator === 'undefined' || !navigator.locks?.request) {
    throw new SessionNetworkError(
      'This WebView cannot safely coordinate token refresh because Web Locks is unavailable',
    );
  }
  let callbackEntered = false;
  try {
    return await navigator.locks.request(`newapi-refresh:${accountId}`, async () => {
      callbackEntered = true;
      return refreshInThisRealm();
    });
  } catch (error) {
    if (callbackEntered) {
      throw error;
    }
    throw new SessionNetworkError(
      'This WebView cannot safely coordinate token refresh because Web Locks could not be entered',
    );
  }
}

export function __resetRefreshCoordinatorForTests(): void {
  refreshFlights.clear();
}

export function __resetSecureMigrationStateForTests(): void {
  memorySessions.clear();
  memorySessionGenerations.clear();
  memoryActiveAccountId = null;
  clearPlaintextPersistenceBlock();
  legacyCleanupPending = false;
  setSecureStorageCleanupPending(false);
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

/** Authentication identity only; profile and expiry updates must not block a refresh CAS. */
function authStateEqual(a: StoredSession, b: StoredSession): boolean {
  return (
    normalizeBaseUrl(a.baseUrl) === normalizeBaseUrl(b.baseUrl) &&
    a.access_token === b.access_token &&
    (a.refresh_token ?? '') === (b.refresh_token ?? '') &&
    (a.session_id ?? '') === (b.session_id ?? '')
  );
}

/** Field-level comparison. The main window treats a stored session as "the
 * same account" and skips its reload, so writes that change nothing must
 * not broadcast accounts-changed either.
 */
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
  // Dashboard profile writes carry a freshly fetched profile. Refreshed
  // credentials can carry a stale profile, so those preserve the latest one
  // unless the caller explicitly marks the incoming profile as fresh.
  const sessionProfileWins = preferSessionProfile || !session.access_token;
  return {
    ...session,
    user: sessionProfileWins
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

/** Same-origin Origin, required by new-api's SessionCookieOriginGuard. */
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

/** new-api sends Retry-After as whole seconds on its fixed-window limiter. */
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

/** Refresh a moment before the server would reject the token, not after. */
const TOKEN_REFRESH_SKEW_SECONDS = 60;

/** A machine clock behind the server's must not turn every request into a refresh. */
const PROACTIVE_REFRESH_COOLDOWN_MS = 60_000;

/** new-api signs access tokens as JWTs, so the expiry is readable locally. */
function jwtExpirySeconds(token: string): number | null {
  const parts = token.split('.');
  if (parts.length !== 3) {
    return null;
  }
  try {
    const payload = JSON.parse(atob(parts[1].replace(/-/g, '+').replace(/_/g, '/'))) as {
      exp?: number;
    };
    return typeof payload.exp === 'number' && payload.exp > 0 ? payload.exp : null;
  } catch {
    return null;
  }
}

/**
 * True when the access token is expired or about to be. Refreshing up front
 * avoids the burst of 401s a cold start otherwise produces, where a failed
 * refresh could race the in-flight requests and drop the session they rely on.
 */
function accessTokenNeedsRefresh(session: StoredSession): boolean {
  const now = Math.floor(Date.now() / 1000);
  const fromJwt = jwtExpirySeconds(session.access_token);
  if (fromJwt !== null) {
    return fromJwt - TOKEN_REFRESH_SKEW_SECONDS <= now;
  }
  const declared = session.access_expires_at;
  if (!Number.isFinite(declared) || declared <= 0) {
    return false;
  }
  // Sites report the expiry in seconds; tolerate milliseconds just in case.
  const seconds = declared > 1e11 ? Math.floor(declared / 1000) : declared;
  return seconds - TOKEN_REFRESH_SKEW_SECONDS <= now;
}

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
 * 关键路由：new-api 在这几条上挂着 20 次 / 20 分钟的独立预算，
 * 一旦被拒，令牌刷新与登出会一起停摆，所以它们单独计数、单独退避。
 */
const CRITICAL_ROUTE_PATTERN =
  /^\/api\/user\/(auth\/|login)|^\/api\/token\/(?:\d+\/key|batch\/keys)/;

function rateLimitClassOf(path: string): RateLimitClass {
  return CRITICAL_ROUTE_PATTERN.test(path) ? 'critical' : 'global';
}

/** Stable for this WebView window, including across api module reloads. */
const ACCOUNTS_CHANGED_SOURCE_KEY = 'newapi.accounts-changed-source.v1';

export function getAccountsChangedSource(): string {
  let source = sessionStorage.getItem(ACCOUNTS_CHANGED_SOURCE_KEY);
  if (!source) {
    source = createSecretKey();
    sessionStorage.setItem(ACCOUNTS_CHANGED_SOURCE_KEY, source);
  }
  return source;
}

export async function notifyAccountsChanged(options?: {
  ignoreSelf?: boolean;
}): Promise<void> {
  try {
    if (typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window) {
      await emit('accounts-changed', {
        source: getAccountsChangedSource(),
        ignoreSelf: options?.ignoreSelf,
      } satisfies AccountsChangedEvent);
    }
  } catch {
    // Non-Tauri contexts have no other windows to notify.
  }
}

function onMemorySessionMarkerStorage(event: StorageEvent): void {
  if (event.key !== null && event.key !== MEMORY_SESSION_ACCOUNTS_KEY) {
    return;
  }
  syncMemorySessionsWithSharedMarker();
}

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('storage', onMemorySessionMarkerStorage);
}
syncMemorySessionsWithSharedMarker();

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

/** Desktop keeps empty credential fields so synchronous UI reads remain typed. */
function metadataOf(session: StoredSession): StoredSession {
  return {
    ...session,
    access_expires_at: normalizeAccessExpiry(session.access_expires_at),
    access_token: '',
    refresh_token: '',
    session_id: '',
  };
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
    accounts[key] = store.version === 3 ? metadataOf(session) : session;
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
  return JSON.stringify(accountStoreForPersistence(store, includeMemoryAccountIds, persistedStore));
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

async function deleteSecretAndRecordKey(key: string): Promise<void> {
  await deleteSecret(key);
  await removeKnownSecretKey(key);
}

async function writeSecretOrThrow(key: string, value: string): Promise<void> {
  try {
    // Record the generation before the secret write so a crash cannot orphan it.
    await addKnownSecretKey(key);
    await writeSecret(key, value);
  } catch (error) {
    throw secureStorageWriteError(error);
  }
}

/** The fallback holder owns this generation; caller metadata may still reference persisted credentials. */
function memorySessionGenerationOf(accountId: string): string {
  const retained = memorySessionGenerations.get(accountId);
  const generation = createSessionSecretKey(accountId, retained);
  if (generation !== retained) {
    memorySessionGenerations.set(accountId, generation);
  }
  return generation;
}

function cacheMemorySession(session: StoredSession, makeActive: boolean, error: unknown): void {
  const accountId = accountIdOf(session);
  const enteredMemoryFallback = !memorySessions.has(accountId);
  const generation = memorySessionGenerationOf(accountId);
  memorySessions.set(accountId, session);
  if (makeActive) {
    memoryActiveAccountId = accountId;
  }
  try {
    addMemorySessionAccount(accountId, generation);
  } catch (markerError) {
    console.warn('Unable to share the memory-session account marker', markerError);
  }
  blockPlaintextPersistenceAfterSecureFailure();
  console.warn('Unable to persist the newest session securely; keeping it in memory', error);
  if (enteredMemoryFallback) {
    notifyAccountsChanged();
  }
}

function forgetMemorySession(accountId: string): void {
  const removedMemorySession = memorySessions.delete(accountId);
  memorySessionGenerations.delete(accountId);
  try {
    removeMemorySessionAccount(accountId);
  } catch (error) {
    console.warn('Unable to clear the memory-session account marker', error);
  }
  if (removedMemorySession) {
    notifyAccountsChanged();
  }
}

function evictMemorySession(accountId: string): boolean {
  const removed = memorySessions.delete(accountId);
  memorySessionGenerations.delete(accountId);
  if (memoryActiveAccountId === accountId) {
    memoryActiveAccountId = null;
  }
  return removed;
}

/** Drop local fallback credentials as soon as another realm retires their marker. */
function syncMemorySessionsWithSharedMarker(): void {
  if (memorySessions.size === 0) {
    return;
  }
  let sharedGenerations: ReturnType<typeof readMemorySessionAccountGenerations>;
  try {
    sharedGenerations = readMemorySessionAccountGenerations();
  } catch (error) {
    console.warn('Unable to read the shared memory-session marker; keeping local memory sessions', error);
    return;
  }
  let evicted = false;
  for (const [accountId, session] of memorySessions) {
    const generation = memorySessionGenerations.get(accountId) ?? secretGenerationOf(session);
    if (sharedGenerations.get(accountId) === generation) {
      continue;
    }
    if (evictMemorySession(accountId)) {
      evicted = true;
    }
  }
  if (!evicted) {
    return;
  }
  notifySecureStorageStatus();
  void notifyAccountsChanged();
}

function accountRequiresLocalMemory(accountId: string): boolean {
  if (memorySessions.has(accountId)) return false;
  try {
    return readMemorySessionAccountGenerations().has(accountId);
  } catch (error) {
    console.warn('Unable to verify memory-session ownership; failing closed', error);
    return true;
  }
}

function assertAccountAvailableInThisRealm(accountId: string): void {
  if (accountRequiresLocalMemory(accountId)) {
    throw new SessionNetworkError(
      'This account is only available in the window that holds its in-memory session',
    );
  }
}

async function ensureSecureAccountStore(
  store: AccountStore,
  pending?: PendingSecureSession,
  options: RecoveryOptions = {},
): Promise<AccountStore> {
  try {
    return await secureAccountStore(store, pending, options);
  } catch (error) {
    blockPlaintextPersistenceAfterSecureFailure();
    if (error instanceof SecureStorageWriteError) {
      throw error;
    }
    throw secureStorageError(error);
  }
}

/** Plaintext cleanup is best-effort; valid v3 remains authoritative on failure. */
function cleanupLegacyAccountKeys(): boolean {
  let cleaned = true;
  for (const key of [ACCOUNTS_V2_KEY, LEGACY_SESSION_KEY]) {
    try {
      localStorage.removeItem(key);
    } catch (error) {
      cleaned = false;
      console.warn('Unable to remove a plaintext legacy session key; retrying on next startup', key, error);
    }
  }
  legacyCleanupPending = !cleaned;
  setSecureStorageCleanupPending(hasPendingCleanup());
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
      const secretKey = createSessionSecretKey(id);
      await persistSecretDeletionIntent([secretKey]);
      await writeSecretOrThrow(secretKey, secretPayloadOf(session));
      writtenKeys.push(secretKey);
      secureStore.accounts[key] = { ...metadataOf(session), secret_key: secretKey };
    }
    if (pending) {
      const secretKey = memorySessions.has(pending.accountId)
        ? memorySessionGenerationOf(pending.accountId)
        : createSessionSecretKey(pending.accountId);
      await persistSecretDeletionIntent([secretKey]);
      await writeSecretOrThrow(secretKey, secretPayloadOf(pending.session));
      writtenKeys.push(secretKey);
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
    writeAccountStore(
      secureStore,
      false,
      Object.values(secureStore.accounts).map((session) => accountIdOf(session)),
    );
  } catch (error) {
    await queueSecretDeletions(writtenKeys);
    throw error;
  }

  if (options.clearTombstoneAccountId) {
    clearAccountTombstone(options.clearTombstoneAccountId);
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
  cleanupLegacyAccountKeys();
  clearPlaintextPersistenceBlock();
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
      // A canonical key cannot represent two logins or two secret generations.
      // Leave the entire store untouched so neither credential is orphaned.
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

function readPersistedV3Sessions(accountId: string): StoredSession[] {
  const raw = localStorage.getItem(ACCOUNTS_V3_KEY);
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

function removalSessionWithMemoryGeneration(accountId: string, session: StoredSession): StoredSession {
  if (memorySessions.get(accountId) !== session) return session;
  const generation = memorySessionGenerations.get(accountId);
  return generation ? { ...session, secret_key: generation } : session;
}

function readReferencedSecretKeys(): Set<string> {
  const referenced = new Set<string>();
  const tombstones = readAccountTombstones();
  const secureRaw = localStorage.getItem(ACCOUNTS_V3_KEY);
  const raw = secureRaw !== null ? secureRaw : localStorage.getItem(ACCOUNTS_V2_KEY);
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
    setSecureStorageCleanupPending(hasPendingCleanup());
  }
}

function hasPendingSecretDeletions(): boolean {
  try {
    const raw = localStorage.getItem(PENDING_SECRET_DELETIONS_KEY);
    if (raw === null) return false;
    const parsed = JSON.parse(raw) as unknown;
    return !Array.isArray(parsed) || parsed.length > 0;
  } catch {
    return true;
  }
}

function hasPendingCleanup(): boolean {
  return legacyCleanupPending || hasPendingSecretDeletions();
}

function cleanupErrorDetail(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Explicit removal is allowed to scrub plaintext even while migration is blocked. */
async function scrubBlockedPlaintextAccount(accountId: string): Promise<void> {
  const failures: string[] = [];
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(ACCOUNTS_V2_KEY);
    if (raw !== null) {
      const scrubbed = scrubPlaintextAccountRecord(raw, accountId, accountIdOf);
      if (scrubbed !== raw) {
        localStorage.setItem(ACCOUNTS_V2_KEY, scrubbed);
      }
    }
  } catch (error) {
    failures.push(`plaintext account cleanup failed: ${cleanupErrorDetail(error)}`);
  }

  try {
    const legacyRaw = localStorage.getItem(LEGACY_SESSION_KEY);
    if (legacySessionAccountId(legacyRaw) === accountId) {
      localStorage.removeItem(LEGACY_SESSION_KEY);
    }
  } catch (error) {
    failures.push(`legacy session cleanup failed: ${cleanupErrorDetail(error)}`);
  }

  let queued = false;
  try {
    const tombstones = readAccountTombstones();
    const generations = new Set<AccountTombstoneGeneration>(tombstones.get(accountId) ?? []);
    for (const session of readPersistedV3Sessions(accountId)) {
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
  const pending = hasPendingSecretDeletions();
  if (pending) {
    failures.push('secure credential cleanup is still pending');
  } else if (!queued && !deleted) {
    failures.push('secure credential deletion could not be persisted or completed');
  }

  legacyCleanupPending = failures.length > 0;
  setSecureStorageCleanupPending(hasPendingCleanup());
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

/** A committed generation proves that its memory marker is stale. Call only under the account-store lock. */
function reconcileMemorySessionMarkers(store: AccountStore): void {
  let markers: ReturnType<typeof readMemorySessionAccountGenerations>;
  try {
    markers = readMemorySessionAccountGenerations();
  } catch (error) {
    console.warn('Unable to read memory-session markers for reconciliation', error);
    return;
  }
  for (const [accountId, markerGeneration] of markers) {
    if (markerGeneration === null) continue;
    const key = findAccountKey(store, accountId);
    const persisted = key ? store.accounts[key] : null;
    if (!persisted || secretGenerationOf(persisted) !== markerGeneration) continue;
    try {
      removeMemorySessionAccount(accountId);
    } catch (error) {
      console.warn('Unable to clear a stale memory-session marker; preserving fail-closed state', error);
    }
  }
}

function readAccountStore(options: { scheduleMigrations?: boolean } = {}): AccountStore {
  const scheduleMigrations = options.scheduleMigrations !== false;
  const tombstones = readAccountTombstones();
  const secureRaw = localStorage.getItem(ACCOUNTS_V3_KEY);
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

  const raw = localStorage.getItem(ACCOUNTS_V2_KEY);
  const parsed = parseAccountStore(raw);
  if (parsed?.version === 2) {
    const migration = migrateAccountKeys(filterTombstonedAccounts(parsed, tombstones));
    if (migration.changed && scheduleMigrations && !isPlaintextPersistenceBlocked()) {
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

  const legacyRaw = localStorage.getItem(LEGACY_SESSION_KEY);
  const legacy = parseLegacySession(legacyRaw);
  if (legacyRaw && legacy) {
    const store = emptyAccountStore(2);
    const id = accountIdOf(legacy);
    store.accounts[id] = legacy;
    store.activeAccountId = id;
    const filtered = filterTombstonedAccounts(store, tombstones);
    if (filtered.activeAccountId && scheduleMigrations && !isPlaintextPersistenceBlocked()) {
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

function readRuntimeAccountStore(options: { scheduleMigrations?: boolean } = {}): AccountStore {
  syncMemorySessionsWithSharedMarker();
  const store = readAccountStore(options);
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
  const diskStore = readAccountStore({ scheduleMigrations: false });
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
      const secretKey = memorySessionGenerationOf(accountId);
      await persistSecretDeletionIntent([
        secretKey,
        ...(previousKey && previousKey !== secretKey ? [previousKey] : []),
      ]);
      writtenKeys.push(secretKey);
      await writeSecretOrThrow(secretKey, secretPayloadOf(session));
      if (existingKey && existingKey !== accountId) {
        delete secureStore.accounts[existingKey];
      }
      secureStore.accounts[accountId] = metadataOf({ ...session, secret_key: secretKey });
    }
    if (memoryActiveAccountId) {
      secureStore.activeAccountId = memoryActiveAccountId;
    }
    writeAccountStore(
      secureStore,
      true,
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
  clearPlaintextPersistenceBlock();
}

async function retryMemorySessionsAfterWrite(): Promise<void> {
  if (memorySessions.size === 0) {
    return;
  }
  try {
    await persistMemorySessions();
  } catch (error) {
    blockPlaintextPersistenceAfterSecureFailure();
    console.warn('Unable to retry in-memory sessions after a successful secure write', error);
  }
}

function writeAccountStore(
  store: AccountStore,
  notify = true,
  includeMemoryAccountIds: Iterable<string> = [],
): void {
  assertPlaintextAccountStoreMutationAllowed(store);
  const key = accountStoreKey(store);
  const existing = localStorage.getItem(key);
  if (store.version === 3 && existing !== null && parseAccountStore(existing)?.version !== 3) {
    throw new SessionNetworkError('Refusing to overwrite an invalid secure account store');
  }
  const persistedStore = existing ? parseAccountStore(existing) : null;
  try {
    localStorage.setItem(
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
  if (notify) {
    notifyAccountsChanged();
  }
}

/**
 * Migration persistence is best-effort and always uses the same cross-window
 * lock as runtime mutations. The raw snapshot check prevents a queued migration
 * from replacing a newer account store; without Web Locks only the in-memory
 * migration survives.
 */
function scheduleAccountStoreMigration(migration: AccountStoreMigration): void {
  if (isPlaintextPersistenceBlocked() && persistsPlaintext(migration)) {
    return;
  }
  if (typeof navigator === 'undefined' || !navigator.locks?.request) {
    return;
  }
  try {
    const pending = navigator.locks.request(ACCOUNT_STORE_LOCK_NAME, async () => {
      try {
        if (isPlaintextPersistenceBlocked() && persistsPlaintext(migration)) {
          return;
        }
        if (migration.kind === 'accounts') {
          if (
            (migration.key === ACCOUNTS_V2_KEY && localStorage.getItem(ACCOUNTS_V3_KEY) !== null) ||
            localStorage.getItem(migration.key) !== migration.snapshot
          ) {
            return;
          }
          await persistSecretDeletionIntent(migration.discardedSecretKeys ?? []);
          localStorage.setItem(migration.key, JSON.stringify(migration.store));
          await flushSecretDeletions();
          return;
        }
        if (
          localStorage.getItem(ACCOUNTS_V3_KEY) !== null ||
          localStorage.getItem(migration.accountKey) !== migration.accountSnapshot ||
          localStorage.getItem(LEGACY_SESSION_KEY) !== migration.legacySnapshot
        ) {
          return;
        }
        localStorage.setItem(migration.accountKey, JSON.stringify(migration.store));
        localStorage.removeItem(LEGACY_SESSION_KEY);
      } catch {
        // Keep using the migrated in-memory store. A failed write must not be
        // mistaken for malformed storage and fall back to the single session.
      }
    });
    void pending.catch(() => {
      // A missing or rejected lock skips persistence; reads still succeed.
    });
  } catch {
    // Some WebView shims throw synchronously instead of returning a rejection.
  }
}

/**
 * Every runtime account-store mutation must use this same cross-window lock.
 * Reads stay synchronous and schedule any migration persistence through this
 * lock. A missing or rejected lock must never permit an unlocked write, since
 * another WebView could then overwrite or resurrect an account.
 */
async function withAccountStoreLock<T>(mutation: () => T | Promise<T>): Promise<T> {
  if (typeof navigator === 'undefined' || !navigator.locks?.request) {
    throw new SessionNetworkError(
      'This WebView cannot safely coordinate account-store mutations because Web Locks is unavailable',
    );
  }
  let callbackEntered = false;
  try {
    return await navigator.locks.request(ACCOUNT_STORE_LOCK_NAME, async () => {
      callbackEntered = true;
      syncMemorySessionsWithSharedMarker();
      return mutation();
    });
  } catch (error) {
    if (callbackEntered) {
      throw error;
    }
    throw new SessionNetworkError(
      'This WebView cannot safely coordinate account-store mutations because Web Locks could not be entered',
    );
  }
}

/**
 * Startup migration for both desktop WebViews. Legacy key normalization happens
 * in memory first; v2 is removed only after every secure write and the v3
 * metadata write succeed. Failures are deliberately non-destructive.
 */
export async function migrateLegacyAccountStore(): Promise<SecureStorageMigrationStatus> {
  const migrate = async (): Promise<SecureStorageMigrationStatus> => {
    await retryMemorySessionsAfterWrite();
    if (memorySessions.size > 0) {
      return { secureWriteFailed: true, cleanupPending: false };
    }
    const secureRaw = localStorage.getItem(ACCOUNTS_V3_KEY);
    if (secureRaw !== null) {
      const secureStore = parseAccountStore(secureRaw);
      if (secureStore?.version !== 3) {
        console.warn('Cannot migrate sessions because the v3 account store is invalid');
        return { secureWriteFailed: true, cleanupPending: false };
      }
      const migration = migrateAccountKeys(filterTombstonedAccounts(secureStore));
      reconcileMemorySessionMarkers(migration.store);
      if (migration.changed) {
        await persistSecretDeletionIntent(migration.discardedSecretKeys);
        writeAccountStore(migration.store);
      }
      await flushSecretDeletions();
      await reconcileKnownSecretKeys(await readReferencedSecretKeys());
      cleanupLegacyAccountKeys();
      return { secureWriteFailed: false, cleanupPending: hasPendingCleanup() };
    }

    const legacyAccountRaw = localStorage.getItem(ACCOUNTS_V2_KEY);
    const legacySessionRaw = localStorage.getItem(LEGACY_SESSION_KEY);
    if (legacyAccountRaw === null && legacySessionRaw === null) {
      await flushSecretDeletions();
      await reconcileKnownSecretKeys([]);
      legacyCleanupPending = false;
      return { secureWriteFailed: false, cleanupPending: hasPendingCleanup() };
    }
    const legacyStore = readAccountStore({ scheduleMigrations: false });
    if (legacyStore.version !== 2) {
      console.warn('Cannot migrate sessions because the legacy account store is invalid');
      return { secureWriteFailed: true, cleanupPending: false };
    }
    await flushSecretDeletions();
    await secureAccountStore(legacyStore);
    notifyAccountsChanged();
    await reconcileKnownSecretKeys(await readReferencedSecretKeys());
    return { secureWriteFailed: false, cleanupPending: hasPendingCleanup() };
  };
  let callbackEntered = false;
  try {
    return await withAccountStoreLock(async () => {
      callbackEntered = true;
      try {
        return await migrate();
      } catch (error) {
        blockPlaintextPersistenceAfterSecureFailure();
        throw error;
      }
    });
  } catch (error) {
    if (!callbackEntered) {
      blockPlaintextPersistenceAfterSecureFailure();
    }
    console.warn('Session secure-storage migration was skipped; legacy data was preserved', error);
    return { secureWriteFailed: true, cleanupPending: false };
  }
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
  // session object still carries the previous metadata key. A memory fallback
  // is the exception: its marker already owns the generation being committed.
  const secretKey = memorySessions.has(accountId)
    ? memorySessionGenerationOf(accountId)
    : createSessionSecretKey(accountId);
  const versioned = { ...session, secret_key: secretKey };
  if (memoryActiveAccountId === accountId) {
    store.activeAccountId = accountId;
  }
  store.accounts[accountId] = metadataOf(versioned);
  const previousKey = previous ? secretKeyOf(previous, accountIdOf(previous)) : null;
  const deletionKeys = [...new Set([
    secretKey,
    ...(previousKey ? [previousKey] : []),
    ...retiredSecretKeys,
  ])];
  await persistSecretDeletionIntent(deletionKeys);
  try {
    await writeSecretOrThrow(secretKey, secretPayloadOf(versioned));
  } catch (error) {
    await queueSecretDeletions([secretKey]);
    throw error;
  }
  try {
    writeAccountStore(store, true, [accountId]);
  } catch (error) {
    await queueSecretDeletions([secretKey]);
    throw error;
  }
  if (options.clearTombstoneAccountId) {
    clearAccountTombstone(options.clearTombstoneAccountId);
  }
  if (options.deferRecovery) {
    return;
  }
  clearPlaintextPersistenceBlock();
  forgetMemorySession(accountId);
  if (memoryActiveAccountId === accountId) {
    memoryActiveAccountId = null;
  }
  await flushSecretDeletions();
}

async function deleteSecretAndStore(
  store: AccountStore,
  removals: SessionSecretRemoval | SessionSecretRemoval[],
  notify = true,
): Promise<void> {
  const entries = Array.isArray(removals) ? removals : [removals];
  const removedAccountId = accountIdOf(entries[0].session);
  // Runtime reads filter tombstones and apply memory overlays; raw metadata is
  // still needed to retire every persisted generation before the commit.
  const persistedEntries = store.version === 3
    ? readPersistedV3Sessions(removedAccountId).map((session) => ({ session }))
    : [];
  const allEntries: SessionSecretRemoval[] = [...entries, ...persistedEntries].map((entry) => ({
    ...entry,
    session: removalSessionWithMemoryGeneration(removedAccountId, entry.session),
  }));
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
    const inspection = entry.inspection
      ? { ...entry.inspection, key: secretKeyOf(entry.session, removedAccountId) }
      : await inspectSecret(entry.session);
    const existing = inspectionsByKey.get(inspection.key);
    if (!existing || (existing.raw === null && inspection.raw !== null)) {
      inspectionsByKey.set(inspection.key, inspection);
    }
  }
  const inspections = [...inspectionsByKey.values()];
  const tombstones = readAccountTombstones();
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
  writeAccountTombstones(tombstones);
  forgetMemorySession(removedAccountId);
  if (memoryActiveAccountId === removedAccountId) {
    memoryActiveAccountId = null;
  }
  writeAccountStore(store, notify);
  for (const inspection of inspections) {
    if (inspection.raw === null) continue;
    try {
      await deleteSecretAndRecordKey(inspection.key);
    } catch (error) {
      const detail = error instanceof Error ? `: ${error.message}` : '';
      throw new SessionNetworkError(
        `Account metadata was removed, but the session secret could not be deleted from system secure storage${detail}`,
      );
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

export function listAccounts(): StoredSession[] {
  return Object.values(readRuntimeAccountStore().accounts).filter(
    (session) => !accountRequiresLocalMemory(accountIdOf(session)),
  );
}

export function loadSession(): StoredSession | null {
  syncMemorySessionsWithSharedMarker();
  if (memoryActiveAccountId) {
    const activeMemory = memorySessions.get(memoryActiveAccountId);
    if (activeMemory) {
      return activeMemory;
    }
  }
  const store = readAccountStore();
  const active = store.activeAccountId ? (store.accounts[store.activeAccountId] ?? null) : null;
  const session = active ? (memorySessions.get(accountIdOf(active)) ?? active) : null;
  if (!session || memorySessions.has(accountIdOf(session))) {
    return session;
  }
  return accountRequiresLocalMemory(accountIdOf(session)) ? null : session;
}

export function loadSessionById(accountId: string): StoredSession | null {
  const store = readRuntimeAccountStore();
  const key = findAccountKey(store, accountId);
  if (!key) {
    return null;
  }
  const session = store.accounts[key];
  if (memorySessions.has(accountId)) {
    return session;
  }
  return accountRequiresLocalMemory(accountId) ? null : session;
}

/**
 * Upserts a session without changing which account is active (background refresh).
 * When `expected` is provided, the read/compare/write is an auth-state CAS: a
 * missing account returns null and concurrently changed credentials are returned
 * unchanged. Profile-only changes are merged into the refreshed session unless
 * `preferSessionProfile` marks the incoming profile as fresh.
 */
export async function storeSession(
  incoming: StoredSession,
  expected?: StoredSession,
  options?: { preferSessionProfile?: boolean },
): Promise<StoredSession | null> {
  return withAccountStoreLock(async () => {
    const tombstones = readAccountTombstones();
    const session = withoutTombstonedGeneration(incoming, tombstones);
    assertAccountAvailableInThisRealm(accountIdOf(session));
    const store = readRuntimeAccountStore({ scheduleMigrations: false });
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
      store.version === 3 ? parseAccountStore(localStorage.getItem(ACCOUNTS_V3_KEY)) : null;
    const persistedMatchingCount =
      persistedStore?.version === 3 ? findAccountKeys(persistedStore, id).length : 0;
    const hasPersistedDuplicates =
      persistedMatchingCount > 1 && persistedMatchingCount > matchingKeys.length;
    const needsMigration =
      activeIsSameAccount || matchingKeys.length > 1 || hasPersistedDuplicates;
    // The dashboard's own success path writes the fresh user back. Broadcasting
    // that write makes the window reload the very request that produced it,
    // forever, and the site answers the loop with 429s. Nothing changed here,
    // so skip the store, the event, and the reload it causes.
    if (
      current &&
      sessionsEqual(current, nextSession) &&
      !needsMigration &&
      !memorySessions.has(id)
    ) {
      if (store.version === 2) {
        await ensureSecureAccountStore(store);
        notifyAccountsChanged();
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
        notifyAccountsChanged();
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
          writeAccountStore(store, true, [id]);
          clearPlaintextPersistenceBlock();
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
  return withAccountStoreLock(async () => {
    const tombstones = readAccountTombstones();
    const session = incoming ? withoutTombstonedGeneration(incoming, tombstones) : null;
    const store = readRuntimeAccountStore({ scheduleMigrations: false });
    if (session) {
      const id = accountIdOf(session);
      if (session.access_token && !memorySessions.has(id)) {
        removeMemorySessionAccount(id);
      }
      assertAccountAvailableInThisRealm(id);
      const matchingKeys = store.version === 3 ? findAccountKeys(store, id) : [];
      const matchingSessions = matchingKeys.map((key) => store.accounts[key]);
      const activeEntry = store.activeAccountId ? store.accounts[store.activeAccountId] : null;
      const activeIsSameAccount = Boolean(
        activeEntry && store.activeAccountId !== id && isSameAccount(activeEntry, session),
      );
      const sourceKey = findAccountKey(store, id);
      const source = store.version === 3
        ? (sourceKey ? store.accounts[sourceKey] : null)
        : (store.accounts[id] ?? (activeIsSameAccount ? activeEntry : null));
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
          notifyAccountsChanged();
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
            writeAccountStore(store, true, [id]);
            clearAccountTombstone(id);
            clearPlaintextPersistenceBlock();
            await flushSecretDeletions();
          } else {
            await commitSession(store, id, nextSession, existing, retiredSecretKeys, {
              clearTombstoneAccountId: id,
            });
          }
        }
        if (nextSession.access_token) {
          clearAccountTombstone(id);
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
      assertAccountAvailableInThisRealm(accountIdOf(active));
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
        notifyAccountsChanged();
      }
      return null;
    }
    if (store.version === 2) {
      await ensureSecureAccountStore(store);
      notifyAccountsChanged();
      return null;
    }
    writeAccountStore(store);
    await flushSecretDeletions();
    return null;
  });
}

export async function setActiveAccount(accountId: string): Promise<StoredSession | null> {
  return withAccountStoreLock(async () => {
    assertAccountAvailableInThisRealm(accountId);
    const store = readRuntimeAccountStore({ scheduleMigrations: false });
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
      writeAccountStore(store);
      await flushSecretDeletions();
    }
    return session;
  });
}

export async function removeAccount(
  accountId: string,
  expected?: StoredSession,
  options: { notify?: boolean } = {},
): Promise<boolean> {
  return withAccountStoreLock(async () => {
    assertAccountAvailableInThisRealm(accountId);
    const tombstones = readAccountTombstones();
    const store = readRuntimeAccountStore({ scheduleMigrations: false });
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
      try {
        await scrubBlockedPlaintextAccount(accountId);
      } finally {
        if (options.notify !== false) {
          void notifyAccountsChanged();
        }
      }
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
    if (store.version === 2 && isPlaintextPersistenceBlocked()) {
      const diskStore = readAccountStore({ scheduleMigrations: false });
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
      const blockedTombstones = readAccountTombstones();
      for (const matchingKey of matchingKeys) {
        blockedTombstones.set(accountIdOf(store.accounts[matchingKey]), [null]);
      }
      writeAccountTombstones(blockedTombstones);
      forgetMemorySession(accountId);
      if (memoryActiveAccountId === accountId) {
        memoryActiveAccountId = null;
      }
      try {
        await scrubBlockedPlaintextAccount(accountId);
      } finally {
        if (options.notify !== false) {
          void notifyAccountsChanged();
        }
      }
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
    await deleteSecretAndStore(store, removals, options.notify);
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
  const roundedUsd = usd.toFixed(2);
  if (type === 'CNY') {
    return `CNY ${(usd * (status.usd_exchange_rate || 1)).toFixed(2)}`;
  }
  if (type === 'CUSTOM') {
    const symbol = status.custom_currency_symbol || '';
    const rate = status.custom_currency_exchange_rate || 1;
    return `${symbol}${(usd * rate).toFixed(2)}`.trim();
  }
  return `$${roundedUsd}`;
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
    if (this.accountId) {
      const direct = loadSessionById(this.accountId);
      if (!direct) {
        return null;
      }
      return direct.access_token ? direct : await reattachSecretOrThrow(direct);
    }
    const active = loadSession();
    if (!active) {
      return null;
    }
    return active.access_token ? active : await reattachSecretOrThrow(active);
  }

  /** Forgets the account a dead session belonged to, never an unrelated one. */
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
      const response = await this.sendRequest(path, init);
      if (response.status === 429) {
        noteLimited(cls, retryAfterMsOf(response.headers));
      } else {
        noteServed();
      }
      return response;
    } finally {
      releaseSlot();
    }
  }

  /** Sends a request once the budget grants a slot. */
  private async sendRequest(
    path: string,
    init: {
      method?: string;
      headers?: Record<string, string>;
      body?: string;
    } = {},
  ): Promise<RawResponse> {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      // Ask new-api to answer in Chinese (fallback chain: user setting -> context -> header -> default)
      'Accept-Language': 'zh-CN',
      ...(init.headers ?? {}),
    };
    // A request sent right before the host slept can come back after wake in
    // a half-open state; abort it so the watchdog can refresh instead of
    // waiting forever on a stale promise.
    const controller = new AbortController();
    const abortFromClient = () => controller.abort();
    if (this.abortController.signal.aborted) {
      abortFromClient();
    } else {
      this.abortController.signal.addEventListener('abort', abortFromClient, { once: true });
    }
    const timeoutId = window.setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      if (this.abortController.signal.aborted) {
        throw abortErrorFrom(this.abortController.signal);
      }
      let response: Response;
      try {
        response = await tauriFetch(this.endpoint(path), {
          method: init.method ?? 'GET',
          headers,
          body: init.body,
          signal: controller.signal,
        });
      } catch (fetchError) {
        if (this.abortController.signal.aborted) {
          throw abortErrorFrom(this.abortController.signal);
        }
        if (controller.signal.aborted) {
          throw new Error('请求超时，请检查网络');
        }
        throw fetchError;
      }

      const responseHeaders = collectHeaders(response.headers);
      let data: ApiEnvelope<unknown> = { success: response.ok };
      try {
        data = (await response.json()) as ApiEnvelope<unknown>;
      } catch {
        if (this.abortController.signal.aborted) {
          throw abortErrorFrom(this.abortController.signal);
        }
        if (controller.signal.aborted) {
          throw new Error('请求超时，请检查网络');
        }
        data = { success: response.ok };
      }
      return {
        ok: response.ok,
        status: response.status,
        data,
        headers: responseHeaders,
      };
    } finally {
      window.clearTimeout(timeoutId);
      this.abortController.signal.removeEventListener('abort', abortFromClient);
    }
  }

  /**
   * 发送一个请求。429 由调用方决定是否重发：预刷新与 401 重试必须再发一次，
   * 看板的常规读请求则直接把限流状态抛出去，让上层用缓存数据兜底。
   */
  private async fetchThrough(
    path: string,
    init: Parameters<NewApiClient['sendRequest']>[1],
  ): Promise<RawResponse> {
    return this.rawRequest(path, init);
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
        throw new Error(response.data.message || `Request failed (${response.status})`);
      }
      return response.data.data as T;
    }
    const session = await this.scopedSession();
    if (!session?.access_token) {
      // Sending it anyway would only earn new-api's "未登录且未提供 access token"
      // reply, which used to surface as a raw red banner on the dashboard.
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
        // Rate limits and transport failures say nothing about the stored
        // session. Only an explicit expiry may remove it.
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

    let response = await this.fetchThrough(path, { ...sendInit, headers });
    if (response.status === 429) {
      throw new RateLimitError(retryAfterMsOf(response.headers));
    }
    if (isAuthFailure(response)) {
      let refreshed: StoredSession | null = null;
      try {
        refreshed = current?.refresh_token ? await this.tryRefresh(current) : null;
      } catch (refreshError) {
        // Rate-limited or unreachable refresh: the session is still alive.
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
        // Retry with the token the refresh just produced: re-reading the store
        // could miss it and send the request unauthenticated.
        current = refreshed;
        headers.Authorization = `Bearer ${refreshed.access_token}`;
        response = await this.fetchThrough(path, { ...sendInit, headers });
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
      throw new Error(response.data.message || `Request failed (${response.status})`);
    }
    return response.data.data as T;
  }

  private tryRefresh(session: StoredSession): Promise<StoredSession> {
    // new-api rotates the refresh cookie on every use, so parallel 401s must
    // not each redeem the same token; the losers would look like a dead session.
    return refreshAccountSession(accountIdOf(session), session, () => this.refresh(session));
  }

  getStatus(): Promise<NewApiStatus> {
    // Public endpoint: the login screen uses it before any session exists.
    return this.request<NewApiStatus>('/api/status', { auth: false });
  }

  /** GET /api/user/login/encryption-key; enabled is false when the site does not encrypt passwords. */
  async getEncryptionKey(): Promise<EncryptionKeyInfo> {
    const response = await this.rawRequest('/api/user/login/encryption-key');
    if (response.status === 429) {
      throw new RateLimitError(retryAfterMsOf(response.headers));
    }
    if (!response.data.success) {
      throw new Error(response.data.message || 'Failed to load the login encryption key');
    }
    return (response.data.data ?? { enabled: false }) as EncryptionKeyInfo;
  }

  async passwordLogin(username: string, password: string): Promise<LoginResult> {
    const status = await this.getStatus();
    if (!status.password_login_enabled) {
      throw new Error('This relay site does not allow username/password login');
    }
    if (status.turnstile_check) {
      throw new Error(
        'This relay site requires Cloudflare Turnstile, which third-party clients cannot complete',
      );
    }

    const body: Record<string, string> = { username };
    if (status.password_login_encryption_enabled) {
      const key = await this.getEncryptionKey();
      if (!key.enabled || !key.kid || !key.public_key) {
        throw new Error('Password encryption is on but the public key could not be loaded');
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
      throw new Error(login.data.message || 'Login failed');
    }

    const data = login.data.data as (LoginResult & Partial<LoginChallenge>) | undefined;
    if (!data || typeof data !== 'object') {
      throw new Error('Unexpected login response, please try again later');
    }
    if (data.require_verification) {
      const twoFa = (data.methods ?? []).find(
        (method) => method.method === '2fa' && method.available,
      );
      if (!twoFa) {
        throw new Error(
          'This account uses a login verification method the app does not support yet; ' +
            'complete it on the website first',
        );
      }
      const challenge: LoginChallenge = {
        require_verification: true,
        flow_token: data.flow_token ?? '',
        expires_at: data.expires_at ?? 0,
        methods: data.methods ?? [],
      };
      throw new LoginVerificationRequiredError(
        'This account has 2FA enabled; enter the verification code to continue',
        challenge,
      );
    }
    if (!data.access_token) {
      throw new Error('Login response is missing an access token, please try again later');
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

  /** Completes the new-api login verification flow with a 2FA code. */
  async verifyLogin(flowToken: string, code: string): Promise<LoginResult> {
    const response = await this.rawRequest('/api/user/login/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      // new-api reads `method` from the body and falls back to 2FA; say it outright.
      body: JSON.stringify({ flow_token: flowToken, code: code.trim(), method: '2fa' }),
    });
    if (response.status === 429) {
      throw new RateLimitError(retryAfterMsOf(response.headers));
    }
    if (!response.data.success) {
      throw new Error(response.data.message || 'Login verification failed');
    }

    const data = response.data.data as LoginResult | undefined;
    if (!data?.access_token) {
      throw new Error('Login verification response is missing an access token, please try again later');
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

  /** Redeems the refresh cookie and returns the session it produced. */
  async refresh(session: StoredSession): Promise<StoredSession> {
    if (!session?.refresh_token) {
      throw new SessionExpiredError('Missing refresh token, please sign in again');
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
      // The session is fine; the client just hit the critical-route budget.
      throw new RateLimitError(retryAfterMsOf(response.headers));
    }
    if (response.status === 408 || response.status >= 500) {
      throw new SessionNetworkError(response.data?.message || undefined);
    }
    if (!response.ok) {
      if (isRefreshAuthFailure(response)) {
        throw new SessionExpiredError(response.data?.message || 'Refresh failed');
      }
      throw new SessionNetworkError(response.data?.message || undefined);
    }
    if (!response.data || typeof response.data.success !== 'boolean') {
      throw new SessionNetworkError('Malformed refresh response');
    }
    if (!response.data.success) {
      if (isRefreshAuthFailure(response)) {
        throw new SessionExpiredError(response.data.message || 'Refresh failed');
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
      throw new SessionNetworkError('Refresh response is missing an access token');
    }
    if (
      typeof data.access_expires_at !== 'number' ||
      !Number.isFinite(data.access_expires_at) ||
      data.access_expires_at <= 0
    ) {
      throw new SessionNetworkError('Refresh response has an invalid access expiry');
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
      throw new SessionExpiredError('The account was removed while refreshing');
    }
    return stored;
  }

  /** Tells the server to revoke the session, then clears the local one. */
  async logout(): Promise<void> {
    let session: StoredSession | null;
    try {
      session = await this.scopedSession();
    } catch (error) {
      if (!(error instanceof SessionExpiredError)) {
        throw error;
      }
      const active = this.accountId ? loadSessionById(this.accountId) : loadSession();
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
        // Clear the local session even when the server is unreachable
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

  /** Pages through every token (the server caps a page at 100 items). */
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

  getNotice(): Promise<string> {
    return this.request<string>('/api/notice');
  }

  getGroups(): Promise<Record<string, GroupInfo>> {
    return this.request<Record<string, GroupInfo>>('/api/user/self/groups');
  }

  getUserModels(): Promise<string[]> {
    return this.request<string[]>('/api/user/models');
  }

  getQuotaDates(startTimestamp: number, endTimestamp: number): Promise<QuotaDateItem[]> {
    return this.request<QuotaDateItem[]>(
      `/api/data/self?start_timestamp=${startTimestamp}&end_timestamp=${endTimestamp}`,
    );
  }

  getUsageLogs(page = 1, pageSize = 30): Promise<PageResult<LogItem>> {
    return this.request<PageResult<LogItem>>(
      `/api/log/self?p=${page}&page_size=${pageSize}`,
    );
  }

  getTopUpInfo(): Promise<TopUpInfo> {
    return this.request<TopUpInfo>('/api/user/topup/info');
  }

  /** 兑换充值码，成功时返回入账额度（quota 单位）。 */
  redeemTopUpKey(key: string): Promise<number> {
    return this.request<number>('/api/user/topup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key }),
    });
  }

  getTopUpHistory(page = 1, pageSize = 20): Promise<PageResult<TopUpItem>> {
    return this.request<PageResult<TopUpItem>>(
      `/api/user/topup/self?p=${page}&page_size=${pageSize}`,
    );
  }

  getCheckinStatus(): Promise<CheckinStatus> {
    return this.request<CheckinStatus>('/api/user/checkin');
  }

  doCheckin(): Promise<CheckinResult> {
    return this.request<CheckinResult>('/api/user/checkin', { method: 'POST' });
  }

  getAffCode(): Promise<string> {
    return this.request<string>('/api/user/aff');
  }

  getSubscriptionPlans(): Promise<SubscriptionPlan[]> {
    return this.request<SubscriptionPlan[]>('/api/subscription/plans');
  }

  getSubscriptionSelf(): Promise<SubscriptionSelf> {
    return this.request<SubscriptionSelf>('/api/subscription/self');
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
}
