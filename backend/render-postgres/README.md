# Kuopio Bites · Render PostgreSQL checkout rehearsal

**24 December 2026 · Test only · Do not deploy**

The owner authorized a free Frankfurt test database and a separate backend branch. This branch adds a server-side PostgreSQL checkout adapter plus a disposable test harness. It leaves the current Express handlers, frontend, environment and existing package manifests unchanged. The local tests use the repository's SQL procedures and Stripe webhook verifier. No account, payment, order or other customer data has been imported. No live switch is included.

## Integration boundary

- Baseline on 43a82d4 uses the Supabase SDK to reserve orders, bind checkout sessions and persist Stripe events. A PostgreSQL URL alone cannot replace this SDK. This module needs an injected server-side PostgreSQL connection. The nested package isolates the pg driver until integration is separately tested.
- Call reserve only with the authenticated customer's server-resolved UUID and the validated, server-priced payload built in backend/src/server.ts. Never forward a client body. The database procedure handles concurrent attempt IDs, capacity, reward and closure checks. The adapter requires pending payment and returns the stored ID on a matching retry.
- Call bind only with the session ID obtained from the existing server Stripe client for that order. A conflicting session, customer or cancelled pending order must fail. The caller still needs the existing idempotency and provider recovery logic.
- Pass the raw webhook buffer, signature, configured secret, provider client and refund callback to webhook. The shared verifier checks the signature and retrieves the canonical session before applying a payment. Database errors must reach the retry handler. The browser must never confirm a payment.
- No new HTTP route, production feature switch, database policy, database migration or deployment is included. The SQL dependencies include public.orders, order_items, shop_settings, cart_items, stripe_events and the checkout, payment and acceptance procedures. Use neither fixture SQL nor its privileged service_role for a Render deployment.

## Local test instructions and evidence

Use a non-root Linux environment with Node 24, npm, initdb and pg_ctl from PostgreSQL 17 on PATH. Install the existing backend dependencies first. The nested tests run with the backend's tsx and Stripe packages. Only the local setup role executes the disposable schema fixtures. The test worker uses the repository's service_role fixture, which bypasses row-level policies. Denied procedure grants are checked separately. Testing a least-privilege runtime login is still required.

From backend/render-postgres with the test dependencies cached, the following commands were run on the selected repository snapshot.

```sh
npm ci --offline --ignore-scripts --no-audit --no-fund
node --check checkout.mjs
node --check checkout.test.mjs
npm test
```

Omit --offline on a clean machine without the npm cache. The test creates a password-protected cluster on a random loopback port. It verifies the data directory and address before loading any fixtures. It stops and removes the cluster afterward. No Render, Supabase or Stripe credentials are needed. The Stripe SDK generates and verifies local test signatures. The canonical session retrieval is simulated.

Selected output from the run follows.

```text
ℹ PostgreSQL 17.11 on loopback
ℹ 19 repository migrations loaded
ℹ tests 11
ℹ suites 0
ℹ pass 11
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
```

The count includes one enclosing test and ten individual scenarios. A separate local rehearsal runner invoked the repository database suite with bash run.sh suite in the earlier isolated workspace. Its underlying command was node --import tsx --test test/stripe-checkout-database.test.mjs from the backend directory against a different disposable database. Never direct the fixture suite at a hosted instance.

```text
ℹ tests 42
ℹ suites 0
ℹ pass 42
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
```

## Remaining work and rollback

**NOT EXECUTED** on hosted infrastructure. The free database reported available in Frankfurt, with external access blocked. The Render read-only query could not connect. No network access was opened. Test from an isolated service in the same workspace and region with a private connection and synthetic data. First validate SELECT 1, the PostgreSQL version, privileges, schema and role support. Never grant a privileged role to the website just to get a test to pass.

Before any cutover, prepare and test the target schema, least-privilege roles and RLS. Integrate independent authentication, OAuth, email, storage, the rest of the application and these checkout operations together in staging. Confirm order totals, retries, expiry, refunds, notifications and kitchen access with Stripe test mode. Check restore, backups, EU processing terms, a durable hosting plan, reconciliation and rollback. Full build, lint, browser, live Google, email, Stripe sandbox and independent review were not executed for this branch.

Rollback for this rehearsal requires leaving the branch unmerged. No live route or data needs reversing. The free test database is separate and expires after 30 days. Never rely on it as the only copy.

## Independent review pack

Compare the branch against 43a82d4. Confirm only the five files in this directory changed. Run the commands above, then try to disprove the following properties using synthetic accounts.

1. Reused checkout attempts produce a single customized order. A changed payload or wrong customer is rejected.
2. The customer cannot choose prices or mark an order paid. Review the caller contract separately since the HTTP integration remains outstanding.
3. Invalid signatures, inconsistent canonical sessions, amount changes, expiry and callback replay cannot authorize the wrong kitchen ticket.
4. Failures preserve provider retry behavior. Check competing sessions, late payments, refunds, checkout cancellation and stale order recovery.
5. Inspect the difference between fixture privileges and available Render permissions. Require real denied-access tests before any hosted import.

Record failures with specific inputs and observed results. This self-review is not independent evidence. Do not merge or deploy this rehearsal.
