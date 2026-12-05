# Post-pilot system requirements evidence

The [normalized snapshot](post-pilot-cohort.json) covers the ten highest-ranked tracked games outside the 20-game Starter+ pilot in #200. Eight titles qualify with a Minimum and a Recommended Windows profile each. ROB RUN and Bongo Cat have no qualifying profiles. The evidence supports the first expansion after #200 ships.

## Selection

Game Data API metering records route patterns without title IDs, so it cannot produce paid read volumes per game. Selection uses the production [Global top chart](https://game-data-api-production.5150.workers.dev/v1/charts/global-top?limit=20) snapshot from `2026-12-05T04:00:00Z`. Read the chart in rank order, require a catalog game and a sampled Steam app in `global_app`, and exclude every pilot app ID in the snapshot’s `selection` block. The tenth eligible row is Global rank 20. GTA V Legacy and Enhanced are separate catalog games with distinct app IDs and separate Rockstar requirements.

## Verdicts

| Global rank | Tracked title | Verdict | Official evidence |
| ---: | --- | --- | --- |
| 1 | Grand Theft Auto V Legacy | Qualified | Rockstar labels both Legacy tiers separately. [Rockstar Games](https://support.rockstargames.com/articles/lMQXeP2Z1mN3g9oZiBZFR/grand-theft-auto-v-pc-system-requirements) |
| 6 | Delta Force | Qualified | Both tiers apply to the current Epic Windows base game from TiMi Studio Group. [Epic Games Store](https://store.epicgames.com/p/delta-force-acea48?lang=en-US) |
| 9 | The Witcher 3: Wild Hunt — Remastered | Qualified | GOG lists both tiers for the Remastered PC product. The official catalog identifies it as `1207664643`. [GOG listing](https://www.gog.com/en/game/the_witcher_3_wild_hunt_game_of_the_year_edition) · [GOG product identity](https://api.gog.com/products/1207664643) |
| 10 | ROB RUN | Unresolved | Kefir’s PC troubleshooting article provides no labeled hardware thresholds. [Kefir support](https://kefirgames.helpshift.com/hc/en/14-rob-run/faq/1376-the-game-won-t-load-or-keeps-freezing-what-should-i-do/) |
| 14 | Marvel Rivals | Qualified | Both tiers apply to the Epic Windows base game from NetEase. [Epic Games Store](https://store.epicgames.com/p/marvel-rivals-182004?lang=en-US) |
| 16 | Grand Theft Auto V Enhanced | Qualified | Rockstar labels both Enhanced tiers and distinguishes an SSD from a DirectStorage-compatible drive. [Rockstar Games](https://support.rockstargames.com/articles/lMQXeP2Z1mN3g9oZiBZFR/grand-theft-auto-v-pc-system-requirements) |
| 17 | Clair Obscur: Expedition 33 | Qualified | GOG lists both tiers for the Windows base game from Kepler Interactive. [GOG](https://www.gog.com/en/game/clair_obscur_expedition_33) |
| 18 | Arena Breakout: Infinite | Qualified | Both tiers apply to the Epic Windows base game and report different RAM and storage thresholds. [Epic Games Store](https://store.epicgames.com/p/arena-breakout-infinite-cc318b?lang=en-US) |
| 19 | Bongo Cat | Unresolved | Irox’s site search returned no title page or requirements for Windows or macOS. [Irox Games](https://irox-games.com/wp-json/wp/v2/search?search=Bongo%20Cat) |
| 20 | It Takes Two | Qualified | Both tiers belong to EA’s full Epic Windows game. Friend’s Pass has a separate offer. [Epic Games Store](https://store.epicgames.com/p/it-takes-two?lang=en-US) |

## Scope and verification

Carry the pack’s source, UTC check time, platform and edition with each fact. CPU and GPU entries are alternatives within their field. When a platform holder hosts the requirements, the pack records the exact store product. The Steam app ID is a catalog lookup coordinate. The candidate facts apply to the stated source product and edition.

The Witcher 3 Remastered uses GOG’s 60 GB SSD threshold for its current listing. CD Projekt Red’s earlier announcement gave 70 GB for the upcoming update, and the newer support article presents its additional performance tiers in a graphic. The two profiles here come from GOG’s labeled text. [Earlier announcement](https://support.cdprojektred.com/en/witcher-3/pc/sp-technical/issue/2973/upcoming-changes-to-minimum-requirements-for-the-witcher-3-wild-hunt) · [Publisher performance tiers](https://support.cdprojektred.com/en/witcher-3/pc/sp-technical/issue/3000/updated-pc-requirements-for-the-witcher-3-wild-hunt)

Recheck public publisher pages and product APIs first. For storefronts that require rendering, use `page-read --tier home --fresh --ttl 0 --caller game-data-api:DATA-SYSREQ-COVERAGE-C`. The Epic rows were checked in the rendered page’s HTML to verify repeated OS and storage values in each tier. Run `npx --no-install vitest run test/post-pilot-system-requirements-evidence.test.ts` to validate the snapshot and rejection fixtures.
