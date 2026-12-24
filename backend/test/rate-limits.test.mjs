import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { once } from "node:events";
import { test } from "node:test";

const require = createRequire(import.meta.url);
Object.assign(process.env, {
  NODE_ENV: "test", VERCEL: "1", API_RATE_MAX: "9", KITCHEN_RATE_MAX: "2", LOGIN_RATE_MAX: "2", LOGIN_MAX_ATTEMPTS: "10",
  SUPABASE_URL: "http://127.0.0.1:1", SUPABASE_SERVICE_ROLE_KEY: "fixture-only",
});
let authReads = 0;
let passwordChecks = 0;
const staff = { id: "fixture", email: "owner@example.invalid", username: "owner", role: "owner" };
const authId = require.resolve("../src/auth.ts");
const supabaseId = require.resolve("../src/supabase.ts");
const securityId = require.resolve("../src/security.ts");
const auth = require(authId);
const db = require(supabaseId);
require.cache[authId].exports = {
  ...auth,
  readAuth: (_req, _res, next) => { authReads++; next(); },
  staffRow: async () => staff,
};
require.cache[supabaseId].exports = {
  ...db,
  logActivity: () => {},
  authClient: () => ({ auth: { signInWithPassword: async ({ password }) => {
    passwordChecks++;
    return password === "valid-fixture" ? {
      data: { user: { id: staff.id }, session: { access_token: "staff-fixture", refresh_token: "refresh-fixture" } }, error: null,
    } : { data: { user: null, session: null }, error: { status: 400 } };
  } } }),
};
const security = require(securityId);
require.cache[securityId].exports = { ...security, csrfMatches: () => true };

test("login failures are scoped by route and the general ceiling runs before session lookup", async () => {
  const app = require("../src/server.ts").default;
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  const login = (path, body) => fetch(`${origin}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  try {
    for (let i = 0; i < 3; i++) {
      const result = await login("/api/auth/admin-login", { username: "owner", password: "valid-fixture" });
      assert.equal(result.status, 200);
      await result.json();
    }
    for (let i = 0; i < 2; i++) {
      const result = await login("/api/auth/login", { email: "customer@example.invalid", pass: "wrong-fixture" });
      assert.equal(result.status, 401);
      await result.json();
    }
    const before = { authReads, passwordChecks };
    const blockedCustomer = await login("/api/auth/login", { email: "customer@example.invalid", pass: "wrong-fixture" });
    assert.equal(blockedCustomer.status, 429);
    assert.equal(blockedCustomer.headers.get("cache-control"), "no-store");
    assert.deepEqual({ authReads, passwordChecks }, before);

    const unaffectedStaff = await login("/api/auth/admin-login", { username: "owner", password: "valid-fixture" });
    assert.equal(unaffectedStaff.status, 200);
    for (let i = 0; i < 2; i++) assert.equal((await fetch(`${origin}/api/auth/session`)).status, 200);
    const readsAtLimit = authReads;
    assert.equal((await fetch(`${origin}/api/auth/session`)).status, 429);
    assert.equal(authReads, readsAtLimit);
    assert.equal((await fetch(`${origin}/api/orders/live`)).status, 403);
    assert.equal((await fetch(`${origin}/api/orders`)).status, 403);
    assert.equal((await fetch(`${origin}/api/orders/live`)).status, 429);
    assert.equal(authReads, readsAtLimit + 2);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
