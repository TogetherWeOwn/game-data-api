# Winter Sale system requirements cohort 5

The [normalized snapshot](../../../src/requirements/winter-sale-cohort-5.ts) records each publisher document, its UTC check time and the switch for withdrawing its profiles. Each Steam app ID identifies the named Windows product.

## Selection

We worked down the [December 5, 2026 17:00 UTC Global chart](https://game-data-api-production.5150.workers.dev/v1/charts/global-top?limit=100) and excluded IDs in the pilot and earlier cohorts. Enshrouded and inZOI were ranks 78 and 90. We read the publisher pages for the priced chart titles we could source and recorded the ones without complete Windows tiers below. Eight more tracked titles with complete Windows tiers round out the cohort. All ten had a positive price in the Game Data API US Steam feed, and Steam app metadata confirmed product identity and Windows availability. Hardware facts came from the publishers' public support JSON (and the Paradox product page for Cities: Skylines), read fresh through `page-read` (caller `game-data-api:DATA-SYSREQ-COHORT-5`), and the public article URLs listed below resolve.

| Steam app ID | Windows product and scope | Publisher evidence |
| ---: | --- | --- |
| 8870 | BioShock Infinite base game | [2K](https://support.2k.com/hc/en-us/articles/201338173-BioShock-Infinite-PC-System-Requirements) |
| 200510 | XCOM: Enemy Unknown base game | [2K](https://support.2k.com/hc/en-us/articles/201337393--XCOM-Enemy-Unknown-PC-System-Requirements) |
| 255710 | Cities: Skylines base game | [Paradox Interactive](https://www.paradoxinteractive.com/games/cities-skylines/buy) |
| 360430 | Mafia III (Steam: Mafia III: Definitive Edition) | [2K](https://support.2k.com/hc/en-us/articles/226127108-Mafia-III-PC-System-Requirements) |
| 368260 | Marvel's Midnight Suns base game | [2K](https://support.2k.com/hc/en-us/articles/11450331222803-Marvel-s-Midnight-Suns-PC-System-Requirements) |
| 457140 | Oxygen Not Included base game, minimum tier | [Klei Entertainment](https://support.klei.com/hc/en-us/articles/360029880271-Oxygen-Not-Included-Minimum-System-Requirements) |
| 1030830 | Mafia II: Definitive Edition | [2K](https://support.2k.com/hc/en-us/articles/360047952714--Mafia-II-Definitive-Edition-PC-System-Requirements) |
| 1030840 | Mafia: Definitive Edition | [2K](https://support.2k.com/hc/en-us/articles/360054298454--Mafia-Definitive-Edition-System-Requirements) |
| 1203620 | Enshrouded base game | [Keen Games](https://enshrouded.zendesk.com/hc/en-us/articles/9223643120541-System-Requirements) |
| 2456740 | inZOI base game | [KRAFTON](https://support.playinzoi.com/hc/en-us/articles/44409456349081-What-are-the-Minimum-Recommended-PC-specifications-for-inZOI) |

## Scope decisions

- The Mafia and Mafia II records come from 2K documents that name the Definitive Edition. 2K's only requirements document for Mafia III is titled "Mafia III PC System Requirements" and does not name the Definitive Edition. Steam sells that game under app 360430 as Mafia III: Definitive Edition, so the profile applies the document to that app. None of the three profiles carries an `edition` label.
- Oxygen Not Included has one publisher-verified Windows block. Klei publishes the DLC requirements in a [separate article](https://support.klei.com/hc/en-us/articles/360052988152-Oxygen-Not-Included-DLCs-Minimum-System-Requirements), so the profile covers only the base game.
- The Mafia II and Mafia III video memory is tier-wide, because the publisher lists it on its own line. The Midnight Suns page appends "4GB" to its GPU line without saying which card it describes, so that profile records no video memory.
- The XCOM: Enemy Unknown recommended CPU lists a 2 GHz dual-core baseline with two example models. The profile records the baseline and both examples.
- The recommended Mafia III page lists "8 GB AMD" for RAM. We record 8 GB and nothing for the stray vendor name.
- The Mafia: Definitive Edition page writes the Intel part as "Core-i5 2550K". We record it as Intel Core i5-2550K, with the published 3.4 GHz clock.
- Windows-only: each profile drops the macOS and Linux blocks that Klei and KRAFTON publish. The Paradox page lists only Windows requirement blocks for Cities: Skylines.

## Exclusions

| Steam app ID | Game | Global rank | Reason |
| ---: | --- | ---: | --- |
| 281990 | Stellaris | | The Paradox page lists only macOS requirements. |
| 236850 | Europa Universalis IV | | The Paradox page lists only macOS requirements. |
| 3450310 | Europa Universalis V | | The Paradox page gives no storage figure, so the tiers are incomplete. |
| 2483190 | Forza Horizon 6 | 54 | The publisher publishes its spec table as an image only. |
| 1551360 | Forza Horizon 5 | 73 | The publisher publishes its spec sheet as an image only. |
| 322330 | Don't Starve Together | 61 | Klei's article lists only a legacy minimum (Windows Vista to 8, 1 GB RAM) with no current Windows tier. |
| 1623730 | Palworld | 28 | The publisher page has no hardware requirements. |
| 1030300 | Hollow Knight: Silksong | 27 | The publisher page has no hardware requirements. |
| 2868840 | Slay the Spire 2 | 26 | The publisher page has no hardware requirements. |
| 1771300 | Kingdom Come: Deliverance II | 62 | The publisher page has no hardware requirements. |
| 2050650 | Resident Evil 4 | 67 | The publisher page has no hardware requirements. |
| 374320 | DARK SOULS III | 64 | The publisher page has no hardware requirements. |
| 284160 | BeamNG.drive | 88 | The publisher page has no hardware requirements. |
| 294100 | RimWorld | 81 | The publisher page has no hardware requirements. |
| 227300 | Euro Truck Simulator 2 | 39 | The publisher page has no hardware requirements. |
| 4530370 | Football Manager 27 | 69 | The publisher page has no hardware requirements. |
| 431960 | Wallpaper Engine | 32 | The publisher help page has no hardware requirements. |
| 2807960 | Battlefield 6 | 40 | `page-read` could not read the publisher's requirements page. |
| 3321460 | Crimson Desert Enhanced | 37 | `page-read` could not read the publisher's requirements page. |
| 108600 | Project Zomboid | 65 | `page-read` could not read the publisher's page. |
| 251570 | 7 Days to Die | 84 | `page-read` could not read the publisher's page. |
| 1962700 | Subnautica 2 | 85 | `page-read` could not read the publisher's page. |

We did not use Steam store pages, retailer pages or third-party sites for any hardware fact.
