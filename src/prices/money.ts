import { readProvider, type ProviderRead } from "../provider";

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

/** Steam reports ¥1,400 as 140000 and $59.99 as 5999. */
export function hundredthsToMinor(hundredths: number, currency: string): number | null {
  const exponent = currencyExponent(currency);
  if (exponent === null || !Number.isSafeInteger(hundredths) || hundredths < 0) {
    return null;
  }
  const divisor = 10 ** (2 - exponent);
  return hundredths % divisor === 0 ? hundredths / divisor : null;
}

export function majorToMinor(amount: number, currency: string): number | null {
  const exponent = currencyExponent(currency);
  if (exponent === null || !Number.isFinite(amount) || amount < 0) {
    return null;
  }
  const scaled = amount * 10 ** exponent;
  const minor = Math.round(scaled);
  // Binary floats put 19.99 * 100 at 1998.9999999999998; anything further off has extra decimals.
  return Math.abs(scaled - minor) < 1e-6 * Math.max(1, minor) && Number.isSafeInteger(minor)
    ? minor
    : null;
}

export function displayToMinor(formatted: string, currency: string): number | null {
  const exponent = currencyExponent(currency);
  const amounts = formatted.match(/\d[\d.,\s\u00a0\u202f']*(?:--)?/g) ?? [];
  if (exponent === null || amounts.length !== 1 || /[-+\u2212]/.test(formatted.replace("--", ""))) {
    return null;
  }
  const number = amounts[0].trim();
  if (exponent === 0) {
    return /^\d{1,3}([.,\s\u00a0\u202f']\d{3})*$|^\d+$/.test(number)
      ? Number(number.replace(/\D/g, ""))
      : null;
  }
  const decimals = new RegExp(
    `^(\\d{1,3}(?:[.,\\s\\u00a0\\u202f']\\d{3})*|\\d+)[.,](\\d{${exponent}}|--)$`,
  ).exec(number);
  if (decimals === null) {
    return null;
  }
  const major = Number(decimals[1].replace(/\D/g, ""));
  const minor = decimals[2] === "--" ? 0 : Number(decimals[2]);
  return major * 10 ** exponent + minor;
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

export function readDecimalPrice(raw: unknown, currency: string): ProviderRead<number> {
  return readProvider(raw, (value) =>
    typeof value === "string" ? decimalTextToMinor(value, currency) : undefined,
  );
}
