import { majorToMinor } from "../../prices/money";
import {
  FetchFailure,
  type ListingParse,
  type Offer,
  type OfferMeta,
  type ParseResult,
  type PlanEntry,
  type Region,
} from "../../prices/types";
import {
  decodeXmlText,
  editionFromTitle,
  groupedNumber,
  hasSingleListingPrice,
  pricedOffer,
} from "../shared";
import {
  GAMEBILLET_MAX_PAGES,
  GAMEBILLET_PAGE_SIZE,
  GAMEBILLET_PRODUCT_ID,
  gamebilletPageEntry,
  gamebilletPageOf,
} from "./plan";

// Current listings and product pages share a price summary. Discounts remain signals, even
// with a previous price. Only the product confirms activation and sale timing.
const PRICE_SUMMARY =
  /<div class="product-price-summary">\s*<span class="current-price">([^<]+)<\/span>\s*(?:<del class="previous-price">([^<]+)<\/del>\s*<span class="discount-badge">-([0-9]{1,3})%<\/span>\s*)?<\/div>/;
const CARD_ACTION =
  /addproducttocart\/catalog\/[0-9]+\/[^>]*>\s*<i[^>]*><\/i>\s*<span>(Add|Sold Out)<\/span>/;
const CARD_START = /<div class="grid-item grid-item--card[^"]*">/g;
const CARD_LINK = /<a href="\/([^"/?#]{1,600})" title="Show details for ([^"]*)"/;
const CARD_BUY =
  /addproducttocart\/catalog\/[0-9]+\/[^>]*>\s*([^<]*?)\s*<\/a>\s*(?:<span>\s*([^<]*?)\s*<\/span>)?/;
const TOTAL_PAGES = /<div class="total-pages">\s*([0-9]+)\s*\/\s*([0-9]+)\s*<\/div>/;
const SALE = /^Sale\s+([0-9]{1,3})\s*%$/i;
const SOLD_OUT = /^Sold\s*Out$/i;
const BUY_NOW = /^Buy\s*Now$/i;

const DLC =
  /\b(?:DLC|Soundtrack|OST|Season Pass|Expansion Pass|Expansion|Add-?on|Costume Pack|Skin Pack)\b/i;
const BUNDLE = /\b(?:Bundle|Collection|Franchise Pack)\b/i;
const SYMBOLS: Readonly<Record<string, string>> = { USD: "$" };

/** Kind and edition from the title: the store marks neither in its markup. */
export function gamebilletMeta(title: string, slug?: string): OfferMeta {
  const meta: OfferMeta = { title, ...(slug && { slug }) };
  if (DLC.test(title)) return { ...meta, kind: "dlc" };
  if (BUNDLE.test(title)) return { ...meta, kind: "bundle" };
  const edition = editionFromTitle(title);
  return edition === undefined ? { ...meta, kind: "game" } : { ...meta, kind: "edition", edition };
}

export function gamebilletAmount(text: string, currency: string): number | null {
  const decoded = decodeXmlText(text).trim();
  const symbol = SYMBOLS[currency];
  if (symbol === undefined || !decoded.startsWith(symbol)) return null;
  const amount = decoded.slice(symbol.length).trimStart();
  if (!/^(?:[0-9]{1,6}|[1-9][0-9]{0,2},[0-9]{3})(?:\.[0-9]{1,2})?$/.test(amount)) return null;
  return groupedNumber(amount);
}

function parseCard(
  card: string,
  region: Region,
  exactPriceIds: Set<string>,
): Offer | { productId: string; reason: string } {
  const link = CARD_LINK.exec(card);
  if (link === null) return { productId: "(missing link)", reason: "no_product_link" };
  const productId = link[1];
  if (!GAMEBILLET_PRODUCT_ID.test(productId)) return { productId, reason: "bad_slug" };
  const title = decodeXmlText(link[2]).trim();
  if (title === "") return { productId, reason: "missing_title" };
  const meta = gamebilletMeta(title, productId);
  const summary = PRICE_SUMMARY.exec(card);
  let priceStart: number;
  let regular: boolean;
  let amount: string;
  let discountPercent: number;
  const action = CARD_ACTION.exec(card);
  if (action?.[1] === "Sold Out") return { productId, status: "unavailable", meta };
  if (summary && action) {
    priceStart = summary.index;
    regular = summary[2] === undefined;
    amount = summary[1];
    discountPercent = Number(summary[3] ?? 0);
  } else {
    const buy = CARD_BUY.exec(card);
    if (buy === null) return { productId, status: "no_price", meta };
    const label = decodeXmlText(buy[1]).trim();
    if (SOLD_OUT.test(label)) return { productId, status: "unavailable", meta };
    const sale = SALE.exec(label);
    if (sale === null && !BUY_NOW.test(label))
      return { productId, reason: `label_${label.slice(0, 40)}` };
    if (buy[2] === undefined) return { productId, status: "no_price", meta };
    priceStart = card.indexOf(">", buy.index) + 1;
    regular = sale === null && !card.includes("product-price-summary");
    amount = buy[2];
    discountPercent = sale === null ? 0 : Number(sale[1]);
  }
  const now = gamebilletAmount(amount, region.currency);
  const finalMinor = now === null ? null : majorToMinor(now, region.currency);
  if (finalMinor === null) return { productId, reason: `price_${amount}` };
  if (
    regular &&
    finalMinor > 0 &&
    !/previous-price|discount-badge|countdown-timer|sold\s*out|\bdisabled\b/i.test(card) &&
    card.match(/addproducttocart\/catalog\//g)?.length === 1 &&
    hasSingleListingPrice(card, card.slice(priceStart).split("</div>", 1)[0])
  )
    exactPriceIds.add(productId);
  return {
    productId,
    status: "priced",
    currency: region.currency,
    initialMinor: finalMinor,
    finalMinor,
    discountPercent,
    meta,
  };
}

export function parseGamebilletPage(
  html: string,
  region: Region,
): ListingParse & { page: number; pages: number } {
  const total = TOTAL_PAGES.exec(html);
  const starts = [...html.matchAll(CARD_START)].map((match) => match.index);
  // An empty listing has no pager; anything else without one is not a listing page.
  if (total === null && starts.length > 0)
    throw new FetchFailure("broken_gamebillet:missing_pager", false);
  if (total === null && !/class="catalog-page/.test(html))
    throw new FetchFailure("broken_gamebillet:not_listing", false);
  if (starts.length > GAMEBILLET_PAGE_SIZE)
    throw new FetchFailure("broken_gamebillet:oversized_page", false);
  const page = total === null ? 1 : Number(total[1]);
  const pages = total === null ? 0 : Number(total[2]);
  if (pages > GAMEBILLET_MAX_PAGES || (pages === 0 && starts.length > 0)) {
    throw new FetchFailure("broken_gamebillet:page_count", false);
  }
  if (!Number.isSafeInteger(page) || page < 1)
    throw new FetchFailure("broken_gamebillet:wrong_page", false);
  const offers: Offer[] = [];
  const rejected: { productId: string; reason: string }[] = [];
  const seen = new Set<string>();
  const exactPriceIds = new Set<string>();
  starts.forEach((start, index) => {
    const parsed = parseCard(
      html.slice(start, starts[index + 1] ?? html.length),
      region,
      exactPriceIds,
    );
    if (seen.has(parsed.productId)) {
      exactPriceIds.delete(parsed.productId);
      return;
    }
    seen.add(parsed.productId);
    if ("reason" in parsed) rejected.push(parsed);
    else offers.push(parsed);
  });
  return { offers, rejected, page, pages, exactPriceIds };
}

export function parseGamebilletListing(
  html: string,
  region: Region,
  entry: PlanEntry,
): ListingParse {
  const { region: code, sweep, page } = gamebilletPageOf(entry.key);
  if (code !== region.code)
    throw new Error(`gamebillet entry ${entry.key} read for region ${region.code}`);
  const { page: shown, pages, ...parsed } = parseGamebilletPage(html, region);
  const entries = parsed.offers.length + parsed.rejected.length;
  if (page > pages && page > 1 && (shown === pages || entries === 0)) {
    return { offers: [], rejected: [], next: [], confirmedEmpty: true };
  }
  if (shown !== page) throw new FetchFailure("broken_gamebillet:wrong_page", false);
  if (page > pages && entries > 0) throw new FetchFailure("broken_gamebillet:page_count", false);
  const next = page < pages && entries > 0 ? [gamebilletPageEntry(region, sweep, page + 1)] : [];
  return { ...parsed, ...(page === 1 && { total: pages * GAMEBILLET_PAGE_SIZE }), next };
}

const TITLE = /<title>([^<]*)<\/title>/;
const ACTIVATES =
  /<span class="activate-product">(?:<[^>]*>|\s)*ACTIVATES IN ([^<]*?)\s*<\/span>/gi;
const ACTIVATION_STATUS =
  /<div class="product-activation__status">\s*<span class="product-activation__indicator"[^>]*>[^<]*<\/span>\s*<span>Activates in ([^<]+)<\/span>/gi;
const SOLD_OUT_BLOCK = /Sold\s*Out|Out of stock/i;
const MARKUP_TAG = /<\/?[a-z][\w:.-]*(?=[\s/>])(?:[^<>"']|"[^"]*"|'[^']*')*>/gi;

function hasSoldOutText(fragment: string): boolean {
  return SOLD_OUT_BLOCK.test(decodeXmlText(fragment.replace(MARKUP_TAG, " ")));
}
const BUY_BUTTON =
  /^<a\s[^<>]*>\s*Add to cart\s*(?:<ins>\s*-([0-9]{1,3})\s*%\s*<\/ins>\s*)?<\/a>(?:\s*<span>\s*([^<]*?)\s*<\/span>)?/i;
const WAS = /<del\b[^>]*>\s*([^<]*?)\s*<\/del>/;
const SALE_END =
  /^\s*ConvertUTCTimeToLocalTime\('([0-9]{2})\/([0-9]{2})\/([0-9]{4}) ([0-9]{2}):([0-9]{2}):([0-9]{2}) UTC'\)(?=\s*(?:;|$))/;

const RAW_TEXT = /^(script|style|noscript|textarea|title|iframe|xmp|noembed|noframes)$/;
const VOID_ELEMENT = /^(area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr)$/;

// Filter before finding the buy block: a template can contain a complete copy of it.
// Consume quoted attributes and raw text as units so their contents cannot introduce tags.
function productMarkup(html: string) {
  const tags = /<!--|<(\/?)([a-z][\w:.-]*)(?=[\s/>])(?:[^<>"']|"[^"]*"|'[^']*')*>/gi;
  let markup = "";
  const controls: { start: number; enabled: boolean }[] = [];
  let cursor = 0;
  let skipped = "";
  let depth = 0;
  let templateDepth = 0;
  for (let tag = tags.exec(html); tag; tag = tags.exec(html)) {
    const visible = !depth && !templateDepth;
    if (visible) markup += html.slice(cursor, tag.index);
    cursor = tags.lastIndex;
    if (tag[0] === "<!--") {
      const end = html.indexOf("-->", cursor);
      if (end < 0) return { html: markup, controls };
      cursor = tags.lastIndex = end + 3;
      continue;
    }
    const name = tag[2].toLowerCase();
    const closing = tag[1] === "/";
    if (!closing && RAW_TEXT.test(name)) {
      const close = new RegExp(`</${name}\\s*>`, "gi");
      close.lastIndex = cursor;
      const end = close.exec(html);
      if (!end) return { html: markup, controls };
      if (visible && name === "title") {
        markup += "<title>" + html.slice(cursor, end.index).replaceAll("<", "&lt;") + "</title>";
      }
      if (visible && name === "script") {
        // Keep only the store's direct timer call, never strings or data scripts.
        const attrs = readAttributes(tag[0].slice(7, -1).trimEnd());
        const type = attrs?.get("type")?.trim() ?? "";
        const timer =
          attrs && !attrs.has("src") && (!type || /^(?:text|application)\/javascript$/i.test(type))
            ? SALE_END.exec(html.slice(cursor, end.index))
            : null;
        markup += `<script>${timer?.[0] ?? ""}</script>`;
      }
      cursor = tags.lastIndex = close.lastIndex;
      continue;
    }
    // Template contents never belong to the offer, even inside a hidden container.
    if (name === "template") {
      templateDepth = Math.max(0, templateDepth + (closing ? -1 : 1));
      continue;
    }
    if (templateDepth) continue;
    // A hidden link still starts a new offer. Record its boundary before discarding
    // the link, since its price and activation can be visible siblings.
    const hidden = depth > 0 || (!closing && hiddenElement(tag[0], name));
    if (!closing && name === "a") {
      const attrs = readAttributes(tag[0].slice(2, -1).trimEnd());
      const id = /^add-to-cart-button-([0-9]+)$/.exec(attrs?.get("id") ?? "");
      if (attrs && id)
        controls.push({
          start: markup.length,
          enabled: !hidden && enabledPurchaseLink(attrs, id[1]),
        });
    }
    if (depth) {
      if (name === skipped) depth += closing ? -1 : 1;
      if (!depth) skipped = "";
      continue;
    }
    if (hidden) {
      if (!VOID_ELEMENT.test(name)) {
        skipped = name;
        depth = 1;
      }
      continue;
    }
    markup += "<" + tag[0].slice(1).replaceAll("<", "&lt;");
  }
  if (!depth && !templateDepth) markup += html.slice(cursor);
  return { html: markup, controls };
}

function readAttributes(attributes: string): Map<string, string> | null {
  // Consume whole attributes so an id inside a title or a data-id cannot identify the link.
  const attribute = /\s+([^\s"'=<>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>]+)))?/y;
  const values = new Map<string, string>();
  while (attribute.lastIndex < attributes.length) {
    const match = attribute.exec(attributes);
    if (!match) return null;
    const name = match[1].toLowerCase();
    if (values.has(name)) return null;
    values.set(name, decodeXmlText(match[2] ?? match[3] ?? match[4] ?? ""));
  }
  return values;
}

function hiddenElement(tag: string, name: string): boolean {
  if (!/\s(?:inert|hidden|style)(?=[\s=/>])/i.test(tag)) return false;
  const attrs = readAttributes(tag.slice(name.length + 1, -1).trimEnd());
  if (!attrs || attrs.has("inert") || attrs.has("hidden")) return true;
  const style = attrs.get("style") ?? "";
  return /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*(?:hidden|collapse)|content-visibility\s*:\s*hidden)\s*(?:!\s*important\s*)?(?:;|$)/i.test(
    style,
  );
}

// The store cancels navigation after adding the product. A handler that cancels first
// cannot make a purchase. Match the supported calls as text without running page code.
const CART_ACTION =
  /^AjaxCart\.addproducttocart_details\(\s*(?:this|'\/addproducttocart\/details\/([0-9]+)\/1'\s*,\s*'#product-details-form')\s*\)\s*(?:;\s*return\s+false\s*)?;?$/;

function enabledPurchaseLink(attrs: Map<string, string>, id: string): boolean {
  if (attrs.has("disabled")) return false;
  if (attrs.get("aria-disabled")?.trim().toLowerCase() === "true") return false;
  if (/(?:^|\s)disabled(?:\s|$)/i.test(attrs.get("class") ?? "")) return false;
  const handler = attrs.get("onclick");
  if (handler === undefined) return true;
  const action = CART_ACTION.exec(handler.trim());
  return action !== null && (action[1] === undefined || action[1] === id);
}

function divEnd(html: string, start: number): number | null {
  const tags = /<div\b|<\/div>/g;
  tags.lastIndex = start;
  let depth = 0;
  for (let match = tags.exec(html); match !== null; match = tags.exec(html)) {
    depth += match[0] === "</div>" ? -1 : 1;
    if (depth === 0) return match.index + match[0].length;
  }
  return null;
}

export function gamebilletSaleEnd(block: string): number | null {
  const match = SALE_END.exec(block);
  if (match === null) return null;
  const [, month, day, year, hour, minute, second] = match.map(Number);
  const at = Date.UTC(year, month - 1, day, hour, minute, second);
  const check = new Date(at);
  return check.getUTCFullYear() === year &&
    check.getUTCMonth() === month - 1 &&
    check.getUTCDate() === day &&
    check.getUTCHours() === hour &&
    check.getUTCMinutes() === minute &&
    check.getUTCSeconds() === second
    ? at
    : null;
}

export function parseGamebilletProduct(
  body: string,
  region: Region,
  entry: PlanEntry,
): ParseResult {
  const productId = /:product:(.+)$/.exec(entry.key)?.[1] ?? entry.key;
  const fail = (reason: string): ParseResult => ({ offers: [], rejected: [{ productId, reason }] });
  const { html, controls } = productMarkup(body);
  const title = TITLE.exec(html);
  if (title === null || decodeXmlText(title[1]).trim() === "") return fail("missing_title");
  const meta = gamebilletMeta(decodeXmlText(title[1]).trim(), productId);
  const blockStart = html.indexOf('<div class="buy-block');
  if (blockStart === -1) return fail("no buy block");
  // The buy block itself, and the countdown script when it follows the block directly: never the
  // page's other products, whose prices come later.
  const blockEnd = divEnd(html, blockStart);
  if (blockEnd === null) return fail("unclosed buy block");
  const block = html.slice(blockStart, blockEnd);
  const buttons = controls.filter(({ start }) => start > blockStart && start < blockEnd);
  const unavailable: ParseResult = {
    offers: [{ productId, status: "unavailable", meta }],
    rejected: [],
  };
  // A sold-out message before the first cart link applies to the whole buy block.
  const soldOutEnd =
    buttons.length <= 1 || buttons.every(({ enabled }) => !enabled) ? blockEnd : buttons[0].start;
  if (hasSoldOutText(html.slice(blockStart, soldOutEnd))) return unavailable;
  const offers = [];
  for (const [index, { start, enabled }] of buttons.entries()) {
    if (!enabled) continue;
    const end = buttons[index + 1]?.start ?? blockEnd;
    const offerBlock = html.slice(start, end);
    const button = BUY_BUTTON.exec(offerBlock);
    if (button === null) return fail("unparsed add-to-cart link");
    // Only the first control owns a countdown before the links, even if that
    // control is hidden or disabled. Price and activation still start at the link.
    const countdownBlock = index === 0 ? html.slice(blockStart, end) : offerBlock;
    offers.push({ offerBlock, countdownBlock, button, summary: PRICE_SUMMARY.exec(offerBlock) });
  }
  if (offers.length === 0) return fail("no enabled add-to-cart link");

  const hasLegacyOfferActivation = block.search(ACTIVATES) !== -1;
  const legacyPageActivation = new Set(
    Array.from(html.slice(0, blockStart).matchAll(ACTIVATES), (match) => match[1].trim()),
  );
  let usedLegacyPageActivation = false;
  let selected: (typeof offers)[number] | undefined;
  for (const offer of offers) {
    const { offerBlock, summary } = offer;
    // A shared legacy declaration belongs to the first enabled link, even if sold out.
    if (!summary && !hasLegacyOfferActivation) {
      if (usedLegacyPageActivation) continue;
      usedLegacyPageActivation = true;
    }
    if (hasSoldOutText(offerBlock)) continue;
    const regions = new Set<string>();
    for (const match of offerBlock.matchAll(summary ? ACTIVATION_STATUS : ACTIVATES))
      regions.add(match[1].trim());
    if (!summary) {
      if (!regions.size && hasLegacyOfferActivation) return fail("no activation region");
      // Page-wide evidence must agree with every scoped legacy offer.
      for (const activation of legacyPageActivation) regions.add(activation);
    }
    if (regions.size > 1) return fail("ambiguous activation region");
    const [activation] = regions;
    if (!activation) return fail("no activation region");
    if (summary ? activation !== "United States" : !/\bUS\b/.test(activation)) continue;
    if (selected !== undefined) return fail("ambiguous US offer");
    selected = offer;
  }
  if (selected === undefined) return unavailable;

  const { offerBlock, countdownBlock, button, summary } = selected;
  const amount = summary?.[1] ?? button[2];
  if (amount === undefined) return fail("no add-to-cart price");
  const now = gamebilletAmount(amount, region.currency);
  if (now === null) return fail(`price ${JSON.stringify(amount)}`);
  const was = summary ? summary[2] : WAS.exec(offerBlock)?.[1];
  const regular = was === undefined ? now : gamebilletAmount(was, region.currency);
  if (regular === null) return fail(`regular price ${JSON.stringify(was)}`);
  if (Number(button[1]) > 0 && was === undefined) return fail("discount without a regular price");
  const marker = /\sclass\s*=\s*(?:["'](?:[^"']*\s)?)?countdown-timer(?=[\s"'>])/i.exec(
    countdownBlock,
  );
  const timing = marker ? countdownBlock.slice(marker.index) : offerBlock;
  const inline = /<script>([^<]+)<\/script>/i.exec(timing);
  const adjacent =
    marker && buttons.length === 1
      ? /^\s*<script>([^<]*)<\/script>/i.exec(html.slice(blockEnd))
      : null;
  const endsAt = gamebilletSaleEnd(inline?.[1] ?? adjacent?.[1] ?? "");
  if (regular !== now && marker && endsAt === null) return fail("countdown without a readable end");
  const priced = pricedOffer(
    productId,
    region.currency,
    regular,
    regular === now ? null : { major: now, endsAt },
    meta,
    { allowFree: (summary ? summary[3] : button[1]) === "100" },
  );
  return typeof priced === "string" ? fail(priced) : { offers: [priced], rejected: [] };
}
