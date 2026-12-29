"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { apiAdjustStreak, apiCreateWalkInStreakForCustomer, apiCustomerStampBalance, type StampBalance } from "@/lib/api";
import { useShop } from "@/lib/store";
import { useLang } from "@/lib/i18n";
import { Field, GhostBtn, inputCls } from "./ui";

type Props = {
  customer: { id: string; name: string; email: string };
  mode: "adjust" | "request";
  onClose: () => void;
};

export function StampDialog({ customer, mode, onClose }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const { toast } = useShop();
  const fi = useLang().lang === "fi";
  const adjust = mode === "adjust";
  const [balance, setBalance] = useState<StampBalance | null>(null);
  const [count, setCount] = useState("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);
  useEffect(() => {
    if (!adjust) return;
    let active = true;
    apiCustomerStampBalance(customer.id).then(value => {
      if (active) { setBalance(value); setCount(String(value.count)); }
    }).catch(() => {
      if (active) setError(fi ? "Leimojen lataaminen epäonnistui." : "Could not load the stamp balance.");
    });
    return () => { active = false; };
  }, [adjust, customer.id, revision, fi]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      if (adjust) {
        if (!balance) return;
        await apiAdjustStreak(customer.id, Number(count), reason.trim(), balance);
      } else {
        await apiCreateWalkInStreakForCustomer(customer.id);
      }
      toast(adjust ? (fi ? "Leimat päivitetty." : "Stamp balance updated.") : (fi ? "Leimapyyntö odottaa hyväksyntää." : "Request sent to Walk-in stamps."));
      onClose();
    } catch (cause) {
      const code = cause instanceof Error ? cause.message : "";
      const messages: Record<string, string> = {
        "streak.balanceChanged": fi ? "Saldo muuttui. Tarkista uusi saldo." : "The balance changed. Review the latest count before saving.",
        "streak.reserved": fi ? "Palkinto on varattu tilaukseen." : "A checkout has reserved this reward.",
        "streak.claimPending": fi ? "Asiakkaalla on jo avoin leimapyyntö." : "This customer already has a pending request.",
        "streak.rewardReady": fi ? "Asiakkaalla on käyttämätön palkinto." : "This customer already has a reward ready.",
        "streak.disabled": fi ? "Leimojen kerääminen on pois käytöstä." : "The loyalty program is disabled.",
      };
      setError(messages[code] || (fi ? "Tallennus epäonnistui. Yritä uudelleen." : "Could not save. Please try again."));
      if (code === "streak.balanceChanged") { setBalance(null); setRevision(n => n + 1); }
    } finally { setBusy(false); }
  }

  const title = adjust ? (fi ? "Muuta leimamäärää" : "Adjust stamps") : (fi ? "Pyydä leimaa" : "Request a walk-in stamp");
  const valid = !adjust || (balance && count !== "" && Number.isInteger(Number(count)) &&
    Number(count) >= 0 && Number(count) <= balance.target && Number(count) !== balance.count && reason.trim().length >= 3);
  return (
    <dialog ref={dialog} aria-labelledby="stamp-title" onCancel={e => { e.preventDefault(); if (!busy) onClose(); }}
      className="m-auto w-[calc(100%-2rem)] max-w-md rounded-3xl border border-gold/40 bg-cream p-6 text-cherry shadow-lift backdrop:bg-black/50">
      <form onSubmit={submit} className="space-y-4">
        <header><h2 id="stamp-title" className="font-display text-2xl font-black">{title}</h2>
          <p className="mt-1 break-words font-bold">{customer.name || customer.email}</p>
          {customer.name && <p className="break-all text-sm text-cherry/70">{customer.email}</p>}
        </header>
        {adjust && balance && <>
          <p>{fi ? "Nykyinen saldo" : "Current balance"} <strong>{balance.count} / {balance.target}</strong></p>
          <Field label={fi ? "Uusi leimamäärä" : "New stamp count"}><input className={inputCls} type="number" min={0} max={balance.target} step={1} required value={count} onChange={e => setCount(e.target.value)} /></Field>
          <Field label={fi ? "Muutoksen syy" : "Reason for adjustment"}><input className={inputCls} required minLength={3} maxLength={200} value={reason} onChange={e => setReason(e.target.value)} /></Field>
        </>}
        {adjust && !balance && !error && <p role="status">{fi ? "Ladataan saldoa…" : "Loading balance…"}</p>}
        {!adjust && <p>{fi ? "Tarkista asiakkaan kuitti. Leima lisätään, kun pyyntö hyväksytään." : "Check the customer’s receipt. The stamp is added when staff approve the request in Walk-in stamps."}</p>}
        {error && <p role="alert" className="text-sm font-bold text-brick">{error}</p>}
        {adjust && error && !balance && <GhostBtn onClick={() => { setError(""); setRevision(n => n + 1); }}>{fi ? "Yritä uudelleen" : "Reload balance"}</GhostBtn>}
        <footer className="flex justify-end gap-2 border-t border-cherry/10 pt-4">
          <GhostBtn disabled={busy} onClick={onClose}>{fi ? "Peruuta" : "Cancel"}</GhostBtn>
          <button type="submit" disabled={!valid || busy} className="rounded-xl bg-cherry px-4 py-2 font-black text-cream disabled:opacity-50">
            {busy ? "…" : adjust ? (fi ? "Tallenna" : "Save balance") : (fi ? "Lähetä pyyntö" : "Send request")}
          </button>
        </footer>
      </form>
    </dialog>
  );
}
