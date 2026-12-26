// Print SQL only. Require fresh backup, independent review, staging and closed ordering.
// node backend/recovery/shop-change.mjs apply|undo
// Undo preserves reward keys (including empty defaults created by the existing trigger).
import { readFileSync } from "node:fs";
const mode = process.argv[2];
if (!["apply", "undo"].includes(mode)) throw Error("Choose apply or undo");
const literal = name => JSON.stringify(JSON.parse(
  readFileSync(new URL(name + ".json", import.meta.url), "utf8")
)).replaceAll("'", "''");
console.log(`
BEGIN;
SET LOCAL lock_timeout='2s';
SET LOCAL statement_timeout='10s';
DO $shop$
DECLARE
  undo constant boolean := ${mode === "undo"};
  zones constant jsonb := '${literal("rules")}';
  toppings constant jsonb := '${literal("mods")}';
  prices constant jsonb := '${literal("active")}';
  previous jsonb;
  expected jsonb;
  current_mods jsonb;
  target jsonb := CASE WHEN undo THEN '[]'::jsonb ELSE toppings END;
BEGIN
  SELECT extra INTO STRICT previous FROM public.shop_settings
    WHERE id IS TRUE AND radius_km=6 AND delivery_fee=0 AND min_order=0 FOR UPDATE;
  SELECT mods INTO STRICT current_mods FROM public.menu_items
    WHERE id='pizza1-12' AND category_id='pizza1' AND name_fi='Margareta (tupla juusto)'
      AND price_med=10.50 AND price_perhe=20 AND price_variants IS NULL AND NOT is_archived FOR UPDATE;
  IF jsonb_typeof(previous) IS DISTINCT FROM 'object' OR
     (undo AND (previous->'deliveryRules' IS DISTINCT FROM zones OR current_mods IS DISTINCT FROM toppings)) OR
     (NOT undo AND (previous ? 'deliveryRules' OR current_mods IS DISTINCT FROM '[]'::jsonb))
    THEN RAISE EXCEPTION 'Shop data changed. Stop for review'; END IF;
  IF NOT undo THEN
    IF previous ? 'toppingList' OR
       (SELECT jsonb_agg(jsonb_build_array(name_fi,surcharge_med,surcharge_perhe) ORDER BY name_fi)
        FROM public.toppings WHERE active) IS DISTINCT FROM
       (SELECT jsonb_agg(p ORDER BY p->>0) FROM jsonb_array_elements(prices) p)
      THEN RAISE EXCEPTION 'Topping catalogue changed'; END IF;
    expected := '{"orderStreaks":{},"orderStreakClaims":[]}'::jsonb || previous
                || jsonb_build_object('deliveryRules', zones);
  ELSE
    expected := previous - 'deliveryRules';
  END IF;
  UPDATE public.shop_settings SET extra=expected WHERE id IS TRUE;
  UPDATE public.menu_items SET mods=target WHERE id='pizza1-12';
  IF (SELECT extra FROM public.shop_settings WHERE id) IS DISTINCT FROM expected OR
     (SELECT mods FROM public.menu_items WHERE id='pizza1-12') IS DISTINCT FROM target
    THEN RAISE EXCEPTION 'Unexpected shop write'; END IF;
END $shop$;
COMMIT;`);
