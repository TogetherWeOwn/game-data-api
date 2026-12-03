// Minor-unit scale per ISO 4217 currency. Default is 2 decimals; listed
// currencies differ. Stores send display strings ("¥1,400", "1.234,56 €") or
// numbers in their own scale, so adapters convert through here.

const ZERO_DECIMAL = new Set([
  "JPY", "KRW", "CLP", "ISK", "VND", "UGX", "PYG", "XAF", "XOF",
]);
const THREE_DECIMAL = new Set(["KWD", "BHD", "OMR", "JOD", "TND"]);

// ISO 4217 exponents, matching src/prices/money.ts CURRENCY_EXPONENT.
export function currencyScale(currency: string): number {
  const c = currency.toUpperCase();
  if (ZERO_DECIMAL.has(c)) return 0;
  if (THREE_DECIMAL.has(c)) return 3;
  return 2;
}

/** Convert a number in a given decimal scale into the currency's minor units. */
export function rescale(value: number, fromScale: number, currency: string): number {
  const to = currencyScale(currency);
  return Math.round(value * 10 ** (to - fromScale));
}

/** Parse a decimal amount (number or numeric string with "." decimal) to minor units. */
export function decimalToMinor(amount: number | string, currency: string): number {
  const n = typeof amount === "number" ? amount : Number(amount);
  if (!Number.isFinite(n)) throw new Error(`bad amount ${String(amount)}`);
  return Math.round(n * 10 ** currencyScale(currency));
}

/**
 * Parse a localised display price ("$69.99", "€ 59,99", "¥1,400", "R$ 349,90",
 * "1 299,00 zł", "Free") into minor units. Returns null when no number is present.
 */
/** Largest amount any adapter accepts, in minor units (10^10: $100M, ¥10G). */
export const MAX_MINOR = 10_000_000_000;

export function displayPriceToMinor(display: string, currency: string): number | null {
  // A price display never carries a sign or accounting brackets: "-€5", "€5-",
  // "+$5" and "($5)" are malformed, not 500.
  if (display.length > 40 || /[-−+()]/.test(display)) return null;
  // Exactly one amount: "$10.00–$20.00" or "From $5 to $9" is not a price.
  const match = /^[^\d]*(\d(?:[\d.,\s']*\d)?)[^\d]*$/.exec(display);
  if (!match) return null;
  const token = match[1]!;
  const scale = currencyScale(currency);
  // Split off a decimal part: the last "." or "," followed by 1–2 digits (3 for
  // three-decimal currencies). Anything else is digit grouping.
  let intPart = token;
  let frac = "";
  const dec = /([.,])(\d+)$/.exec(token);
  if (dec && (dec[2]!.length <= 2 || (scale === 3 && dec[2]!.length === 3))) {
    intPart = token.slice(0, dec.index);
    frac = dec[2]!;
  }
  // The integer part is plain digits or groups of three under one separator
  // that differs from the decimal mark: "$10 20" or "1.23,4.56" is not a price.
  if (!/^\d+$/.test(intPart)) {
    const group = /^\d{1,3}([.,\s'])\d{3}(?:\1\d{3})*$/.exec(intPart);
    if (!group || (frac && group[1] === dec![1])) return null;
  }
  // Decimals past the currency's exponent must be zero (a ₩99,900.05 is not a won price).
  if (frac.length > scale && /[1-9]/.test(frac.slice(scale))) return null;
  const whole = Number(intPart.replace(/\D/g, ""));
  const fracNum = scale === 0 ? 0 : Number(frac.padEnd(scale, "0").slice(0, scale));
  const minor = whole * 10 ** scale + fracNum;
  return Number.isSafeInteger(minor) && minor <= MAX_MINOR ? minor : null;
}

/** A store amount we may store: a non-negative safe integer no larger than MAX_MINOR. */
export function isValidMinor(n: unknown): n is number {
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 0 && n <= MAX_MINOR;
}

export function discountPercent(priceMinor: number, baseMinor: number): number {
  if (baseMinor <= 0 || priceMinor >= baseMinor) return 0;
  return Math.round((1 - priceMinor / baseMinor) * 100);
}
