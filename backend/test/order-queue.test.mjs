import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require=createRequire(import.meta.url);
process.env.SUPABASE_URL='http://127.0.0.1:1';process.env.SUPABASE_SERVICE_ROLE_KEY='fixture-only';
const source=require.resolve('../src/supabase.ts'),real=require(source);
const ticket=(id,status='placed')=>({id,type:'pickup',status,created_at:'2026-11-26T00:00:00Z',contact_name:'Fixture',payment_status:'paid',payment_ref:'pi_fixture',subtotal:10,delivery_fee:0,total:10,vat:0,order_items:[]});
const active=Array.from({length:501},(_,i)=>ticket('KB-'+String(i).padStart(4,'0')));
let pages=0;
require.cache[source]={id:source,filename:source,loaded:true,exports:{...real,db:{from:()=>{
 let onlyActive=false,cursor='',paymentFilter=false;const q={select:()=>q,order:()=>q,limit:()=>q,in:(field,values)=>{
   if(field==="status") onlyActive=true;
   if(field==="payment_status"){assert.deepEqual(values,["paid","refunded"]);paymentFilter=true;}
   return q;
 },eq:(field,value)=>{assert.equal(field,"payment_status");assert.equal(value,"paid");paymentFilter=true;return q},
 or:(filter)=>{assert.match(filter,/payment_ref.not.like.demo/);return q},gt:(_,id)=>{cursor=id;return q},then:resolve=>{
  assert.equal(paymentFilter,true);
  if(onlyActive)pages++;
  return Promise.resolve(resolve({data:onlyActive?active.filter(o=>o.id>cursor).slice(0,500):[ticket('KB-recent-history','completed')],error:null}));
 }};return q;
}}}};
const {listOrders, listActiveOrders, helsinkiOrderRange}=require('../src/supabase-orders.ts');
test('active kitchen orders remain visible beyond history limits and the first database page',async()=>{
 const orders=await listOrders(300,true);assert.equal(orders.length,502);assert.equal(pages,2);assert.ok(orders.find(o=>o.id==='KB-0500'));
});

test('live queue reads only active pages and never queries recent history', async () => {
  const before = pages;
  const orders = await listActiveOrders();
  assert.equal(pages - before, 2);
  assert.equal(orders.length, 501);
  assert.ok(orders.every(order => order.id !== 'KB-recent-history'));
});

test('Helsinki date filters cover 23 and 25 hour clock-change days', () => {
  assert.deepEqual(helsinkiOrderRange(1, Date.parse('2026-03-29T10:00:00Z')), {
    date: '2026-03-29', start: '2026-03-28T22:00:00.000Z', end: '2026-03-29T21:00:00.000Z',
  });
  assert.deepEqual(helsinkiOrderRange(1, Date.parse('2026-10-25T10:00:00Z')), {
    date: '2026-10-25', start: '2026-10-24T21:00:00.000Z', end: '2026-10-25T22:00:00.000Z',
  });
});
