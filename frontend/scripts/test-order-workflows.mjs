/** Built Next application in Chromium. All API responses and customer data are local fixtures. */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import next from "next";
import { chromium } from "playwright";
import { DEFAULT_SETTINGS } from "../src/lib/hours.ts";

const app = next({ dev: false, hostname: "127.0.0.1" });
await app.prepare();
const server = createServer(app.getRequestHandler());
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = "http://127.0.0.1:" + server.address().port;
const user = { id: "fixture-user", name: "Fixture", email: "fixture@example.invalid", phone: "0400000000", addresses: [], favorites: [] };
const line = { key: "fixture", itemId: "fixture", name: "Fixture pizza", qty: 1, unitPrice: 10, options: [] };
const ticket = { id: "KB-browser", createdAt: Date.now(), type: "pickup", lines: [line], total: 10, subtotal: 10, deliveryFee: 0,
  vat: 1.19, customer: user, status: "placed", paymentStatus: "paid" };
let browser;
async function until(check) {
  const end = Date.now() + 8000;
  while (!check()) { if (Date.now() > end) assert.fail("Timed out waiting for the fixture request"); await sleep(30); }
}
try {
  browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined,
    args: ["--autoplay-policy=user-gesture-required"],
  });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  const pageErrors = [];
  page.on("pageerror", (e) => pageErrors.push(e.message));
  let closureUntil = null;
  let confirmed = false, staff = false, cartDeletes = 0, confirmations = 0, cartReads = 0;
  let status = "placed", estimateCalls = 0, settingsPatch, signouts = 0;
  let ordersUnavailable = false, deniedPath = "";
  let orderReads = 0, reservationReads = 0;
  let accountReads = 0, failOnce = false, malformedTodayHistory = false;
  let queue = [ticket];
  let settings = { ...DEFAULT_SETTINGS, deliveryEnabled: true, paused: false };
  await context.route("**/*", async (route) => {
    const req = route.request(), url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    const path = url.pathname, method = req.method();
    if (!path.startsWith("/api/")) return route.continue();
    const send = (data) => route.fulfill({ json: { data } });
    const fail = (status, error) => route.fulfill({ status, json: { error } });
    if (path === "/api/auth/csrf") return send({ csrfToken: "a".repeat(40) });
    if (path === "/api/auth/session") return send(req.headers()["x-session-scope"] === "staff"
      ? { user: null, role: staff ? "owner" : null } : { user, role: null });
    if (path === "/api/auth/admin-login") { staff = true; return send({ role: "owner" }); }
    if (path === "/api/account/orders") { accountReads++; return send([{ ...ticket, id: "KB-personal" }]); }
    if (path === "/api/auth/reset-password") { staff = false; return send({ ok: true }); }
    if (path === "/api/auth/logout") { staff = false; signouts++; return send({ ok: true }); }
    if (path === "/api/store-closure") {
      if (method === "PUT") {
        const { expected, change } = req.postDataJSON();
        assert.equal(expected, closureUntil);
        closureUntil = change.mode === "reopen" ? null : new Date(Date.now() + change.minutes * 60_000).toISOString();
      }
      return send({ until: closureUntil, serverTime: Date.now() });
    }
    if (path === "/api/settings") {
      if (method === "PUT") { settingsPatch = req.postDataJSON(); settings = { ...settings, ...settingsPatch.changes }; }
      return send(settings);
    }
    if (path === "/api/orders/KB-browser/confirm-return") {
      assert.equal(req.postDataJSON().sessionId, "cs_browser");
      confirmations++;
      return confirmed ? send(ticket) : route.fulfill({status:202,json:{data:{pending:true}}});
    }
    if (path === "/api/orders/KB-browser") return send({ ...ticket, status });
    if (path === "/api/orders/KB-browser/status") { const requested = req.postDataJSON().status; status = requested === "accepted" ? "preparing" : requested; return send({ ...ticket, status }); }
    if (path === "/api/orders/KB-browser/ready-time") { estimateCalls++; return fail(503, "estimate.fixtureFailure"); }
    if (path === deniedPath) return fail(path === "/api/orders/live" ? 403 : 401, "auth.staffRequired");
    if (path === "/api/orders/live") {
      assert.equal(req.headers()["x-session-scope"], "staff");
      orderReads++;
      if (failOnce) { failOnce = false; return fail(503, "orders.transient"); }
      if (ordersUnavailable) return fail(503, "orders.fixtureFailure");
      const active = queue.map((row) => row === ticket ? { ...row, status } : row)
        .filter(row => row.paymentStatus === "paid" && !["completed", "cancelled"].includes(row.status));
      return staff ? send(active) : fail(403, "auth.forbidden");
    }
    if (path === "/api/orders/history") {
      let orders = queue.map((row) => row === ticket ? { ...row, status } : row);
      if (url.searchParams.get("today") === "1") {
        if (malformedTodayHistory) return send([]);
        assert.equal(req.headers()["x-session-scope"], "staff");
        const day = ts => new Intl.DateTimeFormat("en-CA", {timeZone:"Europe/Helsinki"}).format(ts);
        orders = orders.filter(row => day(row.createdAt) === day(Date.now()) && ["paid","refunded"].includes(row.paymentStatus));
        const limit = Number(url.searchParams.get("limit"));
        const offset = (Number(url.searchParams.get("page"))-1)*limit;
        return send({ orders: orders.slice(offset,offset+limit), total: orders.length });
      }
      return send({ orders, total: orders.length });
    }
    if (path === "/api/admin/dashboard") return send({ ordersToday: 1, revenueToday: 10, upcomingReservations: 0, signupsToday: 0 });
    if (path === "/api/reservations") {
      reservationReads++;
      return queue.length ? fail(503, "reservations.fixtureFailure") : send([]);
    }
    if (path === "/api/cart") { if (method === "DELETE") cartDeletes++; else cartReads++; return send([line]); }
    if (path === "/api/translations") return send({});
    if (path === "/api/analytics/report") return fail(503,"analytics.fixtureFailure");
    return send([]);
  });
  await page.goto(origin + "/track?id=KB-browser&payment=success#session_id=cs_browser");
  await page.getByRole("heading", {name: "Waiting for payment confirmation"}).waitFor();
  assert.equal(cartDeletes, 0);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  confirmed = true;
  const readsBefore = cartReads;
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await page.getByRole("heading", {name: "Order KB-browser"}).waitFor();
  await until(() => cartReads > readsBefore);
  assert.equal(cartDeletes, 0); assert.ok(confirmations >= 2);
  console.log("PASS: mobile Stripe return, pending then paid, preserves the current basket");

  await page.setViewportSize({ width: 1280, height: 900 });
  const customerReads = accountReads;
  await page.evaluate(() => sessionStorage.setItem("kb_admin", "1")); // old browser state
  await page.goto(origin + "/admin");
  await page.getByRole("button", { name: "Sign in to admin" }).waitFor();
  assert.deepEqual([orderReads, reservationReads, accountReads], [0, 0, customerReads]);
  queue = [];
  await page.getByPlaceholder("admin", { exact: true }).fill("fixture");
  await page.locator('input[name="admin_password"]').fill("fixture");
  await page.getByRole("button", { name: "Sign in to admin" }).click();
  await page.getByText(/^Orders last refreshed/).waitFor();
  await until(() => orderReads >= 1);
  assert.equal(await page.getByRole("dialog").count(), 0);
  const reads = () => [orderReads, reservationReads];
  console.log("Empty kitchen startup reads (orders, reservations)", reads());
  const initial = reads();
  assert.deepEqual(initial, [1, 0]);
  // Simulate backgrounding. The regular five-second timer must stay active.
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  const completed = page.waitForEvent("requestfinished", request =>
    new URL(request.url()).pathname === "/api/orders/live");
  const start = Date.now();
  await until(() => orderReads > initial[0]);
  assert.ok(Date.now() - start > 3000, "hiding the tab must not cause an extra read");
  assert.deepEqual(reads(), [2, 0]);
  // An in-flight read is deliberately shared. Restore only after it settles.
  await completed;
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await page.evaluate(() => {
    delete document.visibilityState;
    document.dispatchEvent(new Event("visibilitychange"));
  });
  const restored = Date.now();
  await until(() => orderReads === 3);
  assert.equal(reservationReads, 0);
  assert.ok(Date.now() - restored < 2500, "restoring must refresh before the next tick");
  console.log("PASS: empty kitchen keeps polling live orders while reservations stay on demand");

  // A cold reload reads only the live queue.
  orderReads = reservationReads = 0;
  await page.reload();
  await page.getByText(/^Orders last refreshed/).waitFor();
  await sleep(300);
  assert.deepEqual(reads(), [1, 0]);
  console.log("PASS: authenticated reload performs one live read");

  queue = [ticket];
  failOnce = true;
  const beforeRetry = orderReads;
  await page.reload();
  const alert = page.getByRole("dialog", { name: "New order KB-browser" });
  await alert.waitFor({ timeout: 2500 });
  assert.equal(orderReads - beforeRetry, 2);
  assert.equal(reservationReads, 0);
  console.log("PASS: first ticket appears after a transient read failure without loading reservations");
  await alert.getByRole("button", {name:/Accept/}).click();
  await until(() => estimateCalls === 1);
  assert.equal(status, "preparing");
  await alert.waitFor({ state: "detached" });
  console.log("PASS: kitchen accepts a paid order despite an estimate failure");

  const lastRefresh = page.getByText(/^Orders last refreshed/);
  const warning = page.getByText(/^Order feed is out of date/);
  await lastRefresh.waitFor();
  assert.equal(await warning.count(), 0);
  ordersUnavailable = true;
  await warning.waitFor({ timeout: 8000 });
  await lastRefresh.waitFor();
  await page.getByText("KB-browser", { exact: true }).first().waitFor();
  ordersUnavailable = false;
  await warning.waitFor({ state: "detached", timeout: 8000 });
  await lastRefresh.waitFor();
  assert.equal(await alert.count(), 0);
  console.log("PASS: order outage shows a warning and retains the last ticket, then clears on recovery");

  await page.getByRole("button", {name:/Pause delivery only/}).click();
  await page.getByRole("button", {name:/Resume delivery/}).waitFor();
  assert.deepEqual(settingsPatch, { previous:{deliveryEnabled:true}, changes:{deliveryEnabled:false} });
  assert.equal(settings.paused, false);
  await page.getByRole("button", {name:"Close store", exact:true}).click();
  await page.getByRole("button", {name:"Reopen store"}).waitFor();
  await page.setViewportSize({ width:390, height:844 });
  await page.goto(origin+"/order");
  await page.getByText("Online ordering is temporarily closed", {exact:true}).filter({visible:true}).first().waitFor();
  assert.equal(await page.getByRole("button",{name:/Pay securely/}).getAttribute("aria-disabled"),"true");
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.setViewportSize({ width:1280, height:900 });
  await page.goto(origin+"/admin");
  await page.getByRole("button", {name:"Reopen store"}).click();
  await until(() => closureUntil === null);
  assert.equal(settings.deliveryEnabled, false);
  console.log("PASS: owner closure survives reload and early reopening preserves delivery pause");
  await page.getByRole("button", { name: /KB-browser.*preparing/i }).click();
  const queueTable = page.locator("table").first();
  await queueTable.waitFor();
  await queueTable.getByRole("button", { name: "Row actions" }).click();
  const viewDetails = page.getByRole("button", { name: "View detail" });
  await viewDetails.waitFor();
  assert.equal(await viewDetails.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    return rect.top >= 0 && rect.bottom <= innerHeight && !!hit && (hit === element || element.contains(hit));
  }), true, "single-row actions must be visible and clickable without scrolling");
  await page.keyboard.press("Escape");
  console.log("PASS: a single order's actions are visible outside the scrolling table");
  for (const next of ["ready", "completed"]) {
    await page.getByRole("button", { name: next, exact: true }).filter({ visible: true }).first().click();
    await until(() => status === next);
  }
  await page.getByText("KB-browser", { exact: true }).first().waitFor({ state: "hidden" });
  console.log("PASS: accepted ticket progresses from preparing to ready and completed");
  const todayCancelled = { ...ticket, id: "KB-cancelled-today", type: "delivery", status: "cancelled" };
  const yesterday = { ...ticket, id: "KB-yesterday", createdAt: Date.now() - 86400000, status: "completed" };
  const unpaid = { ...ticket, id: "KB-unpaid", status: "placed", paymentStatus: "pending" };
  const transitioning = { ...ticket, id: "KB-transition", status: "preparing" };
  queue = [ticket, todayCancelled, yesterday, unpaid, transitioning];
  // Use the actual sidebar link: the tab chip itself contains a nested close button.
  const dashboardNav = page.getByRole("navigation", {name:"Admin sections"});
  await dashboardNav.hover();
  await dashboardNav.getByRole("button", { name:"Dashboard", exact:true }).click();
  await page.getByRole("heading", {name:"Dashboard",exact:true}).waitFor();
  const todaysList = page.getByRole("list", { name: "Today's order list" });
  await page.getByRole("heading", { name: "Today's Orders" }).waitFor();
  await todaysList.getByRole("button",{name:/KB-browser.*Pickup.*completed/i}).waitFor();
  await todaysList.getByRole("button",{name:/KB-cancelled-today.*Delivery.*cancelled/i}).waitFor();
  await todaysList.getByRole("button",{name:/KB-transition.*preparing/i}).waitFor();
  assert.equal(await todaysList.getByText("KB-yesterday", {exact:true}).count(),0);
  assert.equal(await todaysList.getByText("KB-unpaid", {exact:true}).count(),0);
  transitioning.status = "completed";
  await todaysList.getByRole("button",{name:/KB-transition.*completed/i}).waitFor({timeout:12000});
  // A completed order remains visible without manually refreshing the page.
  assert.equal(await todaysList.getByText("KB-browser",{exact:true}).count(),1);
  const extras = Array.from({length:10},(_,i)=>({...ticket,id:"KB-today-extra-"+i,status:"completed"}));
  queue = [ticket,todayCancelled,transitioning,...extras,yesterday,unpaid];
  await page.getByRole("button",{name:"Refresh totals",exact:true}).click();
  await page.getByText("Page 1 of 2",{exact:true}).waitFor();
  assert.equal(await todaysList.getByRole("button").count(),12);
  await page.getByRole("button",{name:"Next",exact:true}).click();
  await page.getByText("Page 2 of 2",{exact:true}).waitFor();
  assert.equal(await todaysList.getByRole("button").count(),1);
  await page.getByRole("button",{name:"Previous",exact:true}).click();
  await todaysList.getByRole("button",{name:/KB-browser.*completed/i}).waitFor();
  malformedTodayHistory = true;
  await page.getByRole("button",{name:"Refresh totals",exact:true}).click();
  await page.getByText(/Today's orders could not be refreshed/).waitFor();
  assert.equal(await todaysList.getByText("KB-browser",{exact:true}).count(),1);
  malformedTodayHistory = false;
  await page.getByRole("button",{name:"Refresh totals",exact:true}).click();
  await page.getByText(/Today's orders could not be refreshed/).waitFor({state:"hidden"});
  await page.setViewportSize({width:390,height:844});
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  await page.setViewportSize({width:1280,height:900});
  console.log("PASS: dashboard retains same-day completed/cancelled orders, live transition, excludes old/unpaid, paginates and fits mobile");
  queue = [ticket];
  await dashboardNav.hover();
  await dashboardNav.getByRole("button",{name:"Live Queue",exact:true}).click();
  await page.getByRole("heading",{name:"Live Queue",exact:true}).waitFor();
  // Restore the collapsed sidebar before the existing table-interaction tests.
  // The desktop sidebar intentionally expands over the first table column.
  await page.mouse.move(1000,250);
  await page.waitForFunction(()=>document.querySelector('aside[aria-label="Admin navigation"]').getBoundingClientRect().width < 100);


  const old = { ...ticket, id: "KB-old", createdAt: Date.now() - 5 * 86400000, status: "cancelled" };
  const ready = { ...ticket, id: "KB-ready", status: "ready" };
  const changing = { ...ticket, id: "KB-changing", status: "preparing" };
  queue = [ticket, old, ready, changing, { ...old, id: "KB-refund", refunded: true, paymentStatus: "refunded" }];
  const row = (id) => page.locator("tbody tr").filter({ hasText: id });
  await row(ready.id).waitFor({ timeout: 8000 });
  assert.equal(await row(old.id).count(), 0, "cancelled orders must stay out of Live Queue");
  assert.equal(await page.locator("tbody tr").count(), 2);
  await row(changing.id).getByRole("checkbox").check();
  await row(changing.id).getByText(changing.id).click();
  const detail = page.getByText("Order KB-changing", { exact: true });
  await detail.waitFor();
  changing.status = "cancelled";
  await row(changing.id).waitFor({ state: "detached", timeout: 8000 });
  await detail.waitFor({ state: "hidden" });
  assert.equal(await page.getByText("Advance status").count(), 0);
  await page.setViewportSize({ width: 390, height: 844 });
  await row(ready.id).waitFor();
  assert.equal(await page.locator("tbody tr").count(), 1);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.getByRole("navigation", {name:"Admin sections"}).hover();
  const search = page.getByRole("textbox", { name:"Search sections" });
  await search.fill("History");
  await page.getByRole("button", { name: "History", exact: true }).click();
  await row(old.id).getByText("cancelled", { exact: true }).first().waitFor();
  await row(changing.id).waitFor();
  queue = [ticket];
  console.log("PASS: cancelled orders leave Live Queue, selection and detail but remain in History");

  await page.getByRole("navigation", {name:"Admin sections"}).hover();
  await search.fill("refund");
  assert.match(await page.getByRole("navigation", {name:"Admin sections"}).innerText(), /refund/i);
  await search.fill("");
  const sibling = await context.newPage();
  await sibling.goto(origin + "/admin");
  await sibling.getByText(/^Orders last refreshed/).waitFor();
  await page.getByRole("button", { name: "Account", exact:true }).click();
  await page.getByRole("button", { name:/Log out|Sign out/i }).click();
  await page.getByRole("button", { name:"Sign in to admin" }).waitFor();
  assert.equal(signouts,1);
  await sibling.getByRole("button", { name: "Sign in to admin" }).waitFor({ timeout: 3000 });
  await sibling.close();
  console.log("PASS: sign-out in one tab gates the other dashboard before its next poll");
  await page.reload();
  await page.getByRole("button", {name:"Sign in to admin"}).waitFor();
  await page.goto(origin + "/order");
  await page.getByText("Delivery is paused — pickup only for now.", {exact:true}).waitFor();
  assert.equal(await page.getByRole("button", {name:/🛵/}).count(), 0);
  staff = true;
  await page.goto(origin + "/admin");
  await page.getByText(/^Orders last refreshed/).waitFor();
  await page.route("**/api/auth/logout", (route) => route.fulfill({ status: 200, body: "{" }), { times: 1 });
  await page.getByRole("button", { name: "Account", exact:true }).click();
  await page.getByRole("button", { name:/Log out|Sign out/i }).click();
  await page.getByRole("button", { name:"Sign in to admin" }).waitFor({ timeout: 3000 });
  console.log("PASS: confirmed logout gates the sender even if the response body is incomplete");
  await page.reload();
  await page.getByText(/^Orders last refreshed/).waitFor();
  await page.evaluate(() => {
    const json = Response.prototype.json;
    Response.prototype.json = async function () {
      if (this.url.endsWith("/api/auth/logout")) {
        await new Promise(resolve => { window.finishLogout = resolve; });
      }
      return json.call(this);
    };
  });
  await page.getByRole("button", { name: "Account", exact:true }).click();
  await page.getByRole("button", { name:/Log out|Sign out/i }).click();
  await page.getByPlaceholder("admin", { exact: true }).fill("fixture");
  await page.locator('input[name="admin_password"]').fill("fixture");
  await page.getByRole("button", { name: "Sign in to admin" }).click();
  await page.getByText(/^Orders last refreshed/).waitFor();
  await page.evaluate(() => window.finishLogout());
  const afterLogin = orderReads;
  await until(() => orderReads > afterLogin);
  assert.equal(await page.getByText(/^Orders last refreshed/).count(), 1);
  console.log("PASS: delayed logout completion cannot terminate a subsequent login");
  const kitchen = await context.newPage();
  await kitchen.goto(origin + "/admin");
  await kitchen.getByText(/^Orders last refreshed/).waitFor();
  await page.goto(origin + "/auth/reset?code=fixture");
  await page.getByPlaceholder("New password", { exact: true }).fill("FixtureOnly2026");
  await page.getByPlaceholder("Confirm new password").fill("FixtureOnly2026");
  await page.getByRole("button", { name: "Update password" }).click();
  await kitchen.getByRole("button", { name: "Sign in to admin" }).waitFor({ timeout: 3000 });
  await kitchen.close();
  console.log("PASS: password reset gates a sibling dashboard");
  for (const path of ["/api/orders/live", "/api/reservations"]) {
    staff = true;
    status = "placed";
    await page.goto(origin + "/admin");
    await alert.waitFor();
    deniedPath = path;
    if (path === "/api/reservations") {
      await page.evaluate(() => {
        localStorage.setItem("kb_admin_active", JSON.stringify("dining.list"));
        localStorage.setItem("kb_admin_tabs", JSON.stringify(["dining.list"]));
      });
      await page.reload();
    } else {
      await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    }
    await page.getByRole("button", { name: "Sign in to admin" }).waitFor({ timeout: 7500 });
    assert.equal(await page.getByText("KB-browser", { exact: true }).count(), 0);
    assert.equal(await page.getByRole("dialog").count(), 0);
    deniedPath = "";
    console.log("PASS: staff denial clears private tickets and gates the dashboard", path);
  }
  assert.deepEqual(pageErrors, []);
  console.log("PASS: delivery-only toggle, persisted staff sign-out and stale-tab gate");
} catch (error) {
  // Next installs an uncaught-exception handler. Fail CI even if it logs and continues.
  process.exitCode = 1;
  throw error;
} finally {
  if (browser) await browser.close();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await app.close();
}
