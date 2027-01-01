type Claim = { id: string; createdAt: number; decidedAt?: number; status: "pending" | "approved" | "rejected" };

function activityTime(claim: Claim): number {
  if (claim.status !== "pending" && Number.isFinite(claim.decidedAt) && claim.decidedAt! > 0)
    return claim.decidedAt!;
  // Legacy claims have no recorded approval timestamp; don't invent one.
  return Number.isFinite(claim.createdAt) ? claim.createdAt : 0;
}

/** Sort the complete history before pagination, by actual latest activity. */
export function sortWalkInClaims<T extends Claim>(claims: readonly T[]): T[] {
  return [...claims].sort((a, b) =>
    activityTime(b) - activityTime(a) || b.createdAt - a.createdAt || a.id.localeCompare(b.id));
}
