"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import { orderLineDetails } from "@/lib/cart-lines";
import { eur } from "@/lib/format";
import { StoreClosureControl } from "./store-closure";
import { ticketLines } from "./ticket";
import { RESTAURANT } from "@/lib/menu";
import { todayStrHelsinki } from "@/lib/hours";
import { useLang } from "@/lib/i18n";
import { useShop, useTick } from "@/lib/store";
import { apiAnalyticsReport, apiDashboardTotals, apiOrderExport, apiOrderHistory, type AnalyticsReport, type DashboardTotals } from "@/lib/api";
import type { Order, OrderStatus, Reservation } from "@/lib/types";
import { Ic } from "./icons";
import { Bars, Confirm, DataTable, Drawer, EmptyState, Field, GhostBtn, Pill, PrimaryBtn, StatCard, Toolbar, downloadCSV, fmtDT, inputCls, statusTone, useDelayedReady, SkeletonRows, type Col, type FilterDef } from "./ui";

const NEXT: Record<OrderStatus, OrderStatus> = { placed: "accepted", accepted: "preparing", preparing: "ready", ready: "completed", completed: "completed", cancelled: "cancelled" };
const HISTORY_SORT_COLUMNS: Record<string, string> = {
  id: "id", time: "created_at", cust: "contact_name", total: "total", ready: "estimated_ready_at", status: "status",
};

/* ══ DASHBOARD ══ */
export function DashboardView({ go }: { go: (v: string) => void }) {
  const { orders, orderStatus, settings, saveSettings, logAudit, toast, staffRole, kitchenOrderRead } = useShop();
  const { t } = useLang();
  const [range, setRange] = useState<7 | 30>(7);
  const [savingDelivery, setSavingDelivery] = useState(false);
  const [report, setReport] = useState<AnalyticsReport | null>(null);
  const [totals, setTotals] = useState<DashboardTotals | null>(null);
  const [summaryRefresh, setSummaryRefresh] = useState(0);
  const [summaryError, setSummaryError] = useState(false);
  const [reportRefresh, setReportRefresh] = useState(0);
  const [todayPage, setTodayPage] = useState(1);
  const [todayRecords, setTodayRecords] = useState<{ key: string; orders: Order[]; total: number; updatedAt: number }>();
  const [todayError, setTodayError] = useState<string | null>(null);
  const [summaryUpdated, setSummaryUpdated] = useState<{ day:string; time:number }>();
  const today = todayStrHelsinki();
  const todayKey = today + ":" + todayPage;
  const currentToday = todayRecords?.key === todayKey ? todayRecords : undefined;
  const pageSize = 12;
  // React to meaningful ticket transitions, not every five-second kitchen poll.
  // A slower visible-only reconciliation also covers orders completed elsewhere
  // between polls and Helsinki midnight. The history API remains authoritative.
  const ticketRevision = orders.map(o => `${o.id}:${orderStatus(o)}:${o.paymentStatus}:${o.refunded ?? false}`).sort().join("|");
  const previousRevision = useRef(ticketRevision);
  useEffect(() => {
    if (previousRevision.current !== ticketRevision) {
      previousRevision.current = ticketRevision;
      setSummaryRefresh(value => value + 1);
    }
  }, [ticketRevision]);
  // A ticket may be seen by today's history before the active-order poll, then
  // complete between polls. No change in the active feed's ID list would occur.
  // Reconcile a missing/changed paid open ticket once after a newer successful
  // kitchen snapshot, without fetching history on every unchanged poll.
  const activeStatuses = ["placed", "accepted", "preparing", "ready"];
  const liveStatus = new Map(orders.map(o => [o.id, orderStatus(o)]));
  const mismatch = currentToday?.orders
    .filter(o => !o.refunded && o.paymentStatus === "paid" && activeStatuses.includes(orderStatus(o)) &&
      liveStatus.get(o.id) !== orderStatus(o))
    .map(o => `${o.id}:${orderStatus(o)}:${liveStatus.get(o.id) ?? "missing"}`).sort().join("|") ?? "";
  const reconciledMismatch = useRef("");
  useEffect(() => {
    if (!mismatch) { reconciledMismatch.current = ""; return; }
    if (!currentToday || kitchenOrderRead.failed || kitchenOrderRead.lastSuccess === null ||
        kitchenOrderRead.lastSuccess <= currentToday.updatedAt) return;
    const signature = todayKey + ":" + mismatch;
    if (signature !== reconciledMismatch.current) {
      reconciledMismatch.current = signature;
      setSummaryRefresh(value => value + 1);
    }
  }, [mismatch, todayKey, currentToday, kitchenOrderRead.lastSuccess, kitchenOrderRead.failed]);
  useEffect(() => { setTodayPage(1); }, [today]);
  useEffect(() => {
    const refreshVisible = () => { if (document.visibilityState === "visible") setSummaryRefresh(value => value + 1); };
    const timer = window.setInterval(refreshVisible, 60_000);
    document.addEventListener("visibilitychange", refreshVisible);
    return () => { window.clearInterval(timer); document.removeEventListener("visibilitychange", refreshVisible); };
  }, []);
  useEffect(() => {
    let active = true;
    setTodayError(null);
    apiOrderHistory(`mode=history&today=1&sort=created_at&direction=desc&page=${todayPage}&limit=${pageSize}`)
      .then(value => {
        if (!active) return;
        // Do not render a malformed/history outage response as an empty or
        // fabricated order list; keep last known good data and mark the error.
        if (!value || !Array.isArray(value.orders) || !Number.isSafeInteger(value.total) || value.total < 0 ||
            !value.orders.every(row => row && typeof row.id === "string" && Number.isFinite(row.createdAt) &&
              Number.isFinite(row.total) && (row.type === "delivery" || row.type === "pickup")))
          throw new Error("Invalid today-order history response");
        const maxPage = Math.max(1, Math.ceil(value.total / pageSize));
        if (todayPage > maxPage) { setTodayPage(maxPage); return; }
        setTodayRecords({ key: todayKey, orders: value.orders, total: value.total, updatedAt: Date.now() });
      })
      .catch(() => { if (active) setTodayError(todayKey); });
    return () => { active = false; };
  }, [todayKey, todayPage, summaryRefresh]);

  const deliveryOn = settings.deliveryEnabled !== false;
  const ready = useDelayedReady("dash");
  useEffect(() => {
    if (staffRole === "kitchen") return;
    let active = true;
    apiAnalyticsReport(range).then((value) => { if (active) setReport(value); }).catch(() => { if (active) setReport(null); });
    return () => { active = false; };
  }, [range, staffRole, reportRefresh]);
  useEffect(() => {
    let active = true;
    setSummaryError(false);
    apiDashboardTotals().then((value) => { if (active) { setTotals(value); setSummaryUpdated({ day: today, time: Date.now() }); } }).catch(() => { if (active) setSummaryError(true); });
    return () => { active = false; };
  }, [summaryRefresh, today]);

  const pending = orders.filter((o) => ["placed", "accepted", "preparing"].includes(orderStatus(o)) && !o.refunded).length;
  const offCount = Object.values(settings.offItems).filter((s) => s.off || s.offToday === today).length;

  const days = useMemo(() => (report?.revenueByDay ?? []).map((day) => ({
    label: new Date(`${day.date}T12:00:00`).toLocaleDateString("en-GB", { weekday: "short", timeZone: "Europe/Helsinki" }),
    value: day.revenue,
  })), [report]);

  const top = useMemo((): [string, number][] => (report?.items ?? []).slice(0, 5).map((item) => [item.name, item.quantity]), [report]);
  const liveTotals = summaryUpdated?.day === today ? totals : null;
  const revenueToday = liveTotals?.revenueToday;

  if (!ready) return <SkeletonRows n={8} />;
  return (
    <div className="space-y-5">
      <div className="flex items-center justify-end gap-3">
        {summaryError && <span role="alert" className="text-xs font-bold text-brick">Dashboard totals could not be loaded.</span>}
        {summaryUpdated?.day === today && <span className="text-xs text-cherry/60">Totals updated {new Intl.DateTimeFormat("en-GB",{timeStyle:"short",timeZone:"Europe/Helsinki"}).format(summaryUpdated.time)} (Finland)</span>}
        <GhostBtn onClick={() => { setSummaryRefresh(value => value + 1); setReportRefresh(value => value + 1); }}>Refresh totals</GhostBtn>
      </div>
      <div className="grid gap-3 sm:grid-cols-3 xl:grid-cols-6">
        <StatCard label={t("admin.orders") + " today"} value={liveTotals?.ordersToday ?? "—"} icon="orders" onClick={() => go("orders.history")} />
        <StatCard label="Revenue today" value={revenueToday === undefined ? "—" : eur(revenueToday)} icon="analytics" tone="green" onClick={() => go("analytics.sales")} />
        <StatCard label="Pending orders" value={pending} icon="clock" tone="orange" onClick={() => go("orders.queue")} />
        <StatCard label="Reservations" value={liveTotals?.upcomingReservations ?? "—"} icon="calendar" onClick={() => go("dining.list")} />
        <StatCard label="Off-menu items" value={offCount} icon="warn" tone={offCount ? "red" : "gray"} onClick={() => go("menu.off")} />
        <StatCard label="New sign-ups" value={liveTotals?.signupsToday ?? "—"} icon="users" tone="gold" onClick={() => go("customers")} />
      </div>

      <div className="grid gap-4 lg:grid-cols-3">
        <div className="rounded-2xl border border-cherry/10 bg-cream-deep p-4 lg:col-span-2">
          <div className="flex items-center justify-between">
            <p className="text-[11px] font-black uppercase tracking-wide text-cherry/50">Revenue · last {range} days</p>
            <div className="flex gap-1">
              {([7, 30] as const).map((r) => (
                <button key={r} onClick={() => setRange(r)} className={r === range ? "rounded-lg bg-cherry px-2.5 py-1 text-[11px] font-black text-cream" : "rounded-lg px-2.5 py-1 text-[11px] font-black text-cherry/50"}>{r}d</button>
              ))}
            </div>
          </div>
          <div className="mt-3"><Bars data={days} height={140} formatValue={eur} /></div>
        </div>
        <div className="rounded-2xl border border-cherry/10 bg-cream-deep p-4">
          <p className="text-[11px] font-black uppercase tracking-wide text-cherry/50">Top selling · {range}d</p>
          <ul className="mt-3 space-y-2">
            {top.map(([name, n], i) => (
              <li key={name} className="flex items-center gap-2 text-sm">
                <span className="grid h-6 w-6 place-items-center rounded-lg bg-gold/20 text-[11px] font-black text-gold-deep">{i + 1}</span>
                <span className="min-w-0 flex-1 truncate font-bold text-cherry">{name}</span>
                <span className="font-black tabular-nums text-cherry/60">×{n}</span>
              </li>
            ))}
            {top.length === 0 && <li className="text-xs text-cherry/50">No sales in range yet.</li>}
          </ul>
        </div>
      </div>

      <div className="grid gap-4 lg:grid-cols-3">
        <div className="rounded-2xl border border-cherry/10 bg-cream-deep p-4 lg:col-span-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-black text-cherry">Today's Orders</h2>
            <span className="text-xs font-bold text-cherry/60">{today} · Finland time{currentToday ? ` · ${currentToday.total} orders` : ""}</span>
          </div>
          {todayError === todayKey && <p role="alert" className="mt-2 text-xs font-bold text-brick">Today's orders could not be refreshed. {currentToday ? "Showing last available data." : "Refresh totals to retry."}</p>}
          {!currentToday && todayError !== todayKey && <p role="status" className="mt-3 text-sm text-cherry/60">Loading today's orders…</p>}
          {currentToday && <>
            <p className="mt-1 text-xs text-cherry/60">Updated {new Intl.DateTimeFormat("en-GB",{timeStyle:"short",timeZone:"Europe/Helsinki"}).format(currentToday.updatedAt)} · Paid and refunded orders</p>
            {currentToday.orders.length === 0 && <p className="py-6 text-sm text-cherry/60">No confirmed orders today.</p>}
            <ul aria-label="Today's order list" className="mt-2 divide-y divide-cherry/5">
              {currentToday.orders.map((o) => {
                const status = orderStatus(o);
                const finished = status === "completed" || status === "cancelled" || o.refunded;
                return <li key={o.id}>
                  <button onClick={() => go(finished ? "orders.history" : "orders.queue")} className="flex w-full flex-wrap items-center gap-x-3 gap-y-1 py-3 text-left text-sm hover:bg-cream">
                    <span className="font-black text-cherry">{o.id}</span>
                    <span className="text-xs text-cherry/60">{fmtDT(o.createdAt)} · {t(o.type === "delivery" ? "order.delivery" : "order.pickup")}</span>
                    <span className="ml-auto font-black tabular-nums">{eur(o.total)}</span>
                    <Pill tone={statusTone(status)}>{status}</Pill>
                    {o.refunded && <Pill tone="red">refunded</Pill>}
                  </button>
                </li>;
              })}
            </ul>
            {currentToday.total > pageSize && <div className="mt-3 flex items-center justify-between gap-2 text-xs">
              <GhostBtn disabled={todayPage <= 1} onClick={() => setTodayPage(p => Math.max(1,p-1))}>Previous</GhostBtn>
              <span>Page {todayPage} of {Math.ceil(currentToday.total / pageSize)}</span>
              <GhostBtn disabled={todayPage * pageSize >= currentToday.total} onClick={() => setTodayPage(p => p+1)}>Next</GhostBtn>
            </div>}
          </>}
        </div>
        <div className="space-y-2 rounded-2xl border border-cherry/10 bg-cream-deep p-4">
          <p className="text-[11px] font-black uppercase tracking-wide text-cherry/50">Quick actions</p>
          <p className={deliveryOn ? "text-xs font-black text-[#2e7d32]" : "text-xs font-black text-brick"}>
            Delivery: {deliveryOn ? "ON" : "OFF (pickup only)"}
          </p>
          <StoreClosureControl />
          <PrimaryBtn onClick={() => go("menu.items")}>Add menu item</PrimaryBtn>
          <GhostBtn className="w-full justify-center" onClick={() => go("menu.special")}>★ Set Today's Special</GhostBtn>
          <button
            type="button"
            disabled={savingDelivery}
            onClick={async () => {
              const next = !deliveryOn;
              setSavingDelivery(true);
              try {
                if (await saveSettings({ ...settings, deliveryEnabled: next })) {
                  logAudit(`delivery ${next ? "enabled" : "paused"} from dashboard`);
                  toast(next ? "Delivery is on" : "Delivery paused — pickup only", next ? "ok" : "err");
                }
              } finally { setSavingDelivery(false); }
            }}
            className={deliveryOn
              ? "min-h-[44px] w-full rounded-xl border-2 border-brick px-4 text-sm font-black text-brick hover:bg-brick hover:text-cream"
              : "min-h-[44px] w-full rounded-xl bg-[#2e7d32] px-4 text-sm font-black text-cream"}
          >
            {deliveryOn ? "⏸ Pause delivery only" : "▶ Resume delivery"}
          </button>
        </div>
      </div>
    </div>
  );
}

/* ══ ORDERS ══ */
export function OrdersView({ mode }: { mode: "queue" | "history" | "refunds" }) {
  const { orders, settings, orderStatus, setOrderStatus, setOrderReadyTime, refundOrder, toast, logAudit } = useShop();
  const [fStatus, setFStatus] = useState("all");
  const [fType, setFType] = useState("all");
  const [fDate, setFDate] = useState("all");
  const [group, setGroup] = useState("none");
  const [detail, setDetail] = useState<Order | null>(null);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [refundReason, setRefundReason] = useState("");
  const [readyMinutes, setReadyMinutes] = useState("25");
  const [savingReadyTime, setSavingReadyTime] = useState(false);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(12);
  const [draftSearch, setDraftSearch] = useState("");
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState<{ key: string; dir: 1 | -1 }>({ key: "time", dir: -1 });
  const [revision, setRevision] = useState(0);
  const [history, setHistory] = useState<{ key: string; orders: Order[]; total: number; error?: boolean }>();
  const historyRequest = useRef<{ key: string; result: ReturnType<typeof apiOrderHistory> }>();
  const [exporting, setExporting] = useState(false);
  const ready = useDelayedReady(mode);
  const isHistory = mode !== "queue";
  const filtersQuery = new URLSearchParams({ mode, sort: HISTORY_SORT_COLUMNS[sort.key], direction: sort.dir === 1 ? "asc" : "desc" });
  if (fStatus !== "all") filtersQuery.set("status", fStatus);
  if (fType !== "all") filtersQuery.set("type", fType);
  if (fDate === "today") filtersQuery.set("today", "1");
  if (search) filtersQuery.set("search", search);
  const historyQuery = isHistory ? `${filtersQuery}&page=${page}&limit=${pageSize}` : "";
  const requestKey = `${historyQuery}:${revision}`;
  const currentHistory = history?.key === requestKey ? history : undefined;

  useEffect(() => {
    if (!historyQuery) return;
    let active = true;
    if (historyRequest.current?.key !== requestKey) {
      historyRequest.current = { key: requestKey, result: apiOrderHistory(historyQuery) };
    }
    historyRequest.current.result.then((result) => {
      if (!active) return;
      const lastPage = Math.max(1, Math.ceil(result.total / pageSize));
      if (page > lastPage) setPage(lastPage);
      else setHistory({ ...result, key: requestKey });
    }).catch(() => {
      if (active) setHistory({ key: requestKey, orders: [], total: 0, error: true });
    });
    return () => { active = false; };
  }, [historyQuery, requestKey, page, pageSize]);

  const reloadHistory = () => setRevision((value) => value + 1);
  const setFilter = (setter: (value: string) => void) => (value: string) => { setPage(1); setter(value); };

  const base = useMemo(() => {
    if (isHistory) return currentHistory?.orders ?? [];
    return [...orders].sort((a, b) => b.createdAt - a.createdAt);
  }, [orders, isHistory, currentHistory]);

  useEffect(() => {
    if (!detail) return;
    const live = base.find((o) => o.id === detail.id);
    if (!live && mode === "queue") setDetail(null);
    if (live && (orderStatus(live) !== orderStatus(detail) || live.paymentStatus !== detail.paymentStatus || live.estimatedReadyAt !== detail.estimatedReadyAt)) {
      setDetail(live);
    }
  }, [base, detail, mode, orderStatus]);

  useEffect(() => {
    if (!detail?.estimatedReadyAt) { setReadyMinutes(String(settings.readyTimeMinutes)); return; }
    setReadyMinutes(String(Math.max(5, Math.min(240, Math.ceil((detail.estimatedReadyAt - Date.now()) / 60_000)))));
  }, [detail?.id, detail?.estimatedReadyAt, settings.readyTimeMinutes]);

  const rows = useMemo(() => {
    if (isHistory) return base;
    let list = base;
    if (fStatus !== "all") list = list.filter((o) => orderStatus(o) === fStatus);
    if (fType !== "all") list = list.filter((o) => o.type === fType);
    if (fDate === "today") {
      const today = todayStrHelsinki();
      list = list.filter((o) => new Date(o.createdAt).toLocaleDateString("en-CA", { timeZone: "Europe/Helsinki" }) === today);
    }
    return list;
  }, [base, isHistory, fStatus, fType, fDate, orderStatus]);

  const groups = useMemo(() => {
    if (group === "none") return null;
    const m = new Map<string, Order[]>();
    for (const o of rows) {
      const k = group === "status" ? orderStatus(o) : new Date(o.createdAt).toLocaleString("en-GB", { hour: "2-digit", timeZone: "Europe/Helsinki" }) + ":00";
      if (!m.has(k)) m.set(k, []);
      m.get(k)!.push(o);
    }
    return Array.from(m.entries());
  }, [rows, group, orderStatus]);

  const filters: FilterDef[] = [
    { id: "status", label: "Status", value: fStatus, set: setFilter(setFStatus), options: [{ value: "all", label: "All statuses" }, ...["placed", "accepted", "preparing", "ready", "completed", "cancelled"].map((s) => ({ value: s, label: s }))] },
    { id: "type", label: "Type", value: fType, set: setFilter(setFType), options: [{ value: "all", label: "Pickup + Delivery" }, { value: "pickup", label: "Pickup" }, { value: "delivery", label: "Delivery" }] },
    { id: "date", label: "Date", value: fDate, set: setFilter(setFDate), options: [{ value: "all", label: "All dates" }, { value: "today", label: "Today" }] },
  ];

  const cols: Col<Order>[] = [
    { key: "id", label: "Order #", sort: (o) => o.id, render: (o) => <span className="font-black text-cherry">{o.id}</span> },
    { key: "time", label: "Placed", sort: (o) => o.createdAt, render: (o) => <span className="tabular-nums text-cherry/60">{fmtDT(o.createdAt)}</span> },
    { key: "cust", label: "Customer", sort: (o) => o.customer.name, render: (o) => <span className="font-bold">{o.customer.name}</span> },
    { key: "type", label: "Type", hideMd: true, render: (o) => <Pill tone={o.type === "delivery" ? "teal" : "gray"}>{o.type}</Pill> },
    { key: "items", label: "Items", hideMd: true, render: (o) => (
      <span className="max-w-[280px] text-xs font-bold text-cherry/70">
        {o.lines.map((l) => `${l.qty}× ${l.name}${l.variantLabel ? ` (${l.variantLabel})` : ""}`).join("; ") || "—"}
      </span>
    ) },
    {
      key: "total", label: "Total", sort: (o) => o.total,
      render: (o) => <span className="font-black tabular-nums">{eur(o.total)} {o.loyaltyReward && <Pill tone="gold">Loyalty reward</Pill>}</span>,
    },
    { key: "ready", label: "Ready estimate", hideMd: true, sort: (o) => o.estimatedReadyAt ?? 0, render: (o) => o.estimatedReadyAt ? <span className="whitespace-nowrap text-xs font-bold text-cherry/60">{new Intl.DateTimeFormat("fi-FI", { timeZone: "Europe/Helsinki", hour: "2-digit", minute: "2-digit" }).format(o.estimatedReadyAt)}</span> : <span className="text-xs text-cherry/35">—</span> },
    {
      key: "status", label: "Status", sort: (o) => orderStatus(o),
      render: (o) => (
        <span className="flex items-center gap-2">
          <Pill tone={statusTone(orderStatus(o))}>{orderStatus(o)}</Pill>
          {o.refunded && <Pill tone="red">refunded</Pill>}
          {o.paymentStatus === "pending" && <Pill tone="gold">awaiting payment</Pill>}
          {o.scheduled && <Pill tone="gold">pre-order</Pill>}
        </span>
      ),
    },
    {
      key: "act", label: "Actions",
      render: (o) =>
        mode !== "refunds" && orderStatus(o) !== "completed" ? (
          <button
            onClick={async (e) => { e.stopPropagation(); const next = NEXT[orderStatus(o)]; if (await setOrderStatus(o.id, next)) { if (isHistory) reloadHistory(); toast(`${o.id} → ${next === "accepted" ? "preparing" : next}`); } }}
            className="inline-flex min-h-[30px] items-center gap-1 rounded-lg bg-cherry px-2.5 text-[11px] font-black text-cream hover:bg-cherry-bright"
          >
            <Ic n="chevR" size={12} /> {NEXT[orderStatus(o)]}
          </button>
        ) : (
          <GhostBtn onClick={() => setDetail(o)}><Ic n="eye" size={12} /> View</GhostBtn>
        ),
    },
  ];

  const renderTable = (list: Order[]) => (
    <DataTable
      key={isHistory ? historyQuery : undefined}
      rows={list}
      cols={cols}
      id={(o) => o.id}
      loading={!ready || (isHistory && !currentHistory)}
      serverSort={isHistory ? { ...sort, change: (key) => {
        setPage(1);
        setSort((previous) => ({ key, dir: previous.key === key && previous.dir === 1 ? -1 : 1 }));
      } } : undefined}
      search={(o, q) => o.id.toLowerCase().includes(q) || o.customer.name.toLowerCase().includes(q)}
      selectable
      bulk={(selected, clear) => {
        const picked = base.filter((o) => selected.includes(o.id));
        if (!picked.length) return null;
        return (
          <>
            <span className="text-xs font-black text-cherry">{picked.length} selected</span>
            <GhostBtn onClick={async () => {
              const results = await Promise.all(picked.map((o) => setOrderStatus(o.id, NEXT[orderStatus(o)])));
              if (isHistory && results.some(Boolean)) reloadHistory();
              if (results.every(Boolean)) toast(`${picked.length} advanced`);
              clear();
            }}>Advance status</GhostBtn>
            <GhostBtn onClick={() => { downloadCSV("orders.csv", [["id", "total", "status"], ...picked.map((o) => [o.id, o.total, orderStatus(o)])]); clear(); }}><Ic n="csv" size={12} /> CSV</GhostBtn>
          </>
        );
      }}
      onRow={(o) => setDetail(o)}
      rowMenu={(o) => [
        { label: "View detail", icon: "eye", onClick: () => setDetail(o) },
        { label: "Print ticket", icon: "print", onClick: () => printTicket(o) },
        ...(!o.refunded && o.total > 0 ? [{ label: "Refund…", icon: "trash", danger: true, onClick: () => setDetail(o) }] : []),
      ]}
      empty={<EmptyState icon="orders" title="No orders here" sub={mode === "queue" ? "New orders appear instantly with a sound + badge." : "Orders will show up as customers check out."} />}
    />
  );

  const exportOrders = async () => {
    const columns = ["id", "date", "customer", "type", "total", "status"];
    if (!isHistory) {
      downloadCSV("orders.csv", [columns, ...rows.map((o) => [o.id, fmtDT(o.createdAt), o.customer.name, o.type, o.total, orderStatus(o)])]);
      return;
    }
    setExporting(true);
    try {
      const exported = await apiOrderExport(filtersQuery.toString());
      downloadCSV("orders.csv", [columns, ...exported.map((o) => [o.id, fmtDT(o.createdAt), o.name, o.type, o.total, o.status])]);
    } catch { toast("Orders could not be exported", "err"); }
    finally { setExporting(false); }
  };
  const pageCount = Math.max(1, Math.ceil((currentHistory?.total ?? 0) / pageSize));

  return (
    <div className="overflow-hidden rounded-2xl border border-cherry/10 bg-cream-deep/40">
      {isHistory && <form className="flex flex-wrap items-center gap-2 border-b border-cherry/10 px-4 py-3" onSubmit={(e) => {
        e.preventDefault();
        setPage(1);
        setSearch(draftSearch.trim());
      }}>
        <input className={`${inputCls} max-w-xs`} value={draftSearch} maxLength={120} onChange={(e) => setDraftSearch(e.target.value)} aria-label="Search orders" placeholder="Order number or customer" />
        <button type="submit" className="rounded-lg border border-cherry/20 px-3 py-2 text-xs font-bold">Search</button>
        <GhostBtn onClick={reloadHistory} disabled={!currentHistory}>Refresh orders</GhostBtn>
      </form>}
      <Toolbar
        filters={filters}
        group={group}
        onGroup={setGroup}
        groupOptions={[{ value: "none", label: "No grouping" }, { value: "status", label: isHistory ? "By status on this page" : "By status" }, { value: "hour", label: isHistory ? "By hour on this page" : "By hour" }]}
        action={<PrimaryBtn icon="csv" disabled={exporting} onClick={exportOrders}>Export CSV</PrimaryBtn>}
      />
      {currentHistory?.error ? <p role="alert" className="p-4 text-sm font-bold text-brick">Orders could not be loaded. Use Refresh orders to try again.</p> : groups?.length ? (
        <div className="space-y-4 p-4">
          {groups.map(([k, list]) => (
            <div key={k} className="overflow-hidden rounded-xl border border-cherry/10 bg-cream">
              <p className="border-b border-cherry/10 bg-cream-deep px-4 py-2 text-xs font-black uppercase text-cherry/60">{k} · {list.length}</p>
              {renderTable(list)}
            </div>
          ))}
        </div>
      ) : (
        renderTable(rows)
      )}

      {isHistory && <div className="flex flex-wrap items-center justify-between gap-3 border-t border-cherry/10 px-4 py-3 text-xs font-bold text-cherry/60">
        <label className="flex items-center gap-2">Orders per page
          <select className="rounded-lg border border-cherry/20 bg-cream px-2 py-1" value={pageSize} onChange={(e) => { setPage(1); setPageSize(Number(e.target.value)); }}>
            {[12, 25, 50].map((size) => <option key={size}>{size}</option>)}
          </select>
        </label>
        <div className="flex items-center gap-2">
          <GhostBtn disabled={!currentHistory || page === 1} onClick={() => setPage((value) => value - 1)}>Previous page</GhostBtn>
          <span aria-live="polite">{currentHistory && !currentHistory.error ? `Page ${page} of ${pageCount} · ${currentHistory.total} orders` : `Page ${page}`}</span>
          <GhostBtn disabled={!currentHistory || page >= pageCount} onClick={() => setPage((value) => value + 1)}>Next page</GhostBtn>
        </div>
      </div>}

      <Drawer open={!!detail} onClose={() => setDetail(null)} title={detail ? `Order ${detail.id}` : ""} wide>
        {detail && (
          <div className="space-y-4 text-sm">
            <div className="flex flex-wrap gap-2">
              <Pill tone={statusTone(orderStatus(detail))}>{orderStatus(detail)}</Pill>
              <Pill tone={detail.type === "delivery" ? "teal" : "gray"}>{detail.type}</Pill>
              {detail.scheduled && <Pill tone="gold">pre-order {detail.scheduled.date} {detail.scheduled.time}</Pill>}
            </div>
            {/* timeline */}
            <ol className="flex items-center gap-1">
              {(["placed", "accepted", "preparing", "ready", "completed"] as OrderStatus[]).map((s, i, arr) => {
                const idx = arr.indexOf(orderStatus(detail));
                const done = i <= idx;
                return (
                  <li key={s} className="flex flex-1 flex-col items-center gap-1">
                    <span className={done ? "h-3 w-3 rounded-full bg-[#2e7d32]" : "h-3 w-3 rounded-full bg-cherry/20"} />
                    <span className={done ? "text-[10px] font-black uppercase text-[#2e7d32]" : "text-[10px] font-black uppercase text-cherry/40"}>{s}</span>
                    {i < arr.length - 1 && <span className="sr-only">→</span>}
                  </li>
                );
              })}
            </ol>
            <div className="grid gap-4 sm:grid-cols-2">
              <div>
                <p className="font-black text-cherry">Customer</p>
                <p className="text-cherry/70">{detail.customer.name}</p>
                <p className="text-cherry/70">{detail.customer.phone} · {detail.customer.email}</p>
                {detail.type === "delivery" && <p className="mt-1 font-bold text-cherry">🛵 {detail.address}</p>}
                {detail.note && <p className="mt-1 rounded-lg bg-gold/15 px-2 py-1 text-xs font-bold">Note: {detail.note}</p>}
              </div>
              <div>
                <p className="font-black text-cherry">Items</p>
                <ul className="mt-1 space-y-2 text-cherry/80">
                  {detail.lines.map((l, i) => (
                    <li key={i} className="rounded-lg bg-cream px-2 py-1.5">
                      <div className="flex justify-between gap-2">
                        <span className="font-black text-cherry">{l.qty}× {l.name}</span>
                        <span className="shrink-0 font-black tabular-nums">{eur(l.unitPrice * l.qty)}</span>
                      </div>
                      {orderLineDetails(l).map((row) => (
                        <p key={row} className="text-xs font-bold text-cherry/65">{row}</p>
                      ))}
                    </li>
                  ))}
                </ul>
              </div>
            </div>
            <section className="space-y-3 rounded-xl border border-gold/50 bg-gold/10 p-3">
              <div><h3 className="font-black text-cherry">Customer ready-time estimate</h3><p className="text-xs text-cherry/60">This timestamp is saved to the order and refreshed on the customer tracking page.</p></div>
              {detail.estimatedReadyAt && <p className="text-sm font-black text-cherry">Current estimate: {new Intl.DateTimeFormat("fi-FI", { timeZone: "Europe/Helsinki", dateStyle: "medium", timeStyle: "short" }).format(detail.estimatedReadyAt)}</p>}
              <div className="flex flex-wrap items-end gap-2">
                <Field label="Minutes from now (5–240)"><input type="number" min="5" max="240" step="5" value={readyMinutes} onChange={(e) => setReadyMinutes(e.target.value)} className={inputCls + " w-36"} /></Field>
                <PrimaryBtn icon="clock" disabled={savingReadyTime} onClick={async () => {
                  const minutes = Number(readyMinutes);
                  if (!Number.isInteger(minutes) || minutes < 5 || minutes > 240) { toast("Enter a ready time between 5 and 240 minutes", "err"); return; }
                  setSavingReadyTime(true);
                  const updated = await setOrderReadyTime(detail.id, minutes);
                  setSavingReadyTime(false);
                  if (updated) { if (isHistory) reloadHistory(); setDetail(updated); toast("Customer ready-time estimate saved"); }
                }}>{savingReadyTime ? "Saving…" : "Set estimate"}</PrimaryBtn>
                {detail.estimatedReadyAt && <GhostBtn onClick={async () => { const updated = await setOrderReadyTime(detail.id, null); if (updated) { if (isHistory) reloadHistory(); setDetail(updated); toast("Ready-time estimate cleared"); } }}>Clear</GhostBtn>}
              </div>
              <div className="flex flex-wrap gap-1.5">{[10, 15, 20, 30, 45].map((minutes) => <button key={minutes} type="button" onClick={() => setReadyMinutes(String(minutes))} className="min-h-[34px] rounded-lg border border-cherry/15 bg-cream px-2.5 text-xs font-black text-cherry">+{minutes} min</button>)}</div>
            </section>
            <dl className="space-y-1 rounded-xl border border-cherry/10 bg-cream p-3">
              {detail.loyaltyReward && <div className="font-black text-gold-deep">Loyalty reward{detail.total === 0 ? " — no payment due" : ""}</div>}
              <div className="flex justify-between"><dt>Subtotal</dt><dd className="tabular-nums">{eur(detail.subtotal)}</dd></div>
              <div className="flex justify-between"><dt>Delivery</dt><dd className="tabular-nums">{detail.deliveryFee ? eur(detail.deliveryFee) : detail.discount?.freeDelivery ? "Free" : "—"}</dd></div>
              {detail.discount && detail.discount.amount > 0 && <div className="flex justify-between text-[#2e7d32]"><dt>− {detail.discount.title}</dt><dd>−{eur(detail.discount.amount)}</dd></div>}
              <div className="flex justify-between text-xs text-cherry/60"><dt>VAT</dt><dd className="tabular-nums">{eur(detail.vat)}</dd></div>
              <div className="flex justify-between font-display text-lg font-black text-cherry"><dt>Total</dt><dd className="tabular-nums">{eur(detail.total)}</dd></div>
            </dl>
            <div className="flex flex-wrap gap-2">
              {orderStatus(detail) !== "completed" && (
                <select value={orderStatus(detail)} onChange={async (e) => {
                  const next = e.target.value as OrderStatus;
                  if (await setOrderStatus(detail.id, next) && isHistory) reloadHistory();
                }} className={inputCls + " w-auto"}>
                  {["placed", "accepted", "preparing", "ready", "completed"].map((s) => <option key={s} value={s}>{s}</option>)}
                </select>
              )}
              <GhostBtn onClick={() => printTicket(detail)}><Ic n="print" size={13} /> Print ticket</GhostBtn>
              {(["placed", "accepted", "preparing"] as OrderStatus[]).includes(orderStatus(detail)) && !detail.refunded && (
                <GhostBtn onClick={() => setConfirmCancel(true)}>Cancel order</GhostBtn>
              )}
              {!detail.refunded && detail.total > 0 && (
                <button
                  onClick={async () => { if (await refundOrder(detail.id)) { if (isHistory) reloadHistory(); logAudit(`refund ${detail.id}: ${refundReason || "no reason"}`); toast(`${detail.id} refunded`, "err"); setDetail(null); } }}
                  className="ml-auto min-h-[36px] rounded-lg border border-brick px-3 text-xs font-black text-brick hover:bg-brick hover:text-cream"
                >
                  Refund order
                </button>
              )}
            </div>
            {!detail.refunded && detail.total > 0 && (
              <Field label="Refund reason (logged)">
                <input value={refundReason} onChange={(e) => setRefundReason(e.target.value)} className={inputCls} placeholder="e.g. customer cancelled, kitchen out of stock" />
              </Field>
            )}
          </div>
        )}
      </Drawer>
      <Confirm open={confirmCancel && !!detail} title="Cancel this order?" danger
        body={detail?.loyaltyReward ? (detail.total > 0 ? "The loyalty reward will be returned. Any payment must be refunded separately." : "The loyalty reward will be returned to the customer.") : "Any payment must be refunded separately."}
        onNo={() => setConfirmCancel(false)}
        onYes={async () => {
          if (!detail) return;
          setConfirmCancel(false);
          if (await setOrderStatus(detail.id, "cancelled")) {
            if (isHistory) reloadHistory();
            toast(`${detail.id} cancelled`);
            setDetail(null);
          }
        }} />
    </div>
  );
}

function printTicket(o: Order) {
  const w = window.open("", "_blank", "width=360,height=720");
  if (!w) return;
  /* Never interpolate customer/menu text into document.write: textContent
     prevents a stored note/name from becoming script in the print window. */
  const pre = w.document.createElement("pre");
  pre.style.cssText = "font:13px/1.35 ui-monospace,monospace;white-space:pre-wrap;margin:12px auto;max-width:42ch;text-align:left";
  pre.textContent = ticketLines(o, RESTAURANT, orderLineDetails);
  w.document.body.replaceChildren(pre);
  w.print();
}

/* ══ DINING ══ */
export function DiningView({ mode }: { mode: "calendar" | "list" | "slots" }) {
  const { reservations, reservationRead, refreshReservations, setReservationStatus, settings, saveSettings, toast } = useShop();
  const [month, setMonth] = useState(() => { const d = new Date(); return { y: d.getFullYear(), m: d.getMonth() }; });
  const [selRes, setSelRes] = useState<Reservation | null>(null);
  const [blockedSlotsText, setBlockedSlotsText] = useState(settings.blockedSlots.join("\n"));
  const [blockedDatesText, setBlockedDatesText] = useState(settings.blockedDates.join("\n"));
  const [savingBlocks, setSavingBlocks] = useState(false);
  const [blockError, setBlockError] = useState("");
  const ready = useDelayedReady(mode);

  useEffect(() => {
    if (mode !== "slots") void refreshReservations();
  }, [mode, refreshReservations]);

  useEffect(() => {
    setBlockedSlotsText(settings.blockedSlots.join("\n"));
    setBlockedDatesText(settings.blockedDates.join("\n"));
  }, [settings.blockedSlots, settings.blockedDates]);

  const isCalendarDate = (value: string) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const [year, month, day] = value.split("-").map(Number);
    const parsed = new Date(Date.UTC(year, month - 1, day));
    return parsed.getUTCFullYear() === year && parsed.getUTCMonth() === month - 1 && parsed.getUTCDate() === day;
  };
  const saveBlockedSchedule = async () => {
    const blockedSlots = blockedSlotsText.split("\n").map((value) => value.trim()).filter(Boolean);
    const blockedDates = blockedDatesText.split("\n").map((value) => value.trim()).filter(Boolean);
    if (blockedSlots.some((value) => !/^\d{4}-\d{2}-\d{2}T([01]\d|2[0-3]):[0-5]\d$/.test(value))) {
      setBlockError("Use YYYY-MM-DDTHH:MM for each blocked slot."); return;
    }
    if (blockedDates.some((value) => !isCalendarDate(value))) {
      setBlockError("Use YYYY-MM-DD for each blackout date."); return;
    }
    if (new Set(blockedSlots).size !== blockedSlots.length || new Set(blockedDates).size !== blockedDates.length) {
      setBlockError("Remove duplicate slots and dates before saving."); return;
    }
    setSavingBlocks(true); setBlockError("");
    const ok = await saveSettings({ ...settings, blockedSlots, blockedDates });
    setSavingBlocks(false);
    if (ok) toast("Reservation slot settings saved and reloaded from the database");
  };

  const reservationActions = (
    <div className="mb-3 flex items-center justify-end gap-2 px-3 pt-2">
      {reservationRead === "error" && <span role="alert" className="text-xs font-bold text-brick">Reservations could not be loaded.</span>}
      <GhostBtn onClick={refreshReservations} disabled={reservationRead === "loading"}>Refresh reservations</GhostBtn>
    </div>
  );

  if (mode === "calendar") {
    const first = new Date(month.y, month.m, 1);
    const startDay = (first.getDay() + 6) % 7; // Monday first
    const daysIn = new Date(month.y, month.m + 1, 0).getDate();
    const cells: (number | null)[] = [...Array(startDay).fill(null), ...Array.from({ length: daysIn }, (_, i) => i + 1)];
    const tone = (s?: string) => (s === "accepted" ? "bg-[#2e7d32]/20 border-[#2e7d32]" : s === "declined" ? "bg-brick/10 border-brick/50" : "bg-gold/20 border-gold");
    return (
      <div className="rounded-2xl border border-cherry/10 bg-cream-deep/40 p-4">
        {reservationActions}
        <div className="mb-3 flex items-center justify-between">
          <GhostBtn onClick={() => setMonth((m) => (m.m === 0 ? { y: m.y - 1, m: 11 } : { ...m, m: m.m - 1 }))}>‹</GhostBtn>
          <p className="font-display text-lg font-black text-cherry">{first.toLocaleDateString("en-GB", { month: "long", year: "numeric" })}</p>
          <GhostBtn onClick={() => setMonth((m) => (m.m === 11 ? { y: m.y + 1, m: 0 } : { ...m, m: m.m + 1 }))}>›</GhostBtn>
        </div>
        <div className="grid grid-cols-7 gap-1 text-center text-[10px] font-black uppercase text-cherry/50">
          {["Mo", "Tu", "We", "Th", "Fr", "Sa", "Su"].map((d) => <span key={d} className="py-1">{d}</span>)}
        </div>
        <div className="grid grid-cols-7 gap-1">
          {cells.map((d, i) => {
            const key = d ? `${month.y}-${String(month.m + 1).padStart(2, "0")}-${String(d).padStart(2, "0")}` : "";
            const dayRes = d ? reservations.filter((r) => r.date === key) : [];
            return (
              <div key={i} className={d ? "min-h-[72px] rounded-lg border border-cherry/10 bg-cream p-1" : ""}>
                {d && (
                  <>
                    <p className="text-right text-[10px] font-black text-cherry/50">{d}</p>
                    {dayRes.slice(0, 3).map((r) => (
                      <button key={r.id} onClick={() => setSelRes(r)} className={`mb-0.5 block w-full truncate rounded border px-1 text-left text-[10px] font-bold ${tone(r.status)}`}>
                        {r.time} {r.name}
                      </button>
                    ))}
                    {dayRes.length > 3 && <p className="text-[9px] font-black text-cherry/40">+{dayRes.length - 3} more</p>}
                  </>
                )}
              </div>
            );
          })}
        </div>
        <Drawer open={!!selRes} onClose={() => setSelRes(null)} title={selRes ? `${selRes.name} · ${selRes.party}p` : ""}>
          {selRes && (
            <div className="space-y-3 text-sm">
              <p className="font-black text-cherry">{selRes.date} klo {selRes.time}</p>
              <p className="text-cherry/70">{selRes.phone}{selRes.email ? ` · ${selRes.email}` : ""}</p>
              {selRes.note && <p className="rounded-lg bg-gold/15 p-2 text-xs font-bold">{selRes.note}</p>}
              <Pill tone={statusTone(selRes.status === "accepted" ? "accepted-res" : selRes.status ?? "pending")}>{selRes.status ?? "pending"}</Pill>
              <div className="flex gap-2">
                <GhostBtn onClick={async () => { if (await setReservationStatus(selRes.id, "accepted")) toast("Reservation accepted"); }}>Accept</GhostBtn>
                <GhostBtn onClick={async () => { if (await setReservationStatus(selRes.id, "declined")) toast("Reservation declined", "err"); }}>Decline</GhostBtn>
              </div>
            </div>
          )}
        </Drawer>
      </div>
    );
  }

  if (mode === "slots") {
    return (
      <div className="max-w-2xl space-y-4 rounded-2xl border border-cherry/10 bg-cream-deep/40 p-5">
        <p className="text-sm font-black text-cherry">Table / slot settings</p>
        <Field label="Blocked slots (date-time keys, one per line)">
          <textarea value={blockedSlotsText} onChange={(e) => { setBlockedSlotsText(e.target.value); setBlockError(""); }} rows={4} className={inputCls} placeholder="2026-10-25T18:30" />
        </Field>
        <Field label="Blackout dates (YYYY-MM-DD, one per line)">
          <textarea value={blockedDatesText} onChange={(e) => { setBlockedDatesText(e.target.value); setBlockError(""); }} rows={4} className={inputCls} placeholder="2026-12-25" />
        </Field>
        <p className="text-xs text-cherry/60">Max party size and concurrent slots are enforced by the public reservation flow against these rules. Changes stay in this draft until saved.</p>
        {blockError && <p role="alert" className="rounded-lg bg-brick/10 p-2 text-xs font-bold text-brick">{blockError}</p>}
        <div className="flex justify-end"><PrimaryBtn icon="save" disabled={savingBlocks} onClick={() => { void saveBlockedSchedule(); }}>{savingBlocks ? "Saving…" : "Save slot settings"}</PrimaryBtn></div>
      </div>
    );
  }

  const sorted = [...reservations].sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time));
  return (
    <div className="overflow-hidden rounded-2xl border border-cherry/10 bg-cream-deep/40">
      {reservationActions}
      <DataTable
        rows={sorted}
        id={(r) => r.id}
        loading={!ready || reservationRead === "loading"}
        search={(r, q) => r.name.toLowerCase().includes(q) || r.date.includes(q)}
        cols={[
          { key: "date", label: "Date", sort: (r) => r.date, render: (r) => <span className="font-black">{r.date}</span> },
          { key: "time", label: "Time", sort: (r) => r.time, render: (r) => <span className="tabular-nums">{r.time}</span> },
          { key: "party", label: "Party", render: (r) => <span>{r.party}p</span> },
          { key: "name", label: "Customer", sort: (r) => r.name, render: (r) => <span className="font-bold">{r.name}</span> },
          { key: "contact", label: "Contact", hideMd: true, render: (r) => <span className="text-xs text-cherry/60">{r.phone}</span> },
          { key: "status", label: "Status", render: (r) => <Pill tone={r.status === "accepted" ? "green" : r.status === "declined" ? "red" : "orange"}>{r.status ?? "pending"}</Pill> },
          {
            key: "act", label: "Actions",
            render: (r) => (
              <span className="flex gap-1">
                <GhostBtn onClick={async () => { if (await setReservationStatus(r.id, "accepted")) toast("Accepted"); }}>✓</GhostBtn>
                <GhostBtn onClick={async () => { if (await setReservationStatus(r.id, "declined")) toast("Declined", "err"); }}>✕</GhostBtn>
              </span>
            ),
          },
        ]}
        empty={<EmptyState icon="calendar" title="No reservations" sub="Reservations from the public Dining page land here." />}
      />
    </div>
  );
}
