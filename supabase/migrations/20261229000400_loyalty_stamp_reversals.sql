begin;
create table public.loyalty_cycles (
 customer_id uuid primary key references public.customers(id) on delete cascade,
 generation bigint not null default 0
);
create table public.loyalty_stamp_credits (
 order_id text primary key references public.orders(id),
 customer_id uuid not null references public.customers(id) on delete cascade,
 generation bigint not null,
 minimum_paid numeric(10,2) not null,
 reversed boolean not null default false
);
alter table public.loyalty_cycles enable row level security;
alter table public.loyalty_stamp_credits enable row level security;
revoke all on public.loyalty_cycles,public.loyalty_stamp_credits from public,anon,authenticated;
grant all on public.loyalty_cycles,public.loyalty_stamp_credits to service_role;

-- The caller locks settings before the order. A spent cycle is never changed.
create or replace function public.reverse_loyalty_stamp(p_order_id text)
returns void language plpgsql security invoker set search_path = '' as $$
declare credit public.loyalty_stamp_credits%rowtype; generation bigint; e jsonb; state jsonb;
 target integer; n integer; extras integer;
begin
 select * into credit from public.loyalty_stamp_credits where order_id=p_order_id for update;
 if not found or credit.reversed then return; end if;
 update public.loyalty_stamp_credits set reversed=true where order_id=p_order_id;
 select c.generation into generation from public.loyalty_cycles c where c.customer_id=credit.customer_id;
 if generation is distinct from credit.generation then return; end if;
 select coalesce(extra,'{}'::jsonb) into e from public.shop_settings where id=true for update;
 state:=coalesce(e#>array['orderStreaks',credit.customer_id::text],'{}'::jsonb);
 target:=greatest(2,least(20,coalesce((e#>>'{orderStreak,target}')::integer,7)));
 n:=greatest(0,coalesce((state->>'count')::integer,0));
 if coalesce(state->'returnedReward','false'::jsonb)='true'::jsonb then
   n:=greatest(0,coalesce((state->>'carriedCount')::integer,0)-1);
   state:=state||jsonb_build_object('carriedCount',n);
 elsif coalesce(state->'rewardReady','false'::jsonb)='true'::jsonb and state->>'pendingRedeemOrderId' is not null then
   state:=state||jsonb_build_object('deferredReversals',coalesce((state->>'deferredReversals')::integer,0)+1);
 else
   n:=greatest(0,n-1);
   extras:=greatest(0,coalesce((state->>'extraRewards')::integer,0));
   if extras>0 and n<target then
     state:=state||jsonb_build_object('count',target,'rewardReady',true,'returnedReward',true,'carriedCount',n,'extraRewards',extras-1);
   else
     state:=state||jsonb_build_object('count',n,'rewardReady',n>=target);
   end if;
 end if;
 e:=jsonb_set(e,'{orderStreaks}',coalesce(e->'orderStreaks','{}'::jsonb),true);
 update public.shop_settings set extra=jsonb_set(e,array['orderStreaks',credit.customer_id::text],state,true) where id=true;
end $$;
revoke all on function public.reverse_loyalty_stamp(text) from public,anon,authenticated;
grant execute on function public.reverse_loyalty_stamp(text) to service_role;
create or replace function public.consume_loyalty_reward(p_state jsonb,p_target integer,p_qualifies boolean,p_order_id text)
returns jsonb language plpgsql immutable set search_path = '' as $$
declare extras integer := greatest(0,coalesce((p_state->>'extraRewards')::integer,0));
  carried integer := greatest(0,coalesce((p_state->>'carriedCount')::integer,0));
  n integer;
begin
 if extras>0 then
   return (p_state - 'pendingRedeemOrderId') || jsonb_build_object('count',p_target,'rewardReady',true,'extraRewards',extras-1,'carriedCount',least(p_target,carried+case when p_qualifies then 1 else 0 end),'returnedReward',true,'lastOrderId',p_order_id);
 end if;
 n:=least(p_target,carried+case when p_qualifies then 1 else 0 end);
 return (p_state - 'pendingRedeemOrderId' - 'carriedCount' - 'extraRewards' - 'returnedReward' - 'deferredReversals') ||
   jsonb_build_object('count',n,'rewardReady',n>=p_target,'lastOrderId',p_order_id);
end $$;
revoke all on function public.consume_loyalty_reward(jsonb,integer,boolean,text) from public,anon,authenticated;
grant execute on function public.consume_loyalty_reward(jsonb,integer,boolean,text) to service_role;

create or replace function public.cancel_paid_order(p_order_id text,p_expected text)
returns boolean language plpgsql security invoker set search_path = '' as $$
declare o public.orders%rowtype; e jsonb; state jsonb; target integer; n integer; inserted text;
begin
 select coalesce(extra,'{}'::jsonb) into e from public.shop_settings where id=true for update;
 if not found then raise exception 'streak.settingsUnavailable'; end if;
 select * into o from public.orders where id=p_order_id for update;
 if not found or o.payment_status<>'paid' or o.status<>p_expected then return false; end if;
 perform public.reverse_loyalty_stamp(o.id);
 select coalesce(extra,'{}'::jsonb) into e from public.shop_settings where id=true;
 update public.orders set status='cancelled' where id=o.id;
 if o.checkout_redeems_reward and o.customer_id is not null then
   insert into public.loyalty_reward_returns(order_id) values(o.id) on conflict do nothing returning order_id into inserted;
   if inserted is not null then
     state:=coalesce(e#>array['orderStreaks',o.customer_id::text],'{}'::jsonb);
     target:=greatest(2,least(20,coalesce((e#>>'{orderStreak,target}')::integer,7)));
     if coalesce(state->'rewardReady','false'::jsonb)='true'::jsonb then
       n:=greatest(0,coalesce((state->>'extraRewards')::integer,0));
       state:=state||jsonb_build_object('extraRewards',n+1);
     else
       n:=greatest(0,least(target,coalesce((state->>'count')::integer,0)));
       state:=state||jsonb_build_object('carriedCount',n,'count',target,'rewardReady',true,'returnedReward',true);
     end if;
     e:=jsonb_set(e,'{orderStreaks}',coalesce(e->'orderStreaks','{}'::jsonb),true);
     update public.shop_settings set extra=jsonb_set(e,array['orderStreaks',o.customer_id::text],state,true) where id=true;
   end if;
 end if;
 return true;
end $$;
revoke all on function public.cancel_paid_order(text,text) from public,anon,authenticated;
grant execute on function public.cancel_paid_order(text,text) to service_role;
create or replace function public.process_stripe_checkout_event(
 p_event_id text, p_event_type text, p_order_id text, p_session_id text,
 p_payment_intent_id text, p_amount_total bigint, p_currency text,
 p_payment_status text, p_session_status text
) returns jsonb
language plpgsql
security invoker
set search_path = ''
as $function$
declare
 o public.orders%rowtype;
 v_extra jsonb;
 v_state jsonb;
 v_cfg jsonb;
 v_count integer;
 v_target integer := 7;
 v_ready boolean;
 v_cycle bigint;
 v_minimum numeric;
 v_qualifies boolean;
 v_internal boolean := p_event_type = 'checkout.creation_failed';
 v_paid boolean := p_payment_status = 'paid';
 v_failure boolean := p_event_type in ('checkout.session.expired','checkout.session.async_payment_failed','checkout.creation_failed');
begin
 if p_event_id is null or length(p_event_id) > 255 or p_order_id is null then
   raise exception 'payment.invalidIdentity';
 end if;
 if not v_failure and p_event_type not in ('checkout.session.completed','checkout.session.async_payment_succeeded') then
   return jsonb_build_object('received',true,'ignored','unhandledEvent');
 end if;
 -- Checkout/configuration also lock settings before order/promotion rows. Keep the
 -- same order for success and expiry, preventing callback/checkout lock inversion.
 -- Absence is checked inside cleanup so the verified paid fact can still persist.
 perform 1 from public.shop_settings where id = true for update;
 select * into o from public.orders where id = p_order_id for update;
 if not found then return jsonb_build_object('received',true,'ignored','orderNotFound'); end if;
 -- A completed failure receipt is not proof that a later canonical payment
 -- was saved. Even the same event ID must recover a pending paid session.
 if exists(select 1 from public.stripe_events where event_id = p_event_id and processed_at is not null)
    and (not v_paid or (o.payment_status in ('paid','refunded') and o.stripe_paid_processed)) then
   return jsonb_build_object('received',true,'duplicate',true);
 end if;

 if v_internal then
   -- Only the backend's failed-creation path may cancel an unbound, unpaid checkout.
   if o.payment_status <> 'pending' or o.checkout_session_id is not null or o.payment_ref is not null then
     return jsonb_build_object('received',true,'ignored','alreadyBoundOrFinal');
   end if;
 else
   if p_session_id is null or p_session_id !~ '^cs_' or length(p_session_id) > 255 then
     return jsonb_build_object('received',true,'ignored','missingSession');
   end if;
   if o.checkout_session_id is not null then
     if o.checkout_session_id <> p_session_id then
       return jsonb_build_object('received',true,'ignored','sessionMismatch');
     end if;
   elsif o.payment_ref like 'cs\_%' escape '\' then
     if o.payment_ref <> p_session_id then
       return jsonb_build_object('received',true,'ignored','sessionMismatch');
     end if;
   elsif o.payment_status in ('paid','refunded') and o.payment_ref like 'pi\_%' escape '\'
      and o.payment_ref = p_payment_intent_id then
     -- Legacy paid row: matching trusted PaymentIntent + canonical Stripe metadata.
     null;
   else
     raise exception 'payment.sessionBindingUnavailable';
   end if;
   if o.payment_status = 'refunded' then
     return jsonb_build_object('received',true,'ignored','alreadyFinal');
   end if;
 end if;

 if v_paid then
   if p_amount_total is null or p_amount_total <= 0 or p_amount_total <> round(o.total * 100)::bigint
      or p_currency is distinct from 'eur'
      or p_payment_intent_id is null or p_payment_intent_id !~ '^pi_' then
     return jsonb_build_object('received',true,'ignored','invalidPayment');
   end if;
   if o.payment_status = 'refunded' then
     return jsonb_build_object('received',true,'ignored','alreadyFinal');
   end if;
   if o.payment_status = 'paid' and o.payment_ref like 'pi\_%' escape '\'
      and o.payment_ref <> p_payment_intent_id then
     return jsonb_build_object('received',true,'ignored','paymentIntentMismatch');
   end if;
   -- Payment is a fact verified against Stripe. Auxiliary cleanup must never
   -- keep a charged customer pending. The nested block is a savepoint: cleanup
   -- and its receipt roll back together while the paid flag remains durable.
   update public.orders set
     payment_status = 'paid', payment_ref = p_payment_intent_id, checkout_session_id = p_session_id,
     status = case when stripe_cancel_processed and status = 'cancelled'
                   and payment_status = 'pending' then 'placed' else status end
    where id = o.id;
   begin
   if not o.stripe_paid_processed then
     if o.customer_id is not null then
       select coalesce(extra,'{}'::jsonb) into v_extra from public.shop_settings where id = true for update;
       if not found then raise exception 'payment.settingsUnavailable'; end if;
       v_cfg := coalesce(v_extra->'orderStreak','{}'::jsonb);
       v_state := coalesce(v_extra #> array['orderStreaks',o.customer_id::text], '{}'::jsonb);
       if jsonb_typeof(v_state) <> 'object' then v_state := '{}'::jsonb; end if;
       if jsonb_typeof(v_cfg->'target') = 'number' then
         v_target := greatest(2,least(20,round((v_cfg->>'target')::numeric)::integer));
       end if;
       if coalesce(v_state->>'count','') ~ '^[0-9]+$' then
         v_count := greatest(0,least(20,(v_state->>'count')::integer));
       else v_count := 0; end if;
       v_ready := case when jsonb_typeof(v_state->'rewardReady')='boolean' then (v_state->>'rewardReady')::boolean else v_count >= v_target end;
       v_minimum := case when jsonb_typeof(v_cfg->'minimumPaid')='number' then greatest(0,least(1000,(v_cfg->>'minimumPaid')::numeric)) else 10 end;
       v_qualifies := coalesce(v_cfg->'enabled','true'::jsonb)<>'false'::jsonb and o.total>=v_minimum;
       insert into public.loyalty_cycles(customer_id) values(o.customer_id) on conflict do nothing;
       select generation into v_cycle from public.loyalty_cycles where customer_id=o.customer_id for update;

       if ((coalesce(v_cfg->'enabled','true'::jsonb) <> 'false'::jsonb and o.total >= case when jsonb_typeof(v_cfg->'minimumPaid') = 'number' then greatest(0,least(1000,(v_cfg->>'minimumPaid')::numeric)) else 10 end)
             or o.checkout_redeems_reward or v_state->>'pendingRedeemOrderId' = o.id)
          and coalesce(v_state->>'lastOrderId','') <> o.id then
         if o.checkout_redeems_reward or v_state->>'pendingRedeemOrderId' = o.id then
           if coalesce(v_state->'returnedReward','false'::jsonb)<>'true'::jsonb then
             update public.loyalty_cycles set generation=generation+1 where customer_id=o.customer_id returning generation into v_cycle;
           end if;
           v_state := public.consume_loyalty_reward(v_state,v_target, o.total >= case when jsonb_typeof(v_cfg->'minimumPaid') = 'number' then greatest(0,least(1000,(v_cfg->>'minimumPaid')::numeric)) else 10 end and coalesce(v_cfg->'enabled','true'::jsonb) <> 'false'::jsonb,o.id);
         elsif coalesce(v_ready,false) then
           v_state := v_state || jsonb_build_object('lastOrderId',o.id);
         else
           v_count := least(v_target,v_count+1);
           v_state := v_state || jsonb_build_object('count',v_count,'rewardReady',v_count>=v_target,'lastOrderId',o.id);
         end if;
         if v_qualifies and (not v_ready or o.checkout_redeems_reward or v_state->>'pendingRedeemOrderId'=o.id) then
           insert into public.loyalty_stamp_credits(order_id,customer_id,generation,minimum_paid)
           values(o.id,o.customer_id,v_cycle,v_minimum) on conflict(order_id) do nothing;
         end if;
         v_extra := jsonb_set(v_extra,'{orderStreaks}',
           case when jsonb_typeof(v_extra->'orderStreaks')='object' then v_extra->'orderStreaks' else '{}'::jsonb end,true);
         update public.shop_settings set extra = jsonb_set(v_extra,array['orderStreaks',o.customer_id::text],v_state,true)
          where id = true;
       end if;
       -- A delayed retry cannot wipe a new cart or a line edited after checkout.
       delete from public.cart_items c
        using jsonb_array_elements(coalesce(o.checkout_cart_snapshot,'[]'::jsonb)) snap
        where c.customer_id = o.customer_id and c.id::text = snap->>'id'
          and c.qty = (snap->>'qty')::integer and c.updated_at = (snap->>'updated_at')::timestamptz;
     end if;
     if o.stripe_cancel_processed and o.offer_id is not null then
       -- A contradictory late payment must not silently exceed a promotion cap.
       update public.promotions set used_count = used_count + 1 where id = o.offer_id
         and (usage_limit is null or used_count < usage_limit);
       if not found then raise exception 'payment.promotionReconciliationRequired'; end if;
     end if;
     update public.orders set stripe_paid_processed = true where id = o.id;
   end if;
   insert into public.stripe_events(event_id,processed_at) values(p_event_id,clock_timestamp())
    on conflict(event_id) do update set processed_at = excluded.processed_at;
   update public.orders set stripe_effects_error = null where id = o.id;
   exception when others then
     update public.orders set stripe_effects_error = SQLSTATE || ':' || SQLERRM where id = o.id;
     return jsonb_build_object('received',true,'paidSaved',true,'effectsPending',true);
   end;
   return jsonb_build_object('received',true,'paidSaved',true);
 elsif v_failure then
   if o.payment_status <> 'pending' then
     return jsonb_build_object('received',true,'ignored','alreadyFinal');
   end if;
   if not v_internal and not (p_payment_status = 'unpaid' and
       (p_session_status = 'expired' or p_event_type = 'checkout.session.async_payment_failed')) then
     return jsonb_build_object('received',true,'ignored','unpaidSession');
   end if;
   if not o.stripe_cancel_processed then
     if o.offer_id is not null then
       update public.promotions set used_count = greatest(0,used_count-1) where id = o.offer_id;
     end if;
     if o.customer_id is not null then
       select coalesce(extra,'{}'::jsonb) into v_extra from public.shop_settings where id = true for update;
       if not found then raise exception 'payment.settingsUnavailable'; end if;
       v_state := v_extra #> array['orderStreaks',o.customer_id::text];
       if v_state->>'pendingRedeemOrderId' = o.id then
         if coalesce((v_state->>'deferredReversals')::integer,0)>0 then
           v_target:=greatest(2,least(20,coalesce((v_extra#>>'{orderStreak,target}')::integer,7)));
           v_count:=greatest(0,coalesce((v_state->>'count')::integer,0)-(v_state->>'deferredReversals')::integer);
           if coalesce((v_state->>'extraRewards')::integer,0)>0 and v_count<v_target then
             v_state:=(v_state-'deferredReversals')||jsonb_build_object('count',v_target,'rewardReady',true,'returnedReward',true,'carriedCount',v_count,'extraRewards',(v_state->>'extraRewards')::integer-1);
           else
             v_state:=(v_state-'deferredReversals')||jsonb_build_object('count',v_count,'rewardReady',v_count>=v_target);
           end if;
         end if;
         update public.shop_settings set extra = jsonb_set(v_extra,array['orderStreaks',o.customer_id::text],
             v_state - 'pendingRedeemOrderId',true) where id = true;
       end if;
     end if;
     update public.orders set status = 'cancelled',stripe_cancel_processed = true where id = o.id;
   end if;
 else
   return jsonb_build_object('received',true,'ignored','unpaidSession');
 end if;

 -- INSERT is the final operation of the same transaction, never an early claim.
 insert into public.stripe_events(event_id,processed_at) values(p_event_id,clock_timestamp())
 on conflict(event_id) do update set processed_at = excluded.processed_at;
 return jsonb_build_object('received',true,'paidSaved',v_paid);
end;
$function$;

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
 insert into public.loyalty_cycles(customer_id) values(o.customer_id) on conflict do nothing;
 if coalesce(state->'returnedReward','false'::jsonb)<>'true'::jsonb then
   update public.loyalty_cycles set generation=generation+1 where customer_id=o.customer_id;
 end if;

 update public.shop_settings set extra=jsonb_set(e,array['orderStreaks',o.customer_id::text],
   public.consume_loyalty_reward(state,greatest(2,least(20,coalesce((e#>>'{orderStreak,target}')::integer,7))),false,o.id),true) where id=true;
 update public.orders set payment_status='paid',payment_ref='loyalty',stripe_paid_processed=true where id=o.id;
 delete from public.cart_items c using jsonb_array_elements(coalesce(o.checkout_cart_snapshot,'[]'::jsonb)) snap
  where c.customer_id=o.customer_id and c.id::text=snap->>'id'
    and c.qty=(snap->>'qty')::integer and c.updated_at=(snap->>'updated_at')::timestamptz;
 return result;
end $$;

create or replace function public.record_order_refund(p_order_id text,p_refund_id text,p_status text,p_intent text,p_amount bigint,p_currency text)
returns void language plpgsql security invoker set search_path = '' as $$
declare o public.orders%rowtype; previous public.order_refund_events%rowtype; refunded bigint;
begin
 perform 1 from public.shop_settings where id=true for update;
 select * into o from public.orders where id=p_order_id for update;
 if not found or p_refund_id is null or p_status is null or p_amount is null or p_amount <= 0
    or o.payment_ref is distinct from p_intent or p_amount > round(o.total*100)::bigint
    or p_currency is distinct from 'eur' then raise exception 'payment.refundMismatch'; end if;
 select * into previous from public.order_refund_events where refund_id=p_refund_id for update;
 if found and (previous.order_id <> p_order_id or previous.amount_cents <> p_amount) then
   raise exception 'payment.refundMismatch';
 end if;
 insert into public.order_refund_events(refund_id,order_id,amount_cents,status)
 values(p_refund_id,p_order_id,p_amount,p_status)
 on conflict(refund_id) do update set
   status=case when public.order_refund_events.status='succeeded' then 'succeeded' else excluded.status end,
   updated_at=clock_timestamp()
 where public.order_refund_events.order_id=excluded.order_id
   and public.order_refund_events.amount_cents=excluded.amount_cents;
 if not found then raise exception 'payment.refundMismatch'; end if;
 select coalesce(sum(amount_cents),0) into refunded from public.order_refund_events
  where order_id=p_order_id and status='succeeded';
 if refunded > round(o.total*100)::bigint then raise exception 'payment.refundMismatch'; end if;
 if p_amount=round(o.total*100)::bigint then
   insert into public.order_refunds(order_id,refund_id,status) values(p_order_id,p_refund_id,p_status)
   on conflict(order_id) do update set refund_id=excluded.refund_id,
     status=case when public.order_refunds.status='succeeded' then 'succeeded' else excluded.status end,updated_at=now();
 end if;
 if exists(select 1 from public.loyalty_stamp_credits c where c.order_id=o.id and not c.reversed
   and o.total-refunded::numeric/100<c.minimum_paid) then
   perform public.reverse_loyalty_stamp(o.id);
 end if;
 if refunded=round(o.total*100)::bigint and o.payment_status='paid' then
   update public.orders set payment_status='refunded',status='completed' where id=o.id;
 end if;
end $$;
revoke all on function public.record_order_refund(text,text,text,text,bigint,text) from public,anon,authenticated;
grant execute on function public.record_order_refund(text,text,text,text,bigint,text) to service_role;
notify pgrst,'reload schema';
commit;
