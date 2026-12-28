// Run after npm run build. Both servers and all payment data are local fixtures.
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import next from "next";

const webhook = Buffer.from('{ "id": "evt_fixture", "note": "Preserve bytes é" }\n');
let receivedWebhook;
let sendLastFrame;
const upstream = createServer(async (req, res) => {
  const path = new URL(req.url, "http://fixture.invalid");
  if (path.pathname === "/api/webhooks/stripe") {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    receivedWebhook = { bytes: Buffer.concat(chunks), signature: req.headers["stripe-signature"] };
    return res.writeHead(200, { "Content-Type": "application/json" }).end('{"received":true}');
  }
  if (path.pathname === "/api/orders/live") {
    if (path.searchParams.has("outage")) {
      return res.writeHead(503, { "Content-Type": "application/json" }).end('{"error":"auth.unavailable"}');
    }
    res.writeHead(200, { "Content-Type": "application/x-ndjson", "Cache-Control": "no-store" });
    res.write('{"seq":0,"data":[]}\n');
    sendLastFrame = () => res.end('{"seq":1,"data":[],"last":true}\n');
    return;
  }
  if (path.pathname === "/api/auth/admin-login") {
    return res.writeHead(200, {
      "Content-Type": "application/json", "Cache-Control": "no-store",
      "Set-Cookie": ["fixture_session=a; Path=/; HttpOnly", "fixture_refresh=b; Path=/; HttpOnly"],
    }).end('{"data":{"role":"owner"}}');
  }
  if (path.pathname === "/api/redirect") {
    return res.writeHead(302, { Location: `http://127.0.0.1:${upstream.address().port}/api/health` }).end();
  }
  if (path.pathname === "/api/auth/google/callback") {
    return res.writeHead(303, {
      "Location": "/account?google=failed#", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer",
      "Set-Cookie": ["kb_google_pkce=; Path=/; HttpOnly; SameSite=Lax"],
    }).end();
  }
  if (path.pathname === "/media/fixture") {
    return res.writeHead(206, { "Content-Type": "image/png", "Content-Range": "bytes 0-2/6" }).end(Buffer.from([1, 2, 3]));
  }
  if (path.pathname === "/api/gateway") {
    return res.writeHead(502, { "Content-Type": "text/html", "X-Upstream-Origin": `http://127.0.0.1:${upstream.address().port}` })
      .end(`Unavailable at http://127.0.0.1:${upstream.address().port}`);
  }
  return res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "public, max-age=60" })
    .end(JSON.stringify({ query: path.searchParams.get("query"), forwarded: req.headers["x-forwarded-for"] }));
});

upstream.listen(0, "127.0.0.1");
await once(upstream, "listening");
const upstreamOrigin = `http://127.0.0.1:${upstream.address().port}`;
process.env.API_UPSTREAM_URL = upstreamOrigin;
process.env.MAINTENANCE_MODE = "false";
const app = next({ dev: false, hostname: "127.0.0.1" });
await app.prepare();
const server = createServer(app.getRequestHandler());
server.listen(0, "127.0.0.1");
await once(server, "listening");
const origin = `http://127.0.0.1:${server.address().port}`;
const request = (path, options) => fetch(origin + path, { signal: AbortSignal.timeout(8000), ...options });

try {
  const health = await request("/api/health?query=a%26b", { headers: { "x-forwarded-for": "192.0.2.10" } });
  assert.deepEqual(await health.json(), { query: "a&b", forwarded: "192.0.2.10" });
  assert.equal(health.headers.get("cache-control"), "public, max-age=60");
  assert.ok(!health.headers.get("content-security-policy").includes(upstreamOrigin));
  const login = await request("/api/auth/admin-login", { method: "POST", body: "{}" });
  assert.equal(login.headers.getSetCookie().length, 2);
  assert.equal((await request("/api/redirect", { redirect: "manual" })).headers.get("location"), "/api/health");
  const oauth = await request("/api/auth/google/callback", { redirect: "manual" });
  assert.equal(oauth.status, 303);
  assert.equal(oauth.headers.get("location"), "/account?google=failed#");
  assert.equal(oauth.headers.get("referrer-policy"), "no-referrer");
  assert.match(oauth.headers.getSetCookie()[0], /^kb_google_pkce=;/);
  const media = await request("/media/fixture", { headers: { Range: "bytes=0-2" } });
  assert.equal(media.headers.get("content-range"), "bytes 0-2/6");
  assert.deepEqual(new Uint8Array(await media.arrayBuffer()), new Uint8Array([1, 2, 3]));
  const stripe = await request("/api/webhooks/stripe", { method: "POST", body: webhook, headers: { "Stripe-Signature": "fixture", "Content-Type": "application/json" } });
  assert.equal(stripe.status, 200);
  assert.deepEqual(receivedWebhook, { bytes: webhook, signature: "fixture" });

  const live = await request("/api/orders/live");
  const reader = live.body.pipeThrough(new TextDecoderStream()).getReader();
  assert.equal(JSON.parse((await reader.read()).value).seq, 0);
  sendLastFrame();
  assert.equal(JSON.parse((await reader.read()).value).last, true);
  assert.equal((await reader.read()).done, true);
  const outage = await request("/api/orders/live?outage=1");
  assert.equal(outage.status, 503);
  assert.equal((await outage.json()).error, "auth.unavailable");

  const gateway = await request("/api/gateway");
  assert.equal(gateway.status, 502);
  const error = await gateway.json();
  assert.deepEqual(error, { error: "net.offline", requestId: gateway.headers.get("x-request-id") });
  assert.ok(error.requestId && !JSON.stringify([...gateway.headers]).includes(upstreamOrigin));
  assert.equal(gateway.headers.get("cache-control"), "no-store");
  process.env.NEXT_PUBLIC_API_BASE_URL = upstreamOrigin;
  delete process.env.API_UPSTREAM_URL;
  assert.equal((await request("/api/health")).status, 200);
  console.log("PASS: API origin, cookies, redirects, media, raw webhooks, live streaming and safe outage responses");
} finally {
  upstream.closeAllConnections();
  server.closeAllConnections();
  await Promise.all([new Promise(resolve => upstream.close(resolve)), new Promise(resolve => server.close(resolve))]);
  await app.close();
}
