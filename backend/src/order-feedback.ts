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

export async function readFeedback(page: number) {
  const { data, error } = await db.rpc("read_order_feedback", { p_page: page });
  if (error) throw error;
  return data;
}
