import type { Request, Response } from "express";
import { setTimeout as sleep } from "node:timers/promises";
import { currentAuth, staffById } from "./auth";
import { db } from "./supabase";

// Limit additional background work even when a proxy does not forward disconnects.
const connections = new Map<string, number>();
const interval = 5_000;
const frames = 12;

export async function kitchenResponse(req: Request, res: Response, snapshot: () => Promise<unknown[]>) {
  if (res.destroyed || res.writableEnded) return;
  const auth = currentAuth(req);
  const token = (req as Request & { accessToken?: string }).accessToken;
  res.vary("Accept");
  if (req.method !== "GET" || req.get("Accept") !== "application/x-ndjson" ||
      !auth?.role || !token || (connections.get(auth.sub) ?? 0) >= 6) {
    return res.json({ data: await snapshot() });
  }
  const id = auth.sub;
  connections.set(id, (connections.get(id) ?? 0) + 1);
  const controller = new AbortController();
  const stop = () => controller.abort();
  res.once("close", stop);
  const deadline = setTimeout(() => { stop(); res.end(); }, frames * interval);
  const start = Date.now();
  try {
    res.set("Content-Type", "application/x-ndjson");
    res.set("Cache-Control", "private, no-store, no-transform");
    res.set("X-Accel-Buffering", "no");
    for (let seq = 0; seq < frames; seq++) {
      if (seq) {
        // No catch-up bursts. Reconnect with a normal cookie-bearing request
        // for token renewal or when a read has overrun its five-second slot.
        const delay = start + seq * interval - Date.now();
        if (delay <= 0) break;
        await sleep(delay, undefined, { signal: controller.signal });
        if (res.destroyed || res.writableEnded || res.writableNeedDrain) break;
        const { data, error } = await db.auth.getUser(token);
        if (error || data.user?.id !== id || controller.signal.aborted) break;
        const staff = await staffById(id);
        if (controller.signal.aborted) break;
        if (!staff || staff.role !== auth.role) {
          res.write(JSON.stringify({ denied: true }) + "\n");
          break;
        }
      }
      if (res.destroyed || res.writableEnded || controller.signal.aborted) break;
      const rows = await snapshot();
      if (controller.signal.aborted) break;
      res.write(JSON.stringify({ seq, data: rows, last: seq === frames - 1 }) + "\n");
    }
    if (!res.writableEnded) res.end();
  } catch (error) {
    if (!controller.signal.aborted) {
      if (!res.headersSent) throw error;
      // A partial stream must never be interpreted as an empty successful list.
      res.end();
    }
  } finally {
    clearTimeout(deadline);
    res.off("close", stop);
    const remaining = (connections.get(id) ?? 1) - 1;
    if (remaining) connections.set(id, remaining);
    else connections.delete(id);
  }
}
