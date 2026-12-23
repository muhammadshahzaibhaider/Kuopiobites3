// Actual HTTP handler; external boundaries contain synthetic data only.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require=createRequire(import.meta.url);
Object.assign(process.env,{VERCEL:'1',NODE_ENV:'test',SUPABASE_URL:'http://127.0.0.1:1',SUPABASE_SERVICE_ROLE_KEY:'fixture-only',STRIPE_SECRET_KEY:'sk_test_fixture'});
const { checkoutFingerprint }=require('../src/checkout-attempt.ts');
const { customerOrderSchema }=require('../src/schemas.ts');
let status='complete',payment='paid',createCalls=0,retrieveCalls=0,order,hash,origin,server;
const body={attemptId:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',type:'pickup',customer:{name:'Fixture',email:'fixture@example.invalid',phone:'0401234567'},total:10,lines:[{key:'fixture',itemId:'pizza',variantLabel:'Med',qty:1,unitPrice:10,options:[]}]};
function replace(path,patch) {
 const name=require.resolve(path),real=require(path);
 require.cache[name]={id:name,filename:name,loaded:true,exports:{...real,...patch}};
}
replace('../src/auth.ts',{
 readAuth:(req,res,next)=>{if(req.headers['x-fixture-anonymous']) return next();req.auth={sub:'fixture-user',scope:req.headers['x-session-scope']==='staff'?'staff':'customer'};next()},
 requireCustomer:(req,res,next)=>{req.customer=body.customer;next()},ensureCsrfCookie:()=>{},staffById:async()=>({id:"fixture-staff",role:"manager",active:true}),
});
replace('../src/security.ts',{csrfMatches:()=>true});
let deliverySettings;
replace('../src/supabase-menu.ts', {
  listCategories: async () => [],
  listItems: async () => [{ id:"pizza", cat:"fixture", name:"Test", prices:[{label:"Med",value:10}] }],
});
replace('../src/logic.ts',{loadSettings:async()=>deliverySettings ?? ({offers:[{id:'public',active:true},{id:'coded',active:true,code:'SECRET'},{id:'draft',active:false}]})});
replace('../src/supabase-orders.ts',{getOrder:async(id)=>id===order?.id?{...order}:null});
replace('../src/supabase.ts',{db:{
 from:table=>{if(table==='categories') return { select:()=>({limit:async()=>({data:[],error:null})}) };assert.equal(table,'orders');const q={select:()=>q,eq:()=>q,maybeSingle:async()=>({data:deliverySettings ? null : {id:order.id,checkout_request_hash:hash},error:null})};return q;},
 rpc:async(name)=>{assert.equal(name,'process_stripe_checkout_event');if(payment==='paid') order.paymentStatus='paid';return {data:{received:true,paidSaved:payment==='paid'},error:null};}
}});
const stripeId=require.resolve('stripe');require('stripe');
require.cache[stripeId].exports=class {
 constructor(){this.checkout={sessions:{retrieve:async()=>(retrieveCalls++,{id:'cs_original',metadata:{order_id:order.id},status,payment_status:payment,amount_total:1000,currency:'eur',payment_intent:'pi_original',url:status==='open'?'https://checkout.stripe.com/original':null}),create:async()=>{createCalls++;throw Error('unexpected duplicate checkout')}}};}
};
before(async()=>{const app=require('../src/server.ts').default;server=app.listen(0,'127.0.0.1');await new Promise(resolve=>server.once('listening',resolve));origin='http://127.0.0.1:'+server.address().port;});
after(async()=>{server?.closeAllConnections();if(server) await new Promise(resolve=>server.close(resolve));});
async function request(){
 order={id:'KB-fixture',checkoutSessionId:'cs_original',paymentStatus:'pending',createdAt:Date.now()};
 hash=checkoutFingerprint({...customerOrderSchema.parse(body),total:0});createCalls=0;
 const response=await fetch(origin+'/api/checkout/session',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
 return {response,json:await response.json()};
}
test('HTTP paid retry returns reconciled original order without a second session',async()=>{
 status='complete';payment='paid';const {response,json}=await request();assert.equal(response.status,200);assert.equal(json.data.order.id,'KB-fixture');assert.equal(json.data.order.paymentStatus,'paid');assert.equal(createCalls,0);
});
test('HTTP lost-response retry returns the same open checkout',async()=>{
 status='open';payment='unpaid';const {response,json}=await request();assert.equal(response.status,200);assert.equal(json.data.sessionId,'cs_original');assert.equal(createCalls,0);
});
test('HTTP async payment stays pending and never opens another checkout',async()=>{
 status='complete';payment='unpaid';const {response,json}=await request();assert.equal(response.status,400);assert.equal(json.error,'payment.processingPending');assert.equal(createCalls,0);
});
test('HTTP expired attempt records canonical expiry and requires a new action',async()=>{
 status='expired';payment='unpaid';const {response,json}=await request();assert.equal(response.status,400);assert.equal(json.error,'payment.attemptExpired');assert.equal(createCalls,0);
});


test('public settings exclude coupon codes and drafts while staff retains its configuration',async()=>{
 let response=await fetch(origin+'/api/settings');
 assert.equal(response.headers.get('cache-control'),'no-store');
 assert.deepEqual((await response.json()).data.offers.map(o=>o.id),['public']);
 response=await fetch(origin+'/api/settings',{headers:{'x-session-scope':'staff'}});
 assert.equal((await response.json()).data.offers.length,3);
 assert.match(response.headers.get('vary'),/X-Session-Scope/i);
});

async function confirm(sessionId, anonymous = true) {
  const headers = { "content-type": "application/json" };
  if (anonymous) headers["x-fixture-anonymous"] = "1";
  const response = await fetch(origin + "/api/orders/KB-fixture/confirm-return", {
    method: "POST", headers, body: JSON.stringify({ sessionId }),
  });
  return { response, json: await response.json() };
}
function seedReturn() {
  order = { id: "KB-fixture", checkoutSessionId: "cs_original", paymentStatus: "pending", userId: "fixture-user",
    customer: body.customer, address: "Private fixture address", note: "Private fixture note", lines: [], total: 10 };
  retrieveCalls = 0; status = "complete"; payment = "paid";
}
test("return before webhook reconciles a cookie-less customer through the stored Stripe session", async () => {
  seedReturn();
  const { response, json } = await confirm("cs_original");
  assert.equal(response.status, 200); assert.equal(json.data.paymentStatus, "paid");
  assert.equal(json.data.customer.email, ""); assert.equal(json.data.checkoutSessionId, undefined);
  assert.equal(json.data.note, undefined); assert.equal(retrieveCalls, 1);
  await confirm("cs_original"); assert.equal(retrieveCalls, 1);
});
test("unpaid Stripe return stays pending and does not disclose an order", async () => {
  seedReturn(); payment = "unpaid";
  const { response, json } = await confirm("cs_original");
  assert.equal(response.status, 202); assert.deepEqual(json.data, { pending: true }); assert.equal(order.paymentStatus, "pending");
});
test("old links work for the owner; an unrelated session never triggers provider work", async () => {
  seedReturn();
  for (const session of [undefined, "cs_other"]) assert.equal((await confirm(session)).response.status, 403);
  assert.equal(retrieveCalls, 0);
  const { response, json } = await confirm(undefined, false);
  assert.equal(response.status, 200); assert.equal(json.data.userId, "fixture-user");
});
test("health is fresh; shared catalogue sets no cookies; public promotions omit coded offers", async () => {
  let response = await fetch(origin + "/api/health");
  assert.equal(response.status, 200); assert.equal(response.headers.get("cache-control"), "no-store");
  response = await fetch(origin + "/api/categories");
  assert.equal(response.status, 200); assert.match(response.headers.get("cache-control"), /^public,/);
  assert.equal(response.headers.get("set-cookie"), null);
  response = await fetch(origin + "/api/promotions");
  assert.deepEqual((await response.json()).data.map((offer) => offer.id), ["public"]);
});
test("CORS preflight accepts exactly the configured origin and credentials", async () => {
  const { CFG } = require("../src/config.ts");
  const response = await fetch(origin + "/api/orders", { method: "OPTIONS",
    headers: { origin: CFG.corsOrigins[0], "access-control-request-method": "PATCH" } });
  assert.equal(response.status, 204);
  assert.equal(response.headers.get("access-control-allow-origin"), CFG.corsOrigins[0]);
  assert.equal(response.headers.get("access-control-allow-credentials"), "true");
});

test("staff logout expires staff cookies while keeping an independent customer session", async () => {
  const response = await fetch(origin + "/api/auth/logout", { method: "POST", headers: { "x-session-scope": "staff" } });
  assert.equal(response.status, 200);
  const cookies = response.headers.getSetCookie().join("\n");
  assert.match(cookies, /kb_staff_refresh=;/);
  assert.doesNotMatch(cookies, /kb_customer_refresh=;|kb_remember=;/);
});

test("return polling cannot consume the order-creation rate limit", async () => {
  seedReturn(); payment = "unpaid";
  for (let i = 0; i < 30; i++) assert.equal((await confirm("cs_original")).response.status, 202);
  status = "open";
  assert.equal((await request()).response.status, 200);
});
test("reward redemption computes included VAT from the amount actually charged", () => {
  const { includedVat } = require("../src/logic.ts");
  assert.equal(includedVat(12.5, 0.135), 1.49);
  assert.equal(includedVat(0, 0.135), 0);
});

test("checkout rejects extra line fields before order or provider processing", async () => {
  seedReturn();
  const before = createCalls;
  const response = await fetch(origin + "/api/checkout/session", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...body, lines: [{ ...body.lines[0], unknown: true }] }),
  });
  assert.equal(response.status, 400);
  assert.equal((await response.json()).error, "validation.failed");
  assert.equal(createCalls, before);
  assert.equal(retrieveCalls, 0);
});

test("another customer cannot read a pending order and gets only public tracking after payment", async () => {
  seedReturn();
  order.userId = "different-fixture-user";
  const url = origin + "/api/orders/" + order.id;
  const pending = await fetch(url);
  assert.equal(pending.status, 403);
  assert.equal((await pending.json()).error, "auth.forbidden");
  order.paymentStatus = "paid";
  const paid = await fetch(url);
  assert.equal(paid.status, 200);
  const { data } = await paid.json();
  assert.equal(data.id, order.id);
  assert.deepEqual(data.customer, { name: "", email: "", phone: "" });
  for (const key of ["address", "note", "userId", "paymentId", "checkoutSessionId"]) {
    assert.equal(Object.hasOwn(data, key), false, key);
  }
});

test("stale customer tabs cannot read a replacement cart or create a checkout",async()=>{
  const headers={"x-cart-owner":"different-user","content-type":"application/json"};
  const before=createCalls;
  assert.equal((await fetch(origin+"/api/cart",{headers})).status,401);
  assert.equal((await fetch(origin+"/api/checkout/session",{method:"POST",headers,body:JSON.stringify(body)})).status,401);
  assert.equal(createCalls,before);
});

test("a new quote cannot reopen an unpaid checkout at a different amount",async()=>{
  status="open";payment="unpaid";
  order={id:"KB-fixture",total:12,checkoutSessionId:"cs_original",paymentStatus:"pending",createdAt:Date.now()};
  hash=checkoutFingerprint({...customerOrderSchema.parse(body),total:0});
  const response=await fetch(origin+"/api/checkout/session",{method:"POST",
    headers:{"content-type":"application/json","x-cart-owner":"fixture-user","x-quoted-total":"1"},
    body:JSON.stringify(body)});
  assert.equal(response.status,400);
  assert.equal((await response.json()).error,"payment.priceChanged");
});

test("delivery quote and new checkout share verified driving tiers, limits and discounts", async t => {
  const { DEFAULT_SETTINGS } = require("../src/lib/hours.ts");
  const { validateOrder } = require("../src/logic.ts");
  const previous = process.env;
  process.env = {...previous, DELIVERY_DISTANCE_API_KEY:"fixture"};
  t.after(() => {
    deliverySettings = undefined;
    process.env = previous;
  });
  deliverySettings = {
    ...DEFAULT_SETTINGS, minOrder:0, offers:[], deliveryFee:0, radiusKm:6,
    hours:Object.fromEntries(Array.from({length:7},(_,i)=>[i,{open:"00:00",close:"00:00"}])),
    deliveryRules: [
      {active:true,maxDistanceKm:6,fee:0}, {active:true,minDistanceKm:6.1,maxDistanceKm:8,fee:5},
      {active:true,minDistanceKm:8.1,maxDistanceKm:10,fee:6}, {active:true,minDistanceKm:18.1,maxDistanceKm:20,fee:10},
    ],
  };
  const http = globalThis.fetch;
  let meters = 8800;
  let number = "1";
  const { clearDeliveryDistanceCacheForTests: reset } = require("../src/delivery.ts");
  const api = t.mock.method(globalThis, "fetch", async url => {
    if (url.hostname !== "maps.googleapis.com" || meters === null) throw new Error("route unavailable");
    return Response.json({status:"OK",destination_addresses:["Testikatu "+number+", 70820 Kuopio, Finland"],
      rows:[{elements:[{status:"OK",distance:{value:meters}}]}]});
  });
  const input = {type:"delivery", address:"Testikatu 1 B 53, 70 820 Kuopio",lines:body.lines};
  const post = (path, data) => http(origin+path, {method:"POST",
    headers:{"content-type":"application/json","x-quoted-total":"1"}, body:JSON.stringify(data)});
  const blocked = async reason => {
    const res = await post("/api/checkout/session", {...body,...input});
    assert.equal(res.status,400);
    assert.equal((await res.json()).error,reason);
  };
  const callsBefore = createCalls;
  for (const [m,fee] of [[6000,0],[6001,5],[8800,6],[20000,10]]) {
    meters = m;
    reset();
    const {data:q} = await (await post("/api/cart/price",input)).json();
    const checked = await validateOrder(deliverySettings, input);
    // Exercise the real Stripe request builder without a network call.
    const { openCheckoutSession } = require("../src/checkout-session.ts");
    const session = await openCheckoutSession({...checked, id:"KB-quote", customer:body.customer, createdAt:Date.now()},
      "https://fixture.invalid", false, async params => params);
    assert.equal(session.line_items[0].price_data.unit_amount,Math.round(q.total*100));
    assert.equal(session.line_items[0].price_data.currency,"eur");
    assert.equal(session.metadata.amount_eur,q.total.toFixed(2));
    for (const result of [q,checked]) {
      assert.equal(result.deliveryDistanceKm,m/1000);
      assert.equal(result.deliveryFee,fee);
      assert.equal(result.total,10+fee);
    }
  }
  assert.equal(api.mock.calls.at(-1).arguments[0].searchParams.get("destinations"),"Testikatu 1, 70820 Kuopio, Finland");
  number = "9";
  reset();
  const mismatch = await (await post("/api/cart/price", input)).json();
  assert.equal(mismatch.data.deliveryStatus, "mismatch");
  assert.equal(mismatch.data.deliveryDistanceKm, undefined);
  await blocked("order.deliveryUnverified");
  number = "1";
  // Simulate a concurrent reservation that already bound the same €10 session.
  // Inspect the actual order payload at the database boundary, before the retry.
  reset();
  meters = 6000;
  const { db } = require("../src/supabase.ts");
  const reserve = t.mock.method(db, "rpc", async () => {
    order = {id:"KB-fixture", total:10, checkoutSessionId:"cs_original", paymentStatus:"pending", createdAt:Date.now()};
    status = "open";
    payment = "unpaid";
    return {data:{id:order.id, reused:true}, error:null};
  });
  const accepted = await post("/api/checkout/session", {...body,...input,note:"Call on arrival"});
  assert.equal(accepted.status,200);
  assert.equal((await accepted.json()).data.sessionId,"cs_original");
  const [rpc, payload] = reserve.mock.calls[0].arguments;
  assert.equal(rpc,"create_checkout_order");
  assert.equal(payload.p_order.address,input.address);
  assert.equal(payload.p_order.note,"Call on arrival");
  assert.equal(payload.p_order.delivery_fee,0);
  assert.equal(payload.p_order.total,10);
  assert.equal(api.mock.calls.at(-1).arguments[0].searchParams.get("destinations"),"Testikatu 1, 70820 Kuopio, Finland");
  reset();
  meters = 20001;
  await blocked("order.deliveryRadius");
  reset();
  meters = 8800;
  await blocked("payment.priceChanged");
  deliverySettings.offers = [{id:"free",type:"freeDelivery",scope:{deliveryOnly:true,maxDistanceKm:9},
    titleEn:"Free",titleFi:"Maksuton",active:true,priority:1}];
  assert.equal((await validateOrder(deliverySettings,input)).deliveryFee,0);
  reset();
  meters = 9001;
  assert.equal((await validateOrder(deliverySettings,input)).deliveryFee,6);
  reset();
  meters = null;
  await blocked("order.deliveryUnverified");
  const count = api.mock.callCount();
  const pickup = await validateOrder(deliverySettings, body);
  assert.equal(pickup.total,10);
  assert.equal(api.mock.callCount(),count);
  assert.equal(reserve.mock.callCount(),1);
  assert.equal(createCalls,callsBefore);
});

test("multiple exact locations must agree on price, discount and coverage before checkout", async t => {
  const { DEFAULT_SETTINGS } = require("../src/lib/hours.ts");
  const { validateOrder } = require("../src/logic.ts");
  const { clearDeliveryDistanceCacheForTests: reset } = require("../src/delivery.ts");
  const settings = {
    ...DEFAULT_SETTINGS, minOrder:0, offers:[], deliveryFee:0, radiusKm:6,
    hours:Object.fromEntries(Array.from({length:7},(_,i)=>[i,{open:"00:00",close:"00:00"}])),
    deliveryRules:[{active:true,maxDistanceKm:6,fee:0},{active:true,minDistanceKm:6.1,maxDistanceKm:8,fee:5}],
  };
  const input = {type:"delivery",address:"Esimerkkitie 1, 70820 Kuopio, B 53",lines:body.lines};
  const site = lat => ({lat,lon:"27.6451",category:"building",
    address:{country_code:"fi",city:"Kuopio",postcode:"70820",road:"Esimerkkitie",house_number:"1"}});
  let places = [site("62.88"),site("62.879")];
  t.mock.method(globalThis,"fetch",async () => Response.json(places));
  reset();
  assert.equal((await validateOrder(settings,input)).deliveryFee,0);
  settings.offers=[{id:"free",type:"freeDelivery",scope:{deliveryOnly:true,maxDistanceKm:5.75},
    titleEn:"Free",titleFi:"Maksuton",active:true,priority:1}];
  await assert.rejects(validateOrder(settings,input),/order.deliveryUnverified/);
  settings.offers=[];
  for (const lat of ["62.89","62.91"]) {
    reset();
    places=[site("62.88"),site(lat)];
    await assert.rejects(validateOrder(settings,input),/order.deliveryUnverified/);
  }
});
