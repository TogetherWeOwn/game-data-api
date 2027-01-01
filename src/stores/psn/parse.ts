import { normalizeNumericExternalId } from "../../catalog/model";
import { discountPercent, displayPriceToMinor, isValidMinor } from "../money";
import type { FetchRequest, NormalizedOffer, OfferKind, ParseResult } from "../types";
import {
  gridRequest,
  parseKey,
  psnRegion,
  PSN_GRID_MAX_OFFSET,
  PSN_GRID_MAX_PAGE,
  PSN_PRODUCT_ID,
  type PsnRegion,
} from "./plan";

interface GridPrice {
  basePrice?: string | null;
  discountedPrice?: string | null;
  discountText?: string | null;
  isFree?: boolean | null;
  isTiedToSubscription?: boolean | null;
  serviceBranding?: string[] | null;
  upsellServiceBranding?: unknown;
  upsellText?: unknown;
}

interface GridProduct {
  concept?: { id: string } | null;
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
  upsellText?: unknown;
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

const DLC_CLASSES = new Set([
  "ADD_ON_PACK",
  "SEASON_PASS",
  "CHARACTER",
  "MAP",
  "LEVEL",
  "VEHICLE",
  "COSTUME",
  "SOUNDTRACK",
  "THEME",
  "AVATAR",
  "UPGRADE",
  "EXPANSION",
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

export const MAX_TITLE = 300;
const MAX_EDITION_TAIL = 120;
const EDITION_RE =
  /[-–:]?\s*((?:[\p{L}\p{N}'’&]+\s+){0,4}(?:Edition|Bundle|Collection|Pack))\s*$/iu;

export function editionFromName(name: string, kind: OfferKind): string | undefined {
  if (kind !== "edition" && kind !== "bundle" && kind !== "game") return undefined;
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

/**
 * Only a complete "-100%" confirms a free sale, or "–100 %" as German pages write it. A match inside
 * a longer text such as "-1100%", "-0.100%" or "-100% extra" does not.
 */
const FULL_DISCOUNT = /^[-–−]?100\s*%$/;

function isFullDiscount(text: unknown): boolean {
  return typeof text === "string" && FULL_DISCOUNT.test(text.trim());
}

/** The first percentage in the text. It only cross-checks a paid sale's amounts. */
function parseDiscountText(t: unknown): number | undefined {
  if (typeof t !== "string") return undefined;
  const m = /(\d{1,3})\s*%/.exec(t.replace(/ /g, " "));
  return m ? Number(m[1]) : undefined;
}

/** A number in any script. `\d` finds only 0 to 9 and would take "$７.４９" for words. */
const NUMBER = /\p{N}/u;

/**
 * The API's `*Value` fields are ISO minor units in every region we read
 * (USD 6999 = $69.99; JPY 9900 = ¥9,900; KRW 79000 = 79,000원; all eight
 * currencies checked against live product pages). A display with an amount
 * must be a valid price in the region's currency and show exactly the same
 * amount: there is no rescaling, so a foreign or contradicting display
 * ("R$0.13" beside USD 1299) rejects the amount.
 */
const PSN_ZERO_WORD = /^(?:free|included|gratis|kostenlos|gratuit|無料|무료)$/i;

export function valueToMinor(
  value: unknown,
  display: string | null | undefined,
  currency: string,
): number | null {
  if (!isValidMinor(value)) return null;
  if (value === 0) {
    if (typeof display !== "string") return null;
    const trimmed = display.trim();
    if (trimmed.length === 0) return null;
    return PSN_ZERO_WORD.test(trimmed) || displayIn(trimmed, currency) === 0 ? 0 : null;
  }
  if (!display || !NUMBER.test(display)) return value;
  return displayIn(display, currency) === value ? value : null;
}

function amount(
  value: unknown,
  display: string | null | undefined,
  currency: string,
): number | null {
  return value === undefined || value === null
    ? displayIn(display, currency)
    : valueToMinor(value, display, currency);
}

const CURRENCY_MARKS: Record<string, readonly string[]> = {
  USD: ["$"],
  CAD: ["$", "C$", "CA$"],
  AUD: ["$", "A$", "AU$"],
  BRL: ["R$"],
  GBP: ["£"],
  EUR: ["€"],
  JPY: ["¥", "円", "￥"],
  KRW: ["₩", "원", "￦"],
};

/** Full-width forms of the ASCII characters, as in "¥１，４９９". */
const FULL_WIDTH = /[\uFF01-\uFF5E]/g;

function displayIn(display: string | null | undefined, currency: string): number | null {
  if (!display || display.length > 40) return null;
  const text = display.replace(FULL_WIDTH, (char) => char.normalize("NFKC"));
  const token = text.replace(/[\d.,'\s]/g, "");
  if (!CURRENCY_MARKS[currency]?.includes(token)) return null;
  return displayPriceToMinor(text, currency);
}

/** Text without an amount, such as "Included", is in every currency. */
const shownIn = (display: unknown, currency: string) =>
  display == null ||
  (typeof display === "string" && (!NUMBER.test(display) || displayIn(display, currency) !== null));

/** The store's JSON is not checked, so a code can be any type. */
const codeIs = (code: unknown, currency: string) =>
  code == null || (typeof code === "string" && code.toUpperCase() === currency);

function subscriptionLabel(
  service: string | undefined,
  upsellText: string | null | undefined,
): string | undefined {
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

const isText = (value: unknown): value is string | null | undefined =>
  value == null || typeof value === "string";

const isServices = (value: unknown): value is string[] | null | undefined =>
  value == null || (Array.isArray(value) && value.every((service) => typeof service === "string"));

const isSoundTierPrice = (price: CtaPrice, currency: string) =>
  codeIs(price.currencyCode, currency) &&
  shownIn(price.basePrice, currency) &&
  shownIn(price.discountedPrice, currency) &&
  typeof (price.basePriceValue ?? 0) === "number" &&
  typeof (price.isFree ?? false) === "boolean" &&
  typeof (price.isTiedToSubscription ?? false) === "boolean" &&
  isText(price.discountText) &&
  isText(price.endTime) &&
  isServices(price.serviceBranding);

/** What a grid price says about memberships. Malformed data says nothing. */
function gridUpsell({ upsellServiceBranding: services, upsellText: text }: GridPrice) {
  return isServices(services) && isText(text)
    ? { services: services ?? [], text: (text ?? "").trim() }
    : { services: [], text: "" };
}

/**
 * Grid prices are display strings only (no currency code, no sale end, no
 * member price), so the currency comes from the region. Catalog inclusion is
 * read only from unambiguous English tier words; `upsellText` is localised
 * and "Premium" also marks 1-hour trials, so product reads are authoritative.
 */
function gridSubscriptions(p: GridPrice, currency: string): string[] | undefined {
  const { services, text } = gridUpsell(p);
  const service = services.find((s) => s !== "NONE");
  if (!service || !isSoundTierPrice(p, currency)) return undefined;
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
  const { services, text } = gridUpsell(p);
  if (services.length === 1 && services[0] === "NONE") return "none";
  if (services.includes("PS_PLUS") && !/^(Extra|Premium|Essential|Included)$/i.test(text))
    return "discount";
  return undefined;
}

function gridOffer(
  r: PsnRegion,
  p: GridProduct,
): NormalizedOffer | "unconfirmed_free_price" | null {
  const price = p.price;
  if (!price || typeof p.name !== "string" || p.name.length > MAX_TITLE) return null;
  const kind = kindFromClassification(p.storeDisplayClassification);
  const isFree = price.isFree === true;
  if (
    isFree &&
    !(freeDisplay(price.basePrice, r.currency) && freeDisplay(price.discountedPrice, r.currency))
  )
    return null;
  const base = isFree ? 0 : displayIn(price.basePrice, r.currency);
  const now = isFree ? 0 : displayIn(price.discountedPrice, r.currency);
  if (base === null || now === null || now > base) return null;
  const statedPct = parseDiscountText(price.discountText);
  if (!isFree) {
    if (now === 0 && (base === 0 || !isFullDiscount(price.discountText)))
      return "unconfirmed_free_price";
    if (now > 0 && statedPct === 100) return null;
  }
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
  const conceptId = normalizeNumericExternalId(p.concept?.id);
  if (conceptId) offer.psnConceptId = conceptId;
  const subs = gridSubscriptions(price, r.currency);
  if (subs) offer.subscriptions = subs;
  const upsell = memberUpsell(price);
  if (upsell) offer.memberUpsell = upsell;
  if (offer.edition === undefined) delete offer.edition;
  return offer;
}

function unpricedOffer(
  r: PsnRegion,
  id: string,
  name: unknown,
  kind: OfferKind,
): NormalizedOffer | null {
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

/** A number, a currency symbol, or the yen or won sign on its own: a price, even one that cannot be read. */
const PRICE_SIGN = /[\p{N}\p{Sc}]|(?<!\p{L})[円원](?!\p{L})/u;

/** A zero with no price beside it. */
function isUnshownZero(value: unknown, display: unknown): boolean {
  return (
    value === 0 && (display == null || (typeof display === "string" && !PRICE_SIGN.test(display)))
  );
}

function freeDisplay(display: string | null | undefined, currency: string): boolean {
  if (typeof display !== "string" || display.trim().length === 0 || display.length > 40)
    return false;
  return !NUMBER.test(display) || displayIn(display, currency) === 0;
}

/** Grid status texts verified on the live store to mean "listed, not for
 * sale". Any other text without an amount proves nothing. */
const UNAVAILABLE_LABELS: ReadonlySet<string> = new Set(["Unavailable"]);

function isListedUnavailable(p: GridProduct): boolean {
  const pr = p.price;
  if (!pr || pr.isFree !== false) return false;
  return (
    typeof pr.basePrice === "string" &&
    pr.basePrice === pr.discountedPrice &&
    UNAVAILABLE_LABELS.has(pr.basePrice.trim())
  );
}

function isUnknownLabel(p: GridProduct): boolean {
  const pr = p.price;
  if (!pr || pr.isFree !== false) return false;
  return (
    typeof pr.basePrice === "string" &&
    pr.basePrice.trim().length > 0 &&
    pr.basePrice === pr.discountedPrice &&
    !/\d/.test(pr.basePrice)
  );
}

const PSN_GRID_MIN_PAGE = 100;

export function validPageInfo(
  info: unknown,
): { offset: number; size: number; totalCount: number; isLast: boolean } | null {
  if (typeof info !== "object" || info === null) return null;
  const { offset, size, totalCount, isLast } = info as Record<string, unknown>;
  const int = (n: unknown, lo: number, hi: number): n is number =>
    Number.isSafeInteger(n) && (n as number) >= lo && (n as number) <= hi;
  if (!int(offset, 0, PSN_GRID_MAX_OFFSET) || !int(size, PSN_GRID_MIN_PAGE, PSN_GRID_MAX_PAGE))
    return null;
  if (!int(totalCount, 0, 1_000_000) || typeof isLast !== "boolean") return null;
  return { offset, size, totalCount, isLast };
}

export function parseGrid(key: string, body: unknown): ParseResult {
  const k = parseKey(key);
  if (k.type !== "grid") throw new Error(`not a grid key: ${key}`);
  const r = psnRegion(k.region);
  const grid = (body as GridResponse)?.data?.categoryGridRetrieve;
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
      rejected.push({ productId: p.id, reason: "no_price_object" });
      continue;
    }
    if (isListedUnavailable(p)) {
      const u = unpricedOffer(
        r,
        p.id,
        p.name,
        kindFromClassification(p.storeDisplayClassification),
      );
      if (u) offers.push(u);
      else rejected.push({ productId: p.id, reason: "bad_title" });
      continue;
    }
    if (isUnknownLabel(p)) {
      seen--;
      continue;
    }
    const o = gridOffer(r, p);
    if (o === null || typeof o === "string")
      rejected.push({ productId: p.id, reason: o ?? "unparsed_grid_price" });
    else offers.push(o);
  }
  const next: FetchRequest[] = [];
  const info = validPageInfo(grid?.pageInfo);
  if (info && k.offset === 0 && info.offset === 0 && !info.isLast) {
    const end = Math.min(info.totalCount, PSN_GRID_MAX_OFFSET);
    for (let offset = info.size; offset < end; offset += info.size) {
      next.push(gridRequest(r.region, k.categoryId, offset, { size: info.size, sort: k.sort }));
    }
  }
  return { offers, next, seen, parsed: offers.length, rejected };
}

const TRIAL_RE = /TRIAL/;

function epochMs(v: unknown): number | null {
  const n =
    typeof v === "string" && /^\d{1,15}$/.test(v) ? Number(v) : typeof v === "number" ? v : NaN;
  return Number.isSafeInteger(n) && n >= 946_684_800_000 && n < 4_102_444_800_000 ? n : null;
}

export interface ProductHint {
  kind?: OfferKind;
  edition?: string;
}

/** CTA types that sell the product outright (verified on live product pages). */
const PURCHASE_CTAS: ReadonlySet<string> = new Set(["ADD_TO_CART", "PREORDER"]);
/** The CTA carrying the PS Plus member price. */
const MEMBER_CTA = "UPSELL_PS_PLUS_DISCOUNT";

const MAX_CTAS = 20;

export function parseProduct(
  key: string,
  body: unknown,
  hint: ProductHint = {},
  nowMs = Date.now(),
): ParseResult {
  const k = parseKey(key);
  if (k.type !== "product") throw new Error(`not a product key: ${key}`);
  const r = psnRegion(k.region);
  const prod = (body as ProductResponse)?.data?.productRetrieve;
  if (!prod) return { offers: [], next: [], seen: 1, parsed: 0 };
  if (
    prod.id !== k.productId ||
    !PSN_PRODUCT_ID.test(prod.id) ||
    typeof prod.name !== "string" ||
    prod.name.length > MAX_TITLE
  ) {
    return {
      offers: [],
      next: [],
      seen: 1,
      parsed: 0,
      rejected: [{ productId: k.productId, reason: "product_id_mismatch" }],
    };
  }
  const ctas = prod.webctas;
  if (
    !Array.isArray(ctas) ||
    ctas.length > MAX_CTAS ||
    !ctas.every(
      (c) =>
        typeof c === "object" &&
        c !== null &&
        typeof c.type === "string" &&
        (c.price === undefined || c.price === null || typeof c.price === "object"),
    )
  ) {
    return {
      offers: [],
      next: [],
      seen: 1,
      parsed: 0,
      rejected: [{ productId: k.productId, reason: "malformed_ctas" }],
    };
  }

  const reject = (reason: string, priceOnly?: true): ParseResult => ({
    offers: [],
    next: [],
    seen: 1,
    parsed: 0,
    rejected: [{ productId: k.productId, reason, ...(priceOnly && { priceOnly }) }],
  });
  const errors = (body as { errors?: unknown }).errors;
  if (Array.isArray(errors) && errors.length > 0) return reject("graphql_errors");

  if (ctas.some((c) => !PURCHASE_CTAS.has(c.type) && !c.type.startsWith("UPSELL_")))
    return reject("unrecognized_cta");
  const purchases = ctas.filter((c) => PURCHASE_CTAS.has(c.type));
  if (purchases.length === 0) {
    const u = unpricedOffer(r, prod.id, prod.name, hint.kind ?? "other");
    return { offers: u ? [u] : [], next: [], seen: 1, parsed: u ? 1 : 0 };
  }
  const outright = purchases[0];
  if (
    !purchases.every(
      (c) =>
        c.price &&
        !c.price.isTiedToSubscription &&
        (c.price.serviceBranding ?? ["NONE"]).every((b) => b === "NONE"),
    )
  ) {
    return reject("incomplete_purchase_cta");
  }
  const p = outright.price!;
  const currency = (p.currencyCode ?? r.currency).toUpperCase();
  if (p.isFree === true) {
    const values = [p.basePriceValue, p.discountedValue].every(
      (v) => v === undefined || v === null || v === 0,
    );
    if (!values || !freeDisplay(p.basePrice, currency) || !freeDisplay(p.discountedPrice, currency))
      return reject("free_with_price");
  }
  const base = p.isFree === true ? 0 : amount(p.basePriceValue, p.basePrice, currency);
  const now =
    (p.discountedValue === undefined || p.discountedValue === null) && !p.discountedPrice
      ? p.discountText
        ? null
        : base
      : p.isFree === true
        ? 0
        : amount(p.discountedValue, p.discountedPrice, currency);
  if (base === null || currency !== r.currency) return reject("invalid_amount");
  if (now === null && isUnshownZero(p.discountedValue, p.discountedPrice))
    return reject("unconfirmed_free_price", true);
  if (now === null || now > base) return reject("invalid_amount");
  const statedPct = parseDiscountText(p.discountText);
  if (p.isFree !== true) {
    if (base === 0 && now === 0) return reject("unconfirmed_free_price", true);
    if (now === 0 && base > 0 && !isFullDiscount(p.discountText))
      return reject("unconfirmed_free_price", true);
    if (now > 0 && statedPct === 100) return reject("invalid_amount");
  }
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
  const conceptId = normalizeNumericExternalId(prod.concept?.id);
  if (conceptId) offer.psnConceptId = conceptId;
  const edition = hint.edition ?? editionFromName(prod.name, kind);
  if (edition) offer.edition = edition;
  const saleEnd = epochMs(p.endTime);
  if (saleEnd !== null && now < base) offer.saleEndsAt = new Date(saleEnd).toISOString();

  let memberUnknown = false;
  for (const c of ctas) {
    if (c.type !== MEMBER_CTA) continue;
    const cp = c.price;
    const member =
      cp && isText(cp.discountedPrice)
        ? amount(cp.discountedValue, cp.discountedPrice, currency)
        : null;
    if (
      !cp ||
      !codeIs(cp.currencyCode, currency) ||
      member === null ||
      !isServices(cp.serviceBranding) ||
      !cp.serviceBranding?.includes("PS_PLUS") ||
      cp.isTiedToSubscription
    ) {
      memberUnknown = true;
      continue;
    }
    if (member >= now) continue;
    const memberEnd = epochMs(cp.endTime);
    if (memberEnd !== null && memberEnd <= nowMs) continue;
    if (member === 0 && !isFullDiscount(cp.discountText)) {
      memberUnknown = true;
      continue;
    }
    offer.subscriptionPriceMinor = member;
    offer.subscriptionProgram = "PS_PLUS";
    if (memberEnd !== null) offer.subscriptionPriceEndsAt = new Date(memberEnd).toISOString();
    break;
  }
  if (offer.subscriptionPriceMinor === undefined && memberUnknown) offer.memberUpsell = "discount";

  const subs = new Set<string>();
  for (const c of ctas) {
    const cp = c.price;
    if (c.type === MEMBER_CTA || PURCHASE_CTAS.has(c.type) || !cp || TRIAL_RE.test(c.type))
      continue;
    if (!isSoundTierPrice(cp, currency) || !isText(cp.upsellText)) continue;
    const service = cp.serviceBranding?.find((s) => s !== "NONE");
    if (!service) continue;
    if (
      cp.isTiedToSubscription &&
      (isUnshownZero(cp.discountedValue, cp.discountedPrice) ||
        amount(cp.discountedValue, cp.discountedPrice, currency) === 0)
    ) {
      const label = subscriptionLabel(service, cp.upsellText);
      if (label) subs.add(label);
    }
  }
  if (subs.size) offer.subscriptions = [...subs].sort();
  return { offers: [offer], next: [], seen: 1, parsed: 1 };
}

export type ResponseClass = "ok" | "blocked" | "empty" | "broken";

export function classifyResponse(status: number, body: string, location?: string): ResponseClass {
  if (status === 403 || status === 429 || status === 503) return "blocked";
  if (status >= 300 && status < 400) {
    return location && /\/(signin|login)\b|my\.account\.sony\.com|captcha|challenge/i.test(location)
      ? "blocked"
      : "broken";
  }
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    if (
      /Access Denied|Reference\s*(?:&#32;)?(?:&#35;|#)|captcha|challenge-platform|cf-chl-|datadome|px-captcha/i.test(
        body.slice(0, 20_000),
      )
    ) {
      return "blocked";
    }
    return "broken";
  }
  if (typeof json !== "object" || json === null || Array.isArray(json)) return "broken";
  const { data, errors } = json as { data?: unknown; errors?: unknown };
  const hasErrors = Array.isArray(errors) && errors.length > 0;
  if (hasErrors) {
    const messages = errors
      .slice(0, 5)
      .map((e) =>
        typeof e === "object" &&
        e !== null &&
        typeof (e as { message?: unknown }).message === "string"
          ? (e as { message: string }).message.slice(0, 200)
          : "",
      );
    if (
      messages.some((m) =>
        /not whitelisted|Cross-Site Request Forgery|PersistedQueryNotFound/i.test(m),
      )
    )
      return "broken";
    if (typeof data !== "object" || data === null) return "broken";
  }
  if (status >= 400) return "broken";
  if (typeof data !== "object" || data === null || Array.isArray(data)) return "broken";
  const d = data as Record<string, unknown>;
  if ("categoryGridRetrieve" in d) {
    const grid = d.categoryGridRetrieve as { products?: unknown; pageInfo?: unknown } | null;
    if (typeof grid !== "object" || grid === null) return "broken";
    if (Array.isArray(grid.products) && grid.products.length > 0) return "ok";
    if (hasErrors || validPageInfo(grid.pageInfo) !== null) return "ok";
    if ((grid.pageInfo as { totalCount?: unknown } | null | undefined)?.totalCount === 0)
      return "empty";
    return "blocked";
  }
  if ("productRetrieve" in d) return d.productRetrieve ? "ok" : "empty";
  return "broken";
}
