# Delivery routing · decision and change record

On 20 December 2026 the Owner approved isolated Option A+ implementation and testing, including optional staircase and apartment fields alongside the existing address box. This change reuses parts of closed PR #78. No release, service purchase, production changes or changes to configured prices were approved.

## Why this change is needed

At `baf3164`, a configured Google Distance Matrix request already specified driving. Without a key the server geocoded through OpenStreetMap and multiplied straight-line kilometres by 1.3. Both paths rounded before pricing. A 6,001 m drive could be free and 20,001 m could pass coverage. The effective Render key and the historical customer route remain unconfirmed.

## Behaviour to review

- Only the backend asks Google for a drive from Jalkasenkatu 7 to one delivery address. Use the street and house number with a 70xxx postcode in Kuopio. Accept spaces in the postcode. Preserve house letters and ranges. For example, both `Testikatu 7 B53, 70100 Kuopio` and `Testikatu 7, 70100 Kuopio, B 53` route to `Testikatu 7, 70100 Kuopio, Finland`. Keep the complete customer entry on the order and use the existing note for instructions.
- The form accepts saved addresses and inline units. Leave the optional fields empty for an address with a unit already included. Conflicting details, unknown localities, ambiguous house letters and unsupported formats require correction. The customer confirms the full address. Editing it invalidates the quote. A new address longer than 160 characters or beyond six saved entries is order-only. The order limit stays 200 characters.
- Require complete normalized address labels for both endpoints. A different spelling, postal locality or Google label format can reject a valid building. Check actual Finnish addresses before release. A route cannot verify an apartment or guarantee the same route as a particular Maps app search.
- Compare precise distances against the existing admin rules and offer limits. A gap from 6.0 to 6.1 means the higher band starts one metre after 6.0 when both rules apply to the weight and there is no explicit match. The same logic applies to the other consecutive tenths. Coverage still uses the larger of the configured radius and the farthest active priced zone.
- The cart API retains numeric provisional totals for compatibility. Updated checkout hides delivery totals and blocks Pay until a valid, in-range route is available. Older tabs may show provisional amounts. New checkout independently validates the route and total. Already-created payment attempts retain their original retry and reconciliation rules.
- Only simultaneous requests for the same address share a lookup. Completed results and failures expire immediately. Sequential quotes and checkout can increase billable requests compared with the old ten-minute cache. Check API quota, cost alerts and customer address disclosures before release. Do not log addresses, request URLs or keys.
- No changes to schema, payment provider, dependencies, admin settings or existing orders.

## Local evidence

Node 24, disposable local PostgreSQL 17 and simulated Google, Stripe and browser API responses. Never run database reset tests against a shared database.

| Directory | Command | Result |
| --- | --- | --- |
| backend | `ALLOW_TEST_DATABASE_RESET=1 TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:55488/kuopio_test npm test` | 240 passed, 0 failed, 0 skipped |
| backend | `npx tsc --noEmit` | Exit 0 |
| frontend | `npm run build && npm run typecheck` | 19/19 pages, exit 0 |
| frontend | `node --experimental-strip-types --test src/admin/*.test.mjs src/lib/*.test.mjs` | 55 passed, 0 failed |
| frontend | `npx playwright test scripts/catalogue.spec.mjs --workers=1` | 3 passed |

Run the browser regressions from frontend with Playwright Chromium. Use the PR checks for the final result of the checkout suite.

```sh
for suite in test-cart-summary test-order-workflows test-notify-browser test-website-notice test-order-feedback test-preorder-cutoff
do
  node --experimental-strip-types scripts/$suite.mjs || exit 1
done
```

The routing suite exercised seven offsets at each of seven boundaries, invalid inputs, key absence, rejected routes, malformed responses, timeout and retry. Checkout tests covered changed totals, a free delivery offer and pickup. A €10 basket at 8,800 m produced a €6 standard fee and €16 total. No walking or cycling request is made.

## Release blockers and rollback

**Not executed** — hosted preview, live Google routing, hosted Stripe test mode and independent review. Neither package defines a lint script. The backend uses TypeScript checking and has no separate production build script.

1. Privately verify the existing Google project permits Distance Matrix and the Render API has a restricted backend-only DELIVERY_DISTANCE_API_KEY including any linked groups. Never paste the key. If missing, stop and request separate configuration approval.
2. In an approved isolated preview with matching pricing, test a public destination in Google driving mode from the restaurant. Check the full origin and destination labels, then try a saved address, inline B53 and separate B and 23. Verify identical distance for the same building, one copy of the unit in the kitchen ticket and a fresh confirmation after edits. Compare raw route metres with the quote. Check the 8,800 m fixture without offers, 6,000/6,001 m and 20,000/20,001 m. Confirm standard fees of €6, €0/€5 and €10/blocked respectively.
3. Simulate an outage in isolation. Delivery must block with a retry, pickup must remain available. Restore routing and complete a Stripe test-mode checkout. Match the displayed total to the test session and one paid order after the verified webhook. Check discounts, preorders and retries.
4. Have a second reviewer inspect the diff and existing unpaid session recovery. Require green CI and explicit Owner approval outside ordering hours. Verify backend routing before serving the new frontend. Watch quote failures, Stripe totals and duplicate orders for 15 minutes.
5. If a critical check fails after an approved release, restore the previous frontend and API releases together and revert this PR. No database rollback is needed. The previous estimator and rounding risks return. Recheck pickup and delivery and reconcile in-flight payments without charging again.
