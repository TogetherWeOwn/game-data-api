import { readProvider, type ProviderRead } from "../provider";
import type { PricedOffer } from "./types";

export const MAX_MINOR = 10_000_000_000;

export const CURRENCY_EXPONENT: Readonly<Record<string, number>> = {
  USD: 2,
  GBP: 2,
  EUR: 2,
  JPY: 0,
  BRL: 2,
  CAD: 2,
  AUD: 2,
  NZD: 2,
  CHF: 2,
  PLN: 2,
  CNY: 2,
  RUB: 2,
  KRW: 0,
  INR: 2,
  MXN: 2,
  SEK: 2,
  NOK: 2,
  DKK: 2,
  TRY: 2,
  CZK: 2,
  HUF: 2,
  UAH: 2,
  HKD: 2,
  TWD: 2,
  SGD: 2,
  MYR: 2,
  IDR: 2,
  PHP: 2,
  THB: 2,
  ARS: 2,
  CLP: 0,
  COP: 2,
  PEN: 2,
  UYU: 2,
  CRC: 2,
};

const DISPLAY_DECIMALS = /^(.+)([.,])(\d{1,3}|--)$/;

/** A currency missing here is accepted only with its ISO code. */
const CURRENCY_MARKS: Readonly<Record<string, readonly string[]>> = {
  USD: ["$", "US$", "U$"],
  GBP: ["£"],
  EUR: ["€"],
  JPY: ["¥", "￥", "円"],
  BRL: ["R$"],
  CAD: ["$", "C$", "CA$", "CDN$"],
  AUD: ["$", "A$", "AU$"],
  NZD: ["$", "NZ$"],
  CHF: ["Fr", "SFr"],
  PLN: ["zł"],
  CNY: ["¥", "￥", "元"],
  RUB: ["₽", "руб", "р"],
  KRW: ["₩", "￦", "원"],
  INR: ["₹", "₨"],
  MXN: ["$", "Mex$"],
  SEK: ["kr"],
  NOK: ["kr"],
  DKK: ["kr"],
  ISK: ["kr"],
  TRY: ["₺", "TL"],
  CZK: ["Kč"],
  HUF: ["Ft"],
  UAH: ["₴"],
  HKD: ["$", "HK$", "元"],
  TWD: ["$", "NT$", "元"],
  SGD: ["$", "S$"],
  MYR: ["RM"],
  IDR: ["Rp"],
  PHP: ["₱"],
  THB: ["฿"],
  ARS: ["$", "Arg$"],
  CLP: ["$", "CLP$"],
  COP: ["$", "COL$"],
  PEN: ["S/"],
  UYU: ["$"],
  CRC: ["₡"],
  VND: ["₫"],
  PYG: ["₲", "Gs"],
  BOB: ["Bs"],
  PAB: ["B/"],
  RON: ["lei"],
  BGN: ["лв"],
};

/** Local displays may end an abbreviation with a period, as in "kr." and "S/.". */
const ABBREVIATION_PERIOD = /(?<=[\p{L}/])\.$/u;

export function isCurrencyAffix(affix: string, currency: string): boolean {
  const mark = affix.trim();
  const code = currency.toUpperCase();
  if (mark === "" || mark === code) return true;
  return (
    Object.hasOwn(CURRENCY_MARKS, code) &&
    CURRENCY_MARKS[code].includes(mark.replace(ABBREVIATION_PERIOD, ""))
  );
}

export function currencyExponent(currency: string): number | null {
  return Object.hasOwn(CURRENCY_EXPONENT, currency) ? CURRENCY_EXPONENT[currency] : null;
}

/** Steam reports ¥1,400 as 140000 and $59.99 as 5999. */
export function hundredthsToMinor(hundredths: number, currency: string): number | null {
  const exponent = currencyExponent(currency);
  if (exponent === null || !Number.isSafeInteger(hundredths) || hundredths < 0) {
    return null;
  }
  const divisor = 10 ** (2 - exponent);
  if (hundredths % divisor !== 0) {
    return null;
  }
  const minor = hundredths / divisor;
  return minor <= MAX_MINOR ? minor : null;
}

export function majorToMinor(amount: number, currency: string): number | null {
  const exponent = currencyExponent(currency);
  if (exponent === null || !Number.isFinite(amount) || amount < 0) {
    return null;
  }
  const scaled = amount * 10 ** exponent;
  const minor = Math.round(scaled);
  // Binary floats put 19.99 * 100 at 1998.9999999999998; anything further off has extra decimals.
  if (
    (amount > 0 && minor === 0) ||
    Math.abs(scaled - minor) >= 1e-6 * Math.max(1, minor) ||
    !Number.isSafeInteger(minor) ||
    minor > MAX_MINOR
  ) {
    return null;
  }
  return minor === 0 ? 0 : minor;
}

/**
 * Text that may hold a fraction JSON.parse rounds to a whole number. A double keeps 15 digits, so
 * that takes at least 16 digits or a negative exponent. A reviver is slow, so other text skips it.
 */
const MAY_ROUND_TO_WHOLE = /\d[eE]-\d|(?<!\d)(?=[\d.]{17})\d+\.\d/;

/** The digits of each JSON number that a double does not hold, by the object or array it is in. */
const WRITTEN_DIGITS = new WeakMap<object, Map<string, string>>();

/**
 * JSON.parse reads 1e-400 as 0 and 99.99999999999999999 as 100, and a sale price of 0 with a
 * discount of 100 reads as free. A number that is only whole after rounding becomes the fraction
 * next to it here, on the side that the text is on. A check against a whole number then sees
 * 100.00000000000000000001 as over 100, and an amount in major units still reads the same. A check
 * against any other limit needs writtenFraction, because 98.94999999999999999999 reads as 98.95.
 */
export function parsePriceJson(text: string): unknown {
  return MAY_ROUND_TO_WHOLE.test(text) ? JSON.parse(text, keepDigits) : JSON.parse(text);
}

/** Stores scale raw amounts down before MAX_MINOR applies, so MAX_MINOR is no limit here. */
function keepDigits(
  this: object,
  key: string,
  value: unknown,
  context?: { source?: string },
): unknown {
  if (typeof value !== "number") return value;
  const source = context?.source;
  if (source === undefined) throw new SyntaxError("JSON number has no source text");
  if (String(value) === source) return value;
  const { digits, places } = splitLiteral(source);
  const point = Math.max(0, digits.length - places);
  if (Number.isSafeInteger(value) && !/[1-9]/.test(digits.slice(point))) return value;
  const written = WRITTEN_DIGITS.get(this) ?? new Map<string, string>();
  WRITTEN_DIGITS.set(this, written.set(key, source));
  if (!Number.isSafeInteger(value)) return value;
  if (value === 0) return source.startsWith("-") ? -Number.MIN_VALUE : Number.MIN_VALUE;
  const size = Math.abs(value);
  const side = Number(digits.slice(0, point)) === size ? Number.EPSILON : -Number.EPSILON;
  // From 2^51 the double next to a whole number can be whole too, so larger numbers read as the
  // fraction next to 2^51. NaN would pass every check that rejects by comparison.
  return Math.sign(value) * Math.min(size, 2 ** 51) * (1 + side);
}

/** A JSON number is its digits, without a sign, divided by 10 to the power of `places`. */
function splitLiteral(source: string): { digits: string; places: number } {
  const [mantissa, exponent = "0"] = source.replace(/^-/, "").split(/e/i);
  const [head, tail = ""] = mantissa.split(".");
  return { digits: head + tail, places: tail.length - Number(exponent) };
}

/**
 * The number `value` that parsePriceJson read at `record[key]`, as the exact fraction its text says.
 * A copy of the record has lost the text, so it gives the rounded number.
 */
export function writtenFraction(
  record: object,
  key: string,
  value: number,
): [top: bigint, bottom: bigint] {
  const source = WRITTEN_DIGITS.get(record)?.get(key) ?? String(value);
  const { digits, places } = splitLiteral(source);
  // 1e-999999999 would need a billion digits. Any number below 1e-20 is as far below every limit.
  const kept = Math.min(places, digits.length + 20);
  const top = BigInt(digits) * 10n ** BigInt(Math.max(0, -kept));
  return [source.startsWith("-") ? -top : top, 10n ** BigInt(Math.max(0, kept))];
}

function parseGroupedMajor(intPart: string, forbiddenSep?: string): number | null {
  if (/^(?:0|[1-9]\d*)$/.test(intPart)) {
    return Number(intPart);
  }
  const group = /^([1-9]\d{0,2})([.,\s\u00a0\u202f'])\d{3}(?:\2\d{3})*$/.exec(intPart);
  if (group === null || (forbiddenSep !== undefined && group[2] === forbiddenSep)) {
    return null;
  }
  return Number(intPart.replace(/\D/g, ""));
}

export function displayToMinor(
  formatted: string,
  currency: string,
  requireCurrencyMark = false,
): number | null {
  const exponent = currencyExponent(currency);
  if (exponent === null || formatted.length > 40) {
    return null;
  }
  const match = /^([^\d]*)(\d(?:[\d.,\s\u00a0\u202f']*\d)?(?:[.,]--)?)([^\d]*)$/.exec(formatted);
  if (
    match === null ||
    (requireCurrencyMark && match[1].trim() === "" && match[3].trim() === "") ||
    /[-+\u2212()]/.test(match[1]) ||
    /[-+\u2212()]/.test(match[3]) ||
    !isCurrencyAffix(match[1], currency) ||
    !isCurrencyAffix(match[3], currency)
  ) {
    return null;
  }
  const number = match[2].trim();
  if (exponent === 0) {
    const major = parseGroupedMajor(number);
    return major !== null && Number.isSafeInteger(major) && major <= MAX_MINOR ? major : null;
  }
  const decimals = DISPLAY_DECIMALS.exec(number);
  if (decimals === null || (decimals[3] !== "--" && decimals[3].length !== exponent)) {
    return null;
  }
  const major = parseGroupedMajor(decimals[1], decimals[2]);
  if (major === null) {
    return null;
  }
  const minorPart = decimals[3] === "--" ? 0 : Number(decimals[3]);
  const minor = major * 10 ** exponent + minorPart;
  return Number.isSafeInteger(minor) && minor <= MAX_MINOR ? minor : null;
}

export function decimalTextToMinor(text: string, currency: string): number | null {
  const exponent = currencyExponent(currency);
  const parts = /^(\d{1,16})(?:\.(\d{1,12}))?$/.exec(text);
  if (exponent === null || parts === null) {
    return null;
  }
  const fraction = parts[2] ?? "";
  if (/[^0]/.test(fraction.slice(exponent))) {
    return null;
  }
  const minor =
    Number(parts[1]) * 10 ** exponent +
    Number(fraction.slice(0, exponent).padEnd(exponent, "0") || "0");
  return Number.isSafeInteger(minor) ? minor : null;
}

export function isValidMinorAmount(value: unknown): value is number {
  return (
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= MAX_MINOR
  );
}

export function isValidDiscount(
  initialMinor: number,
  finalMinor: number,
  discountPercent: number | null,
): boolean {
  if (
    discountPercent === null ||
    !Number.isSafeInteger(discountPercent) ||
    discountPercent < 0 ||
    discountPercent > 100 ||
    finalMinor > initialMinor
  ) {
    return false;
  }
  if (finalMinor === 0) return discountPercent === (initialMinor === 0 ? 0 : 100);
  if (finalMinor === initialMinor) return discountPercent === 0;
  // Stores round or truncate their published percentages.
  return (
    discountPercent < 100 &&
    Math.abs(discountPercent * initialMinor - 100 * (initialMinor - finalMinor)) <= initialMinor
  );
}

// SQL equivalent of the amount and discount checks above for STRICT price tables.
export function validStoredAmountsSql(row: string): string {
  const initial = `${row}.initial_minor`;
  const final = `${row}.final_minor`;
  const discount = `${row}.discount_percent`;
  return `(${row}.currency IN (${Object.keys(CURRENCY_EXPONENT)
    .map((code) => `'${code}'`)
    .join(",")}) AND ${initial} BETWEEN 0 AND ${MAX_MINOR} AND ${final} BETWEEN 0 AND ${initial}
    AND ${discount} BETWEEN 0 AND 100 AND CASE
      WHEN ${final} = 0 THEN ${discount} = CASE WHEN ${initial} = 0 THEN 0 ELSE 100 END
      WHEN ${final} = ${initial} THEN ${discount} = 0
      ELSE ${discount} < 100 AND ABS(${discount} * ${initial} - 100 * (${initial} - ${final})) <= ${initial}
    END)`;
}

export function isValidPriceAmounts(
  currency: string | null,
  initial: number | null,
  final: number | null,
  discount: number | null,
) {
  return (
    currency !== null &&
    currencyExponent(currency) !== null &&
    isValidMinorAmount(initial) &&
    isValidMinorAmount(final) &&
    isValidDiscount(initial, final, discount)
  );
}

export function isValidPricedOffer(offer: PricedOffer): boolean {
  if (
    !isValidPriceAmounts(
      offer.currency,
      offer.initialMinor,
      offer.finalMinor,
      offer.discountPercent,
    )
  )
    return false;
  if (
    offer.saleEndsAt !== undefined &&
    offer.saleEndsAt !== null &&
    (!Number.isSafeInteger(offer.saleEndsAt) || offer.saleEndsAt <= 0)
  ) {
    return false;
  }
  if (offer.member !== undefined && offer.member !== null) {
    if (
      typeof offer.member.program !== "string" ||
      offer.member.program.length === 0 ||
      !isValidMinorAmount(offer.member.priceMinor) ||
      offer.member.priceMinor >= offer.finalMinor
    ) {
      return false;
    }
    if (
      offer.member.endsAt !== null &&
      (!Number.isSafeInteger(offer.member.endsAt) || offer.member.endsAt <= 0)
    ) {
      return false;
    }
  }
  return true;
}

export function readDecimalPrice(raw: unknown, currency: string): ProviderRead<number> {
  return readProvider(raw, (value) =>
    typeof value === "string" ? decimalTextToMinor(value, currency) : undefined,
  );
}
