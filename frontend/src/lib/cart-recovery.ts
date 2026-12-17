import type { CartLine } from "./types";
import { sanitizeCartLine, sanitizeCartLines } from "./cart-lines";
import { selectionOf } from "./cart-identity";

type Pick = Omit<CartLine, "key">;
type Pending = { kind: "cart"; line: Pick; extras?: Pick[] } | { kind: "favorite"; itemId: string };
export type Review = { owner: string; lines: CartLine[]; attempted: number; legacy?: boolean };
const pendingKey = "kb_pending_action";
const reviewKey = "kb.cart.review";
const legacyKey = "kb_cart";

function read(key: string): unknown {
  try { return JSON.parse(sessionStorage.getItem(key) || "null"); } catch { return null; }
}
export function pendingActions(): Pending[] {
  const raw = read(pendingKey);
  const result: Pending[] = [];
  for (const action of Array.isArray(raw) ? raw : [raw]) {
    if (action?.kind === "favorite" && typeof action.itemId === "string")
      result.push({ kind: "favorite", itemId: action.itemId });
    if (action?.kind === "cart") {
      const lines = [action.line, ...(Array.isArray(action.extras) ? action.extras : [])].map(sanitizeCartLine);
      if (lines.every((l): l is CartLine => !!l))
        result.push({ kind: "cart", line: lines[0], extras: lines.slice(1) });
    }
  }
  return result;
}
export function queueAction(action: Pending) {
  try {
    sessionStorage.setItem(pendingKey, JSON.stringify([...pendingActions(), action]));
    return true;
  } catch { return false; }
}
export function clearPending() {
  try { sessionStorage.removeItem(pendingKey); } catch { /* no storage */ }
}
export function readReview(owner: string): Review | null {
  const v = read(reviewKey) as Review | null;
  if (v?.owner !== owner || !Array.isArray(v.lines) || !Number.isInteger(v.attempted)) return null;
  const lines = v.lines.map(sanitizeCartLine);
  return lines.every((line): line is CartLine => !!line) ? { ...v, lines } : null;
}
export function recordReview(review: Review) {
  sessionStorage.setItem(reviewKey, JSON.stringify(review));
}
export function clearReview() {
  try { sessionStorage.removeItem(reviewKey); } catch { /* no storage */ }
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
