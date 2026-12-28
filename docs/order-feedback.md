# Order feedback decision and release notes

The approved scope covers private ratings and comments for a customer's own paid, completed orders, optional reminders, order-history entry, and an owner-only dashboard. Checkout, confirmation, fulfillment, notifications, public reviews and additional dependencies are excluded.

Acceptance criteria

- An eligible customer can dismiss the prompt, submit a 1–5 rating with at most 500 characters of optional feedback, or open the form from Order History. A browser session can receive one automatic prompt. The first display and three subsequent reminders are counted across devices. Historical paid, completed orders are eligible.
- The browser defers automatic prompts during ordering, sign-in and other critical interactions. It checks on an eligible page and polls once per minute while visible to detect completion. Customer account and order tracking stay usable during a feedback outage.
- Customer identity comes from the verified session. The API and PostgreSQL reject foreign, non-completed, unpaid, demo and duplicate submissions. Refunds after submission retain historical feedback. Customer erasure cascades to feedback and reminder data.
- The owner sees the global average and count and can page through individual ratings, comments, order references and submission dates in English or Finnish.

Impact and file plan

| Area | Files and reason |
| --- | --- |
| API | backend/src/server.ts registers the feedback routes using existing customer, owner and CSRF guards. Backend/src/order-feedback.ts implements schemas and RPC calls. |
| Database | A new order_feedback migration adds two private-to-the-backend tables, bounded prompt claims, atomic eligibility and submission, and owner-only API data functions. Existing orders and customer deletion behavior are read and referenced by foreign keys. No order trigger or order status write changes. The matching rollback script is under supabase/rollback. |
| Customer | frontend/src/app/layout.tsx mounts the independent feedback provider. frontend/src/components/OrderFeedback.tsx implements the prompt, session behavior and form. frontend/src/app/account/page.tsx adds the per-order action. |
| Owner | frontend/src/app/admin/page.tsx adds owner navigation. frontend/src/admin/order-feedback.tsx displays the paginated inbox. |
| Localization | frontend/src/lib/i18n.tsx adds English and Finnish feedback text. |
| Verification | backend/test/order-feedback.test.mjs covers authenticated HTTP routes. backend/test/stripe-checkout-database.test.mjs adds real SQL scenarios to the existing disposable database runner. frontend/scripts/test-order-feedback.mjs exercises the built application in Chromium. This document records the decision and rollout. |

Baseline commit 40f02e7. The existing fulfillment suite uses real PostgreSQL and simulated Stripe. The pre-change backend suite passed 198 tests and the frontend unit suite passed 31. Order History currently renders the existing 50-order account response. Completion remains manually set by staff. The prior release audit also passed browser order and ringtone checks.

Rollout requires approval. Apply the additive migration to the intended environment, deploy the matching API and frontend, and check a completed fixture order, a foreign-order rejection and owner visibility. Roll back the application first. The SQL rollback drops the RPCs and revokes the service role’s table access. Tables remain protected with RLS. Reapplying the migration restores access while retaining feedback and visit limits. Keep or export that data according to retention policy before any follow-up cleanup.

## Verification on the feature branch

- Backend `npm test` against the disposable PostgreSQL 17 fixture returned `tests 205`, `pass 205`, `fail 0`, `skipped 0`. The four feedback HTTP cases also passed with `node --import tsx --test test/order-feedback.test.mjs`. This exercised CSRF, verified-session identity, validation, duplicate handling and owner-only reads.
- The local PostgREST integration exercised the four new RPCs. It confirmed visit deduplication, a single stored rating/comment, no successive claim after submission, and owner totals. The PostgreSQL suite covered four total prompts, concurrent claims and submissions, ineligible orders, direct role grants, customer erasure, global statistics across pages and rollback with retained submissions.
- Backend `npx --no-install tsc --noEmit` and frontend `npm run typecheck` exited 0. Frontend `npm run build` generated `19/19` static pages. `node --experimental-strip-types --test src/admin/*.test.mjs src/lib/*.test.mjs` returned `31` passes, and `npx --no-install playwright test scripts/catalogue.spec.mjs --workers=1` reported `3 passed`.
- Chromium ran `node --experimental-strip-types scripts/test-order-feedback.mjs`, `npm run test:ring:browser`, `node --experimental-strip-types scripts/test-order-workflows.mjs` and `node --experimental-strip-types scripts/test-website-notice.mjs` using fixture responses. The unchanged checkout and kitchen cases, all five tones, and the notice checks passed.
- The separate diff review checked unauthorized reads, order eligibility, competing sessions, concurrent submission, stale UI, order-route isolation, and rollback. It caught a roll-forward risk where archived feedback would stop suppressing reminders. The final rollback keeps the rows in place and restores the same data on reapplication.
- **NOT EXECUTED** Hosted staging with isolated Stripe and Supabase, physical kitchen-device audio, production smoke, and standalone lint (the packages declare no lint script). Before release, use an isolated staging customer and owner, complete a test-mode payment, mark it Completed, submit one rating, check that a second attempt is rejected, confirm owner-only visibility and revisit to verify the reminder stays suppressed.

## Owner feedback details decision · 2026-12-12

The Owner approved adding order-time contact details and ordered items to the private inbox. This change supersedes none of the customer eligibility or reminder rules. It requires no migration, backfill or new settings.

- `backend/src/order-feedback.ts` keeps the existing `read_order_feedback` call for totals, average and 25-row pages. A non-empty page adds one filtered read from `order_feedback` with nested `orders` and `order_items`. Both order and customer IDs must match. Only the contact name, email, item name snapshots, quantities and variant labels enter the optional `rows[].order` field. No profile, current menu, notes, phone, address or payment data is used.
- `frontend/src/admin/order-feedback.tsx` and `frontend/src/lib/i18n.tsx` display those values as plain text in English and Finnish. A dash means unavailable. The order contact may differ from the current account holder. Treat this information as private and use it only for the relevant feedback follow-up.
- The existing owner guard and no-store policy still apply. A missing, erased, invalid or mismatched link omits details. A failed lookup returns the original page, with retries disabled and a 2.5-second timeout for the extra read. The original feedback request retains its existing error and retry UI. Erasure takes effect on the next read. An already rendered page does not automatically refresh.
- `backend/test/order-feedback.test.mjs` covers authorization, batching, field selection, misassociation and failure isolation. `frontend/scripts/test-order-feedback.mjs` covers mobile rendering, literal text, languages, page changes, manager exclusion and the original customer workflow.

Local comparison against main `77a7064` used disposable PostgreSQL 17 and PostgREST 16.8 with 26 synthetic orders and one item per order. The 25-row JSON envelope grew from 2,617 to 5,692 bytes, one row from 145 to 268 bytes, and an empty page stayed at 43 bytes. No browser request was added. Production latency and payload size depend on the order contents and network.

Before release, check an older order and a new test-mode order on isolated staging. Compare contacts and quantities with the order, switch pages and languages, verify manager denial and confirm erased data stays absent. Roll back this enhancement by reverting its application commit and releasing the prior frontend and backend. **Do not run the original feedback SQL rollback for this change.**
