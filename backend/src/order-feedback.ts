import { z } from "zod";
import { db } from "./supabase";

export const feedbackSchema = z.object({
  rating: z.number().int().min(1).max(5),
  comment: z.string().trim().refine(
    (value) => Array.from(value).length <= 500 && !value.includes("\0"),
  ).optional(),
}).strict();

export const feedbackPromptSchema = z.object({ session: z.uuid(), trackingOrder: z.string().min(1).max(100).optional() }).strict();
export const feedbackPageSchema = z.object({
  page: z.coerce.number().int().min(0).max(1_000_000).default(0),
}).strict();

export async function eligibleFeedback(customerId: string) {
  const { data, error } = await db.rpc("list_eligible_order_feedback", { p_customer_id: customerId });
  if (error) throw error;
  return (data ?? []).map((row: { order_id: string }) => row.order_id);
}

export async function claimFeedbackPrompt(customerId: string, session: string, trackingOrder?: string) {
  const { data, error } = await db.rpc("claim_order_feedback_prompt", {
    p_customer_id: customerId, p_session: session, p_tracking_order: trackingOrder ?? null,
  });
  if (error) throw error;
  return data as string | null;
}

export async function submitFeedback(customerId: string, orderId: string, input: z.infer<typeof feedbackSchema>) {
  const { data, error } = await db.rpc("submit_order_feedback", {
    p_customer_id: customerId, p_order_id: orderId, p_rating: input.rating, p_comment: input.comment || null,
  });
  if (error) throw error;
  return data as "saved" | "submitted" | "ineligible";
}

const feedbackOrder = z.object({
  order_id: z.string(),
  customer_id: z.uuid(),
  order: z.object({
    id: z.string(),
    customer_id: z.uuid(),
    contact_name: z.string().trim().nullable(),
    contact_email: z.string().trim().nullable(),
    items: z.array(z.object({
      name: z.string().trim().min(1),
      quantity: z.number().int().positive(),
      variant: z.string().trim().nullable(),
    })),
  }),
});

export async function readFeedback(page: number) {
  const { data, error } = await db.rpc("read_order_feedback", { p_page: page });
  if (error) throw error;
  const rows: { order_id: string }[] = data.rows;
  if (!rows.length) return data;

  try {
    // The paginated RPC omits customer IDs. Read both sides together, including for older feedback.
    const details = await db.from("order_feedback")
      .select("order_id,customer_id,order:orders(id,customer_id,contact_name,contact_email,items:order_items(name:item_name_snapshot,quantity,variant:variant_label))")
      .in("order_id", rows.map(row => row.order_id))
      .abortSignal(AbortSignal.timeout(2500))
      .retry(false);
    if (details.error || !details.data) return data;

    const orders = new Map<string, z.infer<typeof feedbackOrder>["order"]>();
    for (const record of details.data) {
      const parsed = feedbackOrder.safeParse(record);
      if (!parsed.success) continue;
      const { order_id, customer_id, order } = parsed.data;
      if (order_id === order.id && customer_id === order.customer_id && order.contact_name !== "Deleted customer") {
        orders.set(order_id, order);
      }
    }
    return { ...data, rows: rows.map(row => {
      const order = orders.get(row.order_id);
      if (!order) return row;
      return { ...row, order: {
        name: order.contact_name || null, email: order.contact_email || null, items: order.items,
      } };
    }) };
  } catch {
    // Keep the original inbox available without logging private response or error data.
    return data;
  }
}
