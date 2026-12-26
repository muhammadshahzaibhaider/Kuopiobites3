import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { deliveryCoverageKm, deliveryFeeFor } from "../src/delivery.ts";

const sql = readFileSync(new URL("../recovery/delivery-zones.sql", import.meta.url), "utf8");
const rules = JSON.parse(sql.match(/zones constant jsonb := '([^']+)'/)[1]);
const settings = { radiusKm: 6, deliveryFee: 0, deliveryRules: rules };
test("missing zones shrink coverage; recovered fees match all tenth-km bands", () => {
  assert.equal(deliveryCoverageKm({ ...settings, deliveryRules: [] }), 6);
  assert.equal(deliveryCoverageKm(settings), 20);
  assert.equal(rules.length, 9);
  assert.equal(rules.filter(r => !r.active).length, 2);
  for (let tenth = 0; tenth <= 200; tenth++) {
    const km = tenth / 10;
    const expected = km <= 6 ? 0 : km <= 8 ? 5 : km <= 10 ? 6 : km <= 13 ? 7 :
      km <= 15 ? 8 : km <= 18 ? 9 : 10;
    assert.equal(deliveryFeeFor(settings, km, 0), expected, String(km));
  }
  assert.ok(20.1 > deliveryCoverageKm(settings));
});

const url = process.env.TEST_DATABASE_URL;
test("restore and undo preserve unrelated settings and reject conflicts", { skip: !url }, () => {
  const target = new URL(url);
  assert.ok(["127.0.0.1", "localhost"].includes(target.hostname) && target.pathname === "/kuopio_test" && !target.search);
  // Use a connection-local table so the parallel migration suite stays independent.
  const repair = sql.replaceAll("public.shop_settings", "pg_temp.shop_settings");
  const run = body => execFileSync("psql", [url,"-XqAt","-v","ON_ERROR_STOP=1"], {
    encoding:"utf8", stdio:["pipe","pipe","pipe"],
    input: `BEGIN;
      CREATE TEMP TABLE shop_settings(id boolean, radius_km numeric, delivery_fee numeric, extra jsonb, updated_at timestamptz);
      INSERT INTO pg_temp.shop_settings VALUES(true,6,0,'{"keep":true}',now());
      SET LOCAL kb.zones = 'restore';
      ${body}
      ROLLBACK;`
  }).trim();
  const undo = "SET LOCAL kb.zones = 'undo';" + repair;
  const read = "SELECT extra FROM pg_temp.shop_settings;";
  const trigger = `
    CREATE FUNCTION pg_temp.fill_private_keys() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      NEW.extra := '{"orderStreaks":{},"orderStreakClaims":[]}'::jsonb || NEW.extra;
      RETURN NEW;
    END $$;
    CREATE TRIGGER fill_private_keys BEFORE UPDATE OF extra ON pg_temp.shop_settings
      FOR EACH ROW EXECUTE FUNCTION pg_temp.fill_private_keys();`;
  assert.throws(() => run(trigger + repair), /Reconcile private settings first/);
  const reconciled = {keep:true,orderStreaks:{fixture:{count:3}},orderStreakClaims:[]};
  const seed = "UPDATE pg_temp.shop_settings SET extra='" + JSON.stringify(reconciled) + "';";
  assert.deepEqual(JSON.parse(run(trigger + seed + repair + undo + read)), reconciled);
  const rows = run(repair + read + undo + read).split("\n").map(x => JSON.parse(x));
  assert.deepEqual(rows, [{keep:true,deliveryRules:rules}, {keep:true}]);
  assert.throws(() => run(repair + repair), /Existing rules/);
  assert.throws(() => run(repair + "UPDATE pg_temp.shop_settings SET extra='{}';" + undo), /Rules have changed/);
});
