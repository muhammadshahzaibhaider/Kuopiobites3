-- Isolated restored copy only. No deployment hook. Always roll back.
BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '10s';
DO $repair$
DECLARE
  expected constant integer := current_setting('rehearsal.expected_accounts', true)::integer;
  repaired integer;
BEGIN
  IF expected IS NULL OR expected <= 0 THEN
    RAISE EXCEPTION 'A reviewed, positive cohort count is required.';
  END IF;
  -- Stop on a changed population, partial NULLs or a deleted/anonymous account.
  IF (SELECT count(*) FROM auth.users WHERE confirmation_token IS NULL
      OR recovery_token IS NULL OR email_change_token_new IS NULL) <> expected THEN
    RAISE EXCEPTION 'Unexpected account count. Recheck the backup.';
  END IF;

  UPDATE auth.users
     SET confirmation_token = '', recovery_token = '', email_change_token_new = ''
   WHERE confirmation_token IS NULL AND recovery_token IS NULL
     AND email_change_token_new IS NULL AND deleted_at IS NULL
     AND is_anonymous IS FALSE;
  GET DIAGNOSTICS repaired = ROW_COUNT;
  IF repaired <> expected OR EXISTS (
    SELECT FROM auth.users WHERE confirmation_token IS NULL
      OR recovery_token IS NULL OR email_change_token_new IS NULL
  ) THEN
    RAISE EXCEPTION 'Unexpected account state. Stop for review.';
  END IF;
  RAISE NOTICE 'Rehearsed % account repairs. Rolling back.', repaired;
END
$repair$;
ROLLBACK;
