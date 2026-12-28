import assert from "node:assert/strict";
import { once } from "node:events";
import { createRequire } from "node:module";
import { test } from "node:test";

const require = createRequire(import.meta.url);
Object.assign(process.env, {
  NODE_ENV: "test", VERCEL: "1", SUPABASE_URL: "http://127.0.0.1:1",
  SUPABASE_SERVICE_ROLE_KEY: "fixture-only", AUTH_RATE_MAX: "30",
});
const auth = require("../src/auth.ts");
const db = require("../src/supabase.ts");
const security = require("../src/security.ts");
const email = "customer@example.invalid";
const form = { email, name: "Fixture", pass: "Example123" };
let signup, login, reads = 0;
const requests = [];
require.cache[require.resolve("../src/auth.ts")].exports = {
  ...auth,
  customerRow: async id => {
    reads++;
    return { id, email, name: "Private profile", addresses: "[]" };
  },
};
require.cache[require.resolve("../src/supabase.ts")].exports = {
  ...db,
  authClient: () => ({ auth: {
    signUp: async () => signup,
    signInWithPassword: async () => login,
    resetPasswordForEmail: async (address, options) => {
      requests.push([address, new URL(options.redirectTo).pathname]);
      return { data: {}, error: null };
    },
  } }),
};
require.cache[require.resolve("../src/security.ts")].exports = { ...security, csrfMatches: () => true };

test("signup never discloses a profile without a session and recovery requires a separate request", async t => {
  const server = require("../src/server.ts").default.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const post = (path, body) => fetch(`http://127.0.0.1:${server.address().port}/api/auth/${path}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const user = { id: "fixture-id", email };
  const session = { access_token: "fixture-access", refresh_token: "fixture-refresh" };
  for (signup of [
    { data: { user, session: null }, error: null },
    { data: { user: { ...user, identities: [] }, session: null }, error: null },
    ...["user_already_exists", "email_exists"].map(code => ({ data: { user: null, session: null }, error: { code } })),
  ]) {
    const res = await post("register", form);
    assert.equal(res.status, 201);
    assert.deepEqual(await res.json(), { data: { needsConfirmation: true } });
    assert.equal(res.headers.getSetCookie().every(c => c.startsWith("kb_csrf=")), true);
  }
  assert.equal(reads, 0);
  assert.deepEqual(requests, []);
  const recovery = await post("forgot-password", { email });
  assert.deepEqual(await recovery.json(), { data: { ok: true } });
  assert.deepEqual(requests, [[email, "/auth/reset"]]);
  const invalid = await post("reset-password", { email, next: form.pass });
  assert.equal(invalid.status, 400);
  signup = { data: { user: null, session: null }, error: { code: "weak_password", status: 422 } };
  assert.equal((await post("register", form)).status, 400);
  signup = login = { data: { user: null, session: null }, error: { code: "unexpected_failure", status: 500 } };
  for (const [path, body] of [["register", form], ["login", { email, pass: form.pass }]]) {
    const res = await post(path, body);
    assert.equal(res.status, 503);
    assert.equal((await res.json()).error, "auth.unavailable");
  }
  assert.equal(reads, 0);
  signup = { data: { user, session }, error: null };
  const signedIn = await post("register", form);
  assert.equal(signedIn.status, 201);
  const result = (await signedIn.json()).data;
  assert.equal(result.user.id, user.id);
  assert.equal(result.needsConfirmation, false);
  assert.equal(reads, 1);
});
