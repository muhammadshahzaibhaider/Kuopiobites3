-- Capture actual staff decision time without rewriting historical claims or balances.
begin;
create or replace function public.mutate_walkin_claim(p_claim jsonb,p_id text,p_action text)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare v jsonb; claims jsonb; claim jsonb; st jsonb; user_id text; target integer; n integer;
begin
 select extra into v from public.shop_settings where id=true for update;
 if not found then raise exception 'streak.settingsUnavailable'; end if;
 claims:=coalesce(v->'orderStreakClaims','[]'::jsonb);
 if p_action='create' then
   user_id:=p_claim->>'userId';
   if coalesce(v#>'{orderStreak,enabled}','true'::jsonb)='false'::jsonb then raise exception 'streak.disabled'; end if;
   if exists(select 1 from jsonb_array_elements(claims) c where c->>'userId'=user_id and c->>'status'='pending') then raise exception 'streak.claimPending'; end if;
   st:=coalesce(v#>array['orderStreaks',user_id],'{}'::jsonb);
   if st->'rewardReady'='true'::jsonb then raise exception 'streak.rewardReady'; end if;
   claim:=(p_claim-'decidedAt')||jsonb_build_object('status','pending');
   claims:=claims||jsonb_build_array(claim);
 else
   select c into claim from jsonb_array_elements(claims) c where c->>'id'=p_id;
   if claim is null then raise exception 'streak.claimNotFound'; end if;
   if claim->>'status'<>'pending' then return claim; end if;
   if p_action not in ('approve','reject') then raise exception 'streak.invalidAction'; end if;
   user_id:=claim->>'userId';
   if p_action='approve' then
     st:=coalesce(v#>array['orderStreaks',user_id],'{}'::jsonb);
     if coalesce(st->'rewardReady','false'::jsonb)='true'::jsonb then raise exception 'streak.rewardReady'; end if;
     target:=greatest(2,least(20,coalesce((v#>>'{orderStreak,target}')::integer,7)));
     n:=greatest(0,least(20,coalesce((st->>'count')::integer,0)));
     if coalesce(st->'rewardReady','false'::jsonb)<>'true'::jsonb then
       n:=least(target,n+1);
       st:=st||jsonb_build_object('count',n,'rewardReady',n>=target,'lastOrderId','walkin:'||p_id);
     end if;
     v:=jsonb_set(v,'{orderStreaks}',coalesce(v->'orderStreaks','{}'::jsonb),true);
     v:=jsonb_set(v,array['orderStreaks',user_id],st,true);
   end if;
   claim:=claim||jsonb_build_object('status',case when p_action='approve' then 'approved' else 'rejected' end,
     'decidedAt',extract(epoch from clock_timestamp())*1000);
   select coalesce(jsonb_agg(case when c->>'id'=p_id then claim else c end),'[]'::jsonb) into claims from jsonb_array_elements(claims) c;
 end if;
 update public.shop_settings set extra=jsonb_set(v,'{orderStreakClaims}',claims,true) where id=true;
 return claim;
end $$;
revoke all on function public.mutate_walkin_claim(jsonb,text,text) from public,anon,authenticated;
grant execute on function public.mutate_walkin_claim(jsonb,text,text) to service_role;
notify pgrst,'reload schema';
commit;
