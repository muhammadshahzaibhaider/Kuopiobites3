begin;

create table if not exists public.order_feedback (
  order_id text primary key references public.orders(id) on delete cascade,
  customer_id uuid not null references public.customers(id) on delete cascade,
  rating smallint not null check (rating between 1 and 5),
  comment text check (char_length(comment) <= 500),
  submitted_at timestamptz not null default now()
);
create index if not exists order_feedback_customer_idx on public.order_feedback(customer_id);
create index if not exists order_feedback_submitted_idx on public.order_feedback(submitted_at desc, order_id desc);

create table if not exists public.order_feedback_prompts (
  customer_id uuid not null references public.customers(id) on delete cascade,
  browser_session uuid not null,
  order_id text not null references public.orders(id) on delete cascade,
  primary key (customer_id, browser_session)
);
create index if not exists order_feedback_prompts_order_idx on public.order_feedback_prompts(order_id);

alter table public.order_feedback enable row level security;
alter table public.order_feedback_prompts enable row level security;
revoke all on public.order_feedback, public.order_feedback_prompts from public, anon, authenticated, service_role;
grant select, insert on public.order_feedback, public.order_feedback_prompts to service_role;

create function public.list_eligible_order_feedback(p_customer_id uuid)
returns table(order_id text) language sql stable security invoker set search_path = '' as $$
  select o.id
  from (
    select id, status, payment_status, payment_ref
    from public.orders where customer_id = p_customer_id
    order by created_at desc, id desc limit 50
  ) o
  where o.status = 'completed' and o.payment_status = 'paid' and coalesce(o.payment_ref, '') not like 'demo:%'
    and not exists (select 1 from public.order_feedback f where f.order_id = o.id);
$$;

create function public.claim_order_feedback_prompt(p_customer_id uuid, p_session uuid, p_tracking_order text default null)
returns text language plpgsql security invoker set search_path = '' as $$
declare candidate text;
begin
  -- Serialize feedback writes per customer across requests and browsers.
  perform pg_advisory_xact_lock(hashtextextended('order-feedback:' || p_customer_id::text, 0));
  if exists (select 1 from public.order_feedback_prompts
             where customer_id = p_customer_id and browser_session = p_session)
  then return null; end if;

  select o.id into candidate from public.orders o
  where o.customer_id = p_customer_id and o.status = 'completed' and o.payment_status = 'paid'
    and coalesce(o.payment_ref, '') not like 'demo:%'
    and (p_tracking_order is null or o.id = p_tracking_order)
    and not exists (select 1 from public.order_feedback f where f.order_id = o.id)
    -- One initial prompt plus at most three reminders.
    and (select count(*) from public.order_feedback_prompts p where p.order_id = o.id) < 4
  order by o.updated_at desc, o.id desc limit 1;
  if candidate is null then return null; end if;

  insert into public.order_feedback_prompts(customer_id, browser_session, order_id)
  values (p_customer_id, p_session, candidate);
  return candidate;
end $$;

create function public.submit_order_feedback(p_customer_id uuid, p_order_id text, p_rating integer, p_comment text)
returns text language plpgsql security invoker set search_path = '' as $$
begin
  perform pg_advisory_xact_lock(hashtextextended('order-feedback:' || p_customer_id::text, 0));
  -- Share-lock the order so payment status and ownership cannot change during insertion.
  perform 1 from public.orders where id = p_order_id and customer_id = p_customer_id
    and status = 'completed' and payment_status = 'paid' and coalesce(payment_ref, '') not like 'demo:%' for share;
  if not found then return 'ineligible'; end if;

  insert into public.order_feedback(order_id, customer_id, rating, comment)
  values (p_order_id, p_customer_id, p_rating, nullif(btrim(p_comment), ''))
  on conflict (order_id) do nothing;
  if not found then return 'submitted'; end if;
  return 'saved';
end $$;

create function public.read_order_feedback(p_page integer)
returns jsonb language sql stable security invoker set search_path = '' as $$
  select jsonb_build_object(
    'total', stats.total,
    'average', stats.average,
    'rows', (select coalesce(jsonb_agg(to_jsonb(f) order by f.submitted_at desc, f.order_id desc), '[]'::jsonb)
             from (select order_id, rating, comment, submitted_at from public.order_feedback
                   order by submitted_at desc, order_id desc offset (greatest(p_page, 0)::bigint * 25) limit 25) f)
  ) from (select count(*) as total, round(avg(rating), 2) as average from public.order_feedback) stats;
$$;

revoke all on function public.list_eligible_order_feedback(uuid),
  public.claim_order_feedback_prompt(uuid,uuid,text), public.submit_order_feedback(uuid,text,integer,text),
  public.read_order_feedback(integer) from public, anon, authenticated;
grant execute on function public.list_eligible_order_feedback(uuid),
  public.claim_order_feedback_prompt(uuid,uuid,text), public.submit_order_feedback(uuid,text,integer,text),
  public.read_order_feedback(integer) to service_role;
notify pgrst, 'reload schema';
commit;
