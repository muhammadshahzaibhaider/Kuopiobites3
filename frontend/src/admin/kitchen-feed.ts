import type { OrderStatus } from "../lib/types";

/** The staff feed includes history; only non-terminal, non-refunded orders belong in the live queue. */
export function isLiveQueueOrder(status: OrderStatus, refunded?: boolean) {
  return status !== "completed" && status !== "cancelled" && !refunded;
}

export function kitchenFeedIsStale(lastSuccess: number | null, failed: boolean, now: number) {
  return failed || (lastSuccess !== null && now - lastSuccess >= 15_000);
}

/** Each kitchen feed can finish even when the other one is stalled. Discard
 * reads started before a successful mutation, logout or navigation. */
export function kitchenRead<T>(load: (() => Promise<T>) & { reset?: () => void }, publish: (value: T) => void, onFailure?: (error: unknown) => void) {
  let generation = 0;
  let pending: Promise<void> | undefined;
  return {
    refresh() {
      if (!pending) {
        const started = generation;
        pending = load().then((value) => {
          if (started === generation) publish(value);
        }).catch((error: unknown) => {
          // Keep the last good result while the next poll retries.
          if (started === generation) onFailure?.(error);
        }).finally(() => {
          if (started === generation) pending = undefined;
        });
      }
      return pending;
    },
    invalidate() {
      generation++;
      load.reset?.();
      pending = undefined;
    },
  };
}
