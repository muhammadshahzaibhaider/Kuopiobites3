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
import {readFileSync} from "node:fs";
const read=k=>JSON.parse(readFileSync(new URL("../../backend/recovery/"+k+".json",import.meta.url)));
const item={id:"pizza1-12",cat:"pizza1",name:"Margareta (tupla juusto)",desc:"",prices:[{label:"Med",value:10.5},{label:"Perhe",value:20}],mods:read("mods")};
const settings={...DEFAULT_SETTINGS,deliveryRules:read("rules"),minOrder:0,toppings:read("active").map(p=>p[0]),toppingMeta:{},offOptions:{},hours:Object.fromEntries(Array.from({length:7},(_,i)=>[i,{open:"00:00",close:"23:59"}]))};
const cart=[];
const customer={id:"fixture-user",name:"Fixture",email:"test@example.invalid",phone:"0401234567",favorites:[],addresses:[]};
let browser;
try {
  browser=await chromium.launch({executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined});
  const page=await browser.newPage({viewport:{width:375,height:812},reducedMotion:"reduce"});
  page.setDefaultTimeout(6500);
  await page.route("**/*",async route=>{
    const req=route.request(), u=new URL(req.url());
    if(u.origin!==origin)return route.abort();
    if(!u.pathname.startsWith("/api/"))return route.continue();
    const send=data=>route.fulfill({json:{data}});
    switch(u.pathname){
      case "/api/settings": return send(settings);
      case "/api/items":return send([item]);
      case "/api/categories":return send([{id:item.cat,title:"Pizzas",en:"Pizzas"}]);
      case "/api/auth/session":return send({user:customer,role:null});
      case "/api/auth/csrf":return send({csrfToken:"a".repeat(40)});
      case "/api/store-closure":return send({until:null,serverTime:Date.now()});
      case "/api/cart":return send(cart);
      case "/api/cart/lines":cart.push(req.postDataJSON());return send(cart);
      case "/api/cart/price":{
        const {lines,type}=req.postDataJSON();
        const fee=type==="delivery"?5:0;
        return send({lines,total:22+fee,subtotal:22,deliveryDistanceKm:fee?7:undefined,deliveryFee:fee,vat:3.21,invalidCount:0});
      }
      default:return send([]);
    }
  });
  await page.goto(origin+"/menu?cat=pizza1");
  await page.locator("#mi-pizza1-12").getByText(item.name,{exact:true}).click();
  const dialog=page.getByRole("dialog",{name:item.name});
  await dialog.getByRole("button",{name:/^salami/i}).waitFor();
  for(const label of ["mozzarella","edamjuusto","kinkku","pekoni"])assert.equal(await dialog.getByRole("button",{name:new RegExp(label,"i")}).count(),0);
  await dialog.getByRole("button",{name:/Family/i}).click();
  await dialog.getByRole("button",{name:/^salami/i}).click();
  const write=page.waitForResponse("**/api/cart/lines");
  await dialog.getByRole("button",{name:/^Add to cart/}).click();
  await write;
  assert.equal(cart.length,1);assert.equal(cart[0].unitPrice,22);
  assert.equal(cart[0].pizza.extras[0].label,"salami");
  await page.goto(origin+"/order");
  await page.getByRole("button",{name:/🛵 Delivery/}).click();
  await page.getByPlaceholder(/Street, number/).fill("Testikatu 70 A 17, 70 100 Kuopio");
  await page.getByText(/Approx. driving distance: 7.0 km/).waitFor();
  const pay=page.getByRole("button",{name:/Pay securely/});
  assert.ok(await pay.isEnabled());
  assert.match(await pay.innerText(),/27[,.]00/);
  console.log("PASS mobile Margareta, excluded extras hidden, Perhe plus salami EUR 22, 7 km fixture EUR 27, checkout enabled without submission");
} catch (error) {
  console.error(error);
  process.exitCode=1;
} finally {
  await browser?.close();
  await new Promise(resolve=>server.close(resolve));
  await app.close();
}
