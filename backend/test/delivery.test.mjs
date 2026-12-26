import assert from "node:assert/strict";
import { test } from "node:test";
import { deliveryCoverageKm, deliveryFeeFor, drivingKmFromShop, matchesDeliveryRule } from "../src/delivery.ts";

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

test("Kolmisoppi-ish coords are not in the free 0–3 km band after the driving factor", () => {
  const km = drivingKmFromShop(62.86336, 27.61338);
  assert.ok(km > 3, `expected > 3 km, got ${km}`);
  assert.ok(matchesDeliveryRule(settings.deliveryRules[1], km, 0) || km > 4);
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
    return { ok: true, json: async () => ({status:"OK",rows:[{elements:[{status:"OK",distance:{value:7100}}]}]}) };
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

test("a conflicting postcode or malformed geocoder result cannot provide a distance quote",async t=>{
  const {resolveDeliveryDistanceKm}=await import("../src/delivery.ts");
  const original=process.env.DELIVERY_DISTANCE_API_KEY;
  delete process.env.DELIVERY_DISTANCE_API_KEY;
  t.after(()=>{if(original!==undefined)process.env.DELIVERY_DISTANCE_API_KEY=original;});
  const requests=[];
  let point={lat:"62.84",lon:"27.64"};
  t.mock.method(globalThis,"fetch",async url=>{
    requests.push(url.searchParams.get("q"));
    return {ok:true,json:async()=>[point]};
  });
  assert.equal(await resolveDeliveryDistanceKm("Testikatu 2, 80100, 70100 Kuopio"),undefined);
  assert.equal(requests.length,0);
  for(const lat of [null,"",false,"91","  "]) {
    point={lat,lon:"27.64"};
    assert.equal(await resolveDeliveryDistanceKm("Testikatu "+(requests.length+20)+", 70100 Kuopio"),undefined);
  }
  point={lat:62.84,lon:27.64};
  assert.ok(Number.isFinite(await resolveDeliveryDistanceKm("Testikatu 40, 70100 Kuopio")));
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
    return Response.json({status:"OK",rows:[{elements:[{status:"OK",distance:{value:measured.get(dest)}}]}]});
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
