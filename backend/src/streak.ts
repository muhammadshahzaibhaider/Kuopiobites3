export const STREAK_TARGET = 7;
/** Online paid orders below this total (€) do not fill a streak stamp. */
export const STREAK_MIN_TOTAL = 10;

export function qualifiesForStreakStamp(total: number, minimum = STREAK_MIN_TOTAL): boolean {
  return Number.isFinite(total) && total >= minimum;
}

export type OrderStreakCfg = {
  enabled: boolean;
  target: number;
  minimumPaid: number;
  rewardLimit: number;
  rewardItemId: string;
  rewardNameEn: string;
  rewardNameFi: string;
};

export type StreakState = {
  count: number;
  rewardReady: boolean;
  lastOrderId?: string;
  pendingRedeemOrderId?: string;
  carriedCount?: number;
  extraRewards?: number;
  returnedReward?: boolean;
  deferredReversals?: number;
};

export const DEFAULT_ORDER_STREAK: OrderStreakCfg = {
  enabled: true,
  target: STREAK_TARGET,
  minimumPaid: 10,
  rewardLimit: 20,
  rewardItemId: "",
  rewardNameEn: "Free pizza",
  rewardNameFi: "Ilmainen pizza",
};

export const EMPTY_STREAK: StreakState = { count: 0, rewardReady: false };

export function normalizeStreakCfg(raw: unknown): OrderStreakCfg {
  const value = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
  const target = Number(value.target);
  const minimumPaid = Number(value.minimumPaid);
  const rewardLimit = Number(value.rewardLimit);
  return {
    enabled: value.enabled !== false,
    target: Number.isFinite(target) ? Math.min(20, Math.max(2, Math.round(target))) : STREAK_TARGET,
    minimumPaid: value.minimumPaid != null && Number.isFinite(minimumPaid) ? Math.round(Math.min(1000, Math.max(0, minimumPaid)) * 100) / 100 : 10,
    rewardLimit: value.rewardLimit != null && Number.isFinite(rewardLimit) ? Math.round(Math.min(1000, Math.max(0, rewardLimit)) * 100) / 100 : 20,
    rewardItemId: typeof value.rewardItemId === "string" ? value.rewardItemId.slice(0, 60) : "",
    rewardNameEn: typeof value.rewardNameEn === "string" ? value.rewardNameEn.slice(0, 80) : DEFAULT_ORDER_STREAK.rewardNameEn,
    rewardNameFi: typeof value.rewardNameFi === "string" ? value.rewardNameFi.slice(0, 80) : DEFAULT_ORDER_STREAK.rewardNameFi,
  };
}

export function normalizeStreakState(raw: unknown): StreakState {
  if (!raw || typeof raw !== "object") return { ...EMPTY_STREAK };
  const value = raw as Record<string, unknown>;
  const count = Math.max(0, Math.min(20, Math.round(Number(value.count) || 0)));
  return {
    count,
    rewardReady: typeof value.rewardReady === "boolean" ? value.rewardReady : count >= STREAK_TARGET,
    lastOrderId: typeof value.lastOrderId === "string" ? value.lastOrderId : undefined,
    pendingRedeemOrderId: typeof value.pendingRedeemOrderId === "string" ? value.pendingRedeemOrderId : undefined,
    carriedCount: Number.isInteger(value.carriedCount) && Number(value.carriedCount) >= 0 ? Number(value.carriedCount) : undefined,
    extraRewards: Number.isInteger(value.extraRewards) && Number(value.extraRewards) >= 0 ? Number(value.extraRewards) : undefined,
    returnedReward: value.returnedReward === true ? true : undefined,
    deferredReversals: Number.isInteger(value.deferredReversals) && Number(value.deferredReversals) >= 0 ? Number(value.deferredReversals) : undefined,
  };
}

/** Paid order: skip duplicates; a redeeming order starts the next cycle at 1. */
export function applyPaidOrder(state: StreakState, orderId: string, target: number, qualifies = true): StreakState {
  if (state.lastOrderId === orderId) return state;
  if (state.pendingRedeemOrderId === orderId) {
    const count = Math.min(target, (state.carriedCount ?? 0) + (qualifies ? 1 : 0));
    if ((state.extraRewards ?? 0) > 0) {
      return { count: target, rewardReady: true, carriedCount: count, extraRewards: state.extraRewards! - 1, returnedReward: true, lastOrderId: orderId };
    }
    return { count, rewardReady: count >= target, lastOrderId: orderId };
  }
  if (state.rewardReady) return { ...state, lastOrderId: orderId };
  const count = Math.min(target, state.count + 1);
  return { count, rewardReady: count >= target, lastOrderId: orderId };
}

export function markPendingRedeem(state: StreakState, orderId: string): StreakState {
  if (!state.rewardReady) return state;
  if (state.pendingRedeemOrderId && state.pendingRedeemOrderId !== orderId) {
    throw new Error("streak.reserved");
  }
  return { ...state, pendingRedeemOrderId: orderId };
}

export function clearPendingRedeem(state: StreakState, orderId: string): StreakState {
  if (state.pendingRedeemOrderId !== orderId) return state;
  const next = { ...state };
  delete next.pendingRedeemOrderId;
  return next;
}

export type WalkInClaim = {
  id: string;
  userId: string;
  name: string;
  email: string;
  note: string;
  createdAt: number;
  decidedAt?: number;
  status: "pending" | "approved" | "rejected";
};

export function normalizeWalkInClaims(raw: unknown): WalkInClaim[] {
  if (!Array.isArray(raw)) return [];
  const out: WalkInClaim[] = [];
  for (const row of raw) {
    if (!row || typeof row !== "object") continue;
    const value = row as Record<string, unknown>;
    const id = typeof value.id === "string" ? value.id.slice(0, 40) : "";
    const userId = typeof value.userId === "string" ? value.userId.slice(0, 80) : "";
    if (!id || !userId) continue;
    const status = value.status === "approved" || value.status === "rejected" ? value.status : "pending";
    out.push({
      id,
      userId,
      name: typeof value.name === "string" ? value.name.slice(0, 80) : "",
      email: typeof value.email === "string" ? value.email.slice(0, 160) : "",
      note: typeof value.note === "string" ? value.note.slice(0, 400) : "",
      createdAt: Number(value.createdAt) || 0,
      ...(status !== "pending" && typeof value.decidedAt === "number" && Number.isFinite(value.decidedAt) && value.decidedAt > 0
        ? { decidedAt: value.decidedAt } : {}),
      status,
    });
  }
  return out;
}

export function pendingWalkInClaim(claims: WalkInClaim[], userId: string): WalkInClaim | undefined {
  return claims.find((claim) => claim.userId === userId && claim.status === "pending");
}

export function streakFreeAmount(lines: Array<{ itemId: string; unitPrice: number; qty: number }>, rewardItemId: string): number {
  if (!rewardItemId) return 0;
  const line = lines.find((row) => row.itemId === rewardItemId && row.qty > 0);
  if (!line) return 0;
  return Math.round(line.unitPrice * 100) / 100;
}
