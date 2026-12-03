/**
 * ISO 4217 minor-unit exponents for every currency a configured region can return.
 * Prices are stored as integers in these minor units (JPY 1 = 1, USD 1.00 = 100).
 * An unknown currency is rejected rather than guessed.
 */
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

export function currencyExponent(currency: string): number | null {
  return Object.hasOwn(CURRENCY_EXPONENT, currency) ? CURRENCY_EXPONENT[currency] : null;
}

/**
 * Converts an amount a store reports in hundredths of the major unit (Steam reports ¥1,400 as
 * 140000 and $59.99 as 5999) into ISO minor units. Returns null when the value cannot be
 * represented exactly, so a malformed price is never rounded into a plausible wrong one.
 */
export function hundredthsToMinor(hundredths: number, currency: string): number | null {
  const exponent = currencyExponent(currency);
  if (exponent === null || !Number.isSafeInteger(hundredths) || hundredths < 0) {
    return null;
  }
  const divisor = 10 ** (2 - exponent);
  return hundredths % divisor === 0 ? hundredths / divisor : null;
}

/**
 * Converts a decimal major amount (19.99, JPY 12280.0) into ISO minor units. Returns null when
 * the amount has more decimals than the currency allows, instead of rounding to a wrong price.
 */
export function majorToMinor(amount: number, currency: string): number | null {
  const exponent = currencyExponent(currency);
  if (exponent === null || !Number.isFinite(amount) || amount < 0) {
    return null;
  }
  const scaled = amount * 10 ** exponent;
  const minor = Math.round(scaled);
  // Binary floats put 19.99 * 100 at 1998.9999999999998; anything further off has extra decimals.
  return Math.abs(scaled - minor) < 1e-6 * Math.max(1, minor) && Number.isSafeInteger(minor) ? minor : null;
}

/**
 * Reads the amount from a store's own display string ("$59.99", "17,99€", "¥ 2,633",
 * "1 049,--€", "R$ 59,90") as minor units of `currency`, for cross-checking a numeric field.
 * A currency with decimals must show exactly that many after the last "." or ","; one without
 * decimals must show none, so "$59" can never vouch for 59 cents. Returns null when the string
 * does not fit those rules.
 */
export function displayToMinor(formatted: string, currency: string): number | null {
  const exponent = currencyExponent(currency);
  // Exactly one amount and no sign: "-$0.59" or "$5 or $10" vouch for nothing.
  const amounts = formatted.match(/\d[\d.,\s\u00a0\u202f']*(?:--)?/g) ?? [];
  if (exponent === null || amounts.length !== 1 || /[-+\u2212]/.test(formatted.replace("--", ""))) {
    return null;
  }
  const number = amounts[0].trim();
  if (exponent === 0) {
    // Separators group thousands only ("2,633", "12 280").
    return /^\d{1,3}([.,\s\u00a0\u202f']\d{3})*$|^\d+$/.test(number) ? Number(number.replace(/\D/g, "")) : null;
  }
  const decimals = new RegExp(`^(\\d{1,3}(?:[.,\\s\\u00a0\\u202f']\\d{3})*|\\d+)[.,](\\d{${exponent}}|--)$`).exec(number);
  if (decimals === null) {
    return null;
  }
  const major = Number(decimals[1].replace(/\D/g, ""));
  const minor = decimals[2] === "--" ? 0 : Number(decimals[2]);
  return major * 10 ** exponent + minor;
}

/**
 * Converts a store's plain decimal text ("19.99", "1950", JPY "1950.00", IDR "444500.00") into
 * ISO minor units. Digits beyond the currency's exponent must be zeros; anything else (signs,
 * separators, exponents, extra precision) returns null rather than a rounded price.
 */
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
  const minor = Number(parts[1]) * 10 ** exponent + Number(fraction.slice(0, exponent).padEnd(exponent, "0") || "0");
  return Number.isSafeInteger(minor) ? minor : null;
}
