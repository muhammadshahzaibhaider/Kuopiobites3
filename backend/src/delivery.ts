import { createHash } from "node:crypto";
import type { CartLine, DeliveryRule, MenuItem, Settings } from "./lib/types";

const ORIGIN = "Jalkasenkatu 7, 70820 Kuopio, Finland";
// Share concurrent lookups only. Neither failed nor successful routes survive the request.
const distanceCache = new Map<string, Promise<number | undefined>>();

export async function resolveDeliveryDistanceKm(address: string | undefined): Promise<number | undefined> {
  const key = process.env.DELIVERY_DISTANCE_API_KEY?.trim();
  const normalized = address?.trim();
  if (!key || !normalized || normalized.length > 200 || normalized.includes("|")) return undefined;
  const postcode = normalized.match(/\b\d{5}\b/)?.[0];
  if (!postcode?.startsWith("70")) return undefined;
  // A postcode alone can resolve to the centre of a district.
  const street = normalized.replace(postcode, "");
  if (!/\p{L}/u.test(street) || !/\d/.test(street)) return undefined;

  const cacheKey = createHash("sha256").update(normalized.toLocaleLowerCase("fi-FI")).digest("hex");
  const pending = distanceCache.get(cacheKey);
  if (pending) return pending;
  if (distanceCache.size >= 500) return undefined;
  const lookup = googleDrivingKm(normalized, key);
  distanceCache.set(cacheKey, lookup);
  try {
    return await lookup;
  } finally {
    distanceCache.delete(cacheKey);
  }
}

async function googleDrivingKm(address: string, key: string): Promise<number | undefined> {
  try {
    const url = new URL("https://maps.googleapis.com/maps/api/distancematrix/json");
    url.searchParams.set("origins", ORIGIN);
    url.searchParams.set("destinations", address);
    url.searchParams.set("mode", "driving");
    url.searchParams.set("units", "metric");
    url.searchParams.set("region", "fi");
    url.searchParams.set("key", key);
    const response = await fetch(url, { signal: AbortSignal.timeout(3500), cache: "no-store", redirect: "error" });
    if (!response.ok) return undefined;
    const json = await response.json() as {
      status?: string;
      origin_addresses?: string[];
      destination_addresses?: string[];
      rows?: Array<{ elements?: Array<{ status?: string; distance?: { value?: number } }> }>;
    };
    const elements = json.rows?.[0]?.elements;
    const meters = elements?.[0]?.distance?.value;
    if (json.status !== "OK" || !Array.isArray(json.rows) || json.rows.length !== 1 ||
        !Array.isArray(elements) || elements.length !== 1 || elements[0].status !== "OK" ||
        ![json.origin_addresses, json.destination_addresses].every(addresses =>
          Array.isArray(addresses) && addresses.length === 1 && typeof addresses[0] === "string" && addresses[0].trim()) ||
        typeof meters !== "number" || !Number.isSafeInteger(meters) || meters < 0) return undefined;
    return meters / 1000;
  } catch {
    return undefined;
  }
}

export function cartWeightKg(items: MenuItem[], lines: CartLine[]): number {
  const byId = new Map(items.map((item) => [item.id, item]));
  const grams = lines.reduce((sum, line) => sum + Math.round((byId.get(line.itemId)?.weightKg ?? 0) * 1000) * line.qty, 0);
  return Math.round(grams) / 1000;
}

function within(value: number | undefined, min: number | undefined, max: number | undefined): boolean {
  if (min !== undefined && (value === undefined || value < min)) return false;
  if (max !== undefined && (value === undefined || value > max)) return false;
  return true;
}

export function matchesDeliveryRule(rule: DeliveryRule, distanceKm: number | undefined, weightKg: number): boolean {
  if (!rule.active) return false;
  return within(distanceKm, rule.minDistanceKm, rule.maxDistanceKm)
    && within(weightKg, rule.minWeightKg, rule.maxWeightKg);
}

export function deliveryFeeFor(settings: Settings, distanceKm: number | undefined, weightKg: number): number {
  const matching = settings.deliveryRules.find((rule) => matchesDeliveryRule(rule, distanceKm, weightKg));
  if (matching) return matching.fee;
  // Admin bands such as 0–6.0 and 6.1–8.0 meet just above 6,000 m.
  // Bridge only that one-tenth gap, preserving explicit matches, weights and intentional gaps.
  if (distanceKm !== undefined) {
    const next = Math.ceil(Math.round(distanceKm * 1000) / 100);
    const lower = (next - 1) / 10;
    const upper = next / 10;
    if (distanceKm > lower && distanceKm < upper && settings.deliveryRules.some(rule =>
      rule.maxDistanceKm === lower && matchesDeliveryRule(rule, lower, weightKg))) {
      const adjacent = settings.deliveryRules.find(rule =>
        rule.minDistanceKm === upper && matchesDeliveryRule(rule, upper, weightKg));
      if (adjacent) return adjacent.fee;
    }
  }
  return settings.deliveryFee;
}

/** Hard cap for delivery: shop radius, or the farthest active priced zone if that is larger. */
export function deliveryCoverageKm(settings: Pick<Settings, "radiusKm" | "deliveryRules">): number {
  const fromRules = settings.deliveryRules
    .filter((rule) => rule.active && rule.maxDistanceKm != null)
    .map((rule) => rule.maxDistanceKm as number);
  return Math.max(settings.radiusKm || 0, fromRules.length ? Math.max(...fromRules) : 0);
}
