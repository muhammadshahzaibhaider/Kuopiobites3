import assert from "node:assert/strict";
import { test, before, beforeEach } from "node:test";
import { execFile, execFileSync, spawn } from "node:child_process";
import { promisify } from "node:util";
import { readFileSync, readdirSync } from "node:fs";
import { randomUUID } from "node:crypto";
const url = process.env.TEST_DATABASE_URL;
const enabled = Boolean(url);
const run = promisify(execFile);
const quote = (v) => v === null || v === undefined ? "NULL"
  : typeof v === "number" ? String(v) : typeof v === "boolean" ? String(v)
  : "'" + (typeof v === "object" ? JSON.stringify(v) : String(v)).replaceAll("'", "''") + "'";
const query = (sql) => execFileSync("psql", [url,"-X","-qAt","-v","ON_ERROR_STOP=1","-c",sql], {encoding:"utf8"}).trim();
const queryAsync = async (sql) => (await run("psql",[url,"-X","-qAt","-v","ON_ERROR_STOP=1","-c",sql])).stdout.trim();
const fields = ["p_event_id","p_event_type","p_order_id","p_session_id","p_payment_intent_id","p_amount_total","p_currency","p_payment_status","p_session_status"];
const statement = (input) => "set role service_role; select public.process_stripe_checkout_event(" + fields.map(k=>quote(input[k])).join(",") + ");";
const processEvent = (input) => JSON.parse(query(statement(input)));
const processAsync = async (input) => JSON.parse(await queryAsync(statement(input)));
const user = "11111111-1111-4111-8111-111111111111";
let legacy;
before(() => {
 if (!enabled) return;
 const target = new URL(url);
 assert.ok(["127.0.0.1","localhost"].includes(target.hostname) && target.pathname === "/kuopio_test",
   "Refusing destructive database tests outside the dedicated local CI database");
 assert.equal(process.env.ALLOW_TEST_DATABASE_RESET,"1","Local reset must be explicitly enabled");
 query(readFileSync(new URL("./fixtures/stripe-checkout-schema.sql",import.meta.url),"utf8"));
 // Bootstrap the actual ordered application migrations against platform-owned schema stubs.
 query(readFileSync(new URL("./fixtures/hosted-schema-stubs.sql",import.meta.url),"utf8"));
 for (const file of readdirSync(new URL("../../supabase/migrations/",import.meta.url)).filter(f=>f.endsWith(".sql")).sort())
   query(readFileSync(new URL("../../supabase/migrations/"+file,import.meta.url),"utf8"));
 assert.equal(query("select has_table_privilege('authenticated','public.shop_settings','SELECT')"),"f");
 assert.equal(query("select has_table_privilege('anon','public.shop_settings','SELECT')"),"f");
 assert.equal(query("select has_table_privilege('authenticated','public.promotions','SELECT')"),"f");
 query("insert into auth.users(id,email) values ('11111111-1111-4111-8111-111111111111','fixture@example.invalid'); insert into public.staff_users(id,username,name,role) values ('11111111-1111-4111-8111-111111111111','fixture','fixture','kitchen'); insert into public.orders(id,customer_id,type,subtotal,vat,total,payment_status,contact_name) values ('role-test','11111111-1111-4111-8111-111111111111','pickup',10,0,10,'pending','fixture');");
 assert.throws(()=>query("set role authenticated; set request.jwt.claim.sub='11111111-1111-4111-8111-111111111111'; update public.orders set status='accepted' where id='role-test';"),/permission denied/);
 assert.throws(()=>query("set role service_role; update public.orders set status='accepted' where id='role-test';"),/payment.notPaid/);
 query("update public.orders set payment_status='paid' where id='role-test'");
 query("set role service_role; update public.orders set status='accepted' where id='role-test';");
 query("update public.orders set payment_status='refunded' where id='role-test'");
 assert.throws(()=>query("set role service_role; update public.orders set status='preparing' where id='role-test';"),/payment.notPaid/);
 for (const id of ['11111111-1111-4111-8111-111111111111','22222222-2222-4222-8222-222222222222'])
   assert.throws(()=>query("set role authenticated; set request.jwt.claim.sub='"+id+"'; select extra from public.shop_settings"),/permission denied/);
 assert.throws(()=>query("set role anon; select extra from public.shop_settings"),/permission denied/);
 // Exercise the new RPCs against actual application types, not just the reduced fixture.
 query("insert into public.categories(id,name_fi,name_en) values('fixture-cat','Fixture','Fixture'); insert into public.menu_items(id,category_id,name_fi,price_med) values('fixture-pizza','fixture-cat','Fixture pizza',10);");
 const fullLine={key:'fixture-line',itemId:'fixture-pizza',name:'Fixture pizza',qty:1,unitPrice:10,options:['Extra sauce']};
 assert.equal(query("set role service_role; select public.add_cart_line("+quote(user)+","+quote(fullLine)+"::jsonb)"),'1');
 assert.equal(query("set role service_role; select public.add_cart_line("+quote(user)+","+quote(fullLine)+"::jsonb)"),'2');
 assert.deepEqual(JSON.parse(query("select options from public.cart_items where line_key='fixture-line'")),['Extra sauce']);
 const fullOrder={id:'KB-full-schema',customer_id:user,type:'pickup',subtotal:20,discount:0,delivery_fee:0,vat:0,total:20,payment_status:'pending',contact_name:'Fixture'};
 const fullItems=[{line_key:'fixture-line',menu_item_id:'fixture-pizza',item_name_snapshot:'Fixture pizza',variant_label:'',options:['Extra sauce'],quantity:2,unit_price:10,line_price:20,is_preorder:false}];
 const created=JSON.parse(query("set role service_role; select public.create_checkout_order("+[fullOrder,fullItems,'full-schema-attempt','full-schema-hash',false,null].map(quote).join(',')+")"));
 assert.equal(created.id,fullOrder.id);
 assert.equal(query("select quantity from public.order_items where order_id='KB-full-schema'"),'2');
 assert.equal(query("select jsonb_array_length(checkout_cart_snapshot) from public.orders where id='KB-full-schema'"),'1');
 // Closure is evaluated at insertion, leaving the admitted pending order payable.
 const close = (expected, mode, minutes = null, local = null) => query(
   "set role service_role; select public.set_store_closure(" + [expected,mode,minutes,local].map(quote).join(",") + ")");
 for (const minutes of [30,60,17]) {
   const end = close(null, "duration", minutes);
   assert.equal(query("select round(extract(epoch from (closed_until - now()))/60) from public.shop_settings"), String(minutes));
   assert.throws(() => close(null, "reopen"), /concurrentUpdate/);
   for (const scheduled_for of [null, "2030-07-10T10:00Z"]) {
     const blocked = {...fullOrder,id:"blocked",scheduled_for};
     assert.throws(() => query("set role service_role; select public.create_checkout_order(" +
       [blocked,fullItems,"blocked","hash",false,null].map(quote).join(",") + ")"), /order.temporarilyClosed/);
   }
   assert.equal(query("select count(*) from public.orders where id='blocked'"),"0");
   close(end,"reopen");
 }
 const year = new Date().getUTCFullYear()+2;
 for (const [month,offset] of [["01","10:00"],["07","09:00"]]) {
   const end = close(null,"local",null,year+"-"+month+"-15T12:00");
   assert.equal(new Date(end).toISOString().slice(11,16),offset);
   close(end,"reopen");
 }
 const sunday = (month) => {
   const day = new Date(Date.UTC(year,month,0));
   day.setUTCDate(day.getUTCDate()-day.getUTCDay());
   return day.toISOString().slice(0,10)+"T03:30";
 };
 for (const month of [3,10]) assert.throws(()=>close(null,"local",null,sunday(month)),/invalidClosureTime/);
 query("update public.shop_settings set hours=(select jsonb_object_agg(n::text,jsonb_build_object('open','10:00','close','20:00')) from generate_series(0,6) n)");
 const next = close(null,"next");
 assert.equal(query("select to_char(closed_until at time zone 'Europe/Helsinki','HH24:MI') from public.shop_settings"),"10:00");
 query("update public.orders set payment_status='paid' where id='KB-full-schema'");
 assert.equal(query("select payment_status from public.orders where id='KB-full-schema'"),"paid");
 const kitchenSnapshot = (revision = null) => JSON.parse(query("set role service_role; select public.read_kitchen_order_snapshot(" + quote(revision) + ")"));
 const firstSnapshot = kitchenSnapshot();
 assert.equal(firstSnapshot.orders.length, 1);
 assert.equal(firstSnapshot.orders[0].order_items.length, 1);
 assert.deepEqual(kitchenSnapshot(firstSnapshot.revision), { revision: firstSnapshot.revision, orders: null });
 query("update public.order_items set note='Kitchen note' where order_id='KB-full-schema'");
 const editedSnapshot = kitchenSnapshot(firstSnapshot.revision);
 assert.notEqual(editedSnapshot.revision, firstSnapshot.revision);
 assert.equal(editedSnapshot.orders[0].order_items[0].note, "Kitchen note");
 query("update public.orders set status='cancelled' where id='KB-full-schema'");
 assert.deepEqual(kitchenSnapshot(editedSnapshot.revision).orders, []);
 for (const role of ["anon", "authenticated"]) {
   assert.equal(query("select has_table_privilege(" + quote(role) + ", 'public.staff_users', 'SELECT,INSERT,UPDATE,DELETE')"), "f");
   assert.equal(query("select has_function_privilege(" + quote(role) + ", 'public.read_kitchen_order_snapshot(text)', 'EXECUTE')"), "f");
 }
 close(next,"reopen");
 assert.throws(()=>query("set role authenticated; select public.set_store_closure(null,'reopen')"),/permission denied/);
 query("update public.shop_settings set closed_until=now()-interval '1 second'");
 assert.ok(query("set role service_role; select public.create_checkout_order(" +
   [{...fullOrder,id:"after-expiry"},fullItems,"after-expiry","hash",false,null].map(quote).join(",")+")"));
 // Exercise the dashboard write and full-save conflict guard with actual triggers and grants.
 query("update public.shop_settings set extra=extra || '{\"orderStreaks\":{\"fixture\":{\"count\":3}},\"orderStreakClaims\":[]}'::jsonb where id");
 const originalVersion = query("select updated_at from public.shop_settings where id");
 const shopBefore = JSON.parse(query("select to_jsonb(s) - 'updated_at' from public.shop_settings s where id"));
 query("set role service_role; select public.set_delivery_enabled(false)");
 const shopAfter = JSON.parse(query("select to_jsonb(s) - 'updated_at' from public.shop_settings s where id"));
 assert.deepEqual(shopAfter, {...shopBefore, extra: {...shopBefore.extra, deliveryEnabled:false}});
 assert.throws(()=>query("set role service_role; select public.apply_settings_changes_checked('[]',"+quote(originalVersion)+"::timestamptz)"), /settings.concurrentUpdate/);
 const version = query("select updated_at from public.shop_settings where id");
 query("set role service_role; select public.apply_settings_changes_checked('[]',"+quote(version)+"::timestamptz)");
 for (const role of ["anon","authenticated"]) {
   assert.equal(query("select has_function_privilege("+quote(role)+",'public.set_delivery_enabled(boolean)','EXECUTE')"),"f");
   assert.equal(query("select has_function_privilege("+quote(role)+",'public.apply_settings_changes_checked(jsonb,timestamptz)','EXECUTE')"),"f");
 }
 // Verify the notice migration against the full schema before rebuilding the payment fixture.
 const shopBeforeNotice = query("select to_jsonb(s) from public.shop_settings s where id");
 const noticeVersion = "b5cc9c49-2a3b-437b-bd09-142cf9e98a15";
 assert.equal(query("select count(*) from public.website_notice"), "0");
 const noticeWrite = "insert into public.website_notice(version,configuration) values (" +
   quote(noticeVersion) + "," + quote({ title: "Fixture notice" }) + "::jsonb)";
 query("set role service_role; " + noticeWrite);
 assert.throws(() => query("set role service_role; " + noticeWrite), /duplicate key/);
 for (const role of ["anon", "authenticated"]) {
   for (const privilege of ["SELECT", "INSERT", "UPDATE", "DELETE"]) {
     assert.equal(query(`select has_table_privilege('${role}', 'public.website_notice', '${privilege}')`), "f");
   }
 }
 assert.equal(query("set role service_role; update public.website_notice set configuration='{}' where id and version=gen_random_uuid() returning version"), "");
 assert.equal(query("set role service_role; update public.website_notice set configuration='{}' where id and version=" +
   quote(noticeVersion) + " returning version"), noticeVersion);
 assert.equal(query("select to_jsonb(s) from public.shop_settings s where id"), shopBeforeNotice);
 // Minimal payment-specific fixture tests historical upgrade/backfill and fault injection separately.
 query(readFileSync(new URL("./fixtures/stripe-checkout-schema.sql",import.meta.url),"utf8"));
 const base=readFileSync(new URL("../../supabase/migrations/20261005000000_kuopio_bites_schema.sql",import.meta.url),"utf8");
 query(base.slice(base.indexOf("create or replace function public.create_order"),base.indexOf("-- The backend (secret key")));
 query(readFileSync(new URL("../../supabase/migrations/20261126062645_stripe_checkout_integrity.sql",import.meta.url),"utf8"));
 query(readFileSync(new URL("../../supabase/migrations/20261126071000_bug002_payment_acceptance.sql",import.meta.url),"utf8"));
 query(readFileSync(new URL("../../supabase/migrations/20261126120000_audit_privacy_status.sql",import.meta.url),"utf8"));
 query(readFileSync(new URL("../../supabase/migrations/20261126130000_checkout_reliability.sql",import.meta.url),"utf8"));
 query(readFileSync(new URL("../../supabase/migrations/20261126140000_reward_redemption_threshold.sql",import.meta.url),"utf8"));
 query(readFileSync(new URL("../../supabase/migrations/20261229000000_configurable_streak_minimum.sql",import.meta.url),"utf8"));
 query(readFileSync(new URL("../../supabase/migrations/20261229000100_free_reward_order.sql",import.meta.url),"utf8"));
 query(readFileSync(new URL("../../supabase/migrations/20261229000200_partial_refund_receipts.sql",import.meta.url),"utf8"));
 query(readFileSync(new URL("../../supabase/migrations/20261229000300_restore_cancelled_rewards.sql",import.meta.url),"utf8"));
 query(readFileSync(new URL("../../supabase/migrations/20261229000400_loyalty_stamp_reversals.sql",import.meta.url),"utf8"));
 query(readFileSync(new URL("../../supabase/migrations/20261229000500_local_demo_payment.sql",import.meta.url),"utf8"));
 query("create table public.staff_users(id uuid primary key,active boolean not null default true,role text not null); grant all on public.staff_users to service_role;");
 query(readFileSync(new URL("../../supabase/migrations/20261229000600_loyalty_adjustment_audit.sql",import.meta.url),"utf8"));
 query(readFileSync(new URL("../../supabase/migrations/20261229000800_walkin_ready_guard.sql",import.meta.url),"utf8"));
 query(readFileSync(new URL("../../supabase/migrations/20270101200846_walkin_claim_decision_time.sql",import.meta.url),"utf8"));
 query(readFileSync(new URL("../../supabase/migrations/20261229000900_checked_stamp_adjustment.sql",import.meta.url),"utf8"));
 query(readFileSync(new URL("../../supabase/migrations/20261203000300_accept_and_prepare.sql",import.meta.url),"utf8"));
 query(readFileSync(new URL("../../supabase/migrations/20261204132008_order_feedback.sql",import.meta.url),"utf8"));
 legacy = JSON.parse(query("select jsonb_agg(to_jsonb(o)) from public.orders o"));
});
beforeEach(() => {
 if (!enabled) return;
 query("truncate public.order_refunds,public.reservations,public.stripe_events,public.cart_items,public.order_items,public.orders,public.promotions,public.shop_settings cascade; insert into public.customers(id) values('11111111-1111-4111-8111-111111111111') on conflict do nothing; insert into public.shop_settings(id,extra) values(true,'{\"orderStreak\":{\"enabled\":true,\"target\":7},\"orderStreaks\":{}}');");
});
const dbTest = (name,fn) => test(name,{skip:!enabled},fn);
function order(over={}) {
 const row = {id:"KB-"+randomUUID(),customer_id:user,payment_ref:"cs_"+randomUUID(),...over};
 row.checkout_session_id ??= row.payment_ref?.startsWith("cs_") ? row.payment_ref : null;
 const keys = Object.keys(row);
 query("insert into public.orders("+keys.join(",")+") values("+keys.map(k=>quote(row[k])).join(",")+");");
 query("insert into public.order_items(order_id) values("+quote(row.id)+");");
 return row;
}
const cmd = (o,over={}) => ({p_event_id:"evt_"+randomUUID(),p_event_type:"checkout.session.completed",
 p_order_id:o.id,p_session_id:o.checkout_session_id,p_payment_intent_id:"pi_"+o.id,p_amount_total:1000,
 p_currency:"eur",p_payment_status:"paid",p_session_status:"complete",...over});
const row = (o) => JSON.parse(query("select to_jsonb(o) from public.orders o where id="+quote(o.id)));
const streak = () => JSON.parse(query("select coalesce(extra#>ARRAY['orderStreaks',"+quote(user)+"],'{}') from public.shop_settings where id=true"));
const count = (table) => Number(query("select count(*) from public."+table));
function failReceipt() {
 query("create function public.test_fail_receipt() returns trigger language plpgsql as $$ begin raise exception 'injected after-effects interruption'; end $$; create trigger test_fail_receipt before insert or update on public.stripe_events for each row execute function public.test_fail_receipt();");
}
function resumeReceipt() { query("drop trigger test_fail_receipt on public.stripe_events; drop function public.test_fail_receipt();"); }

dbTest("migration backfills legacy identities without claiming old receipts completed", () => {
 assert.equal(legacy.find(o=>o.id==="legacy-paid").stripe_paid_processed,true);
 assert.equal(legacy.find(o=>o.id==="legacy-pending").checkout_session_id,"cs_legacy");
 assert.equal(query("select has_function_privilege('anon','public.process_stripe_checkout_event(text,text,text,text,text,bigint,text,text,text)','EXECUTE')"),"f");
 assert.equal(query("select has_function_privilege('authenticated','public.process_stripe_checkout_event(text,text,text,text,text,bigint,text,text,text)','EXECUTE')"),"f");
});
dbTest("valid payment atomically saves state, durable session, reward and receipt", async () => {
 const o=order();assert.equal(processEvent(cmd(o)).paidSaved,true);
 const stored=row(o);assert.equal(stored.payment_status,"paid");assert.equal(stored.checkout_session_id,o.checkout_session_id);
 assert.ok(stored.payment_ref.startsWith("pi_"));assert.equal(stored.stripe_paid_processed,true);assert.equal(streak().count,1);
 process.env.SUPABASE_URL="http://127.0.0.1:1";process.env.SUPABASE_SERVICE_ROLE_KEY="local-fixture-only";
 const {toApiOrder}=await import("../src/supabase-orders.ts");
 const mapped=toApiOrder({...stored,order_items:[]});
 assert.equal(mapped.checkoutSessionId,o.checkout_session_id);assert.equal(mapped.paymentId,stored.payment_ref);
 assert.equal(processEvent(cmd(o)).paidSaved,true);assert.equal(streak().count,1);
});
dbTest("the configured minimum controls stamps for successful payments", () => {
 query("update public.shop_settings set extra=jsonb_set(extra,'{orderStreak,minimumPaid}','15'::jsonb) where id=true");
 const below=order({subtotal:14.99,total:14.99});
 processEvent(cmd(below,{p_amount_total:1499}));
 assert.equal(streak().count,undefined);
 const threshold=order({subtotal:15,total:15});
 processEvent(cmd(threshold,{p_amount_total:1500}));
 assert.equal(streak().count,1);
});
dbTest("wrong amount, currency, session and absent binding do not mutate payment", () => {
 const o=order();
 for(const over of [{p_amount_total:999},{p_currency:"usd"},{p_session_id:"cs_wrong"},{p_payment_intent_id:null}]) {
  assert.ok(processEvent(cmd(o,over)).ignored);assert.equal(row(o).payment_status,"pending");
 }
 const unbound=order({payment_ref:null,checkout_session_id:null});
 assert.throws(()=>processEvent(cmd(unbound,{p_session_id:"cs_untrusted"})),/sessionBindingUnavailable/);
 assert.equal(count("stripe_events"),0);
});
dbTest("unpaid completion cannot confirm payment; async paid success can", () => {
 const o=order();
 assert.equal(processEvent(cmd(o,{p_payment_status:"unpaid"})).ignored,"unpaidSession");
 assert.equal(row(o).payment_status,"pending");
 assert.equal(processEvent(cmd(o,{p_event_type:"checkout.session.async_payment_succeeded"})).paidSaved,true);
});
dbTest("refunded row is never marked paid and never runs paid side effects", () => {
 const o=order({payment_status:"refunded",payment_ref:"pi_original",checkout_session_id:"cs_original"});
 const r=processEvent(cmd(o));
 assert.equal(r.ignored,"alreadyFinal");assert.equal(r.paidSaved,undefined);
 assert.equal(row(o).payment_status,"refunded");assert.deepEqual(streak(),{});
});
dbTest("expiry retains order and lines; repeated distinct failures release a promotion once", () => {
 query("insert into public.promotions(id,used_count,usage_limit) values('promo',2,5)");
 const o=order({offer_id:"promo"});const failure={p_event_type:"checkout.session.expired",p_payment_status:"unpaid",p_session_status:"expired"};
 processEvent(cmd(o,failure));processEvent(cmd(o,{...failure,p_event_type:"checkout.session.async_payment_failed"}));
 assert.equal(row(o).status,"cancelled");assert.equal(count("order_items"),1);
 assert.equal(query("select used_count from public.promotions where id='promo'"),"1");
});
dbTest("paid/refunded rows survive failure events and wrong-session expiry cannot cancel", () => {
 for(const pay of ["paid","refunded"]) {
  const o=order({payment_status:pay});
  processEvent(cmd(o,{p_event_type:"checkout.session.expired",p_payment_status:"unpaid",p_session_status:"expired"}));
  assert.equal(row(o).payment_status,pay);assert.equal(row(o).status,"placed");
 }
 const o=order();processEvent(cmd(o,{p_event_type:"checkout.session.expired",p_payment_status:"unpaid",p_session_status:"expired",p_session_id:"cs_wrong"}));
 assert.equal(row(o).status,"placed");
});
dbTest("receipt failure preserves paid status, rolls back cleanup, then retries once", () => {
 const o=order();const e=cmd(o);failReceipt();
 try {assert.equal(processEvent(e).effectsPending,true);assert.equal(row(o).payment_status,"paid");assert.deepEqual(streak(),{});assert.equal(count("stripe_events"),0);assert.match(row(o).stripe_effects_error,/injected/);}
 finally {resumeReceipt();}
 processEvent(e);assert.equal(row(o).payment_status,"paid");assert.equal(streak().count,1);
 assert.equal(processEvent(e).duplicate,true);assert.equal(streak().count,1);
});
dbTest("failure after cancellation cleanup rolls back promotion and reward release", () => {
 query("insert into public.promotions(id,used_count,usage_limit) values('promo',2,5)");
 const o=order({offer_id:"promo"});
 query("update public.shop_settings set extra=jsonb_set(extra,'{orderStreaks}',"+quote({[user]:{count:7,rewardReady:true,pendingRedeemOrderId:o.id}})+"::jsonb)");
 const e=cmd(o,{p_event_type:"checkout.session.expired",p_payment_status:"unpaid",p_session_status:"expired"});
 failReceipt();try {assert.throws(()=>processEvent(e),/injected/);assert.equal(row(o).status,"placed");assert.equal(query("select used_count from public.promotions where id='promo'"),"2");assert.equal(streak().pendingRedeemOrderId,o.id);}
 finally {resumeReceipt();}
 processEvent(e);assert.equal(row(o).status,"cancelled");assert.equal(streak().pendingRedeemOrderId,undefined);
 assert.equal(query("select used_count from public.promotions where id='promo'"),"1");
});
dbTest("legacy receipt without completed transaction does not suppress recovery", () => {
 const o=order();const e=cmd(o);query("insert into public.stripe_events(event_id) values("+quote(e.p_event_id)+")");
 assert.equal(processEvent(e).paidSaved,true);assert.equal(streak().count,1);
 assert.equal(query("select processed_at is not null from public.stripe_events where event_id="+quote(e.p_event_id)),"t");
});
dbTest("only unchanged charged cart rows are removed; new and edited rows survive retries", () => {
 const old="2026-11-25T10:00:00Z",newer="2026-11-25T10:05:00Z",unchanged=randomUUID(),edited=randomUUID(),fresh=randomUUID();
 const o=order({checkout_cart_snapshot:[{id:unchanged,qty:1,updated_at:old},{id:edited,qty:1,updated_at:old}]});
 query("insert into public.cart_items(id,customer_id,line_key,qty,updated_at) values"+
  "("+[unchanged,user,"one",1,old].map(quote).join(",")+"),"+
  "("+[edited,user,"two",2,newer].map(quote).join(",")+"),"+
  "("+[fresh,user,"new",1,newer].map(quote).join(",")+");");
 processEvent(cmd(o));assert.equal(count("cart_items"),2);
 query("insert into public.cart_items(customer_id,line_key,qty) values("+quote(user)+",'later',1)");
 processEvent(cmd(o));assert.equal(count("cart_items"),3);
});
dbTest("concurrent duplicate success and distinct orders cannot double-credit or lose rewards", async () => {
 const same=order(),e=cmd(same);
 await Promise.all(Array.from({length:8},()=>processAsync(e)));assert.equal(streak().count,1);
 const others=Array.from({length:5},()=>order());
 await Promise.all(others.map(o=>processAsync(cmd(o))));assert.equal(streak().count,6);
 for(let i=0;i<20;i++){const o=order();processEvent(cmd(o));processEvent(cmd(o));}
 assert.equal(streak().count,7);assert.equal(streak().rewardReady,true);
 assert.equal(query("select count(*) from public.orders where payment_status='paid'"),"26");
});
dbTest("a concurrent refund wins safely without a false paid result", async () => {
 const o=order();let output="";
 const child=spawn("psql",[url,"-X","-qAt","-v","ON_ERROR_STOP=1"],{stdio:["pipe","pipe","pipe"]});
 const done=new Promise((resolve,reject)=>child.on("close",code=>code===0?resolve():reject(new Error("refund session failed"))));
 const locked=new Promise(resolve=>child.stdout.on("data",buf=>{output+=buf; if(output.includes("REFUND_LOCKED"))resolve();}));
 child.stdin.write("begin; update public.orders set payment_status='refunded' where id="+quote(o.id)+"; select 'REFUND_LOCKED';\n");
 await locked;
 const pending=processAsync(cmd(o));child.stdin.end("commit;\n");await done;
 const r=await pending;assert.equal(r.ignored,"alreadyFinal");assert.equal(r.paidSaved,undefined);assert.deepEqual(streak(),{});
});
dbTest("unbound creation failure cancels atomically but cannot cancel an existing Stripe session", () => {
 const o=order({payment_ref:null,checkout_session_id:null});
 processEvent(cmd(o,{p_event_type:"checkout.creation_failed",p_payment_status:"unpaid",p_session_status:"creation_failed",p_session_id:null}));
 assert.equal(row(o).status,"cancelled");assert.equal(count("order_items"),1);
 const bound=order();const r=processEvent(cmd(bound,{p_event_type:"checkout.creation_failed",p_payment_status:"unpaid"}));
 assert.equal(r.ignored,"alreadyBoundOrFinal");assert.equal(row(bound).status,"placed");
});

dbTest("reward redemption resets once and below-threshold payments do not stamp", () => {
 const o=order({checkout_redeems_reward:true});
 query("update public.shop_settings set extra=jsonb_set(extra,'{orderStreaks}',"+quote({[user]:{count:7,rewardReady:true,pendingRedeemOrderId:o.id}})+"::jsonb)");
 processEvent(cmd(o));processEvent(cmd(o));assert.equal(streak().count,1);assert.equal(streak().rewardReady,false);
 assert.equal(streak().pendingRedeemOrderId,undefined);
 const small=order({subtotal:9,total:9});processEvent(cmd(small,{p_amount_total:900}));assert.equal(streak().count,1);
});
dbTest("cart deletion rolls back with failed receipt and is retried safely", () => {
 const cartId=randomUUID(),time="2026-11-25T10:00:00Z";
 const o=order({checkout_cart_snapshot:[{id:cartId,qty:1,updated_at:time}]});
 query("insert into public.cart_items(id,customer_id,line_key,qty,updated_at) values("+[cartId,user,"charged",1,time].map(quote).join(",")+")");
 failReceipt();try {assert.equal(processEvent(cmd(o)).effectsPending,true);assert.equal(row(o).payment_status,"paid");assert.equal(count("cart_items"),1);}
 finally {resumeReceipt();}
 processEvent(cmd(o));assert.equal(count("cart_items"),0);
});

// BUG-002: use the same application recovery path and SQL transaction as status PATCH.
dbTest("BUG-002 missing webhook recovers canonical paid session and accepts despite cleanup failure", async () => {
 const {changePaidOrderStatus,reconcileOrderPayment}=await import("../src/order-payment.ts");
 const {toApiOrder}=await import("../src/supabase-orders.ts");
 const o=order();
 const get=async()=>toApiOrder({...row(o),order_items:[]});
 const canonical={id:o.checkout_session_id,metadata:{order_id:o.id},amount_total:1000,currency:"eur",payment_status:"paid",status:"complete",payment_intent:"pi_"+o.id};
 query("delete from public.shop_settings");
 const accepted=await changePaidOrderStatus(o.id,"accepted",{
  get,
  reconcile:order=>reconcileOrderPayment(order,{retrieveSession:async()=>canonical,process:async command=>processEvent(command)}),
  update:async(id)=>query("set role service_role; select public.accept_and_prepare("+quote(id)+")")==="t",
 });
 assert.equal(accepted.paymentStatus,"paid");assert.equal(accepted.statusOverride,"preparing");
 assert.equal(row(o).stripe_paid_processed,false);assert.match(row(o).stripe_effects_error,/settingsUnavailable/);
 // Late unpaid expiry cannot cancel or delete this accepted ticket.
 processEvent(cmd(o,{p_event_type:"checkout.session.expired",p_payment_status:"unpaid",p_session_status:"expired"}));
 assert.equal(row(o).status,"preparing");assert.equal(count("order_items"),1);
 query("insert into public.shop_settings(id,extra) values(true,'{}')");
 processEvent(cmd(o));assert.equal(row(o).status,"preparing");assert.equal(row(o).stripe_effects_error,null);
});
dbTest("BUG-002 mismatched amount plus legacy duplicate receipt recovers on corrected retry",()=>{
 const o=order(),e=cmd(o);
 query("insert into public.stripe_events(event_id) values("+quote(e.p_event_id)+")");
 assert.equal(processEvent({...e,p_amount_total:999}).ignored,"invalidPayment");
 assert.equal(row(o).payment_status,"pending");
 assert.equal(processEvent(e).paidSaved,true);assert.equal(row(o).payment_status,"paid");
});
dbTest("BUG-002 reused promotion cap cannot roll back late paid confirmation",()=>{
 query("insert into public.promotions(id,used_count,usage_limit) values('promo',1,1)");
 const o=order({offer_id:"promo",status:"cancelled",stripe_cancel_processed:true});
 const e=cmd(o);
 assert.equal(processEvent(e).effectsPending,true);assert.equal(row(o).payment_status,"paid");assert.equal(row(o).status,"placed");
 query("update public.orders set status='accepted' where id="+quote(o.id));
 processEvent(e);assert.equal(row(o).status,"accepted");
 query("update public.promotions set usage_limit=2 where id='promo'");
 processEvent(e);assert.equal(row(o).stripe_paid_processed,true);assert.equal(streak().count,1);
});

dbTest("BUG-002 completed expiry receipt cannot suppress later canonical payment on same event",()=>{
 const o=order(),e=cmd(o,{p_event_type:"checkout.session.expired",p_payment_status:"unpaid",p_session_status:"expired"});
 processEvent(e);assert.equal(row(o).status,"cancelled");
 assert.equal(processEvent({...e,p_payment_status:"paid",p_session_status:"complete"}).paidSaved,true);
 assert.equal(row(o).payment_status,"paid");assert.equal(row(o).status,"placed");assert.equal(streak().count,1);
 assert.equal(processEvent({...e,p_payment_status:"paid",p_session_status:"complete"}).duplicate,true);
});

const reserveStatement=(id,attempt,over={},itemsOver={})=>{
 const p={id,customer_id:user,type:'pickup',subtotal:10,delivery_fee:0,discount:0,vat:0,total:10,
  payment_status:'pending',contact_name:'Fixture',estimated_ready_at:new Date().toISOString(),...over};
 const items=[{line_key:'line',menu_item_id:'pizza',item_name_snapshot:'Pizza',variant_label:'Med',options:[],quantity:1,unit_price:10,line_price:10,is_preorder:false,...itemsOver}];
 return "set role service_role; select public.create_checkout_order("+[p,items,attempt,over.hash??'complete-request-hash',Boolean(over.redeem),over.capacity??null].map(quote).join(',')+");";
};
dbTest('simultaneous checkout retries reserve exactly one order, kitchen ticket and promotion use',async()=>{
 query("insert into public.promotions(id,used_count,usage_limit) values('promo',0,1)");
 const attempt=randomUUID();
 const results=await Promise.all(Array.from({length:8},(_,i)=>queryAsync(reserveStatement('KB-race-'+i,attempt,{offer_id:'promo'}))));
 const ids=results.map(r=>JSON.parse(r).id);assert.equal(new Set(ids).size,1);
 assert.equal(count('orders'),1);assert.equal(count('order_items'),1);assert.equal(query("select used_count from public.promotions where id='promo'"),'1');
 assert.throws(()=>query(reserveStatement('KB-mismatch',attempt,{hash:'different-pizza'})),/attemptMismatch/);
});
dbTest('reward reservation is atomic, retryable and exclusive across attempts',async()=>{
 query("update public.shop_settings set extra=jsonb_set(extra,'{orderStreaks}',"+quote({[user]:{count:7,rewardReady:true}})+"::jsonb)");
 const a=randomUUID();query(reserveStatement('KB-reward',a,{redeem:true}));
 assert.equal(JSON.parse(query(reserveStatement('KB-ignored',a,{redeem:true}))).id,'KB-reward');
 assert.throws(()=>query(reserveStatement('KB-second',randomUUID(),{redeem:true})),/streak.reserved/);
 assert.equal(streak().pendingRedeemOrderId,'KB-reward');assert.equal(count('orders'),1);
});
dbTest('a zero-total reward creates one paid kitchen order without Stripe',async()=>{
 query("update public.shop_settings set extra=jsonb_set(extra,'{orderStreaks}',"+quote({[user]:{count:7,rewardReady:true}})+"::jsonb)");
 const attempt=randomUUID();
 const sql=reserveStatement('KB-free',attempt,{redeem:true,discount:10,total:0}).replace('public.create_checkout_order','public.create_free_reward_order');
 const results=await Promise.all(Array.from({length:4},()=>queryAsync(sql)));
 assert.equal(new Set(results.map(r=>JSON.parse(r).id)).size,1);
 assert.equal(count('orders'),1);
 assert.equal(query("select payment_status||':'||payment_ref from public.orders where id='KB-free'"),'paid:loyalty');
 assert.equal(streak().count,0);
 assert.equal(streak().rewardReady,false);
});
dbTest('cancelling a paid reward restores it once and preserves later stamps',()=>{
 query("update public.shop_settings set extra=jsonb_set(extra,'{orderStreaks}',"+quote({[user]:{count:7,rewardReady:true}})+"::jsonb)");
 const free=reserveStatement('KB-return',randomUUID(),{redeem:true,discount:10,total:0}).replace('public.create_checkout_order','public.create_free_reward_order');
 query(free);
 const next=order(); processEvent(cmd(next)); assert.equal(streak().count,1);
 assert.equal(query("set role service_role; select public.cancel_paid_order('KB-return','placed')"),'t');
 assert.equal(query("set role service_role; select public.cancel_paid_order('KB-return','placed')"),'f');
 assert.equal(streak().rewardReady,true); assert.equal(streak().carriedCount,1);
 assert.equal(count('loyalty_reward_returns'),1);
 const replacement=reserveStatement('KB-reuse',randomUUID(),{redeem:true,discount:10,total:0}).replace('public.create_checkout_order','public.create_free_reward_order');
 query(replacement);
 assert.equal(streak().count,1); assert.equal(streak().rewardReady,false);
});
dbTest('a restored reward is retained when another reward is already ready',()=>{
 query("update public.shop_settings set extra=jsonb_set(extra,'{orderStreaks}',"+quote({[user]:{count:7,rewardReady:true}})+"::jsonb)");
 const free=id=>reserveStatement(id,randomUUID(),{redeem:true,discount:10,total:0}).replace('public.create_checkout_order','public.create_free_reward_order');
 query(free('KB-old-reward'));
 for(let i=0;i<7;i++) {const paid=order();processEvent(cmd(paid));}
 assert.equal(streak().rewardReady,true);
 assert.equal(query("set role service_role; select public.cancel_paid_order('KB-old-reward','placed')"),'t');
 assert.equal(streak().extraRewards,1);
 query(free('KB-current-reward'));assert.equal(streak().rewardReady,true);
 query(free('KB-restored-reward'));assert.equal(streak().rewardReady,false);assert.equal(streak().count,0);
});
dbTest('simultaneous preorder reservations cannot exceed the configured daily capacity',async()=>{
 const results=await Promise.allSettled([1,2].map(i=>queryAsync(reserveStatement('KB-cap-'+i,randomUUID(),{scheduled_for:'2030-01-06 12:00 Europe/Helsinki',capacity:1},{is_preorder:true}))));
 assert.equal(results.filter(r=>r.status==='fulfilled').length,1);assert.equal(count('orders'),1);
});
dbTest('atomic checkout rollback retains no ticket or promotion use if reward/capacity validation fails',()=>{
 query("insert into public.promotions(id,used_count,usage_limit) values('promo',0,1)");
 assert.throws(()=>query(reserveStatement('KB-fail',randomUUID(),{offer_id:'promo',redeem:true})),/notReady/);
 assert.equal(count('orders'),0);assert.equal(query("select used_count from public.promotions where id='promo'"),'0');
});
dbTest('stale configuration saves preserve paid rewards and private claims',()=>{
 const o=order();processEvent(cmd(o));
 query("update public.shop_settings set extra=extra||'{\"orderStreakClaims\":[{\"id\":\"claim\"}]}'");
 query("update public.shop_settings set extra='{\"deliveryEnabled\":true}'");
 assert.equal(streak().count,1);assert.equal(query("select extra#>>'{orderStreakClaims,0,id}' from public.shop_settings"),'claim');
});
dbTest('private-state compare-and-update rejects a stale writer after payment',()=>{
 const snapshot=query("select extra->'orderStreaks' from public.shop_settings");const o=order();processEvent(cmd(o));
 assert.throws(()=>query("set role service_role; select public.compare_private_settings('orderStreaks',"+quote(snapshot)+"::jsonb,'{}')"),/concurrentUpdate/);
 assert.equal(streak().count,1);
});
dbTest('status compare-and-update resolves conflicting accept/cancel without overwriting a winner',async()=>{
 const o=order({payment_status:'paid'});
 const results=await Promise.all(['accepted','cancelled'].map(status=>queryAsync("set role service_role; update public.orders set status="+quote(status)+" where id="+quote(o.id)+" and payment_status='paid' and status='placed' returning id")));
 assert.equal(results.filter(Boolean).length,1);assert.ok(['accepted','cancelled'].includes(row(o).status));
});
dbTest('terminal statuses cannot reopen and refunded tickets cannot be accepted',()=>{
 const o=order({payment_status:'paid',status:'completed'});
 assert.throws(()=>query("update public.orders set status='accepted' where id="+quote(o.id)),/badTransition/);
 const r=order({payment_status:'refunded'});
 assert.throws(()=>query("update public.orders set status='accepted' where id="+quote(r.id)),/notPaid/);
});
dbTest('atomic cart inserts and increments retain every simultaneous add',async()=>{
 const add=()=>queryAsync("set role service_role; select public.add_cart_line("+quote(user)+","+quote({key:'same-pizza',itemId:'pizza',qty:1,unitPrice:10,options:[]})+"::jsonb)");
 await Promise.all(Array.from({length:12},add));assert.equal(query("select qty from public.cart_items where line_key='same-pizza'"),'12');
 await Promise.all(Array.from({length:5},add));assert.equal(query("select qty from public.cart_items where line_key='same-pizza'"),'17');
});
dbTest('reservation slot contention admits one party and declined slots can be reused',async()=>{
 const reserve=i=>queryAsync("insert into public.reservations(id,date,time,status) values("+quote('R-'+i)+",'2030-01-06','18:00','pending')");
 const result=await Promise.allSettled([reserve(1),reserve(2)]);assert.equal(result.filter(r=>r.status==='fulfilled').length,1);
 query("update public.reservations set status='declined'");await reserve(3);assert.equal(count('reservations'),2);
});
dbTest('refund pending, failure and success converge idempotently without false refund claims',()=>{
 const o=order({payment_status:'paid',payment_ref:'pi_refund'});
 const record=status=>query("set role service_role; select public.record_order_refund("+[o.id,'re_fixture',status,'pi_refund',1000,'eur'].map(quote).join(',')+")");
 for(const status of ['pending','failed']) {record(status);assert.equal(row(o).payment_status,'paid');}
 record('succeeded');record('succeeded');assert.equal(row(o).payment_status,'refunded');assert.equal(row(o).status,'completed');assert.equal(count('order_refunds'),1);
});
dbTest('refund mismatch never mutates order or operation state',()=>{
 const o=order({payment_status:'paid',payment_ref:'pi_refund'});
 assert.throws(()=>query("set role service_role; select public.record_order_refund("+[o.id,'re_wrong','succeeded','pi_wrong',1000,'eur'].map(quote).join(',')+")"),/refundMismatch/);
 assert.equal(row(o).payment_status,'paid');assert.equal(count('order_refunds'),0);
});
dbTest('partial refund events are idempotent and accumulate until fully refunded',()=>{
 const o=order({payment_status:'paid',payment_ref:'pi_partial'});
 const record=(id,amount,status='succeeded')=>query("set role service_role; select public.record_order_refund("+[o.id,id,status,'pi_partial',amount,'eur'].map(quote).join(',')+")");
 record('re_first',400);record('re_first',400);
 assert.equal(row(o).payment_status,'paid');
 assert.equal(count('order_refund_events'),1);
 assert.throws(()=>record('re_first',500),/refundMismatch/);
 assert.throws(()=>record('re_excess',700),/refundMismatch/);
 record('re_second',600);
 assert.equal(row(o).payment_status,'refunded');
 assert.equal(count('order_refund_events'),2);
});
dbTest('partial refund removes its stamp only after the paid balance falls below its original threshold',()=>{
 const o=order({subtotal:15,total:15}); processEvent(cmd(o,{p_amount_total:1500}));
 const record=(id,amount)=>query("set role service_role; select public.record_order_refund("+[o.id,id,'succeeded','pi_'+o.id,amount,'eur'].map(quote).join(',')+")");
 assert.equal(streak().count,1);
 record('re_below',500); assert.equal(streak().count,1);
 record('re_cross',1); record('re_cross',1); assert.equal(streak().count,0);
 assert.equal(query("select reversed from public.loyalty_stamp_credits where order_id="+quote(o.id)),'t');
});
dbTest('refunding an earlier stamp after its reward was used leaves the used reward intact',()=>{
 const orders=Array.from({length:7},()=>order());
 for(const o of orders) processEvent(cmd(o));
 const redeemed=reserveStatement('KB-spent-reward',randomUUID(),{redeem:true,discount:10,total:0}).replace('public.create_checkout_order','public.create_free_reward_order');
 query(redeemed); assert.equal(streak().count,0);
 const o=orders[0]; query("set role service_role; select public.record_order_refund("+[o.id,'re_prior','succeeded','pi_'+o.id,1000,'eur'].map(quote).join(',')+")");
 assert.equal(streak().count,0); assert.equal(streak().rewardReady,false);
});
dbTest('a refunded stamp waits for an already-reserved checkout to expire',()=>{
 const orders=Array.from({length:7},()=>order());
 for(const o of orders) processEvent(cmd(o));
 query(reserveStatement('KB-pending-reward',randomUUID(),{redeem:true}));
 const o=orders[0];
 query("set role service_role; select public.record_order_refund("+[o.id,'re_pending','succeeded','pi_'+o.id,1000,'eur'].map(quote).join(',')+")");
 assert.equal(streak().rewardReady,true); assert.equal(streak().deferredReversals,1);
 const result=processEvent({p_event_id:'evt-abandon',p_event_type:'checkout.creation_failed',p_order_id:'KB-pending-reward',p_session_id:null,p_payment_intent_id:null,p_amount_total:null,p_currency:null,p_payment_status:'unpaid',p_session_status:'creation_failed'});
 assert.equal(result.received,true);assert.equal(streak().count,6);assert.equal(streak().rewardReady,false);
});
dbTest('local demo payment and refund use the same idempotent stamp ledger',()=>{
 query(reserveStatement('KB-demo-ledger',randomUUID()));
 query("set role service_role; select public.finalize_demo_checkout('KB-demo-ledger')");
 query("set role service_role; select public.finalize_demo_checkout('KB-demo-ledger')");
 assert.equal(streak().count,1);assert.equal(count('loyalty_stamp_credits'),1);
 query("set role service_role; select public.refund_demo_order('KB-demo-ledger')");
 query("set role service_role; select public.refund_demo_order('KB-demo-ledger')");
 assert.equal(streak().count,0);
});
dbTest('manual adjustment is atomic, audited and protects the adjusted cycle',()=>{
 const staff='22222222-2222-4222-8222-222222222222';
 query("insert into public.staff_users(id,role) values("+quote(staff)+",'manager') on conflict do nothing");
 const paid=order();processEvent(cmd(paid));assert.equal(streak().count,1);
 const adjust = expected => query("set role service_role; select public.adjust_reviewed_loyalty_stamps("+[user,staff,3,'Corrected a walk-in',expected,7].map(quote).join(',')+")");
 assert.throws(()=>adjust(0),/balanceChanged/);
 assert.equal(count('loyalty_adjustments'),0);
 adjust(1);
 assert.equal(streak().count,3);assert.equal(count('loyalty_adjustments'),1);
 query("set role service_role; select public.record_order_refund("+[paid.id,'re_adjusted','succeeded','pi_'+paid.id,1000,'eur'].map(quote).join(',')+")");
 assert.equal(streak().count,3);
});
dbTest('simultaneous walk-in approvals award only one stamp',async()=>{
 const claim={id:'SC-fixture',userId:user,name:'Fixture',email:'fixture@example.invalid',createdAt:1,status:'pending'};
 query("set role service_role; select public.mutate_walkin_claim("+quote(claim)+",null,'create')");
 await Promise.all(Array.from({length:6},()=>queryAsync("set role service_role; select public.mutate_walkin_claim(null,'SC-fixture','approve')")));
 assert.equal(streak().count,1);assert.equal(query("select extra#>>'{orderStreakClaims,0,status}' from public.shop_settings"),'approved');
 const saved=JSON.parse(query("select extra#>'{orderStreakClaims,0}' from public.shop_settings"));
 assert.ok(saved.decidedAt > 1);
 const retried=JSON.parse(query("set role service_role; select public.mutate_walkin_claim(null,'SC-fixture','approve')"));
 assert.equal(retried.decidedAt,saved.decidedAt);
 assert.equal(streak().count,1);
});
dbTest('walk-in decision timestamp is server-owned, delayed approval is newer and rejected claims do not stamp',()=>{
 const base={userId:user,name:'Fixture',email:'fixture@example.invalid'};
 const create=(id,t)=>JSON.parse(query("set role service_role; select public.mutate_walkin_claim("+quote({...base,id,createdAt:t,decidedAt:9999999999999})+",null,'create')"));
 const decide=(id,action)=>JSON.parse(query("set role service_role; select public.mutate_walkin_claim(null,"+quote(id)+","+quote(action)+")"));
 assert.equal(create('SC-first',1).decidedAt,undefined);
 const rejected=decide('SC-first','reject');assert.ok(rejected.decidedAt>1);assert.equal(streak().count??0,0);
 assert.equal(create('SC-second',2).decidedAt,undefined);
 const approved=decide('SC-second','approve');assert.ok(approved.decidedAt>=rejected.decidedAt);
 assert.equal(streak().count,1);
 assert.equal(decide('SC-second','approve').decidedAt,approved.decidedAt);
 assert.equal(streak().count,1);
});
dbTest('a pending walk-in claim cannot be approved while a reward is ready',()=>{
 const claim={id:'SC-held',userId:user,name:'Fixture',email:'fixture@example.invalid',note:'',createdAt:1};
 query("set role service_role; select public.mutate_walkin_claim("+quote(claim)+",null,'create')");
 query("update public.shop_settings set extra=jsonb_set(extra,'{orderStreaks}',"+quote({[user]:{count:7,rewardReady:true}})+"::jsonb)");
 assert.throws(()=>query("set role service_role; select public.mutate_walkin_claim(null,'SC-held','approve')"),/streak.rewardReady/);
 assert.equal(query("select extra#>>'{orderStreakClaims,0,status}' from public.shop_settings"),'pending');
 query("update public.shop_settings set extra=jsonb_set(extra,'{orderStreaks}',"+quote({[user]:{count:0,rewardReady:false}})+"::jsonb)");
 query("set role service_role; select public.mutate_walkin_claim(null,'SC-held','approve')");
 assert.equal(streak().count,1);
});
dbTest('customer erasure clears contacts, line notes, reward state and private claims',()=>{
 const o=order({contact_email:'fixture@example.invalid',note:'private',address:'private'});
 query("update public.order_items set note='private' where order_id="+quote(o.id));
 query("update public.shop_settings set extra=extra||"+quote({orderStreaks:{[user]:{count:2}},orderStreakClaims:[{id:'SC-private',userId:user,email:'fixture@example.invalid'},{id:'SC-other',userId:'other'}]})+"::jsonb");
 query("set role service_role; select public.erase_customer("+quote(user)+")");
 const saved=row(o);assert.equal(saved.contact_email,null);assert.equal(saved.customer_id,null);assert.equal(saved.note,null);assert.equal(saved.address,null);
 assert.equal(query("select note is null from public.order_items where order_id="+quote(o.id)),'t');
 assert.deepEqual(streak(),{});assert.equal(query("select jsonb_array_length(extra->'orderStreakClaims') from public.shop_settings"),'1');
});

dbTest('settings configuration transaction preserves counters and rolls back on a later error',()=>{
 query("insert into public.promotions(id,used_count,usage_limit) values('promo',1,3)");
 const apply=changes=>query("set role service_role; select public.apply_settings_changes("+quote(changes)+"::jsonb)");
 apply([{table:'promotions',action:'upsert',payload:{id:'promo',active:false}}]);
 assert.equal(query("select used_count from public.promotions where id='promo'"),'1');
 const original=query("select extra from public.shop_settings");
 assert.throws(()=>apply([
  {table:'shop_settings',action:'update',id:true,payload:{extra:{newSetting:true}}},
  {table:'promotions',action:'update',id:'promo',payload:{used_count:0}}
 ]),/settings.persist.promotion/);
 assert.equal(query("select extra from public.shop_settings"),original);
 assert.equal(query("select used_count from public.promotions where id='promo'"),'1');
});


dbTest('a paid reward redemption below ten euros consumes the reward without awarding a stamp',()=>{
 const o=order({subtotal:2,total:2,checkout_redeems_reward:true});
 query("update public.shop_settings set extra=jsonb_set(extra,'{orderStreaks}',"+quote({[user]:{count:7,rewardReady:true,pendingRedeemOrderId:o.id}})+"::jsonb)");
 processEvent(cmd(o,{p_amount_total:200}));processEvent(cmd(o,{p_amount_total:200}));
 assert.equal(streak().count,0);assert.equal(streak().rewardReady,false);assert.equal(streak().pendingRedeemOrderId,undefined);
});
dbTest('configured targets above seven do not unlock rewards prematurely',()=>{
 query("update public.shop_settings set extra="+quote({orderStreak:{enabled:true,target:10},orderStreaks:{[user]:{count:7,rewardReady:false}}})+"::jsonb");
 const o=order();processEvent(cmd(o));assert.equal(streak().count,8);assert.equal(streak().rewardReady,false);
});


dbTest('expiry waits for the shared settings lock before taking promotion locks',async()=>{
 query("insert into public.promotions(id,used_count,usage_limit) values('promo',1,3)");
 const o=order({offer_id:'promo'});
 const child=spawn("psql",[url,"-X","-qAt","-v","ON_ERROR_STOP=1"],{stdio:["pipe","pipe","pipe"]});
 let output='';
 const done=new Promise((resolve,reject)=>child.on('close',code=>code===0?resolve():reject(Error('settings lock session failed'))));
 const locked=new Promise(resolve=>child.stdout.on('data',buf=>{output+=buf;if(output.includes('SETTINGS_LOCKED'))resolve()}));
 child.stdin.write("begin; select id from public.shop_settings where id=true for update; select 'SETTINGS_LOCKED';\n");
 await locked;
 let pending;
 try {
  pending=processAsync(cmd(o,{p_event_type:'checkout.session.expired',p_payment_status:'unpaid',p_session_status:'expired'}));
  let waiting=false;
  for(let i=0;i<100;i++) {
   waiting=query("select count(*) from pg_stat_activity where wait_event_type='Lock' and query like '%process_stripe_checkout_event%' and query like "+quote('%'+o.id+'%'))!=='0';
   if(waiting)break;
   await new Promise(resolve=>setTimeout(resolve,20));
  }
  assert.equal(waiting,true,'callback must be contending on the held settings row');
  // Before the lock-order fix, expiry already held this promotion while waiting,
  // making a settings-then-promotion checkout/config save deadlock against it.
  assert.equal(query("begin; select id from public.promotions where id='promo' for update nowait; rollback;"),'promo');
 } finally {
  child.stdin.end('commit;\n');await done;if(pending)await pending;
 }
 assert.equal(row(o).status,'cancelled');
});

dbTest("atomic acceptance rolls back on the second transition, coalesces retries, and leaves ready manual", async () => {
 const unpaid=order();
 const accept=id=>"set role service_role; select public.accept_and_prepare("+quote(id)+")";
 assert.throws(()=>query(accept(unpaid.id)),/payment.notPaid/);
 assert.throws(()=>query("set role authenticated; select public.accept_and_prepare("+quote(unpaid.id)+")"),/permission denied/);
 const o=order({payment_status:"paid"});
 query("create function public.fail_prepare() returns trigger language plpgsql as $$ begin if new.status='preparing' then raise exception 'injected'; end if; return new; end $$; create trigger fail_prepare before update on public.orders for each row execute function public.fail_prepare()");
 try {
   assert.throws(()=>query(accept(o.id)),/injected/);
   assert.equal(row(o).status,"placed");
 } finally { query("drop trigger fail_prepare on public.orders; drop function public.fail_prepare()"); }
 assert.deepEqual(await Promise.all([queryAsync(accept(o.id)),queryAsync(accept(o.id))]),["t","t"]);
 assert.equal(row(o).status,"preparing");
 query("update public.orders set status='ready' where id="+quote(o.id));
 assert.equal(query(accept(o.id)),"f");
 query("update public.orders set status='completed' where id="+quote(o.id));
 assert.equal(row(o).status,"completed");
 const historical=order({payment_status:"paid",status:"accepted"});
 assert.equal(query(accept(historical.id)),"f");
 assert.equal(row(historical).status,"accepted");
});

dbTest("feedback caps concurrent and repeat prompts per visit and across visits", async () => {
 query("insert into public.customers(id) values(" + quote(user) + ") on conflict do nothing");
 const o = order({ payment_status: "paid", status: "completed" });
 const other = order({ payment_status: "paid", status: "completed" });
 const claim = (session, id = o.id) =>
   "set role service_role; select public.claim_order_feedback_prompt(" + [user, session, id].map(quote).join(",") + ")";
 const first = randomUUID();
 assert.deepEqual((await Promise.all([queryAsync(claim(first)), queryAsync(claim(first))])).sort(), ["", o.id].sort());
 assert.equal(query(claim(first, other.id)), "");
 for (let i = 0; i < 3; i++) assert.equal(query(claim(randomUUID())), o.id);
 assert.equal(query(claim(randomUUID())), "");
 assert.equal(query("select count(*) from public.order_feedback_prompts where order_id=" + quote(o.id)), "4");
 assert.equal(query("set role service_role; select order_id from public.list_eligible_order_feedback(" + quote(user) + ") where order_id=" + quote(o.id)), o.id);
});

dbTest("feedback enforces eligibility, atomic uniqueness, statistics and customer erasure", async () => {
 query("insert into public.customers(id) values(" + quote(user) + ") on conflict do nothing");
 const o = order({ payment_status: "paid", status: "completed" });
 const other = "22222222-2222-4222-8222-222222222222";
 const submit = (id, customer = user, rating = 5, comment = null) =>
   "set role service_role; select public.submit_order_feedback(" + [customer, id, rating, comment].map(quote).join(",") + ")";
 for (const fields of [
   { payment_status: "pending", status: "placed" },
   { payment_status: "paid", status: "ready" },
   { payment_status: "refunded", status: "completed" },
   { payment_status: "paid", status: "completed", payment_ref: "demo:fixture" },
 ]) assert.equal(query(submit(order(fields).id)), "ineligible");
 assert.equal(query(submit(o.id, other)), "ineligible");
 assert.throws(() => query(submit(o.id, user, 6)), /check constraint/);
 assert.throws(() => query(submit(o.id, user, 5, "x".repeat(501))), /check constraint/);
 assert.equal(query("set role service_role; select public.claim_order_feedback_prompt(" + [user, randomUUID(), o.id].map(quote).join(",") + ")"), o.id);
 assert.deepEqual((await Promise.all([queryAsync(submit(o.id, user, 3, "Private note")), queryAsync(submit(o.id, user, 3, "Private note"))])).sort(), ["saved", "submitted"]);
 assert.equal(query("set role service_role; select public.claim_order_feedback_prompt(" + [user, randomUUID(), o.id].map(quote).join(",") + ")"), "");
 assert.equal(query("set role service_role; select order_id from public.list_eligible_order_feedback(" + quote(user) + ") where order_id=" + quote(o.id)), "");
 const inbox = JSON.parse(query("set role service_role; select public.read_order_feedback(0)"));
 assert.equal(inbox.average, 3);
 assert.equal(inbox.total, 1);
 assert.deepEqual(inbox.rows.map(({ order_id, rating, comment, customer_id }) => [order_id, rating, comment, customer_id]), [[o.id, 3, "Private note", undefined]]);
 assert.deepEqual(JSON.parse(query("set role service_role; select public.read_order_feedback(1)")).rows, []);
 query("insert into public.orders(id,customer_id,status,payment_status) select 'KB-stat-'||n," + quote(user) +
   ",'completed','paid' from generate_series(1,25) n; insert into public.order_feedback(order_id,customer_id,rating) select id,customer_id,5 from public.orders where id like 'KB-stat-%'");
 const secondPage = JSON.parse(query("set role service_role; select public.read_order_feedback(1)"));
 assert.equal(secondPage.total, 26);
 assert.equal(secondPage.average, 4.92);
 assert.equal(secondPage.rows.length, 1);
 for (const role of ["anon", "authenticated"]) {
   for (const sql of ["select * from public.order_feedback", "select * from public.order_feedback_prompts",
     "select public.read_order_feedback(0)", submit(o.id).split("; ")[1]]) {
     assert.throws(() => query("set role " + role + "; " + sql), /permission denied/);
   }
 }
 query("set role service_role; select public.erase_customer(" + quote(user) + ")");
 assert.equal(query("select count(*) from public.order_feedback"), "0");
 assert.equal(query("select count(*) from public.order_feedback_prompts"), "0");
 assert.equal(row(o).customer_id, null);
});

dbTest("feedback rollback preserves submissions and visit limits across a roll-forward", () => {
 const filename = "20261204132008_order_feedback.sql";
 const runSql = (directory) => query(readFileSync(new URL("../../supabase/" + directory + "/" + filename, import.meta.url), "utf8"));
 query("insert into public.customers(id) values(" + quote(user) + ") on conflict do nothing");
 const o = order({ payment_status: "paid", status: "completed" });
 const claim = "set role service_role; select public.claim_order_feedback_prompt(" + [user, randomUUID(), o.id].map(quote).join(",") + ")";
 assert.equal(query(claim), o.id);
 assert.equal(query("set role service_role; select public.submit_order_feedback(" + [user, o.id, 4, "Keep"].map(quote).join(",") + ")"), "saved");
 runSql("rollback");
 assert.equal(query("select count(*) from public.order_feedback"), "1");
 assert.equal(query("select count(*) from public.order_feedback_prompts"), "1");
 assert.equal(row(o).status, "completed");
 assert.equal(row(o).payment_status, "paid");
 assert.equal(query("select has_table_privilege('service_role','public.order_feedback','SELECT')"), "f");
 runSql("migrations");
 assert.equal(query("select count(*) from public.order_feedback"), "1");
 assert.equal(query(claim), "");
});

dbTest('reward checkout rechecks the current cap under the settings lock',()=>{
 query(readFileSync(new URL("../../supabase/migrations/20261229000700_reward_checkout_recheck.sql",import.meta.url),"utf8"));
 query("update public.shop_settings set extra=jsonb_set(jsonb_set(extra,'{orderStreak,rewardLimit}','5'::jsonb),'{orderStreaks}',"+quote({[user]:{count:7,rewardReady:true}})+"::jsonb)");
 const attempt=randomUUID();
 const checkout=reserveStatement('KB-cap-changed',attempt,{redeem:true,discount:10,total:0});
 assert.throws(()=>query(checkout),/payment.priceChanged/);
 assert.equal(count('orders'),0); assert.equal(streak().rewardReady,true);
 query("update public.shop_settings set extra=jsonb_set(extra,'{orderStreak,rewardLimit}','10'::jsonb)");
 assert.equal(JSON.parse(query(checkout)).id,'KB-cap-changed');
});
