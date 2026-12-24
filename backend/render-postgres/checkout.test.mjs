import assert from "node:assert/strict";
import { test } from "node:test";
import { randomBytes, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { writeFileSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import pg from "pg";
import Stripe from "stripe";
import { checkoutStore } from "./checkout.mjs";

test("PostgreSQL checkout on a fresh loopback cluster", async (t) => {
  const host = "127.0.0.1";
  const probe = createServer();
  await new Promise((resolve,reject) => probe.once("error",reject).listen(0,host,resolve));
  const {port} = probe.address();
  await new Promise(resolve => probe.close(resolve));
  const password = randomBytes(32).toString("hex");
  const workerPassword = randomBytes(32).toString("hex");
  // No database URL, external listener, or shared test database. The existing
  // destructive fixtures may run only inside this test's own transient cluster.
  const dir = mkdtempSync("/tmp/kb-checkout-");
  const data = dir + "/data";
  const run = (cmd, args) => execFileSync(cmd, args, {
    env: { PATH: process.env.PATH, LC_ALL: "C" }, stdio: "pipe", timeout: 45000,
  });
  const config = { host, port, password, database: "postgres", user: "postgres",
    ssl: false, connectionTimeoutMillis: 5000, max: 4 };
  let started = false;
  const owner = new pg.Pool(config);
  const worker = new pg.Pool({ ...config, user: "checkout_test", password: workerPassword });
  try {
    writeFileSync(dir + "/pw",password+"\n",{mode:0o600});
    run("initdb", ["-D", data, "-U", "postgres", "-A", "scram-sha-256", "--pwfile=" + dir + "/pw", "--locale=C", "-E", "UTF8", "--no-sync"]);
    try { run("pg_ctl", ["-D", data, "-o", "-h 127.0.0.1 -p " + port +
      " -c unix_socket_directories='' -c wal_level=logical -c jit=off", "-l", dir + "/postgres.log", "-w", "start"]); } catch (error) { t.diagnostic(readFileSync(dir + "/postgres.log","utf8")); throw error; }
    started = true;
    const one = async (sql, args) => (await owner.query(sql, args)).rows[0];
    const info = await one("SELECT current_setting('data_directory') AS dir, inet_server_addr() AS ip, current_setting('server_version') AS version");
    assert.equal(info.dir, data);
    assert.equal(info.ip, host);
    t.diagnostic("PostgreSQL " + info.version + " on loopback");
    const load = path => owner.query(readFileSync(new URL(path, import.meta.url), "utf8"));
    await load("../test/fixtures/stripe-checkout-schema.sql");
    await load("../test/fixtures/hosted-schema-stubs.sql");
    const migrations = "../../supabase/migrations/";
    const scripts = readdirSync(new URL(migrations, import.meta.url)).filter(x => x.endsWith(".sql")).sort();
    for (const file of scripts) await load(migrations + file);
    t.diagnostic(scripts.length + " repository migrations loaded");
    // Reproduce the existing hosted backend role in this disposable fixture only.
    await owner.query(`CREATE ROLE checkout_test LOGIN PASSWORD '${workerPassword}';
      GRANT service_role TO checkout_test; ALTER ROLE checkout_test SET role='service_role'`);
    assert.equal((await worker.query("SELECT current_user")).rows[0].current_user, "service_role");
    const customer = randomUUID();
    await owner.query("INSERT INTO auth.users(id,email) VALUES ($1,'buyer@example.invalid')", [customer]);
    await owner.query(`INSERT INTO public.categories(id,name_fi,name_en) VALUES ('test','Test','Test');
      INSERT INTO public.menu_items(id,category_id,name_fi,price_med) VALUES ('pizza','test','Pizza',10)`);
    const store = checkoutStore(worker);
    const order = "KB-synthetic";
    const session = "cs_test_synthetic";
    const reserve = {
      p_order: {id:order, customer_id:customer, type:"pickup", subtotal:20, discount:0,
        delivery_fee:0, vat:0, total:20, payment_status:"pending", contact_name:"Fixture"},
      p_items: [{line_key:"test-line", menu_item_id:"pizza", item_name_snapshot:"Pizza",
        variant_label:"", options:["Extra sauce"], quantity:2, unit_price:10, line_price:20, is_preorder:false}],
      p_attempt:randomUUID(), p_hash:"synthetic-hash", p_redeem:false, p_capacity:null,
    };
    const state = () => one("SELECT payment_status,status,checkout_session_id,stripe_paid_processed FROM public.orders WHERE id=$1",[order]);
    const accept = () => worker.query("SELECT public.accept_and_prepare($1) AS ok",[order]);

    await t.test("unauthorized identities, pre-paid inputs and a closed shop cannot create orders", async () => {
      await assert.rejects(store.reserve(randomUUID(),reserve), /auth.required/);
      await assert.rejects(store.reserve(customer,{...reserve,p_order:{...reserve.p_order,payment_status:"paid"}}),/invalidReservation/);
      await owner.query("UPDATE public.shop_settings SET closed_until=now()+interval '1 hour'");
      await assert.rejects(store.reserve(customer,reserve), /temporarilyClosed/);
      assert.equal(await state(), undefined);
      await owner.query("UPDATE public.shop_settings SET closed_until=null");
    });
    await t.test("parallel retries create one order and keep the customized line", async () => {
      const results = await Promise.all([store.reserve(customer,reserve),store.reserve(customer,reserve)]);
      assert.deepEqual(results.map(r=>r.reused).sort(),[false,true]);
      assert.ok(results.every(r=>r.id===order));
      await assert.rejects(store.reserve(customer,{...reserve,p_hash:"other"}),/attemptMismatch/);
      const item = await one("SELECT count(*) OVER()::int AS n,quantity,options FROM public.order_items WHERE order_id=$1",[order]);
      assert.deepEqual(item,{n:1,quantity:2,options:["Extra sauce"]});
    });
    await t.test("unpaid order stays out of preparation and session cannot be reassigned", async () => {
      await assert.rejects(accept(), /notPaid/);
      await assert.rejects(store.bind(randomUUID(),order,session), /sessionBindingFailed/);
      assert.equal((await state()).checkout_session_id,null);
      await Promise.all([store.bind(customer,order,session),store.bind(customer,order,session)]);
      await assert.rejects(store.bind(customer,order,"cs_test_other"), /sessionBindingFailed/);
      assert.equal((await state()).checkout_session_id,session);
    });
    const secret = randomBytes(32).toString("hex");
    const sdk = new Stripe("sk_test_" + randomBytes(16).toString("hex"));
    const canonical = {id:session, metadata:{order_id:order}, status:"complete", payment_status:"paid",
      payment_intent:"pi_synthetic", currency:"eur", amount_total:2000};
    let reads = 0;
    const event = JSON.stringify({id:"evt_synthetic", type:"checkout.session.completed",data:{object:canonical}});
    function notify(overrides={}, tamper=false) {
      const stripe = {webhooks:sdk.webhooks,checkout:{sessions:{retrieve:async id=>{
        reads++;
        assert.equal(id,session);
        return {...canonical,...overrides};
      }}}};
      const sig = sdk.webhooks.generateTestHeaderString({payload:event,secret});
      return store.webhook(Buffer.from(event+(tamper?" ":"")),sig,secret,stripe);
    }
    await t.test("invalid signature never triggers a session lookup",async ()=>{
      assert.equal((await notify({},true)).status,400);
      assert.equal(reads,0);
    });
    await t.test("canonical payment must match the order, amount, payment status and currency",async ()=>{
      for(const [overrides,reason] of [
        [{metadata:{order_id:"another"}},"sessionMismatch"],
        [{payment_status:"unpaid"},"unpaidSession"],
        [{amount_total:1999},"invalidPayment"],
        [{currency:"usd"},"invalidPayment"],
      ]) assert.equal((await notify(overrides)).body.data.ignored,reason);
      assert.equal((await state()).payment_status,"pending");
      assert.equal((await one("SELECT count(*)::int AS n FROM public.stripe_events")).n,0);
    });
    await t.test("concurrent signed notifications save one payment and one processed event",async ()=>{
      const responses = await Promise.all([notify(),notify()]);
      assert.ok(responses.every(r=>r.status===200));
      assert.equal(responses.filter(r=>r.body.data.duplicate).length,1);
      assert.equal(responses.filter(r=>r.body.data.paidSaved).length,1);
      assert.equal((await state()).payment_status,"paid");
      assert.equal((await state()).stripe_paid_processed,true);
      assert.equal((await one("SELECT count(*)::int AS n FROM public.stripe_events WHERE processed_at IS NOT NULL")).n,1);
      await store.bind(customer,order,session);
    });
    await t.test("paid ticket can enter preparation once and remain there on retry",async ()=>{
      assert.equal((await accept()).rows[0].ok,true);
      assert.equal((await accept()).rows[0].ok,true);
      assert.equal((await state()).status,"preparing");
    });
    await t.test("a verified expiry cancels only the matching pending order and blocks binding retries",async ()=>{
      const other = "KB-expiring";
      const otherSession = "cs_test_expiring";
      await store.reserve(customer,{...reserve,p_attempt:randomUUID(),p_order:{...reserve.p_order,id:other}});
      await store.bind(customer,other,otherSession);
      const expired = {id:otherSession,metadata:{order_id:other},status:"expired",payment_status:"unpaid"};
      const payload = JSON.stringify({id:"evt_expired",type:"checkout.session.expired",data:{object:expired}});
      const signature = sdk.webhooks.generateTestHeaderString({payload,secret});
      const stripe = {webhooks:sdk.webhooks,checkout:{sessions:{retrieve:async()=>expired}}};
      const result = await store.webhook(Buffer.from(payload), signature, secret, stripe);
      assert.equal(result.status,200);
      assert.equal((await one("SELECT status FROM public.orders WHERE id=$1",[other])).status,"cancelled");
      await assert.rejects(store.bind(customer,other,otherSession),/sessionBindingFailed/);
      assert.equal((await state()).status,"preparing");
    });
    await t.test("missing webhook configuration fails closed", async ()=>{
      const result = await store.webhook(Buffer.from(event), "unused", "", null);
      assert.equal(result.status,503);
      assert.equal(result.body.error,"payment.webhookUnavailable");
    });
    await t.test("public roles cannot execute checkout or payment procedures",async ()=>{
      for(const role of ["anon","authenticated"]){
        const forbidden=await one(`SELECT count(*)::int AS n, bool_or(has_function_privilege($1,oid,'EXECUTE')) AS allowed FROM pg_proc
          WHERE pronamespace='public'::regnamespace AND proname IN
          ('create_checkout_order','process_stripe_checkout_event','accept_and_prepare','create_order')`,[role]);
        assert.equal(forbidden.n,4);
        assert.equal(forbidden.allowed,false);
      }
    });
  } finally {
    await Promise.all([worker.end(),owner.end()]);
    if (started) run("pg_ctl", ["-D",data,"-m","fast","-w","stop"]);
    rmSync(dir,{recursive:true,force:true});
  }
});
