begin;
create or replace function public.create_checkout_order(p_order jsonb,p_items jsonb,
 p_attempt text,p_hash text,p_redeem boolean,p_capacity integer)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare o public.orders%rowtype; v_extra jsonb; v_state jsonb; v_qty bigint; v_requested bigint;
begin
 perform pg_advisory_xact_lock(hashtextextended('checkout:'||(p_order->>'customer_id'),0));
 select * into o from public.orders where customer_id=(p_order->>'customer_id')::uuid and checkout_attempt_id=p_attempt;
 if found then
   if o.checkout_request_hash is distinct from p_hash then raise exception 'payment.attemptMismatch'; end if;
   return jsonb_build_object('id',o.id,'reused',true);
 end if;
 -- Shared with payment RPC, serializing reward/capacity reservation and config changes.
 select extra into v_extra from public.shop_settings where id=true for update;
 if not found then raise exception 'payment.settingsUnavailable'; end if;
 if p_redeem then
   v_state := coalesce(v_extra#>array['orderStreaks',p_order->>'customer_id'],'{}'::jsonb);
   if coalesce(v_extra#>'{orderStreak,enabled}','true'::jsonb)='false'::jsonb
      or coalesce(v_state->'rewardReady','false'::jsonb)<>'true'::jsonb then raise exception 'streak.notReady'; end if;
   if v_state->>'pendingRedeemOrderId' is not null then raise exception 'streak.reserved'; end if;
   -- Recheck the configured cap under the settings lock. A stale quote must
   -- not spend a reward at a price calculated before an admin edit.
   if p_order->>'offer_id' is not null or coalesce((p_order->>'discount')::numeric,0)
      <> least(coalesce((p_order->>'subtotal')::numeric,0)+coalesce((p_order->>'delivery_fee')::numeric,0),
        case when jsonb_typeof(v_extra#>'{orderStreak,rewardLimit}')='number'
        then round(greatest(0,least(1000,(v_extra#>>'{orderStreak,rewardLimit}')::numeric)),2) else 20 end) then
     raise exception 'payment.priceChanged';
   end if;

 end if;
 if p_capacity is not null and p_order->>'scheduled_for' is not null then
   select coalesce(sum(i.quantity),0) into v_qty from public.orders a join public.order_items i on i.order_id=a.id
    where a.payment_status in ('pending','paid') and a.status<>'cancelled' and i.is_preorder
    and (a.scheduled_for at time zone 'Europe/Helsinki')::date =
        ((p_order->>'scheduled_for')::timestamptz at time zone 'Europe/Helsinki')::date;
   select coalesce(sum((i->>'quantity')::integer),0) into v_requested from jsonb_array_elements(p_items) i
    where (i->>'is_preorder')::boolean;
   if v_qty+v_requested>p_capacity then raise exception 'pre.errCapacity'; end if;
 end if;
 select * into o from public.create_order(p_order,p_items);
 update public.orders set checkout_attempt_id=p_attempt,checkout_request_hash=p_hash,
  checkout_redeems_reward=p_redeem,estimated_ready_at=(p_order->>'estimated_ready_at')::timestamptz,
  checkout_cart_snapshot=(select coalesce(jsonb_agg(to_jsonb(c)),'[]'::jsonb) from public.cart_items c
   where c.customer_id=o.customer_id and exists(select 1 from jsonb_array_elements(p_items) i
    where i->>'line_key'=c.line_key and (i->>'quantity')::integer=c.qty)) where id=o.id;
 if p_redeem then
   v_extra := jsonb_set(v_extra,'{orderStreaks}',coalesce(v_extra->'orderStreaks','{}'::jsonb),true);
   update public.shop_settings set extra=jsonb_set(v_extra,array['orderStreaks',o.customer_id::text],
    v_state||jsonb_build_object('pendingRedeemOrderId',o.id),true) where id=true;
 end if;
 return jsonb_build_object('id',o.id,'reused',false);
end $$;
revoke all on function public.create_checkout_order(jsonb,jsonb,text,text,boolean,integer) from public,anon,authenticated;
grant execute on function public.create_checkout_order(jsonb,jsonb,text,text,boolean,integer) to service_role;
notify pgrst,'reload schema';
commit;
