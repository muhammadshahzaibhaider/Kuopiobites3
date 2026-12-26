-- Isolated recovery rehearsal only. Outside automatic migrations.
-- In a restored kuopio_test database, BEGIN and SET LOCAL kb.zones = 'restore'
-- or 'undo', include this file, verify settings, then ROLLBACK the rehearsal.
-- Reconcile private reward state first. The settings trigger fills missing
-- private keys on update. Abort the whole statement if any other field changes.
DO $repair$
DECLARE
  mode text := current_setting('kb.zones', true);
  zones constant jsonb := '[
    {"id":"delivery-mvlaeivp7n9","fee":0,"name":"New delivery zone","active":true,"maxDistanceKm":6,"minDistanceKm":0},
    {"id":"delivery-mvcloukmisj","fee":2,"name":"New delivery zone","active":false,"maxDistanceKm":4,"minDistanceKm":3.1},
    {"id":"delivery-mvlaii30c7e","fee":3.5,"name":"New delivery zone","active":false,"maxDistanceKm":6,"minDistanceKm":4.1},
    {"id":"delivery-mvlak7wbhjz","fee":5,"name":"New delivery zone","active":true,"maxDistanceKm":8,"minDistanceKm":6.1},
    {"id":"delivery-mw9fd6t22jz","fee":6,"name":"New delivery zone","active":true,"maxDistanceKm":10,"minDistanceKm":8.1},
    {"id":"delivery-mw9feq1rnr8","fee":7,"name":"New delivery zone","active":true,"maxDistanceKm":13,"minDistanceKm":10.1},
    {"id":"delivery-mw9ffhs8f73","fee":8,"name":"New delivery zone","active":true,"maxDistanceKm":15,"minDistanceKm":13.1},
    {"id":"delivery-mw9fgfx5kbe","fee":9,"name":"New delivery zone","active":true,"maxDistanceKm":18,"minDistanceKm":15.1},
    {"id":"delivery-mw9fh0hep0s","fee":10,"name":"New delivery zone","active":true,"maxDistanceKm":20,"minDistanceKm":18.1}
  ]';
  previous jsonb;
  expected jsonb;
BEGIN
  IF current_database() <> 'kuopio_test' OR mode IS NULL OR mode NOT IN ('restore','undo') THEN
    RAISE EXCEPTION 'Expected isolated kuopio_test and an explicit zones operation';
  END IF;
  SELECT extra INTO STRICT previous FROM public.shop_settings
    WHERE id IS TRUE AND radius_km = 6 AND delivery_fee = 0 FOR UPDATE;
  IF jsonb_typeof(previous) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'Unexpected settings format';
  END IF;
  IF mode = 'restore' THEN
    IF previous ? 'deliveryRules' THEN RAISE EXCEPTION 'Existing rules require review'; END IF;
    expected := jsonb_set(previous, '{deliveryRules}', zones);
  ELSE
    IF previous->'deliveryRules' IS DISTINCT FROM zones THEN RAISE EXCEPTION 'Rules have changed'; END IF;
    expected := previous - 'deliveryRules';
  END IF;
  UPDATE public.shop_settings SET extra = expected, updated_at = clock_timestamp() WHERE id IS TRUE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Settings update suppressed'; END IF;
  IF (SELECT extra FROM public.shop_settings WHERE id IS TRUE) IS DISTINCT FROM expected THEN
    RAISE EXCEPTION 'Settings trigger changed additional fields. Reconcile private settings first';
  END IF;
END
$repair$;
