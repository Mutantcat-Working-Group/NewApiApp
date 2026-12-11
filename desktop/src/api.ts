import { fetch as tauriFetch } from '@tauri-apps/plugin-http';
import { emit } from '@tauri-apps/api/event';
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
const ACCOUNT_STORE_LOCK_NAME = 'newapi-account-store';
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
      const latest = loadSessionById(accountId);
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

function notifyAccountsChanged(): void {
  try {
    if (typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window) {
      void emit('accounts-changed', null);
    }
  } catch {
    // Non-Tauri contexts have no other windows to notify.
  }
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
      // A canonical key cannot represent two different logins. Leave the
      // entire store untouched so no session is partially overwritten.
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

function readAccountStore(): AccountStore {
  const raw = localStorage.getItem(ACCOUNTS_KEY);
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

  const legacyRaw = localStorage.getItem(LEGACY_SESSION_KEY);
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

function writeAccountStore(store: AccountStore): void {
  localStorage.setItem(ACCOUNTS_KEY, JSON.stringify(store));
  notifyAccountsChanged();
}

/**
 * Migration persistence is best-effort and always uses the same cross-window
 * lock as runtime mutations. The raw snapshot check prevents a queued migration
 * from replacing a newer account store; without Web Locks only the in-memory
 * migration survives.
 */
function scheduleAccountStoreMigration(migration: AccountStoreMigration): void {
  if (typeof navigator === 'undefined' || !navigator.locks?.request) {
    return;
  }
  try {
    const pending = navigator.locks.request(ACCOUNT_STORE_LOCK_NAME, async () => {
      try {
        if (migration.kind === 'accounts') {
          if (localStorage.getItem(ACCOUNTS_KEY) !== migration.snapshot) {
            return;
          }
          localStorage.setItem(ACCOUNTS_KEY, JSON.stringify(migration.store));
          return;
        }
        if (
          localStorage.getItem(ACCOUNTS_KEY) !== migration.accountSnapshot ||
          localStorage.getItem(LEGACY_SESSION_KEY) !== migration.legacySnapshot
        ) {
          return;
        }
        localStorage.setItem(ACCOUNTS_KEY, JSON.stringify(migration.store));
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
async function withAccountStoreLock<T>(mutation: () => T): Promise<T> {
  if (typeof navigator === 'undefined' || !navigator.locks?.request) {
    throw new SessionNetworkError(
      'This WebView cannot safely coordinate account-store mutations because Web Locks is unavailable',
    );
  }
  let callbackEntered = false;
  try {
    return await navigator.locks.request(ACCOUNT_STORE_LOCK_NAME, async () => {
      callbackEntered = true;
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

export function listAccounts(): StoredSession[] {
  return Object.values(readAccountStore().accounts);
}

export function loadSession(): StoredSession | null {
  const store = readAccountStore();
  return store.activeAccountId ? (store.accounts[store.activeAccountId] ?? null) : null;
}

export function loadSessionById(accountId: string): StoredSession | null {
  const store = readAccountStore();
  const key = findAccountKey(store, accountId);
  return key ? store.accounts[key] : null;
}

/**
 * Upserts a session without changing which account is active (background refresh).
 * When `expected` is provided, the read/compare/write is an auth-state CAS: a
 * missing account returns null and concurrently changed credentials are returned
 * unchanged. Profile-only changes are merged into the refreshed session.
 */
export async function storeSession(
  session: StoredSession,
  expected?: StoredSession,
): Promise<StoredSession | null> {
  return withAccountStoreLock(() => {
    const store = readAccountStore();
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
    // The account id prefers the user id, so a refresh can land the same login
    // under a different key. Follow it, otherwise the active account keeps
    // pointing at the stale entry and the dashboard stops finding its token.
    const activeEntry = store.activeAccountId ? store.accounts[store.activeAccountId] : null;
    const needsMigration = Boolean(
      activeEntry && store.activeAccountId !== id && isSameAccount(activeEntry, nextSession),
    );
    // The dashboard's own success path writes the fresh user back. Broadcasting
    // that write makes the window reload the very request that produced it,
    // forever, and the site answers the loop with 429s. Nothing changed here,
    // so skip the store, the event, and the reload it causes.
    if (existing && sessionsEqual(existing, nextSession) && !needsMigration) {
      return existing;
    }
    store.accounts[id] = nextSession;
    const activeId = store.activeAccountId;
    if (activeId && activeId !== id) {
      const active = store.accounts[activeId];
      if (active && isSameAccount(active, nextSession)) {
        delete store.accounts[activeId];
        store.activeAccountId = id;
      }
    }
    writeAccountStore(store);
    return nextSession;
  });
}

export async function saveSession(session: StoredSession | null): Promise<void> {
  return withAccountStoreLock(() => {
    const store = readAccountStore();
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
    writeAccountStore(store);
  });
}

export async function setActiveAccount(accountId: string): Promise<StoredSession | null> {
  return withAccountStoreLock(() => {
    const store = readAccountStore();
    const key = findAccountKey(store, accountId);
    if (!key) {
      return null;
    }
    if (store.activeAccountId !== key) {
      store.activeAccountId = key;
      writeAccountStore(store);
    }
    return store.accounts[key];
  });
}

export async function removeAccount(accountId: string, expected?: StoredSession): Promise<void> {
  return withAccountStoreLock(() => {
    const store = readAccountStore();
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
    writeAccountStore(store);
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

  private scopedSession(): StoredSession | null {
    if (!this.accountId) {
      return loadSession();
    }
    const direct = loadSessionById(this.accountId);
    if (direct?.access_token) {
      return direct;
    }
    // The stored key may no longer hash to the id this client was built with
    // (an older build, or a refresh that rewrote the account). Fall back to the
    // active session for the same site instead of sending no credentials.
    const active = loadSession();
    if (active?.access_token && normalizeBaseUrl(active.baseUrl) === this.baseUrl) {
      return active;
    }
    return direct;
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
    await acquireSlotWithAbort(cls === 'critical', this.abortController.signal);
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
    const session = this.scopedSession();
    if (init.auth !== false && !session?.access_token) {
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
      access_expires_at: data.access_expires_at,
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
      access_expires_at: data.access_expires_at,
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
      access_expires_at: data.access_expires_at,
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
    const session = this.scopedSession();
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
    if (this.accountId) {
      await removeAccount(this.accountId, session);
    } else {
      await removeAccount(accountIdOf(session), session);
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
