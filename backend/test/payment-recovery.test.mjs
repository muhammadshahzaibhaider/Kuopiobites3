import assert from "node:assert/strict";
import { test } from "node:test";
import { recoverDuePayments } from "../src/payment-recovery.ts";

test("recovery independently verifies stored sessions; one failed read cannot block a later paid order", async () => {
  const scenarios = ["unavailable", "open", "paid", "mismatch", "expired", "async", "duplicate"];
  const processed = [], retired = [];
  let errors = 0;
  await recoverDuePayments({
    claim: async () => scenarios.map(id => ({ order_id: id, session_id: "cs_" + id })),
    retrieveSession: async id => {
      const key = id.slice(3);
      if (key === "unavailable") throw Error("provider unavailable");
      return { id, metadata:{order_id:key === "mismatch" ? "different-order" : key}, amount_total:1000,
        currency:"eur", payment_intent:"pi_example", status:key === "expired" ? "expired" : key === "open" ? "open" : "complete",
        payment_status:["expired","open","async"].includes(key) ? "unpaid" : "paid" };
    },
    process: async command => { processed.push(command); return {received:true,duplicate:command.p_order_id === "duplicate"}; },
    retireExpired: async row => retired.push(row.order_id),
    onError: () => { errors++; },
  });
  assert.deepEqual(processed.map(row => row.p_order_id), ["paid","expired","duplicate"]);
  assert.equal(processed[0].p_payment_status,"paid");
  assert.equal(processed[1].p_event_type,"checkout.session.expired");
  assert.deepEqual(retired,["expired"]);
  assert.equal(errors,2);
});
