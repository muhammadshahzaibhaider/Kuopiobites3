import assert from "node:assert/strict";
import { test } from "node:test";
import { deliveryBuilding, resolveDeliveryRoute, clearDeliveryDistanceCacheForTests, deliveryCoverageKm, deliveryFeeFor, drivingKmFromShop, matchesDeliveryRule } from "../src/delivery.ts";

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

const address = "Testikatu 1, 70820 Kuopio";
const bands = [[0, 6, 0], [6.1, 8, 5], [8.1, 10, 6], [10.1, 13, 7], [13.1, 15, 8], [15.1, 18, 9], [18.1, 20, 10]];
const zones = {
  radiusKm: 6, deliveryFee: 0,
  deliveryRules: bands.map(([minDistanceKm, maxDistanceKm, fee]) =>
    ({ active: true, minDistanceKm, maxDistanceKm, fee })),
};
const place = { lat:"62.87", lon:"27.65", address:{road:"Testikatu",house_number:"1",postcode:"70820",city:"Kuopio",country_code:"fi"} };
test("exact coverage and charges immediately around each configured boundary", async t => {
  let meters;
  const before = process.env.DELIVERY_DISTANCE_API_KEY;
  process.env.DELIVERY_DISTANCE_API_KEY = "fixture";
  t.after(() => {
    if (before === undefined) delete process.env.DELIVERY_DISTANCE_API_KEY;
    else process.env.DELIVERY_DISTANCE_API_KEY = before;
  });
  t.mock.method(globalThis, "fetch", async url => {
    assert.equal(url.searchParams.get("mode"), "driving");
    assert.equal(url.searchParams.get("destinations"), address + ", Finland");
    return Response.json({status:"OK",destination_addresses:[address + ", Finland"],
      rows:[{elements:[{status:"OK", distance:{value:meters}}]}]});
  });
  for (const [i, [, end, fee]] of bands.entries()) {
    for (const offset of [-1, -0.1, 0, 0.1, 1, 49, 50, 99, 99.9, 100]) {
      meters = end * 1000 + offset;
      clearDeliveryDistanceCacheForTests();
      const {km} = await resolveDeliveryRoute(address);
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

test("retain house letters, Finnish characters and ranges and remove apartment details", () => {
  for (const address of ["Mäki-katu 7B B53, 70100 Kuopio", "Mäki-katu 7B B 23\n70 100 Kuopio",
    "Mäki-katu 7B, as. 53, FI-70100 Kuopio, Suomi", "Mäki-katu 7B, 701 00 Kuopio, B23",
    "Mäki-katu 7B, 70100, apartment 53", "Mäki-katu 7B 23 70100", "Mäki-katu 7B, 70100 Kuopio, porras B"])
    assert.equal(deliveryBuilding(address), "Mäki-katu 7B, 70100 Kuopio, Finland", address);
  assert.equal(deliveryBuilding("Testi Tie 7–9 A 11, 70100"), "Testi Tie 7-9, 70100 Kuopio, Finland");
});

test("saved city-first and FI addresses resolve to the same building without losing house letters", () => {
  for (const address of ["Testikatu 7B, Kuopio, 70820", "Testikatu 7B B53, Kuopio 70820, Finland",
    "Testikatu 7B, 70820 Kuopio, FI", "Testikatu 7B, Kuopio FI-70820, B 53"])
    assert.equal(deliveryBuilding(address), "Testikatu 7B, 70820 Kuopio, Finland", address);
  for (const address of ["Testikatu 7B, Helsinki, 70820", "Testikatu 7B B23, Kuopio 70820, B53",
    "Testikatu 7B, Kuopio 70820 Helsinki", "Testikatu 7B, Kuopio 00100", "Testikatu 7B, 70820 Kuopio, FI A12 B53"])
    assert.equal(deliveryBuilding(address), undefined, address);
});

test("invalid or conflicting units, notes and foreign postcodes never reach either provider", async t => {
  const api = t.mock.method(globalThis,"fetch", () => { throw Error("unexpected"); });
  for (const input of ["Testikatu 7 B53, 70100 Kuopio, A12", "Testikatu 7 B, 70100",
    "Testikatu 7, 70100 Helsinki", "70100 Kuopio", "Testikatu 7 70100 70820", "Testikatu 7 70100, door code 1234",
    "Testikatu 1|Other 4 70100", "Testikatu 7, 00100 Helsinki", "Testikatu 7, 70100 Kuopio, ring B53"])
    assert.equal((await resolveDeliveryRoute(input)).status,"address",input);
  assert.equal(api.mock.callCount(),0);
});


test("same building shares one unrounded estimate and never transmits apartment details", async t => {
  clearDeliveryDistanceCacheForTests();
  const api = t.mock.method(globalThis, "fetch", async url => {
    assert.equal(url.hostname, "nominatim.openstreetmap.org");
    assert.equal(url.searchParams.get("q"), address + ", Finland");
    return Response.json([place]);
  });
  const units = [address, address+", B 53", address+", B23", "Testikatu 1 B53, 70820 Kuopio",address+", porras B"];
  for (const route of await Promise.all(units.map(a => resolveDeliveryRoute(a)))) {
    assert.deepEqual(route,{status:"estimated",km:drivingKmFromShop(62.87,27.65)});
  }
  await resolveDeliveryRoute(address);
  assert.equal(api.mock.callCount(),1);
});

test("reject mismatched or ambiguous results and allow retry after timeout", async t => {
  clearDeliveryDistanceCacheForTests();
  let results;
  t.mock.method(globalThis,"fetch",async () => {
    if (!results) throw new DOMException("timeout","TimeoutError");
    return Response.json(results);
  });
  assert.equal((await resolveDeliveryRoute(address)).status,"unavailable");
  for (results of [[], [{...place,address:{...place.address,postcode:"00100"}}],
    [{...place,address:{...place.address,house_number:"1B"}}], [{...place,lat:"bad"}]]) {
    assert.equal((await resolveDeliveryRoute(address)).status,"mismatch");
  }
  results=[{...place,address:{...place.address,postcode:"70100"}}];
  assert.equal((await resolveDeliveryRoute(address)).postcodeConflict,true);
  clearDeliveryDistanceCacheForTests();
  results=[place];
  assert.equal((await resolveDeliveryRoute(address)).status,"estimated");
});
