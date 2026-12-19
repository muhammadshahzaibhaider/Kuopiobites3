# Delivery routing · decision and change record

On 19 December 2026 the Owner approved an isolated driving-distance fix and review. No release, service purchase, production changes or changes to configured prices were approved.

## Why this change is needed

At `baf3164`, a configured Google Distance Matrix request already specified driving. Without a key the server geocoded through OpenStreetMap and multiplied straight-line kilometres by 1.3. Both paths rounded before pricing. A 6,001 m drive could be free and 20,001 m could pass coverage. Four observed quotes matched the estimator. The effective Render key and the historical customer route remain unconfirmed.

## Behaviour to review

- Only the backend asks Google for a drive from Jalkasenkatu 7 to one delivery address. Require a contiguous 70xxx postcode, letters and a number outside the postcode. This rejects some incomplete or unnumbered addresses. A successful route alone cannot guarantee that Google matched the intended doorstep.
- Compare precise distances against the existing admin rules and offer limits. A gap from 6.0 to 6.1 means the higher band starts one metre after 6.0 when both rules apply to the weight and there is no explicit match. The same logic applies to the other consecutive tenths. Coverage still uses the larger of the configured radius and the farthest active priced zone.
- The cart API retains numeric provisional totals for compatibility. Updated checkout hides delivery totals and blocks Pay until a valid, in-range route is available. Older tabs may show provisional amounts. New checkout independently validates the route and total. Already-created payment attempts retain their original retry and reconciliation rules.
- Only simultaneous requests for the same address share a lookup. Completed results and failures expire immediately. Sequential quotes and checkout can increase billable requests compared with the old ten-minute cache. Check API quota, cost alerts and customer address disclosures before release. Do not log addresses, request URLs or keys.
- No changes to schema, payment provider, dependencies, admin settings or existing orders.

## Local evidence

Node 24, locked dependencies, isolated PostgreSQL 17, simulated Google, Stripe and browser API responses. Only run the database command against a disposable local test database.

| Directory | Command | Result |
| --- | --- | --- |
| backend | `ALLOW_TEST_DATABASE_RESET=1 TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:55439/kuopio_test npm test` | 237 passed, 0 failed, 0 skipped |
| backend | `npx --no-install tsc --noEmit` | Exit 0 |
| frontend | `NEXT_TELEMETRY_DISABLED=1 npm run build && npm run typecheck` | 19/19 pages, exit 0 |
| frontend | `node --experimental-strip-types --test src/admin/*.test.mjs src/lib/*.test.mjs` | 55 passed, 0 failed |
| frontend | `npx --no-install playwright test scripts/catalogue.spec.mjs --workers=1 --output=../../fix-catalogue-results` | 3 passed |

Browser commands from frontend, with a local Chromium executable. Each of the six scripts exited 0. The mobile cart test printed `PASS unverified delivery blocks Pay, retry quotes €6, address edits and 20.001 km block, pickup recovers`.

```sh
export PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH="$(realpath ../../browser-test/chromium)" NEXT_TELEMETRY_DISABLED=1
for suite in cart-summary website-notice order-workflows preorder-cutoff notify-browser order-feedback; do
  timeout 240s node --experimental-strip-types scripts/test-$suite.mjs
done
```

The routing suite exercised seven offsets at each of seven boundaries, invalid inputs, key absence, rejected routes, malformed responses, timeout and retry. Checkout tests covered changed totals, a free delivery offer and pickup. A €10 basket at 8,800 m produced a €6 standard fee and €16 total. No walking or cycling request is made.

## Release blockers and rollback

**Not executed** — hosted preview, live Google routing, hosted Stripe test mode and independent review. Neither package defines a lint script. The backend uses TypeScript checking and has no separate production build script.

1. Privately verify the existing Google project permits Distance Matrix and the Render API has a restricted backend-only DELIVERY_DISTANCE_API_KEY including any linked groups. Never paste the key. If missing, stop and request separate configuration approval.
2. In an approved isolated preview with matching pricing, test a public destination in Google driving mode from the restaurant. Compare raw route metres with the quote. Check the 8,800 m fixture without offers, 6,000/6,001 m and 20,000/20,001 m. Confirm standard fees of €6, €0/€5 and €10/blocked respectively.
3. Simulate an outage in isolation. Delivery must block with a retry, pickup must remain available. Restore routing and complete a Stripe test-mode checkout. Match the displayed total to the test session and one paid order after the verified webhook. Check discounts, preorders and retries.
4. Have a second reviewer inspect the diff and existing unpaid session recovery. Require green CI and explicit Owner approval outside ordering hours. Verify backend routing before serving the new frontend. Watch quote failures, Stripe totals and duplicate orders for 15 minutes.
5. If a critical check fails after an approved release, restore the previous frontend and API releases together and revert this PR. No database rollback is needed. The previous estimator and rounding risks return. Recheck pickup and delivery and reconcile in-flight payments without charging again.
