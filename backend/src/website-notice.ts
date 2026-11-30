import { randomUUID } from "node:crypto";
import { z } from "zod";
import { db } from "./supabase";

const helsinki = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Europe/Helsinki", year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});
const day = 86_400_000;
const localMinute = z.iso.datetime({ local: true, precision: -1 }).regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);

function wallTime(instant: number) {
  return helsinki.format(instant).replace(" ", "T");
}

function helsinkiInstant(value: string | null): number | null {
  if (value === null) return null;
  const nominal = Date.parse(value + ":00Z");
  // Sample both sides of a clock change, then accept only an unambiguous match.
  const candidates = new Set([nominal - day, nominal + day].map((sample) =>
    nominal - (Date.parse(wallTime(sample) + ":00Z") - sample),
  ));
  const matches = [...candidates].filter((instant) => wallTime(instant) === value);
  if (matches.length !== 1) throw new Error("validation.noticeHelsinkiTime");
  return matches[0];
}

const noticeSchema = z.strictObject({
  title: z.string().trim().max(100),
  message: z.string().trim().max(1000),
  enabled: z.boolean(),
  artwork: z.literal("weeks-49-50").optional(),
  startsAt: localMinute.nullable().default(null),
  endsAt: localMinute.nullable().default(null),
});
export const websiteNoticeSaveSchema = noticeSchema.extend({ version: z.uuid().nullable() });
type Notice = z.infer<typeof noticeSchema>;
type SavedNotice = Notice & { version: string };

function schedule({ startsAt, endsAt }: Notice) {
  const start = helsinkiInstant(startsAt);
  const end = helsinkiInstant(endsAt);
  if (start !== null && end !== null && end <= start) throw new Error("validation.noticeSchedule");
  return { start, end };
}

export function publicWebsiteNotice(saved: SavedNotice | null, now = Date.now()) {
  const hidden = { notice: null, nextChangeInMs: null };
  if (!saved?.enabled || !saved.title || !saved.message) return hidden;
  const { start, end } = schedule(saved);
  if (end !== null && now >= end) return hidden;
  if (start !== null && now < start) return { ...hidden, nextChangeInMs: start - now };
  return {
    notice: { version: saved.version, title: saved.title, message: saved.message, ...(saved.artwork ? { artwork: saved.artwork } : {}) },
    nextChangeInMs: end === null ? null : end - now,
  };
}

export async function readWebsiteNotice(): Promise<SavedNotice | null> {
  const { data, error } = await db.from("website_notice").select("configuration,version").eq("id", true).maybeSingle();
  if (error) throw new Error("settings.load.websiteNotice");
  if (!data) return null;
  const result = websiteNoticeSaveSchema.safeParse({ ...data.configuration, version: data.version });
  if (!result.success || !result.data.version) throw new Error("settings.load.websiteNotice");
  return { ...result.data, version: result.data.version };
}

export async function saveWebsiteNotice({ version: expected, ...notice }: z.infer<typeof websiteNoticeSaveSchema>) {
  if (notice.enabled && (!notice.title || !notice.message)) throw new Error("validation.noticeContent");
  schedule(notice);
  const current = await readWebsiteNotice();
  if ((current?.version ?? null) !== expected) throw new Error("settings.concurrentUpdate");
  if (current && current.artwork === notice.artwork && Object.entries(notice).every(([key, value]) => current[key as keyof Notice] === value)) {
    return { saved: current, changed: false };
  }

  const version = randomUUID();
  const values = { version, configuration: notice };
  const table = db.from("website_notice");
  const write = expected === null
    ? table.insert({ id: true, ...values })
    : table.update(values).eq("id", true).eq("version", expected);
  const { data, error } = await write.select("version").maybeSingle();
  if (error?.code === "23505" || (!error && !data)) throw new Error("settings.concurrentUpdate");
  if (error) throw new Error("settings.persist.websiteNotice");
  return { saved: { ...notice, version }, changed: true };
}
