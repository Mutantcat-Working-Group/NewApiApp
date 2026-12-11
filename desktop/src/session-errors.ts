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
