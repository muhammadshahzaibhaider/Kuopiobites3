import type Stripe from "stripe";
import type { Order } from "./lib/types";
export type RefundOperation = { refund_id: string | null; created_at: string };
export function validateFullRefund(order: Order, refund: Stripe.Refund): void {
  const intent = typeof refund.payment_intent === "string" ? refund.payment_intent : refund.payment_intent?.id;
  if (intent !== order.paymentId || refund.amount !== Math.round(order.total * 100) || refund.currency !== "eur")
    throw new Error("payment.refundMismatch");
}
export function validateRefundEvent(order: Order, refund: Stripe.Refund): void {
  const intent = typeof refund.payment_intent === "string" ? refund.payment_intent : refund.payment_intent?.id;
  if (intent !== order.paymentId || !Number.isSafeInteger(refund.amount) || refund.amount <= 0 ||
      refund.amount > Math.round(order.total * 100) || refund.currency !== "eur")
    throw new Error("payment.refundMismatch");
}
/** Persist intent before contacting Stripe; recover lost responses before creating anything. */
export async function requestOrderRefund(order: Order, deps: {
  reserve: () => Promise<RefundOperation>;
  retrieve: (id: string) => Promise<Stripe.Refund>;
  list: () => Promise<{ data: Stripe.Refund[]; has_more: boolean }>;
  create: (amount: number) => Promise<Stripe.Refund>;
  bind: (id: string) => Promise<void>;
  record: (refund: Stripe.Refund) => Promise<void>;
}): Promise<Stripe.Refund> {
  const operation = await deps.reserve();
  const prior = await deps.list();
  if (prior.has_more) throw new Error("payment.recoveryRequired");
  const active = prior.data.filter((r) => r.status !== "failed" && r.status !== "canceled");
  for (const item of active) validateRefundEvent(order, item);
  let refund = operation.refund_id
    ? await deps.retrieve(operation.refund_id)
    : active.find((item) => item.metadata?.admin_full_refund === order.id ||
        (item.amount === Math.round(order.total * 100) && item.metadata?.order_id === order.id));
  if (refund) validateRefundEvent(order, refund);
  for (const item of active) {
    if (item.id !== refund?.id && item.status === "succeeded") await deps.record(item);
  }
  if (!refund) {
    if (active.some((item) => item.status !== "succeeded")) throw new Error("payment.refundPending");
    const remaining = Math.round(order.total * 100) - active.reduce((sum, item) => sum + item.amount, 0);
    if (remaining < 0) throw new Error("payment.refundMismatch");
    if (remaining === 0) {
      const last = active.at(-1);
      if (!last) throw new Error("payment.refundMismatch");
      return last;
    }
    // Stripe may prune an idempotency key after 24 hours. Require review of older uncertainty.
    if (Date.now() - Date.parse(operation.created_at) > 23 * 60 * 60_000)
      throw new Error("payment.recoveryRequired");
    refund = await deps.create(remaining);
    validateRefundEvent(order, refund);
    if (refund.amount !== remaining) throw new Error("payment.refundMismatch");
  }
  await deps.bind(refund.id);
  await deps.record(refund);
  return refund;
}

/** A refund can arrive before the checkout webhook. Recover the paid fact first. */
export async function reconcileRefundEvent(refund: Stripe.Refund, deps: {
  findOrder: (intent: string) => Promise<Order | null>;
  sessions: (intent: string) => Promise<Array<{ id: string; metadata: { order_id?: string } | null }>>;
  knownOrder: (id: string) => Promise<Order | null>;
  recover: (order: Order, sessionId: string) => Promise<void>;
  record: (orderId: string, refund: Stripe.Refund) => Promise<void>;
}): Promise<void> {
  const intent = typeof refund.payment_intent === "string" ? refund.payment_intent : refund.payment_intent?.id;
  if (!intent) throw new Error("payment.refundMismatch");
  let order = await deps.findOrder(intent);
  if (!order) {
    for (const session of await deps.sessions(intent)) {
      const id = session.metadata?.order_id;
      if (!id) continue;
      const known = await deps.knownOrder(id);
      if (!known) continue;
      if (known.checkoutSessionId !== session.id) throw new Error("payment.sessionBindingFailed");
      await deps.recover(known, session.id);
      order = await deps.findOrder(intent);
      if (!order) throw new Error("payment.processingFailed");
      break;
    }
  }
  if (!order) return; // Refund belongs to another application in the same Stripe account.
  validateRefundEvent(order, refund);
  await deps.record(order.id, refund);
}
