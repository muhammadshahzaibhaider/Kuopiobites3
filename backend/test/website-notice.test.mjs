import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { after, before, test } from "node:test";

Object.assign(process.env, {
  VERCEL: "1", NODE_ENV: "test", SUPABASE_URL: "http://127.0.0.1:1",
  SUPABASE_SERVICE_ROLE_KEY: "fixture-only",
});
const require = createRequire(import.meta.url);
const supabaseId = require.resolve("../src/supabase.ts");
const supabase = require(supabaseId);
const fixtureRoles = { manager: "manager", owner: "owner", kitchen: "kitchen", inactive: "manager" };
const token = "a".repeat(40);
const version = "b5cc9c49-2a3b-437b-bd09-142cf9e98a15";
const sample = { title: "Holiday hours", message: "We open at noon.", enabled: true, startsAt: null, endsAt: null };
let stored = null, readFailure = false, writes = 0, server, origin;

function table(name) {
  if (name === "staff_users") return {
    select: () => ({
      eq: (_key, id) => ({
        maybeSingle: async () => ({
          data: fixtureRoles[id] ? { id, username: id, role: fixtureRoles[id], active: id !== "inactive" } : null,
          error: null,
        }),
      }),
    }),
  };
  if (name === "categories") return { select: () => ({ limit: async () => ({ data: [], error: null }) }) };
  assert.equal(name, "website_notice");
  let inserted, updated;
  const filters = {};
  const query = {
    select: () => query,
    eq: (key, value) => { filters[key] = value; return query; },
    insert: (row) => { inserted = row; return query; },
    update: (row) => { updated = row; return query; },
    maybeSingle: async () => {
      if (inserted) {
        assert.equal(inserted.id, true);
        if (stored) return { data: null, error: { code: "23505" } };
      } else if (updated) {
        assert.equal(filters.id, true);
        if (stored?.version !== filters.version) return { data: null, error: null };
      } else {
        assert.equal(filters.id, true);
        if (readFailure) return { data: null, error: { message: "fixture outage" } };
        return { data: stored, error: null };
      }
      stored = inserted ?? updated;
      writes++;
      return { data: { version: stored.version }, error: null };
    },
  };
  return query;
}

require.cache[supabaseId].exports = {
  ...supabase, logActivity: () => {},
  db: { from: table, auth: { getUser: async (id) => ({ data: { user: { id } } }) } },
};
const { publicWebsiteNotice } = require("../src/website-notice.ts");
const app = require("../src/server.ts").default;

before(async () => {
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});
after(async () => {
  server?.closeAllConnections();
  if (server) await new Promise((resolve) => server.close(resolve));
});
async function request({ admin = false, role, customer = false, body, csrf = true, path } = {}) {
  const headers = {};
  if (role) {
    if (!customer) headers["x-session-scope"] = "staff";
    headers.cookie = (customer ? "kb_customer_session=" : "kb_staff_session=") + role;
  }
  if (body !== undefined) {
    headers["content-type"] = "application/json";
    if (csrf) {
      headers["x-csrf-token"] = token;
      headers.cookie = [headers.cookie, "kb_csrf=" + token].filter(Boolean).join("; ");
    }
  }
  const response = await fetch(origin + (path ?? (admin ? "/api/admin/settings/website-notice" : "/api/settings/website-notice")), {
    headers, method: body === undefined ? "GET" : "PUT", body: JSON.stringify(body),
  });
  return { response, status: response.status, ...(await response.json()) };
}
const save = (body, role = "manager") => request({ admin: true, role, body });
const hidden = { notice: null, nextChangeInMs: null };
const at = (iso) => Date.parse(iso);

test("missing notices default to off and the public response is session-independent and uncached", async () => {
  const result = await request();
  assert.equal(result.status, 200);
  assert.deepEqual(result.data, hidden);
  assert.equal(result.response.headers.get("cache-control"), "no-store");
  assert.equal(result.response.headers.get("set-cookie"), null);
  assert.equal((await request({ admin: true, role: "owner" })).data, null);
});

test("staff authorization and CSRF protect both unsaved content and writes", async () => {
  for (const credentials of [{}, { role: "kitchen" }, { role: "inactive" }, { role: "owner", customer: true }]) {
    assert.equal((await request({ admin: true, ...credentials })).status, 403);
    assert.equal((await request({ admin: true, ...credentials, body: { ...sample, version: null } })).status, 403);
  }
  const result = await request({ admin: true, role: "owner", body: { ...sample, version: null }, csrf: false });
  assert.equal(result.status, 403);
  assert.equal(result.error, "csrf.invalid");
  assert.equal(writes, 0);
});

test("validates notice input, dates, range and Helsinki clock changes before writing", async () => {
  const cases = [
    [{ title: "   " }, "validation.noticeContent"],
    [{ title: "x".repeat(101) }, "validation.failed"],
    [{ message: "x".repeat(1001) }, "validation.failed"],
    [{ enabled: "true" }, "validation.failed"],
    [{ preview: true }, "validation.failed"],
    [{ startsAt: "2026-02-30T12:00" }, "validation.failed"],
    [{ startsAt: "2026-06-01T12:00Z" }, "validation.failed"],
    [{ startsAt: "2026-03-29T03:30" }, "validation.noticeHelsinkiTime"],
    [{ endsAt: "2026-10-25T03:30" }, "validation.noticeHelsinkiTime"],
    [{ startsAt: "2026-06-03T12:00", endsAt: "2026-06-01T12:00" }, "validation.noticeSchedule"],
    [{ startsAt: "2026-06-01T12:00", endsAt: "2026-06-01T12:00" }, "validation.noticeSchedule"],
  ];
  for (const [invalid, error] of cases) {
    const result = await save({ ...sample, version: null, ...invalid });
    assert.deepEqual([result.status, result.error], [400, error], JSON.stringify(invalid));
  }
  assert.equal(writes, 0);
});

test("creates and edits a draft, publishes on save, preserves no-op versions, and disables immediately", async () => {
  const draft = await save({ ...sample, version: null, enabled: false, title: "  Holiday hours  " }, "owner");
  assert.equal(draft.status, 200);
  assert.equal(draft.data.title, "Holiday hours");
  assert.deepEqual((await request()).data, hidden);
  assert.deepEqual((await request({ admin: true, role: "owner" })).data, draft.data);

  const updated = await save({ ...draft.data, enabled: true, message: "<b>Opens at noon</b>" });
  assert.equal(updated.status, 200);
  assert.notEqual(updated.data.version, draft.data.version);
  const publicNotice = (await request()).data;
  assert.deepEqual(publicNotice, {
    notice: { version: updated.data.version, title: "Holiday hours", message: "<b>Opens at noon</b>" },
    nextChangeInMs: null,
  });
  assert.deepEqual((await save(updated.data)).data, updated.data);
  assert.equal(writes, 2);
  const disabled = await save({ ...updated.data, enabled: false });
  assert.equal(disabled.status, 200);
  assert.deepEqual((await request()).data, hidden);
});

test("rejects stale and competing writes without losing the winning edit", async () => {
  const current = (await request({ admin: true, role: "manager" })).data;
  const results = await Promise.all([
    save({ ...current, title: "First edit" }),
    save({ ...current, title: "Second edit" }),
  ]);
  assert.deepEqual(results.map((result) => result.status).sort(), [200, 409]);
  const winner = results.find((result) => result.status === 200);
  assert.deepEqual((await request({ admin: true, role: "owner" })).data, winner.data);
  assert.equal((await save(current)).status, 409);
});

test("public schedule uses Helsinki winter and summer offsets, inclusive start and exclusive end", () => {
  for (const [day, utcHour] of [["2027-01-09", "10"], ["2027-07-09", "09"]]) {
    const start = at(day + "T" + utcHour + ":00:00Z");
    const end = start + 60_000;
    const config = { ...sample, version, startsAt: day + "T12:00", endsAt: day + "T12:01" };
    assert.deepEqual(publicWebsiteNotice(config, start - 1), { notice: null, nextChangeInMs: 1 });
    assert.deepEqual(publicWebsiteNotice(config, start), {
      notice: { version, title: sample.title, message: sample.message }, nextChangeInMs: 60_000,
    });
    assert.equal(publicWebsiteNotice(config, end - 1).nextChangeInMs, 1);
    assert.deepEqual(publicWebsiteNotice(config, end), hidden);
    assert.deepEqual(publicWebsiteNotice({ ...config, enabled: false }, start), hidden);
    assert.ok(publicWebsiteNotice({ ...config, startsAt: null }, start - 1).notice);
    assert.equal(publicWebsiteNotice({ ...config, endsAt: null }, end).nextChangeInMs, null);
  }
});

test("only returns active notice content over HTTP and keeps a read outage off other routes", async () => {
  let current = (await request({ admin: true, role: "manager" })).data;
  current = (await save({ ...current, enabled: true, startsAt: "2099-07-09T12:00" })).data;
  const scheduled = await request();
  assert.equal(scheduled.data.notice, null);
  assert.ok(scheduled.data.nextChangeInMs > 0);
  assert.equal((await save({ ...current, startsAt: null, endsAt: "2001-01-03T12:30" })).status, 200);
  assert.deepEqual((await request()).data, hidden);
  readFailure = true;
  try {
    assert.equal((await request()).status, 503);
    assert.equal((await request({ admin: true, role: "owner" })).status, 503);
    assert.equal((await request({ path: "/api/health" })).status, 200);
  } finally {
    readFailure = false;
  }
});

test("saves an approved poster, exposes it only when active, and versions its removal", async () => {
  const current = (await request({ admin: true, role: "manager" })).data;
  const fields = { ...sample, version: current.version };
  assert.equal((await save({ ...fields, artwork: "unapproved-poster" })).status, 400);
  const draft = (await save({ ...fields, enabled: false, artwork: "weeks-49-50" })).data;
  assert.equal(draft.artwork, "weeks-49-50");
  assert.deepEqual((await request()).data, hidden);

  const published = (await save({ ...draft, enabled: true })).data;
  assert.equal((await request()).data.notice.artwork, "weeks-49-50");
  assert.equal((await save(published)).data.version, published.version);

  const { artwork, ...plain } = published;
  const removed = (await save(plain)).data;
  assert.notEqual(removed.version, published.version);
  assert.equal((await request()).data.notice.artwork, undefined);
});
