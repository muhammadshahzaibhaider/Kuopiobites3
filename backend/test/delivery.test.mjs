import assert from "node:assert/strict";
import { test } from "node:test";
import { deliveryCoverageKm, deliveryFeeFor, deliveryBuilding, resolveDeliveryRoute } from "../src/delivery.ts";

const settings = {
  deliveryFee: 0,
  deliveryRules: [
    { id: "a", name: "0-3", fee: 0, active: true, minDistanceKm: 0, maxDistanceKm: 3 },
    { id: "b", name: "3-4", fee: 2, active: true, minDistanceKm: 3.1, maxDistanceKm: 4 },
    { id: "c", name: "4-5", fee: 3.5, active: true, minDistanceKm: 4.1, maxDistanceKm: 5 },
    { id: "d", name: "5-6", fee: 5, active: true, minDistanceKm: 5.1, maxDistanceKm: 6 },
  ],
};

test("unknown distance does not pick a km-banded rule (falls back to flat fee)", () => {
  assert.equal(deliveryFeeFor(settings, undefined, 0), 0);
});

test("a 4 km drive uses the 3.1–4 km band, not the free 0–3 km band", () => {
  assert.equal(deliveryFeeFor(settings, 4, 0), 2);
  assert.equal(deliveryFeeFor(settings, 3, 0), 0);
  assert.equal(deliveryFeeFor(settings, 4.5, 0), 3.5);
  assert.equal(deliveryFeeFor(settings, 5.5, 0), 5);
});

test("inactive bands are skipped", () => {
  const off = { ...settings, deliveryRules: settings.deliveryRules.map((r) => r.id === "b" ? { ...r, active: false } : r) };
  assert.equal(deliveryFeeFor(off, 4, 0), 0);
});

test("coverage km follows the farthest active zone when it exceeds radiusKm", () => {
  const live = {
    radiusKm: 6,
    deliveryRules: [
      { id: "a", name: "near", fee: 0, active: true, maxDistanceKm: 3 },
      { id: "b", name: "far", fee: 10, active: true, maxDistanceKm: 20 },
      { id: "c", name: "off", fee: 99, active: false, maxDistanceKm: 50 },
    ],
  };
  assert.equal(deliveryCoverageKm(live), 20);
});

const resolveDeliveryDistanceKm = async input => (await resolveDeliveryRoute(input)).km;

const address = "Testikatu 1, 70820 Kuopio";
const bands = [[0, 6, 0], [6.1, 8, 5], [8.1, 10, 6], [10.1, 13, 7], [13.1, 15, 8], [15.1, 18, 9], [18.1, 20, 10]];
const zones = {
  radiusKm: 6, deliveryFee: 0,
  deliveryRules: bands.map(([minDistanceKm, maxDistanceKm, fee]) =>
    ({ active: true, minDistanceKm, maxDistanceKm, fee })),
};
const place = { lat:"62.87", lon:"27.65", address:{road:"Testikatu",house_number:"1",postcode:"70820",city:"Kuopio",country_code:"fi"} };
function drive(distance) {
  return {code:"Ok",routes:[{distance}],waypoints:[{distance:0,location:[27.6451,62.83957]},{distance:0,location:[27.65,62.87]}]};
}
function provider(t, route, geocode = () => Response.json([place])) {
  const env = process.env;
  process.env = {...env, DELIVERY_GEOCODER_URL:"https://geo.invalid", DELIVERY_OSRM_URL:"https://car.invalid/" + encodeURIComponent(t.name)};
  t.after(() => { process.env = env; });
  return t.mock.method(globalThis, "fetch", async (url, options) => {
    if (url.hostname === "geo.invalid") return geocode(url,options);
    if (url.hostname === "car.invalid") return route(url,options);
    throw Error("unexpected network");
  });
}

test("OSRM uses car endpoint, one request for concurrent units, cache quotes but recheck payment", async t => {
  let meters = 8800;
  const api = provider(t, () => Response.json(drive(meters)));
  const inputs = ["Testikatu 1 B53, 70820", "Testikatu 1, 70820 Kuopio, A 23"];
  assert.deepEqual((await Promise.all(inputs.map(a=>resolveDeliveryRoute(a)))).map(r=>r.km),[8.8,8.8]);
  assert.equal(api.mock.callCount(),2);
  const [[search],[url,options]] = api.mock.calls.map(c=>c.arguments);
  assert.equal(search.searchParams.get("q"), address + ", Finland");
  assert.ok(url.pathname.endsWith("/route/v1/driving/27.6451,62.83957;27.65,62.87"));
  assert.equal(url.searchParams.get("radiuses"),"50;100");
  assert.equal(options.redirect,"error");
  assert.ok(options.signal instanceof AbortSignal);
  assert.equal(deliveryFeeFor(zones, await resolveDeliveryDistanceKm(address), 1), 6);
  assert.equal(api.mock.callCount(),2);
  meters = 6000.1;
  assert.equal((await resolveDeliveryRoute(address,true)).km,meters / 1000);
  assert.equal(api.mock.callCount(),4);
  t.mock.method(Date,"now",()=>Number.MAX_SAFE_INTEGER);
  await resolveDeliveryRoute(address);
  assert.equal(api.mock.callCount(),6);
});

test("timeout, error, missing route, distant snaps and malformed responses block delivery", async t => {
  let reply;
  const api=provider(t,()=>reply());
  for (const bad of [
    ()=>{throw new DOMException("timeout","TimeoutError")},()=>new Response("bad JSON"),()=>new Response(null,{status:429}),
    ...[{code:"NoRoute"}, {...drive(6000),waypoints:[]}, {...drive(6000),routes:[]},
      {...drive(6000),waypoints:[drive(6000).waypoints[0],{location:[27.65,62.87],distance:101}]},
      {...drive(6000),waypoints:[drive(6000).waypoints[0],{location:[27.65,62.92],distance:0}]},
      ...[undefined,null,"6001",-1,0,5].map(drive)].map(o=>()=>Response.json(o))
  ]) {
    reply=bad;
    assert.equal((await resolveDeliveryRoute(address)).status,"unavailable");
  }
  const n=api.mock.callCount();
  reply=()=>new Response(null,{status:503});
  assert.equal((await resolveDeliveryRoute(address)).status,"unavailable");
  assert.equal(api.mock.callCount(),n+3);
  reply=()=>Response.json(drive(6001));
  assert.equal(await resolveDeliveryDistanceKm(address),6.001);
});

test("wrong postcode, street, city, country, coordinates or ambiguous building prevent routing",async t=>{
  let places;
  const api=provider(t,()=>Response.json(drive(6000)),()=>Response.json(places));
  for(const reply of [[],[{...place,lat:"NaN"}],[{...place,lon:"25.5"}],[place,{...place,lat:"62.88"}],
    ...[{road:"Other"},{postcode:"70100"},{house_number:"1A"},{house_number:undefined},{city:"Helsinki"},{country_code:"se"}]
      .map(change=>[{...place,address:{...place.address,...change}}])]){
    places=reply;
    assert.equal((await resolveDeliveryRoute(address)).status,"mismatch");
  }
  assert.ok(api.mock.calls.every(c=>c.arguments[0].hostname==="geo.invalid"));
});

test("exact coverage and charges immediately around each configured boundary", async t => {
  let meters;
  provider(t, async () => Response.json(drive(meters)));
  for (const [i, [, end, fee]] of bands.entries()) {
    for (const offset of [-1, -0.1, 0, 0.1, 1, 49, 50, 99, 99.9, 100]) {
      meters = end * 1000 + offset;
      const {km} = await resolveDeliveryRoute(address,true);
      assert.equal(km, meters / 1000);
      const charged = km > deliveryCoverageKm(zones) ? "outside" : deliveryFeeFor(zones, km, 1);
      assert.equal(charged, offset <= 0 ? fee : (bands[i+1]?.[2] ?? "outside"), String(meters));
    }
  }
});

test("explicit rules, weight, inactive zones, deliberate gaps and flat fees remain configurable", () => {
  const custom = { deliveryFee: 12, deliveryRules: [
    { active: true, maxDistanceKm: 4, fee: 1 },
    { active: true, minDistanceKm: 4.1, maxDistanceKm: 5, minWeightKg: 2, fee: 9 },
    { active: true, minDistanceKm: 5.3, maxDistanceKm: 6, fee: 10 },
  ] };
  assert.equal(deliveryFeeFor(custom, 4.001, 1), 12);
  assert.equal(deliveryFeeFor(custom, 4.001, 2), 9);
  assert.equal(deliveryFeeFor(custom, 5.299, 2), 12);
  custom.deliveryRules.push({active:true, minDistanceKm:4.001, maxDistanceKm:4.05, fee:3});
  assert.equal(deliveryFeeFor(custom, 4.001, 2), 3);
  custom.deliveryRules[0].active = false;
  assert.equal(deliveryFeeFor(custom, 4.099, 2), 12);
});

test("missing configuration, invalid or multiple destinations never invoke another provider", async t => {
  const api = provider(t, () => { throw Error("unexpected request"); });
  for (const invalid of [undefined, "", "Kuopio 70820", "Testikatu 1", "Testikatu 1 00100", address + "|Other 2"]) {
    assert.equal(await resolveDeliveryDistanceKm(invalid), undefined);
  }
  delete process.env.DELIVERY_OSRM_URL;
  assert.equal(await resolveDeliveryDistanceKm(address), undefined);
  assert.equal(api.mock.callCount(), 0);
});

test("retain house letters, Finnish characters and ranges and remove apartment details", () => {
  for (const address of ["Mäki-katu 7B B53, 70100 Kuopio", "Mäki-katu 7B B 23\n70 100 Kuopio",
    "Mäki-katu 7B, as. 53, FI-70100 Kuopio, Suomi", "Mäki-katu 7B, 701 00 Kuopio, B23",
    "Mäki-katu 7B, 70100, apartment 53", "Mäki-katu 7B 23 70100", "Mäki-katu 7B, 70100 Kuopio, porras B"])
    assert.equal(deliveryBuilding(address), "Mäki-katu 7B, 70100 Kuopio, Finland", address);
  assert.equal(deliveryBuilding("Testi Tie 7–9 A 11, 70100"), "Testi Tie 7-9, 70100 Kuopio, Finland");
});

test("invalid or conflicting units, notes and foreign postcodes never reach either provider", async t => {
  const api = provider(t, () => { throw Error("unexpected"); });
  for (const input of ["Testikatu 7 B53, 70100 Kuopio, A12", "Testikatu 7 B, 70100",
    "Testikatu 7, 70100 Helsinki", "70100 Kuopio", "Testikatu 7 70100 70820", "Testikatu 7 70100, door code 1234",
    "Testikatu 1|Other 4 70100", "Testikatu 7, 00100 Helsinki", "Testikatu 7, 70100 Kuopio, ring B53"])
    assert.equal((await resolveDeliveryRoute(input)).status,"address",input);
  assert.equal(api.mock.callCount(),0);
});

test("prefer exact buildings over nearby businesses, reject competing buildings", async t => {
  const shop = { ...place, category:"shop", lat:"62.875" };
  const building = { ...place, category:"building" };
  let results = [shop, building];
  const api = provider(t, () => Response.json(drive(8800)), () => Response.json(results));
  assert.equal((await resolveDeliveryRoute(address)).km,8.8);
  assert.ok(api.mock.calls[1].arguments[0].pathname.endsWith(";27.65,62.87"));
  results = [building,{...building,lat:"62.875"}];
  assert.equal((await resolveDeliveryRoute(address,true)).status,"mismatch");
  assert.equal((await resolveDeliveryRoute(address)).status,"mismatch");
  assert.equal(api.mock.callCount(),4);
});

test("public demo, insecure external, and malformed server configurations never receive requests",async t=>{
  const api=provider(t,()=>Response.json(drive(7000)));
  for(const url of ["https://router.project-osrm.org","https://routing.openstreetmap.de/routed-car/",
    "http://car.example.com","https://car.invalid/?key=fixture","bad"]) {
    process.env.DELIVERY_OSRM_URL=url;
    assert.equal((await resolveDeliveryRoute(address)).status,"unavailable");
  }
  assert.equal(api.mock.callCount(),0);
});

test("a delayed retry recovers once and never puts a unit or credentials in either URL",async t=>{
  let n=0;
  const api=provider(t,()=>++n===1 ? new Response(null,{status:502}):Response.json(drive(7000)));
  process.env.DELIVERY_GEOCODER_TOKEN="geo-fixture";
  process.env.DELIVERY_OSRM_TOKEN="car-fixture";
  assert.equal((await resolveDeliveryRoute("Testikatu 1 B23, 70820 Kuopio")).km,7);
  assert.equal(api.mock.callCount(),3);
  for(const call of api.mock.calls) {
    const [url,opts]=call.arguments;
    assert.ok(!/B23|fixture/.test(url.href));
    assert.equal(opts.headers.Authorization,url.hostname==="geo.invalid"?"Bearer geo-fixture":"Bearer car-fixture");
  }
});
