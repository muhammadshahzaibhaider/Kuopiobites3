import { createHash } from "node:crypto";
import type { CartLine, DeliveryRule, MenuItem, Settings } from "./lib/types";

const ORIGIN = "Jalkasenkatu 7, 70820 Kuopio, Finland";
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

// Compare complete labels conservatively. A street, postal district or nearby
// house returned for a successful route is insufficient for a delivery quote.
function sameLabel(actual: string, expected: string): boolean {
  const normalize = (label: string) => label.normalize("NFC").toLowerCase()
    .replace(/[–—]/g, "-").replace(/[\s,]+/g, " ").trim().replace(/ suomi$/, " finland");
  return normalize(actual) === normalize(expected);
}

export async function resolveDeliveryRoute(address?: string): Promise<DeliveryRoute> {
  const building = deliveryBuilding(address);
  if (!building) return { status: "address" };
  const key = process.env.DELIVERY_DISTANCE_API_KEY?.trim();
  if (!key) return unavailable;
  const cacheKey = createHash("sha256").update(building.toLowerCase()).digest("hex");
  const pending = pendingRoutes.get(cacheKey);
  if (pending) return pending;
  if (pendingRoutes.size >= 500) return unavailable;
  const lookup = googleDrivingKm(building, key);
  pendingRoutes.set(cacheKey, lookup);
  try {
    return await lookup;
  } finally {
    pendingRoutes.delete(cacheKey);
  }
}

async function googleDrivingKm(address: string, key: string): Promise<DeliveryRoute> {
  try {
    const url = new URL("https://maps.googleapis.com/maps/api/distancematrix/json");
    url.searchParams.set("origins", ORIGIN);
    url.searchParams.set("destinations", address);
    url.searchParams.set("mode", "driving");
    url.searchParams.set("units", "metric");
    url.searchParams.set("language", "en");
    url.searchParams.set("region", "fi");
    url.searchParams.set("key", key);
    const response = await fetch(url, { signal: AbortSignal.timeout(3500), cache: "no-store", redirect: "error" });
    if (!response.ok) return unavailable;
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
        typeof meters !== "number" || !Number.isSafeInteger(meters) || meters < 0) return unavailable;
    if (!sameLabel(json.origin_addresses![0], ORIGIN)) return unavailable;
    if (!sameLabel(json.destination_addresses![0], address)) return { status: "mismatch" };
    return { status: "verified", km: meters / 1000 };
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
