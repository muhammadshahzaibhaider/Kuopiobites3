// Run after the frontend build. Only synthetic data and same-origin local assets.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import next from "next";
import { chromium } from "playwright";
import { DEFAULT_SETTINGS } from "../src/lib/hours.ts";

const app = next({ dev:false, hostname:"127.0.0.1" });
await app.prepare();
const server = createServer(app.getRequestHandler());
await new Promise(resolve => server.listen(0,"127.0.0.1",resolve));
const origin = "http://127.0.0.1:" + server.address().port;
const cases = [
  ["shawarma-88","Shawarma Ateria","ateria"],
  ["shawarma-90","Spicy Shawarma Ateria","spicy-ateria"],
  ["shawarma-92","Napoli Shawarma Ateria","napoli-ateria"],
  ["ok","Shawarma Rulla","rulla"],
  ["unknown","No local image",null],
];
const items = cases.map(([id,name])=>({id,name,cat:"shawarma",prices:[{label:"",value:10}],
  imageUrl:"/media/"+id+".webp"}));
let browser;
try {
  browser = await chromium.launch({executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined});
  const page = await browser.newPage({viewport:{width:390,height:844}});
  const failures = [];
  await page.route("**/*", route=>{
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    const path = url.pathname;
    if (path === "/media/ok.webp") return route.fulfill({path:"public/menu/shawarma/rulla.webp",contentType:"image/webp"});
    if (path.startsWith("/media/")) {
      failures.push(path);
      return route.fulfill({status:402,body:"unavailable"});
    }
    if (!path.startsWith("/api/")) return route.continue();
    const data = {
      "/api/items":items, "/api/categories":[{id:"shawarma",title:"Shawarma",en:"Shawarma"}],
      "/api/settings":DEFAULT_SETTINGS,"/api/auth/session":{user:null,role:null},
      "/api/store-closure":{until:null,serverTime:Date.now()}
    }[path] ?? [];
    return route.fulfill({json:{data}});
  });
  await page.goto(origin+"/menu?cat=shawarma");
  // Wait until the API fixture replaces the seed catalogue.
  await page.locator("#mi-unknown").waitFor();
  for (const [id,name,key] of cases) {
    const card = page.locator("#mi-"+id);
    await card.scrollIntoViewIfNeeded({timeout:8000});
    if (key) {
      const expected=id==="ok"?"/media/ok.webp":"/menu/shawarma/"+key+".webp";
      await page.waitForFunction(([id,src])=>{
        const img=document.querySelector("#mi-"+id+" img");
        return img && new URL(img.src).pathname===src && img.complete && img.naturalWidth>0;
      },[id,expected],{timeout:6000}).catch(async err => {
        console.error(id,await card.locator("img").evaluateAll(ns=>ns.map(n=>[n.getAttribute("src"),n.complete,n.naturalWidth])));
        throw err;
      });
      assert.equal(await card.locator("img").first().getAttribute("alt"),name);
    } else await card.locator('[role="img"][aria-label="No local image"]').waitFor({timeout:6000});
  }
  assert.equal(failures.length,4);
  console.log("PASS three 402 responses recover local dish photos, existing image preserved, missing fallback ends at icon");
} catch(error) {
  console.error(error); process.exitCode=1;
} finally {
  await browser?.close(); server.closeAllConnections(); server.close(); await app.close();
}
