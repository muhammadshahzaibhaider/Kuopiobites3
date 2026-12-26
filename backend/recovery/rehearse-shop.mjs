// Dedicated local fixture only. No provider, webhook, hosted DB or customer input.
import {readFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import assert from 'node:assert/strict';
const read=file=>readFileSync(new URL(file,import.meta.url),'utf8');
const repair=read('restore-shop.sql');
const json=file=>JSON.stringify(JSON.parse(read(file))).replaceAll("'","''");
const fixture=`
BEGIN;
SET LOCAL statement_timeout='8s';
SET LOCAL lock_timeout='2s';
SET LOCAL plpgsql.check_asserts=on;
DO $$ BEGIN
 IF current_database()<>'kuopio_test' OR inet_server_addr() IS DISTINCT FROM '127.0.0.1'::inet
 OR EXISTS(SELECT FROM auth.users) OR EXISTS(SELECT FROM public.orders)
 OR EXISTS(SELECT FROM public.menu_items) THEN RAISE EXCEPTION 'Expected empty isolated fixture'; END IF;
END $$;
SET LOCAL kb.rules='${json('rules.json')}';
SET LOCAL kb.mods='${json('mods.json')}';
DELETE FROM public.shop_settings WHERE id;
INSERT INTO public.shop_settings(id,extra,hours,radius_km,delivery_fee,min_order)
 VALUES(true,'{"deliveryEnabled":true,"keep":"unchanged"}','{}',6,0,0);
INSERT INTO public.categories(id,name_fi,name_en) VALUES('pizza1','Pizza','Pizza');
INSERT INTO public.menu_items(id,category_id,name_fi,price_med,price_perhe,mods)
 VALUES('pizza1-12','pizza1','Margareta (tupla juusto)',10.50,20,'[]');
`;
const run=sql=>execFileSync('psql',['-XqAt','-v','ON_ERROR_STOP=1','-h','127.0.0.1','-p','56273','-U','postgres','-d','kuopio_test'],
 {input:fixture+sql+'\nROLLBACK;',encoding:'utf8',stdio:['pipe','pipe','pipe'],env:{PATH:process.env.PATH,PGCONNECT_TIMEOUT:'3'}});
for(const conflict of [
 "UPDATE public.menu_items SET mods='[{}]';",
 "UPDATE public.shop_settings SET extra=extra||'{\"deliveryRules\":[]}';"
])assert.throws(()=>run(conflict+repair),/Existing menu or coverage/);
run(`UPDATE public.shop_settings SET extra=extra||'{"orderStreaks":{"fixture":{"count":4}},"orderStreakClaims":[{"id":"fixture"}]}';
${repair}
DO $$ BEGIN
 ASSERT (SELECT extra#>>'{orderStreaks,fixture,count}'='4' AND extra#>>'{orderStreakClaims,0,id}'='fixture' FROM public.shop_settings);
END $$;`);
console.log("PASS conflicting rules and menu edits refused, existing rewards and claims preserved");
run(`
${repair}
${repair}
DO $$ BEGIN
 ASSERT (SELECT extra->'deliveryRules'=current_setting('kb.rules')::jsonb AND extra->>'keep'='unchanged' FROM public.shop_settings);
 ASSERT (SELECT mods=current_setting('kb.mods')::jsonb AND price_med=10.50 AND price_perhe=20 FROM public.menu_items WHERE id='pizza1-12');
END $$;
INSERT INTO auth.users(id,email) VALUES ('11111111-1111-4111-8111-111111111111','fixture@example.invalid');
INSERT INTO public.customers(id,email) SELECT id,email FROM auth.users ON CONFLICT(id) DO NOTHING;
SET LOCAL ROLE service_role;
DO $$
DECLARE
 o jsonb := '{"id":"KB-TEST","type":"delivery","customer_id":"11111111-1111-4111-8111-111111111111","subtotal":22,"delivery_fee":5,"discount":0,"total":27,"vat":3.21,"payment_status":"pending","contact_name":"Fixture","address":"Testikatu 70 A 17, 70 100 Kuopio"}';
 lines jsonb := '[{"line_key":"pizza","menu_item_id":"pizza1-12","item_name_snapshot":"Margareta (tupla juusto)","variant_label":"Perhe","selected_toppings":{"included":[],"extras":[{"label":"salami","count":1}],"builder":false},"options":[],"quantity":1,"unit_price":22,"line_price":22,"is_preorder":false}]';
 result jsonb;
 tickets jsonb;
BEGIN
 result:=public.create_checkout_order(o,lines,'attempt','hash',false,null);
 ASSERT result->>'reused'='false';
 result:=public.create_checkout_order(o,lines,'attempt','hash',false,null);
 ASSERT result->>'reused'='true';
 ASSERT public.read_kitchen_order_snapshot(null)->'orders'='[]'::jsonb;
 -- Synthetic paid state solely for kitchen testing. Never contact a payment service.
 UPDATE public.orders SET payment_status='paid' WHERE id='KB-TEST';
 tickets:=public.read_kitchen_order_snapshot(null)->'orders';
 ASSERT jsonb_array_length(tickets)=1;
 ASSERT tickets#>>'{0,address}'=o->>'address';
 ASSERT (tickets#>>'{0,total}')::numeric=27 AND (tickets#>>'{0,delivery_fee}')::numeric=5;
 ASSERT tickets#>>'{0,order_items,0,selected_toppings,extras,0,label}'='salami';
 ASSERT public.accept_and_prepare('KB-TEST');
 ASSERT public.accept_and_prepare('KB-TEST');
 ASSERT (SELECT status='preparing' FROM public.orders WHERE id='KB-TEST');
 UPDATE public.orders SET status='ready' WHERE id='KB-TEST';
 UPDATE public.orders SET status='completed' WHERE id='KB-TEST';
 ASSERT public.read_kitchen_order_snapshot(null)->'orders'='[]'::jsonb;
 ASSERT (SELECT count(*)=1 FROM public.orders WHERE status='completed');
END $$;
RESET ROLE;`);
console.log("PASS restore twice, one delivery, pending hidden, simulated paid ticket, full apartment, salami, EUR 27, acceptance twice, ready, completion, rollback");
