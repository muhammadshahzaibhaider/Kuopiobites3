-- A zero-total reward order is created and settled in one transaction.
begin;
create or replace function public.create_free_reward_order(p_order jsonb,p_items jsonb,
 p_attempt text,p_hash text,p_redeem boolean,p_capacity integer)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare result jsonb; o public.orders%rowtype; e jsonb; state jsonb;
begin
 if not p_redeem or (p_order->>'total')::numeric <> 0 then raise exception 'streak.invalidFreeOrder'; end if;
 result := public.create_checkout_order(p_order,p_items,p_attempt,p_hash,p_redeem,p_capacity);
 select * into o from public.orders where id=result->>'id' for update;
 if (result->>'reused')::boolean then
   if o.payment_status <> 'paid' or o.payment_ref <> 'loyalty' then raise exception 'payment.attemptFinished'; end if;
   return result;
 end if;
 select coalesce(extra,'{}'::jsonb) into e from public.shop_settings where id=true for update;
 state := e#>array['orderStreaks',o.customer_id::text];
 if state->>'pendingRedeemOrderId' is distinct from o.id then raise exception 'streak.reserved'; end if;
 update public.shop_settings set extra=jsonb_set(e,array['orderStreaks',o.customer_id::text],
   jsonb_build_object('count',0,'rewardReady',false,'lastOrderId',o.id),true) where id=true;
 update public.orders set payment_status='paid',payment_ref='loyalty',stripe_paid_processed=true where id=o.id;
 delete from public.cart_items c using jsonb_array_elements(coalesce(o.checkout_cart_snapshot,'[]'::jsonb)) snap
  where c.customer_id=o.customer_id and c.id::text=snap->>'id'
    and c.qty=(snap->>'qty')::integer and c.updated_at=(snap->>'updated_at')::timestamptz;
 return result;
end $$;
revoke all on function public.create_free_reward_order(jsonb,jsonb,text,text,boolean,integer) from public,anon,authenticated;
grant execute on function public.create_free_reward_order(jsonb,jsonb,text,text,boolean,integer) to service_role;
notify pgrst,'reload schema';
commit;
