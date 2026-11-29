"use client";

import { useEffect, useId, useState } from "react";
import { usePathname } from "next/navigation";
import { fetchWebsiteNotice, type WebsiteNotice } from "@/lib/api";
import { useLang } from "@/lib/i18n";

const customerPages = new Set(["/", "/menu", "/about", "/dining", "/reservations", "/favorites"]);
const seenInMemory = new Set<string>();
const refreshInterval = 60_000;
const maxTimeout = 2_147_483_647;
const tabHidden = () => document.visibilityState === "hidden";

function firstShowing(version: string) {
  if (seenInMemory.has(version)) return false;
  seenInMemory.add(version);
  try {
    const key = `kb_website_notice:${version}`;
    if (sessionStorage.getItem(key)) return false;
    sessionStorage.setItem(key, "1");
  } catch {
    // A browser that blocks storage can still deduplicate during this page load.
  }
  return true;
}

export function WebsiteNoticeCard({ title, message, closeLabel, onClose }: {
  title: string; message: string; closeLabel: string; onClose: () => void;
}) {
  const headingId = useId();
  return (
    <aside aria-labelledby={headingId} className="max-h-[min(26rem,55dvh)] overflow-y-auto rounded-2xl border border-gold/50 bg-cream p-4 text-cherry shadow-lift sm:p-5">
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1" aria-live="polite">
          <h2 id={headingId} className="font-display text-xl font-black [overflow-wrap:anywhere]">{title}</h2>
          <p className="mt-2 whitespace-pre-wrap text-sm text-cherry/80 [overflow-wrap:anywhere]">{message}</p>
        </div>
        <button type="button" onClick={onClose} aria-label={closeLabel}
          className="grid h-11 w-11 shrink-0 place-items-center rounded-full border border-cherry/20 text-xl font-black hover:bg-cream-deep">
          <span aria-hidden="true">×</span>
        </button>
      </div>
    </aside>
  );
}

export function WebsiteNoticePopup() {
  const pathname = usePathname();
  const { lang } = useLang();
  const eligible = customerPages.has(pathname ?? "");
  const [visible, setVisible] = useState<WebsiteNotice | null>(null);

  useEffect(() => {
    if (!eligible) {
      setVisible(null);
      return;
    }

    let disposed = false;
    let inFlight = false;
    let currentVersion: string | undefined;
    let refreshTimer: ReturnType<typeof setTimeout>;
    let expiryTimer: ReturnType<typeof setTimeout>;
    let expiresAt: number | undefined;
    const hide = () => {
      clearTimeout(expiryTimer);
      expiresAt = undefined;
      currentVersion = undefined;
      setVisible(null);
    };
    const refresh = async () => {
      if (disposed || tabHidden()) return;
      if (expiresAt !== undefined && Date.now() >= expiresAt) hide();
      if (inFlight) return;
      inFlight = true;
      const requestedAt = performance.now();
      try {
        const { notice, nextChangeInMs } = await fetchWebsiteNotice();
        if (disposed || tabHidden()) return;
        clearTimeout(refreshTimer);
        clearTimeout(expiryTimer);
        // Subtract elapsed time from an expiry so a slow response cannot show
        // a notice that may already have expired.
        const remaining = nextChangeInMs === null ? null
          : nextChangeInMs - (notice ? performance.now() - requestedAt : 0);

        if (!notice || (remaining !== null && remaining <= 0)) hide();
        else if (currentVersion !== notice.version) {
          currentVersion = notice.version;
          setVisible(firstShowing(notice.version) ? notice : null);
        }

        const delay = remaining !== null && remaining > 0
          ? Math.min(remaining, refreshInterval) : refreshInterval;
        // Keep expiration independent of network requests, including an in-flight refresh.
        if (notice && remaining !== null && remaining > 0) {
          expiresAt = Date.now() + remaining;
          if (remaining <= maxTimeout) expiryTimer = setTimeout(hide, remaining);
        } else {
          expiresAt = undefined;
        }
        refreshTimer = setTimeout(refresh, delay);
      } catch {
        if (!disposed) {
          clearTimeout(refreshTimer);
          hide();
          refreshTimer = setTimeout(refresh, refreshInterval);
        }
      } finally {
        inFlight = false;
      }
    };

    void refresh();
    document.addEventListener("visibilitychange", refresh);
    window.addEventListener("focus", refresh);
    return () => {
      disposed = true;
      clearTimeout(refreshTimer);
      clearTimeout(expiryTimer);
      document.removeEventListener("visibilitychange", refresh);
      window.removeEventListener("focus", refresh);
    };
  }, [eligible]);

  if (!eligible || !visible) return null;
  return (
    <div className="fixed inset-x-3 bottom-24 z-40 sm:left-auto sm:right-5 sm:w-96 lg:bottom-6">
      <WebsiteNoticeCard {...visible}
        closeLabel={lang === "fi" ? "Sulje ilmoitus" : "Dismiss website notice"}
        onClose={() => setVisible(null)} />
    </div>
  );
}
