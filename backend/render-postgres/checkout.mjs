// Server-only integration candidate. No HTTP routes are registered by this module.
import { receiveStripeCheckoutWebhook } from "../src/stripe-checkout-event.ts";

// Pass a dedicated pg.Pool or pg.Client. Writes use single statements. Conflicting bindings get a read-only recheck.
// Only call from trusted backend code after authentication and server repricing.
export function checkoutStore(db) {
  async function value(sql, args) {
    const { rows } = await db.query(sql, args);
    if (rows.length !== 1 || rows[0].result == null) throw new Error("checkout.missingResult");
    return rows[0].result;
  }

  async function processVerified(command) {
    return value(
      "SELECT public.process_stripe_checkout_event($1,$2,$3,$4,$5,$6,$7,$8,$9) AS result",
      [command.p_event_id, command.p_event_type, command.p_order_id, command.p_session_id,
       command.p_payment_intent_id, command.p_amount_total, command.p_currency,
       command.p_payment_status, command.p_session_status],
    );
  }

  return Object.freeze({
    // Accept the same server-built data as the existing create_checkout_order call.
    async reserve(customerId, { p_order, p_items, p_attempt, p_hash, p_redeem, p_capacity }) {
      if (!customerId || customerId !== p_order?.customer_id) throw new Error("auth.required");
      if (!p_attempt || !p_hash || !Array.isArray(p_items) || !p_items.length ||
          p_order.payment_status !== "pending" || p_order.payment_ref != null ||
          p_order.checkout_session_id != null || typeof p_redeem !== "boolean") {
        throw new Error("checkout.invalidReservation");
      }
      return value(
        "SELECT public.create_checkout_order($1::jsonb,$2::jsonb,$3,$4,$5,$6) AS result",
        [JSON.stringify(p_order), JSON.stringify(p_items), p_attempt, p_hash, p_redeem, p_capacity ?? null],
      );
    },

    async bind(customerId, orderId, sessionId) {
      if (!customerId || !orderId || typeof sessionId !== "string" ||
          !/^cs_[A-Za-z0-9_]{1,252}$/.test(sessionId)) {
        throw new Error("payment.sessionBindingFailed");
      }
      const args = [orderId, customerId, sessionId];
      const changed = await db.query(
        `UPDATE public.orders SET payment_ref=$3, checkout_session_id=$3
         WHERE id=$1 AND customer_id=$2 AND payment_status='pending' AND status='placed'
           AND checkout_session_id IS NULL AND (payment_ref IS NULL OR payment_ref=$3)
         RETURNING id`, args,
      );
      if (changed.rowCount === 1) return;
      // A concurrent callback may already have replaced payment_ref with the intent.
      const same = await db.query(
        `SELECT 1 FROM public.orders WHERE id=$1 AND customer_id=$2 AND checkout_session_id=$3
           AND ((payment_status='pending' AND status='placed') OR payment_status='paid')`,
        args,
      );
      if (same.rowCount !== 1) throw new Error("payment.sessionBindingFailed");
    },

    // The repository handler verifies the original bytes and retrieves the canonical
    // Checkout Session. Never expose a method for directly marking an order paid.
    webhook(raw, signature, secret, stripe, refund) {
      return receiveStripeCheckoutWebhook(raw, signature, secret, {
        stripe, process: processVerified, refund,
      });
    },
  });
}
