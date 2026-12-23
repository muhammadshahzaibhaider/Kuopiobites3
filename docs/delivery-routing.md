# Delivery routing and address verification

## Decision and scope

20 Dec 2026 — Owner chose the existing address box plus optional staircase and apartment fields.
23 Dec 2026 — Owner authorized isolated OSRM implementation and tests on draft #80.
No release, new service, purchase, production configuration, schema or data changes authorized.

The deployed backend at `baf3164` uses a straight-line estimate multiplied by 1.3 when no Google key is configured. It rounds to tenths before pricing. This draft replaces both that estimate and the earlier draft's Google integration. A missing service blocks new delivery payments. **Do not release unconfigured.**

## Configuration contract

- Set server-only `DELIVERY_GEOCODER_URL` to an approved Nominatim-compatible base URL. The server appends `search` and requests jsonv2 with address details. Use `DELIVERY_OSRM_URL` for an approved OSRM car service base URL. The server appends `route/v1/driving/{origin};{destination}`. Use HTTPS, or a single-label private service hostname over the internal network. Optional separate Bearer credentials are `DELIVERY_GEOCODER_TOKEN` and `DELIVERY_OSRM_TOKEN`. No credentials in URLs. Never use public demonstration endpoints.
- Verify the provider actually runs a car graph. The URL alone does not establish which profile was used to build the data. Confirm car restrictions, map freshness, Finland coverage and service limits. Confirm the dispatch entrance at Jalkasenkatu 7 with the restaurant. The existing point (62.83957, 27.64510) is about 13 m from the mapped building centre. Accept road snaps within 50 m of the shop and 100 m of the destination. Check entrances and access roads on a preview.
- Review processing region, retention, logging, subprocessors and commercial terms. Geocoding receives the building. Routing receives coordinates. Disable request URL logging upstream. Do not send apartment numbers, phone numbers, delivery notes or customer identities. Retain OpenStreetMap attribution and check the selected provider's attribution requirements.
- Allow 2.2 seconds per external request. Retry 502/503/504 once after 150 ms unless Retry-After is set. No automatic retries on 429, timeout or malformed data. Share an in-flight lookup per building, cap concurrency at 32 per process and reuse successful quotes for two minutes (500 hashed keys, no saved address or unit). New checkout bypasses completed cache entries. A failed refresh discards the old result. Check latency and load before release.

## Critical paths

- The current checkout accepts 70xxx Kuopio addresses, spaced postcodes, house suffixes and ranges. Example: `Testikatu 7 B53, 70100 Kuopio` and `Testikatu 7, 70100 Kuopio, B 53` use the same building. A house such as 7B remains distinct. Put instructions in the note. Conflicting unit entries, unsupported formats, missing house numbers or inconsistent map labels require correction. Confirm the complete address after changes. An address longer than 160 characters or beyond six saved entries remains order-only. The order limit is 200.
- The address is stored using the existing order field. Existing account, order details, tracking, kitchen alerts and receipt readers continue using that string. No apartment directory or automatic verification of the individual flat is implied.
- POST /api/cart/price keeps line-level validation. Its numeric totals are provisional until a verified route is within coverage. Checkout hides provisional fees, VAT and totals. Previously opened clients may still show provisional amounts. POST /api/checkout/session checks the server route, configured offers, weight, coverage, subtotal, discounts and reviewed total before creating a new order. Already reserved attempts keep their original recovery rules. Pickup skips routing.
- Price by the unrounded road distance. An explicit matching rule has priority. Bridge a single tenth between otherwise applicable active weight and distance rules. Example: 6,000 m remains free and 6,000.1 m enters the next band if that band starts at 6.1. Intentional wider gaps retain the configured flat fee. Coverage still uses the larger of radius and highest active price band.
- No dependency, provider payment code, database, authorization, admin pricing or deployment changes.

## Local regression evidence

Node 24, PostgreSQL 17 disposable local database, mocked Stripe and browser API responses. No production orders. Never enable reset on a shared database.

| Directory | Command | Result |
| --- | --- | --- |
| backend | `ALLOW_TEST_DATABASE_RESET=1 TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:55488/kuopio_test npm test` | 243 passed, 0 failed, 0 skipped |
| backend | `npx tsc --noEmit` | exit 0 |
| frontend | `node --experimental-strip-types --test src/admin/*.test.mjs src/lib/*.test.mjs` | 55 passed |
| frontend | `npx playwright test scripts/catalogue.spec.mjs --workers=1` | 3 passed |
| frontend | `npm run build` and `npm run typecheck` | 19 pages, 347 EN/FI keys, exit 0 |

In frontend with a working Chromium executable, all six suites exited 0:

```sh
export PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=/tmp/chromium
for suite in test-cart-summary test-order-workflows test-notify-browser test-website-notice test-order-feedback test-preorder-cutoff
do
  node --experimental-strip-types scripts/$suite.mjs || exit 1
done
```

## Release gates and rollback

1. Keep this draft unmerged. The external comparison missed the 95% target. Two public addresses in the 30-route sample failed strict building checks. Verify postcode conflicts and multiple buildings with a production-suitable geocoder. Do not weaken checks to inflate success rates.
2. With separate approval, configure an isolated preview. Repeat the comparison using the actual providers. Check real car routes, slow requests, failures, saved addresses, B53/B 53, separate B and 23, pickup and discount changes. Verify 6,000/6,001 m and 20,000/20,001 m. Confirm one complete ticket after a hosted Stripe test-mode webhook, retry and payment reconciliation. Hosted tests and independent review remain outstanding. No lint scripts are defined.
3. Require a fresh independent review and green checks. Only after separate owner approval outside ordering hours, verify the backend before serving the updated frontend. Observe new quote failures, checkout totals, webhooks and kitchen tickets for 15 minutes.
4. If a critical regression occurs restore both prior Render releases, revert the PR, verify pickup and delivery, and reconcile pending sessions without charging twice. No database rollback. The old estimation risk returns.
