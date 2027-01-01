// Generates SQL for explicit staging/production approval; does not execute it.
// Preserve all settings except the deliveryRules key; refuse drift or unexpected state.
import { readFileSync } from "node:fs";
const mode = process.argv[2];
if (!["apply", "undo"].includes(mode)) throw Error("Choose apply or undo");
const zones = JSON.stringify(JSON.parse(readFileSync(new URL("rules.json", import.meta.url), "utf8"))).replaceAll("'", "''");
console.log(`BEGIN;
SET LOCAL lock_timeout='2s'; SET LOCAL statement_timeout='10s';
DO $delivery$
DECLARE
  old_settings jsonb;
  expected jsonb;
  approved constant jsonb := '${zones}'::jsonb;
  action_undo constant boolean := ${mode === "undo"};
BEGIN
  SELECT extra INTO STRICT old_settings FROM public.shop_settings
   WHERE id IS TRUE AND radius_km=6 AND delivery_fee=0 FOR UPDATE;
  IF jsonb_typeof(old_settings) IS DISTINCT FROM 'object' THEN RAISE EXCEPTION 'Unexpected settings object'; END IF;
  IF action_undo THEN
    IF old_settings->'deliveryRules' IS DISTINCT FROM approved THEN RAISE EXCEPTION 'Rules changed; stop for review'; END IF;
    expected := jsonb_set(old_settings, '{deliveryRules}', '[]'::jsonb);
  ELSE
    IF old_settings->'deliveryRules' IS DISTINCT FROM '[]'::jsonb THEN RAISE EXCEPTION 'Expected empty deliveryRules; stop for review'; END IF;
    expected := jsonb_set(old_settings, '{deliveryRules}', approved);
  END IF;
  UPDATE public.shop_settings SET extra=expected WHERE id IS TRUE;
  IF (SELECT extra FROM public.shop_settings WHERE id IS TRUE) IS DISTINCT FROM expected THEN RAISE EXCEPTION 'Unexpected settings write'; END IF;
END $delivery$;
COMMIT;`);
