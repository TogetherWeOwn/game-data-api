// PlayStation Store response parsers. Pure: JSON in, NormalizedOffers out.

import { discountPercent, displayPriceToMinor, isValidMinor } from "../money";
import type { FetchRequest, NormalizedOffer, OfferKind, ParseResult } from "../types";
import { gridRequest, parseKey, psnRegion, PSN_GRID_MAX_OFFSET, PSN_GRID_MAX_PAGE, PSN_PRODUCT_ID, type PsnRegion } from "./plan";

// ---- response shapes (only the fields we read) ----------------------------

interface GridPrice {
  basePrice?: string | null;
  discountedPrice?: string | null;
  discountText?: string | null;
  isFree?: boolean | null;
  isTiedToSubscription?: boolean | null;
  serviceBranding?: string[] | null;
  upsellServiceBranding?: string[] | null;
  upsellText?: string | null;
}

interface GridProduct {
  id: string;
  name: string;
  storeDisplayClassification?: string | null;
  price?: GridPrice | null;
}

interface GridResponse {
  data?: {
    categoryGridRetrieve?: {
      products?: GridProduct[] | null;
      pageInfo?: { offset: number; size: number; totalCount: number; isLast: boolean } | null;
    } | null;
  } | null;
}

interface CtaPrice {
  basePrice?: string | null;
  basePriceValue?: number | null;
  discountedPrice?: string | null;
  discountedValue?: number | null;
  currencyCode?: string | null;
  endTime?: string | null;
  discountText?: string | null;
  isFree?: boolean | null;
  isTiedToSubscription?: boolean | null;
  serviceBranding?: string[] | null;
  upsellText?: string | null;
}

interface Cta {
  type: string;
  price?: CtaPrice | null;
}

interface ProductResponse {
  data?: {
    productRetrieve?: {
      id: string;
      name: string;
      concept?: { id: string } | null;
      webctas?: Cta[] | null;
    } | null;
  } | null;
}

// ---- helpers --------------------------------------------------------------

const DLC_CLASSES = new Set([
  "ADD_ON_PACK", "SEASON_PASS", "CHARACTER", "MAP", "LEVEL", "VEHICLE", "COSTUME",
  "SOUNDTRACK", "THEME", "AVATAR", "UPGRADE", "EXPANSION",
]);

export function kindFromClassification(c: string | null | undefined): OfferKind {
  switch (c) {
    case "FULL_GAME":
      return "game";
    case "PREMIUM_EDITION":
      return "edition";
    case "GAME_BUNDLE":
      return "bundle";
    case "VIRTUAL_CURRENCY":
      return "currency";
    default:
      return c && DLC_CLASSES.has(c) ? "dlc" : "other";
  }
}

/** Titles longer than this are malformed, not games. */
export const MAX_TITLE = 300;
const MAX_EDITION_TAIL = 120;
const EDITION_RE = /[-–:]?\s*((?:[\p{L}\p{N}'’&]+\s+){0,4}(?:Edition|Bundle|Collection|Pack))\s*$/iu;

/** Edition label from the product name, e.g. "Digital Deluxe Edition". */
export function editionFromName(name: string, kind: OfferKind): string | undefined {
  if (kind !== "edition" && kind !== "bundle" && kind !== "game") return undefined;
  // Only the tail can hold the label; bounding it keeps the regex linear in practice.
  const m = EDITION_RE.exec(name.replace(/\s+/g, " ").trim().slice(-MAX_EDITION_TAIL));
  return m ? m[1].trim() : kind === "game" ? "Standard" : undefined;
}

/** Title id shared by every edition of a game, e.g. "PPSA19249_00". */
export function groupIdFromProductId(productId: string): string | undefined {
  return productId.split("-")[1];
}

export function productUrl(r: PsnRegion, productId: string): string {
  return `https://store.playstation.com/${r.locale.toLowerCase()}/product/${productId}`;
}

/** `-75%`, `–50 %` (de, en dash + NBSP) → 75. */
function parseDiscountText(t: string | null | undefined): number | undefined {
  if (!t) return undefined;
  const m = /(\d{1,3})\s*%/.exec(t.replace(/ /g, " "));
  return m ? Number(m[1]) : undefined;
}

/**
 * The API's `*Value` fields are ISO minor units in every region we read
 * (USD 6999 = $69.99; JPY 9900 = ¥9,900; KRW 79000 = 79,000원; all eight
 * currencies checked against live product pages). A display with an amount
 * must be a valid price in the region's currency and show exactly the same
 * amount: there is no rescaling, so a foreign or contradicting display
 * ("R$0.13" beside USD 1299) rejects the amount.
 */
export function valueToMinor(value: unknown, display: string | null | undefined, currency: string): number | null {
  if (!isValidMinor(value)) return null;
  // A label with no amount ("Free", "Included") neither confirms nor contradicts.
  if (!display || !/\d/.test(display)) return value;
  return displayIn(display, currency) === value ? value : null;
}

/** A store amount from its numeric field when present (cross-checked against
 * the display), else from the validated display string; null when neither. */
function amount(value: unknown, display: string | null | undefined, currency: string): number | null {
  return value === undefined || value === null ? displayIn(display, currency) : valueToMinor(value, display, currency);
}

/** The exact currency tokens a region's display prices carry, so a foreign
 * price string ("R$", "A$" beside USD) is never read as the region's currency. */
const CURRENCY_MARKS: Record<string, readonly string[]> = {
  USD: ["$"], CAD: ["$", "C$", "CA$"], AUD: ["$", "A$", "AU$"], BRL: ["R$"], GBP: ["£"], EUR: ["€"],
  JPY: ["¥", "円", "￥"], KRW: ["₩", "원", "￦"],
};

function displayIn(display: string | null | undefined, currency: string): number | null {
  if (!display || display.length > 40) return null;
  // Everything but digits, separators and spaces is the currency token.
  const token = display.replace(/[\d.,'\s]/g, "");
  if (!CURRENCY_MARKS[currency]?.includes(token)) return null;
  return displayPriceToMinor(display, currency);
}

/** Map a subscription CTA to our availability label. */
function subscriptionLabel(service: string | undefined, upsellText: string | null | undefined): string | undefined {
  const text = upsellText ?? "";
  switch (service) {
    case "PS_PLUS":
      if (/premium/i.test(text)) return "PS_PLUS_PREMIUM";
      if (/extra/i.test(text)) return "PS_PLUS_EXTRA";
      if (/essential/i.test(text)) return "PS_PLUS_ESSENTIAL";
      return "PS_PLUS";
    case "EA_ACCESS":
      return "EA_PLAY";
    case "GTA_PLUS":
      return "GTA_PLUS";
    case "UBISOFT_PLUS":
      return "UBISOFT_PLUS";
    default:
      return service && service !== "NONE" ? service : undefined;
  }
}

// ---- grid -----------------------------------------------------------------

/**
 * Grid prices are display strings only (no currency code, no sale end, no
 * member price), so the currency comes from the region. Catalog inclusion is
 * read only from unambiguous English tier words; `upsellText` is localised
 * and "Premium" also marks 1-hour trials, so product reads are authoritative.
 */
function gridSubscriptions(p: GridPrice): string[] | undefined {
  const service = p.upsellServiceBranding?.find((s) => s !== "NONE");
  const text = (p.upsellText ?? "").trim();
  if (!service) return undefined;
  if (service === "PS_PLUS" && text === "Extra") return ["PS_PLUS_EXTRA"];
  if (text === "Included") {
    const label = subscriptionLabel(service, "");
    return label ? [label] : undefined;
  }
  return undefined;
}

/**
 * The grid's members-only signal. Exactly `["NONE"]` means no member upsell,
 * so no member price. A PS Plus upsell that is not a catalog tier ("Extra",
 * "Premium", "Included") is a member discount whose amount only the product
 * read has. Anything else says nothing.
 */
function memberUpsell(p: GridPrice): "none" | "discount" | undefined {
  const b = p.upsellServiceBranding;
  if (Array.isArray(b) && b.length === 1 && b[0] === "NONE") return "none";
  if (b?.includes("PS_PLUS") && !/^(Extra|Premium|Essential|Included)$/i.test((p.upsellText ?? "").trim())) return "discount";
  return undefined;
}

function gridOffer(r: PsnRegion, p: GridProduct): NormalizedOffer | null {
  const price = p.price;
  if (!price || typeof p.name !== "string" || p.name.length > MAX_TITLE) return null;
  const kind = kindFromClassification(p.storeDisplayClassification);
  const isFree = price.isFree === true;
  // A free flag stands only when no shown amount contradicts it.
  if (isFree && !(freeDisplay(price.basePrice, r.currency) && freeDisplay(price.discountedPrice, r.currency))) return null;
  const base = isFree ? 0 : displayIn(price.basePrice, r.currency);
  const now = isFree ? 0 : displayIn(price.discountedPrice, r.currency);
  // Foreign, malformed or inverted (sale above base) amounts are never clamped into a price.
  if (base === null || now === null || now > base) return null;
  const offer: NormalizedOffer = {
    store: "psn",
    storeProductId: p.id,
    storeGroupId: groupIdFromProductId(p.id),
    title: p.name.trim(),
    edition: editionFromName(p.name, kind),
    kind,
    region: r.region,
    currency: r.currency,
    priceMinor: now,
    basePriceMinor: base,
    discountPercent: parseDiscountText(price.discountText) ?? discountPercent(now, base),
    isFree: isFree || (base === 0 && now === 0),
    url: productUrl(r, p.id),
  };
  const subs = gridSubscriptions(price);
  if (subs) offer.subscriptions = subs;
  const upsell = memberUpsell(price);
  if (upsell) offer.memberUpsell = upsell;
  if (offer.edition === undefined) delete offer.edition;
  return offer;
}

function unpricedOffer(r: PsnRegion, id: string, name: unknown, kind: OfferKind): NormalizedOffer | null {
  if (typeof name !== "string" || name.length > MAX_TITLE) return null;
  return {
    store: "psn",
    storeProductId: id,
    storeGroupId: groupIdFromProductId(id),
    title: name.trim(),
    kind,
    region: r.region,
    currency: r.currency,
    priceMinor: 0,
    basePriceMinor: 0,
    discountPercent: 0,
    isFree: false,
    unpriced: true,
    url: productUrl(r, id),
  };
}

/** A shown label with no amount ("Free", "Kostenlos") or a zero amount. A
 * missing or empty field is not evidence of a free game. */
function freeDisplay(display: string | null | undefined, currency: string): boolean {
  if (typeof display !== "string" || display.trim().length === 0 || display.length > 40) return false;
  return !/\d/.test(display) || displayIn(display, currency) === 0;
}

/** Grid status texts verified on the live store to mean "listed, not for
 * sale". Any other text without an amount proves nothing. */
const UNAVAILABLE_LABELS: ReadonlySet<string> = new Set(["Unavailable"]);

/**
 * The grid's explicit "listed, not for sale" state: not free, and the same
 * status text ("Unavailable") in both price fields with no amount. Anything
 * else without an amount is a malformed entry, not evidence the price is gone.
 */
function isListedUnavailable(p: GridProduct): boolean {
  const pr = p.price;
  if (!pr || pr.isFree !== false) return false;
  return typeof pr.basePrice === "string" && pr.basePrice === pr.discountedPrice && UNAVAILABLE_LABELS.has(pr.basePrice.trim());
}

/** Not free, and both price fields are the same unverified text without an
 * amount (a status label in another language, or an error text). */
function isUnknownLabel(p: GridProduct): boolean {
  const pr = p.price;
  if (!pr || pr.isFree !== false) return false;
  return typeof pr.basePrice === "string" && pr.basePrice.trim().length > 0 && pr.basePrice === pr.discountedPrice && !/\d/.test(pr.basePrice);
}

/** Smallest page size we ever request (the canary's); a store-reported size
 * below it would fan out into thousands of requests. */
const PSN_GRID_MIN_PAGE = 100;

/** pageInfo as numbers we can page with, or null when it is not plausible. */
export function validPageInfo(info: unknown): { offset: number; size: number; totalCount: number; isLast: boolean } | null {
  if (typeof info !== "object" || info === null) return null;
  const { offset, size, totalCount, isLast } = info as Record<string, unknown>;
  const int = (n: unknown, lo: number, hi: number): n is number => Number.isSafeInteger(n) && (n as number) >= lo && (n as number) <= hi;
  if (!int(offset, 0, PSN_GRID_MAX_OFFSET) || !int(size, PSN_GRID_MIN_PAGE, PSN_GRID_MAX_PAGE)) return null;
  if (!int(totalCount, 0, 1_000_000) || typeof isLast !== "boolean") return null;
  return { offset, size, totalCount, isLast };
}

export function parseGrid(key: string, body: unknown): ParseResult {
  const k = parseKey(key);
  if (k.type !== "grid") throw new Error(`not a grid key: ${key}`);
  const r = psnRegion(k.region);
  const grid = (body as GridResponse)?.data?.categoryGridRetrieve;
  // A page never holds more than we asked for; anything past that is not read.
  const products = Array.isArray(grid?.products) ? grid.products.slice(0, PSN_GRID_MAX_PAGE) : [];
  const offers: NormalizedOffer[] = [];
  const rejected: { productId: string; reason: string }[] = [];
  let seen = 0;
  for (const p of products) {
    if (typeof p?.id !== "string") continue;
    seen++;
    if (!PSN_PRODUCT_ID.test(p.id)) {
      rejected.push({ productId: p.id.slice(0, 64), reason: "bad_product_id" });
      continue;
    }
    if (typeof p.price !== "object" || p.price === null) {
      // No price object says nothing about the price: keep the last one.
      rejected.push({ productId: p.id, reason: "no_price_object" });
      continue;
    }
    if (isListedUnavailable(p)) {
      // Listed without a price ("Unavailable", catalog-only): say so, so an
      // earlier price does not linger as if it were current.
      const u = unpricedOffer(r, p.id, p.name, kindFromClassification(p.storeDisplayClassification));
      if (u) offers.push(u);
      else rejected.push({ productId: p.id, reason: "bad_title" });
      continue;
    }
    if (isUnknownLabel(p)) {
      // Neither a price nor a verified state: nothing is written and nothing
      // is confirmed, so the last price stays and ages to stale on its own.
      seen--;
      continue;
    }
    const o = gridOffer(r, p);
    if (o) offers.push(o);
    else rejected.push({ productId: p.id, reason: "unparsed_grid_price" });
  }
  const next: FetchRequest[] = [];
  const info = validPageInfo(grid?.pageInfo);
  // Only page 1 fans out, so re-parsing later pages never duplicates requests.
  if (info && k.offset === 0 && info.offset === 0 && !info.isLast) {
    const end = Math.min(info.totalCount, PSN_GRID_MAX_OFFSET);
    for (let offset = info.size; offset < end; offset += info.size) {
      next.push(gridRequest(r.region, k.categoryId, offset, { size: info.size, sort: k.sort }));
    }
  }
  return { offers, next, seen, parsed: offers.length, rejected };
}

// ---- product --------------------------------------------------------------

const TRIAL_RE = /TRIAL/;

/** The store's `endTime` (epoch ms as a string): a plausible date, else null. */
function epochMs(v: unknown): number | null {
  const n = typeof v === "string" && /^\d{1,15}$/.test(v) ? Number(v) : typeof v === "number" ? v : NaN;
  // 2000-01-01 .. 2100-01-01
  return Number.isSafeInteger(n) && n >= 946_684_800_000 && n < 4_102_444_800_000 ? n : null;
}

/** Hints from the grid entry the product read was triggered by. */
export interface ProductHint {
  kind?: OfferKind;
  edition?: string;
}

/** CTA types that sell the product outright (verified on live product pages). */
const PURCHASE_CTAS: ReadonlySet<string> = new Set(["ADD_TO_CART", "PREORDER"]);
/** The CTA carrying the PS Plus member price. */
const MEMBER_CTA = "UPSELL_PS_PLUS_DISCOUNT";

/** At most this many CTAs on one product; more is not a product page we read. */
const MAX_CTAS = 20;

export function parseProduct(key: string, body: unknown, hint: ProductHint = {}, nowMs = Date.now()): ParseResult {
  const k = parseKey(key);
  if (k.type !== "product") throw new Error(`not a product key: ${key}`);
  const r = psnRegion(k.region);
  const prod = (body as ProductResponse)?.data?.productRetrieve;
  if (!prod) return { offers: [], next: [], seen: 1, parsed: 0 };
  // The answer must be about the product we asked for: a mismatched id
  // would otherwise write this price onto another product.
  if (prod.id !== k.productId || !PSN_PRODUCT_ID.test(prod.id) || typeof prod.name !== "string" || prod.name.length > MAX_TITLE) {
    return { offers: [], next: [], seen: 1, parsed: 0, rejected: [{ productId: k.productId, reason: "product_id_mismatch" }] };
  }
  // Only a complete, well-formed CTA list can show there is nothing to buy;
  // a missing, malformed or oversized one is rejected so the last price stays.
  const ctas = prod.webctas;
  if (
    !Array.isArray(ctas) ||
    ctas.length > MAX_CTAS ||
    !ctas.every((c) => typeof c === "object" && c !== null && typeof c.type === "string" && (c.price === undefined || c.price === null || typeof c.price === "object"))
  ) {
    return { offers: [], next: [], seen: 1, parsed: 0, rejected: [{ productId: k.productId, reason: "malformed_ctas" }] };
  }

  const reject = (reason: string): ParseResult => ({ offers: [], next: [], seen: 1, parsed: 0, rejected: [{ productId: k.productId, reason }] });
  // A partial answer (GraphQL errors beside data) may be missing exactly the
  // prices we read: never taken as the product's state.
  const errors = (body as { errors?: unknown }).errors;
  if (Array.isArray(errors) && errors.length > 0) return reject("graphql_errors");

  // Every CTA must be a purchase or an upsell we know; anything else could be
  // the real purchase option under a new name.
  if (ctas.some((c) => !PURCHASE_CTAS.has(c.type) && !c.type.startsWith("UPSELL_"))) return reject("unrecognized_cta");
  const purchases = ctas.filter((c) => PURCHASE_CTAS.has(c.type));
  if (purchases.length === 0) {
    // A complete list with no purchase option (catalog-only, not released):
    // listed without a price.
    const u = unpricedOffer(r, prod.id, prod.name, hint.kind ?? "other");
    return { offers: u ? [u] : [], next: [], seen: 1, parsed: u ? 1 : 0 };
  }
  // A purchase CTA must carry a complete outright price: not tied to a
  // subscription, no service branding. An incomplete one is unknown, not "no price".
  const outright = purchases[0]!;
  if (
    !purchases.every((c) => c.price && !c.price.isTiedToSubscription && (c.price.serviceBranding ?? ["NONE"]).every((b) => b === "NONE"))
  ) {
    return reject("incomplete_purchase_cta");
  }
  const p = outright.price!;
  const currency = (p.currencyCode ?? r.currency).toUpperCase();
  if (p.isFree === true) {
    // Free only when no amount says otherwise.
    const values = [p.basePriceValue, p.discountedValue].every((v) => v === undefined || v === null || v === 0);
    if (!values || !freeDisplay(p.basePrice, currency) || !freeDisplay(p.discountedPrice, currency)) return reject("free_with_price");
  }
  const base = p.isFree === true ? 0 : amount(p.basePriceValue, p.basePrice, currency);
  // No discounted amount at all is "not discounted" only when nothing claims a discount.
  const now =
    (p.discountedValue === undefined || p.discountedValue === null) && !p.discountedPrice
      ? p.discountText
        ? null
        : base
      : p.isFree === true
        ? 0
        : amount(p.discountedValue, p.discountedPrice, currency);
  if (base === null || now === null || currency !== r.currency || now > base) return reject("invalid_amount");
  const kind = hint.kind ?? "other";

  const offer: NormalizedOffer = {
    store: "psn",
    storeProductId: prod.id,
    storeGroupId: groupIdFromProductId(prod.id),
    title: prod.name.trim(),
    kind,
    region: r.region,
    currency,
    priceMinor: now,
    basePriceMinor: base,
    discountPercent: parseDiscountText(p.discountText) ?? discountPercent(now, base),
    isFree: p.isFree === true || (base === 0 && now === 0),
    url: productUrl(r, prod.id),
  };
  const edition = hint.edition ?? editionFromName(prod.name, kind);
  if (edition) offer.edition = edition;
  const saleEnd = epochMs(p.endTime);
  if (saleEnd !== null && now < base) offer.saleEndsAt = new Date(saleEnd).toISOString();

  // PS Plus member discount. Cleared only when the page shows none, or shows
  // one that has ended; one we cannot read (no price object, no amount, no
  // branding, another currency) is unknown, and the stored one is kept.
  let memberUnknown = false;
  for (const c of ctas) {
    if (c.type !== MEMBER_CTA) continue;
    const cp = c.price;
    const cur = cp?.currencyCode ? cp.currencyCode.toUpperCase() : currency;
    const member = cp ? amount(cp.discountedValue, cp.discountedPrice, currency) : null;
    if (!cp || cur !== currency || member === null || !cp.serviceBranding?.includes("PS_PLUS") || cp.isTiedToSubscription) {
      memberUnknown = true;
      continue;
    }
    // A member "discount" no lower than the public price is no member price.
    if (member >= now) continue;
    const memberEnd = epochMs(cp.endTime);
    if (memberEnd !== null && memberEnd <= nowMs) continue;
    offer.subscriptionPriceMinor = member;
    offer.subscriptionProgram = "PS_PLUS";
    if (memberEnd !== null) offer.subscriptionPriceEndsAt = new Date(memberEnd).toISOString();
    break;
  }
  if (offer.subscriptionPriceMinor === undefined && memberUnknown) offer.memberUpsell = "discount";

  const subs = new Set<string>();
  for (const c of ctas) {
    if (c.type === MEMBER_CTA || PURCHASE_CTAS.has(c.type) || !c.price || TRIAL_RE.test(c.type)) continue;
    const service = c.price.serviceBranding?.find((s) => s !== "NONE");
    if (!service) continue;
    const cp = c.price;
    // Included in a subscription catalog (PS Plus Extra/Premium, EA Play...).
    if (cp.isTiedToSubscription && amount(cp.discountedValue, cp.discountedPrice, currency) === 0) {
      const label = subscriptionLabel(service, cp.upsellText);
      if (label) subs.add(label);
    }
  }
  if (subs.size) offer.subscriptions = [...subs].sort();
  return { offers: [offer], next: [], seen: 1, parsed: 1 };
}

/** Dispatch on the request key. */
export function parsePsn(key: string, body: unknown, hint?: ProductHint): ParseResult {
  return parseKey(key).type === "grid" ? parseGrid(key, body) : parseProduct(key, body, hint);
}

// ---- block detection ------------------------------------------------------

export type ResponseClass = "ok" | "blocked" | "empty" | "broken";

/**
 * Classify a raw response (pipeline §4 signals).
 * - blocked: 403/429/503, Akamai "Access Denied", captcha/challenge, login redirect
 * - broken: the API rejected our request shape (retired persisted-query hash,
 *   CSRF guard, GraphQL errors), an unexpected redirect or envelope — a code
 *   fix, not a back-off
 * - empty: the store says the page or product has nothing (total 0, offset
 *   past the end, productRetrieve null)
 */
export function classifyResponse(status: number, body: string, location?: string): ResponseClass {
  // Status and redirects first: a block page is never parsed as data.
  if (status === 403 || status === 429 || status === 503) return "blocked";
  if (status >= 300 && status < 400) {
    return location && /\/(signin|login)\b|my\.account\.sony\.com|captcha|challenge/i.test(location) ? "blocked" : "broken";
  }
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    // HTML or text: only block pages and challenges land here.
    if (/Access Denied|Reference\s*(?:&#32;)?(?:&#35;|#)|captcha|challenge-platform|cf-chl-|datadome|px-captcha/i.test(body.slice(0, 20_000))) {
      return "blocked";
    }
    return "broken";
  }
  if (typeof json !== "object" || json === null || Array.isArray(json)) return "broken";
  const { data, errors } = json as { data?: unknown; errors?: unknown };
  if (Array.isArray(errors) && errors.length > 0) {
    const messages = errors
      .slice(0, 5)
      .map((e) => (typeof e === "object" && e !== null && typeof (e as { message?: unknown }).message === "string" ? (e as { message: string }).message.slice(0, 200) : ""));
    if (messages.some((m) => /not whitelisted|Cross-Site Request Forgery|PersistedQueryNotFound/i.test(m))) return "broken";
    if (typeof data !== "object" || data === null) return "broken";
  }
  if (status >= 400) return "broken";
  if (typeof data !== "object" || data === null || Array.isArray(data)) return "broken";
  const d = data as Record<string, unknown>;
  if ("categoryGridRetrieve" in d) {
    const grid = d.categoryGridRetrieve as { products?: unknown; pageInfo?: unknown } | null;
    if (typeof grid !== "object" || grid === null) return "broken";
    if (Array.isArray(grid.products) && grid.products.length > 0) return "ok";
    // Empty only when the store itself says the listing has nothing. Any other
    // empty page with usable paging goes to the parser, which checks it
    // against the request: a page past a shrunken listing is nothing to write,
    // and one under a positive total is the "prices vanished" block signal
    // (pipeline §4). Without usable paging it is that signal outright.
    if ((grid.pageInfo as { totalCount?: unknown } | null | undefined)?.totalCount === 0) return "empty";
    return validPageInfo(grid.pageInfo) === null ? "blocked" : "ok";
  }
  if ("productRetrieve" in d) return d.productRetrieve ? "ok" : "empty";
  return "broken";
}
