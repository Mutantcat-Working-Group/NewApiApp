jest.mock('@react-native-async-storage/async-storage', () => ({
  __esModule: true,
  default: {
    getItem: jest.fn(),
    setItem: jest.fn(),
    removeItem: jest.fn(),
  },
}));

import { fetchWithTimeout } from '../api';

function abortError(): Error {
  const error = new Error('The operation was aborted');
  error.name = 'AbortError';
  return error;
}

function stalledFetch() {
  return jest.fn((_input: RequestInfo | URL, init?: RequestInit) => {
    return new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      if (signal?.aborted) {
        reject(abortError());
        return;
      }
      signal?.addEventListener('abort', () => reject(abortError()), { once: true });
    });
  });
}

function responseWithStalledBody() {
  return jest.fn((_input: RequestInfo | URL, init?: RequestInit) => {
    const signal = init?.signal;
    const body = new Promise<never>((_resolve, reject) => {
      if (signal?.aborted) {
        reject(abortError());
        return;
      }
      signal?.addEventListener('abort', () => reject(abortError()), { once: true });
    });
    return Promise.resolve({
      ok: true,
      status: 200,
      headers: {},
      json: () => body,
      text: () => body,
    } as unknown as Response);
  });
}

async function drainMicrotasks(): Promise<void> {
  for (let i = 0; i < 10; i += 1) {
    await Promise.resolve();
  }
}

describe('fetchWithTimeout', () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    global.fetch = originalFetch;
    jest.useRealTimers();
  });

  it('classifies a stalled fetch timeout as a network timeout', async () => {
    const fetchMock = stalledFetch();
    global.fetch = fetchMock as unknown as typeof fetch;
    const external = new AbortController();

    const pending = fetchWithTimeout('https://relay.example/api/status', {}, 100, external.signal);
    const rejected = expect(pending).rejects.toMatchObject({
      name: 'SessionNetworkError',
      message: expect.stringMatching(/超时/),
    });
    jest.advanceTimersByTime(100);

    await rejected;
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][1]?.signal?.aborted).toBe(true);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('aborts a stalled fetch when the external signal aborts and removes its listener', async () => {
    const fetchMock = stalledFetch();
    global.fetch = fetchMock as unknown as typeof fetch;
    const external = new AbortController();
    const addListener = jest.spyOn(external.signal, 'addEventListener');
    const removeListener = jest.spyOn(external.signal, 'removeEventListener');

    const pending = fetchWithTimeout('https://relay.example/api/status', {}, 20_000, external.signal);
    const rejected = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    external.abort();

    await rejected;
    expect(fetchMock.mock.calls[0][1]?.signal?.aborted).toBe(true);
    expect(addListener).toHaveBeenCalledTimes(1);
    expect(removeListener).toHaveBeenCalledWith('abort', addListener.mock.calls[0][1]);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('keeps timeout protection active through a stalled json body read', async () => {
    const fetchMock = responseWithStalledBody();
    global.fetch = fetchMock as unknown as typeof fetch;
    const external = new AbortController();

    const response = await fetchWithTimeout(
      'https://relay.example/api/status',
      {},
      100,
      external.signal,
    );
    const bodyPending = response.json();
    const rejected = expect(bodyPending).rejects.toMatchObject({
      name: 'SessionNetworkError',
      message: expect.stringMatching(/超时/),
    });
    let settled = false;
    void bodyPending.finally(() => {
      settled = true;
    }).catch(() => undefined);

    jest.advanceTimersByTime(100);
    await drainMicrotasks();

    expect(settled).toBe(true);
    await rejected;
    expect(fetchMock.mock.calls[0][1]?.signal?.aborted).toBe(true);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('keeps external cancellation active through a stalled text body read', async () => {
    const fetchMock = responseWithStalledBody();
    global.fetch = fetchMock as unknown as typeof fetch;
    const external = new AbortController();

    const response = await fetchWithTimeout(
      'https://relay.example/api/status',
      {},
      20_000,
      external.signal,
    );
    const bodyPending = response.text();
    const rejected = expect(bodyPending).rejects.toMatchObject({ name: 'AbortError' });
    let settled = false;
    void bodyPending.finally(() => {
      settled = true;
    }).catch(() => undefined);

    external.abort();
    await drainMicrotasks();

    expect(settled).toBe(true);
    await rejected;
    expect(fetchMock.mock.calls[0][1]?.signal?.aborted).toBe(true);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('rejects a body that settles after the deadline instead of returning stale data', async () => {
    let resolveBody!: (value: unknown) => void;
    const body = new Promise((resolve) => {
      resolveBody = resolve;
    });
    global.fetch = jest.fn(async () => ({
      ok: true,
      status: 200,
      headers: {},
      json: () => body,
    } as unknown as Response)) as unknown as typeof fetch;

    const response = await fetchWithTimeout('https://relay.example/api/status', {}, 100);
    const bodyPending = response.json();
    jest.advanceTimersByTime(100);
    resolveBody({ success: true, data: {} });

    await expect(bodyPending).rejects.toMatchObject({
      name: 'SessionNetworkError',
      message: expect.stringMatching(/超时/),
    });
    expect(jest.getTimerCount()).toBe(0);
  });

  it('does not clean up at headers and cleans up after a successful body read', async () => {
    const external = new AbortController();
    const addListener = jest.spyOn(external.signal, 'addEventListener');
    const removeListener = jest.spyOn(external.signal, 'removeEventListener');
    global.fetch = jest.fn(async () => ({
      ok: true,
      status: 200,
      headers: {},
      json: async () => ({ success: true, data: {} }),
      text: async () => '{"success":true,"data":{}}',
    } as unknown as Response)) as unknown as typeof fetch;

    const response = await fetchWithTimeout(
      'https://relay.example/api/status',
      {},
      20_000,
      external.signal,
    );
    expect(removeListener).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(1);

    await expect(response.json()).resolves.toEqual({ success: true, data: {} });
    expect(removeListener).toHaveBeenCalledWith('abort', addListener.mock.calls[0][1]);
    expect(jest.getTimerCount()).toBe(0);
  });
});
