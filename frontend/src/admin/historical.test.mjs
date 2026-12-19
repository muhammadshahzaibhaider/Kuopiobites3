import { test } from "node:test";
import assert from "node:assert/strict";
import { isLiveQueueOrder, kitchenFeedIsStale, kitchenRead } from "./kitchen-feed.ts";
import { ticketLines } from "./ticket.ts";

test("overlapping slow polls share work and a failed reservation cannot discard an order", async () => {
  let calls = 0, resolve;
  const output = [];
  const orders = kitchenRead(() => { calls++; return new Promise((r) => { resolve = r; }); }, (value) => output.push(value));
  const reservations = kitchenRead(async () => { throw new Error("unavailable"); }, assert.fail);
  const first = orders.refresh();
  await reservations.refresh();
  const next = orders.refresh();
  assert.equal(calls, 1);
  resolve("new ticket");
  await Promise.all([first, next]);
  assert.deepEqual(output, ["new ticket"]);
});
test("an old poll cannot overwrite a kitchen action or restore data after logout", async () => {
  const waiters = [], output = [];
  const feed = kitchenRead(() => new Promise((r) => waiters.push(r)), (value) => output.push(value));
  const old = feed.refresh(); feed.invalidate();
  const current = feed.refresh();
  waiters[1]("accepted"); await current;
  waiters[0]("placed"); await old;
  assert.deepEqual(output, ["accepted"]);
});
test("an order read reports a current failure and resumes publishing on recovery", async () => {
  let next = ["existing"];
  let failures = 0;
  const snapshots = [];
  const feed = kitchenRead(async () => {
    if (!next) throw new Error("offline");
    return next;
  }, (value) => snapshots.push(value), () => failures++);
  await feed.refresh();
  next = null;
  await feed.refresh();
  assert.equal(failures, 1);
  assert.deepEqual(snapshots, [["existing"]]);
  next = ["existing", "new"];
  await feed.refresh();
  assert.deepEqual(snapshots, [["existing"], ["existing", "new"]]);
});
test("a discarded order read cannot show a stale feed warning", async () => {
  let reject;
  const feed = kitchenRead(() => new Promise((_, fail) => { reject = fail; }), assert.fail, assert.fail);
  const read = feed.refresh();
  feed.invalidate();
  reject(new Error("offline"));
  await read;
});
test("the order feed also expires when a poll remains unresolved", () => {
  assert.equal(kitchenFeedIsStale(null, false, 20_000), false);
  assert.equal(kitchenFeedIsStale(null, true, 20_000), true);
  assert.equal(kitchenFeedIsStale(5_000, false, 19_999), false);
  assert.equal(kitchenFeedIsStale(5_000, false, 20_000), true);
  assert.equal(kitchenFeedIsStale(19_999, false, 20_000), false);
});
const restaurant = { name: "Fixture", street: "Fixture street", postcode: "00000", city: "Kuopio", country: "FI" };
const order = { id: "KB-fixture", createdAt: 1, type: "pickup", customer: {}, lines: [],
  subtotal: 12.35, deliveryFee: 0, total: 10, vat: 1.19, checkoutSessionId: "cs_private", discount: { amount: 2.35 } };
for (const [state, label] of [["pending", "Maksua ei ole vahvistettu"], ["paid", "Maksettu verkossa"], ["refunded", "Hyvitetty"], ["demo_paid", "Testimaksu"]]) {
  test(`BUG-016 print uses recorded payment and VAT for ${state}`, () => {
    const text = ticketLines({ ...order, paymentStatus: state }, restaurant, () => []);
    assert.ok(text.includes(label)); assert.match(text, /ALV +1,19/);
    assert.doesNotMatch(text, /Visa|Y-tunnus|Laskun nro|Kortti:|cs_private/i);
    if (state === "pending") assert.doesNotMatch(text, /Maksettu|Kuitti/);
  });
}

test("live queue excludes cancelled, completed and refunded orders but retains every active status", () => {
  for (const status of ["placed", "accepted", "preparing", "ready"]) {
    assert.equal(isLiveQueueOrder(status), true, status);
    assert.equal(isLiveQueueOrder(status, true), false, status);
  }
  for (const status of ["completed", "cancelled"]) {
    assert.equal(isLiveQueueOrder(status), false, status);
    assert.equal(isLiveQueueOrder(status, false), false, status);
    assert.equal(isLiveQueueOrder(status, true), false, status);
  }
});
