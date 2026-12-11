jest.mock('@react-native-async-storage/async-storage', () => ({
  __esModule: true,
  default: {
    getItem: jest.fn(async () => null),
    setItem: jest.fn(async () => undefined),
    removeItem: jest.fn(async () => undefined),
  },
}));

jest.mock('../rate-limit', () => ({
  acquireSlot: jest.fn(),
  noteLimited: jest.fn(),
  noteServed: jest.fn(),
  releaseSlot: jest.fn(),
}));

import { NewApiClient, SessionNetworkError } from '../api';
import { acquireSlot, releaseSlot } from '../rate-limit';

const SITE = 'https://relay.example';
const originalFetch = global.fetch;

function abortError(): Error {
  const error = new Error('The operation was aborted');
  error.name = 'AbortError';
  return error;
}

function stalledFetch() {
  return jest.fn((_input: RequestInfo | URL, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      if (signal?.aborted) {
        reject(abortError());
        return;
      }
      signal?.addEventListener('abort', () => reject(abortError()), { once: true });
    }),
  );
}

function stalledBodyFetch() {
  return jest.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
    const signal = init?.signal;
    const body = new Promise<never>((_resolve, reject) => {
      if (signal?.aborted) {
        reject(abortError());
        return;
      }
      signal?.addEventListener('abort', () => reject(abortError()), { once: true });
    });
    return {
      ok: true,
      status: 200,
      headers: {},
      json: () => body,
    } as unknown as Response;
  });
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 20; i += 1) {
    await Promise.resolve();
  }
}

describe('NewApiClient request cancellation', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.mocked(acquireSlot).mockResolvedValue(undefined);
  });

  afterEach(() => {
    global.fetch = originalFetch;
    jest.useRealTimers();
  });

  test('external cancellation releases an in-flight request slot', async () => {
    global.fetch = stalledFetch() as unknown as typeof fetch;
    const external = new AbortController();
    const pending = new NewApiClient(SITE, undefined, external.signal).getStatus();
    await flushMicrotasks();
    expect(global.fetch).toHaveBeenCalledTimes(1);

    external.abort();

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(releaseSlot).toHaveBeenCalledTimes(1);
  });

  test('timeout releases an in-flight request slot', async () => {
    jest.useFakeTimers();
    global.fetch = stalledFetch() as unknown as typeof fetch;
    const pending = new NewApiClient(SITE).getStatus();
    await flushMicrotasks();
    expect(global.fetch).toHaveBeenCalledTimes(1);

    const rejected = expect(pending).rejects.toMatchObject({
      name: 'SessionNetworkError',
      message: expect.stringMatching(/超时/),
    });
    jest.advanceTimersByTime(20_000);

    await rejected;
    expect(releaseSlot).toHaveBeenCalledTimes(1);
  });

  test('external cancellation during body consumption releases the slot', async () => {
    global.fetch = stalledBodyFetch() as unknown as typeof fetch;
    const external = new AbortController();
    const pending = new NewApiClient(SITE, undefined, external.signal).getStatus();
    await flushMicrotasks();
    expect(global.fetch).toHaveBeenCalledTimes(1);

    external.abort();

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(releaseSlot).toHaveBeenCalledTimes(1);
  });

  test('timeout during body consumption releases the slot', async () => {
    jest.useFakeTimers();
    global.fetch = stalledBodyFetch() as unknown as typeof fetch;
    const pending = new NewApiClient(SITE).getStatus();
    await flushMicrotasks();
    expect(global.fetch).toHaveBeenCalledTimes(1);

    const rejected = expect(pending).rejects.toMatchObject({
      name: 'SessionNetworkError',
      message: expect.stringMatching(/超时/),
    });
    jest.advanceTimersByTime(20_000);

    await rejected;
    expect(releaseSlot).toHaveBeenCalledTimes(1);
  });

  test('keeps the existing fallback for an ordinary JSON parse failure', async () => {
    global.fetch = jest.fn(async () => ({
      ok: true,
      status: 200,
      headers: {},
      json: async () => {
        throw new SyntaxError('Unexpected end of JSON input');
      },
    } as unknown as Response)) as unknown as typeof fetch;

    await expect(new NewApiClient(SITE).getStatus()).resolves.toBeUndefined();

    expect(releaseSlot).toHaveBeenCalledTimes(1);
  });

  test('preserves queue acquisition errors without releasing an ungranted slot', async () => {
    const queueError = new Error('queue unavailable');
    jest.mocked(acquireSlot).mockRejectedValue(queueError);
    global.fetch = stalledFetch() as unknown as typeof fetch;

    await expect(new NewApiClient(SITE).getStatus()).rejects.toBe(queueError);

    expect(releaseSlot).not.toHaveBeenCalled();
    expect(global.fetch).not.toHaveBeenCalled();
  });

  test('a pre-aborted signal rejects without entering the queue', async () => {
    const external = new AbortController();
    external.abort();
    global.fetch = stalledFetch() as unknown as typeof fetch;

    await expect(
      new NewApiClient(SITE, undefined, external.signal).getStatus(),
    ).rejects.toMatchObject({ name: 'AbortError' });

    expect(acquireSlot).not.toHaveBeenCalled();
    expect(releaseSlot).not.toHaveBeenCalled();
    expect(global.fetch).not.toHaveBeenCalled();
  });

  test('queued cancellation rejects promptly and releases a late slot without sending', async () => {
    let grantSlot!: () => void;
    const slot = new Promise<void>((resolve) => {
      grantSlot = resolve;
    });
    jest.mocked(acquireSlot).mockReturnValue(slot);
    global.fetch = stalledFetch() as unknown as typeof fetch;
    const external = new AbortController();
    let rejection: unknown;
    const pending = new NewApiClient(SITE, undefined, external.signal).getStatus().catch((error) => {
      rejection = error;
    });
    await flushMicrotasks();
    expect(acquireSlot).toHaveBeenCalledWith(false);

    external.abort();
    await flushMicrotasks();
    const rejectedPromptly = rejection !== undefined;
    grantSlot();
    await pending;

    expect(rejectedPromptly).toBe(true);
    expect(rejection).toMatchObject({ name: 'AbortError' });
    expect(releaseSlot).toHaveBeenCalledTimes(1);
    expect(global.fetch).not.toHaveBeenCalled();
  });
});
