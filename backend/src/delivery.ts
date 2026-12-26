import { createHash } from "node:crypto";
import type { CartLine, DeliveryRule, MenuItem, Settings } from "./lib/types";

const DISTANCE_CACHE_TTL_MS = 10 * 60_000;
const distanceCache = new Map<string, { expiresAt: number; km: number | null }>();
const ORIGIN = "Jalkasenkatu 7, 70820 Kuopio, Finland";
/** Shop coordinates (Jalkasenkatu 7) — used when Google Distance Matrix is not configured. */
export const SHOP_LAT = 62.83957;
export const SHOP_LNG = 27.6451;
/** Straight-line km underestimates city driving; a modest factor matches typical Kuopio roads. */
const DRIVING_FACTOR = 1.3;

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

/**
 * Returns driving distance in km.
 * Prefers Google Distance Matrix when DELIVERY_DISTANCE_API_KEY is set;
 * otherwise geocodes with OpenStreetMap (no extra env) and estimates driving km.
 */
export async function resolveDeliveryDistanceKm(address: string | undefined): Promise<number | undefined> {
  const normalized = routingAddress(address ?? "");
  if (!normalized || normalized.length > 200) return undefined;
  const codes = normalized.match(/\b\d{5}\b/g);
  if (!codes || codes.length !== 1 || !codes[0].startsWith("70")) return undefined;

  const cacheKey = createHash("sha256").update(normalized.toLocaleLowerCase("fi-FI")).digest("hex");
  const cached = distanceCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.km ?? undefined;
  if (distanceCache.size > 500) {
    for (const [entry, value] of distanceCache) if (value.expiresAt <= Date.now()) distanceCache.delete(entry);
    while (distanceCache.size > 500) distanceCache.delete(distanceCache.keys().next().value as string);
  }

  const googleKey = process.env.DELIVERY_DISTANCE_API_KEY?.trim();
  const km = googleKey
    ? await googleDrivingKm(normalized, googleKey)
    : await osmDrivingKm(normalized);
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
      rows?: Array<{ elements?: Array<{ status?: string; distance?: { value?: number } }> }>;
    };
    const meters = json.rows?.[0]?.elements?.[0]?.distance?.value;
    const status = json.rows?.[0]?.elements?.[0]?.status;
    if (json.status !== "OK" || status !== "OK" || !Number.isFinite(meters) || (meters as number) < 0) return undefined;
    return Math.round((meters as number) / 100) / 10;
  } catch {
    return undefined;
  }
}

async function osmDrivingKm(address: string): Promise<number | undefined> {
  try {
    const url = new URL("https://nominatim.openstreetmap.org/search");
    url.searchParams.set("q", address);
    url.searchParams.set("format", "json");
    url.searchParams.set("limit", "1");
    url.searchParams.set("countrycodes", "fi");
    url.searchParams.set("viewbox", "27.40,62.95,27.90,62.75");
    url.searchParams.set("bounded", "1");
    const response = await fetch(url, {
      signal: AbortSignal.timeout(4000),
      cache: "no-store",
      headers: { Accept: "application/json", "User-Agent": "KuopioBites/1.0 (delivery-distance)" },
    });
    if (!response.ok) return undefined;
    const json = await response.json() as Array<{ lat?: string | number; lon?: string | number }>;
    const point = json[0];
    const coordinate = (value: unknown) => typeof value === "number" ||
      (typeof value === "string" && value.trim() !== "");
    if (!coordinate(point?.lat) || !coordinate(point?.lon)) return undefined;
    const lat = Number(point.lat);
    const lon = Number(point.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return undefined;
    return drivingKmFromShop(lat, lon);
  } catch {
    return undefined;
  }
}

export function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export function drivingKmFromShop(lat: number, lon: number): number {
  const km = haversineKm(SHOP_LAT, SHOP_LNG, lat, lon) * DRIVING_FACTOR;
  return Math.round(km * 10) / 10;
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
