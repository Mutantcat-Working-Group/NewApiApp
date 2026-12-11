# Session Reliability and Secure Storage Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Fix cross-site account identity, refresh races, timeout handling, insecure randomness, and plaintext token storage on both desktop and mobile.

**Architecture:** Keep the existing two-app structure. Add small platform adapters for system secure storage, a module-level per-account refresh coordinator, explicit transport/auth error classification, and request cancellation. Migrate legacy token records only after secure persistence succeeds.

**Tech Stack:** TypeScript, React, React Native, Tauri 2, Rust `keyring` 4, `react-native-keychain`, `react-native-get-random-values`, Vitest, Jest.

---

## File Structure

- Modify: `desktop/src/api.ts` — account identity, refresh coordination, error classification, migration.
- Create: `desktop/src/secure-store.ts` — Tauri secure storage adapter.
- Create: `desktop/src/session-errors.ts` — shared error classes.
- Create: `desktop/src/__tests__/session.test.ts` — desktop session tests.
- Modify: `desktop/src-tauri/Cargo.toml` — add `keyring`.
- Modify: `desktop/src-tauri/src/lib.rs` — secure storage commands.
- Modify: `mobile/src/api.ts` — account identity, refresh coordination, timeout, serialized account store, migration.
- Create: `mobile/src/secure-store.ts` — Keychain adapter.
- Create: `mobile/src/session-errors.ts` — shared error classes.
- Create: `mobile/src/__tests__/session.test.ts` — mobile session tests.
- Modify: `mobile/index.js` — install CSPRNG polyfill before app registration.
- Modify: `mobile/src/crypto/login-crypto.ts` — remove insecure random fallback.
- Modify: `mobile/src/crypto/login-crypto.test.ts` — cover missing CSPRNG.
- Modify: `desktop/package.json` — add Vitest scripts/dependency.
- Create: `desktop/vitest.config.ts` — desktop test configuration.
- Modify: `mobile/package.json` — add secure storage and random polyfill dependencies.

### Task 0: Add the desktop test harness

**Files:**
- Modify: `desktop/package.json`
- Create: `desktop/vitest.config.ts`

- [ ] **Step 1: Install Vitest**

```bash
cd desktop && npm install -D vitest
```

- [ ] **Step 2: Add scripts and config**

```json
{
  "scripts": {
    "test": "vitest run",
    "test:watch": "vitest"
  }
}
```

```ts
// desktop/vitest.config.ts
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts', 'src/**/*.test.tsx'],
    restoreMocks: true,
  },
});
```

- [ ] **Step 3: Verify harness**

```bash
cd desktop && npm test -- --passWithNoTests
```

Expected: PASS.

- [ ] **Step 4: Commit**

```bash
git add desktop/package.json desktop/package-lock.json desktop/vitest.config.ts
git commit -m "test: add desktop Vitest harness"
```

### Task 1: Add cross-site-safe account identity

**Files:**
- Modify: `desktop/src/api.ts`
- Modify: `mobile/src/api.ts`
- Test: `desktop/src/__tests__/session.test.ts`
- Test: `mobile/src/__tests__/session.test.ts`

- [ ] **Step 1: Write failing desktop test**

```ts
import { describe, expect, it } from 'vitest';
import { accountIdOf, isSameAccount } from '../api';

const session = (baseUrl: string, id: number, username: string) => ({
  baseUrl,
  access_token: 'token',
  access_expires_at: 1,
  user: { id, username } as any,
});

describe('account identity', () => {
  it('does not merge the same user id from different sites', () => {
    expect(isSameAccount(session('https://a.example', 1, 'alice'), session('https://b.example', 1, 'alice'))).toBe(false);
  });

  it('normalizes trailing slashes before comparing sites', () => {
    expect(accountIdOf(session('https://a.example///', 1, 'alice'))).toBe('https://a.example|1');
  });
});
```

- [ ] **Step 2: Write failing mobile test**

```ts
import { accountIdOf, isSameAccount } from '../api';

const session = (baseUrl: string, id: number, username: string) => ({
  baseUrl,
  access_token: 'token',
  access_expires_at: 1,
  user: { id, username } as any,
});

test('account identity includes the site', () => {
  expect(isSameAccount(session('https://a.example', 1, 'alice'), session('https://b.example', 1, 'alice'))).toBe(false);
  expect(accountIdOf(session('https://a.example///', 1, 'alice'))).toBe('https://a.example|1');
});
```

- [ ] **Step 3: Run tests and verify failure**

Run:

```bash
cd desktop && npx vitest run src/__tests__/session.test.ts
cd ../mobile && npm test -- --runInBand src/__tests__/session.test.ts
```

Expected: FAIL because `isSameAccount` currently compares only `user.id`.

- [ ] **Step 4: Implement identity helper in both API files**

```ts
export function accountIdOf(session: StoredSession): string {
  const site = normalizeBaseUrl(session.baseUrl);
  const identity = session.user?.id ?? session.user?.username ?? '';
  return `${site}|${identity}`;
}

export function isSameAccount(a: StoredSession, b: StoredSession): boolean {
  return accountIdOf(a) === accountIdOf(b);
}
```

In both `readAccountStore` implementations, rekey legacy records once after parsing:

```ts
function migrateAccountKeys(store: AccountStore): { store: AccountStore; changed: boolean } {
  const oldAccounts = store.accounts;
  const accounts: AccountStore['accounts'] = {};
  for (const session of Object.values(oldAccounts)) {
    accounts[accountIdOf(session)] = session;
  }
  const oldActive = store.activeAccountId ? oldAccounts[store.activeAccountId] : undefined;
  const activeAccountId = oldActive ? accountIdOf(oldActive) : null;
  const changed =
    Object.keys(oldAccounts).length !== Object.keys(accounts).length ||
    Object.keys(oldAccounts).some((key) => !accounts[key]) ||
    store.activeAccountId !== activeAccountId;
  return { store: { ...store, accounts, activeAccountId }, changed };
}
```

Persist the returned store only when `changed` is true. The active account is remapped from the old entry before replacing the accounts map.

- [ ] **Step 5: Run tests and verify pass**

Run the same commands from Step 3.

Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add desktop/src/api.ts mobile/src/api.ts desktop/src/__tests__/session.test.ts mobile/src/__tests__/session.test.ts
git commit -m "fix: scope account identity by relay site"
```

### Task 2: Add explicit session error types and refresh single-flight

**Files:**
- Create: `desktop/src/session-errors.ts`
- Create: `mobile/src/session-errors.ts`
- Modify: `desktop/src/api.ts`
- Modify: `mobile/src/api.ts`
- Test: `desktop/src/__tests__/session.test.ts`
- Test: `mobile/src/__tests__/session.test.ts`

- [ ] **Step 1: Create error modules**

```ts
// desktop/src/session-errors.ts and mobile/src/session-errors.ts
export class SessionExpiredError extends Error {
  constructor(message = '登录状态已失效，请重新登录') {
    super(message);
    this.name = 'SessionExpiredError';
  }
}

export class SessionNetworkError extends Error {
  constructor(message = '网络请求失败，请稍后重试') {
    super(message);
    this.name = 'SessionNetworkError';
  }
}
```

- [ ] **Step 2: Add failing refresh coordination tests**

```ts
// desktop/src/__tests__/session.test.ts
import { refreshAccountSecret, __resetRefreshCoordinatorForTests } from '../api';

it('shares one refresh promise for the same account', async () => {
  __resetRefreshCoordinatorForTests();
  let calls = 0;
  const refresh = async () => {
    calls += 1;
    await new Promise((resolve) => setTimeout(resolve, 5));
    return 'new-token';
  };
  const [a, b] = await Promise.all([
    refreshAccountSecret('https://a.example|1', refresh),
    refreshAccountSecret('https://a.example|1', refresh),
  ]);
  expect(a).toBe('new-token');
  expect(b).toBe('new-token');
  expect(calls).toBe(1);
});
```

```ts
// mobile/src/__tests__/session.test.ts
import { refreshAccountSecret, __resetRefreshCoordinatorForTests } from '../api';

test('shares one refresh promise for the same account', async () => {
  __resetRefreshCoordinatorForTests();
  let calls = 0;
  const refresh = async () => {
    calls += 1;
    await Promise.resolve();
    return 'new-token';
  };
  const [a, b] = await Promise.all([
    refreshAccountSecret('https://a.example|1', refresh),
    refreshAccountSecret('https://a.example|1', refresh),
  ]);
  expect([a, b]).toEqual(['new-token', 'new-token']);
  expect(calls).toBe(1);
});
```

- [ ] **Step 3: Run tests and verify failure**

Run the Task 1 test commands.

Expected: FAIL because `refreshAccountSecret` does not exist.

- [ ] **Step 4: Implement coordinator in both API files**

```ts
const refreshFlights = new Map<string, Promise<string>>();

export function refreshAccountSecret(
  accountId: string,
  refresh: () => Promise<string>,
): Promise<string> {
  const existing = refreshFlights.get(accountId);
  if (existing) return existing;
  const flight = refresh().finally(() => {
    if (refreshFlights.get(accountId) === flight) refreshFlights.delete(accountId);
  });
  refreshFlights.set(accountId, flight);
  return flight;
}

export function __resetRefreshCoordinatorForTests(): void {
  refreshFlights.clear();
}
```

- [ ] **Step 5: Classify refresh failures**

Replace the broad catch in `tryRefresh` with logic equivalent to:

```ts
try {
  const response = await this.rawRequest('/api/user/auth/refresh', {
    method: 'POST',
    credentials: 'include',
  });
  if (!response.ok) {
    if (response.status >= 500) throw new SessionNetworkError();
    throw new SessionExpiredError(response.data.message);
  }
  if (!response.data.success) {
    if (isAuthFailure(response)) throw new SessionExpiredError(response.data.message);
    throw new SessionNetworkError(response.data.message);
  }
  return response.data.data as LoginResult;
} catch (error) {
  if (error instanceof SessionExpiredError) throw error;
  if (error instanceof RateLimitError) throw error;
  throw new SessionNetworkError(error instanceof Error ? error.message : String(error));
}
```

Only `SessionExpiredError` may call `dropSession`. `SessionNetworkError` must propagate to the UI while preserving the account.

- [ ] **Step 6: Run tests and verify pass**

Run the Task 1 test commands.

Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add desktop/src/session-errors.ts mobile/src/session-errors.ts desktop/src/api.ts mobile/src/api.ts desktop/src/__tests__/session.test.ts mobile/src/__tests__/session.test.ts
git commit -m "fix: coordinate token refresh and preserve sessions on network errors"
```

### Task 3: Add timeout, cancellation, and desktop request tickets

**Files:**
- Modify: `desktop/src/api.ts`
- Modify: `desktop/src/App.tsx`
- Modify: `desktop/src/components/FloatingBalance.tsx`
- Modify: `mobile/src/api.ts`
- Modify: `mobile/App.tsx`
- Test: `desktop/src/__tests__/session.test.ts`
- Test: `mobile/src/__tests__/session.test.ts`

- [ ] **Step 1: Add failing timeout tests**

```ts
// mobile/src/__tests__/session.test.ts
import { fetchWithTimeout } from '../api';

test('fetchWithTimeout aborts a stalled request', async () => {
  global.fetch = jest.fn((_url, init) => new Promise((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
  })) as any;
  await expect(fetchWithTimeout('https://example.com', {}, 5)).rejects.toThrow();
});
```

```ts
// desktop/src/__tests__/session.test.ts
import { fetchWithTimeout } from '../api';

it('fetchWithTimeout aborts a stalled request', async () => {
  vi.stubGlobal('fetch', vi.fn((_url, init) => new Promise((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
  })));
  await expect(fetchWithTimeout('https://example.com', {}, 5)).rejects.toThrow();
});
```

- [ ] **Step 2: Run tests and verify failure**

Run the Task 1 test commands.

Expected: FAIL because `fetchWithTimeout` does not exist.

- [ ] **Step 3: Implement timeout helper in both API files**

```ts
export async function fetchWithTimeout(
  input: string,
  init: RequestInit = {},
  timeoutMs = 20_000,
  signal?: AbortSignal,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const abort = () => controller.abort();
  signal?.addEventListener('abort', abort, { once: true });
  try {
    return await fetch(input, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}
```

Use this helper in `rawRequest`. Always call `releaseSlot()` in `finally`.

- [ ] **Step 4: Add desktop request ticket**

In `MainApp`, add:

```ts
const requestTicketRef = useRef(0);
```

At the start of `loadDashboard`:

```ts
const ticket = ++requestTicketRef.current;
```

Before every state write after an `await`, guard with:

```ts
if (ticket !== requestTicketRef.current) return;
```

In `handleSwitchAccount`, increment `requestTicketRef.current` before resetting state.

Apply the same pattern to `FloatingBalance` with a local `requestTicketRef`.

- [ ] **Step 5: Serialize mobile account metadata writes**

Add to `mobile/src/api.ts`:

```ts
let accountWriteChain: Promise<void> = Promise.resolve();

function serializeAccountWrite<T>(write: () => Promise<T>): Promise<T> {
  const result = accountWriteChain.then(write, write);
  accountWriteChain = result.then(() => undefined, () => undefined);
  return result;
}
```

Wrap `saveSession`, `storeSession`, `removeAccount`, and `setActiveAccount` bodies with `serializeAccountWrite`.

- [ ] **Step 6: Run tests and verify pass**

Run the Task 1 test commands.

Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add desktop/src/api.ts desktop/src/App.tsx desktop/src/components/FloatingBalance.tsx mobile/src/api.ts mobile/App.tsx desktop/src/__tests__/session.test.ts mobile/src/__tests__/session.test.ts
git commit -m "fix: cancel stale requests and enforce mobile timeouts"
```

### Task 4: Require a CSPRNG on mobile

**Files:**
- Modify: `mobile/index.js`
- Modify: `mobile/src/crypto/login-crypto.ts`
- Modify: `mobile/src/crypto/login-crypto.test.ts`
- Modify: `mobile/package.json`

- [ ] **Step 1: Install dependencies**

```bash
cd mobile
npm install react-native-get-random-values@^2.1.0
```

- [ ] **Step 2: Write failing test**

```ts
// mobile/src/crypto/login-crypto.test.ts
it('refuses to encrypt when no CSPRNG is available', () => {
  const key = createTestKey();
  const original = globalThis.crypto;
  Object.defineProperty(globalThis, 'crypto', { value: undefined, configurable: true });
  try {
    expect(() => encryptLoginPassword('password', key)).toThrow(/secure random/i);
  } finally {
    Object.defineProperty(globalThis, 'crypto', { value: original, configurable: true });
  }
});
```

- [ ] **Step 3: Run test and verify failure**

```bash
cd mobile && npm test -- --runInBand src/crypto/login-crypto.test.ts
```

Expected: FAIL because the current fallback uses `Math.random`.

- [ ] **Step 4: Install polyfill at entry point**

```js
// mobile/index.js
import 'react-native-get-random-values';
import { AppRegistry } from 'react-native';
import App from './App';
import { name as appName } from './app.json';

AppRegistry.registerComponent(appName, () => App);
```

- [ ] **Step 5: Remove insecure fallback**

Replace `randomBytes` with:

```ts
function randomBytes(length: number): Uint8Array {
  const cryptoApi = (globalThis as { crypto?: Crypto }).crypto;
  if (!cryptoApi?.getRandomValues) {
    throw new Error('Secure random source is unavailable');
  }
  const bytes = new Uint8Array(length);
  cryptoApi.getRandomValues(bytes);
  return bytes;
}
```

- [ ] **Step 6: Run test and verify pass**

```bash
cd mobile && npm test -- --runInBand src/crypto/login-crypto.test.ts
```

Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add mobile/index.js mobile/src/crypto/login-crypto.ts mobile/src/crypto/login-crypto.test.ts mobile/package.json mobile/package-lock.json
git commit -m "fix: require cryptographic randomness on mobile"
```

### Task 5: Add desktop system keyring commands

**Files:**
- Modify: `desktop/src-tauri/Cargo.toml`
- Modify: `desktop/src-tauri/src/lib.rs`
- Create: `desktop/src/secure-store.ts`
- Test: `desktop/src-tauri/src/lib.rs`

- [ ] **Step 1: Add Rust dependency**

```toml
[dependencies]
keyring = "4.2"
```

- [ ] **Step 2: Add failing key-validation test**

```rust
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn secret_key_must_not_be_empty() {
        assert!(validate_secret_key("https://a.example|1").is_ok());
        assert!(validate_secret_key("   ").is_err());
    }
}
```

- [ ] **Step 3: Implement key validation and commands**

```rust
use keyring::Entry;

const KEYRING_SERVICE: &str = "org.mutantcat.newapi.desktop";

fn validate_secret_key(key: &str) -> Result<(), String> {
    if key.trim().is_empty() {
        Err("secret key must not be empty".to_string())
    } else {
        Ok(())
    }
}

fn secret_entry(key: &str) -> Result<Entry, String> {
    validate_secret_key(key)?;
    Entry::new(KEYRING_SERVICE, key).map_err(|error| error.to_string())
}
```

Continue the same step with the command functions:

```rust
#[tauri::command]
fn secure_get(key: String) -> Result<Option<String>, String> {
    match secret_entry(&key)?.get_password() {
        Ok(value) => Ok(Some(value)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(error) => Err(error.to_string()),
    }
}

#[tauri::command]
fn secure_set(key: String, value: String) -> Result<(), String> {
    secret_entry(&key)?.set_password(&value).map_err(|error| error.to_string())
}

#[tauri::command]
fn secure_delete(key: String) -> Result<(), String> {
    match secret_entry(&key)?.delete_credential() {
        Ok(()) => Ok(()),
        Err(keyring::Error::NoEntry) => Ok(()),
        Err(error) => Err(error.to_string()),
    }
}
```

Register commands:

```rust
.invoke_handler(tauri::generate_handler![
    greet,
    secure_get,
    secure_set,
    secure_delete
])
```

- [ ] **Step 4: Create TypeScript adapter**

```ts
// desktop/src/secure-store.ts
import { invoke } from '@tauri-apps/api/core';

export async function readSecret(key: string): Promise<string | null> {
  return invoke<string | null>('secure_get', { key });
}

export async function writeSecret(key: string, value: string): Promise<void> {
  await invoke('secure_set', { key, value });
}

export async function deleteSecret(key: string): Promise<void> {
  await invoke('secure_delete', { key });
}
```

- [ ] **Step 5: Run Rust tests and TypeScript build**

```bash
cd desktop/src-tauri && cargo test --locked
cd ../.. && npm run build
```

Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add desktop/src-tauri/Cargo.toml desktop/src-tauri/Cargo.lock desktop/src-tauri/src/lib.rs desktop/src/secure-store.ts
git commit -m "feat: add desktop keyring storage commands"
```

### Task 6: Migrate desktop and mobile tokens to secure storage

**Files:**
- Modify: `desktop/src/api.ts`
- Modify: `mobile/src/api.ts`
- Create: `mobile/src/secure-store.ts`
- Test: `desktop/src/__tests__/session.test.ts`
- Test: `mobile/src/__tests__/session.test.ts`

- [ ] **Step 1: Install mobile dependency**

```bash
cd mobile && npm install react-native-keychain@^11.0.0
```

- [ ] **Step 2: Create mobile adapter**

```ts
// mobile/src/secure-store.ts
import * as Keychain from 'react-native-keychain';

const SERVICE = 'org.mutantcat.newapiapp.session';

export async function readSecret(key: string): Promise<string | null> {
  const result = await Keychain.getGenericPassword({ service: SERVICE, username: key });
  return result ? result.password : null;
}

export async function writeSecret(key: string, value: string): Promise<void> {
  await Keychain.setGenericPassword(key, value, { service: SERVICE });
}

export async function deleteSecret(key: string): Promise<void> {
  await Keychain.resetGenericPassword({ service: SERVICE, username: key });
}
```

- [ ] **Step 3: Write failing migration tests**

```ts
// mobile/src/__tests__/session.test.ts
jest.mock('../secure-store', () => ({
  readSecret: jest.fn(),
  writeSecret: jest.fn(),
  deleteSecret: jest.fn(),
}));

jest.mock('@react-native-async-storage/async-storage', () => {
  const values = new Map<string, string>();
  return {
    __esModule: true,
    default: {
      getItem: jest.fn(async (key: string) => values.get(key) ?? null),
      setItem: jest.fn(async (key: string, value: string) => { values.set(key, value); }),
      removeItem: jest.fn(async (key: string) => { values.delete(key); }),
      clear: jest.fn(async () => { values.clear(); }),
    },
  };
});

import AsyncStorage from '@react-native-async-storage/async-storage';
import { writeSecret } from '../secure-store';
import { loadSession } from '../api';

it('migrates v2 tokens to secure storage and writes token-free v3 metadata', async () => {
  await AsyncStorage.clear();
  const oldId = 'https://a.example|alice';
  const id = 'https://a.example|1';
  await AsyncStorage.setItem('newapi.accounts.v2', JSON.stringify({
    version: 2,
    activeAccountId: oldId,
    accounts: {
      [oldId]: {
        baseUrl: 'https://a.example',
        access_token: 'access',
        refresh_token: 'refresh',
        access_expires_at: 1,
        user: { id: 1, username: 'alice' },
      },
    },
  }));

  const session = await loadSession();
  expect(writeSecret).toHaveBeenCalledWith(id, JSON.stringify({
    access_token: 'access',
    refresh_token: 'refresh',
  }));
  const v3 = JSON.parse((await AsyncStorage.getItem('newapi.accounts.v3'))!);
  expect(v3.accounts[id].access_token).toBeUndefined();
  expect(v3.accounts[id].refresh_token).toBeUndefined();
  expect(session?.access_token).toBe('access');
});
```

```ts
// desktop/src/__tests__/session.test.ts
vi.mock('../secure-store', () => ({
  readSecret: vi.fn(),
  writeSecret: vi.fn(),
  deleteSecret: vi.fn(),
}));

import { writeSecret } from '../secure-store';
import { loadSession } from '../api';

it('migrates v2 tokens to secure storage and writes token-free v3 metadata', () => {
  const values = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
    clear: () => { values.clear(); },
  });
  const oldId = 'https://a.example|alice';
  const id = 'https://a.example|1';
  values.set('newapi.accounts.v2', JSON.stringify({
    version: 2,
    activeAccountId: oldId,
    accounts: {
      [oldId]: {
        baseUrl: 'https://a.example',
        access_token: 'access',
        refresh_token: 'refresh',
        access_expires_at: 1,
        user: { id: 1, username: 'alice' },
      },
    },
  }));

  const session = loadSession();
  expect(writeSecret).toHaveBeenCalledWith(id, JSON.stringify({
    access_token: 'access',
    refresh_token: 'refresh',
  }));
  const v3 = JSON.parse(values.get('newapi.accounts.v3')!);
  expect(v3.accounts[id].access_token).toBeUndefined();
  expect(v3.accounts[id].refresh_token).toBeUndefined();
  expect(session?.access_token).toBe('');
});
```

- [ ] **Step 4: Run tests and verify failure**

Run the Task 1 test commands.

Expected: FAIL because v3 migration does not exist.

- [ ] **Step 5: Implement v3 metadata and migration**

Define:

```ts
type AccountMetadata = Omit<StoredSession, 'access_token' | 'refresh_token'> & {
  access_expires_at: number;
  access_token?: '';
  refresh_token?: '';
};

type AccountStoreV3 = {
  version: 3;
  activeAccountId: string | null;
  accounts: Record<string, AccountMetadata>;
};
```

Migration rules:

1. Read v2 if v3 is absent.
2. For each account, write `JSON.stringify({ access_token, refresh_token })` to secure storage under `accountIdOf(account)`.
3. Only after every write succeeds, save v3 metadata without token fields.
4. If any secure write fails, keep v2 unchanged and surface a secure-storage warning.
5. Mobile `loadSession` and `loadSessionById` reattach tokens from Keychain. Desktop keeps synchronous metadata loading for UI compatibility; `NewApiClient` lazily reads the account secret through `readSecret(accountId)` whenever its in-memory token is empty.
6. `saveSession`, `storeSession`, refresh, and logout update secure storage and metadata together. Desktop metadata records use empty token strings; mobile metadata omits token fields.

- [ ] **Step 6: Run tests and verify pass**

Run the Task 1 test commands.

Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add desktop/src/api.ts mobile/src/api.ts mobile/src/secure-store.ts desktop/src/__tests__/session.test.ts mobile/src/__tests__/session.test.ts mobile/package.json mobile/package-lock.json
git commit -m "feat: migrate sessions to system secure storage"
```

### Task 7: Full session verification

- [ ] **Step 1: Run desktop checks**

```bash
cd desktop
npm run build
npm test
cd src-tauri
cargo test --locked
cargo check --locked
```

Expected: all PASS.

- [ ] **Step 2: Run mobile checks**

```bash
cd mobile
npm test -- --runInBand
npm run lint
npx tsc --noEmit
```

Expected: all PASS; lint may retain warnings but no errors.

- [ ] **Step 3: Commit any fixes**

```bash
git add -A
git commit -m "test: verify session reliability and secure storage"
```
