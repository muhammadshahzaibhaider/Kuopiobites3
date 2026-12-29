import { db } from "./supabase";
import { CFG } from "./config";
import { orderStatus } from "./logic";
import type { Order, OrderStatus } from "./lib/types";
import { z } from "zod";

const kitchenStatuses = ["placed", "accepted", "preparing", "ready"];
const excludeDemo = "payment_ref.is.null,payment_ref.not.like.demo:*";
const orderHistoryFilters = z.object({
  mode: z.enum(["history", "refunds"]).default("history"),
  status: z.enum(["placed", "accepted", "preparing", "ready", "completed", "cancelled"]).optional(),
  type: z.enum(["pickup", "delivery"]).optional(),
  today: z.literal("1").optional(),
  search: z.string().trim().max(120).optional(),
  sort: z.enum(["id", "created_at", "contact_name", "total", "estimated_ready_at", "status"]).default("created_at"),
  direction: z.enum(["asc", "desc"]).default("desc"),
});
export const orderHistoryQuery = orderHistoryFilters.extend({
  page: z.coerce.number().int().min(1).max(1_000_000).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(12),
}).strict();
export const orderExportQuery = orderHistoryFilters.strict();

const helsinkiDate = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Helsinki" });
const helsinkiOffset = new Intl.DateTimeFormat("en", { timeZone: "Europe/Helsinki", timeZoneName: "longOffset" });

export function helsinkiOrderRange(days: number, now = Date.now()) {
  const date = helsinkiDate.format(now);
  function midnight(dayOffset: number) {
    const wallTime = new Date(`${date}T00:00:00Z`);
    wallTime.setUTCDate(wallTime.getUTCDate() + dayOffset);
    // Look up the offset at local midnight on each date. Helsinki's clock changes later in the morning.
    const offset = helsinkiOffset.formatToParts(wallTime).find(part => part.type === "timeZoneName")!.value.slice(3);
    return new Date(`${wallTime.toISOString().slice(0, 10)}T00:00:00${offset}`).toISOString();
  }
  return { date, start: midnight(1 - days), end: midnight(1) };
}

type OrderRow = {
  id: string;
  customer_id: string | null;
  type: Order["type"];
  status: OrderStatus;
  subtotal: number;
  delivery_fee: number;
  discount: number;
  discount_title: string | null;
  offer_id: string | null;
  vat: number;
  total: number;
  payment_status: "pending" | "paid" | "refunded";
  payment_ref: string | null;
  checkout_session_id?: string | null;
  checkout_redeems_reward?: boolean;
  contact_name: string;
  contact_phone: string | null;
  contact_email: string | null;
  address: string | null;
  note: string | null;
  scheduled_for: string | null;
  estimated_ready_at?: string | null;
  created_at: string;
  order_items: Array<{
    id: string;
    menu_item_id: string | null;
    item_name_snapshot: string;
    variant_label: string;
    selected_toppings: { included?: string[]; extras?: { label: string; count: number }[]; builder?: boolean } | null;
    options: string[];
    is_preorder: boolean;
    quantity: number;
    unit_price: number;
    note: string | null;
  }>;
};

function helsinkiDateTime(value: string): { date: string; time: string } {
  const parts = new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Europe/Helsinki",
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).format(new Date(value)).split(" ");
  return { date: parts[0], time: parts[1] };
}

export function toApiOrder(row: OrderRow): Order {
  const scheduled = row.scheduled_for ? helsinkiDateTime(row.scheduled_for) : undefined;
  const paymentRef = row.payment_ref ?? "";
  return {
    id: row.id,
    createdAt: Date.parse(row.created_at),
    type: row.type,
    customer: { name: row.contact_name, email: row.contact_email ?? "", phone: row.contact_phone ?? "" },
    address: row.address ?? undefined,
    note: row.note ?? undefined,
    lines: row.order_items.map((item) => ({
      key: item.id,
      itemId: item.menu_item_id ?? "",
      name: item.item_name_snapshot,
      variantLabel: item.variant_label,
      qty: item.quantity,
      unitPrice: Number(item.unit_price),
      options: item.options ?? [],
      note: item.note ?? undefined,
      preorder: item.is_preorder && scheduled ? scheduled : undefined,
      pizza: item.selected_toppings ? {
        sizeLabel: item.variant_label,
        included: item.selected_toppings.included ?? [],
        extras: item.selected_toppings.extras ?? [],
        builder: item.selected_toppings.builder,
      } : undefined,
    })),
    subtotal: Number(row.subtotal),
    deliveryFee: Number(row.delivery_fee),
    discount: row.discount_title || row.offer_id ? {
      title: row.discount_title ?? "",
      amount: Number(row.discount),
      offerId: row.offer_id ?? undefined,
      freeDelivery: row.type === "delivery" && Number(row.delivery_fee) === 0 && Boolean(row.offer_id),
    } : undefined,
    total: Number(row.total),
    vat: Number(row.vat),
    scheduled,
    statusOverride: row.status === "placed" ? undefined : row.status,
    paymentStatus: row.payment_status === "paid" && paymentRef.startsWith("demo:") ? "demo_paid" : row.payment_status,
    paymentId: paymentRef.startsWith("pi_") ? paymentRef : undefined,
    checkoutSessionId: row.checkout_session_id ?? (paymentRef.startsWith("cs_") ? paymentRef : undefined),
    refunded: row.payment_status === "refunded",
    loyaltyReward: Boolean(row.checkout_redeems_reward),
    estimatedReadyAt: row.estimated_ready_at ? Date.parse(row.estimated_ready_at) : undefined,
    userId: row.customer_id ?? "",
  } as Order;
}

export async function getOrder(id: string): Promise<Order | null> {
  const { data, error } = await db.from("orders").select("*, order_items(*)").eq("id", id).maybeSingle();
  if (error) throw new Error(error.message);
  return data ? toApiOrder(data as OrderRow) : null;
}

export async function listOrders(limit = 300, includeActive = false, timeRange?: { start: string; end: string }): Promise<Order[]> {
  let history = db.from("orders").select("*, order_items(*)");
  if (includeActive) {
    history = history.in("payment_status", ["paid", "refunded"]);
    if (!CFG.allowDemoPayments) history = history.or(excludeDemo);
  }
  if (timeRange) history = history.in("payment_status", ["paid", "refunded"]).gte("created_at", timeRange.start).lt("created_at", timeRange.end);
  const { data, error } = await history.order("created_at", { ascending: false }).limit(limit);
  if (error) throw new Error(error.message);
  const rows = (data ?? []).map((row) => toApiOrder(row as OrderRow));
  if (!includeActive) return rows;
  const merged = new Map(rows.map((row) => [row.id, row]));
  for (const order of await listActiveOrders()) merged.set(order.id, order);
  return [...merged.values()];
}

export async function listActiveOrders(): Promise<Order[]> {
  const orders: Order[] = [];
  let cursor: string | undefined;
  for (;;) {
    let query = db.from("orders").select("*, order_items(*)")
      .in("status", kitchenStatuses)
      .eq("payment_status", "paid")
      .order("id", { ascending: true }).limit(500);
    if (!CFG.allowDemoPayments) query = query.or(excludeDemo);
    if (cursor) query = query.gt("id", cursor);
    const { data, error } = await query;
    if (error) throw new Error(error.message);
    for (const row of data ?? []) orders.push(toApiOrder(row as OrderRow));
    if (!data || data.length < 500) return orders;
    cursor = data[data.length - 1].id;
  }
}

let kitchenSnapshot: { revision: string; orders: Order[]; expiresAt: number } | undefined;
let kitchenSnapshotRetryAt = 0;

export async function listKitchenOrders(): Promise<Order[]> {
  if (CFG.allowDemoPayments) return listActiveOrders();
  if (Date.now() < kitchenSnapshotRetryAt) return listActiveOrders();

  const previous = kitchenSnapshot;
  const revision = previous && previous.expiresAt > Date.now() ? previous.revision : null;
  const { data, error } = await db.rpc("read_kitchen_order_snapshot", { p_revision: revision });
  if (error?.code === "PGRST202" || error?.code === "42883") {
    // An older database or a PostgREST schema reload can briefly lack the RPC.
    kitchenSnapshotRetryAt = Date.now() + 60_000;
    return listActiveOrders();
  }
  if (error) throw new Error(error.message);

  const snapshot = data as { revision: string; orders: OrderRow[] | null } | null;
  if (snapshot?.orders === null && previous?.revision === snapshot.revision) return previous.orders;
  if (!snapshot || typeof snapshot.revision !== "string" || !Array.isArray(snapshot.orders)) {
    throw new Error("kitchen.snapshotUnavailable");
  }
  const orders = snapshot.orders.map(toApiOrder);
  kitchenSnapshot = { revision: snapshot.revision, orders, expiresAt: Date.now() + 300_000 };
  return orders;
}

function historyQuery<Columns extends string>(filters: z.infer<typeof orderExportQuery>, columns: Columns, count?: "exact") {
  let query = db.from("orders").select(columns, { count });
  if (!CFG.allowDemoPayments) query = query.or(excludeDemo);
  query = filters.mode === "refunds" ? query.eq("payment_status", "refunded") : query.in("payment_status", ["paid", "refunded"]);
  if (filters.status) query = query.eq("status", filters.status);
  if (filters.type) query = query.eq("type", filters.type);
  if (filters.today) {
    const { start, end } = helsinkiOrderRange(1);
    query = query.gte("created_at", start).lt("created_at", end);
  }
  if (filters.search) {
    // Treat the search as a literal substring, even if it contains PostgREST or regex syntax.
    const quoted = JSON.stringify(filters.search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    query = query.or(`id.imatch.${quoted},contact_name.imatch.${quoted}`);
  }
  query = query.order(filters.sort, { ascending: filters.direction === "asc" });
  if (filters.sort !== "id") query = query.order("id", { ascending: filters.direction === "asc" });
  return query;
}

export async function listOrderHistory(filters: z.infer<typeof orderHistoryQuery>) {
  const offset = (filters.page - 1) * filters.limit;
  const { data, count, error } = await historyQuery(filters, "*, order_items(*)", "exact").range(offset, offset + filters.limit - 1);
  if (error && error.code !== "PGRST103") throw new Error(error.message);
  return { orders: (data ?? []).map(row => toApiOrder(row as OrderRow)), total: count ?? 0 };
}

export async function listOrderExport(filters: z.infer<typeof orderExportQuery>) {
  const { data, error } = await historyQuery(filters, "id, created_at, contact_name, type, total, status").limit(300);
  if (error) throw new Error(error.message);
  return (data ?? []).map(row => ({ id: row.id, createdAt: Date.parse(row.created_at), name: row.contact_name, type: row.type, total: Number(row.total), status: row.status }));
}

export async function readTodayOrderTotals(range: ReturnType<typeof helsinkiOrderRange>) {
  let cursor: string | undefined;
  let ordersToday = 0;
  let revenueToday = 0;
  for (;;) {
    let query = db.from("orders").select("id,total,payment_status")
      .in("payment_status", ["paid", "refunded"]).or(excludeDemo)
      .gte("created_at", range.start).lt("created_at", range.end).order("id").limit(500);
    if (cursor) query = query.gt("id", cursor);
    const { data, error } = await query;
    if (error) throw new Error(error.message);
    for (const row of data ?? []) {
      ordersToday++;
      if (row.payment_status === "paid") revenueToday += Number(row.total);
    }
    if (!data || data.length < 500) return { ordersToday, revenueToday: Math.round(revenueToday * 100) / 100 };
    cursor = data[data.length - 1].id;
  }
}

export async function listCustomerOrders(customerId: string, limit = 50): Promise<Order[]> {
  const { data, error } = await db.from("orders").select("*, order_items(*)").eq("customer_id", customerId).order("created_at", { ascending: false }).limit(limit);
  if (error) throw new Error(error.message);
  return (data ?? []).map((row) => toApiOrder(row as OrderRow));
}
