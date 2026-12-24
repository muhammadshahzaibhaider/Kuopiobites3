# Kuopio Bites maintenance mode

## Decision and change record · 24 December 2026

Owner approved an isolated seven-file draft PR for a bilingual page and a backend stop on new purchases. No production action approved. Base main bf64de3. The reported outage and live Render configuration were not inspected.

- Frontend serves HTML before the shop starts. It uses bundled contacts and local branding. Hours are omitted because staff can change them. The language switch opens the homepage in the selected language and drops any sensitive query string.
- Only the exact server environment value `MAINTENANCE_MODE=true` enables the switch. Missing or `false` keeps normal operation. Set it separately on each service. No browser-visible variable, database switch or automatic recovery.
- The API blocks new checkout and demo-order POSTs before authentication or database access. The browser's existing store-closure check moves updated visible customer tabs to maintenance on the next check (normally 30 seconds, or on refocus). Pre-release tabs can still show old screens. They cannot initiate checkout through a guarded server. Other API operations, including reservations, are outside this order guard.
- The admin gate and the existing Stripe success return to `/track` with an order ID stay reachable. The return still checks the session or customer server-side. The link alone cannot confirm payment. Database-dependent operations may still fail during an outage. Existing Stripe sessions and in-flight requests can complete. Reconcile them before reopening. Never ask a customer to pay twice.

## Deploy card · owner action only after separate approval

1. Outside ordering hours, record both existing deploy IDs, health paths and previous switch values. Confirm the actual service roots are `frontend/` and `backend/` and both use the reviewed commit. Stop if the root instead points to the retired copy. Check auto-deploy before any merge.
2. Check Settings → Health Check Path. The frontend homepage intentionally returns 503. A check on `/` can prevent activation. Verify a separate local asset such as `/logo.png` returns 200 if using it as a frontend check. The backend `/api/health` reads Supabase. If it fails, do not assume a new backend deploy will go live. Resolve the health check with the owner before proceeding. Do not silently weaken monitoring.
3. First deploy the approved code to both services with the switch off in staging. Verify test credentials and fixture-only data. Check the standalone build includes `public` and `.next/static`. Repeat the checks below. Production requires its own approval and a verified window.
4. To activate after installation, open the Render dashboard → backend service → Environment → Edit. Set `MAINTENANCE_MODE` to `true`. Choose Save and deploy using the existing build. Wait for Live. Repeat on the frontend. Saving without deploying leaves existing processes unchanged. The new runtime setting requires a fresh process on each service, without a source change. If a service fails, treat the protection as partial.
5. Check the public notice and links. Watch both deploys, unexpected errors, new orders, pending payments, Stripe delivery failures and kitchen notifications for 15 minutes. Expected storefront 503s are separate from payment or staff errors.
6. To reopen, verify database reads, authentication, settings, kitchen and outstanding payments first. In staging confirm checkout with Stripe test mode only. With owner approval set the frontend to `false` first, verify normal pages while the API still blocks purchases, then set the backend to `false`. Use Save and deploy each time. Confirm Live on both and refresh an old tab. Watch the same indicators for 15 minutes.

## Two-minute staging check

1. With both switches on open `/` and `/order` on phone and desktop. Expect the notice, working EN/FI switch, phone, email, Maps and three social destinations. No order controls. Check browser Network for 503, Retry-After 300 and no-store. No shop API calls on the notice.
2. Resume an existing customer tab. Expect the notice at its next closure check. Verify both order POSTs return maintenance 503 using isolated fixtures. Confirm staff login is still enforced. Check a previously started Stripe test session can return and reconcile once when dependencies are healthy.
3. Turn both switches off as above. Refresh the same URL. Expect the normal shop, original cart and no cached maintenance response.

## Rollback card

If the notice breaks staff access, confirmations or the normal store, stop the rollout. Keep checkout closed while the outage persists. Restore the previous frontend deployment first if needed. Roll back a faulty backend only with an alternative ordering stop or after verified recovery. In Render → Events select the recorded working deploy and Rollback, then verify the actual environment values separately. In GitHub revert the merged PR through a reviewed revert PR so a future deploy cannot reintroduce it. No database rollback. Recheck pending payments and kitchen tickets.

## Reproduce locally

Use Node 24, the locked dependencies and Chromium. Only use disposable local fixtures.

```sh
cd backend
npm ci
npm test
node --import tsx --test src/maintenance.test.mjs
npx tsc --noEmit
cd ../frontend
npm ci
node --experimental-strip-types --test src/admin/*.test.mjs src/lib/*.test.mjs
npx playwright test scripts/catalogue.spec.mjs --workers=1
NEXT_TELEMETRY_DISABLED=1 NEXT_PUBLIC_API_BASE_URL=http://127.0.0.1:49702 npm run build
npm run typecheck
node scripts/test-maintenance.mjs
node --experimental-strip-types scripts/test-order-workflows.mjs
node --experimental-strip-types scripts/test-cart-summary.mjs
node --experimental-strip-types scripts/test-website-notice.mjs
npm run test:ring:browser
```

Reserve loopback ports 49701 and 49702 for the maintenance test. Leave 49702 offline. Set `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` for a custom browser and `KB_SHOTS` for a screenshot directory. The default backend suite skips database cases unless the project's disposable CI PostgreSQL fixture is configured. The new backend test runs separately from the existing test glob.

## Independent review request

Compare all seven files against bf64de3. Try direct API aliases, open tabs before and after the release, failed rewrites, payment redirects and forged return links, webhook signatures, cookie ownership, logout, protected staff operations and stale caches. Verify no new charge can start with the switch on and pending orders reconcile once. Confirm no customer data is embedded in maintenance HTML. Report blockers with file, line and reproduction. Require evidence from staging and an independent reviewer before release.
