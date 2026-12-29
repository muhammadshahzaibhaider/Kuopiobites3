export type Tag = "veg" | "spicy" | "popular";
export type Lang = "en" | "fi";

export interface PriceVariant {
  label: string;
  value: number;
}

export interface ModOption {
  /** Canonical raw label sent in CartLine.options and validated by the API. */
  label: string;
  labelFi?: string;
  labelEn?: string;
  price: number;
}

export interface ModGroup {
  id: string;
  name: string;
  nameFi?: string;
  nameEn?: string;
  type: "single" | "multi";
  required?: boolean;
  min?: number;
  exact?: number;
  max?: number;
  options: ModOption[];
  perVariantExtra?: number[];
  hint?: string;
}

export interface Availability {
  days?: number[]; // 0=Sun..6=Sat; item sold only on these days
  mode?: "normal" | "preorder_only";
  preorderCutoff?: { day: number; time: string };
  leadTimeHours?: number;
}

export interface MenuItem {
  id: string;
  cat: string;
  name: string;
  nameFi?: string;
  desc?: string;
  descFi?: string;
  prices: PriceVariant[];
  tags?: Tag[];
  mods?: ModGroup[];
  availability?: Availability;
  /** several items can point at one photo file (size/meal variants) */
  imageKey?: string;
  /** optional persisted image reference for custom/live menu items */
  imageUrl?: string;
  /** Estimated raw weight of one sellable unit, used by server-side delivery rules. */
  weightKg?: number;
  /** Manager-only catalog flag. Public menu reads omit archived rows. */
  archived?: boolean;
  /** Add-ons (e.g. Shami Kebab) stay out of category/whole-menu % deals unless the offer lists this id. */
  excludeFromCategoryOffers?: boolean;
}

export interface Category {
  id: string;
  title: string; // Finnish
  en?: string; // English
}

export interface CartLine {
  key: string;
  itemId: string;
  name: string;
  variantLabel: string;
  qty: number;
  unitPrice: number;
  options: string[];
  img?: string;
  preorder?: { date: string; time: string };
  note?: string;
  pizza?: {
    sizeLabel: string;
    included: string[];
    extras: { label: string; count: number }[];
    builder?: boolean;
  };
}

export type OrderStatus =
  | "placed"
  | "accepted"
  | "preparing"
  | "ready"
  | "completed"
  | "cancelled";

export interface Order {
  id: string;
  createdAt: number;
  type: "pickup" | "delivery";
  customer: { name: string; email: string; phone: string };
  address?: string;
  note?: string;
  lines: CartLine[];
  subtotal: number;
  deliveryFee: number;
  discount?: { title: string; amount: number; offerId?: string; freeDelivery?: boolean };
  total: number;
  vat: number;
  scheduled?: { date: string; time: string };
  statusOverride?: OrderStatus;
  /** Present on API payloads (`withStatus`). Kitchen UI must not ignore this. */
  status?: OrderStatus;
  refunded?: boolean;
  loyaltyReward?: boolean;
  paymentStatus?: "pending" | "paid" | "failed" | "refunded" | "demo_paid";
  paymentId?: string;
  checkoutSessionId?: string;
  /** Server-stored estimated ready time in epoch milliseconds. */
  estimatedReadyAt?: number;
  userId: string;
}

export interface Reservation {
  id: string;
  date: string; // YYYY-MM-DD
  time: string; // HH:MM
  party: number;
  name: string;
  phone: string;
  email?: string;
  note?: string;
  createdAt: number;
  status?: "pending" | "accepted" | "declined";
}

export interface User {
  id: string;
  name: string;
  email: string;
  pass: string;
  phone?: string;
  addresses: string[];
  marketing: boolean;
  lang?: Lang;
  createdAt: number;
  orderCount?: number;
  lifetimeSpend?: number;
  /** Item ids saved by this customer; optional for migration-safe old records. */
  favorites?: string[];
}

export type DayHours = { open: string; close: string } | null;
export type Hours = Record<number, DayHours>; // 0=Sun .. 6=Sat

export interface AvailState {
  off?: boolean; // off until turned back on
  offToday?: string; // helsinki date string; auto-resets next day
}

export interface Offer {
  id: string;
  type: "percent" | "fixed" | "override" | "bundle" | "freeItem" | "freeDelivery";
  value: number;
  scope: {
    itemIds?: string[]; category?: string; categories?: string[]; whole?: boolean; deliveryOnly?: boolean;
    minDistanceKm?: number; maxDistanceKm?: number; minWeightKg?: number; maxWeightKg?: number;
  };
  minOrder?: number;
  days?: number[];
  start?: string;
  end?: string;
  code?: string;
  maxUses?: number;
  uses?: number;
  banner?: UploadedImg;
  titleEn: string;
  titleFi: string;
  descEn?: string;
  descFi?: string;
  badgeEn?: string;
  badgeFi?: string;
  active: boolean;
  priority: number;
}

export interface SpecialItem {
  id: string;
  itemId: string;
  overridePrice?: number;
  discount?: number; // percent
  imageUrl?: string;
  textEn?: string;
  textFi?: string;
  start?: string;
  end?: string;
  sortOrder: number;
  active: boolean;
}

export interface ToppingMeta {
  en?: string;
  fi?: string;
  priceMed?: number;
  pricePerhe?: number;
}

export interface SpecialCfg {
  itemId: string;
  price?: number;
  percent?: number;
  active: boolean;
  textEn?: string;
  textFi?: string;
  descEn?: string;
  descFi?: string;
  img?: string;
  start?: string;
  end?: string;
  link?: { type: "item" | "cat" | "offer"; id?: string };
}

export interface UploadedImg {
  src: string; // server media key or validated bundled/provider URL
  altEn: string;
  altFi: string;
}

export interface CatMeta {
  img?: string;
  altEn?: string;
  altFi?: string;
  nameFi?: string;
  nameEn?: string;
  hidden?: boolean;
}

export interface DeliveryRule {
  id: string;
  name: string;
  minDistanceKm?: number;
  maxDistanceKm?: number;
  minWeightKg?: number;
  maxWeightKg?: number;
  fee: number;
  active: boolean;
}

export interface Settings {
  paused: boolean;
  hours: Hours;
  deliveryFee: number;
  minOrder: number;
  radiusKm: number;
  /** Fallback estimate for newly created, non-scheduled orders; admin can override per order. */
  readyTimeMinutes: number;
  /** First matching active distance/weight tier wins; empty list uses deliveryFee. */
  deliveryRules: DeliveryRule[];
  vatRate: number;
  toppings: string[];
  special: SpecialCfg;
  blockedSlots: string[];
  blockedDates: string[];
  platforms: { wolt: string; uberEats: string };
  headerLogo: "round" | "mark";
  hideUnavailable: boolean;
  /** When false, customers can only place pickup orders. */
  deliveryEnabled: boolean;
  preorder: {
    enabled: boolean;
    cutoffDay: number; // 6 = Saturday
    cutoffTime: string;
    slots: string[];
    capacity?: number;
    noteEn: string;
    noteFi: string;
  };
  offers: Offer[];
  todaysSpecials: SpecialItem[];
  toppingMeta: Record<string, ToppingMeta>;
  itemImages: Record<string, UploadedImg>;
  offItems: Record<string, AvailState>;
  offCats: Record<string, AvailState>;
  offOptions: Record<string, string[]>; // 'topping', 'dip', `size:${itemId}`, `mod:${itemId}:${groupId}`
  catMeta: Record<string, CatMeta>;
  catOrder: string[];
  audit: { ts: number; who: string; msg: string }[];
  announcement: { enabled: boolean; text: string };
  pauseMessage: string;
  /** 7-order loyalty: admin picks the free item unlocked at streak target. */
  orderStreak: {
    enabled: boolean;
    target: number;
    minimumPaid?: number;
    rewardLimit?: number;
    rewardItemId: string;
    rewardNameEn: string;
    rewardNameFi: string;
  };
}

export interface MenuOverride {
  soldOut?: boolean;
  name?: string;
  prices?: number[];
}

export interface ItemText {
  name?: string;
  desc?: string;
}

export interface Overrides {
  items: Record<string, MenuOverride>;
  order: Record<string, string[]>;
  added?: Record<string, MenuItem[]>;
  cats?: Category[];
  texts?: Partial<Record<Lang, Record<string, ItemText>>>;
}
