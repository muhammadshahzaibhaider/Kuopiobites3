begin;
alter table public.orders add column payment_recheck_at timestamptz not null default '-infinity';
create index orders_due_for_payment_check on public.orders(payment_recheck_at,id)
where checkout_session_id is not null and (payment_status='pending' or (payment_status='paid' and not stripe_paid_processed));

-- Claim a small batch without holding a database lock across a Stripe request.
-- A crash leaves a bounded retry time. Keep delayed and failed async sessions recoverable.
create function public.claim_payment_checks()
returns table(order_id text, session_id text) language sql security invoker set search_path = '' as $$
  with due as (
    select id from public.orders where checkout_session_id is not null
      and (payment_status='pending' or (payment_status='paid' and not stripe_paid_processed))
      and payment_recheck_at <= now() and created_at < now() - interval '30 seconds'
    order by payment_recheck_at,id limit 12 for update skip locked
  )
  update public.orders o set payment_recheck_at=now() + case
    when o.status='cancelled' then interval '1 day'
    when o.created_at < now()-interval '1 day' then interval '15 minutes'
    else interval '2 minutes' end
  from due where due.id=o.id returning o.id,o.checkout_session_id;
$$;
revoke all on function public.claim_payment_checks() from public,anon,authenticated;
grant execute on function public.claim_payment_checks() to service_role;
commit;
