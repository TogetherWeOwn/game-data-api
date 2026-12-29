import { isCurrencyAffix, MAX_MINOR } from "../prices/money";

export { MAX_MINOR };

const ZERO_DECIMAL = new Set(["JPY", "KRW", "CLP", "ISK", "VND", "UGX", "PYG", "XAF", "XOF"]);
const THREE_DECIMAL = new Set(["KWD", "BHD", "OMR", "JOD", "TND"]);
const UNSIGNED_DECIMAL = /^(?:0|[1-9]\d*)(?:\.\d+)?$/;
const BILLING_PERIOD_SUFFIX = /\s*\/\s*(?:month|mo|year|yr|quarter|week)$/i;

export function currencyScale(currency: string): number {
  const c = currency.toUpperCase();
  if (ZERO_DECIMAL.has(c)) return 0;
  if (THREE_DECIMAL.has(c)) return 3;
  return 2;
}

export function rescale(value: number, fromScale: number, currency: string): number {
  const to = currencyScale(currency);
  return Math.round(value * 10 ** (to - fromScale));
}

export function decimalToMinor(amount: number | string, currency: string): number {
  let n: number;
  if (typeof amount === "string") {
    if (!UNSIGNED_DECIMAL.test(amount)) throw new Error(`bad amount ${amount}`);
    n = Number(amount);
  } else {
    n = amount;
  }
  if (!Number.isFinite(n) || n < 0) throw new Error(`bad amount ${String(amount)}`);
  const minor = Math.round(n * 10 ** currencyScale(currency));
  // Number() turns a decimal below 5e-324 into 0, so a string is positive by its digits.
  const positive = typeof amount === "string" ? /[1-9]/.test(amount) : n > 0;
  if ((positive && minor === 0) || !isValidMinor(minor)) {
    throw new Error(`bad amount ${String(amount)}`);
  }
  return minor === 0 ? 0 : minor;
}

export function displayPriceToMinor(display: string, currency: string): number | null {
  if (display.length > 40 || /[-−+()]/.test(display)) return null;
  const match = /^([^\d]*)(\d(?:[\d.,\s\u00a0\u202f']*\d)?)([^\d]*)$/.exec(display);
  if (!match) return null;
  const suffix = match[3].replace(BILLING_PERIOD_SUFFIX, "");
  if (!isCurrencyAffix(match[1], currency) || !isCurrencyAffix(suffix, currency)) return null;
  const token = match[2];
  const scale = currencyScale(currency);
  let intPart = token;
  let frac = "";
  const dec = /([.,])(\d+)$/.exec(token);
  if (dec && (dec[2].length <= 2 || (scale === 3 && dec[2].length === 3))) {
    intPart = token.slice(0, dec.index);
    frac = dec[2];
  }
  if (!/^(?:0|[1-9]\d*)$/.test(intPart)) {
    const group = /^[1-9]\d{0,2}([.,\s\u00a0\u202f'])\d{3}(?:\1\d{3})*$/.exec(intPart);
    if (!group || (frac && group[1] === dec![1])) return null;
  }
  if (frac.length > scale && /[1-9]/.test(frac.slice(scale))) return null;
  const whole = Number(intPart.replace(/\D/g, ""));
  const fracNum = scale === 0 ? 0 : Number(frac.padEnd(scale, "0").slice(0, scale));
  const minor = whole * 10 ** scale + fracNum;
  return Number.isSafeInteger(minor) && minor <= MAX_MINOR ? minor : null;
}

export function isValidMinor(n: unknown): n is number {
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 0 && n <= MAX_MINOR;
}

export function discountPercent(priceMinor: number, baseMinor: number): number {
  if (baseMinor <= 0 || priceMinor >= baseMinor) return 0;
  if (priceMinor === 0) return 100;
  return Math.min(99, Math.round((100 * (baseMinor - priceMinor)) / baseMinor));
}
