export type RequestLease = {
  ticket: number;
  signal: AbortSignal;
};

export type RequestGate = {
  begin: () => RequestLease;
  invalidate: () => void;
  currentTicket: () => number;
  isCurrent: (ticket: number) => boolean;
  finish: (ticket: number) => void;
};

/** Keeps request identity and cancellation in one small, testable object. */
export function createRequestGate(): RequestGate {
  let ticket = 0;
  let controller: AbortController | null = null;

  const invalidate = () => {
    ticket += 1;
    controller?.abort();
    controller = null;
  };

  return {
    begin: () => {
      if (controller) invalidate();
      controller = new AbortController();
      return { ticket, signal: controller.signal };
    },
    invalidate,
    currentTicket: () => ticket,
    isCurrent: (candidate) => candidate === ticket,
    finish: (finishedTicket) => {
      if (finishedTicket === ticket) {
        controller = null;
      }
    },
  };
}

type PendingRequestClient = { cancelPendingRequests: () => void };

/** Cancels sibling requests only while their ticket still owns the gate. */
export function cancelPendingRequestsForCurrentTicket(
  gate: RequestGate,
  ticket: number,
  client: PendingRequestClient | null,
): boolean {
  if (!gate.isCurrent(ticket)) {
    return false;
  }
  client?.cancelPendingRequests();
  return true;
}

type BooleanRef = { current: boolean };

/** A failed switch must not leave the previous request's spinner or guards behind. */
export function resetLoadingAfterFailedAccountSwitch(
  gate: RequestGate,
  refreshingRef: BooleanRef,
  refreshQueuedRef: BooleanRef,
  setLoading: (loading: boolean) => void,
  setLoadingExtras?: (loading: boolean) => void,
): void {
  gate.invalidate();
  refreshingRef.current = false;
  refreshQueuedRef.current = false;
  setLoading(false);
  setLoadingExtras?.(false);
}
