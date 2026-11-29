/** Browser checks against the production build and a local API fixture. */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import next from "next";
import { chromium } from "playwright";
import { DEFAULT_SETTINGS } from "../src/lib/hours.ts";

const app = next({ dev: false, hostname: "127.0.0.1" });
await app.prepare();
const server = createServer(app.getRequestHandler());
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = "http://127.0.0.1:" + server.address().port;

const adminUrl = "/api/admin/settings/website-notice";
const publicUrl = "/api/settings/website-notice";
let saved = null, writes = 0, publicReads = 0, outage = false, role = "owner", schedule;
let browser;
const pageErrors = [];

async function fixturePage(viewport = { width: 1280, height: 900 }, noticeResponse) {
  const context = await browser.newContext({ viewport, reducedMotion: "reduce", timezoneId: "Asia/Karachi" });
  await context.route("**/*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin) return route.abort();
    if (!url.pathname.startsWith("/api/")) return route.continue();
    const send = (data) => route.fulfill({ json: { data } });
    switch (url.pathname) {
      case "/api/settings":
        assert.equal(request.method(), "GET", "notice edits must never save general settings");
        return send(DEFAULT_SETTINGS);
      case "/api/auth/csrf":
        return send({ csrfToken: "a".repeat(40) });
      case "/api/auth/session":
        return send({ user: null, role: request.headers()["x-session-scope"] === "staff" ? role : null });
      case "/api/translations":
        return send({});
      case "/api/analytics/report":
        return route.fulfill({ status: 503, json: { error: "analytics.fixtureUnavailable" } });
      case adminUrl:
        assert.equal(request.headers()["x-session-scope"], "staff");
        if (request.method() === "PUT") {
          const body = request.postDataJSON();
          assert.equal(body.version, saved?.version ?? null);
          saved = { ...body, version: "fixture-" + ++writes };
        }
        return send(saved);
      case publicUrl: {
        publicReads++;
        if (noticeResponse) return noticeResponse(send);
        if (outage) return route.fulfill({ status: 503, json: { error: "settings.loadFailed" } });
        const now = Date.now();
        if (schedule) {
          schedule.start ??= now + 1_250;
          schedule.end ??= schedule.start + 1_900;
        }
        const notice = saved?.enabled && (!schedule || (now >= schedule.start && now < schedule.end))
          ? { version: saved.version, title: saved.title, message: saved.message } : null;
        const nextChangeInMs = schedule
          ? (now < schedule.start ? schedule.start - now : now < schedule.end ? schedule.end - now : null)
          : null;
        return send({ notice, nextChangeInMs });
      }
      default:
        return send([]);
    }
  });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  page.on("pageerror", (failure) => pageErrors.push(`${new URL(page.url()).pathname} ${failure.message}`));
  return page;
}
async function openRestaurantInfo(page) {
  await page.goto(origin + "/admin");
  const nav = page.getByRole("navigation", { name: "Admin sections" });
  await nav.hover();
  await nav.getByRole("button", { name: "Settings", exact: true }).click();
  await nav.getByRole("button", { name: "Restaurant Info" }).click();
}

function visitWithNoticeRead(page, path = "/") {
  return Promise.all([page.waitForResponse((response) => new URL(response.url()).pathname === publicUrl), page.goto(origin + path)]);
}
function popup(page, title) {
  return page.getByRole("complementary", { name: title });
}

try {
  browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined });
  const admin = await fixturePage();
  await openRestaurantInfo(admin);
  const section = admin.getByRole("region", { name: "Website Notice" });
  await section.getByRole("textbox", { name: "Notice title" }).fill("Updated opening hours");
  const title = "Updated opening hours";
  const message = "<b>" + "LongUnbrokenNoticeText".repeat(39) + "</b>\nOpen at noon.";
  await section.getByRole("textbox", { name: "Notice message" }).fill(message);
  await section.getByText("Optional schedule (Europe/Helsinki time)").waitFor();
  await section.getByLabel("Starts at").fill("2026-12-29T15:30");
  await section.getByLabel("Ends at").fill("2026-12-29T16:00");
  await section.getByRole("button", { name: "Preview notice" }).click();
  await popup(admin, title).waitFor();
  assert.equal(writes, 0);
  await section.getByRole("button", { name: "Close preview" }).click();
  await popup(admin, title).waitFor({ state: "detached" });
  await section.getByRole("button", { name: "Save notice" }).click();
  await section.getByText("Website notice saved.").waitFor();
  assert.deepEqual(saved, {
    title, message, enabled: false, startsAt: "2026-12-29T15:30", endsAt: "2026-12-29T16:00", version: "fixture-1",
  });
  assert.equal(publicReads, 0);
  await admin.reload();
  await admin.waitForFunction(() => document.querySelector('input[type="datetime-local"]')?.value === "2026-12-29T15:30");
  await section.getByLabel("Starts at").fill("");
  await section.getByLabel("Ends at").fill("");
  await section.getByRole("checkbox", { name: "Enable notice" }).check();
  await section.getByRole("button", { name: "Save notice" }).click();
  await section.getByText("Website notice saved.").waitFor();
  assert.equal(saved.enabled, true);
  assert.equal(saved.startsAt, null);
  assert.equal(saved.endsAt, null);
  await admin.context().close();
  console.log("PASS: owner dashboard preview, draft save, Helsinki inputs from a different timezone, reload and publish");

  role = "kitchen";
  const kitchen = await fixturePage();
  await openRestaurantInfo(kitchen);
  await kitchen.getByText("Restaurant info (shown site-wide)").waitFor();
  assert.equal(await kitchen.getByRole("region", { name: "Website Notice" }).count(), 0);
  await kitchen.context().close();
  role = "manager";
  console.log("PASS: kitchen staff do not see notice controls");

  for (const viewport of [{ width: 320, height: 400 }, { width: 768, height: 1024 }, { width: 1440, height: 900 }]) {
    const page = await fixturePage(viewport);
    await visitWithNoticeRead(page, "/menu");
    const card = popup(page, title);
    await card.waitFor();
    const bounds = await card.boundingBox();
    assert.ok(bounds.x >= 0 && bounds.y >= 0 && bounds.x + bounds.width <= viewport.width && bounds.y + bounds.height <= viewport.height);
    assert.equal(await card.locator("b").count(), 0);
    assert.equal(await card.locator("p").textContent(), message);
    assert.equal(await card.evaluate((element) => element.scrollWidth <= element.clientWidth), true);
    await card.getByRole("button", { name: /Dismiss website notice|Sulje ilmoitus/ }).click();
    await card.waitFor({ state: "detached" });
    await visitWithNoticeRead(page, "/about");
    assert.equal(await card.count(), 0);
    await page.context().close();
  }
  console.log("PASS: scrollable plain-text notice at mobile, tablet and desktop sizes, dismissal and session persistence");

  const customer = await fixturePage();
  await customer.clock.install();
  await visitWithNoticeRead(customer);
  await popup(customer, title).waitFor();
  saved = { ...saved, title: "New notice version", version: "fixture-next" };
  const focusRead = customer.waitForResponse((response) => new URL(response.url()).pathname === publicUrl);
  await customer.evaluate(() => window.dispatchEvent(new Event("focus")));
  await focusRead;
  await popup(customer, "New notice version").waitFor();
  saved = { ...saved, enabled: false, version: "fixture-disabled" };
  await customer.clock.fastForward(61_000);
  await popup(customer, "New notice version").waitFor({ state: "detached" });
  saved = { ...saved, title: "Republished notice", enabled: true, version: "fixture-republished" };
  const refreshRead = customer.waitForResponse((response) => new URL(response.url()).pathname === publicUrl);
  await customer.clock.fastForward(61_000);
  await refreshRead;
  await popup(customer, "Republished notice").waitFor();
  console.log("PASS: manual disable and republish refresh in an already-open tab without focus");
  for (const path of ["/order", "/track", "/login", "/admin"]) {
    const before = publicReads;
    await customer.goto(origin + path);
    await customer.waitForLoadState("networkidle");
    assert.equal(publicReads, before, path);
    assert.equal(await popup(customer, "Republished notice").count(), 0);
  }
  await customer.context().close();
  console.log("PASS: published edits show once as a new version, checkout and payment return never request the notice");

  schedule = {};
  const scheduled = await fixturePage();
  await visitWithNoticeRead(scheduled, "/about");
  const scheduledPopup = popup(scheduled, saved.title);
  assert.equal(await scheduledPopup.count(), 0);
  await scheduledPopup.waitFor({ timeout: 5000 });
  await scheduledPopup.waitFor({ state: "detached", timeout: 5000 });
  await scheduled.context().close();
  schedule = undefined;
  console.log("PASS: scheduled notice appears and expires while the page stays open");

  const heldResponse = Promise.withResolvers();
  let reads = 0;
  const noticeResponse = async (send) => {
    if (++reads === 1) {
      const { version, title, message } = saved;
      return send({ notice: { version, title, message }, nextChangeInMs: 61_000 });
    }
    await heldResponse.promise;
    return send({ notice: null, nextChangeInMs: null });
  };
  const slow = await fixturePage(undefined, noticeResponse);
  await slow.clock.install();
  await visitWithNoticeRead(slow, "/about");
  const expiring = popup(slow, saved.title);
  await expiring.waitFor();
  const refreshRequest = slow.waitForRequest((request) => new URL(request.url()).pathname === publicUrl);
  await slow.clock.fastForward(60_000);
  await refreshRequest;
  await slow.clock.fastForward(1_100);
  await expiring.waitFor({ state: "detached" });
  heldResponse.resolve();
  await slow.context().close();
  console.log("PASS: a notice expires on schedule while a refresh request is pending");

  outage = true;
  const offlineNotice = await fixturePage();
  await visitWithNoticeRead(offlineNotice, "/menu");
  await offlineNotice.locator("main h1").first().waitFor();
  assert.equal(await popup(offlineNotice, saved.title).count(), 0);
  await offlineNotice.context().close();
  assert.deepEqual(pageErrors, []);
  console.log("PASS: homepage hydrates with reduced motion enabled");
  console.log("PASS: a notice API outage leaves the website usable");
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  if (browser) await browser.close();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await app.close();
}
