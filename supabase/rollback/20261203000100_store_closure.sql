begin;
drop trigger guard_order_closure on public.orders;
drop function public.guard_order_closure();
drop trigger guard_closure_write on public.shop_settings;
drop function public.guard_closure_write();
drop function public.set_store_closure(timestamptz,text,integer,timestamp);
alter table public.shop_settings drop column closed_until;
commit;
