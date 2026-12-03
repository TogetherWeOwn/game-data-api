# Battle.net shop fixtures (PRICE-BNET)

Live discovery 2026-12-02 ~20:02–20:08Z from the ops server (FR IP), about 45
shop requests paced ~1 s, plus two `page-read` checks (plain and home tier,
caller `game-data-api:PRICE-BNET`). No sign-in, no account, no archive.

## Route

- **No public catalog JSON API.** The shop (`<region>.shop.battle.net`) is a
  Next.js app-router site. Client JS only calls `/api/user*` and
  `/api/auth/*` (account-bound, not used). Catalog and prices come in the
  **React Server Components flight payload** the site itself loads on client
  navigation: the same URL requested with header `RSC: 1` returns
  `text/x-component` (~150–575 KB vs ~1.8 MB HTML). The HTML inlines the same
  flight data as `self.__next_f.push([1,"..."])` chunks, so the parser takes
  either (Worker fetch with header, or `page-read` HTML on the home line).
- **Anonymous SSO probe.** Without cookies every page 307s
  `/api/auth/login?optLogin=true` → `oauth.battle.net/authorize` → callback →
  back, ending anonymous. Sending cookie `autoLoginChecked-next=1` (the flag the
  site sets after that probe) skips it. No credentials are involved.
- **Pages:**
  - `https://<host>/<locale>` — home; its navigation lists every family
    (`"destination":"/family/<slug>"`, 25 real families on US).
  - `https://<host>/<locale>/family/<slug>` — **bulk listing**: every card of
    the game family (editions, expansions, bundles, packs, currency) with its
    price. One request per family, no paging (all cards in one payload).
  - `https://<host>/<locale>/product/<slug>[?p=<id>]` — product page; lists each
    purchase option (`productId`, `name`, `price`, Buy Now + Gift duplicates).
    Needed only for multi-product cards (`productIds.length > 1`: currency
    tiers, card packs, subscription terms), whose listing price is a "From"
    price. Option names are sometimes internal (`[DNT] X2 BNet Ultimate SKU`);
    the parser then keeps the listing card title.
- `/family/starcraft-ii` 302s to the legacy `/oauth2/authorization/storefront
  ?...&optLogin=true` even with the cookie: classified `empty`, not `blocked`.

## Price fields

`price = { currency, fullAmount, discountAmount, rawDiscountAmount, raw,
discountPercentage, virtualCurrency, ... }`.
- `raw` = current price, **major units decimal** (USD 89.99, EUR 89.99,
  KRW 99900, TWD 2610). Converted with `decimalToMinor` per currency scale.
- On sale: `raw` is the sale price, `fullAmount` the undiscounted display,
  `discountAmount` the sale display, `discountPercentage` set. No real-money
  game sale was live on 2026-12-02 (only coin-priced Overwatch items and the WoW
  subscription term); the sale shape comes from those. Strings starting with
  `$` are RSC-escaped as `$$` (`"$$89.99"`).
- Sale end: not published on cards or product pages; `expiresAtMs` on a card
  is the only end-time field and is used when a card is discounted.
- `currency: null` = unpriced card (free-to-play launch card, gear store link).
  `virtualCurrency: true` = priced in in-game coins (`XFB` Diablo Platinum,
  `XWC` Overwatch coins, `XVV`/`XVW`): not money, skipped.
- Blizzard uses `TPT` for New Taiwan dollars; mapped to `TWD`.

## Regions and currency

Region is chosen by host + locale path: `us.shop.battle.net/en-us` (USD),
`eu.shop.battle.net/en-gb` (EUR), `kr.shop.battle.net/ko-kr` (KRW),
`tw.shop.battle.net/zh-tw` (TPT→TWD). The **locale does not pick the
currency**: `eu/pl-pl` and `eu/en-gb` both returned EUR, `us/pt-br` and
`us/es-mx` returned USD from our FR server, and the home line also returned EUR
on EU. Anonymous currency follows the region host plus **IP geolocation**; the
signed-in account currency is not available to us. No query/cookie currency
override was found. So: offers carry the region code (`US`/`EU`/`KR`/`TW`) and
the currency from the payload; GBP/PLN/BRL/MXN etc. are not reachable
deterministically. A Worker fetch runs from varying Cloudflare colos, so the
collector should read from a fixed-country egress (server or home line) and
assert currency per region.

## Rate / block behaviour

~45 requests at ~1 req/s from the server: all 200 (one legacy 302), no 403/429,
no challenge. Responses are `cache-control: private, no-store`, no ETag or
Last-Modified, so conditional GET does not apply; change detection is by
offer hash.

## Measured requests per full refresh

Per region: 1 home + 25 family pages = **26 requests**, covering 319 priced
single-product offers on US. Multi-product cards: 106 distinct product pages
on US, read on first sight and then only when their listing card changes.
Full refresh, 4 regions: **104 requests** (+ up to 424 product pages on a cold
start). HOT every 4 h → ~624 listing requests/day.

## Fixtures

Trimmed to a few cards each; analytics, images, descriptions, claim/price
tokens removed. Each card sits in its own synthetic `N:{"collection":{"items":
[card]}}` row; card objects are verbatim otherwise. `family-diablo-iv.us.rsc`
also has non-JSON flight rows (`I[...]`, `T...`, string) to keep the row
parser honest. `home.us.rsc` keeps only the navigation destinations.

## Collection route (decided 2026-12-02)
Production reads go through the home-line collector with
`page-read --tier home` (Camoufox), as plain GETs with no headers or cookies.
The browser follows the anonymous SSO probe back to the page, and the HTML
inlines the same flight data (`self.__next_f.push`). Live check:
`/en-us/family/diablo-iv` came back as 310 KB of HTML and parsed into 5 USD
offers plus 1 product follow-up, with no rejects (class `ok`). The `.rsc`
fixtures here were captured with `RSC: 1`. The parser reads both forms, so
they stay valid.

## Live sweep, measured 2026-12-03 (US, adapter end to end over the home line)
`bnetAdapter` ran plan → classify → parseListing → `next` through
`page-read --tier home` (Camoufox), with 4 reads at a time:

| Read | Requests |
|---|---|
| Shop home | 1 |
| Game family pages | 25 |
| Product pages (multi-option cards) | 107, of which 7 returned 404 (delisted products the shop still links) |
| **Full refresh, one region** | **133** |

- 126 pages read (40 MB of HTML) in 7.3 minutes.
- 758 offers, 741 unique priced products, 0 rejects.
- Starcraft II redirected, and that one page was classified `empty`.
- 404 and 410 are now classified `empty`, not `blocked`, so delisted products don't back the store off.

Four regions come to about 530 reads per 4 h sweep, or about 3.2k home-line reads a day.

## Subscription terms (measured 2026-12-03)

On `/product/world-of-warcraft-subscription`, the price of each term sits on the term object itself, as `{ id, name, priceInfo: { price } }`, where `id` is the term's product id. The term's checkout button carries the same `productId` with `price: null`. Read live through the home line, the page parses to four terms: $155.88 (12-month), $77.94 (6-month), $41.97 (3-month) and $14.99 (1-month), with 0 rejects. `adapter.test.ts` covers this shape.
