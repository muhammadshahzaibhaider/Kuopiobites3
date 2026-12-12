import { test } from "node:test";
import assert from "node:assert/strict";
import { kitchenStream } from "./kitchen-stream.ts";
import { kitchenRead } from "./kitchen-feed.ts";

function fixture(t, reply, protocol = "h2") {
  t.mock.method(performance, "getEntriesByType", () => [{ nextHopProtocol: protocol }]);
  const readerId = crypto.randomUUID();
  let now = 0, opens = 0, polls = 0;
  t.mock.method(Date, "now", () => now);
  t.mock.method(globalThis, "fetch", async (path, init) => {
    assert.equal(path, "/api/orders");
    assert.equal(init.headers["x-kitchen-reader"], readerId);
    assert.equal(init.cache, "no-store");
    assert.equal(init.credentials, "include");
    assert.equal(init.headers["x-session-scope"], "staff");
    return reply(++opens, init.signal);
  });
  const load = kitchenStream("/api/orders", async () => { polls++; return ["reconciled"]; },
    (status) => Object.assign(new Error("HTTP"), { status }), readerId);
  return { load, counts: () => [opens, polls], advance: (ms = 5000) => { now += ms; } };
}
function lines(parts) {
  return new Response(new ReadableStream({
    start(controller) {
      for (const part of parts) controller.enqueue(new TextEncoder().encode(part));
      controller.close();
    },
  }), { headers: { "Content-Type": "application/x-ndjson" } });
}
const line = (seq, data, last = false) => JSON.stringify({ seq, data, last }) + "\n";

test("split frames, empty snapshot, renewal and one request across twelve ticks", async (t) => {
  const f = fixture(t, () => lines(Array.from({length:12}, (_, i) =>
    line(i, i ? [i] : [], i === 11)).flatMap(s => [s.slice(0, 7), s.slice(7)])));
  for (let i = 0; i < 12; i++) {
    assert.deepEqual(await f.load(), i ? [i] : []);
    f.advance();
  }
  assert.deepEqual(f.counts(), [1, 0]);
  assert.deepEqual(await f.load(), []);
  assert.deepEqual(f.counts(), [2, 0]);
});

test("old backend JSON is consumed once, then regular polling resumes", async (t) => {
  const f = fixture(t, () => Response.json({data:["old"]}));
  assert.deepEqual(await f.load(), ["old"]);
  f.advance();
  assert.deepEqual(await f.load(), ["reconciled"]);
  assert.deepEqual(f.counts(), [1,1]);
});

for (const status of [401,403,429,503]) test("no negotiation retry for HTTP "+status, async (t) => {
  const f = fixture(t, () => new Response(null, {status}));
  await assert.rejects(f.load(), {status});
  assert.deepEqual(f.counts(), [1,0]);
});

for (const [name,reply] of [
  ["wrong sequence", () => lines([line(1, ["late"])])],
  ["buffered frames", () => lines([line(0, []) + line(1, [])])],
  ["partial EOF", () => lines(["{"])],
  ["proxy rejection", () => new Response(null, {status:406})],
  ["backend restart", () => new Response(null, {status:502})],
]) test(name+" reconciles by ordinary GET and backs off", async (t) => {
  const f = fixture(t, reply);
  assert.deepEqual(await f.load(), ["reconciled"]);
  f.advance();
  assert.deepEqual(await f.load(), ["reconciled"]);
  assert.deepEqual(f.counts(), [1, 2]);
});

test("role loss is not mistaken for an empty or retryable snapshot", async (t) => {
  const f = fixture(t, () => lines([line(0, [1]), '{"denied":true}\n']));
  await f.load();
  f.advance();
  await assert.rejects(f.load(), {status:403});
  assert.deepEqual(f.counts(), [1,0]);
});

test("suspended tab discards buffered snapshots and reads current state", async (t) => {
  const f = fixture(t, n => lines([line(0,[n]), line(1,["stale"])]));
  await f.load();
  f.advance(15000);
  assert.deepEqual(await f.load(), [2]);
});

test("invalidation aborts the request without stale publication or fallback", async (t) => {
  const f = fixture(t, (_, signal) => new Promise((_, reject) =>
    signal.addEventListener("abort", () => reject(new Error("cancelled")))));
  const feed = kitchenRead(f.load, assert.fail, assert.fail);
  const pending = feed.refresh();
  feed.invalidate();
  await pending;
  assert.deepEqual(f.counts(), [1,0]);
});

test("silent connection falls back on watchdog and never publishes stale data", async (t) => {
  const f = fixture(t, (_, signal) => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(line(0, ["old"])));
      signal.addEventListener("abort", () => controller.error(new Error("timeout")));
    },
  }), { headers: { "Content-Type":"application/x-ndjson" } }));
  assert.deepEqual(await f.load(), ["old"]);
  f.advance();
  assert.deepEqual(await f.load(), ["reconciled"]);
  assert.deepEqual(f.counts(), [1,1]);
});


test("HTTP/1.1 and unknown transports keep sockets available for mutations", async (t) => {
  const f = fixture(t, assert.fail, "http/1.1");
  assert.deepEqual(await f.load(), ["reconciled"]);
  assert.deepEqual(f.counts(), [0, 1]);
});
