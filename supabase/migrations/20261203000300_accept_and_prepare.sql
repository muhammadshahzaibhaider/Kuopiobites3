begin;
create function public.accept_and_prepare(p_order_id text)
returns boolean language plpgsql security invoker set search_path = '' as $$
declare ticket public.orders%rowtype;
begin
  select * into ticket from public.orders where id=p_order_id for update;
  if not found then raise exception 'order.notFound'; end if;
  if ticket.payment_status <> 'paid' then raise exception 'payment.notPaid'; end if;
  if ticket.status = 'preparing' then return true; end if;
  if ticket.status <> 'placed' then return false; end if;
  -- Keep both existing transition guards and trigger side effects in one transaction.
  update public.orders set status='accepted' where id=p_order_id;
  update public.orders set status='preparing' where id=p_order_id;
  return true;
end $$;
revoke all on function public.accept_and_prepare(text) from public,anon,authenticated;
grant execute on function public.accept_and_prepare(text) to service_role;
commit;
