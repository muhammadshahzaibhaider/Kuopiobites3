begin;
drop function public.claim_payment_checks();
drop index public.orders_due_for_payment_check;
alter table public.orders drop column payment_recheck_at;
commit;
