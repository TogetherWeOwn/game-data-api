# Official publisher news coverage

The publisher feed admission check ran against the live English feeds in a local Workers runtime on 2026-12-04 UTC. Counts describe the ten items returned by each feed in that check. Store IDs are used to resolve GDA's canonical game IDs. Each sample has an official source URL and original publication time. Item-level rights were unresolved during the feed check, so the accepted candidates use the facts-only projection.

| Source and verified game | Feed admission | Conditional GET | Official evidence |
| --- | ---: | --- | --- |
| ArenaNet · Guild Wars 2 (`steam:1284210`) | 5 of 10 | Neither validator supplied | [RSS](https://www.guildwars2.com/en/feed/) · [Publisher homepage](https://www.guildwars2.com/en/) · [Store listing](https://store.steampowered.com/app/1284210/Guild_Wars_2/) · [Accepted beta update](https://www.guildwars2.com/en/news/the-new-world-vs-world-borderlands-map-beta-is-live/) |
| Xbox Wire · State of Decay 3 (`xbox:9N7RC4B4K05K`) | 1 of 10 | ETag and Last-Modified, then 304 | [RSS](https://news.xbox.com/en-us/feed/) · [Store listing](https://www.xbox.com/en-US/games/store/state-of-decay-3/9n7rc4b4k05k) · [Accepted preview announcement](https://news.xbox.com/en-us/2026/12/02/state-of-decay-3-xbox-pc-game-preview-march-2-2027/) |
| PlayStation Blog · Marvel’s Wolverine (`psn:UP9000-PPSA03671_00-MARVELSWOLVERINE`) | 1 of 10 | ETag and Last-Modified, then 304 | [RSS](https://blog.playstation.com/feed/) · [Official game page](https://www.playstation.com/en-us/games/marvels-wolverine/) · [Accepted December update](https://blog.playstation.com/2026/12/04/marvels-wolverine-december-update-out-today-brings-expanded-combat-options-permadeath-mode-and-more/) |

ArenaNet uses its game-specific channel and the Guild Wars 2 Team byline. Xbox Wire uses its own editorial byline, a State of Decay 3 topic tag and a game-led release headline. PlayStation Blog uses a game-led update headline, the matching game and Insomniac Games tags, and the verified author. Coverage expands one verified game and byline at a time. Feed polls use the pinned URLs directly. Embedded links, unpinned feed candidates and redirect targets are never collected.

Qualification checks canonical and reprint markers in the received RSS before applying the article-rights gate. When feed or item rights are reserved or unresolved before body inspection, the reprint exclusion uses source metadata. A single Steam post in the same catalog family with an exact title and timestamp can replace a publisher post and share its takedown. A match on title or version within one day holds the publisher copy through replays. A second exact match turns a live alias into a hold before any takedown can cascade to an ambiguous Steam post.

When a stored release is taken down before its other copy arrives, the tombstone retains its game, publication time and normalized-title digest for duplicate matching. Steam tombstones also retain the parsed version so version-only matches can be held after removal. A takedown records both URLs in the same transaction when a catalog merge has brought together two confirmed copies. Paid reads also check against tombstones in the current catalog family. A publisher URL that was visible before a hold remains eligible for a link-only removal. Steam tombstones from before the migration lack this matching data. Before enabling the canary, reconcile earlier removals for the pinned games against the qualified feeds and register any confirmed publisher URL through the takedown workflow.

The same paid news endpoint serves publisher and Steam items. Publisher collection starts when the protected deploy sets `PUBLISHER_NEWS=canary`. The canary check reads `publisher_news_sources` for all three pins and confirms a successful poll and its per-source counts. A checked source with a null HTTP status and no successful poll requires mapping or upstream investigation. Isolated workers.dev proof and production activation are pending. Publisher removals use `/v1/admin/news/publisher-takedowns`. URLs from previously visible publisher posts remain link-only through replays.

## Nintendo and Epic home-line qualification

Fresh Camoufox reads on the home line returned HTTP 200 on 2026-12-04 UTC for the three official pages below. The operator ran `page-read --tier home --fresh --ttl 0` with `game-data-api:news-nintendo-qualification` and `game-data-api:news-epic-qualification`.

| Source | Eligible evidence | Route decision |
| --- | --- | --- |
| Nintendo of America support · Splatoon 3 | Version 12.0.1 on 2026-11-26 and version 12.0.0 on 2026-11-17 | Pin the US per-game update page. Preserve date-only precision and platform qualifiers. Use the canonical support URL until a version anchor is verified to survive reloads. [Update history](https://en-americas-support.nintendo.com/app/answers/detail/a_id/59461/~/how-to-update-splatoon-3) |
| Psyonix · Rocket League, on Epic Games Store | Patch 2.79, 2026-11-05 | Pin the dedicated publisher patch notes and link to the Epic product for game provenance. [Patch notes](https://www.rocketleague.com/news/rocket-league-patch-notes-v279?lang=en) · [Epic product](https://store.epicgames.com/p/rocket-league?lang=en-US) |
| Epic Games Store news hub | Multi-title editorial roundup and storefront promotions | Leave the hub out of admission. The qualified Rocket League route is the publisher's per-game page. [Epic news hub](https://store.epicgames.com/news?lang=en-US) |

Before either HTML route enters collection, use a signed home-line ingest that supplies verified source, game, release date precision and applicable publisher and item rights. The HTML checks above establish a source route and sample only.
