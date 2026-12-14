import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  NewApiClient,
  PermissionError,
  SessionExpiredError,
  __resetSecureMigrationStateForTests,
  isPermissionError,
  loadSession,
} from '../src/api';
import { readSecret } from '../src/secure-store';
import type {
  Channel,
  ChannelUpdatePayload,
  LogItem,
  PageResult,
  TokenPayload,
} from '../src/types';

jest.mock('@react-native-async-storage/async-storage', () => ({
  __esModule: true,
  default: {
    getItem: jest.fn(),
    setItem: jest.fn(),
    removeItem: jest.fn(),
  },
}));

jest.mock('../src/secure-store', () => ({
  readSecret: jest.fn(),
  writeSecret: jest.fn(),
  deleteSecret: jest.fn(),
}));

const SITE = 'https://relay.example';
const ACCOUNT_ID = `${SITE}|7`;
const SECRET_KEY = 'secure-session-generation';
const ACCESS_TOKEN = 'secure-access-token';
const ACCOUNTS_V3_KEY = 'newapi.accounts.v3';
const storage = jest.mocked(AsyncStorage);
const originalFetch = global.fetch;

function successResponse(data: unknown): Response {
  return {
    ok: true,
    status: 200,
    headers: {},
    json: async () => ({ success: true, data }),
  } as Response;
}

function expectRequest(path: string, method = 'GET', body?: unknown): void {
  expect(global.fetch).toHaveBeenCalledTimes(1);
  const [url, init] = jest.mocked(global.fetch).mock.calls[0];
  expect(String(url)).toBe(`${SITE}${path}`);
  expect(init?.method).toBe(method);
  expect(init?.headers).toMatchObject({
    Accept: 'application/json',
    Authorization: `Bearer ${ACCESS_TOKEN}`,
  });
  expect(init?.body).toBe(body === undefined ? undefined : JSON.stringify(body));
}

beforeEach(() => {
  __resetSecureMigrationStateForTests();
  jest.clearAllMocks();
  const values = new Map<string, string>();
  values.set(
    ACCOUNTS_V3_KEY,
    JSON.stringify({
      version: 3,
      activeAccountId: ACCOUNT_ID,
      accounts: {
        [ACCOUNT_ID]: {
          baseUrl: SITE,
          access_expires_at: 4_000_000_000,
          secret_key: SECRET_KEY,
          user: { id: 7, username: 'tester', display_name: 'Tester' },
        },
      },
    }),
  );
  storage.getItem.mockImplementation(async (key) => values.get(key) ?? null);
  storage.setItem.mockImplementation(async (key, value) => {
    values.set(key, value);
  });
  storage.removeItem.mockImplementation(async (key) => {
    values.delete(key);
  });
  jest.mocked(readSecret).mockImplementation(async (key) =>
    key === SECRET_KEY
      ? JSON.stringify({
          access_token: ACCESS_TOKEN,
          refresh_token: '',
          session_id: '',
        })
      : null,
  );
  global.fetch = jest.fn();
});

afterEach(() => {
  global.fetch = originalFetch;
});

describe('NewApiClient management API', () => {
  test('gets a token page with the mobile pagination parameter names', async () => {
    const page: PageResult<never> = { items: [], total: 0, page: 2, page_size: 5 };
    jest.mocked(global.fetch).mockResolvedValue(successResponse(page));

    await expect(new NewApiClient(SITE).getTokensPage(2, 5)).resolves.toEqual(page);
    expectRequest('/api/token/?p=2&size=5');
  });

  test('gets the default token page', async () => {
    const page: PageResult<never> = { items: [], total: 0, page: 1, page_size: 20 };
    jest.mocked(global.fetch).mockResolvedValue(successResponse(page));

    await expect(new NewApiClient(SITE).getTokensPage()).resolves.toEqual(page);
    expectRequest('/api/token/?p=1&size=20');
  });

  test('encodes usage log filters and preserves pagination', async () => {
    const page: PageResult<LogItem> = { items: [], total: 0, page: 3, page_size: 25 };
    jest.mocked(global.fetch).mockResolvedValue(successResponse(page));

    await expect(
      new NewApiClient(SITE).getUsageLogs(3, 25, {
        model_name: 'gpt-4o / beta&x',
        token_name: 'token + 密钥',
      }),
    ).resolves.toEqual(page);
    expectRequest(
      '/api/log/self?p=3&size=25&model_name=gpt-4o%20%2F%20beta%26x&token_name=token%20%2B%20%E5%AF%86%E9%92%A5',
    );
  });

  test('omits empty usage log filters and uses default pagination', async () => {
    const page: PageResult<LogItem> = { items: [], total: 0, page: 1, page_size: 20 };
    jest.mocked(global.fetch).mockResolvedValue(successResponse(page));

    await expect(
      new NewApiClient(SITE).getUsageLogs(1, 20, { model_name: '', token_name: undefined }),
    ).resolves.toEqual(page);
    expectRequest('/api/log/self?p=1&size=20');
  });

  test('creates a token with the JSON payload', async () => {
    const payload: TokenPayload = {
      name: 'mobile',
      expired_time: -1,
      remain_quota: 0,
      unlimited_quota: true,
      model_limits_enabled: false,
      group: 'default',
      cross_group_retry: false,
    };
    jest.mocked(global.fetch).mockResolvedValue(successResponse(undefined));

    await expect(new NewApiClient(SITE).createToken(payload)).resolves.toBeUndefined();
    expectRequest('/api/token/', 'POST', payload);
    expect(jest.mocked(global.fetch).mock.calls[0][1]?.headers).toMatchObject({
      'Content-Type': 'application/json',
    });
  });

  test('updates only token status through the status-only endpoint', async () => {
    jest.mocked(global.fetch).mockResolvedValue(successResponse(undefined));

    await expect(new NewApiClient(SITE).updateTokenStatus(12, 2)).resolves.toBeUndefined();
    expectRequest('/api/token/?status_only=1', 'PUT', { id: 12, status: 2 });
    expect(jest.mocked(global.fetch).mock.calls[0][1]?.headers).toMatchObject({
      'Content-Type': 'application/json',
    });
  });

  test('deletes a token by id', async () => {
    jest.mocked(global.fetch).mockResolvedValue(successResponse(undefined));

    await expect(new NewApiClient(SITE).deleteToken(12)).resolves.toBeUndefined();
    expectRequest('/api/token/12', 'DELETE');
  });

  test('unwraps the token key response', async () => {
    jest.mocked(global.fetch).mockResolvedValue(successResponse({ key: 'sk-mobile-secret' }));

    await expect(new NewApiClient(SITE).getTokenKey(12)).resolves.toBe('sk-mobile-secret');
    expectRequest('/api/token/12/key', 'POST');
  });

  test('gets a channel page with the channel pagination parameter name', async () => {
    const page: PageResult<Channel> = { items: [], total: 0, page: 2, page_size: 10 };
    jest.mocked(global.fetch).mockResolvedValue(successResponse(page));

    await expect(new NewApiClient(SITE).getChannels(2, 10)).resolves.toEqual(page);
    expectRequest('/api/channel/?p=2&page_size=10');
  });

  test('gets the default channel page', async () => {
    const page: PageResult<Channel> = { items: [], total: 0, page: 1, page_size: 20 };
    jest.mocked(global.fetch).mockResolvedValue(successResponse(page));

    await expect(new NewApiClient(SITE).getChannels()).resolves.toEqual(page);
    expectRequest('/api/channel/?p=1&page_size=20');
  });

  test('preserves the session and propagates a channel permission denial', async () => {
    const message = 'Unauthorized, insufficient privileges';
    const client = new NewApiClient(SITE);
    const refresh = jest.spyOn(client, 'refresh');
    jest.mocked(readSecret).mockResolvedValue(
      JSON.stringify({
        access_token: ACCESS_TOKEN,
        refresh_token: 'refresh-token',
        session_id: '',
      }),
    );
    jest.mocked(global.fetch).mockResolvedValue({
      ok: false,
      status: 403,
      headers: {},
      json: async () => ({ success: false, message }),
    } as Response);

    const error = await client.getChannels().catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(SessionExpiredError);
    expect(error).toHaveProperty('message', message);
    expect(isPermissionError(error)).toBe(true);
    expect(refresh).not.toHaveBeenCalled();
    expect(global.fetch).toHaveBeenCalledTimes(1);
    await expect(loadSession()).resolves.toMatchObject({
      access_token: ACCESS_TOKEN,
      refresh_token: 'refresh-token',
    });
  });

  test('expires the session for HTTP 401 despite a mixed permission message', async () => {
    const message = 'Unauthorized, insufficient privileges';
    const client = new NewApiClient(SITE);
    const refresh = jest.spyOn(client, 'refresh');
    jest.mocked(global.fetch).mockResolvedValue({
      ok: false,
      status: 401,
      headers: {},
      json: async () => ({ success: false, message }),
    } as Response);

    const error = await client.getChannels().catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(SessionExpiredError);
    expect(refresh).not.toHaveBeenCalled();
    expect(global.fetch).toHaveBeenCalledTimes(1);
    await expect(loadSession()).resolves.toBeNull();
  });

  test('classifies HTTP 403 by status even without a denial phrase', async () => {
    const message = '管理员操作被拒绝';
    const client = new NewApiClient(SITE);
    const refresh = jest.spyOn(client, 'refresh');
    jest.mocked(global.fetch).mockResolvedValue({
      ok: false,
      status: 403,
      headers: {},
      json: async () => ({ success: false, message }),
    } as Response);

    const error = await client.getChannels().catch((caught: unknown) => caught);

    // 没有拒绝措辞、也没有「Unauthorized」前缀：靠状态码就够。
    expect(error).toBeInstanceOf(PermissionError);
    expect(error).toHaveProperty('status', 403);
    expect(error).toHaveProperty('message', message);
    expect(isPermissionError(error)).toBe(true);
    expect(error).not.toBeInstanceOf(SessionExpiredError);
    expect(refresh).not.toHaveBeenCalled();
    expect(global.fetch).toHaveBeenCalledTimes(1);
    // 403 不是掉线：会话必须原样留着，用户不该被登出。
    await expect(loadSession()).resolves.toMatchObject({
      access_token: ACCESS_TOKEN,
    });
  });

  test('keeps a 403 with a bare Unauthorized prefix out of the auth path', async () => {
    const client = new NewApiClient(SITE);
    const refresh = jest.spyOn(client, 'refresh');
    jest.mocked(global.fetch).mockResolvedValue({
      ok: false,
      status: 403,
      headers: {},
      json: async () => ({ success: false, message: 'Unauthorized' }),
    } as Response);

    const error = await client.getChannels().catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(PermissionError);
    expect(refresh).not.toHaveBeenCalled();
    await expect(loadSession()).resolves.toMatchObject({
      access_token: ACCESS_TOKEN,
    });
  });

  test('still expires a 403 that explicitly reports a dead credential', async () => {
    const client = new NewApiClient(SITE);
    jest.mocked(global.fetch).mockResolvedValue({
      ok: false,
      status: 403,
      headers: {},
      json: async () => ({ success: false, message: '未登录且未提供 access token' }),
    } as Response);

    const error = await client.getChannels().catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(SessionExpiredError);
    await expect(loadSession()).resolves.toBeNull();
  });

  test.each([
    '无效的令牌',
    '令牌已过期',
    '令牌已经过期',
    '令牌已失效',
    '令牌失效',
    '令牌过期',
    'token expired',
    'token has expired',
    'token is expired',
    'access token has expired',
    'invalid token',
  ])(
    'expires the session for a 403 that reports an expired token: %s',
    async (message) => {
      const client = new NewApiClient(SITE);
      const refresh = jest.spyOn(client, 'refresh');
      jest.mocked(global.fetch).mockResolvedValue({
        ok: false,
        status: 403,
        headers: {},
        json: async () => ({ success: false, message }),
      } as Response);

      const error = await client.getChannels().catch((caught: unknown) => caught);

      // 令牌过期是凭据问题，不是「没有这项权限」：必须走掉线，而不是 403 横幅。
      expect(error).toBeInstanceOf(SessionExpiredError);
      expect(error).not.toBeInstanceOf(PermissionError);
      expect(refresh).not.toHaveBeenCalled();
      expect(global.fetch).toHaveBeenCalledTimes(1);
      await expect(loadSession()).resolves.toBeNull();
    },
  );

  test.each([
    '无效的令牌',
    '令牌已失效',
    '令牌失效',
    '令牌已经过期',
    '令牌过期',
    'token has expired',
    'access token has expired',
  ])(
    'still expires a 200 that reports an expired token: %s',
    async (message) => {
      const client = new NewApiClient(SITE);
      // 没有刷新令牌：失效结论落地时客户端直接丢掉会话，不会再去打关键路由
      // （刷新接口的客户端预算极小，测试里真发出去会把后面的用例堵住）。
      jest.mocked(global.fetch).mockResolvedValue({
        ok: true,
        status: 200,
        headers: {},
        json: async () => ({ success: false, message }),
      } as Response);

      const error = await client.getChannels().catch((caught: unknown) => caught);

      // 200 + success:false 也一样：凭据失效的措辞仍然优先于普通业务失败。
      expect(error).toBeInstanceOf(SessionExpiredError);
      expect(error).not.toBeInstanceOf(PermissionError);
      await expect(loadSession()).resolves.toBeNull();
    },
  );

  test.each([
    '令牌过期时间已更新',
    '令牌过期时间不能早于当前时间',
    '令牌过期日期不能早于今天',
    '令牌过期天数必须是正数',
  ])(
    'keeps a token-expiry business message a plain error: %s',
    async (message) => {
      const client = new NewApiClient(SITE);
      const refresh = jest.spyOn(client, 'refresh');
      jest.mocked(readSecret).mockResolvedValue(
        JSON.stringify({
          access_token: ACCESS_TOKEN,
          refresh_token: 'refresh-token',
          session_id: '',
        }),
      );
      jest.mocked(global.fetch).mockResolvedValue({
        ok: true,
        status: 200,
        headers: {},
        json: async () => ({ success: false, message }),
      } as Response);

      const error = await client.getChannels().catch((caught: unknown) => caught);

      // 「令牌过期时间」说的是表单字段，不是凭据：保存失败不能把人踢下线。
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(SessionExpiredError);
      expect(error).not.toBeInstanceOf(PermissionError);
      expect(isPermissionError(error)).toBe(false);
      expect(error).toHaveProperty('message', message);
      expect(refresh).not.toHaveBeenCalled();
      expect(global.fetch).toHaveBeenCalledTimes(1);
      await expect(loadSession()).resolves.toMatchObject({
        access_token: ACCESS_TOKEN,
        refresh_token: 'refresh-token',
      });
    },
  );

  test.each([
    '需要管理员权限',
    '需要管理权限',
    '仅限管理员',
    '无管理员权限',
    '管理员权限不足',
    'permission required',
  ])(
    'keeps a 403 with admin-only wording a permission error: %s',
    async (message) => {
      const client = new NewApiClient(SITE);
      const refresh = jest.spyOn(client, 'refresh');
      jest.mocked(global.fetch).mockResolvedValue({
        ok: false,
        status: 403,
        headers: {},
        json: async () => ({ success: false, message }),
      } as Response);

      const error = await client.getChannels().catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(PermissionError);
      expect(error).toHaveProperty('status', 403);
      expect(isPermissionError(error)).toBe(true);
      expect(error).not.toBeInstanceOf(SessionExpiredError);
      expect(refresh).not.toHaveBeenCalled();
      // 权限不足不等于掉线：会话原样留着。
      await expect(loadSession()).resolves.toMatchObject({
        access_token: ACCESS_TOKEN,
      });
    },
  );

  test('keeps the session for a 200 denial hiding behind an Unauthorized prefix', async () => {
    const message = 'Unauthorized: 需要管理员权限';
    const client = new NewApiClient(SITE);
    const refresh = jest.spyOn(client, 'refresh');
    jest.mocked(readSecret).mockResolvedValue(
      JSON.stringify({
        access_token: ACCESS_TOKEN,
        refresh_token: 'refresh-token',
        session_id: '',
      }),
    );
    jest.mocked(global.fetch).mockResolvedValue({
      ok: true,
      status: 200,
      headers: {},
      json: async () => ({ success: false, message }),
    } as Response);

    const error = await client.getChannels().catch((caught: unknown) => caught);

    // 「Unauthorized」只是前缀，真正的结论写在后面的管理员权限措辞里。
    expect(error).toBeInstanceOf(PermissionError);
    expect(error).toHaveProperty('status', 200);
    expect(error).toHaveProperty('message', message);
    expect(isPermissionError(error)).toBe(true);
    expect(error).not.toBeInstanceOf(SessionExpiredError);
    expect(refresh).not.toHaveBeenCalled();
    expect(global.fetch).toHaveBeenCalledTimes(1);
    await expect(loadSession()).resolves.toMatchObject({
      access_token: ACCESS_TOKEN,
      refresh_token: 'refresh-token',
    });
  });

  test('still expires a 200 that only says Unauthorized', async () => {
    const client = new NewApiClient(SITE);
    jest.mocked(global.fetch).mockResolvedValue({
      ok: true,
      status: 200,
      headers: {},
      json: async () => ({ success: false, message: 'unauthorized' }),
    } as Response);

    const error = await client.getChannels().catch((caught: unknown) => caught);

    // 没有任何拒绝措辞：裸的 unauthorized 仍然是会话失效。
    expect(error).toBeInstanceOf(SessionExpiredError);
    await expect(loadSession()).resolves.toBeNull();
  });

  test('wraps a 200-with-success-false permission denial in the typed error', async () => {
    jest.mocked(global.fetch).mockResolvedValue({
      ok: true,
      status: 200,
      headers: {},
      json: async () => ({ success: false, message: '没有权限执行该操作' }),
    } as Response);

    const error = await new NewApiClient(SITE)
      .getChannels()
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(PermissionError);
    expect(error).toHaveProperty('status', 200);
    expect(isPermissionError(error)).toBe(true);
  });

  test.each(['没有管理员权限', '缺少管理员权限', '您没有管理员权限'])(
    'wraps a 200 admin denial in the typed error and keeps the session: %s',
    async (message) => {
      const client = new NewApiClient(SITE);
      const refresh = jest.spyOn(client, 'refresh');
      jest.mocked(readSecret).mockResolvedValue(
        JSON.stringify({
          access_token: ACCESS_TOKEN,
          refresh_token: 'refresh-token',
          session_id: '',
        }),
      );
      jest.mocked(global.fetch).mockResolvedValue({
        ok: true,
        status: 200,
        headers: {},
        json: async () => ({ success: false, message }),
      } as Response);

      const error = await client.getChannels().catch((caught: unknown) => caught);

      // 「没有/缺少管理员权限」是拒绝而不是掉线：会话和刷新令牌都要原样留着。
      expect(error).toBeInstanceOf(PermissionError);
      expect(error).toHaveProperty('status', 200);
      expect(error).toHaveProperty('message', message);
      expect(isPermissionError(error)).toBe(true);
      expect(error).not.toBeInstanceOf(SessionExpiredError);
      expect(refresh).not.toHaveBeenCalled();
      expect(global.fetch).toHaveBeenCalledTimes(1);
      await expect(loadSession()).resolves.toMatchObject({
        access_token: ACCESS_TOKEN,
        refresh_token: 'refresh-token',
      });
    },
  );

  test('leaves an ordinary business failure as a plain error', async () => {
    jest.mocked(global.fetch).mockResolvedValue({
      ok: true,
      status: 200,
      headers: {},
      json: async () => ({ success: false, message: '渠道「权限组A」已存在' }),
    } as Response);

    const error = await new NewApiClient(SITE)
      .getChannels()
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(PermissionError);
    expect(isPermissionError(error)).toBe(false);
    expect(error).toHaveProperty('message', '渠道「权限组A」已存在');
  });

  test.each(['管理员权限配置已保存', '已授予管理员权限'])(
    'leaves a success-toned admin-permission message a plain error: %s',
    async (message) => {
      const client = new NewApiClient(SITE);
      const refresh = jest.spyOn(client, 'refresh');
      jest.mocked(global.fetch).mockResolvedValue({
        ok: true,
        status: 200,
        headers: {},
        json: async () => ({ success: false, message }),
      } as Response);

      const error = await client.getChannels().catch((caught: unknown) => caught);

      // 「管理员权限」本身不是拒绝：只在配置/授予成功这类业务文案里出现，
      // 当成 PermissionError 就会把保存成功的回执拦成无权限横幅。
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(PermissionError);
      expect(error).not.toBeInstanceOf(SessionExpiredError);
      expect(isPermissionError(error)).toBe(false);
      expect(error).toHaveProperty('message', message);
      expect(refresh).not.toHaveBeenCalled();
    },
  );

  test.each(['管理员权限配置已保存', '已授予管理员权限'])(
    'keeps a 403 with success-toned admin wording a permission error: %s',
    async (message) => {
      const client = new NewApiClient(SITE);
      jest.mocked(global.fetch).mockResolvedValue({
        ok: false,
        status: 403,
        headers: {},
        json: async () => ({ success: false, message }),
      } as Response);

      const error = await client.getChannels().catch((caught: unknown) => caught);

      // 403 本身足够权威：文案再像成功回执也还是权限问题，不是掉线。
      expect(error).toBeInstanceOf(PermissionError);
      expect(error).toHaveProperty('status', 403);
      expect(error).not.toBeInstanceOf(SessionExpiredError);
    },
  );

  test('creates a single channel in the expected envelope', async () => {
    const channel: Partial<Channel> = {
      name: 'mobile-channel',
      type: 1,
      models: 'gpt-4o',
      group: 'default',
    };
    jest.mocked(global.fetch).mockResolvedValue(successResponse(undefined));

    await expect(new NewApiClient(SITE).createChannel(channel)).resolves.toBeUndefined();
    expectRequest('/api/channel/', 'POST', { mode: 'single', channel });
    expect(jest.mocked(global.fetch).mock.calls[0][1]?.headers).toMatchObject({
      'Content-Type': 'application/json',
    });
  });

  test('updates a channel with its id in the JSON body', async () => {
    const channel: ChannelUpdatePayload = { id: 8, name: 'renamed-channel' };
    jest.mocked(global.fetch).mockResolvedValue(successResponse(undefined));

    await expect(new NewApiClient(SITE).updateChannel(channel)).resolves.toBeUndefined();
    expectRequest('/api/channel/', 'PUT', channel);
    expect(jest.mocked(global.fetch).mock.calls[0][1]?.headers).toMatchObject({
      'Content-Type': 'application/json',
    });
  });

  test('omits read-only fields when updating a complete fetched channel', async () => {
    const channel: Channel = {
      id: 8,
      type: 1,
      status: 1,
      name: 'fetched-channel',
      key: 'sk-test',
      base_url: 'https://channel.example/v1',
      models: 'gpt-4o',
      group: 'default',
      weight: 10,
      priority: 5,
      balance: 12.5,
      used_quota: 100,
      response_time: 200,
      test_time: 300,
      created_time: 400,
      model_mapping: '{"gpt-4o":"gpt-4o-mini"}',
      test_model: 'gpt-4o-mini',
      auto_ban: 1,
      status_code_mapping: '{"429":1}',
      tag: 'mobile',
      remark: 'fetched',
      setting: '{"timeout":30}',
      param_override: '{}',
      header_override: '{}',
      settings: '{}',
      other: 'https://channel.example',
      channel_info: { is_multi_key: true, multi_key_size: 2 },
    };
    const update = channel as unknown as ChannelUpdatePayload;
    jest.mocked(global.fetch).mockResolvedValue(successResponse(undefined));

    await expect(
      new NewApiClient(SITE).updateChannel(update),
    ).resolves.toBeUndefined();
    expectRequest('/api/channel/', 'PUT', {
      id: 8,
      type: 1,
      name: 'fetched-channel',
      key: 'sk-test',
      base_url: 'https://channel.example/v1',
      models: 'gpt-4o',
      group: 'default',
      weight: 10,
      priority: 5,
      model_mapping: '{"gpt-4o":"gpt-4o-mini"}',
      test_model: 'gpt-4o-mini',
      auto_ban: 1,
      status_code_mapping: '{"429":1}',
      tag: 'mobile',
      remark: 'fetched',
      setting: '{"timeout":30}',
      param_override: '{}',
      header_override: '{}',
      settings: '{}',
      other: 'https://channel.example',
    });
  });

  test('updates channel status through the status endpoint', async () => {
    jest.mocked(global.fetch).mockResolvedValue(successResponse(undefined));

    await expect(new NewApiClient(SITE).updateChannelStatus(8, 1)).resolves.toBeUndefined();
    expectRequest('/api/channel/8/status', 'POST', { status: 1 });
    expect(jest.mocked(global.fetch).mock.calls[0][1]?.headers).toMatchObject({
      'Content-Type': 'application/json',
    });
  });

  test('encodes the channel test model and returns the response data', async () => {
    const result = { message: 'ok' };
    jest.mocked(global.fetch).mockResolvedValue(successResponse(result));

    await expect(new NewApiClient(SITE).testChannel(8, 'gpt-4o / mini')).resolves.toEqual(result);
    expectRequest('/api/channel/test/8?model=gpt-4o%20%2F%20mini');
  });

  test('tests a channel without adding an empty query string', async () => {
    const result = { message: 'ok' };
    jest.mocked(global.fetch).mockResolvedValue(successResponse(result));

    await expect(new NewApiClient(SITE).testChannel(8)).resolves.toEqual(result);
    expectRequest('/api/channel/test/8');
  });

  test('deletes a channel by id', async () => {
    jest.mocked(global.fetch).mockResolvedValue(successResponse(undefined));

    await expect(new NewApiClient(SITE).deleteChannel(8)).resolves.toBeUndefined();
    expectRequest('/api/channel/8', 'DELETE');
  });
});

describe('isPermissionError', () => {
  test('recognizes the typed permission error regardless of wording', () => {
    expect(isPermissionError(new PermissionError(403, '需要管理员权限'))).toBe(true);
    expect(isPermissionError(new PermissionError(403))).toBe(true);
  });

  test.each([
    '请求失败 (403)',
    'Forbidden',
    'permission denied',
    'insufficient privileges',
    'ACCESS DENIED',
    'Unauthorized, insufficient privileges',
    '无权限管理渠道',
    '没有权限执行该操作',
    '权限不足',
    '需要管理员权限',
    '需要管理权限',
    '仅限管理员',
    '无管理员权限',
    '没有管理员权限',
    '您没有管理员权限',
    '缺少管理员权限',
    '未授予管理员权限',
    '管理员权限不足',
    '管理员权限缺失',
    'Unauthorized: 需要管理员权限',
    'permission required',
    'Administrator permission required',
    '当前账号无权进行此操作',
    '拒绝访问',
    '禁止访问',
    '访问被拒绝',
  ])('recognizes permission errors: %s', (message) => {
    expect(isPermissionError(new Error(message))).toBe(true);
  });

  test.each([
    // 普通的业务报错里也会出现「权限」，不能因此进入无权限态。
    '渠道「权限组A」已存在',
    '渠道「权限组A」保存成功',
    '权限组已更新',
    'permission group updated',
    '管理权限配置已保存',
    // 「管理员权限」只是名词：成功回执和裸措辞都不能当成拒绝。
    '管理员权限',
    '管理员权限配置已保存',
    '管理员权限已更新',
    '已授予管理员权限',
    '需要权限',
  ])('does not treat ordinary business errors as denials: %s', (message) => {
    expect(isPermissionError(new Error(message))).toBe(false);
  });

  test.each([new Error('server error'), '403', { message: 'Forbidden' }, null])(
    'rejects non-Error and unrelated failures: %p',
    (error) => {
      expect(isPermissionError(error)).toBe(false);
    },
  );
});
