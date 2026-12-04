"use client";
import { useState } from "react";
import { useShop } from "@/lib/store";
import { inputCls } from "./ui";

export function StoreClosureControl() {
  const { closure, staffRole } = useShop();
  const [mode, setMode] = useState("30");
  const [custom, setCustom] = useState("");
  const [local, setLocal] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  if (staffRole !== "owner") return null;
  const until = closure.snapshot?.until;
  async function save(reopen: boolean) {
    setError("");
    setBusy(true);
    try {
      await closure.change(reopen ? { mode: "reopen" } : mode === "next" ? { mode: "next" }
        : mode === "local" ? { mode: "local", local } : { mode: "duration", minutes: Number(mode === "custom" ? custom : mode) });
    } catch (failure) {
      const code = failure instanceof Error ? failure.message : "";
      setError(code === "settings.concurrentUpdate" ? "Another owner changed the closure. Review the current time and try again."
        : code === "order.invalidClosureTime" ? "Choose a future, unambiguous Helsinki time or a duration." : "Could not save the closure. Check the current status and try again.");
    } finally { setBusy(false); }
  }
  const disabled = busy || !closure.snapshot;
  return <form className="space-y-2 border-t border-cherry/10 pt-3" onSubmit={e => { e.preventDefault(); void save(false); }}>
    {closure.active && until && <p role="status">Closed until {new Date(until).toLocaleString("en-GB", { timeZone: "Europe/Helsinki" })} (Helsinki)</p>}
    <label className="block text-sm font-bold">Temporary closure
      <select className={inputCls} value={mode} onChange={e => setMode(e.target.value)}>
        <option value="30">30 minutes</option><option value="60">1 hour</option>
        <option value="next">Until the next scheduled opening</option><option value="custom">Custom duration</option>
        <option value="local">Select reopening time</option>
      </select>
    </label>
    {mode === "custom" && <label className="block">Minutes<input className={inputCls} type="number" min="1" step="1" required value={custom} onChange={e => setCustom(e.target.value)}/></label>}
    {mode === "local" && <label className="block">Reopening time (Helsinki)<input className={inputCls} type="datetime-local" required value={local} onChange={e => setLocal(e.target.value)}/></label>}
    <button className={inputCls} type="submit" disabled={disabled}>{closure.active ? "Update closure" : "Close store"}</button>
    {closure.active && <button className={inputCls} type="button" disabled={disabled} onClick={() => void save(true)}>Reopen store</button>}
    {error && <p role="alert">{error}</p>}
  </form>;
}
