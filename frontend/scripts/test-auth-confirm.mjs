import assert from "node:assert/strict";
import { chromium } from "playwright";
import { DEFAULT_SETTINGS } from "../src/lib/hours.ts";

// Run against a local production build. Never send callback fixtures to an API.
const base = "http://127.0.0.1:3221";
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
const proof = "#access_token=test-access&refresh_token=test-refresh&provider_token=test-provider";
const google = "?next=/account";
const code = "code=example-authorization-code";
const cases = [
  [google + proof, "account", 1],
  [google + "&" + code, "account", 1],
  [google + "#error=access_denied&error_code=access_denied", "Sign-in cancelled", 0],
  [google + "#error=server_error&error_code=unexpected_failure&error_description=secret-detail", "Sign-in failed", 0],
  [google + "&error=server_error&" + code, "Sign-in failed", 0],
  [google + "#access_token=incomplete", "Sign-in failed", 0],
  [google + proof, "Sign-in failed", 1, "no-session"],
  [google + proof, "Sign-in failed", 1, "rejected"],
  ["?next=https://invalid.example&" + code, "account", 1],
  ["?token_hash=example-confirmation-hash&type=signup", "Email confirmed", 1],
  ["?error_code=otp_expired", "Confirmation link invalid", 0],
  ["", "Confirmation link invalid", 0],
];

try {
  for (const width of [375, 1280]) {
    for (const [suffix, expected, count, mode] of cases) {
      const page = await browser.newPage({ viewport: { width, height: 812 }, isMobile: width === 375 });
      let calls = 0, signedIn = false, outside = false;
      const errors = [];
      page.on("pageerror", error => errors.push(error.message));
      await page.route("**/*", async route => {
        const url = new URL(route.request().url());
        if (url.origin !== base) {
          if (route.request().isNavigationRequest()) outside = true;
          return route.abort();
        }
        if (!url.pathname.startsWith("/api/")) return route.continue();
        let data = [];
        if (url.pathname === "/api/settings") data = DEFAULT_SETTINGS;
        if (url.pathname === "/api/auth/csrf") data = { csrfToken: "fixture" };
        if (url.pathname === "/api/auth/confirm-email") {
          calls++;
          if (mode === "rejected") return route.fulfill({ status: 400, json: { error: "auth.confirmationInvalid" } });
          signedIn = mode !== "no-session" && !suffix.includes("token_hash");
          data = { confirmed: true };
        }
        if (url.pathname === "/api/auth/session") {
          data = { role: null, user: signedIn ? { id: "fixture", name: "Test", addresses: [] } : null };
        }
        return route.fulfill({ json: { data } });
      });
      await page.goto(base + "/auth/confirm" + suffix);
      if (expected === "account") {
        await page.waitForURL(base + "/account", { timeout: 6000 });
        await page.getByText("moi, Test!", { exact: true }).waitFor({ timeout: 5000 });
      }
      else {
        await page.getByRole("heading", { name: expected }).waitFor({ timeout: 4000 });
        assert.equal(new URL(page.url()).href, base + "/auth/confirm");
        assert.ok(!(await page.locator("body").innerText()).includes("secret-detail"));
        assert.equal(await page.locator("main a").first().getAttribute("href"), "/login");
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      }
      assert.deepEqual(errors, []);
      assert.equal(outside, false);
      assert.equal(calls, count);
      await page.close();
    }
    console.log(width + "px: " + cases.length + " callback cases passed");
  }
} finally {
  await browser.close();
}
