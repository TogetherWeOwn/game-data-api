export const API_ERRORS = {
  invalid_path: [400, "Encode each URL path segment and try again."],
  invalid_json: [400, "Send a JSON object with Content-Type `application/json`."],
  invalid_request: [400, "Check the request body against the endpoint schema."],
  invalid_query: [400, "Check which query parameters can be used together."],
  invalid_region: [400, "Choose a region supported by the endpoint."],
  region_required: [400, "Supply a lowercase region code."],
  invalid_limit: [400, "Choose a limit within the endpoint's documented range."],
  invalid_offset: [400, "Choose an offset within the endpoint's documented range."],
  invalid_after: [400, "Pass the listing's `next` value as `after`."],
  invalid_before: [
    400,
    "Pass the history response's `next` value as `before` in epoch milliseconds.",
  ],
  invalid_cursor: [
    400,
    "Pass the response's `next` as `cursor` and keep the previous filters and sort.",
  ],
  invalid_platform: [
    400,
    "Choose a supported subscription platform, or omit platform for every platform.",
  ],
  subscription_service_not_found: [
    404,
    "Use game-pass, ea-play, ubisoft-plus, ps-plus or apple-arcade.",
  ],
  invalid_game_id: [400, "Use the catalog UUID returned by an external-ID or slug lookup."],
  invalid_news_cursor: [
    400,
    "Pass the news response's next cursor for the same requested game ID and kind.",
  ],
  invalid_news_kind: [400, "Use patch, hotfix, event or news as the kind filter."],
  invalid_slug: [400, "Use the slug returned by a catalog lookup."],
  invalid_provider: [400, "Use a supported store provider from the endpoint's parameter list."],
  invalid_external_id: [400, "Use a product ID in the selected store's format."],
  invalid_product_id: [400, "Use a product ID in the selected store's format."],
  invalid_view: [400, "Omit `view` to request the public response."],
  ids_required: [400, "Supply at least one product or catalog ID in `ids`."],
  too_many_ids: [400, "Split the IDs into batches of at most 100 IDs each."],
  too_many_offers: [400, "Split your game IDs into smaller batches."],
  invalid_store: [400, "Choose a store from the endpoint's supported stores."],
  invalid_currency: [400, "Use an uppercase ISO 4217 currency code such as `USD`."],
  currency_required: [400, "Supply `currency` when using `max_price` or `sort=price`."],
  invalid_sort: [400, "Use `discount`, `price` or `recent`."],
  invalid_min_discount: [400, "Send an integer discount percentage between 1 and 100."],
  invalid_max_price: [400, "Send a nonnegative integer in the currency's minor unit."],
  invalid_window: [400, "Use `24h` or `7d`."],
  invalid_plan: [400, "Use `starter`, `pro` or `business` to open Checkout."],
  missing_api_key: [401, "Send the key as `Authorization: Bearer <key>`."],
  invalid_api_key: [401, "Check that you copied the whole key."],
  wrong_environment_key: [
    401,
    "Send `gda_live_` keys to production and `gda_test_` keys to staging.",
  ],
  api_key_revoked: [401, "Follow the `help` link to recover access."],
  api_key_expired: [401, "Use the replacement key or follow the `help` link to recover access."],
  account_suspended: [403, "Contact support."],
  entitlement_required: [403, "Use the public request options documented for the endpoint."],
  invalid_export_signature: [
    403,
    "Request a fresh download link and use it with the same API key.",
  ],
  not_found: [404, "Check the path against the endpoint reference."],
  not_tracked: [
    404,
    "Check the store, product ID and region. That price may be outside our coverage.",
  ],
  sale_event_not_found: [404, "Use a started sale event ID or omit `event` for the latest event."],
  unknown_store: [404, "Choose a store from the endpoint's supported stores."],
  game_not_found: [404, "Resolve the catalog ID again by store product ID or slug."],
  requirements_outside_pilot: [404, "Use a Steam app ID in the system requirements catalog."],
  chart_not_found: [
    404,
    "Check the chart name. A supported chart may be waiting for its next snapshot.",
  ],
  unknown_export: [404, "Use prices, ranks or mappings as the dataset."],
  export_not_found: [404, "Request a new link for the same dataset."],
  account_not_found: [404, "Contact support with the request reference."],
  key_not_found: [404, "List the keys on your account and use the ID of the intended key."],
  alert_not_found: [404, "List price alerts with the same API key and choose one of their IDs."],
  method_not_allowed: [405, "Use an HTTP method listed in the `Allow` header."],
  key_limit_reached: [409, "Revoke an unused key before creating another."],
  price_alert_limit: [409, "Delete an unused price alert or upgrade your plan."],
  key_revoked: [409, "Choose an active key for this operation."],
  key_revoke_conflict: [409, "Wait for `Retry-After` before trying the revoke again."],
  key_already_rotated: [409, "Rotate the replacement key."],
  predecessor_in_grace: [
    409,
    "Wait for the earlier rotation's grace period or revoke its predecessor.",
  ],
  subscription_exists: [409, "Contact support to change your subscription."],
  internal_account: [409, "Use your customer account to open Checkout."],
  checkout_pending: [
    409,
    "Resume the open Checkout or confirm that it should close before opening another plan. Honor `Retry-After` when supplied.",
  ],
  checkout_processing: [409, "Wait for your plan to update, then check your account."],
  checkout_on_hold: [
    409,
    "Contact support with the request reference to check your earlier payment.",
  ],
  chart_list_retired: [
    410,
    "Official Steam chart lists have been retired. Use GET /v1/games/{id}/rank and read data.charts for the game's positions.",
  ],
  body_too_large: [413, "Reduce your JSON request body or split the request into batches."],
  price_alert_verification_failed: [
    422,
    "Check the HTTPS verification path and its X-GDA-Webhook-Challenge response header.",
  ],
  rate_limited: [429, "Wait the number of seconds in `Retry-After` before calling again."],
  quota_exceeded: [
    429,
    "Follow `help` to upgrade or contact support, or wait until `X-Quota-Reset`.",
  ],
  too_many_auth_attempts: [429, "Wait for `Retry-After` and check your key before trying again."],
  internal_error: [
    500,
    "Try again later. Contact support with the request reference if the error persists.",
  ],
  analytics_upstream_error: [502, "Retry later, or omit `breakdown` to read your quota."],
  billing_upstream_error: [
    502,
    "Try again later. Contact support with the request reference if the error persists.",
  ],
  limiter_unavailable: [503, "Wait for `Retry-After` before trying again."],
  temporarily_unavailable: [503, "Wait for `Retry-After` before trying again."],
  billing_unavailable: [503, "Try again later or check billing status at `GET /v1/health`."],
  export_unavailable: [
    503,
    "Try again later. Contact support with the request reference if the error persists.",
  ],
  sale_calendar_unavailable: [503, "Try again later."],
  billing_busy: [503, "Wait briefly and try again."],
  analytics_unavailable: [503, "Omit `breakdown` to read your quota without the analytics report."],
  schema_unavailable: [503, "Check service health again later."],
  database_unavailable: [503, "Check service health again later."],
} as const;

export type ApiErrorCode = keyof typeof API_ERRORS;

export function apiErrorDoc(code: string): string {
  return Object.hasOwn(API_ERRORS, code) ? `/docs#error-${code}` : "/docs#errors";
}

export const HISTORICAL_LOWS_UPGRADE_ANCHOR = "historical-lows-upgrade";
export const HISTORICAL_LOWS_DENIAL = {
  message:
    "Dedicated historical lows require Starter or higher. Upgrade your account, then retry with the same API key.",
  help: `/docs#${HISTORICAL_LOWS_UPGRADE_ANCHOR}`,
};

export const SALE_CALENDAR_DENIAL = {
  message:
    "The sale calendar requires Starter or higher. Upgrade your account, then retry with the same API key.",
  help: HISTORICAL_LOWS_DENIAL.help,
};
