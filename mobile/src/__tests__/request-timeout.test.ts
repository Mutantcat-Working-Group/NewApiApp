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

describe('fetchWithTimeout', () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    global.fetch = originalFetch;
    jest.useRealTimers();
  });

  it('aborts a stalled fetch when the timeout elapses', async () => {
    const fetchMock = stalledFetch();
    global.fetch = fetchMock as unknown as typeof fetch;
    const external = new AbortController();

    const pending = fetchWithTimeout('https://relay.example/api/status', {}, 100, external.signal);
    const rejected = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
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
});
