import {test} from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {gunzipSync} from "node:zlib";
import {createHash} from "node:crypto";
import {resolveDeliveryDistanceKm as route, deliveryDistanceSource, deliveryFeeFor, deliveryCoverageKm} from "../src/delivery.ts";
const root=new URL("../data/",import.meta.url);
const rules=JSON.parse(readFileSync(new URL("../recovery/rules.json",import.meta.url)));
const settings={radiusKm:6,deliveryFee:0,deliveryRules:rules};
test("public offline route snapshot matches address hash and published extract, all coordinates accounted for",()=>{
 const bytes=readFileSync(new URL("kuopio-public-addresses.json.gz",root));
 const roads=readFileSync(new URL("kuopio-road-distances.json.gz.b64",root),"utf8");
 const publicRoads=readFileSync(new URL("../../frontend/public/kuopio-road-distances.json.gz.b64",import.meta.url),"utf8");
 assert.equal(roads,publicRoads);
 const doc=JSON.parse(gunzipSync(Buffer.from(roads.trim(),"base64")).toString());
 assert.equal(doc.addressSnapshotSha256,createHash("sha256").update(bytes).digest("hex"));
 assert.equal(doc.license,"ODbL-1.0");
 const addr=JSON.parse(gunzipSync(bytes)).addresses;
 const expected=new Set(Object.values(addr).flat().map(p=>p.map(x=>x.toFixed(6)).join(",")));
 assert.equal(Object.keys(doc.distanceMetres).length,expected.size);
 assert.equal(expected.size,24609);
 assert.equal(Object.values(doc.distanceMetres).filter(x=>x===null).length,2032);
 for(const k of expected) assert.ok(doc.distanceMetres[k]===null||Number.isSafeInteger(doc.distanceMetres[k])&&doc.distanceMetres[k]>=0);
});
test("default mode uses real precomputed road distance on 26 public buildings, with no runtime calls",async t=>{
 const keys=["DELIVERY_OSRM_URL","DELIVERY_DISTANCE_API_KEY","DELIVERY_ROAD_SNAPSHOT","DELIVERY_ESTIMATE_FALLBACK"];
 const saved=Object.fromEntries(keys.map(k=>[k,process.env[k]]));
 for(const k of keys)delete process.env[k];
 t.after(()=>{for(const k of keys){if(saved[k]===undefined)delete process.env[k];else process.env[k]=saved[k]}});
 t.mock.method(globalThis,"fetch",async()=>{throw Error("No outbound route service allowed")});
 const fixtures=[
 ["Nurmitie 11, 70700 Kuopio",8.384,6],["Pyörönkaari 9, 70820 Kuopio",.635,0],
 ["Savilahdentie 10, 70700 Kuopio",7.198,5],["Museokatu 1, 70100 Kuopio",10.521,7],
 ["Matkuksentie 60, 70800 Kuopio",5.975,0],["Kauppakatu 45, 70110 Kuopio",10.298,7],
 ["Päivärannantie 18, 70420 Kuopio",13.909,8],["Kolmisopentie 1, 70780 Kuopio",3.927,0],
 ["Maaherrankatu 12, 70100 Kuopio",10.323,7],["Satamakatu 1, 70100 Kuopio",9.754,6],
 ["Puijonlaaksontie 14, 70200 Kuopio",10.299,7],["Tulliportinkatu 31, 70110 Kuopio",9.797,6],
 ["Särkiniementie 1, 70700 Kuopio",7.149,5],["Rauhalahdentie 17, 70780 Kuopio",2.811,0],
 ["Leväsentie 13, 70780 Kuopio",4.127,0],["Niiralankatu 1, 70600 Kuopio",9.78,6],
 ["Haapaniemenkatu 10, 70100 Kuopio",9.116,6],["Suokatu 42, 70110 Kuopio",9.438,6],
 ["Kellolahdentie 15, 70460 Kuopio",11.987,7],["Saaristokatu 12, 70620 Kuopio",8.596,6],
 ["Lehtoniementie 130, 70840 Kuopio",5.626,0],["Pitkälahdentie 11, 70800 Kuopio",1.711,0],
 ["Neulamäentie 24, 70150 Kuopio",8.901,6],["Puistokatu 12, 70110 Kuopio",9.609,6],
 ["Sorsasalontie 5, 70420 Kuopio",17.284,9],["Kettulanlahdentie 1, 70400 Kuopio",12.837,7]
 ];
 for(const [address,km,fee] of fixtures){const d=await route(address);assert.equal(d,km,address);assert.equal(deliveryFeeFor(settings,d,0),fee,address)}
 assert.equal(deliveryDistanceSource(),"osrm-snapshot");
 assert.equal(await route("Nurmitie 11 A 12, 70700 Kuopio"),8.384);
 assert.equal(await route("nurmitie 11, 70 700 Kuopio"),8.384);
 assert.equal(await route("Testikatu 9999, 70100 Kuopio"),undefined);
 assert.equal(await route("Nurmitie 11, 70100 Kuopio"),undefined);
 assert.equal(await route("Jänneniementie 734, 70940 Kuopio"),34.138);
 assert.ok((await route("Jänneniementie 734, 70940 Kuopio"))>deliveryCoverageKm(settings));
 // Known public island address without a verified car route must not get a guessed free/paid delivery.
 assert.equal(await route("Etelä-Kallaveden Hietasalo 102, 70100 Kuopio"),undefined);
});

test("legacy punctuation and compact stair/unit forms resolve the exact public building", async t=>{
 const keys=["DELIVERY_OSRM_URL","DELIVERY_DISTANCE_API_KEY","DELIVERY_ROAD_SNAPSHOT","DELIVERY_ESTIMATE_FALLBACK"];
 const saved=Object.fromEntries(keys.map(k=>[k,process.env[k]]));
 for(const k of keys)delete process.env[k];
 t.after(()=>{for(const k of keys){if(saved[k]===undefined)delete process.env[k];else process.env[k]=saved[k]}});
 t.mock.method(globalThis,"fetch",async()=>{throw Error("No outbound geocoder allowed")});
 const canonical="Nurmitie 11, 70700 Kuopio";
 for(const legacy of ["Nurmitie 11A21 70700", "Nurmitie 11, A 21. 70700. Kuopio", "Nurmitie 11, 70700, Kuopio", "Nurmitie, 11 A 21, 70700", "Nurmitie 11A 21\n70700", "Nurmitie 11a 21 70700", "Nurmitie 11 A21, 70 700, Kuopio"]){
  const km=await route(legacy);
  assert.equal(km,await route(canonical),legacy);
  assert.equal(deliveryFeeFor(settings,km,0),6,legacy);
 }
 for(const invalid of ["Nurmitie 9999A21 70700","Nurmitie 11A21 70100","Nurmitie 11A21 70700 Helsinki","Nurmitie 11A21 80100","Nurmitie 11 21 70700","Nurmitie 11A21 70700 70100","70700 Kuopio","Nurmitie 11A21","Ahkiotie 2A12, 70200, Kuopio"]){
  assert.equal(await route(invalid),undefined,invalid);
 }
});

test("public suggestion list only includes locally routable registered building labels",async()=>{
 const {listPublicDeliveryAddresses}=await import("../src/delivery.ts");
 const list=listPublicDeliveryAddresses();
 assert.equal(list.length,12253);
 assert.equal(new Set(list).size,list.length);
 assert.ok(list.includes("Nurmitie 11, 70700 Kuopio"));
 assert.ok(!list.includes("Etelä-kallaveden hietasalo 102, 70100 Kuopio"));
 assert.ok(list.every(label=>/70\d{3} Kuopio$/.test(label)));
 for(const label of list)assert.ok(Number.isFinite(await route(label)));
 assert.strictEqual(listPublicDeliveryAddresses(),list);
});
