# Official-store registry

Every official store that CheapShark, IsThereAnyDeal or gg.deals supports, and whether this API has a price adapter for it. **Store id** is the adapter key in `src/prices/engine.ts` `ADAPTERS` and the `provider` value in `game_external_ids`; ids of stores not built yet are reserved here, so every batch uses the same one. **Status** is `have` (the adapter is registered) or the dispatch queue row that owns building it (`STORES-A` … `STORES-D` in `t3-handoff/progress/game-data-api.queue.md`). The batch that ships or drops a store updates its row here in the same PR.

Sources were read on 2026-12-03 for this list only. None of them is a price source: CheapShark, IsThereAnyDeal and gg.deals are banned as data sources (AGENTS.md, Data sources).

- CheapShark `GET /api/1.0/stores`: 35 stores; `inactive` = `isActive: 0`.
- IsThereAnyDeal `GET /service/shops/v1`: 35 shops.
- gg.deals `/stores/`, read once through `page-read` on the home line: 36 stores tagged Official Store. Its 27 keyshops are excluded (below).

**Ship gate:** a store with a live canary publishes no prices until its canary has passed 6 consecutive runs (pipeline §3a, 2026-12-03; was 24 h). While the gate is closed the canary runs on every hourly run, Worker cron and home-line collectors alike, and at most one pass per UTC hour counts; a failure restarts the count. Once the gate opens the canary drops back to every 6 h and a failure still alerts (`price_canary_failed` in Workers Logs). `GET /v1/health` shows each store's `streak_runs` and `gate_opened_at`.

| Store | CheapShark | ITAD | gg.deals | Store id | Status |
|---|---|---|---|---|---|
| AllYouPlay | yes | yes | yes | `allyouplay` | have |
| Amazon (PC digital) | inactive |  | yes | `amazon` | not built: see "No adapter yet" |
| Battle.net (Blizzard Shop) | inactive | yes | yes | `battlenet` | have |
| Discover Games Store |  |  | yes | `discover` | have |
| DLGamer | inactive | yes |  | `dlgamer` | no route³ |
| DreamGame | yes | yes | yes | `dreamgame` | have (USD only²) |
| EA app / EA Store (was Origin) | inactive | yes | yes | `ea` | have |
| Epic Games Store | yes | yes | yes | `epic` | have |
| Fanatical | yes | yes | yes | `fanatical` | have |
| FireFlower Games |  | yes |  | `fireflower` | not built: see "No adapter yet" |
| Fortuna Digital |  | yes | yes | `fortuna` | have |
| 2Game | inactive |  |  | `2game` | have |
| GameBillet | yes | yes | yes | `gamebillet` | have (USD only; timed sales and full prices¹³) |
| GamersGate | yes | yes | yes | `gamersgate` | have (USD only¹²) |
| Gamesload | inactive | yes | yes | `gamesload` | no route⁴ |
| Gamesplanet DE |  | yes | yes | `gamesplanet` | have |
| Gamesplanet FR |  | yes | yes | `gamesplanet` | have |
| Gamesplanet UK |  | yes | yes | `gamesplanet` | have |
| Gamesplanet US | yes¹ | yes | yes | `gamesplanet` | have |
| Gamesporium |  | yes | yes | `gamesporium` | have |
| GameStop (PC digital) | inactive |  | yes | `gamestop` | **unassigned** |
| GOG | yes | yes | yes | `gog` | have |
| Green Man Gaming | yes | yes | yes | `gmg` | have |
| Humble Store | inactive | yes | yes | `humble` | have |
| IndieGala Store | yes | yes |  | `indiegala` | have |
| JoyBuggy |  | yes | yes | `joybuggy` | have (US, worldwide and North American keys⁵) |
| MacGameStore |  | yes |  | `macgamestore` | have (home line, USD, genre listings⁹) |
| Microsoft Store / Xbox |  | yes | yes | `xbox` | have |
| Muve |  | yes |  | `muve` | have |
| Newegg |  | yes | yes | `newegg` | have (home line, sold by Newegg¹⁰) |
| Nintendo eShop |  |  | yes | `eshop` | have |
| Nuuvem |  | yes | yes | `nuuvem` | have (BR, US⁸) |
| PlanetPlay |  | yes | yes | `planetplay` | have |
| PlayerLand |  | yes | yes | `playerland` | no route⁶ |
| PlayStation Store |  |  | yes | `psn` | have |
| Playsum |  | yes | yes | `playsum` | no route⁷ |
| Rockstar Store |  |  | yes | `rockstar` | not built: see "No adapter yet" |
| Startselect |  |  | yes | `startselect` | **unassigned** |
| Steam | yes | yes | yes | `steam` | have |
| Ubisoft Store (was Uplay) | yes | yes | yes | `ubisoft` | have |
| WinGameStore | yes | yes | yes | `wingamestore` | have (USD only¹¹) |
| Zapagames |  | yes | yes | `zapagames` | not built: see "No adapter yet" |
| ZOOM Platform |  | yes |  | `zoom` | have |

¹ CheapShark lists Gamesplanet as a single store; the four regional Gamesplanet storefronts are separate rows here, as ITAD and gg.deals list them. They are one store id, `gamesplanet`, with regions `us`, `gb`, `de` and `fr`.

² DreamGame prices in the reader's country currency, and its only switch (`/changecurrency`) is disallowed by its robots.txt, so only the home line's own region (US, USD) is read.

³ DLGamer (checked 2026-12-03): no feed, API or public search JSON (its search API needs a server token). Its pages, read on the home line, show every product out of stock, publish no regular price (only the sale price and a percentage), keep discounts flagged after their end dates, and fix the currency by the reader's IP. Revisit if a European home-line read shows stock, or DLGamer offers a priced feed.

⁴ Gamesload (checked 2026-12-03): every path, sitemap and API URL answers 503 "This site is currently under maintenance", and has since 2026-10-21.

⁵ JoyBuggy (JoyBuggy ApS, Denmark) charges one USD price everywhere and labels each key's activation territory (`GLBL`, `EU`, `ROW (...)`, `EFIGS`, ...). Only worldwide and North American keys count as US offers; `ROW`, `EU` and similar territories may exclude the US and are recorded as unavailable (2,895 of 4,408 products were US-eligible and in stock on 2026-12-03).

⁶ PlayerLand (checked 2026-12-03): playerland.com is a parked domain (a script redirect to a `/lander` domain-parking page). There is no store.

⁷ Playsum (checked 2026-12-03): store.playsum.live is server-rendered (Astro). Its product API (`api.playsum.live/v1/shop/product/*`) answers 403 to outside callers, and a search page is ~2.5 MB per 48 products (~90 pages per sweep), priced in the country of the reader's IP with no country or currency switch. That is too heavy for the home line, and a Worker cannot choose its country. It will be revisited if Playsum publishes a feed or API.

⁸ Nuuvem sells in many Latin American currencies; the adapter reads Brazil (BRL) and the US (USD). Its robots.txt allows pages 1–30 of a listing, so the full sweep partitions the catalog by publisher. Its partner Store API needs a token tied to a store account, which our rules (never sign in to a store) leave out.

⁹ MacGameStore charges USD only. Its 18 genre categories list 4,813 of the 5,451 products in its sitemap; products in no genre are not swept. Category pages show the price now and the discount but not the regular price, so they only signal changes, and the product page (regular price, sale-end countdown, JSON-LD) is what gets written. It has no price feed or API, so the home-line collector reads the pages, with at most 2 product pages per category page per sweep; product pages behind its age gate stay pending.

¹⁰ Newegg: www.newegg.com answers our server with a challenge, so the home-line collector reads its "Downloadable Games" search pages, "Sold by Newegg" only (no marketplace sellers). It sweeps the Game, DLC, mDLC and Bundle Type partitions (about 4,780 items). About 1,800 listings carry no Type facet and are not reachable, and points/credits and subscriptions are left out.

¹¹ WinGameStore (checked 2026-12-03) sells in USD only. It has no feed or JSON API, so its public pages are scraped through Camoufox on the home line (`page-read`, caller `game-data-api:PRICE-WINGAMESTORE`). Its listings (`/listing/all/` and `/listing/Specials/`, 100 a page) show only the price now and the discount percent, so they are change signals; each new or changed product's own page gives the written price: the regular price, and a timed sale's end from its countdown (JSON-LD `priceValidUntil` is a rolling six-month date on other products, so it is not read).

¹² GamersGate (checked 2026-12-03) prices by the reader's IP country with no currency switch (our server reads EUR), so its storefront catalog JSON (`/api/games/` and `/api/offers/`, 90 a page; robots.txt allows both) is read over the home line (`page-read`, caller `game-data-api:PRICE-GAMERSGATE`), which reads USD. The JSON has exact current and regular prices; neither it nor the product pages publish sale ends.

¹³ GameBillet (checked 2026-12-03) answers our server only with a Cloudflare challenge and has no feed or search JSON, so its public pages are scraped through the home line (`page-read`, caller `game-data-api:PRICE-GAMEBILLET`), which it prices in USD ("ACTIVATES IN US"). Listing cards show neither the regular price nor where a key activates, so every card is a change signal for its product page, which shows the activation region, the regular price, and a UTC end for timed sales. A product page that redirects elsewhere is treated as missing. Untimed discounts (a standing -15% to -17%, about 4 in 10 discounted products) publish only the sale price and a percentage, so those products are not priced until the store shows a regular price (as for DLGamer³).

**Unassigned:** Startselect and GameStop are official on gg.deals but are in no queue row yet.

## No adapter yet

Official stores checked for a route and not built yet (STORES-D, 2026-12-03). Each needs the route named here; none of them is a keyshop.

- **Zapagames** (`zapagames`): OpenCart shop. Cloudflare challenges our server, and it has no JSON, feed or sitemap (the OpenCart feed routes answer empty). The only route is an HTML scrape of its category pages on the home line: ~134 pages for ~2,000 products, with prices in the currency the session's country picks (USD on the home line). This is the largest of these by deals (~1,650 on sale).
- **FireFlower Games** (`fireflower`): WordPress with Easy Digital Downloads. Cloudflare challenges our server, and the EDD and WooCommerce APIs answer 404. The only route is an HTML scrape of its ~250 product listing on the home line.
- **Rockstar Store** (`rockstar`): Next.js store whose page data prices ~10 PC products in the visitor's country only, chosen by IP. Query, cookie and locale overrides were all ignored, so only the home line's own country can be read. Every product is also sold on Steam and Epic.
- **Amazon (PC digital)** (`amazon`): the Product Advertising API needs an Associates account and its licence allows website use only, not the paid API (legal doc, limit 6). Scraping amazon.com search and product pages on the home line is the remaining route and needs its own design (anti-bot pages, mixed sellers, physical vs digital).

Partial coverage in built adapters:
- **Discover Games** reads EUR only, from the German SKU of each product read: its listing prices by the reader's IP country (whatever region is asked) and converts by exchange rate, so listing cards are change signals only (discount and its end). Other currencies would need their country's SKU.
- **ZOOM Platform** reads its public front-page and sale-event lists: 432 of ~950 products. Its full search needs a session (Laravel CSRF).
- **Gamesporium** reads Germany's EUR variant: other countries' variants are EUR amounts converted at checkout.

## Excluded

**Keyshops and grey-market resellers**, as gg.deals tags them: Bitcodes, Difmark, Driffle, Eldorado.gg, Electronic First, Eneba, Eww.gg, G2A, G2Play, GameBoost, Gameplug.net, GamerAll, Gamers-Outlet, GAMESEAL, GAMIVO, HRK Game, Instant Gaming, K4G.com, Keycense, Kinguin, LDShop, Loaded, LootBar, MTCGame, Play-Asia, PremiumCDKeys, Yuplay. A queued store that turns out to resell grey-market keys is dropped and listed here with the reason.

**Closed stores** that CheapShark still lists as inactive: Desura, Direct2Drive, FunStockDigital, Games Republic, Gamesrocket, Get Games, ImperialGames, IndieGameStand, Noctre, Playfield, Razer Game Store, Shiny Loot, SilaGames, Voidu.
