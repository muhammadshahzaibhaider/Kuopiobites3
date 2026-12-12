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
const item = {
  id: "fixture-preorder", cat: "specials", name: "Fixture preorder",
  prices: [{ label: "", value: 10 }], availability: { mode: "preorder_only" },
};
const user = { id: "fixture-user", name: "Fixture", favorites: [], addresses: [] };
const settings = {
  ...DEFAULT_SETTINGS,
  preorder: { ...DEFAULT_SETTINGS.preorder, enabled: true, cutoffDay: 6, cutoffTime: "18:00", slots: ["12:00"] },
};
const writes = [];
let browser;
try {
  browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined,
  });
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, timezoneId: "America/Los_Angeles" });
  await page.clock.setFixedTime(new Date("2026-12-12T15:59:00Z"));
  await page.route("**/*", (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin) return route.abort();
    if (!url.pathname.startsWith("/api/")) return route.continue();
    const send = (data) => route.fulfill({ json: { data } });
    switch (url.pathname) {
      case "/api/settings": return send(settings);
      case "/api/items": return send([item]);
      case "/api/categories": return send([{ id: "specials", title: "Specials", en: "Specials" }]);
      case "/api/auth/session": return send({ user, role: null });
      case "/api/auth/csrf": return send({ csrfToken: "a".repeat(40) });
      case "/api/store-closure": return send({ until: null, serverTime: Date.now() });
      case "/api/cart/lines":
        writes.push(request.postDataJSON());
        return send(writes);
      default: return send([]);
    }
  });

  await page.goto(origin + "/menu?cat=specials");
  const itemCard = page.locator("#mi-fixture-preorder");
  await itemCard.getByText(item.name, { exact: true }).click();
  const dialog = page.getByRole("dialog", { name: item.name });
  const slot = dialog.getByRole("button", { name: "12:00", exact: true });
  const add = dialog.getByRole("button", { name: /^Pre-order/ });
  const firstSunday = dialog.getByRole("button", { name: /13/ }).first();
  await firstSunday.waitFor();
  await slot.click();
  assert.equal(await add.isEnabled(), true);

  await page.clock.setFixedTime(new Date("2026-12-12T16:00:00Z"));
  await firstSunday.waitFor({ state: "detached", timeout: 4000 });
  assert.equal(await add.isEnabled(), false);
  assert.equal(await slot.getAttribute("aria-pressed"), "false");
  assert.equal(writes.length, 0);

  await slot.click();
  const write = page.waitForRequest((request) => new URL(request.url()).pathname === "/api/cart/lines");
  await add.click();
  assert.deepEqual((await write).postDataJSON().preorder, { date: "2026-12-20", time: "12:00" });
  console.log("PASS: an open preorder form drops the expired Sunday and requires a new time before adding");
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  await browser?.close();
  await new Promise((resolve) => server.close(resolve));
}
