import type { Rejected } from "../prices/types";

export interface FetchRequest {
  url: string;
  method?: "GET" | "POST";
  headers?: Record<string, string>;
  body?: string;
  expect: "json" | "html";
  key: string;
}

export type OfferKind = "game" | "edition" | "dlc" | "bundle" | "currency" | "other";

export interface NormalizedOffer {
  store: "psn" | "battlenet";
  storeProductId: string;
  storeGroupId?: string;
  psnConceptId?: string;
  title: string;
  edition?: string;
  kind: OfferKind;
  region: string;
  currency: string;
  priceMinor: number;
  basePriceMinor: number;
  discountPercent: number;
  saleEndsAt?: string;
  isFree: boolean;
  unpriced?: boolean;
  subscriptions?: string[];
  subscriptionPriceMinor?: number;
  subscriptionProgram?: string;
  subscriptionPriceEndsAt?: string;
  memberUpsell?: "none" | "discount";
  slug?: string;
  url: string;
}

export interface ParseResult {
  offers: NormalizedOffer[];
  next: FetchRequest[];
  seen: number;
  parsed: number;
  rejected?: Rejected[];
}
