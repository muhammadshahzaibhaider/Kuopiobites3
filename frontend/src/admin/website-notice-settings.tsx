"use client";

import { useEffect, useState } from "react";
import { WebsiteNoticeCard, weeks49And50Notice, weeks49And50Message } from "@/components/WebsiteNotice";
import { fetchAdminWebsiteNotice, saveAdminWebsiteNotice, type WebsiteNoticeDraft } from "@/lib/api";
import { Field, GhostBtn, PrimaryBtn, inputCls } from "./ui";

const emptyNotice: WebsiteNoticeDraft = {
  version: null, title: "", message: "", enabled: false, startsAt: null, endsAt: null,
};
const saveErrors: Record<string, string> = {
  "validation.noticeContent": "Enter a title and message before enabling the notice.",
  "validation.noticeHelsinkiTime": "Choose an unambiguous Helsinki time outside the daylight saving clock change.",
  "validation.noticeSchedule": "The end must be after the start.",
  "validation.failed": "Check the title, message, dates and times.",
  "settings.concurrentUpdate": "This notice changed in another session. Reload the saved notice before editing again.",
};

export function WebsiteNoticeSettings() {
  const [draft, setDraft] = useState<WebsiteNoticeDraft | null>(null);
  const [reload, setReload] = useState(0);
  const [preview, setPreview] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");

  useEffect(() => {
    let disposed = false;
    fetchAdminWebsiteNotice().then((notice) => {
      if (!disposed) setDraft(notice ?? emptyNotice);
    }).catch(() => {
      if (!disposed) setError("Could not load the saved website notice.");
    });
    return () => { disposed = true; };
  }, [reload]);

  const reloadSaved = () => {
    setDraft(null);
    setError("");
    setStatus("");
    setPreview(false);
    setReload((value) => value + 1);
  };
  const edit = (changes: Partial<WebsiteNoticeDraft>) => {
    if (!draft) return;
    setDraft({ ...draft, ...changes });
    if (error !== saveErrors["settings.concurrentUpdate"]) setError("");
    setStatus("");
  };
  const save = async () => {
    if (!draft || saving) return;
    setSaving(true);
    setError("");
    setStatus("");
    try {
      setDraft(await saveAdminWebsiteNotice(draft));
      setStatus("Website notice saved.");
    } catch (failure) {
      setError(saveErrors[failure instanceof Error ? failure.message : ""] ?? "Could not save the website notice. Try again.");
    } finally {
      setSaving(false);
    }
  };
  const conflict = error === saveErrors["settings.concurrentUpdate"];

  return (
    <section aria-labelledby="website-notice-heading" className="space-y-3 rounded-xl border border-cherry/10 bg-cream p-4">
      <h3 id="website-notice-heading" className="text-sm font-black text-cherry">Website Notice</h3>
      {draft ? (
        <>
          <fieldset disabled={saving} className="min-w-0 space-y-3">
            <label className="flex items-center gap-2 text-xs font-bold text-cherry/70">
              <input type="checkbox" checked={draft.enabled} onChange={(event) => edit({ enabled: event.target.checked })}
                className="h-4 w-4 accent-cherry" />
              Enable notice
            </label>
            <label className="flex items-center gap-2 text-xs font-bold text-cherry/70">
              <input type="checkbox" checked={draft.artwork === weeks49And50Notice.artwork}
                onChange={(event) => edit(event.target.checked
                  ? { artwork: weeks49And50Notice.artwork, title: weeks49And50Notice.title, message: weeks49And50Message }
                  : { artwork: undefined })}
                className="h-4 w-4 accent-cherry" />
              Use the Weeks 49 &amp; 50 poster
            </label>
            {!draft.artwork && (
              <>
                <Field label="Notice title">
                  <input className={inputCls} value={draft.title} maxLength={100}
                    onChange={(event) => edit({ title: event.target.value })} />
                </Field>
                <Field label="Notice message">
                  <textarea className={inputCls + " py-2"} rows={3} value={draft.message} maxLength={1000}
                    onChange={(event) => edit({ message: event.target.value })} />
                </Field>
              </>
            )}
            <p className="text-xs text-cherry/70">Optional schedule (Europe/Helsinki time)</p>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Starts at">
                <input type="datetime-local" className={inputCls} value={draft.startsAt ?? ""}
                  onChange={(event) => edit({ startsAt: event.target.value || null })} />
              </Field>
              <Field label="Ends at">
                <input type="datetime-local" className={inputCls} value={draft.endsAt ?? ""}
                  onChange={(event) => edit({ endsAt: event.target.value || null })} />
              </Field>
            </div>
          </fieldset>
          <div className="flex flex-wrap items-center gap-2">
            <PrimaryBtn icon="save" onClick={save} disabled={saving || conflict}>{saving ? "Saving…" : "Save notice"}</PrimaryBtn>
            <GhostBtn onClick={() => setPreview((value) => !value)}>{preview ? "Hide preview" : "Preview notice"}</GhostBtn>
            {conflict && <GhostBtn onClick={reloadSaved}>Reload saved notice</GhostBtn>}
          </div>
          {preview && <WebsiteNoticeCard title={draft.title.trim() || "Notice title"} message={draft.message.trim() || "Notice message"} artwork={draft.artwork}
            closeLabel="Close preview" onClose={() => setPreview(false)} />}
        </>
      ) : error ? <GhostBtn onClick={reloadSaved}>Retry loading notice</GhostBtn> : <p role="status">Loading notice…</p>}
      {error && <p role="alert" className="text-sm text-brick">{error}</p>}
      {status && <p role="status" className="text-sm text-cherry">{status}</p>}
    </section>
  );
}
