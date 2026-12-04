import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { after, before, test } from "node:test";

const require = createRequire(import.meta.url);
Object.assign(process.env, {
  VERCEL: "1", NODE_ENV: "test", SUPABASE_URL: "http://127.0.0.1:1", SUPABASE_SERVICE_ROLE_KEY: "fixture-only",
});
const source = require.resolve("../src/supabase.ts");
const { db: _db, ...other } = require(source);
const calls = [];
let available = true;
require.cache[source].exports = { ...other, db: {
  auth: { getUser: async token => ({ data: { user: {
    id: token, email_confirmed_at: "2026-12-04T00:00:00Z",
  } } }) },
  from(table) {
    let id;
    const query = {
      select: () => query,
      eq: (_key, value) => { id = value; return query; },
      maybeSingle: async () => ({ data: table === "staff_users"
        ? { id, username: "fixture", role: id, active: true }
        : ["customer-1", "customer-2"].includes(id) ? { id, name: "Fixture", created_at: "2026-12-04" } : null }),
    };
    return query;
  },
  rpc: async (name, params) => {
    calls.push({ name, params });
    if (!available) return { error: new Error("fixture unavailable") };
    if (name === "list_eligible_order_feedback") return { data: [{ order_id: "KB-own" }] };
    if (name === "claim_order_feedback_prompt") return { data: "KB-own" };
    if (name === "read_order_feedback") return { data: { rows: [], total: 0, average: null } };
    assert.equal(name, "submit_order_feedback");
    return { data: params.p_order_id === "KB-own" && params.p_customer_id === "customer-1" ? "saved"
      : params.p_order_id === "KB-submitted" ? "submitted" : "ineligible" };
  },
} };

const csrf = "c".repeat(43);
let server, origin;
before(async () => {
  server = require("../src/server.ts").default.listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});
after(async () => {
  server?.closeAllConnections();
  if (server) await new Promise(resolve => server.close(resolve));
});

async function request(path, { customer, staff, method = "GET", body, csrfHeader = true } = {}) {
  const cookie = `kb_csrf=${csrf}` + (customer ? `; kb_customer_session=${customer}` : "")
    + (staff ? `; kb_staff_session=${staff}` : "");
  const response = await fetch(origin + path, {
    method, headers: { cookie, "content-type": "application/json",
      ...(csrfHeader ? { "x-csrf-token": csrf } : {}), ...(staff ? { "x-session-scope": "staff" } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: await response.json(), cache: response.headers.get("cache-control") };
}

test("feedback endpoints require a confirmed customer and a CSRF token for writes", async () => {
  const url = "/api/account/feedback";
  assert.equal((await request(url)).status, 401);
  assert.equal((await request(url, { staff: "owner" })).status, 401);
  const before = calls.length;
  assert.equal((await request(url + "/KB-own", { customer: "customer-1", method: "POST", body: { rating: 5 }, csrfHeader: false })).status, 403);
  assert.equal(calls.length, before);
  const list = await request(url, { customer: "customer-1" });
  assert.equal(list.cache, "no-store");
  assert.deepEqual(list.body, { data: ["KB-own"] });
  assert.equal(calls.at(-1).params.p_customer_id, "customer-1");
});

test("feedback validates rating, Unicode length and write shape and never accepts a body customer ID", async () => {
  const url = "/api/account/feedback/KB-own";
  const post = body => request(url, { customer: "customer-1", method: "POST", body });
  const before = calls.length;
  for (const body of [{}, { rating: 0 }, { rating: 6 }, { rating: 3.5 }, { rating: "4" },
    { rating: 5, comment: "🍕".repeat(501) }, { rating: 5, comment: "a\0b" },
    { rating: 5, customerId: "customer-2" }, { rating: 5, comment: 1 }]) {
    assert.equal((await post(body)).status, 400);
  }
  assert.equal(calls.length, before);
  assert.equal((await post({ rating: 5, comment: "🍕".repeat(500) })).status, 201);
  assert.equal(calls.at(-1).params.p_customer_id, "customer-1");
  assert.equal((await post({ rating: 4 })).status, 201);
  assert.equal(calls.at(-1).params.p_comment, null);
});

test("foreign and duplicate orders are refused and tracking only requests the displayed order", async () => {
  const post = (id, customer) => request("/api/account/feedback/" + id, { customer, method: "POST", body: { rating: 4 } });
  assert.equal((await post("KB-own", "customer-2")).status, 403);
  assert.equal((await post("KB-submitted", "customer-1")).status, 409);
  const prompt = body => request("/api/account/feedback/prompt", { customer: "customer-1", method: "POST", body });
  assert.equal((await prompt({ session: "invalid" })).status, 400);
  const session = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  assert.deepEqual((await prompt({ session, trackingOrder: "KB-own" })).body, { data: { orderId: "KB-own" } });
  assert.deepEqual(calls.at(-1).params, { p_customer_id: "customer-1", p_session: session, p_tracking_order: "KB-own" });
});

test("only the owner can read the private dashboard and database failure stays on the isolated route", async () => {
  const path = "/api/admin/feedback";
  for (const auth of [{}, { customer: "customer-1" }, { staff: "kitchen" }, { staff: "manager" }]) {
    assert.equal((await request(path, auth)).status, 403);
  }
  assert.equal((await request(path + "?page=-1", { staff: "owner" })).status, 400);
  assert.deepEqual((await request(path + "?page=1", { staff: "owner" })).body, { data: { rows: [], total: 0, average: null } });
  assert.equal(calls.at(-1).params.p_page, 1);
  available = false;
  try {
    assert.equal((await request(path, { staff: "owner" })).status, 500);
    assert.equal((await request("/api/auth/session")).status, 200);
  } finally { available = true; }
});
