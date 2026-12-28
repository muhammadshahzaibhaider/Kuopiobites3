import { randomUUID } from "node:crypto";

const legacyEnv = "NEXT_PUBLIC_API_BASE_URL";
const hopHeaders = ["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade"];
const responseHeaders = new Set([
  "accept-ranges", "cache-control", "content-disposition", "content-length", "content-range", "content-type",
  "etag", "last-modified", "location", "retry-after", "vary", "x-accel-buffering", "x-kb-maintenance",
]);
const publicFailures = new Set([
  "auth.emailUnavailable", "auth.unavailable", "maintenance.active", "payment.checkoutCleanupFailed",
  "payment.cartSnapshotFailed", "payment.effectsPending", "payment.processingFailed", "payment.refundFailed", "payment.refundUnavailable",
  "payment.required", "payment.sessionBindingFailed", "payment.unavailable", "payment.webhookUnavailable",
  "settings.loadFailed", "settings.persistFailed",
]);

function stripHopHeaders(headers: Headers) {
  for (const value of headers.get("connection")?.split(",") ?? []) {
    const header = value.trim();
    if (/^[!#$%&'*+.^_`|~\w-]+$/.test(header)) headers.delete(header);
  }
  for (const header of hopHeaders) headers.delete(header);
}

function publicFailure(requestId: string, status = 503, error = "net.offline", retryAfter?: string) {
  const headers = new Headers({ "Cache-Control": "no-store", "X-Request-ID": requestId });
  if (retryAfter && /^\d{1,6}$/.test(retryAfter)) headers.set("Retry-After", retryAfter);
  return Response.json({ error, requestId }, { status, headers });
}

export async function forwardUpstream(request: Request): Promise<Response> {
  const requestId = randomUUID();
  const deadline = new AbortController();
  const timeout = setTimeout(() => deadline.abort(), 50_000);
  try {
    // Read the compatibility variable at runtime on the server without inlining it into a build.
    const configured = process.env.API_UPSTREAM_URL || process.env[legacyEnv];
    if (!configured && process.env.NODE_ENV === "production") throw new Error("API upstream is unconfigured");
    const target = new URL(configured || "http://127.0.0.1:4000");
    if (!["http:", "https:"].includes(target.protocol) || target.username || target.password ||
        target.pathname !== "/" || target.search || target.hash) throw new Error("Invalid API upstream origin");
    const incoming = new URL(request.url);
    target.pathname = incoming.pathname;
    target.search = incoming.search;

    const headers = new Headers(request.headers);
    stripHopHeaders(headers);
    for (const header of ["host", "expect", "content-length"]) headers.delete(header);
    headers.set("accept-encoding", "identity");
    headers.set("x-request-id", requestId);
    headers.set("x-forwarded-host", incoming.host);
    const options: RequestInit & { duplex?: "half" } = {
      method: request.method, headers, redirect: "manual", cache: "no-store",
      signal: AbortSignal.any([request.signal, deadline.signal]),
    };
    if (request.body) {
      options.body = request.body;
      options.duplex = "half";
    }
    const upstream = await fetch(target, options);
    const isJson = upstream.headers.get("content-type")?.startsWith("application/json");
    if (upstream.status >= 500 || (upstream.status >= 400 && !isJson)) {
      const body = isJson
        ? await upstream.json().catch(() => null)
        : null;
      if (upstream.body && !upstream.bodyUsed) void upstream.body.cancel().catch(() => {});
      const error = publicFailures.has(body?.error) ? body.error : upstream.status >= 500 ? "net.offline" : "request.failed";
      return publicFailure(requestId, upstream.status, error, upstream.headers.get("retry-after") ?? undefined);
    }

    const outgoing = new Headers(upstream.headers);
    stripHopHeaders(outgoing);
    for (const key of [...outgoing.keys()]) {
      if (!responseHeaders.has(key) && !key.startsWith("ratelimit") && !key.startsWith("access-control-")) outgoing.delete(key);
    }
    // fetch can decompress a response even if the upstream ignored Accept-Encoding.
    if (upstream.headers.has("content-encoding")) outgoing.delete("content-length");
    const location = outgoing.get("location");
    if (location) {
      const destination = new URL(location, target);
      if (destination.origin === target.origin) {
        const fragment = destination.href.endsWith("#") ? "#" : destination.hash;
        outgoing.set("location", `${destination.pathname}${destination.search}${fragment}`);
      }
    }
    for (const cookie of upstream.headers.getSetCookie()) outgoing.append("set-cookie", cookie);
    outgoing.set("x-request-id", requestId);
    return new Response(upstream.body, { status: upstream.status, headers: outgoing });
  } catch {
    if (!request.signal.aborted) console.warn(JSON.stringify({ event: "api.upstreamUnavailable", requestId }));
    return publicFailure(requestId);
  } finally {
    // Only bound the wait for headers and error bodies. Successful kitchen streams keep flowing.
    clearTimeout(timeout);
  }
}
