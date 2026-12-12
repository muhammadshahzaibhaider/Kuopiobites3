// The dashboard's existing five-second timer asks for one authoritative snapshot
// per tick. No second scheduler, persisted rows or cross-tab ticket sharing.
export function kitchenStream<T>(
  path: string, poll: () => Promise<T[]>, httpError: (status: number) => Error, readerId: string | undefined,
) {
  type Session = {
    controller: AbortController;
    start: number;
    seq: number;
    reader?: ReadableStreamDefaultReader<string>;
  };
  let active: Session | undefined;
  let retryAfter = 0;
  function reset() {
    active?.controller.abort();
    active = undefined;
  }
  async function read(): Promise<T[]> {
    const now = Date.now();
    if (!readerId || now < retryAfter || typeof BroadcastChannel === "undefined" || typeof TextDecoderStream === "undefined") return poll();
    // Two long requests per tab can starve order actions on HTTP/1.1.
    const navigation = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
    if (!["h2", "h3"].includes(navigation?.nextHopProtocol ?? "")) return poll();
    // A catch-up on focus or a suspended timer must not replay buffered frames.
    if (active && Math.abs(now - active.start - active.seq * 5000) > 500) reset();
    const session: Session = active ??= { controller: new AbortController(), start: now, seq: 0 };
    const timer = setTimeout(() => session.controller.abort(), session.seq ? 1200 : 3000);
    let status = 0;
    try {
      if (!session.reader) {
        const response = await fetch(path, {
          credentials: "include", cache: "no-store", signal: session.controller.signal,
          headers: { accept: "application/x-ndjson", "x-session-scope": "staff", "x-kitchen-reader": readerId },
        });
        if (!response.ok) {
          status = response.status;
          throw httpError(status);
        }
        if (response.headers.get("content-type")?.split(";")[0] !== "application/x-ndjson") {
          // Older server or stream capacity reached. Reuse this ordinary JSON read.
          const json = await response.json();
          if (!Array.isArray(json?.data)) throw new Error("Invalid kitchen response");
          if (active === session) { reset(); retryAfter = Date.now() + 60_000; }
          return json.data;
        }
        if (!response.body) throw new Error("Missing stream");
        session.reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      }
      let line = "";
      while (!line.includes("\n")) {
        const chunk = await session.reader.read();
        if (chunk.done) throw new Error("Stream ended");
        line += chunk.value;
        if (line.length > 8_000_000) throw new Error("Oversized snapshot");
      }
      const frame = JSON.parse(line);
      if (frame?.denied === true) {
        status = 403;
        throw httpError(status);
      }
      if (frame?.seq !== session.seq || !Array.isArray(frame.data) ||
          Math.abs(Date.now() - session.start - session.seq * 5000) > 3000) {
        throw new Error("Invalid or stale snapshot");
      }
      session.seq++;
      if (frame.last && active === session) reset();
      return frame.data;
    } catch (error) {
      if (active !== session) throw error;
      reset();
      if (status && ![406, 415, 502, 504].includes(status)) throw error;
      // A silent proxy, early EOF or interrupted connection gets one ordinary
      // read now, then normal polling before renegotiating. Back off longer if the proxy buffered the response.
      retryAfter = Date.now() + (session.seq === 0 ? 300_000 : 60_000);
      return poll();
    } finally {
      clearTimeout(timer);
    }
  }
  return Object.assign(read, { reset });
}
