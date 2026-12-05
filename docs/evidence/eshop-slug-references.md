# Nintendo eShop slug references

On December 5, 2026 at 06:26 UTC, Nintendo's `store_all_products_en_us` Algolia index returned one purchasable Nintendo Switch base game for each exact `urlKey` and US product path below. The local [Algolia fixture](../../test/fixtures/eshop/algolia-slugs-us.json) records the returned NSUIDs and USD prices.

| IGDB game | IGDB's Nintendo path | Nintendo US index path | US NSUID | Listed USD price |
|---|---|---|---|---:|
| [Disney Dreamlight Valley](https://www.igdb.com/games/disney-dreamlight-valley) (`198506`) | `/store/products/disney-dreamlight-valley-switch/` | [/us/store/products/disney-dreamlight-valley-switch/](https://www.nintendo.com/us/store/products/disney-dreamlight-valley-switch/) | `70010000033556` | $39.99 |
| [Hollow Knight](https://www.igdb.com/games/hollow-knight) (`14593`) | `/us/store/products/hollow-knight-switch/` | [/us/store/products/hollow-knight-switch/](https://www.nintendo.com/us/store/products/hollow-knight-switch/) | `70010000003208` | $15.00 |
| [Stardew Valley](https://www.igdb.com/games/stardew-valley) (`17000`) | `/games/detail/stardew-valley-switch/` | [/us/store/products/stardew-valley-switch/](https://www.nintendo.com/us/store/products/stardew-valley-switch/) | `70010000001801` | $14.99 |
| [Celeste](https://www.igdb.com/games/celeste) (`26226`) | `/games/detail/celeste-switch/` | [/us/store/products/celeste-switch/](https://www.nintendo.com/us/store/products/celeste-switch/) | `70010000006442` | $19.99 |

The three older paths redirected to their exact US index paths. Each page's selected product carried the same NSUID as the index. Disney Dreamlight Valley, Hollow Knight and Stardew Valley also publish a Switch 2 canonical URL, so the selected product and exact index path establish the base game.

Nintendo's GB Solr index returned different NSUIDs for the four titles, in table order: `70010000033557`, `70010000003207`, `70010000001802` and `70010000006441`. The US slug evidence applies only to the verified US paths. An independent explicit Nintendo title ID can still establish a regional link through the regular importer. [Nintendo GB Solr records](https://searching.nintendo-europe.com/en/select?q=fs_id%3A%282232608%20OR%201125772%20OR%201287587%20OR%201207064%29&fq=type%3AGAME&fl=nsuid_txt%2Cprice_regular_f%2Curl%2Ctitle&rows=25&wt=json)
