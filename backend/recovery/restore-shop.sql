-- Local rehearsal only. Load approved JSON via the supplied runner, inside BEGIN.
DO $restore$
DECLARE
  before_settings jsonb;
  before_menu jsonb;
  expected jsonb;
  zones jsonb := current_setting('kb.rules')::jsonb;
  toppings jsonb := current_setting('kb.mods')::jsonb;
BEGIN
  IF current_database() <> 'kuopio_test' OR inet_server_addr() IS DISTINCT FROM '127.0.0.1'::inet
    OR jsonb_array_length(zones) IS DISTINCT FROM 9 OR jsonb_array_length(toppings) IS DISTINCT FROM 1
    OR toppings#>>'{0,id}' IS DISTINCT FROM 'topping' THEN RAISE EXCEPTION 'Invalid restoration scope'; END IF;
  SELECT extra INTO STRICT before_settings FROM public.shop_settings
    WHERE id AND radius_km=6 AND delivery_fee=0 AND min_order=0 FOR UPDATE;
  SELECT mods INTO STRICT before_menu FROM public.menu_items
    WHERE id='pizza1-12' AND category_id='pizza1' AND name_fi='Margareta (tupla juusto)'
      AND price_med=10.50 AND price_perhe=20 AND price_variants IS NULL AND NOT is_archived FOR UPDATE;
  IF jsonb_typeof(before_settings) IS DISTINCT FROM 'object' OR
     (before_settings ? 'deliveryRules' AND before_settings->'deliveryRules' IS DISTINCT FROM zones)
     OR (before_menu IS DISTINCT FROM '[]'::jsonb AND before_menu IS DISTINCT FROM toppings)
    THEN RAISE EXCEPTION 'Existing menu or coverage change requires review'; END IF;
  expected := before_settings || jsonb_build_object('deliveryRules',zones);
  IF NOT before_settings ? 'deliveryRules' THEN
    -- The existing settings trigger initializes absent reward keys. Never replace existing state.
    expected := '{"orderStreaks":{},"orderStreakClaims":[]}'::jsonb || expected;
    UPDATE public.shop_settings SET extra=expected WHERE id;
  END IF;
  IF before_menu='[]'::jsonb THEN
    UPDATE public.menu_items SET mods=toppings WHERE id='pizza1-12';
  END IF;
  IF (SELECT extra FROM public.shop_settings WHERE id) IS DISTINCT FROM expected OR
     (SELECT mods FROM public.menu_items WHERE id='pizza1-12') IS DISTINCT FROM toppings THEN
    RAISE EXCEPTION 'Unexpected changes during rehearsal';
  END IF;
END $restore$;
