import { NextResponse, type NextRequest } from "next/server";
import { maintenancePage } from "./lib/maintenance";

const headers = {
  "Cache-Control": "private, no-store, max-age=0",
  "Retry-After": "300",
  "X-KB-Maintenance": "1",
};

export function proxy(request: NextRequest) {
  if (process.env.MAINTENANCE_MODE !== "true") return NextResponse.next();
  const { pathname, searchParams } = request.nextUrl;
  const path = pathname.replace(/\/+$/, "");
  if (path.startsWith("/api/")) {
    // Answer the existing customer status check directly. Forwarding to an
    // unavailable API would lose the marker needed by an already-open tab.
    const customerCheck = request.method === "GET" && path === "/api/store-closure" &&
      request.headers.get("x-kb-storefront") === "1";
    const purchase = request.method === "POST" && /^\/api\/(checkout\/session|orders)$/i.test(path);
    if (customerCheck || purchase) {
      return NextResponse.json({ error: "maintenance.active" }, { status: 503, headers });
    }
    return NextResponse.next();
  }
  // This exception only reaches the existing authenticated/verified return flow.
  // Never infer payment from browser parameters.
  if (path === "/admin" || path.startsWith("/admin/") ||
      (path === "/track" && searchParams.get("payment") === "success" &&
        /^[a-zA-Z0-9_-]{1,100}$/.test(searchParams.get("id") ?? ""))) return NextResponse.next();

  const lang = searchParams.get("lang");
  const fi = lang === "fi" || (lang !== "en" && /^fi\b/i.test(request.headers.get("accept-language") || ""));
  return new NextResponse(maintenancePage(fi), {
    status: 503,
    headers: { ...headers, "Content-Type": "text/html; charset=utf-8", "Referrer-Policy": "no-referrer" },
  });
}

export const config = {
  matcher: ["/((?!_next/static/|_next/image$|media/|img/|brand/|menu/.*\\.|notices/|logo\\.png$|favicon[^/]*$|apple-touch-icon\\.png$|robots\\.txt$).*)"],
};
