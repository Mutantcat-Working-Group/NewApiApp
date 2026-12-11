import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type RateLimitModule = typeof import('../rate-limit');

let rl: RateLimitModule;

beforeEach(async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-01-01T00:00:00Z').getTime());
  vi.resetModules();
  rl = await import('../rate-limit');
});

afterEach(() => {
  vi.useRealTimers();
});

async function drain(): Promise<void> {
  for (let i = 0; i < 20; i += 1) {
    await Promise.resolve();
  }
}

describe('rate-limit queue cancellation', () => {
  it('rejects an already-aborted acquisition without queueing', async () => {
    const controller = new AbortController();
    controller.abort();
    let rejection: unknown;

    void rl.acquireSlot(true, controller.signal).catch((error: unknown) => {
      rejection = error;
    });
    await drain();

    expect(rejection).toMatchObject({ name: 'AbortError' });
    expect(rl.rateLimitStatus().waiting).toBe(false);
  });

  it('removes its abort listener when a slot is granted', async () => {
    const controller = new AbortController();
    const addListener = vi.spyOn(controller.signal, 'addEventListener');
    const removeListener = vi.spyOn(controller.signal, 'removeEventListener');

    await rl.acquireSlot(false, controller.signal);

    expect(addListener).toHaveBeenCalledTimes(1);
    expect(removeListener).toHaveBeenCalledWith('abort', addListener.mock.calls[0][1]);
    rl.releaseSlot();
  });

  it('removes a canceled critical waiter without blocking globals or spending critical budget', async () => {
    const occupied: number[] = [];
    for (let i = 0; i < 3; i += 1) {
      void rl.acquireSlot(false).then(() => occupied.push(i));
    }
    await drain();
    expect(occupied).toHaveLength(3);

    const controller = new AbortController();
    const removeListener = vi.spyOn(controller.signal, 'removeEventListener');
    let rejection: unknown;
    void rl.acquireSlot(true, controller.signal).catch((error: unknown) => {
      rejection = error;
    });
    let globalGranted = false;
    void rl.acquireSlot(false).then(() => {
      globalGranted = true;
    });
    await drain();
    expect(rl.rateLimitStatus().waiting).toBe(true);

    controller.abort();
    await drain();

    expect(rejection).toMatchObject({ name: 'AbortError' });
    expect(removeListener).toHaveBeenCalledWith('abort', expect.any(Function));
    expect(globalGranted).toBe(false);

    rl.releaseSlot();
    await drain();
    expect(globalGranted).toBe(true);

    rl.releaseSlot();
    rl.releaseSlot();
    rl.releaseSlot();
    await drain();

    const criticalGranted: number[] = [];
    for (let i = 0; i < 3; i += 1) {
      void rl.acquireSlot(true).then(() => criticalGranted.push(i));
    }
    await drain();

    expect(criticalGranted).toHaveLength(3);
    criticalGranted.forEach(() => rl.releaseSlot());
  });
});
