/** Built frontend against local fixture APIs. Database enforcement is tested separately. */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import next from "next";
import { chromium } from "playwright";
import { DEFAULT_SETTINGS } from "../src/lib/hours.ts";

const app = next({ dev: false, hostname: "127.0.0.1" });
await app.prepare();
const server = createServer(app.getRequestHandler());
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const origin = "http://127.0.0.1:" + server.address().port;
const user = { id: "customer-fixture", name: "Test Customer", email: "fixture@example.invalid", addresses: [] };
const order = { id: "KB-feedback", userId: user.id, createdAt: Date.now(), type: "pickup", status: "preparing",
  lines: [], total: 10, subtotal: 10, vat: 1.2, deliveryFee: 0, paymentStatus: "paid", customer: user };
const shownSessions = new Set();
const errors = [];
const inboxPages = [];
const orderContact = {
  name: "<b>Order contact</b>", email: "long".repeat(15) + "@example.invalid",
  items: [{ name: "Old pizza", quantity: 2, variant: "Perhe" }, { name: "Tea", quantity: 1, variant: "" }],
};
let submitted = null, submissions = 0, promptRequests = 0, feedbackAvailable = true, staffRole = "owner", signedIn = true;
let browser;

async function visit(lang = "en") {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  await context.addInitScript(lang => { if (!localStorage.getItem("kb_lang")) localStorage.setItem("kb_lang", lang); }, lang);
  await context.route("**/*", async route => {
    const req = route.request(), url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (!url.pathname.startsWith("/api/")) return route.continue();
    const ok = data => route.fulfill({ json: { data } });
    const fail = () => route.fulfill({ status: 503, json: { error: "fixture.unavailable" } });
    switch (url.pathname) {
      case "/api/auth/session":
        return ok(req.headers()["x-session-scope"] === "staff" ? { user: null, role: staffRole } : { user: signedIn ? user : null, role: null });
      case "/api/auth/csrf": return ok({ csrfToken: "a".repeat(43) });
      case "/api/settings": return ok(DEFAULT_SETTINGS);
      case "/api/order-streak": return ok({ enabled: false });
      case "/api/analytics/report": return fail();
      case "/api/store-closure": return ok({ until: null, serverTime: Date.now() });
      case "/api/orders/KB-feedback": return ok(signedIn ? order : {
        ...order, userId: undefined, customer: { name: "", email: "", phone: "" },
      });
      case "/api/account/orders": return ok([order]);
      case "/api/account/feedback":
        return feedbackAvailable ? ok(order.status === "completed" && !submitted ? [order.id] : []) : fail();
      case "/api/account/feedback/prompt": {
        promptRequests++;
        if (!feedbackAvailable) return fail();
        const { session, trackingOrder } = req.postDataJSON();
        assert.match(session, /^[a-f0-9-]{36}$/i);
        if (trackingOrder) assert.equal(trackingOrder, order.id);
        if (submitted || order.status !== "completed" || shownSessions.has(session)) return ok({ orderId: null });
        shownSessions.add(session);
        return ok({ orderId: order.id });
      }
      case "/api/account/feedback/KB-feedback": {
        submissions++;
        if (!feedbackAvailable) return fail();
        submitted = req.postDataJSON();
        return ok({ saved: true });
      }
      case "/api/admin/feedback": {
        const page = Number(url.searchParams.get("page"));
        inboxPages.push(page);
        const row = { order_id: order.id, rating: 4, comment: submitted?.comment, submitted_at: "2026-12-04T14:00:00Z" };
        return ok({ total: 26, average: 4, rows: page === 0 ? [
          { ...row, order: orderContact },
          ...Array.from({ length: 24 }, (_, i) => ({ ...row, order_id: "KB-" + i, comment: null })),
        ] : [{ ...row, order_id: "KB-history" }] });
      }
      default: return ok([]);
    }
  });
  const page = await context.newPage();
  page.on("pageerror", error => errors.push(error.message));
  return { context, page };
}

try {
  browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined });
  const { context, page } = await visit();
  await page.goto(origin + "/track/KB-feedback");
  await page.getByRole("heading", { name: "Order KB-feedback" }).waitFor();
  assert.equal(await page.getByRole("dialog", { name: "How was your order?" }).count(), 0);
  order.status = "completed";
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  const dialog = page.getByRole("dialog", { name: "How was your order?" });
  await dialog.waitFor();
  assert.equal(await dialog.getByRole("button", { name: "Submit Feedback" }).isDisabled(), true);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await dialog.getByRole("button", { name: "Maybe Later" }).click();
  await dialog.waitFor({ state: "detached" });
  const tab = await context.newPage();
  await tab.goto(origin + "/account");
  await tab.getByRole("button", { name: "Give Feedback" }).waitFor();
  assert.equal(await tab.getByRole("dialog", { name: "How was your order?" }).count(), 0);
  assert.equal(shownSessions.size, 1);
  console.log("PASS: completion triggers a dismissible mobile popup, with one prompt across tabs in the same visit");

  const finnish = await visit("fi");
  await finnish.page.goto(origin + "/account");
  const reminder = finnish.page.getByRole("dialog", { name: "Miten tilauksesi sujui?" });
  await reminder.waitFor();
  assert.equal(shownSessions.size, 2);
  await reminder.getByRole("button", { name: "Ehkä myöhemmin" }).click();
  await finnish.page.getByRole("button", { name: "Anna palautetta" }).click();
  await reminder.getByRole("radio", { name: "4 / 5" }).focus();
  await finnish.page.keyboard.press("Space");
  await reminder.getByRole("textbox").fill("x".repeat(501));
  const send = reminder.getByRole("button", { name: "Lähetä palaute" });
  assert.equal(await send.isDisabled(), true);
  const comment = "<b>Plain text</b>";
  await reminder.getByRole("textbox").fill(comment);
  feedbackAvailable = false;
  await send.click();
  await reminder.getByRole("alert").waitFor();
  assert.equal(await reminder.getByRole("textbox").inputValue(), comment);
  feedbackAvailable = true;
  await send.click();
  await reminder.waitFor({ state: "detached" });
  await finnish.page.getByText("Kiitos palautteestasi.").waitFor();
  assert.deepEqual(submitted, { rating: 4, comment });
  assert.equal(submissions, 2);
  assert.equal(await finnish.page.getByRole("button", { name: "Anna palautetta" }).count(), 0);
  console.log("PASS: Finnish next-visit reminder, manual history action, keyboard rating, character limit, retry and submission");

  const nextVisit = await visit();
  await nextVisit.page.goto(origin + "/account");
  await nextVisit.page.getByRole("heading", { name: "Your account", exact: true }).waitFor();
  assert.equal(await nextVisit.page.getByRole("dialog", { name: "How was your order?" }).count(), 0);
  assert.equal(shownSessions.size, 2);
  const beforeCheckout = promptRequests;
  await nextVisit.page.goto(origin + "/order");
  await nextVisit.page.waitForLoadState("networkidle");
  assert.equal(promptRequests, beforeCheckout);
  console.log("PASS: submission ends reminders and checkout makes no feedback claim requests");

  await nextVisit.context.addInitScript(() => {
    localStorage.setItem("kb_admin_tabs", JSON.stringify(["customers.feedback"]));
    localStorage.setItem("kb_admin_active", JSON.stringify("customers.feedback"));
  });
  await nextVisit.page.goto(origin + "/admin");
  await nextVisit.page.getByText("Average rating").waitFor();
  assert.equal(await nextVisit.page.getByText(comment, { exact: true }).count(), 1);
  assert.equal(await nextVisit.page.getByText("Plain text", { exact: true }).count(), 0);
  assert.equal(await nextVisit.page.getByText("Total feedback", { exact: true }).count(), 1);
  const inbox = nextVisit.page.locator("section").filter({ hasText: "Average rating" }).last();
  await inbox.getByText(orderContact.name).waitFor();
  assert.equal(await inbox.locator("b").count(), 0);
  await inbox.getByText(orderContact.email).waitFor();
  await inbox.getByText("2× Old pizza (Perhe), 1× Tea").waitFor();
  assert.equal(await inbox.evaluate(el => el.scrollWidth <= el.clientWidth), true);
  assert.deepEqual(inboxPages, [0]);
  await inbox.getByRole("button", { name: "Next", exact: true }).click();
  await inbox.getByText(/KB-history/).waitFor();
  assert.equal(await inbox.getByText(orderContact.email).count(), 0);
  assert.equal(await inbox.getByText(comment, { exact: true }).count(), 1);
  await inbox.getByRole("button", { name: "Previous", exact: true }).click();
  await inbox.getByText(orderContact.email).waitFor();
  assert.deepEqual(inboxPages, [0, 1, 0]);
  await nextVisit.page.evaluate(() => localStorage.setItem("kb_lang", "fi"));
  await nextVisit.page.reload();
  for (const label of ["Asiakkaan nimi", "Sähköposti", "Tilatut tuotteet"]) {
    await nextVisit.page.getByText(label, { exact: true }).first().waitFor();
  }
  await nextVisit.page.getByText(orderContact.email).waitFor();
  await nextVisit.page.evaluate(() => localStorage.setItem("kb_lang", "en"));
  console.log("PASS: mobile owner details, plain text, variants, EN/FI, pagination and no stale contact");
  staffRole = "manager";
  await nextVisit.page.reload();
  await nextVisit.page.getByRole("button", { name: "Open navigation" }).waitFor();
  await nextVisit.page.getByRole("button", { name: "Open navigation" }).click();
  await nextVisit.page.getByRole("button", { name: "Customers", exact: true }).click();
  assert.equal(await nextVisit.page.getByRole("button", { name: "Feedback", exact: true }).count(), 0);
  assert.equal(await nextVisit.page.getByText("Average rating").count(), 0);
  assert.equal(await nextVisit.page.getByText(orderContact.email).count(), 0);
  assert.deepEqual(inboxPages, [0, 1, 0, 0]);
  console.log("PASS: owner inbox statistics and literal comments, and no inbox for a manager with a saved tab");

  signedIn = false;
  const guest = await visit();
  const beforeGuest = promptRequests;
  await guest.page.goto(origin + "/track/KB-feedback");
  await guest.page.getByRole("heading", { name: "Order KB-feedback" }).waitFor();
  assert.equal(promptRequests, beforeGuest);
  assert.deepEqual(errors, []);
  console.log("PASS: guest tracking remains available without a feedback request");
} finally {
  await browser?.close();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  await app.close();
}
