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
const user = { id: "fixture-user", name: "Fixture", email:"test@example.invalid", phone:"0401234567", favorites: [], addresses: [] };
const userB = { ...user, id:"fixture-user-b", name:"Second fixture", email:"other@example.invalid" };
let browser;
try {
  browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined });
  const context = await browser.newContext({ viewport:{ width:390, height:844 }, reducedMotion:"reduce",hasTouch:true });
  const page = await context.newPage();
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  let mode="", imports=0, checkouts=0;
  let signedIn = false, rows = [], writes = 0, fail = false, quotes = 0;
  let splitAccounts = false, activeUser = user;
  let favoriteGate;
  const accountRows = new Map();
  await page.context().route("**/*", async route => {
    const req = route.request(), url = new URL(req.url()), path = url.pathname;
    if (url.origin !== origin) return route.abort();
    if (!path.startsWith("/api/")) return route.continue();
    const send = data => route.fulfill({ json:{data} });
    switch (path) {
      case "/api/settings": return send({...DEFAULT_SETTINGS,radiusKm:20,hours:Object.fromEntries(Array.from({length:7},(_,i)=>[i,{open:"00:00",close:"23:59"}])),preorder:{...DEFAULT_SETTINGS.preorder,enabled:true,slots:["12:00"]}});
      case "/api/items": return send([item,brunch,puri]);
      case "/api/categories": return send([{id:item.cat,title:"Pizzas",en:"Pizzas"},{id:"specials",title:"Specials",en:"Specials"}]);
      case "/api/auth/session": return send({user:signedIn ? activeUser : null,role:null});
      case "/api/auth/csrf": return send({csrfToken:"a".repeat(40)});
      case "/api/store-closure": return send({until:null,serverTime:Date.now()});
      case "/api/auth/logout": signedIn=false;if(!splitAccounts) rows=[];return send({ok:true});
      case "/api/auth/login": {
        if (splitAccounts) {
          accountRows.set(activeUser.id,rows);
          activeUser=req.postDataJSON().email===userB.email ? userB : user;
          rows=accountRows.get(activeUser.id) ?? [];
        }
        signedIn=true;
        return send({user:activeUser});
      }
      case "/api/favorites/merge": {
        if (favoriteGate) await Promise.race([favoriteGate,sleep(10000)]);
        return send({favorites:req.postDataJSON().itemIds ?? []});
      }
      case "/api/account": return send({...activeUser, ...req.postDataJSON()});
      case "/api/checkout/session": checkouts++;return route.fulfill({status:503,json:{error:"test"}});
      case "/api/cart":
        if(req.method()==="PUT") imports++;
        if(mode==="unavailable" || (mode==="import" && req.method()==="PUT"))
          return route.fulfill({status:503,json:{error:"test"}});
        return send(rows);
      case "/api/cart/price": {
        quotes++;
        if(mode==="slow") await sleep(1200);
        if(mode==="offline") return route.fulfill({status:503,json:{error:"test"}});
        if(mode==="ambiguous") {
          const line=req.postDataJSON().lines[0];
          return send({lines:[line,line],total:10,subtotal:10,deliveryFee:0,vat:1,invalidCount:0});
        }
        const lines = req.postDataJSON().lines.map(line => line.pizza?.builder ? { ...line, unitPrice:14 } : line);
        const total = lines.reduce((s,l)=>s+l.unitPrice*l.qty,0);
        if (req.postDataJSON().type === "delivery") {
          if (mode === "legacy" || mode === "incomplete" || mode === "rejected") {
            return send({lines, total:total+6, subtotal:total, deliveryFee:6, vat:1, invalidCount:0,
              deliveryDistanceKm:8.8, rewardApplied:false, weightKg:mode==="incomplete" ? undefined : 0,
              deliveryStatus:mode==="rejected" ? "mismatch" : undefined});
          }
          if (req.postDataJSON().address?.startsWith("Slow street")) {
            await sleep(1300);
            return send({lines, total, subtotal:total, deliveryDistanceKm:4, deliveryStatus:"verified", deliveryFee:0, vat:1, invalidCount:0});
          }
          const distance = mode === "outside" ? 20.001 : mode === "verified" ? 8.8 : undefined;
          const fee = distance === 8.8 ? 6 : 0;
          return send({lines, total:total + fee, subtotal:total, deliveryDistanceKm:distance, postcodeConflict:mode==="verified",
            deliveryStatus:distance !== undefined ? "estimated" : mode === "mismatch" ? "mismatch" : "unavailable",
            deliveryFee:fee, vat:1, invalidCount:0});
        }
        return send({lines,total,subtotal:total,deliveryFee:0,vat:1,invalidCount:0});
      }
      case "/api/cart/lines": {
        const line = req.postDataJSON();
        writes++;
        await sleep(120);
        if(mode==="expired") return route.fulfill({status:401,json:{error:"auth.required"}});
        if (fail || (mode==="partial" && line.itemId==="side")) return route.fulfill({status:503,json:{error:"test"}});
        const prev = rows.find(l=>l.key===line.key);
        if (prev) prev.qty += line.qty;
        else rows.push(line);
        if(mode==="lost") return route.abort();
        return send(rows);
      }
      default:
        if (path.startsWith("/api/cart/lines/")) {
          const key = decodeURIComponent(path.split("/").pop());
          await sleep(75);
          if (req.method()==="PATCH") rows.find(l=>l.key===key).qty = req.postDataJSON().qty;
          if (req.method()==="DELETE") rows = rows.filter(l=>l.key!==key);
          if(mode==="unavailable") return route.fulfill({status:503,json:{error:"test"}});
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
  await button("View cart").click();
  await button("Keep saved cart").click();
  await button("Close cart").click();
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
  await button(/Open cart, 2 items/).click();
  await button("Keep saved cart").click();
  await button("Close cart").click();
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
  // Logout in a different tab must remove the previous owner's private notes.
  await button(/Open cart, 2 items/).click();
  await drawer.getByText(/Note for the kitchen/).first().waitFor();
  const other=await context.newPage();
  other.setDefaultTimeout(6000);
  await other.goto(origin+"/account");
  await other.getByRole("button",{name:"Sign out",exact:true}).last().click();
  await until(()=>!signedIn);
  await drawer.waitFor({state:"hidden"});
  assert.equal(await page.getByText(/Note for the kitchen · One/).count(),0);
  await other.close();
  console.log("PASS sibling logout clears private cart");

  await page.goto(origin+"/menu?cat=pizza2");
  await add("First");
  await button("Keep browsing").click();
  await add("Second");
  await page.getByRole("dialog").getByRole("link").first().click();
  await page.waitForURL("**/login**");
  await page.locator("form input[type=email]").first().fill(user.email);
  await page.locator("form input[type=password]").first().fill("sample-not-real");
  await page.locator("form").getByRole("button",{name:"Sign in",exact:true}).click();
  await page.waitForURL("**/menu**");
  await button("View cart").waitFor();
  assert.deepEqual(rows.map(l=>l.note),["First","Second"]);
  await page.reload();
  await button(/Open cart, 2 items/).waitFor();
  assert.equal(writes,11);
  console.log("PASS two guest selections through sign-in, reload once");

  mode="partial";
  rows=[];
  const group=async()=>{
    await page.goto(origin+"/menu?cat=specials");
    await page.locator("#mi-brunch").getByText(brunch.name,{exact:true}).click();
    await popup.getByRole("button",{name:"12:00",exact:true}).click();
    await popup.getByRole("button",{name:"Increase"}).last().click();
    await popup.getByRole("button",{name:/^Pre-order/}).click();
  };
  await group();
  await page.getByText(/could not confirm/i).waitFor();
  assert.deepEqual(rows.map(l=>l.itemId),["brunch"]);
  mode="";
  await group();
  await drawer.getByText(/Compare your requested/).waitFor();
  assert.equal(writes,13);
  assert.equal(rows[0].qty,1);
  assert.ok(await drawer.getByRole("button",{name:/Checkout/}).isDisabled());
  await button("Keep saved cart").click();
  await button("Close cart").click();
  console.log("PASS partial group requires review, retry cannot double main");

  rows=[];
  mode="lost";
  await page.goto(origin+"/menu?cat=pizza2");
  await add("Lost response");
  await page.getByText(/could not confirm/i).waitFor();
  mode="";
  await page.reload();
  await button(/Open cart, 1 item/).click();
  await button("Keep saved cart").click();
  assert.equal(rows[0].qty,1);
  assert.equal(writes,14);
  mode="unavailable";
  await drawer.getByRole("button",{name:"Increase"}).first().click();
  await drawer.getByText(/could not be refreshed/).waitFor();
  assert.match(await drawer.innerText(),/Lost response/);
  mode="";
  await drawer.getByRole("button",{name:"Check again"}).click();
  await drawer.getByText(/could not be refreshed/).waitFor({state:"hidden"});
  assert.equal(rows[0].qty,2);
  console.log("PASS lost response and failed read preserve saved cart");
  mode="import";
  await page.evaluate(line=>localStorage.setItem("kb_cart",JSON.stringify([line])),legacy);
  await page.reload();
  await page.getByText(/could not confirm/i).waitFor();
  assert.ok(await page.evaluate(()=>localStorage.getItem("kb_cart")));
  mode="";
  await page.reload();
  await button(/Open cart, 2 items/).click();
  await button("Keep saved cart").click();
  assert.equal(imports,1);
  console.log("PASS failed legacy import retained without duplicate replay");

  mode="slow";
  const pay=button(/Pay securely/);
  const requested = page.waitForRequest("**/api/cart/price");
  await page.goto(origin+"/order");
  await pay.waitFor();
  await requested;
  assert.ok(await pay.isDisabled());
  await page.waitForFunction(()=>document.querySelector("button[aria-disabled=false]")?.textContent?.includes("Pay securely") ||
    [...document.querySelectorAll("button")].some(b=>b.textContent.includes("Pay securely")&&!b.disabled));
  for (mode of ["offline","ambiguous"]) {
    await page.reload();
    await page.getByText(/Prices unavailable/).waitFor();
    assert.ok(await pay.isDisabled());
  }
  mode="";
  await button("Check again").click();
  await page.locator('button[aria-disabled=false]').filter({hasText:"Pay securely"}).waitFor();
  assert.equal(checkouts,0);
  await button(/🛵/).click();
  const destination = page.getByPlaceholder(/Street, number/);
  const fee = page.locator('dt:has-text("Delivery fee") + dd');
  const verifyError = page.getByText(/We could not verify that address/);
  const stair = page.getByLabel("Staircase (optional)");
  const flat = page.getByLabel("Apartment (optional)");
  const confirm = page.getByRole("checkbox",{name:/I confirm delivery to/});
  mode="legacy";
  await destination.fill("Example street 7B, 70820 Kuopio");
  await page.getByText(/Estimated distance/).waitFor();
  assert.equal(await fee.innerText(),"€6.00");
  assert.ok(await pay.isDisabled());
  await confirm.check();
  assert.ok(await pay.isEnabled());
  await flat.fill("53");
  await verifyError.waitFor();
  assert.ok(await pay.isDisabled());
  mode="incomplete";
  const incomplete = page.waitForResponse("**/api/cart/price");
  await flat.fill("");
  assert.equal((await (await incomplete).json()).data.weightKg, undefined);
  await verifyError.waitFor();
  assert.ok(await pay.isDisabled());
  mode="rejected";
  await destination.fill("Example street 2, 70820 Kuopio");
  await page.getByText(/map did not match/).waitFor();
  assert.ok(await pay.isDisabled());
  console.log("PASS complete previous API building quote, rejected units, partial response and explicit mismatch");
  mode="";
  await destination.fill("Example street 1, 70820 Kuopio");
  await stair.fill("B");
  await flat.fill("B53");
  await page.getByText(/Use a staircase letter/).waitFor();
  assert.ok(await pay.isDisabled());
  await flat.fill("53");
  await verifyError.waitFor();
  assert.ok(await pay.isDisabled());
  assert.equal(await fee.innerText(),"—");
  assert.ok(!(await pay.innerText()).includes("€"));
  mode="verified";
  await button("Check again").click();
  await page.getByText(/8\.8 km/).waitFor();
  assert.ok(await pay.isDisabled());
  await page.getByText(/different postcode/).waitFor();
  await page.getByText(/Estimated distance/).waitFor();
  await page.getByText("Example street 1, 70820 Kuopio, B 53",{exact:true}).waitFor();
  await confirm.check();
  assert.ok(await pay.isEnabled());
  await flat.fill("23");
  assert.ok(await pay.isDisabled());
  await page.getByText("Example street 1, 70820 Kuopio, B 23",{exact:true}).waitFor();
  assert.ok(!(await confirm.isChecked()));
  await confirm.check();
  assert.ok(await pay.isEnabled());
  assert.equal(await fee.innerText(),"€6.00");
  assert.ok((await pay.innerText()).includes("€" + (rows[0].unitPrice*2+6).toFixed(2)));
  await page.setViewportSize({width:1280,height:900});
  const started = page.waitForRequest(r => r.url().endsWith("/api/cart/price") && r.postDataJSON().address?.startsWith("Slow street"));
  await destination.fill("Slow street 1, 70820 Kuopio");
  await started;
  await destination.fill("Example street 1, 70820 Kuopio");
  await confirm.waitFor();
  await sleep(1400);
  assert.equal(await fee.innerText(),"€6.00");
  assert.equal(await confirm.isChecked(),false);
  assert.ok(await pay.isDisabled());
  await page.getByText(/8\.8 km/).waitFor();
  await page.setViewportSize({width:390,height:844});
  console.log("PASS desktop late address quote cannot replace the reviewed building or fee");
  mode="mismatch";
  await destination.fill("Wrong street 1, 70820 Kuopio");
  await page.getByText(/map did not match/).waitFor();
  assert.ok(await pay.isDisabled());
  assert.equal(await fee.innerText(),"—");
  mode="outside";
  await destination.fill("Example street 2, 70820 Kuopio");
  assert.ok(await pay.isDisabled());
  await page.getByText(/20\.001 km/).waitFor();
  assert.equal(await fee.innerText(),"—");
  assert.ok(await pay.isDisabled());
  mode="";
  await destination.fill("Example street 3, 70820 Kuopio");
  await verifyError.waitFor();
  await button(/🥡/).click();
  await page.locator('button[aria-disabled=false]').filter({hasText:"Pay securely"}).waitFor();
  assert.equal(checkouts,0);
  console.log("PASS unverified delivery blocks Pay, retry quotes €6, address edits and 20.001 km block, pickup recovers");

  const checkoutResponse=page.waitForResponse("**/api/checkout/session");
  const checkout=page.waitForRequest("**/api/checkout/session");
  await pay.evaluate(b=>{ b.click(); b.click(); });
  const placed=await checkout;
  assert.equal(placed.headers()["x-cart-owner"],user.id);
  assert.equal(placed.headers()["x-quoted-total"],"1");
  assert.equal(placed.postDataJSON().total,rows[0].unitPrice*2);
  await checkoutResponse;
  assert.equal(checkouts,1);
  console.log("PASS checkout blocks delayed, failed and ambiguous quotes then recovers");

  mode="verified";
  await button(/🛵/).click();
  await confirm.waitFor();
  assert.ok(await pay.isDisabled());
  await confirm.check();
  const saved=page.waitForRequest(r=>r.url().endsWith("/api/account") && r.method()==="PUT");
  const deliveryResponse=page.waitForResponse("**/api/checkout/session");
  const delivery=page.waitForRequest("**/api/checkout/session");
  await pay.click();
  const full = "Example street 3, 70820 Kuopio, B 23";
  assert.deepEqual((await saved).postDataJSON().addresses,[full]);
  const submitted=(await delivery).postDataJSON();
  assert.equal(submitted.address,full);
  assert.equal(submitted.total,rows[0].unitPrice*2+6);
  await deliveryResponse;
  assert.equal(checkouts,2);
  await page.getByRole("button",{name:full}).click();
  assert.equal(await destination.inputValue(),full);
  assert.equal(await flat.inputValue(),"");
  assert.equal(await stair.inputValue(),"");
  await destination.fill("");
  assert.equal(await destination.inputValue(),"");
  console.log("PASS mobile delivery confirmation, unit changes, saved address and quoted checkout payload");

  await page.goto(origin+"/menu?cat=pizza2");
  await button(/Open cart, 2 items/).waitFor();
  mode="expired";
  // The optimistic quantity changes before the delayed mock decides its response.
  // Keep this scenario active until the server actually rejects the write.
  const expired = page.waitForResponse(r=>r.url().endsWith("/api/cart/lines") && r.request().method()==="POST");
  await add("expired");
  assert.equal((await expired).status(),401);
  await button("Cart – log in to use it").waitFor();
  await button(/Open cart, 2 items/).waitFor({state:"hidden"});
  assert.equal(await page.getByText("Added to cart",{exact:true}).count(),0);
  console.log("PASS expired session clears cart without false confirmation");

  // Separate authenticated identities with independent carts. The actual UI
  // login/logout invokes the same change notifications as production.
  mode=""; signedIn=false; rows=[]; splitAccounts=true;
  await page.evaluate(()=>sessionStorage.clear());
  const loginAs=async(target,who)=>{
    const sessionResponse=target.waitForResponse("**/api/auth/session");
    await target.goto(origin+"/login?next=%2Fmenu");
    await sessionResponse;
    await target.locator("form input[type=email]").first().fill(who.email);
    await target.locator("form input[type=password]").first().fill("sample-not-real");
    const loginResponse=target.waitForResponse("**/api/auth/login");
    await target.locator("form").getByRole("button",{name:"Sign in",exact:true}).click();
    assert.ok((await loginResponse).ok());
    await target.waitForURL("**/menu**");
  };
  const logoutFrom=async(target)=>{
    await target.goto(origin+"/account");
    await target.getByRole("button",{name:"Sign out",exact:true}).last().click();
    await until(()=>!signedIn);
  };
  await page.goto(origin+"/menu?cat=pizza2");
  await button("Cart – log in to use it").waitFor();
  await add("Other-tab guest first");
  await button("Keep browsing").click();
  await add("Other-tab guest second");
  await page.getByText("Log in to keep going").waitFor();
  const sibling=await context.newPage();
  sibling.setDefaultTimeout(6000);
  const initialWrites=writes;
  await loginAs(sibling,user);
  await page.getByText("Log in to keep going").waitFor({state:"hidden"});
  assert.equal(await page.evaluate(()=>JSON.parse(sessionStorage.getItem("kb_pending_action")).length),2);
  await page.reload();
  await button("View cart").waitFor();
  assert.deepEqual(rows.map(l=>l.note),["Other-tab guest first","Other-tab guest second"]);
  assert.equal(writes,initialWrites+2);
  await page.reload();
  await button(/Open cart, 2 items/).waitFor();
  assert.equal(writes,initialWrites+2);
  console.log("PASS sibling sign-in retains both guest picks and replays once");

  mode="partial";
  await group();
  await page.getByText(/could not confirm/i).waitFor();
  assert.equal(rows.find(l=>l.itemId==="brunch").qty,1);
  assert.ok(!rows.some(l=>l.itemId==="side"));
  await button("View cart").click();
  await drawer.getByText(/Compare your requested/).waitFor();
  mode="";
  await logoutFrom(sibling);
  await drawer.waitFor({state:"hidden"});
  await button("Cart – log in to use it").waitFor();
  assert.ok(await page.evaluate(()=>JSON.parse(sessionStorage.getItem("kb.cart.review")).some(r=>r.owner==="fixture-user")));
  const beforeSwitch=writes;
  await loginAs(page,userB);
  await button(/Open cart, 0 items/).waitFor();
  await button(/Open cart, 0 items/).click();
  assert.doesNotMatch(await drawer.innerText(),/Other-tab guest|Compare your requested|Sunday brunch|Extra Puri/i);
  assert.equal(writes,beforeSwitch);
  await button("Close cart").click();
  // A second owner's failed write must not overwrite the first owner's journal.
  mode="lost";
  await page.goto(origin+"/menu?cat=pizza2");
  await add("Second owner's own recovery");
  await page.getByText(/could not confirm/i).waitFor();
  mode="";
  await logoutFrom(page);
  await loginAs(page,user);
  await button(/Open cart, 3 items/).click();
  await drawer.getByText(/Compare your requested/).waitFor();
  assert.match(await drawer.innerText(),/Extra Puri/);
  assert.doesNotMatch(await drawer.innerText(),/Second owner's own recovery/);
  assert.ok(await drawer.getByRole("button",{name:/Checkout/}).isDisabled());
  assert.equal(writes,beforeSwitch+1);
  await button("Keep saved cart").click();
  assert.equal(rows.find(l=>l.itemId==="brunch").qty,1);
  await button("Close cart").click();
  await logoutFrom(page);
  await loginAs(page,userB);
  await button(/Open cart, 1 items?/).click();
  await drawer.getByText(/Compare your requested/).waitFor();
  assert.match(await drawer.innerText(),/Second owner's own recovery/);
  assert.doesNotMatch(await drawer.innerText(),/Sunday brunch|Extra Puri|Other-tab guest/);
  assert.equal(writes,beforeSwitch+1);
  await button("Keep saved cart").click();
  await button("Close cart").click();
  console.log("PASS sibling logout retains manual review, accounts cannot read or overwrite each other's records");

  // If the first cart read fails, a claimed guest action belongs only to
  // the first account and must not be replayed to a subsequent account.
  await logoutFrom(page);
  await page.goto(origin+"/menu?cat=pizza2");
  await add("First owner interrupted login");
  await button("Keep browsing").click();
  mode="unavailable";
  await loginAs(page,user);
  await page.getByText(/could not confirm/i).waitFor();
  const pendingWrites=writes;
  await logoutFrom(page);
  mode="";
  await loginAs(page,userB);
  await button(/Open cart, 1 items?/).waitFor();
  assert.equal(writes,pendingWrites);
  assert.ok(!rows.some(l=>l.note==="First owner interrupted login"));
  await logoutFrom(page);
  await loginAs(page,user);
  await button("View cart").waitFor();
  assert.equal(rows.filter(l=>l.note==="First owner interrupted login").length,1);
  assert.equal(writes,pendingWrites+1);
  await page.reload();
  await button(/Open cart, 4 items/).waitFor();
  assert.equal(writes,pendingWrites+1);
  console.log("PASS interrupted first account hydration cannot replay guest picks into another account");

  // A guest can still use the menu while the verified session hydrates.
  // An action queued during a slow favorites merge belongs to that owner.
  await logoutFrom(page);
  await page.evaluate(()=>sessionStorage.setItem("kb_pending_action",JSON.stringify([{kind:"favorite",itemId:"fixture"}])));
  let releaseFavorites;
  favoriteGate=new Promise(resolve=>{releaseFavorites=resolve});
  const favoritesRequest=page.waitForRequest("**/api/favorites/merge");
  signedIn=true;
  await page.goto(origin+"/menu?cat=pizza2");
  await favoritesRequest;
  const hydrationWrites=writes;
  await add("Late pick during authenticated hydration");
  await button("Keep browsing").click();
  assert.ok(await page.evaluate(()=>JSON.parse(sessionStorage.getItem("kb_pending_action")).some(a=>a.line?.note==="Late pick during authenticated hydration" && a.owner==="fixture-user")));
  releaseFavorites();
  favoriteGate=null;
  await button("View cart").waitFor();
  assert.equal(rows.filter(l=>l.note==="Late pick during authenticated hydration").length,1);
  assert.equal(writes,hydrationWrites+1);
  const savedPick=rows.find(l=>l.note==="Late pick during authenticated hydration");
  // Simulate a reload between the journal write and removal of the guest
  // queue. Acknowledgment must never resubmit that exact transferred intent.
  await page.evaluate(({owner,line})=>{
    sessionStorage.setItem("kb_pending_action",JSON.stringify([{kind:"cart",id:"transferred-pick",owner,line}]));
    sessionStorage.setItem("kb.cart.review",JSON.stringify([{owner,lines:[line],attempted:1,pendingIds:["transferred-pick"]}]));
  },{owner:user.id,line:savedPick});
  await page.reload();
  await button(/Open cart, 5 items/).click();
  await drawer.getByText(/Compare your requested/).waitFor();
  await button("Keep saved cart").click();
  await button("Close cart").click();
  await page.reload();
  await button(/Open cart, 5 items/).waitFor();
  assert.equal(writes,hydrationWrites+1);
  assert.equal(rows.find(l=>l.key===savedPick.key).qty,1);
  console.log("PASS interrupted guest-to-journal transfer cannot duplicate saved items");
  await logoutFrom(page);
  await loginAs(page,userB);
  await button(/Open cart, 1 items?/).waitFor();
  assert.equal(writes,hydrationWrites+1);
  assert.ok(!rows.some(l=>l.note==="Late pick during authenticated hydration"));
  await sibling.close();
  console.log("PASS late guest actions during verified hydration are bound and saved only to that owner");
  assert.deepEqual(errors,[]);
} catch (error) {
  console.error(error);
  process.exitCode=1;
} finally {
  await browser?.close();
  await new Promise(resolve=>server.close(resolve));
  await app.close();
}
