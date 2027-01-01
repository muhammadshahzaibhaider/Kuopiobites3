/** Browser regression using synthetic staff, claims and local fixture API only. */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import next from "next";
import { chromium } from "playwright";
import { DEFAULT_SETTINGS } from "../src/lib/hours.ts";

const app = next({dev:false, hostname:"127.0.0.1"});
await app.prepare();
const server = createServer(app.getRequestHandler());
await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
const origin = "http://127.0.0.1:"+server.address().port;
let browser;
try {
  browser = await chromium.launch({executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH||undefined});
  const context = await browser.newContext({viewport:{width:1280,height:900}});
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const errors=[];
  page.on("pageerror",err=>errors.push(err.message));
  const base=Date.now()-60000;
  const make=(i,status,createdAt=base+i*1000)=>({id:"claim-"+i,userId:"user-"+i,name:"Fixture "+i,email:"fixture"+i+"@example.invalid",note:"",status,createdAt});
  let claims=Array.from({length:25},(_,i)=>make(i,"approved"));
  claims[0]=make(0,"pending"); // old request, deliberately on page 3
  let approvals=0,reads=0;
  await context.route("**/*",async route=>{
    const req=route.request(),u=new URL(req.url());
    if(u.origin!==origin)return route.abort();
    if(!u.pathname.startsWith("/api/"))return route.continue();
    const send=data=>route.fulfill({json:{data}});
    if(u.pathname==="/api/auth/session")return send({user:null,role:req.headers()["x-session-scope"]==="staff"?"owner":null});
    if(u.pathname==="/api/auth/csrf")return send({csrfToken:"a".repeat(40)});
    if(u.pathname==="/api/settings")return send(DEFAULT_SETTINGS);
    if(u.pathname==="/api/store-closure")return send({until:null,serverTime:Date.now()});
    if(u.pathname==="/api/admin/dashboard")return send({ordersToday:0,revenueToday:0,upcomingReservations:0,signupsToday:0});
    if(u.pathname==="/api/orders/history")return send({orders:[],total:0});
    if(u.pathname==="/api/admin/streak-claims"){
      assert.equal(req.headers()["x-session-scope"],"staff"); reads++; return send(claims);
    }
    if(u.pathname==="/api/admin/streak-claims/claim-0"){
      assert.equal(req.headers()["x-session-scope"],"staff");
      assert.equal(req.method(),"POST");assert.deepEqual(req.postDataJSON(),{action:"approve"});
      approvals++;
      claims=claims.map(c=>c.id==="claim-0"?{...c,status:"approved",decidedAt:Date.now()}:c);
      return send(claims.find(c=>c.id==="claim-0"));
    }
    // No real external requests or unrelated mutations.
    assert.equal(req.method(),"GET",u.pathname);
    return send([]);
  });
  await page.goto(origin+"/admin");
  const nav=page.getByRole("navigation",{name:"Admin sections"});
  await nav.hover();
  await nav.getByRole("button",{name:"Customers",exact:true}).click();
  await nav.getByRole("button",{name:"Walk-in stamps",exact:true}).click();
  await page.mouse.move(600,100);
  const table=page.getByRole("table");
  const first=()=>table.getByRole("row").nth(1);
  await first().getByText("Fixture 24",{exact:true}).waitFor();
  // Old pending request is accessible on page three, then jumps to first page upon approval.
  await page.getByRole("button",{name:"3",exact:true}).click();
  const old=table.getByRole("row").filter({hasText:"fixture0@example.invalid"});
  await old.getByRole("button",{name:"Approve",exact:true}).click();
  await first().getByText("Fixture 0",{exact:true}).waitFor();
  assert.equal(approvals,1);
  assert.match(await first().innerText(),/approved/);
  assert.equal(await table.getByRole("row").count(),13);
  await page.reload();
  await first().getByText("Fixture 0",{exact:true}).waitFor();
  // New request created by another client appears first after the explicit refresh.
  claims.push(make(25,"pending",Date.now()+1000));
  const before=reads;
  await page.getByRole("button",{name:"Refresh",exact:true}).click();
  await first().getByText("Fixture 25",{exact:true}).waitFor();
  assert.ok(reads>before);
  assert.match(await first().innerText(),/pending/);
  assert.equal(await table.getByRole("row").count(),13);
  await page.getByRole("button",{name:"3",exact:true}).click();
  assert.equal(await table.getByRole("row").count(),3);
  assert.equal(approvals,1);
  assert.deepEqual(errors,[]);
  console.log("PASS: 26 claims, newest activity first; approval returns to first page, reload preserves order, refresh shows new request, old records retained");
} finally {
  if(browser) await browser.close();
  await new Promise(resolve=>server.close(resolve));
  await app.close();
}
