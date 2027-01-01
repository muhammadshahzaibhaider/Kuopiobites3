import { kitchenResponse } from "./kitchen-stream";
import { isDeepStrictEqual } from "node:util";
import express, { type NextFunction, type Request, type Response } from "express";
import cors from "cors";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import { randomBytes, createHash, randomUUID } from "node:crypto";
import Stripe from "stripe";
import { CFG } from "./config";
import { finishGoogleSignIn, googleCallbackPath, googleSignInPath, startGoogleSignIn } from "./google-auth";
import { authClient, codeFlowAuthClient, db as supabaseDb, logActivity } from "./supabase";
import { getItem, listCategories, listItems, toDatabaseItem } from "./supabase-menu";
import {
  getOrder, helsinkiOrderRange, listCustomerOrders, listKitchenOrders, listOrderExport,
  listOrderHistory, listOrders, orderExportQuery, orderHistoryQuery, readTodayOrderTotals,
} from "./supabase-orders";
import {
  claimFeedbackPrompt, eligibleFeedback, feedbackPageSchema, feedbackPromptSchema, feedbackSchema,
  readFeedback, submitFeedback,
} from "./order-feedback";
import { loadEditableSettings, loadMenuToppings, readUserStreak, readWalkInClaims, saveSettings } from "./supabase-settings";
import { sanitizeToppingGroups } from "./lib/v3";
import {
  clearSessionCookies, currentAuth, customerRow, ensureCsrfCookie, ensureCustomerRow, issueCustomerSession, issueStaffSession,
  readAuth, requireCustomer, requireStaff, staffById, staffRow, csrfCookie,
  type Role, type TokenPayload,
} from "./auth";
import { effectiveItems, loadSettings, orderStatus, priceCart, priceLines, includedVat, round2, validateOrder } from "./logic";
import { publicWebsiteNotice, readWebsiteNotice, saveWebsiteNotice, websiteNoticeSaveSchema } from "./website-notice";
import { pendingWalkInClaim } from "./streak";
import { openInfo, slotsFor } from "./lib/hours";
import { routingAddress, listPublicDeliveryAddresses } from "./delivery";
import { checkoutFingerprint } from "./checkout-attempt";
import type { CartLine, MenuItem, Order, Reservation, Settings, User } from "./lib/types";
import {
  accountPatchSchema, cartLineSchema, cartMergeSchema, cartQtySchema, categoryCreateSchema, categoryPatchSchema, confirmEmailSchema,
  priceRequestSchema,
  customerOrderSchema, favoriteAddSchema, favoriteMergeSchema, passwordChangeSchema,
  walkInClaimActionSchema, walkInClaimSchema,
  forgotPasswordSchema, loginSchema, menuItemSchema, paramId, promotionPatchSchema, registerSchema, reorderSchema, reservationSchema,
  resetPasswordSchema, settingsSchema, specialPatchSchema, staffLoginSchema, statusSchema, readyTimeSchema, translationSchema, newsletterSchema,
} from "./schemas";
import { csrfMatches, loginIsLocked, recordLoginFailure, clearLoginFailures, requestIp, safeLogError } from "./security";
import { buildAnalyticsReport } from "./analytics";
import { requestOrderRefund, reconcileRefundEvent } from "./order-refund";
import { openCheckoutSession } from "./checkout-session";
import { recoverCheckoutRetry } from "./checkout-retry";
import { changePaidOrderStatus, reconcileOrderPayment } from "./order-payment";
import { startPaymentRecovery } from "./payment-recovery";
import { publicTrackOrder } from "./order-public";
import { receiveStripeCheckoutWebhook, applyStripeCheckoutEvent, type CheckoutCommand } from "./stripe-checkout-event";
import { addFavorite, listFavorites, mergeFavorites, removeFavorite, safeListFavorites } from "./supabase-favorites";
import { addCartLine, clearCart, listCart, mergeCartLines, removeCartLine, setCartLineQty } from "./supabase-cart";

const app = express();
export default app;
app.set("trust proxy", CFG.isProduction || Boolean(process.env.VERCEL) ? 1 : false);

const bareApiPrefix = /^\/(?:health|categories|items|settings|translations|todays-special|newsletter|auth|cart|uploads|checkout|orders|reservations|account|favorites|promotions|admin|customers|analytics|webhooks)(?:\/|\?|$)/;
app.use((req, _res, next) => {
  if (bareApiPrefix.test(req.url)) {
    req.url = `/api${req.url}`;
  }
  next();
});

/* Security headers apply to JSON, media, and error responses. The browser CSP
   itself is also set by Next.js; this API policy is intentionally conservative. */
app.use(helmet({
  contentSecurityPolicy: false,
  hsts: CFG.isProduction ? { maxAge: 63_072_000, includeSubDomains: true, preload: true } : false,
  crossOriginResourcePolicy: { policy: "cross-origin" },
}));
app.use((req, res, next) => {
  const requestId = (req.headers["x-request-id"] as string | undefined)?.match(/^[A-Za-z0-9._-]{8,80}$/)?.[0]
    ?? randomBytes(12).toString("hex");
  (req as any).requestId = requestId;
  res.setHeader("X-Request-ID", requestId);
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=(self)");
  res.setHeader("X-Permitted-Cross-Domain-Policies", "none");
  next();
});

if (CFG.isProduction) {
  app.use((req, res, next) => {
    const forwarded = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim();
    if (req.secure || forwarded === "https") return next();
    return res.status(400).json({ error: "https.required" });
  });
}

app.use(
  cors({
    origin: (origin, cb) => {
      /* No Origin is not a browser CORS request (health checks/CLI); browser
         origins must match one configured origin byte-for-byte. */
      if (!origin || CFG.corsOrigins.includes(origin)) return cb(null, true);
      return cb(new Error("CORS: origin not allowed"));
    },
    credentials: true,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization", "X-CSRF-Token", "X-Session-Scope", "X-Request-ID", "X-Cart-Owner", "X-Quoted-Total"],
    exposedHeaders: ["X-Request-ID"],
    optionsSuccessStatus: 204,
  })
);

/* Stripe webhooks must receive the exact raw bytes before express.json runs. */
app.post(
  "/api/webhooks/stripe",
  express.raw({ type: "application/json", limit: "1mb" }),
  async (req, res, next) => {
    try {
      await handleStripeWebhook(req, res);
    } catch (error) {
      next(error);
    }
  }
);

// Refuse new purchases before session/database work, including bare API aliases.
// Existing Stripe returns, events and kitchen operations keep their own handlers.
app.post(["/api/checkout/session", "/api/orders"], (_req, res, next) => {
  if (process.env.MAINTENANCE_MODE !== "true") return next();
  res.set({ "Cache-Control": "no-store", "Retry-After": "300" });
  res.status(503).json({ error: "maintenance.active" });
});

/* Reject excess traffic before reading a session or querying Supabase. Stripe's
   signed webhook and the emergency purchase guard are handled above. */
const tooManyJson = (req: Request, res: Response) => {
  const reset = (req as any).rateLimit?.resetTime as Date | undefined;
  const retryAfter = reset ? Math.max(1, Math.ceil((reset.getTime() - Date.now()) / 1000)) : 60;
  res.set({ "Retry-After": String(retryAfter), "Cache-Control": "no-store" });
  res.status(429).json({ error: "auth.tooManyAttempts" });
};
const apiLimiter = rateLimit({ windowMs: CFG.rate.apiWindowMs, limit: CFG.rate.apiMax, standardHeaders: "draft-7", legacyHeaders: false, handler: tooManyJson });
const kitchenLimiter = rateLimit({ windowMs: CFG.rate.kitchenWindowMs, limit: CFG.rate.kitchenMax, standardHeaders: "draft-7", legacyHeaders: false, handler: tooManyJson });
const loginRate = {
  windowMs: CFG.rate.loginWindowMs, limit: CFG.rate.loginMax, standardHeaders: "draft-7", legacyHeaders: false,
  skipSuccessfulRequests: true, handler: tooManyJson,
} as const;
app.use("/api", (req, res, next) => {
  // Long-running kitchen screens have their own budget so routine polling cannot throttle checkout.
  const isKitchenRead = (req.method === "GET" || req.method === "HEAD") && /^\/orders(?:\/live)?\/?$/i.test(req.path);
  return (isKitchenRead ? kitchenLimiter : apiLimiter)(req, res, next);
});
app.post("/api/auth/login", rateLimit(loginRate));
app.post("/api/auth/admin-login", rateLimit(loginRate));
app.get(googleSignInPath, startGoogleSignIn);
app.get(googleCallbackPath, finishGoogleSignIn);

app.use(express.json({ limit: CFG.jsonBodyLimit, strict: true }));
// Shared catalogue responses have no user-specific middleware or Set-Cookie.
const sharedCatalog = (req: Request) => req.method === "GET" && (
  ["/api/categories", "/api/translations", "/api/todays-special", "/api/items", "/api/delivery/addresses"].includes(req.path)
  || /^\/api\/items\/[^/]+$/.test(req.path)
);
app.use((req, res, next) => {
  if (!req.path.startsWith("/api/")) return next();
  if (sharedCatalog(req)) {
    const stable = req.path === "/api/categories" || req.path === "/api/translations" || req.path === "/api/delivery/addresses";
    res.setHeader("Cache-Control", stable ? "public, max-age=600, stale-while-revalidate=1200" : "public, max-age=15, stale-while-revalidate=60");
    return next();
  }
  res.setHeader("Cache-Control", "no-store");
  if (req.method === "GET" && ["/api/health", "/api/settings/website-notice", "/api/store-closure"].includes(req.path)) return next();
  res.locals.csrfToken = ensureCsrfCookie(res, req);
  return readAuth(req, res, next);
});
app.use((req, res, next) => {
  const mutating = ["POST", "PUT", "PATCH", "DELETE"].includes(req.method);
  const exempt = req.path === "/api/auth/csrf" || req.path === "/api/webhooks/stripe";
  if (mutating && !exempt && !csrfMatches(req)) return res.status(403).json({ error: "csrf.invalid" });
  next();
});

// A second tab can change the browser cookie while this tab still has the
// previous cart. This header only narrows access. Authentication stays server-owned.
app.use((req, res, next) => {
  const expected = req.get("X-Cart-Owner");
  const auth = currentAuth(req);
  if (expected && (auth?.scope !== "customer" || expected !== auth.sub))
    return res.status(401).json({ error: auth ? "auth.ownerChanged" : "auth.required" });
  next();
});

const businessError = /^(?:auth|avail|order|pre|preorder|resv|item|payment|validation|account|promo|streak|https)\.[a-zA-Z0-9]+$/;
const fail = (res: Response, code: number, error: string) => res.status(code).json({ error });
const ok = (res: Response, data: unknown, code = 200) => res.status(code).json({ data });
const wrap =
  (fn: (req: Request, res: Response) => unknown | Promise<unknown>) =>
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      await fn(req, res);
    } catch (error) {
      if (error instanceof z.ZodError) {
        safeLogError((req as any).requestId || "unknown", new Error(`validation failed: ${error.issues.map((issue) => issue.path.join(".")).join(",")}`));
        return fail(res, 400, "validation.failed");
      }
      const message = error && typeof error === "object" && "message" in error && typeof error.message === "string" ? error.message : "internal";
      if (["auth.emailUnavailable", "payment.unavailable", "payment.required", "payment.cartSnapshotFailed", "payment.sessionBindingFailed", "payment.checkoutCleanupFailed", "payment.processingFailed"].includes(message))
        return fail(res, 503, message);
      if (message === "settings.concurrentUpdate") return fail(res, 409, message);
      if (message === "order.statusChanged") return fail(res, 409, message);
      if (message === "order.notFound") return fail(res, 404, message);
      if (businessError.test(message)) return fail(res, 400, message);
      next(error);
    }
  };

const uid = (prefix: string) => `${prefix}-${randomBytes(9).toString("base64url")}`;
const publicUser = (row: any, favorites: string[] = []): Omit<User, "pass"> => ({
  id: row.id,
  name: row.name,
  email: row.email,
  phone: row.phone || "",
  addresses: JSON.parse(row.addresses || "[]"),
  marketing: Boolean(row.marketing),
  favorites: Array.from(new Set(favorites)),
  createdAt: row.created_at,
} as Omit<User, "pass">);
const authUser = (req: Request) => (req as any).customer as any;
const authStaff = (req: Request) => (req as any).staff as { id: string; username: string; role: Role };

const authLimiter = rateLimit({ windowMs: CFG.rate.authWindowMs, limit: CFG.rate.authMax, standardHeaders: "draft-7", legacyHeaders: false, handler: tooManyJson });
const orderLimiter = rateLimit({ windowMs: CFG.rate.orderWindowMs, limit: CFG.rate.orderMax, standardHeaders: "draft-7", legacyHeaders: false });
// Return-page retries must not consume the customer’s new-order allowance.
const returnLimiter = rateLimit({ windowMs: CFG.rate.orderWindowMs, limit: CFG.rate.orderMax * 4, standardHeaders: "draft-7", legacyHeaders: false });
const resvLimiter = rateLimit({ windowMs: CFG.rate.reservationWindowMs, limit: CFG.rate.reservationMax, standardHeaders: "draft-7", legacyHeaders: false });
const uploadLimiter = rateLimit({ windowMs: CFG.rate.uploadWindowMs, limit: CFG.rate.uploadMax, standardHeaders: "draft-7", legacyHeaders: false });
const newsletterLimiter = rateLimit({ windowMs: CFG.rate.newsletterWindowMs, limit: CFG.rate.newsletterMax, standardHeaders: "draft-7", legacyHeaders: false });
app.get(["/", "/api"], (_req, res) => {
  ok(res, { status: "ok", ts: Date.now() });
});

app.get("/api/health", wrap(async (_req, res) => {
  const { error } = await supabaseDb.from("categories").select("id").limit(1);
  if (error) throw error;
  ok(res, { status: "ok", ts: Date.now() });
}));

app.get("/api/categories", wrap(async (_req, res) => ok(res, await listCategories())));
// No database or user-session access: one cacheable public building list.
app.get("/api/delivery/addresses", (_req, res) => {
  const addresses = listPublicDeliveryAddresses();
  if (!addresses.length) {
    res.setHeader("Cache-Control", "no-store");
    return fail(res, 503, "order.deliveryUnverified");
  }
  return ok(res, addresses);
});

/* Item topping groups store a copy of the master topping list. Filter that copy
   against the current list on the way out, so a topping deleted from the master
   list can never reach a customer dialog even before the stored rows are healed. */
function publicItem(item: MenuItem, settings: Pick<Settings, "toppings">): MenuItem {
  const mods = sanitizeToppingGroups(settings, item.mods);
  return mods === item.mods ? item : { ...item, mods };
}

app.get("/api/items", wrap(async (req, res) => {
  const query = z.object({ cat: z.string().max(40).optional() }).strict().parse(req.query);
  const [items, toppings] = await Promise.all([listItems(query.cat), loadMenuToppings()]);
  ok(res, items.map((item) => publicItem(item, toppings)));
}));

app.get("/api/admin/items", requireStaff("manager"), wrap(async (req, res) => {
  const query = z.object({ includeArchived: z.enum(["true", "false"]).optional() }).strict().parse(req.query);
  const [items, toppings] = await Promise.all([listItems(undefined, query.includeArchived !== "false"), loadMenuToppings()]);
  ok(res, items.map((item) => publicItem(item, toppings)));
}));

app.get("/api/items/:id", wrap(async (req, res) => {
    const id = paramId.parse(req.params.id);
    const item = await getItem(id);
    if (!item) return fail(res, 404, "item.notFound");
    ok(res, publicItem(item, await loadMenuToppings()));
  }));

  app.get("/api/settings", wrap(async (req, res) => {
    const { audit: _audit, ...publicSettings } = await loadSettings();
    res.setHeader("Cache-Control", "no-store");
    res.vary("Cookie"); res.vary("X-Session-Scope");
    const auth = currentAuth(req);
    const staff = auth?.scope === "staff" && await staffById(auth.sub);
    ok(res, staff ? publicSettings : { ...publicSettings, offers: publicSettings.offers.filter((o) => o.active && !o.code) });
  }));

app.get("/api/store-closure", wrap(async (_req, res) => {
  const { data, error } = await supabaseDb.from("shop_settings").select("closed_until").eq("id", true).single();
  if (error) throw new Error("settings.load.storeClosure");
  ok(res, { until: data.closed_until, serverTime: Date.now() });
}));

const closureChange = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("duration"), minutes: z.number().int().positive().max(2147483647) }).strict(),
  z.object({ mode: z.literal("local"), local: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/) }).strict(),
  z.object({ mode: z.literal("next") }).strict(),
  z.object({ mode: z.literal("reopen") }).strict(),
]);
app.put("/api/store-closure", requireStaff("owner"), wrap(async (req, res) => {
  const { expected, change } = z.object({
    expected: z.string().datetime({ offset: true }).nullable(), change: closureChange,
  }).strict().parse(req.body);
  const { data, error } = await supabaseDb.rpc("set_store_closure", {
    p_expected: expected, p_mode: change.mode,
    p_minutes: change.mode === "duration" ? change.minutes : null,
    p_local: change.mode === "local" ? change.local : null,
  });
  if (error) throw error;
  const staff = authStaff(req);
  logActivity(staff.username, staff.role, data ? `store closure until ${data}` : "store reopened");
  ok(res, { until: data, serverTime: Date.now() });
}));

app.get("/api/settings/website-notice", wrap(async (_req, res) => {
  ok(res, publicWebsiteNotice(await readWebsiteNotice()));
}));

  app.get("/api/translations", wrap(async (_req, res) => {
    const { data, error } = await supabaseDb.from("translation_strings").select("key, value_en, value_fi").limit(10000);
    if (error) throw error;
    const out: Record<string, Record<string, string>> = { en: {}, fi: {} };
    for (const row of data ?? []) {
      out.en[row.key] = row.value_en;
      if (row.value_fi) out.fi[row.key] = row.value_fi;
    }
    ok(res, out);
  }));

  app.get("/api/todays-special", wrap(async (_req, res) => {
    const settings = await loadSettings();
    ok(res, { special: settings.special, todaysSpecials: settings.todaysSpecials });
  }));

  app.post("/api/newsletter", newsletterLimiter, wrap(async (req, res) => {
    const { email } = newsletterSchema.parse(req.body);
    const { error } = await supabaseDb.from("newsletter_subscribers").upsert(
      { email: email.toLowerCase(), subscribed_at: new Date().toISOString() },
      { onConflict: "email", ignoreDuplicates: true }
    );
    if (error) throw error;
    ok(res, { subscribed: true });
  }));

  app.get("/api/auth/csrf", (req, res) => ok(res, { csrfToken: res.locals.csrfToken ?? ensureCsrfCookie(res, req) }));
  app.get("/api/auth/session", wrap(async (req, res) => {
    const auth = currentAuth(req);
    if (!auth) return ok(res, { user: null, role: null });
    if (auth.scope === "customer") {
      const row = await customerRow(auth.sub);
      const verified = Boolean((req as any).supabaseUser?.email_confirmed_at);
      return ok(res, { user: row && verified ? publicUser(row) : null, role: null });
    }
    const row = await staffById(auth.sub);
    return ok(res, { user: null, role: row?.role ?? null });
  }));

  app.post("/api/auth/register", authLimiter, wrap(async (req, res) => {
    const b = registerSchema.parse(req.body);
    const { data, error } = await authClient().auth.signUp({
      email: b.email,
      password: b.pass,
      options: { data: { name: b.name, phone: b.phone ?? null }, emailRedirectTo: `${CFG.publicWebUrl}/auth/confirm` },
    });
    // Supabase can mask an existing address as an unconfirmed signup.
    // Neither outcome authorizes a profile read or an automatic password reset.
    if (error?.code === "user_already_exists" || error?.code === "email_exists") {
      return ok(res, { needsConfirmation: true }, 201);
    }
    if ((error?.status ?? 0) >= 500) return fail(res, 503, "auth.unavailable");
    if (error || !data.user) return fail(res, 400, "auth.register");
    if (!data.session) return ok(res, { needsConfirmation: true }, 201);
    issueCustomerSession(res, data.session.access_token, data.session.refresh_token);
    const profile = await customerRow(data.user.id);
    const user = profile ? publicUser(profile) : {
      id: data.user.id, name: b.name, email: b.email, phone: b.phone ?? "", addresses: [], marketing: false, createdAt: Date.now(),
    };
    ok(res, { user, needsConfirmation: false }, 201);
  }));

  async function verifyLogin(scope: "customer" | "staff", identifier: string, password: string, ip: string) {
    const lockedUntil = loginIsLocked(scope, identifier, ip);
    if (lockedUntil) return { lockedUntil, row: null, session: null, emailNotConfirmed: false } as const;
    const staff = scope === "staff" ? await staffRow(identifier) : undefined;
    const email = scope === "customer" ? identifier : staff?.email;
    const { data, error } = await authClient().auth.signInWithPassword({
      email: email ?? "missing-user@example.invalid",
      password,
    });
    // Provider failures are not password guesses. Keep the route rate limit.
    if (scope === "customer" && (error?.status ?? 0) >= 500) {
      return { unavailable: true, lockedUntil: 0, row: null, session: null, emailNotConfirmed: false } as const;
    }
    const correctIdentity = scope !== "staff" || Boolean(staff && data.user?.id === staff.id);
    const row = data.user && correctIdentity
      ? scope === "customer" ? await customerRow(data.user.id) : staff
      : undefined;
    if (error || !data.session || !row) {
      if (error?.code === "email_not_confirmed") return { lockedUntil: 0, row: null, session: null, emailNotConfirmed: true } as const;
      const lock = recordLoginFailure(scope, identifier, ip);
      return { lockedUntil: lock || 0, row: null, session: null, emailNotConfirmed: false } as const;
    }
    clearLoginFailures(scope, identifier, ip);
    return { row, session: data.session, lockedUntil: 0, emailNotConfirmed: false } as const;
  }

  app.post("/api/auth/login", wrap(async (req, res) => {
    const b = loginSchema.parse(req.body);
    const result = await verifyLogin("customer", b.email, b.pass, requestIp(req));
    if (result.unavailable) return fail(res, 503, "auth.unavailable");
    if (result.lockedUntil) {
      res.setHeader("Retry-After", String(Math.max(1, Math.ceil((result.lockedUntil - Date.now()) / 1000))));
      return fail(res, 429, "auth.tooManyAttempts");
    }
    if (result.emailNotConfirmed) return fail(res, 403, "auth.emailNotConfirmed");
    if (!result.row || !result.session) return fail(res, 401, "auth.badCredentials");
    issueCustomerSession(res, result.session.access_token, result.session.refresh_token, b.remember ?? true);
    ok(res, { user: publicUser(result.row) });
  }));

  app.post("/api/auth/admin-login", wrap(async (req, res) => {
    const b = staffLoginSchema.parse(req.body);
    const result = await verifyLogin("staff", b.username, b.password, requestIp(req));
    if (result.lockedUntil) {
      res.setHeader("Retry-After", String(Math.max(1, Math.ceil((result.lockedUntil - Date.now()) / 1000))));
      return fail(res, 429, "auth.tooManyAttempts");
    }
    if (result.emailNotConfirmed) return fail(res, 403, "auth.emailNotConfirmed");
    if (!result.row || !result.session) return fail(res, 401, "auth.badCredentials");
    const staff = result.row as { username: string; role: Role };
    issueStaffSession(res, result.session.access_token, result.session.refresh_token);
    logActivity(staff.username, staff.role, "staff login");
    ok(res, { role: staff.role });
  }));

  app.post("/api/auth/confirm-email", authLimiter, wrap(async (req, res) => {
    const body = z.union([
      confirmEmailSchema,
      z.object({ accessToken: z.string().min(1), refreshToken: z.string().min(1) }).strict(),
    ]).parse(req.body);
    if ("code" in body) {
      // Keep previously issued email links working during the OAuth cutover.
      const { data, error } = await codeFlowAuthClient().auth.exchangeCodeForSession(body.code);
      if (error || !data.user || !data.session) return fail(res, 400, "auth.confirmationInvalid");
      issueCustomerSession(res, data.session.access_token, data.session.refresh_token);
      await ensureCustomerRow(data.user);
      return ok(res, { confirmed: true, signedIn: true });
    }
    if ("token" in body) {
      /* Templates differ: some send type=email, the default sends type=signup.
         Honour the link's type and fall back across the email aliases. */
      const tried = new Set<string>();
      for (const type of [body.type, "email", "signup"] as const) {
        if (!type || tried.has(type)) continue;
        tried.add(type);
        const { data, error } = await authClient().auth.verifyOtp({ token_hash: body.token, type });
        if (!error && data.user) {
          if (data.session) issueCustomerSession(res, data.session.access_token, data.session.refresh_token);
          return ok(res, { confirmed: true, signedIn: Boolean(data.session) });
        }
      }
      return fail(res, 400, "auth.confirmationInvalid");
    }
    const { data, error } = await supabaseDb.auth.getUser(body.accessToken);
    if (error || !data.user?.email_confirmed_at) return fail(res, 400, "auth.confirmationInvalid");
    const profile = await customerRow(data.user.id);
    if (!profile) return fail(res, 400, "auth.confirmationInvalid");
    issueCustomerSession(res, body.accessToken, body.refreshToken);
    ok(res, { confirmed: true, signedIn: true });
  }));

  app.post("/api/auth/resend-confirmation", authLimiter, wrap(async (req, res) => {
    const { email } = forgotPasswordSchema.parse(req.body);
    /* Neutral response either way; Supabase only mails existing unconfirmed users. */
    await authClient().auth.resend({ type: "signup", email, options: { emailRedirectTo: `${CFG.publicWebUrl}/auth/confirm` } }).catch(() => {});
    ok(res, { ok: true });
  }));

  app.post("/api/auth/forgot-password", authLimiter, wrap(async (req, res) => {
    const { email } = forgotPasswordSchema.parse(req.body);
    /* Always neutral ("if this email is registered…"): GoTrue never reveals
       whether the address exists, and neither do we. The token lives only in
       GoTrue (hashed at rest), expires quickly, and is single-use. */
    await authClient().auth.resetPasswordForEmail(email, { redirectTo: `${CFG.publicWebUrl}/auth/reset` }).catch(() => {});
    ok(res, { ok: true });
  }));

  app.post("/api/auth/reset-password", authLimiter, wrap(async (req, res) => {
    const body = resetPasswordSchema.parse(req.body);
    let userId: string | null = null;
    let verifiedAccessToken: string | null = null;
    if ("code" in body) {
      const { data, error } = await authClient().auth.exchangeCodeForSession(body.code);
      if (!error && data.user && data.session) { userId = data.user.id; verifiedAccessToken = data.session.access_token; }
    } else if ("accessToken" in body) {
      const { data, error } = await supabaseDb.auth.getUser(body.accessToken);
      if (!error && data.user) { userId = data.user.id; verifiedAccessToken = body.accessToken; }
    } else {
      const { data, error } = await authClient().auth.verifyOtp({ token_hash: body.token, type: body.type ?? "recovery" });
      if (!error && data.user) { userId = data.user.id; verifiedAccessToken = data.session?.access_token ?? null; }
    }
    /* Same message for expired, reused, malformed, or alien tokens. */
    if (!userId) return fail(res, 400, "auth.resetInvalid");
    const { error: updateError } = await supabaseDb.auth.admin.updateUserById(userId, { password: body.next });
    if (updateError) return fail(res, 400, "auth.resetInvalid");
    /* Invalidate every existing session so the old password dies everywhere. */
    if (verifiedAccessToken) await supabaseDb.auth.admin.signOut(verifiedAccessToken, "global").catch(() => {});
    clearSessionCookies(res, { keepCsrf: true });
    ok(res, { ok: true });
  }));

app.post("/api/auth/logout", wrap(async (req, res) => {
  /* Revoke this session's tokens server-side (best effort), then drop cookies.
     The CSRF cookie stays: it is a per-browser token, and removing it orphaned
     the SPA's cached double-submit token (every later mutation failed). */
  const token = (req as any).accessToken as string | null;
  if (token) await supabaseDb.auth.admin.signOut(token, "local").catch(() => {});
  clearSessionCookies(res, { keepCsrf: true, staffOnly: req.get("X-Session-Scope") === "staff" });
  ok(res, { ok: true });
}));

/* ── server-side pricing ───────────────────────────────────────────────── */
/* Lenient quote: always 200, prices what it can and reports each bad line.
   Checkout (/api/checkout/session → validateOrder → priceCart) stays strict. */
app.post("/api/cart/price", wrap(async (req, res) => {
  const b = priceRequestSchema.parse(req.body);
  const settings = await loadSettings();
  const rewardRequested = req.query.reward === "1";
  const quote = await priceLines(rewardRequested ? { ...settings, offers: [] } : settings, b.lines, b.type, b.lang, rewardRequested ? undefined : b.code, undefined, b.address);
  if (req.query.reward === "1") {
    const auth = currentAuth(req);
    if (auth?.scope !== "customer") return fail(res, 401, "auth.required");
    const cfg = settings.orderStreak;
    const ready = cfg.enabled && (await readUserStreak(auth.sub)).rewardReady;
    const free = ready ? Math.min(quote.total, cfg.rewardLimit ?? 20) : 0;
    if (!free) return fail(res, 400, "streak.notReady");
    quote.total = round2(quote.total - free);
    quote.vat = includedVat(quote.total, settings.vatRate);
    quote.discount = { ...quote.discount, amount: round2((quote.discount?.amount ?? 0) + free),
      title: b.lang === "fi" ? "Kanta-asiakaspalkinto" : "Loyalty reward" };
  }
  ok(res, { ...quote, rewardApplied: req.query.reward === "1" });
}));

/* ── upload boundary ───────────────────────────────────────────────────── */
function sniffImage(body: Buffer): { mime: "image/png" | "image/jpeg" | "image/webp"; ext: "png" | "jpg" | "webp" } | null {
  if (body.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return { mime: "image/png", ext: "png" };
  if (body.subarray(0, 3).equals(Buffer.from([255, 216, 255]))) return { mime: "image/jpeg", ext: "jpg" };
  if (body.length >= 12 && body.subarray(0, 4).toString() === "RIFF" && body.subarray(8, 12).toString() === "WEBP") return { mime: "image/webp", ext: "webp" };
  return null;
}

app.post("/api/uploads", uploadLimiter, requireStaff("manager"), express.raw({
  type: ["image/png", "image/jpeg", "image/webp"], limit: CFG.maxUploadBytes,
}), wrap(async (req, res) => {
  const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  if (!body.length) return fail(res, 415, "validation.imageType");
  const image = sniffImage(body);
  if (!image) return fail(res, 415, "validation.imageType");
  const filename = `${randomBytes(18).toString("hex")}.${image.ext}`;
  const { error } = await supabaseDb.storage.from("menu-images").upload(filename, body, {
    contentType: image.mime,
    cacheControl: "31536000",
    upsert: false,
  });
  if (error?.message.toLowerCase().includes("already exists")) return fail(res, 409, "upload.retry");
  if (error) throw error;
  const publicUrl = supabaseDb.storage.from("menu-images").getPublicUrl(filename).data.publicUrl;
  const staff = authStaff(req);
  logActivity(staff.username, staff.role, `image uploaded ${filename}`);
  ok(res, { url: publicUrl, mime: image.mime }, 201);
}));

/* ── order creation / hosted checkout ──────────────────────────────────── */
function validateDeliveryAddress(type: "pickup" | "delivery", address?: string): void {
  if (type !== "delivery") return;
  if (!address || address.length > 200) throw new Error("order.addressRequired");
  const postcode = routingAddress(address).match(/\b(\d{5})\b/)?.[1];
  if (!postcode || !postcode.startsWith("70")) throw new Error("order.postcode");
}

function helsinkiIso(date: string, time: string): string {
  const [year, month, day] = date.split("-").map(Number);
  const [hour, minute] = time.split(":").map(Number);
  const utcGuess = Date.UTC(year, month - 1, day, hour, minute);
  const localParts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Helsinki", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(new Date(utcGuess));
  const part = (type: string) => Number(localParts.find((entry) => entry.type === type)?.value ?? 0);
  const localAsUtc = Date.UTC(part("year"), part("month") - 1, part("day"), part("hour"), part("minute"));
  return new Date(utcGuess - (localAsUtc - utcGuess)).toISOString();
}

async function createPendingOrder(req: Request, body: z.infer<typeof customerOrderSchema>): Promise<{ order: Order; settings: Settings; reused?: boolean }> {
  const auth = currentAuth(req);
  const customer = authUser(req);
  if (!auth || !customer) throw new Error("auth.required");
  const attempt = body.attemptId ?? randomUUID();
  const requestHash = checkoutFingerprint({ ...body, total: 0 });
  const { data: previous, error: lookupError } = await supabaseDb.from("orders")
    .select("id, checkout_request_hash").eq("customer_id", auth.sub).eq("checkout_attempt_id", attempt).maybeSingle();
  if (lookupError) throw lookupError;
  if (previous) {
    if (previous.checkout_request_hash !== requestHash) throw new Error("payment.attemptMismatch");
    const existing = await getOrder(previous.id);
    if (!existing) throw new Error("order.notFound");
    const settings = await loadSettings({ checkout: true });
    // Only an already-bound Stripe checkout may resume while the kitchen is closed.
    if (existing.paymentStatus === "pending" && !existing.checkoutSessionId &&
        settings.closedUntil && Date.parse(settings.closedUntil) > Date.now()) {
      throw new Error("order.temporarilyClosed");
    }
    return { order: existing, settings, reused: true };
  }
  validateDeliveryAddress(body.type, body.address);
  const settings = await loadSettings({ checkout: true });
  const priced = await validateOrder(body.redeemStreak ? { ...settings, offers: [] } : settings, { type: body.type, lines: body.lines as CartLine[], scheduled: body.scheduled, lang: body.lang, code: body.redeemStreak ? undefined : body.code, address: body.address });
  let redeemStreak = false;
  if (body.redeemStreak) {
    const streakCfg = settings.orderStreak;
    const streak = await readUserStreak(auth.sub);
    const free = streakCfg.enabled && streak.rewardReady ? Math.min(priced.total, streakCfg.rewardLimit ?? 20) : 0;
    if (!streakCfg.enabled || !streak.rewardReady || free <= 0) throw new Error("streak.notReady");
    const nextTotal = round2(priced.total - free);
    priced.total = nextTotal;
    priced.vat = includedVat(nextTotal, settings.vatRate);
    priced.discount = {
      title: body.lang === "fi" ? "Kanta-asiakaspalkinto" : "Loyalty reward",
      amount: round2((priced.discount?.amount ?? 0) + free),
      offerId: priced.discount?.offerId,
      freeDelivery: priced.discount?.freeDelivery,
    };
    redeemStreak = true;
  }
  if (!body.scheduled && !openInfo(settings.hours).open) throw new Error("order.closed");
  if (body.type === "delivery" && !redeemStreak && priced.total < settings.minOrder) throw new Error("order.minOrder");
  if (priced.total <= 0 && !redeemStreak) throw new Error("payment.amountInvalid");
  // New clients require the reviewed amount. Preserve the legacy API and
  // previously bound checkout retries. Never use the client amount for pricing.
  if (req.get("X-Quoted-Total") === "1" && round2(body.total) !== priced.total)
    throw new Error("payment.priceChanged");

  const createdAt = Date.now();
  const readyBase = body.scheduled
    ? Date.parse(helsinkiIso(body.scheduled.date, body.scheduled.time))
    : createdAt;
  const estimatedReadyAt = new Date(readyBase + settings.readyTimeMinutes * 60_000).toISOString();
  const order: Order = {
    id: uid("KB"), createdAt, type: body.type, estimatedReadyAt: Date.parse(estimatedReadyAt),
    customer: { name: customer.name, email: customer.email, phone: body.customer.phone || customer.phone || "" },
    address: body.type === "delivery" ? body.address : undefined, note: body.note,
    lines: priced.lines, subtotal: priced.subtotal, deliveryFee: priced.deliveryFee, discount: priced.discount,
    total: priced.total, vat: priced.vat, scheduled: body.scheduled, paymentStatus: "pending", userId: auth.sub,
  } as Order;
  const { data: reservation, error } = await supabaseDb.rpc(redeemStreak && priced.total === 0 ? "create_free_reward_order" : "create_checkout_order", {
    p_attempt: attempt, p_hash: requestHash, p_redeem: redeemStreak, p_capacity: settings.preorder.capacity ?? null,
    p_order: {
      id: order.id,
      customer_id: auth.sub,
      type: order.type,
      subtotal: order.subtotal,
      delivery_fee: order.deliveryFee,
      discount: order.discount?.amount ?? 0,
      discount_title: order.discount?.title ?? null,
      offer_id: order.discount?.offerId ?? null,
      vat: order.vat,
      total: order.total,
      payment_status: "pending",
      payment_ref: null,
      contact_name: order.customer.name,
      contact_phone: order.customer.phone,
      contact_email: order.customer.email,
      address: order.address ?? null,
      note: order.note ?? null,
      scheduled_for: body.scheduled ? `${body.scheduled.date} ${body.scheduled.time} Europe/Helsinki` : null,
      estimated_ready_at: estimatedReadyAt,
    },
    p_items: priced.lines.map((line) => ({
      line_key: line.key,
      menu_item_id: line.itemId,
      item_name_snapshot: line.name,
      variant_label: line.variantLabel,
      selected_toppings: line.pizza ? { included: line.pizza.included, extras: line.pizza.extras, builder: !!line.pizza.builder } : null,
      options: line.options,
      is_preorder: !!line.preorder,
      quantity: line.qty,
      unit_price: line.unitPrice,
      line_price: Math.round(line.qty * line.unitPrice * 100) / 100,
      note: line.note ?? null,
    })),
  });
  if (error) {
    if (error.message.includes("order.promoUnavailable")) throw new Error("promo.unavailable");
    throw error;
  }
  const saved = await getOrder(reservation.id);
  if (!saved) throw new Error("order.notFound");
  return { order: saved, settings, reused: reservation.reused };

}

async function finalizeDemoOrder(order: Order): Promise<Order> {
  if (order.paymentStatus === "pending") {
    const { error } = await supabaseDb.rpc("finalize_demo_checkout", { p_order_id: order.id });
    if (error) throw error;
  }
  const saved = await getOrder(order.id);
  if (!saved || (saved.paymentStatus !== "demo_paid" && !(saved.loyaltyReward && saved.total === 0 && saved.paymentStatus === "paid")))
    throw new Error("payment.attemptFinished");
  return saved;
}

const stripeClient = CFG.stripeSecretKey ? new Stripe(CFG.stripeSecretKey) : null;

app.post("/api/checkout/session", orderLimiter, requireCustomer, wrap(async (req, res) => {
  const body = customerOrderSchema.parse(req.body);
  if (stripeClient && !body.attemptId) return fail(res, 400, "payment.attemptRequired");
  if (!stripeClient && !body.redeemStreak) {
    if (!CFG.allowDemoPayments) return fail(res, 503, "payment.unavailable");
    const created = await createPendingOrder(req, body);
    const demo = await finalizeDemoOrder(created.order);
    ok(res, { mode: "demo", order: { ...demo, status: orderStatus(demo) } });
    return;
  }
  const created = await createPendingOrder(req, body);
  const order = created.order;
  if (body.redeemStreak && order.total === 0 && order.paymentStatus === "paid") {
    return ok(res, { mode: "reward", order: withStatus(order) });
  }
  if (!stripeClient && CFG.allowDemoPayments && body.redeemStreak) {
    const saved = await finalizeDemoOrder(order);
    return ok(res, { mode: "demo", order: withStatus(saved) });
  }
  if (!stripeClient) {
    if (order.paymentStatus === "pending" && !order.checkoutSessionId) {
      const cleanup = await processCheckoutCommand({
        p_event_id: `checkout-unavailable-${order.id}`, p_event_type: "checkout.creation_failed", p_order_id: order.id,
        p_session_id: null, p_payment_intent_id: null, p_amount_total: null,
        p_currency: null, p_payment_status: "unpaid", p_session_status: "creation_failed",
      });
      if (cleanup.ignored) throw new Error("payment.recoveryRequired");
    }
    return fail(res, 503, "payment.unavailable");
  }
  let session: Stripe.Checkout.Session;
  if (order.checkoutSessionId) {
    session = await stripeClient.checkout.sessions.retrieve(order.checkoutSessionId);
  } else {
    if (order.paymentStatus !== "pending" || order.statusOverride === "cancelled")
      throw new Error(order.statusOverride === "cancelled" && order.paymentStatus === "pending" ? "payment.attemptExpired" : "payment.attemptFinished");
    if (Date.now() - order.createdAt > 23 * 60 * 60_000) throw new Error("payment.recoveryRequired");
    try {
      session = await openCheckoutSession(order, CFG.publicWebUrl, !!created.reused,
        (params, options) => stripeClient.checkout.sessions.create(params, options));
    } catch (error) {
      if (!(error instanceof Error) || !["payment.creationExpired", "payment.amountTooSmall"].includes(error.message)) throw error;
      const cleanup = await processCheckoutCommand({
        p_event_id: `checkout-create-failed-${order.id}`, p_event_type: "checkout.creation_failed", p_order_id: order.id,
        p_session_id: null, p_payment_intent_id: null, p_amount_total: null,
        p_currency: null, p_payment_status: "unpaid", p_session_status: "creation_failed",
      });
      if (cleanup.ignored) throw new Error("payment.recoveryRequired");
      throw new Error(error.message === "payment.amountTooSmall" ? error.message : "payment.attemptExpired");
    }
    const { data, error } = await supabaseDb.from("orders").update({
      payment_ref: session.id, checkout_session_id: session.id,
    }).eq("id", order.id).eq("payment_status", "pending").eq("status", "placed")
      .is("checkout_session_id", null).select("id");
    if (error) throw new Error("payment.sessionBindingFailed");
    if (!data?.length && (await getOrder(order.id))?.checkoutSessionId !== session.id)
      throw new Error("payment.sessionBindingFailed");
    order.checkoutSessionId = session.id;
    // An idempotent create replays its original response, even if the customer has since paid.
    if (created.reused) session = await stripeClient.checkout.sessions.retrieve(session.id);
  }
  if (session.status === "expired" && session.payment_status === "unpaid") {
    await applyStripeCheckoutEvent({ id: `retry-expired:${session.id}`, type: "checkout.session.expired", data: { object: session } }, {
      retrieveSession: async () => session, process: processCheckoutCommand,
    });
  }
  // An earlier attempt may be bound to a different amount. Never offer
  // that URL again against a new quote. Paid events still reconcile below.
  if (req.get("X-Quoted-Total") === "1" && session.status === "open" &&
      session.payment_status !== "paid" && round2(body.total) !== order.total)
    throw new Error("payment.priceChanged");
  await recoverCheckoutRetry(order, session, {
    reconcile: (pending) => reconcileOrderPayment(pending, { retrieveSession: async () => session, process: processCheckoutCommand }),
    get: getOrder, respond: (data) => ok(res, data),
  });
}));

/* Direct order creation is retained only for an explicitly local demo. A real
   deployment must use /api/checkout/session and the signed webhook below. */
app.post("/api/orders", orderLimiter, requireCustomer, wrap(async (req, res) => {
  if (!CFG.allowDemoPayments) return fail(res, 503, "payment.required");
  const body = customerOrderSchema.parse(req.body);
  const created = await createPendingOrder(req, body);
  const order = await finalizeDemoOrder(created.order);
  ok(res, { ...order, status: orderStatus(order) }, 201);
}));

function withStatus(order: Order) {
  return { ...order, status: orderStatus(order) };
}

// Keep the combined response available during backend-first rollouts and old admin sessions.
app.get("/api/orders", requireStaff("kitchen"), wrap((req, res) => kitchenResponse(req, res, async () => {
  const orders = await listOrders(300, true);
  return orders.filter(order => order.paymentStatus === "paid" || order.paymentStatus === "refunded")
    .map(withStatus);
})));

app.get("/api/orders/live", requireStaff("kitchen"), wrap((req, res) => kitchenResponse(req, res, async () =>
  (await listKitchenOrders()).map(withStatus),
)));

app.get("/api/orders/history", requireStaff("kitchen"), wrap(async (req, res) => {
  const { orders, total } = await listOrderHistory(orderHistoryQuery.parse(req.query));
  ok(res, { orders: orders.map(withStatus), total });
}));

app.get("/api/orders/history/export", requireStaff("kitchen"), wrap(async (req, res) => {
  ok(res, await listOrderExport(orderExportQuery.parse(req.query)));
}));

app.get("/api/orders/:id", wrap(async (req, res) => {
  const id = paramId.parse(req.params.id);
  const auth = currentAuth(req);
  const order = await getOrder(id);
  if (!order) return fail(res, 404, "order.notFound");
  const isOwner = auth?.scope === "customer" && auth.sub === order.userId;
  const isStaff = auth?.scope === "staff" && Boolean(await staffById(auth.sub));
  const pay = String(order.paymentStatus);
  /* After Stripe, the customer lands on /track without a guaranteed session
     cookie (SameSite, in-app browser). Paid tickets must still be visible. */
  const paidTrack = ["paid", "demo_paid", "refunded"].includes(pay);
  if (!isOwner && !isStaff && !paidTrack) return fail(res, 403, "auth.forbidden");
  if (!isOwner && !isStaff) return ok(res, publicTrackOrder(order));
  ok(res, withStatus(order));
}));

// A Stripe return may arrive before its webhook or without a session cookie.
app.post("/api/orders/:id/confirm-return", returnLimiter, wrap(async (req, res) => {
  const id = paramId.parse(req.params.id);
  const { sessionId } = z.object({ sessionId: z.string().startsWith("cs_").max(255).optional() }).strict().parse(req.body);
  const auth = currentAuth(req);
  const order = await getOrder(id);
  const owner = !!order && auth?.scope === "customer" && auth.sub === order.userId;
  if (!order || !(owner || (sessionId && sessionId === order.checkoutSessionId)))
    return fail(res, 403, "auth.forbidden");
  if (order.paymentStatus === "pending") {
    if (!stripeClient) return fail(res, 503, "payment.unavailable");
    await reconcileOrderPayment(order, { retrieveSession: (sid) => stripeClient.checkout.sessions.retrieve(sid), process: processCheckoutCommand });
  }
  const saved = order.paymentStatus === "pending" ? await getOrder(id) : order;
  if (!saved) return fail(res, 404, "order.notFound");
  if (saved.paymentStatus === "pending") return ok(res, { pending: true }, 202);
  return ok(res, owner ? withStatus(saved) : publicTrackOrder(saved));
}));

app.patch("/api/orders/:id/status", requireStaff("kitchen"), wrap(async (req, res) => {
  const id = paramId.parse(req.params.id);
  const b = statusSchema.parse(req.body);
  const next = await changePaidOrderStatus(id, b.status, {
    get: getOrder,
    reconcile: (order) => reconcileOrderPayment(order, {
      retrieveSession: async (sessionId) => {
        if (!stripeClient) throw new Error("payment.unavailable");
        return stripeClient.checkout.sessions.retrieve(sessionId);
      },
      process: processCheckoutCommand,
    }),
    update: async (orderId, status, expected) => {
      if (status === "accepted") {
        const { data, error } = await supabaseDb.rpc("accept_and_prepare", { p_order_id: orderId });
        if (error) throw error;
        return data === true;
      }
      if (status === "cancelled") {
        const { data, error } = await supabaseDb.rpc("cancel_paid_order", { p_order_id: orderId, p_expected: expected });
        if (error) throw error;
        return data === true;
      }
      const { data, error } = await supabaseDb.from("orders").update({ status })
        .eq("id", orderId).eq("payment_status", "paid").eq("status", expected).select("id");
      if (error) throw error;
      return Boolean(data?.length);
    },
  });
  const staff = authStaff(req);
  logActivity(staff.username, staff.role, `order ${id} -> ${orderStatus(next)} (requested ${b.status})`);
  ok(res, withStatus(next));
}));

app.patch("/api/orders/:id/ready-time", requireStaff("kitchen"), wrap(async (req, res) => {
  const id = paramId.parse(req.params.id);
  const { minutes } = readyTimeSchema.parse(req.body);
  const order = await getOrder(id);
  if (!order) return fail(res, 404, "order.notFound");
  if (order.paymentStatus !== "paid" && order.paymentStatus !== "demo_paid") return fail(res, 400, "payment.notPaid");
  const estimatedReadyAt = minutes === null ? null : new Date(Date.now() + minutes * 60_000).toISOString();
  const { error } = await supabaseDb.from("orders").update({ estimated_ready_at: estimatedReadyAt }).eq("id", id);
  if (error) throw error;
  order.estimatedReadyAt = estimatedReadyAt ? Date.parse(estimatedReadyAt) : undefined;
  const staff = authStaff(req);
  logActivity(staff.username, staff.role, `order ${id} ready estimate ${minutes === null ? "cleared" : `${minutes}m`}`);
  ok(res, withStatus(order));
}));

app.post("/api/orders/:id/refund", requireStaff("manager"), wrap(async (req, res) => {
  const id = paramId.parse(req.params.id);
  const order = await getOrder(id);
  if (!order) return fail(res, 404, "order.notFound");
  if (order.refunded) return ok(res, order);
  if (order.paymentStatus === "demo_paid" && CFG.allowDemoPayments) {
    const { error } = await supabaseDb.rpc("refund_demo_order", { p_order_id: id });
    if (error) throw error;
    order.refunded = true; order.paymentStatus = "refunded"; order.statusOverride = "completed";
  } else {
    if (!stripeClient || !order.paymentId) return fail(res, 503, "payment.unavailable");
    const refund = await requestOrderRefund(order, {
      reserve: async () => {
        const { error } = await supabaseDb.from("order_refunds").upsert({ order_id: id }, { onConflict: "order_id", ignoreDuplicates: true });
        if (error) throw error;
        const result = await supabaseDb.from("order_refunds").select("refund_id, created_at").eq("order_id", id).single();
        if (result.error) throw result.error;
        return result.data;
      },
      retrieve: (refundId) => stripeClient!.refunds.retrieve(refundId),
      list: () => stripeClient!.refunds.list({ payment_intent: order.paymentId!, limit: 100 }),
      create: (amount) => stripeClient!.refunds.create({ payment_intent: order.paymentId!, amount, metadata: { order_id: id, admin_full_refund: id } }, { idempotencyKey: `refund-${id}` }),
      bind: async (refundId) => {
        const { data, error } = await supabaseDb.from("order_refunds").update({ refund_id: refundId })
          .eq("order_id", id).is("refund_id", null).select("refund_id");
        if (error) throw error;
        if (!data?.length) {
          const existing = await supabaseDb.from("order_refunds").select("refund_id").eq("order_id", id).single();
          if (existing.error || existing.data?.refund_id !== refundId) throw new Error("payment.recoveryRequired");
        }
      },
      record: (refund) => recordRefund(id, refund),
    });
    if (refund.status === "failed" || refund.status === "canceled") return fail(res, 502, "payment.refundFailed");
    if (refund.status !== "succeeded") return fail(res, 409, "payment.refundPending");
    const saved = await getOrder(id);
    if (!saved?.refunded) return fail(res, 409, "payment.refundPending");
    order.refunded = true; order.paymentStatus = "refunded"; order.statusOverride = "completed";
  }
  const staff = authStaff(req);
  logActivity(staff.username, staff.role, `order ${id} refunded`);
  ok(res, order);
}));

/* ── Stripe webhook: HMAC verification, idempotence, amount re-check ───── */
async function processCheckoutCommand(command: CheckoutCommand) {
  const { data, error } = await supabaseDb.rpc("process_stripe_checkout_event", command);
  if (error || !data) throw new Error("payment.processingFailed");
  return data;
}

async function recordRefund(orderId: string, refund: Stripe.Refund): Promise<void> {
  const intent = typeof refund.payment_intent === "string" ? refund.payment_intent : refund.payment_intent?.id;
  const { error } = await supabaseDb.rpc("record_order_refund", {
    p_order_id: orderId, p_refund_id: refund.id, p_status: refund.status,
    p_intent: intent, p_amount: refund.amount, p_currency: refund.currency,
  });
  if (error) throw error;
}

async function handleStripeWebhook(req: Request, res: Response): Promise<void> {
  const result = await receiveStripeCheckoutWebhook(req.body, req.headers["stripe-signature"], CFG.stripeWebhookSecret, {
    stripe: stripeClient,
    process: processCheckoutCommand,
    refund: async (event) => {
      const refund = await stripeClient!.refunds.retrieve((event.data.object as Stripe.Refund).id);
      await reconcileRefundEvent(refund, {
        findOrder: async (intent) => {
          const { data, error } = await supabaseDb.from("orders").select("id").eq("payment_ref", intent).maybeSingle();
          if (error) throw error;
          return data ? getOrder(data.id) : null;
        },
        sessions: async (intent) => (await stripeClient!.checkout.sessions.list({ payment_intent: intent, limit: 100 })).data,
        knownOrder: getOrder,
        recover: (order) => reconcileOrderPayment(order, {
          retrieveSession: (sessionId) => stripeClient!.checkout.sessions.retrieve(sessionId), process: processCheckoutCommand,
        }),
        record: recordRefund,
      });
    },
  });
  const ignored = result.body.data?.ignored;
  if (result.status >= 500 || (ignored && !["unpaidSession", "unhandledEvent", "alreadyFinal"].includes(ignored))) {
    console.warn(JSON.stringify({ event: "stripe.webhookNeedsReview", requestId: res.getHeader("X-Request-ID"),
      reason: result.body.error ?? ignored }));
  }
  res.status(result.status).json(result.body);
}

/* ── reservations ─────────────────────────────────────────────────────── */
app.post("/api/reservations", resvLimiter, wrap(async (req, res) => {
  const body = reservationSchema.parse(req.body);
  const settings = await loadSettings();
  if (settings.blockedDates.includes(body.date)) return fail(res, 400, "resv.blockedDate");
  if (settings.blockedSlots.includes(`${body.date}T${body.time}`) || settings.blockedSlots.includes(`${body.date}|${body.time}`))
    return fail(res, 400, "resv.blockedSlot");
  const todayFi = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Helsinki" }).format(new Date());
  if (body.date < todayFi) return fail(res, 400, "resv.past");
  const { data: dayReservations, error: dayError } = await supabaseDb.from("reservations")
    .select("date, time, status, party_size").eq("date", body.date);
  if (dayError) throw dayError;
  const offered = slotsFor(body.date, settings, (dayReservations ?? []).map((row) => ({
    id: "", createdAt: 0, date: row.date, time: row.time.slice(0, 5), party: row.party_size, name: "", phone: "", status: row.status,
  })));
  if (!offered.includes(body.time)) return fail(res, 400, "resv.unavailable");
  const reservation: Reservation = { ...body, id: uid("R"), createdAt: Date.now(), status: "pending" };
  const { error } = await supabaseDb.from("reservations").insert({
    id: reservation.id,
    customer_id: currentAuth(req)?.scope === "customer" ? currentAuth(req)?.sub : null,
    date: reservation.date,
    time: reservation.time,
    party_size: reservation.party,
    contact_name: reservation.name,
    contact_phone: reservation.phone,
    contact_email: reservation.email ?? null,
    note: reservation.note ?? null,
    status: reservation.status,
  });
  if (error) throw error;
  ok(res, reservation, 201);
}));

app.get("/api/reservations", requireStaff("kitchen"), wrap((req, res) => kitchenResponse(req, res, async () => {
  const { data, error } = await supabaseDb.from("reservations").select("*").order("created_at", { ascending: false }).limit(300);
  if (error) throw error;
  return (data ?? []).map((row) => ({
    id: row.id, date: row.date, time: row.time, party: row.party_size,
    name: row.contact_name, phone: row.contact_phone, email: row.contact_email ?? undefined,
    note: row.note ?? undefined, status: row.status, createdAt: Date.parse(row.created_at),
  }));
})));

app.patch("/api/reservations/:id", requireStaff("kitchen"), wrap(async (req, res) => {
  const id = paramId.parse(req.params.id);
  const body = z.object({ status: z.enum(["pending", "accepted", "declined"]) }).strict().parse(req.body);
  const { data, error } = await supabaseDb.from("reservations").update({ status: body.status }).eq("id", id).select("*").maybeSingle();
  if (error) throw error;
  if (!data) return fail(res, 404, "resv.notFound");
  const staff = authStaff(req);
  logActivity(staff.username, staff.role, `reservation ${id} -> ${body.status}`);
  ok(res, { id: data.id, date: data.date, time: data.time, party: data.party_size, name: data.contact_name, phone: data.contact_phone, email: data.contact_email ?? undefined, note: data.note ?? undefined, status: data.status, createdAt: Date.parse(data.created_at) });
}));

app.delete("/api/reservations/:id", requireStaff("kitchen"), wrap(async (req, res) => {
  const id = paramId.parse(req.params.id);
  const { data, error } = await supabaseDb.from("reservations").delete().eq("id", id).select("id").maybeSingle();
  if (error) throw error;
  if (!data) return fail(res, 404, "resv.notFound");
  const staff = authStaff(req);
  logActivity(staff.username, staff.role, `reservation ${id} deleted`);
  ok(res, { ok: true });
}));

/* ── customer account / GDPR ───────────────────────────────────────────── */
app.get("/api/account", requireCustomer, wrap(async (req, res) => {
  /* Favorites attach via the fail-safe loader: a favorites outage must never
     break the session/profile page. */
  const favorites = await safeListFavorites((req as any).requestId || "unknown", currentAuth(req)!.sub);
  ok(res, publicUser(authUser(req), favorites));
}));

app.put("/api/account", requireCustomer, wrap(async (req, res) => {
  const auth = currentAuth(req)!;
  const body = accountPatchSchema.parse(req.body);
  const row = authUser(req);
  const addresses = body.addresses ?? JSON.parse(row.addresses || "[]");
  const next = {
    name: body.name ?? row.name,
    phone: body.phone ?? row.phone,
    addresses,
    marketing: body.marketing ?? Boolean(row.marketing),
  };
  const { data, error } = await supabaseDb.from("customers").update({
    name: next.name,
    phone: next.phone,
    addresses: next.addresses,
    marketing_consent: next.marketing,
  }).eq("id", auth.sub).select("id, name, email, phone, addresses, marketing_consent, created_at").single();
  if (error) throw error;
  const favorites = await safeListFavorites((req as any).requestId || "unknown", auth.sub);
  ok(res, publicUser({ ...data, addresses: JSON.stringify(data.addresses ?? []), marketing: data.marketing_consent ? 1 : 0, created_at: Date.parse(data.created_at) }, favorites));
}));

/* ── favorites (always the session owner's rows) ───────────────────────── */
app.get("/api/favorites", requireCustomer, wrap(async (req, res) => {
  ok(res, await safeListFavorites((req as any).requestId || "unknown", currentAuth(req)!.sub));
}));

app.post("/api/favorites", requireCustomer, wrap(async (req, res) => {
  const body = favoriteAddSchema.parse(req.body);
  const added = await addFavorite(currentAuth(req)!.sub, body.itemId);
  if (!added) return fail(res, 404, "item.notFound");
  ok(res, { favorites: await listFavorites(currentAuth(req)!.sub) }, 201);
}));

app.delete("/api/favorites/:itemId", requireCustomer, wrap(async (req, res) => {
  const itemId = paramId.parse(req.params.itemId);
  await removeFavorite(currentAuth(req)!.sub, itemId);
  ok(res, { favorites: await listFavorites(currentAuth(req)!.sub) });
}));

app.post("/api/favorites/merge", requireCustomer, wrap(async (req, res) => {
  const body = favoriteMergeSchema.parse(req.body);
  const favorites = await mergeFavorites((req as any).requestId || "unknown", currentAuth(req)!.sub, body.itemIds);
  ok(res, { favorites });
}));

/* ── cart (server-side, per-user; guests get 401) ──────────────────────── */
app.get("/api/cart", requireCustomer, wrap(async (req, res) => {
  ok(res, await listCart(currentAuth(req)!.sub));
}));

app.post("/api/cart/lines", requireCustomer, wrap(async (req, res) => {
  const line = cartLineSchema.parse(req.body) as unknown as CartLine;
  const added = await addCartLine(currentAuth(req)!.sub, line);
  if (!added) return fail(res, 404, "item.notFound");
  ok(res, await listCart(currentAuth(req)!.sub), 201);
}));

app.patch("/api/cart/lines/:key", requireCustomer, wrap(async (req, res) => {
  const key = z.string().min(1).max(120).parse(req.params.key);
  const body = cartQtySchema.parse(req.body);
  const found = await setCartLineQty(currentAuth(req)!.sub, key, body.qty);
  if (!found && body.qty > 0) return fail(res, 404, "cart.lineNotFound");
  ok(res, await listCart(currentAuth(req)!.sub));
}));

app.delete("/api/cart/lines/:key", requireCustomer, wrap(async (req, res) => {
  const key = z.string().min(1).max(120).parse(req.params.key);
  await removeCartLine(currentAuth(req)!.sub, key);
  ok(res, await listCart(currentAuth(req)!.sub));
}));

app.delete("/api/cart", requireCustomer, wrap(async (req, res) => {
  await clearCart(currentAuth(req)!.sub);
  ok(res, []);
}));

/* One-time import of a pre-login/local cart after sign-in. Unknown items are
   skipped; the request only ever touches the session owner's rows. */
app.put("/api/cart", requireCustomer, wrap(async (req, res) => {
  const body = cartMergeSchema.parse(req.body);
  const lines = await mergeCartLines((req as any).requestId || "unknown", currentAuth(req)!.sub, body.lines as unknown as CartLine[]);
  ok(res, lines);
}));

app.put("/api/account/password", requireCustomer, wrap(async (req, res) => {
  const body = passwordChangeSchema.parse(req.body);
  const row = authUser(req);
  const { error: verifyError } = await authClient().auth.signInWithPassword({ email: row.email, password: body.current });
  if (verifyError) return fail(res, 400, "auth.badCredentials");
  const { error } = await supabaseDb.auth.admin.updateUserById(currentAuth(req)!.sub, { password: body.next });
  if (error) throw error;
  /* Signing out other sessions means a stolen laptop session dies when the
     owner rotates their password. The current session stays valid. */
  const token = (req as any).accessToken as string | null;
  if (token) await supabaseDb.auth.admin.signOut(token, "others").catch(() => {});
  ok(res, { ok: true });
}));

app.get("/api/account/streak", requireCustomer, wrap(async (req, res) => {
  const settings = await loadSettings();
  const userId = currentAuth(req)!.sub;
  const state = await readUserStreak(userId);
  const pending = pendingWalkInClaim(await readWalkInClaims(), userId);
  const cfg = settings.orderStreak;
  ok(res, {
    enabled: cfg.enabled,
    target: cfg.target,
    count: state.count,
    rewardReady: state.rewardReady && cfg.enabled,
    rewardItemId: cfg.rewardItemId,
    rewardNameEn: cfg.rewardNameEn,
    rewardNameFi: cfg.rewardNameFi,
    pendingClaim: pending ? { id: pending.id, createdAt: pending.createdAt, status: pending.status } : null,
  });
}));

app.post("/api/account/streak/claim", requireCustomer, wrap(async (req, res) => {
  const body = walkInClaimSchema.parse(req.body ?? {});
  const settings = await loadSettings();
  if (!settings.orderStreak.enabled) throw new Error("streak.disabled");
  const auth = currentAuth(req)!;
  const customer = authUser(req);
  const claims = await readWalkInClaims();
  if (pendingWalkInClaim(claims, auth.sub)) throw new Error("streak.claimPending");
  const state = await readUserStreak(auth.sub);
  if (state.rewardReady) throw new Error("streak.rewardReady");
  const claim = {
    id: uid("SC"),
    userId: auth.sub,
    name: String(customer?.name ?? "").slice(0, 80),
    email: String(customer?.email ?? "").slice(0, 160),
    note: body.note ?? "",
    createdAt: Date.now(),
    status: "pending" as const,
  };
  const { error } = await supabaseDb.rpc("mutate_walkin_claim", { p_claim: claim, p_id: null, p_action: "create" });
  if (error) throw error;
  ok(res, { id: claim.id, status: claim.status }, 201);
}));

app.get("/api/admin/streak-claims", requireStaff("kitchen"), wrap(async (_req, res) => {
  ok(res, await readWalkInClaims());
}));

app.post("/api/admin/streak-claims/:id", requireStaff("kitchen"), wrap(async (req, res) => {
  const id = paramId.parse(req.params.id);
  const { action } = walkInClaimActionSchema.parse(req.body);
  const { data, error } = await supabaseDb.rpc("mutate_walkin_claim", { p_claim: null, p_id: id, p_action: action });
  if (error) throw error;
  ok(res, data);
}));

app.get("/api/account/orders", requireCustomer, wrap(async (req, res) => {
  const auth = currentAuth(req)!;
  const orders = await listCustomerOrders(auth.sub, 50);
  ok(res, orders.map(withStatus));
}));

app.get("/api/account/feedback", requireCustomer, wrap(async (req, res) => {
  ok(res, await eligibleFeedback(currentAuth(req)!.sub));
}));

app.post("/api/account/feedback/prompt", requireCustomer, wrap(async (req, res) => {
  const { session, trackingOrder } = feedbackPromptSchema.parse(req.body);
  ok(res, { orderId: await claimFeedbackPrompt(currentAuth(req)!.sub, session, trackingOrder) });
}));

app.post("/api/account/feedback/:id", requireCustomer, wrap(async (req, res) => {
  const result = await submitFeedback(currentAuth(req)!.sub, paramId.parse(req.params.id), feedbackSchema.parse(req.body));
  if (result === "ineligible") return fail(res, 403, "feedback.ineligible");
  if (result === "submitted") return fail(res, 409, "feedback.submitted");
  ok(res, { saved: true }, 201);
}));

app.get("/api/admin/feedback", requireStaff("owner"), wrap(async (req, res) => {
  const { page } = feedbackPageSchema.parse(req.query);
  ok(res, await readFeedback(page));
}));

app.get("/api/account/export", requireCustomer, wrap(async (req, res) => {
  const profile = authUser(req);
  const orders = await listCustomerOrders(currentAuth(req)!.sub, 10000);
  ok(res, { profile: publicUser(profile), orders: orders.map(withStatus) });
}));

app.delete("/api/account", requireCustomer, wrap(async (req, res) => {
  const auth = currentAuth(req)!;
  const { error: eraseError } = await supabaseDb.rpc("erase_customer", { p_customer_id: auth.sub });
  if (eraseError) throw eraseError;
  const { error } = await supabaseDb.auth.admin.deleteUser(auth.sub);
  if (error) throw error;
  clearSessionCookies(res, { keepCsrf: true });
  ok(res, { ok: true });
}));

/* ── admin menu/settings/content ───────────────────────────────────────── */
app.post("/api/categories", requireStaff("manager"), wrap(async (req, res) => {
  const b = categoryCreateSchema.parse(req.body);
  const id = uid("cat");
  const { data: last, error: readError } = await supabaseDb.from("categories").select("sort_order").order("sort_order", { ascending: false }).limit(1).maybeSingle();
  if (readError) throw readError;
  const { error } = await supabaseDb.from("categories").insert({ id, name_fi: b.title, name_en: b.en ?? b.title, sort_order: (last?.sort_order ?? -1) + 1 });
  if (error?.code === "23505") return fail(res, 409, "item.exists");
  if (error) throw error;
  const staff = authStaff(req); logActivity(staff.username, staff.role, `category + ${id}`);
  ok(res, { id, title: b.title, en: b.en ?? b.title }, 201);
}));

app.put("/api/categories/:id", requireStaff("manager"), wrap(async (req, res) => {
  const id = paramId.parse(req.params.id); const b = categoryPatchSchema.parse(req.body);
  const patch = { ...(b.title !== undefined ? { name_fi: b.title } : {}), ...(b.en !== undefined ? { name_en: b.en } : {}) };
  const { data, error } = await supabaseDb.from("categories").update(patch).eq("id", id).select("id").maybeSingle();
  if (error) throw error;
  if (!data) return fail(res, 404, "item.notFound");
  const staff = authStaff(req); logActivity(staff.username, staff.role, `category ~ ${id}`); ok(res, { ok: true });
}));

app.delete("/api/categories/:id", requireStaff("manager"), wrap(async (req, res) => {
  const id = paramId.parse(req.params.id);
  const { data: child, error: childError } = await supabaseDb.from("menu_items").select("id").eq("category_id", id).limit(1);
  if (childError) throw childError;
  if (child?.length) return fail(res, 409, "category.hasItems");
  const { data, error } = await supabaseDb.from("categories").delete().eq("id", id).select("id").maybeSingle();
  if (error) throw error;
  if (!data) return fail(res, 404, "item.notFound");
  const staff = authStaff(req); logActivity(staff.username, staff.role, `category - ${id}`); ok(res, { ok: true });
}));

app.post("/api/items", requireStaff("manager"), wrap(async (req, res) => {
  const parsed = menuItemSchema.parse(req.body) as MenuItem;
  /* Item topping groups are copies of the master list; strip anything the
     kitchen has since removed so a stale editor tab cannot resurrect it. */
  const m: MenuItem = { ...parsed, mods: sanitizeToppingGroups(await loadMenuToppings(), parsed.mods) };
  const { data: last, error: readError } = await supabaseDb.from("menu_items").select("sort_order").eq("category_id", m.cat).order("sort_order", { ascending: false }).limit(1).maybeSingle();
  if (readError) throw readError;
  const { error } = await supabaseDb.from("menu_items").insert(toDatabaseItem(m, (last?.sort_order ?? -1) + 1));
  if (error?.code === "23505") return fail(res, 409, "item.exists");
  if (error) throw error;
  const staff = authStaff(req); logActivity(staff.username, staff.role, `item + ${m.id}`); ok(res, m, 201);
}));

app.put("/api/items/:id", requireStaff("manager"), wrap(async (req, res) => {
  const id = paramId.parse(req.params.id);
  const parsed = menuItemSchema.parse({ ...req.body, id }) as MenuItem;
  const m: MenuItem = { ...parsed, mods: sanitizeToppingGroups(await loadMenuToppings(), parsed.mods) };
  const { data: row, error: readError } = await supabaseDb.from("menu_items").select("sort_order").eq("id", id).maybeSingle();
  if (readError) throw readError;
  if (!row) return fail(res, 404, "item.notFound");
  const { error } = await supabaseDb.from("menu_items").update(toDatabaseItem(m, row.sort_order)).eq("id", id);
  if (error) throw error;
  const staff = authStaff(req); logActivity(staff.username, staff.role, `item ~ ${id}`); ok(res, m);
}));

app.patch("/api/items/:id/archive", requireStaff("manager"), wrap(async (req, res) => {
  const id = paramId.parse(req.params.id);
  const body = z.object({ archived: z.boolean() }).strict().parse(req.body);
  const { data, error } = await supabaseDb.from("menu_items").update({ is_archived: body.archived }).eq("id", id).select("id, is_archived").maybeSingle();
  if (error) throw error;
  if (!data) return fail(res, 404, "item.notFound");
  const staff = authStaff(req); logActivity(staff.username, staff.role, `item ${body.archived ? "archived" : "restored"} ${id}`);
  ok(res, { id, archived: data.is_archived });
}));

app.delete("/api/items/:id", requireStaff("manager"), wrap(async (req, res) => {
  const id = paramId.parse(req.params.id);
  const { data, error } = await supabaseDb.from("menu_items").delete().eq("id", id).select("id").maybeSingle();
  if (error) throw error;
  if (!data) return fail(res, 404, "item.notFound");
  const staff = authStaff(req); logActivity(staff.username, staff.role, `item - ${id}`); ok(res, { ok: true });
}));

app.patch("/api/items/reorder", requireStaff("manager"), wrap(async (req, res) => {
  const b = reorderSchema.parse(req.body);
  for (const [sortOrder, id] of b.order.entries()) {
    const { error } = await supabaseDb.from("menu_items").update({ sort_order: sortOrder }).eq("id", id).eq("category_id", b.cat);
    if (error) throw error;
  }
  const staff = authStaff(req); logActivity(staff.username, staff.role, `items reordered in ${b.cat}`); ok(res, { ok: true });
}));

app.get("/api/admin/settings/website-notice", requireStaff("manager"), wrap(async (_req, res) => {
  ok(res, await readWebsiteNotice());
}));

app.put("/api/admin/settings/website-notice", requireStaff("manager"), wrap(async (req, res) => {
  const { saved, changed } = await saveWebsiteNotice(websiteNoticeSaveSchema.parse(req.body));
  if (changed) {
    const staff = authStaff(req);
    logActivity(staff.username, staff.role, saved.enabled ? "website notice saved (enabled)" : "website notice saved (disabled)");
  }
  ok(res, saved);
}));

app.put("/api/settings", requireStaff("manager"), wrap(async (req, res) => {
  let next: Settings;
  try {
    if (req.body?.changes && Object.keys(req.body.changes).length === 1 && Object.hasOwn(req.body.changes, "deliveryEnabled")) {
      const field = z.object({ deliveryEnabled: z.boolean() }).strict();
      const patch = z.object({ changes: field, previous: field }).strict().parse(req.body);
      const { error } = await supabaseDb.rpc("set_delivery_enabled", { p_enabled: patch.changes.deliveryEnabled });
      if (error) throw new Error("settings.persist.delivery");
      const staff = authStaff(req);
      logActivity(staff.username, staff.role, patch.changes.deliveryEnabled ? "delivery enabled" : "delivery paused");
      return ok(res, await loadSettings());
    }
    const { current, version } = await loadEditableSettings();
    let changes = req.body;
    // Older clients submit a full settings object. Current clients name only the
    // fields they edited and the field values shown before their edit.
    if (req.body && "changes" in req.body) {
      const editable = settingsSchema.omit({ audit: true }).partial();
      const patch = z.object({ changes: editable, previous: editable }).strict().parse(req.body);
      const fields = Object.keys(patch.changes) as (keyof typeof patch.changes)[];
      if (fields.some((field) => !Object.hasOwn(patch.previous, field) || !isDeepStrictEqual(JSON.parse(JSON.stringify(patch.previous[field])), JSON.parse(JSON.stringify(current[field]) ?? "null"))))
        return fail(res, 409, "settings.concurrentUpdate");
      changes = patch.changes;
    }
    next = settingsSchema.parse({ ...current, ...changes, audit: current.audit }) as Settings;
    await saveSettings(next, version);
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("settings.")) {
      if (error.message === "settings.concurrentUpdate") return fail(res, 409, error.message);
      safeLogError((req as any).requestId || "unknown", error);
      return fail(res, 503, error.message.startsWith("settings.persist.") ? "settings.persistFailed" : "settings.loadFailed");
    }
    throw error;
  }
  const staff = authStaff(req); logActivity(staff.username, staff.role, "settings updated"); ok(res, next);
}));

app.put("/api/todays-special", requireStaff("manager"), wrap(async (req, res) => {
  const patch = specialPatchSchema.parse(req.body); const { current, version } = await loadEditableSettings();
  const next = settingsSchema.parse({ ...current, special: patch.special ?? current.special, todaysSpecials: patch.todaysSpecials ?? current.todaysSpecials }) as Settings;
  await saveSettings(next, version);
  const staff = authStaff(req); logActivity(staff.username, staff.role, "today's special updated");
  ok(res, { special: next.special, todaysSpecials: next.todaysSpecials });
}));

app.get("/api/promotions", wrap(async (_req, res) => {
  const offers = (await loadSettings()).offers.filter((offer) => offer.active && !offer.code).map(({ code: _code, ...offer }) => offer);
  ok(res, offers);
}));
app.post("/api/promotions", requireStaff("manager"), wrap(async (req, res) => {
  const { current, version } = await loadEditableSettings();
  const patch = promotionPatchSchema.parse(req.body);
  const offer = { ...patch, id: uid("of") };
  /* Only the offer body is schema-checked. Re-parsing the entire settings
     snapshot 400ed pause/delete when unrelated rows (empty image alts) were invalid. */
  await saveSettings({ ...current, offers: [...current.offers, offer] }, version);
  const staff = authStaff(req); logActivity(staff.username, staff.role, `promotion + ${offer.id}`); ok(res, offer, 201);
}));
app.put("/api/promotions/:id", requireStaff("manager"), wrap(async (req, res) => {
  const id = paramId.parse(req.params.id); const { current, version } = await loadEditableSettings();
  const patch = promotionPatchSchema.parse(req.body);
  if (!current.offers.some((offer) => offer.id === id)) return fail(res, 404, "promo.notFound");
  const offers = current.offers.map((offer) => offer.id === id ? { ...patch, id, uses: offer.uses } : offer);
  await saveSettings({ ...current, offers }, version);
  const staff = authStaff(req); logActivity(staff.username, staff.role, `promotion ~ ${id}`); ok(res, offers.find((offer) => offer.id === id));
}));
app.delete("/api/promotions/:id", requireStaff("manager"), wrap(async (req, res) => {
  const id = paramId.parse(req.params.id); const { current, version } = await loadEditableSettings();
  if (!current.offers.some((offer) => offer.id === id)) return fail(res, 404, "promo.notFound");
  await saveSettings({ ...current, offers: current.offers.filter((offer) => offer.id !== id) }, version);
  const staff = authStaff(req); logActivity(staff.username, staff.role, `promotion - ${id}`); ok(res, { ok: true });
}));

app.put("/api/translations", requireStaff("manager"), wrap(async (req, res) => {
  const b = translationSchema.parse(req.body);
  const { data: current, error: readError } = await supabaseDb.from("translation_strings").select("value_en, value_fi").eq("key", b.key).maybeSingle();
  if (readError) throw readError;
  const { error } = await supabaseDb.from("translation_strings").upsert({
    key: b.key,
    value_en: b.lang === "en" ? b.value : current?.value_en ?? b.value,
    value_fi: b.lang === "fi" ? b.value : current?.value_fi ?? null,
  }, { onConflict: "key" });
  if (error) throw error;
  const staff = authStaff(req); logActivity(staff.username, staff.role, `translation ~ ${b.lang}:${b.key}`); ok(res, { ok: true });
}));

/* ── admin customers / marketing / analytics / append-only activity ────── */
app.get("/api/admin/newsletter", requireStaff("manager"), wrap(async (_req, res) => {
  const { data, error } = await supabaseDb.from("newsletter_subscribers").select("email, subscribed_at").order("subscribed_at", { ascending: false }).limit(10000);
  if (error) throw error;
  ok(res, data ?? []);
}));
app.delete("/api/admin/newsletter/:email", requireStaff("manager"), wrap(async (req, res) => {
  const email = newsletterSchema.parse({ email: decodeURIComponent(req.params.email) }).email.toLowerCase();
  const { error } = await supabaseDb.from("newsletter_subscribers").delete().eq("email", email);
  if (error) throw error;
  ok(res, { ok: true });
}));
app.get("/api/customers", requireStaff("manager"), wrap(async (_req, res) => {
  const [{ data, error }, orders] = await Promise.all([
    supabaseDb.from("customers").select("id, name, email, phone, marketing_consent, created_at").limit(10000),
    listOrders(10000),
  ]);
  if (error) throw error;
  const metrics = new Map<string, { orderCount: number; lifetimeSpend: number }>();
  for (const order of orders) {
    if (order.refunded || !["paid", "demo_paid"].includes(String(order.paymentStatus))) continue;
    const row = metrics.get(order.userId) ?? { orderCount: 0, lifetimeSpend: 0 };
    row.orderCount += 1; row.lifetimeSpend += order.total; metrics.set(order.userId, row);
  }
  ok(res, (data ?? []).map((customer) => ({
    id: customer.id, name: customer.name, email: customer.email, phone: customer.phone ?? "",
    marketing: customer.marketing_consent, created_at: Date.parse(customer.created_at),
    orderCount: metrics.get(customer.id)?.orderCount ?? 0,
    lifetimeSpend: Math.round((metrics.get(customer.id)?.lifetimeSpend ?? 0) * 100) / 100,
  })));
}));

app.post("/api/customers/:id/streak-claim", requireStaff("manager"), wrap(async (req, res) => {
  const id = z.string().uuid().parse(req.params.id);
  const { data: customer, error: customerError } = await supabaseDb.from("customers").select("id, name, email").eq("id", id).maybeSingle();
  if (customerError) throw customerError;
  if (!customer) return fail(res, 404, "auth.notFound");
  const claim = {
    id: uid("SC"), userId: customer.id,
    name: String(customer.name ?? "").slice(0, 80), email: String(customer.email ?? "").slice(0, 160),
    note: "", createdAt: Date.now(), status: "pending" as const,
    createdByStaff: currentAuth(req)!.sub,
  };
  const { error } = await supabaseDb.rpc("mutate_walkin_claim", { p_claim: claim, p_id: null, p_action: "create" });
  if (error) throw error;
  const staff = authStaff(req);
  logActivity(staff.username, staff.role, `walk-in stamp requested for ${id}`);
  ok(res, { id: claim.id, status: claim.status }, 201);
}));

app.get("/api/customers/:id/streak", requireStaff("manager"), wrap(async (req, res) => {
  const id = z.string().uuid().parse(req.params.id);
  const [state, settings] = await Promise.all([readUserStreak(id), loadSettings()]);
  ok(res, { count: state.count, target: settings.orderStreak.target });
}));

app.put("/api/customers/:id/streak", requireStaff("manager"), wrap(async (req, res) => {
  const id = z.string().uuid().parse(req.params.id);
  const body = z.object({ count: z.number().int().min(0).max(20), reason: z.string().trim().min(3).max(200),
    reviewed: z.object({ count: z.number().int().min(0).max(20), target: z.number().int().min(2).max(20) }).optional(),
  }).strict().parse(req.body);
  const { data, error } = await supabaseDb.rpc(body.reviewed ? "adjust_reviewed_loyalty_stamps" : "adjust_loyalty_stamps", {
    ...(body.reviewed && { p_expected_count: body.reviewed.count, p_expected_target: body.reviewed.target }),
    p_customer: id, p_staff: currentAuth(req)!.sub, p_count: body.count, p_reason: body.reason,
  });
  if (error) throw error;
  const staff = authStaff(req);
  logActivity(staff.username, staff.role, `loyalty balance adjusted for ${id}: ${body.count}; ${body.reason}`);
  ok(res, data);
}));

app.get("/api/admin/dashboard", requireStaff("kitchen"), wrap(async (req, res) => {
  const range = helsinkiOrderRange(1);
  const canSeeCustomers = currentAuth(req)?.role !== "kitchen";
  const [orders, reservations, signups] = await Promise.all([
    readTodayOrderTotals(range),
    supabaseDb.from("reservations").select("id", { count: "exact", head: true }).gte("date", range.date).neq("status", "declined"),
    canSeeCustomers
      ? supabaseDb.from("customers").select("id", { count: "exact", head: true }).gte("created_at", range.start).lt("created_at", range.end)
      : Promise.resolve({ count: null, error: null }),
  ]);
  if (reservations.error) throw reservations.error;
  if (signups.error) throw signups.error;
  ok(res, { ...orders, upcomingReservations: reservations.count ?? 0, signupsToday: signups.count });
}));
app.delete("/api/customers/:id", requireStaff("owner"), wrap(async (req, res) => {
  const id = paramId.parse(req.params.id);
  const { data: customer, error: readError } = await supabaseDb.from("customers").select("id").eq("id", id).maybeSingle();
  if (readError) throw readError;
  if (!customer) return fail(res, 404, "auth.notFound");
  const { error: eraseError } = await supabaseDb.rpc("erase_customer", { p_customer_id: id });
  if (eraseError) throw eraseError;
  const { error: authError } = await supabaseDb.auth.admin.deleteUser(id);
  if (authError) throw authError;
  const staff = authStaff(req); logActivity(staff.username, staff.role, `customer erased ${id} (GDPR)`); ok(res, { ok: true });
}));
app.get("/api/analytics/report", requireStaff("manager"), wrap(async (req, res) => {
  const query = z.object({ days: z.enum(["7", "14", "30"]).optional() }).strict().parse(req.query);
  const days = Number(query.days ?? "7");
  const now = Date.now();
  const [{ count: pendingReservations, error }, orders] = await Promise.all([
    supabaseDb.from("reservations").select("id", { count: "exact", head: true }).eq("status", "pending"),
    listOrders(10000, false, helsinkiOrderRange(days, now)),
  ]);
  if (error) throw error;
  ok(res, buildAnalyticsReport(orders, days, pendingReservations ?? 0, now));
}));

app.get("/api/analytics/summary", requireStaff("manager"), wrap(async (_req, res) => {
  const now = Date.now();
  const [{ count: pendingReservations, error }, orders] = await Promise.all([
    supabaseDb.from("reservations").select("id", { count: "exact", head: true }).eq("status", "pending"),
    listOrders(10000, false, helsinkiOrderRange(30, now)),
  ]);
  if (error) throw error;
  const report = buildAnalyticsReport(orders, 30, pendingReservations ?? 0, now);
  ok(res, { orders: report.orders, revenue: report.revenue, refunded: report.refunded, topItems: report.items.slice(0, 10).map((item) => [item.name, item.quantity]), pendingReservations: report.pendingReservations });
}));
app.get("/api/admin/activity", requireStaff("manager"), wrap(async (_req, res) => {
  const { data, error } = await supabaseDb.from("activity_log").select("created_at, actor_name, actor_role, action, details").order("created_at", { ascending: false }).limit(200);
  if (error) throw error;
  ok(res, (data ?? []).map((row) => ({ ts: Date.parse(row.created_at), who: row.actor_name, role: row.actor_role, msg: row.details?.message ?? row.action })));
}));

app.use("/api", (_req, res) => fail(res, 404, "route.notFound"));
app.use((_req, res) => fail(res, 404, "route.notFound"));
app.use((err: Error & { status?: number; type?: string }, req: Request, res: Response, _next: NextFunction) => {
  safeLogError((req as any).requestId || "unknown", err);
  if (err.message?.startsWith("settings.persist.")) return fail(res, 503, "settings.persistFailed");
  if (err.message?.startsWith("settings.load.")) return fail(res, 503, "settings.loadFailed");
  if (err instanceof z.ZodError) return fail(res, 400, "validation.invalid");
  if (err.status === 413 || err.type === "entity.too.large") return fail(res, 413, "request.tooLarge");
  /* Malformed JSON bodies (express.json rejects with a SyntaxError typed
     "entity.parse.failed") are client mistakes, not server faults: answer 400
     with a stable code instead of leaking a 500. */
  if (err.type === "entity.parse.failed" || (err instanceof SyntaxError && err.status === 400)) return fail(res, 400, "request.badBody");
  fail(res, err.message.startsWith("CORS") ? 403 : 500, err.message.startsWith("CORS") ? "cors.forbidden" : "internal");
});

if (!process.env.VERCEL) {
  if (stripeClient) startPaymentRecovery({
    claim: async () => {
      const { data, error } = await supabaseDb.rpc("claim_payment_checks");
      if (error) throw error;
      return data ?? [];
    },
    retrieveSession: id => stripeClient.checkout.sessions.retrieve(id),
    process: processCheckoutCommand,
    retireExpired: async row => {
      const { error } = await supabaseDb.from("orders").update({ payment_recheck_at: "infinity" })
        .eq("id", row.order_id).eq("checkout_session_id", row.session_id)
        .eq("payment_status", "pending").eq("status", "cancelled").eq("stripe_cancel_processed", true);
      if (error) throw error;
    },
    onError: () => safeLogError("payment-recovery", new Error("payment.recoveryFailed")),
  });
  app.listen(CFG.port, "0.0.0.0", () => {
    console.log(`backend listening on :${CFG.port} (origins: ${CFG.corsOrigins.join(", ")})`);
  });
}
