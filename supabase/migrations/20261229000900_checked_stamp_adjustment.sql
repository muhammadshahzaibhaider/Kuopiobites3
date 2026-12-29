begin;
create function public.adjust_reviewed_loyalty_stamps(
  p_customer uuid, p_staff uuid, p_count integer, p_reason text,
  p_expected_count integer, p_expected_target integer
) returns jsonb language plpgsql security invoker set search_path = '' as $$
declare settings jsonb;
begin
  select extra into strict settings from public.shop_settings where id = true for update;
  if coalesce((settings #>> array['orderStreaks',p_customer::text,'count'])::integer,0) is distinct from p_expected_count
     or greatest(2,least(20,coalesce((settings #>> '{orderStreak,target}')::integer,7))) is distinct from p_expected_target then
    raise exception 'streak.balanceChanged';
  end if;
  return public.adjust_loyalty_stamps(p_customer,p_staff,p_count,p_reason);
end $$;
revoke all on function public.adjust_reviewed_loyalty_stamps(uuid,uuid,integer,text,integer,integer) from public,anon,authenticated;
grant execute on function public.adjust_reviewed_loyalty_stamps(uuid,uuid,integer,text,integer,integer) to service_role;
notify pgrst,'reload schema';
commit;
