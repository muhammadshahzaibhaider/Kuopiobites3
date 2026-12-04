import { applyStripeCheckoutEvent, type CheckoutDependencies } from "./stripe-checkout-event";

type Candidate = { order_id: string; session_id: string };
type Recovery = CheckoutDependencies & {
  claim: () => Promise<Candidate[]>;
  retireExpired: (candidate: Candidate) => Promise<void>;
  onError: () => void;
};

export async function recoverDuePayments(deps: Recovery) {
  for (const row of await deps.claim()) {
    try {
      const session = await deps.retrieveSession(row.session_id);
      const expired = session.status === "expired" && session.payment_status === "unpaid";
      const type = expired ? "checkout.session.expired" : "checkout.session.completed";
      const result = await applyStripeCheckoutEvent({
        id: `recovery:${type}:${row.session_id}`, type,
        data: { object: { id: row.session_id, metadata: { order_id: row.order_id } } },
      }, { retrieveSession: async () => session, process: deps.process });
      if (expired && !result.ignored && !result.effectsPending) await deps.retireExpired(row);
      if (result.effectsPending || (result.ignored && result.ignored !== "unpaidSession")) deps.onError();
    } catch { deps.onError(); }
  }
}

// Render runs a long-lived API process. Re-arm after completion so slow provider
// requests never overlap this process's next pass; DB leases cover other replicas.
export function startPaymentRecovery(deps: Recovery) {
  const tick = async () => {
    try { await recoverDuePayments(deps); } catch { deps.onError(); }
    setTimeout(tick, 30_000).unref();
  };
  setTimeout(tick, 1000).unref();
}
