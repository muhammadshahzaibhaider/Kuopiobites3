import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
Object.assign(process.env,{NODE_ENV:"test",SUPABASE_URL:"http://127.0.0.1:1",SUPABASE_SERVICE_ROLE_KEY:"fixture-only"});
const {db} = require("../src/supabase.ts");
const {addCartLine, listCart, mergeCartLines} = require("../src/supabase-cart.ts");
const {cartKey} = require("../src/lib/cart-identity.ts");

// Model the existing RPC: same owner + key increments only the first saved row.
test("old and new clients, forged keys, merge and ownership use the same identity rules", async t => {
  const rows=[];
  const line={itemId:"pizza",name:"Test",variantLabel:"Med",options:[],qty:1,unitPrice:9,
    pizza:{sizeLabel:"Med",included:[],extras:[{label:"sipuli",count:1}]}};
  const legacy="pizza|Med|[]";
  t.mock.method(db,"from",table=>{
    let found=rows;
    const q={select:()=>q,order:()=>q,limit:()=>({data:found}),eq:(field,value)=>{
      found=found.filter(row=>row[field]===value);return q;
    },maybeSingle:()=>({data:table==="menu_items"?{id:"pizza",price_med:9,price_perhe:null}:found[0]})};
    return q;
  });
  t.mock.method(db,"rpc",async (name,{p_customer,p_line:l})=>{
    assert.equal(name,"add_cart_line");
    const prev=rows.find(row=>row.line_key===l.key && row.customer_id===p_customer);
    if(prev) prev.qty=Math.min(99,prev.qty+l.qty);
    else rows.push({customer_id:p_customer,line_key:l.key,qty:l.qty,item_id:l.itemId,
      variant_label:l.variantLabel,options:l.options,pizza:l.pizza,note:l.note});
    return {data:prev?.qty??l.qty};
  });
  await db.rpc("add_cart_line",{p_customer:"A",p_line:{...line,key:legacy}});
  await addCartLine("A",{...line,key:legacy});
  const custom={...line,note:"extra crisp",key:legacy};
  await addCartLine("A",custom);
  await addCartLine("A",{...custom,key:await cartKey(line)});
  await addCartLine("B",custom);
  const cart=await listCart("A");
  assert.deepEqual(cart.map(l=>[l.key,l.qty]),[[legacy,2],[await cartKey(custom),2]]);
  assert.equal((await listCart("B")).length,1);
  assert.equal((await listCart("B"))[0].qty,1);
  const imported=await mergeCartLines("fixture","A",[{...line,note:"one"},{...line,note:"two"}]);
  assert.equal(imported.length,4);
  assert.deepEqual(imported.slice(2).map(l=>l.note),["one","two"]);
});

test("failed reads are not empty carts",async t=>{
  const q={select:()=>q,eq:()=>q,order:()=>q,limit:()=>({error:{message:"read unavailable"}})};
  t.mock.method(db,"from",()=>q);
  await assert.rejects(listCart("A"),/read unavailable/);
});
