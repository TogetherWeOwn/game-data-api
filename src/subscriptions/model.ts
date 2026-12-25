export const REGION = "US";
export const SERVICES = [
  "game-pass",
  "ea-play",
  "ubisoft-plus",
  "ps-plus",
  "apple-arcade",
] as const;
export type Service = (typeof SERVICES)[number];

export const PLATFORMS = [
  "pc",
  "xbox-one",
  "xbox-series",
  "ps4",
  "ps5",
  "iphone",
  "ipad",
  "mac",
  "apple-tv",
] as const;
export type Platform = (typeof PLATFORMS)[number];
export const PLANS = [
  "pc",
  "ultimate",
  "ea-play",
  "ea-play-pro",
  "premium",
  "classics",
  "extra",
  "arcade",
] as const;
export type Plan = (typeof PLANS)[number];

export const PROVIDER = {
  "game-pass": "xbox",
  "ea-play": "ea",
  "ubisoft-plus": "ubisoft",
  "ps-plus": "psn",
  "apple-arcade": "appstore",
} as const;

export interface Membership {
  plan: Plan;
  platform: Platform;
  storeId: string;
  sourceUrl: string;
  conceptId?: string;
  titleKey?: string;
  streamingSupported?: boolean;
}
