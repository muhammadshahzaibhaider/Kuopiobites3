import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { after, before, test } from "node:test";

const require = createRequire(import.meta.url);
const storefront = "https://storefront.example.invalid";
const callback = "/api/auth/google/callback";
const verifierName = "__Host-kb_google_pkce";
const identity = {
  id: "e070dd3b-5550-41a9-8e69-4aea471d905c", email: "customer@example.invalid",
  email_confirmed_at: "2026-01-01T00:00:00Z", user_metadata: { full_name: "Google Customer" },
};
const session = { access_token: "test-access", refresh_token: "test-refresh", expires_in: 3600, user: identity };
const challengeFor = verifier => createHash("sha256").update(verifier).digest("base64url");
const pendingCodes = new Map();
let backend, backendOrigin, profile, tokenRequests = 0;
let profileAvailable = true;

const provider = createServer(async (req, res) => {
  const path = new URL(req.url, "http://localhost");
  function json(status, data) {
    res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(data));
  }
  if (req.method === "POST" && path.pathname === "/auth/v1/token" && path.searchParams.get("grant_type") === "pkce") {
    tokenRequests++;
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const { auth_code: code, code_verifier: verifier } = JSON.parse(Buffer.concat(chunks));
    if (!verifier || pendingCodes.get(code) !== challengeFor(verifier)) return json(400, { code: "bad_code_verifier" });
    pendingCodes.delete(code);
    return json(200, session);
  }
  if (path.pathname === "/auth/v1/user" && req.headers.authorization === "Bearer test-access") return json(200, identity);
  if (path.pathname === "/auth/v1/logout" && req.headers.authorization === "Bearer test-access") return res.writeHead(204).end();
  if (path.pathname === "/auth/v1/verify" && req.method === "POST") return json(200, session);
  if (path.pathname === "/rest/v1/customers") {
    if (req.method === "POST") {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      if (!profileAvailable) return json(503, { code: "fixture_outage", message: "database unavailable" });
      if (!profile) profile = { ...JSON.parse(Buffer.concat(chunks)), created_at: 1 };
      return res.writeHead(201).end();
    }
    if (req.method === "GET" && path.searchParams.get("id") === `eq.${identity.id}`) return json(200, profile ? [profile] : []);
  }
  return json(404, { error: "fixture route missing" });
});

before(async () => {
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  Object.assign(process.env, {
    NODE_ENV: "production", VERCEL: "1", PUBLIC_WEB_URL: storefront, PUBLIC_API_URL: "https://api.example.invalid",
    CORS_ORIGINS: storefront, SUPABASE_URL: `http://127.0.0.1:${provider.address().port}`,
    SUPABASE_SERVICE_ROLE_KEY: "fixture-key", STRIPE_SECRET_KEY: "", ALLOW_DEMO_PAYMENTS: "false",
    CUSTOMER_COOKIE_NAME: "kb_customer_session", CSRF_COOKIE_NAME: "kb_csrf", API_RATE_MAX: "100",
  });
  backend = require("../src/server.ts").default.listen(0, "127.0.0.1");
  await once(backend, "listening");
  backendOrigin = `http://127.0.0.1:${backend.address().port}`;
});

after(async () => {
  for (const server of [backend, provider]) {
    server?.closeAllConnections();
    if (server?.listening) await new Promise(resolve => server.close(resolve));
  }
});

function request(path, { method = "GET", cookie, body, csrf } = {}) {
  const headers = { "x-forwarded-proto": "https" };
  if (cookie) headers.cookie = cookie;
  if (body) headers["content-type"] = "application/json";
  if (csrf) headers["x-csrf-token"] = csrf;
  return fetch(backendOrigin + path, { redirect: "manual", method, headers, body: JSON.stringify(body) });
}

async function start(code) {
  const response = await request("/api/auth/google");
  assert.equal(response.status, 302);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const location = new URL(response.headers.get("location"));
  assert.equal(location.pathname, "/auth/v1/authorize");
  assert.equal(location.searchParams.get("provider"), "google");
  assert.equal(location.searchParams.get("redirect_to"), storefront + callback);
  assert.equal(location.searchParams.get("code_challenge_method"), "s256");
  const cookie = response.headers.getSetCookie().find(value => value.startsWith(`${verifierName}=`));
  assert.match(cookie, /Max-Age=900; Path=\/; Expires=.*; HttpOnly; Secure; SameSite=Lax/);
  assert.doesNotMatch(cookie, /Domain=/i);
  const cookiePair = cookie.split(";", 1)[0];
  const challenge = location.searchParams.get("code_challenge");
  assert.equal(challengeFor(cookiePair.slice(verifierName.length + 1)), challenge);
  pendingCodes.set(code, challenge);
  return cookiePair;
}

test("new and returning Google customers land directly in their account with a customer-only session", async () => {
  for (const code of ["first-sign-in", "returning-sign-in"]) {
    const verifier = await start(code);
    const response = await request(`${callback}?code=${code}`, { cookie: verifier });
    assert.equal(response.status, 303);
    assert.equal(response.headers.get("location"), "/account");
    assert.equal(response.headers.get("referrer-policy"), "no-referrer");
    const cookies = response.headers.getSetCookie();
    assert.match(cookies.join("\n"), /__Host-kb_google_pkce=;.*HttpOnly; Secure; SameSite=Lax/);
    assert.match(cookies.join("\n"), /kb_customer_session=.*HttpOnly; SameSite=Lax; Secure/);
    assert.match(cookies.join("\n"), /kb_customer_refresh=.*HttpOnly; SameSite=Lax; Secure/);
    assert.doesNotMatch(cookies.join("\n"), /kb_staff_/);
    const customerCookies = cookies.filter(value => value.startsWith("kb_")).map(value => value.split(";", 1)[0]).join("; ");
    const readSession = await request("/api/auth/session", { cookie: customerCookies });
    const data = (await readSession.json()).data;
    assert.equal(data.user.id, identity.id);
    assert.equal(data.user.name, code === "first-sign-in" ? "Google Customer" : "Edited profile name");
    assert.equal(data.role, null);
    profile.name = "Edited profile name";
  }
});

test("cancelled, missing, mismatched and used OAuth proof return a retry with no new session", async () => {
  const verifier = await start("unused-code");
  const first = tokenRequests;
  for (const [query, cookie, status] of [
    ["?error=access_denied", verifier, "cancelled"], ["?code=unused-code", undefined, "failed"], ["", verifier, "failed"],
  ]) {
    const response = await request(callback + query, { cookie });
    assert.equal(response.status, 303);
    assert.equal(response.headers.get("location"), `/account?google=${status}#`);
    assert.doesNotMatch(response.headers.getSetCookie().join("\n"), /kb_customer_/);
  }
  assert.equal(tokenRequests, first);
  const otherVerifier = await start("other-code");
  for (const query of ["?code=unused-code", "?code=first-sign-in"]) {
    const response = await request(callback + query, { cookie: otherVerifier });
    assert.equal(response.headers.get("location"), "/account?google=failed#");
    assert.doesNotMatch(response.headers.getSetCookie().join("\n"), /kb_customer_/);
  }
  assert.equal(tokenRequests, first + 2);
});

test("profile provisioning failure returns a retry without issuing a customer session", async () => {
  const verifier = await start("profile-outage");
  profileAvailable = false;
  try {
    const response = await request(`${callback}?code=profile-outage`, { cookie: verifier });
    assert.equal(response.headers.get("location"), "/account?google=failed#");
    assert.doesNotMatch(response.headers.getSetCookie().join("\n"), /kb_customer_/);
  } finally {
    profileAvailable = true;
  }
});

test("email confirmation still establishes its own session and customer logout clears it", async () => {
  const csrfResponse = await request("/api/auth/csrf");
  const { data: { csrfToken } } = await csrfResponse.json();
  const csrfCookie = csrfResponse.headers.getSetCookie()[0].split(";", 1)[0];
  const confirm = await request("/api/auth/confirm-email", {
    method: "POST", cookie: csrfCookie, csrf: csrfToken, body: { token: "email-fixture-token".repeat(3), type: "signup" },
  });
  assert.equal(confirm.status, 200);
  assert.deepEqual((await confirm.json()).data, { confirmed: true, signedIn: true });
  const customerCookies = confirm.headers.getSetCookie().map(value => value.split(";", 1)[0]);
  const logout = await request("/api/auth/logout", { method: "POST", csrf: csrfToken, cookie: [csrfCookie, ...customerCookies].join("; ") });
  assert.equal(logout.status, 200);
  assert.match(logout.headers.getSetCookie().join("\n"), /kb_customer_session=;.*Max-Age=0/);
});
