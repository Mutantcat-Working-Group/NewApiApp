import { fetch as tauriFetch } from '@tauri-apps/plugin-http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NewApiClient } from '../api';
import { acquireSlot, releaseSlot } from '../rate-limit';

vi.mock('@tauri-apps/plugin-http', () => ({ fetch: vi.fn() }));
vi.mock('../rate-limit', () => ({
  acquireSlot: vi.fn().mockResolvedValue(undefined),
  noteLimited: vi.fn(),
  noteServed: vi.fn(),
  releaseSlot: vi.fn(),
}));

const SITE = 'https://relay.example';

function abortError(): Error {
  const error = new Error('The operation was aborted');
  error.name = 'AbortError';
  return error;
}

function makeResponse(): Response {
  return {
    ok: true,
    status: 200,
    headers: {},
    json: async () => ({ success: true, data: {} }),
  } as unknown as Response;
}

function stalledFetch() {
  let resolveFetch!: (response: Response) => void;
  let rejectFetch!: (error: Error) => void;
  const promise = new Promise<Response>((resolve, reject) => {
    resolveFetch = resolve;
    rejectFetch = reject;
  });
  const fetchMock = vi.fn((_url: RequestInfo | URL, init?: RequestInit) => {
    const signal = init?.signal;
    if (signal?.aborted) {
      rejectFetch(abortError());
    } else {
      signal?.addEventListener('abort', () => rejectFetch(abortError()), { once: true });
    }
    return promise;
  });
  return { fetchMock, promise, resolveFetch };
}

describe('NewApiClient request cancellation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('window', { setTimeout, clearTimeout });
    vi.stubGlobal('localStorage', {
      getItem: vi.fn(() => null),
      setItem: vi.fn(),
      removeItem: vi.fn(),
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('aborts an in-flight request from the constructor signal and releases its slot', async () => {
    const { fetchMock, resolveFetch } = stalledFetch();
    vi.mocked(tauriFetch).mockImplementation(fetchMock);
    const external = new AbortController();
    const pending = new NewApiClient(SITE, undefined, external.signal).getStatus();
    await vi.waitFor(() => expect(tauriFetch).toHaveBeenCalledTimes(1));
    const requestSignal = vi.mocked(tauriFetch).mock.calls[0][1]?.signal as AbortSignal;

    try {
      external.abort();
      expect(requestSignal.aborted).toBe(true);
      await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
      expect(releaseSlot).toHaveBeenCalledTimes(1);
    } finally {
      resolveFetch(makeResponse());
      await pending.catch(() => undefined);
    }
  });

  it('preserves the internal timeout and releases its slot', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('window', { setTimeout, clearTimeout });
    const { fetchMock, resolveFetch } = stalledFetch();
    vi.mocked(tauriFetch).mockImplementation(fetchMock);
    const pending = new NewApiClient(SITE).getStatus();
    await vi.advanceTimersByTimeAsync(0);
    expect(tauriFetch).toHaveBeenCalledTimes(1);

    try {
      const rejected = expect(pending).rejects.toThrow('请求超时，请检查网络');
      await vi.advanceTimersByTimeAsync(20_000);
      await rejected;
      expect(releaseSlot).toHaveBeenCalledTimes(1);
    } finally {
      resolveFetch(makeResponse());
      await pending.catch(() => undefined);
    }
  });

  it('cancelPendingRequests aborts an in-flight request and releases its slot', async () => {
    const { fetchMock, resolveFetch } = stalledFetch();
    vi.mocked(tauriFetch).mockImplementation(fetchMock);
    const client = new NewApiClient(SITE);
    const pending = client.getStatus();
    await vi.waitFor(() => expect(tauriFetch).toHaveBeenCalledTimes(1));
    const requestSignal = vi.mocked(tauriFetch).mock.calls[0][1]?.signal as AbortSignal;

    try {
      client.cancelPendingRequests();
      expect(requestSignal.aborted).toBe(true);
      await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
      expect(releaseSlot).toHaveBeenCalledTimes(1);
    } finally {
      resolveFetch(makeResponse());
      await pending.catch(() => undefined);
    }
  });

  it('preserves queue acquisition errors without releasing an ungranted slot', async () => {
    const queueError = new Error('queue unavailable');
    vi.mocked(acquireSlot).mockRejectedValue(queueError);

    await expect(new NewApiClient(SITE).getStatus()).rejects.toBe(queueError);

    expect(releaseSlot).not.toHaveBeenCalled();
    expect(tauriFetch).not.toHaveBeenCalled();
  });

  it('a pre-aborted signal rejects without entering the queue', async () => {
    const external = new AbortController();
    external.abort();

    await expect(
      new NewApiClient(SITE, undefined, external.signal).getStatus(),
    ).rejects.toMatchObject({ name: 'AbortError' });

    expect(acquireSlot).not.toHaveBeenCalled();
    expect(releaseSlot).not.toHaveBeenCalled();
    expect(tauriFetch).not.toHaveBeenCalled();
  });

  it('queued cancellation rejects promptly and releases a late slot without sending', async () => {
    let grantSlot!: () => void;
    const slot = new Promise<void>((resolve) => {
      grantSlot = resolve;
    });
    vi.mocked(acquireSlot).mockReturnValue(slot);
    const external = new AbortController();
    let rejection: unknown;
    const pending = new NewApiClient(SITE, undefined, external.signal).getStatus().catch((error) => {
      rejection = error;
    });
    await vi.waitFor(() => expect(acquireSlot).toHaveBeenCalledWith(false));

    external.abort();
    for (let i = 0; i < 20; i += 1) {
      await Promise.resolve();
    }
    const rejectedPromptly = rejection !== undefined;
    grantSlot();
    await pending;

    expect(rejectedPromptly).toBe(true);
    expect(rejection).toMatchObject({ name: 'AbortError' });
    expect(releaseSlot).toHaveBeenCalledTimes(1);
    expect(tauriFetch).not.toHaveBeenCalled();
  });
});
