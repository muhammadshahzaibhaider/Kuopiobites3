# Google sign-in recovery

## Decision and change record · 28 December 2026

Keep the database and website release decisions separate. This draft contains no automated data repair.

* The Google start route requests a return to /auth/confirm?next=/account. The pinned SDK produced an authorization URL with provider and redirect_to only. The page also receives token pairs in a URL fragment. The previous page treated any failure as an expired email link and only considered a code to be a sign-in.
* The page now handles returned errors before submitting a proof, removes the callback parameters, and checks the customer session before opening /account. It never uses a supplied destination. The existing email and reset APIs are unchanged.
* Supabase documents the [confirmation token lookup error](https://supabase.com/kb/troubleshooting/scan-error-on-column-confirmation_token-converting-null-to-string-is-unsupported-during-auth-login-a0c686). Review the [related token fields](https://github.com/supabase/auth/issues/1940) with a database reviewer before any separate repair. Only rehearse for a reviewed cohort with exactly these three fields NULL.

## Verification

Use Node 24. From frontend, run npm ci --ignore-scripts and npm run build. Start the build on loopback with npm run start -- --hostname 127.0.0.1 -p 3221. With Playwright Chromium available, run node scripts/test-auth-confirm.mjs in a second terminal from frontend. CHROMIUM_PATH can point to an existing Chromium executable. All API responses in this test are synthetic.

On an isolated Supabase project with a registered preview redirect, use a new Google test account and a returning one. Verify the correct profile after reload, the correct cart owner, sign-out, cancellation, a rejected return, email signup and password reset. Repeat on iPhone Safari and desktop. Do not use customer credentials. Record only time, status and a safe error category. Never copy the callback URL or tokens.

## Database rehearsal and rollback

1. Confirm an encrypted backup with a tested restore. Use an access-controlled isolated copy and verify the three-field cohort and all auth.users triggers. Treat IDs and backup data as private.
2. Have an independent database reviewer check backend/recovery/rehearse-auth-tokens.sql. In the isolated database session, set rehearsal.expected_accounts to the independently reviewed positive count before running the script. Expect a notice with the matching count and ROLLBACK. A changed count, partial match, deleted user or anonymous user must stop the rehearsal. On error, end the transaction with ROLLBACK.
3. The rehearsal deliberately leaves no change. A committed test on a disposable staging copy and a separate owner decision are required before any live repair. Test accounts must retain their original IDs, passwords, confirmation state, identities, profiles and order links. Verify the Auth service can read formerly affected accounts and issue sessions. No new registration should be needed.
4. For any later approved repair, retain a protected before-image keyed by ID outside the repository. Stop if the cohort differs. Roll back before commit on any mismatch. After commit, restore only the affected fields from that before-image for rows still matching the post-repair state, under independent review. Never overwrite a newly issued token or restore the entire live database over newer orders.
5. For the page alone, revert the PR commit and rebuild the prior frontend. The SQL file has no deployment hook and cannot repair live accounts by merging.
