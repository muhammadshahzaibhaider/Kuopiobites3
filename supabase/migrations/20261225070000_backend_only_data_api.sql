begin;

set local lock_timeout = '5s';

-- Restaurant data is accessed by the server's service role. The browser uses
-- the Express API, which checks session scope, roles, CSRF and request limits.
alter table public.categories enable row level security;
alter table public.item_toppings enable row level security;
alter table public.menu_items enable row level security;
alter table public.staff_users enable row level security;
alter table public.todays_special enable row level security;
alter table public.toppings enable row level security;
alter table public.translation_strings enable row level security;

revoke all on table
  public.activity_log, public.cart_items, public.categories,
  public.customer_favorites, public.customers, public.item_toppings,
  public.menu_items, public.newsletter_subscribers, public.order_feedback,
  public.order_feedback_prompts, public.order_items, public.order_refunds,
  public.orders, public.promotions, public.reservations, public.shop_settings,
  public.staff_users, public.stripe_events, public.todays_special, public.toppings,
  public.translation_strings, public.website_notice
from public, anon, authenticated;

-- Column grants survive a table-level REVOKE.
revoke update (status) on public.orders from public, anon, authenticated;
revoke all on sequence public.activity_log_id_seq from public, anon, authenticated;

notify pgrst, 'reload schema';
commit;
