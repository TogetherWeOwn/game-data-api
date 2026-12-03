import { majorToMinor } from "../prices/money";
import type { OfferMeta, PricedOffer } from "../prices/types";

/** Helpers shared by the store price adapters under src/stores/. */

/** A canary listing page parsing below this share of entries counts as broken (pipeline §4). */
export const MIN_PARSE_RATE = 0.8;

/**
 * Defined here, not imported from prices/engine: engine imports every adapter, so an adapter
 * reading engine's constants at load time would see them before they are initialised (NaN).
 */
export const HOUR_MS = 3_600_000;

/** Whole-number discount from minor units; never 0 while the final price is below the initial. */
export function discountPercent(initialMinor: number, finalMinor: number): number {
  if (finalMinor >= initialMinor || initialMinor === 0) {
    return 0;
  }
  return Math.max(1, Math.round((1 - finalMinor / initialMinor) * 100));
}

/**
 * Builds a priced offer from major-unit amounts, or returns the rejection reason.
 * `sale` is the discounted price and its end; null means no discount. A sale whose source does not
 * report an end (`endsAt` undefined) leaves `saleEndsAt` out, so the engine keeps the end another
 * source recorded for the same sale instead of clearing it.
 */
export function pricedOffer(
  productId: string,
  currency: string,
  regularMajor: number,
  sale: { major: number; endsAt?: number | null } | null,
  meta: OfferMeta,
): PricedOffer | string {
  const initialMinor = majorToMinor(regularMajor, currency);
  const saleMinor = sale === null ? initialMinor : majorToMinor(sale.major, currency);
  if (initialMinor === null || saleMinor === null) {
    return "inexact_minor_units";
  }
  if (saleMinor > initialMinor) {
    return "inconsistent_discount";
  }
  const discounted = saleMinor < initialMinor;
  const offer: PricedOffer = {
    productId,
    status: "priced",
    currency,
    initialMinor,
    finalMinor: saleMinor,
    discountPercent: discountPercent(initialMinor, saleMinor),
    saleEndsAt: discounted && sale !== null ? (sale.endsAt ?? null) : null,
    meta,
  };
  if (discounted && sale !== null && sale.endsAt === undefined) {
    delete offer.saleEndsAt;
  }
  return offer;
}

const NAMED_EDITIONS =
  /\b(Game of the Year|GOTY|Digital Deluxe|Super Deluxe|Deluxe|Ultimate|Standard|Gold|Premium|Definitive|Complete|Special|Collector's|Legendary|Anniversary|Enhanced|Launch|Cross-Gen|Champions|Royal|Vault|Year \d+|Season \d+)\s+Edition\b/i;
const ANY_EDITION = /\b([\p{L}\p{N}'’+-]+)\s+Edition\b/iu;

/** The edition a store title names ("Ultimate Edition"), or undefined when it names none. */
export function editionFromTitle(title: string): string | undefined {
  const match = NAMED_EDITIONS.exec(title) ?? ANY_EDITION.exec(title);
  return match ? `${match[1]} Edition` : undefined;
}

/** Narrows an unknown JSON value to a plain object. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Parses a JSON body, returning undefined instead of throwing on malformed input. */
export function parseJson(body: string): unknown {
  try {
    return JSON.parse(body) as unknown;
  } catch {
    return undefined;
  }
}

/** The balanced `{…}` starting at `start` (string contents skipped), or null. */
export function balancedObject(html: string, start: number): string | null {
  let depth = 0;
  let inString = false;
  for (let index = start; index < html.length; index += 1) {
    const char = html[index];
    if (inString) {
      if (char === "\\") index += 1;
      else if (char === '"') inString = false;
    } else if (char === '"') {
      inString = true;
    } else if (char === "{") {
      depth += 1;
    } else if (char === "}") {
      depth -= 1;
      if (depth === 0) return html.slice(start, index + 1);
    }
  }
  return null;
}

const XML_ENTITIES: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

/** Decodes the five XML entities and numeric character references; unknown ones stay as written. */
export function decodeXmlText(text: string): string {
  return text.replace(/&(#x[0-9a-f]{1,6}|#[0-9]{1,7}|[a-z]{2,4});/gi, (whole, name: string) => {
    if (name[0] !== "#") return XML_ENTITIES[name.toLowerCase()] ?? whole;
    const code = name[1] === "x" || name[1] === "X" ? Number.parseInt(name.slice(2), 16) : Number(name.slice(1));
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
}

/**
 * Every `<tag>…</tag>` element body in a flat XML feed, in order (no nesting of `tag` inside
 * itself), or null when the structure is broken: an element without a closer, an opener inside an
 * open element, or an element whose own children do not nest (a lost closing tag would otherwise
 * read as an empty field). One forward pass, so a malformed body costs linear time.
 */
export function xmlElements(xml: string, tag: string): string[] | null {
  const open = `<${tag}>`;
  const close = `</${tag}>`;
  const found: string[] = [];
  let at = xml.indexOf(open);
  while (at !== -1) {
    const start = at + open.length;
    const end = xml.indexOf(close, start);
    if (end === -1) return null;
    const next = xml.indexOf(open, start);
    if (next !== -1 && next < end) return null;
    const element = xml.slice(start, end);
    if (!xmlBalanced(element)) return null;
    found.push(element);
    at = next;
  }
  return found;
}

const XML_TAG = /<(\/?)([A-Za-z_][\w.:-]*)[^<>]*?(\/?)>/g;

/** Whether every child tag in an element body opens and closes in order, with no stray `<`. */
export function xmlBalanced(element: string): boolean {
  const open: string[] = [];
  let tags = 0;
  for (const [, closing, name, selfClosing] of element.matchAll(XML_TAG)) {
    tags += 1;
    if (selfClosing === "/") continue;
    if (closing !== "/") open.push(name);
    else if (open.pop() !== name) return false;
  }
  // Every `<` must start a tag the pattern read.
  return open.length === 0 && element.split("<").length - 1 === tags;
}

/** The trimmed, decoded text of the first `<tag>` child holding plain text ("" for `<tag/>`), or undefined when absent. */
export function xmlChild(element: string, tag: string): string | undefined {
  const match = new RegExp(`<${tag}>([^<]*)</${tag}>|<${tag}\\s*/>`).exec(element);
  return match === null ? undefined : decodeXmlText((match[1] ?? "").trim());
}

/**
 * `classify` for stores whose official answer is JSON, an object or an array (the runner's default
 * accepts only an object). A challenge page, a redirect or a 403/429/5xx is a block; any other
 * non-JSON answer is a block too, as the default treats it; any other status, 404 included, is
 * broken.
 */
export function classifyJson(response: { status: number; location: string | null; body: string }): "ok" | "blocked" | "empty" | "broken" {
  // These are listing and price APIs: a missing one is a broken route, never an empty listing
  // (an empty check would clear the listing's products and plan no further pages).
  if (response.status === 403 || response.status === 429 || response.status >= 500 || (response.status >= 300 && response.status < 400)) return "blocked";
  if (response.status !== 200) return "broken";
  return /^\s*[[{]/.test(response.body) ? "ok" : "blocked";
}
