// Exercise actual Express routing, cookie auth, role check and readers against synthetic boundaries.
import { test, before, after } from "node:test";
import { createRequire } from "node:module";
import assert from "node:assert/strict";
const require = createRequire(import.meta.url);
Object.assign(process.env, { VERCEL: "1", NODE_ENV: "test", SUPABASE_URL: "http://127.0.0.1:1", SUPABASE_SERVICE_ROLE_KEY: "fixture-only" });
const { db } = require("../src/supabase.ts");
let active = true, checks = 0, reads = 0;
const revisions = [];
db.auth.getUser = async (token) => { checks++; return {data: {user: {id: token === "other" ? "other" : "staff"}}}; };
db.rpc = async (name, { p_revision }) => {
  assert.equal(name, "read_kitchen_order_snapshot");
  revisions.push(p_revision);
  return { data: { revision: "live-revision", orders: p_revision === "live-revision" ? null : [
    { id: "live", type: "pickup", status: "placed", payment_status: "paid", created_at: new Date().toISOString(), order_items: [] },
  ] } };
};
db.from = (table) => {
  let id = "staff";
  const query = { select: () => query, eq: (_, value) => { id = value; return query; }, order: () => query,
    maybeSingle: async () => ({data: active ? {id,role:"kitchen",active} : null}),
    limit: async () => { reads++; return {data: []}; } };
  return query;
};
const orders = require("../src/supabase-orders.ts");
require.cache[require.resolve("../src/supabase-orders.ts")].exports = {
  ...orders,
  listOrderHistory: async (query) => {
    assert.equal(query.page, 2);
    assert.equal(query.limit, 12);
    assert.equal(query.status, "completed");
    return { orders: [{ id: "history", paymentStatus: "paid", status: "completed" }], total: 13 };
  },
  listOrders: async (limit, includeActive) => {
    assert.equal(limit, 300);
    assert.equal(includeActive, true);
    reads++;
    return ["pending", "paid", "refunded", "failed"].map(paymentStatus =>
      ({ id: paymentStatus, paymentStatus, status: "placed" }));
  },
};
let server, origin;
const headers = {"x-kitchen-reader":crypto.randomUUID(),cookie:"kb_staff_session=fixture","x-session-scope":"staff",accept:"application/x-ndjson"};
before(async () => {
  server = require("../src/server.ts").default.listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

test("live snapshots and paged history use separate staff-only routes", async () => {
  const history = origin + "/api/orders/history?page=2&limit=12&status=completed";
  assert.equal((await fetch(history)).status, 403);
  const liveResponse = await fetch(origin + "/api/orders/live", { headers });
  const reader = liveResponse.body.pipeThrough(new TextDecoderStream()).getReader();
  assert.deepEqual(JSON.parse((await reader.read()).value).data.map(order => order.id), ["live"]);
  await reader.cancel();
  const unchanged = await fetch(origin + "/api/orders/live", { headers: { ...headers, accept: "application/json" } });
  assert.deepEqual((await unchanged.json()).data.map(order => order.id), ["live"]);
  assert.deepEqual(revisions, [null, "live-revision"]);
  const response = await fetch(history, { headers });
  assert.match(response.headers.get("content-type"), /application\/json/);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const { data } = await response.json();
  assert.equal(data.total, 13);
  assert.deepEqual(data.orders.map(order => order.id), ["history"]);
  const oversized = await fetch(origin + "/api/orders/history?limit=51", { headers });
  assert.equal(oversized.status, 400);
});
after(() => { server.closeAllConnections(); server.close(); });

test("anonymous denial, ordinary JSON compatibility and private paid-order snapshots", async () => {
  const url = origin + "/api/orders";
  const denied = await fetch(url, {headers:{accept:headers.accept}});
  assert.equal(denied.status, 403);
  const regular = await fetch(url, {headers:{...headers,accept:"application/json"}});
  assert.equal(regular.headers.get("cache-control"), "no-store");
  const expected = await regular.json();
  assert.deepEqual(expected.data.map(row => row.id), ["paid","refunded"]);
  const response = await fetch(url, {headers});
  assert.match(response.headers.get("cache-control"), /no-store/);
  assert.match(response.headers.get("content-type"), /ndjson/);
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  assert.deepEqual(JSON.parse((await reader.read()).value).data, expected.data);
  await reader.cancel();
});

test("JSON recovery closes only the matching upstream even when a proxy ignores disconnects", async () => {
  const url = origin + "/api/orders";
  const other = { ...headers, "x-kitchen-reader": crypto.randomUUID() };
  const first = await fetch(url, { headers });
  const reader = first.body.pipeThrough(new TextDecoderStream()).getReader();
  assert.equal(JSON.parse((await reader.read()).value).seq, 0);
  const unaffected = await Promise.all([
    fetch(url, { headers: other }),
    fetch(origin + "/api/reservations", { headers }),
    fetch(url, { headers: { ...headers, cookie: "kb_staff_session=other" } }),
  ].map(async response => {
    const stream = (await response).body.pipeThrough(new TextDecoderStream()).getReader();
    assert.equal(JSON.parse((await stream.read()).value).seq, 0);
    return stream;
  }));
  const poll = await fetch(url, { headers: { ...headers, accept: "application/json" } });
  assert.equal((await poll.json()).data.length, 2);
  assert.equal((await reader.read()).done, true);
  for (const stream of unaffected) {
    assert.equal(JSON.parse((await stream.read()).value).seq, 1);
    await stream.cancel();
  }
});

test("role removal stops the next reservation snapshot and disconnected orders stay stopped", async () => {
  const response = await fetch(origin + "/api/reservations", {headers});
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  assert.deepEqual(JSON.parse((await reader.read()).value).data, []);
  const before = [reads, checks];
  active = false;
  assert.deepEqual(JSON.parse((await reader.read()).value), {denied:true});
  assert.equal((await reader.read()).done, true);
  assert.deepEqual([reads, checks], [before[0], before[1]+1]);
});
