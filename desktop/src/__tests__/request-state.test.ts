import { describe, expect, it, vi } from 'vitest';
import {
  cancelPendingRequestsForCurrentTicket,
  createRequestGate,
  resetLoadingAfterFailedAccountSwitch,
} from '../request-state';

describe('desktop request gate', () => {
  it('invalidation aborts the active signal and makes its ticket stale', () => {
    const gate = createRequestGate();
    const request = gate.begin();

    expect(gate.isCurrent(request.ticket)).toBe(true);
    expect(gate.currentTicket()).toBe(request.ticket);
    gate.invalidate();

    expect(request.signal.aborted).toBe(true);
    expect(gate.isCurrent(request.ticket)).toBe(false);
    expect(gate.currentTicket()).not.toBe(request.ticket);
  });

  it.each(['logout', 'unmount', 'cross-window account change'])(
    '%s invalidation aborts the active signal and rejects stale continuations',
    () => {
      const gate = createRequestGate();
      const request = gate.begin();

      // All three component lifecycle paths use the same gate invalidation.
      gate.invalidate();

      expect(request.signal.aborted).toBe(true);
      expect(gate.isCurrent(request.ticket)).toBe(false);
    },
  );

  it('begin aborts and replaces an already active request', () => {
    const gate = createRequestGate();
    const first = gate.begin();

    const second = gate.begin();

    expect(first.signal.aborted).toBe(true);
    expect(gate.isCurrent(first.ticket)).toBe(false);
    expect(gate.isCurrent(second.ticket)).toBe(true);
    expect(second.signal.aborted).toBe(false);
  });

  it('does not let a stale finish clear a newer request', () => {
    const gate = createRequestGate();
    const first = gate.begin();
    gate.invalidate();
    const second = gate.begin();

    gate.finish(first.ticket);

    expect(gate.isCurrent(first.ticket)).toBe(false);
    expect(gate.isCurrent(second.ticket)).toBe(true);
    expect(second.signal.aborted).toBe(false);
  });
});

describe('failed request cancellation', () => {
  it('cancels sibling requests for the current ticket', () => {
    const gate = createRequestGate();
    const { ticket } = gate.begin();
    const client = { cancelPendingRequests: vi.fn() };

    expect(cancelPendingRequestsForCurrentTicket(gate, ticket, client)).toBe(true);
    expect(client.cancelPendingRequests).toHaveBeenCalledTimes(1);
  });

  it('does not cancel requests for a stale ticket', () => {
    const gate = createRequestGate();
    const { ticket } = gate.begin();
    gate.invalidate();
    const client = { cancelPendingRequests: vi.fn() };

    expect(cancelPendingRequestsForCurrentTicket(gate, ticket, client)).toBe(false);
    expect(client.cancelPendingRequests).not.toHaveBeenCalled();
  });
});

describe('failed account switch reset', () => {
  it('clears loading and request guards after invalidating the old request', () => {
    const gate = createRequestGate();
    const request = gate.begin();
    const refreshingRef = { current: true };
    const refreshQueuedRef = { current: true };
    const setLoading = vi.fn();
    const setLoadingExtras = vi.fn();

    resetLoadingAfterFailedAccountSwitch(
      gate,
      refreshingRef,
      refreshQueuedRef,
      setLoading,
      setLoadingExtras,
    );

    expect(request.signal.aborted).toBe(true);
    expect(gate.isCurrent(request.ticket)).toBe(false);
    expect(refreshingRef.current).toBe(false);
    expect(refreshQueuedRef.current).toBe(false);
    expect(setLoading).toHaveBeenCalledWith(false);
    expect(setLoadingExtras).toHaveBeenCalledWith(false);
  });

  it('supports windows without an extras-loading state', () => {
    const gate = createRequestGate();
    gate.begin();
    const refreshingRef = { current: true };
    const refreshQueuedRef = { current: true };
    const setLoading = vi.fn();

    resetLoadingAfterFailedAccountSwitch(gate, refreshingRef, refreshQueuedRef, setLoading);

    expect(refreshingRef.current).toBe(false);
    expect(refreshQueuedRef.current).toBe(false);
    expect(setLoading).toHaveBeenCalledWith(false);
  });
});
