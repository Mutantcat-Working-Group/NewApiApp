# Mobile Management Features Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add lazy-loaded mobile tabs for keys, usage logs, and channel management, plus successful-login address history, without prefetching or exhausting new-api rate limits.

**Architecture:** Extend the existing mobile API client and types, add focused screen components, and host them in a lightweight bottom-tab shell. Each screen owns its pagination and in-flight state. All network calls continue through the existing rate limiter and cache layer.

**Tech Stack:** React Native, TypeScript, AsyncStorage, `@react-native-clipboard/clipboard`, existing `rate-limit.ts`, `cache.ts`, and `theme.ts`.

---

## File Structure

- Modify: `mobile/src/types.ts` — add log, channel, and token payload types.
- Modify: `mobile/src/api.ts` — add key/log/channel methods.
- Create: `mobile/src/address-history.ts` — successful-login URL history.
- Create: `mobile/src/channel-types.ts` — common channel type labels.
- Create: `mobile/src/components/KeysScreen.tsx` — key list and actions.
- Create: `mobile/src/components/KeyFormModal.tsx` — common key creation fields.
- Create: `mobile/src/components/UsageLogsScreen.tsx` — paginated searchable logs.
- Create: `mobile/src/components/ChannelsScreen.tsx` — channel list and actions.
- Create: `mobile/src/components/ChannelFormModal.tsx` — channel create/edit form.
- Create: `mobile/src/components/LoadMoreFooter.tsx` — shared pagination footer.
- Create: `mobile/src/components/MobileTabBar.tsx` — bottom navigation.
- Create: `mobile/src/components/MobileTabShell.tsx` — lazy screen mounting.
- Modify: `mobile/src/components/LoginForm.tsx` — address history dropdown.
- Modify: `mobile/App.tsx` — bottom-tab shell and lazy mounting.
- Modify: `mobile/package.json` — clipboard dependency.
- Test: `mobile/__tests__/management-api.test.ts`
- Test: `mobile/__tests__/address-history.test.ts`
- Test: `mobile/__tests__/mobile-tabs.test.tsx`

### Task 1: Extend mobile API types and methods

**Files:**
- Modify: `mobile/src/types.ts`
- Modify: `mobile/src/api.ts`
- Test: `mobile/__tests__/management-api.test.ts`

- [ ] **Step 1: Add types**

```ts
// mobile/src/types.ts
export type LogItem = {
  id: number;
  user_id: number;
  created_at: number;
  type: number;
  content?: string;
  username?: string;
  token_name: string;
  model_name: string;
  quota: number;
  prompt_tokens: number;
  completion_tokens: number;
  use_time: number;
  is_stream?: boolean;
  channel?: number;
  channel_name?: string;
  token_id?: number;
  group?: string;
  ip?: string;
  request_id?: string;
};

export type Channel = {
  id: number;
  type: number;
  status: number;
  name: string;
  key?: string;
  base_url?: string | null;
  models: string;
  group: string;
  weight?: number | null;
  priority?: number | null;
  balance: number;
  used_quota: number;
  response_time: number;
  test_time: number;
  created_time: number;
  model_mapping?: string | null;
  test_model?: string | null;
  auto_ban?: number | null;
  status_code_mapping?: string | null;
  tag?: string | null;
  remark?: string | null;
  setting?: string | null;
  param_override?: string | null;
  header_override?: string | null;
  settings?: string | null;
  other?: string;
  channel_info?: {
    is_multi_key?: boolean;
    multi_key_size?: number;
  };
};

export type TokenPayload = {
  name: string;
  expired_time: number;
  remain_quota: number;
  unlimited_quota: boolean;
  model_limits_enabled: boolean;
  group: string;
  cross_group_retry: boolean;
};
```

- [ ] **Step 2: Write failing API tests**

```ts
// mobile/__tests__/management-api.test.ts
import { NewApiClient } from '../src/api';

const session = {
  baseUrl: 'https://relay.example',
  access_token: 'token',
  access_expires_at: Date.now() / 1000 + 3600,
};

function mockFetchOnce(data: unknown) {
  global.fetch = jest.fn().mockResolvedValue({
    ok: true,
    status: 200,
    headers: {},
    json: async () => ({ success: true, data }),
  }) as any;
}

test('getUsageLogs sends pagination and filters', async () => {
  mockFetchOnce({ items: [], total: 0, page: 2, page_size: 20 });
  await new NewApiClient(session.baseUrl).getUsageLogs(2, 20, {
    model_name: 'gpt-4o',
    token_name: 'prod',
  });
  const url = (global.fetch as jest.Mock).mock.calls[0][0];
  expect(url).toContain('/api/log/self?');
  expect(url).toContain('p=2');
  expect(url).toContain('size=20');
  expect(url).toContain('model_name=gpt-4o');
  expect(url).toContain('token_name=prod');
});

test('channel status uses the dedicated endpoint', async () => {
  mockFetchOnce(true);
  await new NewApiClient(session.baseUrl).updateChannelStatus(7, 2);
  const [url, init] = (global.fetch as jest.Mock).mock.calls[0];
  expect(url).toBe('https://relay.example/api/channel/7/status');
  expect(init.method).toBe('POST');
  expect(JSON.parse(init.body)).toEqual({ status: 2 });
});
```

- [ ] **Step 3: Run tests and verify failure**

```bash
cd mobile && npm test -- --runInBand __tests__/management-api.test.ts
```

Expected: FAIL because methods do not exist.

- [ ] **Step 4: Implement methods**

```ts
// mobile/src/api.ts
function buildQuery(values: Record<string, string | number | undefined>): string {
  return Object.entries(values)
    .filter((entry): entry is [string, string | number] => entry[1] !== undefined && entry[1] !== '')
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`)
    .join('&');
}

export function isPermissionError(error: unknown): boolean {
  return error instanceof Error && /(403|forbidden|permission|无权|权限)/i.test(error.message);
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
  return this.request<{ key: string }>(`/api/token/${id}/key`, { method: 'POST' })
    .then((data) => data.key);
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

updateChannel(channel: Partial<Channel> & { id: number }): Promise<void> {
  return this.request<void>('/api/channel/', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(channel),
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
  const query = testModel ? `?test_model=${encodeURIComponent(testModel)}` : '';
  return this.request<unknown>(`/api/channel/test/${id}${query}`);
}

deleteChannel(id: number): Promise<void> {
  return this.request<void>(`/api/channel/${id}`, { method: 'DELETE' });
}
```

- [ ] **Step 5: Run tests and verify pass**

```bash
cd mobile && npm test -- --runInBand __tests__/management-api.test.ts
```

Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add mobile/src/types.ts mobile/src/api.ts mobile/__tests__/management-api.test.ts
git commit -m "feat: add mobile management API methods"
```

### Task 2: Add successful-login address history

**Files:**
- Create: `mobile/src/address-history.ts`
- Modify: `mobile/src/components/LoginForm.tsx`
- Test: `mobile/__tests__/address-history.test.ts`

- [ ] **Step 1: Write failing tests**

```ts
// mobile/__tests__/address-history.test.ts
import AsyncStorage from '@react-native-async-storage/async-storage';
import { addAddress, clearAddresses, listAddresses, removeAddress } from '../src/address-history';

jest.mock('@react-native-async-storage/async-storage', () => require('../__tests__/async-storage-mock'));

beforeEach(async () => {
  await AsyncStorage.clear();
});

test('stores normalized addresses, most recent first, max ten', async () => {
  await addAddress('https://a.example/');
  await addAddress('https://b.example');
  await addAddress('https://a.example///');
  expect(await listAddresses()).toEqual(['https://a.example', 'https://b.example']);
});

test('removes one and clears all', async () => {
  await addAddress('https://a.example');
  await addAddress('https://b.example');
  await removeAddress('https://a.example');
  expect(await listAddresses()).toEqual(['https://b.example']);
  await clearAddresses();
  expect(await listAddresses()).toEqual([]);
});
```

Create `mobile/__tests__/async-storage-mock.js` with an in-memory `getItem/setItem/removeItem/getAllKeys/clear` implementation if the existing cache mock cannot be reused.

- [ ] **Step 2: Run tests and verify failure**

```bash
cd mobile && npm test -- --runInBand __tests__/address-history.test.ts
```

Expected: FAIL because the module does not exist.

- [ ] **Step 3: Implement module**

```ts
// mobile/src/address-history.ts
import AsyncStorage from '@react-native-async-storage/async-storage';

const KEY = 'newapi.base-url-history.v1';
const LIMIT = 10;

export function normalizeAddress(value: string): string {
  return value.trim().replace(/\/+$/, '');
}

export async function listAddresses(): Promise<string[]> {
  const raw = await AsyncStorage.getItem(KEY);
  if (!raw) return [];
  try {
    const value = JSON.parse(raw);
    return Array.isArray(value) ? value.filter((item) => typeof item === 'string').slice(0, LIMIT) : [];
  } catch {
    return [];
  }
}

async function save(addresses: string[]): Promise<void> {
  await AsyncStorage.setItem(KEY, JSON.stringify(addresses.slice(0, LIMIT)));
}

export async function addAddress(value: string): Promise<void> {
  const address = normalizeAddress(value);
  const next = [address, ...(await listAddresses()).filter((item) => item !== address)];
  await save(next);
}

export async function removeAddress(value: string): Promise<void> {
  const address = normalizeAddress(value);
  await save((await listAddresses()).filter((item) => item !== address));
}

export async function clearAddresses(): Promise<void> {
  await AsyncStorage.removeItem(KEY);
}
```

- [ ] **Step 4: Update login form**

- Load history with `useEffect(() => { void listAddresses().then(setHistory); }, [])`.
- Add a `Pressable` history button next to the address field.
- Render history in a `Modal` with select, delete, and clear actions.
- Call `addAddress(trimmedBaseUrl)` only after `passwordLogin` or `verifyLogin` succeeds.
- Selecting history only calls `setBaseUrl(address)`.

- [ ] **Step 5: Run tests and verify pass**

```bash
cd mobile && npm test -- --runInBand __tests__/address-history.test.ts
```

Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add mobile/src/address-history.ts mobile/src/components/LoginForm.tsx mobile/__tests__/address-history.test.ts mobile/__tests__/async-storage-mock.js
git commit -m "feat: remember successful mobile login addresses"
```

### Task 3: Add lazy bottom-tab shell

**Files:**
- Modify: `mobile/App.tsx`
- Create: `mobile/src/components/MobileTabBar.tsx`
- Create: `mobile/src/components/MobileTabShell.tsx`
- Test: `mobile/__tests__/mobile-tabs.test.tsx`

- [ ] **Step 1: Write failing shell test**

```tsx
// mobile/__tests__/mobile-tabs.test.tsx
import React from 'react';
import { act, create, ReactTestRenderer } from 'react-test-renderer';
import { Text } from 'react-native';
import MobileTabShell, { MobileTab } from '../src/components/MobileTabShell';

function Harness({ renderScreen }: { renderScreen: (tab: MobileTab) => React.ReactNode }) {
  const [tab, setTab] = React.useState<MobileTab>('dashboard');
  return (
    <MobileTabShell
      activeTab={tab}
      onTabChange={setTab}
      showChannels
      renderScreen={renderScreen}
    />
  );
}

test('mounts only visited screens and keeps them mounted after switching', () => {
  const renderScreen = jest.fn((tab: MobileTab) => <Text>{tab}</Text>);
  let tree!: ReactTestRenderer;
  act(() => {
    tree = create(<Harness renderScreen={renderScreen} />);
  });
  expect(renderScreen.mock.calls.map(([tab]) => tab)).toEqual(['dashboard']);

  act(() => {
    tree.root.findByProps({ accessibilityLabel: '密钥' }).props.onPress();
  });
  expect(renderScreen.mock.calls.map(([tab]) => tab)).toEqual(['dashboard', 'keys']);

  act(() => {
    tree.root.findByProps({ accessibilityLabel: '日志' }).props.onPress();
  });
  expect(renderScreen.mock.calls.map(([tab]) => tab)).toEqual(['dashboard', 'keys', 'logs']);
  expect(renderScreen.mock.calls.map(([tab]) => tab)).not.toContain('channels');
});
```

- [ ] **Step 2: Run test and verify failure**

```bash
cd mobile && npm test -- --runInBand __tests__/mobile-tabs.test.tsx
```

Expected: FAIL because `MobileTabShell` does not exist.

- [ ] **Step 3: Implement shell**

```tsx
// mobile/src/components/MobileTabBar.tsx
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { colors } from '../theme';

export type MobileTab = 'dashboard' | 'keys' | 'logs' | 'channels';

const TABS: Array<{ key: MobileTab; label: string; symbol: string }> = [
  { key: 'dashboard', label: '看板', symbol: '▦' },
  { key: 'keys', label: '密钥', symbol: '⌑' },
  { key: 'logs', label: '日志', symbol: '☷' },
  { key: 'channels', label: '渠道', symbol: '▤' },
];

export default function MobileTabBar({
  active,
  onChange,
  showChannels,
}: {
  active: MobileTab;
  onChange: (tab: MobileTab) => void;
  showChannels: boolean;
}) {
  return (
    <View style={styles.bar}>
      {TABS.filter((tab) => tab.key !== 'channels' || showChannels).map((tab) => (
        <Pressable
          key={tab.key}
          style={styles.item}
          onPress={() => onChange(tab.key)}
          accessibilityRole="button"
          accessibilityLabel={tab.label}
          accessibilityState={{ selected: active === tab.key }}
        >
          <Text style={[styles.symbol, active === tab.key && styles.active]}>{tab.symbol}</Text>
          <Text style={[styles.label, active === tab.key && styles.active]}>{tab.label}</Text>
        </Pressable>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  bar: { flexDirection: 'row', borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border, backgroundColor: colors.surface },
  item: { flex: 1, alignItems: 'center', paddingVertical: 8 },
  symbol: { fontSize: 18, color: colors.textSecondary, lineHeight: 20 },
  label: { fontSize: 10, color: colors.textSecondary, marginTop: 2 },
  active: { color: colors.primary, fontWeight: '700' },
});
```

```tsx
// mobile/src/components/MobileTabShell.tsx
import React, { useState } from 'react';
import { StyleSheet, View } from 'react-native';
import MobileTabBar, { MobileTab } from './MobileTabBar';

export type { MobileTab } from './MobileTabBar';

export default function MobileTabShell({
  activeTab,
  onTabChange,
  showChannels,
  renderScreen,
}: {
  activeTab: MobileTab;
  onTabChange: (tab: MobileTab) => void;
  showChannels: boolean;
  renderScreen: (tab: MobileTab) => React.ReactNode;
}) {
  const [visited, setVisited] = useState<Set<MobileTab>>(() => new Set([activeTab]));

  const select = (tab: MobileTab) => {
    setVisited((current) => new Set(current).add(tab));
    onTabChange(tab);
  };

  return (
    <View style={styles.root}>
      {[...visited].map((tab) => (
        <View key={tab} style={[styles.screen, { display: activeTab === tab ? 'flex' : 'none' }]}>
          {renderScreen(tab)}
        </View>
      ))}
      <MobileTabBar active={activeTab} onChange={select} showChannels={showChannels} />
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  screen: { flex: 1 },
});
```

In `App.tsx`, keep `activeTab` in state and remount the shell with `key={accountIdOf(session)}` on account change:

```tsx
const [activeTab, setActiveTab] = useState<MobileTab>('dashboard');

<MobileTabShell
  key={accountIdOf(session)}
  activeTab={activeTab}
  onTabChange={setActiveTab}
  showChannels={(session.user?.role ?? 0) >= 10}
  renderScreen={(tab) => {
    if (tab === 'dashboard') return <DashboardScreen session={session} />;
    if (tab === 'keys') return <KeysScreen session={session} />;
    if (tab === 'logs') return <UsageLogsScreen session={session} />;
    return <ChannelsScreen session={session} />;
  }}
/>
```

Do not call load functions from a global effect when switching tabs.

- [ ] **Step 4: Run test and verify pass**

```bash
cd mobile && npm test -- --runInBand __tests__/mobile-tabs.test.tsx
```

Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add mobile/App.tsx mobile/src/components/MobileTabBar.tsx mobile/src/components/MobileTabShell.tsx mobile/__tests__/mobile-tabs.test.tsx
git commit -m "feat: add lazy mobile tab navigation"
```

### Task 4: Add key management screen

**Files:**
- Create: `mobile/src/components/LoadMoreFooter.tsx`
- Create: `mobile/src/components/KeyFormModal.tsx`
- Create: `mobile/src/components/KeysScreen.tsx`
- Modify: `mobile/App.tsx`
- Modify: `mobile/package.json`

- [ ] **Step 1: Install clipboard dependency**

```bash
cd mobile && npm install @react-native-clipboard/clipboard
```

- [ ] **Step 2: Create shared footer**

```tsx
// mobile/src/components/LoadMoreFooter.tsx
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';
import { colors } from '../theme';

export default function LoadMoreFooter({
  hasMore,
  loading,
  onPress,
}: {
  hasMore: boolean;
  loading: boolean;
  onPress: () => void;
}) {
  if (!hasMore) return null;
  return (
    <View style={styles.footer}>
      {loading ? <ActivityIndicator /> : (
        <Pressable onPress={onPress} accessibilityRole="button">
          <Text style={styles.text}>加载更多</Text>
        </Pressable>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  footer: { padding: 16, alignItems: 'center' },
  text: { color: colors.primary, fontWeight: '600' },
});
```

- [ ] **Step 3: Create key form modal**

The modal must contain:

- `name` required TextInput.
- `unlimited_quota` Switch.
- `remain_quota` TextInput disabled when unlimited.
- `expired_time` choice: never (`-1`) or Unix seconds from a `Date` input.
- `group` TextInput defaulting to `session.user?.group || 'default'`.
- Submit builds:

```ts
const payload: TokenPayload = {
  name: name.trim(),
  expired_time: neverExpires ? -1 : Math.floor(expiration.getTime() / 1000),
  remain_quota: unlimited ? 0 : Number(remainQuota),
  unlimited_quota: unlimited,
  model_limits_enabled: false,
  group: group.trim() || 'default',
  cross_group_retry: false,
};
```

- [ ] **Step 4: Implement KeysScreen behavior**

```tsx
// mobile/src/components/KeysScreen.tsx
export default function KeysScreen({ session }: { session: StoredSession }) {
  const [items, setItems] = useState<TokenItem[]>([]);
  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState('');
  const inFlight = useRef(false);

  const client = useMemo(() => new NewApiClient(session.baseUrl, accountIdOf(session)), [session]);

  const load = useCallback(async (nextPage: number, replace: boolean) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setLoading(true);
    setError('');
    try {
      const result = await client.getTokensPage(nextPage, 20);
      setItems((current) => replace ? result.items : [...current, ...result.items]);
      setPage(nextPage);
      setTotal(result.total);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      inFlight.current = false;
      setLoading(false);
      setRefreshing(false);
    }
  }, [client]);

  useEffect(() => { void load(1, true); }, [load]);
  // Render cards with copy, toggle, delete, create, refresh control, and LoadMoreFooter.
}
```

Actions:

- Copy: `const key = await client.getTokenKey(item.id); await Clipboard.setString(key);`
- Toggle: `await client.updateTokenStatus(item.id, item.status === 1 ? 2 : 1); await load(1, true);`
- Delete: `Alert.alert` confirmation, then `await client.deleteToken(item.id); await load(1, true);`
- Create: submit `KeyFormModal`, then `await load(1, true);`

- [ ] **Step 5: Run TypeScript and tests**

```bash
cd mobile
npx tsc --noEmit
npm test -- --runInBand
```

Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add mobile/src/components/LoadMoreFooter.tsx mobile/src/components/KeyFormModal.tsx mobile/src/components/KeysScreen.tsx mobile/App.tsx mobile/package.json mobile/package-lock.json
git commit -m "feat: add mobile key management"
```

### Task 5: Add usage logs screen

**Files:**
- Create: `mobile/src/components/UsageLogsScreen.tsx`
- Modify: `mobile/App.tsx`
- Test: `mobile/__tests__/management-api.test.ts`

- [ ] **Step 1: Implement search state and debounce**

```tsx
const [modelQuery, setModelQuery] = useState('');
const [tokenQuery, setTokenQuery] = useState('');
const [debounced, setDebounced] = useState({ model: '', token: '' });

useEffect(() => {
  const timer = setTimeout(() => {
    setDebounced({ model: modelQuery.trim(), token: tokenQuery.trim() });
  }, 500);
  return () => clearTimeout(timer);
}, [modelQuery, tokenQuery]);
```

- [ ] **Step 2: Implement paginated loader**

```tsx
const load = useCallback(async (nextPage: number, replace: boolean) => {
  if (inFlight.current) return;
  inFlight.current = true;
  setLoading(true);
  try {
    const result = await client.getUsageLogs(nextPage, 20, {
      model_name: debounced.model || undefined,
      token_name: debounced.token || undefined,
    });
    setItems((current) => replace ? result.items : [...current, ...result.items]);
    setPage(nextPage);
    setTotal(result.total);
  } finally {
    inFlight.current = false;
    setLoading(false);
  }
}, [client, debounced]);

useEffect(() => { void load(1, true); }, [load]);
```

- [ ] **Step 3: Render log cards**

Each card shows:

- `new Date(created_at * 1000).toLocaleString('zh-CN')`
- `model_name || '未知模型'`
- `token_name || '未知令牌'`
- `channel_name || '-'`
- `prompt_tokens + completion_tokens`
- `formatQuota(quota, status)` when status is available, otherwise raw quota.
- `use_time` formatted as ms or seconds.

Add `RefreshControl`, `LoadMoreFooter`, empty state, and error state.

- [ ] **Step 4: Run checks**

```bash
cd mobile
npx tsc --noEmit
npm test -- --runInBand __tests__/management-api.test.ts
```

Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add mobile/src/components/UsageLogsScreen.tsx mobile/App.tsx
git commit -m "feat: add paginated mobile usage logs"
```

### Task 6: Add channel management screen

**Files:**
- Create: `mobile/src/channel-types.ts`
- Create: `mobile/src/components/ChannelFormModal.tsx`
- Create: `mobile/src/components/ChannelsScreen.tsx`
- Modify: `mobile/App.tsx`

- [ ] **Step 1: Add common channel type map**

```ts
// mobile/src/channel-types.ts
export const CHANNEL_TYPES: Record<number, string> = {
  1: 'OpenAI',
  3: 'Azure',
  4: 'Ollama',
  8: 'Custom',
  14: 'Anthropic',
  17: 'Ali',
  20: 'OpenRouter',
  24: 'Gemini',
  25: 'Moonshot',
  33: 'AWS',
  35: 'MiniMax',
  40: 'SiliconFlow',
  41: 'Vertex AI',
  42: 'Mistral',
  43: 'DeepSeek',
  45: 'VolcEngine',
  48: 'xAI',
  58: 'Advanced Custom',
  59: 'Sub2API',
  60: 'New API',
  62: 'vLLM',
  63: 'SGLang',
};

export function channelTypeLabel(type: number): string {
  return CHANNEL_TYPES[type] ?? `类型 ${type}`;
}
```

- [ ] **Step 2: Implement channel form modal**

Fields:

- Type selector from `CHANNEL_TYPES` plus custom numeric input.
- Name, key, base URL, models, group.
- Model mapping, priority, weight, test model, auto-ban, remark.
- Advanced JSON textareas for `setting`, `param_override`, `header_override`, `settings`.

Validation:

- Name required.
- Models required.
- JSON fields must parse as JSON when non-empty.
- Create payload uses `{ mode: 'single', channel }`.
- Edit payload uses `{ id, ...channel }` and must omit `status`.

- [ ] **Step 3: Implement ChannelsScreen behavior**

```tsx
const load = useCallback(async (nextPage: number, replace: boolean) => {
  if (inFlight.current) return;
  inFlight.current = true;
  try {
    const result = await client.getChannels(nextPage, 20);
    setItems((current) => replace ? result.items : [...current, ...result.items]);
    setPage(nextPage);
    setTotal(result.total);
  } catch (cause) {
    if (isPermissionError(cause)) setForbidden(true);
    else setError(cause instanceof Error ? cause.message : String(cause));
  } finally {
    inFlight.current = false;
    setLoading(false);
  }
}, [client]);
```

Actions:

- Toggle: `updateChannelStatus(id, status === 1 ? 2 : 1)`.
- Test: `testChannel(id, test_model ?? undefined)` and show result message.
- Delete: confirmation then `deleteChannel(id)`.
- Create/edit: open `ChannelFormModal`, submit, then reload page 1.

- [ ] **Step 4: Enforce admin visibility**

In `App.tsx`:

```tsx
const canManageChannels = (session.user?.role ?? 0) >= 10;
```

Pass `showChannels={canManageChannels}` to `MobileTabBar`. If the API returns 403, render a permission state and disable write buttons.

- [ ] **Step 5: Run checks**

```bash
cd mobile
npx tsc --noEmit
npm test -- --runInBand
```

Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add mobile/src/channel-types.ts mobile/src/components/ChannelFormModal.tsx mobile/src/components/ChannelsScreen.tsx mobile/App.tsx
git commit -m "feat: add mobile channel management"
```

### Task 7: Verify request-budget behavior

**Files:**
- Test: `mobile/__tests__/mobile-tabs.test.tsx`
- Test: `mobile/__tests__/management-api.test.ts`
- Test: `mobile/__tests__/rate-limit.test.ts`

- [ ] **Step 1: Add channel visibility test**

```tsx
// mobile/__tests__/mobile-tabs.test.tsx
test('hides the channel tab for non-admin users', () => {
  let tree!: ReactTestRenderer;
  act(() => {
    tree = create(
      <MobileTabShell
        activeTab="dashboard"
        onTabChange={() => undefined}
        showChannels={false}
        renderScreen={(tab) => <Text>{tab}</Text>}
      />,
    );
  });
  expect(tree.root.findAllByProps({ accessibilityLabel: '渠道' })).toHaveLength(0);
});
```

- [ ] **Step 2: Add empty-filter API test**

```ts
// mobile/__tests__/management-api.test.ts
test('getUsageLogs omits empty filters', async () => {
  mockFetchOnce({ items: [], total: 0, page: 1, page_size: 20 });
  await new NewApiClient(session.baseUrl).getUsageLogs(1, 20, {
    model_name: '',
    token_name: undefined,
  });
  const url = (global.fetch as jest.Mock).mock.calls[0][0];
  expect(url).not.toContain('model_name');
  expect(url).not.toContain('token_name');
});
```

- [ ] **Step 3: Run all mobile checks**

```bash
cd mobile
npm test -- --runInBand
npm run lint
npx tsc --noEmit
```

Expected: all PASS; lint has no errors.

- [ ] **Step 4: Commit**

```bash
git add mobile/__tests__ mobile/src
git commit -m "test: verify mobile pagination and lazy loading budgets"
```
