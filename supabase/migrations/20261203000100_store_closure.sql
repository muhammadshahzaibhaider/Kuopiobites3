begin;
alter table public.shop_settings add column closed_until timestamptz;

create function public.set_store_closure(p_expected timestamptz, p_mode text,
  p_minutes integer default null, p_local timestamp default null)
returns timestamptz language plpgsql security invoker set search_path = '' as $$
declare
  settings public.shop_settings%rowtype;
  instant timestamptz;
  today date;
  deadline timestamptz;
begin
  select * into strict settings from public.shop_settings where id for update;
  if settings.closed_until is distinct from p_expected then raise exception 'settings.concurrentUpdate'; end if;
  instant := clock_timestamp();
  case p_mode
    when 'reopen' then deadline := null;
    when 'duration' then
      if p_minutes is null or p_minutes < 1 then raise exception 'order.invalidClosure'; end if;
      deadline := instant + make_interval(mins => p_minutes);
    when 'local' then
      deadline := p_local at time zone 'Europe/Helsinki';
      -- A missing or repeated wall-clock time cannot identify one reopening instant.
      if p_local is null or (deadline at time zone 'Europe/Helsinki') <> p_local
         or ((deadline - interval '1 hour') at time zone 'Europe/Helsinki') = p_local then
        raise exception 'order.invalidClosureTime';
      end if;
    when 'next' then
      today := (instant at time zone 'Europe/Helsinki')::date;
      select min(opening) into deadline from (
        select ((today + d) + (settings.hours -> (extract(dow from today + d)::int)::text ->> 'open')::time)
          at time zone 'Europe/Helsinki' as opening from generate_series(0,7) d
      ) openings where opening > instant;
    else raise exception 'order.invalidClosure';
  end case;
  if p_mode <> 'reopen' and (deadline is null or deadline <= instant) then raise exception 'order.invalidClosureTime'; end if;
  update public.shop_settings set closed_until = deadline where id;
  return deadline;
end $$;
revoke all on function public.set_store_closure(timestamptz,text,integer,timestamp) from public,anon,authenticated;
grant execute on function public.set_store_closure(timestamptz,text,integer,timestamp) to service_role;

-- A table-wide legacy UPDATE grant must not allow bypassing the owner endpoint.
create function public.guard_closure_write() returns trigger language plpgsql security invoker set search_path = '' as $$
begin
  if new.closed_until is distinct from old.closed_until and current_user not in ('postgres','service_role') then
    raise insufficient_privilege;
  end if;
  return new;
end $$;
create trigger guard_closure_write before update of closed_until on public.shop_settings
for each row execute function public.guard_closure_write();

-- Serialize admission against the owner's settings write. Updates to existing orders
-- (including webhook settlement, refunds and fulfillment) never enter this trigger.
create function public.guard_order_closure() returns trigger language plpgsql security definer set search_path = '' as $$
declare deadline timestamptz;
begin
  select closed_until into strict deadline from public.shop_settings where id for share;
  if deadline > clock_timestamp() then raise exception 'order.temporarilyClosed'; end if;
  return new;
end $$;
revoke all on function public.guard_order_closure() from public,anon,authenticated;
create trigger guard_order_closure before insert on public.orders for each row execute function public.guard_order_closure();
commit;
