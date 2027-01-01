import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {resolveDeliveryDistanceKm as route, clearDeliveryDistanceCacheForTests as clear,
  deliveryFeeFor, deliveryDistanceSource, deliveryCoverageKm} from "../src/delivery.ts";
process.env.SUPABASE_URL = "https://example.supabase.co";
process.env.SUPABASE_SERVICE_ROLE_KEY = "test-service-role-key";
const {priceLines, priceCart} = await import("../src/logic.ts");
const {DEFAULT_SETTINGS} = await import("../src/lib/hours.ts");
const {MENU} = await import("../src/lib/menu.ts");
const deliveryRules = JSON.parse(readFileSync(new URL("../recovery/rules.json",import.meta.url)));
const settings = {...DEFAULT_SETTINGS, deliveryFee:0,radiusKm:6,deliveryRules,minOrder:0,offers:[]};
const publicAddress="Nurmitie 11, 70700 Kuopio";
const apartment="Nurmitie 11 D 21 70700";
const base="https://routing-private.test";
function setup(t) {
  const keys=["DELIVERY_OSRM_URL","DELIVERY_DISTANCE_API_KEY","DELIVERY_ESTIMATE_FALLBACK","DELIVERY_ROAD_SNAPSHOT"];
  const saved=Object.fromEntries(keys.map(k=>[k, process.env[k]]));
  process.env.DELIVERY_OSRM_URL=base;
  delete process.env.DELIVERY_DISTANCE_API_KEY;
  clear();
  t.after(()=>{for(const k of keys){if(saved[k]===undefined) delete process.env[k];else process.env[k]=saved[k]}clear()});
}
function matrix(url,meters=8400) {
  const n=url.searchParams.get("destinations").split(";").length;
  return {code:"Ok",distances:[Array.from({length:n},(_,i)=>meters-i*10)],sources:[{distance:10}],
    destinations:Array.from({length:n},()=>({distance:10}))};
}
test("Nurmitie routes using verified coordinates only, bills €6 and never sends apartment or address", async t=>{
  setup(t);
  let calls=0;
  t.mock.method(globalThis,"fetch",async(url,opts)=>{
    calls++;
    assert.equal(url.origin,base);
    assert.match(url.pathname,/^\/table\/v1\/driving\/27\.644714,62\.839667;/);
    assert.equal(url.searchParams.get("sources"),"0");
    assert.equal(url.searchParams.get("destinations"),"1;2;3;4;5;6;7");
    assert.equal(url.searchParams.get("annotations"),"distance");
    assert.equal(url.searchParams.has("fallback_speed"),false);
    assert.equal(opts.redirect,"error");
    assert.doesNotMatch(String(url),/Nurmitie|D%2021|70700/);
    return Response.json(matrix(url));
  });
  assert.equal(deliveryDistanceSource(),"osrm");
  const results=await Promise.all([route(apartment),route(publicAddress)]);
  assert.deepEqual(results,[8.4,8.4]);
  assert.equal(calls,1);
  assert.equal(deliveryFeeFor(settings,results[0],0),6);
  assert.equal(await route("Testikatu 9999, 70100 Kuopio"),undefined);
  assert.equal(await route("Nurmitie 11, 70100 Kuopio"),undefined);
  assert.equal(calls,1);
});
test("route failures never revert to estimate or call public demo",async t=>{
  setup(t);
  let calls=0, behavior="null";
  t.mock.method(globalThis,"fetch",async url=>{
    calls++;
    const data=matrix(url);
    if(behavior==="null") data.distances[0][0]=null;
    if(behavior==="snap") data.destinations[0].distance=151;
    if(behavior==="fallback") data.fallback_speed_cells=[[0,0]];
    if(behavior==="invalid") data.distances[0][0]=-1;
    if(behavior==="incomplete") data.distances[0].pop();
    if(behavior==="http") return new Response("",{status:503});
    return Response.json(data);
  });
  for(behavior of ["null","snap","fallback","invalid","incomplete","http"]){
    clear(); assert.equal(await route(apartment),undefined,behavior);
  }
  const before=calls;
  process.env.DELIVERY_OSRM_URL="https://router.project-osrm.org";
  clear();assert.equal(await route(apartment),undefined);
  assert.equal(calls,before);
  delete process.env.DELIVERY_OSRM_URL;
  process.env.DELIVERY_ROAD_SNAPSHOT="off";
  delete process.env.DELIVERY_ESTIMATE_FALLBACK;
  assert.ok((await route(apartment))<6);
  assert.equal(deliveryDistanceSource(),"estimated");
});
test("same verified road distance is used in price quote and checkout; pickup unaffected",async t=>{
  setup(t);
  let metres=8400;
  t.mock.method(globalThis,"fetch",async url=>Response.json(matrix(url,metres)));
  const item=MENU.find(m=>m.prices.length===1);
  const line={key:"fixture",itemId:item.id,name:item.name,variantLabel:"",qty:1,unitPrice:0,options:[]};
  for(const [m,fee] of [[6000,0],[6000.1,5],[8000,5],[8000.1,6],[8400,6],[20000,10]]){
    clear();metres=m;
    const q=await priceLines(settings,[line],"delivery","en",undefined,MENU,apartment);
    const p=await priceCart(settings,[line],"delivery","en",undefined,MENU,apartment);
    assert.equal(q.deliveryDistanceKm,Math.ceil(m)/1000);
    assert.equal(q.deliveryDistanceSource,"osrm");
    assert.equal(q.deliveryFee,fee);
    assert.equal(q.total,p.total);
    assert.equal(q.deliveryDistanceKm,p.deliveryDistanceKm);
    assert.equal(deliveryCoverageKm(settings),20);
  }
  clear();metres=20000.1;
  const far=await priceLines(settings,[line],"delivery","en",undefined,MENU,apartment);
  assert.ok(far.deliveryDistanceKm>deliveryCoverageKm(settings));
  const pickup=await priceLines(settings,[line],"pickup","en",undefined,MENU);
  assert.equal(pickup.deliveryFee,0);
  assert.equal(pickup.deliveryDistanceKm,undefined);
  assert.equal(pickup.deliveryDistanceSource,undefined);
});
