-- Only the explicitly enabled local-demo API calls this service-only function.
begin;
create or replace function public.finalize_demo_checkout(p_order_id text)
returns void language plpgsql security invoker set search_path = '' as $$
declare o public.orders%rowtype; result jsonb; sid text; pid text;
begin
 perform 1 from public.shop_settings where id=true for update;
 select * into o from public.orders where id=p_order_id for update;
 if not found then raise exception 'order.notFound'; end if;
 if o.payment_status='paid' and o.payment_ref like 'demo:%' then return; end if;
 if o.payment_status<>'pending' or o.status<>'placed' or o.total<=0 or o.checkout_session_id is not null then
   raise exception 'payment.attemptFinished';
 end if;
 sid:='cs_demo_'||o.id; pid:='pi_demo_'||o.id;
 update public.orders set checkout_session_id=sid,payment_ref=sid where id=o.id;
 result:=public.process_stripe_checkout_event('evt_demo_'||o.id,'checkout.session.completed',o.id,sid,pid,
   round(o.total*100)::bigint,'eur','paid','complete');
 if coalesce((result->>'paidSaved')::boolean,false) is not true or coalesce((result->>'effectsPending')::boolean,false) then
   raise exception 'payment.processingFailed';
 end if;
 update public.orders set payment_ref='demo:'||o.id where id=o.id;
end $$;
revoke all on function public.finalize_demo_checkout(text) from public,anon,authenticated;
grant execute on function public.finalize_demo_checkout(text) to service_role;
create or replace function public.refund_demo_order(p_order_id text)
returns void language plpgsql security invoker set search_path = '' as $$
declare o public.orders%rowtype;
begin
 perform 1 from public.shop_settings where id=true for update;
 select * into o from public.orders where id=p_order_id for update;
 if not found or o.payment_ref not like 'demo:%' then raise exception 'payment.refundMismatch'; end if;
 if o.payment_status='refunded' then return; end if;
 if o.payment_status<>'paid' then raise exception 'payment.notPaid'; end if;
 perform public.reverse_loyalty_stamp(o.id);
 update public.orders set payment_status='refunded',status='completed' where id=o.id;
end $$;
revoke all on function public.refund_demo_order(text) from public,anon,authenticated;
grant execute on function public.refund_demo_order(text) to service_role;
notify pgrst,'reload schema';
commit;
