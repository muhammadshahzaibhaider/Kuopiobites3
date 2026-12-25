import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { after, before, test } from "node:test";
Object.assign(process.env, { VERCEL: "1", NODE_ENV: "test", SUPABASE_URL: "http://127.0.0.1:1",
  SUPABASE_SERVICE_ROLE_KEY: "fixture-only", STRIPE_SECRET_KEY: "sk_test_fixture" });
const require = createRequire(import.meta.url);
const dbModule = require.resolve("../src/supabase.ts");
const until = new Date(Date.now() + 3600_000).toISOString();
const existing = require(dbModule);
let writes = 0;
let previousAttempt = null;
let providerCreates = 0;
const stripeId = require.resolve("stripe");
require(stripeId);
require.cache[stripeId].exports = class {
  checkout = { sessions: { create: async () => { providerCreates++; throw Error("Unexpected new Stripe session"); } } };
};
const ordersId = require.resolve("../src/supabase-orders.ts");
const orders = require(ordersId);
require.cache[ordersId].exports = { ...orders, getOrder: async () => ({
  id:"prior-order", createdAt:Date.now(), paymentStatus:"pending", customer:{}, lines:[], total:10
}) };

require.cache[dbModule].exports = { ...existing, logActivity() {}, db: {
  auth: { getUser: async id => ({ data: { user: { id } } }) },
  from(name) {
    const read = {
      select: () => read, eq: (_column, id) => { read.id = id; return read; },
      single: async () => ({ data: { closed_until: until } }),
      maybeSingle: async () => ({ data: name === "staff_users" ? { id: read.id, role: read.id, active: true } : previousAttempt }),
    };
    return read;
  },
  async rpc(name, args) {
    assert.equal(name, "set_store_closure"); writes++;
    return { data: args.p_mode === "reopen" ? null : until };
  }
}};
const logicModule = require.resolve("../src/logic.ts");
const logic = require(logicModule);
require.cache[logicModule].exports = { ...logic, loadSettings: async () => ({ paused: false, closedUntil: until }) };
const authModule = require.resolve("../src/auth.ts");
const auth = require(authModule);
require.cache[authModule].exports = { ...auth, requireCustomer(req, _res, next) {
  req.auth = { scope:"customer", sub:"fixture" }; req.customer = {}; next();
} };
const app = require("../src/server.ts").default;
let server, origin;
before(async () => {
  server = app.listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});
after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
function headers(role) {
  const token = "x".repeat(40);
  return { "content-type":"application/json", "x-session-scope":"staff", "x-csrf-token":token,
    cookie: "kb_csrf="+token+"; kb_staff_session="+role };
}
test("only an owner can change closure, and the public snapshot contains no staff fields", async () => {
  const snapshot = await fetch(origin+"/api/store-closure");
  assert.equal(snapshot.headers.get("cache-control"),"no-store");
  const { data } = await snapshot.json();
  assert.deepEqual(Object.keys(data).sort(), ["serverTime","until"]);
  for (const role of ["kitchen","manager","unknown","owner"]) {
    const result = await fetch(origin+"/api/store-closure", { method:"PUT", headers:headers(role),
      body:JSON.stringify({ expected:until, change:{mode:"reopen"} }) });
    assert.equal(result.status,role === "owner" ? 200 : 403);
  }
  assert.equal(writes,1);
});
test("checkout route rejects a new immediate or scheduled order before Stripe", async () => {
  for (const scheduled of [undefined,{date:"2031-03-30",time:"12:00"}]) {
    const body = { attemptId:"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", type:"pickup", total:10, scheduled,
      customer:{name:"Fixture",email:"fixture@example.invalid",phone:"0401234567"},
      lines:[{key:"fixture",itemId:"pizza",variantLabel:"Med",qty:1,unitPrice:10,options:[]}] };
    const res = await fetch(origin+"/api/checkout/session",{method:"POST",headers:headers("fixture"),body:JSON.stringify(body)});
    assert.equal((await res.json()).error,"order.temporarilyClosed");
    assert.equal(res.status,400);
  }
});

test("a reserved order without a Stripe session cannot start a new checkout during closure", async () => {
  const body = { attemptId:"bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", type:"pickup", total:10,
    customer:{name:"Fixture",email:"fixture@example.invalid",phone:"0401234567"},
    lines:[{key:"fixture",itemId:"pizza",variantLabel:"Med",qty:1,unitPrice:10,options:[]}] };
  const parsed = require("../src/schemas.ts").customerOrderSchema.parse(body);
  previousAttempt = { id:"prior-order", checkout_request_hash:require("../src/checkout-attempt.ts").checkoutFingerprint({...parsed,total:0}) };
  try {
    const res = await fetch(origin+"/api/checkout/session",{method:"POST",headers:headers("fixture"),body:JSON.stringify(body)});
    assert.equal((await res.json()).error,"order.temporarilyClosed");
    assert.equal(providerCreates,0);
  } finally { previousAttempt = null; }
});
