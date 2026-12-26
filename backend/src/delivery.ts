import { createHash } from "node:crypto";
import type { CartLine, DeliveryRule, MenuItem, Settings } from "./lib/types";

const DISTANCE_CACHE_TTL_MS = 10 * 60_000;
const distanceCache = new Map<string, { expiresAt: number; km: number | null }>();
const ORIGIN = "Jalkasenkatu 7, 70820 Kuopio, Finland";
// Match the storefront postcode format. Keep the saved courier address unchanged.
export function routingAddress(address: string): string {
  const trimmed = address.trim();
  // In street-first addresses "70 123" can be a building and apartment.
  // Normalize the final spaced postcode, leaving earlier numeric pairs intact.
  const postal = /\b\d{5}\b/.test(trimmed) ? trimmed : trimmed.replace(/\b70\s(\d{3})\b(?![\s\S]*\b70\s\d{3}\b)/, "70$1");
  // Route to the street number. Only remove explicit unit markers directly
  // before a Kuopio postcode. The order itself retains the original address.
  return postal.replace(/(\b\d{1,4}[a-z]?)\s+(?:[a-z]|as\.?)\s*\d{1,4}\s*,?\s+(?=70\d{3}\b)/i, "$1, ");
}

// Compare the provider's resolved building with the request. Reject postcode
// centroids, other towns and substitutions. Keep the courier's original text.
function building(value: unknown): string | undefined {
  if (typeof value !== "string") return;
  const clean = value.normalize("NFC").trim().replace(/\s+/g, " ");
  const match = /^([\p{L}][\p{L} .’'-]*) ([1-9]\d{0,3}(?:[-–]\d{1,4})?[a-z]?)(?: [a-z])?,? (70\d{3})(?: kuopio)?(?:,? (?:finland|suomi))?$/iu.exec(clean);
  if (!match) return;
  return match[1].trim() + " " + match[2].replace("–", "-") + ", " + match[3] + " Kuopio";
}

export async function resolveDeliveryDistanceKm(address: string | undefined): Promise<number | undefined> {
  if (!address || address.length > 200) return undefined;
  const normalized = building(routingAddress(address));
  const googleKey = process.env.DELIVERY_DISTANCE_API_KEY?.trim();
  if (!normalized || !googleKey) return undefined;

  const cacheKey = createHash("sha256").update(normalized.toLocaleLowerCase("fi-FI")).digest("hex");
  const cached = distanceCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.km ?? undefined;
  if (distanceCache.size > 500) {
    for (const [entry, value] of distanceCache) if (value.expiresAt <= Date.now()) distanceCache.delete(entry);
    while (distanceCache.size > 500) distanceCache.delete(distanceCache.keys().next().value as string);
  }

  const km = await googleDrivingKm(normalized, googleKey);
  // Avoid hammering a failed provider, but allow a prompt retry after a transient outage.
  const ttl = km === undefined ? 5_000 : DISTANCE_CACHE_TTL_MS;
  distanceCache.set(cacheKey, { expiresAt: Date.now() + ttl, km: km ?? null });
  return km;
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
    const response = await fetch(url, { signal: AbortSignal.timeout(3500), cache: "no-store" });
    if (!response.ok) return undefined;
    const json = await response.json() as {
      status?: string;
      origin_addresses?: string[];
      destination_addresses?: string[];
      rows?: Array<{ elements?: Array<{ status?: string; distance?: { value?: number } }> }>;
    };
    const sameBuilding = (resolved: unknown, expected: string) =>
      building(resolved)?.toLocaleLowerCase("fi-FI") === expected.toLocaleLowerCase("fi-FI");
    if (!sameBuilding(json.origin_addresses?.[0], ORIGIN.replace(", Finland", "")) ||
        !sameBuilding(json.destination_addresses?.[0], address)) return undefined;
    const meters = json.rows?.[0]?.elements?.[0]?.distance?.value;
    const status = json.rows?.[0]?.elements?.[0]?.status;
    if (json.status !== "OK" || status !== "OK" || !Number.isSafeInteger(meters) || (meters as number) < 0) return undefined;
    // Never round an out-of-area route back inside the approved 20 km limit.
    if ((meters as number) > 20000) return (meters as number) / 1000;
    return Math.round((meters as number) / 100) / 10;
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
  return matching?.fee ?? settings.deliveryFee;
}

/** Hard cap for delivery: shop radius, or the farthest active priced zone if that is larger. */
export function deliveryCoverageKm(settings: Pick<Settings, "radiusKm" | "deliveryRules">): number {
  const fromRules = settings.deliveryRules
    .filter((rule) => rule.active && rule.maxDistanceKm != null)
    .map((rule) => rule.maxDistanceKm as number);
  return Math.max(settings.radiusKm || 0, fromRules.length ? Math.max(...fromRules) : 0);
}

/** Guarded in-memory test hook; production uses the real provider integration. */
export function clearDeliveryDistanceCacheForTests(): void {
  distanceCache.clear();
}
