"use client";
import CartLineDetails from "@/components/CartLineDetails";
import { motion } from "framer-motion";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import { quoteIdentity } from "@/lib/quote-identity";
import AuthForm from "@/components/AuthForm";
import { LineThumb, QtyStepper } from "@/components/ui";
import { cx, eur, fmtDate, vatPct } from "@/lib/format";
import { lineErrorKey } from "@/lib/cart-errors";
import { computeDiscount, etaLabel, isItemOff, validatePreorder } from "@/lib/v3";
import { deliveryCoverageKm, orderingInfo } from "@/lib/hours";
import { useLang } from "@/lib/i18n";
import { RESTAURANT } from "@/lib/menu";
import { useShop } from "@/lib/store";
import OrderStreak from "@/components/OrderStreak";
import { apiAccountStreak } from "@/lib/api";

export default function OrderPage() {
  const shop = useShop();
  const router = useRouter();
  const { cart, cartSubtotal, settings, settingsReady, user, setQty, removeLine, syncCart, startCheckout, toast, updateUser, priceCart, serverPricing: latestPricing, invalidatePricing } = shop;

  const [type, setType] = useState<"pickup" | "delivery">("pickup");
  const [building, setBuilding] = useState<string | null>(null);
  const [staircase, setStaircase] = useState("");
  const [apartment, setApartment] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const street = building ?? user?.addresses.find(item => item.trim()) ?? "";
  const stair = staircase.trim();
  const flat = apartment.trim();
  const unit = stair && !flat ? "porras " + stair : [stair, flat].filter(Boolean).join(" ");
  const address = type === "delivery" ? [street.trim(), unit].filter(Boolean).join(", ") : "";
  const unitValid = (!stair || /^[a-zåäö]$/iu.test(stair)) &&
    (!flat || (stair ? /^\d{1,4}[a-zåäö]?$/iu : /^[a-zåäö]? *\d{1,4}[a-zåäö]?$/iu).test(flat));
  const addressValid = type !== "delivery" || (unitValid && address.length <= 200);
  const skipSave = !!user && !user.addresses.includes(address) && (address.length > 160 || user.addresses.length >= 6);
  const selectAddress = (value: string) => {
    setBuilding(value);
    setStaircase("");
    setApartment("");
  };
  const [note, setNote] = useState("");
  const [phone, setPhone] = useState(user?.phone ?? "");
  const [paying, setPaying] = useState(false);
  const { t, dayName, lang } = useLang();
  const [code, setCode] = useState("");
  const [redeemStreak, setRedeemStreak] = useState(false);
  const [streakReady, setStreakReady] = useState(false);
  const deliveryOn = settings.deliveryEnabled !== false;

  useEffect(() => {
    if (!deliveryOn && type === "delivery") setType("pickup");
  }, [deliveryOn, type]);

  /* Opening hours are time-of-day data: never render them during prerender or
     the first client pass (#418), and never from the bundled defaults while the
     real settings are still loading. `hoursReady` keeps both passes identical;
     the text stays hidden until it is true, so nothing wrong ever flashes. */
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  const hoursReady = mounted && settingsReady;
  const closed = shop.closure.active;
  const open = useMemo(() => orderingInfo({ ...settings, paused: settings.paused || closed }), [settings, mounted, settingsReady, closed]);
  const openLabel = !hoursReady
    ? ""
    : closed ? t("order.temporarilyClosed") : open.paused
      ? t("open.paused")
      : open.open
        ? `${t("open.now")} ${open.info.closeAt}`
        : open.info.nextDay === 0
          ? `${t("open.closed")} ${open.info.openAt}`
          : `${t("open.closedDay")} ${open.info.nextDay === 1 ? t("open.tomorrow") : dayName(open.info.nextDay!)} ${open.info.openAt}`;
  const scheduled = cart.find((l) => l.preorder)?.preorder;
  const unavailable = cart.filter((l) => isItemOff(settings, l.itemId));
  const preErr = validatePreorder(settings, cart, scheduled);
  const disc = computeDiscount(settings, cart, cartSubtotal, lang, code);
  const rewardId = settings.orderStreak?.rewardItemId;
  const canRedeem = streakReady && Boolean(rewardId) && cart.some((line) => line.itemId === rewardId);

  const reward = canRedeem && redeemStreak;
  const submitting = useRef(false);
  const [retry, setRetry] = useState(0);
  const serverPricing = latestPricing?.requestKey === quoteIdentity(cart, type, code, address, lang, reward) ? latestPricing : null;
  const serverDiscount = serverPricing?.discount;
  const activeDiscount = serverDiscount ?? (serverPricing ? { amount: 0, freeDelivery: false, title: "" } : disc);
  const deliveryFee = serverPricing?.deliveryFee ?? (type === "delivery" && !activeDiscount.freeDelivery ? settings.deliveryFee : 0);
  /* local math is a first-paint fallback only — checkout and the live quote use server pricing */
  const localTotal = Math.round((cartSubtotal + deliveryFee - activeDiscount.amount) * 100) / 100;
  const total = serverPricing?.total ?? localTotal;
  /* When rows are excluded the local sum is stale — show the quoted subtotal. */
  const subtotalShown = serverPricing?.subtotal ?? cartSubtotal;
  const vat = serverPricing?.vat ?? Math.round((total * (settings.vatRate / (1 + settings.vatRate))) * 100) / 100;

  useEffect(() => {
    setPhone(user?.phone ?? "");
  }, [user?.phone]);
  useEffect(() => {
    if (!user || !settings.orderStreak?.enabled) { setStreakReady(false); return; }
    let live = true;
    apiAccountStreak().then((row) => { if (live) setStreakReady(Boolean(row.rewardReady)); }).catch(() => { if (live) setStreakReady(false); });
    return () => { live = false; };
  }, [user, settings.orderStreak?.enabled]);
  useEffect(() => {
    setBuilding(null);
    setStaircase("");
    setApartment("");
    setConfirmed(false);
  }, [user?.id]);

  useEffect(() => {
    invalidatePricing();
    if (!addressValid || shop.cartBusy || shop.cartOffline || shop.review) return;
    const timer = window.setTimeout(() => { void priceCart(type, code || undefined, address || undefined, lang, reward); }, 350);
    return () => window.clearTimeout(timer);
  }, [cart, type, code, address, addressValid, lang, reward, retry, shop.cartBusy, shop.cartOffline, shop.review, priceCart, invalidatePricing]);

  const kuopioPostcode = /\b(?:70 ?\d{3}|70\d \d{2})\b/.test(street);
  const postalOk = type !== "delivery" || kuopioPostcode;
  const deliveryTotal = serverPricing?.total ?? localTotal;
  const coverageKm = deliveryCoverageKm(settings);
  const distance = serverPricing?.deliveryDistanceKm;
  const hasDistance = (serverPricing?.deliveryStatus === "verified" || serverPricing?.deliveryStatus === "estimated") && typeof distance === "number" && Number.isFinite(distance) && distance >= 0;
  const tooFar = type === "delivery" && hasDistance && coverageKm > 0 && distance > coverageKm;
  const deliveryReady = type !== "delivery" || (addressValid && hasDistance && !tooFar && postalOk);
  const unverified = type === "delivery" && addressValid && postalOk && !!serverPricing && !hasDistance;
  useEffect(() => { setConfirmed(false); }, [address, type, distance, deliveryFee, deliveryReady, serverPricing?.postcodeConflict]);
  const minimumMessage = t("order.deliveryMinimum").replace("{min}", eur(settings.minOrder)).replace("{more}", eur(Math.max(0, settings.minOrder - deliveryTotal)));
  const minOk = type !== "delivery" || !deliveryReady || deliveryTotal >= settings.minOrder;
  const phoneDigits = phone.replace(/\D/g, "").length;
  const phoneOk = phoneDigits >= 9;
  const invalidCount = serverPricing?.invalidCount ?? 0;
  const lineErrors = serverPricing?.lineErrors ?? {};
  /* The server splits the live offer over the covered lines, so each dish can
     show its reduced price instead of one discount row at the very bottom. */
  const lineDiscounts = serverPricing?.lineDiscounts ?? {};
  const lineNet = (key: string, gross: number) =>
    Math.max(0, Math.round((gross - (lineDiscounts[key] ?? 0)) * 100) / 100);
  /* `mounted` keeps the SSR/first-client button state identical; `invalidCount`
     blocks checkout until the affected rows are removed (server stays strict). */
  const payBlockers = useMemo(() => {
    const reasons: string[] = [];
    if (!hoursReady) return reasons;
    if (!user) reasons.push(t("order.needLogin"));
    if (!phoneOk) reasons.push(t("order.needPhone"));
    if (type === "delivery" && !address.trim()) reasons.push(t("order.needAddress"));
    else if (!postalOk) reasons.push(t("order.needPostcode"));
    if (!minOk) reasons.push(minimumMessage);
    if (type === "delivery" && !deliveryOn) reasons.push(t("order.deliveryOff"));
    if (tooFar) reasons.push(t("order.deliveryRadius"));
    if (closed) reasons.push(t("order.temporarilyClosed"));
    else if (!(open.open || !!scheduled)) reasons.push(t("order.closedNote"));
    if (unavailable.length > 0) reasons.push(`${t("cart.unavailBlock")} ${unavailable.map((l) => l.name).join(", ")}`);
    if (invalidCount > 0) reasons.push(t("cart.issuesBlock"));
    if (preErr) reasons.push(t(preErr));
    return reasons;
  }, [hoursReady, user, phoneOk, type, address, postalOk, minOk, minimumMessage, tooFar, deliveryOn, closed, open.open, scheduled, unavailable, invalidCount, preErr, t]);
  const canPay = !!serverPricing && deliveryReady && (type === "pickup" || confirmed) && !shop.cartOffline && !shop.review && !shop.cartBusy && hoursReady && payBlockers.length === 0 && !paying && cart.length > 0;

  const pay = async () => {
    if (!canPay) {
      if (payBlockers[0]) toast(payBlockers[0], "err");
      return;
    }
    if (!user || submitting.current) return;
    submitting.current = true;
    setPaying(true);
    try {
    if (type === "delivery" && !skipSave && !user.addresses.includes(address)) {
      await updateUser({ addresses: [...user.addresses, address] });
    }
    const digits = (phone || "").replace(/\D/g, "");
    if (digits.length >= 9 && phone.trim() !== (user.phone ?? "").trim()) {
      await updateUser({ phone: phone.trim() });
    }
      const checkout = await startCheckout({
        type,
        customer: { name: user.name, email: user.email, phone: phone || user.phone || "" },
        address: type === "delivery" ? address : RESTAURANT.address,
        note,
        lines: cart,
        subtotal: cartSubtotal,
        deliveryFee,
        total,
        vat,
        userId: user.id,
        scheduled,
        lang,
        code: code || undefined,
        redeemStreak: canRedeem && redeemStreak,
        discount: disc.amount > 0 ? { amount: disc.amount, title: disc.title, offerId: disc.offer?.id } : undefined,
      });
      if (checkout.mode === "stripe" && checkout.url) {
        window.location.assign(checkout.url);
        return;
      }
      if (!checkout.order) throw new Error("payment.unavailable");
      syncCart();
      toast(t("order.placed"));
      router.push(`/track/${checkout.order.id}`);
    } catch (e) {
      if (["payment.priceChanged", "order.deliveryUnverified", "order.deliveryRadius"].includes((e as Error).message)) {
        invalidatePricing();
        setRetry(n => n + 1);
      }
      if ((e as Error).message === "order.temporarilyClosed") void shop.closure.reload();
      toast(t((e as Error).message) ?? (e as Error).message, "err");
    } finally {
      submitting.current = false;
      setPaying(false);
    }
  };

  if (shop.cartOffline || shop.review) return (
    <main className="container-x pt-32">
      <p role="alert">{t(shop.cartOffline ? "cart.unavailable" : "cart.review")}</p>
      <button className="min-h-11 underline" onClick={() => shop.setCartOpen(true)}>{t("cart.view")}</button>
    </main>
  );

  if (cart.length === 0)
    return (
      <div className="container-x pt-32 text-center">
        <div className="mx-auto grid h-24 w-24 place-items-center rounded-full bg-cream-deep text-cherry/60">
          <svg viewBox="0 0 24 24" width="44" height="44" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
            <circle cx="9" cy="20" r="1.6" /><circle cx="17" cy="20" r="1.6" />
            <path d="M3 4h2.5l2.2 11h9.8l2-8H6.2" />
          </svg>
        </div>
        <h1 className="mt-5 font-display text-3xl font-black text-cherry">{t("cart.empty")}</h1>
        <p className="mt-2 text-cherry/70">Fill it with something hot and delicious first.</p>
        <Link href="/menu" className="mt-6 inline-flex min-h-[48px] items-center rounded-full bg-cherry-bright px-8 font-black text-cream hover:bg-cherry">
          {t("cta.browse")}
        </Link>
      </div>
    );

  return (
    <div className="container-x pt-24 sm:pt-32">
      <motion.div initial={{ opacity: 0, y: 14 }} animate={{ opacity: 1, y: 0 }}>
        <p className="font-script text-2xl text-gold-deep -rotate-1">{t("order.kicker")}</p>
        <h1 className="text-4xl font-black text-cherry">{t("order.title")}</h1>
        <div className="gold-rule mt-4 w-24" />
      </motion.div>

      {hoursReady && !open.open && (
        <div className="mt-6 rounded-2xl border-2 border-cherry-bright/40 bg-cherry-bright/10 p-4 font-bold text-cherry-bright">
          ⏸ {openLabel} — {t("order.closedNote")}.
        </div>
      )}
      {invalidCount > 0 && (
        <div role="status" className="mt-6 flex flex-wrap items-center gap-3 rounded-2xl border-2 border-gold-deep/40 bg-gold/15 p-4 text-sm font-bold text-cherry">
          <div className="min-w-0">
            <p className="font-black">{t("cart.issuesTitle")}</p>
            <p className="mt-1 text-cherry/80">{t("cart.issuesBody")}</p>
          </div>
        </div>
      )}

      <div className="mt-8 grid gap-8 lg:grid-cols-[1fr_380px]">
        <div className="space-y-8">
          {/* 1 · account */}
          <section>
            <h2 className="mb-3 font-display text-xl font-black text-cherry">
              1 · {user ? `${t("order.account")} — moi, ${user.name.split(" ")[0]}!` : t("nav.signin")}
            </h2>
            {user ? (
              <div className="rounded-3xl border border-cherry/10 bg-cream-deep p-5 text-sm font-bold text-cherry/80 shadow-card">
                <OrderStreak compact />
                <p className="mt-4">{user.name} · {user.email}</p>
                {canRedeem && (
                  <label className="mt-4 flex items-center gap-3 rounded-2xl bg-gold/20 px-4 py-3 text-cherry">
                    <input type="checkbox" checked={redeemStreak} onChange={(e) => setRedeemStreak(e.target.checked)} className="h-5 w-5 accent-[#0F3D3E]" />
                    {t("streak.use")}
                  </label>
                )}
                <label className="mt-3 block text-xs font-black uppercase tracking-wide text-cherry/50">{t("order.phone")}</label>
                <input
                  type="tel"
                  autoComplete="tel"
                  className="mt-1 min-h-[44px] w-full rounded-2xl border border-cherry/20 bg-cream px-4"
                  placeholder="Phone for order updates (required)"
                  value={phone}
                  onChange={(e) => setPhone(e.target.value)}
                />
              </div>
            ) : (
              <AuthForm />
            )}
          </section>

          {/* 2 · method */}
          <section>
            <h2 className="mb-3 font-display text-xl font-black text-cherry">2 · {t("order.method")}</h2>
            {deliveryOn ? (
            <div className="flex rounded-full bg-cream-deep p-1">
              {(["pickup", "delivery"] as const).map((mth) => (
                <button
                  key={mth}
                  onClick={() => setType(mth)}
                  className={cx("relative min-h-[48px] flex-1 rounded-full font-black capitalize transition", type === mth ? "text-cream" : "text-cherry")}
                >
                  {type === mth && (
                    <motion.span layoutId="method-pill" className="absolute inset-0 rounded-full bg-cherry-bright" transition={{ type: "spring", bounce: 0.25, duration: 0.5 }} />
                  )}
                  <span className="relative">{mth === "pickup" ? `🥡 ${t("order.pickup")}` : `🛵 ${t("order.delivery")}`}</span>
                </button>
              ))}
            </div>
            ) : (
              <div className="rounded-2xl border border-cherry/15 bg-cream-deep p-4">
                <p className="font-black text-cherry">🥡 {t("order.pickup")}</p>
                <p className="mt-1 text-sm font-bold text-cherry/70">{t("order.deliveryOff")}</p>
              </div>
            )}
            <div className="mt-4 rounded-3xl border border-cherry/10 bg-cream-deep p-5 shadow-card">
              {type === "pickup" ? (
                <p className="text-sm font-bold text-cherry/80">
                  {t("order.pickupAt")} <span className="text-cherry">{RESTAURANT.address}</span>. {t("order.pickupNote")}
                </p>
              ) : (
                <div className="space-y-3">
                  {user && user.addresses.length > 0 && (
                    <div className="flex flex-wrap gap-2">
                      {user.addresses.map((a) => (
                        <button key={a} disabled={paying} onClick={() => selectAddress(a)} className={cx("min-h-[40px] max-w-full break-words rounded-full border px-3 text-xs font-bold", address === a ? "border-cherry bg-cherry text-cream" : "border-cherry/20 text-cherry")}>
                          {a}
                        </button>
                      ))}
                    </div>
                  )}
                  <textarea
                    rows={2}
                    className="min-h-[64px] w-full rounded-2xl border border-cherry/20 bg-cream px-4 py-3 text-sm font-bold"
                    aria-label={t("order.street")}
                    placeholder={t("order.street")}
                    disabled={paying}
                    value={street}
                    onChange={(e) => setBuilding(e.target.value)}
                  />
                  <div className="grid grid-cols-2 gap-2 text-xs font-bold">
                    <label>{t("order.staircase")}
                      <input className="mt-1 min-h-11 w-full rounded-xl border border-cherry/20 bg-cream px-3 text-base"
                        placeholder="B" disabled={paying} value={staircase} onChange={e => setStaircase(e.target.value)} />
                    </label>
                    <label>{t("order.apartment")}
                      <input className="mt-1 min-h-11 w-full rounded-xl border border-cherry/20 bg-cream px-3 text-base"
                        placeholder="53" disabled={paying} value={apartment} onChange={e => setApartment(e.target.value)} />
                    </label>
                  </div>
                  <p className="text-xs font-bold">{t("order.unitHint")}</p>
                  {!addressValid && <p role="alert">{t(address.length > 200 ? "order.addressLength" : "order.unitError")}</p>}
                  {!postalOk && address.trim() !== "" && (
                    <p className="text-xs font-bold text-cherry-bright">
                      {t("order.needPostcode")}
                    </p>
                  )}
                  {hasDistance && (
                    <p className="text-xs font-bold text-cherry/60">
                      {t(serverPricing?.deliveryStatus === "estimated" ? "order.estimatedDistance" : "order.drivingDistance")}: {distance.toLocaleString(lang, { maximumFractionDigits: 4 })} km
                      {serverPricing?.deliveryStatus === "estimated" && <>{" · "}<a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer" className="underline" translate="no">© OpenStreetMap contributors</a></>}
                    </p>
                  )}
                  {unverified && (
                    <div role="status" className="text-sm font-bold text-cherry-bright">
                      {t(serverPricing?.deliveryStatus === "address" ? "order.checkBuilding" :
                        serverPricing?.deliveryStatus === "mismatch" ? "order.mismatch" : "order.deliveryUnverified")}
                      <button className="ml-2 min-h-11 underline" onClick={() => setRetry(n => n + 1)}>{t("cart.retry")}</button>
                    </div>
                  )}
                  {deliveryReady && serverPricing?.postcodeConflict && (
                    <p role="alert" className="text-sm font-bold text-cherry-bright">{t("order.postcodeConflict")}</p>
                  )}
                  {deliveryReady && (
                    <label className="flex min-h-11 items-center gap-3 text-sm font-bold">
                      <input type="checkbox" className="size-5 shrink-0" disabled={paying}
                        checked={confirmed} onChange={e => setConfirmed(e.target.checked)} />
                      <span className="min-w-0 break-words">{t("order.confirmAddress")} <strong>{address}</strong></span>
                    </label>
                  )}
                  {deliveryReady && skipSave && <p className="text-xs">{t("order.skipSave")}</p>}
                  {tooFar && <p className="text-xs font-black text-cherry-bright">{t("order.deliveryRadius")}</p>}
                  {!minOk && (
                    <p className="text-xs font-bold text-cherry-bright">
                      {minimumMessage}
                    </p>
                  )}
                  <input
                    className="min-h-[44px] w-full rounded-2xl border border-cherry/20 bg-cream px-4 text-sm font-bold"
                    placeholder={t("order.courierPhone")}
                    value={phone}
                    onChange={(e) => setPhone(e.target.value)}
                  />
                </div>
              )}
              <textarea
                rows={2}
                className="mt-3 min-h-[56px] w-full rounded-2xl border border-cherry/20 bg-cream px-4 py-3 text-sm font-bold"
                placeholder={t("order.note")}
                value={note}
                onChange={(e) => setNote(e.target.value)}
              />
            </div>
          </section>
        </div>

        {/* summary */}
        <aside className="h-fit rounded-3xl border-2 border-gold/50 bg-cream-deep p-6 shadow-lift lg:sticky lg:top-28">
          <h2 className="font-display text-xl font-black text-cherry">{t("order.summary")}</h2>
          <ul className="mt-4 max-h-72 space-y-3 overflow-y-auto pr-1">
            {cart.map((l) => (
              <li key={l.key} className="flex items-start justify-between gap-3 text-sm">
                <div className="min-w-0">
                  <p className="font-black text-cherry [overflow-wrap:anywhere]">{l.name}</p>
                  <CartLineDetails line={l} />
                  <div className="mt-1.5 flex flex-wrap items-center gap-3">
                    <QtyStepper small qty={l.qty} onChange={(q) => setQty(l.key, q)} />
                    <button onClick={() => removeLine(l.key)} className="text-xs font-bold text-cherry/50 underline hover:text-cherry-bright">{t("cart.remove")}</button>
                  </div>
                  {lineErrors[l.key] && (
                    <div className="mt-1.5 flex flex-wrap items-center gap-2 rounded-lg bg-brick/10 px-2 py-1 text-[11px] font-black text-brick">
                      <span>{t(lineErrorKey(lineErrors[l.key]))}</span>
                      <button type="button" onClick={() => removeLine(l.key)} className="rounded-full border border-brick/40 px-2 py-0.5 hover:bg-brick hover:text-cream">
                        {t("cart.removeBtn")}
                      </button>
                    </div>
                  )}
                </div>
                <span className="text-right font-black tabular-nums">
                  {lineErrors[l.key] ? "—" : (
                    <>
                      {(lineDiscounts[l.key] ?? 0) > 0 && (
                        <span className="mr-1 text-xs font-bold text-cherry/40 line-through">{eur(l.unitPrice * l.qty)}</span>
                      )}
                      {eur(lineNet(l.key, l.unitPrice * l.qty))}
                    </>
                  )}
                </span>
              </li>
            ))}
          </ul>
          <dl className="mt-5 space-y-1.5 border-t-2 border-gold/40 pt-4 text-sm font-bold text-cherry/80">
            <div className="flex justify-between"><dt>{t("cart.subtotal")}</dt><dd className="tabular-nums">{eur(subtotalShown)}</dd></div>
            <div className="flex justify-between"><dt>{t("order.fee")}</dt><dd className="tabular-nums">{type === "delivery" && deliveryReady ? (activeDiscount.freeDelivery ? t("order.free") : eur(deliveryFee)) : "—"}</dd></div>
            {activeDiscount.amount > 0 && (
              <div className="flex justify-between text-[#2e7d32]"><dt>− {activeDiscount.title}</dt><dd className="tabular-nums">−{eur(activeDiscount.amount)}</dd></div>
            )}
            <div className="flex justify-between text-xs text-cherry/60"><dt>{t("order.vat")} {vatPct(settings.vatRate)}</dt><dd className="tabular-nums">{deliveryReady ? eur(vat) : "—"}</dd></div>
            <div className="flex justify-between pt-2 font-display text-xl font-black text-cherry"><dt>{t("order.total")}</dt><dd className="tabular-nums">{deliveryReady ? eur(total) : "—"}</dd></div>
          </dl>
          <div className="mt-3 space-y-2">
            <label className="block text-xs font-black uppercase text-cherry/60">{t("order.promo")}</label>
            <input
              value={code}
              onChange={(e) => setCode(e.target.value)}
              placeholder={t("order.promoPh")}
              className="min-h-[44px] w-full rounded-full border border-cherry/20 bg-cream-deep px-4 text-sm font-bold uppercase placeholder:normal-case placeholder:text-cherry/40"
            />
            {disc.offer?.code && <p className="text-xs font-black text-[#2e7d32]">✓ {disc.title}</p>}
          </div>
          <dl className="mt-4 space-y-1 border-t border-cherry/10 pt-3 text-sm">
            {scheduled ? (
              <div className="flex justify-between font-black text-gold-deep"><dt>{t("pre.scheduled")}</dt><dd>{fmtDate(scheduled.date)} {t("pre.at")} {scheduled.time}</dd></div>
            ) : (
              <div className="flex justify-between"><dt>{t("order.eta")}</dt><dd className="font-black text-cherry">{etaLabel(lang, type)}</dd></div>
            )}
          </dl>
          {scheduled && <p className="mt-2 text-xs text-cherry/70">{t("pre.mix")}</p>}
          {unavailable.length > 0 && (
            <p className="mt-2 rounded-xl bg-brick/10 p-3 text-xs font-black text-brick">{t("cart.unavailBlock")} {unavailable.map((l) => l.name).join(", ")}</p>
          )}
          {preErr && <p className="mt-2 rounded-xl bg-brick/10 p-3 text-xs font-black text-brick">{t(preErr)}</p>}
          {invalidCount > 0 && (
            <p className="mt-2 rounded-xl bg-brick/10 p-3 text-xs font-black text-brick">{t("cart.issuesBlock")}</p>
          )}
          {payBlockers.length > 0 && (
            <ul className="mt-4 space-y-1 rounded-xl bg-brick/10 p-3 text-xs font-black text-brick">
              {payBlockers.map((reason) => <li key={reason}>{reason}</li>)}
            </ul>
          )}
          {addressValid && !serverPricing && (
            <div role="status" className="mt-3 text-sm font-bold">
              {t(shop.priceFailed ? "cart.priceFailed" : "cart.checking")}
              {shop.priceFailed && <button className="ml-2 min-h-11 underline" onClick={() => setRetry(n => n + 1)}>{t("cart.retry")}</button>}
            </div>
          )}
          <button
            disabled={!canPay}
            onClick={() => { void pay(); }}
            aria-disabled={!canPay}
            className={cx(
              "mt-5 min-h-[52px] w-full rounded-full font-black text-cream transition",
              canPay ? "bg-cherry-bright shadow-lift hover:-translate-y-0.5 hover:bg-cherry active:scale-[0.98]" : "bg-cherry/40 hover:bg-cherry/50"
            )}
          >
            {paying ? `${t("order.paying")} 🔒` : serverPricing && deliveryReady ? `${t("order.pay")} · ${eur(total)}` : t("order.pay")}
          </button>
          <p className="mt-2 text-center text-[11px] text-cherry/50">
            {canPay ? t("order.secure") : t("order.payBlocked")}
          </p>
        </aside>
      </div>
    </div>
  );
}
