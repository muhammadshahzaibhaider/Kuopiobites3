import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
Object.assign(process.env, { NODE_ENV: "test", SUPABASE_URL: "http://127.0.0.1:1", SUPABASE_SERVICE_ROLE_KEY: "fixture-only" });
const { db } = require("../src/supabase.ts");
const { readAuth } = require("../src/auth.ts");

test("staff auth outage is a temporary failure, invalid credentials go to the authorization gate", async () => {
  for (const path of ["/api/orders", "/api/orders/live", "/api/orders/history", "/api/reservations"]) {
    for (const status of [0, 400, 401, 403, 429, 503]) {
      db.auth.getUser = async () => ({ data: { user: null }, error: { status } });
      const req = { method: "GET", path, headers: { cookie: "kb_staff_session=fixture", "x-session-scope": "staff" } };
      let result;
      const res = { status(code) { result = code; return this; }, json() {} };
      await readAuth(req, res, (error) => { assert.ifError(error); result = "gate"; });
      assert.equal(result, [400, 401, 403].includes(status) ? "gate" : 503, `${path} at ${status}`);
      assert.equal(req.auth, null);
    }
  }
});

test("temporary identity failure does not block staff logout and cookie cleanup", async () => {
  db.auth.getUser = async () => ({ data: { user: null }, error: { status: 503 } });
  const req = { method: "POST", path: "/api/auth/logout", headers: { cookie: "kb_staff_session=fixture", "x-session-scope": "staff" } };
  let continued = false;
  await readAuth(req, {}, (error) => { assert.ifError(error); continued = true; });
  assert.equal(continued, true);
});
