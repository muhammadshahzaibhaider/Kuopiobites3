import { deepStrictEqual } from "node:assert";

const base = process.env.SECURITY_CHECK_BASE || "http://localhost:4000";
const orderId = process.env.SECURITY_CHECK_ORDER_ID || "";
const jar = new Map();

function saveCookies(response) {
  const values = response.headers.getSetCookie?.() || [];
  for (const value of values) jar.set(value.split(";", 1)[0].split("=", 1)[0], value.split(";", 1)[0].split("=", 2)[1]);
}
function cookieHeader() { return [...jar].map(([key, value]) => `${key}=${value}`).join("; "); }
async function call(path, { method = "GET", body, staff = false, csrf = method !== "GET" } = {}) {
  if (csrf && !jar.has("kb_csrf")) await call("/api/auth/csrf", { csrf: false });
  const headers = { accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }), ...(staff ? { "x-session-scope": "staff" } : {}), ...(csrf && jar.has("kb_csrf") ? { "x-csrf-token": jar.get("kb_csrf") } : {}) };
  const response = await fetch(base + path, { method, headers: { ...headers, cookie: cookieHeader() }, body: body === undefined ? undefined : JSON.stringify(body) });
  saveCookies(response);
  return { status: response.status, json: await response.json().catch(() => ({})) };
}
function assert(condition, message) { if (!condition) throw new Error(message); }

const health = await call("/api/health", { csrf: false });
assert(health.status === 200, `health ${health.status}`);
const items = await call("/api/items", { csrf: false });
const item = items.json.data.find((candidate) => candidate.id === "specials-3") || items.json.data.find((candidate) => candidate.prices?.length && candidate.availability?.mode !== "preorder_only");
assert(item, "no stable test item");
const line = { key: "security-check", itemId: item.id, name: "attacker supplied name", variantLabel: item.prices[0].label, qty: 1, unitPrice: 0, options: [] };
const priced = await call("/api/cart/price", { method: "POST", body: { lines: [line], type: "pickup", lang: "en" } });
assert(priced.status === 200, `price status ${priced.status}`);
assert(priced.json.data.total > 0 && priced.json.data.total !== 0, "server accepted/took zero price");
assert(priced.json.data.lines[0].unitPrice !== 0, "client unit price was trusted");
const quote = { lines: [line], type: "pickup", lang: "en" };
const legacy = await call("/api/cart/price", { method: "POST", body: { ...quote, lines: [{ ...line, unknown: true }] } });
assert(legacy.status === 200, "legacy quote line was rejected");
deepStrictEqual(legacy.json.data, priced.json.data, "extra line metadata affected the server quote");
const unknown = await call("/api/cart/price", { method: "POST", body: { ...quote, unknown: true } });
assert(unknown.status === 400 && unknown.json.error === "validation.failed", "unknown quote envelope key was accepted");

if (orderId) {
  // Use a pre-seeded pending order belonging to another fixture customer.
  // Exercise the real read-only tracking route without creating or deleting accounts.
  const session = process.env.SECURITY_CHECK_CUSTOMER_SESSION;
  assert(session && ["127.0.0.1", "localhost", "[::1]"].includes(new URL(base).hostname),
    "ownership check requires a loopback API and an isolated customer session");
  jar.set("kb_customer_session", encodeURIComponent(session));
  const identity = await call("/api/auth/session");
  assert(identity.status === 200 && identity.json.data?.user?.id, "fixture customer is not signed in");
  const forbidden = await call(`/api/orders/${encodeURIComponent(orderId)}`);
  assert(forbidden.status === 403 && forbidden.json.error === "auth.forbidden", "foreign pending order was accessible");
}

console.log(JSON.stringify({ ok: true, checks: ["health", "server repricing", "ignored legacy line metadata", "strict quote envelope", ...(orderId ? ["cross-customer order ownership"] : ["ownership check skipped: SECURITY_CHECK_ORDER_ID not set"])] }));
