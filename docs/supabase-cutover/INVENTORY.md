# Current Supabase inventory (saved for cutover)

Captured from live project `smepqrsngxgiefsvllqq` while DB still answered SQL.  
**No passwords, API keys, SMTP secrets, Google secrets, or customer emails/phones are stored here.**

## Project
- Ref: `smepqrsngxgiefsvllqq`
- Region: `ap-south-1` (Mumbai)
- Postgres: 17
- Org slug: `pxckhvyelpudeqxwvicm`
- Status at capture: **DB healthy; Auth + REST reported UNHEALTHY** (consistent with plan-limit problems). Storage healthy.

## Applied migrations (production order)
1. `20261005000000` kuopio_bites_schema
2. `20261005120000` stripe_events
3. `20261005130000` customer_operations
4. `20261017051310` admin_overhaul
5. `20261126070646` stripe_checkout_integrity
6. `20261126070713` bug002_payment_acceptance
7. `20261126090436` audit_privacy_status
8. `20261126090809` checkout_reliability
9. `20261126090823` reward_redemption_threshold
10. `20261127113927` checked_settings_save
11. `20261129190307` website_notice
12. `20261204121617` store_closure
13. `20261204121622` payment_recheck
14. `20261204121627` accept_and_prepare
15. `20261204143915` order_feedback

Repo SQL lives under `supabase/migrations/`. Replay **this order** on the new project before importing Drive data.

## Tables (exact counts)
| table | rows |
|---|---|
| categories | 30 |
| menu_items | 175 |
| toppings | 32 |
| staff_users | 1 |
| shop_settings | 1 |
| website_notice | 1 |
| promotions | 1 |
| customers | 66 |
| auth.users | 66 |
| orders | 70 |
| order_items | ~108 |
| order_feedback | 5 |
| order_feedback_prompts | 42 |
| cart_items | ~54 |
| customer_favorites | 1 |
| newsletter_subscribers | 1 |
| stripe_events | ~99 |
| activity_log | ~977 |
| reservations | 0 |
| order_refunds | 0 |
| storage.objects | 7 |

## RPCs / functions to recreate
accept_and_prepare, add_cart_line, apply_settings_changes, apply_settings_changes_checked, claim_order_feedback_prompt, claim_payment_checks, compare_private_settings, create_checkout_order, create_order, erase_customer, guard_closure_write, guard_order_closure, guard_reservation_slot, list_eligible_order_feedback, mutate_walkin_claim, orders_status_requires_paid, preserve_private_settings, process_stripe_checkout_event, read_order_feedback, record_order_refund, rls_auto_enable, set_delivery_enabled, set_store_closure, submit_order_feedback

## Triggers (must exist after restore)
- orders: `orders_status_requires_paid`, `guard_order_closure`, `audit_direct_write`, `set_updated_at`
- shop_settings: `preserve_private_settings`, `guard_closure_write`, `audit_direct_write`, `set_updated_at`
- reservations: `guard_reservation_slot`
- customers: `stamp_consent`
- activity_log: no-change / no-truncate

## Storage
- Bucket `menu-images` — public, 5 MB, mime webp/jpeg/png
- 7 objects
- Policies: owner/manager list/upload/replace/delete on `storage.objects`

## shop_settings.extra keys (values not copied)
catMeta, offCats, special, catOrder, offItems, platforms, headerLogo, itemImages, offOptions, orderStreak, toppingList, toppingMeta, orderStreaks, deliveryRules, deliveryEnabled, hideUnavailable, readyTimeMinutes, orderStreakClaims

`orderStreaks` / `orderStreakClaims` are private reward state — restore from Drive dump, not from a public SELECT.

## Auth settings to copy by hand (dashboard, no secrets in git)
- site_url: `https://kuopiobites.fi`
- extra redirects: `https://www.kuopiobites.fi/**` plus any Vercel preview hosts
- email signup ON, **confirm email ON** (`mailer_autoconfirm` false)
- Google provider ON — add **new** callback `https://<NEW_REF>.supabase.co/auth/v1/callback` in Google Cloud
- SMTP: `smtp.hostinger.com` port **465**, user `info@kuopiobites.fi`, sender name Kuopio Bites — paste Hostinger mailbox password only in the new dashboard
- Edge functions: **none**
- Vault secret names: `SUPABASE_DB_URL` (value not stored here)

## Env to swap after new project exists
Render API + Vercel frontend:
- `SUPABASE_URL`
- `SUPABASE_ANON_KEY` / publishable
- `SUPABASE_SERVICE_ROLE_KEY`  
Do not change Stripe keys, public web URL, or CSRF unless the new project requires it.

## Edge functions
None.

## Not in this folder (on purpose)
- Customer PII, order contacts, reward claim JSON
- SMTP / Google / service-role secrets
- Full SQL data dump (use the Drive backup the owner already uploaded)
