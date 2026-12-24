import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { once } from "node:events";

Object.assign(process.env, {
  VERCEL: "1", NODE_ENV: "test", SUPABASE_URL: "http://127.0.0.1:1",
  SUPABASE_SERVICE_ROLE_KEY: "fixture-only", STRIPE_SECRET_KEY: "", STRIPE_WEBHOOK_SECRET: "",
});
const app = createRequire(import.meta.url)("./server.ts").default;

test("only new purchases stop, including direct and old client requests", async t => {
  const server = app.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  const post = path => fetch("http://127.0.0.1:" + server.address().port + path, { method: "POST" });
  for (const mode of ["false", "true", "false"]) {
    process.env.MAINTENANCE_MODE = mode;
    for (const path of ["/api/checkout/session", "/api/orders", "/orders", "/checkout/session?retry=1", "/API/ORDERS/"]) {
      const r = await post(path);
      const on = mode === "true";
      assert.equal(r.status, on ? 503 : 403, path);
      assert.equal((await r.json()).error, on ? "maintenance.active" : "csrf.invalid");
      if (on) {
        assert.equal(r.headers.get("cache-control"), "no-store");
        assert.equal(r.headers.get("retry-after"), "300");
      }
    }
    for (const path of ["/api/orders/sample/confirm-return", "/api/auth/admin-login", "/api/cart/price"]) {
      assert.equal((await (await post(path)).json()).error, "csrf.invalid", path);
    }
    // With no Stripe credentials, the real webhook handler must still see the request.
    assert.equal((await (await post("/api/webhooks/stripe")).json()).error, "payment.webhookUnavailable");
  }
});
