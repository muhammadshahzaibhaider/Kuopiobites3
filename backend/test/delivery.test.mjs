import assert from "node:assert/strict";
import { test } from "node:test";
import { deliveryCoverageKm, deliveryFeeFor } from "../src/delivery.ts";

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

test("spaced postcodes work and a temporary routing failure can be retried", async (t) => {
  const { resolveDeliveryDistanceKm, routingAddress } = await import("../src/delivery.ts");
  assert.equal(routingAddress("Testikatu 70 123, 70100"), "Testikatu 70 123, 70100");
  const original = process.env.DELIVERY_DISTANCE_API_KEY;
  process.env.DELIVERY_DISTANCE_API_KEY = "fixture";
  t.after(() => {
    if (original === undefined) delete process.env.DELIVERY_DISTANCE_API_KEY;
    else process.env.DELIVERY_DISTANCE_API_KEY = original;
  });
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const destinations = [];
  t.mock.method(globalThis, "fetch", async url => {
    destinations.push(url.searchParams.get("destinations"));
    if (destinations.length === 1) return { ok: false };
    return { ok: true, json: async () => ({status:"OK",origin_addresses:["Jalkasenkatu 7, 70820 Kuopio, Finland"],destination_addresses:[url.searchParams.get("destinations")],rows:[{elements:[{status:"OK",distance:{value:7100}}]}]}) };
  });
  const address = "Testikatu 2 A 17, 70 100 Kuopio";
  const expected = "Testikatu 2, 70100 Kuopio";
  assert.equal(await resolveDeliveryDistanceKm(address), undefined);
  assert.equal(await resolveDeliveryDistanceKm(expected), undefined);
  assert.deepEqual(destinations, [expected]);
  now += 5_001;
  assert.equal(await resolveDeliveryDistanceKm(address), 7.1);
  assert.equal(await resolveDeliveryDistanceKm(expected), 7.1);
  assert.equal(await resolveDeliveryDistanceKm("Testikatu 2, 80100"), undefined);
  assert.deepEqual(destinations, [expected, expected]);
});

test("spaced postcode following house and apartment numbers leaves the building number intact",async()=>{
  const {routingAddress}=await import("../src/delivery.ts");
  assert.equal(routingAddress("Testikatu 70 123, 70 100 Kuopio"),"Testikatu 70 123, 70100 Kuopio");
  assert.equal(routingAddress("Testikatu 70 123, 70100 Kuopio"),"Testikatu 70 123, 70100 Kuopio");
});

test("apartment and spaced postcode keep the same route and fee as the building", async t=>{
  const {resolveDeliveryDistanceKm,routingAddress,clearDeliveryDistanceCacheForTests}=await import("../src/delivery.ts");
  const original=process.env.DELIVERY_DISTANCE_API_KEY;
  process.env.DELIVERY_DISTANCE_API_KEY="fixture";
  clearDeliveryDistanceCacheForTests();
  t.after(()=>{
    clearDeliveryDistanceCacheForTests();
    if(original===undefined)delete process.env.DELIVERY_DISTANCE_API_KEY;
    else process.env.DELIVERY_DISTANCE_API_KEY=original;
  });
  const measured=new Map([["Kolmisopentie 1, 70780 Kuopio",4200],["Museokatu 1, 70100 Kuopio",8100],["Matkuksentie 60, 70800 Kuopio",3600]]);
  const calls=[];
  t.mock.method(globalThis,"fetch",async url=>{
    const dest=url.searchParams.get("destinations");
    calls.push(dest);
    return Response.json({status:"OK",origin_addresses:["Jalkasenkatu 7, 70820 Kuopio, Finland"],destination_addresses:[url.searchParams.get("destinations")],rows:[{elements:[{status:"OK",distance:{value:measured.get(dest)}}]}]});
  });
  for(const [building,meters] of measured){
    for(const unit of [" A 17"," B12"," as. 7",""]){
      const address=building.replace(",",unit+",");
      assert.equal(routingAddress(address),building);
      assert.equal(await resolveDeliveryDistanceKm(address),meters/1000);
      assert.equal(await resolveDeliveryDistanceKm(address.replace(", 70",", 70 ")),meters/1000);
    }
  }
  assert.deepEqual(calls,[...measured.keys()]);
  for(const address of ["Testikatu 2 A, 70100 Kuopio","Testikatu 2B, 70100 Kuopio","Testikatu 2-4, 70100 Kuopio","Testikatu 2 A 17, 80100 Kuopio"])
    assert.equal(routingAddress(address),address);
});

test("only verified road distances can qualify for delivery", async t => {
  const { resolveDeliveryDistanceKm: route, clearDeliveryDistanceCacheForTests: clear } = await import("../src/delivery.ts");
  const original = process.env.DELIVERY_DISTANCE_API_KEY;
  t.after(() => {
    if (original === undefined) delete process.env.DELIVERY_DISTANCE_API_KEY;
    else process.env.DELIVERY_DISTANCE_API_KEY = original;
    clear();
  });
  clear();
  const origin = "Jalkasenkatu 7, 70820 Kuopio, Finland";
  const street = "Pyörönkaari 9, 70820 Kuopio";
  let calls = 0, start = origin, end = street, meters = 559;
  t.mock.method(globalThis, "fetch", async url => {
    calls++;
    assert.equal(url.searchParams.get("mode"), "driving");
    return Response.json({status:"OK", origin_addresses:[start], destination_addresses:[end],
      rows:[{elements:[{status:"OK", distance:{value:meters}}]}]});
  });
  delete process.env.DELIVERY_DISTANCE_API_KEY;
  assert.equal(await route(street), undefined);
  process.env.DELIVERY_DISTANCE_API_KEY = "fixture";
  for (const input of ["70820, Kuopio", "9, 70820", "Pyörönkaari, 70820", "Pyörönkaari 9",
    "Pyörönkaari 9, 70820 70100", "Pyörönkaari 9, 70820 Helsinki", "Testikatu 2, 80100, 70100 Kuopio"])
    assert.equal(await route(input), undefined);
  assert.equal(calls, 0);
  for (end of ["70820 Kuopio", "Pyörönkaari 8, 70820 Kuopio", "Pyörönkaari 9, 70100 Kuopio", null]) {
    clear();
    assert.equal(await route(street), undefined);
  }
  end = street + ", Finland";
  start = "Kuopio";
  clear();
  assert.equal(await route(street), undefined);
  start = origin;
  for (meters of [null, -1, "559", 0.1]) {
    clear();
    assert.equal(await route(street), undefined);
  }
  meters = 20001;
  clear();
  assert.ok(await route(street) > 20);
});

test("15 public Kuopio address fixtures use mocked road metres and approved fees", async t => {
  const { resolveDeliveryDistanceKm: route, clearDeliveryDistanceCacheForTests: clear } = await import("../src/delivery.ts");
  const {readFileSync} = await import("node:fs");
  const deliveryRules = JSON.parse(readFileSync(new URL("../recovery/rules.json",import.meta.url)));
  const original = process.env.DELIVERY_DISTANCE_API_KEY;
  process.env.DELIVERY_DISTANCE_API_KEY = "fixture";
  clear();
  t.after(() => {
    if (original === undefined) delete process.env.DELIVERY_DISTANCE_API_KEY;
    else process.env.DELIVERY_DISTANCE_API_KEY = original;
    clear();
  });
  let meters;
  const destinations = [];
  t.mock.method(globalThis, "fetch", async url => {
    const dest = url.searchParams.get("destinations");
    destinations.push(dest);
    return Response.json({status:"OK",origin_addresses:["Jalkasenkatu 7, 70820 Kuopio, Finland"],
      destination_addresses:[dest + ", Finland"],rows:[{elements:[{status:"OK",distance:{value:meters}}]}]});
  });
  for (const [street, postal, m, fee] of [
    ["Pyörönkaari 9",70820,559,0], ["Matkuksentie 60",70800,4573,0], ["Kolmisopentie 3",70780,3983,0],
    ["Savilahdentie 10",70700,6821,5], ["Yliopistonranta 1",70210,8092,6], ["Puijonlaaksontie 2",70210,8598,6],
    ["Tulliportinkatu 31",70110,9713,6], ["Kauppakatu 23",70100,10432,7], ["Museokatu 1",70100,10304,7],
    ["Puijonkatu 35",70300,9602,6], ["Puijontie 135",70300,11488,7], ["Päivärannantie 18",70420,13662,8],
    ["Kauppakatu 45",70100,10216,7], ["Maaherrankatu 12",70100,10317,7], ["Satamakatu 1",70100,9695,6]
  ]) {
    meters = m;
    const km = await route(street + " A 12, " + postal + " Kuopio");
    assert.equal(destinations.at(-1), street + ", " + postal + " Kuopio");
    assert.equal(km, m / 1000);
    assert.equal(deliveryFeeFor({...settings,deliveryRules}, km, 0), fee);
  }
});


test("verified raw road distance crosses fee and coverage boundaries without rounding inward", async () => {
  const { readFileSync } = await import("node:fs");
  const deliveryRules = JSON.parse(readFileSync(new URL("../recovery/rules.json", import.meta.url)));
  const config = { radiusKm: 6, deliveryFee: 0, deliveryRules };
  assert.equal(deliveryFeeFor(config, 6, 0), 0);
  assert.equal(deliveryFeeFor(config, 6.001, 0), 5);
  assert.equal(deliveryFeeFor(config, 8.001, 0), 6);
  assert.equal(deliveryFeeFor(config, 19.999, 0), 10);
  assert.equal(deliveryCoverageKm(config), 20);
  assert.ok(20.001 > deliveryCoverageKm(config));
});

test("modern routing verifies building components, strips apartment, and returns real route metres", async t => {
  const { resolveDeliveryDistanceKm: route, clearDeliveryDistanceCacheForTests: clear } = await import("../src/delivery.ts");
  const saved = process.env.DELIVERY_ROUTES_API_KEY;
  process.env.DELIVERY_ROUTES_API_KEY = "mock-only";
  clear();
  t.after(() => { if (saved === undefined) delete process.env.DELIVERY_ROUTES_API_KEY; else process.env.DELIVERY_ROUTES_API_KEY = saved; clear(); });
  let resultKind = "valid", calls = 0, routeCalls = 0;
  const makeComponent = (types, long_name, short_name = long_name) => ({ types: [types], long_name, short_name });
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    if (String(url).includes("computeRoutes")) {
      routeCalls++;
      const body = JSON.parse(opts.body);
      assert.equal(body.origin.placeId, "origin-id");
      assert.equal(body.destination.placeId, "destination-id");
      assert.equal(body.travelMode, "DRIVE");
      if (resultKind === "route-failure") return { ok: false };
      return Response.json({ routes: [{ distanceMeters: 6040 }] });
    }
    calls++;
    const dest = !url.searchParams.get("address").startsWith("Jalkasenkatu");
    assert.ok(!url.searchParams.get("address").includes(" A 17"));
    const data = { place_id: dest ? "destination-id" : "origin-id", types: ["street_address"],
      partial_match: dest && resultKind === "partial", geometry: { location_type: dest && resultKind === "centroid" ? "APPROXIMATE" : "ROOFTOP" },
      address_components: [makeComponent("route", dest ? "Testikatu" : "Jalkasenkatu"), makeComponent("street_number", dest ? (resultKind === "wrong" ? "3" : "2") : "7"), makeComponent("postal_code", dest ? "70100" : "70820"), makeComponent("locality", "Kuopio"), makeComponent("country", "Suomi", "FI")] };
    return Response.json({ status: "OK", results: [data] });
  });
  assert.equal(await route("Testikatu 2 A 17, 70 100 Kuopio"), 6.04);
  assert.equal(calls, 2);
  assert.equal(routeCalls, 1);
  for (const kind of ["partial", "centroid", "wrong"]) {
    resultKind = kind; clear();
    assert.equal(await route("Testikatu 2, 70100 Kuopio"), undefined);
    assert.equal(routeCalls, 1);
  }
  resultKind = "route-failure"; clear();
  assert.equal(await route("Testikatu 2, 70100 Kuopio"), undefined);
  assert.equal(routeCalls, 2);
});
