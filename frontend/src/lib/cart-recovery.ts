import type { CartLine } from "./types";
import { sanitizeCartLine, sanitizeCartLines } from "./cart-lines";
import { selectionOf } from "./cart-identity";

type Pick = Omit<CartLine, "key">;
type Pending = { kind: "cart"; line: Pick; extras?: Pick[] } | { kind: "favorite"; itemId: string };
type PendingEntry = Pending & { id: string; owner?: string };
export type Review = { owner: string; lines: CartLine[]; attempted: number; legacy?: boolean; pendingIds?: string[] };
const pendingKey = "kb_pending_action";
const reviewKey = "kb.cart.review";
const legacyKey = "kb_cart";

function read(key: string): unknown {
  try { return JSON.parse(sessionStorage.getItem(key) || "null"); } catch { return null; }
}
function readPending(): PendingEntry[] {
  const raw = read(pendingKey);
  const result: PendingEntry[] = [];
  for (const action of Array.isArray(raw) ? raw : [raw]) {
    if (!action || typeof action !== "object") continue;
    const identity = {
      id: typeof action?.id === "string" && action.id ? action.id : crypto.randomUUID(),
      ...(typeof action?.owner === "string" && action.owner ? { owner: action.owner } : {}),
    };
    if (action?.kind === "favorite" && typeof action.itemId === "string")
      result.push({ ...identity, kind: "favorite", itemId: action.itemId });
    if (action?.kind === "cart") {
      const lines = [action.line, ...(Array.isArray(action.extras) ? action.extras : [])].map(sanitizeCartLine);
      if (lines.every((l): l is CartLine => !!l))
        result.push({ ...identity, kind: "cart", line: lines[0], extras: lines.slice(1) });
    }
  }
  return result;
}
function writeEntries<T>(key: string, entries: T[]) {
  if (entries.length) sessionStorage.setItem(key, JSON.stringify(entries));
  else sessionStorage.removeItem(key);
}
// Claim anonymous selections before any network reads: if hydration is
// interrupted they may only be replayed for this verified customer.
export function claimPending(owner: string): PendingEntry[] {
  const entries = readPending();
  if (entries.length) {
    for (const entry of entries) if (!entry.owner) entry.owner = owner;
    writeEntries(pendingKey, entries);
  }
  return entries.filter(entry => entry.owner === owner);
}
export function pendingActions(owner: string): PendingEntry[] {
  return readPending().filter(entry => entry.owner === owner);
}
export function queueAction(action: Pending, owner?: string) {
  try {
    writeEntries(pendingKey, [...readPending(), { ...action, id: crypto.randomUUID(), owner }]);
    return true;
  } catch { return false; }
}
export function clearPending(owner: string, ids: string[]) {
  if (!ids.length) return;
  const entries = readPending();
  writeEntries(pendingKey, entries.filter(entry => entry.owner !== owner || !ids.includes(entry.id)));
}
function readReviews(): Review[] {
  const raw = read(reviewKey);
  const entries = (Array.isArray(raw) ? raw : [raw]) as (Review | null)[];
  return entries.flatMap(v => {
    if (!v || typeof v.owner !== "string" || !Array.isArray(v.lines) ||
        !Number.isInteger(v.attempted) || v.attempted < 0 || v.attempted > v.lines.length) return [];
    const lines = v.lines.map(sanitizeCartLine);
    if (!lines.every((line): line is CartLine => !!line)) return [];
    const pendingIds = Array.isArray(v.pendingIds) ? v.pendingIds.filter(id => typeof id === "string") : undefined;
    return [{ ...v, lines, pendingIds }];
  });
}
export function readReview(owner: string): Review | null {
  return readReviews().find(entry => entry.owner === owner) ?? null;
}
export function recordReview(review: Review) {
  writeEntries(reviewKey, [...readReviews().filter(entry => entry.owner !== review.owner), review]);
}
export function clearReview(owner: string) {
  const entries = readReviews();
  if (entries.some(entry => entry.owner === owner))
    writeEntries(reviewKey, entries.filter(entry => entry.owner !== owner));
}
export function legacyRows(owner: string) {
  const raw = JSON.parse(localStorage.getItem(legacyKey) || "[]");
  if (raw?.owner && raw.owner !== owner) return null;
  const rows: unknown[] = Array.isArray(raw) ? raw : Array.isArray(raw?.lines) ? raw.lines : [];
  const lines = rows.map(sanitizeCartLine).filter((l): l is CartLine => !!l);
  if (!lines.length) return null;
  return { owner, lines, legacy: true, attempted: raw.attempted ? lines.length : 0 };
}
export function saveLegacy(review: Review) {
  localStorage.setItem(legacyKey, JSON.stringify(review));
}
export function clearLegacy() {
  try { localStorage.removeItem(legacyKey); } catch { /* no storage */ }
}

// A malformed response must not silently remove previously displayed rows.
export function verifiedRows(raw: unknown): CartLine[] {
  const rows = sanitizeCartLines(raw);
  if (!Array.isArray(raw) || rows.length !== raw.length) throw new Error("cart.unconfirmed");
  return rows;
}
export function verifyAdded(before: CartLine[], added: CartLine[], saved: CartLine[]) {
  for (const line of added) {
    const match = saved.find(row => row.key === line.key);
    const prior = before.find(row => row.key === line.key)?.qty ?? 0;
    if (!match || selectionOf(match) !== selectionOf(line) || match.qty !== prior + line.qty)
      throw new Error("cart.unconfirmed");
  }
}
export function groupLines(lines: CartLine[]) {
  const grouped = new Map<string, CartLine>();
  for (const line of lines) {
    const prior = grouped.get(line.key);
    if (prior && selectionOf(prior) !== selectionOf(line)) throw new Error("cart.identityMismatch");
    grouped.set(line.key, { ...line, qty: (prior?.qty ?? 0) + line.qty });
  }
  return [...grouped.values()];
}
