-- Keep publishing off the settings row used by checkout and reward transactions.
create table public.website_notice (
  id boolean primary key default true check (id),
  version uuid not null,
  configuration jsonb not null check (jsonb_typeof(configuration) = 'object')
);

alter table public.website_notice enable row level security;
revoke all on table public.website_notice from public, anon, authenticated;
grant select, insert, update on table public.website_notice to service_role;
