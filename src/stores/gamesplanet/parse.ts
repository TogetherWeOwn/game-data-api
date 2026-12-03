import { decimalTextToMinor } from "../../prices/money";
import type { ListingParse, Offer, OfferMeta, ResponseClass } from "../../prices/types";
import { discountPercent, editionFromTitle, xmlChild, xmlElements } from "../shared";
import { GAMESPLANET_PRODUCT_ID, gamesplanetShardOf, type GamesplanetRegion } from "./plan";

/** A feed is XML; anything else on a 200 (a challenge page) is a block, and a 404 a moved feed. */
export function classifyGamesplanet(response: { status: number; body: string }): ResponseClass {
  if (response.status === 404) return "broken";
  if (response.status !== 200) return "blocked";
  return /^\s*<(\?xml|products[\s>])/.test(response.body) ? "ok" : "blocked";
}

/** `/game/<slug>--<uid>` → slug. */
export function gamesplanetSlug(link: string | undefined, productId: string): string | undefined {
  const match = /\/game\/([a-z0-9_-]+)--([0-9-]+)$/.exec(link ?? "");
  return match !== null && match[2] === productId ? match[1] : undefined;
}

function countries(list: string): string[] {
  return list.split(",").map((code) => code.trim().toUpperCase()).filter((code) => code !== "");
}

function meta(product: string, productId: string): OfferMeta {
  const title = xmlChild(product, "name");
  const steam = /^app\/([1-9][0-9]{0,9})$/.exec(xmlChild(product, "steam_id") ?? "");
  // Steam subs and bundles are several products; only an app id names one game.
  const isBundle = /^(sub|bundle)\//.test(xmlChild(product, "steam_id") ?? "");
  const result: OfferMeta = { kind: isBundle ? "bundle" : "game" };
  if (title !== undefined && title !== "") {
    result.title = title;
    const edition = editionFromTitle(title);
    if (edition !== undefined) result.edition = edition;
  }
  const slug = gamesplanetSlug(xmlChild(product, "link"), productId);
  if (slug !== undefined) result.slug = slug;
  if (steam !== null) result.steamAppId = steam[1];
  return result;
}

/**
 * One storefront feed. `price_base` is the price the store strikes through and `price` what it
 * charges; most products carry a standing 10 % below `price_base`, which the store itself shows as a
 * discount. The feed names no sale end, so `saleEndsAt` is left out (the engine keeps any end it has).
 * A product the storefront's country may not buy (whitelist or blacklist) is `unavailable`.
 * With `shard`, only that shard's products are returned; a broken feed is rejected whole either way.
 */
export function parseGamesplanetFeed(body: string, region: GamesplanetRegion, shard: number | null = null): ListingParse {
  const offers: Offer[] = [];
  const rejected: { productId: string; reason: string }[] = [];
  const products = xmlElements(body, "product");
  // The feed always lists the whole store: an empty or cut one is a broken read, never a smaller store.
  if (products === null || products.length === 0 || !/<\/products>\s*$/.test(body)) {
    return { offers, rejected: [{ productId: "feed", reason: "incomplete_feed" }] };
  }
  for (const product of products) {
    const productId = xmlChild(product, "uid") ?? "";
    if (shard !== null && gamesplanetShardOf(productId) !== shard) continue;
    if (!GAMESPLANET_PRODUCT_ID.test(productId)) {
      rejected.push({ productId: productId.slice(0, 40) || "unknown", reason: "bad_uid" });
      continue;
    }
    const offerMeta = meta(product, productId);
    const whitelistText = xmlChild(product, "country_whitelist");
    const blacklistText = xmlChild(product, "country_blacklist");
    // A restriction field the feed always carries (empty when unrestricted) is never read as "none".
    if (whitelistText === undefined || blacklistText === undefined) {
      rejected.push({ productId, reason: "missing_regions" });
      continue;
    }
    const whitelist = countries(whitelistText);
    const blacklist = countries(blacklistText);
    if ((whitelist.length > 0 && !whitelist.includes(region.country)) || blacklist.includes(region.country)) {
      offers.push({ productId, status: "unavailable", meta: offerMeta });
      continue;
    }
    const finalMinor = decimalTextToMinor(xmlChild(product, "price") ?? "", region.currency);
    const initialMinor = decimalTextToMinor(xmlChild(product, "price_base") ?? "", region.currency);
    if (finalMinor === null || initialMinor === null) {
      rejected.push({ productId, reason: "bad_price" });
      continue;
    }
    if (finalMinor > initialMinor) {
      rejected.push({ productId, reason: "inconsistent_discount" });
      continue;
    }
    offers.push({
      productId,
      status: "priced",
      currency: region.currency,
      initialMinor,
      finalMinor,
      discountPercent: discountPercent(initialMinor, finalMinor),
      ...(finalMinor < initialMinor ? {} : { saleEndsAt: null }),
      meta: offerMeta,
    });
  }
  return { offers, rejected };
}
