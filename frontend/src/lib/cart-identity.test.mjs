import test from "node:test";
import assert from "node:assert/strict";
import { cartKey } from "./cart-identity.ts";
import { cartKey as serverKey } from "../../../backend/src/lib/cart-identity.ts";
import { quotedLine, sanitizeCartLines, orderLineDetails } from "./cart-lines.ts";

const pizza = {sizeLabel:"Med", included:["salami","kana"], extras:[{label:"sipuli",count:2},{label:"BBQ",count:1}]};
const line = {itemId:"p", name:"Pizza", variantLabel:"Med", qty:1, unitPrice:10,
  options:["dip","cola"], note:"Öljyä 🌶️", pizza, preorder:{date:"2027-01-03",time:"12:00"}};

test("both builds agree, no raw note, order-independent selections and stable identity", async () => {
  const key = await cartKey(line);
  assert.match(key,/^v2-[0-9a-f]{64}$/);
  assert.equal(key,await serverKey({...line, qty:99, name:"Translated", unitPrice:1,
    options:[...line.options].reverse(),pizza:{...pizza,included:[...pizza.included].reverse(),extras:[...pizza.extras].reverse()}}));
});
test("every meaningful choice survives, including duplicate counts and long common prefixes", async () => {
  const changes = [{},{itemId:"q"},{variantLabel:"Large"},{note:""},{note:"Öljyä 🌶️!"},
    {pizza:{...pizza,builder:true}},{pizza:{...pizza,included:["salami"]}},
    {preorder:{...line.preorder,time:"12:30"}},{preorder:{...line.preorder,date:"2027-01-10"}},
    {options:["dip","water"]},{options:["dip","cola","cola"]},{options:["BBQ","cola"]},
    ...[1,2,3].map(count=>({pizza:{...pizza,extras:[{label:"sipuli",count}]}})),
    ...["x","y"].map(s=>({options:["a".repeat(96),s]}))];
  const keys = await Promise.all(changes.map(async delta=>{
    const candidate={...line,...delta}, key=await cartKey(candidate);
    assert.equal(key,await serverKey(candidate));
    return key;
  }));
  assert.equal(new Set(keys).size,keys.length);
});
test("legacy saved keys, preorder, kitchen instructions and extras survive reload", () => {
  const [saved] = sanitizeCartLines([{...line,key:"old|Med|[]",qty:120}]);
  assert.equal(saved.key,"old|Med|[]");
  assert.equal(saved.qty,99);
  assert.deepEqual(saved.preorder,line.preorder);
  assert.deepEqual(saved.pizza,pizza);
  assert.ok(orderLineDetails(saved).includes("Extra 2× sipuli"));
  assert.ok(orderLineDetails(saved).includes("Note: "+line.note));
});
test("quotes require a unique exact key even for identical products and variants", () => {
  const a={...line,key:"first"}, b={...line,key:"second",unitPrice:12};
  assert.equal(quotedLine(b,[a,b]).unitPrice,12);
  assert.equal(quotedLine(b,[a]),undefined);
  assert.equal(quotedLine(b,[b,b]),undefined);
  assert.equal(quotedLine(b,[{...b,itemId:"different"}]),undefined);
});
