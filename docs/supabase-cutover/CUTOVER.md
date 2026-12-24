# Cutover notes (no secrets)

Drive folder already has a private encrypted dump from 24 Dec 2026:

- `catalog.json.gpg` SHA-256 `3aa2f7e8221393eee6630c7ed121b07e5d22e6b3944bb2caddef9fd573528328`
- `records.json.gpg` SHA-256 `3a6ab5d1bb792a866d0c2aa9291ea9083a81fba01596d4c551e605f6fb6eec5f`
- `RECOVERY.txt` — decrypt with `KB-Recovery-Key.asc` (owner My Drive root, **not** this folder)

Do **not** put the recovery key, SMTP password, or service-role key in this folder.

## After the new Supabase project is attached
1. Run repo migrations in the order listed in INVENTORY.md.
2. Decrypt records/catalog **offline**, then import JSON (not pg_restore).
3. Recreate bucket `menu-images` (public, 5 MB, webp/jpeg/png).
4. Auth dashboard: site_url `https://kuopiobites.fi`, redirects `https://www.kuopiobites.fi/**`, confirm email ON, Google ON, SMTP `smtp.hostinger.com:465` user `info@kuopiobites.fi`.
5. Google Cloud: add `https://<NEW_REF>.supabase.co/auth/v1/callback`.
6. Render + Vercel: swap only SUPABASE_URL, anon/publishable key, service role.
7. Tests: health, menu, Google start, email verify, checkout page. No live payment.

## Storage objects (bytes not downloaded — old project 402 egress quota)
menu-images/
- 361d971a968ecefb328642ae0a6123520b9d.webp (309372)
- 371921629fcc0c07de290fc02b6bf5a497de.webp (55742)
- 3fddfca7bfa651f2f03383e672733fff3f5f.webp (1054)
- 4a0e405401f491fd9f64876b3709499f4177.webp (55742)
- 57af53ad13c384bff7611ca99ab92cc548d9.webp (309372)
- 6966ba20cdcccb96a8030dbf770bcfb586e4.webp (55742)
- c20967a1a1cdcd12594ca84e220bb6089445.webp (309372)

Until egress is available, site can use existing public `/menu/...` images on Vercel.
