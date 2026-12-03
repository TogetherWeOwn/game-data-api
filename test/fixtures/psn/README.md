# PSN fixtures and route discovery (PRICE-PSN, 2026-12-02)

All responses here are live reads from this server's address on 2026-12-02,
trimmed to a few products (media, facets and sort options removed). They hold
no cookies, tokens or account data. `blocked-akamai.html` is a hand-made sample
of Akamai's block page (we were never blocked); the reference id is redacted.

## Route: the store's own public GraphQL (deterministic source, pipeline §3.1)

`GET https://web.np.playstation.com/api/graphql/v1/op?operationName=<op>&variables=<json>&extensions={"persistedQuery":{"version":1,"sha256Hash":"<hash>"}}`

Headers:
- `content-type: application/json` — **required**. Without it the API answers
  400 "blocked as a potential Cross-Site Request Forgery".
- `x-psn-store-locale-override: <ll-CC>` — picks storefront, prices and currency.
- No cookies, no sign-in, no special User-Agent needed.

Works with a plain Worker/server fetch; no browser and no home line needed.
The category HTML pages (`store.playstation.com/<locale>/category/<id>/<n>`)
do **not** server-render the grid (`__NEXT_DATA__` holds only nav), so the
"embedded page JSON" route is this GraphQL op the page itself calls.

| op | sha256Hash | use | size |
|---|---|---|---|
| `categoryGridRetrieve` | `4ce7d410a4db2c8b635a48c1dcec375906ff63b19dadd87e073f8fd0c0481d35` | bulk listing (preferred: no media) | ~3.4 KB/product |
| `categoryGridRetrieve` | `257713466fc3264850aa473409a29088e3a4115e6e69e9fb3e061c8dd5b9f5c6` | same, current web build (adds media) | ~5.5 KB/product |
| `productRetrieveForCtasWithPrice` | `8532da7eda369efdad054ca8f885394a2d0c22d03c5259a422ae2bb3b98c5c99` | per-product numeric price, sale end, PS Plus CTAs | ~1.1–2.8 KB |
| `metGetPricingDataByConceptId` | `abcb311ea830e679fe2b697a27f755764535d825b24510ab1239a4ca3092bd09` | concept-level (all editions); ~31 KB, unused | |

A retired hash answers 400 `{"message":"Query <hash> not whitelisted"}`
(`error-not-whitelisted.json`); the classifier calls that `broken` (code fix,
not a back-off). Both grid hashes worked on 2026-12-02.

### Grid variables
`{"id":"<categoryId>","pageArgs":{"size":N,"offset":O},"sortBy":null|{"name","isAscending"},"filterBy":[],"facetOptions":[]}`

- **Page size:** 1000 works (tested 24/100/500/1000; 1000 items = 3.4 MB, 4–8 s).
- **Paging:** `pageInfo {offset,size,totalCount,isLast}`. The store caps
  `offset + size` at **10,000** (PS4 all-games reports `totalCount` 10000,
  `isLast` at 9998). Categories larger than that need a second sweep in the
  reverse sort order.
- **Sorts:** `sales30`, `downloads30`, `productName`, `productReleaseDate`,
  `webBasePrice` (asc/desc).
- Grid entries give **display strings only**: `basePrice`, `discountedPrice`,
  `discountText` (`-75%`, de: `–50 %` with NBSP), `isFree`, `serviceBranding`,
  `upsellServiceBranding`, `upsellText` (localised), `storeDisplayClassification`.
  No currency code (taken from the region), no sale end, no member price.
- Some categories are *concept* grids (`concepts[]` with no price, e.g.
  `d0446d4b-dc9a-4f1e-86ec-651f099c9b29`); only product grids are used.

### Categories (en-us, live counts 2026-12-02)
| id | reportingName | items |
|---|---|---|
| `3f772501-f6f8-49b7-abac-874a88ca4897` | AllDeals (HOT sweep) | 5,254 (GB 5,023, DE 4,997, JP 3,587) |
| `4cbf39e2-5749-4970-ba81-93a489e4570c` | All PS5 games (product grid) | 9,883 |
| `30e3fe35-8f2d-4496-95bc-844f56952e3c` | All PS4 games | ≥10,000 (capped) |
| `51c9aa7a-c0c7-4b68-90b4-328ad11bf42e` | Add-ons by game | 9,941 |
| `4dfd67ab-4ed7-40b0-a937-a549aece13d0` | Free to play | 275 |
| `e4712de4-d6c9-493c-bb68-fa30ef00d87a` | End of Year Discounts (seasonal) | 3,684 |
| `1ff2ab95-b4f4-4c19-988e-f28f5c3e4eaf` | Games for Less | 3,362 |

Category ids came from the rendered deals page (`/en-us/pages/deals`, one
home-line read; its links are client-rendered). Seasonal ids change per event.

### Product variables
`{"productId":"UP9000-PPSA19249_00-LAUFEY0000000000"}` → `productRetrieve.webctas[]`:
`type` (`ADD_TO_CART`, `PREORDER`, `UPSELL_PS_PLUS_DISCOUNT`,
`UPSELL_PS_PLUS_GAME_CATALOG`, `UPSELL_PS_PLUS_TRIAL`,
`UPSELL_EA_ACCESS_PLAY_FIRST_TRIAL`, …) and `price {basePriceValue,
discountedValue, currencyCode, endTime (epoch ms string), discountText,
isTiedToSubscription, serviceBranding, upsellText}`.

- `*Value` fields are ISO minor units: USD 6999 = $69.99, GBP/EUR ×100,
  **JPY 9900 = ¥9,900, KRW 79000 = 79,000원** (scale 0). The parser
  cross-checks against the display string and rescales on mismatch.
- **PS Plus member price:** the `UPSELL_PS_PLUS_DISCOUNT` CTA's `discountedValue`.
- **PS Plus catalog:** `UPSELL_PS_PLUS_GAME_CATALOG`, `isTiedToSubscription`,
  `discountedValue 0`, tier in `upsellText` ("…PlayStation Plus Extra…").
  Grid shows `upsellText` "Extra"/"Premium"; "Premium" also marks 1-hour
  trials (`UPSELL_PS_PLUS_TRIAL`), so the product read is authoritative.
- Other services seen: `EA_ACCESS` (EA Play), `GTA_PLUS`.
- Product id `UP9000-PPSA19249_00-LAUFEY…`: the middle part (`PPSA19249_00`)
  is shared by a game's editions → `storeGroupId`.

## Regions
Locale header only; same URL. Checked: en-US (USD), en-GB (GBP), de-DE (EUR),
ja-JP (JPY), ko-KR (KRW). `hu-HU` and `id-ID` returned 0 deals (wrong locale
code for those stores; not in the supported list yet).

## Rate and block behaviour (this server's address)
~45 GraphQL reads at ~1 req/s plus 3 HTML pages: all 200, no 403/429, no
challenge. Akamai fronts both hosts; the block page shape is in
`blocked-akamai.html`. No conditional GET: responses carry a weak ETag but
`If-None-Match` still returns 200 with `cache-control: no-store`, so change
detection is by normalised hash (pipeline §2.2).

## Requests per full refresh (measured counts ÷ 1000 per page)
Per region:
- HOT deals sweep: AllDeals 5,254 → **6 requests** (~18 MB).
- Full listing sweep: deals 6 + PS5 10 + PS4 20 (both sort orders, capped)
  + add-ons 10 = **46 requests** (~155 MB).
- Product reads only on change: one 1–3 KB request per new/changed product
  (needed for sale end and member price).

Five regions (US, GB, DE, JP, KR): HOT 30 requests every 2–4 h; full sweep
~230 requests daily, plus on-change product reads.
