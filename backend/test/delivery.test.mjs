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
const origin = "Jalkasenkatu 7, 70820 Kuopio, Finland";
const address = "Testikatu 1, 70820 Kuopio";
const bands = [[0, 6, 0], [6.1, 8, 5], [8.1, 10, 6], [10.1, 13, 7], [13.1, 15, 8], [15.1, 18, 9], [18.1, 20, 10]];
const zones = {
  radiusKm: 6, deliveryFee: 0,
  deliveryRules: bands.map(([minDistanceKm, maxDistanceKm, fee]) =>
    ({ active: true, minDistanceKm, maxDistanceKm, fee })),
};
function matrix(value) {
  return { status: "OK", origin_addresses: [origin], destination_addresses: [address + ", Finland"],
    rows: [{ elements: [{ status: "OK", distance: { value } }] }] };
}
function provider(t, reply) {
  const original = process.env.DELIVERY_DISTANCE_API_KEY;
  process.env.DELIVERY_DISTANCE_API_KEY = "fixture";
  t.after(() => {
    if (original === undefined) delete process.env.DELIVERY_DISTANCE_API_KEY;
    else process.env.DELIVERY_DISTANCE_API_KEY = original;
  });
  return t.mock.method(globalThis, "fetch", reply);
}

test("driving only, one in-flight request, precise metres and a fresh lookup on retry", async t => {
  const api = provider(t, async () => Response.json(matrix(8800)));
  assert.deepEqual(await Promise.all([resolveDeliveryDistanceKm(address), resolveDeliveryDistanceKm(address)]), [8.8, 8.8]);
  assert.equal(api.mock.callCount(), 1);
  const [url, options] = api.mock.calls[0].arguments;
  assert.equal(url.origin + url.pathname, "https://maps.googleapis.com/maps/api/distancematrix/json");
  assert.equal(url.searchParams.get("mode"), "driving");
  assert.equal(url.searchParams.get("origins"), "Jalkasenkatu 7, 70820 Kuopio, Finland");
  assert.equal(url.searchParams.get("destinations"), address + ", Finland");
  assert.equal(options.redirect, "error");
  assert.equal(deliveryFeeFor(zones, await resolveDeliveryDistanceKm(address), 1), 6);
  assert.equal(api.mock.callCount(), 2);
});

test("exact coverage and charges immediately around each configured boundary", async t => {
  let meters;
  provider(t, async () => Response.json(matrix(meters)));
  for (const [i, [, end, fee]] of bands.entries()) {
    for (const offset of [-1, 0, 1, 49, 50, 99, 100]) {
      meters = end * 1000 + offset;
      const km = await resolveDeliveryDistanceKm(address);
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
  delete process.env.DELIVERY_DISTANCE_API_KEY;
  assert.equal(await resolveDeliveryDistanceKm(address), undefined);
  assert.equal(api.mock.callCount(), 0);
});

test("timeouts, unusable Google responses and errors fail closed and can retry immediately", async t => {
  const failures = [
    () => { throw new DOMException("timeout", "TimeoutError"); },
    () => new Response("", {status:503}), () => new Response("invalid json"),
    ...[{ ...matrix(0), status:"REQUEST_DENIED" }, { ...matrix(0), rows:[] },
      { ...matrix(0), destination_addresses:[""] }, { ...matrix(0), rows:[{elements:[{status:"ZERO_RESULTS"}]}] },
      ...[null, undefined, -1, "6000", 6000.1].map(matrix)].map(json => () => Response.json(json)),
  ];
  const api = provider(t, async () => failures.shift()?.() ?? Response.json(matrix(6001)));
  const n = failures.length;
  for (let i = 0; i < n; i++) assert.equal(await resolveDeliveryDistanceKm(address), undefined);
  assert.equal(await resolveDeliveryDistanceKm(address), 6.001);
  assert.equal(api.mock.callCount(), n + 1);
});

test("retain house letters, Finnish characters and ranges and remove apartment details", () => {
  for (const address of ["Mäki-katu 7B B53, 70100 Kuopio", "Mäki-katu 7B B 23\n70 100 Kuopio",
    "Mäki-katu 7B, as. 53, FI-70100 Kuopio, Suomi", "Mäki-katu 7B, 701 00 Kuopio, B23",
    "Mäki-katu 7B, 70100, apartment 53", "Mäki-katu 7B 23 70100", "Mäki-katu 7B, 70100 Kuopio, porras B"])
    assert.equal(deliveryBuilding(address), "Mäki-katu 7B, 70100 Kuopio, Finland", address);
  assert.equal(deliveryBuilding("Testi Tie 7–9 A 11, 70100"), "Testi Tie 7-9, 70100 Kuopio, Finland");
});

test("invalid or conflicting units, notes and foreign postcodes never reach Google", async t => {
  const api = provider(t, () => { throw Error("unexpected"); });
  for (const input of ["Testikatu 7 B53, 70100 Kuopio, A12", "Testikatu 7 B, 70100",
    "Testikatu 7, 70100 Helsinki", "70100 Kuopio", "Testikatu 7 70100 70820", "Testikatu 7 70100, door code 1234",
    "Testikatu 1|Other 4 70100", "Testikatu 7, 00100 Helsinki", "Testikatu 7, 70100 Kuopio, ring B53"])
    assert.equal((await resolveDeliveryRoute(input)).status,"address",input);
  assert.equal(api.mock.callCount(),0);
});

test("concurrent units share one building-only drive, partial and wrong endpoints fail", async t => {
  let result = matrix(8800);
  const api = provider(t, async () => Response.json(result));
  const inputs = ["Testikatu 1 B53, 70820", "Testikatu 1, 70820 Kuopio, A 23"];
  assert.deepEqual((await Promise.all(inputs.map(resolveDeliveryRoute))).map(r=>r.km),[8.8,8.8]);
  assert.equal(api.mock.callCount(),1);
  assert.equal(api.mock.calls[0].arguments[0].searchParams.get("destinations"), address + ", Finland");
  for (const label of ["Testikatu, 70820 Kuopio, Finland","Testikatu 11, 70820 Kuopio, Finland",
    "Testikatu 1, 70100 Kuopio, Finland","70820 Kuopio, Finland","Testikatu 1B, 70820 Kuopio, Finland"]) {
    result.destination_addresses = [label];
    assert.deepEqual(await resolveDeliveryRoute(address), {status:"mismatch"});
  }
  result = matrix(4600);
  result.origin_addresses = ["Kuopio, Finland"];
  assert.deepEqual(await resolveDeliveryRoute(address), {status:"unavailable"});
});
