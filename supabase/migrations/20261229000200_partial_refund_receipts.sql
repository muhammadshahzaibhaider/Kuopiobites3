-- Track each provider refund separately and preserve the existing full-refund operation.
begin;
create table if not exists public.order_refund_events (
  refund_id text primary key,
  order_id text not null references public.orders(id),
  amount_cents bigint not null check (amount_cents > 0),
  status text not null,
  updated_at timestamptz not null default now()
);
alter table public.order_refund_events enable row level security;
revoke all on public.order_refund_events from public,anon,authenticated;
grant all on public.order_refund_events to service_role;
insert into public.order_refund_events(refund_id,order_id,amount_cents,status)
select r.refund_id,r.order_id,round(o.total*100)::bigint,r.status
from public.order_refunds r join public.orders o on o.id=r.order_id
where r.refund_id is not null and o.total>0
on conflict(refund_id) do nothing;

create or replace function public.record_order_refund(p_order_id text,p_refund_id text,p_status text,p_intent text,p_amount bigint,p_currency text)
returns void language plpgsql security invoker set search_path = '' as $$
declare o public.orders%rowtype; previous public.order_refund_events%rowtype; refunded bigint;
begin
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
 if refunded=round(o.total*100)::bigint and o.payment_status='paid' then
   update public.orders set payment_status='refunded',status='completed' where id=o.id;
 end if;
end $$;
revoke all on function public.record_order_refund(text,text,text,text,bigint,text) from public,anon,authenticated;
grant execute on function public.record_order_refund(text,text,text,text,bigint,text) to service_role;
notify pgrst,'reload schema';
commit;
