"use client";

import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { usePathname } from "next/navigation";
import { api } from "@/lib/http";
import { useLang } from "@/lib/i18n";
import { useShop } from "@/lib/store";

const sessionCookie = "kb_feedback_visit";
const requestTimeout = 5_000;
const buttonClass = "min-h-[44px] rounded-full border-2 border-cherry px-4 text-sm font-black text-cherry hover:bg-cherry hover:text-cream";

function browserSession() {
  const getOrCreate = () => {
    const current = document.cookie.split("; ").find(cookie => cookie.startsWith(sessionCookie + "="))?.split("=")[1];
    if (current && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(current)) return current;
    const session = crypto.randomUUID();
    document.cookie = `${sessionCookie}=${session}; Path=/; SameSite=Lax${location.protocol === "https:" ? "; Secure" : ""}`;
    return document.cookie.includes(`${sessionCookie}=${session}`) ? session : null;
  };
  // Share one visit ID even when two tabs initialize at the same time.
  return navigator.locks ? navigator.locks.request(sessionCookie, getOrCreate) : Promise.resolve(getOrCreate());
}

type Selection = { customer: string; orderId: string; manual: boolean };
const FeedbackContext = createContext<{ eligible: string[]; open: (id: string) => void }>({
  eligible: [], open: () => {},
});

export function OrderFeedbackProvider({ children }: { children: ReactNode }) {
  const { user, cartOpen, loginGate, toast } = useShop();
  const { t } = useLang();
  const pathname = usePathname();
  const customer = user?.id;
  const [selection, setSelection] = useState<Selection | null>(null);
  const [eligibility, setEligibility] = useState<{ customer: string; ids: string[] } | null>(null);
  const shown = useRef(new Set<string>());
  const eligible = eligibility && eligibility.customer === customer ? eligibility.ids : [];
  const selected = selection && selection.customer === customer ? selection : null;
  const tracking = pathname === "/track" || pathname?.startsWith("/track/");
  const canShow = Boolean(customer && !cartOpen && !loginGate &&
    (tracking || pathname === "/" || pathname === "/account"));
  const shouldReadHistory = pathname === "/account";

  useEffect(() => {
    if (!customer) {
      setSelection(null);
      setEligibility(null);
      return;
    }
    if (!canShow && !shouldReadHistory) return;
    let active = true;
    let busy = false;
    const check = async () => {
      if (!active || busy || document.visibilityState !== "visible") return;
      busy = true;
      try {
        if (shouldReadHistory) {
          const ids = await api<string[]>("/api/account/feedback", { timeoutMs: requestTimeout });
          if (active && Array.isArray(ids)) setEligibility({ customer, ids });
        }
        if (!active || !canShow || selected || shown.current.has(customer)) return;
        const trackingOrder = tracking
          ? (pathname === "/track" ? new URLSearchParams(location.search).get("id") : pathname?.split("/")[2])
          : undefined;
        if (tracking && !trackingOrder) return;
        const session = await browserSession();
        if (!active || !session) return;
        const { orderId } = await api<{ orderId: string | null }>("/api/account/feedback/prompt", {
          method: "POST", body: { session, ...(trackingOrder ? { trackingOrder } : {}) }, timeoutMs: requestTimeout,
        });
        if (orderId) {
          shown.current.add(customer);
          if (active) setSelection(current => current ?? { customer, orderId, manual: false });
        }
      } catch { /* Feedback availability must not gate any customer page. */ }
      finally { busy = false; }
    };
    void check();
    const timer = window.setInterval(check, 60_000);
    document.addEventListener("visibilitychange", check);
    window.addEventListener("online", check);
    return () => {
      active = false;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", check);
      window.removeEventListener("online", check);
    };
  }, [customer, canShow, shouldReadHistory, tracking, pathname, selected]);

  function done(orderId: string, submitted: boolean) {
    setSelection(current => current?.orderId === orderId && current.customer === customer ? null : current);
    setEligibility(current => current?.customer === customer && current
      ? { ...current, ids: current.ids.filter(id => id !== orderId) } : current);
    if (submitted) toast(t("feedback.thanks"));
  }

  return (
    <FeedbackContext.Provider value={{ eligible, open: orderId => {
      if (customer) setSelection({ customer, orderId, manual: true });
    } }}>
      {children}
      {canShow && selected && <FeedbackForm key={selected.customer + ":" + selected.orderId} selected={selected}
        close={() => setSelection(null)} done={done} />}
    </FeedbackContext.Provider>
  );
}

export function GiveFeedback({ orderId }: { orderId: string }) {
  const { eligible, open } = useContext(FeedbackContext);
  const { t } = useLang();
  if (!eligible.includes(orderId)) return null;
  return <button type="button" className={buttonClass} onClick={() => open(orderId)}>{t("feedback.give")}</button>;
}

function FeedbackForm({ selected, close, done }: {
  selected: Selection; close: () => void; done: (id: string, submitted: boolean) => void;
}) {
  const { t } = useLang();
  const title = useRef<HTMLHeadingElement>(null);
  const [rating, setRating] = useState(0);
  const [comment, setComment] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const chars = Array.from(comment).length;

  useEffect(() => {
    if (!selected.manual) return;
    const previous = document.activeElement;
    title.current?.focus();
    return () => { if (previous instanceof HTMLElement && previous.isConnected) previous.focus(); };
  }, [selected.manual]);

  return <section role="dialog" aria-labelledby="order-feedback-title"
    className="fixed inset-x-3 bottom-20 z-40 mx-auto max-h-[75dvh] max-w-md overflow-auto rounded-3xl border-2 border-gold/60 bg-cream-deep p-4 text-cherry shadow-lift sm:inset-x-auto sm:bottom-5 sm:right-5 sm:p-6"
    onKeyDown={event => { if (event.key === "Escape") { event.stopPropagation(); close(); } }}>
    <h2 ref={title} tabIndex={-1} id="order-feedback-title" className="font-display text-xl font-black">{t("feedback.title")}</h2>
    <p className="mt-1 text-sm">{selected.orderId} · {t("feedback.private")}</p>
    <form className="mt-4 space-y-3" onSubmit={async event => {
      event.preventDefault();
      if (busy || rating < 1 || chars > 500) return;
      setBusy(true);
      setError("");
      try {
        await api("/api/account/feedback/" + encodeURIComponent(selected.orderId), {
          method: "POST", body: { rating, comment }, timeoutMs: requestTimeout,
        });
        done(selected.orderId, true);
      } catch (failure) {
        const code = failure instanceof Error ? failure.message : "";
        if (code === "feedback.submitted" || code === "feedback.ineligible") {
          done(selected.orderId, code === "feedback.submitted");
        } else setError(t("feedback.error"));
      } finally { setBusy(false); }
    }}>
      <fieldset>
        <legend className="text-sm font-black">{t("feedback.rating")}</legend>
        <div className="flex flex-wrap gap-1">
          {[1, 2, 3, 4, 5].map(value => <label key={value} className="relative">
            <input className="peer sr-only" type="radio" name="rating" value={value} required
              aria-label={`${value} / 5`} checked={rating === value} onChange={() => setRating(value)} />
            <span aria-hidden="true" className="grid h-11 w-11 cursor-pointer place-items-center rounded-lg text-3xl peer-focus-visible:outline peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2">
              {value <= rating ? "★" : "☆"}
            </span>
          </label>)}
        </div>
      </fieldset>
      <label className="block text-sm font-bold">
        {t("feedback.comment")}
        <textarea rows={3} className="mt-1 block w-full rounded-xl border border-cherry/30 bg-cream p-2"
          value={comment} onChange={event => setComment(event.target.value)} aria-describedby="order-feedback-length" />
      </label>
      <p id="order-feedback-length" className={`text-xs ${chars > 500 ? "font-bold text-brick" : ""}`}>{chars}/500</p>
      {error && <p role="alert" className="text-sm text-brick">{error}</p>}
      <div className="flex flex-wrap gap-2">
        <button type="submit" disabled={rating === 0 || busy || chars > 500}
          className="min-h-[44px] rounded-full bg-cherry px-4 text-sm font-black text-cream disabled:opacity-50">{t("feedback.submit")}</button>
        <button type="button" className={buttonClass} onClick={close}>{t("feedback.later")}</button>
      </div>
    </form>
  </section>;
}
