# Cart accuracy and customer summaries

## Independent-review follow-up · 17 December 2026

The owner approved two further cart recovery fixes in the existing PR. Session invalidation still clears the displayed account, cart, order history and forms immediately. It no longer deletes anonymous guest intentions or the matching account's recovery record. Guest actions receive stable IDs and are bound to the authenticated owner before hydration network reads. Actions that arrive during hydration are also bound to that owner; another account cannot replay them. Each account's uncertain-write journal is kept separately in this tab, and the exact transferred guest IDs are retired before writing or on explicit acknowledgment. No ambiguous increment is automatically retried.

The independent reviewer identified and re-reviewed the late-hydration ownership race. All changes are limited to the existing frontend store, recovery helper, browser regression and this decision record. No dependency, database schema, backend or Render configuration changes. Browser coverage exercises cross-tab sign-in, two independent accounts, partial preorder review after sign-out, interrupted hydration, and interruption between journaling and consuming guest intentions.

Recovery is browser-tab scoped, not a durable server transaction. The matching account can see its requested details after reauthentication; another account cannot see them through the application or submit them. Local session storage is not protection against someone with access to the same browser's developer tools, and notes remain there until review or tab closure. Do not use shared devices for sensitive notes. No migration was authorized. Hosted Stripe test-mode checkout and staged deployment/rollback remain release gates; do not substitute synthetic signatures or local PostgreSQL for those hosted checks.

Final local commands and results: `node --experimental-strip-types scripts/test-cart-summary.mjs` on Chromium (fixture API, production build) exited 0, including all new recovery tests and seven viewport widths. `node --experimental-strip-types --test src/admin/*.test.mjs src/lib/*.test.mjs`: 55 passed; catalogue Playwright: 3 passed; backend `npm test` with disposable PostgreSQL: 232 passed, none skipped. Both TypeScript checks, frontend production build, EN/FI coverage, preorder cutoff, kitchen/order workflows, feedback and notification browser tests passed. The local website-notice test still times out on the same admin navigation obstruction recorded against main. The actual backend signed-webhook route was tested with local Stripe SDK signatures, stubs and a disposable database: valid event paid once, redelivery duplicate, bad signature and tampered body rejected. No hosted payment or production order was executed.

## Follow-up audit fixes · 17 December 2026

The owner authorized changes only on PR #77 and chose manual review for uncertain saves. No database migration or production write. This section supersedes the original implementation notes and test counts below.

- Customer tabs receive a change signal without customer details. Invalidate in-memory data, local forms and in-flight work on sign-out, owner change or 401. Visibility checks revalidate the session. The API compares an optional expected owner against the authenticated principal and rejects mismatches. It never grants access from that header.
- Guest actions are queued separately from favorites. Match full selections, combine identical quantities, check every required line in the final response and record an owner-bound review before writing. A read failure now returns an API error. Uncertain writes remain blocked for review across refresh. Check again performs a read. Keep saved cart explicitly acknowledges the saved quantities. Re-add only missing products after review. A legacy import is marked before submission and retained until verification or acknowledgment. No automatic retry of ambiguous increments.
- The quote must correspond to the current cart, delivery inputs, language, promo and reward. The server calculates reward amounts and refuses changed totals for updated clients before creating an order or returning a stale open checkout URL. Paid retry reconciliation remains available. The quote must be current at submission, including after asynchronous profile and checkout preparation.
- Scope covers the store, recovery helpers, request transport, quote identity and API, cart drawer, checkout, EN/FI text, Express handlers and cart reads. Regression coverage includes the cart browser suite, quote identity, checkout route, and cart adapter tests. No packages, schema, Render settings, kitchen workflow, webhook or payment formula changes.

### Release decision

Hold merge. Both Render roots follow main. Deploy the API first when separately authorized and verify the expected-owner and changed-price guards before exposing the frontend. Automatic deployments may overlap, so confirm rollout control and rollback in isolation first. Older clients lack the new protections. On regression restore the previous frontend before reverting the API. No database rollback is needed.

Grouped additions remain sequential. The review step cannot guarantee exactly-once persistence across devices or reconstruct previously lost selections. Session recovery depends on browser storage. A confirmed lost response must be compared with current saved quantities. Do not resubmit the full group automatically. No live customer order, payment or production data was used.

### Local evidence

The commands below were rerun using the same disposable setup. Backend npm test returned 232 passed, 0 failed, 0 skipped. Frontend unit tests returned 55 passed and catalogue tests returned 3 passed. Production build generated 19 pages, 335 EN/FI keys. TypeScript checks passed. The isolated checkout harness used actual API handlers, PostgreSQL and a payment stub. A stale quote was rejected before creating a session. A legacy input of €30 still repriced to €34. The simulated paid ticket retained both notes and topping quantities. Repeated events preserved the new cart row. Injected read failure returned HTTP 500 while three rows remained saved.

Local Website Notice continues to time out on the same admin navigation obstruction as main. The hosted Stripe test-mode flow, isolated hosted login, rolling deployment and rollback were not executed. A separate reviewer should replay the partial preorder, failed import, delayed logout, account switch, stale quote, open checkout and duplicate event cases before release.

## Original decision and change record · 17 December 2026

Owner approved one review branch for the four cart defects, customer-visible details, accurate confirmations and isolated tests. Base `77a70643839f7e8d9c2b50c7af3fd52cf6f1a715`. No release authorization. No previous decision log was found. This is the local decision record for this feature.

| Verified finding | Change | Evidence |
| --- | --- | --- |
| Pizza selections and line notes bypass ordinary options. The old drawer and checkout omitted them. | Reuse one EN/FI details component in both views and the confirmation. Include builder picks, included and extra toppings, counts, regular choices, notes and slots. | PizzaSheet, ItemModal, CartDrawer, order page and CartLineDetails. Browser fixtures with double and triple toppings. |
| The old 100-character key ignored pizza, notes and time. A matching stored key increments only quantity. | Both Render roots derive the same versioned SHA-256 key from sorted raw choices, duplicate counts, item, variant, note and slot. Existing matching legacy keys are checked against the owner's stored row before reuse. New keys use 67 characters. | Cross-root identity tests, real local PostgreSQL RPC, mixed-version simulation. |
| The first same-size product could win over an exact price match. | Require a unique exact key, product and variant. Treat missing or ambiguous matches as invalid. Keep server price formulas intact. | Isolated baseline returned 10 instead of 12. Updated tests retain 12 and reject ambiguous quotes. Browser fixtures verify separate €36 and €14 lines. |
| A guest saw success before any save. A preorder add-on overwrote the first pending item. | Hold the main product and sides together until login. Serialize writes, wait for matching saved data, report failed saves, suppress stale receipts, and pause payment while writes are pending. | Guest regression failed on the old build with one success and zero writes. Chromium now covers replay, failed saves, two tabs and rapid edits. |

Only stored choices are displayed. A free-text note is a request, never a guaranteed ingredient removal. No invented add-on prices. Existing server line totals and discounts remain the price source. No additional requests to render the summary. A legacy-key add can require one ownership and configuration lookup. Recovery may read the cart once. The WhatsApp link still omits structured pizza selections and notes. Do not add private instructions to that URL without a separate privacy decision.

## Scope

- **Identity and storage.** Both `src/lib/cart-identity.ts` files live inside independent Render build roots. Backend `server.ts` parses before computing identity and uses Express-decoded route keys once. `supabase-cart.ts` checks owner and contents before accepting a legacy key. Same routes, session enforcement and database RPC.
- **Customer state.** Frontend `src/lib/store.tsx`, `cart-lines.ts`, and `i18n.tsx` handle saves, legacy imports, quote matching, translations and feedback. `components/ItemModal.tsx`, `PizzaSheet.tsx`, `PreorderSheet.tsx` defer success to the store. Favorites already reuse these sheets.
- **Display.** Frontend `src/components/CartLineDetails.tsx`, `CartDrawer.tsx`, `LoginGate.tsx`, `chrome.tsx` and `src/app/order/page.tsx` reuse the drawer, existing labels and live cart state. The confirmation holds item references and added quantities. A thumbnail width constraint leaves room for text.
- **Evidence.** Backend `test/cart-identity.test.mjs`, frontend `src/lib/cart-identity.test.mjs`, `scripts/test-cart-summary.mjs`, and this record. No dependencies, migrations, policies, hosting settings, payment provider, kitchen, discounts or delivery rules changed.

## Executed QA

Node 24.24.0, local PostgreSQL 17.12, Chromium 143, synthetic accounts and mocked network boundaries. Run each group from its service directory. Use only a disposable database for the backend database suite. The CI workflow provisions one. Local tests used an equivalent fresh loopback cluster with the repository fixtures and ordered migrations.

| Command | Observed result |
| --- | --- |
| Both roots · `npm ci --no-audit --no-fund --fetch-retries=1 --maxsockets=24` | Locked installs completed. No manifest or lockfile changes. |
| Backend · `npm test` with disposable database configured | Baseline 228 passed. Branch 229 passed, 0 failed, 0 skipped. Without a test database the baseline skipped 42. |
| Backend · `npx --no-install tsc --noEmit` | Exit 0 |
| Backend · `npm run security-check` with local mock settings and menu, API started via `node --import tsx src/server.ts` | Health, repricing, ignored legacy metadata and strict quote envelope passed. Separate order ownership check skipped. The sandbox disallowed the tsx CLI pipe on npm start. |
| Frontend · `node --experimental-strip-types --test src/admin/*.test.mjs src/lib/*.test.mjs` | Baseline 50 passed. Branch 54 passed, 0 failed, 0 skipped. |
| Frontend · `npm run typecheck`, `npm run check-i18n`, `npm run build` | Exit 0. 325 EN/FI keys. 19 static pages. Existing React 18 deprecation warning. |
| Frontend · `npx --no-install playwright test scripts/catalogue.spec.mjs --workers=1 --output=/tmp/qa-catalogue-output` | 3 passed |
| Frontend · `node --experimental-strip-types scripts/test-cart-summary.mjs` | Confirmed guest gate, successful and failed replay, quantity and removal, two tabs after refresh, mixed legacy and builder rows, notes, counts, translated summary and separate prices. Drawer and checkout checked at 320, 375, 390, 430, 768, 1024 and 1440 pixels. |
| Frontend · `node --experimental-strip-types scripts/test-preorder-cutoff.mjs` | Open sheet drops the expired Sunday. |
| Frontend · `node --experimental-strip-types scripts/test-order-workflows.mjs` | Passed fixture payment return, closure, kitchen, outage, order transitions and staff session cases. |
| Frontend · `node --experimental-strip-types scripts/test-order-feedback.mjs` and `node --experimental-strip-types scripts/test-notify-browser.mjs` | Passed feedback and audio/CSP scenarios. |
| Frontend · `node --experimental-strip-types scripts/test-website-notice.mjs` | **Failed on both base and branch.** At Enable notice the admin navigation intercepted the pointer for 8 seconds. No admin edits. |
| Repository · `git diff --cached --check` | Exit 0 |

Browser runs used PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=/tmp/chromium. The new script accepts an optional CART_SCREENSHOTS directory. Existing Next standalone startup warning was observed. No configured lint script was found.

Additional isolated checks used the actual add_cart_line RPC with concurrent inputs in a temporary cluster. With test table grants, the owner's read, update and delete succeeded. A second identity could neither see nor change those rows. These checks establish local behavior only.

| Selection keys and storage adapter | Three additions with notes A, B, A |
| --- | --- |
| Previous / previous | A × 3, reproduced defect |
| Previous / updated | A × 2, B × 1 |
| Updated / previous | A × 2, B × 1 |
| Updated / updated | A × 2, B × 1 |

This simulation used the original key expression and both versions of the actual storage adapter against a synthetic RPC. It does not reproduce a rolling Render deployment. An old browser can still display stale or incomplete details until refreshed. Returning both services to the old build restores the original defect. Previously merged details cannot be reconstructed.

## Release gate and independent review pack

**Hold merge.** Review the PR Files changed tab against the base. The author's review is not independent. Check legacy row equivalence, quote ambiguity, session transitions, response ordering and the database cleanup dependency on key and quantity. Multiple preorder writes are sequential, not atomic. If one fails, check the saved cart before trying again. Legacy imports and pending increments are not blindly retried after an uncertain response. An interrupted request needs verification. Cross-tab changes are checked after reload, not live broadcast.

**Reviewer prompt**

> Independently review this complete diff against main. Try to make different notes or toppings merge, identical choices split, a stale response overwrite another session, a failed save show success, or a quote attach to the wrong line. Test an old cart and a legacy browser during each rollout and rollback order. Exercise two-tab quantity changes, partial preorder persistence, lost responses, discounts, paid cleanup and kitchen details. Check privacy in URLs and logs. Give file and line evidence, exact reproduction steps and a release decision.

**NOT EXECUTED** on hosted staging or live accounts. Before release, use a separate preview with synthetic customers and Stripe test mode. Add two equally sized pizzas with different toppings and notes, one meal with a drink, and a guest preorder with a side. Confirm reload, quantity and removal affect the intended line. Test both languages and a narrow screen. Interrupt login and cart writes. Check the cart against the quote, test checkout, verified webhook, kitchen ticket and cart cleanup. Repeat with the other account and an older tab. Validate pickup, delivery, rewards and preorder restrictions. Do not merge if any order, payment, ownership or price inconsistency remains.

## Deployment and rollback cards

After separate release approval, confirm a time outside ordering hours and record the current live deploy IDs of Kuopiobites3-1 and kuopiobites-api. Both track main with automatic deployment. In GitHub verify the reviewed head and checks before the Owner merges. In Render watch both Events pages for the intended commit and Live status. Do not force simultaneous deploys. Use staging for test payments. For 15 minutes check public menu availability, error rates on cart and quote routes, existing order transitions, kitchen freshness and payment callbacks without logging customer details.

On lost selections, wrong totals, broken login, checkout failure or missing paid tickets, roll back the affected Render service to its recorded previous live deployment first. If both are affected, restore both. Verify automatic deploy settings after rollback. Revert the PR through a reviewed GitHub revert to realign main. No database rollback. Never delete saved carts. Recheck the two services and reconcile affected orders before further rollout.
