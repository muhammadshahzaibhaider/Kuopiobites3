// Against a local production build only. All API calls are intercepted.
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
const email = "customer@example.invalid";
let browser;
try {
  browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined });
  for (const width of [375, 1280]) {
    const page = await browser.newPage({ viewport: { width, height: 850 }, reducedMotion: "reduce" });
    page.setDefaultTimeout(6500);
    const calls = [], errors = [];
    page.on("pageerror", error => errors.push(error.message));
    let duplicate = false, offline = false;
    await page.route("**/*", route => {
      const req = route.request(), url = new URL(req.url()), path = url.pathname;
      if (url.origin !== origin) return route.abort();
      if (!path.startsWith("/api/")) return route.continue();
      const send = data => route.fulfill({ json: { data } });
      if (req.method() === "POST") calls.push([path, req.postDataJSON()]);
      switch (path) {
        case "/api/settings": return send(DEFAULT_SETTINGS);
        case "/api/settings/website-notice": return send({ notice: null, nextChangeInMs: null });
        case "/api/store-closure": return send({ until: null, serverTime: Date.now() });
        case "/api/translations": return send({});
        case "/api/auth/csrf": return send({ csrfToken: "a".repeat(40) });
        case "/api/auth/session": return send({ user: null, role: null });
        case "/api/auth/register": return duplicate
          ? route.fulfill({ status: 409, json: { error: "auth.emailInUse" } })
          : send({ needsConfirmation: true });
        case "/api/auth/forgot-password": return offline ? route.abort() : send({ ok: true });
        case "/api/auth/reset-password": return send({ ok: true });
        default: return send([]);
      }
    });
    const form = page.locator("form").filter({ has: page.locator('input[type="email"]') });
    const recover = form.getByRole("button", { name: "Recover account" });
    const password = "Fixture123";
    await page.goto(origin + "/signup");
    await form.getByPlaceholder("Full name").fill("Test Customer");
    await form.getByPlaceholder("Email", { exact: true }).fill(email);
    await form.getByPlaceholder("Password", { exact: true }).fill(password);
    await form.getByPlaceholder("Confirm password").fill(password);
    await form.getByRole('button', { name: 'Create account' }).click();
    const status = form.getByRole("status");
    await status.waitFor();
    const message = await status.innerText();
    assert.doesNotMatch(message, /account created|already registered/i);
    assert.equal(calls.length, 1);
    duplicate = true;
    const response = page.waitForResponse(r => r.url().endsWith("/auth/register") && r.status() === 409);
    await form.getByRole('button', { name: 'Create account' }).click();
    await response;
    await status.waitFor();
    assert.equal(await status.innerText(), message);
    await recover.click();
    assert.equal(await form.getByPlaceholder("Email", { exact: true }).inputValue(), email);
    assert.equal(await form.locator('input[autocomplete="new-password"]').count(), 0);
    assert.equal(calls.length, 2);
    offline = true;
    await form.getByRole("button", { name: "Send reset link" }).click();
    await form.getByRole("alert").waitFor();
    offline = false;
    await form.getByRole("button", { name: "Send reset link" }).click();
    await status.waitFor();
    assert.deepEqual(calls.slice(2), Array(2).fill(["/api/auth/forgot-password", { email }]));
    await page.getByText("Back to sign in", { exact: false }).first().click();
    assert.equal(await form.getByPlaceholder("Password", { exact: true }).inputValue(), "");
    assert.equal(await page.locator('a[href="/api/auth/google"]').count(), 1);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.goto(origin + "/auth/reset?type=recovery&token_hash=" + "f".repeat(48));
    await page.getByPlaceholder("New password", { exact: true }).fill(password);
    await page.getByPlaceholder("Confirm new password").fill(password);
    await page.getByRole("button", { name: "Update password" }).click();
    await page.getByRole("heading", { name: "Password updated" }).waitFor();
    assert.equal(page.url(), origin + "/auth/reset");
    await page.locator('main a[href="/login"]').click();
    await page.waitForURL(origin + "/login");
    await form.getByPlaceholder("Email", { exact: true }).waitFor();
    assert.equal(calls.filter(([path]) => path === "/api/auth/reset-password").length, 1);
    await page.evaluate(() => localStorage.setItem("kb_lang", "fi"));
    await page.goto(origin + "/signup");
    await form.getByRole("button", { name: "Palauta tili" }).click();
    await form.getByRole("button", { name: "Send reset link" }).click();
    await form.getByText("Enter a valid email address.").waitFor();
    assert.equal(calls.length, 5);
    assert.deepEqual(errors, []);
    console.log(width + "px | neutral signup, duplicate, recovery retry, clean sign-in after reset OK");
    await page.close();
  }
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  await browser?.close();
  server.closeAllConnections();
  server.close();
  await app.close();
}
