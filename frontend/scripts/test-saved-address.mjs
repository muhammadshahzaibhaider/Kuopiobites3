// Run against a production build. No real API, payment or customer data.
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
const addresses=Array.from({length:6},(_,i)=>`Testikatu ${i+1}, 70100 Kuopio`);
const customer={id:"fixture-user",name:"Fixture",email:"test@example.invalid",phone:"0401234567",favorites:[],addresses};
const cart=[{key:"fixture|Medium|[]",itemId:item.id,name:item.name,variantLabel:"Medium",options:[],unitPrice:10,qty:2}];
let browser;
try {
  browser=await chromium.launch({executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined});
  const page=await browser.newPage({viewport:{width:375,height:812},hasTouch:true,isMobile:true,reducedMotion:"reduce"});
  page.setDefaultTimeout(6500);
  const writes=[], orders=[], pickups=[];
  let minimum=15, km=5, suggestFail=false, addressListReads=0;
  await page.route("**/*",async route=>{
    const req=route.request(), u=new URL(req.url());
    if(u.origin!==origin)return route.abort();
    if(!u.pathname.startsWith("/api/"))return route.continue();
    const send=data=>route.fulfill({json:{data}});
    switch(u.pathname){
      case "/api/delivery/addresses":addressListReads++;return suggestFail?route.fulfill({status:503,json:{error:"unavailable"}}):send(["Nurmitie 11, 70700 Kuopio","Nurmitie 12, 70700 Kuopio","Pyörönkaari 9, 70820 Kuopio"]);
      case "/api/settings":return send({...DEFAULT_SETTINGS,minOrder:minimum,hours:Object.fromEntries(Array.from({length:7},(_,i)=>[i,{open:"00:00",close:"23:59"}]))});
      case "/api/items":return send([item]);
      case "/api/categories":return send([{id:item.cat,title:"Pizzas",en:"Pizzas"}]);
      case "/api/auth/session":return send({user:customer,role:null});
      case "/api/auth/csrf":return send({csrfToken:"a".repeat(40)});
      case "/api/store-closure":return send({until:null,serverTime:Date.now()});
      case "/api/cart":return send(cart);
      case "/api/cart/price":{
        const {lines,type,address}=req.postDataJSON();
        if(type==="pickup")pickups.push(address);
        return send({lines,total:20,subtotal:20,deliveryDistanceKm:type==="delivery"?km:undefined,deliveryFee:0,vat:1,invalidCount:0});
      }
      case "/api/account":{
        const patch=req.postDataJSON();
        writes.push(patch);
        if(patch.addresses?.length>6 || patch.addresses?.some(a=>a.length>160))
          return route.fulfill({status:400,json:{error:"validation.failed"}});
        return send({...customer,...patch});
      }
      case "/api/checkout/session":orders.push(req.postDataJSON());return route.fulfill({status:503,json:{error:"test"}});
      default:return send([]);
    }
  });
  const button=name=>page.getByRole("button",{name});
  const address=page.locator("textarea").first();
  const pay=page.locator('button[aria-disabled=false]').filter({hasText:"Pay securely"});
  const open=async()=>{
    await page.goto(origin+"/order");
    await pay.waitFor();
    await button(/🛵 Delivery/).click();
    await pay.waitFor();
  };
  await open();
  assert.equal(await address.inputValue(),addresses[0]);
  await address.fill("");
  await page.waitForTimeout(550);
  assert.equal(await address.inputValue(),"");
  assert.ok(await button(/Pay securely/).isDisabled());
  await button(addresses[1]).click();
  await pay.waitFor();
  assert.equal(await address.inputValue(),addresses[1]);
  await button(/🥡 Pickup/).click();
  await pay.waitFor();
  assert.ok(pickups.length>=2 && pickups.every(a=>!a));
  console.log("PASS cleared address stays empty, saved selection works, pickup quote omits delivery details");
  await button(/🛵 Delivery/).click();
  const search=page.getByRole("combobox",{name:"Find your delivery address"});
  await search.fill("Nurmitie 11");
  await page.getByRole("option",{name:"Nurmitie 11, 70700 Kuopio"}).waitFor();
  assert.equal(await address.inputValue(),"");
  assert.ok(await button(/Pay securely/).isDisabled());
  await search.press("ArrowDown");
  await search.press("Enter");
  assert.equal(await address.inputValue(),"Nurmitie 11, 70700 Kuopio");
  await page.getByLabel("Staircase / apartment (optional)").fill("A 12");
  assert.equal(await address.inputValue(),"Nurmitie 11 A 12, 70700 Kuopio");
  await pay.waitFor();
  await page.getByLabel("Staircase / apartment (optional)").fill("A");
  assert.ok(await button(/Pay securely/).isDisabled());
  await page.getByLabel("Staircase / apartment (optional)").fill("12");
  assert.equal(await address.inputValue(),"Nurmitie 11 as. 12, 70700 Kuopio");
  await search.fill("pyoron");
  await page.getByRole("option",{name:"Pyörönkaari 9, 70820 Kuopio"}).tap();
  assert.equal(await address.inputValue(),"Pyörönkaari 9, 70820 Kuopio");
  await search.fill("not-a-building");
  await page.getByText(/No matching building/).waitFor();
  await address.fill("Testikatu 2 A 17, 70100 Kuopio");
  await pay.waitFor();
  assert.equal(await address.inputValue(),"Testikatu 2 A 17, 70100 Kuopio");
  assert.equal(addressListReads,1);
  console.log("PASS keyboard and pointer selection, apartment field, no-match manual fallback, and one public directory fetch");
  suggestFail=true;
  await open();
  await page.getByRole("combobox",{name:"Find your delivery address"}).fill("nurm");
  await page.getByText(/Suggestions unavailable/).waitFor();
  await address.fill(addresses[0]);
  await pay.waitFor();
  suggestFail=false;
  console.log("PASS unavailable suggestions never block a manual address");

  for(const [count,destination] of [[6,"Testikatu 9 A 12, 70100 Kuopio"],[1,"Testikatu 2 A 17, "+"x".repeat(145)+", 70100 Kuopio"],[1,"Testikatu 2 A 17, 70100 Kuopio"]]){
    customer.addresses=addresses.slice(0,count);
    await open();
    await address.fill(destination);
    await pay.waitFor();
    const previous=orders.length;
    const finished=page.waitForResponse("**/api/checkout/session");
    await pay.click();
    await finished;
    await page.waitForFunction(()=>document.querySelector('button[aria-disabled=false]')?.textContent.includes("Pay securely"));
    assert.equal(orders.length,previous+1);
    assert.equal(orders.at(-1).address,destination);
  }
  assert.deepEqual(writes,[{addresses:[addresses[0],"Testikatu 2 A 17, 70100 Kuopio"]}]);
  console.log("PASS six saved addresses and long valid addresses allow checkout, normal auto-save preserved");
  for (const invalid of [null,-1,"5"]) {
    km=invalid;
    await address.fill("Testikatu 7, 70100 Kuopio "+String(invalid));
    await page.getByText(/We could not verify that address/).waitFor();
    assert.ok(await button(/Pay securely/).isDisabled());
  }
  console.log("PASS invalid distance values block payment without a rendering error");
  km=5;
  minimum=25;
  await page.evaluate(()=>localStorage.setItem("kb_lang","fi"));
  await page.reload();
  await button(/🛵 Toimitus/).click();
  await page.getByText(/Lisää vielä/).first().waitFor();
  assert.equal(await page.getByText(/Delivery minimum/).count(),0);
  console.log("PASS Finnish checkout describes the minimum in Finnish");
} catch (error) {
  console.error(error);
  process.exitCode=1;
} finally {
  await browser?.close();
  await new Promise(resolve=>server.close(resolve));
  await app.close();
}
