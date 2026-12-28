import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "./http";

type Snapshot = { until: string | null; serverTime: number };
export type ClosureChange = { mode: "duration"; minutes: number } | { mode: "local"; local: string }
  | { mode: "next" | "reopen" };

export function useStoreClosure(enabled: boolean) {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [active, setActive] = useState(false);
  const sequence = useRef(0);
  const accept = useCallback((value: Snapshot) => {
    setSnapshot(value);
    setActive(!!value.until && Date.parse(value.until) > value.serverTime);
  }, []);
  const reload = useCallback(async () => {
    const request = ++sequence.current;
    try {
      const value = await api<Snapshot>("/api/store-closure", { timeoutMs: 5000 });
      if (sequence.current === request) accept(value);
    } catch { /* Keep last known state. Checkout also checks the database. */ }
  }, [accept]);

  useEffect(() => {
    if (!enabled) return;
    const refresh = () => { if (!document.hidden) void reload(); };
    refresh();
    const timer = window.setInterval(refresh, 30_000);
    document.addEventListener("visibilitychange", refresh);
    window.addEventListener("online", refresh);
    return () => {
      ++sequence.current;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
      window.removeEventListener("online", refresh);
    };
  }, [enabled, reload]);

  useEffect(() => {
    if (!snapshot?.until) return;
    const delay = Date.parse(snapshot.until) - snapshot.serverTime;
    if (!(delay > 0 && delay <= 2_147_483_647)) return;
    const timer = window.setTimeout(() => { setActive(false); void reload(); }, delay);
    return () => clearTimeout(timer);
  }, [snapshot, reload]);

  async function change(value: ClosureChange) {
    if (!snapshot) throw new Error("settings.loadFailed");
    try {
      const saved = await api<Snapshot>("/api/store-closure", {
        method: "PUT", staff: true, body: { expected: snapshot.until, change: value },
      });
      ++sequence.current;
      accept(saved);
    } catch (error) {
      await reload();
      throw error;
    }
  }
  return { snapshot, active, change, reload };
}
