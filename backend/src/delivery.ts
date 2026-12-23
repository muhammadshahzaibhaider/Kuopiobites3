import { createHash } from "node:crypto";
import type { CartLine, DeliveryRule, MenuItem, Settings } from "./lib/types";

const DISTANCE_CACHE_TTL_MS = 10 * 60_000;
export type DeliveryRoute =
  | { status: "verified" | "estimated"; km: number; alternatives?: number[]; postcodeConflict?: boolean }
  | { status: "address" | "mismatch" | "unavailable"; km?: never };
const unavailable = { status: "unavailable" } as const;
const pendingRoutes = new Map<string, Promise<DeliveryRoute>>();

// Parse customer input only. Preserve the original string for orders and saved addresses.
// Accept "7 B53", "7 B 53", "7 as. 53", or a separate trailing unit.
// Attached letters (7B) and ranges (7–9) belong to the house number.
const unit = /^(?:(?:as\.?|asunto|apt\.?|apartment|huoneisto) +)?[a-zåäö]? *\d{1,4}[a-zåäö]?$/iu;
const staircase = /^(?:porras|staircase) +[a-zåäö]$/iu;
export function deliveryBuilding(address?: string): string | undefined {
  if (!address || address.length > 200 || address.includes("|")) return;
  const text = address.normalize("NFC").replace(/[–—]/g, "-").replace(/[\s,]+/g, " ").trim();
  // Older saved addresses may put the city before the postcode. Only
  // normalize the lookup copy, keeping the original for the courier.
  const parts = text.match(/^(.+?)(?: Kuopio)? (?:FI-)?(70 ?\d{3}|70\d \d{2})(?: Kuopio)?(?: Finland| Suomi| FI)?(?: (.+))?$/iu);
  if (!parts) return;
  const [, line, postcode, tail] = parts;
  const house = line.match(/^([\p{L}][\p{L}.'’ -]*\p{L}) ([1-9]\d{0,3}[a-zåäö]?(?:-[1-9]\d{0,3}[a-zåäö]?)?)(?: (.+))?$/iu);
  if (!house) return;
  const [, street, number, inline] = house;
  if (inline && tail) return;
  const extra = inline || tail;
  if (extra && !unit.test(extra) && !staircase.test(extra)) return;
  return street + " " + number + ", " + postcode.replace(" ", "") + " Kuopio, Finland";
}

const distanceCache = new Map<string, { expiresAt: number; route: DeliveryRoute }>();
const ORIGIN = "Jalkasenkatu 7, 70820 Kuopio, Finland";
/** Shop coordinates (Jalkasenkatu 7) — used when Google Distance Matrix is not configured. */
export const SHOP_LAT = 62.83957;
export const SHOP_LNG = 27.6451;
/** Straight-line km underestimates city driving; this legacy estimate cannot measure road detours. */
const DRIVING_FACTOR = 1.3;

// Quote and checkout both resolve a building on the server. Never cache a failed lookup.
export async function resolveDeliveryRoute(address?: string): Promise<DeliveryRoute> {
  const building = deliveryBuilding(address);
  if (!building) return { status: "address" };
  const googleKey = process.env.DELIVERY_DISTANCE_API_KEY?.trim();
  const key = createHash("sha256").update((googleKey ? "car:" : "estimate:") + building.toLowerCase()).digest("hex");
  const cached = distanceCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.route;
  const pending = pendingRoutes.get(key);
  if (pending) return pending;
  if (pendingRoutes.size >= 32) return unavailable;
  const request = googleKey ? googleDrivingKm(building, googleKey) : osmEstimate(building);
  pendingRoutes.set(key, request);
  try {
    const route = await request;
    if (route.km !== undefined) {
      if (distanceCache.size >= 500) distanceCache.delete(distanceCache.keys().next().value!);
      distanceCache.set(key, { expiresAt: Date.now() + DISTANCE_CACHE_TTL_MS, route });
    }
    return route;
  } finally {
    pendingRoutes.delete(key);
  }
}

async function googleDrivingKm(address: string, key: string): Promise<DeliveryRoute> {
  try {
    const url = new URL("https://maps.googleapis.com/maps/api/distancematrix/json");
    url.searchParams.set("origins", ORIGIN);
    url.searchParams.set("destinations", address);
    url.searchParams.set("mode", "driving");
    url.searchParams.set("units", "metric");
    url.searchParams.set("region", "fi");
    url.searchParams.set("key", key);
    const response = await fetch(url, { signal: AbortSignal.timeout(3500), cache: "no-store" });
    if (!response.ok) return unavailable;
    const json = await response.json() as {
      status?: string;
      destination_addresses?: string[];
      rows?: Array<{ elements?: Array<{ status?: string; distance?: { value?: number } }> }>;
    };
    const meters = json.rows?.[0]?.elements?.[0]?.distance?.value;
    const status = json.rows?.[0]?.elements?.[0]?.status;
    if (json.status !== "OK" || status !== "OK" || !Number.isFinite(meters) || (meters as number) < 0) return unavailable;
    const destination = json.destination_addresses?.[0];
    if (!destination || deliveryBuilding(destination)?.toLowerCase() !== address.toLowerCase()) return { status: "mismatch" };
    return { status: "verified", km: (meters as number) / 1000 };
  } catch {
    return unavailable;
  }
}

type Point = readonly [number, number];
function validPoint(p: unknown): p is Point {
  return Array.isArray(p) && p.length === 2 && p.every(Number.isFinite) &&
    p[0] >= 27.1 && p[0] <= 28.2 && p[1] >= 62.6 && p[1] <= 63.1;
}

type Place = { lat?: string; lon?: string; category?: string; type?: string; osm_type?: string; address?: {
  house_number?: string; road?: string; postcode?: string; city?: string; town?: string; country_code?: string;
} };
function matchBuilding(results: unknown, building: string): DeliveryRoute {
  if (!Array.isArray(results) || results.length > 5) throw new Error("Invalid geocoder response");
  const normalize = (s: string) => s.normalize("NFC").replace(/[–—]/g, "-").toLowerCase();
  const points: {point: Point; rank: number; postcode: string}[] = [];
  const [street, locality] = building.split(", ");
  const postcode = locality.slice(0, 5);
  for (const place of results as Place[]) {
    const a = place?.address;
    if (!a?.house_number || !a.road || a.country_code !== "fi" || (a.city ?? a.town) !== "Kuopio") continue;
    if (normalize(a.road + " " + a.house_number) !== normalize(street) || !/^70\d{3}$/.test(a.postcode ?? "")) continue;
    const point: Point = [Number(place.lon), Number(place.lat)];
    if (!validPoint(point)) return { status: "mismatch" };
    // A store, fuel pump or bench on a campus can share its postal address.
    // Prefer a mapped building or house number, then the site over an incidental POI.
    const rank = place.category === "building" ? 3 :
      place.category === "place" && place.type === "house" ? 2 :
      place.osm_type === "way" || place.osm_type === "relation" ? 1 : 0;
    points.push({ point, rank, postcode: a.postcode! });
  }
  // A map postcode can disagree with a valid local address. Only allow a
  // single exact street/house/city match in this case and surface the conflict.
  const exact = points.filter(p => p.postcode === postcode);
  const candidates = exact.length ? exact : points;
  if (!exact.length && candidates.length !== 1) return { status: "mismatch" };
  candidates.sort((a, b) => b.rank - a.rank);
  const [km, ...alternatives] = candidates.map(({point}) => drivingKmFromShop(point[1], point[0]));
  return { status: "estimated", km, ...(alternatives.length ? { alternatives } : {}),
    ...(!exact.length ? { postcodeConflict: true } : {}) };
}

async function osmEstimate(address: string): Promise<DeliveryRoute> {
  try {
    const url = new URL("https://nominatim.openstreetmap.org/search");
    url.searchParams.set("q", address);
    url.searchParams.set("format", "jsonv2");
    url.searchParams.set("addressdetails", "1");
    url.searchParams.set("limit", "5");
    url.searchParams.set("countrycodes", "fi");
    url.searchParams.set("viewbox", "27.40,62.95,27.90,62.75");
    url.searchParams.set("bounded", "1");
    const response = await fetch(url, {
      signal: AbortSignal.timeout(4000),
      cache: "no-store",
      headers: { Accept: "application/json", "User-Agent": "KuopioBites/1.0 (delivery-distance)" },
    });
    if (!response.ok) return unavailable;
    return matchBuilding(await response.json(), address);
  } catch {
    return unavailable;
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
  return haversineKm(SHOP_LAT, SHOP_LNG, lat, lon) * DRIVING_FACTOR;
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
    const next = Math.ceil(distanceKm * 10);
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

/** Guarded in-memory test hook; production uses the real provider integration. */
export function clearDeliveryDistanceCacheForTests(): void {
  distanceCache.clear();
}
