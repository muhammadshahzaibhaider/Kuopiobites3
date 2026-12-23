"use client";
/**
 * Post-split ShopProvider. The backend owns settings, menu, orders, reservations,
 * users and audit; this provider only fetches/caches them, keeps the cart locally,
 * and routes every mutation through the typed API client. No business logic here:
 * prices/availability/pre-order rules execute in /backend (src/logic.ts).
 */
import { useStoreClosure } from "./store-closure";
import { quoteIdentity } from "./quote-identity";
import React, {
  createContext, useCallback, useContext, useEffect, useMemo, useRef, useState,
} from "react";
import { ApiErrorWithStatus, bindCustomer, listenCustomerChange, notifyCustomerChange, kitchenReaderId, staffSessionChannel } from "./http";
import { kitchenStream } from "../admin/kitchen-stream";
import { kitchenRead } from "../admin/kitchen-feed";
import { usePathname } from "next/navigation";
import * as api from "./api";
import { DEFAULT_SETTINGS } from "./hours";
import { uid } from "./format";
import { hydrateMenu } from "./menuStore";
import { cartKey, selectionOf } from "./cart-identity";
import { quotedLine } from "./cart-lines";
import {
  claimPending, clearLegacy, clearPending, clearReview, groupLines, legacyRows, pendingActions,
  queueAction, readReview, recordReview, saveLegacy, verifiedRows, verifyAdded, type Review,
} from "./cart-recovery";
import { hydrateTranslations } from "./i18n";
import { CATEGORIES as BASE_CATS, MENU as BASE_ITEMS } from "./menu";
import { trDesc, trName } from "./v3";
import type {
  CartLine, Category, Lang, MenuItem, Order, OrderStatus, Overrides, Reservation, Settings, User,
} from "./types";

type Picked = Omit<CartLine, "key">;
type Receipt = { owner: string; items: { key: string; qty: number }[] };
export interface Toast { id: string; msg: string; kind: "ok" | "err" }

interface ShopCtx {
  closure: ReturnType<typeof useStoreClosure>;
  settings: Settings;
  /** True once settings came back from the backend at least once. Pages that
      print opening hours wait for this so build-time defaults never flash. */
  settingsReady: boolean;
  saveSettings: (s: Settings) => Promise<boolean>;
  adminItems: MenuItem[];
  overrides: Overrides; // compat shim — backend data is already effective
  patchItem: (id: string, patch: { soldOut?: boolean; name?: string; prices?: number[] }) => Promise<boolean>;
  saveMenuItem: (item: MenuItem) => Promise<boolean>;
  archiveMenuItem: (id: string, archived: boolean) => Promise<boolean>;
  moveItem: (cat: string, id: string, dir: -1 | 1) => Promise<boolean>;
  moveItemTo: (cat: string, dragId: string, overId: string) => Promise<boolean>;
  addItem: (item: Omit<MenuItem, "id">) => Promise<boolean>;
  removeAdded: (id: string) => Promise<boolean>;
  addCat: (title: string, en: string) => Promise<boolean>;
  updateCat: (id: string, title: string, en: string) => Promise<boolean>;
  deleteCat: (id: string) => Promise<boolean>;
  setItemText: (lang: Lang, id: string, text: { name?: string; desc?: string }) => Promise<boolean>;
  effectiveMenu: (items: MenuItem[], lang?: Lang) => MenuItem[];
  categories: () => Category[];

  user: User | null;
  /* True once the first session probe finished — pages use it before
     deciding whether "already logged in" redirects should fire. */
  authChecked: boolean;
  users: User[];
  register: (d: { name: string; email: string; pass: string; phone?: string }) => Promise<string | null>;
  login: (email: string, pass: string, remember?: boolean) => Promise<string | null>;
  logout: () => void;
  updateUser: (patch: Partial<User>) => Promise<void>;
  changePassword: (current: string, next: string) => Promise<string | null>;
  favorites: string[];
  isFavorite: (itemId: string) => boolean;
  toggleFavorite: (itemId: string) => Promise<void>;
  adminLogin: (u: string, p: string) => Promise<string | null>;
  adminLogout: () => void;
  staffRole: string | null;

  cart: CartLine[];
  addLine: (line: Picked, ...extras: Picked[]) => void;
  cartBusy: boolean;
  receipt: Receipt | null;
  dismissReceipt: () => void;
  cartError: boolean;
  cartOffline: boolean;
  review: Review | null;
  acceptSaved: () => void;
  priceFailed: boolean;
  setQty: (key: string, qty: number) => void;
  removeLine: (key: string) => void;
  clearCart: () => void;
  syncCart: () => void;
  /* Guests never mutate cart/favorites: they get a login prompt instead. The
     pending action is replayed automatically once they sign in. */
  loginGate: boolean;
  openLoginGate: () => void;
  closeLoginGate: () => void;
  cartOpen: boolean;
  setCartOpen: (b: boolean) => void;
  cartCount: number;
  cartSubtotal: number;
  pulse: number;
  invalidatePricing: () => void;
  priceCart: (type: "pickup" | "delivery", code?: string, address?: string, lang?: Lang, reward?: boolean) => Promise<void>;
  serverPricing: {
    requestKey: string;
    total: number; subtotal: number; deliveryFee: number; vat: number;
    postcodeConflict?: boolean;
    deliveryStatus?: api.CartQuote["deliveryStatus"];
    deliveryDistanceKm?: number; weightKg?: number;
    discount?: { title: string; amount: number; offerId?: string; freeDelivery?: boolean };
    /** cart line key → the part of `discount.amount` that belongs to that line */
    lineDiscounts: Record<string, number>;
    /** lines the server could not price — blocked from checkout until removed */
    invalidCount: number;
    /** cart line key → contract error code (validation.* / avail.*) */
    lineErrors: Record<string, string>;
  } | null;
  /** true when the customer dismissed the "some items changed" banner */
  cartIssuesDismissed: boolean;
  dismissCartIssues: () => void;

  orders: Order[];
  startCheckout: (o: Omit<Order, "id" | "createdAt" | "paymentId" | "paymentStatus"> & { lang?: Lang; code?: string; redeemStreak?: boolean }) => Promise<{ mode: "stripe" | "demo"; url?: string; sessionId?: string; orderId?: string; order?: Order }>;
  placeOrder: (o: Omit<Order, "id" | "createdAt" | "paymentId" | "paymentStatus">) => Promise<Order>;
  setOrderStatus: (id: string, s: OrderStatus) => Promise<boolean>;
  setOrderReadyTime: (id: string, minutes: number | null) => Promise<Order | null>;
  refundOrder: (id: string) => Promise<boolean>;
  orderStatus: (o: Order) => OrderStatus;

  reservations: Reservation[];
  addReservation: (r: Omit<Reservation, "id" | "createdAt">) => Promise<Reservation>;
  cancelReservation: (id: string) => Promise<boolean>;
  setReservationStatus: (id: string, s: "accepted" | "declined") => Promise<boolean>;

  /** Staff-only: refresh live tickets without reloading the whole catalogue. */
  kitchenOrderRead: { lastSuccess: number | null; failed: boolean };
  refreshKitchen: () => Promise<void>;
  toasts: Toast[];
  toast: (msg: string, kind?: "ok" | "err") => void;
  logAudit: (msg: string) => void;
  refresh: () => Promise<void>;
}

const Ctx = createContext<ShopCtx | null>(null);
export function useShop(): ShopCtx {
  const c = useContext(Ctx);
  if (!c) throw new Error("useShop outside provider");
  return c;
}

const GUEST_FAVORITES_KEY = "kb_guest_favorites";
const LEGACY_CART_KEY = "kb_cart";

const readLS = <T,>(k: string, f: T): T => {
  if (typeof window === "undefined") return f;
  try { const r = localStorage.getItem(k); return r ? (JSON.parse(r) as T) : f; } catch { return f; }
};

// A matching legacy row must keep its stored key for edits and paid-cart cleanup.
async function prepareLine(line: Picked, saved: CartLine[]): Promise<CartLine> {
  const key = await cartKey(line);
  const selection = selectionOf(line);
  const exact = saved.find(row => row.key === key);
  if (exact && selectionOf(exact) !== selection) throw new Error("cart.identityMismatch");
  const legacy = saved.find(row => !row.key.startsWith("v2-") && selectionOf(row) === selection);
  return { ...line, key: exact?.key ?? legacy?.key ?? key };
}

const feedError = (status: number) => new ApiErrorWithStatus("Kitchen feed unavailable", status);
const NO_TICKETS: Order[] = [];

export function ShopProvider({ children }: { children: React.ReactNode }) {
  const closure = useStoreClosure();
  const pathname = usePathname() || "";
  const onAdmin = pathname.startsWith("/admin");
  const [settings, setSettings] = useState<Settings>(DEFAULT_SETTINGS);
  const [settingsReady, setSettingsReady] = useState(false);
  const [adminItems, setAdminItems] = useState<MenuItem[]>(BASE_ITEMS);
  /* Session identity comes from the HttpOnly cookie via /api/auth/session;
     profile data is in memory only, not localStorage. */
  const [user, setUser] = useState<User | null>(null);
  const [authChecked, setAuthChecked] = useState(false);
  const [staffRole, setStaffRole] = useState<string | null>(null);
  const [cart, setCart] = useState<CartLine[]>([]);

  const [orders, setOrders] = useState<Order[]>([]);
  const [kitchenOrderRead, setKitchenOrderRead] = useState<ShopCtx["kitchenOrderRead"]>({ lastSuccess: null, failed: false });
  const [users, setUsers] = useState<User[]>([]);
  const [reservations, setReservations] = useState<Reservation[]>([]);
  const [cartOpen, setCartOpen] = useState(false);
  const [loginGate, setLoginGate] = useState(false);
  const [pulse, setPulse] = useState(0);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [favorites, setFavorites] = useState<string[]>([]);
  const [quoted, setQuoted] = useState<(NonNullable<ShopCtx["serverPricing"]> & { cartSig: string }) | null>(null);
  const [cartIssuesDismissed, setCartIssuesDismissed] = useState(false);
  const sessionGeneration = useRef(0);
  const sessionOwner = useRef<string | null>(null);
  const cartMutGen = useRef(0);
  const writing = useRef<Promise<CartLine[]> | null>(null);
  const [cartBusy, setCartBusy] = useState(false);
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const [cartError, setCartError] = useState(false);
  const dismissReceipt = useCallback(() => { setReceipt(null); setCartError(false); }, []);
  const priceGen = useRef(0);
  const quoteInputs = useRef({ type: "pickup" as "pickup" | "delivery", code: "", address: "", lang: "en", reward: false });
  const cartSig = quoteIdentity(cart, quoteInputs.current.type, quoteInputs.current.code, quoteInputs.current.address, quoteInputs.current.lang, quoteInputs.current.reward);
  const serverPricing = quoted && quoted.cartSig === cartSig ? quoted : null;
  const allItems = BASE_ITEMS; // live array, hydrated in place from the backend
  const allCats = BASE_CATS;

  /* The authenticated user's cart & favorites always come from the server
     (hydrateUser). Guests hold neither — only a legacy local copy imported
     once on the next sign-in. Nothing user-related is read from this device
     beyond session cookies. */

  const toast = useCallback((msg: string, kind: "ok" | "err" = "ok") => {
    const id = uid("t");
    setToasts((t) => [...t, { id, msg, kind }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 2800);
  }, []);

  const [cartOffline, setCartOffline] = useState(false);
  const [review, setReview] = useState<Review | null>(null);
  const reviewPending = useRef(false);
  const hydrating = useRef(false);
  const blocked = useRef(false);
  const [priceFailed, setPriceFailed] = useState(false);
  const [customerEpoch, resetForms] = useState(0);
  const resetCustomer = useCallback(() => {
    ++sessionGeneration.current;
    ++cartMutGen.current;
    ++priceGen.current;
    bindCustomer(null);
    sessionOwner.current = null;
    writing.current = null;
    hydrating.current = false;
    blocked.current = false;
    setCartBusy(false);
    setCartOffline(false);
    setCartError(false);
    setPriceFailed(false);
    reviewPending.current = false;
    setReview(null);
    setReceipt(null);
    setQuoted(null);
    setUser(null);
    setFavorites([]);
    setCart([]);
    setOrders([]);
    setCartOpen(false);
    setLoginGate(false);
    setToasts([]);
    setAuthChecked(true);
    // Anonymous intentions and owner-bound write-ahead records are not
    // session UI state. Only the matching authenticated owner may read or
    // acknowledge their record; a session-change signal must not delete it.
    resetForms(n => n + 1);
  }, []);

  // Queue writes per session. A failed write stops later mutations until
  // a fresh read succeeds. Never automatically repeat an increment.
  const writeCart = useCallback((initial: CartLine[], change: (before: CartLine[]) => Promise<CartLine[]>) => {
    const session = sessionGeneration.current;
    const gen = ++cartMutGen.current;
    ++priceGen.current;
    setQuoted(null);
    setCartBusy(true);
    setCartError(false);
    setReceipt(null);
    const task = (writing.current ?? Promise.resolve(initial)).then(async before => {
      if (session !== sessionGeneration.current || blocked.current) return before;
      try {
        return verifiedRows(await change(before));
      } catch {
        if (session !== sessionGeneration.current) return before;
        blocked.current = true;
        setCartError(true);
        try {
          const saved = verifiedRows(await api.apiListCart());
          if (session === sessionGeneration.current) {
            setCartOffline(false);
            blocked.current = reviewPending.current;
          }
          return saved;
        } catch {
          if (session === sessionGeneration.current) setCartOffline(true);
          return before;
        }
      }
    });
    writing.current = task;
    void task.then(next => {
      if (writing.current !== task) return;
      writing.current = null;
      setCartBusy(false);
      if (session === sessionGeneration.current && gen === cartMutGen.current) setCart(next);
    });
    return task;
  }, []);

  const savePicks = useCallback((owner: string, initial: CartLine[], picks: Picked[], pendingIds: string[] = []) => {
    const session = sessionGeneration.current;
    return writeCart(initial, async before => {
      const lines = groupLines(await Promise.all(picks.map(pick => prepareLine(pick, before))));
      if (session !== sessionGeneration.current) return before;
      for (const line of lines) {
        const prior = before.find(row => row.key === line.key)?.qty ?? 0;
        if (prior + line.qty > 99) throw new Error("cart.limit");
      }
      const journal: Review = { owner, lines, attempted: 0, pendingIds };
      let recorded = false;
      let saved = before;
      try {
        recordReview(journal);
        recorded = true;
        // The journal names the exact transferred actions, so even a crash
        // between these writes cannot replay them after manual acknowledgment.
        clearPending(owner, pendingIds);
        setCart(current => lines.reduce((rows, line) => rows.some(row => row.key === line.key)
          ? rows.map(row => row.key === line.key ? { ...row, qty: row.qty + line.qty } : row)
          : [...rows, line], current));
        setPulse(n => n + 1);
        for (const line of lines) {
          if (session !== sessionGeneration.current) return before;
          // Write ahead so a reload or lost response cannot replay this line.
          journal.attempted++;
          recordReview(journal);
          saved = verifiedRows(await api.apiAddCartLine(line));
          verifyAdded(before, lines.slice(0, journal.attempted), saved);
        }
        if (session === sessionGeneration.current) clearReview(owner);
      } catch (error) {
        if (recorded && session === sessionGeneration.current) {
          blocked.current = true;
          reviewPending.current = true;
          setReview(journal);
        }
        throw error;
      }
      if (session === sessionGeneration.current) {
        setReceipt({ owner, items: lines.map(({ key, qty }) => ({ key, qty })) });
      }
      return saved;
    });
  }, [writeCart]);

  const hydrateUser = useCallback(async (u: User) => {
    const generation = sessionGeneration.current;
    const mutation = cartMutGen.current;
    if (hydrating.current || writing.current) return;
    hydrating.current = true;
    setCartBusy(true);
    try {
      await loadCustomer();
    } catch {
      if (generation === sessionGeneration.current) {
        blocked.current = true;
        setCartOffline(true);
        setCartError(true);
      }
    } finally {
      if (generation === sessionGeneration.current) {
        hydrating.current = false;
        if (!writing.current) setCartBusy(false);
      }
    }
    async function loadCustomer() {
      bindCustomer(u.id);
      sessionOwner.current = u.id;
      claimPending(u.id);
      const [favoriteIds, cartLines] = await Promise.all([
        api.apiListFavorites().catch(() => [] as string[]),
        api.apiListCart().then(verifiedRows).catch(() => null),
      ]);
      if (generation !== sessionGeneration.current) return;
      let favs = favoriteIds;
      const pending = claimPending(u.id);
      const legacyFavs = readLS<string[]>(GUEST_FAVORITES_KEY, []);
      const toAdd = [...new Set([...legacyFavs, ...pending.flatMap(a => a.kind === "favorite" ? [a.itemId] : [])])];
      if (toAdd.length) {
        try {
          favs = (await api.apiMergeFavorites(toAdd)).favorites;
          if (generation !== sessionGeneration.current) return;
          localStorage.removeItem(GUEST_FAVORITES_KEY);
        } catch { /* Favorites are independent of the basket. */ }
      }
      if (generation !== sessionGeneration.current) return;
      setUser({ ...u, favorites: favs });
      setFavorites(favs);
      if (mutation !== cartMutGen.current || writing.current) return;
      if (!cartLines) {
        blocked.current = true;
        setCartOffline(true);
        setCartError(true);
        return;
      }
      let saved = cartLines;
      setCartOffline(false);
      setCart(saved);
      const previous = readReview(u.id);
      if (previous) {
        reviewPending.current = true;
        blocked.current = true;
        setReview(previous);
        return;
      }
      blocked.current = false;
      const importLegacy = async () => {
        if (generation !== sessionGeneration.current) return;
        const legacy = legacyRows(u.id);
        if (!legacy) return;
        if (legacy.attempted) {
          blocked.current = true;
          reviewPending.current = true;
          setReview(legacy);
          return;
        }
        const lines = groupLines(await Promise.all(legacy.lines.map(l => prepareLine(l, saved))));
        if (generation !== sessionGeneration.current) return;
        const current = legacyRows(u.id);
        if (!current || current.attempted) { blocked.current = true; setCartOffline(true); return; }
        const journal = { ...legacy, lines, attempted: lines.length };
        saveLegacy(journal);
        try {
          const result = verifiedRows(await api.apiMergeCart(lines));
          if (generation !== sessionGeneration.current) return;
          saved = result;
          setCart(saved);
          verifyAdded(cartLines, lines, saved);
          clearLegacy();
        } catch {
          if (generation !== sessionGeneration.current) return;
          blocked.current = true;
          reviewPending.current = true;
          setReview(journal);
          setCartOffline(true);
          setCartError(true);
        }
      };
      try {
        if (readLS(LEGACY_CART_KEY, null)) {
          if (navigator.locks) await navigator.locks.request("kb-cart-import", importLegacy);
          else await importLegacy();
        }
        if (generation !== sessionGeneration.current || blocked.current) return;
        // Include picks queued while the authenticated account was loading
        // (e.g. while waiting for a slow favorites or legacy-cart response).
        const latePicks = pendingActions(u.id).filter(a => a.kind === "cart");
        const picks = latePicks.flatMap(a => a.kind === "cart" ? [a.line, ...(a.extras ?? [])] : []);
        const ids = [...pending.filter(a => a.kind === "favorite"), ...latePicks].map(a => a.id);
        if (picks.length) await savePicks(u.id, saved, picks, ids);
        else clearPending(u.id, ids);
      } catch {
        if (generation === sessionGeneration.current) {
          blocked.current = true;
          setCartOffline(true);
          setCartError(true);
        }
      }
    }
  }, [savePicks]);

  // Only the current generation of either privileged feed may end this session.
  function denied(error: unknown) {
    if (!(error instanceof ApiErrorWithStatus) || ![401, 403].includes(error.status)) return false;
    endStaffSession();
    return true;
  }

  const orderFeed = useMemo(() => kitchenRead(kitchenStream("/api/orders", api.apiListOrders, feedError, kitchenReaderId), (rows) => {
    setOrders(rows);
    setKitchenOrderRead({ lastSuccess: Date.now(), failed: false });
  }, (error) => {
    if (denied(error)) return;
    setKitchenOrderRead((previous) => previous.failed ? previous : { ...previous, failed: true });
  }), []);
  const [reservationLoaded, setReservationLoaded] = useState<boolean | null>(null);
  const reservationFeed = useMemo(() => kitchenRead(kitchenStream("/api/reservations", api.apiListReservations, feedError, kitchenReaderId), (rows) => {
    setReservations(rows);
    setReservationLoaded(true);
  }, (error) => {
    if (!denied(error)) setReservationLoaded((previous) => previous ?? false);
  }), []);
  const refreshKitchen = useCallback(async () => {
    await Promise.all([orderFeed.refresh(), reservationFeed.refresh()]);
  }, [orderFeed, reservationFeed]);
  useEffect(() => () => {
    ++sessionGeneration.current;
    hydrating.current = false;
    orderFeed.invalidate();
    reservationFeed.invalidate();
    setReservationLoaded(null);
    setKitchenOrderRead({ lastSuccess: null, failed: false });
  }, [onAdmin, orderFeed, reservationFeed]);

  // Preserve the former immediate second attempt only for a failed initial read.
  // Each failure flag changes once. Later failures wait for the five-second poll.
  useEffect(() => {
    if (onAdmin && staffRole && reservationLoaded === false) void reservationFeed.refresh();
  }, [onAdmin, staffRole, reservationLoaded, reservationFeed]);
  useEffect(() => {
    if (onAdmin && staffRole && kitchenOrderRead.failed && kitchenOrderRead.lastSuccess === null) {
      void orderFeed.refresh();
    }
  }, [onAdmin, staffRole, kitchenOrderRead, orderFeed]);

  const clearStaffData = useCallback(() => {
    orderFeed.invalidate();
    reservationFeed.invalidate();
    setReservationLoaded(null);
    setKitchenOrderRead({ lastSuccess: null, failed: false });
    setOrders([]); setReservations([]); setUsers([]);
  }, [orderFeed, reservationFeed]);

  const endStaffSession = useCallback(() => {
    ++sessionGeneration.current;
    clearStaffData();
    setStaffRole(null);
    setAdminItems([]);
    setSettings(DEFAULT_SETTINGS);
    setSettingsReady(false);
  }, [clearStaffData]);

  useEffect(() => {
    if (!onAdmin || !staffSessionChannel) return;
    staffSessionChannel.addEventListener("message", endStaffSession);
    return () => staffSessionChannel?.removeEventListener("message", endStaffSession);
  }, [onAdmin, endStaffSession]);

  /* ── boot: hydrate everything from the backend ── */
  const refresh = useCallback(async () => {
    const generation = sessionGeneration.current;
    try {
      /* Public pages skip staff session + ticket lists — those burned Hobby CPU/CDN. */
      const [s, publicItems, cats, tr, session, staffSession] = await Promise.all([
        api.fetchSettings(onAdmin), api.fetchItems(), api.fetchCategories(), api.fetchTranslations().catch(() => ({})),
        api.apiSession(),
        onAdmin ? api.apiStaffSession() : Promise.resolve({ user: null, role: null as string | null }),
      ]);
      if (generation !== sessionGeneration.current) return;
      setSettings(s);
      setSettingsReady(true);
      const items = staffSession.role === "manager" || staffSession.role === "owner"
        ? await api.apiAdminItems(true).catch(() => publicItems)
        : publicItems;
      if (generation !== sessionGeneration.current) return;
      hydrateMenu(publicItems, cats);
      hydrateTranslations(tr);
      const sessionUser = (session.user ?? null) as User | null;
      if (sessionUser && !onAdmin) {
        await hydrateUser(sessionUser);
      } else {
        bindCustomer(null);
        sessionOwner.current = null;
        setReceipt(null);
        setCartError(false);
        setUser(null);
        setFavorites([]);
        setCart([]);
      }
      if (generation !== sessionGeneration.current) return;
      setStaffRole(staffSession.role);
      setAdminItems(items);
      if (staffSession.role) {
        // AdminShell owns both ticket feeds. Waiting here also blocks the first
        // paid-order alert when only the reservation endpoint is stalled.
        api.apiCustomers().then((cs) =>
          generation === sessionGeneration.current && setUsers(cs.map((c) => ({ ...c, marketing: !!c.marketing, addresses: [], createdAt: c.created_at, orderCount: c.orderCount, lifetimeSpend: c.lifetimeSpend } as unknown as User)))
        ).catch(() => {}); // kitchen role has no customer reads
      } else if (onAdmin) {
        // Never hydrate the staff dashboard with a customer's personal history.
        clearStaffData();
      } else if (session.user) {
        api.apiAccountOrders().then((rows) => { if (generation === sessionGeneration.current) setOrders(rows); }).catch(() => {});
      } else {
        setOrders([]);
      }
    } catch (e) {
      // offline first-paint fallback (bundled data) stays in place
      console.warn("backend unreachable, using bundled fallback", e);
    } finally {
      setAuthChecked(true);
    }
  }, [hydrateUser, onAdmin, clearStaffData]);
  useEffect(() => { void refresh(); }, [refresh]);

  useEffect(() => {
    if (onAdmin) return;
    const stop = listenCustomerChange(resetCustomer);
    const check = async () => {
      if (!user || document.hidden) return;
      const generation = sessionGeneration.current;
      try {
        const session = await api.apiSession();
        if (generation === sessionGeneration.current && session.user?.id !== user.id) resetCustomer();
      } catch { /* The next authenticated request still checks the owner. */ }
    };
    const restored = (event: PageTransitionEvent) => { if (event.persisted) resetCustomer(); };
    window.addEventListener("pageshow", restored);
    document.addEventListener("visibilitychange", check);
    return () => {
      stop();
      window.removeEventListener("pageshow", restored);
      document.removeEventListener("visibilitychange", check);
    };
  }, [onAdmin, resetCustomer, user?.id]);

  /* Settings are edited from another tab (/admin). Re-read them when this tab
     becomes visible again — throttled, so tab-flipping stays cheap. */
  useEffect(() => {
    let last = 0;
    const sync = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      const now = Date.now();
      if (now - last < 180_000) return;
      last = now;
      const generation = sessionGeneration.current;
      api.fetchSettings(onAdmin).then((value) => {
        if (generation !== sessionGeneration.current) return;
        setSettings(value); setSettingsReady(true);
      }).catch(() => { /* keep the last good copy */ });
    };
    document.addEventListener("visibilitychange", sync);
    window.addEventListener("focus", sync);
    return () => {
      document.removeEventListener("visibilitychange", sync);
      window.removeEventListener("focus", sync);
    };
  }, [onAdmin]);

  /* ── auth: identity is maintained by HttpOnly cookies, never localStorage ── */
  const register: ShopCtx["register"] = async (d) => {
    try {
      const result = await api.apiRegister(d);
      if (result.devConfirmationToken) {
        /* Only the local backend can return this helper; production requires
           the SMTP confirmation link and never returns the token. */
        await api.apiConfirmEmail(result.devConfirmationToken);
        const u = await api.apiLogin(d.email, d.pass);
        notifyCustomerChange();
        await hydrateUser(u as User);
        return null;
      }
      void refresh();
      return result.needsConfirmation ? "auth.confirmationSent" : null;
    } catch (e) { return (e as Error).message; }
  };
  const login: ShopCtx["login"] = async (email, pass, remember = true) => {
    try {
      const generation = ++sessionGeneration.current;
      hydrating.current = false;
      const u = await api.apiLogin(email, pass, remember);
      if (generation !== sessionGeneration.current) return "auth.sessionInvalid";
      notifyCustomerChange();
      await hydrateUser(u as User);
      if (generation !== sessionGeneration.current) return "auth.sessionInvalid";
      api.apiAccountOrders().then((rows) => { if (generation === sessionGeneration.current) setOrders(rows); }).catch(() => {});
      return null;
    } catch (e) { return (e as Error).message; }
  };
  /* Remove private session UI immediately. Uncertain writes are retained in
     this tab only, hidden until the same owner authenticates and reviews. */
  const logout = async () => {
    resetCustomer();
    notifyCustomerChange();
    try { localStorage.removeItem(GUEST_FAVORITES_KEY); } catch { /* unavailable */ }
    try { await api.apiLogout(); } catch { setCartError(true); }
  };
  const updateUser: ShopCtx["updateUser"] = async (patch) => {
    const generation = sessionGeneration.current;
    const u = await api.apiUpdateAccount(patch);
    if (generation !== sessionGeneration.current) throw new Error("auth.sessionInvalid");
    setUser({ ...user, ...u } as User);
  };
  const changePassword: ShopCtx["changePassword"] = async (current, next) => {
    try { await api.apiChangePassword(current, next); return null; }
    catch (e) { return (e as Error).message; }
  };
  const isFavorite = useCallback((itemId: string) => favorites.includes(itemId), [favorites]);
  const toggleFavorite: ShopCtx["toggleFavorite"] = async (itemId) => {
    /* Guests never mutate favorites: stash the intent behind the login gate. */
    if (!user) {
      if (!queueAction({ kind: "favorite", itemId }, sessionOwner.current ?? undefined)) setCartError(true);
      setLoginGate(true);
      return;
    }
    const session = sessionGeneration.current;
    const previous = favorites;
    const adding = !previous.includes(itemId);
    const next = adding ? [...previous, itemId] : previous.filter((id) => id !== itemId);
    setFavorites(next);
    setUser({ ...user, favorites: next });
    try {
      const res = adding ? await api.apiAddFavorite(itemId) : await api.apiRemoveFavorite(itemId);
      if (session !== sessionGeneration.current) return;
      setFavorites(res.favorites);
      setUser((prev) => (prev ? { ...prev, favorites: res.favorites } : prev));
      toast(adding ? "Added to favorites" : "Removed from favorites");
    } catch (e) {
      if (session !== sessionGeneration.current) return;
      setFavorites(previous); setUser({ ...user, favorites: previous });
      toast((e as Error).message || "Could not update favorites", "err");
      throw e;
    }
  };
  const adminLogin: ShopCtx["adminLogin"] = async (u, p) => {
    try {
      const role = await api.apiAdminLogin(u, p);
      ++sessionGeneration.current;
      clearStaffData();
      setStaffRole(role);
      void refresh();
      return null;
    } catch (e) { return (e as Error).message; }
  };
  const adminLogout = async () => {
    const generation = sessionGeneration.current;
    try { await api.apiAdminLogout(); } catch {
      if (generation !== sessionGeneration.current) return;
      toast("Sign out failed. Please try again.", "err");
      return;
    }
    // The header signal may have already closed this session before a new login.
    if (generation === sessionGeneration.current) endStaffSession();
  };

  /* ── cart (server is the single source of truth for logged-in users;
        totals always re-priced by the server at checkout) ── */
  /* Re-sync from the server whenever a mutation failed or raced. */
  const syncCart = useCallback(() => {
    if (!user || writing.current || hydrating.current) return;
    setCartError(false);
    void hydrateUser(user);
  }, [user, hydrateUser]);
  const acceptSaved = () => {
    if (!review || cartOffline || !user || review.owner !== user.id) return;
    try {
      // A reload between recording the journal and consuming guest actions
      // must not make those same additions eligible for automatic replay.
      clearPending(user.id, review.pendingIds ?? []);
      if (review.legacy) clearLegacy();
      clearReview(user.id);
    } catch {
      setCartError(true);
      return;
    }
    reviewPending.current = false;
    blocked.current = false;
    setReview(null);
    setCartError(false);
    if (pendingActions(user.id).length) void hydrateUser(user);
  };
  const addLine: ShopCtx["addLine"] = (line, ...extras) => {
    if (!user) {
      if (!queueAction({ kind: "cart", line, extras }, sessionOwner.current ?? undefined)) { setCartError(true); return; }
      setLoginGate(true);
      return;
    }
    if (blocked.current || (hydrating.current && !writing.current)) {
      setCartError(true);
      setCartOpen(true);
      return;
    }
    void savePicks(user.id, cart, [line, ...extras]);
  };
  const setQty = (key: string, qty: number) => {
    if (!user) return;
    if (blocked.current || hydrating.current) return;
    if (qty <= 0) { removeLine(key); return; }
    const nextQty = Math.min(99, qty);
    setCart((p) => p.map((x) => (x.key === key ? { ...x, qty: nextQty } : x)));
    void writeCart(cart, async () => {
      const rows = verifiedRows(await api.apiSetCartQty(key, nextQty));
      if (rows.find(row => row.key === key)?.qty !== nextQty) throw new Error("cart.unconfirmed");
      return rows;
    });
  };
  /* Keep the "some items changed" banner relevant: a new set of broken rows
     always re-opens it, and it closes itself when the cart is clean again. */
  const invalidSignature = Object.keys(serverPricing?.lineErrors ?? {}).sort().join("|");
  useEffect(() => { setCartIssuesDismissed(false); }, [invalidSignature]);
  const dismissCartIssues = useCallback(() => setCartIssuesDismissed(true), []);

  const removeLine = (key: string) => {
    if (!user || blocked.current || hydrating.current) return;
    setCart((p) => p.filter((x) => x.key !== key));
    void writeCart(cart, async before => {
      const rows = verifiedRows(await api.apiRemoveCartLine(key));
      if (rows.some(row => row.key === key) || (!rows.length && before.length > 1))
        throw new Error("cart.unconfirmed");
      return rows;
    });
  };
  const clearCart = () => {
    if (blocked.current || hydrating.current) return;
    setCart([]);
    if (!user) return;
    void writeCart(cart, () => api.apiClearCart());
  };
  const cartCount = cart.reduce((a, l) => a + l.qty, 0);
  const cartSubtotal = cart.reduce((a, l) => a + l.qty * l.unitPrice, 0);

  const invalidatePricing = useCallback(() => { ++priceGen.current; setQuoted(null); }, []);

  const priceCart = useCallback<ShopCtx["priceCart"]>(async (type, code, address, lang = "en", reward = false) => {
    setPriceFailed(false);
    quoteInputs.current = { type, code: code ?? "", address: address ?? "", lang: lang ?? "en", reward };
    const snapshot = cart;
    const sig = quoteIdentity(snapshot, type, code, address, lang, reward);
    const gen = ++priceGen.current;
    setQuoted(null);
    if (!snapshot.length) { setQuoted(null); return; }
    try {
      /* The quote is lenient: it always answers 200 and reports unsellable
         rows per line instead of failing the whole cart. Only publish a result for the current request; checkout independently reprices. */
      const p = await api.apiPriceCart(snapshot, type, lang, code, address, reward);
      if (!!p.rewardApplied !== reward || ![p.total, p.subtotal, p.deliveryFee, p.vat, p.invalidCount].every(n => Number.isFinite(n) && n >= 0)
          || p.lines.length !== snapshot.length) throw new Error("payment.priceChanged");
      if (gen !== priceGen.current) return;
      const lineErrors: Record<string, string> = {};
      for (const line of snapshot) {
        const entry = quotedLine(line, p.lines);
        if (!entry || entry.qty !== line.qty || entry.error || entry.unitPrice === null || !Number.isFinite(entry.unitPrice))
          lineErrors[line.key] = entry?.error || "validation.invalidLine";
      }
      // During a rolling release the previous API supplies a numeric distance
      // without a status. Only accept its complete quote for a plain building.
      // Units still require the API that separates them from map lookups.
      const legacyBuilding = type === "delivery" && !("deliveryStatus" in p) && !("postcodeConflict" in p) &&
        typeof p.rewardApplied === "boolean" && Number.isFinite(p.weightKg) && p.weightKg >= 0 &&
        typeof p.deliveryDistanceKm === "number" && Number.isFinite(p.deliveryDistanceKm) && p.deliveryDistanceKm >= 0 &&
        /^[\p{L}][\p{L}.'’ -]* [1-9]\d{0,3}[a-zåäö]?,? +70\d{3}(?: +Kuopio)?(?:,? +(?:Finland|Suomi))?$/iu.test(address ?? "");
      setQuoted({
        total: p.total, subtotal: p.subtotal, deliveryFee: p.deliveryFee, vat: p.vat,
        postcodeConflict: p.postcodeConflict, deliveryStatus: legacyBuilding ? "estimated" : p.deliveryStatus,
        deliveryDistanceKm: p.deliveryDistanceKm, weightKg: p.weightKg, discount: p.discount,
        lineDiscounts: p.lineDiscounts ?? {}, invalidCount: Math.max(p.invalidCount, Object.keys(lineErrors).length), lineErrors,
        cartSig: sig, requestKey: sig,
      });
      setCart((prev) => {
        if (gen !== priceGen.current) return prev;
        let changed = false;
        const next = prev.map((line) => {
          const priced = quotedLine(line, p.lines);
          if (priced && priced.unitPrice !== null && priced.unitPrice !== line.unitPrice) {
            changed = true;
            return { ...line, unitPrice: priced.unitPrice };
          }
          return line;
        });
        return changed ? next : prev;
      });
    } catch (e) {
      if (gen !== priceGen.current) return;
      setPriceFailed(true);
    }
  }, [cart]);

  /* ── menu admin (backend CRUD) ── */
  const patchItem: ShopCtx["patchItem"] = async (id, patch) => {
    try {
      if (patch.soldOut !== undefined) {
        const next = { ...settings, offItems: { ...settings.offItems, [id]: { off: patch.soldOut } } };
        setSettings(await api.apiSaveSettings(settings, next)); return true;
      }
      const m = allItems.find((x) => x.id === id);
      if (!m) return false;
      const upd: MenuItem = {
        ...m,
        name: patch.name ?? m.name,
        prices: patch.prices ? m.prices.map((p, i) => ({ ...p, value: patch.prices![i] ?? p.value })) : m.prices,
      };
      await api.apiPutItem(upd); await refresh();
      return true;
    } catch (e) {
      toast(e instanceof Error && e.message ? `Item could not be saved — ${e.message}` : "Item could not be saved", "err");
      return false;
    }
  };

  const saveMenuItem: ShopCtx["saveMenuItem"] = async (item) => {
    try {
      await api.apiPutItem(item);
      await refresh();
      return true;
    } catch (e) {
      toast(e instanceof Error && e.message ? `Item could not be saved — ${e.message}` : "Item could not be saved", "err");
      return false;
    }
  };

  const archiveMenuItem: ShopCtx["archiveMenuItem"] = async (id, archived) => {
    try {
      await api.apiArchiveItem(id, archived);
      await refresh();
      return true;
    } catch {
      toast(archived ? "Item could not be archived" : "Item could not be restored", "err");
      return false;
    }
  };

  const orderListOf = (cat: string) => allItems.filter((m) => m.cat === cat).map((m) => m.id);
  const moveItem: ShopCtx["moveItem"] = async (cat, id, dir) => {
    try {
      const list = orderListOf(cat);
      const from = list.indexOf(id); const to = from + dir;
      if (from < 0 || to < 0 || to >= list.length) return false;
      [list[from], list[to]] = [list[to], list[from]];
      await api.apiReorderItems(cat, list); await refresh();
      return true;
    } catch {
      toast("Item order could not be saved", "err");
      return false;
    }
  };
  const moveItemTo: ShopCtx["moveItemTo"] = async (cat, dragId, overId) => {
    try {
      const list = orderListOf(cat);
      const from = list.indexOf(dragId); const to = list.indexOf(overId);
      if (from < 0 || to < 0 || from === to) return false;
      list.splice(from, 1); list.splice(to, 0, dragId);
      await api.apiReorderItems(cat, list); await refresh();
      return true;
    } catch {
      toast("Item order could not be saved", "err");
      return false;
    }
  };
  const addItem: ShopCtx["addItem"] = async (input) => {
    try {
      const item: MenuItem = { ...input, id: "custom-" + uid().slice(0, 6) };
      await api.apiPostItem(item);
      if (item.imageUrl) {
        const image = { src: item.imageUrl, altEn: item.name, altFi: item.nameFi ?? item.name };
        const saved = await saveSettings({ ...settings, itemImages: { ...settings.itemImages, [item.id]: image } });
        if (!saved) return false;
      }
      await refresh();
      return true;
    } catch {
      toast("Item could not be added", "err");
      return false;
    }
  };
  const removeAdded: ShopCtx["removeAdded"] = async (id) => {
    try {
      await api.apiDeleteItem(id); await refresh();
      return true;
    } catch {
      toast("Item could not be deleted", "err");
      return false;
    }
  };
  const addCat: ShopCtx["addCat"] = async (title, en) => {
    try {
      await api.apiPostCategory(title, en || title); await refresh();
      return true;
    } catch {
      toast("Category could not be added", "err");
      return false;
    }
  };
  const updateCat: ShopCtx["updateCat"] = async (id, title, en) => {
    try { await api.apiPutCategory(id, { title, en }); await refresh(); return true; }
    catch { toast("Category could not be saved", "err"); return false; }
  };
  const deleteCat: ShopCtx["deleteCat"] = async (id) => {
    try { await api.apiDeleteCategory(id); await refresh(); return true; }
    catch { toast("Category could not be deleted. It may still contain archived or active items.", "err"); return false; }
  };

  const setItemText: ShopCtx["setItemText"] = async (lang, id, text) => {
    try {
      const m = allItems.find((x) => x.id === id);
      if (!m) return false;
      const upd: MenuItem = {
        ...m,
        ...(lang === "fi" ? { nameFi: text.name ?? m.nameFi, descFi: text.desc ?? m.descFi }
          : { name: text.name ?? m.name, desc: text.desc ?? m.desc }),
      };
      await api.apiPutItem(upd); await refresh();
      return true;
    } catch {
      toast("Item text could not be saved", "err");
      return false;
    }
  };

  const categories = (): Category[] => {
    const withNames = allCats.map((c) => {
      const meta = settings.catMeta[c.id];
      return { ...c, title: meta?.nameFi || c.title, en: meta?.nameEn ?? c.en };
    });
    const order = settings.catOrder?.length ? settings.catOrder : null;
    if (!order) return withNames;
    return [...withNames].sort((a, b) => {
      const ia = order.indexOf(a.id), ib = order.indexOf(b.id);
      if (ia < 0 && ib < 0) return 0;
      if (ia < 0) return 1;
      if (ib < 0) return -1;
      return ia - ib;
    });
  };

  const effectiveMenu: ShopCtx["effectiveMenu"] = (items, lang = "en") =>
    items.map((m) => ({
      ...m,
      name: lang === "fi" ? trName(lang, m) : m.name,
      desc: lang === "fi" ? trDesc(lang, m) : m.desc,
    }));

  const saveSettings: ShopCtx["saveSettings"] = async (s) => {
    // Optimistic local update keeps switches, drafts, and specials responsive while
    // the backend persists the same complete settings snapshot.
    setSettings(s);
    try {
      const next = await api.apiSaveSettings(settings, s);
      setSettings(next);
      await refresh();
      return true;
    } catch (error) {
      await refresh();
      /* The API code tells the manager (and support) which step refused the
         write: a database constraint, an invalid value, a stale session or a
         timeout. A bare "could not be saved" hides all four. */
      const code = error instanceof Error ? error.message : "unknown";
      const reason =
        code === "net.timeout" ? "request timed out — please try again"
        : code === "net.offline" ? "network unavailable — check the connection"
        : code === "settings.concurrentUpdate" ? "settings changed while saving; review the refreshed values and try again"
        : code === "settings.persistFailed" ? "database write failed"
        : code === "settings.loadFailed" ? "database read failed"
        : code.startsWith("settings.persist.") ? `database rejected ${code.slice("settings.persist.".length)}`
        : code === "validation.failed" || code === "validation.invalid" ? "check the values"
        : code === "request.tooLarge" ? "payload too large"
        : code.startsWith("auth.") ? "session expired — sign in again"
        : code;
      toast(`Settings could not be saved — ${reason}`, "err");
      return false;
    }
  };
  const logAudit: ShopCtx["logAudit"] = () => { /* backend audit trail now; client no-op */ };

  /* ── orders ─ */
  const checkoutSession = sessionGeneration.current;
  const checkoutQuote = priceGen.current;
  const startCheckout: ShopCtx["startCheckout"] = async (o) => {
    const stillValid = () => checkoutSession === sessionGeneration.current && checkoutQuote === priceGen.current &&
      !hydrating.current && !writing.current && !blocked.current;
    if (!stillValid() || !user || user.id !== o.userId || !serverPricing ||
        (o.type === "delivery" && serverPricing.deliveryStatus !== "verified" && serverPricing.deliveryStatus !== "estimated") ||
        serverPricing.total !== o.total || serverPricing.invalidCount ||
        serverPricing.requestKey !== quoteIdentity(o.lines, o.type, o.code, o.address, o.lang, o.redeemStreak))
      throw new Error("payment.priceChanged");
    return api.apiCreateCheckoutSession({
      type: o.type, customer: o.customer, address: o.address, note: o.note,
      lines: o.lines, total: o.total, scheduled: o.scheduled, lang: o.lang, code: o.code, redeemStreak: o.redeemStreak,
    }, stillValid);
  };
  const placeOrder: ShopCtx["placeOrder"] = async (o) => {
    const created = await api.apiCreateOrder({
      type: o.type, customer: o.customer, address: o.address, note: o.note,
      lines: o.lines, total: o.total, scheduled: o.scheduled,
    });
    setOrders((p) => [created, ...p.filter((x) => x.id !== created.id)]);
    return created;
  };
  const setOrderStatus: ShopCtx["setOrderStatus"] = async (id, s) => {
    try {
      const upd = await api.apiPatchOrderStatus(id, s);
      orderFeed.invalidate();
      const nextStatus = upd.statusOverride ?? upd.status ?? s;
      setOrders((p) => p.map((x) => (x.id === id ? { ...x, ...upd, statusOverride: nextStatus, status: nextStatus } : x)));
      return true;
    } catch (error) {
      const code = error instanceof Error ? error.message : "";
      toast(code === "order.statusChanged" ? "Another kitchen action changed this order. Refresh its status." : code === "payment.notPaid" ? "Payment is not confirmed yet — wait for Stripe, then accept" : "Order status could not be updated", "err");
      return false;
    }
  };
  const setOrderReadyTime: ShopCtx["setOrderReadyTime"] = async (id, minutes) => {
    try {
      const updated = await api.apiPatchOrderReadyTime(id, minutes);
      orderFeed.invalidate();
      setOrders((current) => current.map((order) => order.id === id ? { ...order, ...updated } : order));
      return updated;
    } catch (error) {
      const code = error instanceof Error ? error.message : "";
      if (code !== "payment.notPaid") toast("Order ready-time estimate could not be saved", "err");
      return null;
    }
  };
  const refundOrder: ShopCtx["refundOrder"] = async (id) => {
    try {
      const upd = await api.apiRefundOrder(id);
      orderFeed.invalidate();
      setOrders((p) => p.map((x) => (x.id === id ? { ...x, ...upd } : x)));
      return true;
    } catch {
      toast("Refund could not be completed", "err");
      return false;
    }
  };
  /* Manual only: a new order stays "placed" until the kitchen accepts,
     declines or moves it forward explicitly. Nothing advances on a timer. */
  const orderStatus = (o: Order): OrderStatus => o.statusOverride ?? o.status ?? "placed";

  /* ── reservations ── */
  const addReservation: ShopCtx["addReservation"] = async (r) => {
    const created = await api.apiCreateReservation(r);
    setReservations((p) => [created, ...p]);
    return created;
  };
  const cancelReservation: ShopCtx["cancelReservation"] = async (id) => {
    try {
      await api.apiDeleteReservation(id);
      reservationFeed.invalidate();
      setReservations((p) => p.filter((x) => x.id !== id));
      return true;
    } catch {
      toast("Reservation could not be cancelled", "err");
      return false;
    }
  };
  const setReservationStatus: ShopCtx["setReservationStatus"] = async (id, s) => {
    try {
      const upd = await api.apiPatchReservation(id, s);
      reservationFeed.invalidate();
      setReservations((p) => p.map((x) => (x.id === id ? { ...x, ...upd } : x)));
      return true;
    } catch {
      toast("Reservation status could not be updated", "err");
      return false;
    }
  };

  const value: ShopCtx = {
    closure,
    settings, settingsReady, saveSettings, adminItems,
    overrides: { items: {}, order: {} },
    patchItem, saveMenuItem, archiveMenuItem, moveItem, moveItemTo, addItem, removeAdded, addCat, updateCat, deleteCat, setItemText,
    effectiveMenu, categories,
    user, authChecked, users, register, login, logout, updateUser, changePassword, favorites, isFavorite, toggleFavorite, adminLogin, adminLogout, staffRole,
    cartBusy, cartError, dismissReceipt, cartOffline, review, acceptSaved, priceFailed,
    receipt: receipt && receipt.owner === user?.id && !cartBusy ? receipt : null,
    cart, addLine, setQty, removeLine, clearCart, syncCart, loginGate,
    openLoginGate: () => setLoginGate(true),
    closeLoginGate: () => setLoginGate(false),
    cartOpen, setCartOpen, cartCount, cartSubtotal,
    pulse, priceCart, serverPricing, invalidatePricing, cartIssuesDismissed, dismissCartIssues,
    // Customer history can remain in memory on client-side navigation to /admin.
    orders: onAdmin && kitchenOrderRead.lastSuccess === null ? NO_TICKETS : orders,
    startCheckout, placeOrder, setOrderStatus, setOrderReadyTime, refundOrder, orderStatus,
    reservations, addReservation, cancelReservation, setReservationStatus,
    toasts, toast, logAudit, refresh, refreshKitchen, kitchenOrderRead,
  };
  return <Ctx.Provider value={value}><React.Fragment key={customerEpoch}>{children}</React.Fragment></Ctx.Provider>;
}

export function useTick(ms = 2000): number {
  const [t, setT] = useState(0);
  useEffect(() => {
    const i = setInterval(() => setT((x) => x + 1), ms);
    return () => clearInterval(i);
  }, [ms]);
  return t;
}
