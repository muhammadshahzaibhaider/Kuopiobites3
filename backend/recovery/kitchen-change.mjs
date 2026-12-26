// Print SQL only. Review against a restored staging database before scheduling.
// node backend/recovery/kitchen-change.mjs apply|undo
import { readFileSync } from "node:fs";
const mode = process.argv[2];
if (!["apply","undo"].includes(mode)) throw Error("Choose apply or undo");
const migration = readFileSync(new URL(
  "../../supabase/migrations/20261225070100_kitchen_order_snapshot.sql", import.meta.url
), "utf8");
const body = migration.split("$$");
if (body.length !== 3 || !migration.startsWith("begin;\n\ncreate or replace function public.read_kitchen_order_snapshot(p_revision text)"))
  throw Error("Recheck snapshot migration");
const start = "begin;\nset local lock_timeout='2s';\nset local statement_timeout='10s';";
if (mode === "apply") {
  // CREATE alone stops if a prior function already exists.
  console.log(migration.replace("begin;\n\ncreate or replace function", start + "\ncreate function"));
} else {
  console.log(`${start}
do $undo$
begin
  if (select prosrc from pg_proc where oid=to_regprocedure('public.read_kitchen_order_snapshot(text)'))
      is distinct from $original$${body[1]}$original$
    then raise exception 'Snapshot missing or changed. Stop for review'; end if;
  drop function public.read_kitchen_order_snapshot(text) restrict;
end $undo$;
notify pgrst, 'reload schema';
commit;`);
}
