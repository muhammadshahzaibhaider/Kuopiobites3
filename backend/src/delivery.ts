import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import type { CartLine, DeliveryRule, MenuItem, Settings } from "./lib/types";

const DISTANCE_CACHE_TTL_MS = 10 * 60_000;
const distanceCache = new Map<string, { expiresAt: number; km: number | null }>();
const roadInFlight = new Map<string, Promise<number | undefined>>();
const ORIGIN = "Jalkasenkatu 7, 70820 Kuopio, Finland";
// Restored no-key compatibility: use only publicly registered building coordinates, never a
// postcode centroid or remote customer-address geocoder. Old delivery policy estimated
// road km as 1.3 × straight-line distance. This remains an estimate, not a driving route.
const DRIVING_FACTOR = 1.3;
type Point = [number, number];
type AddressSnapshot = { source: string; addresses: Record<string, Point[]> };
let addressSnapshot: Map<string, Point[]> | undefined;
let addressSnapshotHash: string | undefined;
let roadDistanceSnapshot: Map<string, number | null> | undefined;
function canonicalAddressKey(value: string): string | undefined {
  const text = value.normalize("NFC").trim().replace(/–/g, "-").replace(/\s+/g, " ");
  const match = /^(.+?)\s*,?\s+(70\d{3})(?: kuopio)?(?:,? (?:finland|suomi))?$/iu.exec(text);
  if (!match) return undefined;
  const street = match[1].trim().replace(/,+$/, "").trim();
  if (/\b\d{5}\b/.test(street) || !/\p{L}/u.test(street) || !/\d(?:-\d+)?\s*[a-z]?$/iu.test(street)) return undefined;
  return street.replace(/(\d)\s+([a-z])$/iu, "$1$2").toLocaleLowerCase("fi-FI") + ", " + match[2] + " kuopio";
}
function loadAddressSnapshot(): Map<string, Point[]> | undefined {
  if (addressSnapshot) return addressSnapshot;
  try {
    const fileName = "kuopio-public-addresses.json.gz";
    const candidates = [typeof __dirname !== "undefined" ? resolve(__dirname, "../data", fileName) : "", resolve(process.cwd(), "data", fileName), resolve(process.cwd(), "backend/data", fileName)];
    const snapshotFile = candidates.find(p => p && existsSync(p));
    if (!snapshotFile) return undefined;
    const bytes = readFileSync(snapshotFile);
    const data = JSON.parse(gunzipSync(bytes).toString("utf8")) as AddressSnapshot;
    const index = new Map<string, Point[]>();
    for (const [key, points] of Object.entries(data.addresses)) {
      const normalized = canonicalAddressKey(key);
      if (!normalized || !Array.isArray(points)) continue;
      const verified = points.filter(p => Array.isArray(p) && p.length === 2 && Number.isFinite(p[0]) && Number.isFinite(p[1]) && p[0] >= 62.65 && p[0] <= 63.03 && p[1] >= 27.30 && p[1] <= 28.00);
      if (verified.length) index.set(normalized, [...(index.get(normalized) ?? []), ...verified]);
    }
    if (!index.has(canonicalAddressKey(ORIGIN)!) || index.size < 1000) return undefined;
    addressSnapshotHash = createHash("sha256").update(bytes).digest("hex");
    addressSnapshot = index;
    return index;
  } catch { return undefined; }
}
function haversineKm(a: Point, b: Point): number {
  const rad = (x: number) => x * Math.PI / 180;
  const v = Math.sin(rad(b[0]-a[0])/2)**2 + Math.cos(rad(a[0]))*Math.cos(rad(b[0]))*Math.sin(rad(b[1]-a[1])/2)**2;
  return 6371 * 2 * Math.asin(Math.sqrt(Math.min(1, v)));
}
// Compatibility for historical saved addresses: punctuation/newlines around the
// postcode and attached stair/unit labels. Never infer a postcode or street,
// fuzzy-match a house number, or alter the original courier address.
function registeredAddressKey(address: string, index: Map<string, Point[]>): string | undefined {
  const direct = canonicalAddressKey(routingAddress(address));
  if (direct && index.has(direct)) return direct;
  const clean = address.normalize("NFC").trim().replace(/–/g, "-").replace(/[,.;\s]+/g, " ");
  const postcode = /^(.*?)\s+(70\s?\d{3})(?: kuopio)?(?: (?:finland|suomi))?$/iu.exec(clean);
  if (!postcode || /\b\d{5}\b/.test(postcode[1])) return undefined;
  const prefix = postcode[1].trim();
  const postal = postcode[2].replace(/\s/g, "");
  const candidates = new Set<string>();
  const add = (street: string) => {
    const key = canonicalAddressKey(street + ", " + postal + " Kuopio");
    if (key && index.has(key)) candidates.add(key);
  };
  // Exact registered building after punctuation cleanup takes precedence.
  add(prefix);
  if (candidates.size === 1) return [...candidates][0];
  // Explicit stair/unit designator, including compact legacy forms (11A21).
  const unit = /^(.+?\s+\d{1,4}(?:-\d{1,4})?[a-z]?)\s*(?:[a-z]|as)\s*\d{1,4}$/iu.exec(prefix);
  if (unit) add(unit[1]);
  // The registry can itself have a letter-suffixed building (11A). Treat that
  // as a separate candidate, and reject if both interpretations exist.
  const suffix = /^(.+?\s+\d{1,4}(?:-\d{1,4})?[a-z])\s*\d{1,4}$/iu.exec(prefix);
  if (suffix) add(suffix[1]);
  return candidates.size === 1 ? [...candidates][0] : undefined;
}
function localRoutePoints(address: string): { origin: Point; points: Point[]; key: string } | undefined {
  const index = loadAddressSnapshot();
  const key = index ? registeredAddressKey(address, index) : undefined;
  if (!index || !key || key.length > 200) return undefined;
  const origins = index.get(canonicalAddressKey(ORIGIN)!);
  const points = index.get(key);
  if (!origins || origins.length !== 1 || !points?.length || points.length > 50) return undefined;
  // A registry may list adjacent buildings at one address. Accept a single cluster;
  // reject conflicting far-apart coordinates rather than guessing the destination.
  if (points.some(p => points.some(q => haversineKm(p,q) > 0.50))) return undefined;
  return {origin: origins[0], points: [...new Map(points.map(p => [p.join(","), p])).values()], key};
}
function localEstimatedKm(address: string): number | undefined {
  const result = localRoutePoints(address);
  if (!result) return undefined;
  const estimate = Math.max(...result.points.map(p => haversineKm(result.origin, p))) * DRIVING_FACTOR;
  return Math.ceil(estimate * 1000) / 1000;
}
// One fixed restaurant permits precomputing the real OSRM car routes from the
// ODbL road graph to all public building points. No service or API key is
// needed at checkout. A snapshot is valid only for the exact address-data
// artifact and restaurant origin on which the routes were calculated.
function roadPointKey(point: Point): string {
  return point.map(x => x.toFixed(6)).join(",");
}
function loadRoadDistanceSnapshot(): Map<string, number | null> | undefined {
  if (roadDistanceSnapshot) return roadDistanceSnapshot;
  const addresses = loadAddressSnapshot();
  if (!addresses || !addressSnapshotHash) return undefined;
  try {
    const fileName = "kuopio-road-distances.json.gz.b64";
    const candidates = [typeof __dirname !== "undefined" ? resolve(__dirname, "../data", fileName) : "", resolve(process.cwd(), "data", fileName), resolve(process.cwd(), "backend/data", fileName)];
    const file = candidates.find(p => p && existsSync(p));
    if (!file) return undefined;
    const data = JSON.parse(gunzipSync(Buffer.from(readFileSync(file, "utf8").trim(), "base64")).toString("utf8")) as {
      schema?: number; license?: string; osmTimestamp?: string; origin?: Point;
      maxSnapMetres?: number; addressSnapshotSha256?: string; distanceMetres?: Record<string, number | null>;
    };
    const origins = addresses.get(canonicalAddressKey(ORIGIN)!);
    if (data.schema !== 1 || data.license !== "ODbL-1.0" || !Number.isFinite(Date.parse(data.osmTimestamp ?? "")) ||
        data.maxSnapMetres !== 150 || data.addressSnapshotSha256 !== addressSnapshotHash || !data.distanceMetres ||
        !data.origin || origins?.length !== 1 || roadPointKey(origins[0]) !== roadPointKey(data.origin)) return undefined;
    const expected = new Set([...addresses.values()].flat().map(roadPointKey));
    const road = new Map<string, number | null>();
    for (const k of expected) {
      if (!Object.hasOwn(data.distanceMetres, k)) return undefined;
      const km = data.distanceMetres[k];
      if (km !== null && (!Number.isSafeInteger(km) || km < 0)) return undefined;
      road.set(k, km);
    }
    if (road.size < 1000) return undefined;
    roadDistanceSnapshot = road;
    return road;
  } catch { return undefined; }
}
function offlineRoadKm(address: string): number | undefined {
  const local = localRoutePoints(address);
  const road = loadRoadDistanceSnapshot();
  if (!local || !road) return undefined;
  const distances = local.points.map(p => road.get(roadPointKey(p)));
  // No silent straight-line fallback, or choosing a cheaper destination from
  // a multi-building cluster, when any destination is unverified/unroutable.
  if (distances.some(d => d === null || d === undefined)) return undefined;
  return Math.max(...distances as number[]) / 1000;
}
// Public, anonymous building labels only. No user profiles, apartment data,
 // coordinates, or customer searches are included. A quote remains authoritative.
let publicDeliveryAddresses: string[] | undefined;
export function listPublicDeliveryAddresses(): readonly string[] {
  if (publicDeliveryAddresses) return publicDeliveryAddresses;
  const index = loadAddressSnapshot();
  if (!index || !loadRoadDistanceSnapshot()) return [];
  publicDeliveryAddresses = [...index.keys()]
    .filter(key => offlineRoadKm(key) !== undefined)
    .map(key => key.replace(/^\p{L}/u, letter => letter.toLocaleUpperCase("fi-FI")).replace(/ kuopio$/, " Kuopio"))
    .sort((a,b) => a.localeCompare(b,"fi",{numeric:true}));
  return publicDeliveryAddresses;
}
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

/** Source of the number shown in a successful quote; never label an estimate as road routing. */
export function deliveryDistanceSource(): "osrm" | "osrm-snapshot" | "google" | "estimated" {
  return process.env.DELIVERY_OSRM_URL?.trim() ? "osrm" :
    process.env.DELIVERY_DISTANCE_API_KEY?.trim() ? "google" :
    process.env.DELIVERY_ROAD_SNAPSHOT === "off" ? "estimated" : "osrm-snapshot";
}

/** A private OSRM instance uses validated public building coordinates only.
 * Table distance is along the fastest drivable route, not a straight-line
 * estimate. No fallback_speed, no public demo endpoint and no apartment data.
 * A provider error fails closed; a building cluster uses the maximum of its
 * verified road distances, retaining the prior conservative cluster policy.
 */
async function osrmDrivingKm(local: NonNullable<ReturnType<typeof localRoutePoints>>, base: string): Promise<number | undefined> {
  try {
    const endpoint = new URL(base);
    if (!["http:", "https:"].includes(endpoint.protocol) || endpoint.username || endpoint.password ||
        endpoint.search || endpoint.hash || /(^|\.)project-osrm\.org$|(^|\.)openstreetmap\.de$/i.test(endpoint.hostname)) return undefined;
    const all = [local.origin, ...local.points];
    const coordinates = all.map(([lat, lon]) => `${lon},${lat}`).join(";");
    const url = new URL(endpoint.href.replace(/\/$/, "") + "/table/v1/driving/" + coordinates);
    url.searchParams.set("sources", "0");
    url.searchParams.set("destinations", local.points.map((_, i) => String(i + 1)).join(";"));
    url.searchParams.set("annotations", "distance");
    url.searchParams.set("radiuses", all.map(() => "150").join(";"));
    const response = await fetch(url, { signal: AbortSignal.timeout(3500), cache: "no-store", redirect: "error" });
    if (!response.ok) return undefined;
    const data = await response.json() as {
      code?: string; distances?: Array<Array<number | null>>;
      sources?: Array<{distance?: number}>; destinations?: Array<{distance?: number}>;
      fallback_speed_cells?: Array<unknown>;
    };
    const distances = data.distances?.[0];
    const waypoints = [...(data.sources ?? []), ...(data.destinations ?? [])];
    if (data.code !== "Ok" || data.fallback_speed_cells?.length ||
        !Array.isArray(distances) || data.distances?.length !== 1 || distances.length !== local.points.length ||
        data.sources?.length !== 1 || data.destinations?.length !== local.points.length ||
        waypoints.some(w => typeof w.distance !== "number" || !Number.isFinite(w.distance) || w.distance < 0 || w.distance > 150) ||
        distances.some(d => typeof d !== "number" || !Number.isFinite(d) || d < 0)) return undefined;
    // OSRM gives fractional metres. Round up to integer metres, then retain
    // the existing raw-km eligibility and tenth-km billing logic.
    return Math.ceil(Math.max(...distances as number[])) / 1000;
  } catch { return undefined; }
}

async function resolveOsrmDistance(address: string, base: string): Promise<number | undefined> {
  const local = localRoutePoints(address);
  if (!local) return undefined;
  const cacheKey = createHash("sha256").update("osrm:" + base + ":" + local.key).digest("hex");
  const cached = distanceCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.km ?? undefined;
  const pending = roadInFlight.get(cacheKey);
  if (pending) return pending;
  const request = osrmDrivingKm(local, base);
  roadInFlight.set(cacheKey, request);
  try {
    const km = await request;
    if (distanceCache.size >= 500) distanceCache.delete(distanceCache.keys().next().value!);
    distanceCache.set(cacheKey, {expiresAt: Date.now() + (km === undefined ? 5000 : DISTANCE_CACHE_TTL_MS), km: km ?? null});
    return km;
  } finally { roadInFlight.delete(cacheKey); }
}

export async function resolveDeliveryDistanceKm(address: string | undefined): Promise<number | undefined> {
  if (!address || address.length > 200) return undefined;
  const osrm = process.env.DELIVERY_OSRM_URL?.trim();
  if (osrm) return resolveOsrmDistance(address, osrm);
  const googleKey = process.env.DELIVERY_DISTANCE_API_KEY?.trim();
  if (!googleKey) {
    if (process.env.DELIVERY_ROAD_SNAPSHOT !== "off") return offlineRoadKm(address);
    return process.env.DELIVERY_ESTIMATE_FALLBACK === "off" ? undefined : localEstimatedKm(address);
  }
  const normalized = building(routingAddress(address));
  if (!normalized) return undefined;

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
    return (meters as number) / 1000;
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
  // Existing fee bands are configured in tenths; compare raw km for coverage,
  // but bill in the next tenth when crossing a band boundary (e.g. 6.001 -> 6.1).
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
  roadInFlight.clear();
}
