import assert from "node:assert/strict";
import {test} from "node:test";
import {searchDeliveryAddresses,composeDeliveryAddress} from "./delivery-address-search.ts";
const buildings=["Nurmitie 1, 70700 Kuopio","Nurmitie 11, 70700 Kuopio","Nurmitie 12, 70700 Kuopio","Pyörönkaari 9, 70820 Kuopio","Museokatu 1, 70100 Kuopio"];
test("address suggestions match partial street, postal code, spelling without accents and exact building first",()=>{
 assert.equal(searchDeliveryAddresses(buildings,"nurm")[0],buildings[0]);
 assert.equal(searchDeliveryAddresses(buildings,"Nurmitie 11")[0],buildings[1]);
 assert.deepEqual(searchDeliveryAddresses(buildings,"pyoron"),[buildings[3]]);
 assert.deepEqual(searchDeliveryAddresses(buildings,"70820"),[buildings[3]]);
 assert.deepEqual(searchDeliveryAddresses(buildings,"Nurmitie 11 70100"),[]);
 assert.deepEqual(searchDeliveryAddresses(buildings,"x"),[]);
 assert.equal(searchDeliveryAddresses(buildings,"nur",2).length,2);
});
test("apartment preserves exact building and postcode",()=>{
 const b=buildings[1];
 assert.equal(composeDeliveryAddress(b,""),b);
 assert.equal(composeDeliveryAddress(b,"A 12"),"Nurmitie 11 A 12, 70700 Kuopio");
 assert.equal(composeDeliveryAddress(b,"12"),"Nurmitie 11 as. 12, 70700 Kuopio");
 assert.equal(composeDeliveryAddress(b,"A"),undefined);
 assert.equal(composeDeliveryAddress(b,"Other street 12"),undefined);
});
