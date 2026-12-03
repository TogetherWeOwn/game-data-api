// Classify a Battle.net shop response for block detection (pipeline §4).

import { flightText } from "./parse";

export type ResponseClass = "ok" | "blocked" | "empty";

export interface RawResponse {
  status: number;
  body: string;
  /** Location header for 3xx responses (the runner must not follow redirects). */
  location?: string | null;
}

const CHALLENGE_MARKERS = [
  "cf-challenge",
  "challenge-platform",
  "Just a moment...",
  "captcha",
  "Access Denied",
  "_Incapsula_Resource",
  "px-captcha",
  "datadome",
];

/**
 * - `blocked`: 403/429/503, a challenge or captcha page, or a redirect to a
 *   login that is not the anonymous SSO probe.
 * - `empty`: a page with no price data, a 404/410 for a delisted product, or
 *   the legacy-storefront redirect to
 *   the anonymous SSO probe (`optLogin=true`; e.g. /family/starcraft-ii, seen
 *   2026-12-02). Neither is a block; the parse-rate signal still applies.
 * - `ok`: a 200 carrying flight data with at least one price object.
 */
/**
 * The shop's silent anonymous SSO check: a redirect to Battle.net's own OAuth
 * authorize endpoint with exactly `optLogin=true`. Anything else that leaves
 * the page (a real login, a challenge) is a block.
 */
export function isAnonymousSsoProbe(location: string | null | undefined, base = "https://us.shop.battle.net/"): boolean {
  if (!location) return false;
  let url: URL;
  try {
    url = new URL(location, base);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.searchParams.getAll("optLogin").join(",") !== "true") return false;
  // Measured 2026-12-02: shop /api/auth/login → oauth.battle.net/authorize →
  // back; legacy pages go to the shop's /oauth2/authorization/storefront.
  const shop = /^(?:us|eu|kr|tw)\.shop\.battle\.net$/.test(url.hostname);
  const oauth = /^(?:[a-z]{2}\.)?oauth\.battle\.net$/.test(url.hostname);
  return (
    (shop && (url.pathname === "/api/auth/login" || url.pathname === "/oauth2/authorization/storefront")) ||
    (oauth && /^\/(?:oauth\/)?authorize$/.test(url.pathname))
  );
}

export function classifyBattlenet(res: RawResponse): ResponseClass {
  if (res.status === 403 || res.status === 429 || res.status === 503) return "blocked";
  if (res.status >= 300 && res.status < 400) {
    if (isAnonymousSsoProbe(res.location)) return "empty";
    return "blocked";
  }
  // A product the shop's own pages still link but no longer sells (measured
  // 2026-12-03: 7 of 107 US product links). Not a block.
  if (res.status === 404 || res.status === 410) return "empty";
  if (res.status !== 200) return "blocked";
  // Evidence comes from the decoded flight data, the same text the parser reads,
  // whether the page is raw RSC or HTML with inlined (escaped) chunks.
  const flight = flightText(res.body);
  const hasPrices = /"price":\{/.test(flight);
  const hasFamilies = /\/family\/[A-Za-z0-9]/.test(flight);
  const head = res.body.slice(0, 20000);
  if (CHALLENGE_MARKERS.some((m) => head.includes(m)) && !hasPrices && !hasFamilies) return "blocked";
  // A page carries prices, or (the shop home) the game-family navigation the
  // sweep expands from.
  if (!hasPrices && !hasFamilies) return "empty";
  return "ok";
}
