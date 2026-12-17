// Run against a production build. No real API, payment or customer data.
import { setTimeout as sleep } from "node:timers/promises";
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
const item = { id: "fixture", cat: "pizza2", desc: "mozzarella, salami", name: "Test pizza", prices: [{label:"Medium", value:10}] };
const brunch = {id:"brunch",name:"Sunday brunch",cat:"specials",prices:[{label:"",value:10}],availability:{mode:"preorder_only"}};
const puri = {id:"side",name:"Extra Puri",cat:"specials",prices:[{label:"",value:1}]};
const user = { id: "fixture-user", name: "Fixture", favorites: [], addresses: [] };
let browser;
try {
  browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined });
  const context = await browser.newContext({ viewport:{ width:390, height:844 }, reducedMotion:"reduce",hasTouch:true });
  const page = await context.newPage();
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  let signedIn = false, rows = [], writes = 0, fail = false, quotes = 0;
  await page.context().route("**/*", async route => {
    const req = route.request(), url = new URL(req.url()), path = url.pathname;
    if (url.origin !== origin) return route.abort();
    if (!path.startsWith("/api/")) return route.continue();
    const send = data => route.fulfill({ json:{data} });
    switch (path) {
      case "/api/settings": return send({...DEFAULT_SETTINGS,preorder:{...DEFAULT_SETTINGS.preorder,enabled:true,slots:["12:00"]}});
      case "/api/items": return send([item,brunch,puri]);
      case "/api/categories": return send([{id:item.cat,title:"Pizzas",en:"Pizzas"},{id:"specials",title:"Specials",en:"Specials"}]);
      case "/api/auth/session": return send({user:signedIn ? user : null,role:null});
      case "/api/auth/csrf": return send({csrfToken:"a".repeat(40)});
      case "/api/store-closure": return send({until:null,serverTime:Date.now()});
      case "/api/cart": return send(rows);
      case "/api/cart/price": {
        quotes++;
        const lines = req.postDataJSON().lines.map(line => line.pizza?.builder ? { ...line, unitPrice:14 } : line);
        const total = lines.reduce((s,l)=>s+l.unitPrice*l.qty,0);
        return send({lines,total,subtotal:total,deliveryFee:0,vat:1,invalidCount:0});
      }
      case "/api/cart/lines": {
        const line = req.postDataJSON();
        writes++;
        await sleep(120);
        if (fail) return route.fulfill({status:503,json:{error:"test"}});
        const prev = rows.find(l=>l.key===line.key);
        if (prev) prev.qty += line.qty;
        else rows.push(line);
        return send(rows);
      }
      default:
        if (path.startsWith("/api/cart/lines/")) {
          const key = decodeURIComponent(path.split("/").pop());
          await sleep(75);
          if (req.method()==="PATCH") rows.find(l=>l.key===key).qty = req.postDataJSON().qty;
          if (req.method()==="DELETE") rows = rows.filter(l=>l.key!==key);
          return send(rows);
        }
        return send([]);
    }
  });
  const button = name => page.getByRole("button",{name});
  async function add(note) {
    await page.locator("#mi-fixture").getByText(item.name,{exact:true}).click();
    const dialog = page.getByRole("dialog",{name:item.name});
    await dialog.getByRole("button",{name:/^onion/i}).click();
    await dialog.getByRole("button",{name:/^onion/i}).click();
    await dialog.getByRole("textbox").fill(note);
    await dialog.getByRole("button",{name:/^Add to cart/}).click();
  }
  await page.goto(origin+"/menu?cat=pizza2");
  await add("Slice separately");
  await page.getByText("Log in to keep going").waitFor();
  assert.equal(writes,0);
  assert.equal(await page.getByText(/added to cart/i).count(),0);
  signedIn = true;
  await page.reload();
  await button("View cart").waitFor();
  assert.equal(writes,1);
  assert.equal(quotes,0);
  await page.getByRole("status").getByText(/Slice separately/).waitFor();
  await page.locator(".z-\\[90\\]").waitFor({state:"hidden"});
  if (process.env.CART_SCREENSHOTS)
    await page.screenshot({path:process.env.CART_SCREENSHOTS+"/confirmation-390.png"});
  await button("View cart").press("Enter");
  const drawer = page.getByLabel("Shopping cart",{exact:true});
  await drawer.getByText(/Slice separately/).waitFor();
  assert.match(await drawer.innerText(),/2× onion/i);
  await button("Close cart").click();
  await add("Cut in half");
  await button("View cart").click();
  assert.equal(rows.length,2);
  await drawer.getByText(/Cut in half/).waitFor();
  console.log("PASS guest gate, replay, distinct pizza notes, topping counts");
  const until = async check => {
    const end = Date.now()+5000;
    while (!check()) { if (Date.now()>end) assert.fail("fixture timeout"); await sleep(30); }
  };
  const more = drawer.getByRole("button",{name:"Increase"}).first();
  await more.click();
  await more.click();
  await until(()=>rows[0].qty===3);
  assert.equal(rows[1].qty,1);
  await drawer.getByRole("button",{name:"Decrease"}).first().click();
  await until(()=>rows[0].qty===2);
  await drawer.getByRole("button",{name:/remove Test/i}).last().click();
  await until(()=>rows.length===1);
  assert.equal(rows[0].note,"Slice separately");
  await button("Close cart").click();
  fail=true;
  await add("Should fail");
  await page.getByText(/could not confirm/i).waitFor();
  assert.equal(await page.getByText("Added to cart",{exact:true}).count(),0);
  assert.equal(rows.length,1);
  await button("Keep browsing").click();
  fail=false;
  await add("Slice separately");
  await button("View cart").click();
  assert.equal(rows[0].qty,3);
  console.log("PASS targeted rapid edits, failure recovery and identical merge");
  const legacy={key:"legacy|L|[]",itemId:"other",name:"Meal",variantLabel:"L",options:["Cola","Garlic dip"],qty:1,unitPrice:8};
  rows.push(legacy,{...rows[0],key:"builder",name:"Custom pizza",qty:1,note:"Please cut into eight slices. Serve the dip on the side. Keep the pizzas in separate boxes and mark this one with a star.",
    pizza:{...rows[0].pizza,builder:true,included:[],extras:[{label:"sipuli",count:3}]}});
  await page.reload();
  await button(/Open cart, 5 items/).click();
  await drawer.getByText(/Cola/).waitFor();
  assert.match(await drawer.innerText(),/Selected toppings · 3× onion/i);
  assert.doesNotMatch(decodeURIComponent(await drawer.getByRole("link",{name:/WhatsApp/}).getAttribute("href")),/Slice separately/);
  await drawer.getByText("€14.00",{exact:true}).waitFor();
  await drawer.getByText("€36.00",{exact:true}).waitFor();
  const inspect = async (view,label) => {
    for (const width of [320,375,390,430,768,1024,1440]) {
      await page.setViewportSize({width,height:844});
      await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
      if (label==="checkout") await view.evaluate(el=>el.scrollIntoView({block:"center"}));
      const dims=await view.evaluate(el=>[el.scrollWidth,el.clientWidth,document.documentElement.scrollWidth]);
      assert.ok(dims[0]<=dims[1]+1 && dims[2]<=width+1,label+" overflow "+width+" "+dims);
      if (process.env.CART_SCREENSHOTS && [390,1440].includes(width))
        await page.screenshot({path:process.env.CART_SCREENSHOTS+"/"+label+"-"+width+".png"});
    }
    console.log("PASS",label,"320 375 390 430 768 1024 1440");
  };
  await page.waitForFunction(()=>document.querySelector("aside[aria-label='Shopping cart']").getBoundingClientRect().right<=window.innerWidth+1);
  await inspect(drawer,"drawer");
  await drawer.getByRole("button",{name:/Checkout/}).click();
  await page.waitForURL("**/order");
  const summary=page.locator("main ul").filter({hasText:"Slice separately"}).first();
  await summary.getByText(/Cola/).waitFor();
  assert.match(await summary.innerText(),/3× onion/i);
  await drawer.waitFor({state:"hidden"});
  await summary.evaluate(el=>el.scrollIntoView({block:"center"}));
  await inspect(summary,"checkout");
  await button(/^fi$/i).first().click();
  await summary.getByText(/Valitut täytteet/).waitFor();
  assert.equal(writes,4);
  console.log("PASS reload, legacy, builder, EN/FI, private notes, writes", writes, "quotes",quotes);
  await button(/^en$/i).first().click();
  signedIn=false;
  rows=[];
  await page.goto(origin+"/menu?cat=specials");
  await page.locator("#mi-brunch").getByText(brunch.name,{exact:true}).click();
  const popup=page.getByRole("dialog",{name:brunch.name});
  await popup.getByRole("button",{name:"12:00",exact:true}).click();
  await popup.getByRole("button",{name:"Increase"}).last().click();
  await popup.getByRole("button",{name:/^Pre-order/}).click();
  await page.getByText("Log in to keep going").waitFor();
  assert.equal(writes,4);
  signedIn=true;
  await page.reload();
  await button("View cart").waitFor();
  assert.deepEqual(rows.map(l=>l.itemId),["brunch","side"]);
  assert.deepEqual(rows[0].preorder,rows[1].preorder);
  await page.reload();
  await button(/Open cart, 2 items/).waitFor();
  assert.equal(writes,6);
  console.log("PASS guest preorder and extra puri replay once");
  signedIn=false;
  await page.goto(origin+"/menu?cat=pizza2");
  await add("Failed replay");
  await page.getByText("Log in to keep going").waitFor();
  signedIn=true;
  fail=true;
  await page.reload();
  await page.getByText(/could not confirm/i).waitFor();
  assert.equal(await page.getByText("Added to cart",{exact:true}).count(),0);
  await page.reload();
  await button(/Open cart, 2 items/).waitFor();
  assert.equal(writes,7);
  console.log("PASS failed replay reports an error and does not increment again");
  fail=false;
  rows=[];
  const tab=await page.context().newPage();
  tab.setDefaultTimeout(6000);
  await Promise.all([tab,page].map(async target=>{
    await target.goto(origin+"/menu?cat=pizza2");
    await target.locator("#mi-fixture").getByText(item.name,{exact:true}).click();
    const dialog=target.getByRole("dialog",{name:item.name});
    await dialog.getByRole("textbox").fill(target===page?"One":"Two");
    await dialog.getByRole("button",{name:/^Add to cart/}).click();
    await target.getByRole("button",{name:"View cart"}).waitFor();
  }));
  await tab.close();
  await page.reload();
  await button(/Open cart, 2 items/).waitFor();
  assert.deepEqual(rows.map(l=>l.note).sort(),["One","Two"]);
  assert.equal(writes,9);
  console.log("PASS two tabs persist distinct notes after refresh");
  assert.deepEqual(errors,[]);
} catch (error) {
  console.error(error);
  process.exitCode=1;
} finally {
  await browser?.close();
  await new Promise(resolve=>server.close(resolve));
  await app.close();
}
