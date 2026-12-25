import type { NextFunction, Request, Response } from "express";
import { randomBytes } from "node:crypto";
import { CFG } from "./config";
import { authClient, db } from "./supabase";

export type Role = "owner" | "manager" | "kitchen";
function isStaffRole(role: unknown): role is Role {
  return role === "owner" || role === "manager" || role === "kitchen";
}

export interface TokenPayload {
  sub: string;
  scope: "customer" | "staff";
  role?: Role;
  name?: string;
}

const cookieValue = (req: Request, name: string): string | null => {
  const raw = req.headers.cookie || "";
  for (const pair of raw.split(";")) {
    const index = pair.indexOf("=");
    if (index < 0) continue;
    if (pair.slice(0, index).trim() === name) {
      try { return decodeURIComponent(pair.slice(index + 1).trim()); } catch { return null; }
    }
  }
  return null;
};

const cookieFlags = (maxAgeSeconds?: number) => [
  "Path=/",
  "HttpOnly",
  `SameSite=${CFG.cookieSameSite[0].toUpperCase()}${CFG.cookieSameSite.slice(1)}`,
  ...(CFG.cookieSecure ? ["Secure"] : []),
  ...(maxAgeSeconds === undefined ? [] : [`Max-Age=${maxAgeSeconds}`]),
].join("; ");

const csrfFlags = (maxAgeSeconds?: number) => [
  "Path=/",
  `SameSite=${CFG.cookieSameSite[0].toUpperCase()}${CFG.cookieSameSite.slice(1)}`,
  ...(CFG.cookieSecure ? ["Secure"] : []),
  ...(maxAgeSeconds === undefined ? [] : [`Max-Age=${maxAgeSeconds}`]),
].join("; ");

export function newCsrfToken(): string {
  return randomBytes(32).toString("base64url");
}

export function ensureCsrfCookie(res: Response, req: Request): string {
  const existing = cookieValue(req, CFG.csrfCookieName);
  if (existing && /^[A-Za-z0-9_-]{32,}$/.test(existing)) return existing;
  const token = newCsrfToken();
  res.append("Set-Cookie", `${CFG.csrfCookieName}=${encodeURIComponent(token)}; ${csrfFlags(8 * 60 * 60)}`);
  return token;
}

export function clearSessionCookies(res: Response, opts: { keepCsrf?: boolean; staffOnly?: boolean } = {}): void {
  if (!opts.staffOnly) res.append("Set-Cookie", `${CFG.customerCookieName}=; ${cookieFlags(0)}`);
  res.append("Set-Cookie", `${CFG.staffCookieName}=; ${cookieFlags(0)}`);
  if (!opts.staffOnly) res.append("Set-Cookie", `kb_customer_refresh=; ${cookieFlags(0)}`);
  res.append("Set-Cookie", `kb_staff_refresh=; ${cookieFlags(0)}`);
  if (!opts.staffOnly) res.append("Set-Cookie", `kb_remember=; ${cookieFlags(0)}`);
  /* The CSRF cookie is a per-browser double-submit token, not a session secret.
     Clearing it on logout orphaned the SPA's cached token and made every later
     mutation fail with csrf.invalid until a full page reload. */
  if (!opts.keepCsrf) res.append("Set-Cookie", `${CFG.csrfCookieName}=; ${csrfFlags(0)}`);
}

function setSessionCookie(res: Response, scope: "customer" | "staff", accessToken: string, refreshToken: string, remember = true): void {
  const name = scope === "staff" ? CFG.staffCookieName : CFG.customerCookieName;
  const refreshName = scope === "staff" ? "kb_staff_refresh" : "kb_customer_refresh";
  /* remember=false → browser-session cookies (no Max-Age) so the login ends
     when the browser closes; staff sessions always persist on the device. */
  const accessMaxAge = remember ? 60 * 60 : undefined;
  const refreshMaxAge = remember ? 30 * 24 * 60 * 60 : undefined;
  res.append("Set-Cookie", `${name}=${encodeURIComponent(accessToken)}; ${cookieFlags(accessMaxAge)}`);
  res.append("Set-Cookie", `${refreshName}=${encodeURIComponent(refreshToken)}; ${cookieFlags(refreshMaxAge)}`);
  /* The marker lets token refreshes keep the caller's remember-me choice.
     Pre-marker sessions default to remembered, matching the old 30-day cookie. */
  res.append("Set-Cookie", `kb_remember=${remember ? "1" : "0"}; ${cookieFlags(refreshMaxAge)}`);
}

export function issueCustomerSession(res: Response, accessToken: string, refreshToken: string, remember = true): void {
  setSessionCookie(res, "customer", accessToken, refreshToken, remember);
}

export function issueStaffSession(res: Response, accessToken: string, refreshToken: string, remember = true): void {
  setSessionCookie(res, "staff", accessToken, refreshToken, remember);
}

/**
 * Reads the HttpOnly cookie selected by the caller's scope header. A bearer
 * fallback is retained for the documented Supabase/migration bridge, but the
 * application never returns bearer tokens to the browser.
 */
export async function readAuth(req: Request, res: Response, next: NextFunction): Promise<void> {
  const requestedScope = req.headers["x-session-scope"] === "staff" ? "staff" : "customer";
  const cookie = cookieValue(req, requestedScope === "staff" ? CFG.staffCookieName : CFG.customerCookieName);
  const refreshName = requestedScope === "staff" ? "kb_staff_refresh" : "kb_customer_refresh";
  const refreshToken = cookieValue(req, refreshName);
  const authorization = req.headers.authorization || "";
  const bearer = authorization.match(/^Bearer\s+(.+)$/i)?.[1];
  const accessToken = cookie || bearer;
  (req as any).auth = null;
  (req as any).authSource = cookie ? "cookie" : bearer ? "bearer" : "none";
  (req as any).accessToken = accessToken ?? null;
  if (!accessToken && !refreshToken) return next();

  try {
    // A staff auth outage must not look like a revoked kitchen session.
    const unavailable = (error: { status?: number } | null) =>
      requestedScope === "staff" && req.method === "GET"
      && error && ![400, 401, 403].includes(error.status ?? 0);
    const lookup = accessToken ? await db.auth.getUser(accessToken) : null;
    if (unavailable(lookup?.error ?? null)) return void res.status(503).json({ error: "auth.unavailable" });
    let user = lookup?.data.user ?? null;
    if (!user && refreshToken) {
      const { data, error } = await authClient().auth.refreshSession({ refresh_token: refreshToken });
      if (unavailable(error)) return void res.status(503).json({ error: "auth.unavailable" });
      if (!error && data.session && data.user) {
        const remembered = cookieValue(req, "kb_remember") !== "0";
        setSessionCookie(res, requestedScope, data.session.access_token, data.session.refresh_token, remembered);
        user = data.user;
        (req as any).authSource = "cookie";
        (req as any).accessToken = data.session.access_token;
      }
    }
    if (user) {
      (req as any).auth = { sub: user.id, scope: requestedScope } satisfies TokenPayload;
      (req as any).supabaseUser = user;
    }
    next();
  } catch (error) {
    next(error);
  }
}

export function currentAuth(req: Request): TokenPayload | null {
  return ((req as any).auth as TokenPayload | null) ?? null;
}

export async function customerRow(id: string) {
  /* Favorites are NOT selected here anymore: they live in their own table
     (public.customer_favorites). This loader runs on every authenticated
     request, so a missing column/table must never break it. */
  const { data, error } = await db.from("customers")
    .select("id, name, email, phone, addresses, marketing_consent, created_at, lang")
    .eq("id", id).maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) return undefined;
  return {
    id: data.id,
    name: data.name,
    email: data.email,
    phone: data.phone ?? "",
    addresses: JSON.stringify(data.addresses ?? []),
    marketing: data.marketing_consent ? 1 : 0,
    created_at: Date.parse(data.created_at),
    lang: data.lang,
  };
}

export async function staffById(id: string) {
  const { data, error } = await db.from("staff_users").select("id, username, name, role, active").eq("id", id).maybeSingle();
  if (error) throw new Error(error.message);
  if (!data?.active || !isStaffRole(data.role)) return undefined;
  return { ...data, role: data.role };
}

export async function requireCustomer(req: Request, res: Response, next: NextFunction): Promise<void> {
  const auth = currentAuth(req);
  if (!auth || auth.scope !== "customer") return void res.status(401).json({ error: "auth.required" });
  try {
    const user = await customerRow(auth.sub);
    if (!user || !(req as any).supabaseUser?.email_confirmed_at) return void res.status(401).json({ error: "auth.sessionInvalid" });
    (req as any).customer = user;
    next();
  } catch (error) {
    next(error);
  }
}

const RANK: Record<Role, number> = { kitchen: 1, manager: 2, owner: 3 };

/** Staff role is looked up server-side so a demoted/deleted account cannot use an old JWT. */
export function requireStaff(min: Role = "kitchen") {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const auth = currentAuth(req);
    if (!auth || auth.scope !== "staff") return void res.status(403).json({ error: "auth.staffRequired" });
    try {
      const row = await staffById(auth.sub);
      if (!row || RANK[row.role] < RANK[min]) return void res.status(403).json({ error: "auth.role" });
      (req as any).staff = row;
      (req as any).auth = { ...auth, role: row.role, name: row.username } satisfies TokenPayload;
      next();
    } catch (error) {
      next(error);
    }
  };
}

export async function staffRow(username: string) {
  const { data, error } = await db.from("staff_users")
    .select("id, username, name, role, active").ilike("username", username).maybeSingle();
  if (error) throw new Error(error.message);
  if (!data?.active || !isStaffRole(data.role)) return undefined;
  const { data: authData, error: authError } = await db.auth.admin.getUserById(data.id);
  if (authError || !authData.user.email) return undefined;
  return { ...data, email: authData.user.email, role: data.role };
}

export function csrfCookie(req: Request): string | null {
  return cookieValue(req, CFG.csrfCookieName);
}

/**
 * Idempotently provisions a `customers` profile row for an Auth identity.
 *
 * A database trigger (`on_auth_user_created`) already inserts this row for every
 * new Auth user — including first-time Google sign-ins — but we re-assert it here
 * so a Google user is guaranteed a profile (id, email, name) before the SPA reads
 * their session. Without the row, `requireCustomer` would reject them and their
 * cart / favorites / orders would not hydrate. `ignoreDuplicates` keeps any
 * existing row (and its name) intact — this never clobbers data.
 */
export async function ensureCustomerRow(user: {
  id: string;
  email?: string | null;
  phone?: string | null;
  user_metadata?: Record<string, unknown> | null;
}): Promise<void> {
  const meta = (user.user_metadata ?? {}) as Record<string, unknown>;
  const name =
    (typeof meta.full_name === "string" && meta.full_name.trim()) ||
    (typeof meta.name === "string" && meta.name.trim()) ||
    "";
  const email = (user.email ?? "").toLowerCase().trim();
  try {
    const { error } = await db.from("customers").upsert(
      { id: user.id, email: email || null, name, phone: user.phone ?? null },
      { onConflict: "id", ignoreDuplicates: true }
    );
    if (error) throw error;
  } catch (error) {
    /* Non-fatal: the trigger provisions the row independently, so a transient
       failure here must not break the sign-in that already succeeded. */
    console.error("ensureCustomerRow failed:", error instanceof Error ? error.message : error);
  }
}
