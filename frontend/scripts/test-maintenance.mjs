// Run after building with an unreachable loopback API. Never use a live backend.
import assert from "node:assert/strict";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { cpSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { chromium } from "playwright";

const origin = "http://127.0.0.1:49701";
const deadApi = "http://127.0.0.1:49702";
cpSync("public", ".next/standalone/public", { recursive: true });
cpSync(".next/static", ".next/standalone/.next/static", { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
const page = await browser.newPage({ locale: "en-US" });
const unexpected = [];
page.on("pageerror", error => unexpected.push(error.message));
page.on("console", message => {
  if (message.type() === "error" && !message.text().includes("503")) unexpected.push(message.text());
});
await page.route("**/*", route => {
  const url = new URL(route.request().url());
  if (url.origin !== origin || url.pathname.startsWith("/api/")) {
    unexpected.push(url.pathname);
    return route.abort();
  }
  return route.continue();
});

const stale = await browser.newPage();
async function check(on, prime = false) {
  const server = spawn(process.execPath, [".next/standalone/server.js"], {
    env: { ...process.env, HOSTNAME: "127.0.0.1", PORT: "49701", API_UPSTREAM_URL: deadApi, MAINTENANCE_MODE: String(on) }, stdio: ["ignore", "ignore", "inherit"],
  });
  try {
    for (let i = 0; i < 100; i++) {
      if (server.exitCode !== null) throw Error("Next failed to start");
      if (await fetch(origin + "/favicon.ico").then(r => r.ok, () => false)) break;
      await sleep(100);
    }
    if (prime) {
      await stale.route("**/api/**", route => route.fulfill({ status: 503, json: { error: "unavailable" } }));
      const hydrated = stale.waitForResponse("**/api/store-closure");
      await stale.goto(origin + "/menu");
      await hydrated;
      await stale.evaluate(() => localStorage.setItem("fixture", "kept"));
      return;
    }
    if (on) {
      // Simulate an existing tab resuming after activation with no working database.
      await stale.unroute("**/api/**");
      await stale.evaluate(() => window.dispatchEvent(new Event("online")));
      await stale.getByText("We'll Be Back Soon!", { exact: true }).waitFor({timeout: 10000});
      assert.equal(await stale.evaluate(() => localStorage.getItem("fixture")), "kept");
      await stale.close();
      console.log("Stale tab entered maintenance after the closure check and retained storage");
    }
    for (const path of ["/", "/menu", "/order", "/login", "/account", "/track?id=example", "/track/example", "/cart", "/checkout", "/dining", "/reservations", "/bookmarked"]) {
      const r = await fetch(origin + path);
      if (on) {
        assert.equal(r.status, 503, path);
        assert.equal(r.headers.get("retry-after"), "300");
        assert.match(r.headers.get("cache-control"), /no-store/);
        assert.match(await r.text(), /We'll Be Back Soon!/);
      } else if (["/", "/menu", "/order"].includes(path)) assert.equal(r.status, 200, path);
    }
    for (const path of ["/admin", "/track?id=sample&payment=success", "/logo.png"]) {
      assert.equal((await fetch(origin + path)).status, 200, path);
    }
    if (!on) {
      const health = await fetch(origin + "/api/health");
      assert.equal(health.status, 503);
      assert.equal((await health.json()).error, "net.offline");
      assert.doesNotMatch(JSON.stringify([...health.headers]), /49702/);
      // Revisit the same URL in the same tab without executing restored app scripts.
      await page.route("**/_next/static/**/*.js*", route => route.abort());
      const r = await page.goto(origin + "/order", { waitUntil: "commit" });
      assert.equal(r.status(), 200);
      assert.equal(r.headers()["x-kb-maintenance"], undefined);
      console.log("OFF: normal page responses restored");
      return;
    }
    for (const path of ["/api/checkout/session", "/api/orders"]) {
      const r = await fetch(origin + path, { method: "POST" });
      assert.equal(r.status, 503);
      assert.equal((await r.json()).error, "maintenance.active");
    }
    for (const [width, height] of [[1440,900],[768,1024],[390,844],[320,640]]) {
      await page.setViewportSize({ width, height });
      const r = await page.goto(origin + "/order");
      assert.equal(r.status(), 503);
      assert.equal(await page.locator("img").evaluate(img => img.naturalWidth > 0), true);
      await page.evaluate(() => localStorage.setItem("fixture-cart", "kept"));
      for (const lang of ["en", "fi"]) {
        if (lang === "fi") await page.getByText("Suomeksi").click();
        await page.locator("html[lang=" + lang + "]").waitFor();
        await page.evaluate(() => document.fonts.ready);
        assert.equal(await page.locator("h1").innerText(), lang === "fi" ? "Palaamme pian!" : "We'll Be Back Soon!");
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
        const links = await page.locator("a").evaluateAll(a => a.map(el => el.href));
        for (const prefix of ["tel:+358449816223","mailto:hello@kuopiobites.fi","https://www.google.com/maps/dir/","https://www.facebook.com/","https://www.instagram.com/kuopiobites.fi","https://wa.me/358449816223"]) {
          assert.ok(links.some(url => url.startsWith(prefix)), prefix);
        }
        assert.equal(await page.evaluate(() => localStorage.getItem("fixture-cart")), "kept");
        if (process.env.KB_SHOTS) await page.screenshot({path: `${process.env.KB_SHOTS}/${lang}-${width}.png`,fullPage:true});
      }
      await page.getByText("English").click();
    }
    await page.goto(origin + "/order");
    assert.deepEqual(unexpected, []);
    console.log("ON: 503, routing, headers, contacts, storage, EN/FI, four widths, no API or external requests");
  } finally {
    if (server.exitCode === null) { server.kill(); await once(server, "exit"); }
  }
}
try { await check(false, true); await check(true); await check(false); } finally { await browser.close(); }
