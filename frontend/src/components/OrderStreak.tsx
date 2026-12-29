"use client";
import Link from "next/link";
import { useEffect, useState } from "react";
import { useLang } from "@/lib/i18n";
import { useShop } from "@/lib/store";
import { apiAccountStreak, apiSubmitWalkInStreak, type OrderStreakStatus } from "@/lib/api";

export default function OrderStreak({ compact = false, walkIn = false }: { compact?: boolean; walkIn?: boolean }) {
  const { user, settings, toast } = useShop();
  const { t } = useLang();
  const cfg = settings.orderStreak;
  const [status, setStatus] = useState<OrderStreakStatus | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [sending, setSending] = useState(false);

  const reload = () => {
    if (!user || !cfg?.enabled) { setStatus(null); return; }
    setLoadError(false);
    apiAccountStreak().then(setStatus).catch(() => { setStatus(null); setLoadError(true); });
  };

  useEffect(() => {
    if (!user || !cfg?.enabled) { setStatus(null); return; }
    let live = true;
    setLoadError(false);
    apiAccountStreak().then((row) => { if (live) setStatus(row); }).catch(() => { if (live) { setStatus(null); setLoadError(true); } });
    return () => { live = false; };
  }, [user, cfg?.enabled]);

  if (!cfg?.enabled) return null;

  const target = cfg.target || 7;
  const count = status?.count ?? 0;
  const ready = Boolean(status?.rewardReady);
  const pending = Boolean(status?.pendingClaim);

  const submitWalkIn = async () => {
    if (!user) return;
    setSending(true);
    try {
      await apiSubmitWalkInStreak();
      toast(t("streak.walkinSent"));
      reload();
    } catch (error) {
      const code = error instanceof Error ? error.message : "";
      toast(code === "streak.claimPending" ? t("streak.walkinSent") : code.startsWith("auth.") ? t("streak.walkinNeedLogin") : t("streak.walkinFailed"), "err");
    } finally {
      setSending(false);
    }
  };

  return (
    <section className="rounded-3xl border border-gold/40 bg-cream-deep p-6 shadow-card">
      <p className="font-script text-xl text-gold-deep -rotate-1">{t("streak.kicker")}</p>
      <h3 className="font-display text-2xl font-black text-cherry">{t("streak.title").replace("{n}", String(target))}</h3>
      {user && (loadError || !status) ? (
        <div className="mt-4 text-sm font-bold text-cherry/70" role="status">
          {loadError ? <>{t("streak.loadError")} <button type="button" className="underline" onClick={reload}>{t("streak.retry")}</button></> : t("streak.loading")}
        </div>
      ) : <>
      {!ready && <p className="mt-2 text-sm font-bold text-cherry/70">
        {t("streak.blurb").replace("{n}", String(target))}
      </p>}
      <ol className="mt-5 flex flex-wrap gap-2" aria-label={t("streak.title").replace("{n}", String(target))}>
        {Array.from({ length: target }, (_, i) => {
          const filled = i < count || ready;
          return (
            <li
              key={i}
              className={`flex h-11 w-11 items-center justify-center rounded-full border-2 text-sm font-black ${filled ? "border-gold bg-gold text-cherry" : "border-cherry/15 bg-cream text-cherry/35"}`}
              aria-current={i === count && !ready ? "step" : undefined}
            >
              {i + 1}
            </li>
          );
        })}
      </ol>
      {!user && (
        <p className="mt-4 text-sm font-bold text-cherry/70">
          <Link href="/login" className="underline decoration-gold underline-offset-4">{t("streak.signin")}</Link>
        </p>
      )}
      {user && ready && (
        <div className="mt-5 rounded-2xl bg-cherry p-4 text-cream">
          <p className="font-black">{t("streak.rewardUnlocked")}</p>
          <p className="mt-1 text-sm">{t("streak.ready")}</p>
          {!compact && <Link href="/menu" className="mt-3 inline-flex min-h-[44px] items-center rounded-full bg-cherry-bright px-5 font-black text-cream hover:bg-gold-deep">{t("streak.chooseItems")}</Link>}
        </div>
      )}
      {user && !ready && (
        <p className="mt-4 text-sm font-bold text-cherry/70">{t("streak.progress").replace("{count}", String(count)).replace("{n}", String(target)).replace("{remaining}", String(Math.max(0, target - count)))}</p>
      )}
      </>}

      {walkIn && !compact && (!user || Boolean(status)) && (
        <div className="mt-5 border-t border-gold/30 pt-4">
          <p className="font-black text-cherry">{t("streak.walkin")}</p>
          <p className="mt-1 text-sm font-bold text-cherry/70">{t("streak.walkinBlurb")}</p>
          {!user ? (
            <p className="mt-3 text-sm font-bold text-cherry/70">
              <Link href="/login" className="underline decoration-gold underline-offset-4">{t("streak.walkinNeedLogin")}</Link>
            </p>
          ) : pending ? (
            <p className="mt-3 rounded-2xl bg-gold/20 px-4 py-3 text-sm font-black text-cherry">{t("streak.walkinSent")}</p>
          ) : ready ? null : (
            <form
              className="mt-3 space-y-3"
              onSubmit={(e) => { e.preventDefault(); void submitWalkIn(); }}
            >
              <button
                type="submit"
                disabled={sending}
                className="min-h-[48px] w-full rounded-full bg-cherry-bright font-black text-cream hover:bg-cherry disabled:opacity-60"
              >
                {sending ? "…" : t("streak.walkinSend")}
              </button>
            </form>
          )}
        </div>
      )}
    </section>
  );
}
