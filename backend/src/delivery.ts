import { createHash } from "node:crypto";
import type { CartLine, DeliveryRule, MenuItem, Settings } from "./lib/types";

const DISTANCE_CACHE_TTL_MS = 10 * 60_000;
const distanceCache = new Map<string, { expiresAt: number; km: number | null }>();
const placeCache = new Map<string, { expiresAt: number; id: string }>();
const inFlight = new Map<string, Promise<number | undefined>>();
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
  const modernKey = process.env.DELIVERY_ROUTES_API_KEY?.trim();
  const googleKey = process.env.DELIVERY_DISTANCE_API_KEY?.trim();
  if (!normalized || (!modernKey && !googleKey)) return undefined;

  const cacheKey = createHash("sha256").update((modernKey ? "routes:" : "legacy:") + normalized.toLocaleLowerCase("fi-FI")).digest("hex");
  const cached = distanceCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.km ?? undefined;
  if (distanceCache.size > 500) {
    for (const [entry, value] of distanceCache) if (value.expiresAt <= Date.now()) distanceCache.delete(entry);
    while (distanceCache.size > 500) distanceCache.delete(distanceCache.keys().next().value as string);
  }

  const pending = inFlight.get(cacheKey);
  if (pending) return pending;
  const request = modernKey ? googleRoutesKm(normalized, modernKey) : googleDrivingKm(normalized, googleKey!);
  inFlight.set(cacheKey, request);
  let km: number | undefined;
  try { km = await request; } finally { inFlight.delete(cacheKey); }
  // Avoid hammering a failed provider, but allow a prompt retry after a transient outage.
  const ttl = km === undefined ? 5_000 : DISTANCE_CACHE_TTL_MS;
  // Modern Routes results are not retained; only throttle failed calls.
  if (!modernKey || km === undefined) distanceCache.set(cacheKey, { expiresAt: Date.now() + ttl, km: km ?? null });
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
    // Preserve provider road metres for exact eligibility checks at every coverage limit.
    return (meters as number) / 1000;
  } catch {
    return undefined;
  }
}

/** Modern Google provider: exact building geocoding, then road distance between place IDs.
 * Never send apartment numbers or customer identity, and never accept a partial match.
 * Requires both Geocoding API and Routes API on the authorized server-side key.
 */
async function googleRoutesKm(address: string, key: string): Promise<number | undefined> {
  type Component = { long_name?: string; short_name?: string; types?: string[] };
  type Result = { place_id?: string; partial_match?: boolean; types?: string[];
    address_components?: Component[]; geometry?: { location_type?: string } };
  const verifiedPlace = async (expected: string): Promise<string | undefined> => {
    const cacheId = createHash("sha256").update(expected.toLocaleLowerCase("fi-FI")).digest("hex");
    const existing = placeCache.get(cacheId);
    if (existing && existing.expiresAt > Date.now()) return existing.id;
    const match = /^(.+) (\d{1,4}(?:-\d{1,4})?[a-z]?), (70\d{3}) Kuopio$/iu.exec(expected);
    if (!match) return undefined;
    const url = new URL("https://maps.googleapis.com/maps/api/geocode/json");
    url.searchParams.set("address", expected + ", Finland");
    url.searchParams.set("components", "country:FI");
    url.searchParams.set("language", "fi");
    url.searchParams.set("key", key);
    const response = await fetch(url, { signal: AbortSignal.timeout(3500), cache: "no-store" });
    if (!response.ok) return undefined;
    const json = await response.json() as { status?: string; results?: Result[] };
    if (json.status !== "OK" || !Array.isArray(json.results)) return undefined;
    const norm = (s: unknown) => typeof s === "string" ? s.normalize("NFC").trim().replace(/–/g,"-").replace(/\s+/g," ").toLocaleLowerCase("fi-FI") : "";
    const exact = json.results.filter(result => {
      const component = (name: string) => result.address_components?.find(c => c.types?.includes(name));
      const locationType = result.geometry?.location_type;
      return !result.partial_match && ["ROOFTOP", "RANGE_INTERPOLATED"].includes(locationType ?? "") &&
        result.types?.some(t => ["street_address", "premise", "subpremise"].includes(t)) &&
        norm(component("route")?.long_name) === norm(match[1]) &&
        norm(component("street_number")?.long_name) === norm(match[2]) &&
        norm(component("postal_code")?.long_name) === norm(match[3]) &&
        ["locality", "postal_town", "administrative_area_level_3"].some(t => norm(component(t)?.long_name) === "kuopio") &&
        norm(component("country")?.short_name) === "fi" && typeof result.place_id === "string" && !!result.place_id;
    });
    const ids = [...new Set(exact.map(r => r.place_id!))];
    if (ids.length !== 1) return undefined;
    // Google permits retaining place IDs; keep only bounded hashed lookups.
    if (placeCache.size >= 500) placeCache.delete(placeCache.keys().next().value!);
    placeCache.set(cacheId, { expiresAt: Date.now() + 24 * 60 * 60_000, id: ids[0] });
    return ids[0];
  };
  try {
    const origin = building(ORIGIN);
    if (!origin) return undefined;
    const [originPlace, destinationPlace] = await Promise.all([verifiedPlace(origin), verifiedPlace(address)]);
    if (!originPlace || !destinationPlace) return undefined;
    const response = await fetch("https://routes.googleapis.com/directions/v2:computeRoutes", {
      method: "POST", signal: AbortSignal.timeout(3500), cache: "no-store",
      headers: { "Content-Type": "application/json", "X-Goog-Api-Key": key, "X-Goog-FieldMask": "routes.distanceMeters" },
      body: JSON.stringify({ origin: { placeId: originPlace }, destination: { placeId: destinationPlace },
        travelMode: "DRIVE", routingPreference: "TRAFFIC_UNAWARE", computeAlternativeRoutes: false, regionCode: "fi" }),
    });
    if (!response.ok) return undefined;
    const json = await response.json() as { routes?: Array<{ distanceMeters?: number }> };
    const meters = json.routes?.[0]?.distanceMeters;
    return Number.isSafeInteger(meters) && (meters as number) >= 0 ? (meters as number) / 1000 : undefined;
  } catch { return undefined; }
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
  // Existing delivery bands are specified to tenths (6.0, 6.1, etc.). Round UP
  // for fee selection only so a measured 6.001 km never falls into the free band.
  const billableDistance = distanceKm === undefined ? undefined : Math.ceil(Math.round(distanceKm * 1000) / 100) / 10;
  const matching = settings.deliveryRules.find((rule) => matchesDeliveryRule(rule, billableDistance, weightKg));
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
  placeCache.clear();
  inFlight.clear();
}
