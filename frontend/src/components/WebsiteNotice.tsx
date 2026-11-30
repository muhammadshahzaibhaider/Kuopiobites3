"use client";

import { useEffect, useId, useState } from "react";
import Image from "next/image";
import { usePathname } from "next/navigation";
import { fetchWebsiteNotice, type WebsiteNotice } from "@/lib/api";
import { useLang } from "@/lib/i18n";

const customerPages = new Set(["/", "/menu", "/about", "/dining", "/reservations", "/favorites"]);
const dismissedInMemory = new Set<string>();
const refreshInterval = 60_000;
const maxTimeout = 2_147_483_647;
const tabHidden = () => document.visibilityState === "hidden";

function dismissalKey(version: string) {
  return `kb_website_notice_dismissed:${version}`;
}

function isDismissed(version: string) {
  try {
    return dismissedInMemory.has(version) || sessionStorage.getItem(dismissalKey(version)) === "1";
  } catch {
    return dismissedInMemory.has(version);
  }
}

function dismissNotice(version: string) {
  dismissedInMemory.add(version);
  try {
    sessionStorage.setItem(dismissalKey(version), "1");
  } catch {
    // Dismissal still lasts through client-side navigation when storage is blocked.
  }
}

export const weeks49And50Notice = {
  artwork: "weeks-49-50" as const,
  title: "Temporary Opening Hours / Tilapäiset aukioloajat",
  english: "Due to some emergency reasons, our shop will be open from",
  englishClosing: "Sorry for the inconvenience. Thank you for understanding!",
  finnish: "Hätätilanteen vuoksi, kauppamme on avoinna",
  finnishClosing: "Pahoittelemme aiheutunutta haittaa. Kiitos ymmärryksestäsi!",
};
const poster = weeks49And50Notice;
export const weeks49And50Message =
  `Week 49 & 50\n${poster.english} 3:00 PM – 12:00 AM. ${poster.englishClosing}\n\nViikot 49 & 50\n${poster.finnish} klo 15:00 – 00:00. ${poster.finnishClosing}`;

export function WebsiteNoticeCard({ title, message, artwork, closeLabel, onClose }: {
  title: string; message: string; artwork?: WebsiteNotice["artwork"]; closeLabel: string; onClose: () => void;
}) {
  const headingId = useId();
  const [imageUnavailable, setImageUnavailable] = useState(false);
  const hasPoster = artwork === poster.artwork;
  const closeButton = (
    <button type="button" onClick={onClose} aria-label={closeLabel}
      className={`grid h-11 w-11 shrink-0 place-items-center text-2xl font-semibold leading-none focus-visible:outline-2 focus-visible:outline-offset-2 ${hasPoster ? "text-cherry-deep hover:text-gold-deep focus-visible:outline-cherry" : "text-cream hover:text-gold-soft focus-visible:outline-gold-soft"}`}>
      <span aria-hidden="true">×</span>
    </button>
  );

  if (hasPoster) {
    return (
      <aside aria-labelledby={headingId} className="flex max-h-[calc(100dvh-1.5rem)] min-w-0 flex-col overflow-hidden rounded-2xl border border-cherry/30 border-t-2 border-t-gold bg-cream text-cherry-deep shadow-2xl">
        <div className="flex shrink-0 items-center justify-between gap-3 px-3 py-1 sm:px-4">
          <h2 id={headingId} className="sr-only">{title}</h2>
          <p className="text-base font-bold text-cherry-deep sm:sr-only">15:00–00:00</p>
          <div className="ml-auto">{closeButton}</div>
        </div>
        <div role="region" aria-labelledby={headingId} tabIndex={0} className="min-h-0 overflow-y-auto px-2 pb-2 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-cherry sm:px-3 sm:pb-3">
          {!imageUnavailable && (
            <div className="isolate overflow-hidden rounded-lg bg-cream">
              <Image src="/notices/weeks-49-50.png" width={900} height={895} alt=""
                loading="eager" unoptimized className="block h-auto w-full mix-blend-darken"
                onError={() => setImageUnavailable(true)} />
            </div>
          )}
          <div className={imageUnavailable ? "space-y-3 p-3" : "space-y-3 p-3 sm:sr-only"}>
            <p lang="en"><strong className="block text-cherry-deep">Week 49 &amp; 50</strong>
              {poster.english} <strong>3:00 PM – 12:00 AM</strong>. {poster.englishClosing}</p>
            <p lang="fi"><strong className="block text-cherry-deep">Viikot 49 &amp; 50</strong>
              {poster.finnish} <strong>klo 15:00 – 00:00</strong>. {poster.finnishClosing}</p>
          </div>
        </div>
      </aside>
    );
  }
  return (
    <aside aria-labelledby={headingId} className="max-h-[min(26rem,55dvh)] overflow-y-auto rounded-2xl border border-gold border-t-4 bg-cherry-deep p-4 text-cream shadow-2xl sm:p-5">
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1" aria-live="polite">
          <h2 id={headingId} className="font-display text-xl font-black [overflow-wrap:anywhere]">{title}</h2>
          <p className="mt-2 whitespace-pre-wrap text-sm text-cream/90 [overflow-wrap:anywhere]">{message}</p>
        </div>
        {closeButton}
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
          setVisible(isDismissed(notice.version) ? null : notice);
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

  if (!eligible || !visible || (visible.artwork && pathname !== "/")) return null;
  return (
    <div className="pointer-events-none fixed inset-0 z-40 grid place-items-center px-[6vw] py-3">
      <div className={visible.artwork ? "pointer-events-auto w-full max-w-[540px]" : "pointer-events-auto w-full max-w-md"}>
        <WebsiteNoticeCard {...visible}
          closeLabel={lang === "fi" ? "Sulje ilmoitus" : "Dismiss website notice"}
          onClose={() => {
            dismissNotice(visible.version);
            setVisible(null);
          }} />
      </div>
    </div>
  );
}
