# Customer signup and recovery

## Decision record · 28 December 2026

The owner approved recovery from signup on a separate branch. Preserve existing account IDs and use the existing email verification and reset endpoints. Keep deployment and live data repair separate. No schema, policy, dependency, Google callback or payment changes.

A pending signup gave the same “Account created” message even when the provider masked a duplicate. The API also looked up the customer without a session. The old reset page lost its success state when session invalidation remounted the form. These are separate from the imported Auth records with missing token strings. A merge cannot repair stored records.

## Change record

- The signup form offers recovery before or after submission. Only the email goes to the reset request. The user must explicitly ask for a link and then use the existing proof flow. Google remains available on signup and sign-in.
- The API returns the same pending response for duplicate and unconfirmed signup, with no profile lookup, user details or new session. A successful session follows the existing path. Customer login and registration distinguish provider 5xx errors from ordinary rejection. Existing request limits and staff routes remain in place.
- A successful password reset removes the spent proof from the URL and retains a success message with a link to /login. Session invalidation and cross-tab notifications remain in place. No email-based linking, direct account replacement, password override or automatic confirmation is introduced.
- A neutral acknowledgement does not prove delivery. The existing provider may suppress email. If Auth cannot load a damaged record, neither signup nor recovery is a substitute for repairing it. Missing profiles or historical data under another ID require separate verified ownership review.

## Test and release gates

Run from backend with an isolated test environment and no live credentials.

```sh
node --import tsx --test test/signup-recovery.test.mjs
npm test
npx tsc --noEmit
```

Run from frontend with a local Chromium installation. Set PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH if needed.

```sh
npm run build
npm run typecheck
node --experimental-strip-types --test src/admin/*.test.mjs src/lib/*.test.mjs
node --experimental-strip-types scripts/test-signup-recovery.mjs
node scripts/test-upstream.mjs
node --experimental-strip-types scripts/test-cart-summary.mjs
node --experimental-strip-types scripts/test-order-workflows.mjs
```

The new API test stubs provider responses. The new browser test intercepts API traffic. Neither test sends a real email. On isolated hosted staging, use controlled accounts and a test inbox to check original login, repeated signup, unconfirmed email, invalid or expired proof, reset, returning Google login, sign-out, session refresh, cart ownership, order history and rewards. Verify the redirect allowlist for /auth/confirm and /auth/reset. Stop on account mismatch or any cross-account disclosure.

Require independent review before release. Confirm that production data repair has its own current protected backup, tested restore, scope and rollback plan. A provider error on a malformed record may still distinguish that account until the data is repaired. Do not release on the assumption that an older export covers newer orders.

**Reviewer prompt** — Inspect the complete diff. Check duplicate responses and cookies, pending profile privacy, reset proof validation, provider failure handling, rate limits, session clearing and the older API fallback. Try another customer’s email without inbox access. Reject any identity disclosure, automatic password change, order reassignment or successful login without provider verification. Use fixtures only.

**Rollback** — Close the draft to discard it. If separately approved and released, revert this change and rebuild the previous frontend and API. No database rollback belongs to this change.
