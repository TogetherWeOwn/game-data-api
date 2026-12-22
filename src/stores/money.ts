const ZERO_DECIMAL = new Set(["JPY", "KRW", "CLP", "ISK", "VND", "UGX", "PYG", "XAF", "XOF"]);
const THREE_DECIMAL = new Set(["KWD", "BHD", "OMR", "JOD", "TND"]);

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
  const n = typeof amount === "number" ? amount : Number(amount);
  if (!Number.isFinite(n)) throw new Error(`bad amount ${String(amount)}`);
  return Math.round(n * 10 ** currencyScale(currency));
}

export const MAX_MINOR = 10_000_000_000;

export function displayPriceToMinor(display: string, currency: string): number | null {
  if (display.length > 40 || /[-−+()]/.test(display)) return null;
  const match = /^[^\d]*(\d(?:[\d.,\s']*\d)?)[^\d]*$/.exec(display);
  if (!match) return null;
  const token = match[1];
  const scale = currencyScale(currency);
  let intPart = token;
  let frac = "";
  const dec = /([.,])(\d+)$/.exec(token);
  if (dec && (dec[2].length <= 2 || (scale === 3 && dec[2].length === 3))) {
    intPart = token.slice(0, dec.index);
    frac = dec[2]!;
  }
  if (!/^\d+$/.test(intPart)) {
    const group = /^\d{1,3}([.,\s'])\d{3}(?:\1\d{3})*$/.exec(intPart);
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
  return Math.round((100 * (baseMinor - priceMinor)) / baseMinor);
}
