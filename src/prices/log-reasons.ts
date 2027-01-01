const REJECTIONS: Record<string, readonly string[]> = {
  currency: ["unexpected currency", "currency *", "currency_*", "page priced in *"],
  availability: [
    "missing",
    "missing_regions",
    "malformed_availabilities",
    "no activation region",
    "batch answered empty",
    "availability *",
    "unknown status *",
    "no SKU for *",
    "label_*",
  ],
  identity: [
    "bad_id",
    "bad_slug",
    "malformed_id",
    "missing_title",
    "missing title",
    "no_product_link",
    "listed twice",
    "product not on its own page",
    "unusable url *",
    "GameVariantId *",
    "answered for *",
    "page is product *",
  ],
  price: [
    "bad_amount",
    "invalid_amount",
    "inexact_minor_units",
    "non_numeric_price",
    "malformed_price",
    "unreadable_price",
    "no pricing",
    "no price bar",
    "final_above_base",
    "final_above_full",
    "inconsistent_discount",
    "display_mismatch",
    "formatted_final_mismatch",
    "formatted_initial_mismatch",
    "bad_sale_date",
    "bad_sale_flag",
    "unconfirmed_free_price",
    "unreadable discount rate",
    "unreadable sale flag",
    "unreadable sale price",
    "bad_price*",
    "bad_base*",
    "base_*",
    "price *",
    "price_*",
    "regular price *",
    "compare-at *",
    "unreadable price*",
    "unreadable was-price*",
    "unreadable compare-at price*",
    "discount_mismatch:*",
  ],
  page: [
    "malformed_body",
    "unparseable_body",
    "bad_entry",
    "bad_success_flag",
    "unexpected_data_shape",
    "incomplete_page",
    "no product data on the page",
    "unreadable product",
    "unreadable listing page",
    "not an index slice",
    "hit is not an object",
    "inconsistent count *",
    "over_cap_*",
  ],
};

const CANARY_FAILURES: Record<string, RegExp> = {
  skipped: /^(stale_slot|backoff|duplicate_slot)$/,
  read_failed:
    /^(http|classified_blocked|challenge|broken|canary_empty|ea:detail_mismatch|ea:currency_mismatch)[_:]|^(login_redirect|timeout|network|empty_body|non_json_body|body_read_error|body_too_large)$/,
  product_page: /^no product page |^\S+ product( page| price)?: /,
  rejected_offers:
    /^((\S+|\S+ detail|page 1): )?\d+ (of \d+ )?rejected\b|^free-games feed rejected /,
  too_few_products:
    /^((\S+|page 1|search page 1): )?only |^too few |^no (results?|products|priced|discounted)\b/,
  price_mismatch:
    /^\S+: ((listing|card|feed|batch|store front|Game page) |\w+ list(ing)? and product prices disagree$)/,
};

const BROKEN_SIGNALS = [
  /^broken_\d{3}$/,
  /^broken_(too_many_next|followup_budget|listing_rotated_again|detail_identity_lookup_deadline)/,
  /^broken_(algolia_result|slice_overflow|solr_total|continuation_page_cap|continuation_invalid)/,
  /^broken_discover_detail_(key|identity_unresolved|identity_missing|identity_mismatch)/,
  /^broken_ea:(list_shape|list_total|detail_shape)/,
  /^broken_eshop_(malformed_body|wrong_price_market|no_requested_prices)/,
  /^broken_(gamebillet|gamersgate|wingamestore):(not_listing|oversized_page|page_count|wrong_page)/,
  /^broken_(gamebillet:missing_pager|wingamestore:mixed_pages|macgamestore_no_total)/,
  /^broken_newegg_(no_search_state|department|facets|page|empty_page)/,
  /^broken_psn_(graphql_errors|page_info)/,
  /^broken_ubisoft:(not_index_json$|index_shape$|search_config(?=_)|(slice_over_cap|currency_mismatch)(?=:))/,
];

function countBy(texts: string[], codeOf: (text: string) => string | undefined) {
  const counts: Record<string, number> = {};
  for (const text of texts) {
    const code = codeOf(text) ?? "other";
    counts[code] = (counts[code] ?? 0) + 1;
  }
  return counts;
}

function isRejection(reason: string, known: string) {
  return known.endsWith("*") ? reason.startsWith(known.slice(0, -1)) : reason === known;
}

export function countRejections(rejected: readonly { reason: string }[]) {
  return countBy(
    rejected.map(({ reason }) => reason),
    (reason) =>
      Object.keys(REJECTIONS).find((code) =>
        REJECTIONS[code].some((known) => isRejection(reason, known)),
      ),
  );
}

export function reportPriceRejections(
  store: string,
  region: string,
  checkKey: string,
  rejected: readonly { reason: string }[],
) {
  if (rejected.length === 0) return;
  console.warn({
    event: "price_rejected",
    store,
    region,
    checkKey,
    rejected: countRejections(rejected),
    count: rejected.length,
  });
}

export function countCanaryFailures(failures: string[]) {
  return countBy(failures, (failure) =>
    Object.keys(CANARY_FAILURES).find((code) => CANARY_FAILURES[code].test(failure)),
  );
}

export function brokenSignal(signal: string) {
  return BROKEN_SIGNALS.map((known) => known.exec(signal)?.[0]).find(Boolean) ?? "broken_other";
}
