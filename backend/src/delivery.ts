import { createHash } from "node:crypto";
import type { CartLine, DeliveryRule, MenuItem, Settings } from "./lib/types";

export type DeliveryRoute =
  | { status: "verified"; km: number }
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
  const parts = text.match(/^(.+?) (?:FI-)?(70 ?\d{3}|70\d \d{2})(?: Kuopio)?(?: Finland| Suomi)?(?: (.+))?$/iu);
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

// Only server configuration supplies upstream URLs. Use private services or approved
// HTTPS providers, never fall back to a public demo, a different mode or a guess.
const shop = [27.6451, 62.83957] as const; // Jalkasenkatu 7, longitude first
type Point = readonly [number, number];
const quotes = new Map<string, { expires: number; km: number }>();

function endpoint(name: string): URL {
  const base = new URL(process.env[name]?.trim() || "");
  const privateHttp = base.protocol === "http:" && /^[a-z0-9-]+$/i.test(base.hostname);
  if ((!privateHttp && base.protocol !== "https:") || base.username || base.password || base.search || base.hash ||
      ["router.project-osrm.org", "routing.openstreetmap.de", "nominatim.openstreetmap.org"].includes(base.hostname.replace(/\.$/, "")))
    throw new Error("Invalid delivery service configuration");
  if (!base.pathname.endsWith("/")) base.pathname += "/";
  return base;
}

async function request(url: URL, token?: string): Promise<unknown> {
  const headers: Record<string, string> = { Accept: "application/json", "User-Agent": "KuopioBites/1.0 (delivery)" };
  if (token) headers.Authorization = "Bearer " + token;
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(url, { headers, redirect: "error", signal: AbortSignal.timeout(2200), cache: "no-store" });
    if (response.ok) return response.json();
    await response.body?.cancel();
    if (attempt || ![502, 503, 504].includes(response.status) || response.headers.has("retry-after"))
      throw new Error("Delivery service unavailable");
    await new Promise(resolve => setTimeout(resolve, 150));
  }
}

// Local coordinate sanity checks only. Never use these metres for pricing.
function separation(a: Point, b: Point): number {
  return Math.hypot((a[0] - b[0]) * 51000, (a[1] - b[1]) * 111200);
}
function validPoint(p: unknown): p is Point {
  return Array.isArray(p) && p.length === 2 && p.every(Number.isFinite) &&
    p[0] >= 27.1 && p[0] <= 28.2 && p[1] >= 62.6 && p[1] <= 63.1;
}

type Place = { lat?: string; lon?: string; category?: string; type?: string; osm_type?: string; address?: {
  house_number?: string; road?: string; postcode?: string; city?: string; town?: string; country_code?: string;
} };
function matchBuilding(results: unknown, building: string): Point | undefined {
  if (!Array.isArray(results) || results.length > 5) throw new Error("Invalid geocoder response");
  const normalize = (s: string) => s.normalize("NFC").replace(/[–—]/g, "-").toLowerCase();
  const points: {point: Point; rank: number}[] = [];
  for (const place of results as Place[]) {
    const a = place?.address;
    if (!a?.house_number || !a.road || a.country_code !== "fi" || (a.city ?? a.town) !== "Kuopio") continue;
    const label = a.road + " " + a.house_number + ", " + a.postcode + " Kuopio, Finland";
    if (normalize(label) !== normalize(building)) continue;
    const point: Point = [Number(place.lon), Number(place.lat)];
    if (!validPoint(point)) return;
    // A store, fuel pump or bench on a campus can share its postal address.
    // Prefer a mapped building or house number, then the site over an incidental POI.
    const rank = place.category === "building" ? 3 :
      place.category === "place" && place.type === "house" ? 2 :
      place.osm_type === "way" || place.osm_type === "relation" ? 1 : 0;
    points.push({ point, rank });
  }
  const rank = Math.max(...points.map(p => p.rank));
  const matches = points.filter(p => p.rank === rank);
  const first = matches[0]?.point;
  if (!first || matches.some(a => matches.some(b => separation(a.point, b.point) > 100))) return;
  return first;
}

async function drivingRoute(building: string, geo: URL, car: URL): Promise<DeliveryRoute> {
  const search = new URL("search", geo);
  search.search = new URLSearchParams({ q: building, countrycodes: "fi", format: "jsonv2", addressdetails: "1", limit: "5" }).toString();
  const point = matchBuilding(await request(search, process.env.DELIVERY_GEOCODER_TOKEN), building);
  if (!point) return { status: "mismatch" };

  const url = new URL("route/v1/driving/" + shop.join(",") + ";" + point.join(","), car);
  url.search = "overview=false&steps=false&alternatives=false&radiuses=50;100";
  const data = await request(url, process.env.DELIVERY_OSRM_TOKEN) as {
    code?: string; routes?: { distance?: number }[]; waypoints?: { distance?: number; location?: Point }[];
  };
  const meters = data?.routes?.[0]?.distance;
  const stops = data?.waypoints;
  if (data?.code !== "Ok" || !Array.isArray(data.routes) || data.routes.length !== 1 ||
      typeof meters !== "number" || !Number.isFinite(meters) || meters < 0 ||
      !Array.isArray(stops) || stops.length !== 2) return unavailable;
  for (const [index, expected] of [shop, point].entries()) {
    const stop = stops[index];
    const limit = index === 0 ? 50 : 100;
    if (!validPoint(stop?.location) || typeof stop.distance !== "number" || !Number.isFinite(stop.distance) ||
        stop.distance < 0 || stop.distance > limit || separation(expected, stop.location) > limit + 2) return unavailable;
  }
  if (meters + 5 < 0.97 * separation(stops[0].location!, stops[1].location!) ||
      (meters === 0 && separation(shop, point) > 30)) return unavailable;
  return { status: "verified", km: meters / 1000 };
}

export async function resolveDeliveryRoute(address?: string, fresh = false): Promise<DeliveryRoute> {
  const building = deliveryBuilding(address);
  if (!building) return { status: "address" };
  try {
    const geo = endpoint("DELIVERY_GEOCODER_URL");
    const car = endpoint("DELIVERY_OSRM_URL");
    const key = createHash("sha256").update(JSON.stringify([geo.href, car.href, building.toLowerCase()])).digest("hex");
    const pending = pendingRoutes.get(key);
    if (pending) return pending;
    const cached = quotes.get(key);
    if (!fresh && cached && cached.expires > Date.now()) return { status: "verified", km: cached.km };
    quotes.delete(key);
    if (pendingRoutes.size >= 32) return unavailable;
    const lookup = drivingRoute(building, geo, car).catch(() => unavailable);
    pendingRoutes.set(key, lookup);
    try {
      const result = await lookup;
      if (result.status === "verified") {
        if (quotes.size >= 500) quotes.delete(quotes.keys().next().value!);
        quotes.set(key, { km: result.km, expires: Date.now() + 120_000 });
      }
      return result;
    } finally {
      pendingRoutes.delete(key);
    }
  } catch {
    return unavailable;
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
