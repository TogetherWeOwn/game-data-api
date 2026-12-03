import type { Region } from "../../prices/types";

/**
 * Ubisoft Store sells through 18 storefront sites; several price in more than one currency
 * from one search index (anz: AUD+NZD, eu: EUR+PLN+SEK+…, br: BRL+MXN+ARS+…, sea: SGD+HKD+…).
 * Each region below names the site whose index carries its currency. Discovered live
 * 2026-12-02 from the store's own Algolia app (listIndexes on its public search key).
 */
export const UBISOFT_REGION_SITE: Readonly<Record<string, { site: string; currency: string }>> = {
  us: { site: "us", currency: "USD" },
  ca: { site: "ca", currency: "CAD" },
  gb: { site: "uk", currency: "GBP" },
  de: { site: "de", currency: "EUR" },
  fr: { site: "fr", currency: "EUR" },
  es: { site: "es", currency: "EUR" },
  it: { site: "it", currency: "EUR" },
  nl: { site: "nl", currency: "EUR" },
  at: { site: "at", currency: "EUR" },
  ie: { site: "ie", currency: "EUR" },
  pl: { site: "eu", currency: "PLN" },
  cz: { site: "eu", currency: "CZK" },
  hu: { site: "eu", currency: "HUF" },
  se: { site: "eu", currency: "SEK" },
  dk: { site: "eu", currency: "DKK" },
  no: { site: "ie", currency: "NOK" },
  ua: { site: "ie", currency: "UAH" },
  tr: { site: "tr", currency: "TRY" },
  au: { site: "anz", currency: "AUD" },
  nz: { site: "anz", currency: "NZD" },
  jp: { site: "jp", currency: "JPY" },
  kr: { site: "kr", currency: "KRW" },
  cn: { site: "cn", currency: "CNY" },
  sg: { site: "sea", currency: "SGD" },
  hk: { site: "sea", currency: "HKD" },
  tw: { site: "sea", currency: "TWD" },
  my: { site: "sea", currency: "MYR" },
  id: { site: "sea", currency: "IDR" },
  ph: { site: "sea", currency: "PHP" },
  th: { site: "sea", currency: "THB" },
  br: { site: "br", currency: "BRL" },
  mx: { site: "br", currency: "MXN" },
  ar: { site: "br", currency: "ARS" },
  cl: { site: "br", currency: "CLP" },
  co: { site: "br", currency: "COP" },
  pe: { site: "br", currency: "PEN" },
  uy: { site: "br", currency: "UYU" },
  cr: { site: "br", currency: "CRC" },
};

/** Every region Ubisoft prices in; the engine may enable a subset. */
export const UBISOFT_REGIONS: readonly Region[] = Object.entries(UBISOFT_REGION_SITE).map(
  ([code, { currency }]) => ({ code, currency }),
);

/** Ubisoft Store product ids are 24-hex-digit catalogue ids. */
export const UBISOFT_PRODUCT_ID = /^[0-9a-f]{24}$/;

/** Ubisoft's Algolia application id (public; ships in every store page). */
export const UBISOFT_ALGOLIA_APP_ID = "XELY3U4LOD";

/** One index per site; `default` carries the same prices as the site's locale indexes. */
export function ubisoftIndexName(site: string): string {
  return `production__${site}_ubisoft__products__default__best_sellers`;
}
