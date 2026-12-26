-- Run in a reviewed transaction after SET LOCAL kb.owner_mode = 'apply' or 'undo'.
-- Only change evaluation of auth.uid(). Retain all roles, commands and RLS flags.
DO $owner$
DECLARE
  mode text := current_setting('kb.owner_mode', true);
  direct constant text := '(auth.uid() = customer_id)';
  cached constant text := '(( SELECT auth.uid() AS uid) = customer_id)';
  before_expr text := CASE WHEN mode='apply' THEN direct ELSE cached END;
  after_expr text := CASE WHEN mode='apply' THEN cached ELSE direct END;
  entry record;
  policy_row pg_policies%ROWTYPE;
  label text;
BEGIN
  IF mode IS NULL OR mode NOT IN ('apply','undo') THEN RAISE EXCEPTION 'Choose apply or undo'; END IF;
  SET LOCAL lock_timeout='2s';
  LOCK TABLE public.cart_items, public.customer_favorites IN ACCESS EXCLUSIVE MODE;
  FOR entry IN
    SELECT * FROM (VALUES ('cart_items'),('customer_favorites')) tables(tbl)
    CROSS JOIN (VALUES ('add','INSERT'),('read','SELECT'),('remove','DELETE'),('update','UPDATE')) actions(verb,op)
    WHERE tbl='cart_items' OR op<>'UPDATE'
  LOOP
    label := entry.tbl || ': ' || entry.verb || ' own';
    SELECT * INTO STRICT policy_row FROM pg_policies
      WHERE schemaname='public' AND tablename=entry.tbl AND policyname=label;
    IF policy_row.cmd<>entry.op OR policy_row.roles<>'{authenticated}'::name[]
       OR policy_row.permissive<>'PERMISSIVE'
       OR policy_row.qual IS DISTINCT FROM (CASE WHEN entry.op<>'INSERT' THEN before_expr END)
       OR policy_row.with_check IS DISTINCT FROM (CASE WHEN entry.op IN ('INSERT','UPDATE') THEN before_expr END)
       THEN RAISE EXCEPTION 'Policy changed, review %',label; END IF;
    EXECUTE format('ALTER POLICY %I ON public.%I %s %s', label, entry.tbl,
       CASE WHEN entry.op<>'INSERT' THEN 'USING ' || after_expr ELSE '' END,
       CASE WHEN entry.op IN ('INSERT','UPDATE') THEN 'WITH CHECK ' || after_expr ELSE '' END);
  END LOOP;
END $owner$;
