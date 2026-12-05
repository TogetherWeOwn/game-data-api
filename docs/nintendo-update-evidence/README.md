# Nintendo Switch update history evidence

Fresh reads on 2026-12-05 verified 10 tracked Nintendo Switch base games across the US and Japan. The pack records 193 regional version entries from 21 support articles and two titles for which no update-history page surfaced in either region. Nintendo publishes these dates as local calendar dates. Each locale keeps its own version entries, dates and links.

| Artifact | Contents |
| --- | --- |
| [Products](products.tsv) | The US eShop base-game NSUID, Game Data API catalog UUID, Nintendo Switch platform and source verdict for each checked title |
| [Sources](sources.tsv) | The official discovery link, requested and resolved article URLs, localized game headings and check date |
| [Releases](releases.tsv) | Version, Nintendo's date label, ISO date at the precision given, and source link |
| [US fixtures](fixtures/en-US.html) and [Japan fixtures](fixtures/ja-JP.html) | Reduced markup with version/date labels, link targets and observed accordion attributes |
| [No-page verdicts](no-page.tsv) | Official searches and observations for WarioWare: Move It! and Famicom Detective Club: The Missing Heir |
| [Catalog proof](catalog-proof.json) | Product identity and tracked ID projections from official eShop search and Game Data API production |

## Source and link checks

Nintendo's machine-readable Answers sitemap supplies the US article IDs. The US articles expose OpenSearch and page-level schema.org metadata. The Japanese Switch software support index links the game histories by product card. The checked structured sources supplied discovery and article metadata. Version entries and their release dates came from fresh HTML reads via `page-read --tier home --fresh --ttl 0 --caller game-data-api:nintendo-evidence --format html`. [US sitemap](https://en-americas-support.nintendo.com/ci/sitemap/) · [Japan Switch software support index](https://support.nintendo.com/jp/switch/software_support/index.html)

US articles with a linked table of contents have 19 named version anchors whose targets carry the matching version and date. Two fresh reads of Splatoon 3 and Mario Kart 8 Deluxe produced different accordion IDs for the same entries. An unlinked heading or accordion release uses its article URL. Japan generally provides a per-version path. Splatoon 3's Japanese entry page redirected to the latest version's path and supplied separate links for earlier versions. The initial US Splatoon page links to an older-history article, which was read as part of the same US history. [US named anchors](https://en-americas-support.nintendo.com/app/answers/detail/a_id/60860/#v200) · [US older releases](https://en-americas-support.nintendo.com/app/answers/detail/a_id/61257/) · [Japan Splatoon 3](https://support.nintendo.com/jp/switch/software_support/av5ja/index.html)

- Splatoon 3 version 12.0.1 is dated November 26 in the US and November 27 in Japan. The two dates are kept at day precision. [US](https://en-americas-support.nintendo.com/app/answers/detail/a_id/59461/) · [Japan](https://support.nintendo.com/jp/switch/software_support/av5ja/1201.html)
- The US Kirby Star Allies version 1.1.1 date reads `Mach 16, 2018`. It is preserved verbatim with empty normalized date and precision. Japan publishes a separate, valid day for 1.1.1 and also lists 1.1.0. [US](https://en-americas-support.nintendo.com/app/answers/detail/a_id/28507/) · [Japan](https://support.nintendo.com/jp/switch/software_support/ah26a/index.html)
- Platform scope identifies the original Nintendo Switch software. Some histories discuss features on other hardware. Pikmin 4 version 2.0.0 includes a shared software update and lists a separate date for its Switch 2 Edition. The recorded date comes from the version heading. [US](https://en-americas-support.nintendo.com/app/answers/detail/a_id/62986/) · [Japan](https://support.nintendo.com/jp/switch/software_support/ampya/200/index.html)

The no-page verdicts cover the two recorded regions and the official surfaces checked on the collection date. A missing page leaves the title out of update coverage.

## Check the pack

```sh
python3 docs/nintendo-update-evidence/verify.py
```

The check replays the HTML fragments against all release rows and verifies that every accepted title has both locales. For product identity, it compares the Nintendo US store result to the production price lookup for that exact NSUID and to the one exact-title catalog row that includes Nintendo Switch. Only case, whitespace, trademark marks and apostrophe style are normalized for the comparison. Same-name entries for other platforms are present in the recorded catalog results for Metroid Dread and Paper Mario. The selection resolves to a pinned UUID per title.

The production check used the US eShop product region with `GET /v1/prices/eshop/{nsuid}` and the display-enabled `GET /v1/games?q={title}&limit=8` search. All 12 NSUIDs were tracked. `POST /v1/games/mappings` with provider `eshop` returned a null mapping for all 12. The pins are an explicit crosswalk for the evidence pack. A later adapter needs to use a verified pin or a confirmed catalog relation before publishing a release. [Game Data API contract](https://game-data-api-production.5150.workers.dev/v1/openapi.json)
