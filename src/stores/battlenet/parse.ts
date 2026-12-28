import { parsePriceJson } from "../../prices/money";
import { currencyScale, displayPriceToMinor, isValidMinor } from "../money";
import { selectByIdentity } from "../select";
import type { FetchRequest, NormalizedOffer, OfferKind, ParseResult } from "../types";
import { bnetRegion, decodeKey, familyRequest, productRequest } from "./plan";

/** Price object as the shop sends it. `raw` is the current price in major
 * units (decimal), already discounted when on sale; `fullAmount` is the
 * undiscounted display string, `discountAmount` the discounted display. */
interface BnetPrice {
  currency: string | null;
  fullAmount?: unknown;
  discountAmount?: unknown;
  rawDiscountAmount?: unknown;
  raw: unknown;
  discountPercentage?: unknown;
  virtualCurrency?: boolean;
}

interface BnetItem {
  price: BnetPrice;
  slug?: string;
  productIds?: unknown[];
  title?: string;
  destination?: string;
  expiresAtMs?: number | null;
  productId?: unknown;
  name?: string;
  /** Purchase action, e.g. "browsing.product-page.button.buy". */
  id?: unknown;
}

/** Blizzard's code for New Taiwan dollars. */
const CURRENCY_ALIASES: Record<string, string> = { TPT: "TWD" };

export function flightText(body: string): string {
  if (!body.includes("self.__next_f.push")) return body;
  let out = "";
  const re = /self\.__next_f\.push\(\[1,("(?:[^"\\]|\\.)*")\]\)/g;
  for (const m of body.matchAll(re)) {
    try {
      out += JSON.parse(m[1]) as string;
    } catch {}
  }
  return out;
}

export function* flightRows(text: string): Generator<unknown> {
  for (const line of text.split("\n")) {
    const m = /^[0-9a-f]+:([[{].*)$/.exec(line);
    if (!m) continue;
    try {
      yield parsePriceJson(m[1]);
    } catch {
      // text/module rows that happen to start with a bracket
    }
  }
}

function isItem(o: Record<string, unknown>): o is Record<string, unknown> & BnetItem {
  const p = o.price as Record<string, unknown> | undefined;
  return !!p && typeof p === "object" && "currency" in p;
}

function isTerm(
  o: Record<string, unknown>,
): o is Record<string, unknown> & { id: number; name?: string; priceInfo: { price: BnetPrice } } {
  const info = o.priceInfo as Record<string, unknown> | undefined;
  const p = info?.price as Record<string, unknown> | undefined;
  return (
    typeof o.id === "number" &&
    !!p &&
    typeof p === "object" &&
    "currency" in p &&
    (o.name === undefined || typeof o.name === "string")
  );
}

const MAX_DEPTH = 64;
const MAX_ITEMS = 5000;
const MAX_DESTINATIONS = 5000;

function collect(o: unknown, out: BnetItem[], dest: Set<string>, depth = 0): void {
  if (depth > MAX_DEPTH || out.length >= MAX_ITEMS) return;
  if (Array.isArray(o)) {
    for (const v of o) collect(v, out, dest, depth + 1);
  } else if (o && typeof o === "object") {
    const rec = o as Record<string, unknown>;
    if (isItem(rec)) out.push(rec);
    else if (isTerm(rec)) {
      // A subscription term (WoW game time): its billed total sits under
      // `priceInfo`, keyed by the term's product id; its checkout button has
      // the same productId with a null price.
      out.push({ productId: rec.id, name: rec.name, price: rec.priceInfo.price });
    }
    if (
      typeof rec.destination === "string" &&
      rec.destination.length <= 200 &&
      dest.size < MAX_DESTINATIONS
    )
      dest.add(rec.destination);
    for (const v of Object.values(rec)) collect(v, out, dest, depth + 1);
  }
}

export const BNET_PRODUCT_ID = /^\d{1,12}$/;
export const BNET_SLUG = /^[A-Za-z0-9][A-Za-z0-9-]{0,119}$/;
const SLUG = BNET_SLUG;
const MAX_TITLE = 300;
const MAX_FAMILIES = 100;

/** RSC escapes strings that start with "$" as "$$". */
function unescapeRsc(s: unknown): string | undefined {
  if (typeof s !== "string") return undefined;
  return s.startsWith("$$") ? s.slice(1) : s;
}

const EDITION_RE = /((?:[\p{L}'’]+ ){0,3}Edition)\b/u;

export function editionOf(title: string): string | undefined {
  return EDITION_RE.exec(title)?.[1];
}

export function kindOf(title: string, slug = ""): OfferKind {
  const t = `${title} ${slug}`.toLowerCase();
  if (/\b(platinum|points|coins|runestones|tokens|orbs|gems|credits|gold)\b/.test(t))
    return "currency";
  if (/\b(subscription|game time|packs?)\b/.test(t)) return "other";
  if (/\b(expansion|season pass|battle pass|adventure|dlc|add-on|upgrade)\b/.test(t)) return "dlc";
  if (/\b(bundle|collection)\b/.test(t)) return "bundle";
  const ed = editionOf(title);
  if (ed && !/^standard edition$/i.test(ed)) return "edition";
  return "game";
}

interface PriceFields {
  currency: string;
  priceMinor: number;
  basePriceMinor: number;
  discountPercent: number;
  isFree: boolean;
}

export function priceFields(p: BnetPrice): PriceFields | "skip" | "invalid" {
  if (p.currency === null || p.currency === undefined || p.virtualCurrency === true) return "skip";
  if (typeof p.currency !== "string") return "invalid";
  const currency = CURRENCY_ALIASES[p.currency] ?? p.currency;
  if (!/^[A-Z]{3}$/.test(currency)) return "invalid";
  const priceMinor = exactMinor(p.raw, currency);
  if (priceMinor === null) return "invalid";
  const pct = p.discountPercentage ?? 0;
  if (typeof pct !== "number" || !Number.isFinite(pct) || pct < 0 || pct > 100) return "invalid";
  const EXPLICIT_FREE_WORD = /^(?:free|gratis|kostenlos|gratuit|무료|免費|無料)$/i;
  const shown = (s: unknown): number | null | undefined => {
    if (s === null || s === undefined) return undefined;
    if (typeof s !== "string") return null;
    const text = unescapeRsc(s)!.trim();
    if (/\d/.test(text)) return displayPriceToMinor(text, currency);
    if (priceMinor === 0 && text.length > 0 && !EXPLICIT_FREE_WORD.test(text)) return null;
    return undefined;
  };
  const full = shown(p.fullAmount);
  const sale = shown(p.discountAmount);
  if (full === null || sale === null) return "invalid";
  const off =
    p.rawDiscountAmount === null || p.rawDiscountAmount === undefined
      ? undefined
      : exactMinor(p.rawDiscountAmount, currency);
  if (off === null) return "invalid";
  // The sale display, when shown, always shows `raw`.
  if (sale !== undefined && sale !== priceMinor) return "invalid";
  // A zero sale needs a stated 100%. A blank sale display counts as omitted only when the amount
  // off also equals the full price.
  if (priceMinor === 0 && pct > 0) {
    const blankSale = unescapeRsc(p.discountAmount)?.trim() === "";
    if (pct !== 100 || (blankSale && (off === undefined || off !== full))) return "invalid";
  }
  let basePriceMinor = priceMinor;
  let statedOnly = false;
  if (pct > 0) {
    if (full !== undefined) {
      if (full < priceMinor) return "invalid";
      basePriceMinor = full;
      if (off !== undefined && off !== full - priceMinor) return "invalid";
    } else if (off !== undefined) {
      basePriceMinor = priceMinor + off;
    } else if (pct < 100) {
      basePriceMinor = Math.round(priceMinor / (1 - pct / 100));
      statedOnly = true;
    } else {
      return "invalid";
    }
  } else if ((full !== undefined && full !== priceMinor) || (off !== undefined && off !== 0)) {
    return "invalid";
  }
  if (!isValidMinor(basePriceMinor)) return "invalid";
  const implied =
    basePriceMinor === 0 || priceMinor === basePriceMinor
      ? 0
      : priceMinor === 0
        ? 100
        : Math.min(99, Math.round((100 * (basePriceMinor - priceMinor)) / basePriceMinor));
  // A stated percentage must agree with the amounts (the shop rounds: 1 point).
  if (!statedOnly && pct > 0 && (pct < implied - 1 || pct > implied + 1)) return "invalid";
  return {
    currency,
    priceMinor,
    basePriceMinor,
    discountPercent: implied,
    isFree: priceMinor === 0 && basePriceMinor === 0,
  };
}

function plausibleMs(v: unknown): v is number {
  return (
    typeof v === "number" &&
    Number.isSafeInteger(v) &&
    v >= 946_684_800_000 &&
    v < 4_102_444_800_000
  );
}

/**
 * Only binary floating-point noise is tolerated (19.99 * 100 = 1998.9999999999998), never a real
 * extra decimal (KRW 99900.05).
 */
export function exactMinor(amount: unknown, currency: string): number | null {
  if (typeof amount !== "number" || !Number.isFinite(amount) || amount < 0) return null;
  const scaled = amount * 10 ** currencyScale(currency);
  const minor = Math.round(scaled);
  if (amount > 0 && minor === 0) return null;
  return Math.abs(scaled - minor) <= 8 * Number.EPSILON * Math.max(1, Math.abs(scaled)) &&
    isValidMinor(minor)
    ? minor
    : null;
}

function familiesFrom(dest: Iterable<string>): string[] {
  const out = new Set<string>();
  for (const d of dest) {
    const m = /^\/family\/([^/?#]+)$/.exec(d);
    if (m && SLUG.test(m[1])) out.add(m[1]);
    if (out.size >= MAX_FAMILIES) break;
  }
  return [...out];
}

interface Candidate {
  id: string;
  fields: PriceFields | "invalid";
  title?: string;
  slug: string;
  expiresAtMs?: number | null;
  buy?: boolean;
  gift?: boolean;
}

function productIdOf(v: unknown): string | null {
  const id =
    typeof v === "number" && Number.isSafeInteger(v) && v >= 0
      ? String(v)
      : typeof v === "string"
        ? v
        : null;
  return id !== null && BNET_PRODUCT_ID.test(id) ? id : null;
}

export function parseBattlenet(
  request: Pick<FetchRequest, "key" | "url">,
  body: string,
): ParseResult {
  const key = decodeKey(request.key);
  const region = bnetRegion(key.region);
  const items: BnetItem[] = [];
  const dest = new Set<string>();
  for (const row of flightRows(flightText(body))) collect(row, items, dest);

  const offers: NormalizedOffer[] = [];
  const next: FetchRequest[] = [];
  const seenSlugs = new Set<string>();
  let seen = 0;
  let parsed = 0;

  if (key.page === "home") {
    for (const f of familiesFrom(dest)) next.push(familyRequest(region.code, f));
    return { offers, next, seen: next.length, parsed: next.length };
  }

  const base = `https://${region.host}/${region.locale}`;
  const family = key.family;
  const rejected: { productId: string; reason: string }[] = [];

  const candidates: Candidate[] = [];

  if (key.page === "family") {
    for (const it of items) {
      if (
        typeof it.slug !== "string" ||
        !SLUG.test(it.slug) ||
        typeof it.title !== "string" ||
        it.title.length > MAX_TITLE
      )
        continue;
      const fields = priceFields(it.price);
      if (fields === "skip") continue;
      const ids = Array.isArray(it.productIds) ? it.productIds : [];
      if (ids.length !== 1) {
        // Multi-product card (packs, currency tiers, subscription terms): its
        // price is a "From" price. The product page lists each option.
        if (ids.length > 1 && !seenSlugs.has(it.slug)) {
          seenSlugs.add(it.slug);
          seen++;
          parsed++;
          next.push(productRequest(region.code, family, it.slug));
        }
        continue;
      }
      const id = productIdOf(ids[0]);
      if (id === null) continue;
      candidates.push({ id, fields, title: it.title, slug: it.slug, expiresAtMs: it.expiresAtMs });
    }
  } else {
    // Product page: one purchase option per productId, repeated for Buy Now and Gift.
    for (const it of items) {
      const id = productIdOf(it.productId);
      if (id === null) continue;
      if (it.name !== undefined && (typeof it.name !== "string" || it.name.length > MAX_TITLE))
        continue;
      const fields = priceFields(it.price);
      if (fields === "skip") continue;
      const action = typeof it.id === "string" ? it.id : "";
      candidates.push({
        id,
        fields,
        title: it.name,
        slug: key.slug,
        buy: /\.buy$/.test(action),
        gift: /gift/i.test(action),
      });
    }
  }

  for (const [id, list] of Map.groupBy(candidates, (c) => c.id)) {
    seen++;
    const pick = choose(id, list);
    if (typeof pick === "string") {
      rejected.push({ productId: id, reason: pick });
      continue;
    }
    offers.push(key.page === "family" ? familyOffer(id, pick) : productOffer(id, pick));
    parsed++;
  }
  return { offers, next, seen, parsed, rejected };

  function familyOffer(id: string, c: Candidate & { fields: PriceFields }): NormalizedOffer {
    const title = c.title!;
    const discounted = c.fields.discountPercent > 0;
    return {
      store: "battlenet",
      storeProductId: id,
      storeGroupId: family,
      title,
      edition: editionOf(title),
      kind: kindOf(title, c.slug),
      region: region.code,
      ...(c.fields as PriceFields),
      saleEndsAt:
        discounted && plausibleMs(c.expiresAtMs)
          ? new Date(c.expiresAtMs).toISOString()
          : undefined,
      slug: c.slug,
      url: `${base}/product/${c.slug}?p=${id}`,
    };
  }

  function productOffer(id: string, c: Candidate & { fields: PriceFields }): NormalizedOffer {
    const name = c.title;
    const internal = !name || /^\[DNT\]/.test(name);
    const title = name && !internal ? name : c.slug;
    return {
      store: "battlenet",
      storeProductId: id,
      storeGroupId: family,
      title,
      edition: internal ? editionOf(title) : name,
      kind: kindOf(title, c.slug),
      region: region.code,
      ...(c.fields as PriceFields),
      slug: c.slug,
      url: `${base}/product/${c.slug}?p=${id}`,
    };
  }

  function choose(
    id: string,
    list: Candidate[],
  ): (Candidate & { fields: PriceFields }) | "invalid_amount" | "conflicting_prices" {
    const buys = list.filter((c) => c.buy);
    const others = list.filter((c) => !c.buy && !c.gift);
    const group = buys.length > 0 ? buys : others.length > 0 ? others : list;
    const valid = group.filter(
      (c): c is Candidate & { fields: PriceFields } => c.fields !== "invalid",
    );
    if (valid.length === 0) return "invalid_amount";
    const local = valid.filter((c) => c.fields.currency === region.expectedCurrency);
    const pool = local.length > 0 ? local : valid;
    const same = (a: PriceFields, b: PriceFields) =>
      a.currency === b.currency &&
      a.priceMinor === b.priceMinor &&
      a.basePriceMinor === b.basePriceMinor;
    const price = selectByIdentity(
      pool,
      id,
      (c) => c.id,
      (a, b) => same(a.fields, b.fields),
    );
    if (price.kind !== "match") return "conflicting_prices";
    if (price.value.fields.discountPercent === 0) return price.value;
    const expiry = selectByIdentity(
      pool.filter((c) => plausibleMs(c.expiresAtMs)),
      id,
      (c) => c.id,
      (a, b) => a.expiresAtMs === b.expiresAtMs,
    );
    return {
      ...price.value,
      expiresAtMs: expiry.kind === "match" ? expiry.value.expiresAtMs : undefined,
    };
  }
}
