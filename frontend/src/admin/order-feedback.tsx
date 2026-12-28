"use client";
import { useEffect, useState } from "react";
import { api } from "@/lib/http";
import { useLang } from "@/lib/i18n";
import { GhostBtn } from "./ui";

type Inbox = {
  total: number;
  average: number | null;
  rows: {
    order_id: string; rating: number; comment: string | null; submitted_at: string;
    order?: {
      name: string | null;
      email: string | null;
      items: { name: string; quantity: number; variant: string | null }[];
    };
  }[];
};
const pageSize = 25;

export function OrderFeedbackInbox() {
  const { lang, t } = useLang();
  const [page, setPage] = useState(0);
  const [attempt, setAttempt] = useState(0);
  const [data, setData] = useState<Inbox | null>(null);
  const [error, setError] = useState(false);

  useEffect(() => {
    let active = true;
    setError(false);
    setData(null);
    api<Inbox>(`/api/admin/feedback?page=${page}`, { staff: true }).then(result => {
      if (active) setData(result);
    }).catch(() => {
      if (active) setError(true);
    });
    return () => { active = false; };
  }, [page, attempt]);

  const locale = lang === "fi" ? "fi-FI" : "en-FI";
  const date = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short", timeZone: "Europe/Helsinki" });
  return <section className="space-y-4 text-cherry">
    <h2 className="font-display text-2xl font-black">{t("feedback.inbox")}</h2>
    {error ? <div role="alert">
      <p>{t("feedback.loadError")}</p>
      <GhostBtn onClick={() => setAttempt(attempt + 1)}>{t("feedback.retry")}</GhostBtn>
    </div> : !data ? <p role="status">{t("feedback.loading")}</p> : <>
      <dl className="grid gap-3 sm:grid-cols-2">
        <div className="rounded-2xl bg-cream p-4">
          <dt>{t("feedback.average")}</dt>
          <dd className="text-xl font-black">{data.average === null ? "—" : `${new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(data.average)} / 5`}</dd>
        </div>
        <div className="rounded-2xl bg-cream p-4"><dt>{t("feedback.total")}</dt><dd className="text-xl font-black">{data.total}</dd></div>
      </dl>
      {data.rows.length === 0 ? <p>{t("feedback.empty")}</p> : <ul className="divide-y divide-cherry/10 rounded-2xl bg-cream px-4">
        {data.rows.map(row => <li key={row.order_id} className="space-y-2 py-3">
          <div className="flex flex-wrap justify-between gap-2">
            <span className="font-black">{row.order_id} · {row.rating} / 5 ★</span>
            <time dateTime={row.submitted_at} className="text-sm">{date.format(new Date(row.submitted_at))}</time>
          </div>
          {row.comment && <p className="whitespace-pre-wrap break-words text-sm">{row.comment}</p>}
          <div className="text-sm [overflow-wrap:anywhere]">
            <p><strong>{t("feedback.name")}</strong> {row.order?.name || "—"}</p>
            <p><strong>{t("feedback.email")}</strong> {row.order?.email || "—"}</p>
            <p><strong>{t("feedback.items")}</strong> {row.order?.items.map(item =>
              `${item.quantity}× ${item.name}${item.variant && item.variant !== "—" ? ` (${item.variant})` : ""}`
            ).join(", ") || "—"}</p>
          </div>
        </li>)}
      </ul>}
      <div className="flex flex-wrap gap-2">
        {page > 0 && <GhostBtn onClick={() => setPage(page - 1)}>{t("feedback.previous")}</GhostBtn>}
        {(page + 1) * pageSize < data.total && <GhostBtn onClick={() => setPage(page + 1)}>{t("feedback.next")}</GhostBtn>}
      </div>
    </>}
  </section>;
}
