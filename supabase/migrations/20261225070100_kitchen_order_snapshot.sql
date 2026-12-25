begin;

create or replace function public.read_kitchen_order_snapshot(p_revision text)
returns jsonb
language sql stable
set search_path = ''
as $$
  with active as materialized (
    select o.id, o.xmin::text as row_version
    from public.orders o
    where o.status in ('placed', 'accepted', 'preparing', 'ready')
      and o.payment_status = 'paid'
      and (o.payment_ref is null or o.payment_ref not like 'demo:%')
  ), revision as (
    -- Include line items so an item edit or deletion also refreshes a ticket.
    select md5(jsonb_build_array(
      (select jsonb_agg(jsonb_build_array(a.id, a.row_version) order by a.id) from active a),
      (select jsonb_agg(jsonb_build_array(i.id, i.order_id, i.xmin::text) order by i.id)
       from public.order_items i join active a on a.id = i.order_id)
    )::text) as value
  )
  select jsonb_build_object('revision', r.value, 'orders',
    case when r.value is distinct from p_revision then coalesce((
      select jsonb_agg(to_jsonb(o) || jsonb_build_object('order_items', coalesce((
        select jsonb_agg(to_jsonb(i))
        from public.order_items i where i.order_id = o.id
      ), '[]'::jsonb)) order by o.id)
      from public.orders o join active a on a.id = o.id
    ), '[]'::jsonb) end
  ) from revision r;
$$;

revoke all on function public.read_kitchen_order_snapshot(text) from public, anon, authenticated;
grant execute on function public.read_kitchen_order_snapshot(text) to service_role;

notify pgrst, 'reload schema';
commit;
