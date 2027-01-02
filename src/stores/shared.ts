import { majorToMinor, parsePriceJson } from "../prices/money";
import type { OfferMeta, PricedOffer } from "../prices/types";

export const MIN_PARSE_RATE = 0.8;

export const HOUR_MS = 3_600_000;

export function discountPercent(initialMinor: number, finalMinor: number): number {
  if (finalMinor >= initialMinor || initialMinor === 0) {
    return 0;
  }
  if (finalMinor === 0) {
    return 100;
  }
  return Math.min(99, Math.max(1, Math.round((100 * (initialMinor - finalMinor)) / initialMinor)));
}

export function pricedOffer(
  productId: string,
  currency: string,
  regularMajor: number,
  sale: { major: number; endsAt?: number | null } | null,
  meta: OfferMeta,
  options?: { allowFree?: boolean },
): PricedOffer | string {
  const initialMinor = majorToMinor(regularMajor, currency);
  const saleMinor = sale === null ? initialMinor : majorToMinor(sale.major, currency);
  if (initialMinor === null || saleMinor === null) {
    return "inexact_minor_units";
  }
  if (saleMinor > initialMinor) {
    return "inconsistent_discount";
  }
  if (initialMinor <= 0 || (saleMinor <= 0 && options?.allowFree !== true)) {
    return "unconfirmed_free_price";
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

/** A game that is always free. Callers first check that two of the store's statements say so. */
export function alwaysFreeOffer(productId: string, currency: string, meta: OfferMeta): PricedOffer {
  return {
    productId,
    status: "priced",
    currency,
    initialMinor: 0,
    finalMinor: 0,
    discountPercent: 0,
    saleEndsAt: null,
    meta,
  };
}

/**
 * Whether a store's sale flag selects the sale price. Undefined when the flag is not a boolean, or
 * when it is missing next to a sale price.
 */
export function readSaleFlag(flag: unknown, salePrice: unknown): boolean | undefined {
  if (typeof flag === "boolean") return flag;
  return (flag ?? salePrice) == null ? false : undefined;
}

const NAMED_EDITIONS =
  /\b(Game of the Year|GOTY|Digital Deluxe|Super Deluxe|Deluxe|Ultimate|Standard|Gold|Premium|Definitive|Complete|Special|Collector's|Legendary|Anniversary|Enhanced|Launch|Cross-Gen|Champions|Royal|Vault|Year \d+|Season \d+)\s+Edition\b/i;
const ANY_EDITION = /\b([\p{L}\p{N}'’+-]+)\s+Edition\b/iu;

export function editionFromTitle(title: string): string | undefined {
  const match = NAMED_EDITIONS.exec(title) ?? ANY_EDITION.exec(title);
  return match ? `${match[1]} Edition` : undefined;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Reads "1,234.56". Null unless every comma groups thousands, so "37,99" is never 3799. */
export function groupedNumber(text: string): number | null {
  if (!/^(?:[0-9]+|[1-9][0-9]{0,2}(?:,[0-9]{3})+)(?:\.[0-9]+)?$/.test(text)) return null;
  // eslint-disable-next-line no-restricted-syntax -- the grouping is checked above
  return Number(text.replaceAll(",", ""));
}

export function parseJson(body: string): unknown {
  try {
    return parsePriceJson(body);
  } catch {
    return undefined;
  }
}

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

const XML_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};

export function decodeXmlText(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]{2,4});/gi, (whole, name: string) => {
    if (name[0] !== "#") return XML_ENTITIES[name.toLowerCase()] ?? whole;
    const code =
      name[1] === "x" || name[1] === "X"
        ? Number.parseInt(name.slice(2), 16)
        : Number(name.slice(1));
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
}

/** Check visible amounts across inline tags, ignoring numbers in links and attributes. */
export function hasSingleListingPrice(card: string, priceBlock: string): boolean {
  if (/<(?:del|s|strike)\b|<[^>]*\bline-through\b/i.test(card)) return false;
  const visible = (html: string) => decodeXmlText(html.replace(/<[^>]*>/g, " "));
  // A previous price can also appear in a sibling of the main price block.
  const amounts = visible(card).match(/\p{Sc}\s*\d+(?:[.,]\d+)*|\b\d+[.,]\d+|\p{Sc}/gu);
  return amounts?.length === 1 && visible(priceBlock).match(/\d+(?:[.,]\d+)*/g)?.length === 1;
}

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

export function xmlBalanced(element: string): boolean {
  const open: string[] = [];
  let tags = 0;
  for (const [, closing, name, selfClosing] of element.matchAll(XML_TAG)) {
    tags += 1;
    if (selfClosing === "/") continue;
    if (closing !== "/") open.push(name);
    else if (open.pop() !== name) return false;
  }
  return open.length === 0 && element.split("<").length - 1 === tags;
}

export function xmlChild(element: string, tag: string): string | undefined {
  const match = new RegExp(`<${tag}>([^<]*)</${tag}>|<${tag}\\s*/>`).exec(element);
  return match === null ? undefined : decodeXmlText((match[1] ?? "").trim());
}

export function classifyJson(response: {
  status: number;
  location: string | null;
  body: string;
}): "ok" | "blocked" | "empty" | "broken" {
  if (
    response.status === 403 ||
    response.status === 429 ||
    response.status >= 500 ||
    (response.status >= 300 && response.status < 400)
  )
    return "blocked";
  if (response.status !== 200) return "broken";
  return /^\s*[[{]/.test(response.body) ? "ok" : "blocked";
}
