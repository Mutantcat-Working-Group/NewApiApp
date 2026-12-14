export type NewApiStatus = {
  version: string;
  system_name: string;
  logo: string;
  quota_per_unit: number;
  display_in_currency: boolean;
  quota_display_type: string;
  custom_currency_symbol: string;
  custom_currency_exchange_rate: number;
  usd_exchange_rate: number;
  password_login_enabled: boolean;
  password_login_encryption_enabled: boolean;
  register_enabled: boolean;
  turnstile_check: boolean;
};

export type VerificationMethod = {
  method: string;
  available: boolean;
  reason?: string;
};

/** 站点开启登录验证时 /api/user/login 的返回体（2FA / 通行密钥等）。 */
export type LoginChallenge = {
  require_verification: boolean;
  flow_token: string;
  expires_at: number;
  methods: VerificationMethod[];
};

export type EncryptionKeyInfo = {
  enabled: boolean;
  kid?: string;
  public_key?: string;
};

export type LogoutResult = {
  revoked_sid: string;
  cookie_cleared: boolean;
};

export type SelfUser = {
  id: number;
  username: string;
  display_name: string;
  role: number;
  status: number;
  email: string;
  group: string;
  quota: number;
  used_quota: number;
  request_count: number;
  aff_code?: string;
  aff_count?: number;
  aff_quota?: number;
};

export type LoginSession = {
  sid: string;
  current: boolean;
  login_method: string;
  ip: string;
  user_agent: string;
  created_at: number;
  last_active_at: number;
  expires_at: number;
};

export type LoginResult = {
  access_token: string;
  token_type: string;
  access_expires_at: number;
  user: SelfUser;
  session: LoginSession;
};

export type TokenItem = {
  id: number;
  name: string;
  key: string;
  status: number;
  created_time: number;
  accessed_time: number;
  expired_time: number;
  remain_quota: number;
  used_quota?: number;
  unlimited_quota: boolean;
  model_limits_enabled: boolean;
  /** 新版本 new-api 会返回令牌所属分组；老版本没有这个字段。 */
  group?: string;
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

export type ChannelUpdatePayload = {
  id: number;
  type?: number;
  name?: string;
  key?: string;
  base_url?: string | null;
  models?: string;
  group?: string;
  weight?: number | null;
  priority?: number | null;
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
};

export type LogStat = {
  quota: number;
  rpm: number;
  tpm: number;
};

/** GET /api/data/self 返回的按小时聚合用量行。 */
export type QuotaDateItem = {
  id: number;
  user_id: number;
  model_name: string;
  created_at: number;
  use_group: string;
  token_id: number;
  channel_id: number;
  node_name: string;
  token_used: number;
  count: number;
  quota: number;
};

export type ApiEnvelope<T> = {
  success: boolean;
  message?: string;
  code?: string;
  data?: T;
};

export type PageResult<T> = {
  items: T[];
  total: number;
  page: number;
  page_size: number;
};
