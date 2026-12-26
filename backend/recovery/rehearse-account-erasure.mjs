// Run only on the empty, local, fully migrated fixture. No hosted connection options.
import {readFileSync} from "node:fs";
import {execFileSync} from "node:child_process";
import assert from "node:assert/strict";
const definition = file => {
  const text=readFileSync(new URL("../../supabase/migrations/"+file,import.meta.url),"utf8");
  const block=text.match(/create or replace function public\.erase_customer\(p_customer_id uuid\)[\s\S]*?grant execute on function public\.erase_customer\(uuid\) to service_role;/i);
  assert.ok(block && !/\b(?:COMMIT|ROLLBACK|DROP)\b/i.test(block[0]));
  return block[0];
};
const old=definition("20261005130000_customer_operations.sql");
const current=definition("20261126130000_checkout_reliability.sql");
const first="11111111-1111-4111-8111-111111111111";
const other="22222222-2222-4222-8222-222222222222";
const erase=`SET LOCAL ROLE service_role;
SELECT public.erase_customer('${first}');
RESET ROLE;`;
const sql=`
BEGIN;
SET LOCAL statement_timeout='8s';
SET LOCAL lock_timeout='2s';
SET LOCAL plpgsql.check_asserts=on;
DO $$ BEGIN
 IF current_database()<>'kuopio_test' OR inet_server_addr() IS DISTINCT FROM '127.0.0.1'::inet
  OR EXISTS(SELECT FROM auth.users) OR EXISTS(SELECT FROM public.orders)
  THEN RAISE EXCEPTION 'Expected a clean local fixture'; END IF;
END $$;
INSERT INTO auth.users(id,email) VALUES ('${first}','first@example.invalid'),('${other}','other@example.invalid');
INSERT INTO public.customers(id,email) SELECT id,email FROM auth.users ON CONFLICT (id) DO NOTHING;
INSERT INTO public.orders(id,customer_id,type,subtotal,vat,total,contact_name,contact_phone,address,note,status,payment_status)
 SELECT id::text,id,'delivery',20,2,20,'Fixture','000000000','Synthetic','Fixture','completed','paid' FROM auth.users;
INSERT INTO public.order_items(order_id,item_name_snapshot,quantity,unit_price,line_price,note)
 SELECT id,'Fixture',1,20,20,'Synthetic item note' FROM public.orders;
UPDATE public.shop_settings SET extra=extra||'{"orderStreaks":{"${first}":{"count":3},"${other}":{"count":4}},"orderStreakClaims":[{"userId":"${first}"},{"userId":"${other}"}]}'::jsonb;
${old}
SAVEPOINT before_delete;
${erase}
DO $$ BEGIN
 ASSERT (SELECT note IS NOT NULL FROM public.order_items WHERE order_id='${first}');
 ASSERT (SELECT extra->'orderStreaks' ? '${first}' AND jsonb_array_length(extra->'orderStreakClaims')=2 FROM public.shop_settings);
END $$;
ROLLBACK TO before_delete;
${current}
DO $$ BEGIN
 ASSERT NOT has_function_privilege('anon','public.erase_customer(uuid)','execute');
 ASSERT NOT has_function_privilege('authenticated','public.erase_customer(uuid)','execute');
 ASSERT has_function_privilege('service_role','public.erase_customer(uuid)','execute');
END $$;
${erase}
${erase}
DO $$ BEGIN
 ASSERT (SELECT note IS NULL FROM public.order_items WHERE order_id='${first}');
 ASSERT (SELECT customer_id IS NULL AND note IS NULL AND address IS NULL AND contact_phone IS NULL AND total=20 AND payment_status='paid' FROM public.orders WHERE id='${first}');
 ASSERT (SELECT note IS NOT NULL FROM public.order_items WHERE order_id='${other}');
 ASSERT (SELECT customer_id='${other}' FROM public.orders WHERE id='${other}');
 ASSERT (SELECT extra->'orderStreaks'='{"${other}":{"count":4}}'::jsonb AND extra->'orderStreakClaims'='[{"userId":"${other}"}]'::jsonb FROM public.shop_settings);
 ASSERT NOT EXISTS(SELECT FROM public.customers WHERE id='${first}');
END $$;
ROLLBACK;
DO $$ BEGIN
 ASSERT NOT EXISTS(SELECT FROM public.orders);
 ASSERT NOT EXISTS(SELECT FROM auth.users);
END $$;`;
execFileSync("psql",["-XqAt","-v","ON_ERROR_STOP=1","-h","127.0.0.1","-p","56273","-U","postgres","-d","kuopio_test"],
 {input:sql,stdio:["pipe","pipe","inherit"],env:{PATH:process.env.PATH,PGCONNECT_TIMEOUT:"3"}});
console.log("PASS old erasure left item notes and loyalty data. Repository correction removed both, preserved the other account and paid totals, denied direct access, repeated safely and rolled back.");
