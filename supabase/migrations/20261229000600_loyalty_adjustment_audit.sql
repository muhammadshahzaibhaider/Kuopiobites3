begin;
create table public.loyalty_adjustments (
 id bigint generated always as identity primary key,
 customer_id uuid not null references public.customers(id) on delete cascade,
 staff_id uuid references public.staff_users(id) on delete set null,
 previous_state jsonb not null,
 new_count integer not null,
 reason text not null check(length(btrim(reason)) between 3 and 200),
 created_at timestamptz not null default now()
);
alter table public.loyalty_adjustments enable row level security;
revoke all on public.loyalty_adjustments from public,anon,authenticated;
grant all on public.loyalty_adjustments to service_role;
grant usage,select on sequence public.loyalty_adjustments_id_seq to service_role;
create or replace function public.adjust_loyalty_stamps(p_customer uuid,p_staff uuid,p_count integer,p_reason text)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare e jsonb; state jsonb; target integer; updated jsonb;
begin
 select coalesce(extra,'{}'::jsonb) into e from public.shop_settings where id=true for update;
 if not found then raise exception 'streak.settingsUnavailable'; end if;
 if not exists(select 1 from public.customers where id=p_customer) then raise exception 'customer.notFound'; end if;
 if not exists(select 1 from public.staff_users where id=p_staff and active and role in ('manager','owner')) then raise exception 'auth.forbidden'; end if;
 target:=greatest(2,least(20,coalesce((e#>>'{orderStreak,target}')::integer,7)));
 if p_count is null or p_count<0 or p_count>target or length(btrim(coalesce(p_reason,''))) not between 3 and 200 then
   raise exception 'streak.invalidCount';
 end if;
 state:=coalesce(e#>array['orderStreaks',p_customer::text],'{}'::jsonb);
 if state->>'pendingRedeemOrderId' is not null then raise exception 'streak.reserved'; end if;
 updated:=jsonb_build_object('count',p_count,'rewardReady',p_count>=target);
 e:=jsonb_set(e,'{orderStreaks}',coalesce(e->'orderStreaks','{}'::jsonb),true);
 update public.shop_settings set extra=jsonb_set(e,array['orderStreaks',p_customer::text],updated,true) where id=true;
 insert into public.loyalty_cycles(customer_id,generation) values(p_customer,1)
 on conflict(customer_id) do update set generation=public.loyalty_cycles.generation+1;
 insert into public.loyalty_adjustments(customer_id,staff_id,previous_state,new_count,reason)
 values(p_customer,p_staff,state,p_count,btrim(p_reason));
 return jsonb_build_object('count',p_count,'target',target);
end $$;
revoke all on function public.adjust_loyalty_stamps(uuid,uuid,integer,text) from public,anon,authenticated;
grant execute on function public.adjust_loyalty_stamps(uuid,uuid,integer,text) to service_role;
notify pgrst,'reload schema';
commit;
