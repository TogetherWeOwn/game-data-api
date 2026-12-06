# System requirements

Starter, Pro and Business can call `GET /v1/games/external/steam/{appId}/system-requirements` for the games listed below. Use the same bearer key as other game routes. Each fact carries a `source` with `publisher`, `url` and `checked_at` in UTC. Keep those three fields with the fact when displaying it. The Steam app ID selects the game.

Each profile describes a publisher-stated hardware tier on one platform. If present, `edition` and `product` apply to the whole profile. `product` names the exact store product (`store`, `namespace` and `id`) the publisher profile covers. OS, CPU and GPU arrays include the verified alternatives for that field. Capacities preserve the stated unit. `gpu_vram` is a tier-wide threshold, and an alternative can also specify the capacity of that model. When the publisher specifies them, `os.minimum_release` records the minimum release of that OS version, `ram.channels` records the required memory channels, and `storage.direct_storage_compatible` records a DirectStorage compatibility requirement. `storage.storefronts` lists the storefronts a threshold applies to when the publisher sets one per storefront, `storage.includes_all_voiceovers` records that the size includes all voiceovers, and `storage.extra_install_space` records that download and installation need additional space that varies with the files, the storefront and whether it is a first install or an update. Follow the source link for other conditions the publisher associates with the tier.

`200` with an empty `profiles` array means the catalog covers the game and has no verified profiles available. An individual profile can omit unverified fields. An app outside the catalog returns `404` with `requirements_outside_pilot`. Free keys receive `403` with `entitlement_required`.

## Original pilot

| Steam app ID | Game |
| --- | --- |
| 400 | Portal |
| 440 | Team Fortress 2 |
| 570 | Dota 2 |
| 620 | Portal 2 |
| 730 | Counter-Strike 2 |
| 8930 | Sid Meier’s Civilization V |
| 105600 | Terraria |
| 252490 | Rust |
| 367520 | Hollow Knight |
| 413150 | Stardew Valley |
| 553850 | Helldivers 2 |
| 578080 | PUBG: Battlegrounds |
| 588650 | Dead Cells |
| 892970 | Valheim |
| 1086940 | Baldur’s Gate 3 |
| 1091500 | Cyberpunk 2077 |
| 1145360 | Hades |
| 1172470 | Apex Legends |
| 1174180 | Red Dead Redemption 2 |
| 1245620 | Elden Ring |

## Advanced Windows tiers

HELLDIVERS 2 (`553850`) includes Sony's `PERFORMANCE` and `ULTRA` tiers. Cyberpunk 2077 (`1091500`) includes CD Projekt Red's `Ultra` and three ray tracing tiers, scoped to `game_version` Update 2.0 with Phantom Liberty in `also_applies_to`. The advanced profiles follow the minimum and recommended profiles. [Publisher evidence](evidence/windows-system-requirements.md)

Keep the `target` preset, resolution, FPS, and any frame generation requirement together. `fps_kind` records whether the publisher specifies average or expected FPS. `ram.technology` records the memory type when supplied in the advanced profiles.

## Cyberpunk 2077 on macOS

Cyberpunk 2077 (`1091500`) also returns four macOS profiles after its Windows profiles. Each has `edition` `Ultimate Edition` and `product` Steam bundle `32470`, which contains app `1091500` and the Phantom Liberty DLC app `2138330`. The Steam app ID selects the game. It does not select the bundle, so match `edition`, `product` and `os.family` together before showing a profile for a specific purchase, then pick the storage threshold whose `storage.storefronts` lists the storefront the player uses. Each tier has one profile per threshold, so a Steam buyer sees the 92 GB profile and not the App Store's 159 GB profile. The macOS profiles pair the minimum and recommended tiers with two storage thresholds. The 159 GB threshold applies to the Apple App Store and includes all voiceovers. The 92 GB threshold applies to Epic Games Store, GOG and Steam. The Apple chip is the `cpu` model, and there is no `gpu` fact. A macOS `target` carries the frame rate and the published `resolutions` in pixels. [Publisher evidence](evidence/system-requirements/cyberpunk-2077-macos.md)

## First expansion

| Steam app ID | Windows edition | Publisher |
| --- | --- | --- |
| 271590 | Grand Theft Auto V Legacy | Rockstar Games |
| 292030 | The Witcher 3: Wild Hunt — Remastered | CD Projekt Red |
| 1426210 | It Takes Two (full game) | Electronic Arts |
| 1903340 | Clair Obscur: Expedition 33 | Kepler Interactive |
| 2073620 | Arena Breakout: Infinite | Morefun studio |
| 2507950 | Delta Force | TiMi Studio Group |
| 2767030 | Marvel Rivals | NetEase Games |
| 3240220 | Grand Theft Auto V Enhanced | Rockstar Games |

Each listed edition has a minimum and a recommended profile. The [evidence manifest](evidence/system-requirements/post-pilot-cohort.md) lists the exact publisher products and documents.

## Winter Sale expansion

Each Windows edition below has minimum and recommended profiles. The [reviewed snapshot](../src/requirements/winter-sale.ts) records the source URL and UTC check time for each profile.

| Steam app ID | Windows edition | Publisher |
| --- | --- | --- |
| 1237970 | Titanfall 2 | Electronic Arts |
| 1446780 | Monster Hunter Rise (base game) | Capcom |
| 1593500 | God of War | Sony Interactive Entertainment |
| 1888930 | The Last of Us Part I | Sony Interactive Entertainment |
| 1895880 | Ratchet & Clank: Rift Apart | Sony Interactive Entertainment |
| 2215430 | Ghost of Tsushima Director's Cut | Sony Interactive Entertainment |
| 2322010 | God of War Ragnarök | Sony Interactive Entertainment |
| 2420110 | Horizon Forbidden West Complete Edition | Sony Interactive Entertainment |
| 2531310 | The Last of Us Part II Remastered | Sony Interactive Entertainment |
| 2651280 | Marvel's Spider-Man 2 | Sony Interactive Entertainment |

## Winter Sale cohort 3

Starter and higher can look up minimum and recommended Windows profiles for ten additional tracked games, including Hogwarts Legacy, EA SPORTS FC 27 and Diablo IV. The [evidence manifest](evidence/system-requirements/winter-sale-cohort-3.md) lists all ten Steam app IDs, their exact scope, and the source documents.

## Winter Sale cohort 4

Starter and higher can look up Windows profiles for ten more tracked games, including Dead by Daylight, FINAL FANTASY XIV Online and Borderlands 4. Dead by Daylight has a publisher-verified minimum profile. The other nine games have minimum and recommended profiles. The [evidence manifest](evidence/system-requirements/winter-sale-cohort-4.md) lists the Steam app IDs, scope and publisher documents.

## Winter Sale cohort 5

Starter and higher can look up Windows profiles for ten more tracked games, including Enshrouded, inZOI and Marvel's Midnight Suns. Oxygen Not Included has a publisher-verified minimum profile. The other nine games have minimum and recommended profiles. The [evidence manifest](evidence/system-requirements/winter-sale-cohort-5.md) lists the Steam app IDs, scope, publisher documents and the exclusions with reasons.

## Winter Sale cohort 6

Starter and higher can look up Windows profiles for ten more tracked games, including Warhammer 40,000: Dawn of War IV, WARDOGS and Farming Simulator 25. Farming Simulator 25 and Borderlands Game of the Year Enhanced have a publisher-verified minimum profile. The other eight games have minimum and recommended profiles. The [evidence manifest](evidence/system-requirements/winter-sale-cohort-6.md) lists the Steam app IDs, scope, publisher documents and the exclusions with reasons.

## Refresh and source withdrawal

The Worker serves reviewed snapshots for the [pilot](../src/requirements/pilot.ts), [first expansion](../src/requirements/post-pilot.ts), [Winter Sale expansion](../src/requirements/winter-sale.ts), [Winter Sale cohort 3](../src/requirements/winter-sale-cohort-3.ts), [Winter Sale cohort 4](../src/requirements/winter-sale-cohort-4.ts), [Winter Sale cohort 5](../src/requirements/winter-sale-cohort-5.ts) and [Winter Sale cohort 6](../src/requirements/winter-sale-cohort-6.ts). Recheck current publisher sources quarterly and when the publisher changes its specifications. Use the publisher’s public JSON first. For publisher HTML use a fresh `page-read --tier home --caller game-data-api:DATA-SYSREQ-FACTS` read. Keep the final publisher document URL and the actual check time. Transfer only the explicitly stated normalized values for the verified edition and platform. Leave a field or profile empty when the publisher evidence is insufficient. Collection uses zero paid requests.

Set a source’s `enabled` flag to `false` and ship it through the protected workflow to withdraw all profiles from that document. If an updated document covers only some profiles, update those profiles and move new or independently verified facts to their own source entry. The route serves `Cache-Control: no-store`, so the response changes with the deployment.
