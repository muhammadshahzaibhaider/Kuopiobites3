import type { CartLine } from "./types";

// Keep both Render roots in sync. The contract test compares the implementations.
type Selection = Omit<CartLine, "key">;
const labels = (values: string[]) => values.map(v => v.trim()).sort();

export function selectionOf(line: Selection): string {
  const { pizza, preorder } = line;
  return JSON.stringify([
    line.itemId.trim(), line.variantLabel.trim(), labels(line.options),
    pizza ? [
      pizza.sizeLabel.trim(), !!pizza.builder, labels(pizza.included),
      pizza.extras.map(e => [e.label.trim(), e.count] as const)
        .sort(([a, x], [b, y]) => a === b ? x - y : a < b ? -1 : 1),
    ] : null,
    line.note?.trim() || "",
    preorder ? [preorder.date, preorder.time] : null,
  ]);
}

export async function cartKey(line: Selection): Promise<string> {
  const bytes = new TextEncoder().encode(selectionOf(line));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return "v2-" + Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}
